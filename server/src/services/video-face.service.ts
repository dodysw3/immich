import { Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { OnJob } from 'src/decorators.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { VideoFaceRunDto, VideoFacesResponseDto, type VideoFaceDto } from 'src/dtos/video-face.dto.js';
import { AssetType, AssetVisibility, CacheControl, JobName, JobStatus, Permission, QueueName, SystemMetadataKey } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { CryptoRepository } from 'src/repositories/crypto.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MediaRepository } from 'src/repositories/media.repository.js';
import { PersonRepository } from 'src/repositories/person.repository.js';
import { SearchRepository } from 'src/repositories/search.repository.js';
import { sharpnessPool, type LaplacianJob } from 'src/repositories/sharpness.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { VideoFaceRepository, type VideoFaceUpsert } from 'src/repositories/video-face.repository.js';
import type { JobOf } from 'src/types.js';
import { requireAccess } from 'src/utils/access.js';
import { getConfig } from 'src/utils/config.js';
import { nextNightlyRecognitionState, selectNightlyRecognitionTier } from 'src/utils/facial-recognition-schedule.js';
import { ImmichFileResponse } from 'src/utils/file.js';
import { isFacialRecognitionEnabled } from 'src/utils/misc.js';
import {
  VIDEO_FACE_DEFAULT_CONFIG,
  assignIdentityKeys,
  configFingerprint,
  groupDetections,
  median,
  pickSharpCandidate,
  planUniformSamples,
  shouldStopForSaturation,
  type GroupInput,
  type VideoFaceIdentity,
  type VideoFaceScanConfig,
} from 'src/utils/video-face.js';

const MAX_DECODE_FAILURES = 3;
const FRAME_SHARPNESS_MAX_SIDE = 360;
const FRAME_SHARPNESS_TILE_GRID = 4;
const FACE_SHARPNESS_SIZE = 112;
const EXTENDED_PAN_MEDIAN_RATIO = 0.3;
const EXTENDED_PAN_MIN_HISTORY = 3;

export type VideoFaceScanOutcome = 'saturated' | 'budget_exhausted' | 'deadline' | 'decode_failed';

export interface ScanSample {
  requestedMs: number;
  timeMs: number;
  grabMs: number;
  mlMs: number;
  detections: number;
  failed: boolean;
  frameSharpness?: number;
  candidates?: number;
}

/** Everything a scan produced — the dry-run CLI consumes this directly. */
export interface ScanResult {
  outcome: VideoFaceScanOutcome;
  durationMs: number;
  extractions: number;
  detections: number;
  frames: GroupInput[];
  samples: ScanSample[];
  identities: VideoFaceIdentity[];
  /** decoded timeMs -> temp jpg path (valid until cleanup) */
  framePaths: Map<number, string>;
  tempDir: string;
  config: VideoFaceScanConfig;
  modelVersions: string;
  configHash: string;
}

@Injectable()
export class VideoFaceService {
  private readonly logger: LoggingRepository;

  constructor(
    private accessRepository: AccessRepository,
    private configRepository: ConfigRepository,
    logger: LoggingRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private cryptoRepository: CryptoRepository,
    private jobRepository: JobRepository,
    private mediaRepository: MediaRepository,
    private machineLearningRepository: MachineLearningRepository,
    private personRepository: PersonRepository,
    private searchRepository: SearchRepository,
    private videoFaceRepository: VideoFaceRepository,
  ) {
    this.logger = logger;
    this.logger.setContext(VideoFaceService.name);
  }

  resolvedConfig(budgetOverride?: number) {
    const env = this.configRepository.getEnv().videoFaceScan;
    const cfg: VideoFaceScanConfig = {
      ...VIDEO_FACE_DEFAULT_CONFIG,
      framesBudget: budgetOverride ?? env.framesBudget,
      deadlineMs: env.deadlineMs,
      groupThreshold: env.groupThreshold,
      exemplarMerge: env.exemplarMerge,
      minGapMs: env.minGapMs,
      saturation: env.saturation,
      identitiesCap: env.identitiesCap,
      sharpnessWindowMs: env.sharpnessWindowMs,
      sharpnessStepMs: env.sharpnessStepMs,
      sharpnessMaxCandidates: env.sharpnessMaxCandidates,
    };
    return { cfg, env };
  }

  /**
  Dry run: full sampling + grouping pipeline, nothing written to the
  library. Caller must `cleanup(result)` when done with frame files.
  */
  async scanDryRun(
    assetId: string,
    budgetOverride?: number,
    overrides: Partial<VideoFaceScanConfig> = {},
  ): Promise<ScanResult> {
    const asset = await this.videoFaceRepository.getScanAsset(assetId);
    if (!asset || asset.type !== AssetType.Video) {
      throw new Error(`asset ${assetId} is not a video`);
    }
    const { machineLearning } = await getConfig(
      { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
      { withCache: true },
    );
    const { cfg } = this.resolvedConfig(budgetOverride);
    return await this.executeScan(asset, { ...cfg, ...overrides }, machineLearning);
  }

  /** Publish path for the CLI: runs the full scan + persist + publish flow. */
  async scanPublish(assetId: string, budgetOverride?: number): Promise<JobStatus> {
    return await this.handleAssetVideoFaceScan({ id: assetId, budgetOverride });
  }

  /**
  Chained from video captioning: queue a face scan for this video if it has
  never been scanned. Any prior run (any outcome) suppresses the auto scan —
  re-scans are reconcile-safe but not free, so only the manual
  "Scan video faces" action repeats them. Never throws: a queueing failure
  must not fail the captioning job that chained us.
  */
  async scanIfMissing(assetId: string): Promise<void> {
    try {
      const { env } = this.resolvedConfig();
      if (!env.enabled || !env.onCaption) {
        return;
      }
      const latestRun = await this.videoFaceRepository.getLatestRun(assetId);
      if (latestRun) {
        return;
      }
      await this.jobRepository.queue({ name: JobName.AssetVideoFaceScan, data: { id: assetId } });
      this.logger.log(`Queued video face scan for asset ${assetId} (chained from captioning)`);
    } catch (error) {
      this.logger.warn(`Chained video face scan skipped for asset ${assetId}: ${error}`);
    }
  }

  async cleanup(result: ScanResult): Promise<void> {
    await rm(result.tempDir, { recursive: true, force: true });
  }

  @OnJob({ name: JobName.AssetVideoFaceScan, queue: QueueName.VideoFaceScan })
  async handleAssetVideoFaceScan({ id, budgetOverride }: JobOf<JobName.AssetVideoFaceScan>): Promise<JobStatus> {
    const { cfg, env } = this.resolvedConfig(budgetOverride);
    if (!env.enabled) {
      return JobStatus.Skipped;
    }

    const asset = await this.videoFaceRepository.getScanAsset(id);
    if (!asset || asset.type !== AssetType.Video || asset.visibility === AssetVisibility.Hidden) {
      return JobStatus.Skipped;
    }

    const { machineLearning } = await getConfig(
      { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
      { withCache: true },
    );
    if (!machineLearning.facialRecognition.enabled) {
      return JobStatus.Skipped;
    }

    const runId = await this.videoFaceRepository.createRun({
      assetId: id,
      configHash: cfg
        ? createHash('sha256')
            .update(configFingerprint(cfg, this.modelVersions(machineLearning)))
            .digest('hex')
            .slice(0, 16)
        : '',
      config: cfg as unknown as object,
      modelVersions: this.modelVersions(machineLearning),
      deadlineBudgetMs: cfg.deadlineMs,
    });

    let result: ScanResult | null = null;
    try {
      result = await this.executeScan(asset, cfg, machineLearning);

      const upserts: VideoFaceUpsert[] = result.identities.map((identity) => ({
        identityKey: identity.identityKey,
        firstObservedMs: identity.firstObservedMs,
        lastObservedMs: identity.lastObservedMs,
        sightingCount: identity.sightingCount,
        bestFrameMs: identity.bestFrameMs,
        bestScore: identity.bestScore,
        bestSizePx: identity.bestSizePx,
        embedding: identity.bestEmbedding,
        flagged: identity.flagged,
        sightings: identity.sightings.map((s) => ({
          timeMs: s.timeMs,
          x1: s.x1,
          y1: s.y1,
          x2: s.x2,
          y2: s.y2,
          imageWidth: s.imageWidth,
          imageHeight: s.imageHeight,
          score: s.score,
          quality: s.sharpness ?? null,
        })),
      }));

      const previousPublished = await this.videoFaceRepository.getPublishedFaceIds(id);
      const idMap = await this.videoFaceRepository.persistIdentities(runId, id, upserts);
      const publishedCount = await this.publish(
        id,
        asset.clusterGroupId,
        new Date(asset.fileCreatedAt),
        result.identities,
        idMap,
        previousPublished,
        machineLearning,
      );

      await this.videoFaceRepository.finishRun(runId, {
        outcome: result.outcome,
        extractions: result.extractions,
        framesAnalyzed: result.frames.length,
        detections: result.detections,
        embeddings: result.detections,
        identities: result.identities.length,
        durationMs: result.durationMs,
        firstSampledMs: result.frames.length > 0 ? Math.min(...result.frames.map((f) => f.timeMs)) : 0,
        lastSampledMs: result.frames.length > 0 ? Math.max(...result.frames.map((f) => f.timeMs)) : 0,
      });

      this.logger.log(
        `Video face scan ${id}: ${result.outcome} — ${result.frames.length} frames, ${result.detections} detections, ` +
          `${result.identities.length} identities (${publishedCount} published), ${result.durationMs}ms timeline`,
      );
      return JobStatus.Success;
    } catch (error) {
      this.logger.error(`Video face scan failed for asset ${id}: ${error}`);
      await this.videoFaceRepository.finishRun(runId, {
        outcome: 'decode_failed',
        extractions: result?.extractions ?? 0,
        framesAnalyzed: result?.frames.length ?? 0,
        detections: result?.detections ?? 0,
        embeddings: result?.detections ?? 0,
        identities: 0,
        durationMs: result?.durationMs ?? 0,
        firstSampledMs: result && result.frames.length > 0 ? Math.min(...result.frames.map((f) => f.timeMs)) : 0,
        lastSampledMs: result && result.frames.length > 0 ? Math.max(...result.frames.map((f) => f.timeMs)) : 0,
        error: String(error),
      });
      return JobStatus.Failed;
    } finally {
      if (result) {
        await this.cleanup(result);
      }
    }
  }

  /**
  Nightly known-person re-match for unlinked video faces. With match-only
  publishing, video identities that matched nobody at scan time stay unlinked;
  this sweep promotes them once new photos/people make them matchable. Uses
  the same nightly age tiers as asset_face recognition (daily <= 7d old rows,
  weekly <= 28d on Saturdays, full on the 1st) so the full 50k-video corpus is
  only re-checked monthly. Runs on the FacialRecognition queue so it never
  competes with a large videoFaceScan backfill.
  */
  @OnJob({ name: JobName.VideoFaceRematch, queue: QueueName.FacialRecognition })
  async handleVideoFaceRematch({ nightly, force }: JobOf<JobName.VideoFaceRematch>): Promise<JobStatus> {
    const { env } = this.resolvedConfig();
    if (!env.enabled) {
      return JobStatus.Skipped;
    }

    const { machineLearning } = await getConfig(
      { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
      { withCache: true },
    );
    if (!isFacialRecognitionEnabled(machineLearning)) {
      return JobStatus.Skipped;
    }

    const state = nightly
      ? await this.systemMetadataRepository.get(SystemMetadataKey.VideoFaceRematchState)
      : undefined;
    const now = new Date();
    const selection = nightly && !force ? selectNightlyRecognitionTier(now, state) : { tier: 'full' as const };
    const startedAt = Date.now();

    const maxDistance = machineLearning.facialRecognition.maxDistance;
    let checked = 0;
    let matched = 0;
    // stream order: assetId asc, then bestSizePx*bestScore desc — caching only
    // the current asset keeps memory O(1) while preserving best-exemplar-first
    let cachedAssetId: string | null = null;
    let cachedTakenGroups = new Set<string>();

    const lookupOne = async (row: UnlinkedVideoFaceRow): Promise<string | null> => {
      try {
        const [match] = await this.searchRepository.searchFaces({
          clusterGroupId: row.clusterGroupId,
          embedding: toPgVector(row.embedding as number[]),
          maxDistance,
          numResults: 1,
          hasPerson: true,
          minBirthDate: new Date(row.fileCreatedAt),
        });
        return match?.personGroupId ?? null;
      } catch (error) {
        this.logger.warn(`Video face rematch lookup failed for ${row.id}: ${error}`);
        return null;
      }
    };

    const flushBatch = async (rows: UnlinkedVideoFaceRow[]) => {
      // run up to 4 vector lookups concurrently while preserving input order
      const personGroupIds: (string | null)[] = Array.from({ length: rows.length }, () => null);
      let cursor = 0;
      const workers = Array.from({ length: Math.min(4, rows.length) }, async () => {
        while (cursor < rows.length) {
          const index = cursor++;
          personGroupIds[index] = await lookupOne(rows[index]);
        }
      });
      await Promise.all(workers);

      const facesToAdd: Parameters<typeof this.personRepository.refreshFaces>[0] = [];
      const embeddings: Parameters<typeof this.personRepository.refreshFaces>[2] = [];
      const links: { videoFaceId: string; faceId: string }[] = [];

      for (const [index, row] of rows.entries()) {
        const personGroupId = personGroupIds[index];
        if (!personGroupId) {
          continue;
        }
        if (cachedAssetId !== row.assetId) {
          cachedAssetId = row.assetId;
          cachedTakenGroups = await this.videoFaceRepository.getMatchedPersonGroupsForAsset(row.assetId);
        }
        if (cachedTakenGroups.has(personGroupId)) {
          continue;
        }
        const sighting = await this.videoFaceRepository.getBestSighting(row.id, row.bestFrameMs);
        if (!sighting) {
          this.logger.warn(`Video face ${row.id} has no sightings; skipping rematch publish`);
          continue;
        }
        const faceId = this.cryptoRepository.randomUUID();
        cachedTakenGroups.add(personGroupId);
        facesToAdd.push({
          id: faceId,
          assetId: row.assetId,
          imageWidth: sighting.imageWidth,
          imageHeight: sighting.imageHeight,
          boundingBoxX1: sighting.x1,
          boundingBoxY1: sighting.y1,
          boundingBoxX2: sighting.x2,
          boundingBoxY2: sighting.y2,
          frameTimeMs: sighting.timeMs,
          personGroupId,
        });
        embeddings.push({ faceId, embedding: toPgVector(row.embedding as number[]) });
        links.push({ videoFaceId: row.id, faceId });
      }

      if (facesToAdd.length === 0) {
        return;
      }

      await this.personRepository.refreshFaces(facesToAdd, [], embeddings);
      for (const { videoFaceId, faceId } of links) {
        await this.videoFaceRepository.linkAssetFace(videoFaceId, faceId);
      }
      matched += links.length;
    };

    type UnlinkedVideoFaceRow = {
      id: string;
      assetId: string;
      bestFrameMs: number;
      bestScore: number;
      bestSizePx: number;
      embedding: unknown;
      fileCreatedAt: Date;
      clusterGroupId: string;
    };

    const batch: UnlinkedVideoFaceRow[] = [];
    for await (const row of this.videoFaceRepository.streamUnlinkedFaces(selection.updatedAfter)) {
      checked += 1;
      batch.push(row);
      if (batch.length >= 16) {
        await flushBatch(batch.splice(0));
      }
    }
    if (batch.length > 0) {
      await flushBatch(batch);
    }

    if (nightly) {
      await this.systemMetadataRepository.set(
        SystemMetadataKey.VideoFaceRematchState,
        nextNightlyRecognitionState(state, selection.tier, now.toISOString()),
      );
    }

    this.logger.log(
      `Video face rematch (${selection.tier}${
        selection.updatedAfter ? `, updatedAfter=${selection.updatedAfter.toISOString()}` : ', all ages'
      }): checked ${checked} unlinked faces, promoted ${matched} to existing people in ${Date.now() - startedAt}ms`,
    );
    return JobStatus.Success;
  }

  /** Faces-in-this-video strip data (owner-scoped read). */
  async getVideoFaces(auth: AuthDto, assetId: string): Promise<VideoFacesResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetRead, ids: [assetId] });
    const asset = await this.videoFaceRepository.getScanAsset(assetId);
    if (!asset) {
      throw new Error('asset not found');
    }
    const faces = await this.videoFaceRepository.getVideoFaces(assetId, asset.ownerId);
    const run = await this.videoFaceRepository.getLatestRun(assetId);
    return {
      faces: faces.map((face): VideoFaceDto => ({
        id: face.id,
        firstObservedMs: face.firstObservedMs,
        lastObservedMs: face.lastObservedMs,
        sightingCount: face.sightingCount,
        bestFrameMs: face.bestFrameMs,
        flagged: face.flagged,
        personGroupId: face.personGroupId,
        personName: face.personName,
        assetFaceId: face.assetFaceId,
        sightings: face.sightings,
      })),
      run: run ? ({ ...run, finishedAt: run.finishedAt?.toISOString() ?? null } as VideoFaceRunDto) : null,
    };
  }

  /** Crop of a face's representative frame for the strip card. */
  async getFaceThumbnail(auth: AuthDto, assetId: string, videoFaceId: string): Promise<ImmichFileResponse> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetRead, ids: [assetId] });
    const asset = await this.videoFaceRepository.getScanAsset(assetId);
    if (!asset) {
      throw new Error('asset not found');
    }
    const storedFaces = await this.videoFaceRepository.getVideoFaces(assetId, asset.ownerId);
    const face = storedFaces.find((f) => f.id === videoFaceId);
    if (!face) {
      throw new Error('video face not found');
    }
    const sighting = face.sightings.find((s) => s.timeMs === face.bestFrameMs) ?? face.sightings[0];
    if (!sighting) {
      throw new Error('video face has no sightings');
    }

    const dir = await mkdtemp(join(tmpdir(), 'immich-video-face-thumb-'));
    try {
      const framePath = join(dir, 'f.jpg');
      await this.mediaRepository.grabVideoFrame(asset.originalPath, face.bestFrameMs / 1000, framePath);
      // pad 25% around the box, clamped to the frame — overflow makes sharp throw
      const boxW = sighting.x2 - sighting.x1;
      const boxH = sighting.y2 - sighting.y1;
      const left = Math.max(0, Math.round(sighting.x1 - boxW * 0.25));
      const top = Math.max(0, Math.round(sighting.y1 - boxH * 0.25));
      const width = Math.min(Math.max(8, Math.round(boxW * 1.5)), sighting.imageWidth - left);
      const height = Math.min(Math.max(8, Math.round(boxH * 1.5)), sighting.imageHeight - top);
      const buffer = await sharp(framePath)
        .extract({
          left,
          top,
          width,
          height,
        })
        .resize(160, 160, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer();
      return new ImmichFileResponse({
        buffer,
        contentType: 'image/webp',
        cacheControl: CacheControl.PrivateWithCache,
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private modelVersions(machineLearning: Awaited<ReturnType<typeof getConfig>>['machineLearning']): string {
    return `${machineLearning.facialRecognition.modelName}/scan-core-1`;
  }

  private async executeScan(
    asset: { id: string; originalPath: string },
    cfg: VideoFaceScanConfig,
    machineLearning: Awaited<ReturnType<typeof getConfig>>['machineLearning'],
  ): Promise<ScanResult> {
    // idempotent; the CLI command context never receives ConfigInit
    this.machineLearningRepository.setup(machineLearning);
    const modelVersions = this.modelVersions(machineLearning);
    const configHash = createHash('sha256').update(configFingerprint(cfg, modelVersions)).digest('hex').slice(0, 16);
    const deadline = Date.now() + cfg.deadlineMs;
    const tempDir = await mkdtemp(join(tmpdir(), 'immich-video-face-'));
    const frames: GroupInput[] = [];
    const samples: ScanSample[] = [];
    const framePaths = new Map<number, string>();
    const history: { timeMs: number; newIdentityKeys: string[] }[] = [];
    let outcome: VideoFaceScanOutcome = 'budget_exhausted';
    let extractions = 0;
    let detections = 0;
    let decodeFailures = 0;

    try {
      const probe = await this.mediaRepository.probe(asset.originalPath);
      const durationMs = Math.round((probe.format.duration || 0) * 1000);
      if (durationMs <= 0) {
        outcome = 'decode_failed';
        return {
          outcome,
          durationMs,
          extractions,
          detections,
          frames,
          samples,
          identities: [],
          framePaths,
          tempDir,
          config: cfg,
          modelVersions,
          configHash,
        };
      }

      // Google-Photos-style MP4s can end with an audio-only tail: the container
      // duration overstates where video frames end, so tail seeks yield no
      // packets and ffmpeg exits 234 (AVERROR_INVALIDDATA). Plan samples against
      // the video stream's own duration when it is available and smaller.
      const videoStreamMs = await this.mediaRepository.getVideoStreamDurationMs(asset.originalPath);
      const sampleMs =
        videoStreamMs !== null && videoStreamMs > 0 && videoStreamMs < durationMs ? videoStreamMs : durationMs;

      const plan = planUniformSamples(sampleMs, cfg.framesBudget);
      // burst lookahead stays strictly inside this slot so adjacent samples never overlap
      const slotMs = Math.floor(sampleMs / plan.length);
      const windowMs = Math.min(cfg.sharpnessWindowMs, Math.max(0, Math.floor(slotMs * 0.75)));
      const stepSec = cfg.sharpnessStepMs / 1000;
      const maxCandidates = Math.max(1, cfg.sharpnessMaxCandidates);
      const burstEnabled = windowMs >= cfg.sharpnessStepMs;
      const chosenSharpnesses: number[] = [];
      let seenIdentityCount = 0;

      for (let planIndex = 0; planIndex < plan.length; planIndex++) {
        const point = plan[planIndex];
        if (Date.now() > deadline) {
          outcome = 'deadline';
          break;
        }

        const grabStart = Date.now();
        // blur-aware local window: decode a short burst and keep the sharpest
        // candidate so a camera pan at the planned timestamp doesn't poison
        // the sample (ML still sees exactly one frame per slot)
        let framePath: string | null = null;
        let actualSec: number | undefined;
        let frameSharpness: number | undefined;
        let candidateCount = 0;
        if (burstEnabled) {
          try {
            let candidates = await this.grabBurstCandidates(
              asset.originalPath,
              point.timeMs,
              windowMs,
              stepSec,
              maxCandidates,
              tempDir,
              `s${planIndex}`,
            );
            if (candidates.length > 0) {
              candidateCount = candidates.length;
              // extended-pan rescue: still motion-blurred relative to the run's
              // baseline → one bounded follow-up burst past the first window
              const maxSharpness = Math.max(...candidates.map((c) => c.sharpness));
              if (
                chosenSharpnesses.length >= EXTENDED_PAN_MIN_HISTORY &&
                maxSharpness > 0 &&
                maxSharpness < EXTENDED_PAN_MEDIAN_RATIO * median(chosenSharpnesses) &&
                Date.now() <= deadline
              ) {
                const lastActualMs = Math.round((candidates.at(-1)?.actualSec ?? point.timeMs / 1000) * 1000);
                const nextPointMs = plan[planIndex + 1]?.timeMs ?? sampleMs;
                const rescueWindowMs = Math.min(windowMs, nextPointMs - 150 - lastActualMs - cfg.sharpnessStepMs);
                if (rescueWindowMs >= cfg.sharpnessStepMs) {
                  const rescue = await this.grabBurstCandidates(
                    asset.originalPath,
                    lastActualMs + cfg.sharpnessStepMs,
                    rescueWindowMs,
                    stepSec,
                    maxCandidates,
                    tempDir,
                    `s${planIndex}r`,
                  );
                  if (rescue.length > 0) {
                    candidates = [...candidates, ...rescue];
                    candidateCount = candidates.length;
                  }
                }
              }
              const chosen = pickSharpCandidate(candidates);
              frameSharpness = chosen.sharpness;
              if (chosen.sharpness > 0) {
                chosenSharpnesses.push(chosen.sharpness);
              }
              framePath = chosen.path;
              actualSec = chosen.actualSec;
              for (const candidate of candidates) {
                if (candidate.path !== framePath) {
                  await rm(candidate.path, { force: true });
                }
              }
            }
          } catch (error) {
            this.logger.warn(`Burst grab failed at ${point.timeMs}ms for asset ${asset.id}, falling back: ${error}`);
          }
        }
        if (!framePath) {
          const fallbackPath = join(tempDir, `f-${point.timeMs}.jpg`);
          try {
            actualSec = await this.mediaRepository.grabVideoFrame(asset.originalPath, point.timeMs / 1000, fallbackPath);
            framePath = fallbackPath;
            candidateCount = 1;
            try {
              frameSharpness = await this.frameSharpness(framePath);
              if (frameSharpness > 0) {
                chosenSharpnesses.push(frameSharpness);
              }
            } catch {
              // ignore when sharpness cannot be scored (e.g. mocked unit test paths)
            }
          } catch (error) {
            this.logger.warn(`Frame grab failed at ${point.timeMs}ms for asset ${asset.id}: ${error}`);
          }
        }
        if (!framePath || actualSec === undefined) {
          decodeFailures += 1;
          samples.push({
            requestedMs: point.timeMs,
            timeMs: 0,
            grabMs: Date.now() - grabStart,
            mlMs: 0,
            detections: 0,
            failed: true,
          });
          if (decodeFailures >= MAX_DECODE_FAILURES) {
            outcome = 'decode_failed';
            break;
          }
          continue;
        }
        extractions += candidateCount || 1;

        const mlStart = Date.now();
        const result = await this.machineLearningRepository.detectFaces(framePath, machineLearning.facialRecognition);
        const mlMs = Date.now() - mlStart;
        const timeMs = Math.round(actualSec * 1000);
        detections += result.faces.length;

        // face-crop sharpness per detection (feeds exemplar ranking and the
        // sighting quality column); one grayscale decode for the whole frame
        let faceSharpnesses: (number | undefined)[] | undefined;
        if (result.faces.length > 0) {
          try {
            faceSharpnesses = await this.faceSharpnesses(framePath, result.faces);
          } catch {
            // keep undefined when frame cannot be decoded (e.g. mocked unit tests)
          }
        }

        framePaths.set(timeMs, framePath);
        frames.push({
          timeMs,
          detections: result.faces.map((face, faceIndex) => ({
            score: face.score,
            sizePx: Math.min(face.boundingBox.x2 - face.boundingBox.x1, face.boundingBox.y2 - face.boundingBox.y1),
            x1: Math.round(face.boundingBox.x1),
            y1: Math.round(face.boundingBox.y1),
            x2: Math.round(face.boundingBox.x2),
            y2: Math.round(face.boundingBox.y2),
            imageWidth: result.imageWidth,
            imageHeight: result.imageHeight,
            embedding: typeof face.embedding === 'string' ? (JSON.parse(face.embedding) as number[]) : face.embedding,
            sharpness: faceSharpnesses?.[faceIndex],
          })),
        });
        samples.push({
          requestedMs: point.timeMs,
          timeMs,
          grabMs: Date.now() - grabStart - mlMs,
          mlMs,
          detections: result.faces.length,
          failed: false,
          frameSharpness,
          candidates: candidateCount || undefined,
        });

        // incremental identity count feeds the run telemetry; the saturation
        // stop is NOT applied to uniform sampling — dense grids cover the
        // whole timeline by construction, and quiet stretches don't predict
        // later appearances (bench: identities arrived at 0:01–0:43)
        const count = groupDetections(frames, cfg).length;
        history.push({ timeMs, newIdentityKeys: count > seenIdentityCount ? ['new'] : [] });
        seenIdentityCount = count;
        void shouldStopForSaturation;
      }

      const identities = assignIdentityKeys(groupDetections(frames, cfg));
      return {
        outcome,
        durationMs,
        extractions,
        detections,
        frames,
        samples,
        identities,
        framePaths,
        tempDir,
        config: cfg,
        modelVersions,
        configHash,
      };
    } catch (error) {
      this.logger.error(`Video face scan loop failed for asset ${asset.id}: ${error}`);
      await rm(tempDir, { recursive: true, force: true });
      throw error;
    }
  }

  /**
  Decode one local burst of candidate frames and rank them by sharpness.
  Failed sharpness decodes score 0 so the picker falls back to candidate 0.
  */
  private async grabBurstCandidates(
    input: string,
    seekMs: number,
    windowMs: number,
    stepSec: number,
    maxCandidates: number,
    outputDir: string,
    prefix: string,
  ): Promise<{ path: string; actualSec: number; sharpness: number }[]> {
    const frames = await this.mediaRepository.grabVideoFrameBurst(
      input,
      seekMs / 1000,
      windowMs / 1000,
      stepSec,
      maxCandidates,
      outputDir,
      prefix,
    );
    const scored: { path: string; actualSec: number; sharpness: number }[] = [];
    for (const frame of frames) {
      let sharpness = 0;
      try {
        sharpness = await this.frameSharpness(frame.path);
      } catch {
        // keep 0: a decode hiccup shouldn't abort the slot
      }
      scored.push({ path: frame.path, actualSec: frame.actualSec, sharpness });
    }
    return scored;
  }

  /** Full-frame sharpness proxy: top-25% tile Laplacian variance at <=360px. */
  private async frameSharpness(framePath: string): Promise<number> {
    const { data, info } = await sharp(framePath)
      .greyscale()
      .resize({
        width: FRAME_SHARPNESS_MAX_SIDE,
        height: FRAME_SHARPNESS_MAX_SIDE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const [score] = await sharpnessPool.score([
      { luma: data, width: info.width, height: info.height, tileGrid: FRAME_SHARPNESS_TILE_GRID },
    ]);
    return score;
  }

  /** Per-detection face-crop sharpness normalized to the ArcFace input size (112x112). */
  private async faceSharpnesses(
    framePath: string,
    faces: { boundingBox: { x1: number; y1: number; x2: number; y2: number } }[],
  ): Promise<(number | undefined)[]> {
    const { data, info } = await sharp(framePath).greyscale().raw().toBuffer({ resolveWithObject: true });
    const crops = await Promise.all(
      faces.map(async (face): Promise<LaplacianJob | null> => {
        const left = Math.max(0, Math.min(info.width - 1, Math.round(face.boundingBox.x1)));
        const top = Math.max(0, Math.min(info.height - 1, Math.round(face.boundingBox.y1)));
        const right = Math.max(left, Math.min(info.width, Math.round(face.boundingBox.x2)));
        const bottom = Math.max(top, Math.min(info.height, Math.round(face.boundingBox.y2)));
        const width = right - left;
        const height = bottom - top;
        if (width < 3 || height < 3) {
          return null;
        }
        const crop = await sharp(data, { raw: { width: info.width, height: info.height, channels: 1 } })
          .extract({ left, top, width, height })
          .resize(FACE_SHARPNESS_SIZE, FACE_SHARPNESS_SIZE, { fit: 'fill' })
          .raw()
          .toBuffer();
        return { luma: crop, width: FACE_SHARPNESS_SIZE, height: FACE_SHARPNESS_SIZE };
      }),
    );

    // one batched roundtrip; keep positional alignment for the too-small crops
    const scored = await sharpnessPool.score(crops.filter((crop): crop is LaplacianJob => crop !== null));
    const scores = crops.map((crop) => (crop === null ? 0 : scored.shift()));
    return scores;
  }

  /**
  Publish one representative per matched global person: representatives matching
  the same existing person collapse to the best. Unmatched identities stay in
  video_face only (their embeddings feed the nightly VideoFaceRematch sweep) so
  unrecognized video bystanders never inflate asset_face/face_search or the
  recognition queue. Previously published rows that were not re-published are
  removed. Returns the number of published face rows.
  */
  private async publish(
    assetId: string,
    clusterGroupId: string,
    fileCreatedAt: Date,
    identities: VideoFaceIdentity[],
    idMap: Map<string, string>,
    previousPublished: string[],
    machineLearning: Awaited<ReturnType<typeof getConfig>>['machineLearning'],
  ): Promise<number> {
    const publishable = identities.filter((identity) => !identity.flagged);
    if (publishable.length === 0) {
      if (previousPublished.length > 0) {
        await this.personRepository.refreshFaces([], previousPublished, []);
      }
      return 0;
    }

    // match each representative against existing persons only
    const byPerson = new Map<string, VideoFaceIdentity[]>();
    const personOf = new Map<VideoFaceIdentity, string | null>();
    for (const identity of publishable) {
      let personGroupId: string | null;
      try {
        const [match] = await this.searchRepository.searchFaces({
          clusterGroupId,
          embedding: toPgVector(identity.bestEmbedding),
          maxDistance: machineLearning.facialRecognition.maxDistance,
          numResults: 1,
          hasPerson: true,
          minBirthDate: fileCreatedAt,
        });
        personGroupId = match?.personGroupId ?? null;
      } catch {
        personGroupId = null;
      }
      personOf.set(identity, personGroupId);
      if (personGroupId) {
        byPerson.set(personGroupId, [...(byPerson.get(personGroupId) ?? []), identity]);
      }
    }

    const chosen: VideoFaceIdentity[] = [];
    for (const group of byPerson.values()) {
      let best = group[0];
      for (const identity of group) {
        if (identity.bestQuality > best.bestQuality) {
          best = identity;
        }
      }
      chosen.push(best);
    }

    const facesToAdd: Parameters<typeof this.personRepository.refreshFaces>[0] = [];
    const embeddings: Parameters<typeof this.personRepository.refreshFaces>[2] = [];
    const faceIdByVideoFaceId = new Map<string, string>();
    for (const identity of chosen) {
      const faceId = this.cryptoRepository.randomUUID();
      const best = identity.sightings.find((s) => s.timeMs === identity.bestFrameMs) ?? identity.sightings[0];
      // persons matched at publish time are assigned inline — no recognition
      // queue involvement for video faces at all
      const personGroupId = personOf.get(identity) ?? null;
      facesToAdd.push({
        id: faceId,
        assetId,
        imageWidth: best.imageWidth,
        imageHeight: best.imageHeight,
        boundingBoxX1: best.x1,
        boundingBoxY1: best.y1,
        boundingBoxX2: best.x2,
        boundingBoxY2: best.y2,
        frameTimeMs: identity.bestFrameMs,
        personGroupId: personGroupId ?? undefined,
      });
      embeddings.push({ faceId, embedding: toPgVector(identity.bestEmbedding) });
      const videoFaceId = idMap.get(identity.identityKey);
      if (videoFaceId) {
        faceIdByVideoFaceId.set(videoFaceId, faceId);
      }
    }

    // remove rows published by a previous run that were not re-published
    const keep = new Set(faceIdByVideoFaceId.values());
    const toRemove = previousPublished.filter((faceId) => !keep.has(faceId));
    if (facesToAdd.length > 0 || toRemove.length > 0) {
      await this.personRepository.refreshFaces(facesToAdd, toRemove, embeddings);
    }

    for (const [videoFaceId, faceId] of faceIdByVideoFaceId) {
      await this.videoFaceRepository.linkAssetFace(videoFaceId, faceId);
    }

    return facesToAdd.length;
  }
}

function toPgVector(embedding: number[]): string {
  return `[${embedding.join(',')}]`;
}

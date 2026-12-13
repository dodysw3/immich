import { BadRequestException, Injectable } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { OnEvent, OnJob } from 'src/decorators.js';
import type {
  AiGeolocationCandidate,
  AiGeolocationDocument,
  AiGeolocationRun,
  AiGeolocationRunStatus,
  PlaceConfidence,
  ResolvedPlace,
  ReviewGeoGuessDto,
} from 'src/dtos/ai-geolocation.dto.js';
import { AiInterpretationDocument, type AiInterpretationRun } from 'src/dtos/ai-image-interpretation.dto.js';
import { AssetResponseDto, mapAsset } from 'src/dtos/asset-response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import {
  AssetFileType,
  AssetType,
  AssetVisibility,
  ImmichWorker,
  JobName,
  JobStatus,
  Permission,
  QueueName,
} from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AiGeolocationRepository } from 'src/repositories/ai-geolocation.repository.js';
import { AiImageInterpretationRepository } from 'src/repositories/ai-image-interpretation.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import type { ArgOf } from 'src/repositories/event.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { ResourceRepository } from 'src/repositories/resource.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { Resource } from 'src/resource-paths.js';
import { AiGeolocationResolver, type PlaceResolution } from 'src/services/ai-geolocation-resolver.js';
import { WikidataLookupError } from 'src/services/ai-geolocation-wikidata.client.js';
import { matchVisualMemory, runGeoGuess } from 'src/services/geo-guess.client.js';
import type { JobItem, JobOf } from 'src/types.js';
import { requireAccess } from 'src/utils/access.js';
import {
  AI_GEOLOCATION_PRIORITY,
  GEO_GUESS_MATCH_RULES,
  PLACE_CONFIDENCE_RANK,
  hasValue,
  isSamePlace,
  sameCameraSequence,
} from 'src/utils/ai-geolocation.js';
import { getAssetFile } from 'src/utils/asset.util.js';

const ELIGIBLE_VISIBILITY: ReadonlySet<AssetVisibility> = new Set([AssetVisibility.Archive, AssetVisibility.Timeline]);

/** Attempts per place name before the lookup is recorded as failed. */
const LOOKUP_ATTEMPTS = 3;
const LOOKUP_RETRY_DELAYS_MS = [2000, 8000];
const BACKFILL_SCAN_BATCH = 1000;
/** During a backfill each viewer's map is refreshed at most this often. */
const MAP_MARKER_INVALIDATION_INTERVAL_MS = 60_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const describeError = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Outcomes that settle an interpretation run for good; they are not looked up again. */
const SETTLED_STATUSES: ReadonlySet<AiGeolocationRunStatus> = new Set(['unresolved', 'ambiguous', 'too_coarse']);

// The most telling failure stands for the attempt.
const FAILURE_RANK: Record<'too_coarse' | 'ambiguous' | 'unresolved', number> = {
  too_coarse: 0,
  ambiguous: 1,
  unresolved: 2,
};

const runStartedAt = (run: AiInterpretationRun) => Date.parse(run.finishedAt ?? run.requestedAt);

type GeolocationAttempt = { runKey: string; candidates: AiGeolocationCandidate[] };

/**
The newest completed interpretation run that names a place confidently
enough, with its place names strongest first. Absent when no run qualifies,
in which case there is nothing to resolve and nothing to record.
*/
export const selectGeolocationAttempt = (
  interpretation: AiInterpretationDocument | null,
  minConfidence: PlaceConfidence,
): GeolocationAttempt | undefined => {
  const runs = Object.entries(interpretation?.runs ?? {}).toSorted(([, a], [, b]) => runStartedAt(b) - runStartedAt(a));
  for (const [runKey, run] of runs) {
    if (run.status !== 'completed' || !run.result) {
      continue;
    }

    // Array.prototype.toSorted is stable, so equal confidences keep their order of appearance
    const candidates = run.result.identifications
      .filter(
        (identification) =>
          identification.type === 'place' &&
          identification.name.trim() !== '' &&
          PLACE_CONFIDENCE_RANK[identification.confidence] >= PLACE_CONFIDENCE_RANK[minConfidence],
      )
      .toSorted((a, b) => PLACE_CONFIDENCE_RANK[b.confidence] - PLACE_CONFIDENCE_RANK[a.confidence])
      .map(({ name, confidence, basis }) => ({ name: name.trim(), confidence, basis: basis || undefined }));
    if (candidates.length > 0) {
      return { runKey, candidates };
    }
  }
  return undefined;
};

type GeoGuessMatches = Awaited<ReturnType<AiGeolocationRepository['getGeoGuessMatches']>>;

// Only one hop: an inferred copy must not seed another copy down a timeline.
export const selectGeoGuessMatch = (
  matches: GeoGuessMatches,
  target: Pick<AssetWithExif, 'fileCreatedAt' | 'exifInfo'>,
): ResolvedPlace | undefined => {
  const { nearDuplicate, cameraSequence } = GEO_GUESS_MATCH_RULES;
  const deltaMs = (match: GeoGuessMatches[number]) =>
    Math.abs(match.fileCreatedAt.getTime() - target.fileCreatedAt.getTime());
  const eligible = matches.filter((match) => {
    const { latitude, longitude, inferred, similarity } = match;
    if (
      !(Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180) ||
      !Number.isFinite(similarity) ||
      inferred?.provider === 'similar-photo'
    ) {
      return false;
    }
    const delta = deltaMs(match);
    return (
      (similarity >= nearDuplicate.minSimilarity && delta <= nearDuplicate.windowMs) ||
      (similarity >= cameraSequence.minSimilarity &&
        delta <= cameraSequence.windowMs &&
        sameCameraSequence(target, match))
    );
  });
  const best = eligible[0];
  if (!best || eligible.some((match) => !isSamePlace(best, match))) {
    return;
  }
  const prior = best.inferred && isSamePlace(best, best.inferred) ? best.inferred : undefined;
  return {
    provider: 'similar-photo',
    kind: prior?.kind ?? 'site',
    name: prior?.name ?? 'Matching photo',
    latitude: best.latitude,
    longitude: best.longitude,
    similarity: best.similarity,
    timeDeltaSeconds: deltaMs(best) / 1000,
    matchRule: best.similarity >= nearDuplicate.minSimilarity ? 'near-duplicate' : 'camera-sequence',
  };
};

type VisualMatches = Awaited<ReturnType<typeof matchVisualMemory>>;

// A geographically consistent set of local correspondences is stronger than
// CLIP resemblance. A burst, RAW/JPEG pair or a lone view still needs review.
export function selectVisualMemory(matches: VisualMatches, rejected: { latitude: number; longitude: number }[]) {
  const ranked = matches
    .filter((row) => Math.abs(row.latitude) <= 90 && Math.abs(row.longitude) <= 180 && (!row.inferred || row.confirmed))
    .toSorted((a, b) => b.inliers * b.coverage * b.ratio - a.inliers * a.coverage * a.ratio);
  const best = ranked[0];
  if (!best || ranked.some((row) => !isSamePlace(best, row)) || rejected.some((pin) => isSamePlace(best, pin))) {
    return;
  }
  const { latitude, longitude, similarity, inferred, inliers } = best;
  const label = [best.city, best.state, best.country].filter(Boolean).join(', ');
  const name = (inferred && isSamePlace(best, inferred) ? inferred.name : label || 'Matching photo').slice(0, 300);
  const description = `Visual memory: ${ranked.length} matching photo(s). ${inliers} aligned details across ${Math.round(best.coverage * 100)}% of the frame in the strongest match.`;
  const pin = { name, latitude, longitude, description };
  const times = ranked.map((row) => row.fileCreatedAt.getTime());
  if (Math.max(...times) - Math.min(...times) < 60_000) {
    return { candidate: pin };
  }
  const resolution: ResolvedPlace = {
    ...pin,
    provider: 'similar-photo',
    kind: 'site',
    matchRule: 'visual-memory',
    similarity,
    visualReferences: ranked.length,
    visualInliers: inliers,
  };
  return { resolution };
}

type AssetWithExif = NonNullable<Awaited<ReturnType<AssetRepository['getById']>>>;
type ResolutionFailure = Exclude<PlaceResolution, { outcome: 'resolved' }>;
type ResolutionWithCandidate = { outcome: 'resolved'; place: ResolvedPlace; candidate: AiGeolocationCandidate };
type FailedResolution = ResolutionFailure & { candidate: AiGeolocationCandidate };
type AppliedRun = [runKey: string, run: AiGeolocationRun & { resolution: ResolvedPlace }];

const isFailure = (outcome: PlaceResolution): outcome is ResolutionFailure => outcome.outcome !== 'resolved';

// A name this feature wrote is cleared, but only while nobody has changed it since.
const clearIfUnchanged = (value: string | null, written?: string): string | null | undefined =>
  written !== undefined && value === written ? null : undefined;

/**
Fills an asset's missing location from the place its AI interpretation
names, and keeps that location attributable and undoable. The coordinates go
to the database only, unlocked: they are an inference, not file data, so a
real location from the file or the user always wins.
*/
@Injectable()
export class AiGeolocationService {
  private logger: LoggingRepository;
  private readonly mapMarkerInvalidatedAt = new Map<string, number>();

  constructor(
    logger: LoggingRepository,
    private configRepository: ConfigRepository,
    private assetRepository: AssetRepository,
    private geolocationRepository: AiGeolocationRepository,
    private interpretationRepository: AiImageInterpretationRepository,
    private mapRepository: MapRepository,
    private resolver: AiGeolocationResolver,
    private jobRepository: JobRepository,
    private resourceRepository: ResourceRepository,
    private websocketRepository: WebsocketRepository,
    private accessRepository: AccessRepository,
  ) {
    logger.setContext(AiGeolocationService.name);
    this.logger = logger;
  }

  // Explicit, per-photo opt-in. Automatic preview/backfill never runs Pi.
  @OnJob({ name: JobName.AssetGeoGuess, queue: QueueName.AiGeolocation })
  async handleGeoGuess({ id, ownerId }: JobOf<JobName.AssetGeoGuess>): Promise<JobStatus> {
    this.logger.log(`Geo-guess processing ${id}`);
    const asset = await this.assetRepository.getById(id, { exifInfo: true, files: true });
    if (
      !this.configRepository.getEnv().aiGeolocation.enabled ||
      !asset ||
      asset.ownerId !== ownerId ||
      asset.type !== AssetType.Image ||
      asset.deletedAt ||
      !ELIGIBLE_VISIBILITY.has(asset.visibility)
    ) {
      this.logger.log(`Geo-guess completed ${id}: skipped (disabled or ineligible)`);
      return JobStatus.Skipped;
    }

    const key = randomBytes(32).toString('hex');
    const run: Omit<AiGeolocationRun, 'updatedAt'> = {
      source: 'geo-guess',
      status: 'error',
      resolvedAt: new Date().toISOString(),
    };
    try {
      const document = await this.geolocationRepository.get(id);
      if (hasVerdict(document)) {
        throw new Error('AI location previously removed or superseded');
      }
      const exif = asset.exifInfo;
      if (
        hasValue(exif?.latitude) ||
        hasValue(exif?.longitude) ||
        exif?.lockedProperties?.some((key) => key === 'latitude' || key === 'longitude')
      ) {
        throw new Error('Coordinates already present or locked');
      }
      const matches = await this.geolocationRepository.getGeoGuessMatches(id, ownerId, asset.fileCreatedAt);
      run.resolution = selectGeoGuessMatch(matches, asset);
      if (run.resolution) {
        this.logger.log(
          `Geo-guess ${id}: reusing matching photo (rule=${run.resolution.matchRule}, similarity=${run.resolution.similarity}, delta=${run.resolution.timeDeltaSeconds}s)`,
        );
      }
      const attempt = run.resolution
        ? undefined
        : selectGeolocationAttempt(await this.interpretationRepository.get(id), 'high');
      if (attempt) {
        this.logger.log(`Geo-guess ${id}: resolving high-confidence interpretation`);
        run.interpretationRunKey = attempt.runKey;
        run.candidate = attempt.candidates[0];
        const existing = document?.runs[attempt.runKey];
        if (existing?.resolution && existing.candidate?.confidence === 'high') {
          run.resolution = existing.resolution;
          run.candidate = existing.candidate;
        } else {
          try {
            const outcome = await this.resolveCandidates(attempt.candidates);
            run.candidate = outcome.candidate;
            if (outcome.outcome === 'resolved') {
              run.resolution = outcome.place;
            } else {
              run.lookupFailure = outcome.outcome;
            }
          } catch (error) {
            if (!(error instanceof WikidataLookupError)) {
              throw error;
            }
            run.lookupFailure = error.code;
          }
        }
      }
      if (!run.resolution) {
        if (run.lookupFailure) {
          this.logger.log(`Geo-guess ${id}: place lookup ${run.lookupFailure}, checking visual memory`);
        }
        const preview = getAssetFile(asset.files ?? [], AssetFileType.Preview, { isEdited: false });
        if (!preview) {
          throw new Error('Generated preview is unavailable');
        }
        const { visualMemory, ...hints } = await this.geolocationRepository.getGeoGuessHints(
          id,
          ownerId,
          asset.fileCreatedAt,
        );
        if (visualMemory?.length) {
          const rejected = Object.values(document?.runs ?? {}).flatMap(
            (previous) => previous.candidates?.filter((pin) => pin.decision === 'rejected') ?? [],
          );
          this.logger.log(`Geo-guess ${id}: checking ${visualMemory.length} visual memory references`);
          const matches = await matchVisualMemory(preview.path, visualMemory).catch(() => {
            this.logger.warn(`Geo-guess ${id}: local visual matcher unavailable, falling back to Pi`);
            return [];
          });
          const memory = selectVisualMemory(matches, rejected);
          if (memory) {
            run.model = 'visual-memory/sift-ransac-v1';
          }
          if (memory?.candidate) {
            await this.geolocationRepository.record(id, key, {
              ...run,
              status: 'ambiguous',
              candidates: [memory.candidate],
              error: 'Visual memory needs confirmation from another capture time.',
            });
            this.logger.log(`Geo-guess completed ${id}: visual memory candidate awaiting review`);
            await this.notifyLocationChange(id, ownerId, 'geo-guess').catch((error) =>
              this.logger.warn(`Geo-guess notification failed for ${id}: ${describeError(error)}`),
            );
            return JobStatus.Success;
          }
          if (memory?.resolution) {
            run.resolution = memory.resolution;
            this.logger.log(
              `Geo-guess ${id}: visual memory verified ${matches.length} references, ${memory.resolution.visualInliers} inliers`,
            );
          }
        }
        if (!run.resolution) {
          this.logger.log(
            `Geo-guess ${id}: starting Pi (look=${hints.SIMILAR_LOOK_LOCATION.length}, time=${hints.SIMILAR_TIME_LOCATION.length})`,
          );
          const result = await runGeoGuess(preview.path, {
            ...hints,
            INTERPRETED_PLACE: run.candidate?.name,
            camera: exif?.model && exif.focalLength ? { model: exif.model, focalLength: exif.focalLength } : undefined,
          });
          run.model = result.model;
          if (result.geometry) {
            run.geometry = result.geometry;
            this.logger.log(
              `Geo-guess ${id}: skyline fit (${result.geometry.anchors.length} anchors, radius=${result.geometry.radiusMeters}m, rms=${result.geometry.rmsDegrees}°)`,
            );
          }
          if (
            result.confidence !== 'Exact' ||
            result.latitude === null ||
            result.longitude === null ||
            result.place.toLowerCase() === 'unknown'
          ) {
            if (result.candidates?.length) {
              await this.geolocationRepository.record(id, key, {
                ...run,
                status: 'ambiguous',
                candidates: result.candidates,
                error: result.reason,
              });
              this.logger.log(`Geo-guess completed ${id}: ${result.candidates.length} candidates awaiting review`);
              try {
                await this.notifyLocationChange(id, ownerId, 'geo-guess');
              } catch (error) {
                this.logger.warn(`Geo-guess notification failed for ${id}: ${describeError(error)}`);
              }
              return JobStatus.Success;
            }
            run.status = result.confidence === 'City/Region Only' ? 'too_coarse' : 'unresolved';
            throw new Error(`${result.confidence}: ${result.reason}`);
          }
          run.resolution = {
            provider: 'pi',
            kind: 'site',
            name: result.place,
            latitude: result.latitude,
            longitude: result.longitude,
            description: result.reason,
          };
        }
      }
      await this.geolocationRepository.record(id, key, { ...run, status: 'preview' });
      if (!(await this.applyResolution(asset, key, run.resolution, 'geo-guess'))) {
        throw new Error('Asset changed or coordinates no longer empty and unlocked');
      }
    } catch (error) {
      run.error = describeError(error).slice(0, 1000) || 'Unknown geo-guess error';
      await this.geolocationRepository.record(id, key, run);
      this.logger.warn(`Geo-guess completed ${id}: ${run.status} (attempt ${key})`);
      return run.status === 'error' ? JobStatus.Failed : JobStatus.Skipped;
    }
    this.logger.log(`Geo-guess completed ${id}: applied (${run.resolution.provider})`);
    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetGeolocate, queue: QueueName.AiGeolocation })
  async handleGeolocate({ id, source = 'backfill' }: JobOf<JobName.AssetGeolocate>): Promise<JobStatus> {
    const config = this.configRepository.getEnv().aiGeolocation;
    if (!config.enabled) {
      return JobStatus.Skipped;
    }

    const asset = await this.assetRepository.getById(id, { exifInfo: true });
    if (!asset || asset.deletedAt || !ELIGIBLE_VISIBILITY.has(asset.visibility)) {
      return JobStatus.Skipped;
    }

    const document = await this.geolocationRepository.get(id);
    // a removed or superseded location stays that way for the asset
    if (hasVerdict(document)) {
      return JobStatus.Skipped;
    }

    // never touch a location the asset already has
    if (hasValue(asset.exifInfo?.latitude) && hasValue(asset.exifInfo?.longitude)) {
      return JobStatus.Skipped;
    }

    const attempt = selectGeolocationAttempt(await this.interpretationRepository.get(id), config.minConfidence);
    if (!attempt) {
      return JobStatus.Skipped;
    }

    const existing = document?.runs[attempt.runKey];
    if (existing && SETTLED_STATUSES.has(existing.status)) {
      return JobStatus.Skipped;
    }
    if (existing?.resolution) {
      // a resolution is only ever looked up once; preview mode has nothing to add to it
      if (config.mode === 'preview') {
        return JobStatus.Skipped;
      }
      await this.applyResolution(asset, attempt.runKey, existing.resolution, existing.source);
      return JobStatus.Success;
    }

    const resolvedAt = new Date().toISOString();
    try {
      const outcome = await this.resolveCandidates(attempt.candidates);
      if (outcome.outcome !== 'resolved') {
        await this.geolocationRepository.record(id, attempt.runKey, {
          status: outcome.outcome,
          candidate: outcome.candidate,
          source,
          resolvedAt,
        });
        return JobStatus.Success;
      }

      // recorded before it is written: should the write be interrupted, apply mode
      // later converts the preview without another lookup
      await this.geolocationRepository.record(id, attempt.runKey, {
        status: 'preview',
        candidate: outcome.candidate,
        resolution: outcome.place,
        source,
        resolvedAt,
      });
      if (config.mode === 'apply') {
        await this.applyResolution(asset, attempt.runKey, outcome.place, source);
      }
      return JobStatus.Success;
    } catch (error) {
      if (!(error instanceof WikidataLookupError)) {
        throw error;
      }

      this.logger.warn(`AI geolocation lookup failed for ${id}: ${error.message}`);
      await this.geolocationRepository.record(id, attempt.runKey, {
        status: 'error',
        candidate: attempt.candidates[0],
        source,
        resolvedAt,
        error: error.message,
      });
      return JobStatus.Success;
    }
  }

  @OnJob({ name: JobName.AssetGeolocationQueueAll, queue: QueueName.AiGeolocation })
  async handleQueueAll(): Promise<JobStatus> {
    const config = this.configRepository.getEnv().aiGeolocation;
    if (!config.enabled) {
      return JobStatus.Skipped;
    }

    let after: string | undefined;
    let queued = 0;
    // the asset id is the job id, so a repeated backfill adds nothing for assets already queued
    for (;;) {
      const ids = await this.geolocationRepository.findBackfillBatch({
        after,
        limit: BACKFILL_SCAN_BATCH,
        minConfidence: config.minConfidence,
      });
      if (ids.length > 0) {
        await this.jobRepository.queueAll(
          ids.map((id): JobItem => ({
            name: JobName.AssetGeolocate,
            data: { id, source: 'backfill', priority: AI_GEOLOCATION_PRIORITY.backfill },
          })),
        );
      }
      queued += ids.length;
      if (ids.length < BACKFILL_SCAN_BATCH) {
        break;
      }
      after = ids.at(-1);
    }

    this.logger.log(`Queued ${queued} AI geolocation attempt(s)`);
    return JobStatus.Success;
  }

  // Metadata extraction writes the file's location over every unlocked value,
  // which for a file without GPS empties the one this feature applied. This
  // follows each extraction and settles the record against what is left.
  @OnEvent({ name: 'AssetMetadataExtracted', workers: [ImmichWorker.Microservices] })
  async onAssetMetadataExtracted({ assetId }: ArgOf<'AssetMetadataExtracted'>): Promise<void> {
    const config = this.configRepository.getEnv().aiGeolocation;
    if (!config.enabled) {
      return;
    }

    try {
      const document = await this.geolocationRepository.get(assetId);
      const applied = appliedRuns(document);
      if (applied.length === 0) {
        return;
      }

      const asset = await this.assetRepository.getById(assetId, { exifInfo: true });
      if (!asset) {
        return;
      }

      const { latitude, longitude } = asset.exifInfo ?? {};
      for (const [runKey, run] of applied) {
        if (!hasValue(latitude) || !hasValue(longitude)) {
          if (
            (config.mode === 'apply' || run.source === 'geo-guess') &&
            !asset.deletedAt &&
            ELIGIBLE_VISIBILITY.has(asset.visibility)
          ) {
            await this.applyResolution(asset, runKey, run.resolution, 'interpretation');
          }
        } else if (!isSamePlace({ latitude, longitude }, run.resolution)) {
          // the file or the user supplied a location of its own
          await this.geolocationRepository.updateRun(assetId, runKey, { status: 'superseded' });
        }
      }
    } catch (error) {
      // never fail the extraction over the repair
      this.logger.warn(`AI geolocation repair failed for ${assetId}: ${describeError(error)}`);
    }
  }

  async review(auth: AuthDto, id: string, dto: ReviewGeoGuessDto): Promise<AssetResponseDto> {
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetUpdate, ids: [id] });
    const asset = await this.assetRepository.getById(id, { exifInfo: true });
    if (!asset || asset.ownerId !== auth.user.id) {
      throw new BadRequestException('Only the owner can review locations');
    }
    const { index, runKey, action } = dto;
    const document = await this.geolocationRepository.get(id);
    const pin = document?.runs[runKey]?.candidates?.[index];
    if (!pin || pin.decision) {
      throw new BadRequestException('Location candidate unavailable');
    }
    const written = action === 'accept' ? await this.reverseGeocode(pin) : {};
    if (!(await this.geolocationRepository.applyIfEmpty(id, asset.ownerId, runKey, written, { index, action }))) {
      throw new BadRequestException('Candidate or location changed or locked');
    }
    this.logger.log(`Geo-guess ${id}: ${action} candidate ${index} of ${runKey}`);
    if (action === 'accept') {
      await this.notifyLocationChange(id, asset.ownerId, 'geo-guess');
    } else {
      this.resourceRepository.send({ userIds: [asset.ownerId], changed: [Resource.asset({ id })] });
    }
    return this.updatedAsset(auth, id);
  }

  async remove(auth: AuthDto, id: string): Promise<AssetResponseDto> {
    // works while the feature is disabled: a location it applied must always be removable
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetUpdate, ids: [id] });

    const asset = await this.assetRepository.getById(id, { exifInfo: true });
    const current = asset && currentAppliedRun(asset, await this.geolocationRepository.get(id));
    if (!asset || !current) {
      throw new BadRequestException('This asset has no AI-inferred location');
    }

    const [, run] = current;
    const exif = asset.exifInfo!;
    await this.assetRepository.upsertExif({
      exif: {
        assetId: id,
        latitude: null,
        longitude: null,
        city: clearIfUnchanged(exif.city, run.written?.city),
        state: clearIfUnchanged(exif.state, run.written?.state),
        country: clearIfUnchanged(exif.country, run.written?.country),
      },
      lockedPropertiesBehavior: 'skip',
    });
    await this.geolocationRepository.updateRuns(id, (candidate) =>
      candidate.status === 'applied' ? { ...candidate, status: 'removed' } : undefined,
    );
    await this.notifyLocationChange(id, asset.ownerId, 'interpretation');

    return this.updatedAsset(auth, id);
  }

  private async updatedAsset(auth: AuthDto, id: string) {
    const [updated] = await this.assetRepository.getByIdsWithAllRelationsButStacks([id], auth.user.id);
    if (!updated) {
      throw new BadRequestException('Asset not found');
    }
    return mapAsset(updated, { auth });
  }

  // Tries the place names strongest first and takes the first that resolves to
  // a usable place; a failure is retried here, so one slow lookup costs no job.
  private async resolveCandidates(
    candidates: AiGeolocationCandidate[],
  ): Promise<ResolutionWithCandidate | FailedResolution> {
    let failure: FailedResolution | undefined;
    for (const candidate of candidates) {
      const outcome = await this.resolveWithRetry(candidate.name);
      if (!isFailure(outcome)) {
        return { outcome: 'resolved', place: outcome.place, candidate };
      }
      if (!failure || FAILURE_RANK[outcome.outcome] < FAILURE_RANK[failure.outcome]) {
        failure = { ...outcome, candidate };
      }
    }
    return failure!;
  }

  private async resolveWithRetry(name: string): Promise<PlaceResolution> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.resolver.resolve(name);
      } catch (error) {
        const retryable = error instanceof WikidataLookupError && error.retryable;
        if (!retryable || attempt >= LOOKUP_ATTEMPTS) {
          throw error;
        }
        this.logger.debug(`Retrying AI geolocation lookup for "${name}" (attempt ${attempt + 1})`);
        await sleep(LOOKUP_RETRY_DELAYS_MS[attempt - 1]);
      }
    }
  }

  // Writes a recorded resolution to the asset, without locking it and without
  // touching the sidecar, then marks the run applied.
  private async reverseGeocode({ latitude, longitude }: Pick<ResolvedPlace, 'latitude' | 'longitude'>) {
    const geo = await this.mapRepository.reverseGeocode({ latitude, longitude });
    return { city: geo.city ?? undefined, state: geo.state ?? undefined, country: geo.country ?? undefined };
  }

  private async applyResolution(
    asset: AssetWithExif,
    runKey: string,
    resolution: ResolvedPlace,
    source: AiGeolocationRun['source'],
  ): Promise<boolean> {
    const locked = asset.exifInfo?.lockedProperties ?? [];
    if (locked.includes('latitude') || locked.includes('longitude')) {
      // the resolution stays recorded, so the preview report still shows it
      await this.geolocationRepository.updateRun(asset.id, runKey, {
        error: 'The coordinates are locked, so the location was not written',
      });
      return false;
    }

    const written = await this.reverseGeocode(resolution);
    if (!(await this.geolocationRepository.applyIfEmpty(asset.id, asset.ownerId, runKey, written))) {
      return false;
    }
    try {
      await this.notifyLocationChange(asset.id, asset.ownerId, source);
    } catch (error) {
      // Notification failure must not turn committed provenance into an error.
      this.logger.warn(`AI location notification failed for ${asset.id}: ${describeError(error)}`);
    }
    return true;
  }

  private async notifyLocationChange(
    assetId: string,
    ownerId: string,
    source: AiGeolocationRun['source'],
  ): Promise<void> {
    if (source === 'backfill') {
      // a sweep would otherwise storm open viewers, and the sync stream already
      // carries every change; each viewer's map is simply refreshed now and then
      const last = this.mapMarkerInvalidatedAt.get(ownerId) ?? 0;
      if (Date.now() - last < MAP_MARKER_INVALIDATION_INTERVAL_MS) {
        return;
      }
      this.mapMarkerInvalidatedAt.set(ownerId, Date.now());
      this.resourceRepository.send({ userIds: [ownerId], changed: [Resource.mapMarkers()] });
      return;
    }

    // what a manual location edit sends
    this.resourceRepository.send({
      userIds: [ownerId],
      changed: [Resource.asset({ id: assetId }), Resource.mapMarkers()],
    });
    const [asset] = await this.assetRepository.getByIdsWithAllRelationsButStacks([assetId], ownerId);
    if (asset) {
      this.websocketRepository.clientSend(
        'on_asset_update',
        ownerId,
        mapAsset(asset, { auth: { user: { id: ownerId } } as AuthDto }),
      );
    }
  }
}

const hasVerdict = (document: AiGeolocationDocument | null) =>
  Object.values(document?.runs ?? {}).some((run) => run.status === 'removed' || run.status === 'superseded');

const appliedRuns = (document: AiGeolocationDocument | null): AppliedRun[] =>
  Object.entries(document?.runs ?? {}).filter(
    (entry): entry is AppliedRun => entry[1].status === 'applied' && entry[1].resolution !== undefined,
  );

// The applied run whose coordinates the asset carries right now.
const currentAppliedRun = (asset: AssetWithExif, document: AiGeolocationDocument | null): AppliedRun | undefined => {
  const { latitude, longitude } = asset.exifInfo ?? {};
  if (!hasValue(latitude) || !hasValue(longitude)) {
    return undefined;
  }
  return appliedRuns(document).find(([, run]) => isSamePlace({ latitude, longitude }, run.resolution));
};

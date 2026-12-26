import { Injectable } from '@nestjs/common';
import { OnJob } from 'src/decorators.js';
import { BulkIdErrorReason, BulkIdResponseDto, BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import { MapAsset, mapAsset } from 'src/dtos/asset-response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import type { MachineLearningConfig } from 'src/dtos/config.dto.js';
import { DuplicateResolveDto, DuplicateResolveGroupDto, DuplicateResponseDto } from 'src/dtos/duplicate.dto.js';
import {
  AssetStatus,
  AssetType,
  AssetVisibility,
  DatabaseLock,
  JobName,
  JobStatus,
  Permission,
  QueueName,
} from 'src/enum.js';
import type { VideoDuplicateCandidateRow, VideoNearDupSource } from 'src/repositories/duplicate.repository.js';
import { AssetDuplicateResult } from 'src/repositories/search.repository.js';
import { Resource } from 'src/resource-paths.js';
import { BaseService } from 'src/services/base.service.js';
import type { JobOf } from 'src/types.js';
import { ocrTokenBagDiff } from 'src/utils/duplicate-ocr.js';
import {
  dHash9x8Gray,
  meanAdjacentHamming,
  passesVideoCheapGate,
  pcmToEnvelope,
  scoreVideoDuplicatePair,
  type VideoDuplicateMeta,
  type VideoFingerprint,
} from 'src/utils/duplicate-video.js';
import { suggestDuplicateKeepAssetIds } from 'src/utils/duplicate.js';
import { batched, isDuplicateDetectionEnabled, isOcrEnabled } from 'src/utils/misc.js';

// Bound the ffmpeg verification work per video asset: after the cheap gate,
// candidates are ordered by CLIP distance and only this many get fingerprints.
const VIDEO_NEAR_DUP_MAX_VERIFICATIONS = 16;
const VIDEO_NEAR_DUP_FRAMES = 8;
const VIDEO_NEAR_DUP_MAX_AUDIO_SEC = 600;

type ResolveRequest = {
  assetUpdate: {
    isFavorite?: boolean;
    visibility?: AssetVisibility;
  };

  exifUpdate: {
    rating?: number;
    latitude?: number;
    longitude?: number;
    description?: string;
  };

  mergedAlbumIds: string[];

  mergedTagIds: string[];

  mergedTagValues: string[];
};

const uniqueNonEmptyLines = (values: Array<string | null | undefined>): string[] => {
  const unique = new Set<string>();
  const lines: string[] = [];
  for (const value of values) {
    if (!value) {
      continue;
    }
    for (const line of value.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || unique.has(trimmed)) {
        continue;
      }
      unique.add(trimmed);
      lines.push(trimmed);
    }
  }
  return lines;
};

const getUniqueCoordinate = (assets: MapAsset[], key: 'latitude' | 'longitude'): number | null => {
  const values = assets
    .map((asset) => asset.exifInfo?.[key])
    .filter((value): value is number => Number.isFinite(value));

  if (values.length === 0) {
    return null;
  }

  const unique = new Set(values);
  return unique.size === 1 ? [...unique][0] : null;
};

const toVideoDuplicateMeta = (row: VideoNearDupSource | VideoDuplicateCandidateRow): VideoDuplicateMeta => ({
  id: 'assetId' in row ? row.assetId : row.id,
  originalFileName: row.originalFileName,
  durationMs: row.durationMs,
  localDateTime: row.localDateTime,
  width: row.width,
  height: row.height,
  fps: row.fps ?? null,
  checksumHex: row.checksumHex,
});

@Injectable()
export class DuplicateService extends BaseService {
  async getDuplicates(auth: AuthDto): Promise<DuplicateResponseDto[]> {
    // Clean up singleton groups (assets that are the only member of their duplicate group)
    await this.duplicateRepository.cleanupSingletonGroups(auth.user.id);

    const duplicates = await this.duplicateRepository.getAll(auth.user.id);
    return duplicates.map(({ duplicateId, assets }) => {
      const mappedAssets = assets.map((asset) => mapAsset(asset, { auth }));
      return {
        duplicateId,
        assets: mappedAssets,
        suggestedKeepAssetIds: suggestDuplicateKeepAssetIds(mappedAssets),
      };
    });
  }

  async delete(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.DuplicateDelete, ids: [id] });
    await this.duplicateRepository.delete(auth.user.id, id);
    this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.duplicates()] });
  }

  async deleteAll(auth: AuthDto, dto: BulkIdsDto) {
    await this.requireAccess({ auth, permission: Permission.DuplicateDelete, ids: dto.ids });
    await this.duplicateRepository.deleteAll(auth.user.id, dto.ids);
    this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.duplicates()] });
  }

  async resolve(auth: AuthDto, dto: DuplicateResolveDto) {
    const duplicateIds = dto.groups.map(({ duplicateId }) => duplicateId);

    await this.requireAccess({ auth, permission: Permission.DuplicateDelete, ids: duplicateIds });

    const results: BulkIdResponseDto[] = [];

    for (const group of dto.groups) {
      try {
        results.push(await this.resolveGroup(auth, group));
      } catch (error: Error | any) {
        this.logger.error(`Error resolving duplicate group ${group.duplicateId}: ${error}`, error?.stack);
        results.push({ id: group.duplicateId, success: false, error: BulkIdErrorReason.UNKNOWN });
      }
    }

    if (results.some(({ success }) => success)) {
      this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.duplicates()] });
    }

    return results;
  }

  private async resolveGroup(auth: AuthDto, group: DuplicateResolveGroupDto): Promise<BulkIdResponseDto> {
    const { duplicateId, keepAssetIds, trashAssetIds } = group;

    const duplicateGroup = await this.duplicateRepository.get(auth.user.id, duplicateId);
    if (!duplicateGroup) {
      return { id: duplicateId, success: false, error: BulkIdErrorReason.NOT_FOUND };
    }

    const groupAssetIds = new Set(duplicateGroup.assets.map((a) => a.id));

    // ignore/skip asset IDs not in the group
    const idsToKeep = keepAssetIds.filter((id) => groupAssetIds.has(id));
    const idsToTrash = trashAssetIds.filter((id) => groupAssetIds.has(id));

    for (const assetId of groupAssetIds) {
      if (idsToKeep.includes(assetId) && idsToTrash.includes(assetId)) {
        return {
          id: duplicateId,
          success: false,
          error: BulkIdErrorReason.VALIDATION,
          errorMessage: 'An asset cannot be in both keepAssetIds and trashAssetIds',
        };
      }

      if (!idsToKeep.includes(assetId) && !idsToTrash.includes(assetId)) {
        return {
          id: duplicateId,
          success: false,
          error: BulkIdErrorReason.VALIDATION,
          errorMessage: 'Every asset must be in either keepAssetIds or trashAssetIds',
        };
      }
    }

    if (idsToTrash.length > 0) {
      const ids = await this.checkAccess({ auth, permission: Permission.AssetDelete, ids: idsToTrash });
      if (ids.size !== idsToTrash.length) {
        return {
          id: duplicateId,
          success: false,
          error: BulkIdErrorReason.NO_PERMISSION,
          errorMessage: 'No permission to delete assets',
        };
      }
    }

    // Only merge metadata into the keeper when exactly one asset can absorb trashed duplicates.
    if (idsToKeep.length === 1 && idsToTrash.length > 0) {
      const assetAlbumMap = await this.albumRepository.getByAssetIds(auth.user.id, [...groupAssetIds]);

      const { assetUpdate, exifUpdate, mergedAlbumIds, mergedTagIds, mergedTagValues } = this.getSyncMergeResult(
        duplicateGroup.assets,
        assetAlbumMap,
      );

      if (mergedAlbumIds.length > 0) {
        const allowedAlbumIds = await this.checkAccess({
          auth,
          permission: Permission.AlbumAssetCreate,
          ids: mergedAlbumIds,
        });

        const allowedShareIds = await this.checkAccess({
          auth,
          permission: Permission.AssetShare,
          ids: idsToKeep,
        });

        if (allowedAlbumIds.size > 0 && allowedShareIds.size > 0) {
          await this.albumRepository.addAssetIdsToAlbums(
            [...allowedAlbumIds].flatMap((albumId) => [...allowedShareIds].map((assetId) => ({ albumId, assetId }))),
          );
          await Promise.all(
            [...allowedAlbumIds].map(async (albumId) => {
              const userIds = await this.albumRepository.getUserIds(albumId);
              this.resourceRepository.send({ userIds, changed: [Resource.album({ id: albumId })] });
            }),
          );
        }
      }

      if (mergedTagIds.length > 0) {
        const allowedTagIds = await this.checkAccess({
          auth,
          permission: Permission.TagAsset,
          ids: mergedTagIds,
        });

        if (allowedTagIds.size > 0) {
          await Promise.all(
            idsToKeep.map((assetId) => this.tagRepository.replaceAssetTags(assetId, [...allowedTagIds])),
          );

          await this.assetRepository.updateAllExif(idsToKeep, { tags: mergedTagValues });
          this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.tags()] });
        }
      }

      const hasExifUpdate = Object.keys(exifUpdate).length > 0;
      const hasTagUpdate = mergedTagIds.length > 0;

      if (hasExifUpdate) {
        await this.assetRepository.updateAllExif(idsToKeep, exifUpdate);
      }

      if (hasExifUpdate || hasTagUpdate) {
        await this.jobRepository.queueAll(idsToKeep.map((id) => ({ name: JobName.SidecarWrite, data: { id } })));
      }

      await this.assetRepository.updateAll(idsToKeep, { duplicateId: null, ...assetUpdate });
    } else if (idsToKeep.length > 0) {
      await this.assetRepository.updateAll(idsToKeep, { duplicateId: null });
    }

    if (idsToTrash.length > 0) {
      // TODO: this is duplicated with AssetService.deleteAssets
      const { trash } = await this.getConfig({ withCache: true });
      const isForce = !trash.enabled;

      await this.assetRepository.updateAll(idsToTrash, {
        deletedAt: new Date(),
        status: isForce ? AssetStatus.Deleted : AssetStatus.Trashed,
        duplicateId: null,
      });

      await this.eventRepository.emit(isForce ? 'AssetDeleteAll' : 'AssetTrashAll', {
        assetIds: idsToTrash,
        userId: auth.user.id,
      });
    }

    return { id: duplicateId, success: true };
  }

  private getSyncMergeResult(assets: MapAsset[], assetAlbumMap: Map<string, string[]> = new Map()): ResolveRequest {
    const response: ResolveRequest = {
      mergedAlbumIds: [],
      mergedTagIds: [],
      mergedTagValues: [],
      assetUpdate: {},
      exifUpdate: {},
    };

    response.assetUpdate.isFavorite = assets.some((asset) => asset.isFavorite);

    const visibilityOrder = [AssetVisibility.Locked, AssetVisibility.Archive, AssetVisibility.Timeline];
    let visibility = visibilityOrder.find((level) => assets.some((asset) => asset.visibility === level));
    if (!visibility && assets.some((asset) => asset.visibility === AssetVisibility.Hidden)) {
      visibility = AssetVisibility.Hidden;
    }
    if (visibility) {
      response.assetUpdate.visibility = visibility;
    }

    let rating = 0;
    for (const asset of assets) {
      const assetRating = asset.exifInfo?.rating ?? 0;
      if (assetRating > rating) {
        rating = assetRating;
      }
    }
    if (rating > 0) {
      response.exifUpdate.rating = rating;
    }

    const descriptionLines = uniqueNonEmptyLines(assets.map((asset) => asset.exifInfo?.description));
    const description = descriptionLines.length > 0 ? descriptionLines.join('\n') : null;
    if (description !== null) {
      response.exifUpdate.description = description;
    }

    const latitude = getUniqueCoordinate(assets, 'latitude');
    const longitude = getUniqueCoordinate(assets, 'longitude');
    if (latitude !== null && longitude !== null) {
      response.exifUpdate.latitude = latitude;
      response.exifUpdate.longitude = longitude;
    }

    const albumIdSet = new Set<string>();
    for (const [, albumIds] of assetAlbumMap) {
      for (const albumId of albumIds) {
        albumIdSet.add(albumId);
      }
    }
    response.mergedAlbumIds = [...albumIdSet];

    const allTags = assets.flatMap((asset) => asset.tags ?? []);
    const tagIds = [...new Set(allTags.map((tag) => tag.id).filter((id): id is string => !!id))];
    const tagValues = [...new Set(allTags.map((tag) => tag.value).filter((v): v is string => !!v))];
    if (tagIds.length > 0) {
      response.mergedTagIds = tagIds;
      response.mergedTagValues = tagValues;
    }

    return response;
  }

  @OnJob({ name: JobName.AssetDetectDuplicatesQueueAll, queue: QueueName.DuplicateDetection })
  async handleQueueSearchDuplicates({ force }: JobOf<JobName.AssetDetectDuplicatesQueueAll>): Promise<JobStatus> {
    const { machineLearning } = await this.getConfig({ withCache: false });
    if (!isDuplicateDetectionEnabled(machineLearning)) {
      return JobStatus.Skipped;
    }

    for await (const assets of batched(this.assetJobRepository.streamForSearchDuplicates(force))) {
      await this.jobRepository.queueAll(
        assets.map((asset) => ({ name: JobName.AssetDetectDuplicates, data: { id: asset.id } })),
      );
    }

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetDetectDuplicates, queue: QueueName.DuplicateDetection })
  async handleSearchDuplicates({ id }: JobOf<JobName.AssetDetectDuplicates>): Promise<JobStatus> {
    return this.databaseRepository.withLock(DatabaseLock.DuplicateDetection, async () => {
      const { machineLearning } = await this.getConfig({ withCache: true });
      if (!isDuplicateDetectionEnabled(machineLearning)) {
        // Downstream consumers (AI interpretation) wait for this signal; with the
        // feature off there is nothing to wait for.
        await this.eventRepository.emit('AssetDuplicateDetectionCompleted', { assetId: id });
        return JobStatus.Skipped;
      }

      const asset = await this.assetJobRepository.getForSearchDuplicatesJob(id);
      if (!asset) {
        this.logger.error(`Asset ${id} not found`);
        return JobStatus.Failed;
      }

      if (asset.stackId) {
        this.logger.debug(`Asset ${id} is part of a stack, skipping`);
        await this.eventRepository.emit('AssetDuplicateDetectionCompleted', { assetId: id });
        return JobStatus.Skipped;
      }

      if (asset.visibility === AssetVisibility.Hidden) {
        this.logger.debug(`Asset ${id} is not visible, skipping`);
        await this.eventRepository.emit('AssetDuplicateDetectionCompleted', { assetId: id });
        return JobStatus.Skipped;
      }

      if (asset.visibility === AssetVisibility.Locked) {
        this.logger.debug(`Asset ${id} is locked, skipping`);
        await this.eventRepository.emit('AssetDuplicateDetectionCompleted', { assetId: id });
        return JobStatus.Skipped;
      }

      if (!asset.embedding) {
        this.logger.debug(`Asset ${id} is missing embedding`);
        return JobStatus.Failed;
      }

      let duplicateAssets = await this.duplicateRepository.search({
        assetId: asset.id,
        embedding: asset.embedding,
        maxDistance: machineLearning.duplicateDetection.maxDistance,
        type: asset.type,
        userIds: [asset.ownerId],
      });

      duplicateAssets = await this.filterOcrVetoed(asset.id, duplicateAssets, machineLearning);
      duplicateAssets = await this.filterPdfVetoed(asset.id, duplicateAssets, machineLearning);

      let assetIds = [asset.id];
      if (duplicateAssets.length > 0) {
        this.logger.debug(
          `Found ${duplicateAssets.length} duplicate${duplicateAssets.length === 1 ? '' : 's'} for asset ${asset.id}`,
        );
        assetIds = await this.updateDuplicates(asset, duplicateAssets);
      } else if (asset.type === AssetType.Video && machineLearning.duplicateDetection.videoNearDup.enabled) {
        // CLIP preview similarity cannot separate two encodes of the same video (different
        // poster frame, distance 0.05-0.19 measured). Fall back to frame/audio/metadata
        // fingerprints; this also re-establishes groups a force re-run would otherwise
        // dissolve for videos whose group was built on these signals.
        const videoCandidates = await this.searchVideoNearDuplicates(asset, machineLearning);
        if (videoCandidates.length > 0) {
          this.logger.debug(
            `Found ${videoCandidates.length} video near-duplicate${videoCandidates.length === 1 ? '' : 's'} for asset ${asset.id}`,
          );
          assetIds = await this.updateDuplicates(asset, videoCandidates);
        } else if (asset.duplicateId) {
          this.logger.debug(`No duplicates found for video asset ${asset.id}, removing duplicateId`);
          await this.assetRepository.update({ id: asset.id, duplicateId: null });
        }
      } else if (asset.duplicateId) {
        this.logger.debug(`No duplicates found for asset ${asset.id}, removing duplicateId`);
        await this.assetRepository.update({ id: asset.id, duplicateId: null });
      }

      const duplicatesDetectedAt = new Date();
      await this.assetRepository.upsertJobStatus(...assetIds.map((assetId) => ({ assetId, duplicatesDetectedAt })));

      await this.emitDuplicateAnalysisCompleted(assetIds, machineLearning);

      return JobStatus.Success;
    });
  }

  // Duplicate-aware AI interpretation keys off this signal, so it must only fire
  // once no further veto re-run can change the group: while the asset's own OCR
  // is still pending (and the OCR veto can act on it), handleOcr re-queues a
  // duplicate pass that finalizes instead.
  private async emitDuplicateAnalysisCompleted(assetIds: string[], machineLearning: MachineLearningConfig) {
    const ocrPending = isOcrEnabled(machineLearning) && machineLearning.duplicateDetection.ocrVeto;
    if (!ocrPending) {
      for (const assetId of assetIds) {
        await this.eventRepository.emit('AssetDuplicateDetectionCompleted', { assetId });
      }
      return;
    }

    const statuses = await this.assetRepository.getJobStatuses(assetIds);
    const ocrAtById = new Map(statuses.map(({ assetId, ocrAt }) => [assetId, ocrAt]));
    for (const assetId of assetIds) {
      if (ocrAtById.get(assetId)) {
        await this.eventRepository.emit('AssetDuplicateDetectionCompleted', { assetId });
      }
    }
  }

  // CLIP embeddings cannot separate visually-identical document templates that differ
  // only in printed values (dates, amounts, reference numbers) — those pairs are closer
  // than true re-copies of the same document. OCR text separates them, so candidates
  // whose token bag differs materially from the source asset are vetoed. Pairs without
  // OCR on either side keep the visual-only behavior.
  private async filterOcrVetoed(
    sourceId: string,
    candidates: AssetDuplicateResult[],
    machineLearning: MachineLearningConfig,
  ): Promise<AssetDuplicateResult[]> {
    const { ocrVeto, ocrVetoMaxTokenDiff } = machineLearning.duplicateDetection;
    if (!ocrVeto || !isOcrEnabled(machineLearning) || candidates.length === 0) {
      return candidates;
    }

    const ocrTexts = await this.duplicateRepository.getOcrTexts([
      sourceId,
      ...candidates.map(({ assetId }) => assetId),
    ]);
    const sourceText = ocrTexts.get(sourceId);
    if (!sourceText) {
      return candidates;
    }

    const filtered: AssetDuplicateResult[] = [];
    let vetoed = 0;
    for (const candidate of candidates) {
      const candidateText = ocrTexts.get(candidate.assetId);
      const tokenDiff = candidateText ? ocrTokenBagDiff(sourceText, candidateText) : 0;
      if (!candidateText || tokenDiff <= ocrVetoMaxTokenDiff) {
        filtered.push(candidate);
      } else {
        vetoed++;
        this.logger.debug(
          `Vetoed duplicate candidate ${candidate.assetId} for ${sourceId}: OCR token diff ${tokenDiff} > ${ocrVetoMaxTokenDiff}`,
        );
      }
    }

    if (vetoed > 0) {
      this.logger.log(`OCR veto removed ${vetoed} of ${candidates.length} duplicate candidates for ${sourceId}`);
    }

    return filtered;
  }

  // PDFs embed, OCR, and veto on their first page only, so two documents sharing a
  // page-1 template (bank statements, yearly forms of the same layout) are as close
  // as true re-copies at the embedding level. The PDF pipeline holds whole-document
  // state that separates them: re-copies have the same page count and effectively
  // identical extracted text, while template variants do not. Pairs without a
  // processed PDF document on either side (non-PDF "other" files have none) keep the
  // first-page-only behavior.
  private async filterPdfVetoed(
    sourceId: string,
    candidates: AssetDuplicateResult[],
    machineLearning: MachineLearningConfig,
  ): Promise<AssetDuplicateResult[]> {
    const { pdfVeto, pdfVetoMaxTokenDiff } = machineLearning.duplicateDetection;
    if (!pdfVeto || candidates.length === 0) {
      return candidates;
    }

    const documents = await this.duplicateRepository.getPdfDocuments([
      sourceId,
      ...candidates.map(({ assetId }) => assetId),
    ]);
    const sourceDocument = documents.get(sourceId);
    if (sourceDocument?.status !== 'ready') {
      return candidates;
    }

    const filtered: AssetDuplicateResult[] = [];
    let vetoed = 0;
    for (const candidate of candidates) {
      const document = documents.get(candidate.assetId);
      if (document?.status !== 'ready') {
        filtered.push(candidate);
        continue;
      }

      let reason: string | null = null;
      if (document.pageCount !== sourceDocument.pageCount) {
        reason = `page count ${document.pageCount} != ${sourceDocument.pageCount}`;
      } else if (sourceDocument.text && document.text) {
        const tokenDiff = ocrTokenBagDiff(sourceDocument.text, document.text);
        if (tokenDiff > pdfVetoMaxTokenDiff) {
          reason = `text token diff ${tokenDiff} > ${pdfVetoMaxTokenDiff}`;
        }
      }

      if (reason) {
        vetoed++;
        this.logger.debug(`Vetoed duplicate candidate ${candidate.assetId} for ${sourceId}: ${reason}`);
      } else {
        filtered.push(candidate);
      }
    }

    if (vetoed > 0) {
      this.logger.log(`PDF veto removed ${vetoed} of ${candidates.length} duplicate candidates for ${sourceId}`);
    }

    return filtered;
  }

  // Near-duplicate video fallback for the CLIP path: duration-window candidates from
  // the same owner, cheap metadata/CLIP gate, then ffmpeg fingerprint verification
  // (frame dHash grid + audio envelope + metadata composite, see duplicate-video.ts).
  // Returns AssetDuplicateResult-shaped candidates so updateDuplicates handles grouping
  // and group coalescing exactly like the CLIP path.
  private async searchVideoNearDuplicates(
    asset: { id: string; ownerId: string; embedding: string | null },
    machineLearning: MachineLearningConfig,
  ): Promise<AssetDuplicateResult[]> {
    const config = machineLearning.duplicateDetection.videoNearDup;
    const source = await this.duplicateRepository.getForVideoNearDuplicates(asset.id);
    if (!source || source.durationMs <= 0 || !source.originalPath || !asset.embedding) {
      return [];
    }

    const candidates = await this.duplicateRepository.searchVideoCandidates({
      assetId: source.id,
      ownerId: source.ownerId,
      durationMs: source.durationMs,
      maxDeltaMs: config.maxDurationDeltaMs,
      relTol: config.durationRelTol,
      embedding: asset.embedding,
    });
    if (candidates.length === 0) {
      return [];
    }

    const sourceMeta = toVideoDuplicateMeta(source);
    // Cheap gate first (no ffmpeg), then order by CLIP distance and cap the
    // verification work — a force re-run over the whole library must stay sane.
    const gated = candidates
      .map((row) => ({
        row,
        meta: toVideoDuplicateMeta(row),
        clipSimilarity: row.clipDistance === null ? null : 1 - row.clipDistance,
      }))
      .filter(({ meta, clipSimilarity }) => passesVideoCheapGate(sourceMeta, meta, clipSimilarity))
      .sort((a, b) => (a.row.clipDistance ?? Infinity) - (b.row.clipDistance ?? Infinity))
      .slice(0, VIDEO_NEAR_DUP_MAX_VERIFICATIONS);
    if (gated.length === 0) {
      return [];
    }

    const sourceFingerprint = await this.extractVideoFingerprint(source.originalPath, source.durationMs);
    if (!sourceFingerprint) {
      return [];
    }

    const verified: AssetDuplicateResult[] = [];
    for (const { row, meta, clipSimilarity } of gated) {
      const candidateFingerprint = await this.extractVideoFingerprint(row.originalPath, row.durationMs);
      const { score, reviewCap, groupFloor } = scoreVideoDuplicatePair({
        source: sourceMeta,
        candidate: meta,
        sourceFingerprint,
        candidateFingerprint,
        clipSimilarity,
        groupThreshold: config.groupThreshold,
      });
      if (!(score >= groupFloor) || reviewCap) {
        continue;
      }

      this.logger.log(
        `Video near-duplicate match for ${source.originalFileName} (${asset.id}): ${row.originalFileName} (${row.assetId}) score ${score.toFixed(3)}`,
      );
      verified.push({ assetId: row.assetId, duplicateId: row.duplicateId, distance: 1 - score });
    }

    return verified;
  }

  // Null fingerprint = no physical evidence (missing file, undecodable stream) —
  // the scoring guards then keep the pair out of auto-grouping.
  private async extractVideoFingerprint(originalPath: string, durationMs: number): Promise<VideoFingerprint | null> {
    try {
      const { frames, audio } = await this.mediaRepository.extractVideoFingerprintData(originalPath, {
        frameCount: VIDEO_NEAR_DUP_FRAMES,
        durationSec: durationMs / 1000,
        maxAudioSec: VIDEO_NEAR_DUP_MAX_AUDIO_SEC,
      });
      if (frames.length === 0 && audio === null) {
        return null;
      }
      const frameHashes = frames.length === 0 ? null : frames.map((frame) => dHash9x8Gray(frame));
      return {
        frameHashes,
        motionBits: frameHashes ? meanAdjacentHamming(frameHashes) : null,
        audioEnvelope: audio ? pcmToEnvelope(audio) : null,
      };
    } catch (error: Error | any) {
      this.logger.debug(`Video fingerprint extraction failed for ${originalPath}: ${error?.message}`);
      return null;
    }
  }

  private async updateDuplicates(
    asset: { id: string; duplicateId: string | null },
    duplicateAssets: AssetDuplicateResult[],
  ): Promise<string[]> {
    const duplicateIds = [
      ...new Set(
        duplicateAssets
          .filter((asset): asset is AssetDuplicateResult & { duplicateId: string } => !!asset.duplicateId)
          .map((duplicate) => duplicate.duplicateId),
      ),
    ];

    const targetDuplicateId = asset.duplicateId ?? duplicateIds.shift() ?? this.cryptoRepository.randomUUID();
    const assetIdsToUpdate = duplicateAssets
      .filter((asset) => asset.duplicateId !== targetDuplicateId)
      .map((duplicate) => duplicate.assetId);
    assetIdsToUpdate.push(asset.id);

    await this.duplicateRepository.merge({
      targetId: targetDuplicateId,
      assetIds: assetIdsToUpdate,
      sourceIds: duplicateIds.filter((id) => id !== targetDuplicateId),
    });
    return assetIdsToUpdate;
  }
}

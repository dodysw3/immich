import { BadRequestException, Injectable, UnauthorizedException } from '@nestjs/common';
import { isUndefined, omitBy } from 'lodash-es';
import { DateTime, Duration } from 'luxon';
import { timingSafeEqual } from 'node:crypto';
import { ASSET_VISIBILITY_DEPENDENT_PATHS } from 'src/constants.js';
import type { AssetFile } from 'src/database.js';
import { OnJob } from 'src/decorators.js';
import { AiVideoTranscriptionDocumentSchema } from 'src/dtos/ai-video-transcription.dto.js';
import { AssetResponseDto, SanitizedAssetResponseDto, mapAsset } from 'src/dtos/asset-response.dto.js';
import {
  AssetBulkDeleteDto,
  AssetBulkUpdateDto,
  AssetCopyDto,
  AssetJobName,
  AssetJobsDto,
  AssetMetadataBulkDeleteDto,
  AssetMetadataBulkResponseDto,
  AssetMetadataBulkUpsertDto,
  AssetMetadataResponseDto,
  AssetMetadataUpsertDto,
  AssetStatsDto,
  UpdateAssetDto,
  mapStats,
} from 'src/dtos/asset.dto.js';
import { isMetadataHidden, type AuthDto } from 'src/dtos/auth.dto.js';
import { AvMetadataResponseDto } from 'src/dtos/av-metadata.dto.js';
import {
  AssetEditAction,
  AssetEditsCreateDto,
  AssetEditsResponseDto,
  type AssetEditActionItem,
} from 'src/dtos/editing.dto.js';
import { AssetOcrResponseDto } from 'src/dtos/ocr.dto.js';
import { VideoTranscriptResponseDto } from 'src/dtos/video-transcript.dto.js';
import {
  AssetFileType,
  AssetMetadataKey,
  AssetStatus,
  AssetType,
  AssetVisibility,
  JobName,
  JobStatus,
  Permission,
  QueueName,
} from 'src/enum.js';
import { Resource } from 'src/resource-paths.js';
import { BaseService } from 'src/services/base.service.js';
import type { JobItem, JobOf } from 'src/types.js';
import { requireElevatedPermission } from 'src/utils/access.js';
import { hasValue } from 'src/utils/ai-geolocation.js';
import { createAiInterpretationPublicRunKey } from 'src/utils/ai-image-interpretation.js';
import { selectEffectiveCompletedRun } from 'src/utils/ai-video-transcription.js';
import {
  getAssetFiles,
  getDimensions,
  isPanorama,
  onAfterUnlink,
  onBeforeLink,
  onBeforeUnlink,
} from 'src/utils/asset.util.js';
import { updateLockedColumns } from 'src/utils/database.js';
import { extractTimeZone } from 'src/utils/date.js';
import { batched, findOrFail } from 'src/utils/misc.js';
import { transformOcrBoundingBox } from 'src/utils/transform.js';

@Injectable()
export class AssetService extends BaseService {
  async getStatistics(auth: AuthDto, dto: AssetStatsDto) {
    if (dto.visibility === AssetVisibility.Locked) {
      requireElevatedPermission(auth);
    }

    const stats = await this.assetRepository.getStatistics(auth.user.id, dto);
    return mapStats(stats);
  }

  async get(auth: AuthDto, id: string): Promise<AssetResponseDto | SanitizedAssetResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });

    const asset = await this.assetRepository.getById(id, {
      exifInfo: true,
      owner: true,
      faces: { person: true, viewingUserId: auth.user.id },
      stack: { assets: true },
      edits: true,
      tags: true,
    });

    if (!asset) {
      throw new BadRequestException('Asset not found');
    }

    return mapAsset(asset, { withStack: true, auth });
  }

  async getAvMetadata(auth: AuthDto, id: string): Promise<AvMetadataResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });

    return this.videoStreamRepository.getAvMetadata(id);
  }

  async getTranscript(
    auth: AuthDto,
    id: string,
    sharedLinkAuthTokens: string[] = [],
  ): Promise<VideoTranscriptResponseDto> {
    if (auth.sharedLink?.password) {
      const expectedToken = Buffer.from(
        this.cryptoRepository.hashSha256(`${auth.sharedLink.id}-${auth.sharedLink.password}`).toString('base64'),
        'utf8',
      );
      const hasValidToken = sharedLinkAuthTokens.some((token) => {
        const candidate = Buffer.from(token, 'utf8');
        return candidate.length === expectedToken.length && timingSafeEqual(candidate, expectedToken);
      });
      if (!hasValidToken) {
        throw new UnauthorizedException('Password required');
      }
    }

    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });

    if (isMetadataHidden(auth)) {
      return { language: null, segments: [] };
    }

    const item = await this.assetRepository.getMetadataByKey(id, AssetMetadataKey.VideoTranscriptsV1);
    if (!item) {
      return { language: null, segments: [] };
    }

    const parsed = AiVideoTranscriptionDocumentSchema.safeParse(item.value);
    if (!parsed.success) {
      return { language: null, segments: [] };
    }

    const run = selectEffectiveCompletedRun(parsed.data, {
      voiceIsolationEnabled: this.configRepository.getEnv().aiVideoTranscription.voiceIsolationEnabled,
    });
    if (!run) {
      return { language: null, segments: [] };
    }

    return {
      language: run.language ?? null,
      segments: run.segments.map(({ startMs, endMs, text }) => ({ startMs, endMs, text })),
    };
  }

  async update(auth: AuthDto, id: string, dto: UpdateAssetDto): Promise<AssetResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });

    const { description, dateTimeOriginal, latitude, longitude, rating, ...rest } = dto;
    const repos = { asset: this.assetRepository, event: this.eventRepository };

    let previousMotion: { id: string } | null = null;
    if (rest.livePhotoVideoId) {
      await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [rest.livePhotoVideoId] });
      await onBeforeLink(repos, { userId: auth.user.id, livePhotoVideoId: rest.livePhotoVideoId });
    } else if (rest.livePhotoVideoId === null) {
      const asset = await this.findOrFail(id);
      if (asset.livePhotoVideoId) {
        previousMotion = await onBeforeUnlink(repos, { livePhotoVideoId: asset.livePhotoVideoId });
      }
    }

    const wroteMetadata = await this.updateExif({ id, description, dateTimeOriginal, latitude, longitude, rating });

    const asset = await this.assetRepository.update({ id, ...rest });

    if (previousMotion && asset) {
      await onAfterUnlink(repos, {
        userId: auth.user.id,
        livePhotoVideoId: previousMotion.id,
        visibility: asset.visibility,
      });
    }

    if (!asset) {
      throw new BadRequestException('Asset not found');
    }

    if (Object.values(dto).some((value) => value !== undefined)) {
      const { isFavorite, visibility, livePhotoVideoId } = rest;
      const changesVisibility = visibility !== undefined || livePhotoVideoId !== undefined;
      this.resourceRepository.send({
        userIds: [auth.user.id],
        changed: [
          Resource.asset({ id }),
          (isFavorite !== undefined || changesVisibility) && Resource.assetStatistics(),
          ...(changesVisibility ? ASSET_VISIBILITY_DEPENDENT_PATHS : []),
          (isFavorite !== undefined || latitude !== undefined || longitude !== undefined) && Resource.mapMarkers(),
        ],
      });
    }

    if (!wroteMetadata) {
      this.websocketRepository.clientSend('on_asset_update', auth.user.id, mapAsset(asset, { auth }));
    }

    return this.get(auth, id) as Promise<AssetResponseDto>;
  }

  async updateAll(auth: AuthDto, dto: AssetBulkUpdateDto): Promise<void> {
    const {
      ids,
      isFavorite,
      visibility,
      dateTimeOriginal,
      latitude,
      longitude,
      rating,
      description,
      duplicateId,
      dateTimeRelative,
      timeZone,
    } = dto;
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids });

    const assetDto = omitBy({ isFavorite, visibility, duplicateId }, isUndefined);
    const exifDto = omitBy(
      {
        latitude,
        longitude,
        rating,
        description,
        dateTimeOriginal,
      },
      isUndefined,
    );

    let shouldWriteSidecar = false;
    if (Object.keys(exifDto).length > 0) {
      await this.assetRepository.updateAllExif(ids, exifDto);
      shouldWriteSidecar = true;
    }

    const extractedTimeZone = extractTimeZone(dateTimeOriginal);

    if (
      (dateTimeRelative !== undefined && dateTimeRelative !== 0) ||
      timeZone !== undefined ||
      extractedTimeZone?.type === 'fixed'
    ) {
      await this.assetRepository.updateDateTimeOriginal(ids, dateTimeRelative, timeZone ?? extractedTimeZone?.name);
      shouldWriteSidecar = true;
    }

    if (Object.keys(assetDto).length > 0) {
      await this.assetRepository.updateAll(ids, assetDto);
    }

    if (visibility === AssetVisibility.Locked) {
      await this.albumRepository.removeAssetsFromAll(ids);
    }

    if (shouldWriteSidecar || Object.keys(assetDto).length > 0) {
      this.resourceRepository.send({
        userIds: [auth.user.id],
        changed: [
          Resource.assets(),
          ...(visibility === undefined ? [] : ASSET_VISIBILITY_DEPENDENT_PATHS),
          (isFavorite !== undefined || latitude !== undefined || longitude !== undefined) && Resource.mapMarkers(),
          duplicateId !== undefined && Resource.duplicates(),
        ],
      });
    }

    if (shouldWriteSidecar) {
      await this.jobRepository.queueAll(ids.map((id) => ({ name: JobName.SidecarWrite, data: { id } })));
    } else {
      const assets = await this.assetRepository.getByIds(ids);
      for (const asset of assets) {
        this.websocketRepository.clientSend('on_asset_update', auth.user.id, mapAsset(asset, { auth }));
      }
    }
  }

  async copy(
    auth: AuthDto,
    {
      sourceId,
      targetId,
      albums = true,
      sidecar = true,
      sharedLinks = true,
      stack = true,
      favorite = true,
    }: AssetCopyDto,
  ) {
    await this.requireAccess({ auth, permission: Permission.AssetCopy, ids: [sourceId, targetId] });
    const sourceAsset = await this.assetRepository.getForCopy(sourceId);
    const targetAsset = await this.assetRepository.getForCopy(targetId);

    if (!sourceAsset || !targetAsset) {
      throw new BadRequestException('Both assets must exist');
    }

    if (sourceId === targetId) {
      throw new BadRequestException('Source and target id must be distinct');
    }

    if (albums) {
      await this.albumRepository.copyAlbums({ sourceAssetId: sourceId, targetAssetId: targetId });
    }

    if (sharedLinks) {
      await this.sharedLinkAssetRepository.copySharedLinks({ sourceAssetId: sourceId, targetAssetId: targetId });
    }

    if (stack) {
      await this.copyStack({ sourceAsset, targetAsset });
    }

    if (favorite) {
      await this.assetRepository.update({ id: targetId, isFavorite: sourceAsset.isFavorite });
    }

    if (sidecar) {
      await this.copySidecar({ sourceAsset, targetAsset });
    }

    this.resourceRepository.send({
      userIds: [auth.user.id],
      changed: [
        Resource.asset({ id: targetId }),
        albums && Resource.albums(),
        sharedLinks && Resource.sharedLinks(),
        stack && !!sourceAsset.stackId && Resource.stacks(),
        favorite && Resource.assetStatistics(),
      ],
    });
  }

  private async copyStack({
    sourceAsset,
    targetAsset,
  }: {
    sourceAsset: { id: string; stackId: string | null };
    targetAsset: { id: string; stackId: string | null };
  }) {
    if (!sourceAsset.stackId) {
      return;
    }

    if (targetAsset.stackId) {
      await this.stackRepository.merge({ sourceId: sourceAsset.stackId, targetId: targetAsset.stackId });
      await this.stackRepository.delete(sourceAsset.stackId);
    } else {
      await this.assetRepository.update({ id: targetAsset.id, stackId: sourceAsset.stackId });
    }
  }

  private async copySidecar({
    sourceAsset,
    targetAsset,
  }: {
    sourceAsset: { files: AssetFile[] };
    targetAsset: { id: string; files: AssetFile[]; originalPath: string };
  }) {
    const { sidecarFile: sourceFile } = getAssetFiles(sourceAsset.files);
    if (!sourceFile?.path) {
      return;
    }

    const { sidecarFile: targetFile } = getAssetFiles(targetAsset.files ?? []);
    if (targetFile?.path) {
      await this.storageRepository.unlink(targetFile.path);
    }

    await this.storageRepository.copyFile(sourceFile.path, `${targetAsset.originalPath}.xmp`);
    await this.assetRepository.upsertFile({
      assetId: targetAsset.id,
      path: `${targetAsset.originalPath}.xmp`,
      type: AssetFileType.Sidecar,
    });
    await this.jobRepository.queue({ name: JobName.AssetExtractMetadata, data: { id: targetAsset.id } });
  }

  @OnJob({ name: JobName.AssetDeleteCheck, queue: QueueName.BackgroundTask })
  async handleAssetDeletionCheck(): Promise<JobStatus> {
    const config = await this.getConfig({ withCache: false });
    const trashedDays = config.trash.enabled ? config.trash.days : 0;
    const trashedBefore = DateTime.now()
      .minus(Duration.fromObject({ days: trashedDays }))
      .toJSDate();

    let count = 0;
    for await (const assets of batched(this.assetJobRepository.streamForDeletedJob(trashedBefore))) {
      await this.jobRepository.queueAll(
        assets.map(({ id }) => ({ name: JobName.AssetDelete, data: { id, deleteOnDisk: true } })),
      );
      count += assets.length;
    }
    if (count > 0) {
      this.logger.log(`Automatically queued ${count} expired trash asset(s) for deletion`);
    }

    return JobStatus.Success;
  }

  @OnJob({ name: JobName.AssetDelete, queue: QueueName.BackgroundTask })
  async handleAssetDeletion(job: JobOf<JobName.AssetDelete>): Promise<JobStatus> {
    const { id, deleteOnDisk: isDeleteOnDiskRequest } = job;

    const asset = await this.assetJobRepository.getForAssetDeletion(id);

    if (!asset) {
      return JobStatus.Failed;
    }

    // isOffline is an alias for excluded library assets
    const deleteOnDisk = isDeleteOnDiskRequest && !asset.isOffline;

    if (asset.stack) {
      // asset.stack.assets only includes timeline visible assets and excludes the primary asset
      const remainingStackAssetIds = asset.stack.assets.map((a) => a.id).filter((assetId) => assetId !== id);

      // the primary survives unless it is the asset being deleted
      let remainingCount = remainingStackAssetIds.length;
      if (asset.stack.primaryAssetId !== id) {
        remainingCount++;
      }

      if (remainingCount < 2) {
        // 0 or 1 asset would remain: dissolve the stack so it does not linger as a single-asset stack
        await this.stackRepository.delete(asset.stack.id);
      } else if (asset.stack.primaryAssetId === id) {
        // the primary is being deleted but others remain: promote a new primary
        await this.stackRepository.update(asset.stack.id, {
          id: asset.stack.id,
          primaryAssetId: remainingStackAssetIds[0],
        });
      }
    }

    await this.assetRepository.remove(asset);
    if (!asset.libraryId) {
      await this.userRepository.updateUsage(asset.ownerId, -(asset.exifInfo?.fileSizeInByte || 0));
    }

    await this.eventRepository.emit('AssetDelete', { assetId: id, userId: asset.ownerId });

    // delete the motion if it is not used by another asset
    if (asset.livePhotoVideoId) {
      const count = await this.assetRepository.getLivePhotoCount(asset.livePhotoVideoId);
      if (count === 0) {
        await this.jobRepository.queue({
          name: JobName.AssetDelete,
          data: { id: asset.livePhotoVideoId, deleteOnDisk },
        });
      }
    }

    const assetFiles = getAssetFiles(asset.files ?? []);
    const files = [
      assetFiles.thumbnailFile?.path,
      assetFiles.previewFile?.path,
      assetFiles.fullsizeFile?.path,
      assetFiles.editedFullsizeFile?.path,
      assetFiles.editedPreviewFile?.path,
      assetFiles.editedThumbnailFile?.path,
      assetFiles.encodedVideoFile?.path,
    ];

    if (deleteOnDisk) {
      files.push(assetFiles.sidecarFile?.path, asset.originalPath);
    }

    await this.jobRepository.queue({ name: JobName.FileDelete, data: { files: files.filter(Boolean) } });

    return JobStatus.Success;
  }

  async deleteAll(auth: AuthDto, dto: AssetBulkDeleteDto): Promise<void> {
    const { ids, force } = dto;

    await this.requireAccess({ auth, permission: Permission.AssetDelete, ids });
    await this.assetRepository.updateAll(ids, {
      deletedAt: new Date(),
      status: force ? AssetStatus.Deleted : AssetStatus.Trashed,
    });
    this.resourceRepository.send({
      userIds: [auth.user.id],
      changed: [Resource.assets(), ...ASSET_VISIBILITY_DEPENDENT_PATHS],
    });
    await this.eventRepository.emit(force ? 'AssetDeleteAll' : 'AssetTrashAll', {
      assetIds: ids,
      userId: auth.user.id,
    });
  }

  async getMetadata(auth: AuthDto, id: string): Promise<AssetMetadataResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    return this.assetRepository.getMetadata(id);
  }

  async getOcr(auth: AuthDto, id: string): Promise<AssetOcrResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    const ocr = await this.ocrRepository.getByAssetId(id);
    const asset = await this.assetRepository.getForOcr(id);

    if (!asset) {
      return ocr;
    }

    const dimensions = getDimensions({
      exifImageHeight: asset.exifImageHeight,
      exifImageWidth: asset.exifImageWidth,
      orientation: asset.orientation,
    });

    if (dimensions.width === 0 || dimensions.height === 0) {
      return ocr;
    }

    // OCR data generated from edited previews is already in edited coordinate space.
    if (asset.hasEditedPreview) {
      return ocr;
    }

    return ocr.map((item) => transformOcrBoundingBox(item, asset.edits, dimensions));
  }

  // Keys written exclusively by the server's own pipelines; user-supplied
  // metadata upserts/deletes must never collide with them.
  private isServerManagedMetadataKey(key: string): boolean {
    return this.serverManagedMetadataKeys.has(key);
  }

  private readonly serverManagedMetadataKeys: ReadonlySet<string> = new Set([
    AssetMetadataKey.AiInterpretationV1,
    AssetMetadataKey.VideoCaptionsV1,
    AssetMetadataKey.VideoTranscriptsV1,
    AssetMetadataKey.VideoAudioEventsV1,
    AssetMetadataKey.RotationSuggestionV1,
    AssetMetadataKey.AiGeolocationV1,
  ]);

  async upsertBulkMetadata(auth: AuthDto, dto: AssetMetadataBulkUpsertDto): Promise<AssetMetadataBulkResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: dto.items.map((item) => item.assetId) });

    if (dto.items.some((item) => this.isServerManagedMetadataKey(item.key))) {
      throw new BadRequestException(`Metadata key "${AssetMetadataKey.AiInterpretationV1}" is server-managed`);
    }

    const uniqueKeys = new Set<string>();
    for (const item of dto.items) {
      const key = `(${item.assetId}, ${item.key})`;
      if (uniqueKeys.has(key)) {
        throw new BadRequestException(`Duplicate items are not allowed: "${key}"`);
      }

      uniqueKeys.add(key);
    }

    return this.assetRepository.upsertBulkMetadata(dto.items);
  }

  async upsertMetadata(auth: AuthDto, id: string, dto: AssetMetadataUpsertDto): Promise<AssetMetadataResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });

    if (dto.items.some((item) => this.isServerManagedMetadataKey(item.key))) {
      throw new BadRequestException(`Metadata key "${AssetMetadataKey.AiInterpretationV1}" is server-managed`);
    }

    const uniqueKeys = new Set<string>();
    for (const { key } of dto.items) {
      if (uniqueKeys.has(key)) {
        throw new BadRequestException(`Duplicate items are not allowed: "${key}"`);
      }

      uniqueKeys.add(key);
    }

    return this.assetRepository.upsertMetadata(id, dto.items);
  }

  async getMetadataByKey(auth: AuthDto, id: string, key: string): Promise<AssetMetadataResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });

    const item = await this.assetRepository.getMetadataByKey(id, key);
    // Absent metadata resolves as an empty value instead of a 400: the web
    // viewer polls optional keys (ai-geolocation-v1, video-captions-v1, …) for
    // every asset it renders, and a throw logged a 400 per asset per view.
    // An epoch updatedAt marks the synthesized record as absent.
    return item ?? { key, value: {}, updatedAt: new Date(0) };
  }

  async deleteMetadataByKey(auth: AuthDto, id: string, key: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: [id] });

    if (this.isServerManagedMetadataKey(key)) {
      throw new BadRequestException(`Metadata key "${key}" is server-managed`);
    }
    await this.assetRepository.deleteMetadataByKey(id, key);
    this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.asset({ id })] });
  }

  async deleteBulkMetadata(auth: AuthDto, dto: AssetMetadataBulkDeleteDto) {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: dto.items.map((item) => item.assetId) });

    if (dto.items.some((item) => this.isServerManagedMetadataKey(item.key))) {
      throw new BadRequestException(`Metadata key "${AssetMetadataKey.AiInterpretationV1}" is server-managed`);
    }
    await this.assetRepository.deleteBulkMetadata(dto.items);
    this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.assets()] });
  }

  async run(auth: AuthDto, dto: AssetJobsDto) {
    await this.requireAccess({ auth, permission: Permission.AssetUpdate, ids: dto.assetIds });

    const jobs: JobItem[] = [];

    for (const id of dto.assetIds) {
      switch (dto.name) {
        case AssetJobName.REFRESH_FACES: {
          jobs.push({ name: JobName.AssetDetectFaces, data: { id } });
          break;
        }

        case AssetJobName.SCAN_VIDEO_FACES: {
          // multi-frame discovery is a per-video owner action; validated here
          // (type + ownership) and again in the job handler
          const [asset] = await this.assetRepository.getByIds([id]);
          if (!asset || asset.ownerId !== auth.user.id || asset.type !== AssetType.Video) {
            throw new BadRequestException('Video face scan requires owned video assets');
          }
          jobs.push({ name: JobName.AssetVideoFaceScan, data: { id } });
          break;
        }

        case AssetJobName.REFRESH_METADATA: {
          jobs.push({ name: JobName.AssetExtractMetadata, data: { id } });
          break;
        }

        case AssetJobName.REGENERATE_THUMBNAIL: {
          jobs.push({ name: JobName.AssetGenerateThumbnails, data: { id } });
          break;
        }

        case AssetJobName.GEO_GUESS: {
          if (!this.configRepository.getEnv().aiGeolocation.enabled) {
            throw new BadRequestException('AI geolocation is disabled');
          }
          const asset = await this.assetRepository.getById(id, { exifInfo: true });
          if (
            !asset ||
            asset.ownerId !== auth.user.id ||
            asset.type !== AssetType.Image ||
            asset.deletedAt ||
            ![AssetVisibility.Timeline, AssetVisibility.Archive].includes(asset.visibility) ||
            hasValue(asset.exifInfo?.latitude) ||
            hasValue(asset.exifInfo?.longitude)
          ) {
            throw new BadRequestException('Geo-guess requires an owned photo without coordinates');
          }
          jobs.push({ name: JobName.AssetGeoGuess, data: { id, ownerId: auth.user.id } });
          break;
        }

        case AssetJobName.INTERPRET_IMAGE: {
          // Explicit "interpret now" intent from the photo viewer — queue
          // ahead of uploads (2) and the bulk script backlog (3).
          jobs.push({ name: JobName.AssetInterpretImage, data: { id, priority: 1 } });
          break;
        }

        case AssetJobName.INTERPRET_IMAGE_PUBLIC: {
          // Explicit per-image opt-in to run this asset through the hosted
          // router model (training consent given by the action itself). The
          // dedicated public queue keeps these jobs off the main pool, so a
          // bulk selection can never starve the local+remote legs.
          const interpretationEnv = this.configRepository.getEnv().aiImageInterpretation;
          if (!interpretationEnv.publicUrl) {
            throw new BadRequestException('Public AI interpretation endpoint is not configured');
          }

          jobs.push({
            name: JobName.AssetInterpretImagePublic,
            data: {
              id,
              // deliver() recomputes this key for public deliveries — videos
              // claim the forked video prompt version — so enqueueing the
              // base-version key is fine; the worker identity is authoritative.
              runKey: createAiInterpretationPublicRunKey(
                interpretationEnv.publicModel,
                interpretationEnv.promptVersion,
              ),
              priority: 1,
            },
          });
          break;
        }

        case AssetJobName.CAPTION_VIDEO: {
          // Experimental LFM3-VL-2B captioning: owner-triggered, per-video,
          // results land in the separate `video-captions-v1` metadata key.
          const [asset] = await this.assetRepository.getByIds([id]);
          if (!asset || asset.ownerId !== auth.user.id || asset.type !== AssetType.Video) {
            throw new BadRequestException('Video captioning requires owned video assets');
          }
          jobs.push({ name: JobName.AssetCaptionVideo, data: { id } });
          break;
        }

        case AssetJobName.TRANSCODE_VIDEO: {
          jobs.push({ name: JobName.AssetEncodeVideo, data: { id } });
          break;
        }
      }
    }

    await this.jobRepository.queueAll(jobs);
    if (dto.name === AssetJobName.GEO_GUESS) {
      this.logger.log(`Geo-guess triggered for ${dto.assetIds.join(', ')}`);
    }
  }

  private findOrFail(id: string) {
    return findOrFail(() => this.assetRepository.getById(id), 'Asset');
  }

  private async updateExif(dto: {
    id: string;
    description?: string;
    dateTimeOriginal?: string;
    latitude?: number;
    longitude?: number;
    rating?: number | null;
  }) {
    const { id, description, dateTimeOriginal, latitude, longitude, rating } = dto;
    const writes = omitBy(
      {
        description,
        dateTimeOriginal,
        timeZone: extractTimeZone(dateTimeOriginal)?.name,
        latitude,
        longitude,
        rating,
      },
      isUndefined,
    );

    if (Object.keys(writes).length === 0) {
      return false;
    }

    await this.assetRepository.upsertExif({
      exif: updateLockedColumns({
        assetId: id,
        ...writes,
      }),
      lockedPropertiesBehavior: 'append',
    });
    await this.jobRepository.queue({ name: JobName.SidecarWrite, data: { id } });
    return true;
  }

  async getAssetEdits(auth: AuthDto, id: string): Promise<AssetEditsResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetRead, ids: [id] });
    const edits = await this.assetEditRepository.getAll(id);

    return {
      assetId: id,
      edits,
    };
  }

  async editAsset(auth: AuthDto, id: string, dto: AssetEditsCreateDto): Promise<AssetEditsResponseDto> {
    await this.requireAccess({ auth, permission: Permission.AssetEditCreate, ids: [id] });

    const asset = await this.assetRepository.getForEdit(id);
    if (!asset) {
      throw new BadRequestException('Asset not found');
    }

    if (asset.type !== AssetType.Image) {
      throw new BadRequestException('Only images can be edited');
    }

    if (asset.livePhotoVideoId) {
      throw new BadRequestException('Editing live photos is not supported');
    }

    if (isPanorama(asset)) {
      throw new BadRequestException('Editing panorama images is not supported');
    }

    if (asset.originalPath?.toLowerCase().endsWith('.gif')) {
      throw new BadRequestException('Editing GIF images is not supported');
    }

    if (asset.originalPath?.toLowerCase().endsWith('.svg')) {
      throw new BadRequestException('Editing SVG images is not supported');
    }

    // check that crop parameters will not go out of bounds
    const { width: assetWidth, height: assetHeight } = getDimensions(asset);

    if (!assetWidth || !assetHeight) {
      throw new BadRequestException('Asset dimensions are not available for editing');
    }

    const edits = dto.edits as AssetEditActionItem[];
    const crop = edits.find((e) => e.action === AssetEditAction.Crop);
    if (crop) {
      if (edits[0].action !== AssetEditAction.Crop) {
        throw new BadRequestException('Crop action must be the first edit action');
      }

      // check that crop parameters will not go out of bounds
      const { width: assetWidth, height: assetHeight } = getDimensions(asset);

      if (!assetWidth || !assetHeight) {
        throw new BadRequestException('Asset dimensions are not available for editing');
      }

      const { x, y, width, height } = crop.parameters;
      if (x + width > assetWidth || y + height > assetHeight) {
        throw new BadRequestException('Crop parameters are out of bounds');
      }
    }

    const newEdits = await this.assetEditRepository.replaceAll(id, edits);
    this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.asset({ id })] });
    await this.jobRepository.queue({ name: JobName.AssetEditThumbnailGeneration, data: { id } });

    // Return the asset and its applied edits
    return {
      assetId: id,
      edits: newEdits,
    };
  }

  async removeAssetEdits(auth: AuthDto, id: string): Promise<void> {
    await this.requireAccess({ auth, permission: Permission.AssetEditDelete, ids: [id] });

    const asset = await this.assetRepository.getById(id);
    if (!asset) {
      throw new BadRequestException('Asset not found');
    }

    await this.assetEditRepository.replaceAll(id, []);
    this.resourceRepository.send({ userIds: [auth.user.id], changed: [Resource.asset({ id })] });
    await this.jobRepository.queue({ name: JobName.AssetEditThumbnailGeneration, data: { id } });
  }
}

import { BadRequestException, Injectable } from '@nestjs/common';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { OnJob } from 'src/decorators.js';
import { AiInterpretationDocumentSchema } from 'src/dtos/ai-image-interpretation.dto.js';
import { mapAsset, type AssetResponseDto } from 'src/dtos/asset-response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import {
  PlaceProfileAssetIdsDto,
  PlaceApplyLocationResponseDto,
  PlaceProfileAssetsAddDto,
  PlaceProfileCreateDto,
  PlaceProfileResponseDto,
  PlaceProfileUpdateDto,
  PlaceSearchDto,
  PlaceSearchResponseDto,
  type PlaceSearchBranch,
} from 'src/dtos/place-profile.dto.js';
import type { ResolvedPlace } from 'src/dtos/ai-geolocation.dto.js';
import { JobName, JobStatus, Permission, QueueName } from 'src/enum.js';
import { AiGeolocationRepository } from 'src/repositories/ai-geolocation.repository.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MachineLearningRepository } from 'src/repositories/machine-learning.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { PartnerRepository } from 'src/repositories/partner.repository.js';
import { PlaceProfileRepository, type PlaceProfileRow } from 'src/repositories/place-profile.repository.js';
import { SystemMetadataRepository } from 'src/repositories/system-metadata.repository.js';
import { AiInterpretSearchService } from 'src/services/ai-interpret-search.service.js';
import { PlacePatternClient, PlacePatternClientError, type PatternPhoto } from 'src/services/place-pattern.client.js';
import type { JobOf } from 'src/types.js';
import { findLatestCompletedRun, toPgvectorString } from 'src/utils/ai-interpret-search.js';
import { getMyPartnerIds } from 'src/utils/asset.util.js';
import { getConfig } from 'src/utils/config.js';
import { requireAccess } from 'src/utils/access.js';
import {
  PLACE_CENTROID_MIN_SIMILARITY,
  PLACE_DESCRIPTOR_MIN_SIMILARITY,
  PLACE_FUSION_INTERPRET_BRANCH,
  PLACE_PIN_MAX_SPREAD_METERS,
  centroidOf,
  coherenceOf,
  fusePlaceSearch,
  haversineMeters,
  selectDescriptorExemplars,
} from 'src/utils/place-profile.js';

/** One place-profile pin, keyed to the profile so re-apply replaces the run. */
const placeProfileRunKey = (profileId: string): string =>
  createHash('sha256').update(`place-profile:${profileId}`).digest('hex');

const descriptorQueryText = (profile: { descriptorText: string | null; descriptorKeywords: string[] | null }): string => {
  const parts = [profile.descriptorText ?? '', (profile.descriptorKeywords ?? []).join(', ')];
  return parts
    .filter((part) => part.length > 0)
    .join('\n');
};

@Injectable()
export class PlaceProfileService {
  private logger: LoggingRepository;

  constructor(
    logger: LoggingRepository,
    private configRepository: ConfigRepository,
    private systemMetadataRepository: SystemMetadataRepository,
    private accessRepository: AccessRepository,
    private jobRepository: JobRepository,
    private machineLearningRepository: MachineLearningRepository,
    private mapRepository: MapRepository,
    private partnerRepository: PartnerRepository,
    private repository: PlaceProfileRepository,
    private geolocationRepository: AiGeolocationRepository,
    private aiInterpretSearchService: AiInterpretSearchService,
    private patternClient: PlacePatternClient,
  ) {
    logger.setContext(PlaceProfileService.name);
    this.logger = logger;
  }

  async create(auth: AuthDto, dto: PlaceProfileCreateDto): Promise<PlaceProfileResponseDto> {
    const { placeProfiles } = this.configRepository.getEnv();
    if (!placeProfiles.enabled) {
      throw new BadRequestException('Place profiles are disabled');
    }
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetRead, ids: dto.assetIds });
    const profile = await this.repository.create(auth.user.id, dto.name);
    await this.repository.addExemplars(profile.id, dto.assetIds);
    await this.derivePin(profile.id);
    await this.queuePatternGeneration(profile.id);
    this.logger.log(`Created place profile ${profile.id} (${dto.name}) with ${dto.assetIds.length} exemplars`);
    return this.mapProfile(await this.getOwned(auth, profile.id));
  }

  async getAll(auth: AuthDto): Promise<PlaceProfileResponseDto[]> {
    const profiles = await this.repository.getAll(auth.user.id);
    return Promise.all(profiles.map((profile) => this.mapProfile(profile)));
  }

  async get(auth: AuthDto, id: string): Promise<PlaceProfileResponseDto> {
    return this.mapProfile(await this.getOwned(auth, id));
  }

  /** The exemplar photos themselves, in membership order. */
  async getExemplars(auth: AuthDto, id: string): Promise<AssetResponseDto[]> {
    await this.getOwned(auth, id);
    const rows = await this.repository.getExemplars(id);
    return rows.map((row) => mapAsset(row, { auth }));
  }

  async update(auth: AuthDto, id: string, dto: PlaceProfileUpdateDto): Promise<PlaceProfileResponseDto> {
    const profile = await this.getOwned(auth, id);
    if (dto.name !== undefined) {
      await this.repository.update(id, { name: dto.name });
    }
    const setPin = dto.latitude !== undefined && dto.longitude !== undefined && dto.latitude !== null && dto.longitude !== null;
    const clearPin = dto.latitude === null || dto.longitude === null;
    if (setPin) {
      await this.repository.update(id, {
        latitude: dto.latitude as number,
        longitude: dto.longitude as number,
        pinSource: 'manual',
      });
    } else if (clearPin) {
      await this.repository.update(id, { latitude: null, longitude: null, pinSource: null });
    } else if (dto.latitude !== undefined || dto.longitude !== undefined) {
      throw new BadRequestException('latitude and longitude must be set together (or nulled together)');
    }
    return this.mapProfile(await this.getOwned(auth, profile.id));
  }

  async delete(auth: AuthDto, id: string): Promise<void> {
    await this.getOwned(auth, id);
    await this.repository.delete(id);
  }

  async addExemplars(auth: AuthDto, id: string, dto: PlaceProfileAssetsAddDto): Promise<PlaceProfileResponseDto> {
    const profile = await this.getOwned(auth, id);
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetRead, ids: dto.assetIds });
    await this.repository.addExemplars(id, dto.assetIds);
    await this.derivePin(id);
    await this.refreshPattern(id);
    return this.mapProfile(await this.getOwned(auth, profile.id));
  }

  async removeExemplar(auth: AuthDto, id: string, assetId: string): Promise<PlaceProfileResponseDto> {
    const profile = await this.getOwned(auth, id);
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetRead, ids: [assetId] });
    await this.repository.removeExemplar(id, assetId);
    await this.derivePin(id);
    await this.refreshPattern(id);
    return this.mapProfile(await this.getOwned(auth, profile.id));
  }

  /** "Not this place": hide matched photos from every later search of this profile. */
  async dismiss(auth: AuthDto, id: string, dto: PlaceProfileAssetIdsDto): Promise<void> {
    await this.getOwned(auth, id);
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetRead, ids: dto.assetIds });
    await this.repository.addDismissals(id, dto.assetIds);
    this.logger.log(`place profile ${id}: dismissed ${dto.assetIds.length} result(s)`);
  }

  async undismiss(auth: AuthDto, id: string, assetId: string): Promise<void> {
    await this.getOwned(auth, id);
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetRead, ids: [assetId] });
    await this.repository.removeDismissal(id, assetId);
  }

  async regenerate(auth: AuthDto, id: string): Promise<PlaceProfileResponseDto> {
    const profile = await this.getOwned(auth, id);
    const { placeProfiles } = this.configRepository.getEnv();
    if (!placeProfiles.enabled || !placeProfiles.pattern.url) {
      throw new BadRequestException('Place pattern generation is not configured');
    }
    await this.repository.update(id, { descriptorStatus: 'pending', descriptorError: null });
    await this.jobRepository.queue({ name: JobName.PlacePatternGenerate, data: { id: profile.id } });
    return this.mapProfile(await this.getOwned(auth, id));
  }

  async search(auth: AuthDto, id: string, dto: PlaceSearchDto): Promise<PlaceSearchResponseDto> {
    const profile = await this.getOwned(auth, id);
    const { machineLearning } = await getConfig(
      { configRepo: this.configRepository, metadataRepo: this.systemMetadataRepository, logger: this.logger },
      { withCache: false },
    );
    if (!machineLearning.clip.enabled) {
      throw new BadRequestException('Smart search is not enabled');
    }

    const size = dto.size ?? 100;
    const page = dto.page ?? 1;
    const includeExemplars = dto.includeExemplars ?? false;
    const [exemplarIds, dismissedIds] = await Promise.all([
      this.repository.getExemplarIds(id),
      this.repository.getDismissedIds(id),
    ]);

    const exemplarEmbeddings = await this.repository.getExemplarEmbeddings(id);
    const centroid = centroidOf(exemplarEmbeddings.map((item) => item.embedding));
    if (!centroid) {
      throw new BadRequestException('Exemplar photos have no smart-search embeddings yet');
    }

    const partnerIds = await getMyPartnerIds({
      userId: auth.user.id,
      repository: this.partnerRepository,
      timelineEnabled: true,
    });
    const userIds = [auth.user.id, ...partnerIds];
    // dismissed assets are hard-excluded from every branch, even with includeExemplars
    const excludeIds = [...new Set([...(includeExemplars ? [] : exemplarIds), ...dismissedIds])];
    // Each branch reads a window that grows with the page, so the fused
    // ordering is stable across pages (same approach as ai-interpret search).
    const window = page * size + 1;

    const branches: Array<{ branch: PlaceSearchBranch; assetIds: string[] }> = [];

    const centroidRows = await this.repository.searchByVector({
      embedding: toPgvectorString(centroid),
      userIds,
      excludeIds,
      minSimilarity: PLACE_CENTROID_MIN_SIMILARITY,
      take: window,
    });
    branches.push({ branch: 'centroid', assetIds: centroidRows.map((row) => row.assetId) });

    const descriptor = descriptorQueryText(profile);
    if (profile.descriptorStatus === 'ready' && descriptor) {
      try {
        // encodeText returns the pgvector-format string directly
        const embedding = await this.machineLearningRepository.encodeText(descriptor, {
          modelName: machineLearning.clip.modelName,
        });
        const descriptorRows = await this.repository.searchByVector({
          embedding,
          userIds,
          excludeIds,
          minSimilarity: PLACE_DESCRIPTOR_MIN_SIMILARITY,
          take: window,
        });
        branches.push({ branch: 'descriptor', assetIds: descriptorRows.map((row) => row.assetId) });
      } catch (error) {
        this.logger.warn(`place profile ${id}: descriptor embedding failed, searching centroid only: ${error}`);
      }

      // gated off by default: text-vs-interpretation matching has the loosest
      // notion of "same place" and was filling the result tail with
      // similar-but-different places (see PLACE_FUSION_INTERPRET_BRANCH)
      if (PLACE_FUSION_INTERPRET_BRANCH && this.configRepository.getEnv().aiInterpretSearch.enabled) {
        try {
          const interpret = await this.aiInterpretSearchService.searchAiInterpret(auth, {
            q: descriptor,
            size: window,
            page: 1,
          });
          const excluded = new Set(excludeIds);
          branches.push({ branch: 'interpret', assetIds: interpret.items.map((item) => item.asset.id).filter((assetId) => !excluded.has(assetId)) });
        } catch (error) {
          this.logger.warn(`place profile ${id}: interpret branch failed, ignoring: ${error}`);
        }
      }
    }

    const fused = fusePlaceSearch(branches);
    const start = (page - 1) * size;
    const pageEntries = fused.slice(start, start + size);
    const rows = await this.repository.getAssetsByIds(pageEntries.map((entry) => entry.assetId));
    const byId = new Map(rows.map((row) => [row.id, row]));
    const items = [];
    for (const entry of pageEntries) {
      const row = byId.get(entry.assetId);
      if (row) {
        items.push({ asset: mapAsset(row, { auth }), score: entry.score, branches: entry.branches });
      }
    }
    const nextPage = fused.length > start + size ? page + 1 : null;
    return { items, nextPage };
  }

  /** Writes the profile pin onto matched GPS-less assets through the ai-geolocation apply path. */
  async applyLocation(auth: AuthDto, id: string, dto: PlaceProfileAssetIdsDto): Promise<PlaceApplyLocationResponseDto> {
    const profile = await this.getOwned(auth, id);
    if (profile.latitude === null || profile.longitude === null) {
      throw new BadRequestException('Place profile has no pin; set one before applying locations');
    }
    await requireAccess(this.accessRepository, { auth, permission: Permission.AssetUpdate, ids: dto.assetIds });

    const resolution: ResolvedPlace = {
      provider: 'place-profile',
      kind: 'site',
      name: profile.name,
      latitude: profile.latitude,
      longitude: profile.longitude,
      ...(profile.descriptorText && { description: profile.descriptorText.slice(0, 500) }),
    };
    const runKey = placeProfileRunKey(profile.id);
    const now = new Date().toISOString();
    const geo = await this.mapRepository.reverseGeocode({ latitude: profile.latitude, longitude: profile.longitude });
    const written = { city: geo.city ?? undefined, state: geo.state ?? undefined, country: geo.country ?? undefined };
    let applied = 0;
    let skipped = 0;
    for (const assetId of dto.assetIds) {
      const { preserved } = await this.geolocationRepository.record(assetId, runKey, {
        status: 'preview',
        source: 'place-profile',
        candidate: { name: profile.name, confidence: 'high' },
        resolution,
        resolvedAt: now,
      });
      if (preserved) {
        // a removed/superseded verdict is final — the user turned AI locations down here
        skipped++;
        continue;
      }
      const ok = await this.geolocationRepository.applyIfEmpty(assetId, auth.user.id, runKey, written);
      if (ok) {
        applied++;
      } else {
        skipped++;
      }
    }
    this.logger.log(`place profile ${id} apply-location: ${applied} applied, ${skipped} skipped`);
    return { applied, skipped };
  }

  @OnJob({ name: JobName.PlacePatternGenerate, queue: QueueName.PlaceProfile })
  async handleGeneratePattern({ id }: JobOf<JobName.PlacePatternGenerate>): Promise<JobStatus> {
    const profile = await this.repository.get(id);
    if (!profile) {
      return JobStatus.Skipped;
    }
    const { placeProfiles } = this.configRepository.getEnv();
    if (!placeProfiles.enabled || !placeProfiles.pattern.url) {
      return JobStatus.Skipped;
    }

    await this.repository.update(id, { descriptorStatus: 'pending', descriptorError: null });
    try {
      const photos = await this.buildPatternPhotos(id, placeProfiles.pattern.maxImages);
      let mode: 'vision' | 'text' = 'vision';
      let result;
      try {
        result = await this.patternClient.generatePattern(photos);
      } catch (visionError) {
        // multi-image vision failed (lane rejected the request or returned junk);
        // degrade to synthesizing from the stored interpretation texts alone
        const textPhotos = photos.map(({ dataUri: _dataUri, ...rest }) => rest);
        if (textPhotos.every((photo) => !photo.interpretation)) {
          throw visionError;
        }
        mode = 'text';
        this.logger.warn(`place profile ${id}: vision descriptor failed, retrying text-only (${visionError})`);
        result = await this.patternClient.generatePattern(textPhotos);
      }

      await this.repository.update(id, {
        descriptorText: result.fingerprint,
        descriptorKeywords: result.keywords,
        descriptorStatus: 'ready',
        descriptorMode: mode,
        descriptorError: null,
        descriptorStale: false,
      });
      this.logger.log(`place profile ${id}: descriptor ready (${mode})`);
      return JobStatus.Success;
    } catch (error) {
      const message = error instanceof PlacePatternClientError ? `${error.code}: ${error.message}` : String(error);
      await this.repository.update(id, { descriptorStatus: 'failed', descriptorError: message });
      this.logger.warn(`place profile ${id}: descriptor generation failed (${message})`);
      return JobStatus.Failed;
    }
  }

  /** Labelled photos for the descriptor call: spread-sampled previews + interpretation texts. */
  private async buildPatternPhotos(id: string, maxImages: number): Promise<PatternPhoto[]> {
    const [embeddings, previews] = await Promise.all([
      this.repository.getExemplarEmbeddings(id),
      this.repository.getExemplarPreviews(id),
    ]);
    const previewByAsset = new Map(previews.map((preview) => [preview.assetId, preview]));

    const withPreview = previews.filter((preview) => preview.path !== null);
    const embeddedWithPreview = embeddings.filter((item) => previewByAsset.get(item.assetId)?.path);
    // spread-sample for visual coverage; fall back to membership order when
    // the index has not embedded the exemplars yet
    const chosen =
      embeddedWithPreview.length >= 2
        ? selectDescriptorExemplars(embeddedWithPreview, maxImages)
        : withPreview.slice(0, maxImages).map((preview) => preview.assetId);
    const chosenSet = new Set(chosen);

    const photos: PatternPhoto[] = [];
    let index = 1;
    for (const assetId of chosen) {
      const preview = previewByAsset.get(assetId);
      if (!preview?.path) {
        continue;
      }
      photos.push({
        label: String(index++),
        dataUri: await this.prepareDataUri(preview.path),
        interpretation: this.interpretationText(preview.interpretationDoc),
      });
    }
    // exemplars without a usable preview still contribute their interpretation text
    for (const preview of previews) {
      if (chosenSet.has(preview.assetId) || !preview.interpretationDoc) {
        continue;
      }
      const interpretation = this.interpretationText(preview.interpretationDoc);
      if (interpretation) {
        photos.push({ label: String(index++), interpretation });
      }
    }
    return photos;
  }

  private async prepareDataUri(path: string): Promise<string | undefined> {
    try {
      const buffer = await sharp(path)
        .rotate()
        .resize(1024, 1024, { fit: 'inside', withoutEnlargement: true })
        .jpeg({ quality: 80 })
        .toBuffer();
      return `data:image/jpeg;base64,${buffer.toString('base64')}`;
    } catch (error) {
      this.logger.warn(`place profile: preview ${path} could not be prepared (${error})`);
      return undefined;
    }
  }

  /** Flat text summary of the latest completed interpretation run, for the descriptor prompt. */
  private interpretationText(doc: unknown): string | undefined {
    const parsed = AiInterpretationDocumentSchema.safeParse(doc);
    if (!parsed.success) {
      return undefined;
    }
    const run = findLatestCompletedRun(parsed.data);
    if (!run) {
      return undefined;
    }
    const { result } = run;
    const details = (result.notable_details ?? [])
      .slice(0, 3)
      .map((detail) => detail.detail)
      .filter(Boolean);
    return [result.title, result.literal_description, ...details, (result.search_keywords ?? []).join(', ')]
      .filter((part): part is string => Boolean(part))
      .join('\n');
  }

  /** Exemplar-GPS pin when the exemplars agree closely; clears the pin otherwise. */
  private async derivePin(id: string): Promise<void> {
    const coordinates = await this.repository.getExemplarCoordinates(id);
    if (coordinates.length === 0) {
      await this.repository.update(id, { latitude: null, longitude: null, pinSource: null });
      return;
    }
    if (coordinates.length === 1) {
      await this.repository.update(id, {
        latitude: coordinates[0]!.latitude,
        longitude: coordinates[0]!.longitude,
        pinSource: 'exemplars',
      });
      return;
    }
    let spread = 0;
    for (let i = 0; i < coordinates.length; i++) {
      for (let j = i + 1; j < coordinates.length; j++) {
        spread = Math.max(spread, haversineMeters(coordinates[i]!, coordinates[j]!));
      }
    }
    if (spread > PLACE_PIN_MAX_SPREAD_METERS) {
      await this.repository.update(id, { latitude: null, longitude: null, pinSource: null });
      return;
    }
    const sorted = [...coordinates].sort((a, b) => a.latitude - b.latitude);
    const median = sorted[Math.floor(sorted.length / 2)]!;
    await this.repository.update(id, { latitude: median.latitude, longitude: median.longitude, pinSource: 'exemplars' });
  }

  /** Exemplars changed: the descriptor no longer describes the set exactly. */
  private async refreshPattern(id: string): Promise<void> {
    const profile = await this.repository.get(id);
    if (!profile) {
      return;
    }
    await this.repository.update(id, { descriptorStale: true });
    await this.queuePatternGeneration(id);
  }

  private async queuePatternGeneration(id: string): Promise<void> {
    const { placeProfiles } = this.configRepository.getEnv();
    if (!placeProfiles.enabled || !placeProfiles.pattern.url) {
      return;
    }
    await this.jobRepository.queue({ name: JobName.PlacePatternGenerate, data: { id } });
  }

  private async getOwned(auth: AuthDto, id: string): Promise<PlaceProfileRow> {
    const profile = await this.repository.get(id);
    if (!profile || profile.ownerId !== auth.user.id) {
      throw new BadRequestException('Place profile not found');
    }
    return profile;
  }

  private async mapProfile(profile: PlaceProfileRow): Promise<PlaceProfileResponseDto> {
    const [exemplarCount, embeddings] = await Promise.all([
      this.repository.countExemplars(profile.id),
      this.repository.getExemplarEmbeddings(profile.id),
    ]);
    return {
      id: profile.id,
      name: profile.name,
      ownerId: profile.ownerId,
      descriptorText: profile.descriptorText,
      descriptorKeywords: profile.descriptorKeywords,
      descriptorStatus: profile.descriptorStatus as PlaceProfileResponseDto['descriptorStatus'],
      descriptorMode: (profile.descriptorMode as PlaceProfileResponseDto['descriptorMode']) ?? null,
      descriptorError: profile.descriptorError,
      descriptorStale: profile.descriptorStale,
      latitude: profile.latitude,
      longitude: profile.longitude,
      pinSource: (profile.pinSource as PlaceProfileResponseDto['pinSource']) ?? null,
      exemplarCount,
      coherence: coherenceOf(embeddings.map((item) => item.embedding)),
      createdAt: profile.createdAt.toISOString(),
      updatedAt: profile.updatedAt.toISOString(),
    };
  }
}

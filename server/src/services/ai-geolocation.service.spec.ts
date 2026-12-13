import { BadRequestException } from '@nestjs/common';
import type { AiGeolocationDocument, PlaceConfidence } from 'src/dtos/ai-geolocation.dto.js';
import type { AiInterpretationDocument } from 'src/dtos/ai-image-interpretation.dto.js';
import { mapAsset } from 'src/dtos/asset-response.dto.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { AssetFileType, AssetType, AssetVisibility, JobName, JobStatus } from 'src/enum.js';
import { AccessRepository } from 'src/repositories/access.repository.js';
import { AiGeolocationRepository } from 'src/repositories/ai-geolocation.repository.js';
import { AiImageInterpretationRepository } from 'src/repositories/ai-image-interpretation.repository.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { JobRepository } from 'src/repositories/job.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { MapRepository } from 'src/repositories/map.repository.js';
import { ResourceRepository } from 'src/repositories/resource.repository.js';
import { WebsocketRepository } from 'src/repositories/websocket.repository.js';
import { AiGeolocationResolver } from 'src/services/ai-geolocation-resolver.js';
import { WikidataLookupError } from 'src/services/ai-geolocation-wikidata.client.js';
import { AiGeolocationService, selectGeolocationAttempt } from 'src/services/ai-geolocation.service.js';
import { matchVisualMemory, runGeoGuess } from 'src/services/geo-guess.client.js';
import { AssetFactory } from 'test/factories/asset.factory.js';
import { getForAsset } from 'test/mappers.js';

vi.mock('src/services/geo-guess.client.js');

const ASSET_ID = 'asset-1';
const OWNER_ID = 'user-1';
const runKey = 'a'.repeat(64);
const auth = { user: { id: OWNER_ID } } as AuthDto;
// the event metadata extraction emits after it has rewritten the asset
const extracted = { assetId: ASSET_ID, userId: OWNER_ID, source: 'upload' as const };
// an asset that carries the applied location
const appliedAsset = (overrides: Partial<{ city: string }> = {}) =>
  asset({ exifInfo: exif({ latitude: TOKYO.latitude, longitude: TOKYO.longitude, city: WRITTEN.city, ...overrides }) });
const mappedAsset = AssetFactory.from({
  id: ASSET_ID,
  type: AssetType.Image,
  visibility: AssetVisibility.Timeline,
}).build();

const TOKYO = {
  provider: 'gazetteer' as const,
  kind: 'city' as const,
  name: 'Tokyo',
  latitude: 35.6895,
  longitude: 139.6917,
};
const WRITTEN = { city: 'Tokyo', state: 'Tokyo', country: 'Japan' };

const exif = (
  overrides: Partial<{
    latitude: number | null;
    longitude: number | null;
    city: string | null;
    lockedProperties: string[];
  }> = {},
) => ({
  latitude: null,
  longitude: null,
  city: null,
  state: null,
  country: null,
  lockedProperties: [] as string[],
  ...overrides,
});

const asset = (overrides: Record<string, unknown> = {}) => ({
  id: ASSET_ID,
  ownerId: OWNER_ID,
  visibility: AssetVisibility.Timeline,
  deletedAt: null,
  exifInfo: exif(),
  ...overrides,
});

type Identification = { name: string; type?: 'place' | 'person'; confidence?: 'high' | 'medium' | 'low' };

const interpretation = (...places: Identification[]): AiInterpretationDocument => ({
  schemaVersion: 1,
  runs: {
    [runKey]: {
      model: 'm',
      quant: 'q',
      promptVersion: 'p',
      status: 'completed',
      trigger: 'upload',
      requestedAt: '2026-12-12T00:00:00.000Z',
      finishedAt: '2026-12-12T01:00:00.000Z',
      result: {
        title: 't',
        literal_description: 'd',
        interpretation: 'i',
        notable_details: [],
        identifications: places.map((place) => ({
          name: place.name,
          type: place.type ?? 'place',
          confidence: place.confidence ?? 'high',
          basis: 'b',
        })),
        archive_summary: 's',
        search_keywords: [],
      },
    },
  },
});

const appliedDocument = (overrides: Partial<AiGeolocationDocument['runs'][string]> = {}): AiGeolocationDocument => ({
  schemaVersion: 1,
  runs: {
    [runKey]: {
      status: 'applied',
      candidate: { name: 'Tokyo', confidence: 'high' },
      resolution: TOKYO,
      source: 'interpretation',
      resolvedAt: '2026-12-12T02:00:00.000Z',
      appliedAt: '2026-12-12T02:00:01.000Z',
      updatedAt: '2026-12-12T02:00:01.000Z',
      written: WRITTEN,
      ...overrides,
    },
  },
});

const makeService = (
  options: { enabled?: boolean; mode?: 'preview' | 'apply'; minConfidence?: PlaceConfidence } = {},
) => {
  const dependencies = {
    logger: { setContext: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn(), log: vi.fn() },
    configRepository: {
      getEnv: vi.fn().mockReturnValue({
        aiGeolocation: {
          enabled: options.enabled ?? true,
          mode: options.mode ?? 'apply',
          minConfidence: options.minConfidence ?? 'high',
          allowRegion: false,
          wikidata: { enabled: false, url: 'https://query.wikidata.org/sparql', timeoutMs: 20_000 },
          concurrency: 2,
        },
      }),
    },
    assetRepository: {
      getById: vi.fn().mockResolvedValue(asset()),
      upsertExif: vi.fn().mockResolvedValue(undefined),
      getByIdsWithAllRelationsButStacks: vi.fn().mockResolvedValue([mappedAsset]),
    },
    geolocationRepository: {
      getGeoGuessMatches: vi.fn().mockResolvedValue([]),
      getGeoGuessHints: vi.fn().mockResolvedValue({ SIMILAR_LOOK_LOCATION: [], SIMILAR_TIME_LOCATION: [] }),
      applyIfEmpty: vi.fn().mockResolvedValue(true),
      get: vi.fn().mockResolvedValue(null),
      record: vi.fn((_assetId: string, _runKey: string, run: Record<string, unknown>) =>
        Promise.resolve({ run: { ...run, updatedAt: '2026-12-12T02:00:00.000Z' }, preserved: false }),
      ),
      updateRun: vi.fn().mockResolvedValue(undefined),
      updateRuns: vi.fn().mockResolvedValue({ schemaVersion: 1, runs: {} }),
      findBackfillBatch: vi.fn().mockResolvedValue([]),
    },
    interpretationRepository: { get: vi.fn().mockResolvedValue(interpretation({ name: 'Tokyo' })) },
    mapRepository: { reverseGeocode: vi.fn().mockResolvedValue(WRITTEN) },
    resolver: { resolve: vi.fn().mockResolvedValue({ outcome: 'resolved', place: TOKYO }) },
    jobRepository: { queue: vi.fn(), queueAll: vi.fn().mockResolvedValue(undefined) },
    resourceRepository: { send: vi.fn() },
    websocketRepository: { clientSend: vi.fn() },
    accessRepository: {
      asset: {
        checkOwnerAccess: vi.fn().mockResolvedValue(new Set([ASSET_ID])),
        checkAlbumAccess: vi.fn().mockResolvedValue(new Set()),
        checkPartnerAccess: vi.fn().mockResolvedValue(new Set()),
      },
    },
  };
  const sut = new AiGeolocationService(
    dependencies.logger as never as LoggingRepository,
    dependencies.configRepository as never as ConfigRepository,
    dependencies.assetRepository as never as AssetRepository,
    dependencies.geolocationRepository as never as AiGeolocationRepository,
    dependencies.interpretationRepository as never as AiImageInterpretationRepository,
    dependencies.mapRepository as never as MapRepository,
    dependencies.resolver as never as AiGeolocationResolver,
    dependencies.jobRepository as never as JobRepository,
    dependencies.resourceRepository as never as ResourceRepository,
    dependencies.websocketRepository as never as WebsocketRepository,
    dependencies.accessRepository as never as AccessRepository,
  );
  return { sut, dependencies };
};

describe(selectGeolocationAttempt.name, () => {
  it('should take the newest completed run that names a qualifying place', () => {
    const older = 'b'.repeat(64);
    const document = interpretation({ name: 'Osaka', confidence: 'medium' });
    (document.runs as Record<string, unknown>)[older] = {
      ...document.runs[runKey],
      finishedAt: '2026-12-11T01:00:00.000Z',
      result: {
        ...document.runs[runKey].result,
        identifications: [{ name: 'Kyoto', type: 'place', confidence: 'high', basis: 'b' }],
      },
    };

    expect(selectGeolocationAttempt(document, 'high')).toEqual({
      runKey: older,
      candidates: [{ name: 'Kyoto', confidence: 'high', basis: 'b' }],
    });
  });

  it('should order the places by confidence and keep their order of appearance', () => {
    const document = interpretation(
      { name: 'Osaka', confidence: 'medium' },
      { name: 'Kyoto' },
      { name: 'Nara' },
      { name: 'Someone', type: 'person' },
    );

    expect(selectGeolocationAttempt(document, 'medium')?.candidates.map((candidate) => candidate.name)).toEqual([
      'Kyoto',
      'Nara',
      'Osaka',
    ]);
  });

  it('should ignore places below the confidence floor', () => {
    expect(selectGeolocationAttempt(interpretation({ name: 'Osaka', confidence: 'medium' }), 'high')).toBeUndefined();
  });

  it('should find nothing in a run that only names people or that failed', () => {
    expect(selectGeolocationAttempt(interpretation({ name: 'Someone', type: 'person' }), 'high')).toBeUndefined();

    const failed = interpretation({ name: 'Tokyo' });
    failed.runs[runKey].status = 'failed';
    failed.runs[runKey].result = undefined;
    expect(selectGeolocationAttempt(failed, 'high')).toBeUndefined();
    expect(selectGeolocationAttempt(null, 'high')).toBeUndefined();
  });
});

describe('manual geo-guess', () => {
  const job = { id: ASSET_ID, ownerId: OWNER_ID };
  const camera = { make: 'Canon', model: 'Canon EOS 300D DIGITAL' };
  const photo = asset({
    type: AssetType.Image,
    fileCreatedAt: new Date('2010-11-28T16:00:16Z'),
    originalFileName: 'CRW_4070.CRW',
    exifInfo: { ...exif(), ...camera },
    files: [{ type: AssetFileType.Preview, isEdited: false, path: 'preview.jpg' }],
  });
  const setup = () => {
    const { sut, dependencies: d } = makeService({ mode: 'preview' });
    d.assetRepository.getById.mockResolvedValue(photo);
    vi.mocked(runGeoGuess).mockReset();
    vi.mocked(matchVisualMemory).mockReset();
    return { sut, d };
  };

  const match = {
    ...camera,
    originalFileName: 'CRW_4069.CRW',
    id: 'sibling',
    fileCreatedAt: new Date('2010-11-28T16:00:06Z'),
    latitude: 44.98171,
    longitude: -93.15128,
    similarity: 0.98628062,
    inferred: null,
  };

  it('reuses an independently inferred pin verbatim before lookup or Pi', async () => {
    const { sut, d } = setup();
    d.assetRepository.getById.mockResolvedValue({ ...photo, fileCreatedAt: match.fileCreatedAt, files: [] });
    d.geolocationRepository.getGeoGuessMatches.mockResolvedValue([
      {
        ...match,
        make: null,
        originalFileName: 'renamed.jpg',
        inferred: {
          provider: 'pi',
          kind: 'site',
          name: 'Conservatory',
          latitude: match.latitude,
          longitude: match.longitude,
        },
      },
    ]);
    expect(await sut.handleGeoGuess(job)).toBe(JobStatus.Success);
    expect(d.geolocationRepository.getGeoGuessMatches).toHaveBeenCalledWith(ASSET_ID, OWNER_ID, match.fileCreatedAt);
    expect(d.geolocationRepository.record).toHaveBeenCalledWith(
      ASSET_ID,
      expect.any(String),
      expect.objectContaining({
        resolution: {
          provider: 'similar-photo',
          kind: 'site',
          name: 'Conservatory',
          latitude: match.latitude,
          longitude: match.longitude,
          similarity: match.similarity,
          timeDeltaSeconds: 0,
          matchRule: 'near-duplicate',
        },
      }),
    );
    expect(d.geolocationRepository.applyIfEmpty).toHaveBeenCalledOnce();
    expect(d.resolver.resolve).not.toHaveBeenCalled();
    expect(runGeoGuess).not.toHaveBeenCalled();
  });

  const sequence = { ...match, similarity: 0.808401 };
  it('reuses the adjacent frame instead of a visually closer inherited copy, lookup or Pi', async () => {
    const { sut, d } = setup();
    d.geolocationRepository.getGeoGuessMatches.mockResolvedValue([
      { ...match, originalFileName: 'CRW_4069.jpg', similarity: 0.818131, inferred: { provider: 'similar-photo' } },
      {
        ...sequence,
        inferred: {
          provider: 'pi',
          name: 'Conservatory',
          kind: 'site',
          latitude: match.latitude,
          longitude: match.longitude,
        },
      },
    ]);
    expect(await sut.handleGeoGuess(job)).toBe(JobStatus.Success);
    expect(d.geolocationRepository.record.mock.calls[0][2].resolution).toEqual({
      provider: 'similar-photo',
      matchRule: 'camera-sequence',
      name: 'Conservatory',
      kind: 'site',
      latitude: match.latitude,
      longitude: match.longitude,
      similarity: sequence.similarity,
      timeDeltaSeconds: 10,
    });
    expect(d.geolocationRepository.applyIfEmpty).toHaveBeenCalledOnce();
    expect(d.resolver.resolve).not.toHaveBeenCalled();
    expect(runGeoGuess).not.toHaveBeenCalled();
  });

  it('reuses a same-camera sibling regardless of filenames', async () => {
    const { sut, d } = setup();
    d.geolocationRepository.getGeoGuessMatches.mockResolvedValue([
      { ...sequence, originalFileName: 'holiday 999.jpg' },
    ]);
    await sut.handleGeoGuess(job);
    expect(d.geolocationRepository.record.mock.calls[0][2].resolution).toMatchObject({
      matchRule: 'camera-sequence',
      similarity: sequence.similarity,
      timeDeltaSeconds: 10,
    });
    expect(runGeoGuess).not.toHaveBeenCalled();
  });

  it('accepts the 75% and 30-second boundaries together', async () => {
    const { sut, d } = setup();
    d.geolocationRepository.getGeoGuessMatches.mockResolvedValue([
      { ...sequence, fileCreatedAt: new Date('2010-11-28T16:00:46Z'), similarity: 0.75 },
    ]);
    await sut.handleGeoGuess(job);
    expect(d.geolocationRepository.record.mock.calls[0][2].resolution).toMatchObject({
      matchRule: 'camera-sequence',
      timeDeltaSeconds: 30,
      similarity: 0.75,
    });
  });

  it.each([
    { make: 'Other' },
    { model: 'Other' },
    { model: null },
    { make: null },
    { similarity: 0.7499 },
    { fileCreatedAt: new Date('2010-11-28T16:00:46.001Z') },
  ])('falls back to interpretation when the sequence check fails: %j', async (changes) => {
    const { sut, d } = setup();
    d.geolocationRepository.getGeoGuessMatches.mockResolvedValue([{ ...sequence, ...changes }]);
    await sut.handleGeoGuess(job);
    expect(d.resolver.resolve).toHaveBeenCalledWith('Tokyo');
  });

  it('uses the strongest consistent GPS pin, not a coordinate average', async () => {
    const { sut, d } = setup();
    d.assetRepository.getById.mockResolvedValue({
      ...photo,
      fileCreatedAt: new Date(match.fileCreatedAt.getTime() + 9000),
    });
    d.geolocationRepository.getGeoGuessMatches.mockResolvedValue([
      match,
      { ...match, similarity: 0.98, latitude: 44.98172 },
    ]);
    await sut.handleGeoGuess(job);
    expect(d.mapRepository.reverseGeocode).toHaveBeenCalledWith({
      latitude: match.latitude,
      longitude: match.longitude,
    });
    expect(d.geolocationRepository.record.mock.calls[0][2].resolution).toMatchObject({ timeDeltaSeconds: 9 });
  });

  it.each([
    [match, { ...match, latitude: 0 }],
    [match, { ...sequence, latitude: 0 }],
    [{ ...match, inferred: { provider: 'similar-photo' } }],
  ])('does not copy conflicting or inherited pins', async (...matches) => {
    const { sut, d } = setup();
    d.geolocationRepository.getGeoGuessMatches.mockResolvedValue(matches);
    await sut.handleGeoGuess(job);
    expect(d.resolver.resolve).toHaveBeenCalledWith('Tokyo');
  });

  it('applies an explicit high-confidence lookup without Pi even in automatic preview mode', async () => {
    const { sut, d } = setup();
    await sut.handleGeoGuess(job);
    expect(d.resolver.resolve).toHaveBeenCalledWith('Tokyo');
    expect(runGeoGuess).not.toHaveBeenCalled();
    expect(d.geolocationRepository.applyIfEmpty).toHaveBeenCalledWith(
      ASSET_ID,
      OWNER_ID,
      expect.stringMatching(/^[a-f0-9]{64}$/),
      WRITTEN,
    );
    expect(d.websocketRepository.clientSend).toHaveBeenCalled();
  });

  const reference = {
    ...match,
    path: 'other.jpg',
    confirmed: false,
    city: 'Jakarta',
    state: null,
    country: null,
    inliers: 130,
    ratio: 0.86,
    coverage: 0.43,
  };
  const withMemory = () => {
    const { sut, d } = setup();
    d.interpretationRepository.get.mockResolvedValue(null);
    d.geolocationRepository.getGeoGuessHints.mockResolvedValue({
      visualMemory: [reference],
      SIMILAR_LOOK_LOCATION: [],
      SIMILAR_TIME_LOCATION: [],
    });
    return { sut, d };
  };
  it('uses independent time-separated visual matches without Pi', async () => {
    const { sut, d } = withMemory();
    vi.mocked(matchVisualMemory).mockResolvedValue([
      reference,
      { ...reference, path: 'another.jpg', fileCreatedAt: new Date('2021-12-01') },
    ]);
    expect(await sut.handleGeoGuess(job)).toBe(JobStatus.Success);
    expect(d.geolocationRepository.record.mock.calls[0][2].resolution).toMatchObject({
      matchRule: 'visual-memory',
      provider: 'similar-photo',
      visualReferences: 2,
      visualInliers: 130,
      latitude: reference.latitude,
    });
    expect(d.geolocationRepository.applyIfEmpty).toHaveBeenCalledOnce();
    expect(runGeoGuess).not.toHaveBeenCalled();
  });
  it('requires owner review for a single scene or burst', async () => {
    const { sut, d } = withMemory();
    vi.mocked(matchVisualMemory).mockResolvedValue([reference, { ...reference, path: 'another.jpg' }]);
    await sut.handleGeoGuess(job);
    expect(d.geolocationRepository.record.mock.calls[0][2]).toMatchObject({
      status: 'ambiguous',
      candidates: [{ name: 'Jakarta', longitude: reference.longitude }],
    });
    expect(d.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
    expect(runGeoGuess).not.toHaveBeenCalled();
  });
  it('falls through on conflicting locations or matcher failure without exposing paths to Pi', async () => {
    const { sut, d } = withMemory();
    vi.mocked(matchVisualMemory)
      .mockResolvedValueOnce([reference, { ...reference, latitude: 5 }])
      .mockRejectedValueOnce(new Error('offline'));
    vi.mocked(runGeoGuess).mockResolvedValue({
      model: 'm',
      place: 'Unknown',
      confidence: 'Unknown',
      latitude: null,
      longitude: null,
      reason: 'unknown',
    });
    await sut.handleGeoGuess(job);
    await sut.handleGeoGuess(job);
    expect(runGeoGuess).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(vi.mocked(runGeoGuess).mock.calls)).not.toContain('other.jpg');
    expect(d.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
  });

  it('uses the preview and both hints for a weak interpretation', async () => {
    const { sut, d } = setup();
    d.interpretationRepository.get.mockResolvedValue(interpretation({ name: 'Tokyo', confidence: 'medium' }));
    const hints = { SIMILAR_LOOK_LOCATION: [{ similarity: 0.9 }], SIMILAR_TIME_LOCATION: [{ latitude: 12 }] };
    d.geolocationRepository.getGeoGuessHints.mockResolvedValue(hints);
    vi.mocked(runGeoGuess).mockResolvedValue({
      model: 'm',
      place: 'Temple',
      confidence: 'Exact',
      latitude: 0,
      longitude: 1,
      reason: 'listing',
    });
    await sut.handleGeoGuess(job);
    expect(d.resolver.resolve).not.toHaveBeenCalled();
    expect(runGeoGuess).toHaveBeenCalledWith('preview.jpg', hints);
    expect(d.geolocationRepository.record).toHaveBeenCalledWith(
      ASSET_ID,
      expect.any(String),
      expect.objectContaining({
        source: 'geo-guess',
        model: 'm',
        resolution: expect.objectContaining({ provider: 'pi', latitude: 0 }),
      }),
    );
    expect(d.geolocationRepository.applyIfEmpty).toHaveBeenCalled();
  });

  it('records possible branches for review without applying a coarse guess', async () => {
    const { sut, d } = setup();
    d.interpretationRepository.get.mockResolvedValue(null);
    const candidates = [{ name: 'Branch', latitude: 1, longitude: 2, description: 'Listing' }];
    vi.mocked(runGeoGuess).mockResolvedValue({
      model: 'm',
      place: 'Hospital',
      confidence: 'City/Region Only',
      latitude: null,
      longitude: null,
      reason: 'Several branches',
      candidates,
    });
    expect(await sut.handleGeoGuess(job)).toBe(JobStatus.Success);
    expect(d.geolocationRepository.record).toHaveBeenCalledWith(
      ASSET_ID,
      expect.any(String),
      expect.objectContaining({ status: 'ambiguous', candidates }),
    );
    expect(d.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
  });

  it('keeps separate failures and never applies coarse results or agent errors', async () => {
    const { sut, d } = setup();
    d.interpretationRepository.get.mockResolvedValue(null);
    vi.mocked(runGeoGuess)
      .mockResolvedValueOnce({
        model: 'm',
        place: 'Tokyo',
        confidence: 'City/Region Only',
        latitude: 2,
        longitude: 3,
        reason: 'No venue',
      })
      .mockRejectedValueOnce(new Error('Pi timeout'));
    await sut.handleGeoGuess(job);
    await sut.handleGeoGuess(job);
    const [first, second] = d.geolocationRepository.record.mock.calls;
    expect(first[1]).not.toBe(second[1]);
    expect(first[2]).toMatchObject({ status: 'too_coarse', error: 'City/Region Only: No venue' });
    expect(second[2]).toMatchObject({ status: 'error', error: 'Pi timeout' });
    expect(d.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
  });

  it.each(['unresolved', 'ambiguous', 'too_coarse'])('falls back to Pi after a %s place lookup', async (outcome) => {
    const { sut, d } = setup();
    const place = 'Marjorie McNeely Conservatory';
    d.interpretationRepository.get.mockResolvedValue(interpretation({ name: place }));
    d.resolver.resolve.mockResolvedValue({ outcome });
    const hints = { SIMILAR_LOOK_LOCATION: [{ similarity: 0.93 }], SIMILAR_TIME_LOCATION: [{ latitude: 45 }] };
    d.geolocationRepository.getGeoGuessHints.mockResolvedValue(hints);
    vi.mocked(runGeoGuess).mockResolvedValue({
      model: 'm',
      place,
      confidence: 'Exact',
      latitude: 45,
      longitude: -93,
      reason: 'Sign and listing',
    });
    expect(await sut.handleGeoGuess(job)).toBe(JobStatus.Success);
    expect(runGeoGuess).toHaveBeenCalledWith('preview.jpg', { ...hints, INTERPRETED_PLACE: place });
    expect(d.geolocationRepository.record).toHaveBeenCalledWith(
      ASSET_ID,
      expect.any(String),
      expect.objectContaining({
        lookupFailure: outcome,
        interpretationRunKey: runKey,
        resolution: expect.objectContaining({ provider: 'pi' }),
      }),
    );
    expect(d.geolocationRepository.applyIfEmpty).toHaveBeenCalledOnce();
  });

  it('keeps both the lookup failure and Pi failure without writing a location', async () => {
    const { sut, d } = setup();
    d.resolver.resolve.mockRejectedValue(new WikidataLookupError('HTTP 400', 'client_error'));
    vi.mocked(runGeoGuess).mockRejectedValue(new Error('Pi timed out'));
    expect(await sut.handleGeoGuess(job)).toBe(JobStatus.Failed);
    expect(d.geolocationRepository.record).toHaveBeenCalledWith(
      ASSET_ID,
      expect.any(String),
      expect.objectContaining({ status: 'error', lookupFailure: 'client_error', error: 'Pi timed out' }),
    );
    expect(d.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
  });

  it('does not send a preview after an ownership change', async () => {
    const { sut, d } = setup();
    d.assetRepository.getById.mockResolvedValue({ ...photo, ownerId: 'other' });
    expect(await sut.handleGeoGuess(job)).toBe(JobStatus.Skipped);
    expect(runGeoGuess).not.toHaveBeenCalled();
  });
});

describe(`${AiGeolocationService.name} (apply)`, () => {
  it('should write the resolved location unlocked and record it as applied', async () => {
    const { sut, dependencies } = makeService();

    await expect(sut.handleGeolocate({ id: ASSET_ID, source: 'interpretation' })).resolves.toBe(JobStatus.Success);

    expect(dependencies.resolver.resolve).toHaveBeenCalledWith('Tokyo');
    expect(dependencies.mapRepository.reverseGeocode).toHaveBeenCalledWith({
      latitude: TOKYO.latitude,
      longitude: TOKYO.longitude,
    });
    expect(dependencies.geolocationRepository.applyIfEmpty).toHaveBeenCalledWith(ASSET_ID, OWNER_ID, runKey, WRITTEN);
    // resolved and recorded first, so an interrupted write leaves a convertible preview
    expect(dependencies.geolocationRepository.record).toHaveBeenCalledWith(ASSET_ID, runKey, {
      status: 'preview',
      candidate: { name: 'Tokyo', confidence: 'high', basis: 'b' },
      resolution: TOKYO,
      source: 'interpretation',
      resolvedAt: expect.any(String),
    });
  });

  it('should write the coordinates alone when reverse geocoding returns no names', async () => {
    const { sut, dependencies } = makeService();
    dependencies.mapRepository.reverseGeocode.mockResolvedValue({ city: null, state: null, country: null });

    await sut.handleGeolocate({ id: ASSET_ID });

    expect(dependencies.geolocationRepository.applyIfEmpty).toHaveBeenCalledWith(ASSET_ID, OWNER_ID, runKey, {});
  });

  it('should tell the owner what a manual location edit would', async () => {
    const { sut, dependencies } = makeService();

    await sut.handleGeolocate({ id: ASSET_ID, source: 'interpretation' });

    expect(dependencies.resourceRepository.send).toHaveBeenCalledWith({
      userIds: [OWNER_ID],
      changed: [`/assets/${ASSET_ID}`, '/map/markers'],
    });
    expect(dependencies.websocketRepository.clientSend).toHaveBeenCalledWith(
      'on_asset_update',
      OWNER_ID,
      mapAsset(getForAsset(mappedAsset), { auth }),
    );
  });

  it('should send no per-asset event during a backfill', async () => {
    const { sut, dependencies } = makeService();

    await sut.handleGeolocate({ id: ASSET_ID, source: 'backfill' });

    expect(dependencies.websocketRepository.clientSend).not.toHaveBeenCalled();
    // the viewer's map is refreshed, at most once per interval
    expect(dependencies.resourceRepository.send).toHaveBeenCalledTimes(1);
    expect(dependencies.resourceRepository.send).toHaveBeenCalledWith({
      userIds: [OWNER_ID],
      changed: ['/map/markers'],
    });
  });

  it('should send nothing when the place does not resolve', async () => {
    const { sut, dependencies } = makeService();
    dependencies.resolver.resolve.mockResolvedValue({ outcome: 'unresolved' });

    await sut.handleGeolocate({ id: ASSET_ID, source: 'interpretation' });

    expect(dependencies.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
    expect(dependencies.resourceRepository.send).not.toHaveBeenCalled();
    expect(dependencies.geolocationRepository.record).toHaveBeenCalledWith(ASSET_ID, runKey, {
      status: 'unresolved',
      candidate: { name: 'Tokyo', confidence: 'high', basis: 'b' },
      source: 'interpretation',
      resolvedAt: expect.any(String),
    });
  });
});

describe(`${AiGeolocationService.name} (eligibility)`, () => {
  it('should leave an asset that already has coordinates alone', async () => {
    const { sut, dependencies } = makeService();
    dependencies.assetRepository.getById.mockResolvedValue(
      asset({ exifInfo: exif({ latitude: 48.85, longitude: 2.35 }) }),
    );

    await expect(sut.handleGeolocate({ id: ASSET_ID })).resolves.toBe(JobStatus.Skipped);

    expect(dependencies.resolver.resolve).not.toHaveBeenCalled();
    expect(dependencies.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
    expect(dependencies.geolocationRepository.record).not.toHaveBeenCalled();
  });

  it.each([
    ['trashed', asset({ deletedAt: new Date() })],
    ['hidden', asset({ visibility: AssetVisibility.Hidden })],
    ['locked', asset({ visibility: AssetVisibility.Locked })],
  ])('should skip a %s asset', async (_label, candidate) => {
    const { sut, dependencies } = makeService();
    dependencies.assetRepository.getById.mockResolvedValue(candidate);

    await expect(sut.handleGeolocate({ id: ASSET_ID })).resolves.toBe(JobStatus.Skipped);

    expect(dependencies.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
    expect(dependencies.geolocationRepository.record).not.toHaveBeenCalled();
  });

  it('should skip a missing asset', async () => {
    const { sut, dependencies } = makeService();
    dependencies.assetRepository.getById.mockResolvedValue(undefined);

    await expect(sut.handleGeolocate({ id: ASSET_ID })).resolves.toBe(JobStatus.Skipped);
    expect(dependencies.interpretationRepository.get).not.toHaveBeenCalled();
  });

  it('should do nothing while the feature is disabled', async () => {
    const { sut, dependencies } = makeService({ enabled: false });

    await expect(sut.handleGeolocate({ id: ASSET_ID })).resolves.toBe(JobStatus.Skipped);

    expect(dependencies.assetRepository.getById).not.toHaveBeenCalled();
  });

  it('should record nothing when no place is named confidently enough', async () => {
    const { sut, dependencies } = makeService();
    dependencies.interpretationRepository.get.mockResolvedValue(
      interpretation({ name: 'Osaka', confidence: 'medium' }),
    );

    await expect(sut.handleGeolocate({ id: ASSET_ID })).resolves.toBe(JobStatus.Skipped);

    expect(dependencies.resolver.resolve).not.toHaveBeenCalled();
    expect(dependencies.geolocationRepository.record).not.toHaveBeenCalled();
  });

  it('should take the strongest place first and fall back to the next', async () => {
    const { sut, dependencies } = makeService({ minConfidence: 'medium' });
    dependencies.interpretationRepository.get.mockResolvedValue(
      interpretation({ name: 'Osaka', confidence: 'medium' }, { name: 'Tokyo' }),
    );
    const OSAKA = { ...TOKYO, name: 'Osaka', latitude: 34.69, longitude: 135.5 };
    dependencies.resolver.resolve.mockImplementation((name: string) =>
      name === 'Osaka' ? { outcome: 'resolved', place: OSAKA } : { outcome: 'unresolved' },
    );

    await sut.handleGeolocate({ id: ASSET_ID });

    expect(dependencies.resolver.resolve.mock.calls.map((call) => call[0])).toEqual(['Tokyo', 'Osaka']);
    expect(dependencies.geolocationRepository.record).toHaveBeenCalledWith(
      ASSET_ID,
      runKey,
      expect.objectContaining({ status: 'preview', candidate: { name: 'Osaka', confidence: 'medium', basis: 'b' } }),
    );
  });

  it('should settle for the most telling failure', async () => {
    const { sut, dependencies } = makeService({ minConfidence: 'medium' });
    dependencies.interpretationRepository.get.mockResolvedValue(
      interpretation({ name: 'a crowded temple terrace' }, { name: 'Springfield', confidence: 'medium' }),
    );
    dependencies.resolver.resolve.mockImplementation((name: string) =>
      name === 'Springfield' ? { outcome: 'ambiguous' } : { outcome: 'unresolved' },
    );

    await sut.handleGeolocate({ id: ASSET_ID });

    expect(dependencies.geolocationRepository.record).toHaveBeenCalledWith(
      ASSET_ID,
      runKey,
      expect.objectContaining({
        status: 'ambiguous',
        candidate: { name: 'Springfield', confidence: 'medium', basis: 'b' },
      }),
    );
  });
});

describe(`${AiGeolocationService.name} (existing records)`, () => {
  it('should apply a preview without looking the name up again', async () => {
    const { sut, dependencies } = makeService();
    dependencies.geolocationRepository.get.mockResolvedValue(
      appliedDocument({ status: 'preview', appliedAt: undefined, written: undefined }),
    );

    await sut.handleGeolocate({ id: ASSET_ID, source: 'backfill' });

    expect(dependencies.resolver.resolve).not.toHaveBeenCalled();
    expect(dependencies.geolocationRepository.applyIfEmpty).toHaveBeenCalled();
    expect(dependencies.geolocationRepository.record).not.toHaveBeenCalled();
  });

  it('should leave a preview as it is while in preview mode', async () => {
    const { sut, dependencies } = makeService({ mode: 'preview' });
    dependencies.geolocationRepository.get.mockResolvedValue(
      appliedDocument({ status: 'preview', appliedAt: undefined, written: undefined }),
    );

    await expect(sut.handleGeolocate({ id: ASSET_ID })).resolves.toBe(JobStatus.Skipped);

    expect(dependencies.resolver.resolve).not.toHaveBeenCalled();
    expect(dependencies.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
  });

  it('should write nothing in preview mode', async () => {
    const { sut, dependencies } = makeService({ mode: 'preview' });

    await sut.handleGeolocate({ id: ASSET_ID, source: 'backfill' });

    expect(dependencies.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
    expect(dependencies.resourceRepository.send).not.toHaveBeenCalled();
    expect(dependencies.geolocationRepository.record).toHaveBeenCalledWith(
      ASSET_ID,
      runKey,
      expect.objectContaining({ status: 'preview', resolution: TOKYO, source: 'backfill' }),
    );
    expect(dependencies.geolocationRepository.updateRun).not.toHaveBeenCalled();
  });

  it.each(['unresolved', 'ambiguous', 'too_coarse'] as const)(
    'should not look up a run again that was %s',
    async (status) => {
      const { sut, dependencies } = makeService();
      dependencies.geolocationRepository.get.mockResolvedValue(
        appliedDocument({ status, resolution: undefined, appliedAt: undefined, written: undefined }),
      );

      await expect(sut.handleGeolocate({ id: ASSET_ID })).resolves.toBe(JobStatus.Skipped);

      expect(dependencies.resolver.resolve).not.toHaveBeenCalled();
    },
  );

  it.each(['removed', 'superseded'] as const)(
    'should never apply anything again once a location was %s',
    async (status) => {
      const { sut, dependencies } = makeService();
      dependencies.geolocationRepository.get.mockResolvedValue(appliedDocument({ status }));

      await expect(sut.handleGeolocate({ id: ASSET_ID, source: 'backfill' })).resolves.toBe(JobStatus.Skipped);

      expect(dependencies.resolver.resolve).not.toHaveBeenCalled();
      expect(dependencies.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
    },
  );

  it('should retry a run whose lookup failed', async () => {
    const { sut, dependencies } = makeService();
    dependencies.geolocationRepository.get.mockResolvedValue(
      appliedDocument({
        status: 'error',
        resolution: undefined,
        appliedAt: undefined,
        written: undefined,
        error: 'HTTP 429',
      }),
    );

    await sut.handleGeolocate({ id: ASSET_ID, source: 'backfill' });

    expect(dependencies.resolver.resolve).toHaveBeenCalledWith('Tokyo');
    expect(dependencies.geolocationRepository.applyIfEmpty).toHaveBeenCalled();
  });

  it('should withhold the write while the coordinates are locked', async () => {
    const { sut, dependencies } = makeService();
    dependencies.assetRepository.getById.mockResolvedValue(
      asset({ exifInfo: exif({ lockedProperties: ['latitude', 'longitude'] }) }),
    );

    await sut.handleGeolocate({ id: ASSET_ID });

    expect(dependencies.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
    expect(dependencies.geolocationRepository.updateRun).toHaveBeenCalledWith(ASSET_ID, runKey, {
      error: 'The coordinates are locked, so the location was not written',
    });
    expect(dependencies.resourceRepository.send).not.toHaveBeenCalled();
  });
});

describe(`${AiGeolocationService.name} (lookup failures)`, () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should retry a rate-limited lookup and then record it as an error', async () => {
    const { sut, dependencies } = makeService();
    dependencies.resolver.resolve.mockRejectedValue(new WikidataLookupError('HTTP 429', 'rate_limited'));

    const pending = sut.handleGeolocate({ id: ASSET_ID });
    await vi.advanceTimersByTimeAsync(20_000);

    await expect(pending).resolves.toBe(JobStatus.Success);

    expect(dependencies.resolver.resolve).toHaveBeenCalledTimes(3);
    expect(dependencies.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
    expect(dependencies.geolocationRepository.record).toHaveBeenCalledWith(ASSET_ID, runKey, {
      status: 'error',
      candidate: { name: 'Tokyo', confidence: 'high', basis: 'b' },
      source: 'backfill',
      resolvedAt: expect.any(String),
      error: 'HTTP 429',
    });
  });

  it('should not retry a rejected query', async () => {
    const { sut, dependencies } = makeService();
    dependencies.resolver.resolve.mockRejectedValue(new WikidataLookupError('HTTP 400', 'client_error'));

    await expect(sut.handleGeolocate({ id: ASSET_ID })).resolves.toBe(JobStatus.Success);

    expect(dependencies.resolver.resolve).toHaveBeenCalledTimes(1);
    expect(dependencies.geolocationRepository.record).toHaveBeenCalledWith(
      ASSET_ID,
      runKey,
      expect.objectContaining({ status: 'error' }),
    );
  });

  it('should hand an unexpected failure to the job queue to retry', async () => {
    const { sut, dependencies } = makeService();
    dependencies.resolver.resolve.mockRejectedValue(new Error('connection terminated'));

    await expect(sut.handleGeolocate({ id: ASSET_ID })).rejects.toThrow('connection terminated');

    expect(dependencies.resolver.resolve).toHaveBeenCalledTimes(1);
    expect(dependencies.geolocationRepository.record).not.toHaveBeenCalled();
  });
});

describe(`${AiGeolocationService.name} (repair)`, () => {
  it('should write an applied location again when a refresh emptied it', async () => {
    const { sut, dependencies } = makeService();
    dependencies.geolocationRepository.get.mockResolvedValue(appliedDocument());

    await sut.onAssetMetadataExtracted(extracted);

    expect(dependencies.geolocationRepository.applyIfEmpty).toHaveBeenCalledWith(ASSET_ID, OWNER_ID, runKey, WRITTEN);
    expect(dependencies.resolver.resolve).not.toHaveBeenCalled();
  });

  it('should mark the record superseded when the coordinates moved', async () => {
    const { sut, dependencies } = makeService();
    dependencies.geolocationRepository.get.mockResolvedValue(appliedDocument());
    dependencies.assetRepository.getById.mockResolvedValue(
      asset({ exifInfo: exif({ latitude: 48.8566, longitude: 2.3522 }) }),
    );

    await sut.onAssetMetadataExtracted(extracted);

    expect(dependencies.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
    expect(dependencies.geolocationRepository.updateRun).toHaveBeenCalledWith(ASSET_ID, runKey, {
      status: 'superseded',
    });
  });

  it('should leave a location that moved only slightly alone', async () => {
    const { sut, dependencies } = makeService();
    dependencies.geolocationRepository.get.mockResolvedValue(appliedDocument());
    dependencies.assetRepository.getById.mockResolvedValue(
      asset({ exifInfo: exif({ latitude: TOKYO.latitude + 0.0002, longitude: TOKYO.longitude }) }),
    );

    await sut.onAssetMetadataExtracted(extracted);

    expect(dependencies.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
    expect(dependencies.geolocationRepository.updateRun).not.toHaveBeenCalled();
  });

  it('should be a no-op for an asset without an applied record', async () => {
    const { sut, dependencies } = makeService();
    dependencies.geolocationRepository.get.mockResolvedValue(appliedDocument({ status: 'preview' }));

    await sut.onAssetMetadataExtracted(extracted);

    expect(dependencies.assetRepository.getById).not.toHaveBeenCalled();
    expect(dependencies.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
  });

  it('should not write while in preview mode', async () => {
    const { sut, dependencies } = makeService({ mode: 'preview' });
    dependencies.geolocationRepository.get.mockResolvedValue(appliedDocument());

    await sut.onAssetMetadataExtracted(extracted);

    expect(dependencies.geolocationRepository.applyIfEmpty).not.toHaveBeenCalled();
  });

  it('repairs manual results independently of the automatic preview gate', async () => {
    const { sut, dependencies } = makeService({ mode: 'preview' });
    dependencies.geolocationRepository.get.mockResolvedValue(appliedDocument({ source: 'geo-guess' }));
    await sut.onAssetMetadataExtracted(extracted);
    expect(dependencies.geolocationRepository.applyIfEmpty).toHaveBeenCalledWith(ASSET_ID, OWNER_ID, runKey, WRITTEN);
  });

  it('should swallow its own failures', async () => {
    const { sut, dependencies } = makeService();
    dependencies.geolocationRepository.get.mockRejectedValue(new Error('connection terminated'));

    await expect(sut.onAssetMetadataExtracted(extracted)).resolves.toBeUndefined();

    expect(dependencies.logger.warn).toHaveBeenCalledWith(
      'AI geolocation repair failed for asset-1: connection terminated',
    );
  });
});

describe(`${AiGeolocationService.name} (remove)`, () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should clear the coordinates and the names the feature wrote', async () => {
    const { sut, dependencies } = makeService();
    dependencies.assetRepository.getById.mockResolvedValue(appliedAsset());
    dependencies.geolocationRepository.get.mockResolvedValue(appliedDocument());

    await sut.remove(auth, ASSET_ID);

    expect(dependencies.assetRepository.upsertExif).toHaveBeenCalledWith({
      exif: { assetId: ASSET_ID, latitude: null, longitude: null, city: null, state: undefined, country: undefined },
      lockedPropertiesBehavior: 'skip',
    });
    expect(dependencies.geolocationRepository.updateRuns).toHaveBeenCalledWith(ASSET_ID, expect.any(Function));
    const markRemoved = dependencies.geolocationRepository.updateRuns.mock.calls[0][1] as (run: {
      status: string;
    }) => unknown;
    expect(markRemoved({ status: 'applied' })).toMatchObject({ status: 'removed' });
    expect(markRemoved({ status: 'preview' })).toBeUndefined();
    expect(dependencies.resourceRepository.send).toHaveBeenCalledWith({
      userIds: [OWNER_ID],
      changed: [`/assets/${ASSET_ID}`, '/map/markers'],
    });
  });

  it('should keep a city that was changed afterwards', async () => {
    const { sut, dependencies } = makeService();
    dependencies.assetRepository.getById.mockResolvedValue(appliedAsset({ city: 'Edo' }));
    dependencies.geolocationRepository.get.mockResolvedValue(appliedDocument());

    await sut.remove(auth, ASSET_ID);

    expect(dependencies.assetRepository.upsertExif).toHaveBeenCalledWith({
      exif: expect.objectContaining({ latitude: null, longitude: null, city: undefined }),
      lockedPropertiesBehavior: 'skip',
    });
  });

  it('should reject an asset that has no AI-inferred location', async () => {
    const { sut, dependencies } = makeService();
    dependencies.geolocationRepository.get.mockResolvedValue(appliedDocument({ status: 'removed' }));
    dependencies.assetRepository.getById.mockResolvedValue(appliedAsset());

    await expect(sut.remove(auth, ASSET_ID)).rejects.toBeInstanceOf(BadRequestException);

    expect(dependencies.assetRepository.upsertExif).not.toHaveBeenCalled();
  });

  it('should reject a caller without update access to the asset', async () => {
    const { sut, dependencies } = makeService();
    dependencies.accessRepository.asset.checkOwnerAccess.mockResolvedValue(new Set());

    await expect(sut.remove(auth, ASSET_ID)).rejects.toBeInstanceOf(BadRequestException);

    expect(dependencies.accessRepository.asset.checkOwnerAccess).toHaveBeenCalledWith(
      OWNER_ID,
      new Set([ASSET_ID]),
      undefined,
    );
    expect(dependencies.assetRepository.upsertExif).not.toHaveBeenCalled();
  });

  it('should still work while the feature is disabled', async () => {
    const { sut, dependencies } = makeService({ enabled: false });
    dependencies.assetRepository.getById.mockResolvedValue(appliedAsset());
    dependencies.geolocationRepository.get.mockResolvedValue(appliedDocument());

    await expect(sut.remove(auth, ASSET_ID)).resolves.toEqual(mapAsset(getForAsset(mappedAsset), { auth }));
  });
});

describe(`${AiGeolocationService.name} (backfill)`, () => {
  const page = Array.from({ length: 1000 }, (_, index) => `asset-${index}`);

  it('should queue each candidate once at bulk priority', async () => {
    const { sut, dependencies } = makeService();
    dependencies.geolocationRepository.findBackfillBatch
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce(['asset-last'])
      .mockResolvedValue([] as string[]);

    await expect(sut.handleQueueAll()).resolves.toBe(JobStatus.Success);

    expect(dependencies.geolocationRepository.findBackfillBatch.mock.calls).toEqual([
      [{ after: undefined, limit: 1000, minConfidence: 'high' }],
      [{ after: 'asset-999', limit: 1000, minConfidence: 'high' }],
    ]);
    expect(dependencies.jobRepository.queueAll).toHaveBeenCalledTimes(2);
    expect(dependencies.jobRepository.queueAll).toHaveBeenLastCalledWith([
      { name: JobName.AssetGeolocate, data: { id: 'asset-last', source: 'backfill', priority: 3 } },
    ]);
    expect(dependencies.jobRepository.queueAll.mock.calls[0][0][0]).toEqual({
      name: JobName.AssetGeolocate,
      data: { id: 'asset-0', source: 'backfill', priority: 3 },
    });
    expect(dependencies.jobRepository.queueAll.mock.calls[0][0]).toHaveLength(1000);
  });

  it('should queue nothing when there is no candidate', async () => {
    const { sut, dependencies } = makeService();

    await expect(sut.handleQueueAll()).resolves.toBe(JobStatus.Success);

    expect(dependencies.jobRepository.queueAll).not.toHaveBeenCalled();
  });

  it('should not scan at all while the feature is disabled', async () => {
    const { sut, dependencies } = makeService({ enabled: false });

    await expect(sut.handleQueueAll()).resolves.toBe(JobStatus.Skipped);

    expect(dependencies.geolocationRepository.findBackfillBatch).not.toHaveBeenCalled();
  });
});

import { AssetFileType, AssetMetadataKey, AssetVisibility } from 'src/enum.js';
import { AiGeolocationRepository } from 'src/repositories/ai-geolocation.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AiGeolocationGazetteer } from 'src/services/ai-geolocation-gazetteer.js';
import { BaseService } from 'src/services/base.service.js';
import { normalizePlaceName } from 'src/utils/ai-geolocation.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB } from 'test/utils.js';

// count-sensitive assertions need isolation: each test gets its own database
// copied from the migrated template
const setup = async () => {
  const db = await getKyselyDB();
  const { ctx } = newMediumService(BaseService, {
    database: db,
    real: [],
    mock: [LoggingRepository],
  });
  const sut = new AiGeolocationRepository(db);
  return { ctx, db, sut, gazetteer: new AiGeolocationGazetteer(sut) };
};

const newPlace = (
  db: Awaited<ReturnType<typeof getKyselyDB>>,
  place: { id: number; name: string; latitude: number; longitude: number; alternateNames?: string; admin1?: string },
) =>
  db
    .insertInto('geodata_places')
    .values({
      id: place.id,
      name: place.name,
      latitude: place.latitude,
      longitude: place.longitude,
      countryCode: 'US',
      admin1Name: place.admin1 ?? null,
      admin2Code: null,
      admin1Code: null,
      admin2Name: null,
      alternateNames: place.alternateNames ?? null,
      modificationDate: new Date('2026-01-01') as never,
    })
    .execute();

const runKey = 'a'.repeat(64);
const otherRunKey = 'b'.repeat(64);

const resolution = {
  provider: 'gazetteer' as const,
  kind: 'city' as const,
  name: 'Springfield',
  latitude: 39.8,
  longitude: -89.65,
};

const previewRun = (source: 'interpretation' | 'backfill' = 'interpretation') => ({
  status: 'preview' as const,
  candidate: { name: 'Springfield', confidence: 'high' as const },
  resolution,
  source,
  resolvedAt: '2026-12-12T00:00:00.000Z',
  updatedAt: '2026-12-12T00:00:00.000Z',
});

const interpretationDocument = (name: string | undefined, confidence: 'high' | 'medium' | 'low' = 'high') => ({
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
        identifications: name ? [{ name, type: 'place', confidence, basis: 'b' }] : [],
        archive_summary: 's',
        search_keywords: [],
      },
    },
  },
});

describe(AiGeolocationRepository.name, () => {
  it('keeps both hint sets inside the owner and time/similarity bounds', async () => {
    const { ctx, db, sut } = await setup();
    const { user } = await ctx.newUser();
    const { user: other } = await ctx.newUser();
    const takenAt = new Date('2026-01-01T00:00:00Z');
    const add = async (minutes: number, latitude: number | null, ownerId = user.id, similar = true) => {
      const { asset } = await ctx.newAsset({ ownerId, fileCreatedAt: new Date(takenAt.getTime() + minutes * 60_000) });
      if (latitude !== null) {
        await ctx.newExif({ assetId: asset.id, latitude, longitude: 0 });
      }
      const vector = Array.from({ length: 512 }, (_, i) => Number(i === (similar ? 0 : 1)));
      await db
        .insertInto('smart_search')
        .values({ assetId: asset.id, embedding: JSON.stringify(vector) })
        .execute();
      return asset;
    };
    const target = await add(0, null);
    await expect(sut.getGeoGuessMatches(target.id, user.id, takenAt)).resolves.toEqual([]);
    await add(-30, 1);
    await add(30, 2, user.id, false);
    await add(31, 3);
    await add(1, 4, other.id);
    await add(-5, null);
    const hints = await sut.getGeoGuessHints(target.id, user.id, takenAt);
    expect(new Set(hints.SIMILAR_LOOK_LOCATION.map((x) => x.latitude))).toEqual(new Set([1, 3]));
    expect(hints.SIMILAR_LOOK_LOCATION[0].similarity).toBeCloseTo(1);
    expect(hints.SIMILAR_TIME_LOCATION.map((x) => x.latitude)).toEqual([1, 2]);
    const exact = await add(0, resolution.latitude);
    await ctx.newExif({ assetId: exact.id, latitude: resolution.latitude, longitude: resolution.longitude });
    await sut.record(exact.id, runKey, {
      ...previewRun(),
      status: 'applied',
      source: 'geo-guess',
      resolution: { ...resolution, provider: 'pi' },
    });
    const nearby = await add(-2, 0);
    await add(0, 5, user.id, false);
    await add(3, 6);
    const hidden = await add(0, 7);
    await db.updateTable('asset').set({ visibility: AssetVisibility.Hidden }).where('id', '=', hidden.id).execute();
    await db
      .insertInto('asset_file')
      .values([nearby, exact, hidden].map(({ id }) => ({ assetId: id, type: AssetFileType.Preview, path: id })))
      .execute();
    const memory = await sut.getGeoGuessHints(target.id, user.id, takenAt);
    expect(memory.visualMemory.map((row) => row.path)).toEqual([nearby.id]);
    expect(memory.SIMILAR_LOOK_LOCATION[0]).not.toHaveProperty('path');
    await sut.record(exact.id, runKey, {
      ...previewRun(),
      source: 'geo-guess',
      status: 'applied',
      resolution: { ...resolution, provider: 'pi' },
      candidates: [{ ...resolution, description: 'owner review', decision: 'accepted' }],
    });
    const verified = await sut.getGeoGuessHints(target.id, user.id, takenAt);
    expect(verified.visualMemory.map((row) => row.path)).toContain(exact.id);
    const matches = await sut.getGeoGuessMatches(target.id, user.id, takenAt);
    expect(matches).toMatchObject([
      {
        id: exact.id,
        latitude: resolution.latitude,
        longitude: resolution.longitude,
        inferred: { provider: 'pi', name: resolution.name },
      },
      { id: nearby.id, latitude: 0, inferred: null },
    ]);
    await db.deleteFrom('smart_search').where('assetId', '=', target.id).execute();
    await expect(sut.getGeoGuessMatches(target.id, user.id, takenAt)).resolves.toEqual([]);
    const noEmbedding = await sut.getGeoGuessHints(target.id, user.id, takenAt);
    expect(noEmbedding.SIMILAR_LOOK_LOCATION).toEqual([]);
  });

  it('returns camera evidence for moderately similar frames only within 30 seconds', async () => {
    const { ctx, db, sut } = await setup();
    const { user } = await ctx.newUser();
    const takenAt = new Date('2010-11-28T16:00:16Z');
    const camera = { make: 'Canon', model: 'Canon EOS 300D DIGITAL' };
    const add = async (originalFileName: string, seconds: number) => {
      const { asset } = await ctx.newAsset({
        ownerId: user.id,
        originalFileName,
        fileCreatedAt: new Date(takenAt.getTime() + seconds * 1000),
      });
      if (seconds !== 0) {
        await ctx.newExif({ assetId: asset.id, latitude: 44.98, longitude: -93.15, ...camera });
      }
      const vector = [...(seconds === 0 ? [1, 0] : [0.8, 0.6]), ...Array.from({ length: 510 }, () => 0)];
      await db
        .insertInto('smart_search')
        .values({ assetId: asset.id, embedding: JSON.stringify(vector) })
        .execute();
      return asset;
    };
    const target = await add('CRW_4070.CRW', 0);
    const sibling = await add('CRW_4069.jpg', -30);
    await add('CRW_4071.CRW', 31);
    const matches = await sut.getGeoGuessMatches(target.id, user.id, takenAt);
    expect(matches).toMatchObject([{ id: sibling.id, ...camera }]);
    expect(matches[0]).not.toHaveProperty('originalFileName');
    expect(matches[0].similarity).toBeCloseTo(0.8);
    const hints = await sut.getGeoGuessHints(target.id, user.id, takenAt);
    expect(hints.SIMILAR_TIME_LOCATION).toHaveLength(2);
    for (const hint of hints.SIMILAR_TIME_LOCATION) {
      expect(Object.keys(hint)).toEqual(expect.arrayContaining(['latitude', 'longitude']));
      expect(hint).not.toHaveProperty('originalFileName');
      expect(hint).not.toHaveProperty('make');
      expect(hint).not.toHaveProperty('model');
    }
  });

  it('commits the AI marker with empty GPS only and preserves GPS arriving during work', async () => {
    const { ctx, db, sut } = await setup();
    const { user } = await ctx.newUser();
    const { asset } = await ctx.newAsset({ ownerId: user.id });
    await sut.record(asset.id, runKey, {
      ...previewRun(),
      source: 'geo-guess',
      candidate: undefined,
      resolution: { ...resolution, provider: 'pi' },
    });
    expect(await sut.applyIfEmpty(asset.id, user.id, runKey, { city: 'Springfield' })).toBe(true);
    const document = await sut.get(asset.id);
    expect(document?.runs[runKey].status).toBe('applied');
    await ctx.newExif({ assetId: asset.id, latitude: 0, longitude: 0 });
    expect(await sut.applyIfEmpty(asset.id, user.id, runKey, {})).toBe(false);
    expect(
      await db.selectFrom('asset_exif').selectAll().where('assetId', '=', asset.id).executeTakeFirst(),
    ).toMatchObject({ latitude: 0, longitude: 0 });
  });

  it('reviews only pending pins and commits the selected one with provenance', async () => {
    const { ctx, db, sut } = await setup();
    const { user } = await ctx.newUser();
    const {
      asset: { id },
    } = await ctx.newAsset({ ownerId: user.id });
    const candidates = [1, 2].map((latitude) => ({
      name: `Branch ${latitude}`,
      latitude,
      longitude: 0,
      description: 'Listing',
    }));
    await sut.record(id, runKey, {
      source: 'geo-guess',
      status: 'ambiguous',
      resolvedAt: new Date().toISOString(),
      candidates,
    });
    const accept = (index: number) => sut.applyIfEmpty(id, user.id, runKey, {}, { action: 'accept', index });
    expect(await sut.applyIfEmpty(id, user.id, runKey, {}, { action: 'reject', index: 0 })).toBe(true);
    expect(await accept(0)).toBe(false);
    expect(await accept(2)).toBe(false);
    expect(await accept(1)).toBe(true);
    expect(await accept(1)).toBe(false);
    const doc = await sut.get(id);
    expect(doc?.runs[runKey]).toMatchObject({
      status: 'applied',
      resolution: { name: 'Branch 2', provider: 'pi' },
      candidates: [{ decision: 'rejected' }, { decision: 'accepted' }],
    });
    expect(await db.selectFrom('asset_exif').selectAll().where('assetId', '=', id).executeTakeFirst()).toMatchObject({
      latitude: 2,
      longitude: 0,
    });
  });

  describe('gazetteer candidates', () => {
    it('should match a name and its accented alternate name through the trigram prefilter', async () => {
      const { db, sut } = await setup();
      await newPlace(db, {
        id: 1,
        name: 'Roma',
        latitude: 41.89,
        longitude: 12.5,
        alternateNames: 'Rome,Roma Capitale',
      });

      await expect(sut.findGazetteerCandidates('Rome')).resolves.toHaveProperty('length', 1);
      await expect(sut.findGazetteerCandidates('ROMA CAPITALE')).resolves.toHaveProperty('length', 1);
      await expect(sut.findGazetteerCandidates('Reykjavik')).resolves.toEqual([]);
    });

    it('should hand back near matches for the caller to reject', async () => {
      const { db, sut } = await setup();
      await newPlace(db, { id: 1, name: 'Crowley', latitude: 32.79, longitude: -93.74 });

      // whatever the trigram prefilter returns, none of it is the phrase itself
      const rows = await sut.findGazetteerCandidates('a crowded temple terrace');
      expect(
        rows.filter((row) =>
          [row.name, ...(row.alternateNames?.split(',') ?? [])].some(
            (name) => normalizePlaceName(name) === normalizePlaceName('a crowded temple terrace'),
          ),
        ),
      ).toEqual([]);
    });
  });

  describe(AiGeolocationGazetteer.name, () => {
    it('should resolve an exact name', async () => {
      const { db, gazetteer } = await setup();
      await newPlace(db, { id: 1, name: 'Sao Paulo', latitude: -23.55, longitude: -46.63 });

      const outcome = await gazetteer.resolve('São Paulo');
      expect(outcome).toMatchObject({ outcome: 'resolved', place: { name: 'Sao Paulo', geonamesId: 1 } });
    });

    it('should resolve an alternate name', async () => {
      const { db, gazetteer } = await setup();
      await newPlace(db, {
        id: 1,
        name: 'Roma',
        latitude: 41.89,
        longitude: 12.5,
        alternateNames: 'Rome,Roma Capitale',
      });

      const outcome = await gazetteer.resolve('Rome');
      expect(outcome).toMatchObject({ outcome: 'resolved', place: { name: 'Roma', geonamesId: 1 } });
    });

    it('should reject a descriptive phrase', async () => {
      const { db, gazetteer } = await setup();
      await newPlace(db, { id: 1, name: 'Crowley', latitude: 32.79, longitude: -93.74 });

      await expect(gazetteer.resolve('a crowded temple terrace')).resolves.toEqual({ outcome: 'none' });
    });

    it('should report two distinct places with the same name as ambiguous', async () => {
      const { db, gazetteer } = await setup();
      await newPlace(db, { id: 1, name: 'Springfield', latitude: 39.8, longitude: -89.65, admin1: 'Illinois' });
      await newPlace(db, { id: 2, name: 'Springfield', latitude: 37.21, longitude: -93.29, admin1: 'Missouri' });

      await expect(gazetteer.resolve('Springfield')).resolves.toEqual({ outcome: 'ambiguous' });
      const outcome = await gazetteer.resolve('Springfield', ['illinois']);
      expect(outcome).toMatchObject({ outcome: 'resolved', place: { geonamesId: 1 } });
    });
  });

  describe('provenance document', () => {
    it('should record a run and keep a verdict against a later write', async () => {
      const { ctx, sut } = await setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      await expect(sut.get(asset.id)).resolves.toBeNull();

      const first = await sut.record(asset.id, runKey, previewRun());
      expect(first.preserved).toBe(false);

      await sut.updateRuns(asset.id, (run) => (run.status === 'preview' ? { ...run, status: 'removed' } : undefined));
      const again = await sut.record(asset.id, runKey, { ...previewRun(), source: 'backfill' });
      expect(again.preserved).toBe(true);

      const document = await sut.get(asset.id);
      expect(document?.runs[runKey]).toMatchObject({ status: 'removed', source: 'interpretation' });
    });

    it('should replace a preview with a later attempt', async () => {
      const { ctx, sut } = await setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await sut.record(asset.id, runKey, previewRun());
      const { run } = await sut.record(asset.id, runKey, previewRun('backfill'));
      expect(run).toMatchObject({ status: 'preview', source: 'backfill' });
    });

    it('should keep both runs from concurrent updates', async () => {
      const { ctx, sut } = await setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await Promise.all([sut.record(asset.id, runKey, previewRun()), sut.record(asset.id, otherRunKey, previewRun())]);

      const document = await sut.get(asset.id);
      expect(Object.keys(document!.runs).sort()).toEqual([otherRunKey, runKey].sort());
    });

    it('should leave the document alone when no run changes', async () => {
      const { ctx, sut } = await setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });

      await expect(sut.updateRuns(asset.id, () => {})).resolves.toBeNull();
      await sut.record(asset.id, runKey, previewRun());
      const before = await sut.get(asset.id);

      await sut.updateRuns(asset.id, () => {});
      await expect(sut.get(asset.id)).resolves.toEqual(before);
    });
  });

  describe('findBackfillBatch', () => {
    it('should select coordinate-less assets with a qualifying place and no record', async () => {
      const { ctx, sut } = await setup();
      const { user } = await ctx.newUser();
      const { asset } = await ctx.newAsset({ ownerId: user.id });
      const { asset: belowFloor } = await ctx.newAsset({ ownerId: user.id });
      const { asset: withCoordinates } = await ctx.newAsset({ ownerId: user.id });
      const { asset: hidden } = await ctx.newAsset({ ownerId: user.id, visibility: AssetVisibility.Hidden });
      const { asset: noPlace } = await ctx.newAsset({ ownerId: user.id });
      const { asset: withRecord } = await ctx.newAsset({ ownerId: user.id });
      const { asset: previewed } = await ctx.newAsset({ ownerId: user.id });

      await ctx.newMetadata({
        assetId: asset.id,
        key: AssetMetadataKey.AiInterpretationV1,
        value: interpretationDocument('Kyoto'),
      });
      await ctx.newMetadata({
        assetId: belowFloor.id,
        key: AssetMetadataKey.AiInterpretationV1,
        value: interpretationDocument('Kyoto', 'medium'),
      });
      await ctx.newMetadata({
        assetId: withCoordinates.id,
        key: AssetMetadataKey.AiInterpretationV1,
        value: interpretationDocument('Kyoto'),
      });
      await ctx.newMetadata({
        assetId: hidden.id,
        key: AssetMetadataKey.AiInterpretationV1,
        value: interpretationDocument('Kyoto'),
      });
      await ctx.newMetadata({
        assetId: noPlace.id,
        key: AssetMetadataKey.AiInterpretationV1,
        value: interpretationDocument(undefined),
      });
      await ctx.newMetadata({
        assetId: withRecord.id,
        key: AssetMetadataKey.AiInterpretationV1,
        value: interpretationDocument('Kyoto'),
      });
      await ctx.newMetadata({
        assetId: previewed.id,
        key: AssetMetadataKey.AiInterpretationV1,
        value: interpretationDocument('Kyoto'),
      });
      await ctx.newExif({ assetId: withCoordinates.id, latitude: 35, longitude: 135 } as never);
      await ctx.newMetadata({
        assetId: withRecord.id,
        key: AssetMetadataKey.AiGeolocationV1,
        value: {
          schemaVersion: 1,
          runs: { [runKey]: { ...previewRun(), status: 'unresolved', resolution: undefined } },
        },
      });
      await ctx.newMetadata({
        assetId: previewed.id,
        key: AssetMetadataKey.AiGeolocationV1,
        value: { schemaVersion: 1, runs: { [runKey]: previewRun() } },
      });

      const ids = await sut.findBackfillBatch({ limit: 100, minConfidence: 'high' });
      expect(ids).toContain(asset.id);
      expect(ids).toContain(previewed.id);
      expect(ids).not.toContain(belowFloor.id);
      expect(ids).not.toContain(withCoordinates.id);
      expect(ids).not.toContain(hidden.id);
      expect(ids).not.toContain(noPlace.id);
      expect(ids).not.toContain(withRecord.id);
    });

    it('should page through the candidates by asset id', async () => {
      const { ctx, sut } = await setup();
      const { user } = await ctx.newUser();
      const created = [await ctx.newAsset({ ownerId: user.id }), await ctx.newAsset({ ownerId: user.id })];
      const assets = created.map(({ asset }) => asset);
      for (const asset of assets) {
        await ctx.newMetadata({
          assetId: asset.id,
          key: AssetMetadataKey.AiInterpretationV1,
          value: interpretationDocument('Kyoto'),
        });
      }

      const first = await sut.findBackfillBatch({ limit: 1, minConfidence: 'high' });
      expect(first).toHaveLength(1);
      const second = await sut.findBackfillBatch({ after: first[0], limit: 1, minConfidence: 'high' });
      expect(second).toHaveLength(1);
      expect(new Set([...first, ...second])).toEqual(new Set(assets.map((asset) => asset.id)));
    });
  });
});

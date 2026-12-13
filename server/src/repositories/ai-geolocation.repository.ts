import { Injectable } from '@nestjs/common';
import { Kysely, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import {
  AI_GEOLOCATION_VERDICT_STATUSES,
  AiGeolocationDocumentSchema,
  type AiGeolocationDocument,
  type AiGeolocationRun,
  type AiGeolocationRunStatus,
  type PlaceConfidence,
  type ReviewGeoGuessDto,
} from 'src/dtos/ai-geolocation.dto.js';
import { AssetFileType, AssetMetadataKey, AssetType, AssetVisibility, VectorIndex } from 'src/enum.js';
import { AssetRepository } from 'src/repositories/asset.repository.js';
import { probes } from 'src/repositories/database.repository.js';
import { DB } from 'src/schema/index.js';
import { GEO_GUESS_MATCH_RULES, PLACE_CONFIDENCE_RANK } from 'src/utils/ai-geolocation.js';

export type GazetteerRow = {
  id: number;
  name: string;
  alternateNames: string | null;
  latitude: number;
  longitude: number;
  countryCode: string;
  admin1Name: string | null;
  admin2Name: string | null;
};

const isVerdict = (status: AiGeolocationRunStatus): boolean =>
  (AI_GEOLOCATION_VERDICT_STATUSES as readonly AiGeolocationRunStatus[]).includes(status);

/** Confidences at or above the floor, strongest first. */
export const acceptedConfidences = (minConfidence: PlaceConfidence): PlaceConfidence[] =>
  (Object.keys(PLACE_CONFIDENCE_RANK) as PlaceConfidence[]).filter(
    (confidence) => PLACE_CONFIDENCE_RANK[confidence] >= PLACE_CONFIDENCE_RANK[minConfidence],
  );

const placeIdentificationPath = (confidences: PlaceConfidence[]): string =>
  `$.identifications[*] ? (@.type == "place" && (${confidences.map((confidence) => `@.confidence == "${confidence}"`).join(' || ')}))`;

@Injectable()
export class AiGeolocationRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  async get(assetId: string): Promise<AiGeolocationDocument | null> {
    const row = await this.db
      .selectFrom('asset_metadata')
      .select('value')
      .where('assetId', '=', assetId)
      .where('key', '=', AssetMetadataKey.AiGeolocationV1)
      .executeTakeFirst();

    return row ? this.parseDocument(row.value) : null;
  }

  // Re-run semantics live here, as they do for rotation suggestions: a record
  // keyed by the same interpretation run is replaced on a later attempt, except
  // for a verdict — removed and superseded are the user's (or the file's) final
  // word and no later attempt may overwrite them.
  async record(
    assetId: string,
    runKey: string,
    run: Omit<AiGeolocationRun, 'updatedAt'>,
    now = new Date(),
  ): Promise<{ run: AiGeolocationRun; preserved: boolean }> {
    return this.db.transaction().execute(async (tx) => {
      await this.lock(tx, assetId);
      const document = (await this.getLocked(tx, assetId)) ?? { schemaVersion: 1 as const, runs: {} };

      const existing = document.runs[runKey];
      if (existing && isVerdict(existing.status)) {
        return { run: existing, preserved: true };
      }

      const next = { ...run, updatedAt: now.toISOString() };
      document.runs[runKey] = next;
      await this.save(tx, assetId, document);
      return { run: next, preserved: false };
    });
  }

  // A key left out of `patch` keeps its value; one set to undefined is cleared.
  // A verdict is final: nothing but another verdict may move the run off it.
  async updateRun(
    assetId: string,
    runKey: string,
    patch: Partial<Omit<AiGeolocationRun, 'updatedAt'>>,
    now = new Date(),
  ): Promise<AiGeolocationRun | null> {
    return this.db.transaction().execute(async (tx) => {
      await this.lock(tx, assetId);
      const document = await this.getLocked(tx, assetId);
      const run = document?.runs[runKey];
      if (!document || !run) {
        return null;
      }

      const next: AiGeolocationRun = { ...run, ...patch, updatedAt: now.toISOString() };
      if (isVerdict(run.status) && !isVerdict(next.status)) {
        return run;
      }

      document.runs[runKey] = next;
      await this.save(tx, assetId, document);
      return next;
    });
  }

  // Returning undefined from `update` leaves the run as it is.
  async updateRuns(
    assetId: string,
    update: (run: AiGeolocationRun) => AiGeolocationRun | undefined,
  ): Promise<AiGeolocationDocument | null> {
    return this.db.transaction().execute(async (tx) => {
      await this.lock(tx, assetId);
      const document = await this.getLocked(tx, assetId);
      if (!document) {
        return null;
      }

      let changed = false;
      for (const [runKey, run] of Object.entries(document.runs)) {
        const next = update(run);
        if (!next) {
          continue;
        }

        document.runs[runKey] = next;
        changed = true;
      }

      if (changed) {
        await this.save(tx, assetId, document);
      }
      return document;
    });
  }

  // A remote lookup can take minutes. Re-check eligibility and lock the GPS row
  // only at commit time, and commit provenance and coordinates together.
  async applyIfEmpty(
    assetId: string,
    ownerId: string,
    runKey: string,
    written: NonNullable<AiGeolocationRun['written']>,
    review?: Pick<ReviewGeoGuessDto, 'index' | 'action'>,
  ) {
    return this.db.transaction().execute(async (tx) => {
      await this.lock(tx, assetId);
      const document = await this.getLocked(tx, assetId);
      const run = document?.runs[runKey];
      if (!document || !run || Object.values(document.runs).some((other) => isVerdict(other.status))) {
        return false;
      }
      const now = new Date().toISOString();
      if (review) {
        const pin = run.candidates?.[review.index];
        if (
          !pin ||
          pin.decision ||
          run.status !== 'ambiguous' ||
          run.source !== 'geo-guess' ||
          Object.values(document.runs).some((other) => other.candidates?.length && other.resolvedAt > run.resolvedAt)
        ) {
          return false;
        }
        pin.reviewedAt = now;
        pin.decision = review.action === 'accept' ? 'accepted' : 'rejected';
        run.updatedAt = now;
        if (review.action === 'accept') {
          const { name, latitude, longitude, description } = pin;
          run.resolution = run.model?.startsWith('visual-memory/')
            ? {
                provider: 'similar-photo',
                matchRule: 'visual-memory',
                kind: 'site',
                name,
                latitude,
                longitude,
                description,
              }
            : { provider: 'pi', kind: 'site', name, latitude, longitude, description };
        }
      }
      const asset = await tx
        .selectFrom('asset')
        .select('id')
        .where('id', '=', assetId)
        .where('ownerId', '=', ownerId)
        .where('deletedAt', 'is', null)
        .where('visibility', 'in', [AssetVisibility.Timeline, AssetVisibility.Archive])
        .forUpdate()
        .executeTakeFirst();
      if (!asset) {
        return false;
      }
      await tx
        .insertInto('asset_exif')
        .values({ assetId })
        .onConflict((oc) => oc.column('assetId').doNothing())
        .execute();
      const exif = await tx
        .selectFrom('asset_exif')
        .select(['latitude', 'longitude', 'lockedProperties'])
        .where('assetId', '=', assetId)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (
        exif.latitude !== null ||
        exif.longitude !== null ||
        exif.lockedProperties?.some((key) => key === 'latitude' || key === 'longitude')
      ) {
        return false;
      }
      if (review?.action === 'reject') {
        await this.save(tx, assetId, document);
        return true;
      }
      if (!run.resolution) {
        return false;
      }
      const { latitude, longitude } = run.resolution;
      await new AssetRepository(tx).upsertExif({
        exif: { assetId, latitude, longitude, ...written },
        lockedPropertiesBehavior: 'skip',
      });
      document.runs[runKey] = { ...run, status: 'applied', written, appliedAt: now, updatedAt: now, error: undefined };
      await this.save(tx, assetId, document);
      return true;
    });
  }

  // Both EXIF and applied AI coordinates live in asset_exif.
  private located(db: Kysely<DB>, id: string, ownerId: string) {
    return db
      .selectFrom('asset as a')
      .innerJoin('asset_exif as e', 'e.assetId', 'a.id')
      .where('a.ownerId', '=', ownerId)
      .where('a.id', '!=', id)
      .where('a.deletedAt', 'is', null)
      .where('a.visibility', 'in', [AssetVisibility.Timeline, AssetVisibility.Archive])
      .where('e.latitude', 'is not', null)
      .where('e.longitude', 'is not', null)
      .select(['a.fileCreatedAt', 'e.latitude', 'e.longitude'])
      .$narrowType<{ latitude: number; longitude: number }>();
  }

  // Score the small capture-time window exactly. Intersecting two global
  // top-ten lists can miss the right sibling in a burst or a large library.
  async getGeoGuessMatches(id: string, ownerId: string, takenAt: Date) {
    const { nearDuplicate, cameraSequence } = GEO_GUESS_MATCH_RULES;
    const { windowMs } = nearDuplicate;
    const similarity = sql<number>`1 - (s.embedding <=> target.embedding)`;
    return (
      this.located(this.db, id, ownerId)
        .innerJoin('smart_search as s', 's.assetId', 'a.id')
        .innerJoin('smart_search as target', (join) => join.on('target.assetId', '=', id))
        .leftJoin('asset_metadata as m', (join) =>
          join.onRef('m.assetId', '=', 'a.id').on('m.key', '=', AssetMetadataKey.AiGeolocationV1),
        )
        .where('a.type', '=', AssetType.Image)
        .where('a.fileCreatedAt', '>=', new Date(takenAt.getTime() - windowMs))
        .where('a.fileCreatedAt', '<=', new Date(takenAt.getTime() + windowMs))
        // Only the local matcher sees camera metadata, never Pi. Filenames are ignored.
        .where((eb) =>
          eb.or([
            eb(similarity, '>=', nearDuplicate.minSimilarity),
            eb.and([
              eb(similarity, '>=', cameraSequence.minSimilarity),
              eb('a.fileCreatedAt', '>=', new Date(takenAt.getTime() - cameraSequence.windowMs)),
              eb('a.fileCreatedAt', '<=', new Date(takenAt.getTime() + cameraSequence.windowMs)),
            ]),
          ]),
        )
        .select([
          'a.id',
          'e.make',
          'e.model',
          similarity.as('similarity'),
          sql<NonNullable<
            AiGeolocationRun['resolution']
          > | null>`jsonb_path_query_first(m.value, '$.runs.* ? (@.status == "applied").resolution')`.as('inferred'),
        ])
        .orderBy('similarity', 'desc')
        .orderBy(sql`abs(extract(epoch from (a."fileCreatedAt" - ${takenAt.toISOString()}::timestamptz)))`)
        .orderBy('a.id')
        .execute()
    );
  }

  async getGeoGuessHints(id: string, ownerId: string, takenAt: Date) {
    const located = (db: Kysely<DB>) =>
      this.located(db, id, ownerId)
        .leftJoin('asset_metadata as m', (join) =>
          join.onRef('m.assetId', '=', 'a.id').on('m.key', '=', AssetMetadataKey.AiGeolocationV1),
        )
        .select([
          'e.city',
          'e.state',
          'e.country',
          sql<NonNullable<
            AiGeolocationRun['resolution']
          > | null>`jsonb_path_query_first(m.value, '$.runs.* ? (@.status == "applied").resolution')`.as('inferred'),
        ]);
    const similar = this.db.transaction().execute(async (tx) => {
      const match = await tx
        .selectFrom('smart_search')
        .select('embedding')
        .where('assetId', '=', id)
        .executeTakeFirst();
      if (!match) {
        return [];
      }
      await sql`set local vchordrq.probes = ${sql.lit(probes[VectorIndex.Clip])}`.execute(tx);
      const distance = sql<number>`s.embedding <=> ${match.embedding}`;
      return located(tx)
        .innerJoin('smart_search as s', 's.assetId', 'a.id')
        .where('a.type', '=', AssetType.Image)
        .leftJoin('asset_file as f', (join) =>
          join.onRef('f.assetId', '=', 'a.id').on('f.type', '=', AssetFileType.Preview).on('f.isEdited', '=', false),
        )
        .select([
          'f.path',
          sql<number>`1 - (${distance})`.as('similarity'),
          sql<boolean>`coalesce(jsonb_path_exists(m.value, '$.runs.* ? (@.status == "applied").candidates[*] ? (@.decision == "accepted")'), false)`.as(
            'confirmed',
          ),
        ])
        .where(distance, '<=', 0.25)
        .orderBy(distance)
        .limit(30)
        .execute();
    });
    // Bound each side separately so a burst can't hide the other side.
    const windowMs = 30 * 60 * 1000;
    const before = located(this.db)
      .where('a.fileCreatedAt', '>=', new Date(takenAt.getTime() - windowMs))
      .where('a.fileCreatedAt', '<', takenAt)
      .orderBy('a.fileCreatedAt', 'desc')
      .limit(10);
    const after = located(this.db)
      .where('a.fileCreatedAt', '<=', new Date(takenAt.getTime() + windowMs))
      .where('a.fileCreatedAt', '>=', takenAt)
      .orderBy('a.fileCreatedAt', 'asc')
      .limit(10);
    const [look, earlier, later] = await Promise.all([similar, before.execute(), after.execute()]);
    // Reuse the ANN search, but never feed reference paths or the lower-score
    // retrieval tail to Pi. Only GPS/manual and owner-confirmed pins can vote.
    const visualMemory = look.filter(
      (row): row is typeof row & { path: string } => !!row.path && (!row.inferred || row.confirmed),
    );
    const similarLook = look
      .filter(({ similarity }) => similarity >= 0.85)
      .slice(0, 10)
      .map(({ path: _path, confirmed: _confirmed, ...row }) => row);
    return { takenAt, visualMemory, SIMILAR_LOOK_LOCATION: similarLook, SIMILAR_TIME_LOCATION: [...earlier, ...later] };
  }

  // The location-picker search's trigram predicates narrow with the GIN
  // indexes; they only rank by similarity, so the caller still compares exactly.
  async findGazetteerCandidates(name: string): Promise<GazetteerRow[]> {
    return this.db
      .selectFrom('geodata_places')
      .select(['id', 'name', 'alternateNames', 'latitude', 'longitude', 'countryCode', 'admin1Name', 'admin2Name'])
      .where(
        () => sql`(f_unaccent(name) %>> f_unaccent(${name}) or f_unaccent("alternateNames") %>> f_unaccent(${name}))`,
      )
      .orderBy(sql`f_unaccent(name) <->>> f_unaccent(${name})`)
      .limit(200)
      .execute();
  }

  /**
  Backfill candidates after `after`, in asset id order (keyset pagination):
  visible assets without coordinates that either already hold a record worth
  another pass (a preview waiting for apply mode, an applied location that a
  metadata refresh wiped, a failed lookup), or name a qualifying place and
  have no record yet.
  */
  async findBackfillBatch(options: {
    after?: string;
    limit: number;
    minConfidence: PlaceConfidence;
  }): Promise<string[]> {
    const path = placeIdentificationPath(acceptedConfidences(options.minConfidence));
    const rows = await this.db
      .selectFrom('asset as a')
      .leftJoin('asset_exif as e', 'e.assetId', 'a.id')
      .where('a.deletedAt', 'is', null)
      .where('a.visibility', 'in', [AssetVisibility.Archive, AssetVisibility.Timeline])
      .where((eb) => eb.or([eb('e.assetId', 'is', null), eb('e.latitude', 'is', null), eb('e.longitude', 'is', null)]))
      .where(
        () => sql`(
          exists (
            select 1 from asset_metadata g, jsonb_each(COALESCE(g.value->'runs', '{}'::jsonb)) gr
            where g."assetId" = a.id and g.key = ${AssetMetadataKey.AiGeolocationV1}
              and gr.value->>'status' in ('preview', 'applied', 'error'))
          or (
            not exists (
              select 1 from asset_metadata g
              where g."assetId" = a.id and g.key = ${AssetMetadataKey.AiGeolocationV1})
            and exists (
              select 1 from asset_metadata i, jsonb_each(COALESCE(i.value->'runs', '{}'::jsonb)) r
              where i."assetId" = a.id and i.key = ${AssetMetadataKey.AiInterpretationV1}
                and r.value->>'status' = 'completed'
                and jsonb_path_exists(r.value->'result', ${path}::jsonpath))))`,
      )
      .$if(options.after !== undefined, (qb) => qb.where('a.id', '>', options.after!))
      .orderBy('a.id')
      .limit(options.limit)
      .select('a.id')
      .execute();

    return rows.map((row) => row.id);
  }

  private async lock(tx: Kysely<DB>, assetId: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${assetId}:${AssetMetadataKey.AiGeolocationV1}`}, 0))`.execute(
      tx,
    );
  }

  private getLocked(tx: Kysely<DB>, assetId: string) {
    return tx
      .selectFrom('asset_metadata')
      .select('value')
      .where('assetId', '=', assetId)
      .where('key', '=', AssetMetadataKey.AiGeolocationV1)
      .forUpdate()
      .executeTakeFirst()
      .then((row) => (row ? this.parseDocument(row.value) : null));
  }

  private async save(tx: Kysely<DB>, assetId: string, document: AiGeolocationDocument): Promise<void> {
    await tx
      .insertInto('asset_metadata')
      .values({ assetId, key: AssetMetadataKey.AiGeolocationV1, value: document })
      .onConflict((oc) => oc.columns(['assetId', 'key']).doUpdateSet((eb) => ({ value: eb.ref('excluded.value') })))
      .execute();
  }

  private parseDocument(value: unknown): AiGeolocationDocument {
    return AiGeolocationDocumentSchema.parse(value);
  }
}

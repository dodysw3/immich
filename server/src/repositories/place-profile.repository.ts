import { Injectable } from '@nestjs/common';
import { Kysely, Selectable, sql } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { columns } from 'src/database.js';
import { AssetFileType, AssetMetadataKey, VectorIndex } from 'src/enum.js';
import { probes } from 'src/repositories/database.repository.js';
import { DB } from 'src/schema/index.js';
import { PlaceProfileTable } from 'src/schema/tables/place-profile.table.js';
import { withDefaultVisibility, withExif } from 'src/utils/database.js';

/** pgvector serializes as `[v1,v2,...]`; smart_search stores it external. */
const parseEmbedding = (value: string): number[] =>
  value
    .slice(1, -1)
    .split(',')
    .map(Number);

export type PlaceExemplarEmbedding = { assetId: string; embedding: number[] };
export type PlaceProfileRow = Selectable<PlaceProfileTable>;

type PlaceProfilePatch = Partial<{
  name: string;
  descriptorText: string | null;
  descriptorKeywords: string[] | null;
  descriptorStatus: string;
  descriptorMode: string | null;
  descriptorError: string | null;
  descriptorStale: boolean;
  latitude: number | null;
  longitude: number | null;
  pinSource: string | null;
}>;

@Injectable()
export class PlaceProfileRepository {
  constructor(@InjectKysely() private db: Kysely<DB>) {}

  async create(ownerId: string, name: string): Promise<PlaceProfileRow> {
    return this.db.insertInto('place_profile').values({ ownerId, name }).returningAll().executeTakeFirstOrThrow();
  }

  async get(id: string): Promise<PlaceProfileRow | null> {
    const row = await this.db.selectFrom('place_profile').selectAll().where('id', '=', id).executeTakeFirst();
    return row ?? null;
  }

  getAll(ownerId: string): Promise<PlaceProfileRow[]> {
    return this.db
      .selectFrom('place_profile')
      .selectAll()
      .where('ownerId', '=', ownerId)
      .orderBy('updatedAt', 'desc')
      .execute();
  }

  async update(id: string, patch: PlaceProfilePatch): Promise<void> {
    await this.db.updateTable('place_profile').set(patch).where('id', '=', id).execute();
  }

  async delete(id: string): Promise<void> {
    await this.db.deleteFrom('place_profile').where('id', '=', id).execute();
  }

  getExemplarIds(id: string): Promise<string[]> {
    return this.db
      .selectFrom('place_profile_asset')
      .select('assetId')
      .where('placeProfileId', '=', id)
      .orderBy('addedAt', 'asc')
      .execute()
      .then((rows) => rows.map((row) => row.assetId));
  }

  async addExemplars(id: string, assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }
    await this.db
      .insertInto('place_profile_asset')
      .values(assetIds.map((assetId) => ({ placeProfileId: id, assetId })))
      .onConflict((oc) => oc.doNothing())
      .execute();
    // promoting a dismissed result is an explicit "this IS the place" — clear the dismissal
    await this.db
      .deleteFrom('place_profile_dismissal')
      .where('placeProfileId', '=', id)
      .where('assetId', 'in', assetIds)
      .execute();
  }

  async removeExemplar(id: string, assetId: string): Promise<void> {
    await this.db.deleteFrom('place_profile_asset').where('placeProfileId', '=', id).where('assetId', '=', assetId).execute();
  }

  async countExemplars(id: string): Promise<number> {
    const { count } = await this.db
      .selectFrom('place_profile_asset')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('placeProfileId', '=', id)
      .executeTakeFirstOrThrow();
    return count;
  }

  /** True for the ids that are members of the profile. */
  async areExemplars(id: string, assetIds: string[]): Promise<Set<string>> {
    if (assetIds.length === 0) {
      return new Set();
    }
    const rows = await this.db
      .selectFrom('place_profile_asset')
      .select('assetId')
      .where('placeProfileId', '=', id)
      .where('assetId', 'in', assetIds)
      .execute();
    return new Set(rows.map((row) => row.assetId));
  }

  /** "Not this place" exclusions, hard-filtered from every later search. */
  async addDismissals(id: string, assetIds: string[]): Promise<void> {
    if (assetIds.length === 0) {
      return;
    }
    await this.db
      .insertInto('place_profile_dismissal')
      .values(assetIds.map((assetId) => ({ placeProfileId: id, assetId })))
      .onConflict((oc) => oc.doNothing())
      .execute();
  }

  async removeDismissal(id: string, assetId: string): Promise<void> {
    await this.db
      .deleteFrom('place_profile_dismissal')
      .where('placeProfileId', '=', id)
      .where('assetId', '=', assetId)
      .execute();
  }

  getDismissedIds(id: string): Promise<string[]> {
    return this.db
      .selectFrom('place_profile_dismissal')
      .select('assetId')
      .where('placeProfileId', '=', id)
      .execute()
      .then((rows) => rows.map((row) => row.assetId));
  }

  /** Exemplar CLIP embeddings, skipping assets the smart-search index has not embedded. */
  async getExemplarEmbeddings(id: string): Promise<PlaceExemplarEmbedding[]> {
    const rows = await this.db
      .selectFrom('place_profile_asset as ppa')
      .innerJoin('smart_search as ss', 'ss.assetId', 'ppa.assetId')
      .select(['ppa.assetId', 'ss.embedding'])
      .where('ppa.placeProfileId', '=', id)
      .orderBy('ppa.addedAt', 'asc')
      .execute();
    return rows.map((row) => ({ assetId: row.assetId, embedding: parseEmbedding(row.embedding) }));
  }

  /** Exemplar coordinates (non-null GPS or manually set locations only). */
  async getExemplarCoordinates(id: string): Promise<Array<{ latitude: number; longitude: number }>> {
    const rows = await this.db
      .selectFrom('place_profile_asset as ppa')
      .innerJoin('asset_exif as e', 'e.assetId', 'ppa.assetId')
      .select(['e.latitude', 'e.longitude'])
      .where('ppa.placeProfileId', '=', id)
      .where('e.latitude', 'is not', null)
      .where('e.longitude', 'is not', null)
      .execute();
    return rows.map((row) => ({ latitude: row.latitude as number, longitude: row.longitude as number }));
  }

  /** Exemplar rows shaped for mapAsset (with exif, so the web can tell located photos), in membership order. */
  getExemplars(id: string) {
    return this.db
      .selectFrom('asset')
      .innerJoin('place_profile_asset as ppa', 'ppa.assetId', 'asset.id')
      .where('ppa.placeProfileId', '=', id)
      .where('asset.deletedAt', 'is', null)
      .select(columns.searchAsset)
      .orderBy('ppa.addedAt', 'asc')
      .$call(withExif)
      .execute();
  }

  /** Full search-shaped rows for explicit ids (used to map a fused result page). */
  getAssetsByIds(ids: string[]) {
    if (ids.length === 0) {
      return Promise.resolve([]);
    }
    return this.db
      .selectFrom('asset')
      .where('asset.id', 'in', ids)
      .select(columns.searchAsset)
      .$call(withExif)
      .execute();
  }

  /** Preview paths + stored interpretation documents for descriptor generation. */
  async getExemplarPreviews(id: string) {
    const rows = await this.db
      .selectFrom('place_profile_asset as ppa')
      .innerJoin('asset as a', 'a.id', 'ppa.assetId')
      .leftJoin('asset_file as f', (join) =>
        join.onRef('f.assetId', '=', 'ppa.assetId').on('f.type', '=', AssetFileType.Preview).on('f.isEdited', '=', false),
      )
      .leftJoin('asset_metadata as m', (join) =>
        join.onRef('m.assetId', '=', 'ppa.assetId').on('m.key', '=', AssetMetadataKey.AiInterpretationV1),
      )
      .select(['ppa.assetId', 'f.path', 'm.value as interpretationDoc'])
      .where('ppa.placeProfileId', '=', id)
      .where('a.deletedAt', 'is', null)
      .orderBy('ppa.addedAt', 'asc')
      .execute();
    return rows.map((row) => ({
      assetId: row.assetId,
      path: row.path ?? null,
      interpretationDoc: row.interpretationDoc ?? null,
    }));
  }

  /**
  kNN against the CLIP index with a vector built at query time (centroid or
  descriptor text). Same universe as ordinary search: timeline + archive, not
  deleted, within the owner/partner scope, embeddings present. The similarity
  floor is applied after the ordered scan like the duplicate maxDistance does.
  */
  searchByVector(options: {
    embedding: string;
    userIds: string[];
    excludeIds: string[];
    /** cosine similarity floor */
    minSimilarity: number;
    take: number;
    skip?: number;
  }) {
    return this.db.transaction().execute(async (trx) => {
      await sql`set local vchordrq.probes = ${sql.lit(probes[VectorIndex.Clip])}`.execute(trx);
      const items = await trx
        .selectFrom('asset')
        .$call(withDefaultVisibility)
        .select('asset.id as assetId')
        .select(() => sql<number>`1 - (smart_search.embedding <=> ${options.embedding})`.as('similarity'))
        .innerJoin('smart_search', 'asset.id', 'smart_search.assetId')
        .where('asset.ownerId', 'in', options.userIds)
        .where('asset.deletedAt', 'is', null)
        .$if(options.excludeIds.length > 0, (qb) => qb.where('asset.id', 'not in', options.excludeIds))
        .orderBy(sql`smart_search.embedding <=> ${options.embedding}`)
        .orderBy('asset.id', 'asc')
        .limit(options.take)
        .offset(options.skip ?? 0)
        .execute();
      return items.filter((item) => item.similarity >= options.minSimilarity);
    });
  }
}

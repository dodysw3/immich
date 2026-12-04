import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE INDEX "asset_face_ownerId_updatedAt_matched_idx" ON "asset_face" ("ownerId", "updatedAt") WHERE ("deletedAt" IS NULL AND "isVisible" IS TRUE AND "personGroupId" IS NOT NULL AND "assetDeletedAt" IS NULL AND "assetVisibility" IN ('archive', 'timeline'));`.execute(
    db,
  );
  await sql`ANALYZE "asset_face";`.execute(db);
  await sql`INSERT INTO "migration_overrides" ("name", "value") VALUES ('index_asset_face_ownerId_updatedAt_matched_idx', '{"type":"index","name":"asset_face_ownerId_updatedAt_matched_idx","sql":"CREATE INDEX \\"asset_face_ownerId_updatedAt_matched_idx\\" ON \\"asset_face\\" (\\"ownerId\\", \\"updatedAt\\") WHERE (\\"deletedAt\\" IS NULL AND \\"isVisible\\" IS TRUE AND \\"personGroupId\\" IS NOT NULL AND \\"assetDeletedAt\\" IS NULL AND \\"assetVisibility\\" IN (''archive'', ''timeline''));"}'::jsonb);`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS "asset_face_ownerId_updatedAt_matched_idx";`.execute(db);
  await sql`DELETE FROM "migration_overrides" WHERE "name" = 'index_asset_face_ownerId_updatedAt_matched_idx';`.execute(
    db,
  );
}

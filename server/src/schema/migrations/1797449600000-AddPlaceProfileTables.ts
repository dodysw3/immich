import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "place_profile" (
  "id" uuid NOT NULL DEFAULT immich_uuid_v7(),
  "ownerId" uuid NOT NULL,
  "name" text NOT NULL,
  "descriptorText" text,
  "descriptorKeywords" jsonb,
  "descriptorStatus" text NOT NULL DEFAULT 'none',
  "descriptorMode" text,
  "descriptorError" text,
  "descriptorStale" boolean NOT NULL DEFAULT false,
  "latitude" real,
  "longitude" real,
  "pinSource" text,
  "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
  "updatedAt" timestamp with time zone NOT NULL DEFAULT now(),
  "updateId" uuid NOT NULL DEFAULT immich_uuid_v7(),
  CONSTRAINT "place_profile_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "place_profile_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user" ("id") ON UPDATE CASCADE ON DELETE CASCADE
);`.execute(db);
  await sql`CREATE INDEX "place_profile_ownerId_idx" ON "place_profile" ("ownerId");`.execute(db);
  await sql`CREATE TRIGGER "place_profile_updatedAt"
  BEFORE UPDATE ON "place_profile"
  FOR EACH ROW
  EXECUTE FUNCTION updated_at();`.execute(db);
  await sql`INSERT INTO "migration_overrides" ("name", "value") VALUES ('trigger_place_profile_updatedAt', '{"type":"trigger","name":"place_profile_updatedAt","sql":"CREATE OR REPLACE TRIGGER \\"place_profile_updatedAt\\"\\n  BEFORE UPDATE ON \\"place_profile\\"\\n  FOR EACH ROW\\n  EXECUTE FUNCTION updated_at();"}'::jsonb);`.execute(db);

  await sql`CREATE TABLE "place_profile_asset" (
  "placeProfileId" uuid NOT NULL,
  "assetId" uuid NOT NULL,
  "addedAt" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "place_profile_asset_pkey" PRIMARY KEY ("placeProfileId", "assetId"),
  CONSTRAINT "place_profile_asset_placeProfileId_fkey" FOREIGN KEY ("placeProfileId") REFERENCES "place_profile" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "place_profile_asset_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE
);`.execute(db);
  await sql`CREATE INDEX "place_profile_asset_assetId_idx" ON "place_profile_asset" ("assetId");`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "place_profile_asset";`.execute(db);
  await sql`DROP TRIGGER "place_profile_updatedAt" ON "place_profile";`.execute(db);
  await sql`DELETE FROM "migration_overrides" WHERE "name" = 'trigger_place_profile_updatedAt';`.execute(db);
  await sql`DROP TABLE "place_profile";`.execute(db);
}

import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE TABLE "place_profile_dismissal" (
  "placeProfileId" uuid NOT NULL,
  "assetId" uuid NOT NULL,
  "createdAt" timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT "place_profile_dismissal_pkey" PRIMARY KEY ("placeProfileId", "assetId"),
  CONSTRAINT "place_profile_dismissal_placeProfileId_fkey" FOREIGN KEY ("placeProfileId") REFERENCES "place_profile" ("id") ON UPDATE CASCADE ON DELETE CASCADE,
  CONSTRAINT "place_profile_dismissal_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "asset" ("id") ON UPDATE CASCADE ON DELETE CASCADE
);`.execute(db);
  await sql`CREATE INDEX "place_profile_dismissal_assetId_idx" ON "place_profile_dismissal" ("assetId");`.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP TABLE "place_profile_dismissal";`.execute(db);
}

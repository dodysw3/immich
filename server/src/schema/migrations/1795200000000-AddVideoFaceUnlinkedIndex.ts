import { Kysely, sql } from 'kysely';

export async function up(db: Kysely<any>): Promise<void> {
  await sql`CREATE INDEX "video_face_unlinked_updatedAt_idx" ON "video_face" ("updatedAt") WHERE "assetFaceId" IS NULL AND "flagged" = false;`.execute(
    db,
  );
}

export async function down(db: Kysely<any>): Promise<void> {
  await sql`DROP INDEX IF EXISTS "video_face_unlinked_updatedAt_idx";`.execute(db);
}

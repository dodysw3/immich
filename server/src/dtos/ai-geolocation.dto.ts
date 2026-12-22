import { createZodDto } from '@immich/nestjs-standard-schema/zod';
import z from 'zod';
import { latitudeSchema, longitudeSchema } from 'src/validation.js';

export const PlaceConfidenceSchema = z.enum(['high', 'medium', 'low']);
export type PlaceConfidence = z.infer<typeof PlaceConfidenceSchema>;

/** How precisely a name locates a place. Countries and regions are too coarse to pin by default. */
export const ResolvedPlaceKindSchema = z.enum(['city', 'site', 'region', 'country']);
export type ResolvedPlaceKind = z.infer<typeof ResolvedPlaceKindSchema>;

export const ResolvedPlaceSchema = z
  .object({
    provider: z.enum(['gazetteer', 'wikidata', 'pi', 'similar-photo', 'place-profile']),
    matchRule: z.enum(['near-duplicate', 'camera-sequence', 'visual-memory']).optional(),
    visualInliers: z.int().positive().optional(),
    visualReferences: z.int().positive().optional(),
    similarity: z.number().meta({ format: 'double' }).optional(),
    timeDeltaSeconds: z.number().nonnegative().meta({ format: 'double' }).optional(),
    kind: ResolvedPlaceKindSchema,
    /** The provider's own name for the place ("Kiyomizu-dera"), not the model's wording. */
    name: z.string().min(1),
    description: z.string().optional(),
    latitude: latitudeSchema,
    longitude: longitudeSchema,
    country: z.string().optional(),
    admin1: z.string().optional(),
    admin2: z.string().optional(),
    geonamesId: z.int().optional(),
    wikidataId: z
      .string()
      .regex(/^Q\d+$/)
      .optional(),
  })
  .meta({ id: 'ResolvedPlace' });
export type ResolvedPlace = z.infer<typeof ResolvedPlaceSchema>;

/** What one name resolves to: a place, several places that cannot be told apart, or nothing. */
export type PlaceResolutionOutcome =
  { outcome: 'resolved'; place: ResolvedPlace } | { outcome: 'ambiguous' } | { outcome: 'none' };

/**
`preview` and `applied` carry a resolution; `removed` and `superseded` are
user or file verdicts that are never applied again; the rest name why a
candidate produced no coordinates.
*/
export const AiGeolocationRunStatusSchema = z.enum([
  'preview',
  'applied',
  'replaced', // historical AI run corrected by another inference, not a user veto
  'removed',
  'superseded',
  'unresolved',
  'ambiguous',
  'too_coarse',
  'error',
]);
export type AiGeolocationRunStatus = z.infer<typeof AiGeolocationRunStatusSchema>;

/** Statuses that end all automatic geolocation for the asset. */
export const AI_GEOLOCATION_VERDICT_STATUSES = [
  'removed',
  'superseded',
] as const satisfies readonly AiGeolocationRunStatus[];

const AiGeolocationCandidateSchema = z.object({
  /** The model's own wording, as it appears in the interpretation. */
  name: z.string().min(1),
  confidence: PlaceConfidenceSchema,
  basis: z.string().optional(),
});
export type AiGeolocationCandidate = z.infer<typeof AiGeolocationCandidateSchema>;

export const GeoGuessPinSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine((name) => name.toLowerCase() !== 'unknown'),
  latitude: latitudeSchema,
  longitude: longitudeSchema,
  description: z.string().trim().min(1).max(1000),
});

export class ReviewGeoGuessDto extends createZodDto({
  runKey: z.string().regex(/^[a-f0-9]{64}$/),
  index: z.int().min(0).max(5),
  action: z.enum(['accept', 'reject']),
}) {}

// Search evidence only: never a substitute for a resolved or reviewed pin.
export const SkylineGeometrySchema = z.object({
  latitude: latitudeSchema,
  longitude: longitudeSchema,
  fov: z.number().min(4).max(110).meta({ format: 'double' }),
  heading: z.number().min(0).lt(360).meta({ format: 'double' }),
  radiusMeters: z.int().min(30).max(1000),
  rmsDegrees: z.number().min(0).max(2).meta({ format: 'double' }),
  anchors: z
    .array(
      z.object({
        name: z.string().min(1).max(160),
        source: z.string().min(1).max(500),
        lat: latitudeSchema,
        lon: longitudeSchema,
        x: z.number().min(0).max(100).meta({ format: 'double' }),
      }),
    )
    .min(3)
    .max(10),
});

export const AiGeolocationRunSchema = z
  .object({
    status: AiGeolocationRunStatusSchema,
    candidate: AiGeolocationCandidateSchema.optional(),
    interpretationRunKey: z.string().optional(),
    /** Why the manual job used Pi despite a high-confidence place name. */
    lookupFailure: z.string().optional(),
    model: z.string().optional(),
    geometry: SkylineGeometrySchema.optional(),
    candidates: z
      .array(
        GeoGuessPinSchema.extend({
          decision: z.enum(['accepted', 'rejected']).optional(),
          reviewedAt: z.iso.datetime({ offset: true }).optional(),
        }),
      )
      .max(6)
      .optional(),
    resolution: ResolvedPlaceSchema.optional(),
    /** `interpretation` = chained from a completed interpretation; `backfill` = library sweep; `place-profile` = applied from a user-curated place profile pin. */
    source: z.enum(['interpretation', 'backfill', 'geo-guess', 'place-profile']),
    resolvedAt: z.iso.datetime({ offset: true }),
    appliedAt: z.iso.datetime({ offset: true }).optional(),
    updatedAt: z.iso.datetime({ offset: true }),
    /** Reverse-geocoded names written with the coordinates; removal clears them only while they still match. */
    written: z
      .object({ city: z.string().optional(), state: z.string().optional(), country: z.string().optional() })
      .optional(),
    error: z.string().optional(),
  })
  .superRefine((run, ctx) => {
    if (['preview', 'applied', 'replaced', 'removed', 'superseded'].includes(run.status) && !run.resolution) {
      ctx.addIssue({ code: 'custom', message: `${run.status} runs must include a resolution`, path: ['resolution'] });
    }
    if (run.source !== 'geo-guess' && !run.candidate) {
      ctx.addIssue({ code: 'custom', message: 'Missing place candidate', path: ['candidate'] });
    }
    if (run.status === 'error' && !run.error) {
      ctx.addIssue({ code: 'custom', message: 'Error runs must say what failed', path: ['error'] });
    }
  })
  .meta({ id: 'AiGeolocationRun' });
export type AiGeolocationRun = z.infer<typeof AiGeolocationRunSchema>;

/** Server-managed `asset_metadata` document; keys identify interpretation runs or unique manual attempts. */
export const AiGeolocationDocumentSchema = z
  .object({
    schemaVersion: z.literal(1),
    runs: z.record(z.string().regex(/^[a-f0-9]{64}$/), AiGeolocationRunSchema),
  })
  .meta({ id: 'AiGeolocationDocument' });
export type AiGeolocationDocument = z.infer<typeof AiGeolocationDocumentSchema>;

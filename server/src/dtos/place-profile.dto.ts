import { createZodDto } from '@immich/nestjs-standard-schema/zod';
import z from 'zod';
import { AssetResponseSchema } from 'src/dtos/asset-response.dto.js';
import { latitudeSchema, longitudeSchema } from 'src/validation.js';

export const PlaceSearchBranchSchema = z.enum(['centroid', 'descriptor', 'interpret']).meta({ id: 'PlaceSearchBranch' });
export type PlaceSearchBranch = z.infer<typeof PlaceSearchBranchSchema>;

// place_profile ids are uuidv7 (immich_uuid_v7), exemplar assetIds may be v4 — accept any version
export class PlaceProfileIdParamDto extends createZodDto(z.object({ id: z.uuid() })) {}

export class PlaceProfileAssetParamsDto extends createZodDto(
  z.object({ id: z.uuid(), assetId: z.uuid() }).meta({ id: 'PlaceProfileAssetParamsDto' }),
) {}

const PlaceSearchItemDtoSchema = z
  .object({
    asset: AssetResponseSchema,
    score: z.number().meta({ format: 'double' }).describe('Weighted RRF score across branches'),
    branches: z.array(PlaceSearchBranchSchema),
  })
  .meta({ id: 'PlaceSearchItemDto' });

export class PlaceProfileCreateDto extends createZodDto(
  z.object({
    name: z.string().trim().min(1).max(120).describe('Place name'),
    assetIds: z.array(z.uuid()).min(2).max(100).describe('Exemplar photo IDs, all of the same place'),
  }),
) {}

export class PlaceProfileUpdateDto extends createZodDto(
  z.object({
    name: z.string().trim().min(1).max(120).optional(),
    latitude: latitudeSchema.nullable().optional().describe('Place pin; null clears it'),
    longitude: longitudeSchema.nullable().optional().describe('Place pin; null clears it'),
  }),
) {}

export class PlaceProfileResponseDto extends createZodDto(
  z.object({
    id: z.uuid(),
    name: z.string(),
    ownerId: z.uuidv4(),
    descriptorText: z.string().nullable(),
    descriptorKeywords: z.array(z.string()).nullable(),
    descriptorStatus: z.enum(['none', 'pending', 'ready', 'failed']),
    descriptorMode: z.enum(['vision', 'text']).nullable(),
    descriptorError: z.string().nullable(),
    descriptorStale: z.boolean(),
    latitude: z.number().nullable().meta({ format: 'double' }),
    longitude: z.number().nullable().meta({ format: 'double' }),
    pinSource: z.enum(['manual', 'exemplars']).nullable(),
    exemplarCount: z.int().min(0),
    /** Mean pairwise cosine of exemplar embeddings; null when embeddings are missing. */
    coherence: z.number().nullable().meta({ format: 'double' }),
    createdAt: z.iso.datetime({ offset: true }),
    updatedAt: z.iso.datetime({ offset: true }),
  }),
) {}

export class PlaceProfileAssetsAddDto extends createZodDto(
  z.object({
    assetIds: z.array(z.uuid()).min(1).max(100).describe('Additional exemplar photo IDs'),
  }),
) {}

export class PlaceSearchDto extends createZodDto(
  z.object({
    size: z.coerce.number().int().min(1).max(500).optional().describe('Page size (default 100)'),
    page: z.coerce.number().int().min(1).optional().describe('Page number (default 1)'),
    includeExemplars: z.coerce.boolean().optional().describe('Also return the profile exemplar photos'),
  }),
) {}

export class PlaceSearchItemDto extends createZodDto(PlaceSearchItemDtoSchema) {}

export class PlaceSearchResponseDto extends createZodDto(
  z.object({
    items: z.array(PlaceSearchItemDtoSchema),
    nextPage: z.int().nullable(),
  }),
) {}

export class PlaceProfileAssetIdsDto extends createZodDto(
  z.object({
    assetIds: z.array(z.uuid()).min(1).max(500).describe('Matched assets to write the place pin onto'),
  }),
) {}

// same body shape, different intent (dismiss results from a profile's search)
export class PlaceDismissDto extends createZodDto(
  z.object({
    assetIds: z.array(z.uuid()).min(1).max(500).describe('Matched assets to dismiss as "not this place"'),
  }),
) {}

export class PlaceApplyLocationResponseDto extends createZodDto(
  z.object({
    applied: z.int().min(0).describe('Assets that received the pin'),
    skipped: z.int().min(0).describe('Assets skipped (already had coordinates, not visible, or pinned)'),
  }),
) {}

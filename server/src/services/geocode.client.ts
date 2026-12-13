import { LRUMap } from 'mnemonist';
import { z } from 'zod';
import type { PlacesResponseDto } from 'src/dtos/search.dto.js';
import { IntervalLimiter } from 'src/services/ai-geolocation-wikidata.client.js';
import { latitudeSchema, longitudeSchema } from 'src/validation.js';

/** Nominatim's usage policy allows 1 request/second; the margin keeps a second worker clear of it. */
export const NOMINATIM_MIN_INTERVAL_MS = 1100;
const NOMINATIM_CACHE_LIMIT = 500;
const NOMINATIM_MAX_RESULTS = 10;
const NOMINATIM_USER_AGENT = 'Immich/1.0 (self-hosted Immich; Add-Location place search fallback)';

const addressSchema = z
  .object({
    state: z.string().optional(),
    county: z.string().optional(),
    city_district: z.string().optional(),
    city: z.string().optional(),
  })
  .partial()
  .catch({});

const resultSchema = z.object({
  name: z.string().optional(),
  display_name: z.string(),
  lat: z.coerce.number().pipe(latitudeSchema),
  lon: z.coerce.number().pipe(longitudeSchema),
  address: addressSchema,
});

const responseSchema = z.array(z.unknown());

export type GeocodeConfig = {
  url: string;
  timeoutMs: number;
};

const limiter = new IntervalLimiter(NOMINATIM_MIN_INTERVAL_MS);
const cache = new LRUMap<string, PlacesResponseDto[]>(NOMINATIM_CACHE_LIMIT);

/** Nominatim omits `name` for some feature classes; the first display_name segment is the place itself. */
function resultName(item: z.infer<typeof resultSchema>) {
  return item.name?.trim() || item.display_name.split(',', 1)[0]!.trim();
}

export function parseNominatimResponse(body: unknown): PlacesResponseDto[] {
  const parsed = responseSchema.safeParse(body);
  if (!parsed.success) {
    throw new Error('Nominatim returned an unexpected result shape');
  }
  return parsed.data
    .map((item): PlacesResponseDto | null => {
      const parsedItem = resultSchema.safeParse(item);
      if (!parsedItem.success) {
        return null;
      }
      const { address } = parsedItem.data;
      return {
        name: resultName(parsedItem.data),
        latitude: parsedItem.data.lat,
        longitude: parsedItem.data.lon,
        admin1name: address.state ?? undefined,
        admin2name: address.county ?? address.city_district ?? address.city ?? undefined,
      };
    })
    .filter((place): place is PlacesResponseDto => place !== null)
    .slice(0, NOMINATIM_MAX_RESULTS);
}

export async function searchNominatim(name: string, config: GeocodeConfig): Promise<PlacesResponseDto[]> {
  const key = name.trim().toLowerCase();
  const cached = cache.get(key);
  if (cached) {
    return cached;
  }

  const endpoint = new URL(config.url);
  endpoint.searchParams.set('q', name);
  endpoint.searchParams.set('format', 'json');
  endpoint.searchParams.set('addressdetails', '1');
  endpoint.searchParams.set('limit', String(NOMINATIM_MAX_RESULTS));

  await limiter.wait();

  let response: Response;
  try {
    response = await fetch(endpoint, {
      headers: { accept: 'application/json', 'user-agent': NOMINATIM_USER_AGENT },
      signal: AbortSignal.timeout(config.timeoutMs),
    });
  } catch (error) {
    const isTimeout = error instanceof DOMException && error.name === 'TimeoutError';
    throw new Error(
      isTimeout
        ? `Nominatim lookup for "${name}" timed out after ${config.timeoutMs}ms`
        : `Nominatim lookup for "${name}" failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  if (!response.ok) {
    throw new Error(`Nominatim lookup for "${name}" returned HTTP ${response.status}`);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch (error) {
    throw new Error(`Nominatim lookup for "${name}" returned a non-JSON body`, { cause: error });
  }

  const places = parseNominatimResponse(body);
  cache.set(key, places);
  return places;
}

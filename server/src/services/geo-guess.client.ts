import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import sharp from 'sharp';
import z from 'zod';
import { GeoGuessPinSchema, SkylineGeometrySchema } from 'src/dtos/ai-geolocation.dto.js';
import type { AiGeolocationRepository } from 'src/repositories/ai-geolocation.repository.js';
import { isSamePlace } from 'src/utils/ai-geolocation.js';
import { latitudeSchema, longitudeSchema } from 'src/validation.js';

const answer = z.object({
  confidence: z.enum(['Exact', 'City/Region Only', 'Unknown']),
  place: z.string().trim().min(1).max(300),
  latitude: latitudeSchema.nullable(),
  longitude: longitudeSchema.nullable(),
  reason: z.string().trim().min(1).max(4000),
  geometry: SkylineGeometrySchema.optional().catch(undefined),
  candidates: z
    .array(z.unknown())
    .transform((items) => {
      const pins = new Map<string, z.infer<typeof GeoGuessPinSchema>>();
      for (const item of items) {
        const { data } = GeoGuessPinSchema.safeParse(item);
        if (data) {
          pins.set(`${data.latitude}:${data.longitude}`, data);
        }
      }
      return pins.values().take(6).toArray();
    })
    .optional()
    .catch(undefined),
});

export function parseGeoGuess(text: string) {
  let value: unknown;
  try {
    value = JSON.parse(text.trim().replaceAll(/^```(?:json)?\s*|\s*```$/gi, ''));
  } catch {
    throw new Error('Pi did not return geo-guess JSON');
  }
  const result = answer.safeParse(value);
  if (!result.success) {
    throw new Error('Invalid Pi geo-guess response or coordinates');
  }
  return result.data;
}

type Hints = Awaited<ReturnType<AiGeolocationRepository['getGeoGuessHints']>>;
type GeoGuessHints = Omit<Hints, 'visualMemory'> & {
  INTERPRETED_PLACE?: string;
  camera?: { model: string; focalLength: number };
};

export function formatGeoGuessHints(hints: GeoGuessHints) {
  const location = (row: GeoGuessHints['SIMILAR_TIME_LOCATION'][number]) => {
    const ai = row.inferred && isSamePlace(row, row.inferred) ? row.inferred : undefined;
    const place = ai?.name === 'Matching photo' ? undefined : ai?.name?.trim().slice(0, 160);
    const locality = [row.city, row.state, row.country].filter(Boolean).join(', ').slice(0, 160);
    const area = place || row.city ? undefined : `${row.latitude.toFixed(2)},${row.longitude.toFixed(2)}`;
    return { place, locality: locality || undefined, area, ai: ai ? true : undefined };
  };
  // Results arrive strongest/nearest first. A RAW/JPEG pair or burst is not
  // independent evidence. Keep the closest observation on each side.
  const seen = new Set<string>();
  const look = hints.SIMILAR_LOOK_LOCATION.flatMap((row) => {
    const label = location(row);
    const key = JSON.stringify(label);
    if (seen.has(key)) {
      return [];
    }
    seen.add(key);
    return { similarity: `${(row.similarity * 100).toFixed(1)}%`, ...label };
  });
  const time = hints.SIMILAR_TIME_LOCATION.flatMap((row) => {
    const delta = row.fileCreatedAt.getTime() - hints.takenAt.getTime();
    const direction = delta < 0 ? 'before' : delta > 0 ? 'after' : 'same time';
    const label = location(row);
    const key = direction + JSON.stringify(label);
    if (seen.has(key)) {
      return [];
    }
    seen.add(key);
    const seconds = Math.round(Math.abs(delta) / 1000);
    const duration = seconds < 60 ? `${seconds || '<1'}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    return { when: delta === 0 ? direction : `${duration} ${direction}`, ...label };
  });
  return {
    SIMILAR_LOOK_LOCATION: look,
    SIMILAR_TIME_LOCATION: time,
    INTERPRETED_PLACE: hints.INTERPRETED_PLACE,
    camera: hints.camera,
  };
}

async function postLocal(path: string, body: string, timeout: number): Promise<unknown> {
  const response = await new Promise<string>((resolve, reject) => {
    const req = request(
      {
        socketPath: '/run/immich-geo-guess/pi.sock',
        path,
        method: 'POST',
        headers: { 'Content-Length': Buffer.byteLength(body), 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(timeout),
      },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          data += chunk;
          if (data.length > 64_000) {
            res.destroy(new Error('Oversized Pi response'));
          }
        });
        res.on('error', reject);
        res.on('end', () => resolve(data));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
  return JSON.parse(response);
}

const derivative = async (path: string) => {
  const image = await sharp(path)
    .resize(768, 768, { fit: 'inside', withoutEnlargement: true })
    .greyscale()
    .jpeg({ quality: 85 })
    .toBuffer();
  return image.toString('base64');
};

const evidence = z.object({
  index: z.int().nonnegative(),
  inliers: z.int().min(40),
  ratio: z.number().min(0.65).max(1),
  coverage: z.number().min(0.18).max(1),
});

// Only small, metadata-free derivatives go to the local matcher. No paths, IDs,
// pins or reference images go into Pi's prompt or its sandbox.
export async function matchVisualMemory(path: string, rows: Hints['visualMemory']) {
  const references: string[] = [];
  const usable: Hints['visualMemory'] = [];
  for (const row of rows.slice(0, 30)) {
    const image = await derivative(row.path).catch(() => {});
    if (!image) {
      continue;
    }

    references.push(image);
    usable.push(row);
  }
  if (references.length === 0) {
    return [];
  }
  const body = JSON.stringify({ preview: await derivative(path), references });
  const response = await postLocal('/visual-memory', body, 30_000);
  const { matches } = z.object({ matches: z.array(evidence).max(30) }).parse(response);
  return matches
    .filter(({ index }) => index < usable.length)
    .map(({ index, ...score }) => ({ ...usable[index], ...score }));
}

export async function runGeoGuess(path: string, hints: GeoGuessHints) {
  const preview = await readFile(path);
  if (preview.length > 16 * 1024 * 1024) {
    throw new Error('Geo-guess preview exceeds 16 MiB');
  }
  const body = JSON.stringify({ preview: preview.toString('base64'), hints: formatGeoGuessHints(hints) });
  const response = await postLocal('/', body, 16 * 60_000);
  const { model, output, error } = z
    .object({ model: z.string(), output: z.string().optional(), error: z.string().optional() })
    .parse(response);
  if (!output || error) {
    throw new Error(error || 'Empty Pi response');
  }
  return { model, ...parseGeoGuess(output) };
}

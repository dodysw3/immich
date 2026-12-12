import { readFile } from 'node:fs/promises';
import { request } from 'node:http';
import z from 'zod';
import type { AiGeolocationRepository } from 'src/repositories/ai-geolocation.repository.js';
import { latitudeSchema, longitudeSchema } from 'src/validation.js';

const answer = z.object({
  confidence: z.enum(['Exact', 'City/Region Only', 'Unknown']),
  place: z.string().trim().min(1).max(300),
  latitude: latitudeSchema.nullable(),
  longitude: longitudeSchema.nullable(),
  reason: z.string().trim().min(1).max(4000),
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

// The host runner gets only this generated preview, not a library mount or
// a client-supplied filename. Its Unix socket is not published on the network.
export async function runGeoGuess(
  path: string,
  hints: Awaited<ReturnType<AiGeolocationRepository['getGeoGuessHints']>> & { INTERPRETED_PLACE?: string },
) {
  const preview = await readFile(path);
  if (preview.length > 16 * 1024 * 1024) {
    throw new Error('Geo-guess preview exceeds 16 MiB');
  }
  const body = JSON.stringify({ preview: preview.toString('base64'), hints });
  const response = await new Promise<string>((resolve, reject) => {
    const req = request(
      {
        socketPath: '/run/immich-geo-guess/pi.sock',
        method: 'POST',
        path: '/',
        headers: { 'Content-Length': Buffer.byteLength(body), 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(16 * 60_000),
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
  const { model, output, error } = z
    .object({ model: z.string(), output: z.string().optional(), error: z.string().optional() })
    .parse(JSON.parse(response));
  if (!output || error) {
    throw new Error(error || 'Empty Pi response');
  }
  return { model, ...parseGeoGuess(output) };
}

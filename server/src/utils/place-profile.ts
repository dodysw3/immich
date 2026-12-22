/**
Place-profile fingerprinting math and prompt text.

A place profile's retrieval signature is deliberately never materialized: the
centroid is recomputed from the exemplars' current smart_search embeddings at
query time, so a CLIP model change or exemplar edit is picked up with no
staleness bookkeeping. All functions here are pure and unit-tested.
*/

export type PlaceSearchBranch = 'centroid' | 'descriptor' | 'interpret';

/** Weighted RRF — the centroid is the retrieval backbone, the descriptor refines it. */
export const PLACE_SEARCH_WEIGHTS: Record<PlaceSearchBranch, number> = {
  centroid: 3,
  descriptor: 2,
  interpret: 1,
};
export const PLACE_SEARCH_RRF_K = 60;

/** Cosine floors per branch; CLIP image-image similarity of same-place photos
different shots clusters well below the near-duplicate band (0.75+). 0.4/0.3
tuned 2026-12-18 against the Mbah Cirebon seed set after the user reported
the result tail drifting to similar-but-different places. */
export const PLACE_CENTROID_MIN_SIMILARITY = 0.4;
export const PLACE_DESCRIPTOR_MIN_SIMILARITY = 0.3;

/**
The ai-interpret branch (descriptor text vs interpretation docs) has the
fuzziest notion of "same place" — every library photo whose interpretation
mentions a similar porch gets pulled in. Off by default; flip to true for
maximum recall at the cost of precision.
*/
export const PLACE_FUSION_INTERPRET_BRANCH = false;

/** Max pairwise cosine spread (min similarity) for exemplar GPS to auto-derive the pin. */
export const PLACE_PIN_MAX_SPREAD_METERS = 250;

const EARTH_RADIUS_METERS = 6_371_000;

export function haversineMeters(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLon = toRad(b.longitude - a.longitude);
  const sinLat = Math.sin(dLat / 2);
  const sinLon = Math.sin(dLon / 2);
  const h = sinLat * sinLat + Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * sinLon * sinLon;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function normalizeVector(vector: number[]): number[] {
  const norm = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  return norm === 0 ? vector : vector.map((v) => v / norm);
}

/** Normalized mean of the vectors (null when empty or ragged). Inputs are
normalized per-vector first, so the mean is a true cosine-space centroid
whatever scale the model emits. */
export function centroidOf(vectors: number[][]): number[] | null {
  if (vectors.length === 0) {
    return null;
  }
  const dim = vectors[0]!.length;
  if (vectors.some((v) => v.length !== dim)) {
    return null;
  }
  const sum = Array.from({ length: dim }, () => 0);
  for (const vector of vectors) {
    const normalized = normalizeVector(vector);
    for (let i = 0; i < dim; i++) {
      sum[i] += normalized[i]!;
    }
  }
  return normalizeVector(sum);
}

/** Mean pairwise cosine (vectors normalized first); 1 for a single vector. Serves the UI's "pattern coherence". */
export function coherenceOf(vectors: number[][]): number | null {
  if (vectors.length === 0) {
    return null;
  }
  if (vectors.length === 1) {
    return 1;
  }
  const normalized = vectors.map((vector) => normalizeVector(vector));
  let total = 0;
  let pairs = 0;
  for (let i = 0; i < normalized.length; i++) {
    for (let j = i + 1; j < normalized.length; j++) {
      let dot = 0;
      for (let k = 0; k < Math.min(normalized[i]!.length, normalized[j]!.length); k++) {
        dot += normalized[i]![k]! * normalized[j]![k]!;
      }
      total += dot;
      pairs++;
    }
  }
  return total / pairs;
}

export type FusedPlaceEntry = { assetId: string; score: number; branches: PlaceSearchBranch[] };

/**
Weighted reciprocal-rank fusion over ranked assetId lists (rank 1 first).
An asset's score is the sum of weight / (K + rank) over the branches that
returned it; ties break by score, then assetId for determinism.
*/
export function fusePlaceSearch(
  branches: Array<{ branch: PlaceSearchBranch; assetIds: string[] }>,
): FusedPlaceEntry[] {
  const entries = new Map<string, FusedPlaceEntry>();
  for (const { branch, assetIds } of branches) {
    const weight = PLACE_SEARCH_WEIGHTS[branch];
    for (const [index, assetId] of assetIds.entries()) {
      const contribution = weight / (PLACE_SEARCH_RRF_K + index + 1);
      const entry = entries.get(assetId);
      if (entry) {
        entry.score += contribution;
        if (!entry.branches.includes(branch)) {
          entry.branches.push(branch);
        }
      } else {
        entries.set(assetId, { assetId, score: contribution, branches: [branch] });
      }
    }
  }
  return entries
    .values()
    .toArray()
    .sort((a, b) => b.score - a.score || (a.assetId < b.assetId ? -1 : 1));
}

/**
Greedy farthest-point selection over embeddings: start from the medoid, then
repeatedly take the exemplar farthest (cosine) from everything already chosen.
Yields diverse coverage of the place for the multi-image descriptor call.
*/
export function selectDescriptorExemplars(items: Array<{ assetId: string; embedding: number[] }>, max: number): string[] {
  if (items.length === 0 || max <= 0) {
    return [];
  }
  const vectors = items.map((item) => normalizeVector(item.embedding));
  const selected = new Set<number>();
  // medoid = lowest total cosine distance to the rest
  let seed = 0;
  let seedDistance = Infinity;
  for (let i = 0; i < vectors.length; i++) {
    let total = 0;
    for (let j = 0; j < vectors.length; j++) {
      if (i === j) {
        continue;
      }

      let dot = 0;
      for (let k = 0; k < Math.min(vectors[i]!.length, vectors[j]!.length); k++) {
        dot += vectors[i]![k]! * vectors[j]![k]!;
      }
      total += 1 - dot;
    }
    if (!(total < seedDistance)) {
      continue;
    }

    seedDistance = total;
    seed = i;
  }
  selected.add(seed);
  while (selected.size < Math.min(max, items.length)) {
    let best = -1;
    let bestMinDistance = -Infinity;
    for (let i = 0; i < vectors.length; i++) {
      if (selected.has(i)) {
        continue;
      }
      let minDistance = Infinity;
      for (const j of selected) {
        let dot = 0;
        for (let k = 0; k < Math.min(vectors[i]!.length, vectors[j]!.length); k++) {
          dot += vectors[i]![k]! * vectors[j]![k]!;
        }
        minDistance = Math.min(minDistance, 1 - dot);
      }
      if (!(minDistance > bestMinDistance)) {
        continue;
      }

      bestMinDistance = minDistance;
      best = i;
    }
    if (best < 0) {
      break;
    }
    selected.add(best);
  }
  return [...selected].map((index) => items[index]!.assetId);
}

export type PlacePatternResult = { fingerprint: string; keywords: string[] };

export const PLACE_PATTERN_SYSTEM_PROMPT = [
  'You write compact visual fingerprints of a physical place from several photos taken there.',
  'Focus on what recurs ACROSS the photos: structures, buildings, materials, colors, vegetation, layout, landmarks.',
  'Ignore what is specific to one photo (individual people, single events, weather of the moment).',
  'Reply with JSON only: {"fingerprint": "<3-6 sentences>", "keywords": ["<6-15 short visual keywords>"]}',
].join(' ');

/**
Build the user message for the multi-image descriptor call. Interpreted
context (per-photo AI descriptions) rides along as text so photos without a
usable preview still contribute, and the model sees evidence beyond pixels.
*/
export function buildPlacePatternUserContent(
  photos: Array<{ label: string; interpretation?: string }>,
): Array<{ type: 'text'; text: string }> {
  const parts: Array<{ type: 'text'; text: string }> = [];
  for (const photo of photos) {
    let text = `Photo ${photo.label}:`;
    if (photo.interpretation) {
      text += `\n${photo.interpretation}`;
    }
    parts.push({ type: 'text', text });
  }
  parts.push({
    type: 'text',
    text: 'All of these photos were taken at ONE place. Write the shared visual fingerprint of that place.',
  });
  return parts;
}

/** Parse the descriptor model's reply, tolerating code fences and prose. */
export function parsePlacePatternResponse(text: string): PlacePatternResult {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) {
    throw new Error('place pattern response has no JSON object');
  }
  let json = text.slice(start, end + 1);
  // strip ``` fences if the model wrapped the JSON in one inside the braces region
  json = json.replaceAll(/```(?:json)?/g, '');
  const parsed: unknown = JSON.parse(json);
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('place pattern response is not an object');
  }
  const { fingerprint, keywords } = parsed as Record<string, unknown>;
  if (typeof fingerprint !== 'string' || fingerprint.trim().length === 0) {
    throw new Error('place pattern response missing fingerprint');
  }
  const keywordList = Array.isArray(keywords)
    ? keywords.filter((keyword): keyword is string => typeof keyword === 'string' && keyword.trim().length > 0)
    : [];
  return { fingerprint: fingerprint.trim(), keywords: keywordList.slice(0, 20) };
}

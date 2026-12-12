// Pure helpers for AI geolocation (openspec change add-ai-geolocation).

import type { PlaceConfidence } from 'src/dtos/ai-geolocation.dto.js';

/** Higher ranks are tried first; `minConfidence` cuts the list below its rank. */
export const PLACE_CONFIDENCE_RANK: Record<PlaceConfidence, number> = { high: 3, medium: 2, low: 1 };

/** Gazetteer hits this close together are one place: GeoNames lists large cities under several ids. */
export const GAZETTEER_CLUSTER_RADIUS_METERS = 25_000;
/** Coordinates this far from the recorded ones were set by someone other than this feature. */
export const COORDINATE_TOLERANCE_METERS = 50;
/** Longer identification names are descriptions, not place names. */
export const MAX_PLACE_NAME_LENGTH = 120;

/** BullMQ runs lower priorities first: a fresh interpretation jumps the backfill. */
export const AI_GEOLOCATION_PRIORITY = { live: 1, backfill: 3 } as const;

export const GEO_GUESS_MATCH_RULES = {
  nearDuplicate: { minSimilarity: 0.97, windowMs: 120_000 },
  cameraSequence: { minSimilarity: 0.75, windowMs: 30_000 },
} as const;

// Compare the final frame counter, not edit distance: 4099 and 4100 are
// consecutive. Ignore RAW/JPEG extensions, but not a different naming series.
const framePattern = /^([a-z_-](?:[a-z0-9_-]*[a-z_-])?)(\d{1,6})\.[a-z0-9]+$/;

export const sameCameraSequence = (
  target: { originalFileName: string; exifInfo?: { make: string | null; model: string | null } | null },
  sibling: { originalFileName: string; make: string | null; model: string | null },
): boolean => {
  const make = target.exifInfo?.make?.trim().toLowerCase();
  const model = target.exifInfo?.model?.trim().toLowerCase();
  if (!make || !model || make !== sibling.make?.trim().toLowerCase() || model !== sibling.model?.trim().toLowerCase()) {
    return false;
  }
  const a = framePattern.exec(target.originalFileName.toLowerCase());
  const b = framePattern.exec(sibling.originalFileName.toLowerCase());
  return !!a && !!b && a[1] === b[1] && Math.abs(Number(a[2]) - Number(b[2])) <= 1;
};

/**
Trailing words that name no place by themselves; the name is also tried
without them ("Yodobashi-Akiba building"). Distinctive words (tower, temple,
bridge) are deliberately absent: stripping them could point at another place.
*/
const GENERIC_SUFFIXES = ['building', 'structure', 'complex', 'viewpoint'];
const GENERIC_SUFFIX = new RegExp(String.raw`\s+(${GENERIC_SUFFIXES.join('|')})$`, 'i');

/** Containment connectors read like commas: "Château Frontenac in Quebec City". */
const CONNECTOR_SPLIT = /\s+(?:in|at|near)\s+/i;

export type GeoPoint = { latitude: number; longitude: number };

/**
Accent- and case-insensitive comparison key. Punctuation folds to spaces, so
"Kiyomizu-dera" and "Kiyomizu dera" compare equal. Applied to both sides of
every comparison; the gazetteer query only uses it to narrow candidates.
*/
export const normalizePlaceName = (value: string): string =>
  value
    .normalize('NFKD')
    .replaceAll(/\p{M}/gu, '')
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

export type PlaceNameExpansion = {
  /** Strings to try, most specific first, without duplicates. */
  variants: string[];
  /** Container parts of a compound name ("Italy" in "Venice, Italy"), normalised; hints only. */
  hints: string[];
};

/**
Interpretations name places loosely: "Venice, Italy", "Shibuya, Tokyo, Japan",
"Northrop Auditorium (University of Minnesota)", "Grand Palace / Wat Phra Kaew".
Every readable form becomes a variant, most specific first, so an exact match
can be made against the narrowest name before falling back to its container.
*/
export const expandPlaceName = (name: string): PlaceNameExpansion => {
  const clean = name.replaceAll(/\s+/g, ' ').trim();
  if (!clean || clean.length > MAX_PLACE_NAME_LENGTH) {
    return { variants: [], hints: [] };
  }

  const variants: string[] = [];
  const add = (value: string | undefined) => {
    const trimmed = value?.replaceAll(/\s+/g, ' ').trim();
    if (trimmed && trimmed.length >= 2 && !variants.includes(trimmed)) {
      variants.push(trimmed);
    }
  };

  add(clean);

  // A trailing qualifier narrows a name without being part of it.
  const qualified = clean.match(/^(.+?)\s*\(([^()]+)\)$/);
  const base = qualified?.[1] ?? clean;
  if (qualified) {
    add(qualified[1]);
    add(qualified[2]);
  }

  // Commas and containment connectors split the same way: "A, B" and
  // "A in B" both name A and locate it in B.
  const parts = base
    .split(',')
    .flatMap((part) => part.split(CONNECTOR_SPLIT))
    .map((part) => part.trim())
    .filter(Boolean);
  const hints = parts
    .slice(1)
    .map((part) => normalizePlaceName(part))
    .filter(Boolean);
  for (const part of parts) {
    add(part);
    const stem = part.match(GENERIC_SUFFIX);
    if (stem) {
      add(part.slice(0, part.length - stem[0].length));
    }
  }

  // Slash alternatives split once the comma parts exist, so a half never
  // drags its sibling's container along ("A / B, C" → "A", "B", not "B, C").
  const halves = variants
    .filter((variant) => variant.includes('/') && !variant.includes(','))
    .flatMap((variant) => variant.split('/'));
  for (const half of halves) {
    add(half);
  }

  return { variants, hints };
};

/** Great-circle distance in meters. */
export const distanceMeters = (a: GeoPoint, b: GeoPoint): number => {
  const toRadians = Math.PI / 180;
  const latDelta = (b.latitude - a.latitude) * toRadians;
  const lonDelta = (b.longitude - a.longitude) * toRadians;
  const lat1 = a.latitude * toRadians;
  const lat2 = b.latitude * toRadians;
  const h = Math.sin(latDelta / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(lonDelta / 2) ** 2;
  return 6_371_000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
};

export const isSamePlace = (a: GeoPoint, b: GeoPoint, tolerance = COORDINATE_TOLERANCE_METERS): boolean =>
  distanceMeters(a, b) <= tolerance;

/** A coordinate column that holds a value, as opposed to SQL NULL. */
export const hasValue = (value: number | null | undefined): value is number => value !== null && value !== undefined;

import { describe, expect, it } from 'vitest';
import {
  PLACE_PIN_MAX_SPREAD_METERS,
  buildPlacePatternUserContent,
  centroidOf,
  coherenceOf,
  fusePlaceSearch,
  haversineMeters,
  normalizeVector,
  parsePlacePatternResponse,
  selectDescriptorExemplars,
} from 'src/utils/place-profile.js';

const vec2d = (x: number, y: number): number[] => [x, y];

describe('normalizeVector', () => {
  it('scales to unit length', () => {
    const normalized = normalizeVector(vec2d(3, 4));
    expect(Math.hypot(normalized[0], normalized[1])).toBeCloseTo(1);
    expect(normalized[0]).toBeCloseTo(0.6);
  });

  it('leaves the zero vector alone', () => {
    expect(normalizeVector([0, 0])).toEqual([0, 0]);
  });
});

describe('centroidOf', () => {
  it('returns the normalized mean of direction-normalized inputs', () => {
    // [1,0] and [0,3] normalize to the axes' directions, whose mean is the diagonal
    const centroid = centroidOf([vec2d(1, 0), vec2d(0, 3)]);
    expect(centroid![0]).toBeCloseTo(Math.SQRT1_2);
    expect(centroid![1]).toBeCloseTo(Math.SQRT1_2);
  });

  it('is null for empty or ragged input', () => {
    expect(centroidOf([])).toBeNull();
    expect(centroidOf([[1, 2], [1, 2, 3]])).toBeNull();
  });

  it('pulls toward the cluster, not any single member', () => {
    const cluster = [vec2d(1, 0.1), vec2d(1, 0.2), vec2d(1, -0.1)];
    const outlier = vec2d(-1, 2);
    const centroid = centroidOf([...cluster, outlier])!;
    // closer to the cluster's direction than to the outlier's
    expect(centroid[0]).toBeGreaterThan(0);
  });
});

describe('coherenceOf', () => {
  it('is 1 for identical vectors and a single vector', () => {
    expect(coherenceOf([vec2d(1, 2), vec2d(1, 2)])!).toBeCloseTo(1);
    expect(coherenceOf([vec2d(1, 2)])!).toBe(1);
  });

  it('drops for orthogonal vectors', () => {
    expect(coherenceOf([vec2d(1, 0), vec2d(0, 1)])!).toBeCloseTo(0);
    expect(coherenceOf([])).toBeNull();
  });
});

describe('fusePlaceSearch', () => {
  it('sums weighted contributions across branches and ranks multi-branch hits first', () => {
    const fused = fusePlaceSearch([
      { branch: 'centroid', assetIds: ['a', 'b', 'c'] },
      { branch: 'descriptor', assetIds: ['a', 'd'] },
    ]);
    expect(fused[0]!.assetId).toBe('a');
    expect(fused[0]!.branches).toEqual(['centroid', 'descriptor']);
    // scores: a = 3/61+2/61, b = 3/62, c = 3/63, d = 2/62
    expect(fused.map((entry) => entry.assetId)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('weights the centroid above the descriptor above interpret', () => {
    const fused = fusePlaceSearch([
      { branch: 'interpret', assetIds: ['i'] },
      { branch: 'descriptor', assetIds: ['d'] },
      { branch: 'centroid', assetIds: ['c'] },
    ]);
    expect(fused.map((entry) => entry.assetId)).toEqual(['c', 'd', 'i']);
  });

  it('exact ties break by assetId deterministically', () => {
    // 3/(60+32+1) === 2/(60+1+1) === 1/31: an exact cross-branch tie
    const centroidPad = Array.from({ length: 32 }, (_, i) => `pad-${i}`);
    const fused = fusePlaceSearch([
      { branch: 'centroid', assetIds: [...centroidPad, 'z'] },
      { branch: 'descriptor', assetIds: ['x', 'a'] },
    ]);
    const scoreOf = (assetId: string) => fused.find((entry) => entry.assetId === assetId)!.score;
    expect(scoreOf('z')).toBeCloseTo(scoreOf('a'), 12);
    expect(fused.at(-1)!.assetId).toBe('z');
    expect(fused.at(-2)!.assetId).toBe('a');
  });
});

describe('selectDescriptorExemplars', () => {
  it('starts from the medoid and then spreads out', () => {
    const items = [
      { assetId: 'center-1', embedding: vec2d(1, 0.05) },
      { assetId: 'center-2', embedding: vec2d(1, -0.05) },
      { assetId: 'far', embedding: vec2d(-1, 1) },
      { assetId: 'far-2', embedding: vec2d(-1, -1) },
    ];
    const firstTwo = selectDescriptorExemplars(items, 2);
    // the medoid is in the tight pair, and the second pick is far from it
    expect(['center-1', 'center-2']).toContain(firstTwo[0]);
    expect(['far', 'far-2']).toContain(firstTwo[1]);
    // with budget 3 the fourth stays behind
    expect(selectDescriptorExemplars(items, 4)).toHaveLength(4);
  });

  it('handles empty input and zero budget', () => {
    expect(selectDescriptorExemplars([], 5)).toEqual([]);
    expect(selectDescriptorExemplars([{ assetId: 'a', embedding: [1] }], 0)).toEqual([]);
  });
});

describe('haversineMeters', () => {
  it('measures short distances plausibly', () => {
    // one minute of latitude ≈ 1852 m
    const meters = haversineMeters({ latitude: -6.2, longitude: 106.8 }, { latitude: -6.2 + 1 / 60, longitude: 106.8 });
    expect(meters).toBeGreaterThan(1800);
    expect(meters).toBeLessThan(1900);
    expect(haversineMeters({ latitude: 1, longitude: 1 }, { latitude: 1, longitude: 1 })).toBe(0);
    // the pin spread rule works at the intended scale
    expect(
      haversineMeters({ latitude: -6.2, longitude: 106.8 }, { latitude: -6.21, longitude: 106.81 }),
    ).toBeGreaterThan(PLACE_PIN_MAX_SPREAD_METERS);
  });
});

describe('buildPlacePatternUserContent', () => {
  it('labels photos and ends with the instruction', () => {
    const parts = buildPlacePatternUserContent([
      { label: '1', interpretation: 'A house with a red gate' },
      { label: '2' },
    ]);
    expect(parts.at(-1)!.text).toContain('ONE place');
    expect(parts[0]!.text).toContain('Photo 1');
    expect(parts[0]!.text).toContain('red gate');
    expect(parts[1]!.text).toContain('Photo 2');
  });
});

describe('parsePlacePatternResponse', () => {
  it('parses plain JSON', () => {
    const result = parsePlacePatternResponse('{"fingerprint":"A brick house.","keywords":["brick"]}');
    expect(result.fingerprint).toBe('A brick house.');
    expect(result.keywords).toEqual(['brick']);
  });

  it('tolerates code fences and surrounding prose', () => {
    const text = 'Sure! Here is the fingerprint:\n```json\n{"fingerprint":"Gate, tiled roof, banana plants.","keywords":["gate","roof"]}\n```\nHope this helps.';
    const result = parsePlacePatternResponse(text);
    expect(result.fingerprint).toContain('tiled roof');
    expect(result.keywords).toEqual(['gate', 'roof']);
  });

  it('drops non-string keywords and caps the list', () => {
    const keywords = Array.from({ length: 30 }, (_, i) => (i < 3 ? i : `k${i}`));
    const result = parsePlacePatternResponse(JSON.stringify({ fingerprint: 'f', keywords }));
    expect(result.keywords.length).toBeLessThanOrEqual(20);
    expect(result.keywords.every((keyword) => typeof keyword === 'string')).toBe(true);
  });

  it('throws when the fingerprint is missing', () => {
    expect(() => parsePlacePatternResponse('{"keywords":[]}')).toThrow(/fingerprint/);
    expect(() => parsePlacePatternResponse('no json here')).toThrow(/JSON/);
  });
});

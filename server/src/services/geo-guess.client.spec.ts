import { formatGeoGuessHints, parseGeoGuess } from 'src/services/geo-guess.client.js';

it('summarizes matching sites and capture offsets without raw coordinates or dates', () => {
  const pin = { latitude: 44.9822, longitude: -93.1851 };
  const row = {
    ...pin,
    city: 'Falcon Heights',
    state: 'MN',
    country: 'US',
    fileCreatedAt: new Date(4000),
    inferred: { ...pin, name: 'Haecker Hall', provider: 'pi' as const, kind: 'site' as const },
  };
  const hints = formatGeoGuessHints({
    takenAt: new Date(10_000),
    camera: { model: 'Canon EOS R6m2', focalLength: 24 },
    SIMILAR_LOOK_LOCATION: [
      { ...row, similarity: 0.91524 },
      { ...row, similarity: 0.9085 },
    ],
    SIMILAR_TIME_LOCATION: [row, row, { ...row, fileCreatedAt: new Date(20_000) }],
  });
  expect(hints.camera).toEqual({ model: 'Canon EOS R6m2', focalLength: 24 });
  const location = { place: 'Haecker Hall', locality: 'Falcon Heights, MN, US', ai: true };
  expect(hints.SIMILAR_LOOK_LOCATION).toEqual([{ ...location, similarity: '91.5%' }]);
  expect(hints.SIMILAR_TIME_LOCATION).toEqual([
    { ...location, when: '6s before' },
    { ...location, when: '10s after' },
  ]);
});

describe('Pi geo-guess response', () => {
  const exact = { confidence: 'Exact', place: 'Station', latitude: 0, longitude: -12.5, reason: 'Signs and listing' };
  it('keeps valid alternatives without accepting agent-supplied decisions', () => {
    const pin = { name: 'Station', latitude: 0, longitude: 1, description: 'Listed address' };
    const response = parseGeoGuess(
      JSON.stringify({
        ...exact,
        confidence: 'City/Region Only',
        latitude: null,
        longitude: null,
        candidates: [{ ...pin, latitude: 99 }, pin, { ...pin, decision: 'accepted' }],
      }),
    );
    expect(response.candidates).toEqual([pin]);
  });
  it('retains validated skyline evidence separately from venue coordinates', () => {
    const geometry = {
      latitude: 10,
      longitude: 20,
      heading: 150,
      fov: 73.74,
      radiusMeters: 55,
      rmsDegrees: 0.3,
      anchors: [10, 40, 80].map((x) => ({ name: `Tower ${x}`, x, source: `osm:w${x}`, lat: 10, lon: 20 + x / 10_000 })),
    };
    const result = parseGeoGuess(JSON.stringify({ ...exact, geometry }));
    expect(result.geometry).toEqual(geometry);
    expect(result.latitude).toBe(0);
    expect(
      parseGeoGuess(JSON.stringify({ ...exact, geometry: { ...geometry, anchors: [] } })).geometry,
    ).toBeUndefined();
  });

  it('accepts fenced JSON and preserves zero', () => {
    expect(parseGeoGuess('```json\n' + JSON.stringify(exact) + '\n```')).toEqual(exact);
  });
  it.each([{ latitude: 91 }, { longitude: -181 }, { confidence: 'Likely' }, { latitude: '0' }])(
    'rejects invalid results %j',
    (invalid) => {
      expect(() => parseGeoGuess(JSON.stringify({ ...exact, ...invalid }))).toThrow();
    },
  );
});

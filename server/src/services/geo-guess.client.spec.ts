import { parseGeoGuess } from 'src/services/geo-guess.client.js';

describe('Pi geo-guess response', () => {
  const exact = { confidence: 'Exact', place: 'Station', latitude: 0, longitude: -12.5, reason: 'Signs and listing' };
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

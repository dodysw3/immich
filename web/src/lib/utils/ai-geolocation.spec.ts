import { findAppliedAiGeolocation, pendingGeoGuesses } from '#lib/utils/ai-geolocation.ts';

const TOKYO = { name: 'Tokyo', latitude: 35.6895, longitude: 139.6917 };
const runKey = 'a'.repeat(64);

const document = (runs: Record<string, unknown>) => ({ schemaVersion: 1, runs });

describe('pendingGeoGuesses', () => {
  it('keeps the original index after rejection and does not revive older choices', () => {
    const older = { status: 'ambiguous', resolvedAt: '2026-01-01', candidates: [TOKYO] };
    const rejected = { ...TOKYO, decision: 'rejected' };
    const latest = { ...older, resolvedAt: '2026-01-02', candidates: [rejected, TOKYO] };
    expect(pendingGeoGuesses(document({ older, [runKey]: latest }))).toEqual([{ ...TOKYO, index: 1, runKey }]);
    expect(pendingGeoGuesses(document({ older, [runKey]: { ...latest, candidates: [rejected] } }))).toEqual([]);
  });
});

describe('findAppliedAiGeolocation', () => {
  it('should find the applied run whose coordinates the asset carries', () => {
    const run = { status: 'applied', resolution: TOKYO };
    expect(findAppliedAiGeolocation(document({ [runKey]: run }), 35.6895, 139.6917)).toBe(run);
  });

  it('should tolerate a small difference in the stored coordinates', () => {
    // about 10 m north, as a rounded copy of the same point would be
    const run = { status: 'applied', resolution: TOKYO };
    expect(findAppliedAiGeolocation(document({ [runKey]: run }), 35.6896, 139.6917)).toBe(run);
  });

  it('should ignore a run that is not applied', () => {
    for (const status of ['preview', 'removed', 'superseded', 'unresolved']) {
      expect(findAppliedAiGeolocation(document({ [runKey]: { status, resolution: TOKYO } }), 35.6895, 139.6917)).toBe(
        undefined,
      );
    }
  });

  it('should ignore an applied run when the asset was moved elsewhere since', () => {
    const run = { status: 'applied', resolution: TOKYO };
    expect(findAppliedAiGeolocation(document({ [runKey]: run }), 35.71, 139.71)).toBeUndefined();
    expect(findAppliedAiGeolocation(document({ [runKey]: run }), 48.8566, 2.3522)).toBeUndefined();
  });

  it('should skip runs without usable coordinates', () => {
    const run = { status: 'applied', resolution: { name: 'Nowhere' } };
    expect(findAppliedAiGeolocation(document({ [runKey]: run }), 0, 0)).toBeUndefined();
  });

  it('should read through malformed documents', () => {
    expect(findAppliedAiGeolocation({}, 0, 0)).toBeUndefined();
    expect(findAppliedAiGeolocation({ runs: null }, 0, 0)).toBeUndefined();
    expect(findAppliedAiGeolocation({ runs: 'none' }, 0, 0)).toBeUndefined();
    expect(findAppliedAiGeolocation({ runs: { [runKey]: null, other: 'text' } }, 0, 0)).toBeUndefined();
  });
});

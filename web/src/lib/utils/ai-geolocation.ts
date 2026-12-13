// The AI location marker in the info panel (openspec change add-ai-geolocation).

// Coordinates this close (about 50 m) are the ones the feature wrote;
// anything further away is a location of the asset's own.
const SAME_LOCATION_DEGREES = 0.0005;

export type GeoGuessCandidate = {
  name: string;
  description: string;
  latitude: number;
  longitude: number;
  decision?: 'accepted' | 'rejected';
};

export type AiGeolocationRun = {
  candidates?: GeoGuessCandidate[];
  resolvedAt?: string;
  status?: string;
  resolution?: { name?: string; description?: string; latitude?: number; longitude?: number };
};

export const pendingGeoGuesses = (value: Record<string, unknown>) => {
  const runs = Object.entries((value.runs ?? {}) as Record<string, AiGeolocationRun>);
  if (runs.some(([, run]) => ['removed', 'superseded', 'applied'].includes(run?.status ?? ''))) {
    return [];
  }
  const latest = runs
    .filter(([, run]) => run?.status === 'ambiguous' && Array.isArray(run.candidates) && run.candidates.length > 0)
    .sort(([, a], [, b]) => (b.resolvedAt ?? '').localeCompare(a.resolvedAt ?? ''))[0];
  if (!latest) {
    return [];
  }
  const [runKey, run] = latest;
  return (run.candidates ?? []).flatMap((pin, index) =>
    pin && !pin.decision && Number.isFinite(pin.latitude) && Number.isFinite(pin.longitude)
      ? { ...pin, index, runKey }
      : [],
  );
};

/**
The applied geolocation run whose coordinates the asset carries right now,
read from the asset's `ai-geolocation-v1` metadata. A location that was
removed, superseded or overwritten has none, so it shows no marker.
*/
export const findAppliedAiGeolocation = (
  value: Record<string, unknown>,
  latitude: number,
  longitude: number,
): AiGeolocationRun | undefined => {
  const runs = value.runs;
  if (!runs || typeof runs !== 'object') {
    return undefined;
  }

  for (const run of Object.values(runs) as AiGeolocationRun[]) {
    const resolution = run?.resolution;
    if (run?.status !== 'applied' || resolution?.latitude === undefined || resolution.longitude === undefined) {
      continue;
    }

    const samePlace =
      Math.abs(resolution.latitude - latitude) <= SAME_LOCATION_DEGREES &&
      Math.abs(resolution.longitude - longitude) <= SAME_LOCATION_DEGREES;
    if (samePlace) {
      return run;
    }
  }

  return undefined;
};

export type NightlyRecognitionTier = 'daily' | 'weekly' | 'full';

export interface NightlyRecognitionState {
  lastRun?: string;
  lastWeeklyRun?: string;
  lastFullRun?: string;
}

export interface NightlyRecognitionSelection {
  tier: NightlyRecognitionTier;
  updatedAfter?: Date;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
export const DAILY_WINDOW_DAYS = 7;
export const WEEKLY_WINDOW_DAYS = 28;
const WEEKLY_CATCHUP_DAYS = 8;

const localYearMonth = (date: Date): string => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;

const parseValidDate = (iso?: string): Date | undefined => {
  if (!iso) {
    return undefined;
  }
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

/**
Picks which age tier a nightly recognition pass should cover based on local
server wall-clock time (matching CronJob.NightlyJobs):
- `full` (all ages): first run of each local calendar month (catches up if the 1st was missed).
  For existing installs that only stored `lastRun`, seeds `effectiveFullRun` from `lastRun`
  so upgrading mid-month does not trigger an immediate redundant full sweep.
- `weekly` (<= 28 days): Saturdays, or if >= 8 days have elapsed since the last weekly/full run.
- `daily` (<= 7 days): all other nights.
*/
export const selectNightlyRecognitionTier = (
  now: Date,
  state?: NightlyRecognitionState | null,
): NightlyRecognitionSelection => {
  const effectiveFullRun = parseValidDate(state?.lastFullRun ?? state?.lastRun);
  if (!effectiveFullRun || localYearMonth(effectiveFullRun) !== localYearMonth(now)) {
    return { tier: 'full' };
  }

  const effectiveWeeklyRun = parseValidDate(state?.lastWeeklyRun) ?? effectiveFullRun;
  const daysSinceWeekly = (now.getTime() - effectiveWeeklyRun.getTime()) / MS_PER_DAY;
  if (now.getDay() === 6 || daysSinceWeekly >= WEEKLY_CATCHUP_DAYS) {
    return { tier: 'weekly', updatedAfter: new Date(now.getTime() - WEEKLY_WINDOW_DAYS * MS_PER_DAY) };
  }

  return { tier: 'daily', updatedAfter: new Date(now.getTime() - DAILY_WINDOW_DAYS * MS_PER_DAY) };
};

export const nextNightlyRecognitionState = (
  state: NightlyRecognitionState | null | undefined,
  tier: NightlyRecognitionTier,
  runIso: string,
): NightlyRecognitionState => {
  const baseFull = state?.lastFullRun ?? state?.lastRun;
  const baseWeekly = state?.lastWeeklyRun ?? baseFull;

  if (tier === 'full') {
    return { lastRun: runIso, lastWeeklyRun: runIso, lastFullRun: runIso };
  }

  if (tier === 'weekly') {
    return {
      lastRun: runIso,
      lastWeeklyRun: runIso,
      ...(baseFull && { lastFullRun: baseFull }),
    };
  }

  return {
    lastRun: runIso,
    ...(baseWeekly && { lastWeeklyRun: baseWeekly }),
    ...(baseFull && { lastFullRun: baseFull }),
  };
};

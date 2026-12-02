import { describe, expect, it } from 'vitest';
import {
  DAILY_WINDOW_DAYS,
  WEEKLY_WINDOW_DAYS,
  nextNightlyRecognitionState,
  selectNightlyRecognitionTier,
} from 'src/utils/facial-recognition-schedule.js';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

describe('facial-recognition-schedule', () => {
  describe('selectNightlyRecognitionTier', () => {
    it('selects full when no prior state exists', () => {
      const now = new Date(2026, 11, 2, 0, 0, 0);
      expect(selectNightlyRecognitionTier(now, undefined)).toEqual({ tier: 'full' });
    });

    it('selects full on the first run of a new local calendar month', () => {
      const now = new Date(2027, 0, 1, 0, 0, 0);
      const state = {
        lastRun: new Date(2026, 11, 31, 0, 0, 0).toISOString(),
        lastWeeklyRun: new Date(2026, 11, 26, 0, 0, 0).toISOString(),
        lastFullRun: new Date(2026, 11, 1, 0, 0, 0).toISOString(),
      };
      expect(selectNightlyRecognitionTier(now, state)).toEqual({ tier: 'full' });
    });

    it('catches up full run if the 1st of the month was missed', () => {
      const now = new Date(2027, 0, 3, 0, 0, 0);
      const state = {
        lastRun: new Date(2026, 11, 30, 0, 0, 0).toISOString(),
        lastFullRun: new Date(2026, 11, 1, 0, 0, 0).toISOString(),
      };
      expect(selectNightlyRecognitionTier(now, state)).toEqual({ tier: 'full' });
    });

    it('seeds effectiveFullRun from legacy lastRun so mid-month upgrades run daily instead of full', () => {
      // Wednesday 2026-12-03, after a legacy run on 2026-12-02
      const now = new Date(2026, 11, 3, 0, 0, 0);
      const legacyState = { lastRun: new Date(2026, 11, 2, 0, 0, 0).toISOString() };
      const selection = selectNightlyRecognitionTier(now, legacyState);
      expect(selection.tier).toBe('daily');
      expect(selection.updatedAfter?.getTime()).toBe(now.getTime() - DAILY_WINDOW_DAYS * MS_PER_DAY);
    });

    it('selects weekly on Saturday within the same month', () => {
      // Saturday 2026-12-05
      const now = new Date(2026, 11, 5, 0, 0, 0);
      const state = {
        lastRun: new Date(2026, 11, 4, 0, 0, 0).toISOString(),
        lastWeeklyRun: new Date(2026, 11, 1, 0, 0, 0).toISOString(),
        lastFullRun: new Date(2026, 11, 1, 0, 0, 0).toISOString(),
      };
      const selection = selectNightlyRecognitionTier(now, state);
      expect(selection.tier).toBe('weekly');
      expect(selection.updatedAfter?.getTime()).toBe(now.getTime() - WEEKLY_WINDOW_DAYS * MS_PER_DAY);
    });

    it('catches up weekly run if Saturday was missed (>= 8 days since last weekly/full)', () => {
      // Sunday 2026-12-13, last weekly was Dec 4 (9 days ago)
      const now = new Date(2026, 11, 13, 0, 0, 0);
      const state = {
        lastRun: new Date(2026, 11, 11, 0, 0, 0).toISOString(),
        lastWeeklyRun: new Date(2026, 11, 4, 0, 0, 0).toISOString(),
        lastFullRun: new Date(2026, 11, 1, 0, 0, 0).toISOString(),
      };
      const selection = selectNightlyRecognitionTier(now, state);
      expect(selection.tier).toBe('weekly');
      expect(selection.updatedAfter?.getTime()).toBe(now.getTime() - WEEKLY_WINDOW_DAYS * MS_PER_DAY);
    });

    it('selects daily on non-Saturday nights with a recent weekly/full run', () => {
      // Tuesday 2026-12-08, last weekly was Saturday Dec 5 (3 days ago)
      const now = new Date(2026, 11, 8, 0, 0, 0);
      const state = {
        lastRun: new Date(2026, 11, 7, 0, 0, 0).toISOString(),
        lastWeeklyRun: new Date(2026, 11, 5, 0, 0, 0).toISOString(),
        lastFullRun: new Date(2026, 11, 1, 0, 0, 0).toISOString(),
      };
      const selection = selectNightlyRecognitionTier(now, state);
      expect(selection.tier).toBe('daily');
      expect(selection.updatedAfter?.getTime()).toBe(now.getTime() - DAILY_WINDOW_DAYS * MS_PER_DAY);
    });
  });

  describe('nextNightlyRecognitionState', () => {
    const t0 = '2026-12-01T00:00:00.000Z';
    const t1 = '2026-12-05T00:00:00.000Z';
    const t2 = '2026-12-06T00:00:00.000Z';

    it('updates all three timestamps on full', () => {
      expect(nextNightlyRecognitionState(undefined, 'full', t0)).toEqual({
        lastRun: t0,
        lastWeeklyRun: t0,
        lastFullRun: t0,
      });
    });

    it('updates lastRun and lastWeeklyRun while preserving lastFullRun on weekly', () => {
      expect(nextNightlyRecognitionState({ lastRun: t0, lastWeeklyRun: t0, lastFullRun: t0 }, 'weekly', t1)).toEqual({
        lastRun: t1,
        lastWeeklyRun: t1,
        lastFullRun: t0,
      });
    });

    it('updates only lastRun while preserving weekly and full timestamps on daily', () => {
      expect(nextNightlyRecognitionState({ lastRun: t1, lastWeeklyRun: t1, lastFullRun: t0 }, 'daily', t2)).toEqual({
        lastRun: t2,
        lastWeeklyRun: t1,
        lastFullRun: t0,
      });
    });
  });
});

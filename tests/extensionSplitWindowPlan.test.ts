/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b T-W, the split-window plan (plans/2026-10-25/D7-F1_3B-SPEC.md section 2 "Plan" and section 6).
 *
 * The season rows are SYNTHETIC: ten seasons 2017-2018 to 2026-2027, September 1 to August 31 (recon item 5 shape). The snapshot settings are the
 * committed simulator fixture's (config A, men, record range 2025-09-01 to 2026-08-31, fastest).
 *
 * Mutations this file must kill: an off-by-one season count (`index - n` for `index - (n - 1)`), and `from` taken from the current season's `startDate`.
 */
import { describe, expect, it } from 'vitest';
import { adaptSimulatorSnapshot } from '@omniswim/swimcloud/browser';
import { parseSeasonChoices } from '../apps/extension/src/shared/bridgeSchema';
import { fetchPathFor } from '../apps/extension/src/shared/fetchProtocol';
import type { SeasonList } from '../apps/extension/src/dashboard/rosterFlow';
import { pageRecordRange, planForSnapshot, planSplitWindow, plannedPaths, SEASONS_NOT_LOADED } from '../apps/extension/src/dashboard/splitWindowPlan';
import type { WindowSettings } from '../apps/extension/src/dashboard/splitWindowPlan';
import { buildSnapshot } from './helpers/simulatorFixtures';

/** `current` is the label of the current season; `years` the first year of each season, in any order. */
function seasonList(years: readonly number[], current: string): SeasonList {
  const parsed = parseSeasonChoices(years.map((y, i) => ({ seasonId: 19 + i, label: `${y}-${y + 1}`, startDate: `${y}-09-01`, endDate: `${y + 1}-08-31`, isCurrent: `${y}-${y + 1}` === current })));
  if (!parsed.ok) throw new Error(`fixture season list refused: ${parsed.reason}`);
  return parsed;
}
const TEN = Array.from({ length: 10 }, (_, i) => 2017 + i);
const CURRENT = '2026-2027';
const settings: WindowSettings = buildSnapshot('A').snapshot.settings;
const TEAMS = ['58', '48'];

const requestsOf = (plan: ReturnType<typeof planSplitWindow>) => {
  if (plan.kind !== 'requests') throw new Error(`expected requests, got ${plan.kind}`);
  return plan;
};

describe('T-W: the window is the current season and the n-1 before it', () => {
  it('n = 1, 2 and 3: from is the oldest start date, to is the current season end date', () => {
    const seasons = seasonList(TEN, CURRENT);
    const one = requestsOf(planSplitWindow({ seasons, n: 1, settings, teamIds: TEAMS }));
    const two = requestsOf(planSplitWindow({ seasons, n: 2, settings, teamIds: TEAMS }));
    const three = requestsOf(planSplitWindow({ seasons, n: 3, settings, teamIds: TEAMS }));
    expect([one.from, one.to]).toEqual(['2026-09-01', '2027-08-31']);
    expect([two.from, two.to]).toEqual(['2025-09-01', '2027-08-31']);
    expect([three.from, three.to]).toEqual(['2024-09-01', '2027-08-31']);
  });

  it('each request is a Y-course team window with the snapshot gender and time to use, one per team, with a literal path', () => {
    const plan = requestsOf(planSplitWindow({ seasons: seasonList(TEN, CURRENT), n: 2, settings, teamIds: TEAMS }));
    expect(plan.requests.map((r) => r.teamId)).toEqual(TEAMS);
    expect(plan.requests[0]?.target).toEqual({ kind: 'team-window', teamId: '58', gender: 'M', course: 'Y', from: '2025-09-01', to: '2027-08-31', timeToUse: 'fastest' });
    expect(fetchPathFor(plan.requests[0]!.target)).toBe('/api/teams/58/simulator/?start_date=2025-09-01&end_date=2027-08-31&eventgender=M&eventcourse=Y&divecourse=6&time_to_use=fastest');
    const avg = requestsOf(planSplitWindow({ seasons: seasonList(TEN, CURRENT), n: 1, settings: { ...settings, timeToUse: 'average', gender: 'F' }, teamIds: ['58'] }));
    expect(avg.requests[0]?.target).toMatchObject({ gender: 'F', timeToUse: 'average', course: 'Y' });
  });

  it('the seasons are sorted by start date, so an unsorted list gives the same window', () => {
    const shuffled = seasonList([2022, 2026, 2019, 2025, 2024, 2017, 2023, 2018, 2021, 2020], CURRENT);
    const plan = requestsOf(planSplitWindow({ seasons: shuffled, n: 3, settings, teamIds: TEAMS }));
    expect([plan.from, plan.to]).toEqual(['2024-09-01', '2027-08-31']);
  });

  it('a season list with exactly n seasons up to the current one plans; with n-1 it refuses (the off-by-one edge)', () => {
    const two = seasonList([2025, 2026], CURRENT); // 2025-2026 and 2026-2027
    expect(requestsOf(planSplitWindow({ seasons: two, n: 2, settings, teamIds: TEAMS })).from).toBe('2025-09-01');
    const refused = planSplitWindow({ seasons: two, n: 3, settings, teamIds: TEAMS });
    expect(refused.kind).toBe('refused');
    if (refused.kind === 'refused') expect(refused.reason).toContain('fewer than the 3 asked for');
    const one = seasonList([2026], CURRENT);
    expect(requestsOf(planSplitWindow({ seasons: one, n: 1, settings, teamIds: TEAMS })).from).toBe('2026-09-01');
    expect(planSplitWindow({ seasons: one, n: 2, settings, teamIds: TEAMS }).kind).toBe('refused');
  });

  it('a season that starts after the current one is not counted', () => {
    const later = seasonList([2025, 2026, 2027, 2028, 2029], '2025-2026'); // one season up to the current one
    expect(planSplitWindow({ seasons: later, n: 2, settings, teamIds: TEAMS }).kind).toBe('refused');
    const plan = requestsOf(planSplitWindow({ seasons: later, n: 1, settings: { ...settings, startSeason: '2000-09-01' }, teamIds: TEAMS }));
    expect([plan.from, plan.to]).toEqual(['2025-09-01', '2026-08-31']);
  });
});

describe('T-W: the equal-range skip', () => {
  it('a window equal to the page record range is same-as-page and makes no request', () => {
    // The fixture's record range is 2025-09-01 to 2026-08-31: with 2025-2026 current, n = 1 asks for the page's own dates.
    expect(planSplitWindow({ seasons: seasonList(TEN, '2025-2026'), n: 1, settings, teamIds: TEAMS })).toEqual({ kind: 'same-as-page' });
    expect(plannedPaths({ kind: 'same-as-page' }).size).toBe(0);
  });

  it('the same dates but another n are not the page range: they request', () => {
    expect(planSplitWindow({ seasons: seasonList(TEN, '2025-2026'), n: 2, settings, teamIds: TEAMS }).kind).toBe('requests');
  });

  it('reads the specific-dates range when the page uses it, and never skips on a range it cannot read', () => {
    const specific: WindowSettings = { ...settings, dateToUse: 'specific-dates', startDate: '2026-09-01', endDate: '2027-08-31', startSeason: null, endSeason: null };
    expect(planSplitWindow({ seasons: seasonList(TEN, CURRENT), n: 1, settings: specific, teamIds: TEAMS })).toEqual({ kind: 'same-as-page' });
    expect(pageRecordRange({ ...settings, dateToUse: 'weird' })).toBeNull();
    expect(planSplitWindow({ seasons: seasonList(TEN, '2025-2026'), n: 1, settings: { ...settings, dateToUse: 'weird' }, teamIds: TEAMS }).kind).toBe('requests');
  });

  it('pageRecordRange agrees with the adapter record range for the fixture settings', () => {
    for (const name of ['A', 'C'] as const) {
      const { snapshot } = buildSnapshot(name);
      const out = adaptSimulatorSnapshot(snapshot, { meetKey: 'w', snapshotId: 'w' });
      if (out.kind !== 'ready') throw new Error('did not adapt');
      expect(out.adapted.model.recordRange).toEqual({ kind: 'dates', ...pageRecordRange(snapshot.settings) });
    }
  });
});

describe('T-W: refusals', () => {
  const seasons = seasonList(TEN, CURRENT);
  it('no season list refuses with the reload message', () => {
    expect(planSplitWindow({ seasons: null, n: 2, settings, teamIds: TEAMS })).toEqual({ kind: 'refused', reason: SEASONS_NOT_LOADED });
    expect(SEASONS_NOT_LOADED).toBe('Season list not loaded; reload');
  });
  it('a time to use that is not fastest or average refuses', () => {
    for (const bad of ['slowest', '', 'Fastest']) {
      const out = planSplitWindow({ seasons, n: 2, settings: { ...settings, timeToUse: bad }, teamIds: TEAMS });
      expect(out.kind, bad).toBe('refused');
    }
    expect(planSplitWindow({ seasons, n: 2, settings: { ...settings, timeToUse: 'average' }, teamIds: TEAMS }).kind).toBe('requests');
  });
  it('a gender that is not M or F refuses', () => {
    for (const bad of ['X', '', 'Men']) expect(planSplitWindow({ seasons, n: 2, settings: { ...settings, gender: bad }, teamIds: TEAMS }).kind, bad).toBe('refused');
  });
  it('an n that is not 1, 2 or 3, no team, a repeated team, and a team id that is not a plain token refuse', () => {
    for (const n of [0, 4, 1.5, -1]) expect(planSplitWindow({ seasons, n, settings, teamIds: TEAMS }).kind, String(n)).toBe('refused');
    expect(planSplitWindow({ seasons, n: 2, settings, teamIds: [] }).kind).toBe('refused');
    expect(planSplitWindow({ seasons, n: 2, settings, teamIds: ['58', '58'] }).kind).toBe('refused');
    expect(planSplitWindow({ seasons, n: 2, settings, teamIds: ['58/../x'] }).kind).toBe('refused');
  });
});

describe('the paths the fetch and the live model share', () => {
  it('plannedPaths gives one path per team, and planForSnapshot reads the snapshot teams and settings', () => {
    const { snapshot } = buildSnapshot('A');
    const plan = planForSnapshot(snapshot, seasonList(TEN, CURRENT), 2);
    const paths = plannedPaths(plan);
    expect([...paths.keys()]).toEqual(snapshot.teams.map((t) => String(t.id)));
    for (const [teamId, path] of paths) expect(path).toBe(`/api/teams/${teamId}/simulator/?start_date=2025-09-01&end_date=2027-08-31&eventgender=M&eventcourse=Y&divecourse=6&time_to_use=fastest`);
    expect(plannedPaths({ kind: 'refused', reason: 'x' }).size).toBe(0);
  });
});

/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b: which split-window requests one click asks for (plans/2026-10-25/D7-F1_3B-SPEC.md section 2 "Plan"). Pure.
 *
 * One `team-window` request per team: course `Y`, the snapshot's gender and `timeToUse`, from the oldest `startDate` to the current season's
 * `endDate`, over the current season and the n-1 seasons before it. The fetch and the live model use the same function (`plannedPaths`), so a
 * cached window is found by the path the current snapshot and season list would build, never by "whatever is cached for team X".
 *
 * Nothing is guessed: no season list, too few seasons, a `timeToUse` that is not `fastest` or `average`, a gender that is not M or F, or a team
 * list with a gap each give `refused` with a reason. A window equal to the page's own record range gives `same-as-page` and no request.
 */
import { fetchPathFor, roundTripPath } from '../shared/fetchProtocol';
import type { SimGender, TeamWindowTarget } from '../shared/fetchProtocol';
import type { SimSnapshot } from '../shared/bridgeSchema';
import type { SeasonList } from './rosterFlow';

export interface PlannedWindowRequest {
  readonly teamId: string;
  readonly target: TeamWindowTarget;
}

export type SplitWindowPlan =
  | { readonly kind: 'requests'; readonly from: string; readonly to: string; readonly requests: readonly PlannedWindowRequest[] }
  | { readonly kind: 'same-as-page' }
  | { readonly kind: 'refused'; readonly reason: string };

/** The snapshot settings the plan reads. */
export type WindowSettings = Pick<SimSnapshot['settings'], 'gender' | 'timeToUse' | 'dateToUse' | 'startSeason' | 'endSeason' | 'startDate' | 'endDate'>;

export const SEASONS_NOT_LOADED = 'Season list not loaded; reload';

/**
 * The page's own record range, read as the adapter reads it (`adapt.ts`, `recordRange`): the season's dates, or the two specific dates.
 * `null` when the settings do not give two dates. The plan then never treats the window as the page's own.
 */
export function pageRecordRange(s: WindowSettings): { readonly from: string; readonly to: string } | null {
  const [from, to] = s.dateToUse === 'season' ? [s.startSeason, s.endSeason] : s.dateToUse === 'specific-dates' ? [s.startDate, s.endDate] : [null, null];
  return from === null || to === null ? null : { from, to };
}

export function planSplitWindow(input: {
  readonly seasons: SeasonList | null;
  readonly n: number;
  readonly settings: WindowSettings;
  readonly teamIds: readonly string[];
}): SplitWindowPlan {
  const { seasons, n, settings, teamIds } = input;
  const refused = (reason: string): SplitWindowPlan => ({ kind: 'refused', reason });
  if (seasons === null) return refused(SEASONS_NOT_LOADED);
  if (n !== 1 && n !== 2 && n !== 3) return refused(`The split window is 1, 2 or 3 seasons, not ${String(n)}.`);
  const gender = settings.gender;
  if (gender !== 'M' && gender !== 'F') return refused(`The simulator's gender is "${gender}", not M or F.`);
  const timeToUse = settings.timeToUse;
  if (timeToUse !== 'fastest' && timeToUse !== 'average') return refused(`The simulator's time to use is "${timeToUse}", not fastest or average.`);
  if (teamIds.length === 0) return refused('The simulator lists no team.');
  if (new Set(teamIds).size !== teamIds.length) return refused('The simulator lists a team twice.');

  // The current season and the n-1 before it, by start date. A season that starts after the current one is not counted.
  const sorted = [...seasons.seasons].sort((a, b) => (a.startDate < b.startDate ? -1 : a.startDate > b.startDate ? 1 : a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
  const index = sorted.findIndex((s) => s.label === seasons.current.label);
  if (index < 0) return refused(`The season list does not hold its own current season ${seasons.current.label}.`);
  if (index < n - 1) return refused(`SwimCloud's season list has ${index + 1} season${index === 0 ? '' : 's'} up to ${seasons.current.label}, fewer than the ${n} asked for.`);
  const oldest = sorted[index - (n - 1)]!;
  const from = oldest.startDate;
  const to = (sorted[index] ?? seasons.current).endDate;

  const range = pageRecordRange(settings);
  if (range !== null && range.from === from && range.to === to) return { kind: 'same-as-page' };

  const requests: PlannedWindowRequest[] = teamIds.map((teamId) => ({
    teamId,
    target: { kind: 'team-window', teamId, gender: gender as SimGender, course: 'Y', from, to, timeToUse },
  }));
  for (const r of requests) {
    if (roundTripPath(r.target) === null) return refused(`Team ${r.teamId} cannot be requested: its id or the window dates are not plain tokens.`);
  }
  return { kind: 'requests', from, to, requests };
}

/** The plan for a snapshot: its teams, gender and `timeToUse`. The one call the fetch and the live model share. */
export function planForSnapshot(snapshot: SimSnapshot, seasons: SeasonList | null, n: number): SplitWindowPlan {
  return planSplitWindow({ seasons, n, settings: snapshot.settings, teamIds: snapshot.teams.map((t) => String(t.id)) });
}

/** The path of every planned request, by team id. Empty for `same-as-page` and `refused`: no window is looked up then. */
export function plannedPaths(plan: SplitWindowPlan): ReadonlyMap<string, string> {
  return plan.kind === 'requests' ? new Map(plan.requests.map((r) => [r.teamId, fetchPathFor(r.target)])) : new Map();
}

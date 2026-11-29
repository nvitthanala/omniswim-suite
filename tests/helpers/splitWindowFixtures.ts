/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * SYNTHETIC builders for the F1.3b split-window tests (plans/2026-10-25/D7-F1_3B-SPEC.md, section 6).
 *
 * Two kinds of fixture, both invented:
 *  - `tinyMeet`: a one-team, four-swimmer 200 Medley Relay meet built by hand, so a test controls every id and time.
 *  - `fixtureWindowBody`: a window response for a team of `tests/fixtures/swimcloud/simulator/team-58.json`
 *    (config A, men). The swimmers and events are the fixture's. Every window row is INVENTED: its id is 9,000,000
 *    or more, a split is 40 hundredths slower than the page's, a leadoff 20 slower, and an individual record 100
 *    faster, so a merge that reads the wrong table shows up. None of it is SwimCloud data.
 */
import { adaptSimulatorSnapshot } from '@omniswim/swimcloud/browser';
import type { AdaptedSimulator, SplitWindowData, WindowGender } from '@omniswim/swimcloud/browser';
import { parseTeamWindowResponse } from '@omniswim/swimcloud/browser';
import { validateMeetModel } from '@omniswim/engine';
import type { Lineup, MeetModel, SourcingSettings } from '@omniswim/engine';
import { normalizeEventForCutline } from '@omniswim/engine/lib/cutlineEventNames';
import { buildSnapshot, fixture } from './simulatorFixtures';
import type { Obj, Row } from './simulatorFixtures';

export const FETCHED_AT = '2026-11-28T12:00:00.000Z';
export const UNSET: SourcingSettings = { includeConvertedSwims: false, lcmToScy: null, flyover: { state: 'unset' } };
export const flyoverOf = (hundredths: number): SourcingSettings => ({ includeConvertedSwims: false, lcmToScy: null, flyover: { state: 'set', hundredths } });

export const windowPath = (teamId = '1', gender: WindowGender = 'M', course = 'Y', from = '2024-09-01', to = '2026-08-31'): string =>
  `/api/teams/${teamId}/simulator/?start_date=${from}&end_date=${to}&eventgender=${gender}&eventcourse=${course}&divecourse=6&time_to_use=fastest`;

let rowSeq = 9_000_000;
/** One window row, all nine keys. `id` defaults to a fresh synthetic id. */
export function row(o: { id?: string | number; stroke: string; distance: number; time: string; fly: boolean | null; course?: string; gender?: string }): Obj {
  return {
    id: o.id ?? (rowSeq += 1),
    eventstroke: o.stroke,
    eventdistance: o.distance,
    eventcourse: o.course ?? 'Y',
    eventgender: o.gender ?? 'M',
    numlegs: 1,
    eventtime: o.time,
    pointvalue: null,
    flystart: o.fly,
  };
}

export const swimmerRow = (id: string, rows: { splits?: Obj[]; leadoffs?: Obj[]; ind?: Obj[] }): Obj => ({
  id,
  indrecords: rows.ind ?? [],
  relaysplits: rows.splits ?? [],
  relayleadoffs: rows.leadoffs ?? [],
});

export function parseOk(body: unknown, ctx: { teamId: string; gender?: WindowGender; path?: string }): SplitWindowData {
  const out = parseTeamWindowResponse(body, {
    teamId: ctx.teamId,
    gender: ctx.gender ?? 'M',
    path: ctx.path ?? windowPath(ctx.teamId, ctx.gender ?? 'M'),
    fetchedAt: FETCHED_AT,
  });
  if (!out.ok) throw new Error(`fixture window refused: ${out.reason}`);
  return out.data;
}

/* ------------------------------------------------------------------------------------------------ */
/* The tiny meet                                                                                     */
/* ------------------------------------------------------------------------------------------------ */

export const MEDLEY = normalizeEventForCutline('200 Medley Relay');
export const BACK100 = normalizeEventForCutline('100 Backstroke');
export const BACK50 = normalizeEventForCutline('50 Backstroke');
export const BREAST50 = normalizeEventForCutline('50 Breaststroke');
export const FLY50 = normalizeEventForCutline('50 Butterfly');
export const FREE50 = normalizeEventForCutline('50 Freestyle');

const origin = { kind: 'simulator' as const, snapshotId: 'tiny' };
const swim = (swimId: string, swimmerId: string, eventKey: string, hundredths: number, flags: Obj = {}) => ({
  swimId,
  swimmerId,
  eventKey,
  recordedCourse: 'SCY' as const,
  recordedTime: { text: (hundredths / 100).toFixed(2), hundredths },
  date: null,
  seasonId: null,
  flags,
  scy: { kind: 'recorded-scy' as const },
  origin,
});
const split = (n: number, swimmerId: string, legEventKey: string, hundredths: number) => ({
  splitId: `split:${n}`,
  swimmerId,
  relayEventKey: null,
  legPosition: null,
  start: 'flying' as const,
  legEventKey,
  split: { text: (hundredths / 100).toFixed(2), hundredths },
  course: 'SCY' as const,
  date: null,
  origin,
});

/**
 * Team '1', swimmers a (back), b (breast), c (fly), d (free), one 200 Medley Relay entry A.
 * Leg 1 (a) is a flat-start swim. Legs 2 to 4 rest on the page splits `split:11`, `split:12`, `split:13`.
 * c has two rankable fly swims, one typed-in fly swim and a leadoff, so a flyover estimate has something to choose from.
 */
export function tinyMeet(): { model: MeetModel; lineup: Lineup } {
  const model = validateMeetModel({
    payloadVersion: 1,
    meetKey: 'tiny',
    teams: [{ teamId: '1', division: { state: 'unknown', reason: 'unmapped_team' } }],
    swimmers: ['a', 'b', 'c', 'd'].map((id) => ({ swimmerId: id, teamId: '1', gender: 'Men', classYear: null, roster: 'member' })),
    events: [
      { eventKey: MEDLEY, gender: 'Men', kind: 'relay', distanceYards: 200, relayKind: 'medley' },
      ...[BACK50, BREAST50, FLY50, FREE50].map((eventKey) => ({ eventKey, gender: 'Men', kind: 'individual', distanceYards: 50, relayKind: null })),
    ],
    swims: [
      swim('ind:a1', 'a', BACK50, 2500),
      swim('ind:c1', 'c', FLY50, 2500),
      swim('ind:c2', 'c', FLY50, 2460),
      swim('ind:c3', 'c', FLY50, 2400, { userInputted: true }),
      swim('leadoff:c4', 'c', FLY50, 2410, { extractedSplit: true }),
    ],
    relaySplits: [split(10, 'a', BACK50, 2300), split(11, 'b', BREAST50, 2800), split(12, 'c', FLY50, 2400), split(13, 'd', FREE50, 2200)],
    recordRange: { kind: 'dates', from: '2025-09-01', to: '2026-08-31' },
    extendedWindow: false,
    observedScores: null,
  });
  const lineup: Lineup = {
    payloadVersion: 1,
    meetKey: 'tiny',
    entries: [
      {
        kind: 'relay',
        teamId: '1',
        eventKey: MEDLEY,
        gender: 'Men',
        letter: 'A',
        legs: [
          { swimmerId: 'a', basis: { kind: 'flat-start-swim', swimId: 'ind:a1' } },
          { swimmerId: 'b', basis: { kind: 'split', splitId: 'split:11' } },
          { swimmerId: 'c', basis: { kind: 'split', splitId: 'split:12' } },
          { swimmerId: 'd', basis: { kind: 'split', splitId: 'split:13' } },
        ],
      },
    ],
  };
  return { model, lineup };
}

export const TINY_SWIMMERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([['1', new Set(['a', 'b', 'c', 'd'])]]);

/* ------------------------------------------------------------------------------------------------ */
/* The fixture meet (config A, men, teams 58 and 48)                                                 */
/* ------------------------------------------------------------------------------------------------ */

export function adaptedConfigA(): { adapted: AdaptedSimulator; swimmerIdsByTeam: Map<string, Set<string>> } {
  const { snapshot } = buildSnapshot('A');
  const outcome = adaptSimulatorSnapshot(snapshot, { meetKey: 'fixture-A', snapshotId: 'fixture-A' });
  if (outcome.kind !== 'ready') throw new Error('config A did not adapt');
  const swimmerIdsByTeam = new Map<string, Set<string>>();
  for (const s of snapshot.swimmers ?? []) {
    const team = String(s.teamId);
    const set = swimmerIdsByTeam.get(team) ?? new Set<string>();
    set.add(String(s.id));
    swimmerIdsByTeam.set(team, set);
  }
  return { adapted: outcome.adapted, swimmerIdsByTeam };
}

const toRow = (r: Row, seconds: number, id: number): Obj => row({ id, stroke: r[0], distance: r[1], time: (Math.round(Number(r[3]) * 100 + seconds) / 100).toFixed(2), fly: r[5] });

/**
 * A window response for one team file of the fixture. Splits are 40 hundredths slower than the page's, leadoffs 20
 * slower, individual records 100 faster. `mutate` may change the swimmer list (a swap, a duplicate) before parsing.
 */
export function fixtureWindowBody(file = 'team-58.json'): { swimmers: Obj[]; relays: Obj[] } {
  const raw = fixture(file) as { swimmers: { sid: string; indrecords: Row[]; relaysplits: Row[]; relayleadoffs: Row[] }[] };
  // Ids count from 9,000,000 inside each call, so two calls build the same window.
  let id = 9_000_000;
  const next = (): number => (id += 1);
  return {
    swimmers: raw.swimmers.map((s) =>
      swimmerRow(s.sid, {
        ind: s.indrecords.map((r) => toRow(r, -100, next())),
        splits: s.relaysplits.map((r) => toRow(r, 40, next())),
        leadoffs: s.relayleadoffs.map((r) => toRow(r, 20, next())),
      }),
    ),
    relays: [],
  };
}

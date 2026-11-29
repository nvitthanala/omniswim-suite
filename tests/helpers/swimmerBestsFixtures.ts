/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * SYNTHETIC builders for the F1.2 long-course tests (plans/2026-10-25/D7-F1_2-SPEC.md, section 8).
 *
 * Every id, team, date and time here is invented. The row shape (45 keys) copies the spec's "Evidence"
 * section; no test reads `data/swimcloud-captures/**`. Expected converted values are never typed here:
 * a test derives them with `convertLcmToScy`.
 */
import { builtinLcmToScy, validateMeetModel } from '@omniswim/engine';
import type { Lineup, LcmToScyPreset, MeetModel, MeetSwim, SourcingSettings } from '@omniswim/engine';

export const FETCHED_AT = '2026-11-29T12:00:00.000Z';
export const bestsPath = (swimmerId: string): string => `/api/swimmers/${swimmerId}/profile_fastest_times/`;

export const LCM_PRESET: LcmToScyPreset = (() => {
  const p = builtinLcmToScy('lcm-scy-swimswam', 1);
  if (!p) throw new Error('lcm-scy-swimswam v1 missing');
  return p;
})();

export const SOURCING_ON: SourcingSettings = { includeConvertedSwims: true, lcmToScy: LCM_PRESET, flyover: { state: 'unset' } };
export const SOURCING_OFF: SourcingSettings = { includeConvertedSwims: false, lcmToScy: null, flyover: { state: 'unset' } };

export type Obj = Record<string, unknown>;

/** The 45 keys of a `profile_fastest_times` row, in SwimCloud's order. */
export const ROW_KEY_NAMES =
  'id eventgender eventdistance eventstroke eventcourse eventnumber eventage swimmerage dateofswim seedtime seedcourse eventtime eventround eventrun reactiontime flystart heat lane place pointsscored timecode exhibition legal flag recvalue pointvalue fina_points meet_name date_created date_updated name meet_id team_id swimmer_id season_id url numlegs relayname relay_id legposition orgcode video_stamp_id chart_stamp_id flags split'.split(' ');

let rowSeq = 7_000_000;
export interface RowOptions {
  readonly id?: string | number;
  readonly stroke?: string;
  readonly distance?: number;
  readonly course?: string;
  readonly time?: string | number;
  readonly date?: string;
  readonly gender?: string;
  readonly swimmerId?: string | number;
  readonly teamId?: number | null;
  readonly exhibition?: boolean;
  readonly relayId?: number | null;
  /** `legal`: defaults to `true`. */
  readonly legal?: unknown;
  /** `timecode`: defaults to `null`. */
  readonly timecode?: unknown;
}

/** One SYNTHETIC row with all 45 keys. Defaults: a long-course 100 Freestyle by swimmer 1000001, a man, inside the window. */
export function bestsRow(o: RowOptions = {}): Obj {
  const row: Obj = {};
  for (const k of ROW_KEY_NAMES) row[k] = null;
  Object.assign(row, {
    id: o.id ?? (rowSeq += 1),
    eventgender: o.gender ?? 'M',
    eventdistance: o.distance ?? 100,
    eventstroke: o.stroke ?? '1',
    eventcourse: o.course ?? 'L',
    dateofswim: o.date === undefined ? '2026-03-15' : o.date,
    eventtime: o.time ?? '55.00',
    exhibition: o.exhibition ?? false,
    team_id: o.teamId === undefined ? 58 : o.teamId,
    swimmer_id: o.swimmerId ?? 1000001,
    relay_id: o.relayId ?? null,
    legal: 'legal' in o ? o.legal : true,
    timecode: 'timecode' in o ? o.timecode : null,
    legposition: 1,
    flystart: false,
    flags: {},
    split: {},
    name: 'SYNTHETIC',
  });
  return row;
}
export const bestsBody = (rows: readonly Obj[]): string => JSON.stringify(rows);

/* ------------------------------------------------------------------------------------------------ */
/* The meet: two teams, men's and women's 100 and 500 Freestyle, a page swim for swimmer 1000001      */
/* ------------------------------------------------------------------------------------------------ */

export const SWIMMER_A = '1000001'; // team 58, Men
export const SWIMMER_B = '1000002'; // team 58, Men
export const SWIMMER_W = '1000003'; // team 58, Women
export const SWIMMER_C = '1000004'; // team 59, Men

const origin = { kind: 'simulator' as const, snapshotId: 'synthetic-lcm' };

export function pageSwim(swimId: string, swimmerId: string, eventKey: string, hundredths: number): MeetSwim {
  return {
    swimId,
    swimmerId,
    eventKey,
    recordedCourse: 'SCY',
    recordedTime: { text: (hundredths / 100).toFixed(2), hundredths },
    date: null,
    seasonId: null,
    flags: {},
    scy: { kind: 'recorded-scy' },
    origin,
  };
}

export function lcmMeet(over: { recordRange?: MeetModel['recordRange']; division?: 'known' | 'unknown' } = {}): { model: MeetModel; lineup: Lineup } {
  const division = over.division === 'unknown' ? ({ state: 'unknown', reason: 'unmapped_team' } as const) : ({ state: 'known', division: 'D2', season: '2026-2027' } as const);
  const model = validateMeetModel({
    payloadVersion: 1,
    meetKey: 'synthetic-lcm',
    teams: [
      { teamId: '58', division },
      { teamId: '59', division },
    ],
    swimmers: [
      { swimmerId: SWIMMER_A, teamId: '58', gender: 'Men', classYear: null, roster: 'member' },
      { swimmerId: SWIMMER_B, teamId: '58', gender: 'Men', classYear: null, roster: 'member' },
      { swimmerId: SWIMMER_W, teamId: '58', gender: 'Women', classYear: null, roster: 'member' },
      { swimmerId: SWIMMER_C, teamId: '59', gender: 'Men', classYear: null, roster: 'member' },
    ],
    events: ['Men', 'Women'].flatMap((gender) => [
      { eventKey: '100 Freestyle', gender, kind: 'individual', distanceYards: 100, relayKind: null },
      { eventKey: '500 Freestyle', gender, kind: 'individual', distanceYards: 500, relayKind: null },
    ]),
    swims: [pageSwim('ind:1', SWIMMER_A, '100 Freestyle', 5000)],
    relaySplits: [],
    recordRange: over.recordRange ?? { kind: 'dates', from: '2025-09-01', to: '2026-08-31' },
    extendedWindow: false,
    observedScores: null,
  });
  const lineup: Lineup = { payloadVersion: 1, meetKey: 'synthetic-lcm', entries: [] };
  return { model, lineup };
}

export const SNAPSHOT_SWIMMERS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['58', new Set([SWIMMER_A, SWIMMER_B, SWIMMER_W])],
  ['59', new Set([SWIMMER_C])],
]);

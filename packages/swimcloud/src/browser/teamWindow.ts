/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b, the split-window parse (plans/2026-10-25/D7-F1_3B-SPEC.md section 2 "Parse", amendment 9;
 * D7-DATA-SOURCING.md section 5).
 *
 * `parseTeamWindowResponse` reads one `GET /api/teams/{id}/simulator/?start_date=..&end_date=..` response for a
 * window other than the page's own. It reads `relaysplits` and `relayleadoffs` and nothing else: the
 * `indrecords` and `relays` of the response never reach the model (an individual time from another window
 * must not replace the page's own, D7 section 5). The output is ready-made `RelaySplit` and `MeetSwim` values,
 * so the merge (`splitMerge.ts`) only places them.
 *
 * Ids. A window split is `sw:{rowId}` and a window leadoff is `swl:{rowId}`: the two row tables count their ids
 * separately, so the prefixes differ. The page's own rows are `split:{rowId}` and `leadoff:{rowId}` (`adapt.ts`).
 *
 * The row checks copy `apps/extension/src/bridge/install.ts:43-52` (`ROW`: the nine keys every swimmer row
 * carries; `undefined` is absent, `null` is a value). This file does not import the bridge. It refuses the
 * whole team, and returns a reason, on any of:
 *  - a response that is not `{swimmers: [], relays: []}`, a swimmer with no `relaysplits`, `relayleadoffs` or
 *    `indrecords` array, or two swimmers with one id;
 *  - a row that lacks one of the nine keys, has no usable id, or has a time that is not whole hundredths;
 *  - a duplicate row id within one table (splits against splits, leadoffs against leadoffs);
 *  - an `eventcourse` that is not `Y`, or a path that does not ask for course `Y` and the context's gender;
 *  - an `eventgender` that is neither the context's gender nor `X` (the adapter accepts `X` the same way);
 *  - a relay event, or a dive, on a split or leadoff row.
 * Anything else that throws is a bug and is not caught.
 *
 * Browser-safe: it imports the engine and its own folder, and reads no clock or global.
 */
import { formatHundredths } from '@omniswim/engine';
import type { Hundredths, IsoDate, IsoTime, MeetSwim, RelaySplit, SwimmerId, TeamId, TimeValue } from '@omniswim/engine';
import { readDistance, simulatorEvent } from './events';
import type { SimulatorEventShape } from './events';
import { AdapterError } from './simulatorTypes';
import { parseSwimCloudHundredths } from './times';

export type WindowGender = 'M' | 'F';

export interface TeamWindowContext {
  readonly teamId: TeamId;
  /** The gender the request asked for. */
  readonly gender: WindowGender;
  /** The path and query the response answered, as `fetchPathFor` built it. */
  readonly path: string;
  readonly fetchedAt: IsoTime;
}

/** One team's window, parsed. Plain data: nothing here is a Map or a Set, so it survives a JSON round trip. */
export interface SplitWindowData {
  readonly teamId: TeamId;
  readonly gender: WindowGender;
  readonly path: string;
  readonly fetchedAt: IsoTime;
  /** The window's dates, read from `path`. */
  readonly from: IsoDate;
  readonly to: IsoDate;
  /** The ids of the swimmers the response lists, sorted. The merge compares this set with the snapshot's. */
  readonly swimmerIds: readonly SwimmerId[];
  /** Flying and flat relay splits, ids `sw:{rowId}`. A row with no `flystart` value has `start: 'unknown'`. */
  readonly splits: readonly RelaySplit[];
  /** Leadoff rows as swims flagged `extractedSplit`, ids `swl:{rowId}`. */
  readonly leadoffs: readonly MeetSwim[];
  /**
   * The individual events the rows name, once each, in first-seen order. A window can reach an event the page never listed;
   * the merge adds it to the model, as the adapter does for every event a row names (`adapt.ts`, `noteEvent`).
   */
  readonly events: readonly SimulatorEventShape[];
}

export type TeamWindowParse = { readonly ok: true; readonly data: SplitWindowData } | { readonly ok: false; readonly reason: string };

/** The nine keys of a swimmer row. Copied from `apps/extension/src/bridge/install.ts:46` (`ROW`). */
const ROW_KEYS = 'id eventstroke eventdistance eventcourse eventgender numlegs eventtime pointvalue flystart'.split(' ');

/**
 * The path `fetchPathFor` builds for a team window: derived from `apps/extension/src/shared/fetchProtocol.ts:84`, tightened
 * (dates must be `d{4}-d{2}-d{2}`, gender `[MF]` and course one capital letter, where the app regex accepts any `[^&]*`).
 * Not imported: the app is not a dependency of this package.
 */
const WINDOW_PATH = /^\/api\/teams\/(\d+)\/simulator\/\?start_date=(\d{4}-\d{2}-\d{2})&end_date=(\d{4}-\d{2}-\d{2})&eventgender=([MF])&eventcourse=([A-Z])&divecourse=6&time_to_use=(fastest|average)$/;

const isRealDate = (v: string): boolean => {
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};
const timeValue = (h: Hundredths): TimeValue => ({ text: formatHundredths(h), hundredths: h });

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

class Refusal extends Error {}
const refuse = (reason: string): never => {
  throw new Refusal(reason);
};

export function parseTeamWindowResponse(body: unknown, ctx: TeamWindowContext): TeamWindowParse {
  try {
    return { ok: true, data: parse(body, ctx) };
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, reason: e.message };
    if (e instanceof AdapterError) return { ok: false, reason: e.message };
    throw e;
  }
}

function parse(body: unknown, ctx: TeamWindowContext): SplitWindowData {
  const m = WINDOW_PATH.exec(ctx.path);
  if (!m) return refuse(`the path "${ctx.path}" is not a team-window path`);
  const [, pathTeam, from, to, pathGender, pathCourse] = m as unknown as [string, string, string, string, string, string];
  if (pathTeam !== ctx.teamId) return refuse(`the path is for team ${pathTeam}, the context for team ${ctx.teamId}`);
  if (pathGender !== ctx.gender) return refuse(`the path asks for gender ${pathGender}, the context for ${ctx.gender}`);
  if (pathCourse !== 'Y') return refuse(`the path asks for course ${pathCourse}, not Y`);
  if (!isRealDate(from) || !isRealDate(to) || from > to) return refuse(`the window ${from} to ${to} is not two ordered dates`);

  if (!isObj(body) || !Array.isArray(body.swimmers) || !Array.isArray(body.relays)) return refuse('the body is not {swimmers: [], relays: []}');

  const origin = { kind: 'history-fetch' as const, fetchedAt: ctx.fetchedAt, url: ctx.path };
  const swimmerIds: SwimmerId[] = [];
  const seenSwimmers = new Set<SwimmerId>();
  const splits: RelaySplit[] = [];
  const leadoffs: MeetSwim[] = [];
  const splitRowIds = new Set<string>();
  const leadoffRowIds = new Set<string>();
  const events = new Map<string, SimulatorEventShape>();

  /** The row checks shared by both tables. Returns the event key and the time. */
  const readRow = (raw: unknown, path: string, table: string): { row: Obj; id: string; eventKey: string; hundredths: Hundredths } => {
    if (!isObj(raw)) return refuse(`${path} is not an object`);
    for (const k of ROW_KEYS) if (raw[k] === undefined) return refuse(`${path}.${k} is missing`);
    const rawId = raw.id;
    if (!(typeof rawId === 'string' && rawId !== '') && !(typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId >= 0)) return refuse(`${path}.id is not a non-empty string or a whole number of 0 or more`);
    const id = String(rawId);
    if (raw.eventcourse !== 'Y') return refuse(`${path}.eventcourse is "${String(raw.eventcourse)}", not Y`);
    if (raw.eventgender !== ctx.gender && raw.eventgender !== 'X') return refuse(`${path}.eventgender is "${String(raw.eventgender)}", the window asked for ${ctx.gender}`);
    const stroke = raw.eventstroke;
    const distance = raw.eventdistance;
    const time = raw.eventtime;
    if (typeof stroke !== 'string') return refuse(`${path}.eventstroke is not a string`);
    if (typeof distance !== 'string' && typeof distance !== 'number') return refuse(`${path}.eventdistance is not a string or number`);
    if (typeof time !== 'string' && typeof time !== 'number') return refuse(`${path}.eventtime is not a string or number`);
    const shape = simulatorEvent(stroke, readDistance(distance, `${path}.eventdistance`), path);
    if (shape.kind === 'relay') return refuse(`${path} is a ${table} row for the relay "${shape.eventKey}"`);
    if (shape.kind === 'diving') return refuse(`${path} is a ${table} row for the dive "${shape.eventKey}"`);
    const hundredths = parseSwimCloudHundredths(time, `${path}.eventtime`);
    if (!events.has(shape.eventKey)) events.set(shape.eventKey, shape);
    return { row: raw, id, eventKey: shape.eventKey, hundredths };
  };

  body.swimmers.forEach((s: unknown, i: number) => {
    const sp = `swimmers[${i}]`;
    if (!isObj(s)) return refuse(`${sp} is not an object`);
    if (s.id === undefined || s.id === null || (typeof s.id !== 'string' && typeof s.id !== 'number') || s.id === '') return refuse(`${sp}.id is missing`);
    const swimmerId = String(s.id);
    if (seenSwimmers.has(swimmerId)) return refuse(`${sp}.id: swimmer ${swimmerId} appears twice`);
    seenSwimmers.add(swimmerId);
    swimmerIds.push(swimmerId);
    // `indrecords` is not read (an individual time from this window never replaces the page's), but a swimmer without it is not a simulator swimmer.
    for (const k of ['indrecords', 'relaysplits', 'relayleadoffs']) if (!Array.isArray(s[k])) return refuse(`${sp}.${k} is missing`);

    (s.relaysplits as unknown[]).forEach((raw, j) => {
      const rp = `${sp}.relaysplits[${j}]`;
      const { row, id, eventKey, hundredths } = readRow(raw, rp, 'split');
      if (splitRowIds.has(id)) return refuse(`${rp}.id: split row ${id} appears twice`);
      splitRowIds.add(id);
      splits.push({
        splitId: `sw:${id}`,
        swimmerId,
        relayEventKey: null,
        legPosition: null,
        start: row.flystart === true ? 'flying' : row.flystart === false ? 'flat' : 'unknown',
        legEventKey: eventKey,
        split: timeValue(hundredths),
        course: 'SCY',
        date: null,
        origin,
      });
    });

    (s.relayleadoffs as unknown[]).forEach((raw, j) => {
      const rp = `${sp}.relayleadoffs[${j}]`;
      const { id, eventKey, hundredths } = readRow(raw, rp, 'leadoff');
      if (leadoffRowIds.has(id)) return refuse(`${rp}.id: leadoff row ${id} appears twice`);
      leadoffRowIds.add(id);
      leadoffs.push({
        swimId: `swl:${id}`,
        swimmerId,
        eventKey,
        recordedCourse: 'SCY',
        recordedTime: timeValue(hundredths),
        date: null,
        seasonId: null,
        flags: { extractedSplit: true },
        scy: { kind: 'recorded-scy' },
        origin,
      });
    });
  });

  return { teamId: ctx.teamId, gender: ctx.gender, path: ctx.path, fetchedAt: ctx.fetchedAt, from, to, swimmerIds: swimmerIds.slice().sort(), splits, leadoffs, events: [...events.values()] };
}

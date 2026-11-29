/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.2, the per-swimmer long-course parse (plans/2026-10-25/D7-F1_2-SPEC.md sections 2 and 3).
 *
 * `parseSwimmerBests` reads one `GET /api/swimmers/{id}/profile_fastest_times/` response: a bare JSON array of
 * rows, one per event and course, each the swimmer's fastest swim of that event. It keeps the long-course (`L`)
 * rows and counts the rows it leaves out. It never converts and never applies the meet's date window: the merge
 * (`lcmMerge.ts`) does both, so a cached parse stays valid when the window changes.
 *
 * Keys read (the response carries 45; the profile of the 173 local captures is in the spec's "Evidence"): `id`,
 * `swimmer_id`, `eventgender`, `eventdistance`, `eventstroke`, `eventcourse`, `dateofswim`, `eventtime`,
 * `exhibition`, `team_id`, `relay_id`, `legal`, `timecode`. `undefined` is an absent key, `null` is a value.
 *
 * A row is sorted in this order:
 *  1. stroke `H` is a dive: counted in `dropped.dive`;
 *  2. `relay_id` is not null: a relay leadoff, counted in `dropped.relay`;
 *  3. course `Y` is yards (`dropped.yards`) and `S` is short-course metres (`dropped.scm`): neither is merged;
 *  4. course `L` is read in full, then kept unless `legal` is not `true` (`dropped.notLegal`) or `timecode` is not null
 *     (`dropped.timecode`).
 * A dive is not checked past the keys, the id, the swimmer and the gender: a dive score is not a time. Every other row, kept or
 * dropped, must have a known stroke, a whole distance and a time in whole hundredths.
 *
 * It refuses the whole swimmer, and returns a reason, on any of:
 *  - a body that is not JSON, or JSON that is not an array;
 *  - a row that is not an object or lacks a key, or an id that is not a non-empty string or a whole number;
 *  - a row id that appears twice;
 *  - a `swimmer_id` that is not the requested one;
 *  - an `eventgender` that is neither the requested gender nor `X`;
 *  - a non-dive, non-relay row whose course is not `Y`, `S` or `L`;
 *  - two such rows with one stroke, distance and course (the window rule needs one best per event);
 *  - a non-dive row with an unknown stroke code, a distance that is not a whole number, or a time that is not whole hundredths;
 *  - an `L` row that is a relay event, whose `dateofswim` is not a real `YYYY-MM-DD` date, whose `exhibition` is not a
 *    boolean, or whose `team_id` is not a whole number, a string or null.
 * Anything else that throws is a bug and is not caught.
 *
 * Browser-safe: it imports the engine and its own folder, and reads no clock or global.
 */
import { formatHundredths } from '@omniswim/engine';
import type { EventKey, Hundredths, IsoDate, IsoTime, SwimmerId, TeamId, TimeValue } from '@omniswim/engine';
import { readDistance, simulatorEvent } from './events';
import type { SimulatorEventShape } from './events';
import { AdapterError } from './simulatorTypes';
import { parseSwimCloudHundredths } from './times';

export interface SwimmerBestsContext {
  readonly swimmerId: SwimmerId;
  /** The gender the request is for. The response must hold this gender or `X` only. */
  readonly gender: 'M' | 'F';
  /** The path the response answered, as `fetchPathFor` built it. */
  readonly path: string;
  readonly fetchedAt: IsoTime;
}

/** One long-course best, as SwimCloud lists it. The time and event are the swim's own (a 400 Freestyle, not a 500). */
export interface LcmBest {
  /** The row's `id`, as text. The merge prefixes it: `lcm:{rowId}`. */
  readonly rowId: string;
  /** The event as swum, from the row's stroke and distance. The 400, 800 and 1500 Freestyle keep their own names here. */
  readonly recordedEventKey: EventKey;
  readonly time: TimeValue;
  readonly date: IsoDate;
  /** The row's `team_id`. `null`: the row names no team. It may be another school than the swimmer's current one. */
  readonly teamId: TeamId | null;
  readonly exhibition: boolean;
}

/** One swimmer's parsed response. Plain data: nothing here is a Map or a Set, so it survives a JSON round trip. */
export interface SwimmerBestsData {
  readonly swimmerId: SwimmerId;
  readonly path: string;
  readonly fetchedAt: IsoTime;
  /** Every dated long-course row, in the order the response lists them. */
  readonly lcm: readonly LcmBest[];
  /** Rows left out, by reason. Every row of the response is in `lcm` or in exactly one of these. */
  readonly dropped: {
    readonly relay: number;
    readonly dive: number;
    readonly yards: number;
    readonly scm: number;
    /** Long-course rows whose `legal` is not `true`. Never used. */
    readonly notLegal: number;
    /** Long-course rows with a non-null `timecode`. Nothing says what one means, so such a swim is never used. */
    readonly timecode: number;
  };
}

export type SwimmerBestsParse = { readonly ok: true; readonly data: SwimmerBestsData } | { readonly ok: false; readonly reason: string };

/** The keys every row carries, among the 45. Absent (`undefined`) is a refusal; `null` is a value. */
const ROW_KEYS = 'id swimmer_id eventgender eventdistance eventstroke eventcourse dateofswim eventtime exhibition team_id relay_id legal timecode'.split(' ');

const PATH = /^\/api\/swimmers\/(\d+)\/profile_fastest_times\/$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar date. `new Date('2025-13-01T00:00:00Z')` is an invalid date and `toISOString` throws on it, so the time is checked first. */
const isRealDate = (v: string): boolean => {
  if (!ISO_DATE.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

class Refusal extends Error {}
const refuse = (reason: string): never => {
  throw new Refusal(reason);
};

export function parseSwimmerBests(body: string, ctx: SwimmerBestsContext): SwimmerBestsParse {
  try {
    return { ok: true, data: parse(body, ctx) };
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, reason: e.message };
    if (e instanceof AdapterError) return { ok: false, reason: e.message };
    throw e;
  }
}

/**
 * The event and time of a row that is not a dive. Every such row is read, kept or not: an unknown stroke code, a distance that is
 * not a whole number or a time that is not whole hundredths refuses the swimmer, so no row is dropped for a reason nobody read.
 */
function readEventAndTime(raw: Obj, p: string): { shape: SimulatorEventShape; hundredths: Hundredths } {
  const stroke = raw.eventstroke;
  if (typeof stroke !== 'string') return refuse(`${p}.eventstroke is not a string`);
  const distance = raw.eventdistance;
  if (typeof distance !== 'string' && typeof distance !== 'number') return refuse(`${p}.eventdistance is not a string or number`);
  const time = raw.eventtime;
  if (typeof time !== 'string' && typeof time !== 'number') return refuse(`${p}.eventtime is not a string or number`);
  const shape = simulatorEvent(stroke, readDistance(distance, `${p}.eventdistance`), p);
  return { shape, hundredths: parseSwimCloudHundredths(time, `${p}.eventtime`) };
}

/** An `L` row as an `LcmBest`. Every field the merge uses is checked here. */
function readLcmRow(raw: Obj, p: string, rowId: string, shape: SimulatorEventShape, hundredths: Hundredths): LcmBest {
  if (shape.kind !== 'individual') return refuse(`${p} is a ${shape.kind} event ("${shape.eventKey}") on an individual row`);
  const date = raw.dateofswim;
  if (typeof date !== 'string' || !isRealDate(date)) return refuse(`${p}.dateofswim is not a real YYYY-MM-DD date`);
  if (typeof raw.exhibition !== 'boolean') return refuse(`${p}.exhibition is not true or false`);
  const team = raw.team_id;
  let teamId: TeamId | null;
  if (team === null) teamId = null;
  else if ((typeof team === 'number' && Number.isSafeInteger(team) && team >= 0) || (typeof team === 'string' && team !== '')) teamId = String(team);
  else return refuse(`${p}.team_id is not a whole number, a non-empty string or null`);
  return { rowId, recordedEventKey: shape.eventKey, time: { text: formatHundredths(hundredths), hundredths }, date, teamId, exhibition: raw.exhibition };
}

function parse(body: string, ctx: SwimmerBestsContext): SwimmerBestsData {
  if (ctx.gender !== 'M' && ctx.gender !== 'F') return refuse(`the context gender "${String(ctx.gender)}" is not M or F`);
  const m = PATH.exec(ctx.path);
  if (!m) return refuse(`the path "${ctx.path}" is not a swimmer-bests path`);
  if (m[1] !== ctx.swimmerId) return refuse(`the path is for swimmer ${m[1]}, the context for swimmer ${ctx.swimmerId}`);

  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return refuse('the body is not JSON');
  }
  if (!Array.isArray(json)) return refuse('the body is not a JSON array');

  const lcm: LcmBest[] = [];
  const dropped = { relay: 0, dive: 0, yards: 0, scm: 0, notLegal: 0, timecode: 0 };
  const seenIds = new Set<string>();
  const seenKeys = new Set<string>();

  json.forEach((raw: unknown, i: number) => {
    const p = `rows[${i}]`;
    if (!isObj(raw)) return refuse(`${p} is not an object`);
    for (const k of ROW_KEYS) if (raw[k] === undefined) return refuse(`${p}.${k} is missing`);

    const rawId = raw.id;
    if (!(typeof rawId === 'string' && rawId !== '') && !(typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId >= 0)) {
      return refuse(`${p}.id is not a non-empty string or a whole number of 0 or more`);
    }
    const rowId = String(rawId);
    if (seenIds.has(rowId)) return refuse(`${p}.id: row ${rowId} appears twice`);
    seenIds.add(rowId);

    if (String(raw.swimmer_id) !== ctx.swimmerId) return refuse(`${p}.swimmer_id is "${String(raw.swimmer_id)}", the request was for ${ctx.swimmerId}`);
    if (raw.eventgender !== ctx.gender && raw.eventgender !== 'X') return refuse(`${p}.eventgender is "${String(raw.eventgender)}", the request was for ${ctx.gender}`);

    const stroke = raw.eventstroke;
    if (stroke === 'H') {
      dropped.dive += 1;
      return;
    }
    const { shape, hundredths } = readEventAndTime(raw, p);
    if (raw.relay_id !== null) {
      dropped.relay += 1;
      return;
    }

    const course = raw.eventcourse;
    if (course !== 'Y' && course !== 'S' && course !== 'L') return refuse(`${p}.eventcourse is "${String(course)}", not Y, S or L`);
    const key = `${shape.eventKey}|${course}`;
    if (seenKeys.has(key)) return refuse(`${p}: two rows for stroke, distance and course "${key}"`);
    seenKeys.add(key);
    if (course === 'Y') {
      dropped.yards += 1;
      return;
    }
    if (course === 'S') {
      dropped.scm += 1;
      return;
    }

    const best = readLcmRow(raw, p, rowId, shape, hundredths);
    // A long-course row is checked in full first, so a bad row refuses the swimmer even when it would be dropped.
    if (raw.legal !== true) dropped.notLegal += 1;
    else if (raw.timecode !== null) dropped.timecode += 1;
    else lcm.push(best);
  });

  return { swimmerId: ctx.swimmerId, path: ctx.path, fetchedAt: ctx.fetchedAt, lcm, dropped };
}

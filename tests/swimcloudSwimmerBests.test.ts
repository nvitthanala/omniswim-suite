/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.2 T-L1 and the parse side of T-L4 (plans/2026-10-25/D7-F1_2-SPEC.md sections 2 and 8): `parseSwimmerBests`.
 * Every row is SYNTHETIC (`tests/helpers/swimmerBestsFixtures.ts`). Nothing reads the local captures.
 *
 * Mutations these tests kill (each run by hand, see the report): dives kept; Y rows kept; SCM rows kept; relay rows kept;
 * the date not checked; a duplicate key accepted; a duplicate id accepted; the swimmer or gender not checked; a missing
 * key defaulted; a time rounded instead of refused.
 */
import { describe, expect, it } from 'vitest';
import { parseSwimmerBests } from '@omniswim/swimcloud/browser';
import type { SwimmerBestsData } from '@omniswim/swimcloud/browser';
import { bestsBody, bestsPath, bestsRow, FETCHED_AT, ROW_KEY_NAMES, SWIMMER_A } from './helpers/swimmerBestsFixtures';
import type { Obj } from './helpers/swimmerBestsFixtures';

const ctx = (over: { gender?: 'M' | 'F'; swimmerId?: string; path?: string } = {}) => ({
  swimmerId: over.swimmerId ?? SWIMMER_A,
  gender: over.gender ?? 'M',
  path: over.path ?? bestsPath(over.swimmerId ?? SWIMMER_A),
  fetchedAt: FETCHED_AT,
});
const ok = (rows: Obj[], c = ctx()): SwimmerBestsData => {
  const out = parseSwimmerBests(bestsBody(rows), c);
  if (!out.ok) throw new Error(`refused: ${out.reason}`);
  return out.data;
};
const reasonOf = (body: string, c = ctx()): string => {
  const out = parseSwimmerBests(body, c);
  if (out.ok) throw new Error('expected a refusal');
  return out.reason;
};
const bad = (rows: Obj[], c = ctx()): string => reasonOf(bestsBody(rows), c);

describe('T-L1: what the parse keeps and what it counts', () => {
  it('the SYNTHETIC row has the 45 keys the spec records', () => {
    expect(ROW_KEY_NAMES).toHaveLength(45);
    expect(new Set(ROW_KEY_NAMES).size).toBe(45);
    expect(Object.keys(bestsRow())).toHaveLength(45);
  });

  it('keeps an L row and nothing else, with the event as swum, the time, the date, the team and the exhibition flag', () => {
    const data = ok([bestsRow({ id: 11, stroke: '1', distance: 400, time: '240.00', date: '2026-01-10', teamId: 900009, exhibition: true })]);
    expect(data.swimmerId).toBe(SWIMMER_A);
    expect(data.path).toBe(bestsPath(SWIMMER_A));
    expect(data.fetchedAt).toBe(FETCHED_AT);
    expect(data.lcm).toStrictEqual([
      { rowId: '11', recordedEventKey: '400 Freestyle', time: { text: '4:00.00', hundredths: 24000 }, date: '2026-01-10', teamId: '900009', exhibition: true },
    ]);
    expect(data.dropped).toStrictEqual({ relay: 0, dive: 0, yards: 0, scm: 0, notLegal: 0, timecode: 0 });
  });

  it('counts each drop and keeps only L: a dive, a relay leadoff, a yards row and an SCM row', () => {
    const data = ok([
      bestsRow({ id: 1, stroke: 'H', distance: 1, course: '6', time: '250.10' }),
      bestsRow({ id: 2, stroke: 'H', distance: 3, course: 'B', time: '300.55' }),
      bestsRow({ id: 3, stroke: 'H', distance: 3, course: '', time: '310.00' }),
      bestsRow({ id: 4, stroke: 'H', distance: 1, course: 'Y', time: '200.00', relayId: 5 }), // a dive wins over a relay id
      bestsRow({ id: 5, stroke: '1', distance: 50, course: 'L', time: '25.00', relayId: 77 }),
      bestsRow({ id: 6, stroke: '1', distance: 100, course: 'Y', time: '49.00' }),
      bestsRow({ id: 7, stroke: '2', distance: 100, course: 'Y', time: '55.00' }),
      bestsRow({ id: 8, stroke: '1', distance: 100, course: 'S', time: '54.00' }),
      bestsRow({ id: 9, stroke: '1', distance: 200, course: 'L', time: '120.00' }),
    ]);
    expect(data.dropped).toStrictEqual({ relay: 1, dive: 4, yards: 2, scm: 1, notLegal: 0, timecode: 0 });
    expect(data.lcm.map((r) => r.rowId)).toStrictEqual(['9']);
  });

  it('every row is kept or counted exactly once', () => {
    const rows = [
      bestsRow({ stroke: 'H', distance: 1, course: '6' }),
      bestsRow({ relayId: 3, distance: 50, time: '25.00' }),
      bestsRow({ course: 'Y', distance: 100 }),
      bestsRow({ course: 'S', distance: 100 }),
      bestsRow({ course: 'L', distance: 100 }),
      bestsRow({ course: 'L', distance: 200, time: '120.00' }),
    ];
    const d = ok(rows);
    expect(d.lcm.length + d.dropped.relay + d.dropped.dive + d.dropped.yards + d.dropped.scm + d.dropped.notLegal + d.dropped.timecode).toBe(rows.length);
  });

  it('an empty array is a parse with no rows, not a refusal', () => {
    const d = ok([]);
    expect(d.lcm).toStrictEqual([]);
    expect(d.dropped).toStrictEqual({ relay: 0, dive: 0, yards: 0, scm: 0, notLegal: 0, timecode: 0 });
  });

  it('keeps rows the window would drop: the parse applies no date window', () => {
    const d = ok([bestsRow({ id: 1, date: '2019-07-01' }), bestsRow({ id: 2, distance: 200, time: '120.00', date: '2031-01-01' })]);
    expect(d.lcm.map((r) => r.date)).toStrictEqual(['2019-07-01', '2031-01-01']);
  });

  it('accepts an X (mixed) event gender and a numeric time, and reads a null team as null', () => {
    const d = ok([bestsRow({ id: 1, gender: 'X', time: 55.5, teamId: null })]);
    expect(d.lcm[0]).toMatchObject({ time: { hundredths: 5550 }, teamId: null });
  });

  it('treats the three distance freestyles by their long-course names', () => {
    const d = ok([
      bestsRow({ id: 1, distance: 400, time: '240.00' }),
      bestsRow({ id: 2, distance: 800, time: '500.00' }),
      bestsRow({ id: 3, distance: 1500, time: '1000.00' }),
    ]);
    expect(d.lcm.map((r) => r.recordedEventKey)).toStrictEqual(['400 Freestyle', '800 Freestyle', '1500 Freestyle']);
  });
});

describe('T-L1: each refusal returns a reason and never a partial parse', () => {
  it.each<[string, () => string, RegExp]>([
    ['a body that is not JSON', () => reasonOf('<html>Just a moment</html>'), /not JSON/],
    ['JSON that is not an array', () => reasonOf('{"swimmers": []}'), /not a JSON array/],
    ['a row that is not an object', () => bad([5 as unknown as Obj]), /rows\[0\] is not an object/],
    ['a row that lacks a key', () => bad([(() => { const r = bestsRow(); delete r.dateofswim; return r; })()]), /dateofswim is missing/],
    ['a dive row that lacks a key', () => bad([(() => { const r = bestsRow({ stroke: 'H' }); delete r.relay_id; return r; })()]), /relay_id is missing/],
    ['a row id that is empty', () => bad([bestsRow({ id: '' })]), /\.id is not/],
    ['a time with three decimals', () => bad([bestsRow({ time: '55.005' })]), /whole number of hundredths/],
    ['a time that is not seconds', () => bad([bestsRow({ time: '1:55.00' })]), /decimal seconds/],
    ['a time of zero', () => bad([bestsRow({ time: '0.00' })]), /positive/],
    ['an L row whose date is not a date', () => bad([bestsRow({ date: '2026-02-30' })]), /dateofswim/],
    ['an L row whose date is another format', () => bad([bestsRow({ date: '03/15/2026' })]), /dateofswim/],
    ['an L row whose date has a month 13 (a RangeError escaped before the NaN guard)', () => bad([bestsRow({ date: '2025-13-01' })]), /dateofswim/],
    ['an L row whose date is 2026-13-01', () => bad([bestsRow({ date: '2026-13-01' })]), /dateofswim/],
    ['an L row whose date has a day 00', () => bad([bestsRow({ date: '2026-01-00' })]), /dateofswim/],
    ['a row that lacks legal', () => bad([(() => { const r = bestsRow(); delete r.legal; return r; })()]), /legal is missing/],
    ['a row that lacks timecode', () => bad([(() => { const r = bestsRow(); delete r.timecode; return r; })()]), /timecode is missing/],
    ['two rows that name one event by a number and a padded text distance', () => bad([bestsRow({ id: 1, distance: 100 }), bestsRow({ id: 2, distance: ' 100' as unknown as number, time: '54.00' })]), /two rows/],
    ['an L row with no date', () => bad([bestsRow({ date: null as unknown as string })]), /dateofswim/],
    ['a non-dive row with a course that is not Y, S or L', () => bad([bestsRow({ course: 'X' })]), /eventcourse/],
    ['a dive-free row with an empty course', () => bad([bestsRow({ course: '' })]), /eventcourse/],
    ['a duplicate row id', () => bad([bestsRow({ id: 5 }), bestsRow({ id: 5, distance: 200, time: '120.00' })]), /appears twice/],
    ['a duplicate id between a number and its text', () => bad([bestsRow({ id: 5 }), bestsRow({ id: '5', distance: 200, time: '120.00' })]), /appears twice/],
    ['a duplicate stroke, distance and course', () => bad([bestsRow({ id: 1 }), bestsRow({ id: 2, time: '54.00' })]), /two rows/],
    ['a duplicate key between a yards pair', () => bad([bestsRow({ id: 1, course: 'Y' }), bestsRow({ id: 2, course: 'Y' })]), /two rows/],
    ['another swimmer id', () => bad([bestsRow({ swimmerId: 1000009 })]), /swimmer_id/],
    ['another swimmer id on a dive row', () => bad([bestsRow({ stroke: 'H', swimmerId: 1000009 })]), /swimmer_id/],
    ['the other gender', () => bad([bestsRow({ gender: 'F' })]), /eventgender/],
    ['an unknown gender code', () => bad([bestsRow({ gender: 'Z' })]), /eventgender/],
    ['an unknown stroke code', () => bad([bestsRow({ stroke: '9' })]), /stroke code/],
    ['a relay event on an individual long-course row', () => bad([bestsRow({ stroke: '6', distance: 200, time: '100.00' })]), /relay event/],
    ['a yards row with a time of three decimals', () => bad([bestsRow({ course: 'Y', time: '49.005' })]), /whole number of hundredths/],
    ['an SCM row with a time that is not seconds', () => bad([bestsRow({ course: 'S', time: 'NT' })]), /decimal seconds/],
    ['a relay leadoff with a time of zero', () => bad([bestsRow({ relayId: 3, distance: 50, time: '0' })]), /positive/],
    ['a yards row with an unknown stroke code', () => bad([bestsRow({ course: 'Y', stroke: '9' })]), /stroke code/],
    ['a relay leadoff with an unknown stroke code', () => bad([bestsRow({ relayId: 3, stroke: '9', distance: 50 })]), /stroke code/],
    ['a yards row with a distance that is not a whole number', () => bad([bestsRow({ course: 'Y', distance: '1.5' as unknown as number })]), /distance/],
    ['an exhibition flag that is not a boolean', () => bad([bestsRow({ exhibition: 'yes' as unknown as boolean })]), /exhibition/],
    ['a team id that is an object', () => bad([bestsRow({ teamId: {} as unknown as number })]), /team_id/],
    ['a distance that is not a whole number', () => bad([bestsRow({ distance: '1.5' as unknown as number })]), /distance/],
  ])('%s', (_name, run, pattern) => {
    expect(run()).toMatch(pattern);
  });

  it('refuses the whole swimmer for one bad row among good ones', () => {
    const out = parseSwimmerBests(bestsBody([bestsRow({ id: 1 }), bestsRow({ id: 2, distance: 200, time: '120.00' }), bestsRow({ id: 3, distance: 50, date: 'soon' })]), ctx());
    expect(out.ok).toBe(false);
  });

  it('a bad row is refused even when a dropped kind of row sits before it', () => {
    expect(bad([bestsRow({ stroke: 'H' }), bestsRow({ course: 'Y', distance: 50 }), bestsRow({ id: 9, course: 'L', date: 'x' })])).toMatch(/dateofswim/);
  });

  it('refuses a context that does not match its path', () => {
    expect(reasonOf('[]', ctx({ path: bestsPath('1000009') }))).toMatch(/swimmer 1000009/);
    expect(reasonOf('[]', ctx({ path: '/api/swimmers/1000001/profile_fastest_times/?x=1' }))).toMatch(/not a swimmer-bests path/);
    expect(reasonOf('[]', ctx({ gender: 'X' as 'M' }))).toMatch(/not M or F/);
  });

  it('a dive row is not read as a time: a dive score with three decimals does not refuse', () => {
    expect(() => ok([bestsRow({ stroke: 'H', distance: 1, course: '6', time: '250.123' })])).not.toThrow();
  });

  it('is a pure function of its input', () => {
    const body = bestsBody([bestsRow({ id: 1 }), bestsRow({ id: 2, distance: 200, time: '120.00' })]);
    expect(parseSwimmerBests(body, ctx())).toStrictEqual(parseSwimmerBests(body, ctx()));
  });
});

describe('T-L1: legal and timecode', () => {
  it('drops an L row whose legal is not true and counts it, whatever else is true of it', () => {
    for (const legal of [false, null, 'true', 1]) {
      const d = ok([bestsRow({ id: 1, legal })]);
      expect(d.lcm, String(legal)).toStrictEqual([]);
      expect(d.dropped).toMatchObject({ notLegal: 1, timecode: 0 });
    }
  });
  it('drops an L row with a non-null timecode and counts it', () => {
    for (const timecode of ['', 'T1', 0, false, {}]) {
      const d = ok([bestsRow({ id: 1, timecode })]);
      expect(d.lcm, JSON.stringify(timecode)).toStrictEqual([]);
      expect(d.dropped).toMatchObject({ notLegal: 0, timecode: 1 });
    }
  });
  it('an illegal row with a timecode is counted once, as notLegal', () => {
    expect(ok([bestsRow({ legal: false, timecode: 'x' })]).dropped).toMatchObject({ notLegal: 1, timecode: 0 });
  });
  it('keeps a legal row with a null timecode, and a Y, SCM, dive or relay row is not judged by legal or timecode', () => {
    const d = ok([
      bestsRow({ id: 1 }),
      bestsRow({ id: 2, course: 'Y', distance: 50, legal: false, timecode: 'x' }),
      bestsRow({ id: 3, course: 'S', distance: 50, legal: false }),
      bestsRow({ id: 4, stroke: 'H', course: '6', legal: false }),
      bestsRow({ id: 5, relayId: 9, distance: 50, legal: false }),
    ]);
    expect(d.lcm.map((r) => r.rowId)).toStrictEqual(['1']);
    expect(d.dropped).toStrictEqual({ relay: 1, dive: 1, yards: 1, scm: 1, notLegal: 0, timecode: 0 });
  });
  it('an illegal L row is still read in full: a bad date on it refuses the swimmer', () => {
    expect(bad([bestsRow({ legal: false, date: '2026-13-01' })])).toMatch(/dateofswim/);
  });
});

describe('T-L1: the gender of the request', () => {
  it('the same rows parse for M and refuse for F, and the reverse', () => {
    const men = bestsBody([bestsRow({ id: 1, gender: 'M' })]);
    expect(parseSwimmerBests(men, ctx({ gender: 'M' })).ok).toBe(true);
    expect(parseSwimmerBests(men, ctx({ gender: 'F' })).ok).toBe(false);
    const women = bestsBody([bestsRow({ id: 1, gender: 'F' })]);
    expect(parseSwimmerBests(women, ctx({ gender: 'F' })).ok).toBe(true);
    expect(parseSwimmerBests(women, ctx({ gender: 'M' })).ok).toBe(false);
  });
});

describe('T-L4 (parse): an empty array is a verified empty answer', () => {
  it('returns ok with zero rows and zero drops', () => {
    expect(parseSwimmerBests('[]', ctx())).toStrictEqual({
      ok: true,
      data: { swimmerId: SWIMMER_A, path: bestsPath(SWIMMER_A), fetchedAt: FETCHED_AT, lcm: [], dropped: { relay: 0, dive: 0, yards: 0, scm: 0, notLegal: 0, timecode: 0 } },
    });
  });
});

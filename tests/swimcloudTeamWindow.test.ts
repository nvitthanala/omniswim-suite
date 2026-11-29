/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b: `parseTeamWindowResponse` (plans/2026-10-25/D7-F1_3B-SPEC.md section 2 "Parse", amendment 9).
 *
 * SYNTHETIC. Every window body here is invented (see `tests/helpers/splitWindowFixtures.ts`); none is SwimCloud data.
 * The refusals are T-S5c: a bad row, a duplicate id, course L, the wrong gender, a relay event on a split row.
 */
import { describe, expect, it } from 'vitest';
import { parseTeamWindowResponse } from '@omniswim/swimcloud/browser';
import type { WindowGender } from '@omniswim/swimcloud/browser';
import { BACK50, FETCHED_AT, FLY50, FREE50, row, swimmerRow, windowPath } from './helpers/splitWindowFixtures';

const body = (swimmers: unknown[] = [swimmerRow('a', { splits: [row({ id: 5, stroke: '2', distance: 50, time: '23.50', fly: true })] })]) => ({ swimmers, relays: [] });
const parse = (b: unknown, o: { teamId?: string; gender?: WindowGender; path?: string } = {}) =>
  parseTeamWindowResponse(b, { teamId: o.teamId ?? '1', gender: o.gender ?? 'M', path: o.path ?? windowPath('1', o.gender ?? 'M'), fetchedAt: FETCHED_AT });
const reasonOf = (b: unknown, o: Parameters<typeof parse>[1] = {}): string => {
  const out = parse(b, o);
  if (out.ok) throw new Error('expected a refusal');
  return out.reason;
};

describe('parseTeamWindowResponse: what it reads', () => {
  it('reads splits as sw:{rowId} and leadoffs as swl:{rowId} with the window as their origin, and nothing from indrecords', () => {
    const out = parse(
      body([
        swimmerRow('a', {
          splits: [row({ id: 5, stroke: '2', distance: 50, time: '23.50', fly: true }), row({ id: 6, stroke: '4', distance: 50, time: '24.00', fly: false }), row({ id: 7, stroke: '1', distance: 50, time: '22.00', fly: null })],
          leadoffs: [row({ id: 5, stroke: '2', distance: 50, time: '25.10', fly: false })],
          ind: [row({ id: 99, stroke: '2', distance: 50, time: '20.00', fly: false })],
        }),
        swimmerRow('b', {}),
      ]),
    );
    if (!out.ok) throw new Error(out.reason);
    const d = out.data;
    expect(d.from).toBe('2024-09-01');
    expect(d.to).toBe('2026-08-31');
    expect(d.swimmerIds).toEqual(['a', 'b']);
    expect(d.splits.map((s) => [s.splitId, s.legEventKey, s.start, s.split.hundredths, s.course, s.origin])).toEqual([
      ['sw:5', BACK50, 'flying', 2350, 'SCY', { kind: 'history-fetch', fetchedAt: FETCHED_AT, url: windowPath('1') }],
      ['sw:6', FLY50, 'flat', 2400, 'SCY', { kind: 'history-fetch', fetchedAt: FETCHED_AT, url: windowPath('1') }],
      ['sw:7', FREE50, 'unknown', 2200, 'SCY', { kind: 'history-fetch', fetchedAt: FETCHED_AT, url: windowPath('1') }],
    ]);
    // Row id 5 is in both tables: the prefixes keep the ids apart.
    expect(d.leadoffs.map((s) => [s.swimId, s.eventKey, s.recordedTime?.hundredths, s.recordedCourse, s.flags, s.scy, s.origin.kind])).toEqual([
      ['swl:5', BACK50, 2510, 'SCY', { extractedSplit: true }, { kind: 'recorded-scy' }, 'history-fetch'],
    ]);
    expect(JSON.parse(JSON.stringify(d))).toEqual(d);
  });

  it('accepts a mixed-event row (eventgender X) as the adapter does, and a numeric string id', () => {
    const out = parse(body([swimmerRow('a', { splits: [row({ id: '12', stroke: '2', distance: 50, time: '23.50', fly: true, gender: 'X' })] })]));
    expect(out.ok).toBe(true);
  });
});

describe('parseTeamWindowResponse: refusals (T-S5c)', () => {
  it('refuses a body that is not {swimmers, relays}, and a swimmer without its three arrays', () => {
    expect(reasonOf(null)).toMatch(/not \{swimmers/);
    expect(reasonOf({ swimmers: [] })).toMatch(/not \{swimmers/);
    expect(reasonOf({ swimmers: 'x', relays: [] })).toMatch(/not \{swimmers/);
    for (const k of ['indrecords', 'relaysplits', 'relayleadoffs']) {
      const s = swimmerRow('a', {});
      delete s[k];
      expect(reasonOf(body([s]))).toContain(`swimmers[0].${k} is missing`);
    }
    expect(reasonOf(body([{ indrecords: [], relaysplits: [], relayleadoffs: [] }]))).toContain('swimmers[0].id is missing');
  });

  it('refuses a row that lacks any of the nine keys, but accepts a null value', () => {
    for (const k of 'id eventstroke eventdistance eventcourse eventgender numlegs eventtime pointvalue flystart'.split(' ')) {
      const r = row({ id: 5, stroke: '2', distance: 50, time: '23.50', fly: true });
      delete r[k];
      expect(reasonOf(body([swimmerRow('a', { splits: [r] })])), k).toContain(`relaysplits[0].${k} is missing`);
    }
    const nulls = row({ id: 5, stroke: '2', distance: 50, time: '23.50', fly: null });
    expect(parse(body([swimmerRow('a', { splits: [nulls] })])).ok).toBe(true);
  });

  it('refuses a bad time, an unknown stroke, and an id that is not a string or number', () => {
    expect(reasonOf(body([swimmerRow('a', { splits: [row({ id: 5, stroke: '2', distance: 50, time: '23.505', fly: true })] })]))).toMatch(/whole number of hundredths/);
    expect(reasonOf(body([swimmerRow('a', { splits: [row({ id: 5, stroke: '2', distance: 50, time: 'NT', fly: true })] })]))).toMatch(/decimal seconds/);
    expect(reasonOf(body([swimmerRow('a', { splits: [row({ id: 5, stroke: '9', distance: 50, time: '23.50', fly: true })] })]))).toMatch(/stroke code/);
    const noId = row({ stroke: '2', distance: 50, time: '23.50', fly: true });
    noId.id = null;
    expect(reasonOf(body([swimmerRow('a', { splits: [noId] })]))).toMatch(/\.id is not a non-empty string or a whole number/);
    // 1.5, -3, NaN and '' are refused in both tables. Zero and a numeric string are fine.
    for (const bad of [1.5, -3, Number.NaN, '']) {
      const r = row({ stroke: '2', distance: 50, time: '23.50', fly: true });
      r.id = bad;
      expect(reasonOf(body([swimmerRow('a', { splits: [r] })])), String(bad)).toMatch(/\.id is not a non-empty string or a whole number/);
      expect(reasonOf(body([swimmerRow('a', { leadoffs: [r] })])), String(bad)).toMatch(/\.id is not a non-empty string or a whole number/);
    }
    expect(parse(body([swimmerRow('a', { splits: [row({ id: 0, stroke: '2', distance: 50, time: '23.50', fly: true })] })])).ok).toBe(true);
  });

  it('refuses a duplicate row id within one table, and a duplicate swimmer, but not the same id in the two tables', () => {
    const split = (id: number) => row({ id, stroke: '2', distance: 50, time: '23.50', fly: true });
    expect(reasonOf(body([swimmerRow('a', { splits: [split(5)] }), swimmerRow('b', { splits: [split(5)] })]))).toMatch(/split row 5 appears twice/);
    expect(reasonOf(body([swimmerRow('a', { leadoffs: [split(5), split(5)] })]))).toMatch(/leadoff row 5 appears twice/);
    expect(reasonOf(body([swimmerRow('a', {}), swimmerRow('a', {})]))).toMatch(/swimmer a appears twice/);
    expect(parse(body([swimmerRow('a', { splits: [split(5)], leadoffs: [split(5)] })])).ok).toBe(true);
  });

  it('refuses course L on a row, and a path that asks for course L', () => {
    expect(reasonOf(body([swimmerRow('a', { splits: [row({ id: 5, stroke: '2', distance: 50, time: '23.50', fly: true, course: 'L' })] })]))).toMatch(/eventcourse is "L", not Y/);
    expect(reasonOf(body([swimmerRow('a', { leadoffs: [row({ id: 5, stroke: '2', distance: 50, time: '23.50', fly: false, course: 'L' })] })]))).toMatch(/eventcourse is "L", not Y/);
    expect(reasonOf(body(), { path: windowPath('1', 'M', 'L') })).toMatch(/course L, not Y/);
  });

  it('refuses the wrong gender on a row and in the path', () => {
    expect(reasonOf(body([swimmerRow('a', { splits: [row({ id: 5, stroke: '2', distance: 50, time: '23.50', fly: true, gender: 'F' })] })]))).toMatch(/eventgender is "F", the window asked for M/);
    expect(reasonOf(body([swimmerRow('a', { leadoffs: [row({ id: 5, stroke: '2', distance: 50, time: '23.50', fly: false, gender: 'M' })] })]), { gender: 'F' })).toMatch(/eventgender is "M", the window asked for F/);
    expect(reasonOf(body(), { gender: 'F', path: windowPath('1', 'M') })).toMatch(/path asks for gender M, the context for F/);
  });

  it('refuses a relay event or a dive on a split or a leadoff row', () => {
    expect(reasonOf(body([swimmerRow('a', { splits: [row({ id: 5, stroke: '7', distance: 200, time: '99.50', fly: true })] })]))).toMatch(/split row for the relay/);
    expect(reasonOf(body([swimmerRow('a', { leadoffs: [row({ id: 5, stroke: '6', distance: 200, time: '99.50', fly: false })] })]))).toMatch(/leadoff row for the relay/);
    expect(reasonOf(body([swimmerRow('a', { splits: [row({ id: 5, stroke: 'H', distance: 1, time: '250.50', fly: true, course: 'Y' })] })]))).toMatch(/split row for the dive/);
  });

  it('refuses a path that is not a team-window path, is for another team, or has dates that are not ordered', () => {
    expect(reasonOf(body(), { path: '/api/teams/1/simulator/' })).toMatch(/not a team-window path/);
    expect(reasonOf(body(), { path: windowPath('2') })).toMatch(/path is for team 2, the context for team 1/);
    expect(reasonOf(body(), { path: windowPath('1', 'M', 'Y', '2026-09-01', '2025-08-31') })).toMatch(/not two ordered dates/);
    expect(reasonOf(body(), { path: windowPath('1', 'M', 'Y', '2025-02-30', '2026-08-31') })).toMatch(/not two ordered dates/);
    // A month of 13 is not a date either, and the parse refuses it instead of throwing.
    expect(reasonOf(body(), { path: windowPath('1', 'M', 'Y', '2025-13-01', '2026-08-31') })).toMatch(/not two ordered dates/);
  });
});

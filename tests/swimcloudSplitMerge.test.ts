/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b: `mergeSplitWindows` (plans/2026-10-25/D7-F1_3B-SPEC.md section 2 "Merge", section 6, amendment 9).
 *
 * SYNTHETIC windows over the committed simulator fixture, config A (men; teams 58 and 48), and over a hand-built tiny meet.
 * The window rows are invented (see `tests/helpers/splitWindowFixtures.ts`). Page ids are read from the adapted model,
 * never written down: the fixture helper numbers its rows from a module-level counter.
 *
 *  T-S5   a fetched team's splits and unreferenced leadoffs are replaced, nothing dangles, `scoreMeet` runs, swims otherwise unchanged
 *  T-S5b  the leg rewrite: fastest split, expected event and flying start only, the flyover, leg 1
 *  T-S5c  empty window is not unfetched; the swimmer set is compared as a set
 *  T-A9   R101: referenced leadoffs stay, the window's leadoffs come in, unreferenced page leadoffs go, duplicates are skipped
 */
import { describe, expect, it } from 'vitest';
import { entryKey, relayLegReadout, requireComplete, scoreMeet, validateMeetModel } from '@omniswim/engine';
import type { Lineup, MeetModel, RelayEntry } from '@omniswim/engine';
import { mergeSplitWindows, SplitMergeError } from '@omniswim/swimcloud/browser';
import type { SplitWindowData } from '@omniswim/swimcloud/browser';
import {
  adaptedConfigA,
  BACK100,
  fixtureWindowBody,
  flyoverOf,
  parseOk,
  row,
  swimmerRow,
  TINY_SWIMMERS,
  tinyMeet,
  UNSET,
} from './helpers/splitWindowFixtures';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const relays = (lineup: Lineup): RelayEntry[] => lineup.entries.filter((e): e is RelayEntry => e.kind === 'relay');

/** The base meet: config A. Team 58 is fetched in `windowed()`. */
const A = adaptedConfigA();
const data58 = (): SplitWindowData => parseOk(fixtureWindowBody('team-58.json'), { teamId: '58' });
const windowed = (windows: Map<string, SplitWindowData> = new Map([['58', data58()]]), sourcing = UNSET, lineup: Lineup = A.adapted.lineup, model: MeetModel = A.adapted.model) =>
  mergeSplitWindows({ model, lineup }, A.swimmerIdsByTeam, windows, sourcing);
const teamOf = (m: ReturnType<typeof windowed>, id: string) => m.teams.find((t) => t.teamId === id)?.status;
const swimmersOf = (team: string): Set<string> => new Set(A.adapted.model.swimmers.filter((s) => s.teamId === team).map((s) => s.swimmerId));

/** The leadoff and split ids the page lineup rests on, computed here from the lineup alone. */
function pageReferences(lineup: Lineup) {
  const swims = new Set<string>();
  const leg1Splits = new Set<string>();
  for (const e of lineup.entries) {
    if (e.kind === 'individual' && e.seedSwimId !== null) swims.add(e.seedSwimId);
    if (e.kind === 'relay') {
      e.legs.forEach((l, i) => {
        if (l.basis.kind === 'flat-start-swim') swims.add(l.basis.swimId);
        if (i === 0 && l.basis.kind === 'split') leg1Splits.add(l.basis.splitId);
      });
    }
  }
  return { swims, leg1Splits };
}

describe('T-S5: a fetched team is replaced, an unfetched team is not', () => {
  const mine = swimmersOf('58');
  const refs = pageReferences(A.adapted.lineup);
  const merged = windowed();
  const window58 = data58();

  it('the fixture has what the test needs: team 58 page splits, leadoffs, and a relay whose leg 1 rests on a split', () => {
    expect(A.adapted.model.relaySplits.filter((s) => mine.has(s.swimmerId)).length).toBeGreaterThan(10);
    expect(A.adapted.model.swims.filter((s) => s.swimId.startsWith('leadoff:') && mine.has(s.swimmerId)).length).toBeGreaterThan(10);
    expect(refs.leg1Splits.size).toBeGreaterThan(0);
  });

  it('no split: id of the fetched team remains, except a split a leg 1 rests on; the other team keeps every split', () => {
    const left = merged.model.relaySplits.filter((s) => s.splitId.startsWith('split:') && mine.has(s.swimmerId)).map((s) => s.splitId);
    const kept = [...refs.leg1Splits].filter((id) => A.adapted.model.relaySplits.find((s) => s.splitId === id && mine.has(s.swimmerId)));
    expect(left.sort()).toEqual(kept.sort());
    expect(kept.length).toBeGreaterThan(0);
    const other = (m: MeetModel) => m.relaySplits.filter((s) => !mine.has(s.swimmerId));
    expect(other(merged.model)).toEqual(other(A.adapted.model));
  });

  it('relaySplits is the page splits of the other teams and the kept ones, then the window splits', () => {
    const expected = [...A.adapted.model.relaySplits.filter((s) => !(mine.has(s.swimmerId) && !refs.leg1Splits.has(s.splitId))), ...window58.splits];
    expect(merged.model.relaySplits).toEqual(expected);
  });

  it('every split basis resolves, to a split of the leg swimmer', () => {
    const byId = new Map(merged.model.relaySplits.map((s) => [s.splitId, s]));
    let checked = 0;
    for (const r of relays(merged.lineup)) {
      for (const leg of r.legs) {
        if (leg.basis.kind !== 'split') continue;
        const s = byId.get(leg.basis.splitId);
        expect(s, `${entryKey(r)} ${leg.basis.splitId}`).toBeDefined();
        expect(s?.swimmerId).toBe(leg.swimmerId);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(20);
  });

  it('scoreMeet runs on the merged meet, and the unfetched team scores as before', () => {
    const rules = requireComplete(A.adapted.preset.preset as never);
    const before = scoreMeet(A.adapted.model, A.adapted.lineup, [], rules, UNSET);
    const after = scoreMeet(merged.model, merged.lineup, [], rules, UNSET);
    expect(after.teams.map((t) => t.teamId).sort()).toEqual(before.teams.map((t) => t.teamId).sort());
    const rowsOf = (r: typeof before, team: string) => r.events.flatMap((e) => e.rows.filter((x) => x.teamId === team).map((x) => [x.entryKey, x.points]));
    // Individual events only: the other team's relays can move places when this team's relay times change.
    const individual = (rs: unknown[][]) => rs.filter((x) => String(x[0]).startsWith('i|'));
    expect(individual(rowsOf(after, '58'))).toEqual(individual(rowsOf(before, '58')));
    expect(rowsOf(after, '48').length).toBe(rowsOf(before, '48').length);
  });

  it('model.swims equals the adapted swims, minus the fetched team\'s unreferenced leadoffs, plus its window leadoffs; the individual swims are the page\'s', () => {
    const expected = [
      ...A.adapted.model.swims.filter((s) => !(s.swimId.startsWith('leadoff:') && mine.has(s.swimmerId) && !refs.swims.has(s.swimId))),
      ...window58.leadoffs,
    ];
    expect(merged.model.swims).toEqual(expected);
    // No swim of the window's individual records got in: only the page's `ind:` swims and the window's `swl:` leadoffs.
    expect(merged.model.swims.filter((s) => s.swimId.startsWith('ind:'))).toEqual(A.adapted.model.swims.filter((s) => s.swimId.startsWith('ind:')));
    expect(merged.model.swims.every((s) => !s.swimId.startsWith('sw:'))).toBe(true);
    // The window's own rows, read from the response body here and not from the parser's output: only relayleadoffs become swl: swims
    // and only relaysplits become sw: splits. The window's individual records (indrecords) never get in.
    const body = fixtureWindowBody('team-58.json');
    const ids = (key: 'relayleadoffs' | 'relaysplits' | 'indrecords', prefix: string) => body.swimmers.flatMap((sw) => (sw[key] as { id: number }[]).map((r) => `${prefix}${r.id}`));
    expect(merged.model.swims.filter((s) => s.swimId.startsWith('swl:')).map((s) => s.swimId)).toEqual(ids('relayleadoffs', 'swl:'));
    expect(merged.model.relaySplits.filter((s) => s.splitId.startsWith('sw:')).map((s) => s.splitId)).toEqual(ids('relaysplits', 'sw:'));
    const indIds = new Set(ids('indrecords', 'swl:').concat(ids('indrecords', 'sw:'), ids('indrecords', 'ind:')));
    expect(indIds.size).toBeGreaterThan(50);
    expect(merged.model.swims.some((s) => indIds.has(s.swimId))).toBe(false);
    expect(merged.model.relaySplits.some((s) => indIds.has(s.splitId))).toBe(false);
  });

  it('the leadoff: seeds of individual entries do not change, and resolve', () => {
    expect(merged.lineup.entries.filter((e) => e.kind === 'individual')).toEqual(A.adapted.lineup.entries.filter((e) => e.kind === 'individual'));
    const ids = new Set(merged.model.swims.map((s) => s.swimId));
    for (const e of merged.lineup.entries) if (e.kind === 'individual' && e.seedSwimId !== null) expect(ids.has(e.seedSwimId), e.seedSwimId).toBe(true);
    for (const r of relays(merged.lineup)) for (const l of r.legs) if (l.basis.kind === 'flat-start-swim') expect(ids.has(l.basis.swimId)).toBe(true);
  });

  it('leg 1 never changes, and every rewritten leg is listed; the other team\'s relays are the same objects', () => {
    const before = relays(A.adapted.lineup);
    const after = relays(merged.lineup);
    expect(after).toHaveLength(before.length);
    let rewritten = 0;
    before.forEach((b, i) => {
      const a = after[i] as RelayEntry;
      expect(a.legs[0]).toEqual(b.legs[0]);
      if (b.teamId !== '58') expect(a).toBe(b);
      b.legs.forEach((leg, k) => {
        if (k > 0 && b.teamId === '58' && leg.basis.kind === 'split') rewritten += 1;
        if (k > 0 && b.teamId === '58' && leg.basis.kind !== 'split') expect(a.legs[k]).toEqual(leg);
      });
    });
    expect(rewritten).toBeGreaterThan(5);
    expect(merged.changedLegs).toHaveLength(rewritten);
    for (const c of merged.changedLegs) {
      expect(c.leg).toBeGreaterThanOrEqual(2);
      expect(c.before.kind).toBe('split');
      // The window's splits are 40 hundredths slower than the page's.
      expect(c.after.kind).toBe('split');
      expect(c.afterHundredths).toBe((c.beforeHundredths as number) + 40);
      expect(c.after.kind === 'split' && c.after.splitId.startsWith('sw:')).toBe(true);
    }
  });

  it('reports team 58 as window and team 48 as record-range', () => {
    const s = teamOf(merged, '58');
    expect(s?.kind).toBe('window');
    if (s?.kind !== 'window') throw new Error('not a window status');
    expect(s.splits).toBe(window58.splits.length);
    expect(s.from).toBe('2024-09-01');
    expect(s.to).toBe('2026-08-31');
    expect(s.keptSplits.slice().sort()).toEqual([...refs.leg1Splits].filter((id) => A.adapted.model.relaySplits.some((p) => p.splitId === id && mine.has(p.swimmerId))).sort());
    expect(teamOf(merged, '48')).toEqual({ kind: 'record-range' });
    expect(merged.teams.map((t) => t.teamId)).toEqual(A.adapted.model.teams.map((t) => t.teamId));
  });

  it('is pure: the inputs are not changed, and with no window the same objects come back', () => {
    const model = clone(A.adapted.model);
    const lineup = clone(A.adapted.lineup);
    const windows = new Map([['58', data58()]]);
    const frozenWindows = clone(windows.get('58'));
    mergeSplitWindows({ model, lineup }, A.swimmerIdsByTeam, windows, UNSET);
    expect(model).toEqual(A.adapted.model);
    expect(lineup).toEqual(A.adapted.lineup);
    expect(windows.get('58')).toEqual(frozenWindows);
    const none = windowed(new Map());
    expect(none.model).toBe(A.adapted.model);
    expect(none.lineup).toBe(A.adapted.lineup);
    expect(none.teams.every((t) => t.status.kind === 'record-range')).toBe(true);
  });
});

/* ------------------------------------------------------------------------------------------------ */

describe('T-S5b: the leg rewrite', () => {
  const tiny = tinyMeet();
  const bodyFor = (b: ReturnType<typeof swimmerRow>[]) => parseOk({ swimmers: b, relays: [] }, { teamId: '1' });
  const merge = (data: SplitWindowData, sourcing = UNSET, lineup = tiny.lineup) => mergeSplitWindows({ model: tiny.model, lineup }, TINY_SWIMMERS, new Map([['1', data]]), sourcing);
  const legOf = (m: ReturnType<typeof merge>, k: number) => (m.lineup.entries[0] as RelayEntry).legs[k]?.basis;

  /** b (breast, leg 2): the fastest flying split is row 10 (a tie with row 9, both 27.90; 9 is the smaller id), listed after slower rows and a faster flat one. */
  const swimmers = (extraC: ReturnType<typeof row>[] = []) => [
    swimmerRow('a', { splits: [row({ id: 1, stroke: '2', distance: 50, time: '22.00', fly: true })] }),
    swimmerRow('b', {
      splits: [
        row({ id: 8, stroke: '3', distance: 50, time: '28.50', fly: true }), // slower, listed first
        row({ id: 10, stroke: '3', distance: 50, time: '27.90', fly: true }),
        row({ id: 9, stroke: '3', distance: 50, time: '27.90', fly: true }), // a tie: the smaller id wins
        row({ id: 11, stroke: '3', distance: 50, time: '27.00', fly: false }), // faster but a flat start
        row({ id: 12, stroke: '3', distance: 50, time: '26.00', fly: null }), // faster but the start is unknown
        row({ id: 13, stroke: '1', distance: 50, time: '20.00', fly: true }), // faster but the wrong event
      ],
    }),
    swimmerRow('c', { splits: extraC }),
    swimmerRow('d', { splits: [row({ id: 40, stroke: '1', distance: 50, time: '22.50', fly: true })] }),
  ];

  it('takes the fastest flying split of the expected event, and a tie goes to the smaller id (9, not 10)', () => {
    const m = merge(bodyFor(swimmers()));
    expect(legOf(m, 1)).toEqual({ kind: 'split', splitId: 'sw:9' });
    expect(legOf(m, 3)).toEqual({ kind: 'split', splitId: 'sw:40' });
    const change = m.changedLegs.find((c) => c.leg === 2);
    expect(change).toMatchObject({ swimmerId: 'b', before: { kind: 'split', splitId: 'split:11' }, beforeHundredths: 2800, after: { kind: 'split', splitId: 'sw:9' }, afterHundredths: 2790 });
  });

  it('with the flyover unset, a leg with no window split is no-time; with it set, a flyover estimate on the fastest rankable swim', () => {
    const unset = merge(bodyFor(swimmers()));
    expect(legOf(unset, 2)).toEqual({ kind: 'no-time' });
    expect(unset.changedLegs.find((c) => c.leg === 3)).toMatchObject({ after: { kind: 'no-time' }, afterHundredths: null });

    const set = merge(bodyFor(swimmers()), flyoverOf(30));
    // c: ind:c2 24.60 is the fastest rankable fly swim. ind:c3 (24.00) is typed in and leadoff:c4 (24.10) is an extracted split: neither is rankable.
    expect(legOf(set, 2)).toEqual({ kind: 'flyover-estimate', swimId: 'ind:c2' });
    expect(set.changedLegs.find((c) => c.leg === 3)).toMatchObject({ after: { kind: 'flyover-estimate', swimId: 'ind:c2' }, afterHundredths: 2430 });
    // A flyover of 0 is still an estimate, never "unset".
    expect(legOf(merge(bodyFor(swimmers()), flyoverOf(0)), 2)).toEqual({ kind: 'flyover-estimate', swimId: 'ind:c2' });
  });

  it('a window split beats the flyover estimate, even with the flyover set', () => {
    const withSplit = swimmers([row({ id: 30, stroke: '4', distance: 50, time: '24.20', fly: true })]);
    expect(legOf(merge(bodyFor(withSplit), flyoverOf(30)), 2)).toEqual({ kind: 'split', splitId: 'sw:30' });
  });

  it('a window split of another start or event does not stand in for a flying leg', () => {
    const wrong = swimmers([row({ id: 31, stroke: '4', distance: 50, time: '20.00', fly: false }), row({ id: 32, stroke: '2', distance: 50, time: '20.00', fly: true })]);
    expect(legOf(merge(bodyFor(wrong)), 2)).toEqual({ kind: 'no-time' });
  });

  it('leg 1 does not change: a flat swim stays, and a page split on leg 1 stays in the model, listed as kept', () => {
    const m = merge(bodyFor(swimmers()));
    expect(legOf(m, 0)).toEqual({ kind: 'flat-start-swim', swimId: 'ind:a1' });
    const lineup: Lineup = {
      ...tiny.lineup,
      entries: [{ ...(tiny.lineup.entries[0] as RelayEntry), legs: [{ swimmerId: 'a', basis: { kind: 'split', splitId: 'split:10' } }, ...(tiny.lineup.entries[0] as RelayEntry).legs.slice(1)] as unknown as RelayEntry['legs'] }],
    };
    const k = merge(bodyFor(swimmers()), UNSET, lineup);
    expect(legOf(k, 0)).toEqual({ kind: 'split', splitId: 'split:10' });
    expect(k.model.relaySplits.some((s) => s.splitId === 'split:10')).toBe(true);
    expect(k.model.relaySplits.some((s) => s.splitId === 'split:11')).toBe(false);
    expect(k.changedLegs.map((c) => c.leg)).toEqual([2, 3, 4]);
    expect(k.teams[0]?.status).toMatchObject({ kind: 'window', keptSplits: ['split:10'] });
  });

  it('a page split that is leg 1 of one relay and leg 4 of another stays in the model, and the leg 4 is still rewritten', () => {
    const first = tiny.lineup.entries[0] as RelayEntry;
    const r1: RelayEntry = {
      ...first,
      letter: 'B',
      legs: [{ swimmerId: 'd', basis: { kind: 'split', splitId: 'split:13' } }, { swimmerId: 'a', basis: { kind: 'no-time' } }, { swimmerId: 'b', basis: { kind: 'no-time' } }, { swimmerId: 'c', basis: { kind: 'no-time' } }],
    };
    const lineup: Lineup = { ...tiny.lineup, entries: [first, r1] };
    const m = merge(bodyFor(swimmers()), UNSET, lineup);
    const [r2, r1After] = m.lineup.entries as RelayEntry[];
    // split:13 is leg 4 of the first relay and leg 1 of the second.
    expect(first.legs[3]?.basis).toEqual({ kind: 'split', splitId: 'split:13' });
    expect(r1After?.legs[0]?.basis).toEqual({ kind: 'split', splitId: 'split:13' });
    // The leg 4 is rewritten onto d's window split and listed...
    expect(r2?.legs[3]?.basis).toEqual({ kind: 'split', splitId: 'sw:40' });
    expect(m.changedLegs.find((c) => c.entryKey === entryKey(first) && c.leg === 4)).toMatchObject({
      before: { kind: 'split', splitId: 'split:13' },
      beforeHundredths: 2200,
      after: { kind: 'split', splitId: 'sw:40' },
      afterHundredths: 2250,
    });
    // ...while split:13 stays for the leg 1, and is listed as kept. The other page splits go.
    expect(m.model.relaySplits.some((s) => s.splitId === 'split:13')).toBe(true);
    expect(m.model.relaySplits.some((s) => s.splitId === 'split:11')).toBe(false);
    expect(m.teams[0]?.status).toMatchObject({ kind: 'window', keptSplits: ['split:13'] });
  });

  it('a swim tie for the flyover estimate goes to the smaller id, compared numerically (ind:9 before ind:10)', () => {
    const swimOf = (swimId: string) => ({ ...(tiny.model.swims.find((s) => s.swimId === 'ind:c2') as MeetModel['swims'][number]), swimId });
    const model = validateMeetModel({ ...tiny.model, swims: [...tiny.model.swims.filter((s) => s.swimmerId !== 'c'), swimOf('ind:10'), swimOf('ind:9')] });
    const m = mergeSplitWindows({ model, lineup: tiny.lineup }, TINY_SWIMMERS, new Map([['1', bodyFor(swimmers())]]), flyoverOf(30));
    expect(((m.lineup.entries[0] as RelayEntry).legs[2] as RelayEntry['legs'][number]).basis).toEqual({ kind: 'flyover-estimate', swimId: 'ind:9' });
  });

  it('the engine values the merged relay from the rewritten legs: split, split, flyover estimate, split', () => {
    const m = merge(bodyFor(swimmers()), flyoverOf(30));
    const [readout] = relayLegReadout(m.model, m.lineup, flyoverOf(30));
    expect(readout?.legs.map((l) => [l.basis, l.value])).toEqual([['flat-start-swim', 2500], ['split', 2790], ['flyover-estimate', 2430], ['split', 2250]]);
    expect(readout?.total).toBe(2500 + 2790 + 2430 + 2250);
    // Under an unset flyover the same relay has no total: leg 3 has no time.
    expect(relayLegReadout(merge(bodyFor(swimmers())).model, merge(bodyFor(swimmers())).lineup, UNSET)[0]?.total).toBeNull();
  });
});

/* ------------------------------------------------------------------------------------------------ */

describe('T-S5c: an empty window is not an unfetched team; the swimmer set is a set', () => {
  const tiny = tinyMeet();
  const merge = (data: SplitWindowData | undefined, sets = TINY_SWIMMERS) =>
    mergeSplitWindows({ model: tiny.model, lineup: tiny.lineup }, sets, new Map(data === undefined ? [] : [['1', data]]), UNSET);
  const four = (extra: Record<string, ReturnType<typeof row>[]> = {}) =>
    ['a', 'b', 'c', 'd'].map((id) => swimmerRow(id, { splits: extra[id] ?? [] }));
  const data = (swimmers: ReturnType<typeof swimmerRow>[]) => parseOk({ swimmers, relays: [] }, { teamId: '1' });

  it('a window with no split is window-empty: the page splits go and the legs become no-time', () => {
    const m = merge(data(four()));
    expect(m.teams[0]?.status).toMatchObject({ kind: 'window-empty', splits: 0, from: '2024-09-01', to: '2026-08-31' });
    expect(m.model.relaySplits).toEqual([]);
    expect((m.lineup.entries[0] as RelayEntry).legs.map((l) => l.basis.kind)).toEqual(['flat-start-swim', 'no-time', 'no-time', 'no-time']);
    expect(m.changedLegs).toHaveLength(3);
  });

  it('no window at all is record-range: the page splits and legs stay', () => {
    const m = merge(undefined);
    expect(m.teams[0]?.status).toEqual({ kind: 'record-range' });
    expect(m.model).toBe(tiny.model);
    expect(m.lineup).toBe(tiny.lineup);
    expect(m.changedLegs).toEqual([]);
  });

  it('one swimmer swapped for another, with the same count, is refused and the team keeps its page data', () => {
    const swapped = data(four().map((s) => (s.id === 'd' ? { ...s, id: 'x' } : s)));
    expect(swapped.swimmerIds).toHaveLength(4);
    const m = merge(swapped);
    expect(m.teams[0]?.status).toMatchObject({ kind: 'refused', reason: expect.stringContaining('1 missing, 1 extra') });
    expect(m.model).toBe(tiny.model);
    expect(m.lineup).toBe(tiny.lineup);
    expect(m.changedLegs).toEqual([]);
  });

  it('a window with fewer or more swimmers, or a snapshot with no set for the team, is refused', () => {
    expect(merge(data(four().slice(0, 3))).teams[0]?.status.kind).toBe('refused');
    expect(merge(data([...four(), swimmerRow('e', {})])).teams[0]?.status.kind).toBe('refused');
    expect(merge(data(four()), new Map()).teams[0]?.status).toMatchObject({ kind: 'refused', reason: expect.stringContaining('no swimmers') });
  });

  it('a window for the other gender, or for another team, is refused', () => {
    const women = parseOk({ swimmers: four().map((s) => ({ ...s })), relays: [] }, { teamId: '1', gender: 'F' });
    expect(merge(women).teams[0]?.status).toMatchObject({ kind: 'refused', reason: expect.stringContaining('gender F') });
    const other = { ...data(four()), teamId: '2' };
    expect(merge(other).teams[0]?.status).toMatchObject({ kind: 'refused', reason: expect.stringContaining('team 2') });
  });

  it('an event the window names and the model lacks is added to model.events, as the adapter does for every event a row names', () => {
    const d = data(four({ a: [row({ id: 70, stroke: '2', distance: 100, time: '49.00', fly: true })] }));
    expect(d.events.map((e) => e.eventKey)).toEqual([BACK100]);
    const m = merge(d);
    expect(m.model.events.filter((e) => e.eventKey === BACK100)).toEqual([{ eventKey: BACK100, gender: 'Men', kind: 'individual', distanceYards: 100, relayKind: null }]);
    expect(m.model.events.length).toBe(tiny.model.events.length + 1);
    // Nothing is added twice, and a known event is not added.
    expect(merge(data(four())).model.events).toEqual(tiny.model.events);
  });

  it('the merged model is validated: a window id that clashes with a page id throws', () => {
    // A page swim that already holds a window id: the merge must not hide the clash.
    const clash = { ...tiny.model, swims: [...tiny.model.swims, { ...(tiny.model.swims[0] as MeetModel['swims'][number]), swimId: 'swl:777', swimmerId: 'a' }] };
    const d = data(four().map((s) => (s.id === 'a' ? swimmerRow('a', { leadoffs: [row({ id: 777, stroke: '2', distance: 50, time: '23.00', fly: false })] }) : s)));
    expect(() => mergeSplitWindows({ model: clash, lineup: tiny.lineup }, TINY_SWIMMERS, new Map([['1', d]]), UNSET)).toThrow(/swim/);
  });

  it('a window for a team the meet does not hold throws SplitMergeError, so it is never dropped with no status', () => {
    const d = data(four());
    expect(() => mergeSplitWindows(tiny, TINY_SWIMMERS, new Map([['1', d], ['999', d]]), UNSET)).toThrow(SplitMergeError);
    expect(() => mergeSplitWindows(tiny, TINY_SWIMMERS, new Map([['999', d]]), UNSET)).toThrow(/team 999, which is not in the meet/);
  });
});

/* ------------------------------------------------------------------------------------------------ */

describe('T-A9: the window leadoffs replace the page leadoffs (R101)', () => {
  const mine = swimmersOf('58');
  const pageLeadoffs = A.adapted.model.swims.filter((s) => s.swimId.startsWith('leadoff:') && mine.has(s.swimmerId));

  const baseRefs = pageReferences(A.adapted.lineup).swims;
  const free = pageLeadoffs.filter((s) => !baseRefs.has(s.swimId));
  /** The expected kept set: the page lineup's own references among team 58's leadoffs, plus the two this test adds. */
  const keptFor = (lineup: Lineup) => pageLeadoffs.filter((s) => pageReferences(lineup).swims.has(s.swimId)).map((s) => s.swimId).sort();

  /** The page lineup plus a pinned individual seed on one leadoff and a flat-start leg 2 to 4 on another, both of team 58 and neither used by the page. */
  function referencing() {
    let found: { entry: RelayEntry; k: number; flat: (typeof free)[number] } | null = null;
    for (const entry of relays(A.adapted.lineup).filter((r) => r.teamId === '58')) {
      for (let k = 1; k < 4 && found === null; k += 1) {
        const flat = free.find((s) => s.swimmerId === entry.legs[k]!.swimmerId);
        if (flat) found = { entry, k, flat };
      }
    }
    expect(found, 'the fixture has an unreferenced leadoff of a leg 2 to 4 swimmer').not.toBeNull();
    const { entry: legEntry, k, flat } = found!;
    const seed = free.find((s) => s.swimId !== flat.swimId)!;
    const entries = A.adapted.lineup.entries.map((e) =>
      e === legEntry ? ({ ...e, legs: e.legs.map((l, i) => (i === k ? { ...l, basis: { kind: 'flat-start-swim', swimId: flat.swimId } } : l)) } as unknown as RelayEntry) : e,
    );
    entries.push({ kind: 'individual', teamId: '58', swimmerId: seed.swimmerId, eventKey: seed.eventKey, gender: 'Men', seedSwimId: seed.swimId });
    return { lineup: { ...A.adapted.lineup, entries } as Lineup, seed, flat };
  }

  it('the page lineup already rests on some leadoffs of team 58 (individual seeds or flat-start legs)', () => {
    expect(keptFor(A.adapted.lineup).length).toBeGreaterThan(0);
  });

  it('a leadoff a lineup entry references stays, in swims and in keptLeadoffs (an individual seed and a flat-start leg 2 to 4)', () => {
    const { lineup, seed, flat } = referencing();
    const merged = windowed(new Map([['58', data58()]]), UNSET, lineup);
    const ids = new Set(merged.model.swims.map((s) => s.swimId));
    expect(ids.has(seed.swimId)).toBe(true);
    expect(ids.has(flat.swimId)).toBe(true);
    const st = teamOf(merged, '58');
    if (st?.kind !== 'window') throw new Error('not a window status');
    expect(st.keptLeadoffs.slice().sort()).toEqual(keptFor(lineup));
    expect(st.keptLeadoffs).toEqual(expect.arrayContaining([seed.swimId, flat.swimId]));
    // Every seed and flat-start basis of the merged lineup still resolves.
    for (const e of merged.lineup.entries) {
      if (e.kind === 'individual' && e.seedSwimId !== null) expect(ids.has(e.seedSwimId)).toBe(true);
      if (e.kind === 'relay') for (const l of e.legs) if (l.basis.kind === 'flat-start-swim') expect(ids.has(l.basis.swimId)).toBe(true);
    }
  });

  it('the unreferenced page leadoffs of the fetched team are deleted, and the other team keeps its own', () => {
    const { lineup, seed, flat } = referencing();
    const merged = windowed(new Map([['58', data58()]]), UNSET, lineup);
    const left = merged.model.swims.filter((s) => s.swimId.startsWith('leadoff:') && mine.has(s.swimmerId)).map((s) => s.swimId);
    expect(left.sort()).toEqual(keptFor(lineup));
    expect(left).toEqual(expect.arrayContaining([seed.swimId, flat.swimId]));
    const st = teamOf(merged, '58');
    if (st?.kind !== 'window') throw new Error('not a window status');
    expect(st.removedLeadoffs).toBe(pageLeadoffs.length - keptFor(lineup).length);
    expect(st.removedLeadoffs).toBeGreaterThan(0);
    const theirs = (m: MeetModel) => m.swims.filter((s) => s.swimId.startsWith('leadoff:') && !mine.has(s.swimmerId));
    expect(theirs(merged.model)).toEqual(theirs(A.adapted.model));
    expect(theirs(merged.model).length).toBeGreaterThan(0);
  });

  it('the window leadoffs are added as swl:{rowId} swims flagged extractedSplit, with the window as their origin', () => {
    const { lineup } = referencing();
    const d = data58();
    const merged = windowed(new Map([['58', d]]), UNSET, lineup);
    const st = teamOf(merged, '58');
    if (st?.kind !== 'window') throw new Error('not a window status');
    const added = merged.model.swims.filter((s) => s.swimId.startsWith('swl:'));
    expect(added.length).toBe(d.leadoffs.length - st.skippedLeadoffs);
    expect(st.leadoffs).toBe(added.length);
    expect(added.length).toBeGreaterThan(10);
    for (const s of added) {
      expect(s.flags).toEqual({ extractedSplit: true });
      expect(s.scy).toEqual({ kind: 'recorded-scy' });
      expect(s.origin.kind).toBe('history-fetch');
    }
  });

  it('a window leadoff equal (swimmer, event, hundredths) to a kept page leadoff is skipped and counted', () => {
    const { lineup, seed } = referencing();
    const body = fixtureWindowBody('team-58.json');
    const swimmer = body.swimmers.find((s) => s.id === seed.swimmerId)!;
    // The fixture helper makes window leadoffs 20 hundredths slower. Add one that equals the kept page leadoff exactly.
    const stroke = { Backstroke: '2', Breaststroke: '3', Butterfly: '4', Freestyle: '1' } as const;
    const word = Object.keys(stroke).find((w) => seed.eventKey.includes(w))! as keyof typeof stroke;
    (swimmer.relayleadoffs as unknown[]).push(
      row({ id: 8_999_999, stroke: stroke[word], distance: Number(/^\d+/.exec(seed.eventKey)![0]), time: ((seed.recordedTime!.hundredths) / 100).toFixed(2), fly: false }),
    );
    const d = parseOk(body, { teamId: '58' });
    const merged = windowed(new Map([['58', d]]), UNSET, lineup);
    const st = teamOf(merged, '58');
    if (st?.kind !== 'window') throw new Error('not a window status');
    expect(st.skippedLeadoffs).toBe(1);
    expect(merged.model.swims.some((s) => s.swimId === 'swl:8999999')).toBe(false);
    expect(st.leadoffs).toBe(d.leadoffs.length - 1);
  });
});

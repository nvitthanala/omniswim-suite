/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b sub-slice b2, the split-window merge in the live model (plans/2026-10-25/D7-F1_3B-SPEC.md sections 2, 3 and 6; the b1 review conditions
 * B2-1 and B2-2). Config C (men; teams 58, 48 and 412) in a fresh IndexedDB, one window fetched for team 58.
 *
 * The window is SYNTHETIC (`fixtureWindowBody`: rows 40 hundredths slower than the page's, ids from 9,000,000) with the swimmer ids renamed to the
 * numeric ids of `configCWorld`. The season list is SYNTHETIC. The setup guard asserts that team 58 is `window`, so a swimmer-set refusal cannot
 * make a test pass without testing the merge.
 *
 * T-K (live key): the flyover changes the key; two equal unset objects give equal keys; a `timeToUse` change makes a cached team `record-range`;
 * Accept refuses after a flyover change (B2-1). T-S6 (populated-cache half): Score, Chart and parity do not read the cache. B2-2: a bad stored
 * flyover is `{kind:'error'}` that names the setting; Accept and Save show it and do not throw. `builtUnder.relaySplits` records the window.
 *
 * Mutations this file must kill: `sourcing` missing from the key; a cache lookup by team id; a thrown (not returned) sourcing read error; a
 * `relaySplits` that stays `record-range` after a fetch; a merge teams list missing from the key.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { formatHundredths } from '@omniswim/engine';
import { rescoreSimulator, SIMULATOR_SOURCING } from '@omniswim/swimcloud/browser';
import type { SplitWindowData } from '@omniswim/swimcloud/browser';
import { parseSeasonChoices } from '../apps/extension/src/shared/bridgeSchema';
import type { SimSnapshot } from '../apps/extension/src/shared/bridgeSchema';
import { validateRecord } from '../apps/extension/src/storage/validate';
import { acceptProposal } from '../apps/extension/src/dashboard/autoBuilderAccept';
import { builtUnderOf } from '../apps/extension/src/dashboard/autoBuilderRequest';
import { buildLiveModel, createLiveLoader, MODEL_ERROR_PREFIX } from '../apps/extension/src/dashboard/liveModel';
import type { LiveLoader, LiveModel } from '../apps/extension/src/dashboard/liveModel';
import { rosterErrorState } from '../apps/extension/src/dashboard/plannerState';
import { buildSnapshotRecord, saveSnapshot } from '../apps/extension/src/dashboard/snapshotSave';
import { saveFetchPosture, saveFlyover, saveSplitWindowSeasons } from '../apps/extension/src/dashboard/settingsStore';
import { createSplitWindowFlow } from '../apps/extension/src/dashboard/splitWindowFlow';
import { fetchPathFor } from '../apps/extension/src/shared/fetchProtocol';
import { planForSnapshot, plannedPaths } from '../apps/extension/src/dashboard/splitWindowPlan';
import type { SeasonList } from '../apps/extension/src/dashboard/rosterFlow';
import { viewOf } from '../apps/extension/src/dashboard/liveView';
import { configCWorld, nodeScore, realSolveLp, runWorld } from './helpers/autoBuilderFixtures';
import type { ConfigCWorld } from './helpers/autoBuilderFixtures';
import { CURRENT, emptyStored, liveOf, PAST, readyLive, rosterRecord, storedOf, swimmersOf } from './helpers/liveFixtures';
import { fixtureRecord, setAt } from './helpers/extensionRecords';
import { numericSwimmerId } from './helpers/numericSnapshot';
import { fixtureWindowBody, parseOk } from './helpers/splitWindowFixtures';

const LIVE_CHANGED = 'The roster season, a stored roster, a class year, the flyover or the relay splits changed after this run. Run the AutoBuilder again.';

const seasons: SeasonList = (() => {
  const parsed = parseSeasonChoices(Array.from({ length: 4 }, (_, i) => ({ seasonId: 30 + i, label: `${2023 + i}-${2024 + i}`, startDate: `${2023 + i}-09-01`, endDate: `${2024 + i}-08-31`, isCurrent: i === 3 })));
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed;
})();

/** The window body of a team file with the fixture ids ("T58-S01") renamed to config C's numeric ids. */
const numericBody = (file: string): unknown => JSON.parse(JSON.stringify(fixtureWindowBody(file)).replace(/"(T\d+-S\d+)"/g, (_, id: string) => `"${numericSwimmerId(id) as string}"`));

interface Rig {
  readonly w: ConfigCWorld;
  readonly state: { seasons: SeasonList | null; cache: Map<string, SplitWindowData>; refusals: Map<string, string> };
  readonly loader: LiveLoader;
  readonly path58: string;
  readonly data58: SplitWindowData;
}
const worlds: ConfigCWorld[] = [];
afterEach(() => { for (const w of worlds.splice(0)) w.close(); });

/** A world whose loader has team 58's window cached under the path the snapshot and season list plan. */
async function rig(opts: { populated?: boolean } = {}): Promise<Rig> {
  const w = await configCWorld();
  worlds.push(w);
  const path58 = plannedPaths(planForSnapshot(w.snapshot, seasons, 2)).get('58');
  if (path58 === undefined) throw new Error('no planned path for team 58');
  const data58 = parseOk(numericBody('team-58.json'), { teamId: '58', path: path58 });
  const state = { seasons: seasons as SeasonList | null, cache: new Map<string, SplitWindowData>(opts.populated === false ? [] : [[path58, data58]]), refusals: new Map<string, string>() };
  const loader = createLiveLoader({ repo: async () => w.repo, currentLabel: () => null, seasons: () => state.seasons, windows: () => ({ cache: state.cache, refusals: state.refusals }) });
  return { w, state, loader, path58, data58 };
}

const status58 = (live: LiveModel): string => live.splitWindow.teams.find((t) => t.teamId === '58')?.status.kind ?? 'missing';

/** The guard: team 58 merged as a window, so the other assertions test the merge and not a refusal. */
async function mergedLive(r: Rig): Promise<LiveModel> {
  const live = await readyLive(r.loader, r.w.snapshot);
  expect(status58(live)).toBe('window');
  expect(live.splitWindow.changedLegs.length).toBeGreaterThan(0);
  return live;
}

describe('the live model holds the merge', () => {
  it('every team has a status, team 58 is a window, the others record-range, and the model carries the window splits', async () => {
    const r = await rig();
    const live = await mergedLive(r);
    expect(live.splitWindow.teams.map((t) => [t.teamId, t.status.kind])).toEqual([['58', 'window'], ['48', 'record-range'], ['412', 'record-range']]);
    expect(live.model.relaySplits.some((s) => s.splitId.startsWith('sw:'))).toBe(true);
    expect(live.adapted.model.relaySplits.some((s) => s.splitId.startsWith('sw:'))).toBe(false); // `adapted` stays the adapter's own output
    // No page split of team 58 is left except the ones a leg 1 rests on.
    const st = live.splitWindow.teams.find((t) => t.teamId === '58')?.status;
    if (st?.kind !== 'window') throw new Error('team 58 is not a window');
    const teamOf = (swimmerId: string): string | undefined => live.model.swimmers.find((x) => x.swimmerId === swimmerId)?.teamId;
    const left = live.model.relaySplits.filter((x) => x.splitId.startsWith('split:') && teamOf(x.swimmerId) === '58').map((x) => x.splitId).sort();
    expect(left).toEqual([...st.keptSplits].sort());
  }, 120_000);

  it('with no window input at all, every team is record-range (the existing callers)', async () => {
    const r = await rig();
    const live = liveOf(r.w.snapshot);
    expect(live.splitWindow.teams.every((t) => t.status.kind === 'record-range')).toBe(true);
    expect(live.splitWindow.changedLegs).toEqual([]);
  }, 120_000);

  it('a window the flow refused shows its team as refused, with the reason, and keeps the page splits', async () => {
    const r = await rig();
    r.state.cache.clear();
    const plain = await readyLive(r.loader, r.w.snapshot);
    r.state.refusals.set(r.path58, 'an eventcourse of L');
    const live = await readyLive(r.loader, r.w.snapshot);
    // The model is the same as the plain record-range model, so only the merge teams in the key tell the two apart.
    expect(live.model).toEqual(plain.model);
    expect(live.key).not.toBe(plain.key);
    const t = live.splitWindow.teams.find((x) => x.teamId === '58');
    expect(t?.status).toEqual({ kind: 'refused', reason: 'the fetched window was refused: an eventcourse of L' });
    expect(live.model.relaySplits).toEqual(live.adapted.model.relaySplits);
  }, 120_000);
});

describe('T-K: the live key', () => {
  it('setting the flyover changes the key, with or without a fetched window; clearing it restores the key', async () => {
    for (const populated of [false, true]) {
      const r = await rig({ populated });
      const before = await readyLive(r.loader, r.w.snapshot);
      await saveFlyover(r.w.repo, 0.5);
      const after = await readyLive(r.loader, r.w.snapshot);
      expect(after.sourcing.flyover).toEqual({ state: 'set', hundredths: 50 });
      expect(after.key).not.toBe(before.key);
      await saveFlyover(r.w.repo, undefined);
      const cleared = await readyLive(r.loader, r.w.snapshot);
      expect(cleared.sourcing.flyover).toEqual({ state: 'unset' });
      expect(cleared.key).toBe(before.key);
    }
  }, 120_000);

  it('two equal unset objects give equal keys, and another allowance gives another key', async () => {
    const { snapshot } = await configCWorld().then((w) => { worlds.push(w); return w; });
    const a = liveOf(snapshot, { sourcing: { includeConvertedSwims: false, lcmToScy: null, flyover: { state: 'unset' } } });
    const b = liveOf(snapshot, { sourcing: { flyover: { state: 'unset' }, lcmToScy: null, includeConvertedSwims: false } });
    expect(a.sourcing).not.toBe(b.sourcing);
    expect(a.key).toBe(b.key); // the key order of the object does not matter
    const set = (hundredths: number) => liveOf(snapshot, { sourcing: { includeConvertedSwims: false, lcmToScy: null, flyover: { state: 'set', hundredths } } });
    expect(set(50).key).toBe(set(50).key);
    expect(set(50).key).not.toBe(set(60).key);
    expect(set(50).key).not.toBe(a.key);
    const converted = liveOf(snapshot, { sourcing: { includeConvertedSwims: true, lcmToScy: null, flyover: { state: 'unset' } } });
    expect(converted.key).not.toBe(a.key);
  }, 120_000);

  it('the loader reads the settings fresh each call: two loads of equal settings give equal keys and different sourcing objects', async () => {
    const r = await rig();
    const one = await readyLive(r.loader, r.w.snapshot);
    const two = await readyLive(r.loader, r.w.snapshot);
    expect(one.key).toBe(two.key);
    expect(one.sourcing).not.toBe(two.sourcing);
  }, 120_000);

  it('a window changes the key; so does a different set of window splits', async () => {
    const r = await rig();
    const withWindow = await mergedLive(r);
    r.state.cache.clear();
    const without = await readyLive(r.loader, r.w.snapshot);
    expect(without.key).not.toBe(withWindow.key);
    expect(status58(without)).toBe('record-range');
  }, 120_000);

  it('a window split that no leg uses still changes the key: the relay splits ride in it as [splitId, hundredths] pairs', async () => {
    const r = await rig();
    const one = await mergedLive(r);
    const used = new Set(one.splitWindow.changedLegs.flatMap((c) => (c.after.kind === 'split' ? [c.after.splitId] : [])));
    const k = r.data58.splits.findIndex((x) => !used.has(x.splitId));
    if (k < 0) throw new Error('every window split is used by a leg');
    const bumped: SplitWindowData = { ...r.data58, splits: r.data58.splits.map((x, i) => (i === k ? { ...x, split: { text: formatHundredths(x.split.hundredths + 1), hundredths: x.split.hundredths + 1 } } : x)) };
    r.state.cache.set(r.path58, bumped);
    const two = await readyLive(r.loader, r.w.snapshot);
    expect(two.splitWindow.teams).toEqual(one.splitWindow.teams); // same counts, same rewritten legs
    expect(two.splitWindow.changedLegs).toEqual(one.splitWindow.changedLegs);
    expect(two.key).not.toBe(one.key);
  }, 120_000);

  it('a timeToUse change makes the cached team record-range: the window is looked up by its planned path, not by team id', async () => {
    const r = await rig();
    const live = await mergedLive(r);
    const average: SimSnapshot = { ...r.w.snapshot, settings: { ...r.w.snapshot.settings, timeToUse: 'average' } };
    const changed = await readyLive(r.loader, average);
    expect(r.state.cache.get(r.path58)?.teamId).toBe('58'); // the premise: team 58's window is still in the cache
    expect(status58(changed)).toBe('record-range');
    expect(changed.model.relaySplits.some((s) => s.splitId.startsWith('sw:'))).toBe(false);
    expect(changed.splitWindow.changedLegs).toEqual([]);
    expect(changed.key).not.toBe(live.key);
  }, 120_000);

  it('another window length, no season list, or another season list makes the cached team record-range', async () => {
    const r = await rig();
    await mergedLive(r);
    await saveSplitWindowSeasons(r.w.repo, r.w.meetKey, 3);
    expect(status58(await readyLive(r.loader, r.w.snapshot))).toBe('record-range');
    await saveSplitWindowSeasons(r.w.repo, r.w.meetKey, 2);
    expect(status58(await readyLive(r.loader, r.w.snapshot))).toBe('window');
    r.state.seasons = null;
    expect(status58(await readyLive(r.loader, r.w.snapshot))).toBe('record-range');
    const parsed = parseSeasonChoices(Array.from({ length: 4 }, (_, i) => ({ seasonId: 30 + i, label: `${2024 + i}-${2025 + i}`, startDate: `${2024 + i}-09-01`, endDate: `${2025 + i}-08-31`, isCurrent: i === 3 })));
    if (!parsed.ok) throw new Error(parsed.reason);
    r.state.seasons = parsed; // the current season moved a year: another `to`, another path
    expect(status58(await readyLive(r.loader, r.w.snapshot))).toBe('record-range');
  }, 120_000);

});

/** A repo whose stored flyover row is one `flyoverFromSeconds` refuses. The validator cannot write such a row, so the read is stubbed (a hand-edited or imported row). */
const withBadFlyover = (repo: ConfigCWorld['repo'], value: number = 0.305): ConfigCWorld['repo'] => ({
  ...repo,
  get: (store: string, key: unknown) => (store === 'settings' && key === 'flyoverAllowanceSec'
    ? Promise.resolve({ found: true, value: { key: 'flyoverAllowanceSec', value, rev: 'bad-row', updatedAt: '2026-11-28T00:00:00.000Z' } })
    : (repo.get as (s: string, k: unknown) => Promise<unknown>)(store, key)),
}) as unknown as ConfigCWorld['repo'];

const badLoader = (r: Rig): LiveLoader => createLiveLoader({ repo: async () => withBadFlyover(r.w.repo), currentLabel: () => null, seasons: () => r.state.seasons, windows: () => ({ cache: r.state.cache, refusals: r.state.refusals }) });

describe('B2-2: a stored flyover the engine cannot read is an error that names the setting, never a throw', () => {
  it('the loader returns {kind:error} with a reason that names the flyover, and a good row reads again', async () => {
    const r = await rig();
    for (const value of [0.305, -0.01, Number.NaN]) {
      const loader = createLiveLoader({ repo: async () => withBadFlyover(r.w.repo, value), currentLabel: () => null, seasons: () => r.state.seasons, windows: () => ({ cache: r.state.cache, refusals: r.state.refusals }) });
      const out = await loader(r.w.snapshot);
      if (out.kind !== 'error') throw new Error(`expected error for ${String(value)}, got ${out.kind}`);
      expect(out.reason).toMatch(/^The flyover or sourcing setting could not be read/);
      expect(out.reason).not.toMatch(/roster season/i);
    }
    expect((await r.loader(r.w.snapshot)).kind).toBe('ready');
  }, 120_000);

  it('Save shows it: buildSnapshotRecord and saveSnapshot refuse with the reason and store nothing', async () => {
    const r = await rig();
    const deps = { repo: r.w.repo, loadLive: badLoader(r), solveLp: realSolveLp, now: () => '2026-11-28T12:00:00.000Z', newId: () => 'bad-flyover' };
    const built = await buildSnapshotRecord(r.w.snapshot, 'x', deps);
    if (built.kind !== 'refused') throw new Error('expected refused');
    expect(built.reasons).toHaveLength(1);
    expect(built.reasons[0]).toMatch(/flyover or sourcing setting could not be read/);
    const saved = await saveSnapshot(r.w.snapshot, 'x', deps);
    expect(saved.kind).toBe('refused');
    expect(await r.w.repo.list('lineups')).toEqual([]);
  }, 120_000);
});

describe('B2-1: Accept after a flyover change, and the record of the window', () => {
  it('a bad stored flyover and a changed flyover each block Accept with their own message; with nothing changed Accept records the window', async () => {
    const r = await rig();
    const tagged = await runWorld({ ...r.w, loadLive: r.loader });
    if (tagged.result.kind !== 'improved') throw new Error('expected improved');
    const live = await mergedLive(r);
    expect(tagged.inputs.liveKey).toBe(live.key);
    expect(tagged.inputs.builtUnder.relaySplits).toMatchObject({ kind: 'window', from: '2025-09-01', to: '2027-08-31' });
    const deps = (loadLive: LiveLoader) => ({ repo: r.w.repo, solveLp: realSolveLp, score: nodeScore, loadLive, currentSnapshot: r.w.snapshot, now: () => '2026-11-28T12:00:00.000Z', newId: () => 'lineup-b2' });

    // B2-2: Accept reads the live model again. A setting it cannot read blames the setting, not a roster season, and does not throw.
    const unreadable = await acceptProposal(tagged, new Map(), deps(badLoader(r)));
    if (unreadable.kind !== 'blocked') throw new Error('expected blocked');
    expect(unreadable.reason).toMatch(/flyover or sourcing setting could not be read/);
    expect(unreadable.reason).not.toBe(LIVE_CHANGED);
    expect(unreadable.reason.startsWith(`${MODEL_ERROR_PREFIX} `)).toBe(true);
    expect(unreadable.reason).not.toMatch(/roster season/i);

    // B2-1: the flyover was set after the Run. The key holds the sourcing, so Accept is refused.
    await saveFlyover(r.w.repo, 0.5);
    const changed = await acceptProposal(tagged, new Map(), deps(r.loader));
    expect(changed).toEqual({ kind: 'blocked', reason: LIVE_CHANGED });
    expect(LIVE_CHANGED).toMatch(/flyover/);
    expect(LIVE_CHANGED).toMatch(/relay splits/);
    expect(await r.w.repo.list('lineups')).toEqual([]);

    // The control: with the flyover cleared the same Accept goes through, and the record holds the window and the sourcing of the Run.
    await saveFlyover(r.w.repo, undefined);
    const accepted = await acceptProposal(tagged, new Map(), deps(r.loader));
    expect(accepted.kind).toBe('accepted');
    const stored = await r.w.repo.get('lineups', 'lineup-b2');
    if (!stored.found) throw new Error('Accept stored no lineup');
    expect(stored.value.builtUnder.relaySplits).toEqual(builtUnderOf(live).relaySplits);
    expect(stored.value.builtUnder.sourcing).toEqual({ includeConvertedSwims: false, lcmToScy: null, flyover: { state: 'unset' } });
  }, 400_000);
});

describe('T-S6, the populated-cache half: Score, Chart and parity do not read the window cache or the flyover', () => {
  it('rescoreSimulator, viewOf and the parity report deep-equal their output without a cache; the snapshot is not changed; sourcing is the constant', async () => {
    const r = await rig({ populated: false });
    const opts = { meetKey: 'swimcloud-simulator', snapshotId: 'live-snapshot' };
    const frozen = JSON.stringify(r.w.snapshot);
    const before = rescoreSimulator(r.w.snapshot, opts);
    const viewBefore = viewOf(r.w.snapshot);
    if (before.kind !== 'scored') throw new Error('config C is not scored');

    // Populate the cache, set the flyover, and build the live model (the merge runs).
    r.state.cache.set(r.path58, r.data58);
    await saveFlyover(r.w.repo, 0.5);
    const live = await mergedLive(r);
    expect(live.sourcing.flyover.state).toBe('set');
    expect(live.model.relaySplits).not.toEqual(before.adapted.model.relaySplits); // the premise: the live model is not the raw model

    const after = rescoreSimulator(r.w.snapshot, opts);
    if (after.kind !== 'scored') throw new Error('not scored');
    expect(after).toEqual(before);
    expect(after.parity).toEqual(before.parity);
    expect(after.results).toEqual(before.results);
    expect(after.sourcing).toBe(SIMULATOR_SOURCING);
    expect(viewOf(r.w.snapshot)).toEqual(viewBefore);
    expect(JSON.stringify(r.w.snapshot)).toBe(frozen);
  }, 120_000);
});

describe('builtUnder.relaySplits', () => {
  const lineupWith = (builtUnder: unknown) => setAt(fixtureRecord('lineups', 0), ['builtUnder'], { ...(fixtureRecord('lineups', 0) as { builtUnder: object }).builtUnder, ...(builtUnder as object) });

  it('after a fetched merge it records the window and every team status, and validates', async () => {
    const r = await rig();
    const live = await mergedLive(r);
    const { relaySplits } = builtUnderOf(live);
    expect(relaySplits).toEqual({
      kind: 'window',
      from: '2025-09-01',
      to: '2027-08-31',
      teams: { '58': live.splitWindow.teams[0]?.status, '48': { kind: 'record-range' }, '412': { kind: 'record-range' } },
    });
    expect(live.splitWindow.teams[0]?.status.kind).toBe('window');
    expect(validateRecord('lineups', lineupWith(builtUnderOf(live)))).toEqual([]);
  }, 120_000);

  it('a window with no splits is recorded as window-empty and validates', async () => {
    const r = await rig();
    const body = numericBody('team-58.json') as { swimmers: { relaysplits: unknown[] }[] };
    for (const s of body.swimmers) s.relaysplits = [];
    r.state.cache.set(r.path58, parseOk(body, { teamId: '58', path: r.path58 }));
    const live = await readyLive(r.loader, r.w.snapshot);
    expect(status58(live)).toBe('window-empty');
    const { relaySplits } = builtUnderOf(live);
    if (relaySplits.kind !== 'window') throw new Error('expected a window record');
    expect(relaySplits.teams['58']?.kind).toBe('window-empty');
    expect(validateRecord('lineups', lineupWith(builtUnderOf(live)))).toEqual([]);
  }, 120_000);

  it('a record-range run, and a run whose only window was refused, still write record-range', async () => {
    const r = await rig({ populated: false });
    expect(builtUnderOf(await readyLive(r.loader, r.w.snapshot)).relaySplits).toEqual({ kind: 'record-range' });
    r.state.refusals.set(r.path58, 'an eventcourse of L');
    const refused = await readyLive(r.loader, r.w.snapshot);
    expect(status58(refused)).toBe('refused');
    expect(builtUnderOf(refused).relaySplits).toEqual({ kind: 'record-range' });
    expect(validateRecord('lineups', lineupWith(builtUnderOf(refused)))).toEqual([]);
  }, 120_000);

  it('fetched teams that disagree on the dates cannot be recorded: it throws instead of picking one', async () => {
    const r = await rig();
    const live = await mergedLive(r);
    const t58 = live.splitWindow.teams[0];
    if (t58?.status.kind !== 'window') throw new Error('guard');
    const skewed = { ...live, splitWindow: { ...live.splitWindow, teams: [t58, { teamId: '48', status: { ...t58.status, to: '2027-09-30' } }] } } as LiveModel;
    expect(() => builtUnderOf(skewed)).toThrow(/do not share one date range/);
  }, 120_000);

  it('Save writes the window: the stored snapshot holds the same relaySplits as builtUnderOf', async () => {
    const r = await rig();
    const live = await mergedLive(r);
    const out = await saveSnapshot(r.w.snapshot, 'Window', { repo: r.w.repo, loadLive: r.loader, solveLp: realSolveLp, now: () => '2026-11-28T12:00:00.000Z', newId: () => 'save-window' });
    expect(out.kind).toBe('saved');
    const stored = await r.w.repo.get('lineups', 'save-window');
    if (!stored.found) throw new Error('nothing stored');
    expect(stored.value.builtUnder.relaySplits).toEqual(builtUnderOf(live).relaySplits);
  }, 240_000);
});

describe('buildLiveModel stays pure', () => {
  it('the same input twice gives the same key, and the input snapshot is not changed', async () => {
    const r = await rig();
    const frozen = JSON.stringify(r.w.snapshot);
    const input = { snapshot: r.w.snapshot, choice: { kind: 'simulator-current' } as const, currentLabel: null, stored: emptyStored(), sourcing: SIMULATOR_SOURCING, window: { seasons, n: 2, cache: r.state.cache } };
    const a = buildLiveModel(input);
    const b = buildLiveModel(input);
    if (a.kind !== 'ready' || b.kind !== 'ready') throw new Error('not ready');
    expect(a.live.key).toBe(b.live.key);
    expect(JSON.stringify(r.w.snapshot)).toBe(frozen);
  }, 120_000);
});

describe('the flow and the live loader agree on the path (one stored window length)', () => {
  it('a fetch under a stored length of 3 seasons is found by the live loader; a fetch that ignored the stored length would not be', async () => {
    const w = await configCWorld();
    worlds.push(w);
    await saveFetchPosture(w.repo, 'on-click');
    await saveSplitWindowSeasons(w.repo, w.meetKey, 3);
    const posted: unknown[] = [];
    const flow = createSplitWindowFlow({ post: (m) => { posted.push(m); }, newRunId: () => 'run-e2e', repo: async () => w.repo, seasons: () => seasons });
    const loader = createLiveLoader({ repo: async () => w.repo, currentLabel: () => null, seasons: () => seasons, windows: () => ({ cache: flow.cache(), refusals: flow.refusals() }) });
    expect(status58(await readyLive(loader, w.snapshot))).toBe('record-range'); // nothing fetched yet

    const plan = await flow.fetch({ snapshot: w.snapshot });
    if (plan.kind !== 'requests') throw new Error('not planned');
    expect([plan.from, plan.to]).toEqual(['2024-09-01', '2027-08-31']); // 3 seasons: the stored length, not the default 2
    plan.requests.forEach((q, index) => {
      // `fixtureWindowBody` counts its row ids from 9,000,000 in every call; real row ids are global, so the teams get disjoint ranges here.
      const parsed = numericBody(`team-${q.teamId}.json`) as { swimmers: { indrecords: { id: number }[]; relaysplits: { id: number }[]; relayleadoffs: { id: number }[] }[] };
      for (const sw of parsed.swimmers) for (const row of [...sw.indrecords, ...sw.relaysplits, ...sw.relayleadoffs]) row.id += index * 1_000_000;
      const body = JSON.stringify(parsed);
      flow.handle({ kind: 'fetch-item', runId: 'run-e2e', index, path: fetchPathFor(q.target), finalPath: fetchPathFor(q.target), contentType: 'application/json', body, fetchedAt: '2026-11-28T12:00:00.000Z' });
    });
    flow.handle({ kind: 'fetch-end', runId: 'run-e2e', delivered: plan.requests.length, stopped: null });
    expect(flow.status()).toMatchObject({ kind: 'done', cached: 3, refused: [] });

    const live = await readyLive(loader, w.snapshot);
    expect(live.splitWindow.teams.map((t) => [t.teamId, t.status.kind])).toEqual([['58', 'window'], ['48', 'window'], ['412', 'window']]);
    const st = live.splitWindow.teams[0]?.status;
    if (st?.kind !== 'window') throw new Error('guard');
    expect([st.from, st.to]).toEqual(['2024-09-01', '2027-08-31']);
    // The stored length moves to 2: the 3-season windows are no longer the ones asked for.
    await saveSplitWindowSeasons(w.repo, w.meetKey, 2);
    expect(status58(await readyLive(loader, w.snapshot))).toBe('record-range');
  }, 120_000);
});

describe('one bad merge does not block the meet', () => {
  /** Windows for teams 58 and 48 whose row ids clash: `fixtureWindowBody` counts from 9,000,000 in every call, so both windows hold the same split and leadoff ids. */
  async function clashRig() {
    const r = await rig({ populated: false });
    const paths = plannedPaths(planForSnapshot(r.w.snapshot, seasons, 2));
    const put = (team: string, shift: number): void => {
      const path = paths.get(team) as string;
      const body = numericBody(`team-${team}.json`) as { swimmers: { indrecords: { id: number }[]; relaysplits: { id: number }[]; relayleadoffs: { id: number }[] }[] };
      for (const sw of body.swimmers) for (const row of [...sw.indrecords, ...sw.relaysplits, ...sw.relayleadoffs]) row.id += shift;
      r.state.cache.set(path, parseOk(body, { teamId: team, path }));
    };
    return { r, put };
  }

  it('control: with disjoint row ids both windows merge', async () => {
    const { r, put } = await clashRig();
    put('58', 0);
    put('48', 1_000_000);
    const live = await readyLive(r.loader, r.w.snapshot);
    expect(live.splitWindow.teams.map((t) => [t.teamId, t.status.kind])).toEqual([['58', 'window'], ['48', 'window'], ['412', 'record-range']]);
  }, 120_000);

  it('two windows that share a row id: the live model is ready on the page splits, both teams are refused, the key differs, and the record says record-range', async () => {
    const { r, put } = await clashRig();
    const plain = await readyLive(r.loader, r.w.snapshot);
    put('58', 0);
    put('48', 0);
    const live = await readyLive(r.loader, r.w.snapshot);
    for (const id of ['58', '48']) {
      const st = live.splitWindow.teams.find((t) => t.teamId === id)?.status;
      if (st?.kind !== 'refused') throw new Error(`team ${id} is ${st?.kind}`);
      expect(st.reason).toMatch(/^the relay split windows could not be merged: .*appears twice/);
    }
    expect(live.splitWindow.teams.find((t) => t.teamId === '412')?.status).toEqual({ kind: 'record-range' });
    expect(live.model.relaySplits.some((s) => s.splitId.startsWith('sw:'))).toBe(false);
    expect(live.model).toEqual(plain.model);
    expect(live.splitWindow.changedLegs).toEqual([]);
    expect(live.key).not.toBe(plain.key);
    expect(builtUnderOf(live).relaySplits).toEqual({ kind: 'record-range' });
  }, 120_000);
});

describe('each error names its own cause', () => {
  const base = (w: ConfigCWorld) => ({ meetKey: w.meetKey, teams: [], swimmers: [], tags: [], ownTeamId: '58' });

  it('a bad stored flyover reaches rosterErrorState with no "roster season" text; the Score note and Accept use the same neutral prefix', async () => {
    const r = await rig();
    const out = await badLoader(r)(r.w.snapshot);
    if (out.kind !== 'error') throw new Error('expected error');
    const state = rosterErrorState(base(r.w), out.reason);
    expect(state.error).toBe(`${MODEL_ERROR_PREFIX} ${out.reason}`);
    expect(state.error).toMatch(/flyover or sourcing setting could not be read/);
    expect(`${state.error} ${state.planner?.violations.join(' ')}`).not.toMatch(/roster season/i);
    expect(state.planner?.violations).toEqual([`Session load is pending: ${out.reason}`]);
    // The Score note is built in main.tsx (import-time side effects), so its template is read as text.
    const main = readFileSync(path.join(process.cwd(), 'apps', 'extension', 'src', 'dashboard', 'main.tsx'), 'utf8');
    expect(main).toMatch(/`\$\{MODEL_ERROR_PREFIX\} \$\{out\.reason\}`/);
    expect(main).not.toMatch(/roster season[^\n]*\$\{out\.reason\}/i);
    const accept = readFileSync(path.join(process.cwd(), 'apps', 'extension', 'src', 'dashboard', 'autoBuilderAccept.ts'), 'utf8');
    expect(accept.match(/\$\{MODEL_ERROR_PREFIX\} \$\{(loaded|liveNow)\.reason\}/g)).toHaveLength(2);
  }, 120_000);

  it('a roster-season failure still says "roster season"', async () => {
    const w = await configCWorld();
    worlds.push(w);
    const stored = storedOf({ membership: [rosterRecord('58', PAST, swimmersOf(w.snapshot, '58'), { gender: 'Women' })] });
    const out = buildLiveModel({ snapshot: w.snapshot, choice: { kind: 'season', label: PAST }, currentLabel: CURRENT, stored, sourcing: SIMULATOR_SOURCING });
    if (out.kind !== 'error') throw new Error('expected error');
    expect(out.reason).toMatch(/^The roster season could not be applied: /);
    expect(rosterErrorState(base(w), out.reason).error).toMatch(/roster season/);
  }, 120_000);
});

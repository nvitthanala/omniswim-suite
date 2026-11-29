// @vitest-environment happy-dom
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b sub-slice (c): the "Relay splits" section of the Rosters tab, rendered in happy-dom against a real store (fake-indexeddb) and the real
 * `createSplitWindowFlow`. The live model is a STUB: `loadLive` returns a model built by hand from `tinyMeet()` (SYNTHETIC ids, times and names),
 * with a hand-written `splitWindow`. The tests check what the screen says, not how the merge works (that is `splitMerge`'s own suite).
 */
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { entryKey } from '@omniswim/engine';
import type { Lineup, MeetModel, RelayEntry, RelayLeg, SourcingSettings } from '@omniswim/engine';
import type { SplitWindowTeam, ChangedLeg } from '@omniswim/swimcloud/browser';
import { parseSeasonChoices } from '../apps/extension/src/shared/bridgeSchema';
import type { SimSnapshot } from '../apps/extension/src/shared/bridgeSchema';
import { RosterTab } from '../apps/extension/src/dashboard/rosterTab';
import { createRosterFlow } from '../apps/extension/src/dashboard/rosterFlow';
import { createSplitWindowFlow } from '../apps/extension/src/dashboard/splitWindowFlow';
import type { LiveLoader, LiveModel } from '../apps/extension/src/dashboard/liveModel';
import { orderReadout, parseFlyoverText } from '../apps/extension/src/dashboard/relaySplitsSection';
import { createStorageRepo, openOmniDb } from '../apps/extension/src/storage';
import type { StorageRepo } from '../apps/extension/src/storage';
import { meetKeyForSnapshot } from '../apps/extension/src/dashboard/meetKey';
import { readSetting, readSplitWindowSeasons, saveFetchPosture, saveFlyover, saveSplitWindowSeasons } from '../apps/extension/src/dashboard/settingsStore';
import { freshFactory, sequentialIds, steppingClock } from './helpers/extensionDb';
import { liveOf, numericSnapshot } from './helpers/liveFixtures';
import { MEDLEY, tinyMeet } from './helpers/splitWindowFixtures';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SEASON_ROWS = Array.from({ length: 10 }, (_, i) => {
  const y = 2017 + i;
  return { seasonId: 21 + i, label: `${y}-${y + 1}`, startDate: `${y}-09-01`, endDate: `${y + 1}-08-31`, isCurrent: i === 9 };
});
const parseSeasons = (rows: typeof SEASON_ROWS) => { const p = parseSeasonChoices(rows); if (!p.ok) throw new Error(p.reason); return p; };
const seasons = parseSeasons(SEASON_ROWS);
const snapshot = numericSnapshot('B');
const meetKey = meetKeyForSnapshot(snapshot);

const FLYOVER_30: SourcingSettings = { includeConvertedSwims: false, lcmToScy: null, flyover: { state: 'set', hundredths: 30 } };
const UNSET: SourcingSettings = { includeConvertedSwims: false, lcmToScy: null, flyover: { state: 'unset' } };

/** The tiny meet with names, and leg 3 resting on a flat fly swim (an estimate), leg 4 on no time. */
function stubLive(opts: { sourcing: SourcingSettings; converted?: boolean; splitWindow?: { teams: SplitWindowTeam[]; changedLegs: ChangedLeg[] } }): LiveModel {
  const { model, lineup } = tinyMeet();
  const swims = opts.converted === true
    ? model.swims.map((s) => (s.swimId === 'ind:c2'
      ? { ...s, recordedCourse: 'LCM' as const, recordedTime: { text: '28.10', hundredths: 2810 }, scy: { kind: 'converted' as const, hundredths: 2460, basis: { method: 'swimcloud' as const, displayedText: '28.10' }, estimated: true as const } }
      : s))
    : model.swims;
  const named: MeetModel = {
    ...model,
    swims,
    display: { teams: { '1': { name: 'Tiny Team' } }, swimmers: { a: { name: 'Ann Back' }, b: { name: 'Bea Breast' }, c: { name: 'Cy Fly' }, d: { name: 'Di Free' } } },
  };
  const entry = lineup.entries[0] as RelayEntry;
  const legs = entry.legs.map((leg, i): RelayLeg => (i === 2 ? { ...leg, basis: { kind: 'flyover-estimate', swimId: 'ind:c2' } } : i === 3 ? { ...leg, basis: { kind: 'no-time' } } : leg)) as unknown as RelayEntry['legs'];
  const stubLineup: Lineup = { ...lineup, entries: [{ ...entry, legs }] };
  return { ...liveOf(snapshot), model: named, lineup: stubLineup, sourcing: opts.sourcing, splitWindow: opts.splitWindow ?? { teams: [{ teamId: '1', status: { kind: 'record-range' } }], changedLegs: [] } };
}

let root: Root | null = null;
let container: HTMLElement | null = null;
afterEach(() => { if (root) act(() => root!.unmount()); root = null; container?.remove(); container = null; });

async function mount(opts: { posture?: 'on-click'; seasons?: ReturnType<typeof parseSeasons> | null; snap?: SimSnapshot; live?: (repo: StorageRepo) => Promise<LiveModel>; seed?: (repo: StorageRepo) => Promise<void> } = {}) {
  const db = await openOmniDb({ factory: freshFactory(), now: steppingClock(), newId: sequentialIds('install') });
  const repo = createStorageRepo(db, { now: steppingClock() });
  if (opts.posture) await saveFetchPosture(repo, opts.posture);
  await opts.seed?.(repo);
  const snap = opts.snap ?? snapshot;
  const list = opts.seasons === undefined ? seasons : opts.seasons;
  const posted: { kind: string; runId: string; targets?: readonly { from?: string; to?: string; teamId: string }[] }[] = [];
  let n = 0;
  const flow = createRosterFlow({ post: () => undefined, newRunId: () => 'roster-run', repo: async () => repo });
  if (list) flow.setSeasons(list);
  const splitFlow = createSplitWindowFlow({ post: (m) => void posted.push(m as never), newRunId: () => `split-${++n}`, repo: async () => repo, seasons: () => list });
  // The stub reads the sourcing from the store, as the real loader does, so a saved flyover shows on the next load.
  let loads = 0;
  const loadLive: LiveLoader = async () => {
    loads += 1;
    const sec = await readSetting(repo, 'flyoverAllowanceSec');
    const base = opts.live ? await opts.live(repo) : stubLive({ sourcing: sec === undefined ? UNSET : { ...UNSET, flyover: { state: 'set', hundredths: Math.round(sec * 100) } } });
    return { kind: 'ready', live: base };
  };
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => { root!.render(React.createElement(RosterTab, { snapshot: snap, flow, repoForMeet: async () => repo, active: true, splitWindowFlow: splitFlow, loadLive })); });
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  const q = <T extends Element = HTMLElement>(id: string): T | null => container!.querySelector<T>(`[data-testid="${id}"]`);
  const until = (check: () => void): Promise<void> => vi.waitFor(async () => { await act(async () => { await new Promise((r) => setTimeout(r, 15)); }); check(); }, { timeout: 4000, interval: 10 });
  const type = async (id: string, value: string): Promise<void> => {
    const input = q<HTMLInputElement>(id)!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!;
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const click = async (id: string): Promise<void> => { await act(async () => { q<HTMLButtonElement>(id)!.click(); }); };
  return { repo, flow: splitFlow, posted, q, until, type, click, loads: () => loads };
}

describe('the Relay splits section: flyover', () => {
  it('saves a number, clears on blank, treats 0 as a set value, and shows a RangeError without changing the stored value', async () => {
    const t = await mount();
    expect(t.q('relay-flyover-current')!.textContent).toContain('Current flyover: not set');
    expect(t.q<HTMLInputElement>('relay-flyover')!.value).toBe('');
    // The one plain line of explanation is always there.
    expect(t.q('relay-splits')!.textContent).toContain('The flyover is the time taken off a flat-start swim to estimate a flying relay leg. With no flyover, a leg without a flying split has no time.');

    await t.type('relay-flyover', '0.3');
    await t.click('relay-flyover-save');
    await t.until(() => expect(t.q('relay-flyover-current')!.textContent).toContain('Current flyover: 0.30 s'));
    expect(await readSetting(t.repo, 'flyoverAllowanceSec')).toBe(0.3);

    // A negative number: the engine's RangeError message is shown, the stored value stays, and the screen still says 0.30 s.
    await t.type('relay-flyover', '-1');
    await t.click('relay-flyover-save');
    await t.until(() => expect(t.q('relay-flyover-error')).not.toBeNull());
    expect(t.q('relay-flyover-error')!.textContent).toMatch(/Not saved: .*negative/);
    expect(await readSetting(t.repo, 'flyoverAllowanceSec')).toBe(0.3);
    expect(t.q('relay-flyover-current')!.textContent).toContain('Current flyover: 0.30 s');

    // A typo is refused too (it is not read as 1.2).
    await t.type('relay-flyover', '1.2x');
    await t.click('relay-flyover-save');
    await t.until(() => expect(t.q('relay-flyover-error')!.textContent).toMatch(/"1\.2x" is not a number of seconds/));
    expect(await readSetting(t.repo, 'flyoverAllowanceSec')).toBe(0.3);

    // More than two decimals is the engine's RangeError.
    await t.type('relay-flyover', '0.255');
    await t.click('relay-flyover-save');
    await t.until(() => expect(t.q('relay-flyover-error')!.textContent).toMatch(/hundredths/));
    expect(await readSetting(t.repo, 'flyoverAllowanceSec')).toBe(0.3);

    // 0 is a set value, not "unset".
    await t.type('relay-flyover', '0');
    await t.click('relay-flyover-save');
    await t.until(() => expect(t.q('relay-flyover-current')!.textContent).toContain('Current flyover: 0.00 s'));
    expect(await readSetting(t.repo, 'flyoverAllowanceSec')).toBe(0);
    expect(t.q('relay-flyover-error')).toBeNull();

    // Blank clears it.
    await t.type('relay-flyover', '   ');
    await t.click('relay-flyover-save');
    await t.until(() => expect(t.q('relay-flyover-current')!.textContent).toContain('Current flyover: not set'));
    expect(await readSetting(t.repo, 'flyoverAllowanceSec')).toBeUndefined();
  });

  it('parseFlyoverText: blank is unset, 0 is 0, a typo throws RangeError', () => {
    expect(parseFlyoverText('')).toBeUndefined();
    expect(parseFlyoverText('  ')).toBeUndefined();
    expect(parseFlyoverText('0')).toBe(0);
    expect(parseFlyoverText(' 0.25 ')).toBe(0.25);
    for (const bad of ['abc', '1.2x', '0x10', '1e1', '1,5', '.']) expect(() => parseFlyoverText(bad), bad).toThrow(RangeError);
  });

  it('shows a stored flyover that was set earlier', async () => {
    const t = await mount({ seed: (repo) => saveFlyover(repo, 0.25) });
    await t.until(() => expect(t.q('relay-flyover-current')!.textContent).toContain('Current flyover: 0.25 s'));
    expect(t.q<HTMLInputElement>('relay-flyover')!.value).toBe('0.25');
  });
});

describe('the Relay splits section: window length and fetch', () => {
  it('the length is stored per meet when chosen, and Fetch stores it before the run starts (the run uses the stored length)', async () => {
    const t = await mount({ posture: 'on-click' });
    const select = t.q<HTMLSelectElement>('relay-seasons')!;
    expect(select.value).toBe('2');
    await act(async () => { select.value = '3'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    await t.until(() => expect(t.q<HTMLSelectElement>('relay-seasons')!.value).toBe('3'));
    expect(await readSplitWindowSeasons(t.repo, meetKey)).toBe(3);
    expect(await readSplitWindowSeasons(t.repo, 'another-meet')).toBe(2);

    // Another context changes the stored length behind the screen. Fetch writes the length on screen first, so the run asks for 3 seasons.
    await saveSplitWindowSeasons(t.repo, meetKey, 1);
    await t.click('relay-fetch');
    await t.until(() => expect(t.posted).toHaveLength(1));
    expect(await readSplitWindowSeasons(t.repo, meetKey)).toBe(3);
    expect(t.posted[0]!.kind).toBe('fetch-run');
    expect(t.posted[0]!.targets![0]).toMatchObject({ from: '2024-09-01', to: '2027-08-31' });
    expect(t.q<HTMLButtonElement>('relay-fetch')!.disabled).toBe(true); // a run is going
    expect(t.q('relay-cancel')).not.toBeNull();
    expect(t.q('relay-run')!.textContent).toMatch(/Fetching: 0 of \d+ received/);
    await act(async () => { t.q<HTMLButtonElement>('relay-cancel')!.click(); });
    expect(t.posted.map((m) => m.kind)).toEqual(['fetch-run', 'fetch-cancel']);
  });

  it('with no season list, Fetch is disabled with the reason, and nothing is posted', async () => {
    const t = await mount({ posture: 'on-click', seasons: null });
    const button = t.q<HTMLButtonElement>('relay-fetch')!;
    expect(button.disabled).toBe(true);
    expect(button.title).toBe('Season list not loaded; reload');
    expect(t.q('relay-no-seasons')!.textContent).toContain('Season list not loaded; reload');
    await act(async () => { button.click(); });
    expect(t.posted).toEqual([]);
  });

  it('same-as-page: the returned plan is shown and nothing is posted', async () => {
    // The window for 2 seasons is 2025-09-01 to 2027-08-31. A snapshot whose own record range is that window needs no fetch.
    const same = { ...snapshot, settings: { ...snapshot.settings, dateToUse: 'season', startSeason: '2025-09-01', endSeason: '2027-08-31' } } as SimSnapshot;
    const t = await mount({ posture: 'on-click', snap: same });
    await t.click('relay-fetch');
    await t.until(() => expect(t.q('relay-plan')).not.toBeNull());
    expect(t.q('relay-plan')!.textContent).toBe('The page already shows these seasons; nothing to fetch.');
    expect(t.posted).toEqual([]);
    expect(t.q<HTMLButtonElement>('relay-fetch')!.textContent).toBe('Fetch splits');
  });

  it('a refused plan shows its reason, and nothing is posted', async () => {
    const one = parseSeasons(SEASON_ROWS.slice(-1));
    const t = await mount({ posture: 'on-click', seasons: one });
    await t.click('relay-fetch');
    await t.until(() => expect(t.q('relay-plan')).not.toBeNull());
    expect(t.q('relay-plan')!.textContent).toMatch(/^Nothing was requested: SwimCloud's season list has 1 season up to 2026-2027, fewer than the 2 asked for\.$/);
    expect(t.posted).toEqual([]);
  });

  it('fetching off: the click starts no run, and the message names the existing box by its label', async () => {
    const t = await mount(); // posture defaults to off
    const button = t.q<HTMLButtonElement>('relay-fetch')!;
    expect(button.disabled).toBe(false);
    await t.click('relay-fetch');
    await t.until(() => expect(t.q('relay-run')!.getAttribute('data-status')).toBe('failed'));
    expect(t.posted).toEqual([]);
    expect(t.q('relay-run')!.textContent).toBe('Fetching is off. Tick "Allow these requests when I click Fetch" above, then click Fetch again.');
    // The box it names is the one in the Rosters tab, and the section adds no box of its own.
    expect(t.q('roster-posture')).not.toBeNull();
    expect(t.q('relay-splits')!.querySelector('input[type="checkbox"]')).toBeNull();
    // Once the box is ticked, the old failure is not shown any more.
    await act(async () => { t.q<HTMLInputElement>('roster-posture')!.click(); });
    await t.until(() => expect(t.q('relay-run')!.textContent).toBe(''));
  });
});

describe('the Relay splits section: what the merge did', () => {
  const entry = (tinyMeet().lineup.entries[0] as RelayEntry);
  const key = entryKey(entry);
  const counts = { from: '2025-09-01', to: '2027-08-31', splits: 4, leadoffs: 2, skippedLeadoffs: 1, removedLeadoffs: 3, keptLeadoffs: [] as string[], keptSplits: [] as string[] };
  const splitWindow = {
    teams: [
      { teamId: '1', status: { kind: 'record-range' } },
      { teamId: '2', status: { kind: 'window', ...counts, keptLeadoffs: ['leadoff:c4'], keptSplits: ['split:12'] } },
      { teamId: '3', status: { kind: 'window-empty', ...counts, splits: 0, leadoffs: 0 } },
      { teamId: '4', status: { kind: 'refused', reason: 'the relay split windows could not be merged: two windows share row 900' } },
    ] satisfies SplitWindowTeam[],
    changedLegs: [
      { entryKey: key, teamId: '1', eventKey: MEDLEY, leg: 3, swimmerId: 'c', before: { kind: 'split', splitId: 'split:12' }, beforeHundredths: 2400, after: { kind: 'flyover-estimate', swimId: 'ind:c2' }, afterHundredths: 2430 },
      { entryKey: key, teamId: '1', eventKey: MEDLEY, leg: 4, swimmerId: 'd', before: { kind: 'split', splitId: 'split:13' }, beforeHundredths: 2200, after: { kind: 'no-time' }, afterHundredths: null },
      { entryKey: key, teamId: '1', eventKey: MEDLEY, leg: 2, swimmerId: 'b', before: { kind: 'split', splitId: 'split:11' }, beforeHundredths: 2800, after: { kind: 'split', splitId: 'win:1' }, afterHundredths: 2840 },
    ] satisfies ChangedLeg[],
  };

  it('shows one row per team: record range, window with counts, kept page data, empty window, and a refusal with its reason', async () => {
    const t = await mount({ live: async () => stubLive({ sourcing: FLYOVER_30, splitWindow }) });
    await t.until(() => expect(t.q('relay-teams')).not.toBeNull());
    expect(t.q('relay-team-1')!.getAttribute('data-status')).toBe('record-range');
    expect(t.q('relay-team-1')!.textContent).toContain("Using the page's own record range");
    expect(t.q('relay-team-1')!.textContent).toContain('Tiny Team');
    const w = t.q('relay-team-2')!.textContent!;
    expect(w).toContain('Window 2025-09-01 to 2027-08-31: 4 splits and 2 leadoffs added.');
    expect(w).toContain('1 leadoff skipped (the page has the same time). 3 page leadoffs removed.');
    expect(w).toContain('Page splits still used by the page lineup: split:12.');
    expect(w).toContain('Page leadoffs still used by the page lineup: leadoff:c4.');
    expect(w).toContain('Team 2 (name not loaded)');
    const empty = t.q('relay-team-3')!;
    expect(empty.getAttribute('data-status')).toBe('window-empty');
    expect(empty.textContent).toContain('no splits found in this window. SwimCloud answered, and the answer was empty.');
    expect(empty.querySelector('[role="alert"]')).toBeNull(); // a verified empty is not an error
    const refused = t.q('relay-team-4')!;
    expect(refused.getAttribute('data-status')).toBe('refused');
    expect(refused.textContent).toContain('The window is not used: the relay split windows could not be merged: two windows share row 900.');
    expect(refused.querySelector('[role="alert"]')).not.toBeNull();
  });

  it('lists each changed leg: relay, leg, swimmer, before, after, "est." on an estimate, and "no time"', async () => {
    const t = await mount({ live: async () => stubLive({ sourcing: FLYOVER_30, splitWindow }) });
    await t.until(() => expect(t.q('relay-changed')).not.toBeNull());
    const cells = (leg: number): string[] => [...t.q(`relay-changed-${key}-${leg}`)!.querySelectorAll('th,td')].map((c) => c.textContent ?? '');
    expect(cells(3)).toEqual([`Tiny Team, ${MEDLEY} A`, '3', 'Cy Fly', '24.00 (page split)', 'est. 24.30 (flat swim time minus the flyover)']);
    expect(cells(4).slice(1)).toEqual(['4', 'Di Free', '22.00 (page split)', 'no time']);
    expect(cells(2).slice(1)).toEqual(['2', 'Bea Breast', '28.00 (page split)', '28.40 (window split)']);
  });
});

describe('the Relay splits section: the live relays', () => {
  const readoutOf = (t: Awaited<ReturnType<typeof mount>>, k: string, leg: number): string => t.q(`relay-leg-${k}-${leg}`)!.textContent ?? '';
  const key = entryKey(tinyMeet().lineup.entries[0] as RelayEntry);

  it('a flyover leg shows "est.", the flat time and the allowance; a leg with no time shows "no split"; the total says it includes an estimate', async () => {
    const t = await mount({ live: async () => stubLive({ sourcing: FLYOVER_30 }) });
    await t.until(() => expect(t.q(`relay-entry-${key}`)).not.toBeNull());
    expect(readoutOf(t, key, 1)).toBe('Ann Back: 25.00 (flat-start swim)');
    expect(readoutOf(t, key, 2)).toBe('Bea Breast: 28.00 (relay split)');
    // 24.60 flat minus 0.30 flyover is 24.30.
    expect(readoutOf(t, key, 3)).toBe('Cy Fly: est. 24.30 (flat swim 24.60 in yards, minus a flyover of 0.30 s)');
    expect(readoutOf(t, key, 4)).toBe('Di Free: no split.');
    expect(t.q(`relay-leg-${key}-3`)!.querySelector('abbr.osx-est')!.textContent).toBe('est.');
    expect(t.q(`relay-entry-${key}`)!.querySelector('[data-testid="relay-total"]')!.textContent).toBe('no total'); // leg 4 has no time
  });

  it('a total that rests on an estimate carries "est." and says so', async () => {
    const live = stubLive({ sourcing: FLYOVER_30 });
    const entry = live.lineup.entries[0] as RelayEntry;
    const legs = entry.legs.map((l, i): RelayLeg => (i === 3 ? { ...l, basis: { kind: 'split', splitId: 'split:13' } } : l)) as unknown as RelayEntry['legs'];
    const t = await mount({ live: async () => ({ ...live, lineup: { ...live.lineup, entries: [{ ...entry, legs }] } }) });
    await t.until(() => expect(t.q(`relay-entry-${key}`)).not.toBeNull());
    // 25.00 + 28.00 + 24.30 + 22.00 = 99.30 (1:39.30)
    expect(t.q(`relay-entry-${key}`)!.querySelector('[data-testid="relay-total"]')!.textContent).toBe('est. 1:39.30 (includes an estimate)');
  });

  it('with no flyover, a flyover leg shows "no split" and says why', async () => {
    const t = await mount({ live: async () => stubLive({ sourcing: UNSET }) });
    await t.until(() => expect(t.q(`relay-entry-${key}`)).not.toBeNull());
    expect(readoutOf(t, key, 3)).toBe('Cy Fly: no split. The flyover is not set, so a flat swim cannot give an estimate.');
    expect(t.q(`relay-leg-${key}-3`)!.querySelector('abbr.osx-est')).toBeNull();
    expect(t.q('relay-splits')!.textContent).not.toMatch(/est\. 24\.\d\d/);
  });

  it('a flyover leg on a converted flat swim shows both the recorded time and the yards time', async () => {
    const t = await mount({ live: async () => stubLive({ sourcing: { ...FLYOVER_30, includeConvertedSwims: true }, converted: true }) });
    await t.until(() => expect(t.q(`relay-entry-${key}`)).not.toBeNull());
    const text = readoutOf(t, key, 3);
    expect(text).toContain('est. 24.30');
    expect(text).toContain('The flat swim is itself converted: 28.10 recorded in long course meters (LCM), 24.60 in yards.');
    expect(t.q(`relay-leg-${key}-3`)!.querySelector('abbr.osx-est')).not.toBeNull();
  });

  it('puts the own team first', () => {
    const row = (teamId: string) => ({ entryKey: teamId, teamId, gender: 'Men', eventKey: MEDLEY, total: null, legs: [] }) as never;
    const out = orderReadout([row('1'), row('2'), row('3')], '3');
    expect(out.map((r) => r.teamId)).toEqual(['3', '1', '2']);
    expect(orderReadout([row('1'), row('2')], undefined).map((r) => r.teamId)).toEqual(['1', '2']);
  });
});

describe('the Relay splits section: a roster change in the same tab', () => {
  it('reads the live model again when the roster season changes (the relays shown must match what Build and Plan use)', async () => {
    const t = await mount({ posture: 'on-click' });
    const before = t.loads();
    expect(before).toBeGreaterThan(0);
    const select = t.q<HTMLSelectElement>('roster-season')!;
    await act(async () => { select.value = '2025-2026'; select.dispatchEvent(new Event('change', { bubbles: true })); });
    await t.until(() => expect(t.loads()).toBeGreaterThan(before));
  });

  it('the refused-window reason does not get a doubled period', async () => {
    const live = stubLive({ sourcing: FLYOVER_30, splitWindow: { teams: [{ teamId: '1', status: { kind: 'refused', reason: 'the fetched window was refused: not JSON.' } }], changedLegs: [] } });
    const t = await mount({ live: async () => live });
    await t.until(() => expect(t.q('relay-team-1')).not.toBeNull());
    expect(t.q('relay-team-1')!.textContent).toContain("The window is not used: the fetched window was refused: not JSON. The page's own splits stay.");
  });
});

describe('the Rosters tab copy', () => {
  it('says that Save, saving a lineup and Accept record the chosen roster season', async () => {
    const t = await mount();
    expect(t.q('roster-recorded')!.textContent).toBe('Save, saving a lineup and Accept record the roster season you chose here.');
    // The existing guard on the tab: no stale preview wording anywhere, the new section included.
    expect(container!.textContent).not.toMatch(/preview|not applied|Nothing is removed/i);
  });

  it('the section is absent when the tab gets no split window flow', async () => {
    const db = await openOmniDb({ factory: freshFactory(), now: steppingClock(), newId: sequentialIds('install') });
    const repo = createStorageRepo(db, { now: steppingClock() });
    const flow = createRosterFlow({ post: () => undefined, newRunId: () => 'r', repo: async () => repo });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => { root!.render(React.createElement(RosterTab, { snapshot, flow, repoForMeet: async () => repo, active: true })); });
    expect(container.querySelector('[data-testid="relay-splits"]')).toBeNull();
  });
});

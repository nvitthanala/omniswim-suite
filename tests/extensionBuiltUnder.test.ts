/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b b1 (plans/2026-10-25/D7-F1_3B-SPEC.md sections 1 and 3, amendments 7 and 12): the `builtUnder` fields a saved lineup records, the
 * flyover and window settings, and `readLiveSourcing`.
 *
 *  T-B   every v1 and v2 fixture lineup validates and has none of the three keys; each bad field fails at its exact path
 *  T-F   the flyover validator reads like `flyoverFromSeconds`; an absent row reads as unset, never 0
 *  type  the persisted unions and the swimcloud types are assignable in both directions
 *
 * The window statuses in the last block come from a real `mergeSplitWindows` over a SYNTHETIC window (`tests/helpers/splitWindowFixtures.ts`).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { flyoverFromSeconds } from '@omniswim/engine';
import { mergeSplitWindows } from '@omniswim/swimcloud/browser';
import type { SplitWindowStatus, TeamRosterStatus } from '@omniswim/swimcloud/browser';
import { validateRecord } from '../apps/extension/src/storage/validate';
import { createStorageRepo, openOmniDb } from '../apps/extension/src/storage';
import type { RelaySplitTeamStatus, RosterTeamStatus, StorageRepo } from '../apps/extension/src/storage';
import {
  clearSetting,
  readIncludeConverted,
  readLiveSourcing,
  readSetting,
  readSplitWindowSeasons,
  saveFlyover,
  saveIncludeConverted,
  saveSplitWindowSeasons,
} from '../apps/extension/src/dashboard/settingsStore';
import { freshFactory, steppingClock } from './helpers/extensionDb';
import { fixtureRecord, fixtureRecords, removeAt, setAt } from './helpers/extensionRecords';
import { adaptedConfigA, fixtureWindowBody, parseOk, UNSET } from './helpers/splitWindowFixtures';

const NEW_KEYS = ['sourcing', 'rosterSeason', 'relaySplits'] as const;
const paths = (record: unknown): string[] => validateRecord('lineups', record).map((i) => i.path);
const messages = (record: unknown): string[] => validateRecord('lineups', record).map((i) => i.message);

const counts = { from: '2024-09-01', to: '2026-08-31', splits: 4, leadoffs: 3, skippedLeadoffs: 1, removedLeadoffs: 2, keptLeadoffs: ['leadoff:7'], keptSplits: ['split:9'] };
const sourcing = { includeConvertedSwims: false, lcmToScy: null, flyover: { state: 'unset' } };
const withBuiltUnder = (extra: Record<string, unknown>) => setAt(fixtureRecord('lineups', 0), ['builtUnder'], { ...(fixtureRecord('lineups', 0) as { builtUnder: object }).builtUnder, ...extra });

describe('T-B: builtUnder.sourcing, rosterSeason and relaySplits', () => {
  it('every v1 and v2 fixture lineup validates and has none of the three keys: an absent field is "not recorded"', () => {
    let seen = 0;
    for (const version of [1, 2]) {
      for (const record of fixtureRecords<{ builtUnder: Record<string, unknown> }>('lineups', version)) {
        expect(validateRecord('lineups', record)).toEqual([]);
        for (const key of NEW_KEYS) expect(Object.hasOwn(record.builtUnder, key)).toBe(false);
        seen += 1;
      }
    }
    expect(seen).toBeGreaterThanOrEqual(2);
  });

  it('accepts a record that writes all three fields, in every arm', () => {
    const arms = [
      { sourcing, rosterSeason: { kind: 'simulator-current' }, relaySplits: { kind: 'record-range' } },
      { sourcing: { ...sourcing, includeConvertedSwims: true, flyover: { state: 'set', hundredths: 25 } }, rosterSeason: { kind: 'season', label: '2025-2026', teams: { '58': 'members', '48': 'not-loaded', '9': 'verified-empty', '1': 'id-join-suspect' } }, relaySplits: { kind: 'window', from: '2024-09-01', to: '2026-08-31', teams: { '58': { kind: 'window', ...counts }, '48': { kind: 'window-empty', ...counts, splits: 0 }, '412': { kind: 'record-range' }, '7': { kind: 'refused', reason: 'x' } } } },
      { sourcing, rosterSeason: { kind: 'season', label: '2025-2026', teams: {} }, relaySplits: { kind: 'window', from: '2026-01-01', to: '2026-01-01', teams: {} } },
    ];
    for (const arm of arms) expect(validateRecord('lineups', withBuiltUnder(arm))).toEqual([]);
  });

  it('each field is optional on its own, so a field made required would break the fixtures', () => {
    for (const key of NEW_KEYS) {
      const one = { sourcing, rosterSeason: { kind: 'simulator-current' }, relaySplits: { kind: 'record-range' } }[key];
      expect(validateRecord('lineups', withBuiltUnder({ [key]: one }))).toEqual([]);
    }
  });

  it('refuses a lcmToScy that is not null, with the F1.2 message, at its path', () => {
    const bad = withBuiltUnder({ sourcing: { ...sourcing, lcmToScy: { kind: 'table' } } });
    expect(paths(bad)).toEqual(['$.builtUnder.sourcing.lcmToScy']);
    expect(messages(bad)).toEqual(['F1.2: needs checkProvenanceSources']);
    expect(paths(withBuiltUnder({ sourcing: removeAt(sourcing, ['lcmToScy']) }))).toEqual(['$.builtUnder.sourcing.lcmToScy']);
  });

  const windowStatus = (over: Record<string, unknown> = {}) => ({ kind: 'window', ...counts, ...over });
  const windowSplits = (teams: Record<string, unknown>, over: Record<string, unknown> = {}) => ({ kind: 'window', from: '2024-09-01', to: '2026-08-31', teams, ...over });
  const cases: readonly (readonly [string, Record<string, unknown>, string])[] = [
    ['an unknown builtUnder key', { extra: 1 }, '$.builtUnder.extra'],
    ['sourcing: includeConvertedSwims not a boolean', { sourcing: { ...sourcing, includeConvertedSwims: 'no' } }, '$.builtUnder.sourcing.includeConvertedSwims'],
    ['sourcing: an unknown key', { sourcing: { ...sourcing, extra: 1 } }, '$.builtUnder.sourcing.extra'],
    ['sourcing: an unknown flyover state', { sourcing: { ...sourcing, flyover: { state: 'maybe' } } }, '$.builtUnder.sourcing.flyover.state'],
    ['sourcing: an unset flyover with hundredths', { sourcing: { ...sourcing, flyover: { state: 'unset', hundredths: 0 } } }, '$.builtUnder.sourcing.flyover.hundredths'],
    ['sourcing: a set flyover with no hundredths', { sourcing: { ...sourcing, flyover: { state: 'set' } } }, '$.builtUnder.sourcing.flyover.hundredths'],
    ['sourcing: negative hundredths', { sourcing: { ...sourcing, flyover: { state: 'set', hundredths: -1 } } }, '$.builtUnder.sourcing.flyover.hundredths'],
    ['sourcing: fractional hundredths', { sourcing: { ...sourcing, flyover: { state: 'set', hundredths: 0.5 } } }, '$.builtUnder.sourcing.flyover.hundredths'],
    ['rosterSeason: an unknown kind', { rosterSeason: { kind: 'past' } }, '$.builtUnder.rosterSeason.kind'],
    ['rosterSeason: simulator-current with a label', { rosterSeason: { kind: 'simulator-current', label: '2025-2026' } }, '$.builtUnder.rosterSeason.label'],
    ['rosterSeason: a season with no teams', { rosterSeason: { kind: 'season', label: '2025-2026' } }, '$.builtUnder.rosterSeason.teams'],
    ['rosterSeason: a label of 2025-26', { rosterSeason: { kind: 'season', label: '2025-26', teams: {} } }, '$.builtUnder.rosterSeason.label'],
    ['rosterSeason: a team status that is not one', { rosterSeason: { kind: 'season', label: '2025-2026', teams: { '58': 'present' } } }, '$.builtUnder.rosterSeason.teams.58'],
    ['relaySplits: an unknown kind', { relaySplits: { kind: 'wide' } }, '$.builtUnder.relaySplits.kind'],
    ['relaySplits: record-range with dates', { relaySplits: { kind: 'record-range', from: '2024-09-01' } }, '$.builtUnder.relaySplits.from'],
    ['relaySplits: a window with no teams', { relaySplits: { kind: 'window', from: '2024-09-01', to: '2026-08-31' } }, '$.builtUnder.relaySplits.teams'],
    ['relaySplits: a date that does not exist', { relaySplits: windowSplits({}, { from: '2026-02-30' }) }, '$.builtUnder.relaySplits.from'],
    ['relaySplits: a date in another form', { relaySplits: windowSplits({}, { to: '2026-8-31' }) }, '$.builtUnder.relaySplits.to'],
    ['relaySplits: from after to', { relaySplits: windowSplits({}, { from: '2026-09-01' }) }, '$.builtUnder.relaySplits.from'],
    ['team status: an unknown kind', { relaySplits: windowSplits({ '58': { kind: 'gone' } }) }, '$.builtUnder.relaySplits.teams.58.kind'],
    ['team status: record-range with a key', { relaySplits: windowSplits({ '58': { kind: 'record-range', splits: 0 } }) }, '$.builtUnder.relaySplits.teams.58.splits'],
    ['team status: refused with no reason', { relaySplits: windowSplits({ '58': { kind: 'refused' } }) }, '$.builtUnder.relaySplits.teams.58.reason'],
    ['team status: refused with a blank reason', { relaySplits: windowSplits({ '58': { kind: 'refused', reason: ' ' } }) }, '$.builtUnder.relaySplits.teams.58.reason'],
    ['team status: a window with an unknown key', { relaySplits: windowSplits({ '58': windowStatus({ extra: 1 }) }) }, '$.builtUnder.relaySplits.teams.58.extra'],
    ['team status: a window, from after to', { relaySplits: windowSplits({ '58': windowStatus({ from: '2027-01-01' }) }) }, '$.builtUnder.relaySplits.teams.58.from'],
    ['team status: a window, a date that does not exist', { relaySplits: windowSplits({ '58': windowStatus({ to: '2025-13-01' }) }) }, '$.builtUnder.relaySplits.teams.58.to'],
    ...(['splits', 'leadoffs', 'skippedLeadoffs', 'removedLeadoffs'] as const).flatMap((k) =>
      [-1, 1.5, '3'].map((bad) => [`team status: ${k} of ${JSON.stringify(bad)}`, { relaySplits: windowSplits({ '58': windowStatus({ [k]: bad }) }) }, `$.builtUnder.relaySplits.teams.58.${k}`] as const)),
    ['team status: keptLeadoffs not a list', { relaySplits: windowSplits({ '58': windowStatus({ keptLeadoffs: 'leadoff:7' }) }) }, '$.builtUnder.relaySplits.teams.58.keptLeadoffs'],
    ['team status: a blank keptSplits id', { relaySplits: windowSplits({ '58': windowStatus({ keptSplits: ['split:1', ''] }) }) }, '$.builtUnder.relaySplits.teams.58.keptSplits[1]'],
    ['team status: a window-empty with no keptSplits key', { relaySplits: windowSplits({ '58': (({ keptSplits: _k, ...rest }) => ({ ...rest, kind: 'window-empty' }))(windowStatus()) }) }, '$.builtUnder.relaySplits.teams.58.keptSplits'],
  ];
  it.each(cases)('%s fails at its exact path', (_name, extra, path) => {
    expect(paths(withBuiltUnder(extra))).toEqual([path]);
  });

  it('a status listing every key of the swimcloud SplitWindowStatus: each key is required, so a dropped key fails', () => {
    for (const key of Object.keys(counts)) {
      const bad = withBuiltUnder({ relaySplits: windowSplits({ '58': removeAt(windowStatus(), [key]) }) });
      expect(paths(bad)).toEqual([`$.builtUnder.relaySplits.teams.58.${key}`]);
    }
  });

  it('a status from a real merge (window, window-empty, record-range, refused) validates under relaySplits', () => {
    const A = adaptedConfigA();
    const data = parseOk(fixtureWindowBody('team-58.json'), { teamId: '58' });
    const merged = mergeSplitWindows({ model: A.adapted.model, lineup: A.adapted.lineup }, A.swimmerIdsByTeam, new Map([['58', data]]), UNSET);
    const teams = Object.fromEntries(merged.teams.map((t) => [t.teamId, t.status]));
    expect(teams['58']?.kind).toBe('window');
    expect(teams['48']?.kind).toBe('record-range');
    const empty = mergeSplitWindows({ model: A.adapted.model, lineup: A.adapted.lineup }, A.swimmerIdsByTeam, new Map([['58', { ...data, splits: [] }]]), UNSET);
    const emptyTeams = Object.fromEntries(empty.teams.map((t) => [t.teamId, t.status]));
    expect(emptyTeams['58']?.kind).toBe('window-empty');
    // A swimmer set that differs from the page's is refused: drop one id of team 58.
    const fewer = new Map(A.swimmerIdsByTeam);
    fewer.set('58', new Set([...(A.swimmerIdsByTeam.get('58') ?? [])].slice(1)));
    const refused = mergeSplitWindows({ model: A.adapted.model, lineup: A.adapted.lineup }, fewer, new Map([['58', data]]), UNSET);
    expect(refused.teams.find((t) => t.teamId === '58')?.status.kind).toBe('refused');
    const all = [teams, emptyTeams, Object.fromEntries(refused.teams.map((t) => [t.teamId, t.status]))];
    for (const t of all) {
      const record = withBuiltUnder({ relaySplits: windowSplits(JSON.parse(JSON.stringify(t)) as Record<string, unknown>, { from: counts.from, to: counts.to }) });
      expect(validateRecord('lineups', record), JSON.stringify(t)).toEqual([]);
    }
  });
});

describe('the persisted unions and the swimcloud types are assignable in both directions', () => {
  type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
  // A missing or extra key makes one direction fail, and `tsc -p tests/tsconfig.json` (npm run lint) reports it.
  const status: Equal<SplitWindowStatus, RelaySplitTeamStatus> = true;
  const roster: Equal<TeamRosterStatus, RosterTeamStatus> = true;
  const toStorage = (s: SplitWindowStatus): RelaySplitTeamStatus => s;
  const toSwimcloud = (s: RelaySplitTeamStatus): SplitWindowStatus => s;
  const rosterToStorage = (s: TeamRosterStatus): RosterTeamStatus => s;
  const rosterToSwimcloud = (s: RosterTeamStatus): TeamRosterStatus => s;
  it('compiles in both directions (checked by tsc), and the functions are identities', () => {
    expect([status, roster]).toEqual([true, true]);
    const s: SplitWindowStatus = { kind: 'window', ...counts };
    expect(toSwimcloud(toStorage(s))).toBe(s);
    expect(rosterToSwimcloud(rosterToStorage('members'))).toBe('members');
  });
});

describe('T-F: the flyover setting', () => {
  const row = (value: unknown) => ({ key: 'flyoverAllowanceSec', value, rev: 1, updatedAt: '2026-11-28T00:00:00.000Z' });
  it('accepts a whole number of hundredths, zero included', () => {
    for (const v of [0, 0.3, 0.29, 1.25, 2]) expect(validateRecord('settings', row(v)), String(v)).toEqual([]);
  });
  it('rejects -0.01, 0.305, a string and NaN at the value path', () => {
    for (const v of [-0.01, 0.305, '0.3', Number.NaN, Infinity]) expect(validateRecord('settings', row(v)).map((i) => i.path), String(v)).toEqual(['$.value']);
    // Every value the validator takes, the engine takes: a stored row never throws in readLiveSourcing.
    for (const v of [-0.01, 0.305]) expect(() => flyoverFromSeconds(v)).toThrow(RangeError);
  });
});

describe('the settings store', () => {
  const dbs: { close(): void }[] = [];
  afterEach(() => { for (const d of dbs.splice(0)) d.close(); });
  async function repo(): Promise<StorageRepo> {
    const db = await openOmniDb({ factory: freshFactory(), now: steppingClock(), newId: () => 'built-under-test' });
    dbs.push(db);
    return createStorageRepo(db, { now: steppingClock() });
  }

  it('an absent flyover row reads as unset, not as 0 seconds', async () => {
    const r = await repo();
    const s = await readLiveSourcing(r, 'meet-a');
    expect(s).toStrictEqual({ includeConvertedSwims: false, lcmToScy: null, flyover: { state: 'unset' } });
    expect(s.flyover).not.toEqual({ state: 'set', hundredths: 0 });
  });

  it('readLiveSourcing returns a fresh object on every call', async () => {
    const r = await repo();
    const [a, b] = [await readLiveSourcing(r, 'meet-a'), await readLiveSourcing(r, 'meet-a')];
    expect(a).toStrictEqual(b);
    expect(a).not.toBe(b);
    expect(a.flyover).not.toBe(b.flyover);
  });

  it('saveFlyover sets the global row; 0 is a set value; undefined clears it; the flyover is the same for every meet', async () => {
    const r = await repo();
    await saveFlyover(r, 0.25);
    expect((await readLiveSourcing(r, 'meet-a')).flyover).toEqual({ state: 'set', hundredths: 25 });
    expect((await readLiveSourcing(r, 'meet-b')).flyover).toEqual({ state: 'set', hundredths: 25 });
    await saveFlyover(r, 0);
    expect((await readLiveSourcing(r, 'meet-a')).flyover).toEqual({ state: 'set', hundredths: 0 });
    await saveFlyover(r, undefined);
    expect((await r.get('settings', 'flyoverAllowanceSec')).found).toBe(false);
    expect((await readLiveSourcing(r, 'meet-a')).flyover).toEqual({ state: 'unset' });
    await saveFlyover(r, undefined); // clearing a missing row is not an error
  });

  it('saveFlyover refuses -0.01, 0.305 and NaN and stores nothing', async () => {
    const r = await repo();
    await saveFlyover(r, 0.5);
    for (const v of [-0.01, 0.305, Number.NaN, Infinity]) await expect(saveFlyover(r, v)).rejects.toThrow(RangeError);
    expect(await readSetting(r, 'flyoverAllowanceSec')).toBe(0.5);
  });

  it('the window length is per meet, absent means 2, and only 1, 2 or 3 is stored', async () => {
    const r = await repo();
    expect(await readSplitWindowSeasons(r, 'meet-a')).toBe(2);
    await saveSplitWindowSeasons(r, 'meet-a', 3);
    await saveSplitWindowSeasons(r, 'meet-b', 1);
    expect([await readSplitWindowSeasons(r, 'meet-a'), await readSplitWindowSeasons(r, 'meet-b'), await readSplitWindowSeasons(r, 'meet-c')]).toEqual([3, 1, 2]);
    for (const bad of [0, 4, 2.5]) await expect(saveSplitWindowSeasons(r, 'meet-a', bad as 1)).rejects.toThrow(RangeError);
    expect(await readSplitWindowSeasons(r, 'meet-a')).toBe(3);
    // 'constructor' is not an own key, so it reads as absent.
    expect(await readSplitWindowSeasons(r, 'constructor')).toBe(2);
    const row = (value: unknown) => ({ key: 'splitWindowSeasonsByMeet', value, rev: 1, updatedAt: '2026-11-28T00:00:00.000Z' });
    expect(validateRecord('settings', row({ m: 3 }))).toEqual([]);
    for (const bad of [0, 4, '2', 1.5, null]) expect(validateRecord('settings', row({ m: bad })).map((i) => i.path)).toEqual(['$.value.m']);
  });

  it('include-converted is per meet, absent means off, and it feeds readLiveSourcing', async () => {
    const r = await repo();
    expect(await readIncludeConverted(r, 'meet-a')).toBe(false);
    await saveIncludeConverted(r, 'meet-a', true);
    expect(await readIncludeConverted(r, 'meet-a')).toBe(true);
    expect(await readIncludeConverted(r, 'meet-b')).toBe(false);
    expect((await readLiveSourcing(r, 'meet-a')).includeConvertedSwims).toBe(true);
    expect((await readLiveSourcing(r, 'meet-b')).includeConvertedSwims).toBe(false);
    expect((await readLiveSourcing(r, 'meet-a')).lcmToScy).toBeNull();
    const row = (value: unknown) => ({ key: 'includeConvertedSwimsByMeet', value, rev: 1, updatedAt: '2026-11-28T00:00:00.000Z' });
    expect(validateRecord('settings', row({ m: false }))).toEqual([]);
    for (const bad of ['yes', 1, null]) expect(validateRecord('settings', row({ m: bad })).map((i) => i.path)).toEqual(['$.value.m']);
    await clearSetting(r, 'includeConvertedSwimsByMeet');
    expect(await readIncludeConverted(r, 'meet-a')).toBe(false);
  });
});

/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3a MEDIUM-1 and the live-model wiring (T8): a snapshot is saved with the report facts valued under the sourcing settings the live model
 * carries, so a seed fact and its result row come from one valuation. The test injects a FRESH object equal to `SIMULATOR_SOURCING` through the
 * loader and watches what `captureReportFacts` and `scoreMeet` get: the save must use the injected object, not the constant, and must load the
 * live model once. The simulator adapter makes no flyover leg yet, so the engine's argument is the only place the settings show.
 */
import { describe, expect, it, vi } from 'vitest';
import { SIMULATOR_SOURCING } from '@omniswim/swimcloud/browser';
import { buildSnapshotRecord, saveLineup, saveSnapshot } from '../apps/extension/src/dashboard/snapshotSave';
import { loadLiveModel } from '../apps/extension/src/dashboard/liveModel';
import type { LiveLoader, LiveModel } from '../apps/extension/src/dashboard/liveModel';
import { saveRosterSeason } from '../apps/extension/src/dashboard/settingsStore';
import { configCWorld, realSolveLp } from './helpers/autoBuilderFixtures';
import { CURRENT, PAST, readyLive, rosterRecord, swimmersOf } from './helpers/liveFixtures';

const seen = vi.hoisted(() => ({ facts: [] as unknown[][], scores: [] as unknown[][] }));
vi.mock('@omniswim/engine', async (importOriginal) => {
  const real = await importOriginal<typeof import('@omniswim/engine')>();
  return {
    ...real,
    captureReportFacts: (...args: Parameters<typeof real.captureReportFacts>) => {
      seen.facts.push(args);
      return real.captureReportFacts(...args);
    },
    scoreMeet: (...args: Parameters<typeof real.scoreMeet>) => {
      seen.scores.push(args);
      return real.scoreMeet(...args);
    },
  };
});

describe('buildSnapshotRecord sourcing and the live model', () => {
  it('loads the live model once and captures the facts and results from it, under the sourcing the loader injected', async () => {
    const world = await configCWorld();
    const injected = { ...SIMULATOR_SOURCING };
    expect(injected).toStrictEqual(SIMULATOR_SOURCING);
    expect(injected).not.toBe(SIMULATOR_SOURCING);
    let loads = 0;
    let loaded: LiveModel | undefined;
    const loadLive: LiveLoader = async (snapshot) => {
      loads += 1;
      const out = await loadLiveModel({ snapshot, repo: world.repo, currentLabel: null, sourcing: injected });
      if (out.kind === 'ready') loaded = out.live;
      return out;
    };
    seen.facts.length = 0;
    seen.scores.length = 0;
    const deps = { repo: world.repo, loadLive, solveLp: realSolveLp, now: () => '2026-10-31T14:05:09.000Z', newId: () => 'sourcing-1' };
    const built = await buildSnapshotRecord(world.snapshot, 'Config C', deps);
    expect(built.kind).toBe('built');
    expect(loads).toBe(1);
    if (loaded === undefined) throw new Error('the loader built no live model');
    // The facts: the very model, lineup and sourcing object of the one live model.
    expect(seen.facts).toHaveLength(1);
    expect(seen.facts[0]![0]).toBe(loaded.model);
    expect(seen.facts[0]![1]).toBe(loaded.lineup);
    expect(seen.facts[0]![2]).toBe(injected);
    expect(seen.facts[0]![2]).not.toBe(SIMULATOR_SOURCING);
    // The results of the record: scored once from the same live model, no tags, under the same object.
    const recordScores = seen.scores.filter((call) => call[0] === loaded!.model && call[1] === loaded!.lineup);
    expect(recordScores.length).toBeGreaterThanOrEqual(1);
    for (const call of recordScores) expect(call[4]).toBe(injected);
    if (built.kind === 'built') expect(built.record.payload).toBe(loaded.lineup);
    world.close();
  }, 120_000);

  it('builtUnder.sourcing is the injected object, not a copy and not the constant; the same object scores the results and captures the facts', async () => {
    const world = await configCWorld();
    const injected = { ...SIMULATOR_SOURCING };
    const loadLive: LiveLoader = (snapshot) => loadLiveModel({ snapshot, repo: world.repo, currentLabel: null, sourcing: injected });
    seen.facts.length = 0;
    seen.scores.length = 0;
    // The save is given a repo that records every settings row it reads. The loader reads through the real repo, so only the save's own reads show.
    const reads: string[] = [];
    const real = world.repo.get.bind(world.repo) as (store: string, key: unknown) => unknown;
    const spy = { ...world.repo, get: (store: string, key: unknown) => { if (store === 'settings') reads.push(String(key)); return real(store, key); } } as unknown as typeof world.repo;
    const built = await buildSnapshotRecord(world.snapshot, 'Config C', { repo: spy, loadLive, solveLp: realSolveLp, now: () => '2026-10-31T14:05:09.000Z', newId: () => 'sourcing-2' });
    if (built.kind !== 'built') throw new Error(`not built: ${JSON.stringify(built)}`);
    expect(built.record.builtUnder.sourcing).toBe(injected);
    expect(built.record.builtUnder.sourcing).not.toBe(SIMULATOR_SOURCING);
    // The 3rd argument of captureReportFacts and the 5th of scoreMeet are that same object.
    expect(seen.facts).toHaveLength(1);
    expect(seen.facts[0]![2]).toBe(built.record.builtUnder.sourcing);
    expect(seen.scores.length).toBeGreaterThanOrEqual(1);
    for (const call of seen.scores) expect(call[4]).toBe(built.record.builtUnder.sourcing);
    // The settings are read once, by the loader: the save reads no sourcing row. (It does read the rule and own-team rows.)
    expect(reads.length).toBeGreaterThan(0);
    for (const key of ['flyoverAllowanceSec', 'includeConvertedSwimsByMeet', 'splitWindowSeasonsByMeet']) expect(reads).not.toContain(key);
    // Simulator (current): the other two fields are recorded too, and none is left out.
    expect(built.record.builtUnder.rosterSeason).toEqual({ kind: 'simulator-current' });
    expect(built.record.builtUnder.relaySplits).toEqual({ kind: 'record-range' });
    world.close();
  }, 120_000);

  it('a roster season saves, and the record names the season and the roster status of each team; the record validates and is stored', async () => {
    const world = await configCWorld();
    await world.repo.putCache('rosters', rosterRecord('58', PAST, swimmersOf(world.snapshot, '58')));
    await saveRosterSeason(world.repo, world.meetKey, { kind: 'season', label: PAST });
    const injected = { ...SIMULATOR_SOURCING };
    let loads = 0;
    const loadLive: LiveLoader = (snapshot) => { loads += 1; return loadLiveModel({ snapshot, repo: world.repo, currentLabel: CURRENT, sourcing: injected }); };
    const live = await readyLive(loadLive, world.snapshot);
    loads = 0;
    expect(live.choice).toEqual({ kind: 'season', label: PAST });
    const status = live.enrichment.teams.find((t) => t.teamId === '58')?.status;
    expect(status).toBe('members');
    const deps = { repo: world.repo, loadLive, solveLp: realSolveLp, now: () => '2026-10-31T14:05:09.000Z', newId: () => 'season-1' };
    const out = await saveSnapshot(world.snapshot, 'Season', deps);
    expect(out.kind).toBe('saved');
    expect(loads).toBe(1);
    const stored = await world.repo.get('lineups', 'season-1');
    if (!stored.found) throw new Error('the season snapshot was not stored');
    expect(stored.value.builtUnder.rosterSeason).toEqual({
      kind: 'season',
      label: PAST,
      teams: Object.fromEntries(live.enrichment.teams.map((t) => [String(t.teamId), t.status])),
    });
    expect(stored.value.builtUnder.rosterSeason).toMatchObject({ teams: { '58': 'members' } });
    expect(stored.value.builtUnder.sourcing).toEqual(SIMULATOR_SOURCING);
    expect(stored.value.builtUnder.relaySplits).toEqual({ kind: 'record-range' });
    // A lineup saved the same way records the same three fields and no results.
    const lineup = await saveLineup(world.snapshot, 'Season lineup', { ...deps, newId: () => 'season-2' });
    expect(lineup.kind).toBe('saved');
    const storedLineup = await world.repo.get('lineups', 'season-2');
    if (!storedLineup.found) throw new Error('the season lineup was not stored');
    expect(storedLineup.value.kind).toBe('lineup');
    expect(storedLineup.value.builtUnder.rosterSeason).toEqual(stored.value.builtUnder.rosterSeason);
    expect(storedLineup.value.builtUnder.sourcing).toEqual(SIMULATOR_SOURCING);
    expect(storedLineup.value.builtUnder.relaySplits).toEqual({ kind: 'record-range' });
    world.close();
  }, 120_000);
});

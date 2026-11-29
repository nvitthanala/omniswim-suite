/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b sub-slice b2, the split-window flow (plans/2026-10-25/D7-F1_3B-SPEC.md section 2 "Flow" and amendment 4).
 *
 *  - Posture: the flow reads the stored fetch posture itself and passes it to `FetchRunClient.start`. While it is `'off'` (also when never set),
 *    no run starts and nothing is posted.
 *  - Items: an item is accepted only at its planned path; a body that is not JSON, or one the parser refuses, is a refusal, never cached.
 *  - Cache: a finished run caches every window; a stopped run caches the windows delivered before the stop; any other failure caches nothing.
 *    The cache listener fires after a run changes the cache, never on a progress tick.
 *
 * The window bodies are SYNTHETIC rows over the committed simulator fixture (see `tests/helpers/splitWindowFixtures.ts`). The seasons are synthetic.
 *
 * Mutations this file must kill: a hard-coded `'on-click'` posture; an item path that is not checked against the plan; a stopped run that caches
 * nothing; a cache listener that fires on a progress tick.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createStorageRepo, openOmniDb } from '../apps/extension/src/storage';
import type { StorageRepo } from '../apps/extension/src/storage';
import { parseSeasonChoices } from '../apps/extension/src/shared/bridgeSchema';
import type { FetchRunMessage, FetchOverlayMessage } from '../apps/extension/src/shared/panelProtocol';
import { createSplitWindowFlow, ingestWindowItems } from '../apps/extension/src/dashboard/splitWindowFlow';
import type { SplitWindowFlow } from '../apps/extension/src/dashboard/splitWindowFlow';
import { planForSnapshot, plannedPaths } from '../apps/extension/src/dashboard/splitWindowPlan';
import type { SeasonList } from '../apps/extension/src/dashboard/rosterFlow';
import { saveFetchPosture } from '../apps/extension/src/dashboard/settingsStore';
import { freshFactory, steppingClock } from './helpers/extensionDb';
import { buildSnapshot } from './helpers/simulatorFixtures';
import { fixtureWindowBody } from './helpers/splitWindowFixtures';

const seasons = ((): SeasonList => {
  const parsed = parseSeasonChoices(Array.from({ length: 4 }, (_, i) => ({ seasonId: 30 + i, label: `${2023 + i}-${2024 + i}`, startDate: `${2023 + i}-09-01`, endDate: `${2024 + i}-08-31`, isCurrent: i === 3 })));
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed;
})();
const { snapshot } = buildSnapshot('A');

interface Rig {
  readonly flow: SplitWindowFlow;
  readonly repo: StorageRepo;
  readonly posted: unknown[];
  /** The planned path of each team, in plan order, and the run's team ids. */
  readonly paths: readonly string[];
  readonly teamIds: readonly string[];
  readonly cacheFires: () => number;
  readonly runId: () => string;
  readonly close: () => void;
}
const open: Rig[] = [];
afterEach(() => { for (const r of open.splice(0)) r.close(); });

async function rig(opts: { posture?: 'off' | 'on-click' | 'unset'; seasons?: SeasonList | null } = {}): Promise<Rig> {
  const db = await openOmniDb({ factory: freshFactory(), now: steppingClock(), newId: () => 'flow-test' });
  const repo = createStorageRepo(db, { now: steppingClock() });
  if (opts.posture !== undefined && opts.posture !== 'unset') await saveFetchPosture(repo, opts.posture);
  const posted: unknown[] = [];
  let n = 0;
  const season = opts.seasons === undefined ? seasons : opts.seasons;
  const flow = createSplitWindowFlow({ post: (m) => { posted.push(m); }, newRunId: () => `run-${(n += 1)}`, repo: async () => repo, seasons: () => season });
  let fires = 0;
  flow.subscribeCache(() => { fires += 1; });
  const plan = planForSnapshot(snapshot, season, 2);
  const paths = plan.kind === 'requests' ? [...plannedPaths(plan).values()] : [];
  const teamIds = plan.kind === 'requests' ? plan.requests.map((r) => r.teamId) : [];
  const r: Rig = { flow, repo, posted, paths, teamIds, cacheFires: () => fires, runId: () => `run-${n}`, close: () => db.close() };
  open.push(r);
  return r;
}

const bodyFor = (teamId: string): string => JSON.stringify(fixtureWindowBody(`team-${teamId}.json`));
const item = (r: Rig, index: number, over: Partial<{ path: string; finalPath: string; body: string; runId: string }> = {}): FetchOverlayMessage => ({
  kind: 'fetch-item',
  runId: over.runId ?? r.runId(),
  index,
  path: over.path ?? (r.paths[index] as string),
  finalPath: over.finalPath ?? over.path ?? (r.paths[index] as string),
  contentType: 'application/json',
  body: over.body ?? bodyFor(r.teamIds[index] as string),
  fetchedAt: '2026-11-28T12:00:00.000Z',
});
const end = (r: Rig, delivered: number, stopped: null | { reason: 'cancelled' | 'rate-limited'; index: number }): FetchOverlayMessage => ({
  kind: 'fetch-end', runId: r.runId(), delivered, stopped: stopped === null ? null : { ...stopped, status: 0, detail: 'stopped for the test' },
});
const startRun = async (r: Rig): Promise<void> => { await r.flow.fetch({ snapshot }); };

describe('posture (amendment 4): the flow passes the stored posture and starts no run while it is off', () => {
  for (const posture of ['off', 'unset'] as const) {
    it(`posture ${posture}: no run starts and nothing is posted`, async () => {
      const r = await rig({ posture });
      const plan = await r.flow.fetch({ snapshot });
      expect(plan.kind).toBe('requests'); // the plan is fine; the posture refuses the run
      expect(r.posted).toEqual([]);
      expect(r.flow.status()).toMatchObject({ kind: 'failed', reason: 'posture-off' });
      expect(r.flow.client.state().phase).toBe('failed');
    });
  }

  it('on-click: one fetch-run with the split-window feature and the planned targets', async () => {
    const r = await rig({ posture: 'on-click' });
    const plan = await r.flow.fetch({ snapshot });
    if (plan.kind !== 'requests') throw new Error('not planned');
    expect(r.posted).toEqual([{ kind: 'fetch-run', runId: 'run-1', feature: 'split-window', targets: plan.requests.map((q) => q.target) } satisfies FetchRunMessage]);
    expect(r.flow.status()).toMatchObject({ kind: 'running', total: 2, received: 0 });
  });

  it('turning the posture off after it was on stops the next run from starting (the flow reads it each time)', async () => {
    const r = await rig({ posture: 'on-click' });
    await startRun(r);
    r.flow.cancel();
    r.flow.handle(end(r, 0, { reason: 'cancelled', index: 0 }));
    await saveFetchPosture(r.repo, 'off');
    r.posted.length = 0;
    await startRun(r);
    expect(r.posted).toEqual([]);
    expect(r.flow.status()).toMatchObject({ kind: 'failed', reason: 'posture-off' });
  });

  it('a refused plan starts nothing and reads no posture-dependent state: no season list', async () => {
    const r = await rig({ posture: 'on-click', seasons: null });
    const plan = await r.flow.fetch({ snapshot });
    expect(plan).toEqual({ kind: 'refused', reason: 'Season list not loaded; reload' });
    expect(r.posted).toEqual([]);
    expect(r.flow.status()).toEqual({ kind: 'idle' });
  });

  it('a second click while a run is going starts no second run', async () => {
    const r = await rig({ posture: 'on-click' });
    await startRun(r);
    await startRun(r);
    expect(r.posted).toHaveLength(1);
  });
});

describe('the cache', () => {
  it('a finished run caches every window by its path, fires the cache listener once, and reports done', async () => {
    const r = await rig({ posture: 'on-click' });
    await startRun(r);
    r.flow.handle(item(r, 0));
    r.flow.handle(item(r, 1));
    expect(r.cacheFires()).toBe(0); // items alone cache nothing
    r.flow.handle(end(r, 2, null));
    expect([...r.flow.cache().keys()]).toEqual(r.paths);
    expect(r.flow.cache().get(r.paths[0] as string)).toMatchObject({ teamId: r.teamIds[0], from: '2025-09-01', to: '2027-08-31' });
    expect(r.cacheFires()).toBe(1);
    expect(r.flow.status()).toMatchObject({ kind: 'done', total: 2, cached: 2, refused: [] });
    expect(r.flow.refusals().size).toBe(0);
  });

  it('a progress tick fires the status listener but not the cache listener', async () => {
    const r = await rig({ posture: 'on-click' });
    let status = 0;
    r.flow.subscribe(() => { status += 1; });
    await startRun(r);
    const before = status;
    r.flow.handle({ kind: 'fetch-progress', runId: r.runId(), index: 0, waitMs: 3000, why: 'pacing' });
    r.flow.handle(item(r, 0));
    expect(status).toBeGreaterThan(before);
    expect(r.cacheFires()).toBe(0);
  });

  it('a stopped run (a cancel or a rate limit) caches the windows delivered before the stop, and says it stopped', async () => {
    const r = await rig({ posture: 'on-click' });
    await startRun(r);
    r.flow.handle(item(r, 0));
    r.flow.handle(end(r, 1, { reason: 'rate-limited', index: 1 }));
    expect([...r.flow.cache().keys()]).toEqual([r.paths[0]]);
    expect(r.flow.status()).toMatchObject({ kind: 'stopped', total: 2, cached: 1, reason: 'stopped' });
    const stopped = r.flow.status();
    if (stopped.kind !== 'stopped') throw new Error('expected stopped');
    // The flow's own text: the client's "Nothing was saved." is false for a stopped run.
    expect(stopped.detail).toBe('The run stopped at request 2 of 2: rate-limited. stopped for the test The windows delivered before the stop were kept.');
    expect(stopped.detail).not.toContain('Nothing was saved');
    expect(r.cacheFires()).toBe(1);
  });

  it('a stop with nothing delivered caches nothing and fires nothing', async () => {
    const r = await rig({ posture: 'on-click' });
    await startRun(r);
    r.flow.handle(end(r, 0, { reason: 'cancelled', index: 0 }));
    expect(r.flow.cache().size).toBe(0);
    expect(r.cacheFires()).toBe(0);
    expect(r.flow.status()).toMatchObject({ kind: 'stopped', cached: 0 });
  });

  it('an item at a path the plan did not ask for fails the run and caches nothing', async () => {
    const r = await rig({ posture: 'on-click' });
    await startRun(r);
    r.flow.handle(item(r, 0, { path: '/api/teams/58/simulator/?start_date=2000-01-01&end_date=2000-12-31&eventgender=M&eventcourse=Y&divecourse=6&time_to_use=fastest' }));
    expect(r.flow.status()).toMatchObject({ kind: 'failed', reason: 'wrong-path' });
    r.flow.handle(end(r, 1, null));
    expect(r.flow.cache().size).toBe(0);
    expect(r.cacheFires()).toBe(0);
  });

  it('a port loss mid-run caches nothing, even after an item arrived', async () => {
    const r = await rig({ posture: 'on-click' });
    await startRun(r);
    r.flow.handle(item(r, 0));
    r.flow.portChanged();
    r.flow.handle(end(r, 1, { reason: 'cancelled', index: 1 }));
    expect(r.flow.status()).toMatchObject({ kind: 'failed', reason: 'port-lost' });
    expect(r.flow.cache().size).toBe(0);
  });

  it('a message of another run is ignored', async () => {
    const r = await rig({ posture: 'on-click' });
    await startRun(r);
    r.flow.handle(item(r, 0, { runId: 'run-999' }));
    r.flow.handle({ ...end(r, 1, null), runId: 'run-999' } as FetchOverlayMessage);
    expect(r.flow.cache().size).toBe(0);
    expect(r.flow.status()).toMatchObject({ kind: 'running', received: 0 });
  });

  it('a body that is not JSON, and a window the parser refuses (course L), are refusals: not cached, kept with the reason, and fire the listener', async () => {
    const r = await rig({ posture: 'on-click' });
    await startRun(r);
    r.flow.handle(item(r, 0, { body: '<html>login</html>' }));
    const lcm = JSON.parse(bodyFor(r.teamIds[1] as string)) as { swimmers: { relaysplits: { eventcourse: string }[] }[] };
    const first = lcm.swimmers.find((s) => s.relaysplits.length > 0);
    if (!first) throw new Error('the fixture has no split row');
    first.relaysplits[0]!.eventcourse = 'L';
    r.flow.handle(item(r, 1, { body: JSON.stringify(lcm) }));
    r.flow.handle(end(r, 2, null));
    expect(r.flow.cache().size).toBe(0);
    expect(r.flow.refusals().get(r.paths[0] as string)).toBe('the response is not JSON');
    expect(r.flow.refusals().get(r.paths[1] as string)).toMatch(/course/i);
    expect(r.flow.status()).toMatchObject({ kind: 'done', cached: 0 });
    const done = r.flow.status();
    if (done.kind !== 'done') throw new Error('expected done');
    expect(done.refused).toHaveLength(2);
    expect(r.cacheFires()).toBe(1);
  });

  it('a later good fetch of a path clears its old refusal, and a later refusal removes its old window', async () => {
    const r = await rig({ posture: 'on-click' });
    await startRun(r);
    r.flow.handle(item(r, 0, { body: 'not json' }));
    r.flow.handle(item(r, 1));
    r.flow.handle(end(r, 2, null));
    expect(r.flow.refusals().has(r.paths[0] as string)).toBe(true);
    expect(r.flow.cache().has(r.paths[1] as string)).toBe(true);
    await startRun(r);
    r.flow.handle(item(r, 0));
    r.flow.handle(item(r, 1, { body: 'not json' }));
    r.flow.handle(end(r, 2, null));
    expect(r.flow.refusals().has(r.paths[0] as string)).toBe(false);
    expect(r.flow.cache().has(r.paths[0] as string)).toBe(true);
    expect(r.flow.cache().has(r.paths[1] as string)).toBe(false);
    expect(r.flow.refusals().has(r.paths[1] as string)).toBe(true);
  });

  it('cache() and refusals() are copies', async () => {
    const r = await rig({ posture: 'on-click' });
    await startRun(r);
    r.flow.handle(item(r, 0));
    r.flow.handle(item(r, 1));
    r.flow.handle(end(r, 2, null));
    (r.flow.cache() as Map<string, unknown>).clear();
    expect(r.flow.cache().size).toBe(2);
  });

  it('persists nothing: the flow source calls no storage write', () => {
    const src = readFileSync(path.join(process.cwd(), 'apps', 'extension', 'src', 'dashboard', 'splitWindowFlow.ts'), 'utf8');
    expect(src).not.toMatch(/\.put\(|\.putMany\(|\.putCache\(|saveRosterRun|indexedDB|localStorage/);
  });
});

describe('ingestWindowItems: an item is accepted only at its planned path and index', () => {
  const rigItem = async (index: number, over: Parameters<typeof item>[2] = {}) => {
    const r = await rig({ posture: 'on-click' });
    const plan = planForSnapshot(snapshot, seasons, 2);
    if (plan.kind !== 'requests') throw new Error('not planned');
    const m = item(r, index, over) as Extract<FetchOverlayMessage, { kind: 'fetch-item' }>;
    return { r, plan, delivered: { index: m.index, request: plan.requests[index]!, path: m.path, finalPath: m.finalPath, contentType: m.contentType, body: m.body, fetchedAt: m.fetchedAt } };
  };

  it('accepts the planned path at its index', async () => {
    const { r, delivered } = await rigItem(0);
    const out = ingestWindowItems([delivered], r.paths);
    expect([...out.accepted.keys()]).toEqual([r.paths[0]]);
    expect(out.refused).toEqual([]);
  });

  it('refuses a path that is another planned path (right shape, wrong index)', async () => {
    const { r, delivered } = await rigItem(0);
    const out = ingestWindowItems([{ ...delivered, path: r.paths[1] as string, finalPath: r.paths[1] as string }], r.paths);
    expect(out.accepted.size).toBe(0);
    expect(out.refused).toHaveLength(1);
    expect(out.refused[0]?.reason).toMatch(/not the path planned/);
  });

  it('refuses an index past the plan and a redirect', async () => {
    const { r, delivered } = await rigItem(0);
    expect(ingestWindowItems([{ ...delivered, index: 5 }], r.paths).refused).toHaveLength(1);
    const redirected = ingestWindowItems([{ ...delivered, finalPath: '/login/' }], r.paths);
    expect(redirected.accepted.size).toBe(0);
    expect(redirected.refused[0]?.reason).toMatch(/redirected/);
  });
});

describe('main.tsx wiring (source checks: main.tsx has import-time side effects, so it is read as text)', () => {
  const main = readFileSync(path.join(process.cwd(), 'apps', 'extension', 'src', 'dashboard', 'main.tsx'), 'utf8');

  it('routes every fetch message to both flows, and tells both when the port changes or closes', () => {
    expect(main).toContain('onFetchMessage: message => { rosterFlow.handle(message); splitWindowFlow.handle(message); }');
    expect(main.match(/splitWindowFlow\.portChanged\(\)/g)).toHaveLength(2);
    expect(main).toContain('rosterFlow.portChanged(); splitWindowFlow.portChanged(); void publishTagState();');
  });

  it('builds the live loader from createLiveLoader over the flow cache, and no longer injects the simulator sourcing into it', () => {
    expect(main).toContain('const liveLoader: LiveLoader = createLiveLoader({');
    expect(main).toContain('windows: () => ({ cache: splitWindowFlow.cache(), refusals: splitWindowFlow.refusals() })');
    expect(main).not.toContain('SIMULATOR_SOURCING }');
    expect(main).not.toMatch(/import \{[^}]*SIMULATOR_SOURCING[^}]*\}/);
  });

  it('republishes the live model after a run changed the cache, through the same two calls as a saved roster', () => {
    expect(main).toMatch(/splitWindowFlow\.subscribeCache\(\(\) => \{\s*void publishTagState\(\);\s*for \(const listener of liveListeners\) listener\(\);\s*\}\);/);
  });

  it('Score, Chart and parity still score the raw snapshot (decision P): the view is viewOf(snapshot), with no window input', () => {
    expect(main).toMatch(/setView\(viewOf\(snapshot\)\)/);
    const view = readFileSync(path.join(process.cwd(), 'apps', 'extension', 'src', 'dashboard', 'liveView.tsx'), 'utf8');
    expect(view).not.toMatch(/splitWindow|mergeSplitWindows|createLiveLoader/);
  });
});

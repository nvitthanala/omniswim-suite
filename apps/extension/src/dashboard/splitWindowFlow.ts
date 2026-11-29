/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b: the docked panel's split-window flow (plans/2026-10-25/D7-F1_3B-SPEC.md section 2 "Flow"), shaped like `rosterFlow.ts`. One instance per
 * page. It plans the window, starts a run, parses each delivered response and keeps the parsed windows in a session cache.
 *
 * - The cache is `Map<path, SplitWindowData>`, keyed by the request path (decisions H and U4). Nothing is stored: a reload empties it. The live
 *   model looks a team up by the path the current snapshot and season list would build (`plannedPaths`), so a window fetched for other dates, another
 *   `timeToUse` or another season count is never used for the current settings.
 * - Nothing starts on load, on a snapshot or on a port message. `fetch` is called from a click handler. It reads the stored fetch posture and the
 *   stored window length itself, so the paths it caches under are the paths the live loader looks up (the loader reads the same stored length). It
 *   starts a run only through `FetchRunClient.start`, which refuses `'off'`.
 * - An item is accepted only when its path is the planned path at its index. A response that does not parse, or that the parser refuses, is kept
 *   as a refusal for its team (path and reason). It is never cached.
 * - When a run finishes, the flow caches every item. When a run stops (the overlay stopped it, or the coach cancelled it), the flow caches the items
 *   that arrived before the stop: each is a whole team's window. A run that fails any other way (out of order, wrong path, port lost, incomplete)
 *   caches nothing.
 */
import type { SplitWindowData } from '@omniswim/swimcloud/browser';
import { parseTeamWindowResponse } from '@omniswim/swimcloud/browser';
import { fetchPathFor } from '../shared/fetchProtocol';
import type { FetchOverlayMessage } from '../shared/panelProtocol';
import type { SimSnapshot } from '../shared/bridgeSchema';
import type { StorageRepo } from '../storage';
import { createFetchRunClient } from './fetchClient';
import type { DeliveredItem, FetchRunClient, FetchRunClientDeps, RunFailure } from './fetchClient';
import type { SeasonList } from './rosterFlow';
import { planForSnapshot } from './splitWindowPlan';
import type { PlannedWindowRequest, SplitWindowPlan } from './splitWindowPlan';
import { meetKeyForSnapshot } from './meetKey';
import { readFetchPosture, readSplitWindowSeasons } from './settingsStore';

/** A window the flow could not use. The team keeps the page's own splits. */
export interface WindowRefusal {
  readonly teamId: string;
  readonly path: string;
  readonly reason: string;
}

export type SplitWindowRunStatus =
  | { readonly kind: 'idle' }
  | { readonly kind: 'running'; readonly runId: string; readonly total: number; readonly received: number; readonly waitingMs: number | null }
  /** Every request was delivered. `cached` windows were kept. */
  | { readonly kind: 'done'; readonly runId: string; readonly total: number; readonly cached: number; readonly refused: readonly WindowRefusal[] }
  /** The run stopped at a request (a refusal, a rate limit, a cancel). The windows delivered before it were kept. */
  | { readonly kind: 'stopped'; readonly runId: string; readonly total: number; readonly cached: number; readonly refused: readonly WindowRefusal[]; readonly reason: RunFailure; readonly detail: string }
  /** The run did not start, or failed in a way that keeps nothing (fetching off, the port lost, a wrong path). */
  | { readonly kind: 'failed'; readonly runId: string | null; readonly reason: RunFailure; readonly detail: string };

/** What `ingestWindowItems` made of a run's items. */
export interface WindowIngest {
  readonly accepted: ReadonlyMap<string, SplitWindowData>;
  readonly refused: readonly WindowRefusal[];
}

/**
 * Accept each delivered item whose index and path are the planned ones, and parse it. Pure. An item at the wrong index or path, a body that is not
 * JSON, or a response `parseTeamWindowResponse` refuses, goes to `refused` with its team and a reason.
 */
export function ingestWindowItems(items: readonly DeliveredItem<PlannedWindowRequest>[], plannedPaths: readonly string[]): WindowIngest {
  const accepted = new Map<string, SplitWindowData>();
  const refused: WindowRefusal[] = [];
  for (const item of items) {
    const { teamId, target } = item.request;
    const refuse = (reason: string): void => { refused.push({ teamId, path: item.path, reason }); };
    if (item.index < 0 || item.index >= plannedPaths.length || item.path !== plannedPaths[item.index]) { refuse(`the response answers ${item.path}, not the path planned for item ${item.index}`); continue; }
    if (item.finalPath !== item.path) { refuse(`the request was redirected to ${item.finalPath}`); continue; }
    let body: unknown;
    try { body = JSON.parse(item.body); } catch { refuse('the response is not JSON'); continue; }
    const parsed = parseTeamWindowResponse(body, { teamId, gender: target.gender, path: item.path, fetchedAt: item.fetchedAt });
    if (parsed.ok) accepted.set(item.path, parsed.data);
    else refuse(parsed.reason);
  }
  return { accepted, refused };
}

export interface SplitWindowFlow {
  readonly client: FetchRunClient<PlannedWindowRequest>;
  /**
   * A synchronous preview: the window a click would run for `n` seasons now (the window, the requests, `same-as-page`, or why not). Starts nothing.
   * Pass the stored length (`readSplitWindowSeasons`), the one `fetch` and the live loader use.
   */
  plan(input: { readonly snapshot: SimSnapshot; readonly n: number }): SplitWindowPlan;
  /**
   * Plan with the STORED window length, then start a run with the stored fetch posture. Resolves with the plan. A plan that is not `requests`
   * (`same-as-page`, `refused`) starts no run. For `requests`, `status()` says whether a run started (`running`) or why not (`failed`, for example
   * `posture-off`). Save a new length with `saveSplitWindowSeasons` before the click. Call it from a click only.
   */
  fetch(input: { readonly snapshot: SimSnapshot }): Promise<SplitWindowPlan>;
  cancel(): void;
  status(): SplitWindowRunStatus;
  /** The parsed windows of this session, by request path. A copy. */
  cache(): ReadonlyMap<string, SplitWindowData>;
  /** The windows this session could not use, by request path. A copy. */
  refusals(): ReadonlyMap<string, string>;
  handle(message: FetchOverlayMessage): void;
  portChanged(): void;
  /** Fires on every status change, including progress. */
  subscribe(listener: () => void): () => void;
  /** Fires after a run changed the cache or the refusals, never on a progress tick. The page republishes the live model on it. */
  subscribeCache(listener: () => void): () => void;
}

export function createSplitWindowFlow(deps: FetchRunClientDeps & { readonly seasons: () => SeasonList | null; readonly repo: () => Promise<StorageRepo> }): SplitWindowFlow {
  const client = createFetchRunClient<PlannedWindowRequest>(deps);
  const cache = new Map<string, SplitWindowData>();
  const refusals = new Map<string, string>();
  const listeners = new Set<() => void>();
  const cacheListeners = new Set<() => void>();
  let status: SplitWindowRunStatus = { kind: 'idle' };
  let plannedPaths: readonly string[] = [];
  let planned: readonly PlannedWindowRequest[] = [];
  /** The items of the live run, in order, as this flow checked them. A stopped run is cached from these: the client's `failed` state carries none. */
  let received: DeliveredItem<PlannedWindowRequest>[] = [];
  let runId: string | null = null;
  let lastCommitted: string | null = null;
  /** What the overlay said when it stopped this run (`fetch-end` with `stopped`). The client's own text ends "Nothing was saved.", which is false here. */
  let stop: { readonly reason: string; readonly index: number; readonly status: number; readonly detail: string } | null = null;

  const notify = (): void => { for (const l of [...listeners]) l(); };

  /** Cache what parsed, remember what did not. Returns the counts. */
  const commit = (items: readonly DeliveredItem<PlannedWindowRequest>[]): { cached: number; refused: readonly WindowRefusal[] } => {
    const { accepted, refused } = ingestWindowItems(items, plannedPaths);
    for (const [path, data] of accepted) { cache.set(path, data); refusals.delete(path); }
    for (const r of refused) { cache.delete(r.path); refusals.set(r.path, r.reason); }
    if (accepted.size > 0 || refused.length > 0) for (const l of [...cacheListeners]) l();
    return { cached: accepted.size, refused };
  };

  client.subscribe((state) => {
    if (state.phase === 'running') status = { kind: 'running', runId: state.runId, total: state.total, received: state.received, waitingMs: state.waitingMs };
    else if (state.phase === 'finished') {
      if (lastCommitted !== state.runId) {
        lastCommitted = state.runId;
        const out = commit(state.items);
        status = { kind: 'done', runId: state.runId, total: planned.length, cached: out.cached, refused: out.refused };
      }
    } else if (state.phase === 'failed') {
      if (state.reason === 'stopped' && state.runId !== null) {
        if (lastCommitted !== state.runId) {
          lastCommitted = state.runId;
          const out = commit(received);
          const why = stop === null ? 'The run stopped.' : `The run stopped at request ${stop.index + 1} of ${planned.length}: ${stop.reason}${stop.status ? ` (HTTP ${stop.status})` : ''}. ${stop.detail}`;
          status = { kind: 'stopped', runId: state.runId, total: planned.length, cached: out.cached, refused: out.refused, reason: state.reason, detail: `${why} The windows delivered before the stop were kept.` };
        }
      } else status = { kind: 'failed', runId: state.runId, reason: state.reason, detail: state.detail };
    } else status = { kind: 'idle' };
    notify();
  });

  return {
    client,
    plan: ({ snapshot, n }) => planForSnapshot(snapshot, deps.seasons(), n),
    async fetch({ snapshot }) {
      let n: 1 | 2 | 3;
      let posture: 'off' | 'on-click';
      try {
        const repo = await deps.repo();
        n = await readSplitWindowSeasons(repo, meetKeyForSnapshot(snapshot));
        posture = await readFetchPosture(repo);
      } catch (cause) {
        return { kind: 'refused', reason: `A fetch setting could not be read: ${cause instanceof Error ? cause.message : String(cause)}` };
      }
      const plan = planForSnapshot(snapshot, deps.seasons(), n);
      if (plan.kind !== 'requests') return plan;
      if (client.state().phase === 'running') return plan; // a run is going; `start` would refuse and leave it as it is
      plannedPaths = plan.requests.map((r) => fetchPathFor(r.target));
      planned = plan.requests;
      received = [];
      stop = null;
      runId = null;
      runId = client.start('split-window', plan.requests, posture);
      return plan;
    },
    cancel: () => client.cancel(),
    status: () => status,
    cache: () => new Map(cache),
    refusals: () => new Map(refusals),
    handle(message) {
      if (message.kind === 'fetch-end' && runId !== null && message.runId === runId && message.stopped !== null) stop = message.stopped;
      if (message.kind === 'fetch-item' && runId !== null && message.runId === runId && message.index === received.length && message.path === plannedPaths[message.index]) {
        received.push({ index: message.index, request: planned[message.index] as PlannedWindowRequest, path: message.path, finalPath: message.finalPath, contentType: message.contentType, body: message.body, fetchedAt: message.fetchedAt });
      }
      client.handle(message);
    },
    portChanged: () => client.portChanged(),
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    subscribeCache(listener) {
      cacheListeners.add(listener);
      return () => { cacheListeners.delete(listener); };
    },
  };
}

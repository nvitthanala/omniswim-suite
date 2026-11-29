// @vitest-environment happy-dom
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b b2-2, the Build half: a stored flyover the engine cannot read is shown in the AutoBuilder panel with its cause, and Run does not throw
 * out of the click. (Accept and Save are in `extensionSplitWindowLive.test.ts`.) Config C in a fresh store, the same stub as there.
 *
 * Mutation this file must kill: a live loader that throws instead of returning `{kind:'error'}`; the panel text then holds a different cause.
 */
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';
import { AutoBuilderPanel } from '../apps/extension/src/dashboard/autoBuilderPanel';
import type { AutoBuildClient } from '../apps/extension/src/dashboard/autobuilderClient';
import { createLiveLoader } from '../apps/extension/src/dashboard/liveModel';
import { configCWorld, realSolveLp } from './helpers/autoBuilderFixtures';
import type { ConfigCWorld } from './helpers/autoBuilderFixtures';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let world: ConfigCWorld | undefined;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  host?.remove();
  world?.close();
  root = undefined; host = undefined; world = undefined;
});

describe('Build with a stored flyover the engine cannot read', () => {
  it('shows the cause on the panel and starts no run', async () => {
    world = await configCWorld();
    const w = world;
    const stub = { ...w.repo, get: (store: string, key: unknown) => (store === 'settings' && key === 'flyoverAllowanceSec'
      ? Promise.resolve({ found: true, value: { key, value: 0.305, rev: 'bad', updatedAt: '2026-11-28T00:00:00.000Z' } })
      : (w.repo.get as (s: string, k: unknown) => Promise<unknown>)(store, key)) } as unknown as ConfigCWorld['repo'];
    const loadLive = createLiveLoader({ repo: async () => stub, currentLabel: () => null, seasons: () => null, windows: () => ({ cache: new Map(), refusals: new Map() }) });
    let runs = 0;
    const client = { runTimed: () => { runs += 1; return new Promise(() => undefined); }, run: () => { runs += 1; return new Promise(() => undefined); }, score: () => Promise.reject(new Error('no')), cancel: () => undefined } as unknown as AutoBuildClient;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    await act(async () => root?.render(React.createElement(AutoBuilderPanel, { snapshot: w.snapshot, repoForMeet: async () => w.repo, loadLive, solveLp: realSolveLp, onStatus: () => undefined, client, now: () => 0 })));
    const run = host.querySelector<HTMLElement>('[data-testid="ab-run"]');
    expect(run).not.toBeNull();
    await act(async () => run?.click());
    for (let i = 0; i < 40; i += 1) await act(async () => new Promise((r) => setTimeout(r, 25)));
    const text = (host.textContent ?? '').replace(/\s+/g, ' ');
    expect(text).toMatch(/flyover or sourcing setting could not be read/);
    expect(text).not.toMatch(/roster season/i);
    expect(runs).toBe(0);
  }, 120_000);
});

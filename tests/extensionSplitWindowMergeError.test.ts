/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b b2: a merge failure does not block the meet. When `mergeSplitWindows` throws a `SplitMergeError` for the fetched windows, `buildLiveModel`
 * falls back to the adapter's own model (an empty window map) and shows every team that had a window as `refused`. The real clash (two windows
 * that share a row id) is in `extensionSplitWindowLive.test.ts`. Here the merge is stubbed, because the planned-path lookup cannot make a
 * `SplitMergeError` itself: the merge throws it only on a caller bug.
 *
 * Mutations this file must kill: a fallback that rethrows; a fallback that swallows any other throw.
 */
import { describe, expect, it, vi } from 'vitest';
import { SIMULATOR_SOURCING, SplitMergeError } from '@omniswim/swimcloud/browser';
import { buildLiveModel } from '../apps/extension/src/dashboard/liveModel';
import { parseSeasonChoices } from '../apps/extension/src/shared/bridgeSchema';
import { planForSnapshot, plannedPaths } from '../apps/extension/src/dashboard/splitWindowPlan';
import { emptyStored, numericSnapshot } from './helpers/liveFixtures';
import { numericSwimmerId } from './helpers/numericSnapshot';
import { fixtureWindowBody, parseOk } from './helpers/splitWindowFixtures';

const thrown: { next: Error | null } = { next: null };
vi.mock('@omniswim/swimcloud/browser', async (importOriginal) => {
  const real = await importOriginal<typeof import('@omniswim/swimcloud/browser')>();
  return {
    ...real,
    mergeSplitWindows: (...args: Parameters<typeof real.mergeSplitWindows>) => {
      // Only a call that carries a window throws; the fallback call (an empty map) is the real merge.
      if (thrown.next !== null && args[2].size > 0) throw thrown.next;
      return real.mergeSplitWindows(...args);
    },
  };
});

const seasons = (() => {
  const parsed = parseSeasonChoices(Array.from({ length: 4 }, (_, i) => ({ seasonId: 30 + i, label: `${2023 + i}-${2024 + i}`, startDate: `${2023 + i}-09-01`, endDate: `${2024 + i}-08-31`, isCurrent: i === 3 })));
  if (!parsed.ok) throw new Error(parsed.reason);
  return parsed;
})();
const snapshot = numericSnapshot();
const path58 = plannedPaths(planForSnapshot(snapshot, seasons, 2)).get('58') as string;
const body = JSON.parse(JSON.stringify(fixtureWindowBody('team-58.json')).replace(/"(T\d+-S\d+)"/g, (_, id: string) => `"${numericSwimmerId(id) as string}"`));
const build = () => buildLiveModel({ snapshot, choice: { kind: 'simulator-current' }, currentLabel: null, stored: emptyStored(), sourcing: SIMULATOR_SOURCING, window: { seasons, n: 2, cache: new Map([[path58, parseOk(body, { teamId: '58', path: path58 })]]) } });

describe('a merge failure falls back to the page model', () => {
  it('a SplitMergeError leaves a ready live model, the adapter model, and the team with its window refused', () => {
    thrown.next = new SplitMergeError('a leg rests on a split the page model lacks');
    const out = build();
    if (out.kind !== 'ready') throw new Error(`expected ready, got ${out.kind}`);
    expect(out.live.model.relaySplits).toEqual(out.live.adapted.model.relaySplits);
    expect(out.live.splitWindow.teams.find((t) => t.teamId === '58')?.status).toEqual({ kind: 'refused', reason: 'the relay split windows could not be merged: a leg rests on a split the page model lacks' });
    expect(out.live.splitWindow.teams.filter((t) => t.status.kind === 'refused')).toHaveLength(1); // only the team that had a window
    expect(out.live.splitWindow.changedLegs).toEqual([]);
  });

  it('any other throw is a bug and propagates', () => {
    thrown.next = new TypeError('a bug');
    expect(() => build()).toThrow(TypeError);
  });

  it('with the stub off the same input merges: team 58 is a window', () => {
    thrown.next = null;
    const out = build();
    if (out.kind !== 'ready') throw new Error('not ready');
    expect(out.live.splitWindow.teams.find((t) => t.teamId === '58')?.status.kind).toBe('window');
  });
});

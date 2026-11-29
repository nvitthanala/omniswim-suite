/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.2 T-P (plans/2026-10-25/D7-F1_2-SPEC.md sections 1 and 8): the `swimmer-bests` fetch target, its path, its
 * classifier and the queue's refusal. A fake `fetch`, `sleep`, clock and Web Lock: no network, no real time. Bodies are
 * SYNTHETIC (`tests/helpers/swimmerBestsFixtures.ts`).
 *
 * Mutations these tests kill (each run by hand, see the report): the roster classifier used for the new kind (a JSON array
 * is stopped as "no season select"); an object accepted as a body; `fetchPathFor` checking `teamId` first (every swimmer
 * target refused); a path with a query or an extra segment accepted; the HTML check removed; the status rules changed.
 */
import { describe, expect, it } from 'vitest';
import { classifyFetchResponse, newFetchPacer, runFetchQueue } from '../apps/extension/src/overlay/fetchQueue';
import type { FetchQueueDeps, FetchResponseView } from '../apps/extension/src/overlay/fetchQueue';
import { fetchPathFor, roundTripPath, runEstimateMs, targetForPath } from '../apps/extension/src/shared/fetchProtocol';
import type { FetchTarget, SwimmerBestsTarget } from '../apps/extension/src/shared/fetchProtocol';
import type { FetchEndMessage, FetchItemMessage, FetchProgressMessage } from '../apps/extension/src/shared/panelProtocol';
import { bestsBody, bestsPath, bestsRow, SWIMMER_A } from './helpers/swimmerBestsFixtures';

const ORIGIN = 'https://www.swimcloud.com';
const T0 = 1_800_000_000_000;
const target = (swimmerId = SWIMMER_A): SwimmerBestsTarget => ({ kind: 'swimmer-bests', swimmerId });

describe('T-P: the swimmer-bests path', () => {
  it('builds /api/swimmers/{id}/profile_fastest_times/ with no query', () => {
    expect(fetchPathFor(target('1028842'))).toBe('/api/swimmers/1028842/profile_fastest_times/');
    expect(bestsPath(SWIMMER_A)).toBe(fetchPathFor(target()));
  });

  it('round-trips: targetForPath inverts fetchPathFor and roundTripPath accepts it', () => {
    const path = fetchPathFor(target());
    expect(targetForPath(path)).toStrictEqual(target());
    expect(roundTripPath(target())).toBe(path);
  });

  it.each([
    ['an extra query', '/api/swimmers/1000001/profile_fastest_times/?gender=M'],
    ['an empty query', '/api/swimmers/1000001/profile_fastest_times/?'],
    ['an extra segment', '/api/swimmers/1000001/profile_fastest_times/extra/'],
    ['no trailing slash', '/api/swimmers/1000001/profile_fastest_times'],
    ['a zero-led id', '/api/swimmers/01000001/profile_fastest_times/'],
    ['an id with text', '/api/swimmers/abc/profile_fastest_times/'],
    ['an id longer than ten digits', '/api/swimmers/12345678901/profile_fastest_times/'],
    ['another host', 'https://example.com/api/swimmers/1000001/profile_fastest_times/'],
    ['the swimmer page', '/swimmer/1000001/'],
    ['another endpoint', '/api/swimmers/1000001/times_by_event/'],
  ])('targetForPath returns null for %s', (_name, path) => {
    expect(targetForPath(path)).toBeNull();
  });

  it.each(['', '0', '01', '1 ', '1/../2', 'a', '12345678901', '-1', '1.5'])('fetchPathFor throws, and roundTripPath is null, for the id %j', (swimmerId) => {
    expect(() => fetchPathFor(target(swimmerId))).toThrow(RangeError);
    expect(roundTripPath(target(swimmerId))).toBeNull();
  });

  it('a swimmer target needs no teamId and no gender, and the other kinds still need theirs', () => {
    expect(() => fetchPathFor(target())).not.toThrow();
    expect(roundTripPath({ kind: 'team-roster', teamId: 'x', gender: 'M', season: { kind: 'server-current' } })).toBeNull();
    expect(roundTripPath({ kind: 'team-roster', teamId: '58', gender: 'Z' as 'M', season: { kind: 'server-current' } })).toBeNull();
  });

  it('the cost line the screen shows: 118 requests take (n - 1) * 3000 ms', () => {
    expect(runEstimateMs(118)).toBe(117 * 3000);
  });
});

describe('T-P: classifyFetchResponse for a swimmer-bests target', () => {
  const view = (over: Partial<FetchResponseView> & { body?: string | null; contentType?: string } = {}): FetchResponseView => ({
    status: over.status ?? 200,
    url: over.url ?? new URL(fetchPathFor(target()), ORIGIN).href,
    headers: over.headers ?? new Headers({ 'content-type': over.contentType ?? 'application/json' }),
    origin: ORIGIN,
    body: over.body === undefined ? bestsBody([bestsRow()]) : over.body,
  });
  const classify = (v: FetchResponseView) => classifyFetchResponse(target(), v, T0, 0);

  it('delivers a JSON array of row objects, and the content type may carry a charset', () => {
    const body = bestsBody([bestsRow({ id: 1 }), bestsRow({ id: 2, distance: 200, time: '120.00' })]);
    expect(classify(view({ body, contentType: 'application/json; charset=utf-8' }))).toStrictEqual({
      kind: 'deliver',
      finalPath: fetchPathFor(target()),
      contentType: 'application/json; charset=utf-8',
      body,
    });
  });

  it('delivers [] : a swimmer with no swims is a real answer', () => {
    expect(classify(view({ body: '[]' })).kind).toBe('deliver');
  });

  it.each([
    ['an object', '{}'],
    ['the team-window shape', '{"swimmers": [], "relays": []}'],
    ['a string', '"hello"'],
    ['null', 'null'],
    ['a number', '3'],
    ['an array of arrays', '[[]]'],
    ['an array with a string in it', '[{"id": 1}, "x"]'],
    ['an array with null in it', '[null]'],
    ['text that is not JSON', 'not json'],
    ['an empty body', ''],
  ])('stops for %s', (_name, body) => {
    const v = classify(view({ body }));
    expect(v.kind).toBe('stop');
    expect(v.kind === 'stop' && v.reason).toBe('challenge');
  });

  it.each([
    ['an HTML page', 'text/html; charset=utf-8', '<html><title>Just a moment...</title></html>'],
    ['an HTML page holding an array', 'text/html', '[]'],
    ['no content type', '', '[]'],
    ['plain text', 'text/plain', '[]'],
  ])('stops for %s', (_name, contentType, body) => {
    const v = classify(view({ contentType, body, headers: new Headers(contentType === '' ? {} : { 'content-type': contentType }) }));
    expect(v).toMatchObject({ kind: 'stop', reason: 'challenge' });
  });

  it('the status rules are the existing ones: challenge header, 403, 429, 5xx, other non-200, redirect', () => {
    expect(classify(view({ headers: new Headers({ 'cf-mitigated': 'challenge' }), status: 403 }))).toMatchObject({ kind: 'stop', reason: 'challenge' });
    expect(classify(view({ status: 403 }))).toMatchObject({ kind: 'stop', reason: 'forbidden' });
    expect(classify(view({ status: 429 }))).toMatchObject({ kind: 'retry', waitMs: 3000 });
    expect(classifyFetchResponse(target(), view({ status: 429 }), T0, 3)).toMatchObject({ kind: 'stop', reason: 'rate-limited' });
    expect(classify(view({ status: 503 }))).toMatchObject({ kind: 'stop', reason: 'server-error' });
    expect(classify(view({ status: 404 }))).toMatchObject({ kind: 'stop', reason: 'unexpected-status' });
    expect(classify(view({ status: 301 }))).toMatchObject({ kind: 'stop', reason: 'unexpected-status' });
    expect(classify(view({ url: new URL('/swimmer/1000001/', ORIGIN).href }))).toMatchObject({ kind: 'stop', reason: 'redirected' });
    expect(classify(view({ url: `${new URL(fetchPathFor(target()), ORIGIN).href}?x=1` }))).toMatchObject({ kind: 'stop', reason: 'redirected' });
    expect(classify(view({ url: new URL(fetchPathFor(target('1000002')), ORIGIN).href }))).toMatchObject({ kind: 'stop', reason: 'redirected' });
    expect(classify(view({ body: null }))).toMatchObject({ kind: 'stop', reason: 'unexpected-status' });
  });

  it('the roster classifier is not used for a swimmer target: a real JSON array is delivered, never "no season select"', () => {
    const v = classify(view({ body: '[]' }));
    expect(v.kind === 'stop' ? v.detail : '').not.toMatch(/season/);
    expect(v.kind).toBe('deliver');
  });

  it('an unknown kind throws (through fetchPathFor; the switch itself is guarded at compile time by its never check)', () => {
    const odd = { kind: 'swimmer-times', swimmerId: '1' } as unknown as FetchTarget;
    expect(() => classifyFetchResponse(odd, { ...view(), url: ORIGIN }, T0, 0)).toThrow();
  });
});

describe('T-P: the queue runs a swimmer-bests target', () => {
  function env(replies: Array<{ body: string; type?: string }>) {
    const posted: Array<FetchProgressMessage | FetchItemMessage | FetchEndMessage> = [];
    const calls: string[] = [];
    const clock = { now: T0 };
    const queue = [...replies];
    const deps: FetchQueueDeps = {
      fetch: (input) => {
        calls.push(input);
        const next = queue.shift();
        if (!next) throw new Error('the script ran out');
        return Promise.resolve({ status: 200, url: new URL(input, ORIGIN).href, headers: new Headers({ 'content-type': next.type ?? 'application/json' }), text: () => Promise.resolve(next.body) });
      },
      sleep: (ms) => {
        clock.now += ms;
        return Promise.resolve();
      },
      now: () => clock.now,
      wallNow: () => clock.now,
      pacer: newFetchPacer(),
      origin: ORIGIN,
      locks: { request: (_name, _options, callback) => callback({}) },
      post: (m) => {
        posted.push(m);
      },
    };
    return { deps, posted, calls };
  }
  const go = (e: ReturnType<typeof env>, targets: FetchTarget[]) => runFetchQueue({ runId: 'r', feature: 'lcm', targets }, e.deps, new AbortController().signal);

  it('delivers each swimmer in order, with the raw body, and an empty array counts as delivered', async () => {
    const body = bestsBody([bestsRow({ id: 1 })]);
    const e = env([{ body }, { body: '[]' }]);
    const end = await go(e, [target('1000001'), target('1000002')]);
    expect(end).toStrictEqual({ kind: 'fetch-end', runId: 'r', delivered: 2, stopped: null });
    expect(e.calls).toStrictEqual(['/api/swimmers/1000001/profile_fastest_times/', '/api/swimmers/1000002/profile_fastest_times/']);
    const items = e.posted.filter((m): m is FetchItemMessage => m.kind === 'fetch-item');
    expect(items.map((i) => [i.index, i.path, i.body])).toStrictEqual([
      [0, '/api/swimmers/1000001/profile_fastest_times/', body],
      [1, '/api/swimmers/1000002/profile_fastest_times/', '[]'],
    ]);
  });

  it('stops the whole run on an object body and keeps the swimmer delivered before it', async () => {
    const e = env([{ body: '[]' }, { body: '{"swimmers": []}' }, { body: '[]' }]);
    const end = await go(e, [target('1000001'), target('1000002'), target('1000003')]);
    expect(end).toMatchObject({ delivered: 1, stopped: { reason: 'challenge', index: 1 } });
    expect(e.calls).toHaveLength(2);
  });

  it('stops on an HTML body', async () => {
    const e = env([{ body: '<html>Just a moment</html>', type: 'text/html' }]);
    expect(await go(e, [target()])).toMatchObject({ delivered: 0, stopped: { reason: 'challenge' } });
  });

  it('refuses a malformed swimmer id before any request', async () => {
    const e = env([{ body: '[]' }]);
    const end = await go(e, [target('1000001'), target('01')]);
    expect(e.calls).toHaveLength(0);
    expect(end).toMatchObject({ delivered: 0, stopped: { reason: 'refused', index: 1 } });
  });
});

/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.2 tests T-L2, T-L4, T-L5, T-L6, T-D1, T-D2, T-D3 and T-M (plans/2026-10-25/D7-F1_2-SPEC.md section 8):
 * `mergeLcmBests`. The meet and the rows are SYNTHETIC (`tests/helpers/swimmerBestsFixtures.ts`). Every expected converted
 * value comes from `convertLcmToScy` on the built-in preset, never from a typed number.
 *
 * Mutations these tests kill (each run by hand, see the report): `scy` computed from the yards key; `<` for `<=` at either
 * window end; no window filter; the fetch time compared instead of the swim date; an empty answer treated as not fetched;
 * a swim attributed to the row's team; a cached entry for a swimmer outside the snapshot applied; a shared row id kept;
 * a seasons range accepted; a yards event outside the meet kept.
 */
import { describe, expect, it } from 'vitest';
import {
  closeThresholdFromPercent,
  formatHundredths,
  parseTimeText,
  convertLcmToScy,
  cutTagForSwim,
  captureReportFacts,
  entryKey,
  recordedEventKeyFor,
  scyEventKeyFor,
  validateMeetModel,
} from '@omniswim/engine';
import type { CutTag, Lineup, MeetModel } from '@omniswim/engine';
import { getCutlinesForSwim } from '@omniswim/engine/lib/cutlineUtils';
import { LcmMergeError, mergeLcmBests, mergeSplitWindows, parseSwimmerBests } from '@omniswim/swimcloud/browser';
import type { LcmSwimmerStatus, SwimmerBestsData } from '@omniswim/swimcloud/browser';
import {
  bestsBody,
  bestsPath,
  bestsRow,
  FETCHED_AT,
  LCM_PRESET,
  lcmMeet,
  pageSwim,
  SNAPSHOT_SWIMMERS,
  SOURCING_OFF,
  SOURCING_ON,
  SWIMMER_A,
  SWIMMER_B,
  SWIMMER_C,
  SWIMMER_W,
} from './helpers/swimmerBestsFixtures';
import type { Obj } from './helpers/swimmerBestsFixtures';
import { parseOk, row as windowRow, swimmerRow, tinyMeet, TINY_SWIMMERS, windowPath } from './helpers/splitWindowFixtures';

const SCY_OF = (lcmKey: string, hundredths: number): number => {
  const r = convertLcmToScy(LCM_PRESET, lcmKey, hundredths);
  if (r.kind !== 'converted') throw new Error(`the preset has no row for ${lcmKey}`);
  return r.hundredths;
};

/** One swimmer's data, parsed from SYNTHETIC rows. */
function bests(swimmerId: string, rows: Obj[], gender: 'M' | 'F' = 'M'): SwimmerBestsData {
  const out = parseSwimmerBests(bestsBody(rows.map((r) => ({ ...r, swimmer_id: Number(swimmerId), eventgender: gender })) as Obj[]), { swimmerId, gender, path: bestsPath(swimmerId), fetchedAt: FETCHED_AT });
  if (!out.ok) throw new Error(`fixture refused: ${out.reason}`);
  return out.data;
}
const mapOf = (...d: SwimmerBestsData[]): ReadonlyMap<string, SwimmerBestsData> => new Map(d.map((x) => [x.swimmerId, x]));
const statusOf = (m: ReturnType<typeof mergeLcmBests>, swimmerId: string): LcmSwimmerStatus => {
  const found = m.swimmers.find((s) => s.swimmerId === swimmerId);
  if (!found) throw new Error(`no status for ${swimmerId}`);
  return found.status;
};
const lcmSwims = (model: MeetModel) => model.swims.filter((s) => s.swimId.startsWith('lcm:'));
const merge = (data: SwimmerBestsData[], over: Parameters<typeof lcmMeet>[0] = {}, sourcing = SOURCING_ON) => {
  const meet = lcmMeet(over);
  return { meet, out: mergeLcmBests(meet, SNAPSHOT_SWIMMERS, mapOf(...data), sourcing) };
};

describe('T-L2: an LCM 400 Freestyle seeds the 500 and converts from the 400', () => {
  const data = bests(SWIMMER_A, [bestsRow({ id: 401, distance: 400, time: '240.00', date: '2026-02-01' })]);

  it('has eventKey 500 Freestyle, recorded course LCM, the recorded time, and a statement keyed by the 400', () => {
    const { out } = merge([data]);
    const [swim] = lcmSwims(out.model);
    expect(swim).toMatchObject({ swimId: 'lcm:401', swimmerId: SWIMMER_A, eventKey: '500 Freestyle', recordedCourse: 'LCM', date: '2026-02-01', seasonId: null, flags: {} });
    expect(swim!.recordedTime).toStrictEqual({ text: '4:00.00', hundredths: 24000 });
    expect(swim!.scy).toMatchObject({ kind: 'converted', estimated: true, hundredths: SCY_OF('400 Freestyle', 24000), basis: { method: 'lcm_scy_tool_derived', lcmEventKey: '400 Freestyle', scyEventKey: '500 Freestyle' } });
    expect(swim!.origin).toStrictEqual({ kind: 'history-fetch', fetchedAt: FETCHED_AT, url: bestsPath(SWIMMER_A) });
  });

  it('validates, and seeds the 500 Freestyle with the converted time as an estimate', () => {
    const { meet, out } = merge([data]);
    expect(() => validateMeetModel(JSON.parse(JSON.stringify(out.model)))).not.toThrow();
    const entry = { kind: 'individual', teamId: '58', swimmerId: SWIMMER_A, eventKey: '500 Freestyle', gender: 'Men', seedSwimId: null } as const;
    const lineup: Lineup = { ...meet.lineup, entries: [entry] };
    const seed = captureReportFacts(out.model, lineup, SOURCING_ON).seeds[entryKey(entry)];
    expect(seed).toStrictEqual({ kind: 'time', hundredths: SCY_OF('400 Freestyle', 24000), estimated: true });
  });

  it('an LCM 100 Freestyle converts under its own key and stays in the 100', () => {
    const { out } = merge([bests(SWIMMER_A, [bestsRow({ id: 1, distance: 100, time: '55.00' })])]);
    const [swim] = lcmSwims(out.model);
    expect(swim).toMatchObject({ eventKey: '100 Freestyle', scy: { kind: 'converted', hundredths: SCY_OF('100 Freestyle', 5500), basis: { lcmEventKey: '100 Freestyle', scyEventKey: '100 Freestyle' } } });
  });

  it('keeps the page swim, and the engine picks the faster yards value', () => {
    // A page swim of 50.00 and an LCM swim whose converted time is lower: both stay, the lower seeds.
    const lcmTime = '50.00';
    const converted = SCY_OF('100 Freestyle', 5000);
    expect(converted).toBeLessThan(5000);
    const { meet, out } = merge([bests(SWIMMER_A, [bestsRow({ id: 2, distance: 100, time: lcmTime })])]);
    expect(out.model.swims.map((s) => s.swimId)).toStrictEqual(['ind:1', 'lcm:2']);
    const entry = { kind: 'individual', teamId: '58', swimmerId: SWIMMER_A, eventKey: '100 Freestyle', gender: 'Men', seedSwimId: null } as const;
    expect(captureReportFacts(out.model, { ...meet.lineup, entries: [entry] }, SOURCING_ON).seeds[entryKey(entry)]).toMatchObject({ kind: 'time', hundredths: converted, estimated: true });
  });

  it('with the toggle off the swim is added and conversions_excluded; with no preset it is no_conversion_available', () => {
    const off = merge([data], {}, SOURCING_OFF).out.model;
    expect(lcmSwims(off)[0]!.scy).toStrictEqual({ kind: 'not-convertible', reason: 'conversions_excluded' });
    const noPreset = merge([data], {}, { ...SOURCING_ON, lcmToScy: null }).out.model;
    expect(lcmSwims(noPreset)[0]!.scy).toStrictEqual({ kind: 'not-convertible', reason: 'no_conversion_available' });
  });

  it('the swim a row adds is the same whatever the toggle: only the statement differs', () => {
    const on = lcmSwims(merge([data]).out.model)[0]!;
    const off = lcmSwims(merge([data], {}, SOURCING_OFF).out.model)[0]!;
    expect({ ...on, scy: null }).toStrictEqual({ ...off, scy: null });
  });
});

describe('T-L4: an empty answer is a verified answer', () => {
  it('[] gives none, a swimmer with no data gives not-fetched, and the two differ', () => {
    const { out } = merge([bests(SWIMMER_A, [])]);
    expect(statusOf(out, SWIMMER_A)).toStrictEqual({ kind: 'none' });
    expect(statusOf(out, SWIMMER_B)).toStrictEqual({ kind: 'not-fetched' });
    expect(statusOf(out, SWIMMER_A)).not.toStrictEqual(statusOf(out, SWIMMER_B));
    expect(lcmSwims(out.model)).toHaveLength(0);
  });

  it('data with only yards, SCM, dive and relay rows is none, not none-in-range', () => {
    const d = bests(SWIMMER_A, [
      bestsRow({ course: 'Y', distance: 50 }),
      bestsRow({ course: 'S', distance: 50 }),
      bestsRow({ stroke: 'H', distance: 1, course: '6' }),
      bestsRow({ relayId: 4, distance: 50 }),
    ]);
    expect(statusOf(merge([d]).out, SWIMMER_A)).toStrictEqual({ kind: 'none' });
  });

  it('every snapshot swimmer has a status, in team order then by id', () => {
    const { out } = merge([]);
    expect(out.swimmers.map((s) => [s.teamId, s.swimmerId, s.status.kind])).toStrictEqual([
      ['58', SWIMMER_A, 'not-fetched'],
      ['58', SWIMMER_B, 'not-fetched'],
      ['58', SWIMMER_W, 'not-fetched'],
      ['59', SWIMMER_C, 'not-fetched'],
    ]);
  });

  it('with nothing fetched the model and the lineup are the input objects', () => {
    const meet = lcmMeet();
    const out = mergeLcmBests(meet, SNAPSHOT_SWIMMERS, new Map(), SOURCING_ON);
    expect(out.model).toBe(meet.model);
    expect(out.lineup).toBe(meet.lineup);
  });
});

describe('T-L5: a converted LCM swim is tagged exactly as a real SCY swim of its converted time, and as estimated', () => {
  const T = closeThresholdFromPercent(1);
  const SEASON = '2026-2027';
  const lcmKeyOf = (yards: string): string => recordedEventKeyFor(yards, 'LCM');

  /** The slowest published D2 standard for a yards event, read from the engine's own tables. */
  const slowestStandard = (event: string): number => {
    const lookup = getCutlinesForSwim('Men', event, 'D2', SEASON, 'SCY');
    if (lookup.status !== 'ok') throw new Error(`no D2 ${event} SCY table: ${lookup.status}`);
    return Math.max(...lookup.tiers.map((t) => parseTimeText(t.time)!.hundredths));
  };
  /** The largest LCM time whose converted time is at or under `target`. */
  const lcmClearing = (lcmKey: string, target: number): number => {
    let lcm = Math.floor(target * 1.3) + 3000;
    while (SCY_OF(lcmKey, lcm) > target) lcm -= 1;
    return lcm;
  };
  const tagOfMerged = (yardsKey: string, lcmHundredths: number) => {
    const { out } = merge([bests(SWIMMER_A, [bestsRow({ id: 9, distance: Number(lcmKeyOf(yardsKey).split(' ')[0]), time: (lcmHundredths / 100).toFixed(2) })])]);
    const swim = lcmSwims(out.model)[0]!;
    const swimmer = out.model.swimmers.find((x) => x.swimmerId === SWIMMER_A)!;
    return { swim, tag: cutTagForSwim(swim, swimmer, out.model.teams[0]!, T), swimmer, team: out.model.teams[0]! };
  };
  /** The oracle: a real SCY swim of `hundredths` in `yardsKey`, tagged by the same engine. */
  const oracle = (yardsKey: string, hundredths: number, swimmer: Parameters<typeof cutTagForSwim>[1], team: Parameters<typeof cutTagForSwim>[2]) =>
    cutTagForSwim(
      {
        swimId: 'oracle',
        swimmerId: SWIMMER_A,
        eventKey: yardsKey,
        recordedCourse: 'SCY',
        recordedTime: { text: formatHundredths(hundredths), hundredths },
        date: null,
        seasonId: null,
        flags: {},
        scy: { kind: 'recorded-scy' },
        origin: { kind: 'simulator', snapshotId: 'oracle' },
      },
      swimmer,
      team,
      T,
    );
  const sameTier = (a: CutTag, b: CutTag) => {
    if (a.kind !== 'estimated-achieved' || b.kind !== 'achieved') throw new Error(`${a.kind} / ${b.kind}`);
    const { kind: _k1, basis: _b, convertedHundredths: _c, ...ea } = a;
    const { kind: _k2, ...ac } = b;
    return { ea, ac };
  };

  it.each([
    ['100 Freestyle', '100 Freestyle'],
    ['400 Freestyle', '500 Freestyle'],
  ])('LCM %s (yards %s): a time whose converted value just clears a standard earns the tier a real SCY swim of that value earns', (_lcm, yards) => {
    const standard = slowestStandard(yards);
    const lcmKey = lcmKeyOf(yards);
    const lcm = lcmClearing(lcmKey, standard);
    const converted = SCY_OF(lcmKey, lcm);
    expect(converted).toBeLessThanOrEqual(standard);
    const { swim, tag, swimmer, team } = tagOfMerged(yards, lcm);
    expect(swim.eventKey).toBe(yards);
    const real = oracle(yards, converted, swimmer, team);
    expect(real.kind).toBe('achieved');
    expect(tag.kind).toBe('estimated-achieved');
    const { ea, ac } = sameTier(tag, real);
    expect(ea).toStrictEqual(ac);
    expect(tag.kind === 'estimated-achieved' && tag.convertedHundredths).toBe(converted);
    // The discriminating fact: judging the raw long-course time gives another tag. For the 100 it clears nothing; for the 400 (a shorter
    // distance than the 500 it competes as) it clears a stricter tier by a larger margin.
    expect(oracle(yards, lcm, swimmer, team)).not.toStrictEqual(real);
    if (yards === '100 Freestyle') expect(lcm).toBeGreaterThan(standard);
  });

  it.each([
    ['100 Freestyle', '100 Freestyle'],
    ['400 Freestyle', '500 Freestyle'],
  ])('mirror, LCM %s: one hundredth slower converts just over the standard, and is not tagged as achieved', (_lcm, yards) => {
    const standard = slowestStandard(yards);
    const lcmKey = lcmKeyOf(yards);
    const lcm = lcmClearing(lcmKey, standard) + 1;
    const converted = SCY_OF(lcmKey, lcm);
    expect(converted).toBeGreaterThan(standard);
    const { tag, swimmer, team } = tagOfMerged(yards, lcm);
    const real = oracle(yards, converted, swimmer, team);
    expect(real.kind).not.toBe('achieved');
    expect(tag.kind).not.toBe('estimated-achieved');
    expect(tag.kind).not.toBe('achieved');
    // No cut cleared, so the converted swim reads as converted with no indicative cut, never as a cut.
    expect(tag).toStrictEqual({ kind: 'converted', indicative: null });
  });

  it('a converted swim is never tagged achieved, over a sweep of times around the standard', () => {
    const standard = slowestStandard('100 Freestyle');
    const lcm = lcmClearing('100 Freestyle', standard);
    for (let t = lcm - 300; t <= lcm + 300; t += 17) {
      expect(tagOfMerged('100 Freestyle', t).tag.kind, String(t)).not.toBe('achieved');
    }
  });
});

describe('T-L6: recordedEventKeyFor and scyEventKeyFor are inverses on the three distance freestyles', () => {
  it.each([
    ['400 Freestyle', '500 Freestyle'],
    ['800 Freestyle', '1000 Freestyle'],
    ['1500 Freestyle', '1650 Freestyle'],
    ['100 Freestyle', '100 Freestyle'],
    ['200 Butterfly', '200 Butterfly'],
  ])('%s as swum in LCM competes as %s', (lcm, scy) => {
    expect(scyEventKeyFor(lcm, 'LCM')).toBe(scy);
    expect(recordedEventKeyFor(scy, 'LCM')).toBe(lcm);
    expect(recordedEventKeyFor(scyEventKeyFor(lcm, 'LCM'), 'LCM')).toBe(lcm);
  });

  it('an SCY key is never changed, in either direction', () => {
    expect(recordedEventKeyFor('500 Freestyle', 'SCY')).toBe('500 Freestyle');
    expect(scyEventKeyFor('500 Freestyle', 'SCY')).toBe('500 Freestyle');
  });
});

describe('T-D1: the date window is inclusive at both ends and compares the swim date', () => {
  // Two events are in the meet, so two swimmers carry the four boundary rows.
  const edges = bests(SWIMMER_A, [
    bestsRow({ id: 1, distance: 100, time: '55.00', date: '2025-09-01' }), // the first day
    bestsRow({ id: 2, distance: 400, time: '240.00', date: '2026-08-31' }), // the last day
  ]);
  const outside = bests(SWIMMER_B, [
    bestsRow({ id: 3, distance: 100, time: '56.00', date: '2025-08-31' }), // one day before
    bestsRow({ id: 4, distance: 400, time: '241.00', date: '2026-09-01' }), // one day after
  ]);

  it('keeps a best dated on the first day and on the last day', () => {
    const s = statusOf(merge([edges]).out, SWIMMER_A);
    expect(s).toMatchObject({ kind: 'added', swimIds: ['lcm:1', 'lcm:2'], outside: [], notInMeet: 0 });
  });

  it('lists a best one day outside either end, with its event, time and date, and uses neither', () => {
    const { out } = merge([outside]);
    expect(statusOf(out, SWIMMER_B)).toStrictEqual({
      kind: 'none-in-range',
      outside: [
        { rowId: '3', recordedEventKey: '100 Freestyle', time: { text: '56.00', hundredths: 5600 }, date: '2025-08-31' },
        { rowId: '4', recordedEventKey: '400 Freestyle', time: { text: '4:01.00', hundredths: 24100 }, date: '2026-09-01' },
      ],
    });
    expect(lcmSwims(out.model)).toHaveLength(0);
  });

  it('a swimmer with a best inside and a best outside is added, with the outside one listed', () => {
    const d = bests(SWIMMER_A, [bestsRow({ id: 5, distance: 100, time: '55.00', date: '2026-01-01' }), bestsRow({ id: 6, distance: 400, time: '240.00', date: '2023-07-14' })]);
    const s = statusOf(merge([d]).out, SWIMMER_A);
    expect(s).toMatchObject({ kind: 'added', swimIds: ['lcm:5'], notInMeet: 0 });
    expect(s.kind === 'added' && s.outside.map((o) => o.rowId)).toStrictEqual(['6']);
  });

  it('compares the swim date, not the fetch time: a fetch after the window still uses an in-window swim', () => {
    expect(FETCHED_AT > '2026-08-31').toBe(true);
    expect(lcmSwims(merge([edges]).out.model)).toHaveLength(2);
  });
});

describe('T-D2: a changed record range filters again from the same data, with no new request', () => {
  const d = bests(SWIMMER_A, [bestsRow({ id: 1, distance: 100, time: '55.00', date: '2023-07-14' })]);
  it('the same parsed data is outside one window and inside another', () => {
    expect(statusOf(merge([d]).out, SWIMMER_A).kind).toBe('none-in-range');
    const wider = merge([d], { recordRange: { kind: 'dates', from: '2022-09-01', to: '2023-08-31' } }).out;
    expect(statusOf(wider, SWIMMER_A)).toMatchObject({ kind: 'added', swimIds: ['lcm:1'] });
    expect(lcmSwims(wider.model)).toHaveLength(1);
  });
});

describe('T-D3: a seasons range refuses every swimmer that has data', () => {
  it('refuses them all, adds nothing, and leaves a swimmer with no data not-fetched', () => {
    const { meet, out } = merge([bests(SWIMMER_A, [bestsRow({ id: 1 })]), bests(SWIMMER_B, [])], { recordRange: { kind: 'seasons', seasonIds: ['2025-2026'] } });
    expect(statusOf(out, SWIMMER_A)).toMatchObject({ kind: 'refused', reason: expect.stringContaining('dates') });
    expect(statusOf(out, SWIMMER_B).kind).toBe('refused');
    expect(statusOf(out, SWIMMER_W)).toStrictEqual({ kind: 'not-fetched' });
    expect(out.model).toBe(meet.model);
  });
});

describe('T-M: the merge places swims on the snapshot swimmer and ignores what it was not asked about', () => {
  it('ignores cached data for a swimmer the snapshot does not list', () => {
    const stray = bests('1999999', [bestsRow({ id: 77, swimmerId: 1999999, distance: 100 })]);
    const { out } = merge([stray, bests(SWIMMER_A, [bestsRow({ id: 1, distance: 100 })])]);
    expect(out.swimmers.map((s) => s.swimmerId)).not.toContain('1999999');
    expect(lcmSwims(out.model).map((s) => s.swimId)).toStrictEqual(['lcm:1']);
  });

  it('refuses both swimmers when two data sets share a row id, and adds neither', () => {
    const a = bests(SWIMMER_A, [bestsRow({ id: 42, distance: 100 })]);
    const c = bests(SWIMMER_C, [bestsRow({ id: 42, distance: 100 })]);
    const b = bests(SWIMMER_B, [bestsRow({ id: 43, distance: 100 })]);
    const { out } = merge([a, b, c]);
    expect(statusOf(out, SWIMMER_A)).toMatchObject({ kind: 'refused', reason: expect.stringContaining('42') });
    expect(statusOf(out, SWIMMER_C)).toMatchObject({ kind: 'refused', reason: expect.stringContaining('42') });
    expect(statusOf(out, SWIMMER_B)).toMatchObject({ kind: 'added', swimIds: ['lcm:43'] });
    expect(lcmSwims(out.model).map((s) => s.swimId)).toStrictEqual(['lcm:43']);
  });

  it('keeps a row swum for another team on the snapshot swimmer, and labels it', () => {
    const d = bests(SWIMMER_A, [bestsRow({ id: 5, distance: 100, teamId: 900009 }), bestsRow({ id: 6, distance: 400, teamId: 58 }), bestsRow({ id: 7, distance: 50, teamId: null })]);
    const { out } = merge([d]);
    const s = statusOf(out, SWIMMER_A);
    expect(s).toMatchObject({ kind: 'added', swimIds: ['lcm:5', 'lcm:6'], crossTeam: [{ swimId: 'lcm:5', teamId: '900009' }], notInMeet: 1 });
    for (const swim of lcmSwims(out.model)) expect(swim.swimmerId).toBe(SWIMMER_A);
    // The team of the swimmer in the model is untouched.
    expect(out.model.swimmers.find((x) => x.swimmerId === SWIMMER_A)!.teamId).toBe('58');
    expect(out.swimmers.find((x) => x.swimmerId === SWIMMER_A)!.teamId).toBe('58');
  });

  it('counts a yards event the meet does not hold as notInMeet, and adds nothing for it', () => {
    // The meet holds the 100 and 500 Freestyle. A 200 Free, a 50 Free and a 1500 Free (the 1650) are not in it.
    const d = bests(SWIMMER_A, [bestsRow({ id: 1, distance: 200, time: '120.00' }), bestsRow({ id: 2, distance: 50, time: '25.00' }), bestsRow({ id: 3, distance: 1500, time: '1000.00' })]);
    const { out } = merge([d]);
    expect(statusOf(out, SWIMMER_A)).toStrictEqual({ kind: 'none-in-meet', outside: [], notInMeet: 3 });
    expect(lcmSwims(out.model)).toHaveLength(0);
  });

  it('R1 precedence: no in-window row is none-in-range; in-window rows all outside the meet are none-in-meet; one swim or more is added', () => {
    const outside = bestsRow({ id: 1, distance: 400, time: '240.00', date: '2023-07-14' });
    const notHeld = bestsRow({ id: 2, distance: 200, time: '120.00' });
    const held = bestsRow({ id: 3, distance: 100, time: '55.00' });
    // Only an out-of-window row: none-in-range, even though its event is held.
    expect(statusOf(merge([bests(SWIMMER_A, [outside])]).out, SWIMMER_A).kind).toBe('none-in-range');
    // An out-of-window row and an in-window row the meet does not hold: none-in-meet, with the outside row listed.
    const s2 = statusOf(merge([bests(SWIMMER_A, [outside, notHeld])]).out, SWIMMER_A);
    expect(s2).toMatchObject({ kind: 'none-in-meet', notInMeet: 1 });
    expect(s2.kind === 'none-in-meet' && s2.outside.map((o) => o.rowId)).toStrictEqual(['1']);
    // One held row among the not-held ones: added, with a non-empty swimIds and the count of the rest.
    const s3 = statusOf(merge([bests(SWIMMER_A, [notHeld, held])]).out, SWIMMER_A);
    expect(s3).toMatchObject({ kind: 'added', swimIds: ['lcm:3'], notInMeet: 1 });
  });

  it('an added status never has an empty swimIds, whatever the rows', () => {
    const sets = [[], [bestsRow({ id: 1, distance: 200, time: '120.00' })], [bestsRow({ id: 1, date: '2020-01-01' })], [bestsRow({ id: 1 })]];
    for (const rows of sets) {
      const s = statusOf(merge([bests(SWIMMER_A, rows)]).out, SWIMMER_A);
      if (s.kind === 'added') expect(s.swimIds.length).toBeGreaterThan(0);
    }
  });

  it('the meet event is looked up by the swimmer gender', () => {
    const meet = lcmMeet();
    const menOnly = validateMeetModel({ ...meet.model, events: meet.model.events.filter((e) => e.gender === 'Men') });
    const w = bests(SWIMMER_W, [bestsRow({ id: 8, distance: 100, gender: 'F' })], 'F');
    const a = bests(SWIMMER_A, [bestsRow({ id: 9, distance: 100 })]);
    const out = mergeLcmBests({ model: menOnly, lineup: meet.lineup }, SNAPSHOT_SWIMMERS, mapOf(w, a), SOURCING_ON);
    expect(statusOf(out, SWIMMER_W)).toStrictEqual({ kind: 'none-in-meet', outside: [], notInMeet: 1 });
    expect(statusOf(out, SWIMMER_A)).toMatchObject({ kind: 'added', swimIds: ['lcm:9'] });
    // The women's swim, when the women's event exists, is added for the woman.
    const both = merge([w]).out;
    expect(lcmSwims(both.model)[0]).toMatchObject({ swimmerId: SWIMMER_W, eventKey: '100 Freestyle' });
  });

  it('flags an exhibition swim and no other', () => {
    const d = bests(SWIMMER_A, [bestsRow({ id: 1, distance: 100, exhibition: true }), bestsRow({ id: 2, distance: 400 })]);
    const swims = lcmSwims(merge([d]).out.model);
    expect(swims.map((s) => s.flags)).toStrictEqual([{ exhibition: true }, {}]);
  });

  it('does not change its input and returns the same lineup object', () => {
    const meet = lcmMeet();
    const before = JSON.stringify(meet);
    const out = mergeLcmBests(meet, SNAPSHOT_SWIMMERS, mapOf(bests(SWIMMER_A, [bestsRow({ id: 1 })])), SOURCING_ON);
    expect(JSON.stringify(meet)).toBe(before);
    expect(out.lineup).toBe(meet.lineup);
    expect(out.model).not.toBe(meet.model);
    expect(out.model.swims.slice(0, 1)).toStrictEqual(meet.model.swims);
  });

  it('is deterministic: the same inputs give an equal result', () => {
    const d = bests(SWIMMER_A, [bestsRow({ id: 1 }), bestsRow({ id: 2, distance: 400 })]);
    expect(merge([d]).out).toStrictEqual(merge([d]).out);
  });

  it('throws for a caller bug, not a data condition', () => {
    const meet = lcmMeet();
    const lie = new Map(SNAPSHOT_SWIMMERS);
    lie.set('58', new Set([SWIMMER_A, SWIMMER_B, SWIMMER_W, '1555555']));
    expect(() => mergeLcmBests(meet, lie, new Map(), SOURCING_ON)).toThrow(LcmMergeError);
    expect(() => mergeLcmBests(meet, SNAPSHOT_SWIMMERS, new Map([[SWIMMER_B, bests(SWIMMER_A, [])]]), SOURCING_ON)).toThrow(LcmMergeError);
    // A row id the model already holds fails the validator rather than shadow a swim.
    const taken = validateMeetModel({ ...meet.model, swims: [...meet.model.swims, { ...pageSwim('lcm:1', SWIMMER_A, '100 Freestyle', 5100) }] });
    expect(() => mergeLcmBests({ model: taken, lineup: meet.lineup }, SNAPSHOT_SWIMMERS, mapOf(bests(SWIMMER_A, [bestsRow({ id: 1 })])), SOURCING_ON)).toThrow(/lcm:1/);
  });

  it('runs after the split merge and leaves its splits, its swims and the lineup unchanged', () => {
    const tiny = tinyMeet();
    const window = parseOk(
      {
        swimmers: [
          swimmerRow('a', {}),
          swimmerRow('b', {}),
          swimmerRow('c', { splits: [windowRow({ stroke: '4', distance: 50, time: '23.00', fly: true })] }),
          swimmerRow('d', {}),
        ],
        relays: [],
      },
      { teamId: '1', path: windowPath('1', 'M') },
    );
    const split = mergeSplitWindows(tiny, TINY_SWIMMERS, new Map([['1', window]]), SOURCING_ON);
    const data: SwimmerBestsData = {
      swimmerId: 'd',
      path: bestsPath('1000009'),
      fetchedAt: FETCHED_AT,
      lcm: [{ rowId: '31', recordedEventKey: '50 Freestyle', time: { text: '25.00', hundredths: 2500 }, date: '2026-01-05', teamId: '1', exhibition: false }],
      dropped: { relay: 0, dive: 0, yards: 0, scm: 0, notLegal: 0, timecode: 0 },
    };
    const out = mergeLcmBests({ model: split.model, lineup: split.lineup }, TINY_SWIMMERS, new Map([['d', data]]), SOURCING_ON);
    expect(out.lineup).toBe(split.lineup);
    expect(out.model.relaySplits).toStrictEqual(split.model.relaySplits);
    expect(out.model.events).toStrictEqual(split.model.events);
    expect(out.model.swims.slice(0, split.model.swims.length)).toStrictEqual(split.model.swims);
    expect(out.model.swims.slice(split.model.swims.length)).toHaveLength(1);
    expect(out.model.swims.at(-1)).toMatchObject({ swimId: 'lcm:31', swimmerId: 'd', eventKey: '50 Freestyle', recordedCourse: 'LCM' });
    expect(statusOf(out, 'd')).toMatchObject({ kind: 'added', swimIds: ['lcm:31'] });
  });
});

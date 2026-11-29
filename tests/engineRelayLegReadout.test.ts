/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b T-R: `relayLegReadout` (plans/2026-10-25/D7-F1_3B-SPEC.md section 4).
 *
 * The readout is built on the engine's own `resolveLineup` and `readLeg`, so its totals must equal the values `scoreMeet`
 * ranks relays by. Two checks stand in for "the scoreMeet relay value", because `ResultRow` carries no time:
 *  - `captureReportFacts` (which reads the same resolved value) for every relay of the four recorded configs A to D and for
 *    a synthetic meet;
 *  - the places in `scoreMeet`'s own rows, which must run in the order of the readout totals.
 *
 * SYNTHETIC meet for the flyover and converted legs: every id and time is invented.
 */
import { describe, expect, it } from 'vitest';
import { captureReportFacts, formatHundredths, relayLegReadout, requireComplete, scoreMeet, splitScyValue, validateMeetModel } from '@omniswim/engine';
import { convertToSCY } from '@omniswim/engine/lib/scyConversion';
import { Gender as LegacyGender } from '@omniswim/engine/types';
import type { Lineup, MeetModel, MeetSwim, RelayEntry, RelaySplit, SourcingSettings } from '@omniswim/engine';
import { adaptSimulatorSnapshot, SIMULATOR_SOURCING } from '@omniswim/swimcloud/browser';
import { buildSnapshot } from './helpers/simulatorFixtures';
import type { ConfigName } from './helpers/simulatorFixtures';

describe('T-R: relayLegReadout equals the scoreMeet relay values on the recorded configs', () => {
  for (const name of ['A', 'B', 'C', 'D'] as ConfigName[]) {
    it(`config ${name}: every relay's total is its seed fact, its page time and the sum of its legs, in scoreMeet's order`, () => {
      const outcome = adaptSimulatorSnapshot(buildSnapshot(name).snapshot, { meetKey: `r-${name}`, snapshotId: `r-${name}` });
      if (outcome.kind !== 'ready') throw new Error('not ready');
      const { model, lineup, preset } = outcome.adapted;
      const rules = requireComplete(preset.preset as never);
      const readouts = relayLegReadout(model, lineup, SIMULATOR_SOURCING);
      const relayEntries = lineup.entries.filter((e) => e.kind === 'relay');
      expect(readouts).toHaveLength(relayEntries.length);
      expect(readouts.length).toBeGreaterThan(4);

      const facts = captureReportFacts(model, lineup, SIMULATOR_SOURCING);
      for (const r of readouts) {
        const seed = facts.seeds[r.entryKey];
        expect(seed?.kind, r.entryKey).toBe('time');
        expect(r.total, r.entryKey).toBe(seed?.kind === 'time' ? seed.hundredths : -1);
        expect(r.total, r.entryKey).toBe(lineup.display?.entryTimes[r.entryKey]?.hundredths);
        expect(r.legs.reduce((s, l) => s + (l.value as number), 0)).toBe(r.total);
        expect(r.legs).toHaveLength(4);
        // The page's lineup has only split and flat-start legs: no flyover and no estimate.
        expect(r.legs.every((l) => l.flat === null && l.estimate === null && (l.basis === 'split' || l.basis === 'flat-start-swim'))).toBe(true);
      }

      // The places scoreMeet gave run in the order of the totals.
      const results = scoreMeet(model, lineup, [], rules, SIMULATOR_SOURCING);
      const totalOf = new Map(readouts.map((r) => [r.entryKey, r.total as number]));
      let checked = 0;
      for (const event of results.events) {
        const placed = event.rows.filter((row) => totalOf.has(row.entryKey) && row.place !== null).sort((a, b) => (a.place as number) - (b.place as number));
        for (let i = 1; i < placed.length; i += 1) {
          expect(totalOf.get(placed[i]!.entryKey)!, `${event.eventKey} place ${placed[i]!.place}`).toBeGreaterThanOrEqual(totalOf.get(placed[i - 1]!.entryKey)!);
          checked += 1;
        }
      }
      expect(checked).toBeGreaterThan(0);
    });
  }
});

/* ---------------------------------------------------------------------------------------------- */

describe('T-R: a synthetic meet with a flyover, a converted split, a converted flat swim and a leg with no time', () => {
  const EVENT = '400 Freestyle Relay';
  const LEG = '100 Freestyle';
  const origin = { kind: 'simulator', snapshotId: 'synthetic T-R' } as const;
  const tv = (h: number) => ({ text: formatHundredths(h), hundredths: h });
  const swim = (swimId: string, swimmerId: string, hundredths: number, over: Partial<MeetSwim> = {}): MeetSwim => ({
    swimId,
    swimmerId,
    eventKey: LEG,
    recordedCourse: 'SCY',
    recordedTime: tv(hundredths),
    date: null,
    seasonId: null,
    flags: {},
    scy: { kind: 'recorded-scy' },
    origin,
    ...over,
  });
  const scmSplit: RelaySplit = { splitId: 'sp3', swimmerId: 'a3', relayEventKey: null, legPosition: null, start: 'flying', legEventKey: LEG, split: tv(5200), course: 'SCM', date: null, origin };
  const converted4 = swim('s4', 'a4', 5300, { recordedCourse: 'SCM', scy: { kind: 'converted', hundredths: 4900, basis: { method: 'swimcloud', displayedText: '49.00' }, estimated: true } });
  const model: MeetModel = validateMeetModel({
    payloadVersion: 1,
    meetKey: 'synthetic-T-R',
    teams: [{ teamId: 'T1', division: { state: 'known', division: 'D2', season: '2026-2027' } }],
    swimmers: ['a1', 'a2', 'a3', 'a4'].map((swimmerId) => ({ swimmerId, teamId: 'T1', gender: 'Men', classYear: null, roster: 'member' })),
    events: [
      { eventKey: EVENT, gender: 'Men', kind: 'relay', distanceYards: 400, relayKind: 'freestyle' },
      { eventKey: LEG, gender: 'Men', kind: 'individual', distanceYards: 100, relayKind: null },
    ],
    swims: [swim('s1', 'a1', 5000), swim('s2', 'a2', 4950), converted4],
    relaySplits: [scmSplit],
    recordRange: { kind: 'dates', from: '2025-09-01', to: '2026-08-31' },
    extendedWindow: false,
    observedScores: null,
  });
  const lineupWith = (legs: unknown): Lineup => ({
    payloadVersion: 1,
    meetKey: 'synthetic-T-R',
    entries: [{ kind: 'relay', teamId: 'T1', eventKey: EVENT, gender: 'Men', letter: 'A', legs: legs as RelayEntry['legs'] }],
  });
  const legs = [
    { swimmerId: 'a1', basis: { kind: 'flat-start-swim', swimId: 's1' } },
    { swimmerId: 'a2', basis: { kind: 'flyover-estimate', swimId: 's2' } },
    { swimmerId: 'a3', basis: { kind: 'split', splitId: 'sp3' } },
    { swimmerId: 'a4', basis: { kind: 'flyover-estimate', swimId: 's4' } },
  ];
  const sourcing = (hundredths: number): SourcingSettings => ({ includeConvertedSwims: true, lcmToScy: null, flyover: { state: 'set', hundredths } });

  it('values each leg as scoreMeet does, and says how: flat, flyover estimate, converted split, flyover on a converted swim', () => {
    const lineup = lineupWith(legs);
    const s = sourcing(30);
    const [r] = relayLegReadout(model, lineup, s);
    // The converted split's expected value, not read from the readout: the legacy NCAA converter (D2, men, SCM to SCY, 100 Freestyle) on 52.00,
    // pinned to its published-table output 46.59 (the 0.896 factor truncated: floor(5200 * 0.896) = 4659 hundredths), and the engine's splitScyValue.
    const legacy = Math.round(Number(convertToSCY('52.00', LEG, LegacyGender.MEN, 'SCM', { division: 'D2' })) * 100);
    const converted3 = 4659;
    expect(legacy).toBe(converted3);
    expect(splitScyValue(scmSplit, model.teams[0]!.division, 'Men', s)).toBe(converted3);
    // The flyover is never subtracted from a split, and the conversion is not skipped.
    expect(r!.legs[2]!.value).toBe(converted3);
    expect(r!.legs[2]!.value).not.toBe(5200);
    expect(r!.legs[2]!.value).not.toBe(converted3 - 30);
    expect(r!.legs.map((l) => [l.basis, l.value, l.estimate])).toEqual([
      ['flat-start-swim', 5000, null],
      ['flyover-estimate', 4950 - 30, { kind: 'flyover' }],
      ['split', converted3, { kind: 'converted-split' }],
      ['flyover-estimate', 4900 - 30, { kind: 'flyover', usedConverted: true }],
    ]);
    // The flat swim behind a flyover leg: its id, its recorded course and time, and its yards time.
    expect(r!.legs[0]!.flat).toBeNull();
    expect(r!.legs[1]!.flat).toEqual({ swimId: 's2', recordedCourse: 'SCY', recordedTime: tv(4950), scy: 4950 });
    expect(r!.legs[2]!.flat).toBeNull();
    expect(r!.legs[3]!.flat).toEqual({ swimId: 's4', recordedCourse: 'SCM', recordedTime: tv(5300), scy: 4900 });
    expect(r!.total).toBe(5000 + 4920 + converted3 + 4870);
    const fact = captureReportFacts(model, lineup, s).seeds[r!.entryKey];
    expect(fact).toEqual({ kind: 'time', hundredths: r!.total, estimated: true });
    expect(r).toMatchObject({ entryKey: 'r|T1|400 Freestyle Relay|Men|A', teamId: 'T1', gender: 'Men', eventKey: EVENT });
  });

  it('F1.2 T-R: a converted split and a converted flat swim carry the course and time they were recorded in; no other leg does', () => {
    // Leg 1 is the converted flat swim s4 (SCM 53.00), leg 2 a flyover on an SCY swim, leg 3 the converted split sp3 (SCM 52.00)
    // and leg 4 a no-time leg.
    const lineup = lineupWith([
      { swimmerId: 'a4', basis: { kind: 'flat-start-swim', swimId: 's4' } },
      legs[1],
      legs[2],
      { swimmerId: 'a1', basis: { kind: 'no-time' } },
    ]);
    const [r] = relayLegReadout(model, lineup, sourcing(30));
    expect(r!.legs[0]).toMatchObject({ basis: 'flat-start-swim', estimate: { kind: 'converted-swim' }, recorded: { course: 'SCM', time: tv(5300) } });
    expect(r!.legs[2]).toMatchObject({ basis: 'split', estimate: { kind: 'converted-split' }, recorded: { course: 'SCM', time: tv(5200) } });
    // Not converted, or converted only through a flyover estimate: no recorded field at all.
    expect(r!.legs[1]).not.toHaveProperty('recorded');
    expect(r!.legs[3]).not.toHaveProperty('recorded');
    // A flyover leg on the converted swim keeps its own mark and carries no recorded field (its flat swim holds the recorded time).
    const flyConverted = lineupWith([legs[0], legs[1], legs[2], legs[3]]);
    const [f] = relayLegReadout(model, flyConverted, sourcing(30));
    expect(f!.legs[3]!.estimate).toStrictEqual({ kind: 'flyover', usedConverted: true });
    expect(f!.legs[3]).not.toHaveProperty('recorded');
    expect(f!.legs[0]).not.toHaveProperty('recorded');
  });

  it('F1.2 T-R: an LCM flat swim reports LCM and its own time', () => {
    const lcmSwim = swim('s5', 'a4', 11000, { recordedCourse: 'LCM', scy: { kind: 'converted', hundredths: 9000, basis: { method: 'swimcloud', displayedText: '1:30.00' }, estimated: true } });
    const lcmModel = validateMeetModel({ ...model, swims: [...model.swims, lcmSwim] });
    const lineup = lineupWith([{ swimmerId: 'a4', basis: { kind: 'flat-start-swim', swimId: 's5' } }, legs[1], legs[2], { swimmerId: 'a1', basis: { kind: 'no-time' } }]);
    const [r] = relayLegReadout(lcmModel, lineup, sourcing(30));
    expect(r!.legs[0]).toMatchObject({ value: 9000, recorded: { course: 'LCM', time: tv(11000) } });
  });

  it('a flyover leg with the flyover unset has no value, no flat swim, and the relay has no total (never 0)', () => {
    const lineup = lineupWith(legs);
    const [r] = relayLegReadout(model, lineup, { includeConvertedSwims: true, lcmToScy: null, flyover: { state: 'unset' } });
    expect(r!.legs[1]).toMatchObject({ basis: 'flyover-estimate', value: null, estimate: null, flat: null });
    expect(r!.legs[3]).toMatchObject({ value: null, estimate: null, flat: null });
    expect(r!.total).toBeNull();
    expect(captureReportFacts(model, lineup, SIMULATOR_SOURCING).seeds[r!.entryKey]).toEqual({ kind: 'none', reason: 'no_time' });
  });

  it('a no-time leg gives a null value and a null total, in agreement with the report facts', () => {
    const lineup = lineupWith([legs[0], { swimmerId: 'a2', basis: { kind: 'no-time' } }, legs[2], legs[3]]);
    const s = sourcing(30);
    const [r] = relayLegReadout(model, lineup, s);
    expect(r!.legs[1]).toEqual({ swimmerId: 'a2', basis: 'no-time', value: null, estimate: null, flat: null });
    expect(r!.legs[0]!.value).toBe(5000);
    expect(r!.total).toBeNull();
    expect(captureReportFacts(model, lineup, s).seeds[r!.entryKey]).toEqual({ kind: 'none', reason: 'no_time' });
  });

  it('is a row per relay entry only, and throws what scoreMeet throws for an entry it cannot resolve', () => {
    const individual = { kind: 'individual', teamId: 'T1', swimmerId: 'a1', eventKey: LEG, gender: 'Men', seedSwimId: null } as const;
    const lineup: Lineup = { ...lineupWith(legs), entries: [individual, ...lineupWith(legs).entries] };
    expect(relayLegReadout(model, lineup, sourcing(30))).toHaveLength(1);
    const dangling = lineupWith([{ swimmerId: 'a1', basis: { kind: 'flat-start-swim', swimId: 'nope' } }, ...legs.slice(1)]);
    expect(() => relayLegReadout(model, dangling, sourcing(30))).toThrow(/nope/);
  });
});

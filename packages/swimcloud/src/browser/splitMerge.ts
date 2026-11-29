/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b, the split-window merge (plans/2026-10-25/D7-F1_3B-SPEC.md section 2 "Merge", amendments 5 and 9;
 * decision R101: the window's leadoffs replace the page's leadoffs).
 *
 * `mergeSplitWindows` is pure. It takes the page's adapted model and lineup, the swimmer set of each team as
 * the snapshot's `origRosters` lists it, and the parsed windows (`teamWindow.ts`), and returns a new model and
 * lineup. The input is never changed. The caller decides which window belongs to which team: it must look each
 * team up by the path the current snapshot and season list would build, never by "whatever is cached for team X"
 * (spec trap "cache lookup"). This function trusts the map and checks the rest.
 *
 * ## A team's status
 * - `record-range`: no window for the team. The page's splits and leadoffs stay.
 * - `refused`: a window exists but does not match the snapshot's swimmers (spec trap "swimmer set": compared as
 *   sets, never by size), or its gender is not the meet's. The team keeps its page data.
 * - `window` or `window-empty`: the team is fetched. `window-empty` means the response held no split: a verified
 *   "none in this window", not an unfetched team. Both are fetched teams and both rewrite.
 *
 * ## A fetched team
 * - Its page splits (`split:*`) go. The window's splits come in as `sw:{rowId}`.
 * - Its page leadoffs (`leadoff:*`) go, except one a lineup entry still references: an individual entry's seed or
 *   a relay leg's flat-start swim. That leadoff stays and is listed in `keptLeadoffs`, so no entry loses its seed.
 *   The window's leadoffs come in as `swl:{rowId}`, except one with the same swimmer, event and hundredths as a
 *   kept leadoff (`skippedLeadoffs` counts them).
 * - Every other swim stays as the page had it. The window's individual records are never read.
 * - An individual event a window row names and the model lacks is added to `model.events` (the adapter does the same for every
 *   event a row names), because the model's validator refuses a split or swim of an unknown event.
 * - A relay leg 2 to 4 whose split went is rewritten with the first rule that applies:
 *   1. the fastest window split of the same swimmer, the position's expected leg event and a flying start (a tie
 *      goes to the smaller split id);
 *   2. a `flyover-estimate` on the swimmer's fastest rankable swim of that event, when `estimateFlyingLeg` gives a
 *      value (never when the flyover is unset);
 *   3. `no-time`.
 *   Every rewritten leg is listed in `changedLegs`.
 * - Leg 1 is never rewritten (spec). A free relay is reordered by time, so leg 1 can rest on a page split. That
 *   page split stays, like a kept leadoff, and is listed in `keptSplits`. Nothing dangles and leg 1 does not change.
 *
 * Browser-safe: it imports the engine and its own folder.
 */
import { entryKey, estimateFlyingLeg, expectedLegEvents, validateMeetModel } from '@omniswim/engine';
import type { EventKey, Hundredths, IsoDate, LegBasis, Lineup, LineupEntry, MeetModel, MeetSwim, RelayEntry, RelaySplit, SourcingSettings, SwimmerId, TeamId } from '@omniswim/engine';
import type { SplitWindowData } from './teamWindow';

/** What a fetched team (`window` or `window-empty`) did to the page's data. Plain data: it survives a JSON round trip. */
export interface SplitWindowCounts {
  readonly from: IsoDate;
  readonly to: IsoDate;
  /** Window splits added. */
  readonly splits: number;
  /** Window leadoffs added. */
  readonly leadoffs: number;
  /** Window leadoffs not added: a kept page leadoff has the same swimmer, event and hundredths. */
  readonly skippedLeadoffs: number;
  /** Page leadoffs deleted: no lineup entry referenced them. */
  readonly removedLeadoffs: number;
  /** Page leadoff swim ids kept because a lineup entry references them ("still used by the page lineup"). */
  readonly keptLeadoffs: readonly string[];
  /** Page split ids kept because a leg 1 rests on them (leg 1 is never rewritten). */
  readonly keptSplits: readonly string[];
}

export type SplitWindowStatus =
  | { readonly kind: 'record-range' }
  | ({ readonly kind: 'window' } & SplitWindowCounts)
  | ({ readonly kind: 'window-empty' } & SplitWindowCounts)
  | { readonly kind: 'refused'; readonly reason: string };

export interface SplitWindowTeam {
  readonly teamId: TeamId;
  readonly status: SplitWindowStatus;
}

/** A relay leg the merge rewrote. `leg` is 1-based and always 2, 3 or 4. */
export interface ChangedLeg {
  readonly entryKey: string;
  readonly teamId: TeamId;
  readonly eventKey: EventKey;
  readonly leg: 2 | 3 | 4;
  readonly swimmerId: SwimmerId;
  /** The page split the leg rested on. Always a `split` basis. */
  readonly before: { readonly kind: 'split'; readonly splitId: string };
  /** The page split's hundredths. */
  readonly beforeHundredths: Hundredths;
  /** A window `split`, a `flyover-estimate`, or `no-time`. */
  readonly after: LegBasis;
  /** The window split's hundredths, or the estimate's (flat time minus the flyover). `null` for `no-time`. */
  readonly afterHundredths: Hundredths | null;
}

/** What `mergeSplitWindows` returns: the merged meet and lineup, one status per team, and every rewritten leg. */
export interface SplitWindowMerge {
  readonly model: MeetModel;
  readonly lineup: Lineup;
  /** One row per team of the model, in model order. */
  readonly teams: readonly SplitWindowTeam[];
  readonly changedLegs: readonly ChangedLeg[];
}

const MEET_GENDER: Readonly<Record<'Men' | 'Women', 'M' | 'F'>> = { Men: 'M', Women: 'F' };
const MEET_GENDER_OF: Readonly<Record<'M' | 'F', 'Men' | 'Women'>> = { M: 'Men', F: 'Women' };

const eventId = (gender: string, eventKey: string): string => JSON.stringify([gender, eventKey]);
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** The smaller id first. Row ids are numbers in text, so `sw:9` is smaller than `sw:10` and `ind:9` than `ind:10`; any other id compares as text. */
function compareIds(a: string, b: string): number {
  const na = /^([a-z]+:)(\d+)$/.exec(a);
  const nb = /^([a-z]+:)(\d+)$/.exec(b);
  if (na && nb && na[1] === nb[1]) return Number(na[2]) - Number(nb[2]) || compare(a, b);
  return compare(a, b);
}

/** A leg rewrite found no page split behind a leg it is rewriting. The page lineup and model disagree: nothing is guessed. */
export class SplitMergeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SplitMergeError';
  }
}

function pageSplitHundredths(pageSplits: ReadonlyMap<string, RelaySplit>, splitId: string, entry: string): Hundredths {
  const split = pageSplits.get(splitId);
  if (split === undefined) throw new SplitMergeError(`${entry}: the leg rests on split "${splitId}", which is not in the page model`);
  return split.split.hundredths;
}

function sameSet(a: ReadonlySet<string>, ids: readonly string[]): boolean {
  if (a.size !== ids.length) return false;
  const b = new Set(ids);
  if (b.size !== ids.length) return false;
  for (const id of b) if (!a.has(id)) return false;
  return true;
}

/** The swim ids a lineup entry rests on: an individual's seed, a relay leg's flat swim or flyover swim. */
function referencedSwimIds(lineup: Lineup): Set<string> {
  const out = new Set<string>();
  for (const e of lineup.entries) {
    if (e.kind === 'individual') {
      if (e.seedSwimId !== null) out.add(e.seedSwimId);
      continue;
    }
    for (const leg of e.legs) if (leg.basis.kind === 'flat-start-swim' || leg.basis.kind === 'flyover-estimate') out.add(leg.basis.swimId);
  }
  return out;
}

/** The split ids a relay's leg 1 rests on. */
function leg1SplitIds(lineup: Lineup): Set<string> {
  const out = new Set<string>();
  for (const e of lineup.entries) {
    if (e.kind === 'relay' && e.legs[0].basis.kind === 'split') out.add(e.legs[0].basis.splitId);
  }
  return out;
}

/**
 * The basis for a relay leg whose page split went: rule 1 (the fastest window split of the same swimmer, leg event and
 * flying start; a tie goes to the smaller id), else rule 2 (a flyover estimate on the fastest rankable swim, when the
 * flyover gives a value), else rule 3 (no time). `legEvent` is `null` when the meet names no event for the position.
 */
function chooseLegBasis(
  swimmerId: SwimmerId,
  legEvent: EventKey | null,
  windowSplits: readonly RelaySplit[],
  swims: readonly MeetSwim[],
  sourcing: SourcingSettings,
): { readonly basis: LegBasis; readonly hundredths: Hundredths | null } {
  if (legEvent === null) return { basis: { kind: 'no-time' }, hundredths: null };
  let best: RelaySplit | null = null;
  for (const s of windowSplits) {
    if (s.swimmerId !== swimmerId || s.legEventKey !== legEvent || s.start !== 'flying') continue;
    if (best === null || s.split.hundredths < best.split.hundredths || (s.split.hundredths === best.split.hundredths && compareIds(s.splitId, best.splitId) < 0)) best = s;
  }
  if (best !== null) return { basis: { kind: 'split', splitId: best.splitId }, hundredths: best.split.hundredths };
  let bestSwim: MeetSwim | null = null;
  let bestValue = 0;
  for (const swim of swims) {
    if (swim.swimmerId !== swimmerId || swim.eventKey !== legEvent) continue;
    const estimate = estimateFlyingLeg(swim, legEvent, sourcing.flyover);
    if (estimate === null) continue;
    if (bestSwim === null || estimate.hundredths < bestValue || (estimate.hundredths === bestValue && compareIds(swim.swimId, bestSwim.swimId) < 0)) {
      bestSwim = swim;
      bestValue = estimate.hundredths;
    }
  }
  if (bestSwim !== null) return { basis: { kind: 'flyover-estimate', swimId: bestSwim.swimId }, hundredths: bestValue };
  return { basis: { kind: 'no-time' }, hundredths: null };
}

/** Which windows the merge accepts, and why it refuses the others (a team with no window is in neither). */
function classifyWindows(
  model: MeetModel,
  swimmerIdsByTeam: ReadonlyMap<TeamId, ReadonlySet<SwimmerId>>,
  windows: ReadonlyMap<TeamId, SplitWindowData>,
): { readonly accepted: Map<TeamId, SplitWindowData>; readonly refused: Map<TeamId, string> } {
  const meetGenders = new Set(model.events.map((e) => e.gender));

  // ---- which teams are fetched, and which are refused ----
  const accepted = new Map<TeamId, SplitWindowData>();
  const refused = new Map<TeamId, string>();
  // A window for a team the meet does not hold would otherwise be dropped with no status. That is a caller bug, so it throws.
  for (const teamId of windows.keys()) {
    if (!model.teams.some((t) => t.teamId === teamId)) throw new SplitMergeError(`a split window was given for team ${teamId}, which is not in the meet`);
  }
  for (const team of model.teams) {
    const data = windows.get(team.teamId);
    if (data === undefined) continue;
    const snapshotSet = swimmerIdsByTeam.get(team.teamId);
    if (data.teamId !== team.teamId) refused.set(team.teamId, `the window is for team ${data.teamId}`);
    else if (snapshotSet === undefined) refused.set(team.teamId, 'the snapshot lists no swimmers for this team');
    else if (!sameSet(snapshotSet, data.swimmerIds)) {
      const missing = [...snapshotSet].filter((id) => !data.swimmerIds.includes(id)).length;
      const extra = data.swimmerIds.filter((id) => !snapshotSet.has(id)).length;
      refused.set(team.teamId, `the window lists a different set of swimmers than the page (${missing} missing, ${extra} extra)`);
    } else if (meetGenders.size > 0 && ![...meetGenders].every((g) => MEET_GENDER[g] === data.gender)) {
      refused.set(team.teamId, `the window is for gender ${data.gender}, the meet's events are ${[...meetGenders].join(' and ')}`);
    } else accepted.set(team.teamId, data);
  }

  return { accepted, refused };
}

export function mergeSplitWindows(
  base: { readonly model: MeetModel; readonly lineup: Lineup },
  swimmerIdsByTeam: ReadonlyMap<TeamId, ReadonlySet<SwimmerId>>,
  windows: ReadonlyMap<TeamId, SplitWindowData>,
  sourcing: SourcingSettings,
): SplitWindowMerge {
  const { model, lineup } = base;
  const { accepted, refused } = classifyWindows(model, swimmerIdsByTeam, windows);

  const swimmerTeam = new Map<SwimmerId, TeamId>(model.swimmers.map((s) => [s.swimmerId, s.teamId]));
  const refSwims = referencedSwimIds(lineup);
  const refLeg1Splits = leg1SplitIds(lineup);

  // ---- delete and add, per fetched team ----
  /** Every page split of a fetched team: the ones that go, and the ones a leg 1 keeps. A leg 2 to 4 resting on either is rewritten. */
  const pageSplitIds = new Set<string>();
  const deletedSplitIds = new Set<string>();
  const deletedSwimIds = new Set<string>();
  const addedSplits: RelaySplit[] = [];
  const addedSwims: MeetSwim[] = [];
  const counts = new Map<TeamId, SplitWindowCounts>();
  for (const [teamId, data] of accepted) {
    const mine = (swimmerId: SwimmerId): boolean => swimmerTeam.get(swimmerId) === teamId;
    const keptSplits: string[] = [];
    for (const split of model.relaySplits) {
      if (!split.splitId.startsWith('split:') || !mine(split.swimmerId)) continue;
      pageSplitIds.add(split.splitId);
      if (refLeg1Splits.has(split.splitId)) keptSplits.push(split.splitId);
      else deletedSplitIds.add(split.splitId);
    }
    const keptLeadoffSwims: MeetSwim[] = [];
    let removedLeadoffs = 0;
    for (const swim of model.swims) {
      if (!swim.swimId.startsWith('leadoff:') || !mine(swim.swimmerId)) continue;
      if (refSwims.has(swim.swimId)) keptLeadoffSwims.push(swim);
      else {
        deletedSwimIds.add(swim.swimId);
        removedLeadoffs += 1;
      }
    }
    let skippedLeadoffs = 0;
    let addedLeadoffs = 0;
    for (const leadoff of data.leadoffs) {
      const duplicate = keptLeadoffSwims.some(
        (k) => k.swimmerId === leadoff.swimmerId && k.eventKey === leadoff.eventKey && k.recordedTime?.hundredths === leadoff.recordedTime?.hundredths,
      );
      if (duplicate) {
        skippedLeadoffs += 1;
        continue;
      }
      addedSwims.push(leadoff);
      addedLeadoffs += 1;
    }
    addedSplits.push(...data.splits);
    counts.set(teamId, {
      from: data.from,
      to: data.to,
      splits: data.splits.length,
      leadoffs: addedLeadoffs,
      skippedLeadoffs,
      removedLeadoffs,
      keptLeadoffs: keptLeadoffSwims.map((s) => s.swimId),
      keptSplits,
    });
  }

  const pageSplits = new Map(model.relaySplits.map((s) => [s.splitId, s]));
  const events = [...model.events];
  const known = new Set(events.map((e) => eventId(e.gender, e.eventKey)));
  for (const data of accepted.values()) {
    const gender = MEET_GENDER_OF[data.gender];
    for (const shape of data.events) {
      const k = eventId(gender, shape.eventKey);
      if (known.has(k)) continue;
      known.add(k);
      events.push({ ...shape, gender });
    }
  }
  const swims = accepted.size === 0 ? model.swims : [...model.swims.filter((s) => !deletedSwimIds.has(s.swimId)), ...addedSwims];
  const relaySplits = accepted.size === 0 ? model.relaySplits : [...model.relaySplits.filter((s) => !deletedSplitIds.has(s.splitId)), ...addedSplits];

  // ---- rewrite the legs whose split went ----
  const changedLegs: ChangedLeg[] = [];
  const eventOf = new Map(model.events.map((e) => [eventId(e.gender, e.eventKey), e]));
  const entries = lineup.entries.map((entry): LineupEntry => {
    if (entry.kind !== 'relay' || !accepted.has(entry.teamId)) return entry;
    const data = accepted.get(entry.teamId) as SplitWindowData;
    const event = eventOf.get(eventId(entry.gender, entry.eventKey));
    const expected = event === undefined ? null : expectedLegEvents(event);
    let changed = false;
    const legs = entry.legs.map((leg, i) => {
      const basis = leg.basis;
      // Leg 1 is never rewritten, so a page split that leg 1 rests on stays in the model (it is in `keptSplits`).
      if (i === 0 || basis.kind !== 'split' || !pageSplitIds.has(basis.splitId)) return leg;
      const legEvent = expected === null ? null : (expected[i] ?? null);
      const { basis: after, hundredths: afterHundredths } = chooseLegBasis(leg.swimmerId, legEvent, data.splits, swims, sourcing);
      changed = true;
      changedLegs.push({
        entryKey: entryKey(entry),
        teamId: entry.teamId,
        eventKey: entry.eventKey,
        leg: (i + 1) as 2 | 3 | 4,
        swimmerId: leg.swimmerId,
        before: basis,
        beforeHundredths: pageSplitHundredths(pageSplits, basis.splitId, entryKey(entry)),
        after,
        afterHundredths,
      });
      return { swimmerId: leg.swimmerId, basis: after };
    });
    return changed ? ({ ...entry, legs: legs as unknown as RelayEntry['legs'] } as RelayEntry) : entry;
  });

  const teams: SplitWindowTeam[] = model.teams.map((t): SplitWindowTeam => {
    const c = counts.get(t.teamId);
    if (c !== undefined) {
      const empty = (accepted.get(t.teamId) as SplitWindowData).splits.length === 0;
      return { teamId: t.teamId, status: empty ? { kind: 'window-empty', ...c } : { kind: 'window', ...c } };
    }
    const why = refused.get(t.teamId);
    return { teamId: t.teamId, status: why === undefined ? { kind: 'record-range' } : { kind: 'refused', reason: why } };
  });

  if (accepted.size === 0) return { model, lineup, teams, changedLegs };
  return {
    // The merged model goes through the same validator as the adapter's own output: an id clash fails here, with a path.
    model: validateMeetModel({ ...model, events, swims, relaySplits }),
    lineup: changedLegs.length === 0 ? lineup : { ...lineup, entries },
    teams,
    changedLegs,
  };
}

/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.2, the long-course merge (plans/2026-10-25/D7-F1_2-SPEC.md sections 3 and 4; decision U1: per swimmer).
 *
 * `mergeLcmBests` is pure. It takes the adapted model and lineup, the swimmer set of each team as the snapshot's
 * `origRosters` lists it, the parsed per-swimmer responses (`swimmerBests.ts`) and the sourcing settings, and returns a
 * new model with the in-window long-course bests added as swims. The lineup is returned as the same object. The caller
 * runs it after the split merge and before the roster membership step, and looks each swimmer's data up by the path the
 * current snapshot builds (never "whatever is cached for swimmer X").
 *
 * ## The date window
 * A best is used only when `recordRange.from <= date <= recordRange.to`, inclusive, compared as text (both are
 * `YYYY-MM-DD`). SwimCloud lists only each event's fastest swim, so a slower swim inside the window cannot be shown: an
 * out-of-window best is never used, only listed (`outside`). A `recordRange` that is not `kind: 'dates'` refuses every
 * swimmer that has data.
 *
 * ## A swimmer's status
 * - `not-fetched`: the caller gave no data for the swimmer. Never a verified answer.
 * - `refused`: the data cannot be used (a `seasons` range, or an `lcm:` row id that two swimmers share). Nothing is added.
 * - `none`: the response listed no long-course swim. A verified answer.
 * - `none-in-range`: it listed long-course swims, none inside the window.
 * - `none-in-meet`: some rows are inside the window, but the meet holds none of their yards events for the swimmer's gender
 *   (`notInMeet` counts them). Nothing was added.
 * - `added`: at least one swim was added. `swimIds` is never empty. `notInMeet` counts the in-window rows dropped because the meet
 *   has no such yards event for the swimmer's gender, and `crossTeam` lists the added swims whose row names another team than the
 *   swimmer's (display only: the swim belongs to the snapshot swimmer).
 * Precedence: no in-window row gives `none-in-range`; in-window rows that all fall outside the meet give `none-in-meet`; one swim
 * or more gives `added`.
 *
 * ## An added swim
 * Its `eventKey` is the yards event the swim competes in (`scyEventKeyFor(recorded, 'LCM')`: the 400 Freestyle is the 500).
 * Its `scy` statement is computed from the event AS SWUM (the recorded key), because the converter's rows are keyed by
 * the long-course event. Page swims are never deduplicated: the engine picks the faster yards value.
 *
 * The merge throws for no data condition. It validates its output through `validateMeetModel`, so a throw is a bug.
 *
 * Browser-safe: it imports the engine and its own folder.
 */
import { scyEventKeyFor, scyStatementFor, validateMeetModel } from '@omniswim/engine';
import type { EventKey, IsoDate, Lineup, MeetModel, MeetSwim, MeetSwimmer, SourcingSettings, SwimmerId, TeamId, TimeValue } from '@omniswim/engine';
import type { SwimmerBestsData } from './swimmerBests';

/** A long-course best that falls outside the meet's date window. Listed, never used. */
export interface LcmOutside {
  readonly rowId: string;
  readonly recordedEventKey: EventKey;
  readonly time: TimeValue;
  readonly date: IsoDate;
}

/** An added swim whose row names another team than the swimmer's team in the meet. */
export interface LcmCrossTeam {
  readonly swimId: string;
  readonly teamId: TeamId;
}

export type LcmSwimmerStatus =
  | { readonly kind: 'not-fetched' }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'none-in-range'; readonly outside: readonly LcmOutside[] }
  | { readonly kind: 'none-in-meet'; readonly outside: readonly LcmOutside[]; readonly notInMeet: number }
  | {
      readonly kind: 'added';
      readonly swimIds: readonly string[];
      readonly outside: readonly LcmOutside[];
      readonly notInMeet: number;
      readonly crossTeam: readonly LcmCrossTeam[];
    };

export interface LcmSwimmerRow {
  readonly swimmerId: SwimmerId;
  readonly teamId: TeamId;
  readonly status: LcmSwimmerStatus;
}

export interface LcmMerge {
  readonly model: MeetModel;
  /** The input lineup, the same object. */
  readonly lineup: Lineup;
  /** One row per swimmer the snapshot lists, in model team order and then by swimmer id. */
  readonly swimmers: readonly LcmSwimmerRow[];
}

/** The merge found the caller's inputs disagree with each other (a bug, not a data condition). */
export class LcmMergeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LcmMergeError';
  }
}

const swimIdOf = (rowId: string): string => `lcm:${rowId}`;
const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function mergeLcmBests(
  input: { readonly model: MeetModel; readonly lineup: Lineup },
  swimmerIds: ReadonlyMap<TeamId, ReadonlySet<SwimmerId>>,
  bests: ReadonlyMap<SwimmerId, SwimmerBestsData>,
  sourcing: SourcingSettings,
): LcmMerge {
  const { model, lineup } = input;
  const modelSwimmer = new Map<SwimmerId, MeetSwimmer>(model.swimmers.map((s) => [s.swimmerId, s]));
  const teamOrder = new Map<TeamId, number>(model.teams.map((t, i) => [t.teamId, i]));
  const division = new Map(model.teams.map((t) => [t.teamId, t.division]));

  // The snapshot's swimmers, each once, in a fixed order. Cached data for anyone else is ignored.
  const snapshot: { swimmerId: SwimmerId; teamId: TeamId }[] = [];
  const seen = new Set<SwimmerId>();
  for (const [teamId, ids] of swimmerIds) {
    for (const swimmerId of ids) {
      if (seen.has(swimmerId)) throw new LcmMergeError(`swimmer ${swimmerId} is listed for two teams`);
      seen.add(swimmerId);
      const s = modelSwimmer.get(swimmerId);
      if (s === undefined) throw new LcmMergeError(`swimmer ${swimmerId} is in the snapshot but not in the model`);
      if (s.teamId !== teamId) throw new LcmMergeError(`swimmer ${swimmerId} is on team ${s.teamId} in the model and ${teamId} in the snapshot`);
      snapshot.push({ swimmerId, teamId });
    }
  }
  snapshot.sort((a, b) => (teamOrder.get(a.teamId) ?? Number.MAX_SAFE_INTEGER) - (teamOrder.get(b.teamId) ?? Number.MAX_SAFE_INTEGER) || compare(a.teamId, b.teamId) || compare(a.swimmerId, b.swimmerId));

  for (const [id, data] of bests) {
    if (data.swimmerId !== id) throw new LcmMergeError(`the data under ${id} is for swimmer ${data.swimmerId}`);
  }

  // A row id two swimmers share cannot be told apart in the model (`lcm:{rowId}`): both are refused.
  const holders = new Map<string, Set<SwimmerId>>();
  for (const { swimmerId } of snapshot) {
    for (const row of bests.get(swimmerId)?.lcm ?? []) {
      const set = holders.get(row.rowId) ?? new Set<SwimmerId>();
      set.add(swimmerId);
      holders.set(row.rowId, set);
    }
  }
  const shared = (swimmerId: SwimmerId): string | null => {
    for (const row of bests.get(swimmerId)?.lcm ?? []) {
      const set = holders.get(row.rowId);
      if (set !== undefined && set.size > 1) return `SwimCloud row ${row.rowId} appears in the data of ${set.size} swimmers`;
    }
    return null;
  };

  const range = model.recordRange;
  const eventKnown = new Set(model.events.filter((e) => e.kind === 'individual').map((e) => JSON.stringify([e.gender, e.eventKey])));
  const added: MeetSwim[] = [];
  const rows: LcmSwimmerRow[] = snapshot.map(({ swimmerId, teamId }): LcmSwimmerRow => {
    const data = bests.get(swimmerId);
    if (data === undefined) return { swimmerId, teamId, status: { kind: 'not-fetched' } };
    if (range.kind !== 'dates') {
      return { swimmerId, teamId, status: { kind: 'refused', reason: `the meet's record range is by season (${range.kind}), a long-course window needs dates` } };
    }
    const why = shared(swimmerId);
    if (why !== null) return { swimmerId, teamId, status: { kind: 'refused', reason: why } };
    if (data.lcm.length === 0) return { swimmerId, teamId, status: { kind: 'none' } };

    const swimmer = modelSwimmer.get(swimmerId) as MeetSwimmer;
    const teamDivision = division.get(swimmer.teamId);
    if (teamDivision === undefined) throw new LcmMergeError(`swimmer ${swimmerId} is on team ${swimmer.teamId}, which is not in the model`);
    const inWindow = data.lcm.filter((r) => range.from <= r.date && r.date <= range.to);
    const outside: LcmOutside[] = data.lcm
      .filter((r) => !(range.from <= r.date && r.date <= range.to))
      .map((r) => ({ rowId: r.rowId, recordedEventKey: r.recordedEventKey, time: r.time, date: r.date }));
    if (inWindow.length === 0) return { swimmerId, teamId, status: { kind: 'none-in-range', outside } };

    const swimIds: string[] = [];
    const crossTeam: LcmCrossTeam[] = [];
    let notInMeet = 0;
    for (const r of inWindow) {
      const yardsKey = scyEventKeyFor(r.recordedEventKey, 'LCM');
      if (!eventKnown.has(JSON.stringify([swimmer.gender, yardsKey]))) {
        notInMeet += 1;
        continue;
      }
      const swimId = swimIdOf(r.rowId);
      added.push({
        swimId,
        swimmerId,
        eventKey: yardsKey,
        recordedCourse: 'LCM',
        recordedTime: r.time,
        date: r.date,
        seasonId: null,
        flags: r.exhibition ? { exhibition: true } : {},
        // From the event as swum: the converter's rows are keyed by the long-course event (the 400, not the 500).
        scy: scyStatementFor({ eventKey: r.recordedEventKey, recordedCourse: 'LCM', recordedTime: r.time }, null, teamDivision, swimmer.gender, sourcing),
        origin: { kind: 'history-fetch', fetchedAt: data.fetchedAt, url: data.path },
      });
      swimIds.push(swimId);
      if (r.teamId !== null && r.teamId !== swimmer.teamId) crossTeam.push({ swimId, teamId: r.teamId });
    }
    if (swimIds.length === 0) return { swimmerId, teamId, status: { kind: 'none-in-meet', outside, notInMeet } };
    return { swimmerId, teamId, status: { kind: 'added', swimIds, outside, notInMeet, crossTeam } };
  });

  return {
    // The merged model goes through the same validator as the adapter's own output: an id clash fails here, with a path.
    model: added.length === 0 ? model : validateMeetModel({ ...model, swims: [...model.swims, ...added] }),
    lineup,
    swimmers: rows,
  };
}

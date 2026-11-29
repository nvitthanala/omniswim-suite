/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * What the AutoBuilder panel sends (plans/2026-10-25/D5-AUTOBUILDER.md 12.10, amendment 7 item 3): the controls, and the request
 * built from the live simulator snapshot and the coach's stored choices (own team, rule preset, scorer tags, session schedule and
 * load preference). This file builds nothing of its own: every value comes from the snapshot, the store or a control.
 *
 * It imports types from the engine and only a few plain functions. It must not import `autoBuild` or any value from the engine's
 * `autobuilder/` folder: the dashboard bundle holds none of that code (tests/extensionBundleBoundaries.test.ts, T-B7b). The two
 * default tables below repeat `AUTOBUILD_DEFAULT_LIMITS` and `AUTOBUILD_DEFAULT_ROBUST`, and a test compares them.
 */
import { requireComplete } from '@omniswim/engine';
import { swimmerLabel, teamLabel } from '../shared/names';
import type {
  AutoBuildLimits,
  AutoBuildObjective,
  CompleteRulePreset,
  Gender,
  LoadPreference,
  LpSolve,
  RivalRef,
  RulePreset,
  ScorerTag,
  SessionPreset,
  TeamId,
} from '@omniswim/engine';
import type { AutoBuildWireRequest } from '../shared/autobuilderProtocol';
import { readScorerOwnTeam, readScorerRulePreset, readSessionLoadPreference, readSessionPreset, resolveRulePreset } from '../storage';
import type { BuiltUnderRecorded, LcmBestsRecorded, PresetRef, StorageRepo } from '../storage';
import { suggestedTags, suggestOpponentRosters } from './suggestedRosters';
import type { SuggestedRosterState } from './suggestedRosters';
import { partitionTags, snapshotKey } from './liveModel';
import type { LiveModel } from './liveModel';

import { meetKeyForSnapshot } from './meetKey';

export { meetKeyForSnapshot };

/** A snapshot's identity. Two snapshots with the same key hold the same simulator state. It lives in `liveModel.ts`, which keys the live model by it. */
export { snapshotKey };

/** Algorithm parameters, not competition values. A test pins them to `AUTOBUILD_DEFAULT_LIMITS`. */
export const DEFAULT_LIMITS: AutoBuildLimits = {
  candidatesPerEvent: 8,
  maxCandidatesPerEvent: 10,
  relaySquadsPerEvent: 12,
  maxRelaySquadsPerEvent: 24,
  refineRounds: 1,
  timeLimitSeconds: 10,
};
/** A test pins it to `AUTOBUILD_DEFAULT_ROBUST`. */
export const DEFAULT_ROBUST = { recentSwims: 5, minSwims: 3 } as const;
/** The engine accepts a wall time in (0, 120] seconds. */
export const TIME_LIMIT_RANGE = { min: 1, max: 120 } as const;

export type ModeChoice = 'max-own' | 'margin' | 'closest' | 'robust' | 'goal-seek';

export interface AutoBuildControls {
  readonly mode: ModeChoice;
  /** `margin`: the team to beat. */
  readonly rivalTeamId: string;
  readonly robust: { readonly recentSwims: number; readonly minSwims: number };
  readonly goal: {
    readonly kind: 'total' | 'margin';
    readonly points: number;
    /** `margin` target: a team id, or `'closest'`. */
    readonly rival: string;
  };
  /** Opt in to roster swaps (`roster: 'propose-swaps'`). */
  readonly proposeSwaps: boolean;
  readonly timeLimitSeconds: number;
}

export const defaultControls = (): AutoBuildControls => ({
  mode: 'max-own',
  rivalTeamId: '',
  robust: { ...DEFAULT_ROBUST },
  goal: { kind: 'total', points: 0, rival: 'closest' },
  proposeSwaps: false,
  timeLimitSeconds: DEFAULT_LIMITS.timeLimitSeconds,
});

const rivalRef = (id: string): RivalRef => (id === 'closest' ? { kind: 'closest' } : { kind: 'team', teamId: id as TeamId });

/** The engine objective of the controls. The engine checks the rival and the target; this only maps. */
export function objectiveOf(controls: AutoBuildControls): AutoBuildObjective {
  switch (controls.mode) {
    case 'margin':
      return { kind: 'margin', rival: rivalRef(controls.rivalTeamId) };
    case 'closest':
      return { kind: 'margin', rival: { kind: 'closest' } };
    case 'robust':
      return { kind: 'robust', recentSwims: controls.robust.recentSwims, minSwims: controls.robust.minSwims };
    case 'goal-seek':
      return {
        kind: 'goal-seek',
        target: controls.goal.kind === 'total' ? { kind: 'total', points: controls.goal.points } : { kind: 'margin', rival: rivalRef(controls.goal.rival), points: controls.goal.points },
      };
    default:
      return { kind: 'max-own' };
  }
}

/** Names for the ids a result mentions, from the lineup display the adapter built. */
export interface Names {
  swimmer(id: string): string;
  team(id: string): string;
}

/**
 * What the split window did, as `builtUnder.relaySplits` records it (F1.3b). A team is fetched when its status is `window` or `window-empty`.
 * No fetched team: `record-range`. Otherwise the window's dates, read from the fetched teams (they must all agree: one plan made every request), and the
 * status of every team, so a team that kept the page's splits (`record-range`, `refused`) is on the record too.
 */
function relaySplitsOf(live: LiveModel): BuiltUnderRecorded['relaySplits'] {
  const fetched = live.splitWindow.teams.flatMap((t) => (t.status.kind === 'window' || t.status.kind === 'window-empty' ? [t.status] : []));
  const [first] = fetched;
  if (first === undefined) return { kind: 'record-range' };
  if (fetched.some((s) => s.from !== first.from || s.to !== first.to)) throw new RangeError('The fetched split windows do not share one date range.');
  return { kind: 'window', from: first.from, to: first.to, teams: Object.fromEntries(live.splitWindow.teams.map((t) => [String(t.teamId), t.status])) };
}

/**
 * The four `builtUnder` fields a saved lineup or snapshot records (F1.3b, D7 section 3; F1.2 b1 adds `lcmBests`), read from the live model.
 * `lcmBests` is `{kind:'not-fetched'}` unless the caller passes the real record (b2 passes it from the fetched long-course bests). Save, Save lineup and Accept
 * all call it, so they write the same fields. `sourcing` is the live model's own object, not a copy: a test compares them with `toBe`.
 * `relaySplits` comes from `live.splitWindow`: `record-range` when no team was fetched, else the window and the status of every team.
 */
export function builtUnderOf(live: LiveModel, lcmBests: LcmBestsRecorded = { kind: 'not-fetched' }): BuiltUnderRecorded {
  const { sourcing } = live;
  return {
    // The live model's own object, so a non-null preset stays the one built-in. `lcmToScyProblem` checks it on every put.
    sourcing,
    rosterSeason:
      live.choice.kind === 'season'
        ? { kind: 'season', label: live.choice.label, teams: Object.fromEntries(live.enrichment.teams.map((t) => [String(t.teamId), t.status])) }
        : { kind: 'simulator-current' },
    relaySplits: relaySplitsOf(live),
    lcmBests,
  };
}

/** Everything a run used besides the controls. Accept compares it with the store again. */
export interface RunInputs {
  readonly meetKey: string;
  readonly ownTeamId: string;
  readonly ruleRef: PresetRef;
  readonly rulePreset: RulePreset;
  readonly ruleRev: number | undefined;
  readonly sessionRef: PresetRef | undefined;
  readonly sessionPreset: SessionPreset | undefined;
  readonly loadPreference: LoadPreference;
  /** The coach's tags, as stored, sorted. Tags of `not_member` swimmers are still here: the store is not changed, and Accept compares with it. */
  readonly coachTags: readonly ScorerTag[];
  readonly names: Names;
  /** `LiveModel.key` of the model the request was built from. Accept refuses when the live model has another key now. */
  readonly liveKey: string;
  /**
   * What the run was built under, captured at Run time (F1.3b). `builtUnder.sourcing` is the same object as `request.sourcing`. Accept writes it, so the
   * saved lineup records the sourcing and roster season the proposal was scored under, not the ones at Accept.
   */
  readonly builtUnder: BuiltUnderRecorded;
}

export type PreparedRequest =
  | {
      readonly kind: 'ready';
      readonly request: AutoBuildWireRequest;
      readonly inputs: RunInputs;
      readonly suggestions: readonly SuggestedRosterState[];
      /** Coach tags set aside because the swimmer is not on the chosen roster season. They are not in `request.tags`. */
      readonly droppedTags: readonly ScorerTag[];
    }
  | { readonly kind: 'missing'; readonly missing: readonly string[] };

const byTeamSwimmer = (a: ScorerTag, b: ScorerTag): number => (a.teamId < b.teamId ? -1 : a.teamId > b.teamId ? 1 : a.swimmerId < b.swimmerId ? -1 : a.swimmerId > b.swimmerId ? 1 : 0);

/** The coach's stored tags for the meet, in a fixed order. An own-team tag carries no `source`. */
export async function readCoachTags(repo: StorageRepo, meetKey: string): Promise<ScorerTag[]> {
  const rows = await repo.list('tags', { index: 'byMeet', value: meetKey });
  return rows.map((t) => ({ teamId: String(t.teamId) as TeamId, swimmerId: String(t.swimmerId) as ScorerTag['swimmerId'], role: t.role })).sort(byTeamSwimmer);
}

/** The text of a name lookup over the lineup display. A missing name says so (`shared/names.ts`), never the bare id. */
export function namesOf(display: { readonly swimmers: Readonly<Record<string, { readonly name: string }>>; readonly teams: Readonly<Record<string, { readonly name: string }>> } | undefined): Names {
  return { swimmer: (id) => swimmerLabel(id, display?.swimmers[id]?.name), team: (id) => teamLabel(id, display?.teams[id]?.name) };
}

/** Why a roster season cannot decide membership for the coach's own team. Plain words; the spec gives none, so these are the dashboard's. */
const ROSTER_STATUS_REASON = {
  'not-loaded': 'has not been fetched',
  'verified-empty': 'lists no swimmers',
  'id-join-suspect': 'shares no swimmer with the simulator',
} as const;

/**
 * Build one request from the live model and the coach's stored choices. A choice the coach has not made, or a result the engine cannot score yet,
 * comes back as `missing` with plain-language reasons. Nothing is guessed. The caller loads `live` once; nothing here loads it again.
 */
export async function prepareRequest(args: { live: LiveModel; repo: StorageRepo; solveLp: LpSolve; controls: AutoBuildControls }): Promise<PreparedRequest> {
  const { live, repo, solveLp, controls } = args;
  const { meetKey, model, lineup } = live;
  const missing: string[] = [];
  const ownTeamId = await readScorerOwnTeam(repo, meetKey);
  if (ownTeamId === undefined || !model.teams.some((t) => String(t.teamId) === String(ownTeamId))) missing.push('Choose your team in the page panel.');
  else if (live.choice.kind === 'season') {
    // Without the own team's roster every own swimmer is unknown, and the build would change nothing and say nothing.
    const status = live.enrichment.teams.find((t) => t.teamId === String(ownTeamId))?.status;
    if (status !== 'members') missing.push(`The ${live.choice.label} roster of your team ${status === undefined ? 'is not in this meet' : ROSTER_STATUS_REASON[status]}. Fetch it in the Rosters tab, or choose Simulator (current).`);
  }
  const ruleRef = await readScorerRulePreset(repo, meetKey);
  const resolved = ruleRef === undefined ? undefined : await resolveRulePreset(repo, ruleRef);
  if (ruleRef === undefined || resolved === undefined || !resolved.found) missing.push('Choose your OmniSwim scoring rules in the page panel.');
  if (ownTeamId === undefined || ruleRef === undefined || resolved === undefined || !resolved.found || missing.length > 0) return { kind: 'missing', missing };
  let rules: CompleteRulePreset;
  try {
    rules = requireComplete(resolved.value);
  } catch (cause) {
    return { kind: 'missing', missing: [`The chosen rules are not complete: ${cause instanceof Error ? cause.message : String(cause)}`] };
  }
  const coachTags = await readCoachTags(repo, meetKey);
  const { kept, notMember } = partitionTags(live, coachTags);
  const suggestions = await suggestOpponentRosters(live, String(ownTeamId), coachTags, resolved.value, solveLp);
  const selected = await readSessionPreset(repo, meetKey);
  const loadPreference = await readSessionLoadPreference(repo, meetKey);
  const ownGenders = new Set(model.swimmers.filter((s) => String(s.teamId) === String(ownTeamId)).map((s) => s.gender));
  const genders = (['Men', 'Women'] as const satisfies readonly Gender[]).filter((g) => ownGenders.has(g));
  const request: AutoBuildWireRequest = {
    model,
    lineup,
    rules,
    sourcing: live.sourcing,
    tags: [...kept, ...suggestedTags(suggestions)],
    ownTeamId: String(ownTeamId) as TeamId,
    genders,
    objective: objectiveOf(controls),
    load: selected.preset === undefined ? null : { schedule: selected.preset, preference: loadPreference },
    limits: { ...DEFAULT_LIMITS, timeLimitSeconds: controls.timeLimitSeconds },
    roster: controls.proposeSwaps ? 'propose-swaps' : 'fixed',
  };
  const inputs: RunInputs = {
    meetKey,
    ownTeamId: String(ownTeamId),
    ruleRef,
    rulePreset: resolved.value,
    ruleRev: resolved.rev,
    sessionRef: selected.ref,
    sessionPreset: selected.preset,
    loadPreference,
    coachTags,
    names: namesOf(lineup.display),
    liveKey: live.key,
    builtUnder: builtUnderOf(live),
  };
  return { kind: 'ready', request, inputs, suggestions, droppedTags: notMember };
}

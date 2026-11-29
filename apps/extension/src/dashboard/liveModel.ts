/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * The live model (D7 decision L, plans/2026-10-25/D7-LIVEMODEL-SPEC.md). One builder serves Build, Accept, the Plan session load, the scorer tags, the
 * opponent suggestions, the cut tags and Save. It adapts the simulator snapshot, then applies the stored rosters and class years
 * (`enrichRosterMembership`). Between the two it merges the fetched relay split windows (`mergeSplitWindows`, F1.3b): adapt, merge, enrich. Nothing else in
 * the dashboard adapts a snapshot for scoring.
 *
 * Decision P still holds: the Score tab, the Chart tab and the parity report read the raw snapshot through `rescoreSimulator`, never this model.
 * SwimCloud scores its own lineup, and the parity check compares OmniSwim with that. Fetched rosters, split windows and the flyover never reach it.
 *
 * Rules:
 * - Simulator (current): every swimmer the simulator lists is a member. A stored roster changes no entry. Class years still fill in.
 * - A roster season: a swimmer the chosen roster does not list is `not_member`, and the entries of that swimmer are removed. A team whose roster is not
 *   loaded stays `unknown`. Unknown is never `not_member`.
 * - A scorer tag on a `not_member` swimmer is dropped from scoring and reported (`partitionTags`). The stored tag row is never deleted.
 */
import { MeetModelError } from '@omniswim/engine';
import { AdapterError, adaptSimulatorSnapshot, enrichRosterMembership, mergeSplitWindows, SplitMergeError } from '@omniswim/swimcloud/browser';
import type { AdaptedSimulator, ChangedLeg, EnrichResult, SplitWindowData, SplitWindowTeam } from '@omniswim/swimcloud/browser';
import type { Lineup, MeetModel, ScorerTag, SourcingSettings, SwimmerId, TeamId } from '@omniswim/engine';
import type { SimSnapshot } from '../shared/bridgeSchema';
import { swimmerLabel } from '../shared/names';
import { resolveClassYear, toSwimCloudId } from '../storage';
import type { ClassYearCode, ClassYearOverrideRecord, RosterRecord, StorageRepo } from '../storage';
import { meetKeyForSnapshot } from './meetKey';
import { rosterEvidence } from './rosterView';
import type { RosterSeasonChoice } from './rosterPlan';
import type { RosterSaveState, SeasonList } from './rosterFlow';
import { readLiveSourcing, readRosterSeason, readSplitWindowSeasons } from './settingsStore';
import { planForSnapshot, plannedPaths } from './splitWindowPlan';

/** A snapshot's identity. Two snapshots with the same key hold the same simulator state. */
export const snapshotKey = (snapshot: SimSnapshot): string => JSON.stringify(snapshot);

/** What storage holds that the live model reads. The maps are keyed by the simulator's team id. */
export interface LiveStored {
  /** The stored roster of each team for the roster season that decides membership (the chosen season, or the current one). */
  readonly membership: ReadonlyMap<string, RosterRecord>;
  /** The stored roster of each team for the current season. It carries the SwimCloud class years. */
  readonly current: ReadonlyMap<string, RosterRecord>;
  /** Every class-year override stored for the current season. */
  readonly overrides: readonly ClassYearOverrideRecord[];
}

/**
 * The session's fetched split windows and what decides which of them apply (F1.3b). A team's window is found by the path `planForSnapshot` builds for
 * the current snapshot, season list and window length, never by team id. With no season list the plan refuses, no path exists, and every team stays on the
 * record range.
 */
export interface LiveWindowInput {
  readonly seasons: SeasonList | null;
  /** The window length in seasons (1, 2 or 3). */
  readonly n: number;
  /** Parsed windows by request path. */
  readonly cache: ReadonlyMap<string, SplitWindowData>;
  /** Windows the flow could not use, by request path. The team shows `refused` with the reason. */
  readonly refusals?: ReadonlyMap<string, string>;
}

/** What the split-window merge did: one status per team, and every relay leg it rewrote. */
export interface LiveSplitWindow {
  readonly teams: readonly SplitWindowTeam[];
  readonly changedLegs: readonly ChangedLeg[];
}

export interface LiveModel {
  readonly meetKey: string;
  /** Equal keys mean equal output. It reads the output (snapshot, choice, each swimmer's membership and class year, the team enrichment), not the raw current label or fetch times. */
  readonly key: string;
  readonly choice: RosterSeasonChoice;
  readonly currentLabel: string | null;
  /** The adapter's own output (preset, division note). Never enriched. */
  readonly adapted: AdaptedSimulator;
  readonly model: MeetModel;
  readonly lineup: Lineup;
  /** The caller's object, the same reference. */
  readonly sourcing: SourcingSettings;
  readonly enrichment: Pick<EnrichResult, 'teams' | 'removedEntries'>;
  /** The relay split window merge (F1.3b). `model` and `lineup` already hold it. Every team has a status; `record-range` means no window applied. */
  readonly splitWindow: LiveSplitWindow;
}

export type LiveOutcome =
  | { readonly kind: 'not_loaded'; readonly missing: readonly string[] }
  | { readonly kind: 'error'; readonly reason: string }
  | { readonly kind: 'ready'; readonly live: LiveModel };

/** Loads the live model of a snapshot once. The dashboard makes one, and every operation calls it once and passes the result down. */
export type LiveLoader = (snapshot: SimSnapshot) => Promise<LiveOutcome>;

/**
 * The key is built from what decides the output, not from the inputs that led to it: the snapshot, the choice, each swimmer's roster flag and
 * class year, and the per-team enrichment (status, overlap, notes, the lists). Fetching an identical roster again, or the season list arriving
 * with nothing stored, leaves the output and the key as they were, so a run is not made stale by a change that changed nothing.
 *
 * F1.3b adds three things, always: the sourcing (written out field by field, so two equal settings give one key), the split-window merge teams
 * (status, dates and counts), and the model's relay splits as `[splitId, hundredths]` pairs. The rewritten legs ride along, so a window that moves a
 * leg changes the key even when the counts do not.
 */
function liveKey(snapshot: SimSnapshot, choice: RosterSeasonChoice, model: MeetModel, teams: EnrichResult['teams'], sourcing: SourcingSettings, merge: LiveSplitWindow): string {
  const flyover = sourcing.flyover.state === 'set' ? ['set', sourcing.flyover.hundredths] : ['unset'];
  return JSON.stringify([
    snapshotKey(snapshot),
    choice,
    model.swimmers.map((s) => [s.swimmerId, s.roster, s.classYear]),
    teams,
    [sourcing.includeConvertedSwims, sourcing.lcmToScy, flyover],
    merge.teams,
    model.relaySplits.map((r) => [r.splitId, r.split.hundredths]),
    merge.changedLegs,
  ]);
}

/** The class year of every swimmer of every team: override, then SwimCloud, then absent (`null`). Needs the current season's label. */
function resolveClassYears(model: MeetModel, currentLabel: string | null, stored: LiveStored): Record<string, ClassYearCode | null> {
  const out: Record<string, ClassYearCode | null> = {};
  if (currentLabel === null) return out;
  for (const s of model.swimmers) {
    // A simulator id that is not a SwimCloud id cannot have a stored override or roster entry; it stays absent.
    let id;
    try { id = toSwimCloudId(s.swimmerId); } catch { continue; }
    const override = stored.overrides.find((o) => o.swimmerId === id && o.seasonId === currentLabel);
    const roster = stored.current.get(s.teamId);
    const resolved = resolveClassYear({
      swimmerId: id,
      seasonId: currentLabel,
      ...(override ? { override } : {}),
      ...(roster && roster.seasonId === currentLabel ? { roster } : {}),
    });
    out[s.swimmerId] = resolved.state === 'absent' ? null : resolved.classYear;
  }
  return out;
}

/** The snapshot's own swimmer set of each team (its `origRosters`), as the merge compares it with a window. Never `rosters`: a coach edit must not change it. */
function snapshotSwimmerIds(snapshot: SimSnapshot): Map<TeamId, Set<SwimmerId>> {
  const out = new Map<TeamId, Set<SwimmerId>>(snapshot.teams.map((t) => [String(t.id), new Set<SwimmerId>()]));
  for (const s of snapshot.swimmers ?? []) out.get(String(s.teamId))?.add(String(s.id));
  return out;
}

/** The windows that apply now, by team, and the teams whose fetched window was refused. Looked up by the planned path only. */
function windowsFor(snapshot: SimSnapshot, window: LiveWindowInput | undefined): { windows: Map<TeamId, SplitWindowData>; refused: Map<TeamId, string> } {
  const windows = new Map<TeamId, SplitWindowData>();
  const refused = new Map<TeamId, string>();
  if (window === undefined) return { windows, refused };
  for (const [teamId, path] of plannedPaths(planForSnapshot(snapshot, window.seasons, window.n))) {
    const data = window.cache.get(path);
    if (data !== undefined) windows.set(teamId, data);
    const why = window.refusals?.get(path);
    if (why !== undefined) refused.set(teamId, why);
  }
  return { windows, refused };
}

/** The neutral prefix for a live model that could not be built. The reason after it names the cause (a setting, the simulator, a roster season). */
export const MODEL_ERROR_PREFIX = 'OmniSwim could not build the meet model:';

/** Pure. The adapter's `RangeError`/`AdapterError`, the split-window merge's `SplitMergeError`/`MeetModelError`, and the enrichment's `RangeError`, become `error`. Any other throw is a bug and propagates. */
export function buildLiveModel(i: { snapshot: SimSnapshot; choice: RosterSeasonChoice; currentLabel: string | null; stored: LiveStored; sourcing: SourcingSettings; window?: LiveWindowInput }): LiveOutcome {
  const { snapshot, choice, currentLabel, stored, sourcing } = i;
  const meetKey = meetKeyForSnapshot(snapshot);
  try {
    const adapted = adaptSimulatorSnapshot(snapshot, { meetKey, snapshotId: 'live-snapshot' });
    if (adapted.kind === 'not_loaded') return { kind: 'not_loaded', missing: adapted.missing };
    const raw = adapted.adapted;
    // Order: adapt, then the split-window merge, then the roster membership (spec section 2).
    const { windows, refused } = windowsFor(snapshot, i.window);
    const swimmerIds = snapshotSwimmerIds(snapshot);
    let merged;
    let mergeFailure: string | null = null;
    try {
      merged = mergeSplitWindows({ model: raw.model, lineup: raw.lineup }, swimmerIds, windows, sourcing);
    } catch (cause) {
      if (!(cause instanceof SplitMergeError || cause instanceof MeetModelError)) throw cause;
      // One bad merge (a row id two windows share, say) must not block the meet. Fall back to the page's own model, which the adapter validated: an
      // empty window map returns it unchanged. Every team that had a window shows `refused` with the cause.
      mergeFailure = `the relay split windows could not be merged: ${cause.message}`;
      merged = mergeSplitWindows({ model: raw.model, lineup: raw.lineup }, swimmerIds, new Map(), sourcing);
    }
    // A window the parser refused leaves the team on the page's splits. Say so; do not show it as a plain record range.
    const splitWindow: LiveSplitWindow = {
      teams: merged.teams.map((t): SplitWindowTeam => (mergeFailure !== null && windows.has(t.teamId) ? { teamId: t.teamId, status: { kind: 'refused', reason: mergeFailure } } : t.status.kind === 'record-range' && refused.has(t.teamId) ? { teamId: t.teamId, status: { kind: 'refused', reason: `the fetched window was refused: ${refused.get(t.teamId) as string}` } } : t)),
      changedLegs: merged.changedLegs,
    };
    const rosters = Object.fromEntries(raw.model.teams.map((t) => [t.teamId, rosterEvidence(stored.membership.get(t.teamId))]));
    let enriched;
    try {
      enriched = enrichRosterMembership(
        { model: merged.model, lineup: merged.lineup },
        { mode: choice.kind === 'season' ? 'season' : 'simulator-current', rosters, classYears: resolveClassYears(merged.model, currentLabel, stored) },
      );
    } catch (cause) {
      // Only a roster failure says "roster season": the adapter's and every other error name their own cause.
      if (cause instanceof RangeError) return { kind: 'error', reason: `The roster season could not be applied: ${cause.message}` };
      throw cause;
    }
    return {
      kind: 'ready',
      live: {
        meetKey,
        key: liveKey(snapshot, choice, enriched.model, enriched.teams, sourcing, splitWindow),
        choice,
        currentLabel,
        adapted: raw,
        model: enriched.model,
        lineup: enriched.lineup,
        sourcing,
        enrichment: { teams: enriched.teams, removedEntries: enriched.removedEntries },
        splitWindow,
      },
    };
  } catch (cause) {
    if (cause instanceof RangeError || cause instanceof AdapterError) return { kind: 'error', reason: cause.message };
    throw cause;
  }
}

async function loadRosters(repo: StorageRepo, teamIds: readonly string[], label: string | null, gender: 'Men' | 'Women'): Promise<Map<string, RosterRecord>> {
  const map = new Map<string, RosterRecord>();
  if (label === null) return map;
  for (const id of teamIds) {
    let key;
    try { key = toSwimCloudId(id); } catch { continue; }
    const found = await repo.get('rosters', [key, label, gender]);
    if (found.found) map.set(id, found.value);
  }
  return map;
}

/** Read the stored rosters and overrides the live model needs. A team with no record, or an id that is not a SwimCloud id, has no entry: not loaded. */
export async function loadLiveStored(repo: StorageRepo, teamIds: readonly string[], gender: 'Men' | 'Women', membershipLabel: string | null, currentLabel: string | null): Promise<LiveStored> {
  const [membership, current] = await Promise.all([loadRosters(repo, teamIds, membershipLabel, gender), loadRosters(repo, teamIds, currentLabel, gender)]);
  const overrides = currentLabel === null ? [] : await repo.list('classYearOverrides', { index: 'bySeason', value: currentLabel });
  return { membership, current, overrides };
}

/** The current season's label: the page's season list, else a roster this panel saved from the server's current page. */
export function currentLabelOf(seasons: SeasonList | null, save: RosterSaveState): string | null {
  if (seasons) return seasons.current.label;
  if (save.kind !== 'saved') return null;
  for (const r of save.reports) {
    if (r.request.role !== 'chosen-season' && (r.status.kind === 'saved' || r.status.kind === 'saved-empty')) return r.status.seasonLabel;
  }
  return null;
}

/** Read the meet's roster season choice and the stored rosters, then build. The caller passes the snapshot, the repo, the current label and the sourcing. */
export async function loadLiveModel(a: { snapshot: SimSnapshot; repo: StorageRepo; currentLabel: string | null; sourcing: SourcingSettings; window?: LiveWindowInput }): Promise<LiveOutcome> {
  const { snapshot, repo, currentLabel, sourcing } = a;
  const choice = await readRosterSeason(repo, meetKeyForSnapshot(snapshot));
  // A simulator that states no gender cannot be adapted; the build below reports that. No roster is read for it.
  const gender = snapshot.settings.gender === 'M' ? 'Men' : snapshot.settings.gender === 'F' ? 'Women' : null;
  const teamIds = snapshot.teams.map((t) => String(t.id));
  const membershipLabel = choice.kind === 'season' ? choice.label : currentLabel;
  const stored = gender === null ? { membership: new Map(), current: new Map(), overrides: [] } : await loadLiveStored(repo, teamIds, gender, membershipLabel, currentLabel);
  return buildLiveModel({ snapshot, choice, currentLabel, stored, sourcing, ...(a.window === undefined ? {} : { window: a.window }) });
}

/** What the dashboard's live loader reads at each call. Each is a function, so the loader sees the page's present state, never a captured one. */
export interface LiveLoaderDeps {
  readonly repo: () => Promise<StorageRepo>;
  readonly currentLabel: () => string | null;
  readonly seasons: () => SeasonList | null;
  /** The split-window flow's session cache and refusals, by request path. */
  readonly windows: () => { readonly cache: ReadonlyMap<string, SplitWindowData>; readonly refusals: ReadonlyMap<string, string> };
}

const causeText = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/**
 * The one live-model loader of the dashboard (D7 decision L). It reads the sourcing settings once (`readLiveSourcing`) and the window length, then builds.
 * A setting the store cannot read (a bad stored flyover, for example) is not a throw: it is `{kind:'error'}` whose reason names the setting, so Build,
 * Accept and Save show the cause and the key check never blames a roster season (B2-2).
 */
export function createLiveLoader(deps: LiveLoaderDeps): LiveLoader {
  return async (snapshot) => {
    const repo = await deps.repo();
    const meetKey = meetKeyForSnapshot(snapshot);
    let sourcing: SourcingSettings;
    try { sourcing = await readLiveSourcing(repo, meetKey); } catch (cause) {
      return { kind: 'error', reason: `The flyover or sourcing setting could not be read (${causeText(cause)}). Set the flyover again, or clear it.` };
    }
    let n: 1 | 2 | 3;
    try { n = await readSplitWindowSeasons(repo, meetKey); } catch (cause) {
      return { kind: 'error', reason: `The split window length setting could not be read (${causeText(cause)}). Choose the number of seasons again.` };
    }
    const { cache, refusals } = deps.windows();
    return loadLiveModel({ snapshot, repo, currentLabel: deps.currentLabel(), sourcing, window: { seasons: deps.seasons(), n, cache, refusals } });
  };
}

/**
 * Split the coach's tags in two. A tag on a `not_member` swimmer is not used: the swimmer is off the chosen roster and has no entries. A tag on an
 * `unknown` swimmer is kept: unknown is never treated as not a member. Nothing is deleted from storage.
 */
export function partitionTags(live: LiveModel, tags: readonly ScorerTag[]): { kept: ScorerTag[]; notMember: readonly ScorerTag[] } {
  const notMemberIds = new Set(live.model.swimmers.filter((s) => s.roster === 'not_member').map((s) => `${s.teamId}\u0000${s.swimmerId}`));
  const kept: ScorerTag[] = [];
  const notMember: ScorerTag[] = [];
  for (const tag of tags) (notMemberIds.has(`${tag.teamId}\u0000${tag.swimmerId}`) ? notMember : kept).push(tag);
  return { kept, notMember };
}

/** "Jo Doe is not on the 2025-2026 roster; the scorer tag is not used." One line per dropped tag. */
export function droppedTagWarnings(live: LiveModel, notMember: readonly ScorerTag[]): string[] {
  const label = live.choice.kind === 'season' ? live.choice.label : '';
  return notMember.map((t) => `${swimmerLabel(String(t.swimmerId), live.model.display?.swimmers[String(t.swimmerId)]?.name)} is not on the ${label} roster; the ${t.role} tag is not used.`);
}

/** The Score tab's note when a roster season is chosen, or `null` in Simulator (current). */
export function rosterSeasonNote(live: LiveModel): string | null {
  if (live.choice.kind !== 'season') return null;
  return `Roster season ${live.choice.label} applies to Build, Plan and scorer tags (${live.enrichment.removedEntries.length} entries removed). This table is SwimCloud's own lineup, scored as SwimCloud scores it.`;
}

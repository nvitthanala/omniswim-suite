/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b sub-slice (c): the "Relay splits" section of the Rosters tab (plans/2026-10-25/D7-F1_3B-SPEC.md section 4, user choice UB1).
 * It holds the flyover input, the window length, the fetch and cancel buttons, one status per team, the relay legs the merge changed, and the live
 * relays. Everything shown is read from the live model (`live.splitWindow`, `live.sourcing`) and from `relayLegReadout`. Nothing here computes a time.
 *
 * Data provenance: a leg valued by an estimate is never shown without the label "est." (a flyover estimate, a converted split or a converted swim),
 * and a total that rests on an estimate says so. A leg with no time says "no split". Absent is said, not guessed.
 */
import * as React from 'react';
import { entryKey, formatHundredths, relayLegReadout } from '@omniswim/engine';
import type { LegBasis, Lineup, RelayLegReadout, SourcingSettings } from '@omniswim/engine';
import type { ChangedLeg, SplitWindowTeam } from '@omniswim/swimcloud/browser';
import type { SimSnapshot } from '../shared/bridgeSchema';
import { swimmerLabel, teamLabel } from '../shared/names';
import { readScorerOwnTeam } from '../storage';
import type { StorageRepo } from '../storage';
import { runEstimateMs } from '../shared/fetchProtocol';
import type { SeasonList } from './rosterFlow';
import type { LiveLoader, LiveModel } from './liveModel';
import { meetKeyForSnapshot } from './meetKey';
import { describeRequests } from './rosterPlan';
import { readSplitWindowSeasons, saveFlyover, saveSplitWindowSeasons } from './settingsStore';
import { SEASONS_NOT_LOADED } from './splitWindowPlan';
import type { SplitWindowPlan } from './splitWindowPlan';
import type { SplitWindowFlow, SplitWindowRunStatus } from './splitWindowFlow';

type Names = LiveModel['model']['display'];
type Posture = 'off' | 'on-click';
type Len = 1 | 2 | 3;

const errorText = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));
/** The label of the existing fetch box in the Rosters tab. The posture message names it exactly. */
export const POSTURE_BOX_LABEL = 'Allow these requests when I click Fetch';
export const SAME_AS_PAGE_TEXT = 'The page already shows these seasons; nothing to fetch.';

/* ------------------------------------------------------------------------------------------------ */
/* Pure text builders                                                                                */
/* ------------------------------------------------------------------------------------------------ */

const COURSE_NAMES: Readonly<Record<string, string>> = { SCY: 'yards', SCM: 'short course meters', LCM: 'long course meters (LCM)' };

const teamName = (names: Names, id: string): string => teamLabel(id, names?.teams[id]?.name);
const swimmerName = (names: Names, id: string): string => swimmerLabel(id, names?.swimmers[id]?.name);
const seconds = (hundredths: number): string => (hundredths / 100).toFixed(2);

/** The flyover as the coach types it: seconds, no padding. */
export const flyoverInputText = (sourcing: SourcingSettings): string => (sourcing.flyover.state === 'set' ? String(sourcing.flyover.hundredths / 100) : '');

/**
 * Seconds text to the value `saveFlyover` takes. Blank is `undefined` (unset). Anything that is not a plain decimal is a `RangeError` here, so a
 * typo such as "1.2x" or "0x10" is never read as a number. The engine still refuses a negative number or more than two decimals.
 */
export function parseFlyoverText(text: string): number | undefined {
  const t = text.trim();
  if (t === '') return undefined;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)$/.test(t)) throw new RangeError(`"${t}" is not a number of seconds. Type a number such as 0.3, or leave the box blank to clear the flyover.`);
  return Number(t);
}

export function runStatusLine(status: SplitWindowRunStatus, posture: Posture): string {
  switch (status.kind) {
    case 'idle': return '';
    case 'running': return `Fetching: ${status.received} of ${status.total} received${status.waitingMs !== null && status.waitingMs > 0 ? `, next request in ${Math.ceil(status.waitingMs / 1000)} s` : ''}.`;
    case 'done': return `All ${status.total} requests were delivered. ${status.cached} team window${status.cached === 1 ? '' : 's'} kept${status.refused.length > 0 ? `, ${status.refused.length} not used` : ''}.`;
    case 'stopped': return `${status.detail} ${status.cached} team window${status.cached === 1 ? '' : 's'} kept${status.refused.length > 0 ? `, ${status.refused.length} not used` : ''}.`;
    case 'failed':
      if (status.reason === 'posture-off') return posture === 'off' ? `Fetching is off. Tick "${POSTURE_BOX_LABEL}" above, then click Fetch again.` : '';
      return `The fetch failed: ${status.detail}`;
  }
}

export function planLine(plan: SplitWindowPlan | null): string {
  if (plan === null) return '';
  if (plan.kind === 'same-as-page') return SAME_AS_PAGE_TEXT;
  if (plan.kind === 'refused') return `Nothing was requested: ${plan.reason}`;
  return '';
}

function teamStatusLines(team: SplitWindowTeam): { readonly main: string; readonly kept: string[]; readonly bad: boolean } {
  const s = team.status;
  switch (s.kind) {
    case 'record-range': return { main: "Using the page's own record range. No window applies.", kept: [], bad: false };
    case 'refused': return { main: `The window is not used: ${s.reason}${s.reason.endsWith('.') ? '' : '.'} The page's own splits stay.`, kept: [], bad: true };
    case 'window':
    case 'window-empty': {
      const head = s.kind === 'window'
        ? `Window ${s.from} to ${s.to}: ${s.splits} split${s.splits === 1 ? '' : 's'} and ${s.leadoffs} leadoff${s.leadoffs === 1 ? '' : 's'} added.`
        : `Window ${s.from} to ${s.to}: no splits found in this window. SwimCloud answered, and the answer was empty.`;
      const counts = ` ${s.skippedLeadoffs} leadoff${s.skippedLeadoffs === 1 ? '' : 's'} skipped (the page has the same time). ${s.removedLeadoffs} page leadoff${s.removedLeadoffs === 1 ? '' : 's'} removed.`;
      const kept: string[] = [];
      if (s.keptSplits.length > 0) kept.push(`Page splits still used by the page lineup: ${s.keptSplits.join(', ')}.`);
      if (s.keptLeadoffs.length > 0) kept.push(`Page leadoffs still used by the page lineup: ${s.keptLeadoffs.join(', ')}.`);
      return { main: head + counts, kept, bad: false };
    }
  }
}

const letterOf = (lineup: Lineup, key: string): string => {
  const hit = lineup.entries.find((e) => e.kind === 'relay' && entryKey(e) === key);
  return hit !== undefined && hit.kind === 'relay' ? ` ${hit.letter}` : '';
};

/** One changed leg's "after" cell. An estimate carries its label. */
export function afterText(leg: Pick<ChangedLeg, 'after' | 'afterHundredths'>): string {
  const { after, afterHundredths } = leg;
  if (after.kind === 'no-time' || afterHundredths === null) return 'no time';
  const time = formatHundredths(afterHundredths);
  if (after.kind === 'flyover-estimate') return `est. ${time} (flat swim time minus the flyover)`;
  if (after.kind === 'split') return `${time} (window split)`;
  return time;
}

const BASIS_LABEL: Readonly<Record<LegBasis['kind'], string>> = {
  'split': 'relay split',
  'flat-start-swim': 'flat-start swim',
  'flyover-estimate': 'flyover estimate',
  'no-time': 'no time',
};

/** One readout leg as text. Returns the label parts so the markup can style "est." */
export function legText(leg: RelayLegReadout['legs'][number], sourcing: SourcingSettings): { readonly est: boolean; readonly text: string } {
  if (leg.value === null) {
    const hint = leg.basis === 'flyover-estimate' && sourcing.flyover.state === 'unset' ? ' The flyover is not set, so a flat swim cannot give an estimate.' : '';
    return { est: false, text: `no split.${hint}` };
  }
  const time = formatHundredths(leg.value);
  const est = leg.estimate;
  if (est === null) return { est: false, text: `${time} (${BASIS_LABEL[leg.basis]})` };
  if (est.kind === 'flyover') {
    const flat = leg.flat;
    if (flat === null) return { est: true, text: `${time} (flyover estimate)` };
    // `live.sourcing` is the object the readout was scored with, so a set flyover is the allowance used. An unset flyover gives no estimate in the
    // engine; if that ever changes, say the allowance is unknown rather than work one out from the times (data provenance: never derive a setting).
    const minus = sourcing.flyover.state === 'set' ? `minus a flyover of ${seconds(sourcing.flyover.hundredths)} s` : 'minus a flyover that was not recorded';
    const base = `${time} (flat swim ${formatHundredths(flat.scy)} in yards, ${minus})`;
    if (est.usedConverted === true) {
      const recorded = flat.recordedTime === null ? 'no recorded time' : `${flat.recordedTime.text} recorded in ${COURSE_NAMES[flat.recordedCourse] ?? flat.recordedCourse}`;
      return { est: true, text: `${base}. The flat swim is itself converted: ${recorded}, ${formatHundredths(flat.scy)} in yards.` };
    }
    return { est: true, text: base };
  }
  if (est.kind === 'converted-split') return { est: true, text: `${time} (a split converted to yards)` };
  return { est: true, text: `${time} (a flat swim converted to yards)` };
}

/** Own team first, then the model's order. */
export function orderReadout(rows: readonly RelayLegReadout[], ownTeamId: string | undefined): RelayLegReadout[] {
  const own = ownTeamId === undefined ? [] : rows.filter((r) => r.teamId === ownTeamId);
  return [...own, ...rows.filter((r) => ownTeamId === undefined || r.teamId !== ownTeamId)];
}

/* ------------------------------------------------------------------------------------------------ */
/* Markup                                                                                            */
/* ------------------------------------------------------------------------------------------------ */

const Est = (): React.ReactElement => <abbr className="osx-est" title="estimate">est.</abbr>;

function TeamStatuses(props: { readonly live: LiveModel }): React.ReactElement {
  const { live } = props;
  return (
    <>
      <h4>Team windows</h4>
      <ul className="osx-roster-teams" data-testid="relay-teams">
        {live.splitWindow.teams.map((t) => {
          const lines = teamStatusLines(t);
          return (
            <li key={t.teamId} data-testid={`relay-team-${t.teamId}`} data-status={t.status.kind}>
              <strong>{teamName(live.model.display, t.teamId)}</strong>: <span className={lines.bad ? 'osx-status osx-status--bad' : undefined} role={lines.bad ? 'alert' : undefined}>{lines.main}</span>
              {lines.kept.map((k) => <span key={k} className="osx-relay-kept" data-testid="relay-kept"> {k}</span>)}
            </li>
          );
        })}
      </ul>
    </>
  );
}

function ChangedLegs(props: { readonly live: LiveModel }): React.ReactElement | null {
  const { live } = props;
  const legs = live.splitWindow.changedLegs;
  if (legs.length === 0) return null;
  return (
    <>
      <h4>Relay legs the window changed</h4>
      <table data-testid="relay-changed" className="osx-relay-table">
        <thead><tr><th>Relay</th><th>Leg</th><th>Swimmer</th><th>Before</th><th>After</th></tr></thead>
        <tbody>
          {legs.map((c) => (
            <tr key={`${c.entryKey}:${c.leg}`} data-testid={`relay-changed-${c.entryKey}-${c.leg}`}>
              <th scope="row">{teamName(live.model.display, c.teamId)}, {c.eventKey}{letterOf(live.lineup, c.entryKey)}</th>
              <td>{c.leg}</td>
              <td>{swimmerName(live.model.display, c.swimmerId)}</td>
              <td>{formatHundredths(c.beforeHundredths)} (page split)</td>
              <td>{afterText(c)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function LiveRelays(props: { readonly live: LiveModel; readonly ownTeamId: string | undefined }): React.ReactElement {
  const { live, ownTeamId } = props;
  let rows: readonly RelayLegReadout[];
  try { rows = orderReadout(relayLegReadout(live.model, live.lineup, live.sourcing), ownTeamId); } catch (cause) {
    return <p className="osx-status osx-status--bad" role="alert" data-testid="relay-readout-error">The relays could not be read: {errorText(cause)}</p>;
  }
  if (rows.length === 0) return <p data-testid="relay-readout-none">The lineup has no relay entry.</p>;
  return (
    <>
      <h4>Relays in the lineup</h4>
      <p className="osx-roster-note">A time marked <Est /> is an estimate, not a swum time. A leg with no split has no time, and a relay with a leg like that has no total.</p>
      {rows.map((r) => {
        const anyEstimate = r.legs.some((l) => l.estimate !== null);
        return (
          <div key={r.entryKey} className="osx-relay-entry" data-testid={`relay-entry-${r.entryKey}`}>
            <p><strong>{teamName(live.model.display, r.teamId)}{r.teamId === ownTeamId ? ' (your team)' : ''}, {r.eventKey}{letterOf(live.lineup, r.entryKey)}</strong>: {r.total === null ? <span data-testid="relay-total">no total</span> : <span data-testid="relay-total">{anyEstimate && <><Est /> </>}{formatHundredths(r.total)}{anyEstimate ? ' (includes an estimate)' : ''}</span>}</p>
            <ol className="osx-relay-legs">
              {r.legs.map((leg, i) => {
                const t = legText(leg, live.sourcing);
                return <li key={`${leg.swimmerId}:${i}`} data-testid={`relay-leg-${r.entryKey}-${i + 1}`}>{swimmerName(live.model.display, leg.swimmerId)}: {t.est && <><Est /> </>}{t.text}</li>;
              })}
            </ol>
          </div>
        );
      })}
    </>
  );
}

type LiveState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly live: LiveModel; readonly ownTeamId: string | undefined }
  | { readonly kind: 'unavailable'; readonly text: string };

/** What the section shows from the live model. A thrown read is a plain sentence, not a crash. */
async function readSection(a: { snapshot: SimSnapshot; meetKey: string; repoForMeet: () => Promise<StorageRepo>; loadLive: LiveLoader }): Promise<{ readonly n: Len | null; readonly state: LiveState }> {
  try {
    const repo = await a.repoForMeet();
    const n = await readSplitWindowSeasons(repo, a.meetKey);
    const own = await readScorerOwnTeam(repo, a.meetKey);
    const out = await a.loadLive(a.snapshot);
    if (out.kind === 'ready') return { n, state: { kind: 'ready', live: out.live, ownTeamId: own === undefined ? undefined : String(own) } };
    if (out.kind === 'error') return { n, state: { kind: 'unavailable', text: out.reason } };
    return { n, state: { kind: 'unavailable', text: `SwimCloud has not loaded the simulator results yet (${out.missing.join(', ')} missing).` } };
  } catch (cause) {
    return { n: null, state: { kind: 'unavailable', text: `The relay split data could not be read: ${errorText(cause)}` } };
  }
}

const currentFlyoverText = (state: LiveState): string | null => {
  if (state.kind !== 'ready') return null;
  const f = state.live.sourcing.flyover;
  return f.state === 'set' ? `${seconds(f.hundredths)} s` : 'not set';
};

export interface RelaySplitsSectionProps {
  readonly snapshot: SimSnapshot;
  readonly flow: SplitWindowFlow;
  readonly loadLive: LiveLoader;
  readonly repoForMeet: () => Promise<StorageRepo>;
  readonly active: boolean;
  /** The Rosters tab's own fetch box. This section has no box of its own. */
  readonly posture: Posture;
  readonly seasons: SeasonList | null;
  /** Changes when the roster season or a saved roster changes. The live model depends on both, so the section reads it again. */
  readonly rosterVersion?: string;
}

export function RelaySplitsSection({ snapshot, flow, loadLive, repoForMeet, active, posture, seasons, rosterVersion = '' }: RelaySplitsSectionProps): React.ReactElement {
  const [, bump] = React.useReducer((n: number) => n + 1, 0);
  const [reload, setReload] = React.useState(0);
  const [n, setN] = React.useState<Len>(2);
  const [draft, setDraft] = React.useState<string | null>(null);
  const [flyoverNote, setFlyoverNote] = React.useState('');
  const [message, setMessage] = React.useState('');
  const [plan, setPlan] = React.useState<SplitWindowPlan | null>(null);
  const [state, setState] = React.useState<LiveState>({ kind: 'loading' });
  const meetKey = meetKeyForSnapshot(snapshot);

  React.useEffect(() => flow.subscribe(bump), [flow]);
  React.useEffect(() => flow.subscribeCache(() => setReload((r) => r + 1)), [flow]);

  const seasonsLabel = seasons === null ? null : seasons.current.label;
  React.useEffect(() => {
    if (!active) return undefined;
    let current = true;
    void readSection({ snapshot, meetKey, repoForMeet, loadLive }).then((out) => {
      if (!current) return;
      if (out.n !== null) setN(out.n);
      setState(out.state);
    });
    return () => { current = false; };
  }, [active, snapshot, meetKey, repoForMeet, loadLive, reload, seasonsLabel, rosterVersion]);

  const status = flow.status();
  const running = status.kind === 'running';
  const preview = flow.plan({ snapshot, n });
  const seasonsMissing = preview.kind === 'refused' && preview.reason === SEASONS_NOT_LOADED;
  const flyoverShown = draft ?? (state.kind === 'ready' ? flyoverInputText(state.live.sourcing) : '');
  const currentFlyover = currentFlyoverText(state);

  const onFlyover = (): void => {
    void (async () => {
      try {
        const sec = parseFlyoverText(flyoverShown);
        await saveFlyover(await repoForMeet(), sec);
        setFlyoverNote('');
        setDraft(null);
        setReload((r) => r + 1);
      } catch (cause) {
        // The stored value is unchanged. The note says why, and the line "Current flyover" keeps showing what is stored.
        setFlyoverNote(`Not saved: ${errorText(cause)}`);
      }
    })();
  };
  const onLength = (next: Len): void => {
    void repoForMeet().then((repo) => saveSplitWindowSeasons(repo, meetKey, next))
      .then(() => { setMessage(''); setPlan(null); setN(next); setReload((r) => r + 1); })
      .catch((cause: unknown) => setMessage(`Not saved: ${errorText(cause)}`));
  };
  const onFetch = (): void => {
    void (async () => {
      setPlan(null);
      setMessage('');
      try {
        // Save the length first: `fetch` and the live loader both read the stored one.
        await saveSplitWindowSeasons(await repoForMeet(), meetKey, n);
        const result = await flow.fetch({ snapshot });
        setPlan(result);
        setReload((r) => r + 1);
      } catch (cause) {
        setMessage(`Not started: ${errorText(cause)}`);
      }
    })();
  };

  const showStatus = plan === null || plan.kind === 'requests';
  const statusText = showStatus ? runStatusLine(status, posture) : '';
  const refusedWindows = showStatus && (status.kind === 'done' || status.kind === 'stopped') ? status.refused : [];

  return (
    <section className="osx-relay" data-testid="relay-splits">
      <h3>Relay splits</h3>
      <p className="osx-roster-note">A relay leg takes its time from a relay split. OmniSwim can ask SwimCloud for a longer window of splits, one request per team, only when you click Fetch splits. It uses the same fetch box as the rosters above.</p>

      <h4>Flyover</h4>
      <label className="osx-roster-line">Flyover (seconds){' '}
        <input type="text" inputMode="decimal" data-testid="relay-flyover" value={flyoverShown} onChange={(e) => setDraft(e.currentTarget.value)} size={6} />{' '}
        <button type="button" data-testid="relay-flyover-save" onClick={onFlyover}>Save flyover</button>
      </label>
      <p className="osx-roster-note" data-testid="relay-flyover-current">Current flyover: {currentFlyover ?? 'not read yet'}. Leave the box blank and save to clear it. 0 is a value you can set.</p>
      <p className="osx-roster-note">The flyover is the time taken off a flat-start swim to estimate a flying relay leg. With no flyover, a leg without a flying split has no time.</p>
      {flyoverNote && <p className="osx-status osx-status--bad" role="alert" data-testid="relay-flyover-error">{flyoverNote}</p>}

      <h4>Fetch a longer window</h4>
      <label className="osx-roster-line">Window length{' '}
        <select data-testid="relay-seasons" value={String(n)} onChange={(e) => onLength(Number(e.currentTarget.value) as Len)}>
          <option value="1">1 season</option>
          <option value="2">2 seasons</option>
          <option value="3">3 seasons</option>
        </select>
      </label>
      <p>
        <button type="button" data-testid="relay-fetch" disabled={running || seasonsMissing} title={seasonsMissing ? SEASONS_NOT_LOADED : undefined} onClick={onFetch}>
          {preview.kind === 'requests' ? `Fetch splits (${describeRequests(preview.requests.length, runEstimateMs(preview.requests.length))})` : 'Fetch splits'}
        </button>
        {running && <> <button type="button" data-testid="relay-cancel" onClick={() => flow.cancel()}>Cancel</button></>}
      </p>
      {seasonsMissing && <p className="osx-status osx-status--warn" data-testid="relay-no-seasons">The season list has not arrived from the SwimCloud page, so splits cannot be fetched yet. {SEASONS_NOT_LOADED}.</p>}
      {message && <p className="osx-status osx-status--bad" role="alert" data-testid="relay-message">{message}</p>}
      {plan !== null && planLine(plan) !== '' && <p className="osx-status osx-status--warn" data-testid="relay-plan">{planLine(plan)}</p>}
      <div role="status" aria-live="polite" data-testid="relay-run" data-status={status.kind}>
        {statusText}
        {refusedWindows.length > 0 && (
          <ul data-testid="relay-run-refused">{refusedWindows.map((r) => <li key={r.path}>Team {r.teamId}: {r.reason}</li>)}</ul>
        )}
      </div>

      {state.kind === 'loading' && <p data-testid="relay-loading">Reading the relay data…</p>}
      {state.kind === 'unavailable' && <p className="osx-status osx-status--warn" role="alert" data-testid="relay-unavailable">{state.text}</p>}
      {state.kind === 'ready' && (
        <>
          <TeamStatuses live={state.live} />
          <ChangedLegs live={state.live} />
          <LiveRelays live={state.live} ownTeamId={state.ownTeamId} />
        </>
      )}
    </section>
  );
}

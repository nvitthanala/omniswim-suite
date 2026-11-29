# F1.3b spec: split window, flyover setting, builtUnder

Author: architect (Opus, read-only), 2026-11-06. Saved by the lead.
Parent: `D7-DATA-SOURCING.md` (F1.3, decisions H and S, T-S5/T-S6),
`D7-LIVEMODEL-SPEC.md`. State: `docs/reference/REDESIGN_2026-10-25_STATE.json`
→ `restartHandoff.p4.items['F1.3b']`.

The architect checked four facts before writing this spec:

- No extension-db fixture holds `flyoverAllowanceSec` or any new `builtUnder` key.
- Nothing re-scores a stored lineup. `tabHost.tsx:150-151` reads the stored results.
- `LiveModel.key` is never persisted.
- The season list reaches the panel through `main.tsx:313`.

## 1. Settings and sourcing

- **Flyover.** Use the existing global key `flyoverAllowanceSec` (seconds,
  `schema.ts:175`). An absent row means `{state:'unset'}`, never 0. Tighten
  `validate.ts:361`: the value must pass `flyoverFromSeconds` without a throw.
- **Window length.** Add `splitWindowSeasonsByMeet: Record<meetKey, 1|2|3>`.
  Absent means 2.
- **Include converted.** D7 section 6 gives `includeConvertedSwimsByMeet`
  (`Record<meetKey, boolean>`, absent means off, U6) to F1.2. The data is
  yards-only and `lcmToScy` is null, so the setting has no effect yet. Add
  the key, the validator and the reader now. Add no visible toggle.
- **New in `settingsStore.ts`:**
  - `readLiveSourcing(repo, meetKey): Promise<SourcingSettings>`. It returns
    a fresh object `{includeConvertedSwims, lcmToScy: null, flyover}`.
  - `saveFlyover(repo, sec: number | undefined)`. `undefined` clears the row.
  - `readSplitWindowSeasons` and `saveSplitWindowSeasons`.
- **Loader.** The `liveLoader` in `main.tsx` calls `readLiveSourcing` once
  and passes the result to `loadLiveModel`. Every consumer reads
  `live.sourcing`. Nothing reads the setting a second time.
- **Decision P.** Score, Chart, parity and `sessionPlannerEditor` keep
  `SIMULATOR_SOURCING`. SwimCloud's own lineup has only `split` and
  `flat-start-swim` legs (`adapt.ts:410-432`), so a flyover cannot change
  it. Add `sourcing` to the `scored` arm of `RescoreOutcome`. It is the same
  object as `SIMULATOR_SOURCING`.

## 2. Split window

**Plan** (new `dashboard/splitWindowPlan.ts`):

`planSplitWindow({seasons, n, settings, teamIds})` returns one of:

- `{kind:'requests', from, to, requests:{teamId, target:TeamWindowTarget}[]}`
- `{kind:'same-as-page'}`
- `{kind:'refused', reason}`

Rules:

- Sort the seasons by `startDate`. Take the current season and the n-1
  seasons before it.
- `from` is the oldest `startDate`. `to` is the current season's `endDate`.
- The course is `Y`. Gender and `timeToUse` come from the snapshot settings.
- Refuse when there is no season list ("Season list not loaded; reload").
- Refuse when fewer than n seasons exist.
- Refuse when `timeToUse` is not `fastest` or `average`.
- Refuse when the gender is not M or F.
- If the dates equal `recordRange`, return `same-as-page` and make no request.

**Flow** (new `dashboard/splitWindowFlow.ts`, shaped like `rosterFlow.ts`):

- The feature is `split-window`. Keep a session cache
  `Map<path, SplitWindowData>` (decisions H and U4). Persist nothing.
- Accept an item only when its path equals the planned path at its index.
- When a run finishes or stops, cache the delivered items. Then fire
  `liveListeners` and `publishTagState`.
- `main.tsx` routes fetch messages to both flows. `fetchClient` already
  ignores a run id it did not start.

**Parse** (new `packages/swimcloud/src/browser/teamWindow.ts`):

`parseTeamWindowResponse(body, {teamId, gender, path, fetchedAt})` returns
`{ok:true, data}` or `{ok:false, reason}`.

- Copy the row checks from `install.ts:45-52` with a citation. Do not import
  the bridge.
- Refuse the team on any of these:
  - a bad row;
  - a duplicate row id;
  - `eventcourse` that is not `Y`;
  - an `eventgender` mismatch;
  - a relay event on a split row.
- Check and count the `relayleadoffs` rows. Do not merge them.

**Merge:**

`mergeSplitWindows({model, lineup}, swimmerIdsByTeam, windows: ReadonlyMap<TeamId, SplitWindowData>, sourcing)`
returns `{model, lineup, teams: SplitWindowTeam[], changedLegs: ChangedLeg[]}`.

- The team status is one of these:
  - `record-range`;
  - `window{from,to,splits}`;
  - `window-empty`;
  - `refused{reason}`.
- **Trap: cache lookup.** Look up each team by the path that the current
  snapshot and season list would build. Never take whatever is cached for
  team X.
- **Trap: swimmer set.** On every merge, compare with `snapshot.swimmers`
  (`origRosters`), not `rosters`. A mismatch is `refused`, and the team
  keeps its page splits.
- **Fetched team:**
  - Delete all its `split:*` splits.
  - Add the window splits as `sw:{rowId}`, with origin
    `{kind:'history-fetch', fetchedAt, url:path}`. Map `start` the same way
    `adapt.ts:262-273` does.
  - Leave every swim unchanged.
- **Leg rewrite.** Rewrite each leg whose basis was a deleted split. Use the
  first of these that applies:
  1. The fastest window split with the same swimmer, the position's
     expected leg event (`expectedLegEvents`) and a flying start. A tie goes
     to the smaller `splitId`.
  2. A `flyover-estimate` on the fastest rankable swim of that event, when
     `estimateFlyingLeg` returns a value.
  3. `no-time`.
- Never rewrite leg 1. List every changed leg.
- **Trap: empty window.** Zero splits is `window-empty`. It is a verified
  "none in this window", not `record-range`.
- **Order in `buildLiveModel`:** adapt, then merge, then
  `enrichRosterMembership`. `LiveModel` gains
  `splitWindow: {teams, changedLegs}`.
- **Live key.** Always add three things:
  - `sourcing`;
  - the merge teams;
  - `model.relaySplits` as `[splitId, hundredths]` pairs.

  `LIVE_CHANGED` names the flyover and the relay splits.

## 3. builtUnder (`schema.ts:106`, `validate.ts:503-514`)

```ts
readonly sourcing?: { readonly includeConvertedSwims: boolean; readonly lcmToScy: null; readonly flyover: FlyoverSetting };
readonly rosterSeason?: { readonly kind: 'simulator-current' }
  | { readonly kind: 'season'; readonly label: string; readonly teams: Readonly<Record<string, TeamRosterStatus>> };
readonly relaySplits?: { readonly kind: 'record-range' }
  | { readonly kind: 'window'; readonly from: string; readonly to: string; readonly teams: Readonly<Record<string, SplitWindowTeam['status']>> };
```

- Check the keys strictly.
- A non-null `lcmToScy` fails with "F1.2: needs checkProvenanceSources".
- `hundredths` is an integer of 0 or more.
- `label` has the form `YYYY-YYYY`.
- Every date is a real date, and `from ≤ to`.
- An absent field means "not recorded". No reader may turn it into
  `SIMULATOR_SOURCING` or Simulator (current).
- New records always write all three fields. `DB_VERSION` stays 2.

## 4. relayLegReadout

Add it to `packages/engine/src/model/results.ts` and export it from the root:

```ts
export interface RelayLegReadout { readonly entryKey: string; readonly teamId: TeamId; readonly gender: Gender; readonly eventKey: EventKey;
  readonly total: Hundredths | null;
  readonly legs: readonly { readonly swimmerId: SwimmerId; readonly basis: RelayLeg['basis']['kind']; readonly value: Hundredths | null;
    readonly estimate: LegEstimate | null;
    readonly flat: { readonly swimId: string; readonly recordedCourse: Course; readonly recordedTime: TimeValue | null; readonly scy: Hundredths } | null }[] }
export function relayLegReadout(model: MeetModel, lineup: Lineup, sourcing: SourcingSettings): readonly RelayLegReadout[];
```

- Build it on `buildIndex`, `resolveLineup` and `readLeg`.
- Do not export `Index` or `Resolved`.
- `ResultRow` does not change.
- `flat` is set only on a flyover leg that has a value.

**Screen.** Add a "Relay splits" section to the docked Rosters tab. It holds:

- the flyover input (blank means unset);
- the 1, 2 or 3 season select and the fetch button;
- the team statuses and the changed legs;
- the live relays.

How a leg reads:

- A flyover leg shows "est.", the flat time and the allowance.
- With the flyover unset, the leg shows "no split".
- When `usedConverted` is set, the leg shows both the recorded time and the
  yards time.

## 5. Lifting U14

- Delete the refusals at `snapshotSave.ts:59` and `autoBuilderAccept.ts:127`.
- Save and saveLineup write three fields:
  - `sourcing: live.sourcing` (the same object);
  - `rosterSeason`, from `live.choice` and `live.enrichment.teams`;
  - `relaySplits`, from `live.splitWindow`.
- `RunInputs` gains `builtUnder` with those three fields, captured when the
  Run starts. `builtUnder.sourcing` must be the same object as
  `request.sourcing`.
- Accept writes `builtUnder`. The two key checks prove it still matches.

## 6. Tests, and the mutation each must kill

**T-S5, merge.** Use a synthetic fixture derived from `team-58.json`, and
label it synthetic. Assert:

- no `split:` id of a fetched team remains;
- every split basis resolves;
- `scoreMeet` runs;
- `model.swims` deep-equals the adapted swims;
- the `leadoff:` individual seeds do not change.

Mutations to kill: a union instead of a replace; merging `indrecords`;
skipping the rewrite.

**T-S5b, rewrite.** Assert:

- the fastest split wins, and a tie goes to the smaller id;
- only the expected event with a flying start matches;
- an unset flyover gives no-time;
- a set flyover gives a flyover estimate;
- leg 1 does not change.

Mutations to kill: `flyover ?? 0`; taking the first split instead of the
fastest; ignoring the start.

**T-S5c, empty versus unfetched.** Also test these refusals:

- one swapped id with an equal count;
- a duplicate id;
- course `L`;
- the wrong gender.

Mutations to kill: treating empty as unfetched; comparing the swimmer set by
size only.

**T-S6, scoring path unchanged.** Assert:

- with a populated cache, `rescoreSimulator` and `parityReport` deep-equal
  their output without one;
- `outcome.sourcing` is the same object as `SIMULATOR_SOURCING`;
- a source check finds no window code imported by `liveView.tsx`,
  `sessionPlannerEditor.tsx` or `rescore.ts`.

**T-W, window plan.** Cover n = 1, 2 and 3, a short season list, the
equal-range skip, and a bad `timeToUse`.

Mutations to kill: an off-by-one season count; `from` taken from the current
season's `startDate`.

**T-K, live key.** Assert:

- setting the flyover changes the key;
- two equal unset objects give equal keys;
- a `timeToUse` change makes a cached team `record-range`;
- Accept refuses after a flyover change.

Mutations to kill: sourcing missing from the key; looking up the cache by
team id.

**T-B, builtUnder.** Every v1 and v2 fixture lineup validates and has none of
the three keys. Each bad field fails at its exact path.

Mutations to kill: a field made required; the `lcmToScy` check removed.

**T-F, flyover setting.** The validator rejects -0.01, 0.305 and NaN. An
absent row reads as unset.

Mutation to kill: `?? 0`.

**Rewrite `extensionSnapshotSaveSourcing.test.ts`.** Assert:

- `builtUnder.sourcing` is the injected object;
- the same object is the 5th argument to `scoreMeet` and the 3rd to
  `captureReportFacts`;
- the settings are read once;
- season mode saves.

**Accept test.** The record's sourcing is the same object as
`request.sourcing`.

Mutations to kill: writing the constant; reading the settings again; keeping
a refusal.

**T-R, readout.** `relayLegReadout` totals equal the `scoreMeet` relay
values for configs A to D. They also match for a synthetic model with
flyover and converted-split legs.

Mutations to kill: recomputing the total; dropping the estimate.

**Gates.** Run every gate in the state file:

- the golden diff is empty;
- lpBaseline reports 5 identical;
- `bridgeBytes` stays 5784;
- parity does not change under default settings.

## 7. Scope: three ordered sub-slices

1. **(a) executor.**
   - `engine/src/model/results.ts` and `engine/src/index.ts`.
   - `swimcloud/src/browser/teamWindow.ts` (new), `rescore.ts` and `index.ts`.
   - The tests for these files.
2. **(b) executor.**
   - `storage/schema.ts` and `storage/validate.ts`.
   - `dashboard/settingsStore.ts`, `liveModel.ts`, `splitWindowPlan.ts`,
     `splitWindowFlow.ts`, `snapshotSave.ts`, `autoBuilderRequest.ts` and
     `autoBuilderAccept.ts`.
   - The loader and routing lines in `main.tsx`.
   - The tests for these files.
3. **(c) worker.** The `rosterTab.tsx` section, the CSS and the copy.

Out of scope:

- F1.2 and F1.1;
- `DB_VERSION`, `migrations.ts` and `repo.ts`;
- the fixtures and `FROZEN.json`;
- `engine/src/lib/**`, `install.ts` and `adapt.ts`;
- `legacy/**` and the manifest.

## 8. User choices, each with a default

| Id | Choice | Default |
|---|---|---|
| UB1 | Where the readout panel lives | A section in the Rosters tab, not a new Relays tab |
| UB2 | Merge the window's leadoffs | No. See the note after this table. |
| UB3 | Flyover per meet | No. It stays global, on the existing key. |
| UB4 | Window lengths offered | 1, 2 or 3 seasons; default 2 |
| UB5 | Show the include-converted toggle in F1.3b | No |

UB2: D7 says to replace the leadoffs, but a leadoff can seed an individual
entry (`adapt.ts:391-393`).

## Architect findings

- D7 section 5 says to replace the leadoff swims. That would leave the
  `leadoff:` seeds of individual entries dangling (`adapt.ts:391-393`). The
  spec keeps the leadoffs (UB2).
- The F1.3a ruling that "the rescore returns its sourcing" came before the
  live model. Snapshot saves score `live.sourcing` (`snapshotSave.ts:88-91`).
  The same-object rule now applies to `live.sourcing`.
- `validate.ts:361` checks `flyoverAllowanceSec` only for `finite` today.

## Lead amendments (2026-11-06, after the advisor's plan review)

These override the sections above where they differ.

1. **U14 lift is in scope.** U14's default reads "refuse until a saved
   report can record the season" (`QUESTIONS_FOR_USER.md:273`). Once
   `builtUnder.rosterSeason` exists, that condition is met.
2. **UB4 does not contradict R85.** R85 (the user's D2 answer: 7, then 5,
   then 3 years) is about F1.1's record window. The split window length is
   `splitWindowSeasonsByMeet ?? 2` in D7 section 5 (line 175).
3. **The `label` format is right.** `/api/seasonchoices/` sends
   `"2026-2027"` (`02-SIMULATOR-RECON.md:657`), so `YYYY-YYYY` matches.
4. **Fetch posture.** The split-window flow starts runs only through
   `fetchClient.start(feature, requests, posture)`. That call already refuses
   `posture-off` (`fetchClient.ts:87`). A test proves the flow passes the
   stored posture and starts no run while it is 'off'.
5. **The merge moves to sub-slice (a).** `mergeSplitWindows` is pure. It
   lives in a new `packages/swimcloud/src/browser/splitMerge.ts`, next to
   `teamWindow.ts`. `expectedLegEvents` (`results.ts:446`) is not a root
   export today. (a) adds it to `packages/engine/src/index.ts`.
   `estimateFlyingLeg` is already a root export (`index.ts:128`).
6. **The browser boundary.** `teamWindow.ts` and `splitMerge.ts` import
   only the engine and the modules in the `SHARED_PURE` allowlist
   (`tests/swimcloudBrowserBoundary.test.ts`). If either needs a module
   outside the list, (a) updates the allowlist and invariant #7 in
   `01-REDESIGN-PLAN.md` together.
7. **Storage types stay local.** `storage/schema.ts` does not import from
   `dashboard/` or `@omniswim/swimcloud`. It declares the persisted status
   unions itself as string literals. The swimcloud types must be assignable
   to them, and a type-level test checks that.
8. **Sub-slice (b) splits in two.**
   - **b1:** storage (`schema.ts`, `validate.ts`), `settingsStore.ts`,
     `builtUnder` writing in `snapshotSave.ts`, `autoBuilderRequest.ts` and
     `autoBuilderAccept.ts`, and the U14 lift. Tests T-B, T-F, the
     snapshot-save rewrite and the Accept test.
   - **b2:** `splitWindowPlan.ts`, `splitWindowFlow.ts`, the merge call and
     the key in `liveModel.ts`, and the `main.tsx` loader and routing. Tests
     T-W, T-K and the posture test.

   b1 writes `relaySplits: {kind:'record-range'}` until b2 lands.
9. **Window leadoffs replace the page's leadoffs (R101, user 2026-11-28,
   "Replace leadoffs too"). This overrides UB2's default and the "check and
   count, do not merge" line in section 2.** For a fetched team:
   - Delete each of its `leadoff:*` swims that no lineup entry references.
     A reference is an individual entry's `seedSwimId` or a relay leg's
     `flat-start-swim` `swimId` (`adapt.ts:391-393`, `adapt.ts:428-431`).
   - Keep each referenced page leadoff. List it in the team's status as
     `keptLeadoffs: swimId[]`, so the screen can say "still used by the
     page lineup". No entry loses its seed, and leg 1 never changes.
   - Add each window leadoff as a `MeetSwim` with id `swl:{rowId}`, flags
     `{extractedSplit: true}`, `recordedCourse 'SCY'`,
     `scy {kind:'recorded-scy'}` and origin
     `{kind:'history-fetch', fetchedAt, url:path}`. Window splits keep the
     `sw:{rowId}` ids. Leadoff rows and split rows use separate prefixes
     because their row ids come from different tables.
   - Skip a window leadoff that has the same swimmer, event and hundredths
     as a kept page leadoff. Count the skipped rows in the status.
   - Every other swim stays unchanged. T-S5 now asserts that `model.swims`
     equals the adapted swims, minus the fetched team's unreferenced
     leadoffs, plus its window leadoffs. Add tests that kill three
     mutations:
     - a referenced leadoff is deleted (a dangling seed);
     - the window leadoffs are not added;
     - the unreferenced page leadoffs are not deleted.
10. **A page split that leg 1 rests on is kept (architect review of
    sub-slice a, 2026-11-28).** A free relay is reordered by time, so leg 1
    can be a flying split. In config A, the 400 free relays A and B rest
    leg 1 on a page split. "Never rewrite leg 1" wins over "delete every
    `split:*`". The merge keeps that split and lists it in `keptSplits`. A
    leg 2-4 that rests on the same split is still rewritten. T-S5's "no
    `split:` id remains" reads "no `split:` id remains except `keptSplits`".
11. **A window can add an individual event to `model.events`.** A window
    leadoff or split can name an event the page never listed. The merge
    appends that event, as the adapter already does for every event a row
    names. The added event has no entries, so scoring skips it. The
    AutoBuilder never makes a window leadoff a candidate (`isRankable`), and
    the session load flags only lineup entries. Reviewed inert by the
    architect: scoring was reproduced, and the AutoBuilder was inferred from
    its code.
12. **Persisted relay-split status (handoff to b1).** The status the merge
    returns carries `leadoffs`, `skippedLeadoffs`, `removedLeadoffs`,
    `keptLeadoffs` and `keptSplits`, beyond section 3. `builtUnder` keys are
    checked strictly. b1's local union and validator must list every one of
    these keys, or b1 must write a declared projection.

# F1.2 spec: long-course (LCM) bests per swimmer

Author: architect (Opus, read-only), 2026-11-29. Saved by the lead.
Parent: `D7-DATA-SOURCING.md` section 6 and README R103 (U1 answered: per
swimmer). Pattern: F1.3b (`D7-F1_3B-SPEC.md`). Everything here is
additive. `DB_VERSION` stays 2.

**Evidence.** The architect profiled 173 local gitignored captures of
`profile_fastest_times` (`data/swimcloud-captures/pages/`, retrieved
2026-10-04, 4792 rows). What they show:

- Each response is a bare array with 45 keys, including `id`,
  `swimmer_id`, `eventgender` (M, F, X) and `exhibition`.
- `dateofswim` is always `YYYY-MM-DD`. `eventtime` is a string.
- Dives use stroke `H`, with course `6`, `B`, `''` or `Y`.
- 259 rows have `relay_id` set (leadoffs). `legposition` is 1 on every
  row. `flystart` is never true.
- No row id or event-and-course key repeats within one response.
- Tests must not read these captures. Fixtures are synthetic, follow map
  I, and copy this shape.

**D7 corrections:**

- This route has no flying splits, so "LCM relaysplits become
  RelaySplit" cannot happen.
- The D7 example "4:00.00 → 3:30.71" matches no preset row. Derive every
  expected value with `convertLcmToScy`.

## 1. Fetch target (sub-slice a)

- `fetchProtocol.ts`: add `SwimmerBestsTarget = {kind:'swimmer-bests';
  swimmerId: string}`. Its path is
  `/api/swimmers/{id}/profile_fastest_times/` with no query.
  `targetForPath` matches `^/api/swimmers/(\d+)/profile_fastest_times/$`.
- **Trap:** `fetchPathFor` checks `teamId` and `gender` before it looks at
  the kind. A swimmer target throws there, so `roundTripPath` refuses
  every one. Move those checks into each kind's branch.
- **Trap:** `classifyFetchResponse` (`fetchQueue.ts:122`) sends every kind
  that is not `team-window` to `rosterProblem`. Make it an exhaustive
  switch. Add `bestsProblem`: the content type is `application/json` and
  the body is a JSON array of objects. `[]` is delivered.
- Feature: reuse `'lcm'`. Posture gating goes through `fetchClient.start`.
- **Who is fetched:** every `snapshot.swimmers` member of the ticked teams
  (all teams by default). Skip and count:
  - ids that fail `toSwimCloudId`;
  - swimmers already in the cache;
  - divers (every page swim is a dive).
- **Cap:** `LCM_BESTS_MAX_REQUESTS = 150`. Above it the plan refuses with
  "N requests exceed 150; untick a team".
- **Count before the click:** "118 requests, about {runEstimateMs(n)}".

## 2. Parse (sub-slice a', new `packages/swimcloud/src/browser/swimmerBests.ts`)

```ts
parseSwimmerBests(body: string, ctx: {swimmerId: SwimmerId; gender: 'M'|'F'; path: string; fetchedAt: IsoTime}):
  {ok:true; data: SwimmerBestsData} | {ok:false; reason: string}
SwimmerBestsData = {swimmerId; path; fetchedAt; lcm: readonly LcmBest[];
  dropped: {relay: number; dive: number; yards: number; scm: number}}
LcmBest = {rowId: string; recordedEventKey: EventKey; time: TimeValue; date: IsoDate; teamId: TeamId|null; exhibition: boolean}
```

Rows are sorted in this order:

1. Stroke `H` is a dive.
2. `relay_id != null` is a relay row.
3. Course `Y` counts as yards and course `S` as SCM. Neither is merged.
4. Course `L` is kept.

The parser refuses the whole swimmer on any of these:

- the body is not an array;
- a row lacks a key;
- the time is not whole hundredths;
- an L row's `dateofswim` is not a real `YYYY-MM-DD` date;
- a non-dive row has a course other than Y, S or L;
- a duplicate `id`;
- a duplicate stroke|distance|course;
- `swimmer_id` is not the requested id;
- the gender is neither `ctx.gender` nor X;
- an unknown stroke code (an `AdapterError`).

The duplicate-key refusal protects the window rule, which needs one best
per event.

## 3. Date window

Rule: use a best only when `recordRange.from ≤ date ≤ recordRange.to`,
inclusive and compared as text. The parse keeps every dated L row. The
merge applies the window, so the cache is keyed by path only, and a
window change filters again without a new request.

An out-of-window best is never used. The screen says: "LCM 100 Free
52.10 (2023-07-14) is outside this meet's window (2025-09-01 to
2026-08-31). Not used. SwimCloud lists only each event's fastest swim, so
a slower swim inside the window cannot be shown." A `recordRange` that is
not `kind:'dates'` refuses every swimmer.

## 4. Merge (sub-slice a', new `lcmMerge.ts`)

```ts
mergeLcmBests(input: {model; lineup}, swimmerIds: ReadonlyMap<TeamId, ReadonlySet<SwimmerId>>,
  bests: ReadonlyMap<SwimmerId, SwimmerBestsData>, sourcing: SourcingSettings):
  {model; lineup /* same object */; swimmers: readonly {swimmerId; teamId; status: LcmSwimmerStatus}[]}
LcmSwimmerStatus = {kind:'not-fetched'} | {kind:'refused'; reason} | {kind:'none'}
  | {kind:'none-in-range'; outside: LcmOutside[]}
  | {kind:'added'; swimIds: string[]; outside: LcmOutside[]; notInMeet: number}
```

- Every snapshot swimmer gets a status. Cached data for a swimmer missing
  from the snapshot (`origRosters`) is ignored.
- Each kept row becomes a `MeetSwim`:
  - `swimId: 'lcm:{rowId}'`;
  - `eventKey: scyEventKeyFor(recorded, 'LCM')`;
  - `recordedCourse: 'LCM'`;
  - `date: row date`, `seasonId: null`;
  - `flags`: `{exhibition: true}` when the row says so;
  - `origin: {kind:'history-fetch', fetchedAt, url: path}`;
  - `scy: scyStatementFor({eventKey: recorded, …}, null, team.division,
    swimmer.gender, sourcing)`. Compute `scy` from the recorded key, not
    the yards key.
- A yards event that is not in `model.events` for that gender is dropped
  and counted in `notInMeet`.
- The swim belongs to the snapshot swimmer. The row's `team_id` is kept
  for display only ("swum for another team").
- Page swims are not deduplicated. Both stay, and the engine picks the
  faster yards value.
- An `lcm:` id shared by two swimmers refuses both.
- The merge throws for no data condition. It validates its output, and a
  validation throw is a bug.
- Zero L rows is `none`, a verified answer: "SwimCloud lists no
  long-course swims for this swimmer." It is never shown as not fetched.
- **Order:** adapt, then the split merge, then the LCM merge, then
  `enrichRosterMembership`. Running after the split merge keeps the
  page-lineup rewrite and T-S5 independent of the toggle. It also means
  the split fallback (re-merging from `raw.model`) cannot drop LCM swims.
- `LiveModel` gains `lcm: {swimmers}`.
- The key adds `lcm.swimmers` and `[swimId, hundredths|null, scy.kind]`
  for every `lcm:` swim.

## 5. `checkProvenanceSources` (b1)

It already exists (`validate.ts:221`). `toolArchiveProblem` checks the
archive path and sha256 against the builtins. `engineLcmToScy.test.ts:73`
hashes the file on disk.

- Export `lcmToScyProblem(v: unknown): string | null` from `validate.ts`:
  - `null` is fine;
  - any other value must pass `checkProvenanceSources`;
  - it must also structurally deep-equal
    `builtinLcmToScy('lcm-scy-swimswam', 1)`. Do not compare with
    `JSON.stringify`.
- `builtUnderSourcing` and `builtUnderOf` both call it.
- `schema.ts`: `lcmToScy: LcmToScyPreset | null`. The full preset is
  stored, because of the same-object rule.
- Add the optional `builtUnder.lcmBests: {kind:'not-fetched'} |
  {kind:'fetched'; from; to; swimmers: Record<string,
  'added'|'none'|'none-in-range'|'refused'>}`. Its keys are checked
  strictly and the union is a local literal. b1 writes `not-fetched`. Old
  records still validate.

## 6. Sourcing

`readLiveSourcing` returns `lcmToScy: includeConverted ? builtin : null`,
using the module constant itself so it is the same object. A missing
builtin throws, and the B2-2 catch reports it. With the toggle off, every
LCM swim is already `conversions_excluded`. Records, the golden file and
parity stay byte-identical. Decision P is unchanged.

## 7. Screen (c)

Add a "Long-course swims" section after Relay splits in the Rosters tab
(new `lcmSwimsSection.tsx`). It holds:

- the "Include converted swims" toggle, which calls
  `saveIncludeConverted`;
- team checkboxes and a fetch button with the count and time;
- a per-swimmer "Fetch again" button;
- the dashboard tab's fixed text: "Open the simulator page to fetch".

How each status and swim reads:

- Statuses use the section 3 and 4 text.
- An added swim: "LCM 2:00.00 → 1:44.35 · converted · est." The tooltip
  says: tool-derived, SwimSwam converter, captured 2026-10-26, inferred,
  not published.
- With the toggle off: "not used: Include converted swims is off".
- Not convertible: "no conversion".

Engine (a'): each `relayLegReadout` leg gains `recorded?: {course,
time}`. It is set on `converted-split` and `converted-swim` legs.
`legText` shows both times.

## 8. Tests and the mutations they kill

- **T-P (protocol):** the round trip works; an extra query, an extra
  segment or a bad id fails; `[]` is delivered; `{}` and HTML stop.
  Mutations: the roster classifier used; an object accepted.
- **T-L1 (parse):** each drop count and each refusal. Mutations: dives
  kept; Y rows merged; date not checked; duplicate key accepted.
- **T-L2:** an LCM 400 free gets `eventKey` 500, `basis.lcmEventKey` 400,
  validates and seeds the 500. Mutation: `scy` computed from the yards
  key.
- **T-L3:** with the toggle off, the AutoBuilder lineup equals the
  SCY-only lineup. With it on, the lineup changes only where a converted
  swim is faster.
- **T-L4:** `[]` gives `none`, which is not `not-fetched`. Mutation:
  empty treated as not fetched.
- **T-L5:** a converted swim's best tag is `estimated-achieved`.
- **T-L6:** regression on `recordedEventKeyFor`.
- **T-D1 (window):** the from and to dates are kept; one day outside
  either end is listed; all outside gives `none-in-range`. Mutations: `<`
  used for `≤`; no filter; `fetchedAt` compared instead of the swim date.
- **T-D2:** a changed `recordRange` filters again with no request.
  **T-D3:** a `seasons` range refuses.
- **T-M (merge):** a swimmer missing from the snapshot is ignored; a
  shared id is refused; a cross-team row is kept and labeled; the
  split-merge output is unchanged. Mutations: attribution by the row's
  `team_id`; a stale cache entry applied.
- **T-K (key):** the toggle and a fetch each change the key. An identical
  refetch does not. Accept refuses after a fetch or a reload.
- **T-B:** the builtin validates; a changed divisor fails; a wrong sha
  fails; null and the v1 and v2 fixtures pass. Rewrite
  `extensionBuiltUnder.test.ts:75`. Mutations: the deep-equal removed;
  the provenance check removed.
- **T-S:** with the toggle off, `lcmToScy` is null. With it on, it is
  `toBe` the builtin. A populated cache leaves `rescoreSimulator` and
  `parityReport` deep-equal.
- **T-R:** the readout carries `recorded`. **T-Plan:** the count, the
  skips, the cap, and no run while posture is off.
- **Gates:** the golden diff is empty; lpBaseline reports 5 identical;
  `bridgeBytes` stays 5784; parity does not change under default
  settings; mutation passes; the harness runs alone.

## 9. Scope, in order

1. **(a) executor:** `shared/fetchProtocol.ts`, `overlay/fetchQueue.ts`.
2. **(a') executor, alongside (a):**
   `swimcloud/src/browser/{swimmerBests,lcmMerge,index}.ts`,
   `engine/src/model/results.ts`, and the boundary allowlist if needed.
3. **b1 executor, alongside (a) and (a'):** `storage/{schema,validate}.ts`,
   `settingsStore.ts`, `autoBuilderRequest.ts`.
4. **b2 executor, after all three:** new `dashboard/lcmBestsPlan.ts` and
   `lcmBestsFlow.ts`, plus `liveModel.ts`, `main.tsx` and the `lcmBests`
   line in `autoBuilderRequest.ts`.
5. **(c) worker:** `lcmSwimsSection.tsx`, `rosterTab.tsx`,
   `relaySplitsSection.tsx`, CSS.

Out of scope: F1.1, SCM (U2), `times_by_event` (U3),
`engine/src/lib/**`, `data/**`, `adapt.ts`, migrations, fixtures.

## 10. User choices (defaults)

| Id | Choice | Default |
|---|---|---|
| UL1 | Teams | All teams in the snapshot |
| UL2 | Run cap | 150 requests |
| UL3 | Skip divers | Yes |
| UL4 | Out-of-window bests | Never used; listed only |
| UL5 | Cross-team bests (page yards are team-only) | Keep and label |
| UL6 | Exhibition rows | Keep, flagged |
| U6 | Toggle | Off |

## Architect findings

- Two traps would make every swimmer fetch fail on the first build: the
  order of checks in `fetchPathFor` (`fetchProtocol.ts:70`) and the
  classifier ternary (`fetchQueue.ts:122`).
- D7's LCM relay-split line and its "3:30.71" example are wrong for the
  R103 route.
- `isRankable` admits `lcm:` swims. A stored relay leg can name an `lcm:`
  swim that a reload removes. Nothing re-scores stored lineups today
  (`tabHost.tsx:150`). Any future re-score must check
  `builtUnder.lcmBests`. Missing relay swims throw `unresolved_swim`, but
  an individual entry with a null seed would re-resolve silently.

## Lead amendments (2026-11-29, after the advisor plan review)

1. **Agent count.** One executor builds (a) and (a') together, so the
   `fetchQueue` body check and the parser agree on a valid bests body. A
   second executor builds b1 at the same time; its files do not overlap.
   Both run targeted tests only. The lead runs the full gates once, alone.
2. **Real-data check of the parser.** Before (a') is committed, a
   scratchpad script runs `parseSwimmerBests` over the 175 local
   `profile_fastest_times` captures in `data/swimcloud-captures/pages/`.
   It reports counts only: accepted, refused per reason, drop totals.
   Nothing from that run is committed, and no test reads the captures.
   No local team-window capture exists, so `parseTeamWindowResponse`
   still waits for E4.
3. **Stop or refuse.** The existing `classifyFetchResponse` rules apply
   to the new kind unchanged: a challenge header, 403, 429 past retries,
   5xx, any other non-200 status, or a redirect stops the whole run, and
   the swimmers delivered before the stop are kept. A 200 whose body is
   not a JSON array also stops the run. A 200 JSON array that the parser
   refuses (section 2) refuses that one swimmer, and the run continues.
4. **Toggle off.** `statementFor` (`convert.ts:96`) checks
   `includeConvertedSwims` before the preset, so toggle off gives
   `conversions_excluded` for every LCM swim. `readLiveSourcing` sets
   `includeConvertedSwims` and `lcmToScy` from one read of the per-meet
   toggle, so the two can never disagree.
5. **Section 5 lookup.** `lcmToScyProblem` looks the builtin up with the
   record's own `id` and `version` (`builtinLcmToScy(v.id, v.version)`),
   not a hard-coded pair. An unknown id or version is a problem. Then the
   structural deep-equal applies.
6. **Logged, not blocking.**
   - An individual entry with a null seed re-resolves silently once a
     reload drops its `lcm:` swims (architect finding). State file
     follow-up.
   - F1.1 `mustInclude`: the LCM window filter uses the effective record
     range once F1.1 widens it.
   - UL1 to UL6 defaults are built. Under UL4, most college swimmers'
     long-course bests are summer swims that may fall outside the window,
     so "none in range" will be common. The user is told.
7. **Amendment 5 replaced (b1 executor finding, lead ruling).**
   `LcmToScyPreset` is `{payloadVersion, rows, rounding}` and holds no id
   or version (`lcmToScy.ts:30`), so a stored preset cannot name its
   builtin. `lcmToScyProblem` accepts a non-null value only when it
   passes `checkProvenanceSources` and structurally deep-equals the
   `preset` of some entry in `BUILTIN_LCM_TO_SCY`. A value that matches
   no builtin is a problem. A v1 record stays valid after a v2 builtin is
   added, as long as v1 stays in the list. `engineBuiltinVersions.test.ts`
   pins the builtin's hash, so the list cannot drift silently.

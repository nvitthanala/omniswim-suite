# F1.2 sub-slices (a), (a') and b1: architect review

Date: 2026-11-29. Reviewer: architect (Opus, read-only). Builders: two
Sonnet executors. This is an R83 same-provider review. Spec:
`plans/2026-10-25/D7-F1_2-SPEC.md` with lead amendments 1 to 7.

**Verdict: change before commit.** R1, R2 and R3 block the commit. R4 and
R5 are cheap, so they go in the same pass.

## Rulings

1. **The empty `added` status gets a new status, `none-in-meet`
   `{outside, notInMeet}`.** b1 stores only the kind, so a stored `added`
   for a swimmer who got nothing would be a permanent false fact.
   - Precedence: no in-window rows gives `none-in-range`; in-window rows
     that are all outside the meet give `none-in-meet`; at least one swim
     added gives `added`.
   - After the fix, `added` always has a non-empty `swimIds`.
2. **The merge passes, except for ruling 1.**
   - `scy` is computed from the recorded key.
   - The window is inclusive and uses the swim date.
   - The swim goes to the snapshot swimmer.
   - A shared id refuses both swimmers.
   - The input is not mutated, and the lineup is the same object.
   - The output is validated.
   - A `seasons` range refuses only swimmers that have data.
   - No `?? 0` and no silent empty.
   - Page swims are all SCY, so no `lcm:` swim is double-counted.
3. **The parser is safe, except for R2.** Requiring the 11 keys it reads
   is right. Checking `eventgender` on dives is right.
4. **The fetch protocol is safe.**
   - The path and id rules are anchored.
   - The round trip refuses every path that `fetchPathFor` did not build.
   - The body checks stop the run.
   - The status rules are unchanged.
5. **b1 passes, except for R4.**
   - Amendment 7 is sound.
   - The `Fail` catch is right.
   - Same-object `sourcing` is tested.
   - Old records still validate.
   - A coach sees no change today: `saveIncludeConverted` has no caller,
     and every live swim is SCY.
6. **Decision P holds.** `rescoreSimulator` scores with
   `SIMULATOR_SOURCING`. Nothing in `apps/` imports the merge yet.
7. **Test quality:** T-L5 is weak (R3).
8. **A `seasons` range has no truthful stored arm.** The lead rules on
   this in R5.

## Required fixes

| # | Where | Defect | Fix | Mutation killed |
|---|---|---|---|---|
| R1 | `lcmMerge.ts:189`, `schema.ts:229`, `validate.ts:333` | All in-window rows are outside the meet, so the merge returns `added` with no swims and the record stores `'added'` | Add `none-in-meet`; add a type-level test that the merge kinds (minus `not-fetched`) equal the stored literal | An empty `added`; a merge status with no stored literal |
| R2 | `swimmerBests.ts:86` | `dateofswim '2025-13-01'` makes `toISOString` throw a `RangeError` out of the parser (reproduced), which breaks amendment 3 | Add a NaN guard, as `teamWindow.ts:85` does | The guard removed |
| R3 | `swimcloudLcmMerge.test.ts:160-178` | T-L5 uses a time that clears every standard, so judging the raw LCM time also passes | Use a real SCY swim as the oracle tag. Pick an LCM time whose converted value clears a tier and whose raw value does not. Add a mirror case just over the standard | The recorded time judged; the recorded key judged |
| R4 | `validate.ts` `jsonEqual` | `every` skips holes, so a preset with a hole where row 0 belongs is accepted (reproduced on a copy) | Loop over indices with `i in a` | `every` restored |
| R5 | `schema.ts:229`, `validate.ts:321-335` | The per-swimmer literal cannot store `not-fetched`, so b2 must leave unfetched swimmers out, and absent would mean two things. A `seasons` range has no arm | Add `'not-fetched'` per swimmer; the lead's ruling is below | A literal that refuses an unfetched swimmer |

## Lead rulings (2026-11-29)

- **R5:** add `'not-fetched'` to the per-swimmer literal, and add a
  whole-record arm `{kind:'refused'; reason}` for a range that is not
  `dates`.
- **Gaps taken in the same pass:**
  - Read `legal`. Drop and count any L row where `legal !== true`
    (`dropped.notLegal`).
  - Read `timecode`. Drop and count any L row whose `timecode` is not
    null (`dropped.timecode`). Nothing says what a non-null value means,
    so such a swim is never used. That is a question for the user.
  - Build the duplicate key from the event key.
  - Check the swimmer id keys in the validator.
  - Rename the misnamed test.
  - Coupling check: a non-null preset requires
    `includeConvertedSwims: true`.
  - Fix the stale `mustInclude` in the state file.
- **Logged, not fixed here:** `bridgeSchema.ts:204` has the same date
  check with no NaN guard. That bug predates this diff, and that file is
  in the bridge bundle (5784 B pin). Follow-up.

## Hard conditions for b2

1. **Merge order:** adapt, then the split merge (its fallback fully
   resolved), then `mergeLcmBests`, then `enrichRosterMembership`.
2. **The key:** each swimmer's status kind, plus `[swimId,
   hundredths|null, scy.kind]` for every `lcm:` swim. An identical
   refetch must not change the key.
3. **`builtUnderOf`:** pass the real `LcmBestsRecorded`.
   - `from` and `to` are the range the merge filtered with.
   - The record lists every snapshot swimmer, each with a status.
   - When no swimmer was fetched, write the whole-record `not-fetched`.
   - A `seasons` range gives the whole-record `refused`.
4. **A missing builtin** throws its own error type, with its own
   `{kind:'error'}` message. It must not reuse the flyover text.
5. **The plan** skips and counts any id where `roundTripPath` returns
   null.
6. **The context gender** comes from the snapshot swimmer. It is never
   defaulted. The bests are keyed by the planned path.
7. **Errors:**
   - A parser refusal refuses one swimmer.
   - A body-check stop ends the run and keeps the swimmers delivered.
   - An `LcmMergeError` shows as a visible refusal and does not crash
     the build.

## Fixes applied (round 2, 2026-11-29)

| Fix | Test | Mutation killed |
|---|---|---|
| R1 `none-in-meet` | Precedence tests; "an `added` never has an empty `swimIds`"; a type-level `Equal` of the merge kinds and the stored literal in both directions, plus a runtime set check | The empty-`added` guard removed (4 fail); `none-in-meet` or `not-fetched` removed from the literal (5 fail, plus TS2322 twice) |
| R2 date guard | `2025-13-01`, `2026-13-01` and day `00` refuse the swimmer | The NaN guard removed (4 fail) |
| R3 T-L5 | The oracle is a real SCY swim of the converted value, tagged by the engine. It covers the 100 Free and the 400→500, plus a just-over case that gives `{kind:'converted', indicative:null}` | The recorded time judged (3 fail); the recorded key judged (2 fail) |
| R4 holes | A hole at row 0, and holes at row 5 and the last row | `every` restored (2 fail) |
| R5 record arms | `not-fetched` per swimmer; the whole-record `refused`, with strict keys | The arm removed (5 fail); the keys check removed (2 fail) |
| `legal` / `timecode` | Each drop count, their order, and the required key | Each disabled (1 or 2 fail) |
| Duplicate key from the event key | `' 100'` and `100` collide | Raw distance text used again (1 fail) |
| Swimmer id keys | `01001`, `0`, `abc`, a space and empty all fail | The check removed (5 fail) |
| Coupling | A preset with `includeConvertedSwims: false` fails; `(true, null)` passes | The check removed (1 fail) |

Notes:

- **R3 differs from the request.** The architect asked for a converted
  time that clears a tier while the raw time does not. Only the 100 can
  do that. For the 400→500, the raw 400 (243.07 s) is already under the
  500 standard. So that test asserts that judging the raw time gives a
  stricter tier and a larger margin than the converted time does.
- **R4 has an equivalent mutant:** removing the `i in a` / `i in b`
  check. A hole reads as `undefined` against a real row, and
  `jsonEqual` already fails on that.
- **Real-data rerun (counts only, nothing committed):**
  - 173 of 173 captures are accepted;
  - 1891 long-course rows are kept, down from 1894;
  - 229 rows fall in 2025-09-01 to 2026-08-31;
  - the `timecode` rule dropped 3 rows, none in that window;
  - no row was dropped as not legal.
- **Two-way kind check (advisor item 2).**
  - `fetchPathFor` returns from its `swimmer-bests` branch before the
    `team-window` test.
  - `fetchClient` and `splitWindowFlow` accept a `fetch-item` only when
    its run id and path match their own planned request. A bests
    delivery cannot reach the roster or split-window parsers.
- **Lead solo gate run:**
  - build 0 and lint 0;
  - vitest 231 files and 4152 tests;
  - `npm test` 65;
  - mutation 413;
  - the golden file unchanged;
  - lpBaseline 5 identical;
  - the bundle leak check matches only `autobuilder.worker.js`;
  - the bridge is 5784 B;
  - the harness 2 passed.
- **Review chain:** an R83 same-provider review in two rounds, then the
  advisor diff audit.

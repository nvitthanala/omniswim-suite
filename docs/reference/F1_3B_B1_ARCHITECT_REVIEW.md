# F1.3b sub-slice b1: architect review

Date: 2026-11-28. Reviewer: architect (Opus, read-only). Builder: executor
(Sonnet). This is an R83 same-provider review.
Spec: `plans/2026-10-25/D7-F1_3B-SPEC.md` sections 1, 3 and 5, and
amendments 7, 8 and 12.

**Verdict: no change was required before commit.** The review found no
silent-failure defect.

## Checks

1. **Persisted schema (reproduced).**
   - Validation runs only on put, putMany and import (`repo.ts:213,240`,
     `exportImport.ts:251`). A stricter validator cannot block opening the
     DB or reading a row.
   - No build ever wrote `flyoverAllowanceSec`.
   - A hand-made backup with a bad row is refused whole and loudly, with
     the path.
   - The v1 and v2 fixtures validate and carry no new keys.
2. **Accept after lifting U14 (reproduced).**
   - In b1, `live.sourcing` is always `SIMULATOR_SOURCING`.
   - Accept re-scores with `request.sourcing` and writes
     `inputs.builtUnder.sourcing`, which is the same object. The record
     and its score agree.
   - `rosterSeason` is safe: `liveKey` already holds `choice` and `teams`.
   - Landing b1 before b2 is acceptable.
3. **Same object (reproduced).**
   - `builtUnderOf` returns `live.sourcing` by reference.
   - `scoreMeet`, `captureReportFacts` and `request.sourcing` get that same
     object.
   - The tests assert `toBe` on an object that is not the constant.
4. **`rosterSeason` is built correctly (verified).**
   - The label pattern is the stored `YYYY-YYYY`.
   - Team ids are unique, because the adapter throws on a duplicate, so no
     team is silently dropped.
5. **`SEASON_ACCEPT_REFUSED`.** Its only importer was a test, which is
   updated.
6. **Test quality.** The named mutations are plausibly killed. One weak
   spot: the expected `teams` partly repeats the implementation. One
   independent value check exists. That is adequate.

The lead checked one more thing: `RunInputs` (which gains a required
`builtUnder`) lives only in memory on the panel's result. It is never
stored, so no stored form breaks.

## Hard conditions for b2

- **B2-1.** Wire `readLiveSourcing` into `liveLoader` in the same commit
  that adds `sourcing` to the live key, together with the T-K test
  "Accept refuses after a flyover change". Never split these across
  commits. Without the key, a flyover change between Run and Accept goes
  unnoticed. Opponent suggestions would then use the new sourcing while
  the score and the record use the old one.
- **B2-2.** `liveLoader` catches a `readLiveSourcing` throw and returns
  `{kind:'error', reason}`. Otherwise the throw escapes uncaught from the
  second `loadLive` in `acceptProposal` and from `buildSnapshotRecord`.
  `verifyProposal` would also blame the wrong cause.

## Minor, not blocking

- `D7-LIVEMODEL-SPEC.md:106` described the season refusal. The lead fixed
  it.
- The comment at `snapshotSave.ts:13-14` names the relay split window. In
  b1 that window is always `record-range`. b2 makes the comment true.
- A non-null `lcmToScy` would throw out of `buildSnapshotRecord`. That
  cannot happen until F1.2.
- An older build that re-puts or imports a record written by this build
  rejects the new keys. The spec accepts this by keeping DB_VERSION at 2.

# F1.3b sub-slice (a): architect review

Date: 2026-11-28. Reviewer: architect (Opus, read-only). Builder: executor
(Sonnet). This is an R83 same-provider review: Cursor and Codex were not
available, so the user approved review by another Claude agent.
Spec: `plans/2026-10-25/D7-F1_3B-SPEC.md`. Amendments 10-12 record the
rulings below.

## Verdicts on the six builder choices

1. **Keep the page split that leg 1 rests on: accept.** No other reading
   keeps both "never rewrite leg 1" and "nothing dangles". The case is
   real: in config A, the 400 free relays A and B rest leg 1 on a page
   split. A leg 2-4 on the same split is still rewritten. This became
   amendment 10.
2. **Add a window-named event to `model.events`: accept.** The adapter
   already appends events (config A holds six outside `settings.eventIds`).
   The appended event is inert:
   - `scoreMeet` results are unchanged (reproduced).
   - The AutoBuilder seeds only through `isRankable` (inferred from code).
   - `sessionLoad` flags only lineup entries.

   This became amendment 11.
3. **Extra status fields: accept.** b1 must persist every key, or write a
   declared projection. This became amendment 12.
4. **ChangedLeg: change.** Narrow `before` to a split basis and make
   `beforeHundredths` non-null. Throw when the page split is missing.
   Fixed: `SplitMergeError`.
5. **Small resolutions: accept, with fixes.**
   - The path-regex comment wrongly said "copied". It now reads "derived,
     tightened".
   - Row ids must be safe integers of 0 or more, or non-empty strings.

   Both are fixed.
6. **Tie-breaks: accept numeric split ids.** The swim tie-break uses
   `compareIds` too. Fixed.

## Findings and their fixes

| # | Finding | Fix |
|---|---|---|
| 1 | Untested: a leg 2-4 resting on a kept split. A mutation survived. | Test: one split is leg 1 of relay B and leg 4 of relay A. The mutation is killed. |
| 2 | `beforeHundredths ?? null` hid an impossible state. | Narrowed type and a throw. |
| 3 | The converted-leg readout test restated the code under test. | The expected value is 4659, checked against the frozen legacy converter (52.00 SCM to 46.59 SCY, D2). The test kills both "conversion dropped" and "flyover applied to a split". |
| 4 | False "copied" comment. | Fixed. |
| 5 | A window for a team not in `model.teams` was dropped with no status. | Lead fix, after the advisor audit: it throws `SplitMergeError`. A test kills the drop. |

Checked with no problem found:

- Readout totals equal what `scoreMeet` ranks by.
- `flat` and `estimate` are right for flyover and converted legs.
- No `Index` or `Resolved` export, and `ResultRow` does not change.
- No fabricated time: there is no `?? 0`, and an unset flyover gives no-time.
- Amendment 9 leaves no dangling seed or leg basis.
- The swimmer set is compared by ids, not by size.
- `outcome.sourcing` is the same object as `SIMULATOR_SOURCING`.
- The browser boundary holds.

## Handoffs

- **b1:** the persisted union lists every status key, including the array
  keys. A type-level test checks that `SplitWindowStatus` is assignable to
  it.
- **b2:**
  - Key the `windows` map by the planned path.
  - The populated-cache half of T-S6 is b2's test.
  - A `SplitMergeError` reaches the user as a visible refusal. It must not
    crash the live model build.

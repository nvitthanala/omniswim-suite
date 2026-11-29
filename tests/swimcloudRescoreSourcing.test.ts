/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * F1.3b T-S6: the scoring path does not change (plans/2026-10-25/D7-F1_3B-SPEC.md sections 1 and 6, decision P).
 *
 * Score, Chart, parity and the session planner editor re-score the page's own lineup with `SIMULATOR_SOURCING`. That lineup has
 * only `split` and `flat-start-swim` legs, so no flyover can change it. Three checks:
 *  1. `rescoreSimulator` still scores and still matches the page on configs A to D, and a merged window (the split-window cache,
 *     populated) changes neither its output nor its inputs. `outcome.sourcing` is the same object as `SIMULATOR_SOURCING`.
 *     The populated-cache half through `buildLiveModel` belongs to sub-slice b2, which wires the merge there.
 *  2. A source check: `liveView.tsx`, `sessionPlannerEditor.tsx` and `rescore.ts` import no window code.
 *
 * SYNTHETIC window rows over the committed simulator fixture (see `tests/helpers/splitWindowFixtures.ts`).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { mergeSplitWindows, rescoreSimulator, SIMULATOR_SOURCING } from '@omniswim/swimcloud/browser';
import { buildSnapshot } from './helpers/simulatorFixtures';
import type { ConfigName } from './helpers/simulatorFixtures';
import { fixtureWindowBody, flyoverOf, parseOk } from './helpers/splitWindowFixtures';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe('T-S6: rescoreSimulator is unchanged, and returns its sourcing', () => {
  for (const name of ['A', 'B', 'C', 'D'] as ConfigName[]) {
    it(`config ${name}: scored, parity matches, and outcome.sourcing is the SIMULATOR_SOURCING object`, () => {
      const { snapshot } = buildSnapshot(name);
      const outcome = rescoreSimulator(snapshot, { meetKey: `s6-${name}`, snapshotId: `s6-${name}` });
      if (outcome.kind !== 'scored') throw new Error(`expected scored, got ${outcome.kind}`);
      expect(outcome.sourcing).toBe(SIMULATOR_SOURCING);
      expect(SIMULATOR_SOURCING).toEqual({ includeConvertedSwims: false, lcmToScy: null, flyover: { state: 'unset' } });
      if (outcome.parity.kind !== 'compared') throw new Error('no totals');
      expect(outcome.parity.matches).toBe(true);
    });
  }

  it('a populated split-window merge leaves the rescore output, and the adapted inputs, deep-equal', () => {
    const { snapshot } = buildSnapshot('A');
    const opts = { meetKey: 's6-merge', snapshotId: 's6-merge' };
    const first = rescoreSimulator(snapshot, opts);
    if (first.kind !== 'scored') throw new Error('not scored');
    const frozen = clone({ model: first.adapted.model, lineup: first.adapted.lineup, results: first.results, parity: first.parity });

    // Populate the cache: merge team 58's window, with the flyover set, over the adapted meet.
    const swimmerIdsByTeam = new Map<string, Set<string>>();
    for (const s of snapshot.swimmers ?? []) swimmerIdsByTeam.set(String(s.teamId), (swimmerIdsByTeam.get(String(s.teamId)) ?? new Set<string>()).add(String(s.id)));
    const window58 = parseOk(fixtureWindowBody('team-58.json'), { teamId: '58' });
    const merged = mergeSplitWindows({ model: first.adapted.model, lineup: first.adapted.lineup }, swimmerIdsByTeam, new Map([['58', window58]]), flyoverOf(30));
    expect(merged.changedLegs.length).toBeGreaterThan(0);

    expect({ model: first.adapted.model, lineup: first.adapted.lineup, results: first.results, parity: first.parity }).toEqual(frozen);
    const second = rescoreSimulator(snapshot, opts);
    if (second.kind !== 'scored') throw new Error('not scored');
    expect(second.results).toEqual(first.results);
    expect(second.parity).toEqual(first.parity);
    expect(second.adapted.model).toEqual(first.adapted.model);
    expect(second.adapted.lineup).toEqual(first.adapted.lineup);
    expect(second.sourcing).toBe(SIMULATOR_SOURCING);
  });
});

/* ---------------------------------------------------------------------------------------------- */

const ROOT = process.cwd();
/** Names that carry window data or the merge. A file on the scoring path must not import or use any. */
const WINDOW_NAMES = ['mergeSplitWindows', 'parseTeamWindowResponse', 'SplitWindowData', 'SplitWindowMerge', 'SplitWindowStatus', 'SplitWindowTeam', 'ChangedLeg', 'TeamWindowParse', 'TeamWindowContext'];
const WINDOW_MODULE = /(^|\/)(splitMerge|teamWindow|splitWindow\w*)$/;

/** Every import of a file: the module and the names it takes (`*` for a namespace or side-effect import). */
function importsOf(file: string, text = readFileSync(join(ROOT, file), 'utf8')): { module: string; names: string[] }[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: { module: string; names: string[] }[] = [];
  source.forEachChild((node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const names: string[] = [];
      if (clause?.name) names.push('default');
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamedImports(bindings)) for (const el of bindings.elements) names.push((el.propertyName ?? el.name).text);
      else if (bindings) names.push('*');
      if (!clause) names.push('*');
      out.push({ module: node.moduleSpecifier.text, names });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      out.push({ module: node.moduleSpecifier.text, names: ['*'] });
    }
  });
  return out;
}

/** The window problems of one file's text: a window module, a window name taken from any module, or a window name used anywhere. */
function windowProblems(file: string, text?: string): string[] {
  const problems: string[] = [];
  for (const { module, names } of importsOf(file, text)) {
    if (WINDOW_MODULE.test(module)) problems.push(`imports the window module "${module}"`);
    for (const n of names) if (WINDOW_NAMES.includes(n)) problems.push(`imports ${n} from "${module}"`);
  }
  const source = ts.createSourceFile(file, text ?? readFileSync(join(ROOT, file), 'utf8'), ts.ScriptTarget.ES2022, true, file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && WINDOW_NAMES.includes(node.text) && !ts.isImportSpecifier(node.parent)) problems.push(`uses ${node.text}`);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return problems;
}

describe('T-S6: no window code on the scoring path', () => {
  const FILES = ['apps/extension/src/dashboard/liveView.tsx', 'apps/extension/src/dashboard/sessionPlannerEditor.tsx', 'packages/swimcloud/src/browser/rescore.ts'];

  for (const file of FILES) {
    it(`${file} imports and uses no window code`, () => {
      const imports = importsOf(file);
      expect(imports.length, 'the scan must find imports').toBeGreaterThan(2);
      expect(windowProblems(file)).toEqual([]);
    });
  }

  it('the two app files import rescoreSimulator from the browser entry, so the check is about the right module', () => {
    for (const file of FILES.slice(0, 2)) {
      expect(importsOf(file).some((i) => i.module === '@omniswim/swimcloud/browser' && i.names.includes('rescoreSimulator')), file).toBe(true);
    }
  });

  it('the scanner flags each form it is meant to', () => {
    const bad = (text: string) => windowProblems('x.tsx', text);
    expect(bad("import { mergeSplitWindows } from '@omniswim/swimcloud/browser';")).not.toEqual([]);
    expect(bad("import { rescoreSimulator } from './splitMerge';")).not.toEqual([]);
    expect(bad("import type { SplitWindowData } from '@omniswim/swimcloud/browser';")).not.toEqual([]);
    expect(bad("import './teamWindow';")).not.toEqual([]);
    expect(bad("export * from './splitWindowFlow';")).not.toEqual([]);
    expect(bad('const f = mergeSplitWindows;')).not.toEqual([]);
    expect(bad("import { rescoreSimulator, AdapterError } from '@omniswim/swimcloud/browser';\nconst x = 1;")).toEqual([]);
  });
});

/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * Record validators (plans/2026-10-25/D3-STORAGE-AND-BUILD.md, 5.3 rule 4, 5.4 and 5.6 rule 3).
 *
 * One validator serves `StorageRepo.put`, `putCache`, the service-worker broker and `importData`.
 * Rules, all from CLAUDE.md "Data provenance":
 * - A missing field is an error. Nothing is filled with a default.
 * - An unknown key is an error.
 * - A value must survive `JSON.parse(JSON.stringify(v))`: no `undefined`-valued key, NaN, Infinity,
 *   Date, Map or Set.
 * - Rule presets go through the engine's `parseRulePreset`: a missing or legacy-sentinel cap, and
 *   `provenance:'legacy'`, are rejected there. Every `published` source must also be listed in a
 *   bundled source manifest (a value is never upgraded to published).
 * - Cache rows are never empty by accident: a history with an empty payload is rejected, and so is a
 *   roster with no members unless it carries `verifiedEmpty: true` (R53). A failed fetch or a parser
 *   that found nothing cannot leave a plausible empty row.
 * - A meet with no teams is valid only as a draft (`status: 'draft'`, R54), and a draft has no teams.
 * - Nothing here reads a clock or a random source.
 *
 * INTERIM: the engine has no `parseSessionPreset` or lineup parser until P5. `validateSessionPreset`
 * and `validateLineup` below check shape only (keys, types, enums). Replace them with the engine
 * parsers when P5 lands.
 */
import { BUILTIN_LCM_TO_SCY, entryKey, flyoverFromSeconds, isDivingEvent, parseReportFacts, parseRulePreset, parseSessionPreset, parseTimeText, RulePresetError } from '@omniswim/engine';
import type { RulePreset, SessionPreset } from '@omniswim/engine';
import { parseLoadPreference } from './sessionPreference';
import { InvalidRecordError } from './errors';
import type { ValidationIssue } from './errors';
import { publishedSourceProblem, toolArchiveProblem } from './sourceManifests';
import { CLASS_YEARS, LCM_BESTS_SWIMMER_STATUSES, PAYLOAD_VERSION, ROSTER_TEAM_STATUSES } from './schema';
import type { SettingsMap, UserStore } from './schema';

/** Internal: thrown by a check, caught by `validateRecord`. */
class Fail extends Error {
  constructor(
    readonly path: string,
    message: string
  ) {
    super(message);
  }
}

const fail = (path: string, message: string): never => {
  throw new Fail(path, message);
};

type Obj = Record<string, unknown>;

const ISO_TIME = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d+)?Z$/;
/**
 * A real ISO-8601 UTC instant: the `Date#toISOString()` shape, with a day that exists in its month
 * (no 2026-02-30) and no leap second. The regex alone accepts 2026-02-30.
 */
export function isStrictIsoInstant(text: unknown): text is string {
  if (typeof text !== 'string' || !ISO_TIME.test(text)) return false;
  const [y, m, d] = [Number(text.slice(0, 4)), Number(text.slice(5, 7)), Number(text.slice(8, 10))] as [number, number, number];
  const at = new Date(Date.UTC(y, m - 1, d));
  return at.getUTCFullYear() === y && at.getUTCMonth() === m - 1 && at.getUTCDate() === d;
}
const SWIMCLOUD_ID =/^[1-9][0-9]*$/;

// toString, not a prototype check: a record that crossed a realm or a structured clone still counts, and Map, Set and Date do not.
const isObj = (v: unknown): v is Obj => Object.prototype.toString.call(v) === '[object Object]';

/** The value must be plain JSON: objects, arrays, strings, finite numbers, booleans, null. */
export function assertJsonSafe(value: unknown, path: string): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail(path, `${String(value)} is not JSON-safe`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertJsonSafe(item, `${path}[${i}]`));
    return;
  }
  if (isObj(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) fail(`${path}.${k}`, 'undefined is not allowed; leave the key out');
      assertJsonSafe(v, `${path}.${k}`);
    }
    return;
  }
  fail(path, `${value === undefined ? 'undefined' : typeof value === 'object' ? 'a non-plain object' : typeof value} is not JSON-safe`);
}

function keys(raw: unknown, path: string, required: readonly string[], optional: readonly string[] = []): Obj {
  if (!isObj(raw)) return fail(path, 'expected an object');
  for (const k of required) if (!Object.hasOwn(raw, k)) fail(`${path}.${k}`, 'missing');
  for (const k of Object.keys(raw)) if (!required.includes(k) && !optional.includes(k)) fail(`${path}.${k}`, 'unknown key');
  return raw;
}

function str(raw: unknown, path: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') return fail(path, 'expected a non-empty string');
  return raw;
}

function scorerTag(raw: unknown, path: string): void {
  const tag = keys(raw, path, ['teamId', 'swimmerId', 'role']);
  swimCloudId(tag.teamId, `${path}.teamId`);
  swimCloudId(tag.swimmerId, `${path}.swimmerId`);
  // No 'auto': auto is the absence of a record.
  oneOf(tag.role, `${path}.role`, ['scorer', 'non-scorer', 'exhibition'] as const);
}
function int(raw: unknown, path: string, min: number): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < min) return fail(path, `expected a whole number of ${min} or more`);
  return raw;
}
function finite(raw: unknown, path: string): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fail(path, 'expected a finite number');
  return raw;
}
function oneOf<T extends string>(raw: unknown, path: string, allowed: readonly T[]): T {
  if (typeof raw !== 'string' || !(allowed as readonly string[]).includes(raw)) {
    return fail(path, `expected one of ${allowed.map(a => JSON.stringify(a)).join(', ')}`);
  }
  return raw as T;
}
function isoTime(raw: unknown, path: string): string {
  const text = str(raw, path);
  if (!ISO_TIME.test(text)) return fail(path, 'not an ISO instant (YYYY-MM-DDTHH:MM:SS.sssZ)');
  return text;
}
function swimCloudId(raw: unknown, path: string): string {
  if (typeof raw !== 'string' || !SWIMCLOUD_ID.test(raw)) return fail(path, 'not a SwimCloud id (a string of digits, no leading zero)');
  return raw;
}
function list(raw: unknown, path: string): unknown[] {
  if (!Array.isArray(raw)) return fail(path, 'expected a list');
  return raw;
}
function gender(raw: unknown, path: string): void {
  oneOf(raw, path, ['Men', 'Women'] as const);
}
function rev(raw: unknown, path: string): void {
  int(raw, path, 1);
}
function bool(raw: unknown, path: string): boolean {
  if (typeof raw !== 'boolean') return fail(path, 'expected true or false');
  return raw;
}
/** `YYYY-MM-DD`, and a day that exists in its month (no 2026-02-30). */
function isoDate(raw: unknown, path: string): string {
  const text = str(raw, path);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m === null) return fail(path, 'not a date (YYYY-MM-DD)');
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(Date.UTC(y, mo - 1, d));
  if (at.getUTCFullYear() !== y || at.getUTCMonth() !== mo - 1 || at.getUTCDate() !== d) return fail(path, 'not a real date');
  return text;
}
/** A season label such as `2025-2026`. */
const SEASON_LABEL = /^\d{4}-\d{4}$/;

/* -------------------------------------------------------------------------- */
/* Shared pieces                                                              */
/* -------------------------------------------------------------------------- */

function origin(raw: unknown, path: string): void {
  if (!isObj(raw)) return fail(path, 'expected an object');
  if (raw.kind === 'local') {
    keys(raw, path, ['kind']);
    return;
  }
  if (raw.kind === 'imported') {
    const o = keys(raw, path, ['kind', 'fileName', 'importedAt', 'exportedAt']);
    str(o.fileName, `${path}.fileName`);
    isoTime(o.importedAt, `${path}.importedAt`);
    isoTime(o.exportedAt, `${path}.exportedAt`);
    return;
  }
  fail(`${path}.kind`, 'expected "local" or "imported"');
}

function presetRef(raw: unknown, path: string): void {
  if (!isObj(raw)) return fail(path, 'expected an object');
  if (raw.kind === 'builtin') {
    const o = keys(raw, path, ['kind', 'id', 'version']);
    str(o.id, `${path}.id`);
    int(o.version, `${path}.version`, 1);
    return;
  }
  if (raw.kind === 'user') {
    const o = keys(raw, path, ['kind', 'id']);
    str(o.id, `${path}.id`);
    return;
  }
  fail(`${path}.kind`, 'expected "builtin" or "user"');
}

function derivedFrom(raw: unknown, path: string): void {
  const o = keys(raw, path, ['builtinId', 'builtinVersion']);
  str(o.builtinId, `${path}.builtinId`);
  int(o.builtinVersion, `${path}.builtinVersion`, 1);
}

function payloadVersion(raw: unknown, path: string): void {
  if (raw !== PAYLOAD_VERSION) fail(path, `expected ${PAYLOAD_VERSION} (the only payload version this build reads)`);
}

/** Run an engine parser and turn its `RulePresetError` into a path under `base`. */
function viaEngine<T>(base: string, run: () => T): T {
  try {
    return run();
  } catch (e) {
    if (e instanceof RulePresetError) {
      const rel = e.path.replace(/^preset\.?/, '');
      return fail(rel === '' ? base : `${base}.${rel}`, `${e.code}: ${e.message}`);
    }
    throw e;
  }
}

/**
 * Every `provenance` in the value (and each `previous` link of a `user-edited` chain) must not be
 * `legacy`, every `published` source must be in a bundled manifest, and every `tool-derived` archive
 * must be one a built-in sourcing preset cites, with the same sha256.
 */
function checkProvenanceSources(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => checkProvenanceSources(item, `${path}[${i}]`));
    return;
  }
  if (!isObj(value)) return;
  for (const [k, v] of Object.entries(value)) {
    if (k === 'provenance') checkChain(v, `${path}.${k}`);
    else checkProvenanceSources(v, `${path}.${k}`);
  }
}
function checkChain(prov: unknown, path: string): void {
  if (!isObj(prov)) return;
  if (prov.kind === 'legacy') fail(path, 'provenance kind "legacy" is banned');
  if (prov.kind === 'published' && isObj(prov.source)) {
    const problem = publishedSourceProblem(prov.source as never);
    if (problem) fail(`${path}.source`, problem);
  }
  if (prov.kind === 'tool-derived') {
    const archive = prov.archive;
    if (!isObj(archive) || typeof archive.path !== 'string' || typeof archive.sha256 !== 'string') {
      fail(`${path}.archive`, 'a tool-derived value must cite its archive path and sha256');
    } else {
      const problem = toolArchiveProblem({ path: archive.path, sha256: archive.sha256 });
      if (problem) fail(`${path}.archive`, problem);
    }
  }
  if (prov.kind === 'user-edited') checkChain(prov.previous, `${path}.previous`);
}

function rulePresetPayload(raw: unknown, path: string): RulePreset {
  // The raw input is checked first and the engine parser second, so neither check is the only guard against "legacy".
  checkProvenanceSources(raw, path);
  return viaEngine(path, () => parseRulePreset(raw));
}

/* -------------------------------------------------------------------------- */
/* SessionPreset (interim shape check, see the file header)                   */
/* -------------------------------------------------------------------------- */

export function validateSessionPreset(raw: unknown, path: string): SessionPreset {
  const parsed = viaEngine(path, () => parseSessionPreset(raw));
  checkProvenanceSources(parsed, path);
  return parsed;
}

/* -------------------------------------------------------------------------- */
/* Lineup (interim shape check, see the file header)                          */
/* -------------------------------------------------------------------------- */

function legBasis(raw: unknown, path: string): void {
  if (!isObj(raw)) return fail(path, 'expected an object');
  if (raw.kind === 'split') str(keys(raw, path, ['kind', 'splitId']).splitId, `${path}.splitId`);
  else if (raw.kind === 'flat-start-swim' || raw.kind === 'flyover-estimate') str(keys(raw, path, ['kind', 'swimId']).swimId, `${path}.swimId`);
  else if (raw.kind === 'no-time') keys(raw, path, ['kind']);
  else fail(`${path}.kind`, 'expected "split", "flat-start-swim", "flyover-estimate" or "no-time"');
}

function lineupEntry(raw: unknown, path: string): void {
  if (!isObj(raw)) return fail(path, 'expected an object');
  if (raw.kind === 'individual') {
    const o = keys(raw, path, ['kind', 'teamId', 'swimmerId', 'eventKey', 'gender', 'seedSwimId']);
    // The same id rule as tags, rosters and meets: '0123' and 123 are different ids from '123'.
    swimCloudId(o.teamId, `${path}.teamId`);
    swimCloudId(o.swimmerId, `${path}.swimmerId`);
    str(o.eventKey, `${path}.eventKey`);
    gender(o.gender, `${path}.gender`);
    if (o.seedSwimId !== null) str(o.seedSwimId, `${path}.seedSwimId`);
  } else if (raw.kind === 'relay') {
    const o = keys(raw, path, ['kind', 'teamId', 'eventKey', 'gender', 'letter', 'legs']);
    swimCloudId(o.teamId, `${path}.teamId`);
    str(o.eventKey, `${path}.eventKey`);
    gender(o.gender, `${path}.gender`);
    str(o.letter, `${path}.letter`);
    const legs = list(o.legs, `${path}.legs`);
    if (legs.length !== 4) fail(`${path}.legs`, `expected 4 legs, got ${legs.length}`);
    legs.forEach((leg, i) => {
      const l = keys(leg, `${path}.legs[${i}]`, ['swimmerId', 'basis']);
      swimCloudId(l.swimmerId, `${path}.legs[${i}].swimmerId`);
      legBasis(l.basis, `${path}.legs[${i}].basis`);
    });
  } else {
    fail(`${path}.kind`, 'expected "individual" or "relay"');
  }
}

function nameMap(raw: unknown, path: string): void {
  if (!isObj(raw)) return fail(path, 'expected an object');
  for (const [id, v] of Object.entries(raw)) str(keys(v, `${path}.${id}`, ['name']).name, `${path}.${id}.name`);
}

/** A dive score as the adapter writes it: points with two decimals (`(hundredths / 100).toFixed(2)`), such as "504.60". */
const DIVE_SCORE = /^\d+\.\d{2}$/;

/** The keys of the lineup's own diving entries. Only these may carry a score in `display.entryTimes`; a swim keeps the time form. */
function divingEntryKeys(entries: readonly unknown[]): ReadonlySet<string> {
  const found = new Set<string>();
  for (const e of entries) {
    const entry = e as { kind?: unknown; eventKey?: unknown };
    if (entry.kind !== 'individual' || typeof entry.eventKey !== 'string' || !isDivingEvent(entry.eventKey)) continue;
    try {
      found.add(entryKey(e as Parameters<typeof entryKey>[0]));
    } catch {
      // An id that cannot form a key was refused with the entries; no display key can match it.
    }
  }
  return found;
}

function lineupDisplay(raw: unknown, path: string, entries: readonly unknown[]): void {
  const o = keys(raw, path, ['swimmers', 'teams', 'entryTimes']);
  const diving = divingEntryKeys(entries);
  nameMap(o.swimmers, `${path}.swimmers`);
  nameMap(o.teams, `${path}.teams`);
  if (!isObj(o.entryTimes)) return fail(`${path}.entryTimes`, 'expected an object');
  for (const [k, v] of Object.entries(o.entryTimes)) {
    const p = `${path}.entryTimes[${JSON.stringify(k)}]`;
    const t = keys(v, p, ['text', 'hundredths']);
    str(t.text, `${p}.text`);
    int(t.hundredths, `${p}.hundredths`, 0);
    if (diving.has(k)) {
      // A dive score is points, not a clock time: "504.60" is 50460 hundredths. It must read exactly so.
      if (!DIVE_SCORE.test(t.text as string)) return fail(`${p}.text`, 'not a dive score (points with two decimals)');
      if (Number((t.text as string).replace('.', '')) !== t.hundredths) fail(p, 'text and hundredths disagree');
      continue;
    }
    let parsed: { hundredths: number } | null;
    try {
      parsed = parseTimeText(t.text as string);
    } catch {
      return fail(`${p}.text`, 'not a time');
    }
    if (parsed === null || parsed.hundredths !== t.hundredths) fail(p, 'text and hundredths disagree');
  }
}

export function validateLineup(raw: unknown, path: string): void {
  const o = keys(raw, path, ['payloadVersion', 'meetKey', 'entries'], ['display']);
  payloadVersion(o.payloadVersion, `${path}.payloadVersion`);
  str(o.meetKey, `${path}.meetKey`);
  const entries = list(o.entries, `${path}.entries`);
  entries.forEach((e, i) => lineupEntry(e, `${path}.entries[${i}]`));
  if (o.display !== undefined) lineupDisplay(o.display, `${path}.display`, entries);
}

/* -------------------------------------------------------------------------- */
/* Per-store records                                                          */
/* -------------------------------------------------------------------------- */

const SETTING_VALUES: { readonly [K in keyof SettingsMap]: (v: unknown, path: string) => void } = {
  theme: (v, p) => void oneOf(v, p, ['light', 'dark', 'system'] as const),
  accent: (v, p) => { if (typeof v !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(v)) fail(p, 'expected #rrggbb'); },
  cutCloseThresholdPct: (v, p) => {
    if (finite(v, p) < 0) fail(p, 'a threshold cannot be negative');
  },
  // No range: no source states one for the flyover allowance (R14). The engine decides what a value may be: whole hundredths, not negative.
  // A value the sourcing cannot read would throw in `readLiveSourcing`, so it is refused here.
  flyoverAllowanceSec: (v, p) => {
    const sec = finite(v, p);
    try { flyoverFromSeconds(sec); } catch (error) { fail(p, error instanceof Error ? error.message : String(error)); }
  },
  fetchPosture: (v, p) => void oneOf(v, p, ['off', 'on-click'] as const),
  scorerOwnTeamsByMeet: (v, p) => {
    const map = isObj(v) ? v : fail(p, 'expected an object keyed by meet key');
    for (const [meetKey, teamId] of Object.entries(map)) {
      str(meetKey, `${p} key`);
      swimCloudId(teamId, `${p}.${meetKey}`);
    }
  },
  scorerRulePresetsByMeet: (v, p) => {
    const map = isObj(v) ? v : fail(p, 'expected an object keyed by meet key');
    for (const [meetKey, ref] of Object.entries(map)) { str(meetKey, `${p} key`); presetRef(ref, `${p}.${meetKey}`); }
  },
  sessionPresetsByMeet: (v, p) => {
    const map = isObj(v) ? v : fail(p, 'expected an object keyed by meet key');
    for (const [meetKey, ref] of Object.entries(map)) { str(meetKey, `${p} key`); presetRef(ref, `${p}.${meetKey}`); }
  },
  sessionLoadPreferencesByMeet: (v, p) => {
    const map = isObj(v) ? v : fail(p, 'expected an object keyed by meet key');
    for (const [meetKey, preference] of Object.entries(map)) {
      str(meetKey, `${p} key`);
      try { parseLoadPreference(preference); } catch (error) { fail(`${p}.${meetKey}`, error instanceof Error ? error.message : String(error)); }
    }
  },
  rivalsByMeet: (v, p) => {
    const map = isObj(v) ? v : fail(p, 'expected an object keyed by meet key');
    for (const [meetKey, rival] of Object.entries(map)) {
      str(meetKey, `${p} key`);
      const r = keys(rival, `${p}.${meetKey}`, ['kind'], ['teamId']);
      const kind = oneOf(r.kind, `${p}.${meetKey}.kind`, ['team', 'closest'] as const);
      if (kind === 'team') { if (r.teamId === undefined) fail(`${p}.${meetKey}.teamId`, 'missing'); swimCloudId(r.teamId, `${p}.${meetKey}.teamId`); }
      else if (r.teamId !== undefined) fail(`${p}.${meetKey}.teamId`, 'unknown key');
    }
  },
  rosterSeasonsByMeet: (v, p) => {
    const map = isObj(v) ? v : fail(p, 'expected an object keyed by meet key');
    for (const [meetKey, label] of Object.entries(map)) {
      str(meetKey, `${p} key`);
      if (typeof label !== 'string' || !SEASON_LABEL.test(label)) fail(`${p}.${meetKey}`, 'expected a season label such as 2025-2026');
    }
  },
  splitWindowSeasonsByMeet: (v, p) => {
    const map = isObj(v) ? v : fail(p, 'expected an object keyed by meet key');
    for (const [meetKey, n] of Object.entries(map)) {
      str(meetKey, `${p} key`);
      if (n !== 1 && n !== 2 && n !== 3) fail(`${p}.${meetKey}`, 'expected 1, 2 or 3 seasons');
    }
  },
  includeConvertedSwimsByMeet: (v, p) => {
    const map = isObj(v) ? v : fail(p, 'expected an object keyed by meet key');
    for (const [meetKey, on] of Object.entries(map)) {
      str(meetKey, `${p} key`);
      bool(on, `${p}.${meetKey}`);
    }
  },
};

/* -------------------------------------------------------------------------- */
/* builtUnder (F1.3b)                                                         */
/* -------------------------------------------------------------------------- */

/** Structural equality of two plain JSON values: same own keys (any order), same array lengths, same primitives. Never `JSON.stringify`. */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    // `every` skips holes, so a sparse array could match a dense one. Every index is read.
    for (let i = 0; i < a.length; i += 1) {
      if (i in a !== (i in b) || !jsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isObj(a) && isObj(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => Object.hasOwn(b, k) && jsonEqual(a[k], b[k]));
  }
  return Object.is(a, b);
}

/**
 * Why a stored `builtUnder.sourcing.lcmToScy` is not storable, or `null` when it is (F1.2 b1, spec section 5 and amendment 7). `null` is fine (no
 * LCM conversion). Any other value must pass `checkProvenanceSources` and must structurally equal the `preset` of some built-in LCM to SCY entry.
 * The preset carries no id or version, so the built-in list is scanned: a value that matches none is a problem. A wrong archive sha256 reports the
 * provenance message; a changed divisor reports the no-match message.
 */
export function lcmToScyProblem(v: unknown): string | null {
  if (v === null) return null;
  try {
    checkProvenanceSources(v, 'lcmToScy');
  } catch (error) {
    if (error instanceof Fail) return `${error.path}: ${error.message}`;
    throw error;
  }
  if (BUILTIN_LCM_TO_SCY.some((b) => jsonEqual(v, b.preset))) return null;
  return 'lcmToScy matches no built-in LCM to SCY preset';
}

function builtUnderSourcing(raw: unknown, path: string): void {
  const o = keys(raw, path, ['includeConvertedSwims', 'lcmToScy', 'flyover']);
  const includeConverted = bool(o.includeConvertedSwims, `${path}.includeConvertedSwims`);
  const lcmProblem = lcmToScyProblem(o.lcmToScy);
  if (lcmProblem !== null) fail(`${path}.lcmToScy`, lcmProblem);
  // `readLiveSourcing` sets both from one read of the toggle, so a preset with the toggle off is a record no build can write.
  if (o.lcmToScy !== null && includeConverted !== true) fail(`${path}.lcmToScy`, 'a preset is stored only when includeConvertedSwims is true');
  const f = isObj(o.flyover) ? o.flyover : fail(`${path}.flyover`, 'expected an object');
  const state = oneOf(f.state, `${path}.flyover.state`, ['unset', 'set'] as const);
  if (state === 'unset') keys(f, `${path}.flyover`, ['state']);
  else int(keys(f, `${path}.flyover`, ['state', 'hundredths']).hundredths, `${path}.flyover.hundredths`, 0);
}

function builtUnderRosterSeason(raw: unknown, path: string): void {
  if (!isObj(raw)) return fail(path, 'expected an object');
  const kind = oneOf(raw.kind, `${path}.kind`, ['simulator-current', 'season'] as const);
  if (kind === 'simulator-current') {
    keys(raw, path, ['kind']);
    return;
  }
  const o = keys(raw, path, ['kind', 'label', 'teams']);
  if (typeof o.label !== 'string' || !SEASON_LABEL.test(o.label)) fail(`${path}.label`, 'expected a season label such as 2025-2026');
  const teams = isObj(o.teams) ? o.teams : fail(`${path}.teams`, 'expected an object keyed by team id');
  // A team id is not checked as a SwimCloud id: the simulator may list a team whose id is not one.
  for (const [teamId, status] of Object.entries(teams)) {
    str(teamId, `${path}.teams key`);
    oneOf(status, `${path}.teams.${teamId}`, ROSTER_TEAM_STATUSES);
  }
}

/** `from` and `to` are real dates and `from` is not after `to`. Both dates are `YYYY-MM-DD`, so text order is date order. */
function dateRange(o: Obj, path: string): void {
  const from = isoDate(o.from, `${path}.from`);
  const to = isoDate(o.to, `${path}.to`);
  if (from > to) fail(`${path}.from`, 'is after "to"');
}

function relaySplitTeamStatus(raw: unknown, path: string): void {
  if (!isObj(raw)) return fail(path, 'expected an object');
  const kind = oneOf(raw.kind, `${path}.kind`, ['record-range', 'window', 'window-empty', 'refused'] as const);
  if (kind === 'record-range') {
    keys(raw, path, ['kind']);
    return;
  }
  if (kind === 'refused') {
    str(keys(raw, path, ['kind', 'reason']).reason, `${path}.reason`);
    return;
  }
  const o = keys(raw, path, ['kind', 'from', 'to', 'splits', 'leadoffs', 'skippedLeadoffs', 'removedLeadoffs', 'keptLeadoffs', 'keptSplits']);
  dateRange(o, path);
  for (const k of ['splits', 'leadoffs', 'skippedLeadoffs', 'removedLeadoffs'] as const) int(o[k], `${path}.${k}`, 0);
  for (const k of ['keptLeadoffs', 'keptSplits'] as const) list(o[k], `${path}.${k}`).forEach((id, i) => str(id, `${path}.${k}[${i}]`));
}

function builtUnderRelaySplits(raw: unknown, path: string): void {
  if (!isObj(raw)) return fail(path, 'expected an object');
  const kind = oneOf(raw.kind, `${path}.kind`, ['record-range', 'window'] as const);
  if (kind === 'record-range') {
    keys(raw, path, ['kind']);
    return;
  }
  const o = keys(raw, path, ['kind', 'from', 'to', 'teams']);
  dateRange(o, path);
  const teams = isObj(o.teams) ? o.teams : fail(`${path}.teams`, 'expected an object keyed by team id');
  for (const [teamId, status] of Object.entries(teams)) {
    str(teamId, `${path}.teams key`);
    relaySplitTeamStatus(status, `${path}.teams.${teamId}`);
  }
}

const SWIMMER_ID_KEY = /^[1-9][0-9]*$/;

/** `builtUnder.lcmBests` (F1.2 b1, spec section 5). Strict keys on every arm. A swimmer status is one of `LCM_BESTS_SWIMMER_STATUSES`; a key is a SwimCloud id. */
function builtUnderLcmBests(raw: unknown, path: string): void {
  if (!isObj(raw)) return fail(path, 'expected an object');
  const kind = oneOf(raw.kind, `${path}.kind`, ['not-fetched', 'refused', 'fetched'] as const);
  if (kind === 'not-fetched') {
    keys(raw, path, ['kind']);
    return;
  }
  if (kind === 'refused') {
    str(keys(raw, path, ['kind', 'reason']).reason, `${path}.reason`);
    return;
  }
  const o = keys(raw, path, ['kind', 'from', 'to', 'swimmers']);
  dateRange(o, path);
  const swimmers = isObj(o.swimmers) ? o.swimmers : fail(`${path}.swimmers`, 'expected an object keyed by swimmer id');
  for (const [swimmerId, status] of Object.entries(swimmers)) {
    if (!SWIMMER_ID_KEY.test(swimmerId)) fail(`${path}.swimmers.${swimmerId}`, 'a swimmer id key is a whole number of 1 or more with no leading zero');
    oneOf(status, `${path}.swimmers.${swimmerId}`, LCM_BESTS_SWIMMER_STATUSES);
  }
}

function parserInfo(raw: unknown, path: string, withWarnings: boolean): void {
  const p = withWarnings ? keys(raw, path, ['name', 'confidence', 'warnings']) : keys(raw, path, ['name', 'confidence']);
  str(p.name, `${path}.name`);
  str(p.confidence, `${path}.confidence`);
  if (withWarnings) list(p.warnings, `${path}.warnings`).forEach((w, i) => str(w, `${path}.warnings[${i}]`));
}

const RECORD_CHECKS: { readonly [S in UserStore]: (raw: unknown, path: string) => void } = {
  settings(raw, path) {
    const o = keys(raw, path, ['key', 'value', 'rev', 'updatedAt']);
    const key = oneOf(o.key, `${path}.key`, Object.keys(SETTING_VALUES) as (keyof SettingsMap)[]);
    SETTING_VALUES[key](o.value, `${path}.value`);
    rev(o.rev, `${path}.rev`);
    isoTime(o.updatedAt, `${path}.updatedAt`);
  },
  rulePresets(raw, path) {
    const o = keys(raw, path, ['id', 'name', 'payloadVersion', 'payload', 'rev', 'createdAt', 'updatedAt', 'origin'], ['derivedFrom']);
    str(o.id, `${path}.id`);
    str(o.name, `${path}.name`);
    payloadVersion(o.payloadVersion, `${path}.payloadVersion`);
    rulePresetPayload(o.payload, `${path}.payload`);
    rev(o.rev, `${path}.rev`);
    isoTime(o.createdAt, `${path}.createdAt`);
    isoTime(o.updatedAt, `${path}.updatedAt`);
    origin(o.origin, `${path}.origin`);
    if (o.derivedFrom !== undefined) derivedFrom(o.derivedFrom, `${path}.derivedFrom`);
  },
  sessionPresets(raw, path) {
    const o = keys(raw, path, ['id', 'name', 'payloadVersion', 'payload', 'rev', 'createdAt', 'updatedAt', 'origin'], ['derivedFrom']);
    str(o.id, `${path}.id`);
    str(o.name, `${path}.name`);
    payloadVersion(o.payloadVersion, `${path}.payloadVersion`);
    validateSessionPreset(o.payload, `${path}.payload`);
    rev(o.rev, `${path}.rev`);
    isoTime(o.createdAt, `${path}.createdAt`);
    isoTime(o.updatedAt, `${path}.updatedAt`);
    origin(o.origin, `${path}.origin`);
    if (o.derivedFrom !== undefined) derivedFrom(o.derivedFrom, `${path}.derivedFrom`);
  },
  meets(raw, path) {
    const o = keys(
      raw,
      path,
      ['meetKey', 'name', 'gender', 'teamIds', 'rulePreset', 'origin', 'rev', 'createdAt', 'updatedAt'],
      ['simulatorQuery', 'sessionPreset', 'status']
    );
    str(o.meetKey, `${path}.meetKey`);
    str(o.name, `${path}.name`);
    gender(o.gender, `${path}.gender`);
    // R54: no teams if and only if status is 'draft'. Any other status, and a draft with teams, is refused.
    if (o.status !== undefined && o.status !== 'draft') fail(`${path}.status`, 'expected "draft"; leave the key out for a meet with teams');
    const teams = list(o.teamIds, `${path}.teamIds`);
    if (o.status === 'draft') {
      if (teams.length > 0) fail(`${path}.status`, 'a draft has no teams; leave status out once the meet has teams');
    } else if (teams.length === 0) {
      fail(`${path}.teamIds`, 'a meet with no teams must be saved as a draft (status: "draft")');
    }
    teams.forEach((t, i) => swimCloudId(t, `${path}.teamIds[${i}]`));
    if (o.simulatorQuery !== undefined) str(o.simulatorQuery, `${path}.simulatorQuery`);
    presetRef(o.rulePreset, `${path}.rulePreset`);
    if (o.sessionPreset !== undefined) presetRef(o.sessionPreset, `${path}.sessionPreset`);
    origin(o.origin, `${path}.origin`);
    rev(o.rev, `${path}.rev`);
    isoTime(o.createdAt, `${path}.createdAt`);
    isoTime(o.updatedAt, `${path}.updatedAt`);
  },
  tags(raw, path) {
    const o = keys(raw, path, ['meetKey', 'teamId', 'swimmerId', 'role', 'rev', 'updatedAt']);
    str(o.meetKey, `${path}.meetKey`);
    scorerTag({ teamId: o.teamId, swimmerId: o.swimmerId, role: o.role }, path);
    rev(o.rev, `${path}.rev`);
    isoTime(o.updatedAt, `${path}.updatedAt`);
  },
  lineups(raw, path) {
    const o = keys(
      raw,
      path,
      ['lineupId', 'meetKey', 'name', 'kind', 'payloadVersion', 'payload', 'builtUnder', 'origin', 'rev', 'createdAt', 'updatedAt'],
      ['parentLineupId', 'results', 'tags', 'facts']
    );
    str(o.lineupId, `${path}.lineupId`);
    str(o.meetKey, `${path}.meetKey`);
    str(o.name, `${path}.name`);
    const kind = oneOf(o.kind, `${path}.kind`, ['lineup', 'snapshot'] as const);
    payloadVersion(o.payloadVersion, `${path}.payloadVersion`);
    validateLineup(o.payload, `${path}.payload`);
    if ((o.payload as Obj).meetKey !== o.meetKey) fail(`${path}.payload.meetKey`, 'differs from the record meetKey');
    if (o.parentLineupId !== undefined) str(o.parentLineupId, `${path}.parentLineupId`);
    if (o.results !== undefined) {
      if (kind !== 'snapshot') fail(`${path}.results`, 'only a snapshot holds results');
      if (o.results === null) fail(`${path}.results`, 'null results; leave the key out when there are none');
    }
    if (o.facts !== undefined) try { parseReportFacts(o.facts); } catch (error) { fail(`${path}.facts`, error instanceof Error ? error.message : String(error)); }
    if (o.tags !== undefined) {
      const tags = keys(o.tags, `${path}.tags`, ['coach', 'suggested']);
      for (const category of ['coach', 'suggested'] as const) list(tags[category], `${path}.tags.${category}`).forEach((tag, i) => {
        scorerTag(tag, `${path}.tags.${category}[${i}]`);
      });
    }
    const b = keys(
      o.builtUnder,
      `${path}.builtUnder`,
      ['rulePreset', 'rulePresetValues'],
      ['rulePresetRev', 'sessionPreset', 'sessionPresetRev', 'sessionPresetValues', 'sourcing', 'rosterSeason', 'relaySplits', 'lcmBests']
    );
    presetRef(b.rulePreset, `${path}.builtUnder.rulePreset`);
    if (b.rulePresetRev !== undefined) rev(b.rulePresetRev, `${path}.builtUnder.rulePresetRev`);
    rulePresetPayload(b.rulePresetValues, `${path}.builtUnder.rulePresetValues`);
    if (b.sessionPreset !== undefined) presetRef(b.sessionPreset, `${path}.builtUnder.sessionPreset`);
    if (b.sessionPresetRev !== undefined) rev(b.sessionPresetRev, `${path}.builtUnder.sessionPresetRev`);
    if (b.sessionPresetValues !== undefined) validateSessionPreset(b.sessionPresetValues, `${path}.builtUnder.sessionPresetValues`);
    if (b.sourcing !== undefined) builtUnderSourcing(b.sourcing, `${path}.builtUnder.sourcing`);
    if (b.rosterSeason !== undefined) builtUnderRosterSeason(b.rosterSeason, `${path}.builtUnder.rosterSeason`);
    if (b.relaySplits !== undefined) builtUnderRelaySplits(b.relaySplits, `${path}.builtUnder.relaySplits`);
    if (b.lcmBests !== undefined) builtUnderLcmBests(b.lcmBests, `${path}.builtUnder.lcmBests`);
    origin(o.origin, `${path}.origin`);
    rev(o.rev, `${path}.rev`);
    isoTime(o.createdAt, `${path}.createdAt`);
    isoTime(o.updatedAt, `${path}.updatedAt`);
  },
  swimmerHistory(raw, path) {
    const o = keys(raw, path, ['swimmerId', 'payloadVersion', 'payload', 'fetchedAt', 'sourceUrl', 'parser']);
    swimCloudId(o.swimmerId, `${path}.swimmerId`);
    int(o.payloadVersion, `${path}.payloadVersion`, 1);
    // Absent is not empty (D3 5.4): a failed fetch writes nothing, so an empty payload is never valid.
    const p = o.payload;
    if (p === null || (Array.isArray(p) && p.length === 0) || (isObj(p) && Object.keys(p).length === 0)) {
      fail(`${path}.payload`, 'an empty history payload; write nothing when the fetch failed');
    }
    isoTime(o.fetchedAt, `${path}.fetchedAt`);
    str(o.sourceUrl, `${path}.sourceUrl`);
    parserInfo(o.parser, `${path}.parser`, true);
  },
  classYearOverrides(raw, path) {
    const o = keys(raw, path, ['swimmerId', 'seasonId', 'classYear', 'origin', 'rev', 'createdAt', 'updatedAt']);
    swimCloudId(o.swimmerId, `${path}.swimmerId`);
    str(o.seasonId, `${path}.seasonId`);
    // No null: a user clears an override by deleting the record (tags work the same way).
    oneOf(o.classYear, `${path}.classYear`, CLASS_YEARS);
    origin(o.origin, `${path}.origin`);
    rev(o.rev, `${path}.rev`);
    isoTime(o.createdAt, `${path}.createdAt`);
    isoTime(o.updatedAt, `${path}.updatedAt`);
  },
  rosters(raw, path) {
    const o = keys(raw, path, ['teamId', 'seasonId', 'gender', 'memberIds', 'sourceUrl', 'fetchedAt', 'parser'], ['verifiedEmpty', 'classYears']);
    swimCloudId(o.teamId, `${path}.teamId`);
    str(o.seasonId, `${path}.seasonId`);
    gender(o.gender, `${path}.gender`);
    const members = list(o.memberIds, `${path}.memberIds`);
    members.forEach((m, i) => swimCloudId(m, `${path}.memberIds[${i}]`));
    // Absent is not empty (D3 5.4): a season never fetched has no row. R53: a fetched roster with no members is
    // stored only as verified-empty, so `memberIds: []` without the mark (a parser that found nothing) is refused.
    if (o.verifiedEmpty !== undefined) {
      if (o.verifiedEmpty !== true) fail(`${path}.verifiedEmpty`, 'expected true; leave the key out for a roster with members');
      if (members.length > 0) fail(`${path}.verifiedEmpty`, 'a roster with members is not verified-empty');
    } else if (members.length === 0) {
      fail(`${path}.memberIds`, 'an empty roster must be marked verifiedEmpty: true; write nothing when the season was not fetched');
    }
    if (o.classYears !== undefined) {
      const map = o.classYears;
      if (!isObj(map) || Object.keys(map).length === 0) return fail(`${path}.classYears`, 'expected an object with an entry; leave the key out when SwimCloud gave no class years');
      for (const [id, code] of Object.entries(map)) {
        const p = `${path}.classYears.${id}`;
        swimCloudId(id, p);
        if (!members.includes(id)) fail(p, 'not a member of this roster');
        oneOf(code, p, CLASS_YEARS);
      }
    }
    str(o.sourceUrl, `${path}.sourceUrl`);
    isoTime(o.fetchedAt, `${path}.fetchedAt`);
    parserInfo(o.parser, `${path}.parser`, false);
  },
};

/**
 * Every problem in one record, as JSON paths under `path`. An empty list means valid. The first
 * failing check ends the record, so a record yields at most one issue.
 */
export function validateRecord(store: UserStore, raw: unknown, path = '$'): ValidationIssue[] {
  // `meta` and any other name have no record check. Own-property test: 'toString' is not a store.
  if (!Object.hasOwn(RECORD_CHECKS, store)) return [{ path, message: `"${String(store)}" is not a user store` }];
  try {
    assertJsonSafe(raw, path);
    RECORD_CHECKS[store](raw, path);
    return [];
  } catch (e) {
    if (e instanceof Fail) return [{ path: e.path, message: e.message }];
    throw e;
  }
}

/** Throws `InvalidRecordError` (broker code `invalid`) when the record is not valid. */
export function assertValidRecord(store: UserStore, raw: unknown): void {
  const issues = validateRecord(store, raw);
  if (issues.length > 0) throw new InvalidRecordError(store, issues);
}

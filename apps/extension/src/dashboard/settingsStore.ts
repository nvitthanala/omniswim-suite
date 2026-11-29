/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 *
 * The dashboard's own settings (D6 section 5): theme, accent and the rival per meet. They are plain `settings` rows read and written
 * through the repo, with a retry when another surface wrote the same row between the read and the write.
 */
import { builtinLcmToScy, flyoverFromSeconds } from '@omniswim/engine';
import type { LcmToScyPreset, RivalRef, SourcingSettings } from '@omniswim/engine';
import { createStorageRepo, StaleWriteError } from '../storage';
import type { ChangeBus, SettingsMap, StorageRepo } from '../storage';
import type { IDBPDatabase } from 'idb';
import type { OmniDbSchema } from '../storage';
import { isHexColor } from '../shared/theme';
import type { ThemePreference } from '../shared/theme';
import { closeThresholdFromPercent } from '@omniswim/engine';
import type { RosterSeasonChoice } from './rosterPlan';

export async function readSetting<K extends keyof SettingsMap>(repo: StorageRepo, key: K): Promise<SettingsMap[K] | undefined> {
  const row = await repo.get('settings', key);
  return row.found ? (row.value.value as SettingsMap[K]) : undefined;
}

/** Create or update the row. `change` gets the stored value (or `undefined`) and returns the new one. Retries on a lost race. */
export async function updateSetting<K extends keyof SettingsMap>(repo: StorageRepo, key: K, change: (current: SettingsMap[K] | undefined) => SettingsMap[K]): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await repo.get('settings', key);
    const next = change(current.found ? (current.value.value as SettingsMap[K]) : undefined);
    try {
      await repo.put('settings', { key, value: next } as never, current.found ? current.value.rev : 'new');
      return;
    } catch (error) {
      if (!(error instanceof StaleWriteError) || attempt === 3) throw error;
    }
  }
}

/** Remove the row, so the default applies again. A row that is already gone is not an error. */
export async function clearSetting(repo: StorageRepo, key: keyof SettingsMap): Promise<void> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const current = await repo.get('settings', key);
    if (!current.found) return;
    try {
      await repo.delete('settings', key, current.value.rev);
      return;
    } catch (error) {
      if (!(error instanceof StaleWriteError) || attempt === 3) throw error;
    }
  }
}

export interface ThemeSettings {
  readonly preference: ThemePreference;
  /** `#rrggbb`, or absent for the theme's own accent. */
  readonly accent?: string;
}

/** Light is the default (D3 section 4). A stored accent that is not `#rrggbb` is ignored, never applied. */
export async function readThemeSettings(repo: StorageRepo): Promise<ThemeSettings> {
  const preference = (await readSetting(repo, 'theme')) ?? 'light';
  const accent = await readSetting(repo, 'accent');
  return isHexColor(accent) ? { preference, accent } : { preference };
}

export const saveTheme = (repo: StorageRepo, preference: ThemePreference): Promise<void> => updateSetting(repo, 'theme', () => preference);

/** Only `#rrggbb` is written: the colour picker's own form. Anything else throws, and nothing is stored. */
export async function saveAccent(repo: StorageRepo, hex: string): Promise<void> {
  if (!isHexColor(hex)) throw new RangeError(`The accent must be #rrggbb, not "${hex}".`);
  await updateSetting(repo, 'accent', () => hex);
}

/** Default `'off'` (R7, D7 U5): no extra SwimCloud request is made until the coach turns this on. */
export async function readFetchPosture(repo: StorageRepo): Promise<'off' | 'on-click'> {
  return (await readSetting(repo, 'fetchPosture')) ?? 'off';
}

/** Store the fetch posture. Nothing else reads it to start a request: the Rosters tab does, from a click. */
export const saveFetchPosture = (repo: StorageRepo, posture: 'off' | 'on-click'): Promise<void> => updateSetting(repo, 'fetchPosture', () => posture);

export async function saveCutCloseThreshold(repo: StorageRepo, value: number): Promise<void> {
  closeThresholdFromPercent(value);
  await updateSetting(repo, 'cutCloseThresholdPct', () => value);
}

/**
 * Delete every fetched SwimCloud row (`swimmerHistory` and `rosters`) and return how many. It goes through the repo, so the delete bumps
 * `meta.changeRev` and, with a `bus`, announces both stores to the other contexts. User stores are never touched.
 */
export async function clearFetchedSwimCloudData(db: IDBPDatabase<OmniDbSchema>, options: { readonly bus?: ChangeBus } = {}): Promise<number> {
  return createStorageRepo(db, options.bus === undefined ? {} : { bus: options.bus }).clearCache(['swimmerHistory', 'rosters']);
}

export type StorageEstimateText = { readonly available: false; readonly text: string } | { readonly available: true; readonly text: string };
export function formatStorageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return 'unavailable';
  const kb = 1024;
  const mb = kb * 1024;
  const gb = mb * 1024;
  if (bytes >= gb) return `${(bytes / gb).toFixed(1)} GB`;
  if (bytes >= mb) return `${(bytes / mb).toFixed(1)} MB`;
  return `${(bytes / kb).toFixed(1)} KB`;
}

export async function readStorageEstimate(storage: Pick<StorageManager, 'estimate'> | undefined): Promise<StorageEstimateText> {
  if (!storage?.estimate) return { available: false, text: 'Storage estimate is not available in this browser.' };
  try {
    const { usage, quota } = await storage.estimate();
    return { available: true, text: `Using ${usage === undefined ? 'unavailable' : formatStorageBytes(usage)} of ${quota === undefined ? 'unavailable' : formatStorageBytes(quota)}.` };
  } catch {
    return { available: false, text: 'Storage estimate is unavailable.' };
  }
}

export const clearAccent = (repo: StorageRepo): Promise<void> => clearSetting(repo, 'accent');

export async function readRival(repo: StorageRepo, meetKey: string): Promise<RivalRef | undefined> {
  return (await readSetting(repo, 'rivalsByMeet'))?.[meetKey];
}

/** `undefined` removes the choice for this meet, so the F1 default applies again. */
export function saveRival(repo: StorageRepo, meetKey: string, rival: RivalRef | undefined): Promise<void> {
  return updateSetting(repo, 'rivalsByMeet', (current) => {
    const { [meetKey]: _old, ...rest } = current ?? {};
    return rival === undefined ? rest : { ...rest, [meetKey]: rival };
  });
}

/** The built-in LCM to SCY preset the live model converts with (`BUILTIN_LCM_TO_SCY`, the only entry in use). */
const LIVE_LCM_TO_SCY = { id: 'lcm-scy-swimswam', version: 1 } as const;

/** A season label as the SwimCloud page prints it: `2025-2026`. The storage validator checks the same shape. */
const SEASON_LABEL = /^\d{4}-\d{4}$/;

/**
 * The roster season the coach chose for this meet (F1.1a). No stored entry means 'Simulator (current)'.
 * The choice is per meet (user question U15), so a choice for one meet never reaches another.
 */
export async function readRosterSeason(repo: StorageRepo, meetKey: string): Promise<RosterSeasonChoice> {
  const map = await readSetting(repo, 'rosterSeasonsByMeet');
  if (map === undefined || !Object.hasOwn(map, meetKey)) return { kind: 'simulator-current' };
  return { kind: 'season', label: map[meetKey] as string };
}

/** Store the choice. 'Simulator (current)' removes the meet's entry, so the default applies again. A label that is not `YYYY-YYYY` throws and nothing is stored. */
export async function saveRosterSeason(repo: StorageRepo, meetKey: string, choice: RosterSeasonChoice): Promise<void> {
  if (choice.kind === 'season' && !SEASON_LABEL.test(choice.label)) throw new RangeError(`The roster season must look like 2025-2026, not "${choice.label}".`);
  await updateSetting(repo, 'rosterSeasonsByMeet', (current) => {
    const { [meetKey]: _old, ...rest } = current ?? {};
    return choice.kind === 'simulator-current' ? rest : { ...rest, [meetKey]: choice.label };
  });
}

/**
 * The sourcing settings of one meet, read fresh from storage (F1.3b, D7 decision S). The flyover is one global row (R102). No row means
 * `{state:'unset'}`, never 0 seconds. No include-converted row means off. `includeConvertedSwims` and `lcmToScy` come from one read of that toggle: on gives the built-in
 * LCM to SCY preset (the module constant, the same object every call); off gives `null`.
 * Every call returns a new object. The live loader calls this once per load and passes the result down, so nothing reads the rows a second time.
 * A stored flyover that the engine cannot read throws; the storage validator refuses to write one.
 */
export async function readLiveSourcing(repo: StorageRepo, meetKey: string): Promise<SourcingSettings> {
  const sec = await readSetting(repo, 'flyoverAllowanceSec');
  // One read of the toggle feeds both fields, so they cannot disagree. On: the built-in module constant itself (the same object every call).
  const includeConverted = await readIncludeConverted(repo, meetKey);
  return { includeConvertedSwims: includeConverted, lcmToScy: includeConverted ? liveLcmToScy() : null, flyover: flyoverFromSeconds(sec) };
}

/** The one built-in LCM to SCY preset in use. A missing built-in throws: the live loader reports it, and nothing falls back to no conversion. */
function liveLcmToScy(): LcmToScyPreset {
  const preset = builtinLcmToScy(LIVE_LCM_TO_SCY.id, LIVE_LCM_TO_SCY.version);
  if (preset === undefined) throw new Error(`The built-in LCM to SCY preset ${LIVE_LCM_TO_SCY.id} v${LIVE_LCM_TO_SCY.version} is missing.`);
  return preset;
}

/**
 * Store the global flyover allowance in seconds. `undefined` clears the row, so the flyover is unset again. A number the engine rejects
 * (negative, not finite, more than two decimals) throws and nothing is stored.
 */
export async function saveFlyover(repo: StorageRepo, sec: number | undefined): Promise<void> {
  if (sec === undefined) return clearSetting(repo, 'flyoverAllowanceSec');
  flyoverFromSeconds(sec);
  await updateSetting(repo, 'flyoverAllowanceSec', () => sec);
}

/** The split window length in seasons for this meet. No entry means 2 (D7 section 5). */
export async function readSplitWindowSeasons(repo: StorageRepo, meetKey: string): Promise<1 | 2 | 3> {
  const map = await readSetting(repo, 'splitWindowSeasonsByMeet');
  return map !== undefined && Object.hasOwn(map, meetKey) ? (map[meetKey] as 1 | 2 | 3) : 2;
}

/** Store the length for this meet. Anything but 1, 2 or 3 throws and nothing is stored. */
export async function saveSplitWindowSeasons(repo: StorageRepo, meetKey: string, seasons: 1 | 2 | 3): Promise<void> {
  if (seasons !== 1 && seasons !== 2 && seasons !== 3) throw new RangeError(`The split window is 1, 2 or 3 seasons, not ${String(seasons)}.`);
  await updateSetting(repo, 'splitWindowSeasonsByMeet', (current) => ({ ...(current ?? {}), [meetKey]: seasons }));
}

/** Whether converted swims count for this meet. No entry means off (user question U6). No control sets it yet. */
export async function readIncludeConverted(repo: StorageRepo, meetKey: string): Promise<boolean> {
  const map = await readSetting(repo, 'includeConvertedSwimsByMeet');
  return map !== undefined && Object.hasOwn(map, meetKey) ? (map[meetKey] as boolean) : false;
}

export async function saveIncludeConverted(repo: StorageRepo, meetKey: string, include: boolean): Promise<void> {
  if (typeof include !== 'boolean') throw new RangeError(`Include converted swims is true or false, not ${String(include)}.`);
  await updateSetting(repo, 'includeConvertedSwimsByMeet', (current) => ({ ...(current ?? {}), [meetKey]: include }));
}

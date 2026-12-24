import { isDeepStrictEqual } from "node:util";
import type { AddonRecord } from "./types.js";

export interface AddonChanges { added: string[]; removed: string[]; changed: string[]; reordered: boolean }

/** As the state file would hold it, with every way of writing "nothing" made the same. */
const plain = (value: unknown): unknown =>
  value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0)
    ? undefined
    : JSON.parse(JSON.stringify(value));

const differs = (left: unknown, right: unknown) => !isDeepStrictEqual(plain(left), plain(right));

/** Names of the settings whose value differs, never the values: some of them are secrets. */
export function changedSettings(before: Record<string, unknown>, after: Record<string, unknown>): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((key) => differs(before[key], after[key]));
}

const setup = ({ role, enabled, globalSearch, showOnHome, homeCatalogs, downloadSettings }: AddonRecord) =>
  ({ role, enabled, globalSearch, showOnHome: showOnHome !== false, homeCatalogs, downloadSettings });

/** Compares by key: an import keeps the key of an addon the server already has. */
export function changedAddons(before: readonly AddonRecord[], after: readonly AddonRecord[]): AddonChanges {
  const held = new Map(before.map((addon) => [addon.key, addon]));
  const kept = new Set(after.map(({ key }) => key));
  const names = (addons: readonly AddonRecord[]) => addons.map(({ manifest }) => manifest.name);
  const both = after.filter(({ key }) => held.has(key));
  return {
    added: names(after.filter(({ key }) => !held.has(key))),
    removed: names(before.filter(({ key }) => !kept.has(key))),
    changed: names(both.filter((addon) => differs(setup(held.get(addon.key)!), setup(addon)))),
    reordered: !isDeepStrictEqual(before.filter(({ key }) => kept.has(key)).map(({ key }) => key), both.map(({ key }) => key)),
  };
}

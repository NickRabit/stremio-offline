import { SOURCE_PROFILE_IDS } from "./source-profiles.js";
import type { StoredSourceProfile } from "./store.js";

export const STREAM_SORTS = new Set(["size-desc", "size-asc", "addon"]);

const ruleIds = (profiles: readonly StoredSourceProfile[]): Set<string> =>
  new Set(profiles.filter((profile) => profile.template === "rules").map((profile) => profile.id));

export function fallbackRulesProfileId(
  profiles: readonly StoredSourceProfile[],
): string | undefined {
  return profiles.find((profile) =>
    profile.template === "rules" && profile.id === SOURCE_PROFILE_IDS.balanced)?.id
    ?? profiles.find((profile) => profile.template === "rules")?.id;
}

export function normalizeStreamSort(
  value: string,
  profiles: readonly StoredSourceProfile[],
  defaultRulesProfileId?: string,
): string {
  if (STREAM_SORTS.has(value)) return value;
  const ids = ruleIds(profiles);
  const requested = value.startsWith("rule:") ? value.slice("rule:".length) : "";
  if (requested && ids.has(requested)) return value;
  const fallback = defaultRulesProfileId && ids.has(defaultRulesProfileId)
    ? defaultRulesProfileId
    : fallbackRulesProfileId(profiles);
  if (!fallback) return "size-desc";
  return `rule:${fallback}`;
}

/** The away order as stored: a fixed order or an existing rule; undefined for
 *  anything else ("recommended", an unknown or deleted rule, ""), which means
 *  "same as at home". Never falls back to another profile. */
export function normalizeStreamSortAway(
  value: unknown,
  profiles: readonly StoredSourceProfile[],
): string | undefined {
  if (typeof value !== "string") return undefined;
  if (STREAM_SORTS.has(value)) return value;
  if (!value.startsWith("rule:")) return undefined;
  const requested = value.slice("rule:".length);
  return requested && ruleIds(profiles).has(requested) ? value : undefined;
}

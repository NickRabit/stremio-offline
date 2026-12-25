import { titleStatusKey } from "./title-status.js";

export interface StoredTitleRating {
  value: number;
  updatedAt: string;
  ids: string[];
}

type Ratings = Record<string, unknown>;
type Kind = "movie" | "series";

export const TITLE_RATING_LIMIT = 10_000;

export const isTitleRating = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 10;

const relatedKeys = (all: Ratings, type: Kind, ids: readonly string[]): string[] => Object.entries(all)
  .filter(([key, entry]) => key.startsWith(`${type}:`)
    && (ids.some((id) => key === titleStatusKey(type, id)) || (entry as StoredTitleRating).ids?.some((id) => ids.includes(id))))
  .map(([key]) => key);

/** What the account gave a title known by any of the ids; the newest when two entries hold it. */
export function ratingOf(all: Ratings | undefined, type: Kind, ids: readonly string[]): number | undefined {
  const held = relatedKeys(all ?? {}, type, ids).map((key) => all![key] as StoredTitleRating).filter(({ value }) => isTitleRating(value));
  return held.sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)))[0]?.value;
}

/** The ratings without the items a server no longer has. A rating of nothing else goes too. */
export function withoutRatedItems(all: Ratings, gone: ReadonlySet<string>): Ratings {
  return Object.fromEntries(Object.entries(all).flatMap(([key, entry]) => {
    const { ids } = entry as StoredTitleRating;
    const kept = ids?.filter((id) => !gone.has(id));
    if (!kept || kept.length === ids.length) return [[key, entry]];
    return kept.length ? [[titleStatusKey(key.startsWith("movie:") ? "movie" : "series", kept[0]!), { ...entry as StoredTitleRating, ids: kept }]] : [];
  }));
}

/** The ratings with the items of a server under the ids they have there now. */
export function withMovedItems(all: Ratings, moved: ReadonlyMap<string, string>): Ratings {
  const next: Ratings = {};
  for (const [key, entry] of Object.entries(all)) {
    const { ids } = entry as StoredTitleRating;
    const changed = ids?.some((id) => moved.has(id));
    const after = changed ? [...new Set(ids.map((id) => moved.get(id) ?? id))] : ids;
    const to = changed ? titleStatusKey(key.startsWith("movie:") ? "movie" : "series", after[0]!) : key;
    const value = changed ? { ...entry as StoredTitleRating, ids: after } : entry;
    const other = next[to] as StoredTitleRating | undefined;
    if (!other || String((value as StoredTitleRating).updatedAt) > String(other.updatedAt)) next[to] = value;
  }
  return next;
}

/** The ratings with this title's own changed, or taken away by `null`. `undefined` means there is
 *  no room for another title. */
export function withRating(all: Ratings | undefined, type: Kind, ids: readonly string[], value: number | null): Ratings | undefined {
  const next = { ...all };
  const related = relatedKeys(next, type, ids);
  if (value !== null && !related.length && Object.keys(next).length >= TITLE_RATING_LIMIT) return undefined;
  for (const key of related) delete next[key];
  if (value !== null) next[titleStatusKey(type, ids[0]!)] = { value, updatedAt: new Date().toISOString(), ids: [...ids] } satisfies StoredTitleRating;
  return next;
}

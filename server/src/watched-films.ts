import type { UserData } from "./users.js";
import { isMediaServerKind } from "./media-server-types.js";
import { parseWatchedItemKey, watchedItemsOf } from "./watch-history.js";

/** A film id a watched record may name: IMDb `tt…`, or `tmdb:N` for a film matched straight to TMDB. */
export const WATCHED_FILM_ID = /^(?:tt\d+|tmdb:[1-9]\d*)$/;

/** The catalogue films this viewer has watched: finished here (`watchedTitles`) or marked
 *  watched on a media-server copy (`remoteMedia`). Every place that asks "has this film
 *  been seen?" reads this one answer, so a detail never says Watched while Home recommends it. */
export function watchedFilmIds(data: Pick<UserData, "watchedTitles" | "remoteMedia" | "watched">): Set<string> {
  const watched = new Set<string>();
  for (const key of Object.keys(data.watchedTitles ?? {})) {
    const id = /^movie:(.+)$/.exec(key)?.[1];
    if (id && WATCHED_FILM_ID.test(id)) watched.add(id);
  }
  for (const value of Object.values(data.remoteMedia ?? {})) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as { provider?: unknown; title?: unknown; watched?: unknown };
    if ((record.provider !== undefined && !isMediaServerKind(record.provider)) || record.watched !== true
      || !record.title || typeof record.title !== "object" || Array.isArray(record.title)) continue;
    const title = record.title as { type?: unknown; id?: unknown };
    if (title.type === "movie" && typeof title.id === "string" && WATCHED_FILM_ID.test(title.id)) watched.add(title.id);
  }
  for (const [key, value] of Object.entries(watchedItemsOf(data))) {
    const target = parseWatchedItemKey(key);
    if (target.kind !== "movie") continue;
    if (value.played === 1 && WATCHED_FILM_ID.test(target.titleId)) watched.add(target.titleId);
  }
  for (const [key, value] of Object.entries(watchedItemsOf(data))) {
    const target = parseWatchedItemKey(key);
    if (target.kind === "movie" && value.played === 0) watched.delete(target.titleId);
  }
  return watched;
}

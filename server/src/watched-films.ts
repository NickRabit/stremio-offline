import type { UserData } from "./users.js";

/** The catalogue films this viewer has watched: finished here (`watchedTitles`) or marked
 *  watched on a Jellyfin or Emby copy (`remoteMedia`). Every place that asks "has this film
 *  been seen?" reads this one answer, so a detail never says Watched while Home recommends it. */
export function watchedFilmIds(data: Pick<UserData, "watchedTitles" | "remoteMedia">): Set<string> {
  const watched = new Set<string>();
  for (const key of Object.keys(data.watchedTitles ?? {})) {
    const id = /^movie:(tt\d+)$/.exec(key)?.[1];
    if (id) watched.add(id);
  }
  for (const value of Object.values(data.remoteMedia ?? {})) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as { title?: unknown; watched?: unknown };
    if (record.watched !== true || !record.title || typeof record.title !== "object" || Array.isArray(record.title)) continue;
    const title = record.title as { type?: unknown; id?: unknown };
    if (title.type === "movie" && typeof title.id === "string" && /^tt\d+$/.test(title.id)) watched.add(title.id);
  }
  return watched;
}

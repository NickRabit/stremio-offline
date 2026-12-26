import { compareEpisodes, markerCovers } from "./local-series.js";
import { movedBack } from "./progress-series.js";
import type { WatchedMarker } from "./store.js";
import { withoutStatusesBefore, type StoredTitleStatus } from "./title-status.js";
import { queueTrackerRemoval, queueTrackerSend } from "./trackers/outbox.js";
import type { TrackerProvider } from "./trackers/types.js";
import type { UserData } from "./users.js";
import { isEpisodeWatched, isFilmWatched, markItem, parseWatchedItemKey, watchedFloorsOf, watchedItemsOf } from "./watch-history.js";
import { WATCHED_FILM_ID } from "./watched-films.js";

export type MarkedItem = { kind: "movie" } | { kind: "episode"; season: number; episode: number };

/** Marks one film or episode by hand, with what follows from it: an older status gives way, the
 *  trackers are told, and a film joins or leaves the finished ones. `ids` is the canonical id and
 *  then its aliases. Answers how many tracker entries were queued. */
export function markByHand(
  data: UserData,
  ids: readonly string[],
  item: MarkedItem,
  watched: boolean,
  now: Date,
  trackers: readonly TrackerProvider[],
): number {
  const { season, episode } = item.kind === "movie" ? { season: 0, episode: 0 } : item;
  const canonical = ids[0]!;
  const wasWatched = !watched && trackers.length > 0
    && (item.kind === "movie" ? isFilmWatched(data, ids) : isEpisodeWatched(data, ids, season, episode));
  const changed = markItem(data, item.kind, ids, season, episode, watched, now);
  const told = { kind: item.kind, titleId: canonical, aliases: ids.slice(1), season, episode };
  let queued = 0;
  if (changed && watched) {
    const statuses = withoutStatusesBefore((data.titleStatus ?? {}) as Record<string, StoredTitleStatus>, item.kind === "movie" ? "movie" : "series", [...ids], now);
    if (statuses) data.titleStatus = statuses;
    queued = queueTrackerSend(data, trackers, told, "released", now);
  } else if (wasWatched) queued = queueTrackerRemoval(data, trackers, told, now);
  if (item.kind === "movie") {
    const titles = { ...(data.watchedTitles ?? {}) } as Record<string, { finishedAt: string }>;
    if (!watched) for (const id of ids) delete titles[`movie:${id}`];
    else if (WATCHED_FILM_ID.test(canonical) && !ids.some((id) => Object.prototype.hasOwnProperty.call(titles, `movie:${id}`))) {
      titles[`movie:${canonical}`] = { finishedAt: now.toISOString() };
    }
    data.watchedTitles = titles;
  }
  return queued;
}

/** The last regular episode before the given one that the history holds as seen. */
const lastSeenBefore = (data: UserData, ids: readonly string[], season: number, episode: number): { season: number; episode: number } | undefined => {
  let last: { season: number; episode: number } | undefined;
  const offer = (one: { season: number; episode: number }) => {
    if (one.season > 0 && compareEpisodes(one, { season, episode }) < 0 && (!last || compareEpisodes(one, last) > 0)) last = { season: one.season, episode: one.episode };
  };
  for (const [key, item] of Object.entries(watchedItemsOf(data))) {
    if (item?.played !== 1 || !ids.some((id) => key.includes(JSON.stringify(id)))) continue;
    const target = parseWatchedItemKey(key);
    if (target.kind === "episode" && ids.includes(target.titleId)) offer(target);
  }
  const floors = watchedFloorsOf(data);
  for (const id of ids) if (floors[id]) offer(floors[id]);
  return last;
};

/** Where the show stands moves back before an episode whose mark was taken off, for a caller that
 *  has no list of the show's episodes: before the first one of a season it is the last one seen. */
export function stepBackBefore(data: UserData, ids: readonly string[], season: number, episode: number): void {
  const markers = { ...(data.watchedSeries ?? {}) } as Record<string, WatchedMarker>;
  const id = ids.find((candidate) => Object.prototype.hasOwnProperty.call(markers, candidate));
  const marker = id === undefined ? undefined : markers[id];
  if (id === undefined || !marker || !markerCovers(marker, { season, episode })) return;
  const last = episode > 1 ? { season, episode: episode - 1 } : lastSeenBefore(data, ids, season, episode);
  if (last) markers[id] = movedBack(marker, last.season, last.episode);
  else delete markers[id];
  data.watchedSeries = markers;
}

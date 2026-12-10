import type { UserData } from "./users.js";
import { isMediaServerKind } from "./media-server-types.js";
import { compareEpisodes } from "./local-series.js";

export type WatchedKind = "movie" | "episode";
export type WatchedOrigin = "play" | "manual" | "migration" | `import:${string}`;

export interface WatchedItem {
  played: 0 | 1;
  plays: number;
  lastPlayed?: string;
  origin: WatchedOrigin;
  updatedAt: string;
}

export interface WatchedFloor {
  season: number;
  episode: number;
  at: string;
}

export interface WatchedTarget {
  kind: WatchedKind;
  titleId: string;
  season: number;
  episode: number;
}

export interface FilmWatchState {
  watched: boolean;
  plays: number;
  lastPlayed?: string;
  source?: "row" | "remote";
}

export interface EpisodeWatchState {
  season: number;
  episode: number;
  watched: boolean;
  plays: number;
  lastPlayed?: string;
  source: "row" | "remote";
}

export const PLAY_GAP_MS = 3 * 60 * 60 * 1000;

export const watchedItemKey = (kind: WatchedKind, titleId: string, season: number, episode: number) =>
  JSON.stringify([kind, titleId, season, episode]);

export function parseWatchedItemKey(key: string): WatchedTarget {
  const value: unknown = JSON.parse(key);
  if (!Array.isArray(value) || value.length !== 4
    || (value[0] !== "movie" && value[0] !== "episode")
    || typeof value[1] !== "string"
    || !Number.isInteger(value[2]) || !Number.isInteger(value[3])) {
    throw new Error("A watched item key is malformed.");
  }
  return { kind: value[0], titleId: value[1], season: value[2], episode: value[3] };
}

export function watchedItemsOf(data: Pick<UserData, "watched">): Record<string, WatchedItem> {
  return (data.watched ?? {}) as Record<string, WatchedItem>;
}

export function watchedFloorsOf(data: Pick<UserData, "watchedFloors">): Record<string, WatchedFloor> {
  return (data.watchedFloors ?? {}) as Record<string, WatchedFloor>;
}

export function recordFinishedPlay(data: UserData, target: WatchedTarget, now: Date): boolean {
  const watched = watchedItemsOf(data);
  const key = watchedItemKey(target.kind, target.titleId, target.season, target.episode);
  const previous = watched[key];
  if (previous?.played === 1 && typeof previous.lastPlayed === "string") {
    const playedAt = Date.parse(previous.lastPlayed);
    if (Number.isFinite(playedAt) && now.getTime() - playedAt < PLAY_GAP_MS) return false;
  }
  const at = now.toISOString();
  data.watched = {
    ...watched,
    [key]: {
      played: 1,
      plays: (typeof previous?.plays === "number" ? previous.plays : 0) + 1,
      lastPlayed: at,
      origin: "play",
      updatedAt: at,
    },
  };
  return true;
}

const remoteWatched = (
  data: UserData,
  ids: readonly string[],
  type: "movie" | "series",
  episode?: { season: number; episode: number },
): boolean => {
  for (const value of Object.values(data.remoteMedia ?? {})) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as { provider?: unknown; title?: unknown; series?: unknown; watched?: unknown };
    if ((record.provider !== undefined && !isMediaServerKind(record.provider)) || record.watched !== true
      || !record.title || typeof record.title !== "object" || Array.isArray(record.title)) continue;
    const title = record.title as { type?: unknown; id?: unknown };
    if (title.type !== type || typeof title.id !== "string" || !ids.includes(title.id)) continue;
    if (!episode) return true;
    if (!record.series || typeof record.series !== "object" || Array.isArray(record.series)) continue;
    const series = record.series as { season?: unknown; episode?: unknown };
    if (series.season === episode.season && series.episode === episode.episode) return true;
  }
  return false;
};

export function filmWatchState(data: UserData, ids: readonly string[]): FilmWatchState {
  for (const id of ids) {
    const item = watchedItemsOf(data)[watchedItemKey("movie", id, 0, 0)];
    if (item && (item.played === 0 || item.played === 1)) {
      return {
        watched: item.played === 1,
        plays: typeof item.plays === "number" ? item.plays : 0,
        ...(typeof item.lastPlayed === "string" ? { lastPlayed: item.lastPlayed } : {}),
        source: "row",
      };
    }
  }
  if (remoteWatched(data, ids, "movie")) {
    return { watched: true, plays: 0, source: "remote" };
  }
  return { watched: false, plays: 0 };
}

export function seriesWatchState(
  data: UserData,
  ids: readonly string[],
): { floor?: { season: number; episode: number }; episodes: EpisodeWatchState[] } {
  const floors = watchedFloorsOf(data);
  const floorId = ids.find((id) => Object.prototype.hasOwnProperty.call(floors, id));
  const floor = floorId ? floors[floorId] : undefined;

  const explicit = new Map<string, { rank: number; item: WatchedItem; season: number; episode: number }>();
  for (const [key, item] of Object.entries(watchedItemsOf(data))) {
    const target = parseWatchedItemKey(key);
    const rank = ids.indexOf(target.titleId);
    if (target.kind !== "episode" || rank < 0 || (item.played !== 0 && item.played !== 1)) continue;
    const episodeKey = `${target.season}:${target.episode}`;
    const existing = explicit.get(episodeKey);
    if (!existing || rank < existing.rank) {
      explicit.set(episodeKey, { rank, item, season: target.season, episode: target.episode });
    }
  }

  const remote = new Map<string, { season: number; episode: number }>();
  for (const value of Object.values(data.remoteMedia ?? {})) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const record = value as { provider?: unknown; title?: unknown; series?: unknown; watched?: unknown };
    if ((record.provider !== undefined && !isMediaServerKind(record.provider)) || record.watched !== true
      || !record.title || typeof record.title !== "object" || Array.isArray(record.title)) continue;
    const title = record.title as { type?: unknown; id?: unknown };
    if (title.type !== "series" || typeof title.id !== "string" || !ids.includes(title.id)
      || !record.series || typeof record.series !== "object" || Array.isArray(record.series)) continue;
    const series = record.series as { season?: unknown; episode?: unknown };
    if (!Number.isInteger(series.season) || !Number.isInteger(series.episode)) continue;
    const season = series.season as number;
    const episode = series.episode as number;
    remote.set(`${season}:${episode}`, { season, episode });
  }

  const episodes: EpisodeWatchState[] = [];
  for (const { item, season, episode } of explicit.values()) {
    episodes.push({
      season,
      episode,
      watched: item.played === 1,
      plays: typeof item.plays === "number" ? item.plays : 0,
      ...(typeof item.lastPlayed === "string" ? { lastPlayed: item.lastPlayed } : {}),
      source: "row",
    });
  }
  for (const [key, episode] of remote) {
    if (explicit.has(key)) continue;
    episodes.push({ ...episode, watched: true, plays: 0, source: "remote" });
  }
  episodes.sort(compareEpisodes);

  return {
    ...(floor && Number.isInteger(floor.season) && Number.isInteger(floor.episode)
      ? { floor: { season: floor.season, episode: floor.episode } }
      : {}),
    episodes,
  };
}

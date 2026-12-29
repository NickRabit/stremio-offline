import { log } from "./logger.js";
import type { TmdbSeasonStill } from "./tmdb.js";
import type { MetaItem } from "./types.js";

/** Cinemeta names a picture here for every episode, drawn or not. */
const METAHUB_STILL = /^https:\/\/episodes\.metahub\.space\/(tt\d+)\/(\d{1,3})\/(\d{1,5})\//;
const DAY_MS = 24 * 60 * 60_000;
const TOLERANCE_MS = 2 * DAY_MS;

type Listed = NonNullable<MetaItem["videos"]>;

const dayOf = (value: unknown): number | undefined => {
  const at = typeof value === "string" ? Date.parse(`${value.slice(0, 10)}T00:00:00.000Z`) : NaN;
  return Number.isFinite(at) ? at : undefined;
};
const near = (left: number, right: number) => Math.abs(left - right) <= TOLERANCE_MS;

/**
 * TMDB's picture of one episode, or nothing where it may be another one's: the two databases
 * divide some shows into seasons differently. It counts when both list the same season, or when
 * the number and the air date agree and no other episode aired around that day.
 */
export function matchEpisodeStill(videos: Listed, season: number, episode: number, rows: readonly TmdbSeasonStill[]): string | undefined {
  const row = rows.find((candidate) => candidate.episode === episode);
  if (!row?.still) return undefined;
  const listed = videos.filter((video) => video.season === season && typeof video.episode === "number");
  const numbers = new Set(listed.map((video) => video.episode));
  const sameSeason = numbers.size === listed.length && numbers.size === rows.length && rows.every((candidate) => numbers.has(candidate.episode))
    && listed.every((video) => {
      const here = dayOf(video.released), there = dayOf(rows.find((candidate) => candidate.episode === video.episode)?.airDate);
      return here === undefined || there === undefined || near(here, there);
    });
  if (sameSeason) return row.still;
  const aired = dayOf(listed.find((video) => video.episode === episode)?.released), told = dayOf(row.airDate);
  if (aired === undefined || told === undefined || !near(aired, told)) return undefined;
  const others = rows.some((candidate) => {
    const day = dayOf(candidate.airDate);
    return candidate.episode !== episode && day !== undefined && near(day, aired);
  });
  return others ? undefined : row.still;
}

export interface EpisodeStillDeps {
  /** TMDB's pictures of a season; undefined when no key is set. */
  season(id: string, season: number): Promise<TmdbSeasonStill[]> | undefined;
  videos(id: string): Promise<Listed | undefined>;
}

/** Another address for an episode picture its host does not have. A page asks for a whole season
 *  of them at once, so one lookup serves them all. */
export function createEpisodeStills(deps: EpisodeStillDeps): (url: string) => Promise<string | undefined> {
  const running = new Map<string, Promise<[TmdbSeasonStill[], Listed]>>();
  return async (url) => {
    const [, id, season, episode] = METAHUB_STILL.exec(url) ?? [];
    if (!id) return undefined;
    const key = `${id}:${season}`;
    let lookup = running.get(key);
    if (!lookup) {
      const rows = deps.season(id, Number(season));
      if (!rows) return undefined;
      lookup = Promise.all([rows, deps.videos(id).then((videos) => videos ?? [])]).finally(() => running.delete(key));
      running.set(key, lookup);
    }
    try {
      const [rows, videos] = await lookup;
      // The address counts episodes the way Cinemeta does; a list from an addon that counts
      // them another way says nothing about it.
      const same = videos.some((video) => {
        const named = METAHUB_STILL.exec(typeof video.thumbnail === "string" ? video.thumbnail : "");
        return named?.[1] === id && named[2] === season && named[3] === episode
          && video.season === Number(season) && video.episode === Number(episode);
      });
      if (!same) return undefined;
      return matchEpisodeStill(videos, Number(season), Number(episode), rows);
    } catch (error) {
      log("DEBUG", "Another picture of the episode was not found", { reason: String(error).slice(0, 120) });
      return undefined;
    }
  };
}

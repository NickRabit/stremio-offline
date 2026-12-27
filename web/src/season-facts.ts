import { useMemo } from "react";
import { matchSeasonRatings, matchSeasonTexts, useSeasonRatings, type EpisodeRating, type EpisodeText, type RatingCandidate } from "./episode-ratings";
import type { BrowseMeta, TitleExtras, Video } from "./types";

/** What the catalogue knows about a series' episodes, handed by a detail to its episode list. */
export interface CatalogueEpisodes {
  id: string;
  videos: Video[];
  bulk?: { onSeason: (season: number) => void; onSeries: () => void };
  /** Whether the seasons' ratings and translated texts may be asked for. */
  facts: boolean;
  /** The chosen episode's season, already read for its card: the list shows the same answer. */
  chosen?: { season: number | null; facts: SeasonFacts };
  seasonPosters?: ReadonlyMap<number, string>;
}

/** The posters of a series' seasons, by season number. */
export function useSeasonPosters(extras: TitleExtras | null): ReadonlyMap<number, string> {
  const seasons = extras?.seasons;
  return useMemo(() => new Map((seasons ?? []).flatMap((season) =>
    season.poster ? [[season.season, season.poster] as const] : [])), [seasons]);
}

/** Whether a library row is the show with this id: a file may be bound apart from its folder. */
export const isOfTitle = (row: BrowseMeta, id: string): boolean =>
  row.titleId ? row.titleId === id : row.match === undefined || row.match === "matched";

export interface SeasonFacts {
  ratings: Map<string, EpisodeRating> | undefined;
  texts: Map<string, EpisodeText> | undefined;
  /** TMDB's id of each rated episode by its number, for a library that knows its episodes by id. */
  tmdbIds?: ReadonlyMap<number, number>;
}

export const videoKey = (video: Video, index: number): string => String(video.id ?? index);

/** One season's ratings and translated texts by `videoKey`. They are matched against the whole
 *  catalogue season: a library that holds only part of it would match nothing on its own. */
export function useSeasonFacts(id: string | undefined, videos: Video[], season: number | null, enabled: boolean): SeasonFacts {
  const answer = useSeasonRatings(id, season, enabled);
  return useMemo(() => {
    if (!answer) return { ratings: undefined, texts: undefined };
    const candidates = videos.flatMap((video, index): RatingCandidate[] => video.season !== season || typeof video.episode !== "number" ? [] : [{
      key: videoKey(video, index),
      episode: video.episode,
      ...(video.released ? { released: String(video.released) } : {}),
    }]);
    return {
      ratings: matchSeasonRatings(candidates, answer), texts: matchSeasonTexts(candidates, answer),
      tmdbIds: new Map(answer.episodes.map((row) => [row.episode, row.tmdbEpisodeId])),
    };
  }, [answer, videos, season]);
}

export interface EpisodeFacts {
  title?: string;
  still?: string;
  overview?: string;
  rating?: EpisodeRating;
}

const indexes = new WeakMap<Video[], Map<string, number>>();
/** Where each numbered episode stands in the catalogue's list; the first of a repeated one. */
function episodeIndex(videos: Video[]): Map<string, number> {
  let index = indexes.get(videos);
  if (!index) {
    index = new Map();
    for (const [position, video] of videos.entries()) {
      const key = `${video.season}:${video.episode}`;
      if (!index.has(key)) index.set(key, position);
    }
    indexes.set(videos, index);
  }
  return index;
}

/** One numbered episode as the catalogue tells it; empty for one it does not list. */
export function episodeFacts(videos: Video[], facts: SeasonFacts, season: number | null | undefined, episode: number | null | undefined): EpisodeFacts {
  if (season == null || episode == null) return {};
  const index = episodeIndex(videos).get(`${season}:${episode}`);
  const video = index === undefined ? undefined : videos[index];
  if (index === undefined || !video) return {};
  const text = facts.texts?.get(videoKey(video, index));
  const rating = facts.ratings?.get(videoKey(video, index));
  const title = text?.title || video.title || video.name;
  // Some addons fill the synopsis with the episode's name.
  const listed = video.overview?.trim() === (video.title || video.name)?.trim() ? undefined : video.overview;
  const overview = text?.overview || listed;
  return {
    ...(title ? { title } : {}),
    ...(video.thumbnail ? { still: video.thumbnail } : {}),
    ...(overview ? { overview } : {}),
    ...(rating ? { rating } : {}),
  };
}

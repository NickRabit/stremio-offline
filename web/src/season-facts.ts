import { useMemo } from "react";
import { matchSeasonRatings, matchSeasonTexts, useSeasonRatings, type EpisodeRating, type EpisodeText, type RatingCandidate } from "./episode-ratings";
import type { Video } from "./types";

/** What the catalogue knows about a series' episodes, handed by a detail to its episode list. */
export interface CatalogueEpisodes {
  id: string;
  videos: Video[];
  /** Whether the seasons' ratings and translated texts may be asked for. */
  facts: boolean;
}

export interface SeasonFacts {
  ratings: Map<string, EpisodeRating> | undefined;
  texts: Map<string, EpisodeText> | undefined;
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
    return { ratings: matchSeasonRatings(candidates, answer), texts: matchSeasonTexts(candidates, answer) };
  }, [answer, videos, season]);
}

export interface EpisodeFacts {
  title?: string;
  still?: string;
  overview?: string;
  rating?: EpisodeRating;
}

/** One numbered episode as the catalogue tells it; empty for one it does not list. */
export function episodeFacts(videos: Video[], facts: SeasonFacts, season: number | null | undefined, episode: number | null | undefined): EpisodeFacts {
  if (season == null || episode == null) return {};
  const index = videos.findIndex((video) => video.season === season && video.episode === episode);
  const video = videos[index];
  if (!video) return {};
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

import type { ComponentProps, JSX } from "react";
import { EpisodePicker, episodePickerSeason, type PickerEpisode } from "./EpisodePicker";
import type { EpisodeRating } from "./episode-ratings";
import { episodeName } from "./LocalSeriesDetail";
import { episodeFacts, isOfTitle, useSeasonFacts, type CatalogueEpisodes, type EpisodeFacts } from "./season-facts";
import type { BrowseFile, Video } from "./types";

const NO_VIDEOS: Video[] = [];

/** What a library detail says about one of its episodes: the catalogue's word first, as in the
 *  catalogue's own detail, and what the file itself carries where the catalogue has none. */
export function localEpisode(file: BrowseFile, known: EpisodeFacts, visible: boolean): Pick<PickerEpisode, "title" | "still" | "spareStill" | "overview"> & { title: string; rating?: EpisodeRating } {
  const title = known.title || episodeName(file);
  const names = [title.trim(), file.catalogName?.trim()];
  const overview = [known.overview, file.description].find((text) => text && !names.includes(text.trim()));
  const still = known.still ?? file.wide;
  return {
    title,
    ...(visible && still ? { still } : {}),
    ...(visible && known.still && file.wide ? { spareStill: file.wide } : {}),
    ...(visible && overview ? { overview } : {}),
    ...(visible && known.rating ? { rating: known.rating } : {}),
  };
}

/** The episode list of a show in the viewer's own library. */
export function LocalEpisodePicker({ files, catalogue, selectedPath, season, isWatched, hideSpoilers, onKeep, ...rest }: {
  files: BrowseFile[];
  catalogue: CatalogueEpisodes | null;
  selectedPath: string;
  isWatched: (file: BrowseFile) => boolean;
  hideSpoilers: boolean;
  /** Saves files of the show in the phone app, where the catalogue cannot say what the show has. */
  onKeep?: (paths: string[]) => void;
} & Pick<ComponentProps<typeof EpisodePicker>, "season" | "onSeason" | "onPick" | "watchedMenu">): JSX.Element {
  const rows: PickerEpisode[] = files.map((file) => ({
    key: file.path,
    ...(file.season != null ? { season: file.season } : {}),
    ...(file.episode != null ? { episode: file.episode } : {}),
  }));
  const videos = catalogue?.videos ?? NO_VIDEOS;
  const shown = episodePickerSeason(rows, selectedPath, season);
  const chosen = catalogue?.chosen?.season === shown ? catalogue.chosen.facts : undefined;
  const read = useSeasonFacts(catalogue?.id, videos, shown, !chosen && (catalogue?.facts ?? false));
  const facts = chosen ?? read;
  const ratings = new Map<string, EpisodeRating>();
  const episodes = files.map((file, index): PickerEpisode => {
    const watched = isWatched(file);
    const known = catalogue && (file.path === selectedPath || isOfTitle(file, catalogue.id))
      ? episodeFacts(videos, facts, file.season, file.episode) : {};
    const position = file.progress?.position ?? 0;
    const duration = file.progress?.duration ?? 0;
    const { rating, ...said } = localEpisode(file, known, !hideSpoilers || watched || position > 0);
    if (rating) ratings.set(file.path, rating);
    return {
      ...rows[index]!, ...said, watched,
      ...(position > 0 && duration > 0 ? { progress: Math.min(1, position / duration) } : {}),
    };
  });
  const bulk = catalogue?.bulk ?? (onKeep ? {
    onSeason: (wanted: number) => onKeep(files.filter((file) => (file.season ?? 0) === wanted).map((file) => file.path)),
    onSeries: () => onKeep(files.map((file) => file.path)),
  } : undefined);
  return <EpisodePicker {...rest} episodes={episodes} cards selectedKey={selectedPath} loading={false} season={season} ratings={ratings}
    {...(bulk ? { bulk } : {})}
    {...(catalogue?.seasonPosters ? { seasonPosters: catalogue.seasonPosters } : {})}/>;
}

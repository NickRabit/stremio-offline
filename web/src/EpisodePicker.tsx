import { ChevronRight, Download } from "lucide-react";
import { useRef, type JSX } from "react";
import type { EpisodeRating } from "./episode-ratings";
import { t, useI18n } from "./i18n";
import { hideBroken } from "./settings-ui";
import { useCarouselDrag } from "./carousel";

export interface PickerEpisode {
  key: string;
  season?: number;
  episode?: number;
  title?: string;
}

interface Props {
  episodes: PickerEpisode[];
  selectedKey: string | null;
  onPick: (key: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  loading: boolean;
  season: number | null;
  onSeason: (season: number) => void;
  headClassName?: string;
  ratings?: ReadonlyMap<string, EpisodeRating>;
  seasonPosters?: ReadonlyMap<number, string>;
  /** Season and whole-series downloads, drawn beside the season choice the way the catalogue
   *  panel draws them. Absent where a detail offers no bulk download (a local library). */
  bulk?: { onSeason: (season: number) => void; onSeries: () => void };
}

const pad = (value: number) => String(value).padStart(2, "0");

export function episodePickerSeason(episodes: PickerEpisode[], selectedKey: string | null, season: number | null): number {
  const seasons = [...new Set(episodes.map((episode) => episode.season).filter((value): value is number => typeof value === "number"))]
    .sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b));
  const selected = selectedKey === null ? undefined : episodes.find((episode) => episode.key === selectedKey);
  return season ?? selected?.season ?? seasons.find((value) => value > 0) ?? seasons[0] ?? 0;
}

export function EpisodePicker({ episodes, selectedKey, onPick, open, onOpenChange, loading, season, onSeason, headClassName, ratings, seasonPosters, bulk }: Props): JSX.Element {
  const { locale } = useI18n();
  const seasonStrip = useRef<HTMLDivElement>(null);
  useCarouselDrag(seasonStrip);
  const seasons = [...new Set(episodes.map((episode) => episode.season).filter((value): value is number => typeof value === "number"))]
    .sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b));
  const selected = selectedKey === null ? undefined : episodes.find((episode) => episode.key === selectedKey);
  const activeSeason = episodePickerSeason(episodes, selectedKey, season);
  const visibleEpisodes = episodes.filter((episode) => seasons.length <= 1 || episode.season === activeSeason);
  const showSeasonTiles = seasons.length > 1 && seasons.some((value) => Boolean(seasonPosters?.get(value)));
  const ratingFormat = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const voteFormat = new Intl.NumberFormat(locale);
  // Another season makes its first episode the chosen one, so Play and the source row below never
  // keep standing for an episode of the season the viewer just left. The list stays open on it.
  const chooseSeason = (next: number) => {
    onSeason(next);
    const first = episodes.filter((episode) => episode.season === next)
      .sort((a, b) => (a.episode ?? Number.MAX_SAFE_INTEGER) - (b.episode ?? Number.MAX_SAFE_INTEGER))[0];
    if (first && first.key !== selectedKey) {
      onPick(first.key);
      onOpenChange(true);
    }
  };

  return <div className="catalogue-episodes">
    {selectedKey === null || open ? <>
      <div className={`subhead episode-head${headClassName ? ` ${headClassName}` : ""}`}><h3>{t("episodes.heading")}</h3>
        <div className="episode-tools">
          {seasons.length > 1 && !showSeasonTiles && <select className="season-select" aria-label={t("episodes.season")} value={activeSeason}
            onChange={(event) => chooseSeason(Number(event.target.value))}>
            {seasons.map((value) => <option key={value} value={value}>{value === 0 ? t("episodes.specials") : t("episodes.seasonNumber", { season: value })}</option>)}
          </select>}
          {bulk && episodes.length > 0 && <button type="button" className="episode-bulk"
            title={activeSeason === 0 ? t("episodes.downloadSpecials") : t("episodes.downloadSeason", { season: activeSeason })}
            onClick={() => bulk.onSeason(activeSeason)}>
            <Download/> {activeSeason === 0 ? t("episodes.specials") : t("episodes.seasonShort", { season: activeSeason })}
          </button>}
          {bulk && episodes.length > 0 && <button type="button" className="episode-bulk" title={t("episodes.downloadShow")} onClick={bulk.onSeries}>
            <Download/> {t("episodes.wholeShow")}
          </button>}
          <span>{visibleEpisodes.length}</span>
        </div>
        {showSeasonTiles && <div className="season-tiles" ref={seasonStrip} role="tablist" aria-label={t("episodes.season")}>
          {seasons.map((value) => {
            const poster = seasonPosters?.get(value);
            const current = value === activeSeason;
            return <button type="button" role="tab" aria-selected={current} className={current ? "season-tile current" : "season-tile"}
              key={value} onClick={() => chooseSeason(value)}>
              {poster ? <img src={poster} alt="" loading="lazy" onError={hideBroken}/> : <span className="season-tile-number">{value}</span>}
              <span>{value === 0 ? t("episodes.specials") : t("episodes.seasonNumber", { season: value })}</span>
            </button>;
          })}
        </div>}
      </div>
      {loading ? <div className="loading" role="status">{t("common.loading")}</div>
        : !episodes.length ? <p className="identify-hint">{t("mediaServer.noEpisodes")}</p>
          : <div className="episode-list">{visibleEpisodes.map((episode, index) => {
            const rating = ratings?.get(episode.key);
            const ratingText = rating ? ratingFormat.format(rating.rating) : "";
            return <button type="button" key={episode.key}
              className={episode.key === selectedKey ? "selected" : ""} onClick={() => {
                onPick(episode.key);
                onOpenChange(false);
              }}>
              <b>{episode.season != null ? `${pad(episode.season)}×${pad(episode.episode ?? 0)}` : index + 1}</b>
              <span>{episode.title || t("episodes.one")}</span>
              {rating && <small className="episode-rating" aria-label={t("episodes.rating", { rating: ratingText })}
                title={t("episodes.ratingVotes", { votes: voteFormat.format(rating.votes) })}>★ {ratingText}</small>}
              <ChevronRight/>
            </button>;
          })}</div>}
    </> : selected ? <div className="episode-current">
      <small>{t("episodes.chosen")}</small>
      <b>{selected.season != null ? `${pad(selected.season)}×${pad(selected.episode ?? 0)}` : t("episodes.part")}</b>
      <span>{selected.title || t("episodes.one")}</span>
      <button type="button" onClick={() => onOpenChange(true)}>{t("episodes.change")}</button>
    </div> : null}
  </div>;
}

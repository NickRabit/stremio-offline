import { Check, ChevronDown, Download } from "lucide-react";
import { useEffect, useRef, useState, type JSX, type ReactNode } from "react";
import type { EpisodeRating } from "./episode-ratings";
import { t, useI18n } from "./i18n";
import { hideBroken } from "./settings-ui";
import { useCarouselDrag } from "./carousel";
import { DownloadRowMenu } from "./DownloadRowMenu";

export interface PickerEpisode {
  key: string;
  season?: number;
  episode?: number;
  title?: string;
  /** The episode's own length, in minutes, when the provider or the catalogue names it. */
  runtimeMinutes?: number;
  /** How far the viewer got, 0 to 1: drawn as a bar along the row's bottom edge. */
  progress?: number;
  watched?: boolean;
  /** A frame from the episode, for the card view. Left out where spoilers are hidden. */
  still?: string;
  /** Drawn where `still` turns out not to load. */
  spareStill?: string;
  /** The episode's synopsis, for the card view. Left out where spoilers are hidden. */
  overview?: string;
}

/** Poster tiles join the season list only where they help: few enough seasons to scan, and most
 *  of them with a poster. A long-running show keeps the list alone. */
export const SEASON_TILE_LIMIT = 12;

interface Props {
  episodes: PickerEpisode[];
  selectedKey: string | null;
  onPick: (key: string) => void;
  loading: boolean;
  season: number | null;
  onSeason: (season: number) => void;
  headClassName?: string;
  ratings?: ReadonlyMap<string, EpisodeRating>;
  seasonPosters?: ReadonlyMap<number, string>;
  /** Season and whole-series downloads, drawn beside the season choice the way the catalogue
   *  panel draws them. Absent where a detail offers no bulk download (a local library). */
  bulk?: { onSeason: (season: number) => void; onSeries: () => void };
  watchedMenu?: {
    onSeason: (season: number, watched: boolean) => void;
    onUpTo: (key: string) => void;
    onShow: (watched: boolean) => void;
  };
  /** Draw each episode as a card with its frame and synopsis instead of a one-line row. */
  cards?: boolean;
}

const pad = (value: number) => String(value).padStart(2, "0");

function EpisodeStill({ still: wanted, spare, code, className, children }: {
  still?: string;
  spare?: string;
  code: string;
  className: string;
  children?: ReactNode;
}): JSX.Element {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [spared, setSpared] = useState(false);
  const still = spared ? spare : wanted;
  // A frame on its way shows a soft shimmer in its box and fades in once it has loaded, instead of
  // popping into an empty grey box.
  return <span className={still && !loaded && !failed ? `${className} loading` : className}>
    {still && <img key={still} className={failed ? "broken" : loaded ? "loaded" : undefined} src={still} alt="" loading="lazy" decoding="async"
      ref={(image) => { if (image?.complete && image.naturalWidth > 0 && !loaded) setLoaded(true); }}
      onError={(event) => {
        if (!spared && spare && spare !== still) { setLoaded(false); setSpared(true); return; }
        hideBroken(event); setFailed(true);
      }} onLoad={() => { setFailed(false); setLoaded(true); }}/>}
    {(!still || failed) && <b aria-hidden="true">{code}</b>}
    {children}
  </span>;
}

export function episodePickerSeason(episodes: PickerEpisode[], selectedKey: string | null, season: number | null): number {
  const seasons = [...new Set(episodes.map((episode) => episode.season).filter((value): value is number => typeof value === "number"))]
    .sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b));
  const selected = selectedKey === null ? undefined : episodes.find((episode) => episode.key === selectedKey);
  const picked = season !== null && (!seasons.length || seasons.includes(season)) ? season : null;
  return picked ?? selected?.season ?? seasons.find((value) => value > 0) ?? seasons[0] ?? 0;
}

/** The row the viewer just pressed. A host that draws the next episode as a new detail gets the
 *  focus back on that row instead of losing it to the page. */
let pressedKey: string | null = null;
/** The same for a season tile, by the episode it chose, with how far its strip was scrolled. A press
 *  by touch, or any in Safari, gives the tile no focus to hand back. */
interface PressedTile { key: string; left: number; focused: boolean }
let pressedTile: PressedTile | null = null;

export function EpisodePicker({ episodes, selectedKey, onPick, loading, season, onSeason, headClassName, ratings, seasonPosters, bulk, watchedMenu, cards }: Props): JSX.Element {
  const { locale } = useI18n();
  const seasonStrip = useRef<HTMLDivElement>(null);
  const watchedMenuTrigger = useRef<HTMLButtonElement>(null);
  const [watchedMenuOpen, setWatchedMenuOpen] = useState(false);
  useCarouselDrag(seasonStrip);
  const seasons = [...new Set(episodes.map((episode) => episode.season).filter((value): value is number => typeof value === "number"))]
    .sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b));
  const activeSeason = episodePickerSeason(episodes, selectedKey, season);
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (pressedKey === null || pressedKey !== selectedKey) return;
    pressedKey = null;
    const row = listRef.current?.querySelector<HTMLButtonElement>("button.selected");
    if (row && !row.contains(document.activeElement)) row.focus({ preventScroll: true });
  }, [selectedKey]);
  const visibleEpisodes = episodes.filter((episode) => seasons.length <= 1 || episode.season === activeSeason);
  const selectedEpisode = selectedKey === null ? undefined : episodes.find((episode) => episode.key === selectedKey);
  const upToLabel = selectedEpisode
    ? `${pad(selectedEpisode.season ?? 0)}×${pad(selectedEpisode.episode ?? 0)}`
    : "--×--";
  const postered = seasons.filter((value) => Boolean(seasonPosters?.get(value))).length;
  const showSeasonTiles = seasons.length > 1 && seasons.length <= SEASON_TILE_LIMIT && postered * 2 >= seasons.length;
  const drawn = useRef(false);
  const owedTile = useRef<PressedTile | null>(null);
  useEffect(() => {
    owedTile.current = !drawn.current && pressedTile?.key === selectedKey ? pressedTile : null;
    drawn.current = true;
    pressedTile = null;
  }, [selectedKey]);
  // The posters may come after the list; until then the tile is owed its place.
  useEffect(() => {
    const strip = seasonStrip.current;
    const tile = owedTile.current;
    if (!strip || !tile) return;
    owedTile.current = null;
    strip.scrollLeft = tile.left;
    if (tile.focused && (!document.activeElement || document.activeElement === document.body)) {
      strip.querySelector<HTMLButtonElement>(".season-tile.current")?.focus({ preventScroll: true });
    }
  }, [selectedKey, showSeasonTiles]);
  const ratingFormat = new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  const voteFormat = new Intl.NumberFormat(locale);
  // Another season makes its first episode the chosen one, so Play and the source row below never
  // keep standing for an episode of the season the viewer just left. The list stays open on it.
  const chooseSeason = (next: number): string | undefined => {
    onSeason(next);
    const first = episodes.filter((episode) => episode.season === next)
      .sort((a, b) => (a.episode ?? Number.MAX_SAFE_INTEGER) - (b.episode ?? Number.MAX_SAFE_INTEGER))[0];
    if (!first || first.key === selectedKey) return undefined;
    onPick(first.key);
    return first.key;
  };

  return <div className="catalogue-episodes">
    <>
      <div className={`subhead episode-head${headClassName ? ` ${headClassName}` : ""}`}><h3>{t("episodes.heading")}</h3>
        <div className="episode-tools">
          {seasons.length > 1 && <select className="season-select" aria-label={t("episodes.season")} value={activeSeason}
            onChange={(event) => chooseSeason(Number(event.target.value))}>
            {seasons.map((value) => <option key={value} value={value}>{value === 0 ? t("episodes.specials") : t("episodes.seasonNumber", { season: value })}</option>)}
          </select>}
          {watchedMenu && episodes.length > 0 && <button ref={watchedMenuTrigger} type="button" className="episode-watched-menu"
            aria-haspopup="menu" aria-expanded={watchedMenuOpen} aria-label={t("episodes.watchedMenu")}
            onClick={() => setWatchedMenuOpen((open) => !open)}>
            <Check/> {t("detail.action.watched")} <ChevronDown className="episode-watched-menu-arrow" aria-hidden="true"/>
          </button>}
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
              key={value} onClick={(event) => {
                const left = seasonStrip.current?.scrollLeft ?? 0;
                const focused = document.activeElement === event.currentTarget;
                const key = chooseSeason(value);
                if (key) pressedTile = { key, left, focused };
              }}>
              {poster ? <img src={poster} alt="" loading="lazy" onError={hideBroken}/> : <span className="season-tile-number">{value}</span>}
              <span>{value === 0 ? t("episodes.specials") : t("episodes.seasonNumber", { season: value })}</span>
            </button>;
          })}
        </div>}
      </div>
      {/* A further page never takes the list away: the rows in hand stay, the rest join them. */}
      {loading && !episodes.length ? <div className="loading" role="status">{t("common.loading")}</div>
        : !episodes.length ? <p className="identify-hint">{t("mediaServer.noEpisodes")}</p>
          : <div className={cards ? "episode-list episode-cards" : "episode-list"} ref={listRef}>{visibleEpisodes.map((episode, index) => {
            const rating = ratings?.get(episode.key);
            const ratingText = rating ? ratingFormat.format(rating.rating) : "";
            const code = episode.season != null ? `${pad(episode.season)}×${pad(episode.episode ?? 0)}` : String(index + 1);
            if (cards) return <button type="button" key={episode.key}
              className={episode.key === selectedKey ? "episode-card-row selected" : "episode-card-row"} aria-pressed={episode.key === selectedKey}
              onClick={() => { pressedKey = episode.key; onPick(episode.key); }}>
              <EpisodeStill key={episode.still} className="episode-row-still" still={episode.still} spare={episode.spareStill} code={code}>
                {episode.progress != null && episode.progress > 0 && <i className="episode-progress" aria-hidden="true"
                  style={{ width: `${Math.round(Math.min(1, episode.progress) * 100)}%` }}/>}
              </EpisodeStill>
              <span className="episode-row-text">
                <small className="episode-row-code">{code}</small>
                <strong>{episode.title || t("episodes.one")}</strong>
                {episode.overview && <span className="episode-row-overview">{episode.overview}</span>}
                <span className="episode-row-chips">
                  {episode.runtimeMinutes ? <small className="episode-length">{t("episodes.minutes", { minutes: Math.round(episode.runtimeMinutes) })}</small> : null}
                  {rating && <small className="episode-rating" aria-label={t("episodes.rating", { rating: ratingText })}
                    title={t("episodes.ratingVotes", { votes: voteFormat.format(rating.votes) })}>★ {ratingText}</small>}
                  {episode.watched && <small className="on"><Check className="episode-watched" aria-label={t("detail.action.watched")}/>{t("detail.action.watched")}</small>}
                </span>
              </span>
            </button>;
            return <button type="button" key={episode.key}
              className={episode.key === selectedKey ? "selected" : ""} aria-pressed={episode.key === selectedKey}
              onClick={() => { pressedKey = episode.key; onPick(episode.key); }}>
              <b>{code}</b>
              <span>{episode.title || t("episodes.one")}</span>
              {episode.watched && <Check className="episode-watched" aria-label={t("detail.action.watched")}/>}
              {rating && <small className="episode-rating" aria-label={t("episodes.rating", { rating: ratingText })}
                title={t("episodes.ratingVotes", { votes: voteFormat.format(rating.votes) })}>★ {ratingText}</small>}
              {episode.runtimeMinutes ? <small className="episode-length">{t("episodes.minutes", { minutes: Math.round(episode.runtimeMinutes) })}</small> : null}
              {episode.progress != null && episode.progress > 0 && <i className="episode-progress" aria-hidden="true"
                style={{ width: `${Math.round(Math.min(1, episode.progress) * 100)}%` }}/>}
            </button>;
          })}</div>}
    </>
    {watchedMenu && episodes.length > 0 && <DownloadRowMenu
      open={watchedMenuOpen}
      label={t("episodes.watchedMenu")}
      groups={[
        [
          {
            key: "season-watched",
            label: activeSeason === 0 ? t("episodes.markSpecialsWatched") : t("episodes.markSeasonWatched", { season: activeSeason }),
            onSelect: () => watchedMenu.onSeason(activeSeason, true),
          },
          {
            key: "season-unwatched",
            label: activeSeason === 0 ? t("episodes.markSpecialsUnwatched") : t("episodes.markSeasonUnwatched", { season: activeSeason }),
            onSelect: () => watchedMenu.onSeason(activeSeason, false),
          },
        ],
        [{
          key: "up-to-watched",
          label: t("episodes.markUpToWatched", { episode: upToLabel }),
          disabled: !selectedEpisode,
          onSelect: () => { if (selectedEpisode) watchedMenu.onUpTo(selectedEpisode.key); },
        }],
        [
          { key: "show-watched", label: t("episodes.markShowWatched"), onSelect: () => watchedMenu.onShow(true) },
          { key: "show-unwatched", label: t("episodes.markShowUnwatched"), onSelect: () => watchedMenu.onShow(false) },
        ],
      ]}
      trigger={watchedMenuTrigger}
      onClose={(focusTrigger) => {
        if (focusTrigger) watchedMenuTrigger.current?.focus();
        setWatchedMenuOpen(false);
      }}
    />}
  </div>;
}

/** The chosen episode's card while the series is still loading: the same boxes as the card, so
 *  the rows below stay where they will be once it lands. */
export function EpisodeCardPlaceholder(): JSX.Element {
  useI18n();
  return <section className="episode-card episode-card-loading" role="status" aria-busy="true" aria-label={t("common.loading")}>
    <span className="episode-card-still loading" aria-hidden="true"/>
    <div aria-hidden="true">
      <h3><i/></h3>
      <p className="episode-card-meta"/>
      <p className="episode-card-overview"><i/><i/></p>
    </div>
  </section>;
}

/** The episode Play, the timeline and the source box now stand for, drawn under the hero. Picking
 *  another one in the list rewrites it in place: no page change, nothing above it moves. */
export function EpisodeCard({ episode, still, spareStill, overview, rating, remainingMinutes }: {
  episode: PickerEpisode;
  still?: string;
  spareStill?: string;
  overview?: string;
  rating?: string;
  remainingMinutes?: number;
}): JSX.Element {
  useI18n();
  const meta: ReactNode[] = [];
  if (rating) meta.push(`★ ${rating}`);
  if (episode.runtimeMinutes) meta.push(t("episodes.minutes", { minutes: Math.round(episode.runtimeMinutes) }));
  if (remainingMinutes && remainingMinutes > 0) meta.push(t("episodes.remaining", { minutes: Math.max(1, Math.round(remainingMinutes)) }));
  const code = episode.season != null ? `${pad(episode.season)}×${pad(episode.episode ?? 0)}` : t("episodes.part");
  // The still's box and the synopsis's two lines are held from the start, and the facts ride on the
  // title's line, so the card keeps one height while its picture, rating and text arrive.
  return <section className="episode-card" aria-label={t("episodes.chosen")}>
    <EpisodeStill key={still} className="episode-card-still" still={still} spare={spareStill} code={code}/>
    <div>
      <h3><b>{code}</b> {episode.title || t("episodes.one")}</h3>
      <p className="episode-card-meta">{meta.join(" · ")}</p>
      {/* Some addons fill the synopsis with the episode's name; that says nothing new. */}
      <p className="episode-card-overview">{overview && overview.trim() !== episode.title?.trim() ? overview : ""}</p>
    </div>
  </section>;
}

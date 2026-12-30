import { usePocketMembership } from "./PocketMembership";
import { Download, Film, FolderOpen, HardDrive, Star, StarOff } from "lucide-react";
import { useState, type JSX, type ReactNode } from "react";
import { Empty, LoadMore, ShapeToggle } from "./app-chrome";
import { useChildMode } from "./child-mode";
import { OverviewCard } from "./OverviewCard";
import { FilterTabs } from "./FilterTabs";
import { t } from "./i18n";
import { HereMark } from "./HereMark";
import { usePocket } from "./pocket";
import { EpisodeLaterDialog, PocketLaterAction, pocketLaterCaption } from "./PocketLater";
import { laterShow, type LaterShow, pocketLaterState } from "./pocket-later";
import { episodesHere, PocketCopyNotice } from "./PocketPages";
import { TileArt } from "./TileArt";
import type { FavoriteCatalogItem, FavoriteFilter, FavoriteItem, FavoriteLibraryItem, FavoriteRemoteItem, TileShape } from "./types";

const FILTERS = [
  { value: "all", label: "favorites.filterAll" },
  { value: "movies", label: "favorites.filterMovies" },
  { value: "series", label: "favorites.filterSeries" },
] as const satisfies ReadonlyArray<{ value: FavoriteFilter; label: "favorites.filterAll" | "favorites.filterMovies" | "favorites.filterSeries" }>;

const EMPTY = {
  all: { title: "favorites.emptyAllTitle", text: "favorites.emptyAllText" },
  movies: { title: "favorites.emptyMoviesTitle", text: "favorites.emptyMoviesText" },
  series: { title: "favorites.emptySeriesTitle", text: "favorites.emptySeriesText" },
} as const;

const percent = (item: FavoriteLibraryItem): number | null =>
  item.progress && item.progress.duration > 0
    ? Math.min(100, Math.max(0, Math.round((item.progress.position / item.progress.duration) * 100)))
    : null;

/** The one Favourites section: library stars, catalogue stars and media-server stars in one grid,
 *  the way Continue watching already is, filtered by a segmented control. A library entry bound to
 *  a title opens that title's detail, whatever kind of copy it is; an unbound one opens the folder
 *  or plays the file the way the library does; a catalogue entry opens the shared detail, and a
 *  media-server entry opens that server's own detail. */
export const favoriteKey = (item: FavoriteItem): string =>
  item.kind === "library" ? `library:${item.path}` : item.kind === "catalog" ? `catalog:${item.type}:${item.id}` : `remote:${item.libraryId}:${item.itemId}`;

const itemTitle = (item: FavoriteItem): string =>
  item.kind === "library" ? item.label : item.kind === "catalog" ? item.name : item.title;

export function FavoritesView({ filter, onFilter, items, busy, shape, onToggleShape, keep, onPlay, onOpenFolder, onOpenTitle, onOpenCatalog, onOpenRemote, onRemove, hasMore, loadingMore, onLoadMore, failed, onRetry, syncedAt }: {
  filter: FavoriteFilter;
  onFilter: (filter: FavoriteFilter) => void;
  items: FavoriteItem[];
  busy: boolean;
  shape: TileShape;
  onToggleShape: () => void;
  /** The button a phone app offers to keep these titles in itself. */
  keep?: ReactNode;
  onPlay: (item: FavoriteLibraryItem) => void;
  onOpenFolder: (item: FavoriteLibraryItem) => void;
  onOpenTitle: (item: FavoriteLibraryItem) => void;
  onOpenCatalog: (item: FavoriteCatalogItem) => void;
  onOpenRemote: (item: FavoriteRemoteItem) => void;
  /** Takes the star off from the card's own menu, the way Continue watching forgets a position. */
  onRemove: (item: FavoriteItem) => void;
  hasMore: boolean;
  loadingMore: boolean;
  onLoadMore: () => void;
  failed?: boolean;
  onRetry?: () => void;
  syncedAt?: string;
}) {
  const pocket = useChildMode().pocket === true;
  const kept = usePocket();
  const empty = EMPTY[filter];
  const [show, setShow] = useState<LaterShow>();
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const organize = usePocketMembership(() => onRetry?.());
  const laterFor = (item: FavoriteItem) => pocket ? pocketLaterState(kept, item) : undefined;
  const hereFor = (item: FavoriteItem) => laterFor(item)?.here ?? item.here;
  const unavailable = (item: FavoriteItem) => pocket && !hereFor(item);
  const caption = (item: FavoriteItem, ordinary: string) => !pocket
    ? ordinary
    : !hereFor(item)
      ? pocketLaterCaption(laterFor(item))
      : [ordinary, episodesHere(hereFor(item))].filter(Boolean).join(" · ");
  const opened = <T extends FavoriteItem>(item: T): T => {
    const here = hereFor(item);
    return here && here !== item.here ? { ...item, here } as T : item;
  };
  /** The card's open button plus the menu the Continue watching cards draw on the artwork. */
  const card = (item: FavoriteItem, open: JSX.Element) => {
    const key = favoriteKey(item);
    const menuOpen = menuFor === key;
    const later = laterFor(item);
    const edit = pocket && item.kind === "catalog" && organize.action(item, () => setMenuFor(null));
    const choice = pocket ? laterShow(kept, item) : undefined;
    const menu = !pocket ? {
        label: t("home.menu", { title: itemTitle(item) }),
        open: menuOpen,
        onToggle: () => setMenuFor(menuOpen ? null : key),
        children: <button onClick={() => { setMenuFor(null); onRemove(item); }}><StarOff/> {t("favorite.remove")}</button>,
      } : later && (edit || choice || later.request && !later.here) ? {
        label: t("home.menu", { title: itemTitle(item) }),
        open: menuOpen,
        onToggle: () => setMenuFor(menuOpen ? null : key),
        children: <>{edit}{choice
          ? <button type="button" onClick={() => { setMenuFor(null); setShow(choice); }}><Download/> {t("pocket.pickEpisode")}</button>
          : !later.here && <PocketLaterAction later={later} onDone={() => setMenuFor(null)}/>}</>,
      } : undefined;
    return <OverviewCard key={key} className={pocket && !hereFor(item) ? "pocket-unsaved" : undefined} open={open} menu={menu}/>;
  };
  return <div className="favorites-view">
    {pocket && organize.dialog}
    {pocket && show && <EpisodeLaterDialog show={show} close={() => setShow(undefined)}/>}
    <div className="heading"><small>{t("home.eyebrow")}</small><h2>{t("favorites.title")}</h2></div>
    <div className="filterbar section-filter">
      <FilterTabs label={t("favorites.title")} value={filter} onChange={onFilter}
        tabs={FILTERS.map((entry) => ({ value: entry.value, label: t(entry.label) }))}/>
      <ShapeToggle shape={shape} onToggle={onToggleShape}/>
      {!pocket && keep}
    </div>
    {pocket && syncedAt && <PocketCopyNotice syncedAt={syncedAt}/>}
    {busy && !items.length
      ? <div className="loading">{t("common.loading")}</div>
      : failed && !items.length
        ? <Empty icon={<Star/>} title={t("detail.row.failed")} onRetry={onRetry}/>
      : !items.length
        ? pocket && !syncedAt
          ? <PocketCopyNotice/>
          : <Empty icon={<Star/>} title={t(empty.title)} text={t(empty.text)}/>
        : <>
          <div className={`browse-grid favorites-grid tile-shape-${shape}`}>
            {items.map((item) => card(item, item.kind === "library"
              ? <button className="browse-open" data-path={item.path} data-kind="favorite-library"
                  aria-disabled={unavailable(item) ? "true" : undefined}
                  onClick={unavailable(item) ? undefined : () => item.title ? onOpenTitle(opened(item)) : item.itemKind === "folder" ? onOpenFolder(opened(item)) : onPlay(opened(item))}>
                  <span className="browse-art">
                    <TileArt shape={shape} poster={item.poster} wide={item.wide} fallback={item.itemKind === "folder" ? <FolderOpen/> : <Film/>}/>
                    <i className="fav-mark"><Star/></i>
                    <HereMark path={item.path} {...item.title}/>
                    {percent(item) != null && <i className="resume-bar"><i style={{ width: `${percent(item)}%` }}/></i>}
                  </span>
                  <strong>{item.label}</strong>
                  <small>{caption(item, item.year ?? (item.itemKind === "folder" ? t("library.openFolder") : ""))}</small>
                </button>
              : item.kind === "catalog"
                ? <button className="browse-open" data-catalog-key={`${item.type}:${item.id}`} data-kind="favorite-catalog"
                    aria-disabled={unavailable(item) ? "true" : undefined}
                    onClick={unavailable(item) ? undefined : () => onOpenCatalog(opened(item))}>
                    <span className="browse-art"><TileArt shape={shape} poster={item.poster} wide={item.wide} fallback={<Film/>}/><i className="fav-mark"><Star/></i><HereMark type={item.type} id={item.id}/></span>
                    <strong>{item.name}</strong>
                    <small>{caption(item, item.year ?? "")}</small>
                  </button>
                : <button className="browse-open" data-remote-id={item.itemId} data-kind="favorite-remote"
                    aria-disabled={unavailable(item) ? "true" : undefined}
                    onClick={unavailable(item) ? undefined : () => onOpenRemote(opened(item))}>
                    <span className="browse-art"><TileArt shape={shape} poster={item.poster} wide={item.wide} fallback={<HardDrive/>}/><i className="fav-mark"><Star/></i></span>
                    <strong>{item.title}</strong>
                    {/* A list never names its source, and the card projection carries no year of
                        its own: the caption line stays empty rather than naming the server. */}
                    <small>{caption(item, "")}</small>
                  </button>))}
          </div>
          {hasMore && <LoadMore count={items.length} busy={busy} loading={loadingMore} onLoad={onLoadMore}/>}
        </>}
  </div>;
}

import { memo } from "react";
import { Film, MoreVertical, RotateCcw, Star } from "lucide-react";
import { HereMark } from "./HereMark";
import { TileArt } from "./TileArt";
import { TileMenu } from "./tile-menu";
import { useI18n } from "./i18n";
import type { Meta, ProgressEntry, TileShape } from "./types";

export const catalogTileKey = (item: Pick<Meta, "type" | "id">) => `${item.type || "movie"}:${item.id}`;

/** The first stored position of every title, by tile key; a series is known by its own id. */
export function progressByTile(entries: ProgressEntry[]): ReadonlyMap<string, ProgressEntry> {
  const found = new Map<string, ProgressEntry>();
  for (const entry of entries) {
    // A key that names a series is not a position of one; its episodes are.
    if (!entry.key.startsWith("series:") && !found.has(entry.key)) found.set(entry.key, entry);
    if (!entry.series) continue;
    const key = `series:${entry.series.id}`;
    if (!found.has(key)) found.set(key, entry);
  }
  return found;
}

export interface CatalogTileActions {
  open: (item: Meta) => void;
  /** Opens or closes the tile's menu; null closes whichever is open. */
  menu: (key: string | null) => void;
  favorite: (item: Meta) => void;
  forget: (entry: ProgressEntry) => void;
}

/** Apart from the tile, so that an open menu follows a change of language the memo would hide. */
function CatalogTileMenu({ item, favorite, progress, actions }: { item: Meta; favorite: boolean; progress?: ProgressEntry; actions: CatalogTileActions }) {
  const { t } = useI18n();
  return <TileMenu onClose={() => actions.menu(null)}>
    <button onClick={() => { actions.menu(null); actions.favorite(item); }}><Star/> {t(favorite ? "favorite.remove" : "favorite.add")}</button>
    {progress && <button onClick={() => actions.forget(progress)}><RotateCcw/> {t("library.markUnwatched")}</button>}
  </TileMenu>;
}

/** One title of the catalogue. A long listing holds over a thousand of these, so nothing that
 *  changes with every key typed in the search field may be among its props. */
export const CatalogTile = memo(function CatalogTile({ item, shape, metadata, favorite, progress, selected, menuOpen, actions }: {
  item: Meta;
  shape: TileShape;
  metadata: string;
  favorite: boolean;
  progress?: ProgressEntry;
  selected: boolean;
  menuOpen: boolean;
  /** Has to keep its identity between renders. */
  actions: CatalogTileActions;
}) {
  const key = catalogTileKey(item);
  const toggleMenu = () => actions.menu(menuOpen ? null : key);
  return <button data-catalog-key={key} className={`poster-card ${selected ? "selected" : ""} ${menuOpen ? "menu-open" : ""}`} aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => actions.open(item)}
    // The tile is the button, so its menu cannot be one; the keyboard opens it the way a desktop opens any context menu.
    onKeyDown={(event) => { if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { event.preventDefault(); toggleMenu(); } }}>
    <span className="poster-wrap">
      <TileArt shape={shape} poster={item.poster} wide={item.background} fallback={<div className="poster-fallback"><Film/></div>}/>
      {favorite && <i className="fav-mark"><Star/></i>}
      <HereMark type={item.type || "movie"} id={item.id}/>
      {progress && !progress.pending && <i className="resume-bar"><i style={{ width: `${Math.min(100, Math.round(progress.position / (progress.duration || 1) * 100))}%` }}/></i>}
      <span className="browse-menu" onClick={(event) => { event.stopPropagation(); toggleMenu(); }}><MoreVertical/></span>
    </span>
    <strong>{item.name}</strong>
    <small title={metadata}>{metadata}</small>
    {menuOpen && <CatalogTileMenu item={item} favorite={favorite} progress={progress} actions={actions}/>}
  </button>;
});

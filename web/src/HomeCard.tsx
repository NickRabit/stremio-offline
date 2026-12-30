import { memo, useState } from "react";
import { CirclePlay, Film, FolderOpen, HardDrive, Maximize2, MoreVertical, RotateCcw } from "lucide-react";
import { HereMark, hereOf } from "./HereMark";
import { TileArt } from "./TileArt";
import { localeTag, t } from "./i18n";
import { TileMenu } from "./tile-menu";
import { cardLabel, cardNumbering, cardProgress, relativeAge } from "./home-cards";
import type { HomeCard as HomeCardData } from "../../server/src/home";
import type { TileShape } from "./types";

export interface HomeCardActions {
  play: (card: HomeCardData) => void;
  open: (card: HomeCardData) => void;
  reveal: (path: string) => void;
  forget: (card: HomeCardData) => void;
}

/** The card's own line: its label, its numbering and whatever else the kind adds. No card names
 *  the library or media server it came from: a list is about titles, not about sources. */
function captionOf(card: HomeCardData, locale: string): string {
  const label = cardLabel(card);
  // An episode's own name sits beside its numbering; the show is the card's title.
  const parts: Array<string | undefined> = [label && t(label), cardNumbering(card), card.series ? card.episodeName : undefined];
  if (card.kind === "resume-file") parts.push(card.subtitle);
  // A release is a calendar date kept inside that UTC day, so it is read in UTC, not moved by the zone.
  if (card.kind === "episode") parts.push(new Intl.DateTimeFormat(locale, { dateStyle: "short", timeZone: "UTC" }).format(new Date(card.released)));
  if (card.kind === "recent") parts.push(relativeAge(card.addedAt, Date.now(), locale));
  if (card.kind === "tonight") parts.push(card.year);
  if (card.kind === "discovery") parts.push(card.year);
  if (card.kind === "favorite-catalogue" || card.kind === "list-title") parts.push(card.year);
  if (card.kind === "confirm") parts.push(t("home.confirmGuess", { name: card.candidate.year ? `${card.candidate.name} (${card.candidate.year})` : card.candidate.name }));
  return parts.filter(Boolean).join(" · ");
}

export function homeCardTitle(card: HomeCardData): string {
  return card.series ? card.series
    : card.kind === "favorite" || card.kind === "recent" || card.kind === "tonight" || card.kind === "confirm" ? card.label
    : card.kind === "episode" || card.kind === "discovery" || card.kind === "favorite-catalogue" || card.kind === "list-title" ? card.name
    : card.title;
}

/** What a click on the card itself does; the spotlight opens its slides the same way. */
export function openHomeCard(card: HomeCardData, actions: HomeCardActions, resumePlays: boolean): void {
  const resuming = card.kind === "remote" || card.kind === "resume-catalogue" || card.kind === "resume-file";
  // Continue watching opens the title's detail on the version it was played from, or plays at
  // once when the account chose so; the card menu offers the other one.
  if (resuming) { if (resumePlays) actions.play(card); else actions.open(card); return; }
  if (card.kind === "episode" || card.kind === "discovery" || card.kind === "confirm" || card.kind === "favorite-catalogue" || card.kind === "list-title") { actions.open(card); return; }
  // A favourite bound to a title is that title, whatever kind of copy it is.
  if (card.kind === "favorite" && card.title) { actions.open(card); return; }
  // A Tonight card the libraries bound to a title opens that title instead of its folder.
  if (card.kind === "tonight" && card.title) { actions.open(card); return; }
  if (card.kind === "completed" || card.kind === "recent") { actions.open(card); return; }
  if ((card.kind === "favorite" || card.kind === "tonight") && card.itemKind === "folder") { actions.reveal(card.path); return; }
  actions.play(card);
}

/** Kinds that point at a library path the card or its menu can reveal. */
const hasPath = (card: HomeCardData): card is Extract<HomeCardData, { path: string }> =>
  card.kind === "resume-file" || card.kind === "completed" || card.kind === "favorite" || card.kind === "recent" || card.kind === "tonight";

/** One card on a Home shelf. The artwork and the caption are a single button; the overflow
 *  control is a sibling, so a tap on one never lands on the other. */
export const HomeCard = memo(function HomeCard({ card, shape, actions, eager, art = true, resumePlays = false, pocket = false }: {
  card: HomeCardData;
  shape: TileShape;
  actions: HomeCardActions;
  /** The account chose that a Continue watching card plays at once; its menu then opens the detail. */
  resumePlays?: boolean;
  eager?: boolean;
  /** False draws the frame without its picture: a shelf creates pictures only for the cards it
   *  shows, since each new <img> costs Safari on a phone about a millisecond to set up. */
  art?: boolean;
  pocket?: boolean;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const percent = cardProgress(card);
  const title = homeCardTitle(card);
  const caption = captionOf(card, localeTag());
  const folder = (card.kind === "favorite" || card.kind === "tonight") && card.itemKind === "folder";
  const poster = card.kind === "confirm" ? card.candidate.poster : card.poster;
  // Every kind that can carry a background draws it: a wide tile of a suggestion, a new episode
  // or a starred catalogue title letterboxes only when the card really has no wide picture.
  const wide = card.wide;
  // A new episode and a suggestion are the whole card: nothing behind an overflow button.
  const menu = card.kind !== "episode" && card.kind !== "discovery" && card.kind !== "confirm" && card.kind !== "favorite-catalogue" && card.kind !== "list-title";

  const resuming = card.kind === "remote" || card.kind === "resume-catalogue" || card.kind === "resume-file";

  return <article className="browse-item home-card" data-kind={card.kind}>
    <div className="browse-frame">
      <button className="browse-open" title={title} onClick={() => openHomeCard(card, actions, resumePlays)}>
        <span className="browse-art">{art && <TileArt shape={shape} poster={poster} wide={wide} eager={eager} fallback={folder ? <FolderOpen/> : <Film/>}/>}
          <HereMark {...hereOf(card)}/>
          {percent != null && <i className="resume-bar"><i style={{ width: `${percent}%` }}/></i>}</span>
        <strong>{title}</strong>
        <small className={card.kind === "confirm" ? "home-candidate" : undefined} title={caption}>{caption}</small>
      </button>
      {menu && <button className="browse-menu" aria-label={t("home.menu", { title })} aria-expanded={menuOpen} onClick={() => setMenuOpen((open) => !open)}><MoreVertical/></button>}
    </div>
    {menu && menuOpen && <TileMenu className="home-actions" onClose={() => setMenuOpen(false)}>
      {resuming && resumePlays
        ? <button onClick={() => { setMenuOpen(false); actions.open(card); }}><Maximize2/> {t("home.openDetail")}</button>
        : (card.kind === "completed" || card.kind === "recent" || resuming) && <button onClick={() => { setMenuOpen(false); actions.play(card); }}><CirclePlay/> {t("player.play")}</button>}
      {hasPath(card) && <button onClick={() => { setMenuOpen(false); actions.reveal(card.path); }}><HardDrive/> {t("library.showInLibrary")}</button>}
      {!pocket && (card.kind === "resume-file" || card.kind === "resume-catalogue" ? card.forgetKeys.length > 0 : card.kind === "remote") && <button onClick={() => { setMenuOpen(false); actions.forget(card); }}><RotateCcw/> {t("home.forget")}</button>}
    </TileMenu>}
  </article>;
});

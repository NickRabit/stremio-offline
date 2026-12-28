import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronRight, Shuffle, TriangleAlert } from "lucide-react";
import { HomeCard, type HomeCardActions } from "./HomeCard";
import { showAllTarget, type ShowAllTarget } from "./home-cards";
import { t, type Key } from "./i18n";
import { childViewAllowed } from "./child-policy";
import { useChildMode } from "./child-mode";
import { toCssPx } from "./ui-scale";
import type { HomeRowState } from "./home-state";
import type { BuiltinHomeRowId, HomeRowId } from "../../server/src/home";
import type { TileShape } from "./types";
import { useArrival, useOmission } from "./home-omit";
import { Carousel } from "./carousel";

const TITLE: Record<BuiltinHomeRowId, Key> = {
  resume: "home.continue", episodes: "home.newEpisodes", completed: "home.readyToPlay",
  recent: "home.recent", tonight: "home.tonight", because: "home.becauseRow", favorites: "home.favorites", confirm: "home.toConfirm",
};
const SHOW_ALL: Partial<Record<HomeRowId, Key>> = { episodes: "home.openFollowing" };
const SKELETON = [0, 1, 2, 3];
/** How far below the screen a waiting shelf starts loading, so it is drawn by the time it
 *  scrolls in. */
const AHEAD = "800px 0px";
/** The first cards of a shelf cover a phone or desktop row; their pictures are asked for at once
 *  when the shelf comes within NEAR_PX of the screen, where Safari's lazy loading starts too late. */
export const EAGER_CARDS = 6;
const NEAR_PX = 800;

/** Where each shelf stood, because Home is taken down while a title is open over it. */
const places = new Map<HomeRowId, { first: string; left: number }>();

const skeleton = <div className="resume-strip skeleton" aria-hidden="true">{SKELETON.map((index) => <div className="browse-item" key={index}><span className="browse-art"/><span className="home-skeleton-line title"/><span className="home-skeleton-line caption"/></div>)}</div>;

/** One media shelf: its heading, its Show all, and either its cards, a first-load skeleton or
 *  its own error line with a retry. A row with nothing in it and no failure is not drawn. */
export const HomeShelf = memo(function HomeShelf({ row, title, state, shape, actions, resumePlays, visit, onRetry, onShowAll, onShuffle, onVisible, onOpenCatalog }: {
  row: HomeRowId;
  title?: string;
  state: HomeRowState | undefined;
  shape: TileShape;
  actions: HomeCardActions;
  resumePlays?: boolean;
  /** Changes when the player over Home closes, which is a return like the one from a title. */
  visit?: number;
  onRetry: (row: HomeRowId) => void;
  onShowAll: (target: ShowAllTarget) => void;
  /** The rows the server allows to be reshuffled. */
  onShuffle?: () => void;
  /** A shelf that loads only once it nears the screen; until then it is a placeholder. */
  onVisible?: () => void;
  /** An addon shelf's Show all opens its whole catalogue. */
  onOpenCatalog?: () => void;
}) {
  const { child, catalogue } = useChildMode();
  const placeholder = useRef<HTMLElement>(null);
  // The partial mark explains itself on a click: a phone has no hover for the title.
  const [explained, setExplained] = useState(false);
  const waiting = (!state || state.status === "idle") && onVisible !== undefined;
  // A shelf with nothing in it is not drawn -- but one that turns out empty on screen leaves
  // only once that moves nothing in view (see useOmission).
  const empty = state !== undefined && state.status !== "idle" && state.status !== "error" && state.items.length === 0;
  const omit = state !== undefined && (state.status === "ok" || (state.status === "loading" && state.settled === true)) && empty && !state.partial;
  const held = useRef<HTMLElement>(null);
  const gone = useOmission(omit, held);
  const nothing = row === "because" && (!state || state.status === "idle" || state.items.length === 0);
  useArrival(!nothing && !(omit && gone), held);
  // Watched on the card strip, not on the section: the section has observers of its own, and a
  // shelf restored from the cache may sit far below the screen.
  const strip = useRef<HTMLDivElement>(null);
  const first = state?.items[0]?.key;
  // Another first card means the row was arranged anew, and its start is what there is to see.
  const awaited = useRef(places.get(row));
  const restored = useRef<{ first: string; left: number }>(undefined);
  // Where the strip last stood. The browser's scroll snapping holds on to the card it stood at,
  // so once a card is put in front of it the element itself no longer tells.
  const stood = useRef(0);
  const stoodIn = useRef<HTMLElement>(undefined);
  const [near, setNear] = useState(false);
  const cards = state?.items.length ?? 0;
  // How many cards a far shelf mounts, and how many get their picture before the shelf is moved.
  // Measured before paint, so a strip wider than EAGER_CARDS cards never shows a gap filling in.
  const [shown, setShown] = useState(EAGER_CARDS);
  const [moved, setMoved] = useState(false);
  const dynamicTitle = row === "because" && state?.title ? t("home.because", { name: state.title }) : undefined;
  const rowTitle = title ?? dynamicTitle ?? (row in TITLE ? t(TITLE[row as BuiltinHomeRowId]) : row);
  useLayoutEffect(() => {
    const element = strip.current;
    if (!element) return;
    const card = element.firstElementChild as HTMLElement | null;
    const width = card?.getBoundingClientRect().width ?? 0;
    if (width > 0) setShown(Math.ceil(element.clientWidth / toCssPx(width)) + 2);
  }, [near, cards]);
  useLayoutEffect(() => {
    const element = strip.current;
    if (!element || !first) return;
    // An error note or a skeleton in between brings a new strip, which starts from its first card.
    if (stoodIn.current !== element) {
      stoodIn.current = element;
      stood.current = element.scrollLeft;
      restored.current = undefined;
    }
    const place = awaited.current;
    if (place?.first === first) {
      // A far shelf draws its first cards only, too few to be moved that far.
      if (!near) { setNear(true); setMoved(true); return; }
      element.scrollLeft = place.left;
      stood.current = element.scrollLeft;
      restored.current = { first, left: stood.current };
    } else if (restored.current ? restored.current.first !== first : stood.current < 2) {
      element.scrollLeft = 0;
      stood.current = 0;
      restored.current = undefined;
    }
    awaited.current = undefined;
  }, [first, near]);
  useLayoutEffect(() => {
    if (first && stood.current >= 2) restored.current = { first, left: stood.current };
  }, [visit]);
  const move = () => { if (!moved) setMoved(true); };
  const scrolled = ({ scrollLeft: left, scrollWidth, clientWidth }: HTMLElement) => {
    move();
    stood.current = left;
    // A window wide enough for the whole row moves it to its start by itself.
    if (left === 0 && clientWidth > 0 && scrollWidth <= clientWidth) return;
    if (restored.current && Math.abs(left - restored.current.left) >= 2) restored.current = undefined;
    if (left > 0 && first) places.set(row, { first, left });
    else places.delete(row);
  };
  useEffect(() => {
    const element = strip.current;
    if (near || !element) return;
    if (typeof IntersectionObserver === "undefined") { setNear(true); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { observer.disconnect(); setNear(true); }
    }, { rootMargin: `${NEAR_PX}px 0px` });
    observer.observe(element);
    return () => observer.disconnect();
  }, [near, cards]);
  useEffect(() => {
    if (!waiting) return;
    const element = placeholder.current;
    if (!element || typeof IntersectionObserver === "undefined") { onVisible!(); return; }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) { observer.disconnect(); onVisible!(); }
    }, { rootMargin: AHEAD });
    observer.observe(element);
    return () => observer.disconnect();
  }, [waiting, onVisible]);

  // Every row header has one shape: a plain heading on the left and, where the row leads
  // somewhere, a single "Show all" on the right. An addon shelf's leads to its catalogue and is
  // there before the shelf loads.
  const showAll = (label: Key, onClick: () => void, title?: string) =>
    <button type="button" className="resume-show-all" title={title} onClick={onClick}>{t(label)}<ChevronRight aria-hidden="true"/></button>;
  const catalogLink = onOpenCatalog && showAll("library.showAll", onOpenCatalog, t("home.openCatalog"));
  const head = (text: string) => <div className="subhead"><div className="home-head"><h3>{text}</h3></div>{catalogLink}</div>;

  if (nothing) return null;
  if (waiting) return <section className="home-row" data-row={row} ref={placeholder}>
    {head(title ?? row)}
    {skeleton}
  </section>;
  if ((!state || state.status === "idle") && row in TITLE) return <section className="home-row" data-row={row}>
    {head(rowTitle)}
    {skeleton}
  </section>;
  if (!state || state.status === "idle") return null;
  if (omit) return gone ? null : <section className="home-row" data-row={row} ref={held} aria-hidden="true">
    {head(rowTitle)}
    {skeleton}
  </section>;
  const target = showAllTarget(row, state.hasMore);
  // The last refresh failed, but the cards from before are still here.
  const stale = state.status === "error" && state.items.length > 0;
  const partial = (stale && row !== "because") || (state.status !== "error" && state.partial === true);
  const mark = t(stale ? "home.rowFailed" : "home.partial");

  return <section className="home-row" data-row={row} ref={held}>
    <div className="subhead">
      <div className="home-head"><h3>{rowTitle}</h3>{row === "confirm" && state.total != null && <span className="count">{state.total}</span>}{partial && <button type="button" className="home-partial" title={mark} aria-label={mark} aria-expanded={explained} aria-controls={`home-partial-${row}`} onClick={() => setExplained((open) => !open)}><TriangleAlert aria-hidden="true"/></button>}</div>
      {onShuffle && <button className="home-shuffle" aria-label={t("home.shuffle")} title={t("home.shuffle")} onClick={onShuffle}><Shuffle/></button>}
      {catalogLink}
      {target && (!child || childViewAllowed(target, catalogue)) && showAll(SHOW_ALL[row] ?? "library.showAll", () => onShowAll(target))}
    </div>
    {partial && explained && <div className="home-note" id={`home-partial-${row}`} role="note"><span>{t(stale ? "home.rowFailed" : "home.partialHint")}</span><button className="home-retry" onClick={() => { setExplained(false); onRetry(row); }}>{t("home.retry")}</button></div>}
    {state.status === "error" && !stale
      ? <div className="home-note bad"><span>{t("home.rowFailed")}</span><button className="home-retry" onClick={() => onRetry(row)}>{t("home.retry")}</button></div>
      : <>
          {state.status === "loading" && empty
            ? skeleton
            : <Carousel strip={strip}>
                <div ref={strip} className={`resume-strip${state.status === "loading" ? " refreshing" : ""}`} aria-busy={state.status === "loading" || undefined} data-shape={shape}
                  onScroll={(event) => scrolled(event.currentTarget)} onPointerDown={move} onFocus={move}>
                  {(near ? state.items : state.items.slice(0, shown)).map((card, index) => <HomeCard key={card.key} card={card} shape={shape} actions={actions} resumePlays={resumePlays}
                    eager={near && index < EAGER_CARDS} art={near && (moved || index < shown)}/>)}
                </div>
              </Carousel>}
        </>}
  </section>;
});

import { useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";
import { ChevronLeft, ChevronRight, Pause, Play } from "lucide-react";
import type { HomeRowId } from "../../server/src/home";
import type { HomeRows } from "./home-state";
import { openHomeCard, type HomeCardActions } from "./HomeCard";
import { spotlightSlides } from "./home-spotlight";
import { t } from "./i18n";

export const SPOTLIGHT_INTERVAL_MS = 8000;
/** How long the place of a slide that is still to come is held. */
export const SPOTLIGHT_WAIT_MS = 20_000;

/** How far a finger has to travel sideways to turn the slide. */
const SWIPE_PX = 40;
/** A click this soon after a swipe belongs to it. */
const SWIPE_CLICK_MS = 400;
/** A swipe that starts this close to the screen's edge is the system's Back. */
const EDGE_PX = 24;

/** The slide a title was opened from; Home comes back on it rather than on the first one. */
let opened: string | undefined;

export function HomeSpotlight({ rows, states, actions, resumePlays, onVisible }: {
  rows: HomeRowId[];
  states: HomeRows;
  actions: HomeCardActions;
  resumePlays: boolean;
  onVisible?: (row: HomeRowId) => void;
}): JSX.Element | null {
  // Pictures that did not load. Each new answer gives them another chance.
  const answered = useRef(new Map<HomeRowId, number>());
  for (const row of rows) {
    const state = states[row];
    if (state?.status === "ok") answered.current.set(row, state.request);
  }
  const answers = rows.map((row) => answered.current.get(row) ?? 0).join(",");
  const [failure, setFailure] = useState({ answers, urls: [] as string[] });
  const failed = failure.answers === answers ? failure.urls : [];
  const slides = spotlightSlides(rows, states).filter((slide) => !failed.includes(slide.image));
  // The shown slide is kept by key, so rows that finish loading never move it; the index is
  // the fallback when its slide is gone.
  const [activeKey, setActiveKey] = useState(opened);
  const [returnTo] = useState(opened);
  const [fallback, setFallback] = useState(0);
  const [paused, setPaused] = useState(false);
  const drawn = useRef(new Set<string>());
  const hovering = useRef(false);
  const section = useRef<HTMLElement>(null);
  const touch = useRef<{ x: number; y: number } | undefined>(undefined);
  const swipedAt = useRef(Number.NEGATIVE_INFINITY);
  const visible = useRef(onVisible);
  visible.current = onVisible;
  const rowsKey = rows.join("\n");
  const found = activeKey ? slides.findIndex((slide) => slide.key === activeKey) : -1;
  // The slide a title was opened from may still be loading. Its place is held until the rows settle,
  // and one other slide stands in for it without giving way to those that arrive meanwhile.
  const settled = rows.every((row) => states[row]?.status === "ok" || states[row]?.status === "error");
  const coming = !settled || rows.some((row) => states[row]?.partial);
  const [givenUp, setGivenUp] = useState(false);
  const awaiting = found < 0 && coming && !givenUp && activeKey !== undefined && activeKey === returnTo;
  const [standIn, setStandIn] = useState<string | undefined>();
  const standing = awaiting ? slides.findIndex((slide) => slide.key === standIn) : -1;
  const activeIndex = found >= 0 ? found : standing >= 0 ? standing : Math.min(fallback, Math.max(0, slides.length - 1));
  // Adjusting state while rendering: the first slide shown is pinned before a row above it loads.
  if (found < 0 && slides[activeIndex]) {
    if (!awaiting) setActiveKey(slides[activeIndex].key);
    else if (standing < 0) setStandIn(slides[activeIndex].key);
  }
  const current = useRef({ slides, activeIndex });
  current.current = { slides, activeIndex };

  useEffect(() => { opened = undefined; }, []);

  // A row an addon never finishes stays partial for good.
  useEffect(() => {
    if (!awaiting) return;
    const timer = window.setTimeout(() => setGivenUp(true), SPOTLIGHT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [awaiting]);

  useEffect(() => {
    if (typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      setPaused(true);
    }
  }, []);

  useEffect(() => {
    for (const row of rows) {
      if (row.startsWith("catalog:")) visible.current?.(row);
    }
  }, [rowsKey]);

  useEffect(() => {
    if (paused || awaiting || slides.length < 2) return;
    const timer = window.setInterval(() => {
      // A tap leaves the focus on the button it hit; only the keyboard's focus holds the picture still.
      const focus = document.activeElement;
      const keyboard = section.current?.contains(focus) && focus!.matches(":focus-visible");
      if (hovering.current || keyboard || document.hidden) return;
      const { slides: shown, activeIndex: at } = current.current;
      const next = (at + 1) % shown.length;
      setActiveKey(shown[next]?.key);
      setFallback(next);
    }, SPOTLIGHT_INTERVAL_MS);
    return () => window.clearInterval(timer);
    // The shown slide is a dependency, so one just chosen by hand gets its full time.
  }, [paused, awaiting, slides.length, activeIndex]);

  // A slide that gave way must not keep the focus: Enter would open a title nobody sees.
  const shownKey = slides[activeIndex]?.key;
  useLayoutEffect(() => {
    const focus = document.activeElement;
    if (!section.current?.contains(focus) || !focus!.matches(".home-spotlight-slide:not(.active)")) return;
    section.current.querySelector<HTMLElement>(".home-spotlight-slide.active")?.focus({ preventScroll: true });
  }, [shownKey]);

  if (!slides.length) {
    return settled ? null : <section className="home-spotlight home-spotlight-pending" aria-hidden="true"/>;
  }

  const next = (activeIndex + 1) % slides.length;
  const previous = (activeIndex - 1 + slides.length) % slides.length;
  // The slides lie on top of each other, so lazy loading would fetch every picture at once.
  for (const index of [previous, activeIndex, next]) drawn.current.add(slides[index]!.image);
  const goTo = (slideIndex: number) => {
    setActiveKey(slides[slideIndex]?.key);
    setFallback(slideIndex);
  };
  const move = (direction: -1 | 1) => {
    goTo((activeIndex + direction + slides.length) % slides.length);
  };

  return <section ref={section} className="home-spotlight" aria-roledescription="carousel" aria-label={t("home.spotlight")}
    onPointerEnter={() => { hovering.current = true; }}
    onPointerLeave={() => { hovering.current = false; }}>
    <div className="home-spotlight-slides"
      onPointerDown={(event) => {
        swipedAt.current = Number.NEGATIVE_INFINITY;
        const inside = event.clientX > EDGE_PX && event.clientX < window.innerWidth - EDGE_PX;
        touch.current = event.pointerType === "touch" && event.isPrimary && inside ? { x: event.clientX, y: event.clientY } : undefined;
      }}
      onPointerCancel={() => { touch.current = undefined; }}
      onPointerUp={(event) => {
        const from = touch.current;
        touch.current = undefined;
        if (!from || slides.length < 2) return;
        const x = event.clientX - from.x;
        if (Math.abs(x) < SWIPE_PX || Math.abs(x) < 1.5 * Math.abs(event.clientY - from.y)) return;
        swipedAt.current = Date.now();
        move(x < 0 ? 1 : -1);
      }}
      onClickCapture={(event) => {
        // The click that ends a swipe must not open the title. Some browsers send none, and a later
        // one is meant.
        if (Date.now() - swipedAt.current < SWIPE_CLICK_MS) { event.preventDefault(); event.stopPropagation(); }
        swipedAt.current = Number.NEGATIVE_INFINITY;
      }}>
      {slides.map((slide, slideIndex) => {
        const active = slideIndex === activeIndex;
        return <button key={slide.key} className={`home-spotlight-slide${active ? " active" : ""}`}
          aria-hidden={!active} tabIndex={active ? 0 : -1} aria-label={slide.title}
          onClick={() => { opened = slide.key; openHomeCard(slide.card, actions, resumePlays && slide.row === "resume"); }}>
          {drawn.current.has(slide.image) && <img src={slide.image} alt="" loading="eager" decoding="async"
            onError={() => setFailure((current) => ({ answers, urls: [...(current.answers === answers ? current.urls : []), slide.image] }))}/>}
          <span className="home-spotlight-copy">
            <strong>{slide.title}</strong>
            {slide.caption && <small>{slide.caption}</small>}
          </span>
        </button>;
      })}
    </div>
    {slides.length > 1 && <div className="home-spotlight-controls">
      <button type="button" className="home-spotlight-previous" aria-label={t("home.spotlightPrevious")} onClick={() => move(-1)}><ChevronLeft/></button>
      <button type="button" className="home-spotlight-toggle" aria-label={paused ? t("home.spotlightPlay") : t("home.spotlightPause")}
        aria-pressed={paused} onClick={() => setPaused((current) => !current)}>{paused ? <Play/> : <Pause/>}</button>
      <span className="home-spotlight-count">{activeIndex + 1} / {slides.length}</span>
      {slides.map((slide, slideIndex) => <button type="button" key={`dot:${slide.key}`}
        className={`home-spotlight-dot${slideIndex === activeIndex ? " active" : ""}`}
        aria-label={t("home.spotlightGoTo", { index: slideIndex + 1, count: slides.length })}
        aria-current={slideIndex === activeIndex ? "true" : undefined}
        onClick={() => goTo(slideIndex)}/>)}
      <button type="button" className="home-spotlight-next" aria-label={t("home.spotlightNext")} onClick={() => move(1)}><ChevronRight/></button>
    </div>}
  </section>;
}

import { useEffect, useRef } from "react";
import { reloadingPage } from "./app-update";
import { forgetPlaces, placesEdition, readPlace, samePlace, showPlace, type PagePlace } from "./page-places";

const MODALS = '[role="dialog"][aria-modal="true"],.player-overlay';
const MENUS = '[role="menu"],.browse-actions,.library-maintenance-actions.open';
const SETTLE_MS = 120;
/** A move the browser has not answered by now was cancelled by another one and never will be. */
const ANSWER_MS = 500;
/** How long a place brought back by Forward may take to show all of its levels. */
const ARRIVE_MS = 1500;
/** How long the page's frame stands still after a step; longer than any of its transitions. */
const STILL_MS = 500;

const visible = (node: Element) => node.checkVisibility ? node.checkVisibility() : node.getClientRects().length > 0;
const topmost = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].filter(visible).at(-1);
/** How many levels above the root the current history entry stands. */
const level = () => Number((history.state as { inside?: number | boolean } | null)?.inside ?? 0);

/** A page kept under another one still has its steps to take, though none of them can be seen. */
const counted = (control: HTMLElement) => {
  if (visible(control)) return true;
  const covered = control.closest("[data-covered]");
  if (!covered) return false;
  for (let node: HTMLElement | null = control; node && node !== covered; node = node.parentElement) {
    if (getComputedStyle(node).display === "none") return false;
  }
  return true;
};
/** `data-back` may say how many steps its control still has ahead; without a number it is one. */
const controlLevels = () => [...document.querySelectorAll<HTMLElement>("[data-back]")]
  .reduce((sum, control) => counted(control) ? sum + (Number(control.dataset.back) || 1) : sum, 0);
const layers = () => [...document.querySelectorAll<HTMLElement>(`${MODALS},${MENUS}`)].filter(visible).length;

const escape = (layer: HTMLElement) => {
  const focused = document.activeElement;
  (focused && layer.contains(focused) ? focused : layer)
    .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
};

/** The device's own Back -- Android's button, the browser's arrow, a swipe from the edge -- takes the
 *  step the page's back button or Escape would, and only leaves the application from its root.
 *
 *  Every level has a history entry of its own, so that the picture Safari shows during a swipe is
 *  the page Back leads to. With one entry for all of them it was the page the first one was opened
 *  from, held for three seconds whenever that page was much larger than the one returned to.
 *
 *  Entries are only ever added after a tap: browsers skip entries a page adds by itself. The levels
 *  are counted from what is on the page, and a count that turns out wrong is put right by moving to
 *  the entry that matches: Back still takes one step, only its picture may be of another page.
 *
 *  Forward shows again what Back closed. What stood on every entry is remembered until something else
 *  takes its place; windows, menus and the player are not, and Forward into one changes nothing.
 *
 *  `enabled` is undefined until it is known whether anybody is signed in. */
export function useSystemBack({ view, root, enabled, account, goRoot }: {
  view: string;
  /** The section the application is left from. */
  root: string;
  enabled: boolean | undefined;
  /** Whose pages are remembered: another account never gets them back. */
  account?: string | undefined;
  goRoot: () => void;
}) {
  const latest = useRef({ view, root, goRoot });
  latest.current = { view, root, goRoot };
  const check = useRef<() => void>(() => {});

  useEffect(() => {
    // The sign-in page has nowhere deeper to come back from.
    if (enabled === false && level() && !reloadingPage()) history.go(-level());
    if (!enabled) return;
    let tapped = false;
    /** Moves of this hook's own whose popstate has yet to come. */
    let ours = 0;
    /** The highest entry known to exist, so that one ahead can be returned to without adding it. */
    let highest = level();
    /** The entry stood on before the popstate being answered. */
    let at = level();
    let stepping = false;
    /** What stood on each entry, by its level. */
    let kept: (PagePlace | undefined)[] = [];
    let edition = placesEdition();
    const drop = () => {
      if (edition === placesEdition()) return;
      edition = placesEdition();
      kept = [];
    };
    let arriving = 0;
    const keep = (entry: number) => {
      if (!layers() && depth() === entry) kept[entry] = readPlace();
    };
    /** Another place on the same entry: what lay ahead of the old one does not lie ahead of this. */
    const review = () => {
      drop();
      const entry = level();
      if (ours || layers() || depth() !== entry) return;
      const before = kept[entry];
      if (before && !samePlace(before)) kept = kept.slice(0, entry);
      kept[entry] = readPlace();
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unanswered: ReturnType<typeof setTimeout> | undefined;
    const move = (by: number, again = true) => {
      if (reloadingPage()) { later(); return; }
      ours += 1;
      history.go(by);
      clearTimeout(unanswered);
      unanswered = setTimeout(() => {
        if (!ours) return;
        ours = 0;
        if (again && target() !== level()) move(target() - level(), false);
        else later();
      }, ANSWER_MS);
    };
    const depth = () => (latest.current.view !== latest.current.root ? 1 : 0) + controlLevels() + layers();
    /** The entry to stand on: the page's own level, or the nearest one there is. */
    const target = () => Math.min(depth(), highest);
    // Before the change is painted: Safari takes the picture of the page being left now.
    const enter = () => {
      if (!tapped || ours) return;
      for (let next = level() + 1, last = depth(); next <= last; next++) {
        history.pushState({ inside: next }, "");
        kept = kept.slice(0, next);
        highest = at = next;
      }
    };
    const match = () => {
      if (ours || target() === level()) return;
      if (target() < level() && performance.now() < arriving) { later(); return; }
      move(target() - level());
    };
    const settle = () => {
      timer = undefined;
      enter();
      match();
      review();
    };
    // Not put off by further changes: a page that keeps redrawing would never settle.
    const later = () => {
      enter();
      timer ??= setTimeout(settle, SETTLE_MS);
    };
    check.current = later;
    const onTap = () => {
      // The page's own back button is pressed for the viewer, who touched nothing.
      if (stepping) return;
      arriving = 0;
      keep(level());
      tapped = true;
      timer ??= setTimeout(settle, SETTLE_MS);
    };
    let still: ReturnType<typeof setTimeout> | undefined;
    const release = () => { clearTimeout(still); delete document.documentElement.dataset.historyStep; };
    /** A swipe has already shown the page it leads to in its final shape: a bar that slides into
     *  place once more after it reads as a flash. */
    const standStill = (change: () => void) => {
      release();
      document.documentElement.dataset.historyStep = "";
      change();
      still = setTimeout(release, STILL_MS);
    };
    const step = () => {
      const modal = topmost(MODALS);
      const menu = topmost(MENUS);
      const back = topmost("[data-back]");
      if (document.fullscreenElement) void document.exitFullscreen();
      else if (menu && (!modal || modal.contains(menu))) escape(menu);
      else if (modal) escape(modal);
      else if (back) back.click();
      else if (latest.current.view !== latest.current.root) latest.current.goRoot();
    };
    // Brought back from the browser's own cache: whatever was on its way then is gone.
    const onShow = (event: PageTransitionEvent) => { if (event.persisted) { ours = 0; later(); } };
    const onPop = () => {
      drop();
      const from = at;
      at = level();
      if (ours) ours -= 1;
      else if (at < from && depth() > at) {
        arriving = 0;
        keep(from);
        tapped = false;
        stepping = true;
        standStill(step);
        stepping = false;
        // When there is more to close than was counted, or a window stayed open, the entry is needed
        // at once: a second Back pressed right after the first must not leave the application.
        queueMicrotask(() => { if (target() > level()) match(); });
      } else if (at > from && !layers()) {
        const place = kept[at];
        if (place?.size) {
          keep(from);
          tapped = false;
          arriving = performance.now() + ARRIVE_MS;
          standStill(() => showPlace(place));
        }
      }
      later();
    };
    // Pages remember their own place; the browser's memory of an entry would scroll over it.
    const restoration = history.scrollRestoration;
    history.scrollRestoration = "manual";
    later();
    const observer = new MutationObserver(later);
    observer.observe(document.body, { childList: true, subtree: true });
    for (const type of ["keydown", "click"]) document.addEventListener(type, onTap, true);
    // A tap on the phone app's own bars, which lie over the page. Captured: asked before the page changes.
    window.addEventListener("stremio-offline-open", onTap, true);
    window.addEventListener("popstate", onPop);
    window.addEventListener("pageshow", onShow);
    return () => {
      clearTimeout(timer);
      clearTimeout(unanswered);
      release();
      history.scrollRestoration = restoration;
      observer.disconnect();
      for (const type of ["keydown", "click"]) document.removeEventListener(type, onTap, true);
      window.removeEventListener("stremio-offline-open", onTap, true);
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("pageshow", onShow);
      check.current = () => {};
      forgetPlaces();
    };
  }, [enabled, account]);

  // A view can change by hiding one section and showing another, with nothing added to the page.
  useEffect(() => { check.current(); });
}

import { useEffect, useRef } from "react";

const MODALS = '[role="dialog"][aria-modal="true"],.player-overlay';
const MENUS = '[role="menu"],.browse-actions,.library-maintenance-actions.open';
const SETTLE_MS = 120;
/** A move the browser has not answered by now was cancelled by another one and never will be. */
const ANSWER_MS = 500;

const visible = (node: Element) => node.checkVisibility ? node.checkVisibility() : node.getClientRects().length > 0;
const topmost = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].filter(visible).at(-1);
const inside = () => Boolean((history.state as { inside?: boolean } | null)?.inside);

const escape = (layer: HTMLElement) => {
  const focused = document.activeElement;
  (focused && layer.contains(focused) ? focused : layer)
    .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
};

/** The device's own Back -- Android's button, the browser's arrow, a swipe from the edge -- takes the
 *  step the page's back button or Escape would, and only leaves the application from its root.
 *
 *  Anywhere but at the root the page stands on one history entry of its own. Back leaves that entry,
 *  the page takes its step and goes forward to the same entry again, so it never has to know how many
 *  steps there are. The entry is only ever added after a tap: browsers skip entries a page adds by
 *  itself, but not a way forward to one that is already there.
 *
 *  `enabled` is undefined until it is known whether anybody is signed in. */
export function useSystemBack({ view, root, enabled, goRoot }: {
  view: string;
  /** The section the application is left from. */
  root: string;
  enabled: boolean | undefined;
  goRoot: () => void;
}) {
  const latest = useRef({ view, root, goRoot });
  latest.current = { view, root, goRoot };
  const check = useRef<() => void>(() => {});

  useEffect(() => {
    // The sign-in page has nowhere deeper to come back from.
    if (enabled === false && inside()) history.back();
    if (!enabled) return;
    let tapped = false;
    /** Moves of this hook's own whose popstate has yet to come. */
    let ours = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let unanswered: ReturnType<typeof setTimeout> | undefined;
    const move = (by: 1 | -1, again = true) => {
      ours += 1;
      history.go(by);
      clearTimeout(unanswered);
      unanswered = setTimeout(() => {
        if (!ours) return;
        ours = 0;
        if (by === 1 && again && !inside() && deeper()) move(1, false);
        else later();
      }, ANSWER_MS);
    };
    const deeper = () => latest.current.view !== latest.current.root || Boolean(topmost(`${MODALS},${MENUS},[data-back]`));
    // Before the change is painted: Safari shows the picture it takes now during a swipe back.
    const enter = () => {
      if (tapped && !ours && !inside() && deeper()) history.pushState({ inside: true }, "");
    };
    const settle = () => {
      timer = undefined;
      enter();
      if (!ours && inside() && !deeper()) move(-1);
    };
    // Not put off by further changes: a page that keeps redrawing would never settle.
    const later = () => {
      enter();
      timer ??= setTimeout(settle, SETTLE_MS);
    };
    check.current = later;
    const onTap = () => {
      tapped = true;
      timer ??= setTimeout(settle, SETTLE_MS);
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
      if (ours) ours -= 1;
      else if (!inside() && deeper()) {
        // At once, so that a second Back pressed right after the first finds the entry again.
        move(1);
        step();
        tapped = false;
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
    window.addEventListener("popstate", onPop);
    window.addEventListener("pageshow", onShow);
    return () => {
      clearTimeout(timer);
      clearTimeout(unanswered);
      history.scrollRestoration = restoration;
      observer.disconnect();
      for (const type of ["keydown", "click"]) document.removeEventListener(type, onTap, true);
      window.removeEventListener("popstate", onPop);
      window.removeEventListener("pageshow", onShow);
      check.current = () => {};
    };
  }, [enabled]);

  // A view can change by hiding one section and showing another, with nothing added to the page.
  useEffect(() => { check.current(); });
}

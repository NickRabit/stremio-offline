import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

/** The actions hanging from a tile's right edge. They may be wider than the tile, so in the
 *  leftmost column they open rightwards instead of running past the page. Escape and a click
 *  outside the tile close them, as they close every other menu. */
export function TileMenu({ className, role, onClose, children }: { className?: string; role?: "menu"; onClose: () => void; children: ReactNode }) {
  const menu = useRef<HTMLSpanElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const tile = menu.current?.parentElement;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector("[aria-modal=true]")) return;
      // The page behind has its own Escape; this one belongs to the menu.
      event.stopPropagation();
      close.current();
      (tile?.querySelector<HTMLElement>("button.browse-menu,:scope>button[aria-haspopup]") ?? tile?.closest<HTMLElement>("button"))?.focus();
    };
    const onOutside = (event: MouseEvent) => { if (!tile?.contains(event.target as Node)) close.current(); };
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("click", onOutside, true);
    return () => { document.removeEventListener("keydown", onKey, true); document.removeEventListener("click", onOutside, true); };
  }, []);
  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    const place = () => {
      element.classList.remove("browse-actions-start");
      const bound = element.closest(".browse-panel, .home-row, main") ?? document.documentElement;
      if (element.getBoundingClientRect().left < bound.getBoundingClientRect().left) element.classList.add("browse-actions-start");
    };
    place();
    // Opened on a tile at the bottom edge, all of it would lie below what is seen.
    element.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    // The title chips arrive after the menu opens and widen it, so it is placed again whenever it grows.
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(place);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <span ref={menu} role={role} className={className ? `browse-actions ${className}` : "browse-actions"} onClick={(event) => event.stopPropagation()}>{children}</span>;
}

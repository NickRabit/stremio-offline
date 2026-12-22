import { useLayoutEffect, useRef, type ReactNode } from "react";

/** The actions hanging from a tile's right edge. They may be wider than the tile, so in the
 *  leftmost column they open rightwards instead of running past the page. */
export function TileMenu({ className, children }: { className?: string; children: ReactNode }) {
  const menu = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    const place = () => {
      element.classList.remove("browse-actions-start");
      const bound = element.closest(".browse-panel, .home-row, main") ?? document.documentElement;
      if (element.getBoundingClientRect().left < bound.getBoundingClientRect().left) element.classList.add("browse-actions-start");
    };
    place();
    // The title chips arrive after the menu opens and widen it, so it is placed again whenever it grows.
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(place);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  return <span ref={menu} className={className ? `browse-actions ${className}` : "browse-actions"} onClick={(event) => event.stopPropagation()}>{children}</span>;
}

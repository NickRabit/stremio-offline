import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";

export interface FolderScrollOptions {
  path: string;
  /** The path of the listing on screen; it trails `path` while the folder loads. */
  loadedPath: string | undefined;
  /** False while something else owns the scroller: another view, an open detail, a jump to a tile. */
  active: boolean;
  scroller: RefObject<HTMLElement | null>;
  /** Where the listing stood last. Read instead of the element, which a new listing may have clamped. */
  position: () => number;
  /** Rows on screen, and whether more follow: standing at the end of the listing loads them. */
  rows?: number;
  more?: boolean;
}

/** A folder opens at its top, and climbing back lands where its parent was left. The listing is one
 *  element for every folder, so without this the next folder keeps the offset of the last one. */
export function useFolderScroll({ path, loadedPath, active, scroller, position, rows, more }: FolderScrollOptions): {
  forget: () => void;
  /** Notes where the listing stands, for a jump elsewhere that resets the offset first. */
  leave: () => void;
  /** The next folder opens this far down: it is returned to, not entered. */
  arrive: (path: string, top: number) => void;
} {
  const left = useRef(new Map<string, number>());
  const previous = useRef(path);
  const wanted = useRef<number | null>(null);
  const noted = useRef<number | null>(null);
  /** Where the last attempt ended up while the listing is still shorter than the offset it wants. */
  const reached = useRef<number | null>(null);
  const expected = useRef<{ path: string; top: number } | null>(null);

  useLayoutEffect(() => {
    const from = previous.current;
    if (from === path) return;
    previous.current = path;
    const back = path === "" || from.startsWith(`${path}/`) || (path.startsWith(":") && from !== "");
    if (!back) left.current.set(from, noted.current ?? position());
    noted.current = null;
    reached.current = null;
    const arrived = expected.current?.path === path ? expected.current.top : null;
    expected.current = null;
    wanted.current = active ? arrived ?? (back ? left.current.get(path) ?? 0 : 0) : null;
  }, [path]);

  useLayoutEffect(() => {
    const pane = scroller.current;
    if (wanted.current === null || !active || loadedPath !== path) return;
    // Someone who scrolls while the pages load has chosen another place.
    const moved = pane !== null && reached.current !== null && Math.abs(pane.scrollTop - reached.current) > 1;
    if (pane && !moved) {
      pane.scrollTop = wanted.current;
      if (pane.scrollTop < wanted.current - 1 && more) { reached.current = pane.scrollTop; return; }
    }
    wanted.current = null;
    reached.current = null;
  }, [path, loadedPath, active, rows]);

  return {
    forget: useCallback(() => left.current.clear(), []),
    leave: useCallback(() => { noted.current = position(); }, []),
    arrive: useCallback((target, top) => { expected.current = { path: target, top }; }, []),
  };
}

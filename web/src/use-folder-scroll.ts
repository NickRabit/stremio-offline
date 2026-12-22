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
}

/** A folder opens at its top, and climbing back lands where its parent was left. The listing is one
 *  element for every folder, so without this the next folder keeps the offset of the last one. */
export function useFolderScroll({ path, loadedPath, active, scroller, position }: FolderScrollOptions): { forget: () => void } {
  const left = useRef(new Map<string, number>());
  const previous = useRef(path);
  const wanted = useRef<number | null>(null);

  useLayoutEffect(() => {
    const from = previous.current;
    if (from === path) return;
    previous.current = path;
    const back = path === "" || from.startsWith(`${path}/`) || (path.startsWith(":") && from !== "");
    if (!back) left.current.set(from, position());
    wanted.current = active ? (back ? left.current.get(path) ?? 0 : 0) : null;
  }, [path]);

  useLayoutEffect(() => {
    if (wanted.current === null || !active || loadedPath !== path) return;
    if (scroller.current) scroller.current.scrollTop = wanted.current;
    wanted.current = null;
  }, [path, loadedPath, active]);

  return { forget: useCallback(() => left.current.clear(), []) };
}

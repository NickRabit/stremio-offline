import { holdPicture } from "./held-pictures";
import { remoteMosaicArtwork } from "./remote-artwork";
import type { BrowseItem, TileShape } from "./types";

/** How many posters one idle pass may warm, and how many of them load at once. */
export const PRELOAD_POSTER_LIMIT = 20;
export const PRELOAD_CONCURRENCY = 4;

/** The distinct picture addresses on a page of browse rows, in listing order and capped.
 *  A composed fan is one picture; without it the posters of the row are what the tile draws.
 *  Duplicates and rows with no picture are ignored, so the same poster is fetched once. */
export function posterUrls(items: BrowseItem[], limit = PRELOAD_POSTER_LIMIT, shape: TileShape = "poster"): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (url: string | undefined) => {
    if (!url || seen.has(url) || urls.length >= limit) return;
    seen.add(url);
    urls.push(url);
  };
  for (const item of items) {
    // A library's own tile is always upright.
    const fan = item.kind === "library" || item.kind === "folder" ? remoteMosaicArtwork(item.mosaic, item.kind === "library" ? "poster" : shape) : undefined;
    if (fan) { add(fan); continue; }
    if (item.kind !== "file") for (const poster of item.posters ?? []) add(poster);
    if (item.kind !== "series") add(item.poster);
  }
  return urls;
}

export interface PreloadOptions {
  signal?: AbortSignal;
  /** Injected so a test can count loads and hold them open. Defaults to an `Image` probe. */
  load?: (url: string) => Promise<void>;
  limit?: number;
  concurrency?: number;
  shape?: TileShape;
}

/** Fetches one picture through an `Image`, which fills the browser's cache for when the tile
 *  renders. A failure (a broken picture, a refused request) is not an error here. */
const loadPoster = (url: string, signal?: AbortSignal): Promise<void> =>
  new Promise<void>((resolve) => {
    const image = new Image();
    const settle = () => {
      signal?.removeEventListener("abort", abort);
      image.onload = null;
      image.onerror = null;
      resolve();
    };
    const abort = () => { image.src = ""; settle(); };
    image.onload = () => { settle(); holdPicture(url, image); };
    image.onerror = settle;
    if (signal?.aborted) { settle(); return; }
    signal?.addEventListener("abort", abort, { once: true });
    image.src = url;
  });

/** Warms the pictures the library is about to draw, at most `limit` of them and never more
 *  than `concurrency` at once. Only the request in flight when `signal` aborts is left to
 *  finish; nothing else is started. Never throws. */
export async function preloadLibraryPosters(items: BrowseItem[], options: PreloadOptions = {}): Promise<void> {
  const { signal, load, limit = PRELOAD_POSTER_LIMIT, concurrency = PRELOAD_CONCURRENCY, shape } = options;
  const urls = posterUrls(items, limit, shape);
  if (!urls.length) return;
  const fetchOne = load ?? ((url: string) => loadPoster(url, signal));
  let next = 0;
  const worker = async () => {
    while (!signal?.aborted) {
      const url = urls[next++];
      if (!url) return;
      await fetchOne(url).catch(() => undefined);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, worker));
}

/** Runs `task` once the browser is idle, or after `timeoutMs` at the latest. Returns a
 *  canceller. Browsers without `requestIdleCallback` fall back to the timeout. */
export function scheduleIdle(task: () => void, timeoutMs = 2000): () => void {
  if (typeof window !== "undefined" && typeof window.requestIdleCallback === "function") {
    const handle = window.requestIdleCallback(() => task(), { timeout: timeoutMs });
    return () => window.cancelIdleCallback(handle);
  }
  const timer = setTimeout(task, timeoutMs);
  return () => clearTimeout(timer);
}

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { BrowseResult, LibrarySort, TitleStatus } from "./types";

export interface LibraryBrowseOptions {
  ready: boolean;
  active: boolean;
  applied: boolean;
  path: string;
  query: string;
  sort: LibrarySort;
  desc: boolean;
  unconfirmed: boolean;
  status?: TitleStatus;
  groupSeries: boolean;
  series?: number;
  scanEpoch: number;
  fail(error: unknown): void;
}

export interface LibraryBrowse {
  browse: BrowseResult | null;
  busy: boolean;
  /** The listing on screen could not be read, which is not the same as an empty library. */
  failed: boolean;
  load(target?: string, skip?: number): Promise<void>;
  refresh(limit: number): Promise<void>;
  location(): string;
}

/** The most rows one answer carries; the server cuts a larger request down to it. */
const MAX_PAGE = 120;

export function useLibraryBrowse(options: LibraryBrowseOptions): LibraryBrowse {
  const { ready, active, applied, path, query, sort, desc, unconfirmed, status, groupSeries, series, scanEpoch, fail } = options;
  const [browse, setBrowse] = useState<BrowseResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const browseRequest = useRef(0);
  // Bumped whenever a load lands; a refresh started before that would otherwise drop an appended page.
  const browseApplied = useRef(0);
  const loaded = useRef(0);
  loaded.current = browse?.items.length ?? 0;
  const browseLocation = useRef("");
  const browseSeed = useRef(String(Date.now()));
  browseLocation.current = JSON.stringify([path, query, sort, desc, unconfirmed, status, groupSeries, series]);

  const load = useCallback(async (target = path, skip = 0) => {
    const request = ++browseRequest.current;
    const wanted = JSON.stringify([target, query, sort, desc, unconfirmed, status, groupSeries, series]);
    setBusy(true);
    setFailed(false);
    try {
      const options = { skip, limit: 60, sort, order: desc ? "desc" : "asc", seed: browseSeed.current };
      // Favorites include entries from the entire library tree.
      const page = target === ":favorites"
        ? await api.favorites(options)
        : await api.browse({ ...options, path: target, query, unconfirmed, ...(status ? { status } : {}), ...(groupSeries ? { groupSeries } : {}), ...(series === undefined ? {} : { series }) });
      if (request !== browseRequest.current || wanted !== browseLocation.current) return;
      browseApplied.current += 1;
      setBrowse((previous) => skip && previous ? { ...page, items: [...previous.items, ...page.items] } : page);
    } catch (error) {
      if (request !== browseRequest.current || wanted !== browseLocation.current) return;
      setFailed(true);
      fail(error);
    }
    finally { if (request === browseRequest.current) setBusy(false); }
  }, [path, query, sort, desc, unconfirmed, status, groupSeries, series, fail]);

  const refresh = useCallback(async (limit: number) => {
    const location = JSON.stringify([path, query, sort, desc, unconfirmed, status, groupSeries, series]);
    if (location !== browseLocation.current) return;
    const request = browseRequest.current;
    const landed = browseApplied.current;
    try {
      const wanted = Math.max(60, limit, loaded.current);
      const read = (skip: number) => {
        const options = { ...(skip ? { skip } : {}), limit: Math.min(MAX_PAGE, wanted - skip), sort, order: desc ? "desc" : "asc", seed: browseSeed.current };
        return path === ":favorites"
          ? api.favorites(options)
          : api.browse({ ...options, path, query, unconfirmed, ...(status ? { status } : {}), ...(groupSeries ? { groupSeries } : {}), ...(series === undefined ? {} : { series }) });
      };
      const page = await read(0);
      let items = page.items;
      let pending = page.pending;
      while (items.length < Math.min(wanted, page.total)) {
        if (location !== browseLocation.current || request !== browseRequest.current || landed !== browseApplied.current) return;
        const next = await read(items.length);
        if (!next.items.length) break;
        items = [...items, ...next.items];
        pending ||= next.pending;
      }
      if (location === browseLocation.current && request === browseRequest.current
        && landed === browseApplied.current) { setBrowse({ ...page, items, pending }); setFailed(false); }
    } catch { /* Artwork refresh is optional. */ }
  }, [path, query, sort, desc, unconfirmed, status, groupSeries, series]);

  const location = useCallback(() => browseLocation.current, []);

  // The first listing waits for that apply: an account that sorts by size must not see the
  // name order first and then watch it jump.
  useEffect(() => {
    if (!ready || !active || !applied) return;
    void load(path);
  }, [ready, active, applied, path, query, sort, desc, unconfirmed, status, groupSeries, series, scanEpoch]);

  // Artwork is finished in the background; once it is ready the page refreshes itself.
  // Asking once was not enough: a poster fetched from a catalogue takes longer than a
  // second, and the answer still said "pending", which left the tile bare until the user
  // reloaded the page. The wait doubles instead, and gives up rather than polling forever
  // over a file that will never produce a thumbnail.
  const artworkPolls = useRef(0);
  useEffect(() => { artworkPolls.current = 0; }, [path, query, sort, desc, unconfirmed, status, groupSeries, series, scanEpoch]);
  useEffect(() => {
    if (!active || !browse?.pending) return;
    const attempt = artworkPolls.current;
    if (attempt >= 8) return;
    // Only as many entries as are already loaded are refreshed, so the list does not scroll back.
    const loaded = browse.items.length;
    let timer: ReturnType<typeof setTimeout>;
    const wait = () => {
      timer = setTimeout(() => {
        if (document.hidden) return wait();
        artworkPolls.current = attempt + 1;
        void refresh(loaded);
      }, Math.min(8000, 1000 * 2 ** attempt));
    };
    wait();
    return () => clearTimeout(timer);
  }, [active, browse, path, query, sort, desc, unconfirmed, status, groupSeries, series]);

  return { browse, busy, failed, load, refresh, location };
}

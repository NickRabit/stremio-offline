import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { BrowseItem, BrowseResult, LibrarySort, TitleStatus } from "./types";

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
  /** Repeats the read that failed: the next page, or the listing itself. */
  retry(): Promise<void>;
  location(): string;
  /** Takes the libraries read ahead, to be drawn until the first listing answers. */
  prime(page: BrowseResult): void;
}

const PAGE = 60;
/** The most rows one answer carries; the server cuts a larger request down to it. */
const MAX_PAGE = 120;
/** How long typing in the filter has to rest before the listing is read. */
const FILTER_REST_MS = 200;

/** A folder that changed between two pages shifts its rows, and the seam then repeats one. */
const withoutRepeats = (items: BrowseItem[]) => {
  const seen = new Set<string>();
  return items.filter((item) => !seen.has(item.path) && Boolean(seen.add(item.path)));
};

export function useLibraryBrowse(options: LibraryBrowseOptions): LibraryBrowse {
  const { ready, active, applied, path, query, sort, desc, unconfirmed, status, groupSeries, series, scanEpoch, fail } = options;
  const [browse, setBrowse] = useState<BrowseResult | null>(null);
  const [ahead, setAhead] = useState<BrowseResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  /** Which read `failed` speaks of. */
  const failedRead = useRef<"listing" | "page">("listing");
  const browseRequest = useRef(0);
  // Bumped whenever a load lands; a refresh started before that would otherwise drop an appended page.
  const browseApplied = useRef(0);
  const loaded = useRef(0);
  loaded.current = browse?.items.length ?? 0;
  const rows = useRef<BrowseItem[]>([]);
  rows.current = browse?.items ?? [];
  const total = useRef(0);
  total.current = browse?.total ?? 0;
  const browseLocation = useRef("");
  const browseSeed = useRef(String(Date.now()));
  browseLocation.current = JSON.stringify([path, query, sort, desc, unconfirmed, status, groupSeries, series]);

  /** The listing the rows on screen belong to; empty while there are none. */
  const shown = useRef("");

  const read = useCallback((target: string, skip: number, limit: number) => {
    const options = { skip, limit, sort, order: desc ? "desc" as const : "asc" as const, seed: browseSeed.current };
    // Favorites include entries from the entire library tree.
    return target === ":favorites"
      ? api.favorites(options)
      : api.browse({ ...options, path: target, query, unconfirmed, ...(status ? { status } : {}), ...(groupSeries ? { groupSeries } : {}), ...(series === undefined ? {} : { series }) });
  }, [query, sort, desc, unconfirmed, status, groupSeries, series]);

  /** The first `count` rows, in as many answers as that takes. */
  const readRows = useCallback(async (target: string, count: number): Promise<BrowseResult> => {
    const first = await read(target, 0, Math.min(MAX_PAGE, count));
    const end = Math.min(count, first.total);
    const rest: Array<Promise<BrowseResult>> = [];
    for (let skip = first.items.length; first.items.length && skip < end; skip += MAX_PAGE) rest.push(read(target, skip, Math.min(MAX_PAGE, end - skip)));
    const pages = [first, ...await Promise.all(rest)];
    return { ...first, items: withoutRepeats(pages.flatMap((page) => page.items)), pending: pages.some((page) => page.pending) };
  }, [read]);

  /** Everything on screen with the next page after it. */
  const readNext = useCallback(async (target: string, skip: number): Promise<BrowseResult> => {
    const before = rows.current;
    const next = await read(target, skip, PAGE);
    const joined = withoutRepeats([...before, ...next.items]);
    // A repeated row or another total means the folder changed: rows may be missing, so all are read again.
    const page = joined.length < before.length + next.items.length || next.total !== total.current
      ? await readRows(target, before.length + PAGE)
      : { ...next, items: joined };
    // With nothing gained the listing ends here, or the same page would be asked for without end.
    return page.items.length > before.length ? page : { ...page, total: page.items.length };
  }, [read, readRows]);

  const load = useCallback(async (target = path, skip = 0) => {
    const wanted = JSON.stringify([target, query, sort, desc, unconfirmed, status, groupSeries, series]);
    // An action that finished after the viewer moved on must not disturb what is open now.
    if (wanted !== browseLocation.current) return;
    const same = shown.current === wanted;
    // The next page of a listing that is not on screen yet would land under another one's rows.
    if (skip && !same) return;
    const request = ++browseRequest.current;
    setBusy(true);
    setFailed(false);
    try {
      // Reading the same listing again keeps its length, or the place in it would be lost.
      const page = skip ? await readNext(target, skip) : await readRows(target, same ? Math.max(PAGE, loaded.current) : PAGE);
      if (request !== browseRequest.current || wanted !== browseLocation.current) return;
      browseApplied.current += 1;
      shown.current = wanted;
      setBrowse(page);
    } catch (error) {
      if (request !== browseRequest.current || wanted !== browseLocation.current) return;
      failedRead.current = skip ? "page" : "listing";
      setFailed(true);
      if (!same) { shown.current = ""; setBrowse(null); }
      fail(error);
    }
    finally { if (request === browseRequest.current) setBusy(false); }
  }, [path, query, sort, desc, unconfirmed, status, groupSeries, series, readNext, readRows, fail]);

  const refresh = useCallback(async (limit: number) => {
    const location = JSON.stringify([path, query, sort, desc, unconfirmed, status, groupSeries, series]);
    if (location !== browseLocation.current) return;
    const request = browseRequest.current;
    const landed = browseApplied.current;
    try {
      const page = await readRows(path, Math.max(PAGE, limit, loaded.current));
      if (location === browseLocation.current && request === browseRequest.current
        && landed === browseApplied.current) { shown.current = location; setBrowse(page);
        // The rows on screen say nothing about the page after them.
        if (failedRead.current === "listing") setFailed(false);
      }
    } catch { /* Artwork refresh is optional. */ }
  }, [path, query, sort, desc, unconfirmed, status, groupSeries, series, readRows]);

  const retry = useCallback(() => load(path, failedRead.current === "page" ? loaded.current : 0), [load, path]);

  const location = useCallback(() => browseLocation.current, []);

  // Libraries keep their own order whatever the sort; other rows could jump when the listing comes.
  const prime = useCallback((page: BrowseResult) => {
    if (page.items.length === page.total && page.items.every((item) => item.kind === "library")) setAhead(page);
  }, []);
  useEffect(() => { if (!ready) setAhead(null); }, [ready]);
  const first = !browse && !failed && applied && !path && !query && !unconfirmed && !status && series === undefined ? ahead : null;

  const readQuery = useRef(query);
  // The first listing waits for that apply: an account that sorts by size must not see the
  // name order first and then watch it jump.
  useEffect(() => {
    if (!ready || !active || !applied) return;
    const typing = query !== "" && query !== readQuery.current;
    readQuery.current = query;
    if (!typing) { void load(path); return; }
    const timer = setTimeout(() => void load(path), FILTER_REST_MS);
    return () => clearTimeout(timer);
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

  return { browse: browse ?? first, busy, failed, load, refresh, retry, location, prime };
}

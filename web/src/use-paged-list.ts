import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

export interface Page<T> {
  items: T[];
  total: number;
  syncedAt?: string;
}

export interface PagedList<T, F> {
  items: T[];
  total: number;
  syncedAt?: string;
  busy: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  /** The last first-page read failed, so an empty list says nothing about what is stored. */
  failed: boolean;
  /** Re-reads the first page of the current filter, keeping the cards until it lands. */
  refresh: () => Promise<void>;
  /** Asks for the next page of the current filter; ignored while one is outstanding. */
  loadMore: () => Promise<void>;
}

const NO_ITEMS: never[] = [];
/** When a list with incomplete cards is read again: the server looks the rest up meanwhile. */
const COMPLETE_AFTER_MS = [2_000, 5_000, 12_000];

interface StoredList<T, F> {
  filter: F;
  items: T[];
  total: number;
  syncedAt?: string;
  busy: boolean;
  loadingMore: boolean;
  active: boolean;
  failed: boolean;
}

export function usePagedList<T, F>(options: {
  filter: F;
  active: boolean;
  fetchPage: (filter: F, skip: number) => Promise<Page<T>>;
  onError: (error: unknown) => void;
  /** Names a card, so that a page read after the list moved draws none of them twice. */
  keyOf?: (item: T) => string;
  /** A card the server answered before it had everything, such as its pictures. */
  incomplete?: (item: T) => boolean;
}): PagedList<T, F> {
  const { filter, active } = options;
  const [stored, setStored] = useState<StoredList<T, F>>(() => ({
    filter,
    items: [],
    total: 0,
    syncedAt: undefined,
    busy: active,
    loadingMore: false,
    active,
    failed: false,
  }));
  const storedRef = useRef(stored);
  storedRef.current = stored;
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const activeRef = useRef(active);
  activeRef.current = active;
  const fetchPageRef = useRef(options.fetchPage);
  fetchPageRef.current = options.fetchPage;
  const onErrorRef = useRef(options.onError);
  onErrorRef.current = options.onError;
  const keyOfRef = useRef(options.keyOf);
  keyOfRef.current = options.keyOf;
  const incompleteRef = useRef(options.incomplete);
  incompleteRef.current = options.incomplete;
  const completions = useRef(0);
  const completionTimer = useRef<number>(undefined);
  const unique = (items: T[]): T[] => {
    const keyOf = keyOfRef.current;
    return keyOf ? [...new Map(items.map((item) => [keyOf(item), item])).values()] : items;
  };
  const movedRef = useRef(false);
  const generationRef = useRef(0);
  const loadMoreGenerationRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      generationRef.current += 1;
    };
  }, []);

  const firstPage = useCallback((wantedFilter: F, keepItems: boolean, quiet = false): Promise<void> => {
    if (!activeRef.current) return Promise.resolve();
    // The reader's own reading takes the place of the one planned for the pictures.
    clearTimeout(completionTimer.current);
    const generation = ++generationRef.current;
    loadMoreGenerationRef.current = null;
    const shown = storedRef.current;
    // A refresh re-reads as many cards as are on screen, so removing one does not cut the list
    // back to its first page and throw the reader's scroll position away.
    const target = keepItems && Object.is(shown.filter, wantedFilter) ? shown.items.length : 0;
    const read = async (): Promise<Page<T>> => {
      const first = await fetchPageRef.current(wantedFilter, 0);
      let items = unique(first.items);
      let total = first.total;
      let consumed = first.items.length;
      while (items.length < target && consumed < total && generation === generationRef.current) {
        const next = await fetchPageRef.current(wantedFilter, consumed);
        if (!next.items.length) break;
        consumed += next.items.length;
        items = unique([...items, ...next.items]);
        total = next.total;
      }
      return { items, total, syncedAt: first.syncedAt };
    };
    setStored((current) => ({
      filter: wantedFilter,
      items: keepItems && Object.is(current.filter, wantedFilter) ? current.items : [],
      total: keepItems && Object.is(current.filter, wantedFilter) ? current.total : 0,
      syncedAt: keepItems && Object.is(current.filter, wantedFilter) ? current.syncedAt : undefined,
      busy: true,
      loadingMore: false,
      active: true,
      failed: false,
    }));
    return read().then(
      (page) => {
        if (!mountedRef.current || generation !== generationRef.current) return;
        setStored((current) => {
          if (!mountedRef.current || generation !== generationRef.current) return current;
          return {
            filter: wantedFilter,
            items: page.items,
            total: page.total,
            syncedAt: page.syncedAt,
            busy: false,
            loadingMore: false,
            active: true,
            failed: false,
          };
        });
      },
      (error: unknown) => {
        if (!mountedRef.current || generation !== generationRef.current) return;
        if (!quiet) onErrorRef.current(error);
        setStored((current) => {
          if (!mountedRef.current || generation !== generationRef.current) return current;
          return { ...current, busy: false, loadingMore: false, active: true, failed: !quiet };
        });
      },
    );
  }, []);

  useLayoutEffect(() => {
    const generation = ++generationRef.current;
    loadMoreGenerationRef.current = null;
    if (!active) {
      setStored((current) => ({ ...current, busy: false, loadingMore: false, active: false }));
      return;
    }
    completions.current = 0;
    void firstPage(filter, false);
    return () => {
      if (generationRef.current === generation) generationRef.current += 1;
    };
  }, [filter, active, firstPage]);

  useEffect(() => {
    const delay = COMPLETE_AFTER_MS[completions.current];
    if (!active || delay === undefined || stored.busy || stored.loadingMore) return;
    if (!incompleteRef.current || !stored.items.some(incompleteRef.current)) return;
    clearTimeout(completionTimer.current);
    const timer = completionTimer.current = window.setTimeout(() => {
      completions.current += 1;
      void firstPage(filterRef.current, true, true);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [active, stored.busy, stored.loadingMore, stored.items, firstPage]);

  useEffect(() => {
    if (!movedRef.current || stored.busy || stored.loadingMore) return;
    movedRef.current = false;
    if (active) void firstPage(filterRef.current, true, true);
  }, [active, stored, firstPage]);

  const refresh = useCallback(() => firstPage(filterRef.current, true), [firstPage]);

  const loadMore = useCallback((): Promise<void> => {
    const wantedFilter = filterRef.current;
    const current = storedRef.current;
    const generation = generationRef.current;
    if (
      !activeRef.current
      || !Object.is(current.filter, wantedFilter)
      || !current.active
      || current.busy
      || current.loadingMore
      || loadMoreGenerationRef.current !== null
      || current.items.length >= current.total
    ) return Promise.resolve();
    clearTimeout(completionTimer.current);
    loadMoreGenerationRef.current = generation;
    const skip = current.items.length;
    setStored((value) => ({ ...value, loadingMore: true }));
    return fetchPageRef.current(wantedFilter, skip).then(
      (page) => {
        if (!mountedRef.current || generation !== generationRef.current) return;
        loadMoreGenerationRef.current = null;
        setStored((value) => {
          if (!mountedRef.current || generation !== generationRef.current) return value;
          return {
            ...value,
            items: unique([...value.items, ...page.items]),
            total: page.total,
            syncedAt: page.syncedAt,
            loadingMore: false,
          };
        });
        // The list moved between the two pages: a card may be missing above, and the next page
        // would be counted from the wrong place.
        if (keyOfRef.current && (page.total !== current.total
          || unique([...current.items, ...page.items]).length < current.items.length + page.items.length)) {
          movedRef.current = true;
        }
      },
      (error: unknown) => {
        if (!mountedRef.current || generation !== generationRef.current) return;
        loadMoreGenerationRef.current = null;
        onErrorRef.current(error);
        setStored((value) => {
          if (!mountedRef.current || generation !== generationRef.current) return value;
          return { ...value, loadingMore: false };
        });
      },
    );
  }, []);

  const owned = Object.is(stored.filter, filter);
  const current = owned && (stored.active || !active);
  const items: T[] = current ? stored.items : NO_ITEMS;
  const total = current ? stored.total : 0;
  return {
    items,
    total,
    syncedAt: current ? stored.syncedAt : undefined,
    busy: active && (!current || stored.busy),
    loadingMore: active && current && stored.loadingMore,
    hasMore: items.length < total,
    failed: active && current && stored.failed,
    refresh,
    loadMore,
  };
}

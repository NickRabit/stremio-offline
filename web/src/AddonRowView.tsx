import { useEffect, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Film } from "lucide-react";
import { api } from "./api";
import { t, useI18n } from "./i18n";
import { TileArt } from "./TileArt";
import { uiScale } from "./ui-scale";
import type { Meta, RelatedTitle, TitleRow } from "./types";

export type RowShape = NonNullable<TitleRow["shape"]>;

export function sharedPosterShape(metas: readonly Meta[]): RowShape | undefined {
  const first = (metas[0] as (Meta & { posterShape?: unknown }) | undefined)?.posterShape;
  if (first !== "landscape" && first !== "square") return undefined;
  return metas.every((meta) => (meta as Meta & { posterShape?: unknown }).posterShape === first) ? first : undefined;
}

export function relatedTitleFromMeta(meta: Meta): RelatedTitle | undefined {
  if (meta.type !== "movie" && meta.type !== "series") return undefined;
  return {
    type: meta.type,
    id: meta.id,
    name: meta.name,
    ...(meta.poster ? { poster: meta.poster } : {}),
    ...(meta.releaseInfo ? { year: meta.releaseInfo } : {}),
  };
}

const itemKey = (title: Pick<RelatedTitle, "type" | "id">) => `${title.type}:${title.id}`;

interface CachedRow {
  items: RelatedTitle[];
  nextSkip: number;
  hasMore: boolean;
  shape?: RowShape;
}

const ROW_CACHE_LIMIT = 4;
const rowCache = new Map<string, CachedRow>();

function rowCacheKey(row: TitleRow, currentTitle?: Pick<RelatedTitle, "type" | "id">): string | undefined {
  const more = row.more;
  if (!more) return undefined;
  const extra = Object.entries(more.extra).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  return JSON.stringify([more.addon, more.type, more.catalog, extra, currentTitle?.type ?? null, currentTitle?.id ?? null]);
}

function cacheRow(key: string, value: CachedRow): void {
  rowCache.delete(key);
  rowCache.set(key, value);
  while (rowCache.size > ROW_CACHE_LIMIT) {
    const oldest = rowCache.keys().next().value;
    if (oldest === undefined) break;
    rowCache.delete(oldest);
  }
}

/** The heading a row carries on the detail and in its grid. */
export function addonRowHeading(row: Pick<TitleRow, "kind" | "name">): string {
  return row.kind === "related" ? t("detail.related") : t(`detail.row.${row.kind}`, { name: row.name });
}

export function AddonRowView({ row, currentTitle, sourceName, initialScroll, onBack, onOpenTitle }: {
  row: TitleRow;
  currentTitle?: Pick<RelatedTitle, "type" | "id">;
  /** The title the row belongs to: the breadcrumb step back to its detail. */
  sourceName?: string;
  initialScroll?: number;
  onBack: () => void;
  onOpenTitle: (title: RelatedTitle) => void;
}) {
  useI18n();
  const more = row.more;
  const currentKey = currentTitle ? itemKey(currentTitle) : undefined;
  const cacheKey = rowCacheKey(row, currentTitle);
  const [cached] = useState(() => initialScroll != null && cacheKey ? rowCache.get(cacheKey) : undefined);
  const pageRef = useRef<HTMLElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const inFlight = useRef<AbortController | null>(null);
  const seen = useRef(new Set<string>((cached?.items ?? []).map(itemKey)));
  const nextSkip = useRef(cached?.nextSkip ?? 0);
  const restored = useRef(false);
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const [reload, setReload] = useState(0);
  const [items, setItems] = useState<RelatedTitle[]>(cached?.items ?? []);
  const [shape, setShape] = useState<TitleRow["shape"]>(cached ? cached.shape : row.shape);
  const [phase, setPhase] = useState<"loading" | "ready" | "failed" | "empty">(
    cached ? cached.items.length ? "ready" : "empty" : "loading",
  );
  const [hasMore, setHasMore] = useState(cached?.hasMore ?? false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const itemsRef = useRef(items);
  itemsRef.current = items;

  useEffect(() => {
    if (cached) return;
    if (!more) {
      const initial = row.items.filter((title) => itemKey(title) !== currentKey);
      setItems(initial);
      setShape(row.shape);
      setPhase(initial.length ? "ready" : "empty");
      setHasMore(false);
      return;
    }
    if (cacheKey) rowCache.delete(cacheKey);
    const controller = new AbortController();
    inFlight.current?.abort();
    inFlight.current = controller;
    seen.current = new Set();
    nextSkip.current = 0;
    setItems([]);
    setShape(row.shape);
    setPhase("loading");
    setHasMore(false);
    setLoadingMore(false);
    setMoreFailed(false);
    void api.catalogPage(more.addon, more.type, more.catalog, more.extra, 0, controller.signal).then((answer) => {
      if (controller.signal.aborted) return;
      const added: RelatedTitle[] = [];
      for (const meta of answer) {
        const title = relatedTitleFromMeta(meta);
        if (!title || itemKey(title) === currentKey || seen.current.has(itemKey(title))) continue;
        seen.current.add(itemKey(title));
        added.push(title);
      }
      const nextHasMore = answer.length > 0 && added.length > 0;
      const nextShape = row.shape ?? sharedPosterShape(answer);
      nextSkip.current = answer.length;
      setItems(added);
      setShape(nextShape);
      setPhase(added.length ? "ready" : "empty");
      setHasMore(nextHasMore);
      if (cacheKey) cacheRow(cacheKey, {
        items: added,
        nextSkip: answer.length,
        hasMore: nextHasMore,
        ...(nextShape ? { shape: nextShape } : {}),
      });
    }).catch(() => {
      if (!controller.signal.aborted) setPhase("failed");
    }).finally(() => {
      if (inFlight.current === controller) inFlight.current = null;
    });
    return () => {
      controller.abort();
      if (inFlight.current === controller) inFlight.current = null;
    };
  }, [reload, cached, cacheKey, row.shape, currentKey, more?.addon, more?.type, more?.catalog, more?.extra]);

  useEffect(() => () => { inFlight.current?.abort(); }, []);

  useEffect(() => {
    const node = pageRef.current;
    if (!node) return;
    node.focus({ preventScroll: true });
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onBackRef.current();
    };
    node.addEventListener("keydown", onKey);
    return () => node.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (restored.current || initialScroll == null || phase === "loading") return;
    restored.current = true;
    const apply = () => {
      if (pageRef.current) pageRef.current.scrollTop = initialScroll;
      window.scrollTo(0, initialScroll * uiScale());
    };
    apply();
    const handle = requestAnimationFrame(apply);
    return () => cancelAnimationFrame(handle);
  }, [initialScroll, phase, items.length]);

  useEffect(() => {
    restored.current = false;
  }, [row]);

  const loadNext = async () => {
    if (inFlight.current || !more) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setLoadingMore(true);
    setMoreFailed(false);
    const skip = nextSkip.current;
    try {
      const answer = await api.catalogPage(more.addon, more.type, more.catalog, more.extra, skip, controller.signal);
      if (controller.signal.aborted) return;
      const added: RelatedTitle[] = [];
      for (const meta of answer) {
        const title = relatedTitleFromMeta(meta);
        if (!title || itemKey(title) === currentKey || seen.current.has(itemKey(title))) continue;
        seen.current.add(itemKey(title));
        added.push(title);
      }
      const nextItems = [...itemsRef.current, ...added];
      if (added.length) {
        itemsRef.current = nextItems;
        setItems(nextItems);
      }
      nextSkip.current = skip + answer.length;
      const nextHasMore = answer.length > 0 && added.length > 0;
      setHasMore(nextHasMore);
      if (cacheKey) cacheRow(cacheKey, {
        items: nextItems,
        nextSkip: nextSkip.current,
        hasMore: nextHasMore,
        ...(shape ? { shape } : {}),
      });
    } catch {
      if (controller.signal.aborted) return;
      setMoreFailed(true);
      setHasMore(false);
      // A failed page is not the end: a grid restored by Back asks for the same page again.
      if (cacheKey) cacheRow(cacheKey, {
        items: itemsRef.current,
        nextSkip: nextSkip.current,
        hasMore: true,
        ...(shape ? { shape } : {}),
      });
    } finally {
      if (inFlight.current === controller) {
        inFlight.current = null;
        if (!controller.signal.aborted) setLoadingMore(false);
      }
    }
  };

  useEffect(() => {
    if (!hasMore || loadingMore || moreFailed) return;
    const node = sentinel.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void loadNext();
    }, { root: pageRef.current, rootMargin: "600px 0px" });
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, loadingMore, moreFailed, items.length, more?.addon, more?.type, more?.catalog, more?.extra, currentKey]);

  const heading = addonRowHeading(row);
  const failed = phase === "failed" || moreFailed;

  // The same panel and breadcrumb bar as the detail it was opened from, so the way back
  // reads and sits where it does there; the bar stays put while the grid scrolls under it.
  return <section ref={pageRef} className="addon-row-view" tabIndex={-1} aria-label={heading}>
    <div className="panel browse-panel addon-row-panel">
    <div className="browse-head"><div className="browse-bar">
      <nav className="crumbs" aria-label={t("library.breadcrumbs")}>
        <button type="button" data-back="" className="library-back" aria-label={t("mediaServer.back")} title={t("mediaServer.back")} onClick={onBack}><ChevronLeft/></button>
        {sourceName && <button type="button" className="row-source-crumb" title={sourceName} onClick={onBack}>{sourceName}</button>}
        <span>{sourceName && <ChevronRight/>}<button type="button" disabled>{heading}</button></span>
      </nav>
    </div></div>
    <div className="addon-row-body">
    <h3>{heading}</h3>
    {phase === "loading" && <div className="loading" aria-busy="true">{t("common.loading")}</div>}
    {phase === "empty" && <p className="search-empty">{t("detail.row.empty")}</p>}
    {items.length > 0 && <div className={`poster-grid addon-row-grid${shape ? ` related-${shape}` : ""}`}>
      {items.map((title) => <button type="button" className="poster-card" key={itemKey(title)}
        onClick={() => onOpenTitle(title)}>
        <span className="poster-wrap">
          <TileArt shape={shape === "landscape" ? "wide" : "poster"} poster={title.poster} {...(shape === "landscape" && title.poster ? { wide: title.poster } : {})} fallback={<div className="poster-fallback"><Film/></div>}/>
        </span>
        <strong>{title.name}</strong>
        {title.year ? <small>{title.year}</small> : null}
      </button>)}
      {hasMore && !moreFailed && <div className="addon-row-sentinel" ref={sentinel}/>}
    </div>}
    {loadingMore && <div className="load-more"><span>{t("common.loadingMore")}</span></div>}
    {failed && <p className="search-error" role="alert">
      {t("detail.row.failed")}
      <button type="button" onClick={() => phase === "failed" ? setReload((value) => value + 1) : void loadNext()}>{t("common.retry")}</button>
    </p>}
    </div>
    </div>
  </section>;
}

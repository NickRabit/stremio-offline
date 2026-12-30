import { usePocketMembership } from "./PocketMembership";
import { useCallback, useEffect, useRef, useState } from "react";
import { placesOutdated, usePagePlace } from "./page-places";
import {
  ChevronDown,
  ChevronLeft,
  Download,
  ExternalLink,
  ListVideo,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Trash2,
  Unlink,
  Users,
} from "lucide-react";
import { api, describeError } from "./api";
import { Empty, ShapeToggle } from "./app-chrome";
import { useChildMode } from "./child-mode";
import { ListEditDialog, ListImportDialog, ListShareDialog, MdblistListDialog } from "./ListDialogs";
import { KeepListButton } from "./KeepListDialog";
import { relativeAge } from "./home-cards";
import { OverviewCard } from "./OverviewCard";
import { askConfirm } from "./confirm-dialog";
import { localeTag, t, useI18n } from "./i18n";
import { PosterMosaic, TileArt } from "./TileArt";
import { usePocket } from "./pocket";
import { EpisodeLaterDialog, PocketLaterAction, pocketLaterCaption } from "./PocketLater";
import { laterShow, type LaterShow, pocketLaterState } from "./pocket-later";
import { episodesHere, PocketCopyNotice } from "./PocketPages";
import type { ListItemView, ListSort, ListSummary, SourceProfile, TileShape } from "./types";
import { TileMenu } from "./tile-menu";

/** How long Refresh on a Trakt list waits for the Trakt sync, and how often it asks. */
export const TRAKT_WAIT_MS = 60_000;
export const TRAKT_POLL_MS = 1_500;

/** The most titles one request for a list returns. */
const MAX_PAGE = 200;
const FIRST_PAGE = 60;

interface ListsPageProps {
  /** The poster or landscape frame, kept per account like the other overview pages. */
  shape: TileShape;
  onToggleShape: () => void;
  onOpenTitle: (item: ListItemView) => void;
  onPinned?: (id: string) => void;
  /** A title opened from here lies over the page. */
  covered?: boolean;
  /** The rules a phone app chooses sources by, null until they are known. */
  sourceProfiles?: readonly SourceProfile[] | null;
  preferredProfileId?: string;
  openList?: string | null;
  onOpenList?: (id: string | null) => void;
}

const SORTS: Array<{ value: ListSort; label: "lists.sort.manual" | "lists.sort.added" | "lists.sort.year" | "lists.sort.name" }> = [
  { value: "manual", label: "lists.sort.manual" },
  { value: "added", label: "lists.sort.added" },
  { value: "year", label: "lists.sort.year" },
  { value: "name", label: "lists.sort.name" },
];

const itemKey = (item: Pick<ListItemView, "type" | "id">) => `${item.type}:${item.id}`;

export function ListsPage({ shape, onToggleShape, onOpenTitle, onPinned, covered = false, sourceProfiles = null, preferredProfileId, openList, onOpenList }: ListsPageProps) {
  const { locale } = useI18n();
  const pocket = useChildMode().pocket === true;
  const kept = usePocket();
  const [overview, setOverview] = useState<{
    lists: ListSummary[];
    available: boolean;
    mdblist: boolean;
    tmdb: boolean;
    syncedAt?: string;
  } | null>(null);
  const [detailSyncedAt, setDetailSyncedAt] = useState<string | undefined>();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [current, setCurrent] = useState<ListSummary | null>(null);
  const [items, setItems] = useState<ListItemView[]>([]);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [show, setShow] = useState<LaterShow>();
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [outsideOpen, setOutsideOpen] = useState(false);
  const [mdblistOpen, setMdblistOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [outsideNotice, setOutsideNotice] = useState("");
  const [overviewFailure, setOverviewFailure] = useState("");
  const [openFailure, setOpenFailure] = useState("");
  const [openTry, setOpenTry] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  /** How far down a list was when it was left; applied once its titles are on the page again. */
  const arriveAt = useRef<{ id: string; top: number; count: number } | null>(null);
  const selected = useRef(selectedId);
  selected.current = selectedId;
  const selectionReported = useRef(false);
  useEffect(() => {
    if (!selectionReported.current) { selectionReported.current = true; return; }
    onOpenList?.(selectedId);
  }, [selectedId, onOpenList]);
  useEffect(() => () => { selected.current = null; }, []);
  usePagePlace("lists", selectedId ?? "", () => ({ id: selectedId, top: covered ? null : window.scrollY, count: items.length }), (place) => {
    arriveAt.current = place.id && place.id !== selectedId ? { id: place.id, top: place.top ?? 0, count: place.count } : null;
    setSelectedId(place.id);
  });
  useEffect(() => {
    const arrive = arriveAt.current;
    if (!arrive || busy || !items.length) return;
    arriveAt.current = null;
    if (arrive.id === selectedId && !covered) window.scrollTo(0, arrive.top);
  }, [selectedId, busy, items]);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  /** The newest reading of the open list, and how many changes were made to it here. */
  const reads = useRef(0);
  const newest = useRef<Promise<void>>(Promise.resolve());
  const changes = useRef(0);
  const shown = useRef(items);
  shown.current = items;
  const loadMoreBusy = useRef(false);
  /** A page that came too late was thrown away, so the end of the list has to be watched anew. */
  const [thrownAway, setThrownAway] = useState(0);

  const overviewEdition = useRef(0);
  const loadOverview = useCallback(async () => {
    let mine: number;
    let answer: Awaited<ReturnType<typeof api.lists>>;
    do {
      mine = overviewEdition.current;
      answer = await api.lists();
    } while (mine !== overviewEdition.current);
    setOverview(answer);
    setOverviewFailure("");
  }, []);

  const openOverview = useCallback(() => {
    setOverviewFailure("");
    void loadOverview().catch((failure) => setOverviewFailure(describeError(failure)));
  }, [loadOverview]);

  useEffect(openOverview, [openOverview]);
  useEffect(() => {
    if (openList === undefined) return;
    if (openList === null) {
      setSelectedId(null);
      return;
    }
    if (!overview) return;
    if (overview.lists.some((list) => list.id === openList)) setSelectedId(openList);
    else {
      setSelectedId(null);
      onOpenList?.(null);
    }
  }, [openList, overview, onOpenList]);

  /** Reads the first `count` titles of the open list and shows them together. A change made here
   *  meanwhile has it read once more; a newer reading takes over, and this one ends with it. */
  const reread = useCallback((id: string, count = FIRST_PAGE): Promise<void> => {
    if (selected.current !== id) return Promise.resolve();
    const mine = ++reads.current;
    const run = async (): Promise<void> => {
      let held: ListItemView[] = [];
      let seen = changes.current;
      for (;;) {
        const answer = await api.list(id, held.length, Math.min(MAX_PAGE, Math.max(FIRST_PAGE, count - held.length)))
          .catch((failure: unknown) => { if (selected.current === id && mine === reads.current) throw failure; });
        if (selected.current !== id) return;
        if (mine !== reads.current || !answer) return newest.current;
        if (seen !== changes.current) { held = []; seen = changes.current; continue; }
        held.push(...answer.items);
        if (answer.items.length && held.length < Math.min(count, answer.total)) continue;
        // A further page asked for meanwhile counted from what this replaces.
        changes.current += 1;
        setCurrent(answer.list);
        setItems(held);
        setTotal(answer.total);
        setDetailSyncedAt(answer.syncedAt);
        setOverview((shown) => shown ? { ...shown, lists: shown.lists.map((list) => list.id === id ? answer.list : list) } : shown);
        return;
      }
    };
    return newest.current = run();
  }, []);

  useEffect(() => {
    setMenuFor(null);
    setError("");
    setOpenFailure("");
    if (!selectedId) {
      setCurrent(null);
      setItems([]);
      setTotal(0);
      setDetailSyncedAt(undefined);
      setBusy(false);
      return;
    }
    let live = true;
    setBusy(true);
    setDetailSyncedAt(undefined);
    reread(selectedId, arriveAt.current?.id === selectedId ? arriveAt.current.count : undefined)
      .catch((failure) => { if (live) setOpenFailure(describeError(failure)); })
      .finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [selectedId, openTry, reread]);

  // The title above may have changed what is in the lists: they are read again, and stay as they are meanwhile.
  const wasCovered = useRef(covered);
  useEffect(() => {
    const returned = wasCovered.current && !covered;
    wasCovered.current = covered;
    setMenuFor(null);
    if (!returned) return;
    void loadOverview().catch(() => undefined);
    if (!selectedId) return;
    void reread(selectedId, shown.current.length).catch(() => undefined);
  }, [covered, selectedId, loadOverview, reread]);

  const organize = usePocketMembership(() => {
    if (selectedId) void reread(selectedId, items.length).catch((failure) => setError(describeError(failure)));
    openOverview();
  });
  const loadMore = useCallback(async () => {
    if (!selectedId || !current || loadMoreBusy.current || items.length >= total) return;
    loadMoreBusy.current = true;
    const mine = reads.current + changes.current;
    const late = () => mine !== reads.current + changes.current;
    setLoadingMore(true);
    try {
      const answer = await api.list(selectedId, items.length);
      if (late()) return;
      // Changed on another device since: this page was counted from a place that moved.
      if (answer.total !== total) {
        await reread(selectedId, items.length + answer.items.length)
          .catch((failure) => { if (selected.current === selectedId) setError(describeError(failure)); });
        return;
      }
      setItems((shown) => [...shown, ...answer.items]);
      setTotal(answer.total);
      setCurrent(answer.list);
      setDetailSyncedAt(answer.syncedAt);
    } catch (failure) {
      if (!late()) setError(describeError(failure));
    } finally {
      setLoadingMore(false);
      loadMoreBusy.current = false;
      if (late()) setThrownAway((count) => count + 1);
    }
  }, [selectedId, current, items.length, total, reread]);

  useEffect(() => {
    const target = loadMoreRef.current;
    if (!target || !selectedId || busy || items.length >= total) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadMore();
    }, { rootMargin: "400px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [selectedId, busy, items.length, total, loadMore, thrownAway]);

  const changeSummary = (id: string, change: (list: ListSummary) => ListSummary) => {
    overviewEdition.current += 1;
    changes.current += 1;
    setCurrent((shown) => shown?.id === id ? change(shown) : shown);
    setOverview((shown) => shown ? { ...shown, lists: shown.lists.map((list) => list.id === id ? change(list) : list) } : shown);
  };
  const replaceSummary = (next: ListSummary) => changeSummary(next.id, () => next);

  const pin = async () => {
    if (!current) return;
    setError("");
    try {
      const answer = await api.pinList(current.id, !current.pinned);
      changeSummary(current.id, (list) => ({ ...list, pinned: answer.pinned }));
      onPinned?.(current.id);
    } catch (failure) {
      setError(describeError(failure));
    }
  };

  const changeSort = async (sort: ListSort) => {
    if (!current) return;
    setError("");
    try {
      const updated = await api.updateList(current.id, { sort });
      replaceSummary(updated);
      // The order is stored by now; titles that cannot be read in it offer another try.
      await reread(current.id).catch((failure) => { if (selected.current === current.id) setOpenFailure(describeError(failure)); });
    } catch (failure) {
      setError(describeError(failure));
    }
  };

  const remove = async (item: ListItemView) => {
    if (!current) return;
    setMenuFor(null);
    setError("");
    try {
      await api.removeFromList(current.id, item.type, item.id);
      changeSummary(current.id, (list) => ({ ...list, count: Math.max(0, list.count - 1) }));
      if (selected.current !== current.id) { void loadOverview().catch(() => undefined); return; }
      setItems((shown) => shown.filter((held) => itemKey(held) !== itemKey(item)));
      setTotal((count) => Math.max(0, count - 1));
      // A page read while the title was being removed may have counted it either way.
      void reread(current.id, shown.current.length).catch(() => undefined);
    } catch (failure) {
      setError(describeError(failure));
    }
  };

  const allItems = async (): Promise<ListItemView[]> => {
    if (!current) return [];
    const all: ListItemView[] = [];
    while (all.length < total) {
      const page = await api.list(current.id, all.length, 200);
      if (!page.items.length) break;
      all.push(...page.items);
      if (all.length >= page.total) break;
    }
    return all;
  };

  const move = async (item: ListItemView, direction: -1 | 1) => {
    if (!current || current.sort !== "manual") return;
    setMenuFor(null);
    setMoving(itemKey(item));
    setError("");
    try {
      const all = await allItems();
      const keys = all.map(itemKey);
      const index = keys.indexOf(itemKey(item));
      const next = index + direction;
      if (index < 0 || next < 0 || next >= keys.length) return;
      [keys[index], keys[next]] = [keys[next]!, keys[index]!];
      await api.reorderList(current.id, keys);
      if (selected.current !== current.id) return;
      changes.current += 1;
      const byKey = new Map(all.map((entry) => [itemKey(entry), entry]));
      setItems(keys.map((key) => byKey.get(key)!));
      setTotal(keys.length);
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setMoving(null);
    }
  };

  const deleteList = async () => {
    if (!current || !await askConfirm(t("lists.deleteConfirm", { name: current.name }), t("common.delete"))) return;
    setError("");
    try {
      await api.deleteList(current.id);
      placesOutdated();
      overviewEdition.current += 1;
      setOverview((shown) => shown ? { ...shown, lists: shown.lists.filter((list) => list.id !== current.id) } : shown);
      setSelectedId(null);
    } catch (failure) {
      setError(describeError(failure));
    }
  };

  const traktSyncDone = async (id: string) => {
    const deadline = Date.now() + TRAKT_WAIT_MS;
    while (Date.now() < deadline && selected.current === id) {
      await new Promise((done) => setTimeout(done, TRAKT_POLL_MS));
      const overview = await api.trackers().catch(() => undefined);
      if (!overview?.links.find((link) => link.provider === "trakt")?.syncing) return;
    }
  };

  const refresh = async () => {
    if (!current || refreshing) return;
    setRefreshing(true);
    setError("");
    // The linked-status line carries the state from here on.
    setOutsideNotice("");
    try {
      replaceSummary(await api.syncList(current.id));
      // A Trakt list is refreshed by the account's Trakt sync, which runs on its own: wait for it.
      if (current.source?.kind === "trakt") await traktSyncDone(current.id);
      await reread(current.id);
      void loadOverview().catch(() => undefined);
    } catch (failure) {
      setError(describeError(failure));
    } finally {
      setRefreshing(false);
    }
  };

  const unlink = async () => {
    if (!current) return;
    const confirmation = current.source?.kind === "trakt"
      ? "lists.linkedTrakt.unlinkConfirm"
      : "lists.linked.unlinkConfirm";
    if (!await askConfirm(t(confirmation), t("lists.linked.unlink"))) return;
    setError("");
    setOutsideNotice("");
    try {
      replaceSummary(await api.updateList(current.id, { source: null }));
      void loadOverview().catch(() => undefined);
    } catch (failure) {
      setError(describeError(failure));
    }
  };

  const created = (
    list: ListSummary,
    fetched?: { skipped: number; truncated: boolean },
    replace = false,
  ) => {
    overviewEdition.current += 1;
    setOverview((shown) => {
      if (!shown) return shown;
      const lists = replace
        ? shown.lists.map((candidate) => candidate.id === list.id ? list : candidate)
        : [list, ...shown.lists.filter((candidate) => candidate.id !== list.id)];
      return { ...shown, lists };
    });
    setMdblistOpen(false);
    setImportOpen(false);
    setOutsideOpen(false);
    open(list, [
      fetched?.skipped ? t("lists.mdblist.skipped", { count: fetched.skipped }) : "",
      // A linked list already says so in its status line.
      fetched?.truncated && !list.source ? t("lists.linked.truncated") : "",
    ].filter(Boolean).join(" "));
  };

  // A note about the list just brought in from outside belongs to that list only: opening any
  // other list, or going back, clears it.
  const open = (list: ListSummary, notice = "") => {
    changes.current += 1;
    setOutsideNotice(notice);
    setSelectedId(list.id);
  };

  // The same card every overview page draws: art, name, one caption line, and a mark on the art
  // for a list pinned to Home.
  const tile = (list: ListSummary) => <OverviewCard key={list.id} className="list-tile" open={
      <button type="button" className="browse-open" onClick={() => open(list)}>
        <span className="browse-art list-tile-art">
          {list.posters.length > 1
            ? <PosterMosaic posters={list.posters.slice(0, 4)} label={t("lists.count", { count: list.count })} fallback={<ListVideo/>}/>
            : <TileArt shape={shape} poster={list.posters[0]} fallback={<ListVideo/>}/>}
          {list.pinned && <i className="fav-mark list-pin-mark" title={t("lists.pinned")} aria-label={t("lists.pinned")}><Pin/></i>}
          {list.source && <i className="browse-badge">
            {t(list.source.kind === "trakt" ? "lists.linkedTrakt" : "lists.linked")}
          </i>}
        </span>
        <strong>{list.name}</strong>
        <small>{caption(list)}</small>
      </button>}/>;

  const caption = (list: ListSummary) => list.own
    ? t("lists.count", { count: list.count })
    : `${t("lists.count", { count: list.count })} · ${t("lists.sharedBy", { name: list.owner.name })}`;

  const grid = (lists: ListSummary[]) => <div className={`browse-grid favorites-grid lists-grid tile-shape-${shape}`}>{lists.map(tile)}</div>;

  if (!selectedId) {
    const own = overview?.lists.filter((list) => list.own) ?? [];
    const shared = overview?.lists.filter((list) => !list.own) ?? [];
    return <div className="favorites-view lists-view">
      <div className="heading"><small>{t("home.eyebrow")}</small><h2>{t("nav.lists")}</h2></div>
      <div className="filterbar section-filter lists-toolbar">
        {!pocket && (overview?.available ?? true) && <button type="button" className="primary" disabled={!overview} onClick={() => setCreateOpen(true)}><Plus/> {t("lists.new")}</button>}
        {!pocket && (overview?.available ?? true) && <div className="lists-outside">
          <button type="button" disabled={!overview} aria-haspopup="menu" aria-expanded={outsideOpen} onClick={() => setOutsideOpen((open) => !open)}>
            <ChevronDown/> {t("lists.fromOutside")}
          </button>
          {outsideOpen && <TileMenu className="lists-outside-menu" role="menu" onClose={() => setOutsideOpen(false)}>
            {overview?.mdblist && <button type="button" role="menuitem" onClick={() => { setOutsideOpen(false); setMdblistOpen(true); }}>
              {t("lists.fromMdblist")}
            </button>}
            <button type="button" role="menuitem" onClick={() => { setOutsideOpen(false); setImportOpen(true); }}>
              {t("lists.fromFile")}
            </button>
          </TileMenu>}
        </div>}
        <ShapeToggle shape={shape} onToggle={onToggleShape}/>
      </div>
      {pocket && overview?.syncedAt && <PocketCopyNotice syncedAt={overview.syncedAt}/>}
      {error && <div className="remote-error" role="alert"><span>{error}</span></div>}
      {overview === null ? (overviewFailure
        ? <div role="alert"><Empty icon={<ListVideo/>} title={overviewFailure} onRetry={openOverview}/></div>
        : <div className="loading" role="status">{t("common.loading")}</div>)
        : !overview.available ? pocket && !overview.syncedAt
          ? <PocketCopyNotice/>
          : <p className="notice">{t("lists.unavailable")}</p>
        : overview.lists.length === 0 ? pocket && !overview.syncedAt
          ? <PocketCopyNotice/>
          : <Empty icon={<ListVideo/>} title={t("lists.emptyTitle")} text={t("lists.emptyText")}/>
        : <>
          {own.length > 0 && <section className="lists-section" aria-label={t("lists.own")}>
            {shared.length > 0 && <h3>{t("lists.own")}</h3>}
            {grid(own)}
          </section>}
          {shared.length > 0 && <section className="lists-section" aria-label={t("lists.shared")}>
            <h3>{t("lists.shared")}</h3>
            {grid(shared)}
          </section>}
        </>}
      {createOpen && overview?.available && <ListEditDialog onClose={() => setCreateOpen(false)} onSaved={(created) => {
        setOverview((shown) => shown ? { ...shown, lists: [created, ...shown.lists] } : shown);
        setCreateOpen(false);
      }}/>}
      {mdblistOpen && overview?.mdblist && <MdblistListDialog
        onClose={() => setMdblistOpen(false)}
        onCreated={(list, fetched) => created(list, fetched)}/>}
      {importOpen && overview && <ListImportDialog lists={overview.lists} tmdb={overview.tmdb} onClose={() => setImportOpen(false)}
        onCreated={(list) => setOverview((shown) => shown ? {
          ...shown,
          lists: shown.lists.some((candidate) => candidate.id === list.id)
            ? shown.lists.map((candidate) => candidate.id === list.id ? list : candidate)
            : [list, ...shown.lists],
        } : shown)}/>}
    </div>;
  }

  return <div className="favorites-view lists-view list-detail-view">
    {pocket && organize.dialog}
    {pocket && show && <EpisodeLaterDialog show={show} close={() => setShow(undefined)}/>}
    <button type="button" data-back="" className="lists-back" onClick={() => { changes.current += 1; setOutsideNotice(""); setSelectedId(null); }}><ChevronLeft/> {t("lists.back")}</button>
    {outsideNotice && <p className="notice" role="status">{outsideNotice}</p>}
    {error && <div className="remote-error" role="alert"><span>{error}</span></div>}
    {busy && !current ? <div className="loading" role="status">{t("common.loading")}</div>
      : openFailure ? <div role="alert"><Empty icon={<ListVideo/>} title={openFailure} onRetry={() => setOpenTry((value) => value + 1)}/></div>
      : current && <>
        <div className="heading list-detail-heading">
          <small>{caption(current)}</small>
          <h2>{current.name}</h2>
          {current.source && <div className="list-linked-status">
            {pocket
              ? <span className="scope-badge">{t(current.source.kind === "trakt" ? "lists.linkedTrakt" : "lists.linked")}</span>
              : <a className="scope-badge" href={current.source.url} target="_blank" rel="noreferrer">
                {t(current.source.kind === "trakt" ? "lists.linkedTrakt" : "lists.linked")} <ExternalLink/>
              </a>}
            <span>
              {current.source.error
                ? current.source.kind === "trakt"
                  ? t("lists.linkedTrakt.error.unavailable")
                  : t(`lists.linked.error.${current.source.error}` as Parameters<typeof t>[0])
                : current.source.syncedAt
                  ? t("lists.linked.updated", { when: relativeAge(current.source.syncedAt, Date.now(), localeTag(locale)) })
                  : t("lists.linked.never")}
            </span>
            {current.source.truncated && <span>{t("lists.linked.truncated")}</span>}
          </div>}
          {current.description && <p>{current.description}</p>}
        </div>
        {pocket && detailSyncedAt && <PocketCopyNotice syncedAt={detailSyncedAt}/>}
        <div className="filterbar section-filter lists-toolbar">
          {!pocket && current.own && <select className="list-sort" aria-label={t("lists.sort")} value={current.sort} onChange={(event) => void changeSort(event.target.value as ListSort)}>
            {SORTS.map((sort) => <option key={sort.value} value={sort.value}>{t(sort.label)}</option>)}
          </select>}
          {!pocket && <div className="list-detail-actions">
            <button type="button" aria-pressed={current.pinned} className={current.pinned ? "active" : ""} onClick={() => void pin()}>
              {current.pinned ? <PinOff/> : <Pin/>} {t(current.pinned ? "lists.unpin" : "lists.pin")}
            </button>
            <KeepListButton list={current} profiles={sourceProfiles} preferredProfileId={preferredProfileId}/>
            {current.own && <>
              {current.source && <>
                <button type="button" disabled={refreshing} onClick={() => void refresh()}><RefreshCw/> {t("lists.linked.refresh")}</button>
                <button type="button" onClick={() => void unlink()}><Unlink/> {t("lists.linked.unlink")}</button>
              </>}
              <button type="button" onClick={() => setEditOpen(true)}><Pencil/> {t("lists.edit")}</button>
              <button type="button" onClick={() => setShareOpen(true)}><Users/> {t("lists.share")}</button>
              <button type="button" className="danger" onClick={() => void deleteList()}><Trash2/> {t("lists.delete")}</button>
            </>}
          </div>}
          <ShapeToggle shape={shape} onToggle={onToggleShape}/>
        </div>
        {items.length === 0 && !busy ? pocket && !detailSyncedAt
          ? <PocketCopyNotice/>
          : <Empty icon={<ListVideo/>} title={t("lists.emptyList")} text=""/>
          : <div className={`browse-grid favorites-grid lists-items-grid tile-shape-${shape}`}>
            {items.map((item, index) => {
              const menu = menuFor === itemKey(item);
              const later = pocket ? pocketLaterState(kept, item) : undefined;
              const edit = pocket && organize.action(item, () => setMenuFor(null));
              const choice = pocket ? laterShow(kept, item) : undefined;
              const here = later?.here ?? item.here;
              const unavailable = pocket && !here;
              const caption = !pocket
                ? item.year ?? ""
                : !here
                  ? pocketLaterCaption(later)
                  : [item.year ?? "", episodesHere(here)].filter(Boolean).join(" · ");
              const opened = here && here !== item.here ? { ...item, here } : item;
              const actions = !pocket
                ? current.own && current.editable ? {
                    label: t("home.menu", { title: item.name }),
                    open: menu,
                    onToggle: () => setMenuFor(menu ? null : itemKey(item)),
                    children: <>
                      {!current.source && current.sort === "manual" && <>
                        <button type="button" disabled={index <= 0 || moving !== null} onClick={() => void move(item, -1)}><ChevronDown className="list-move-up-icon"/>{t("lists.moveUp")}</button>
                        <button type="button" disabled={index >= items.length - 1 || moving !== null} onClick={() => void move(item, 1)}><ChevronDown/>{t("lists.moveDown")}</button>
                      </>}
                      <button type="button" className="danger" disabled={moving !== null} onClick={() => void remove(item)}><Trash2/>{t("lists.remove")}</button>
                    </>,
                  } : undefined
                : later && (edit || choice || later.request && !later.here) ? {
                    label: t("home.menu", { title: item.name }),
                    open: menu,
                    onToggle: () => setMenuFor(menu ? null : itemKey(item)),
                    children: <>{edit}{choice
                    ? <button type="button" onClick={() => { setMenuFor(null); setShow(choice); }}><Download/> {t("pocket.pickEpisode")}</button>
                    : !later.here && <PocketLaterAction later={later} onDone={() => setMenuFor(null)}/>}</>,
                  } : undefined;
              return <OverviewCard key={itemKey(item)} className={`list-title-tile${unavailable ? " pocket-unsaved" : ""}`} open={
                <button type="button" className="browse-open" aria-disabled={unavailable ? "true" : undefined}
                  onClick={unavailable ? undefined : () => onOpenTitle(opened)}>
                  <span className="browse-art"><TileArt shape={shape} poster={item.poster} fallback={<ListVideo/>}/></span>
                  <strong>{item.name}</strong>
                  <small>{caption}</small>
                </button>} menu={actions}/>;
            })}
          </div>}
        {items.length < total && <div className="load-more" ref={loadMoreRef}>
          {loadingMore ? <span>{t("common.loadingMore")}</span>
            : <button type="button" onClick={() => void loadMore()}>{t("common.loadMore")}</button>}
        </div>}
        {editOpen && <ListEditDialog list={current} onClose={() => setEditOpen(false)} onSaved={(saved) => {
          replaceSummary(saved);
          setEditOpen(false);
        }}/>}
        {shareOpen && <ListShareDialog list={current} onClose={() => setShareOpen(false)} onSaved={(saved) => {
          replaceSummary(saved);
          setShareOpen(false);
        }}/>}
      </>}
  </div>;
}

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ListVideo, Pencil, Pin, PinOff, Plus, Trash2, Users } from "lucide-react";
import { api, describeError } from "./api";
import { Empty, ShapeToggle } from "./app-chrome";
import { ListEditDialog, ListShareDialog } from "./ListDialogs";
import { OverviewCard } from "./OverviewCard";
import { t, useI18n } from "./i18n";
import { PosterMosaic, TileArt } from "./TileArt";
import type { ListItemView, ListSort, ListSummary, TileShape } from "./types";

interface ListsPageProps {
  /** The poster or landscape frame, kept per account like the other overview pages. */
  shape: TileShape;
  onToggleShape: () => void;
  onOpenTitle: (item: ListItemView) => void;
  onPinned?: (id: string) => void;
}

const SORTS: Array<{ value: ListSort; label: "lists.sort.manual" | "lists.sort.added" | "lists.sort.year" | "lists.sort.name" }> = [
  { value: "manual", label: "lists.sort.manual" },
  { value: "added", label: "lists.sort.added" },
  { value: "year", label: "lists.sort.year" },
  { value: "name", label: "lists.sort.name" },
];

const itemKey = (item: Pick<ListItemView, "type" | "id">) => `${item.type}:${item.id}`;

export function ListsPage({ shape, onToggleShape, onOpenTitle, onPinned }: ListsPageProps) {
  useI18n();
  const [overview, setOverview] = useState<{ lists: ListSummary[]; available: boolean } | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [current, setCurrent] = useState<ListSummary | null>(null);
  const [items, setItems] = useState<ListItemView[]>([]);
  const [total, setTotal] = useState(0);
  const [busy, setBusy] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [moving, setMoving] = useState<string | null>(null);
  const [editOpen, setEditOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const loadMoreRef = useRef<HTMLDivElement>(null);
  const epoch = useRef(0);
  const loadMoreBusy = useRef(false);

  const loadOverview = useCallback(async () => {
    const answer = await api.lists();
    setOverview(answer);
  }, []);

  useEffect(() => {
    void loadOverview().catch((failure) => {
      setOverview({ lists: [], available: false });
      setError(describeError(failure));
    });
  }, [loadOverview]);

  useEffect(() => {
    setMenuFor(null);
    setError("");
    if (!selectedId) {
      setCurrent(null);
      setItems([]);
      setTotal(0);
      setBusy(false);
      return;
    }
    let live = true;
    setBusy(true);
    api.list(selectedId)
      .then((answer) => {
        if (!live) return;
        setCurrent(answer.list);
        setItems(answer.items);
        setTotal(answer.total);
      })
      .catch((failure) => { if (live) setError(describeError(failure)); })
      .finally(() => { if (live) setBusy(false); });
    return () => { live = false; };
  }, [selectedId]);

  const loadMore = useCallback(async () => {
    if (!selectedId || !current || loadMoreBusy.current || items.length >= total) return;
    loadMoreBusy.current = true;
    const mine = epoch.current;
    setLoadingMore(true);
    try {
      const answer = await api.list(selectedId, items.length);
      if (mine !== epoch.current) return;
      setItems((shown) => [...shown, ...answer.items]);
      setTotal(answer.total);
      setCurrent(answer.list);
    } catch (failure) {
      if (mine === epoch.current) setError(describeError(failure));
    } finally {
      if (mine === epoch.current) setLoadingMore(false);
      loadMoreBusy.current = false;
    }
  }, [selectedId, current, items.length, total]);

  useEffect(() => {
    const target = loadMoreRef.current;
    if (!target || !selectedId || busy || items.length >= total) return;
    if (typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadMore();
    }, { rootMargin: "400px" });
    observer.observe(target);
    return () => observer.disconnect();
  }, [selectedId, busy, items.length, total, loadMore]);

  const replaceSummary = (next: ListSummary) => {
    setCurrent((shown) => shown?.id === next.id ? next : shown);
    setOverview((shown) => shown ? { ...shown, lists: shown.lists.map((list) => list.id === next.id ? next : list) } : shown);
  };

  const pin = async () => {
    if (!current) return;
    setError("");
    try {
      const answer = await api.pinList(current.id, !current.pinned);
      replaceSummary({ ...current, pinned: answer.pinned });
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
      const answer = await api.list(current.id);
      setItems(answer.items);
      setTotal(answer.total);
      setCurrent(answer.list);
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
      setItems((shown) => shown.filter((held) => itemKey(held) !== itemKey(item)));
      setTotal((count) => Math.max(0, count - 1));
      replaceSummary({ ...current, count: Math.max(0, current.count - 1) });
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
    if (!current || !window.confirm(t("lists.deleteConfirm", { name: current.name }))) return;
    setError("");
    try {
      await api.deleteList(current.id);
      setOverview((shown) => shown ? { ...shown, lists: shown.lists.filter((list) => list.id !== current.id) } : shown);
      setSelectedId(null);
    } catch (failure) {
      setError(describeError(failure));
    }
  };

  const open = (list: ListSummary) => {
    epoch.current += 1;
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
        {overview?.available && <button type="button" className="primary" onClick={() => setCreateOpen(true)}><Plus/> {t("lists.new")}</button>}
        <ShapeToggle shape={shape} onToggle={onToggleShape}/>
      </div>
      {error && <div className="remote-error" role="alert"><span>{error}</span></div>}
      {overview === null ? <div className="loading" role="status">{t("common.loading")}</div>
        : !overview.available ? <p className="notice">{t("lists.unavailable")}</p>
        : overview.lists.length === 0 ? <Empty icon={<ListVideo/>} title={t("lists.empty")} text=""/>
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
    </div>;
  }

  return <div className="favorites-view lists-view list-detail-view">
    <button type="button" className="lists-back" onClick={() => { epoch.current += 1; setSelectedId(null); }}><ChevronLeft/> {t("lists.back")}</button>
    {error && <div className="remote-error" role="alert"><span>{error}</span></div>}
    {busy && !current ? <div className="loading" role="status">{t("common.loading")}</div>
      : current && <>
        <div className="heading list-detail-heading">
          <small>{caption(current)}</small>
          <h2>{current.name}</h2>
          {current.description && <p>{current.description}</p>}
        </div>
        <div className="filterbar section-filter lists-toolbar">
          {current.own && <select className="list-sort" aria-label={t("lists.sort")} value={current.sort} onChange={(event) => void changeSort(event.target.value as ListSort)}>
            {SORTS.map((sort) => <option key={sort.value} value={sort.value}>{t(sort.label)}</option>)}
          </select>}
          <div className="list-detail-actions">
            <button type="button" aria-pressed={current.pinned} className={current.pinned ? "active" : ""} onClick={() => void pin()}>
              {current.pinned ? <PinOff/> : <Pin/>} {t(current.pinned ? "lists.unpin" : "lists.pin")}
            </button>
            {current.own && <>
              <button type="button" onClick={() => setEditOpen(true)}><Pencil/> {t("lists.edit")}</button>
              <button type="button" onClick={() => setShareOpen(true)}><Users/> {t("lists.share")}</button>
              <button type="button" className="danger" onClick={() => void deleteList()}><Trash2/> {t("lists.delete")}</button>
            </>}
          </div>
          <ShapeToggle shape={shape} onToggle={onToggleShape}/>
        </div>
        {items.length === 0 && !busy ? <Empty icon={<ListVideo/>} title={t("lists.emptyList")} text=""/>
          : <div className={`browse-grid favorites-grid lists-items-grid tile-shape-${shape}`}>
            {items.map((item, index) => {
              const menu = menuFor === itemKey(item);
              return <OverviewCard key={itemKey(item)} className="list-title-tile" open={
                <button type="button" className="browse-open" onClick={() => onOpenTitle(item)}>
                  <span className="browse-art"><TileArt shape={shape} poster={item.poster} fallback={<ListVideo/>}/></span>
                  <strong>{item.name}</strong>
                  <small>{item.year ?? ""}</small>
                </button>} menu={current.own ? {
                  label: t("home.menu", { title: item.name }),
                  open: menu,
                  onToggle: () => setMenuFor(menu ? null : itemKey(item)),
                  children: <>
                    {current.sort === "manual" && <>
                      <button type="button" disabled={index <= 0 || moving !== null} onClick={() => void move(item, -1)}><ChevronDown className="list-move-up-icon"/>{t("lists.moveUp")}</button>
                      <button type="button" disabled={index >= items.length - 1 || moving !== null} onClick={() => void move(item, 1)}><ChevronDown/>{t("lists.moveDown")}</button>
                    </>}
                    <button type="button" className="danger" disabled={moving !== null} onClick={() => void remove(item)}><Trash2/>{t("lists.remove")}</button>
                  </>,
                } : undefined}/>;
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

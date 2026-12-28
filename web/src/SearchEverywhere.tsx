import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronLeft, Film, FolderOpen, HardDrive, History, Search, X } from "lucide-react";
import { api, describeError } from "./api";
import { useChildMode } from "./child-mode";
import { Empty, ShapeToggle } from "./app-chrome";
import { TileArt } from "./TileArt";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { AddonLogo } from "./AddonLogo";
import { FilterTabs } from "./FilterTabs";
import { catalogTypeTag } from "./catalog-labels";
import { locale, t, type Key } from "./i18n";
import { parseSearchScope } from "./search-scope";
import { suggest, type Suggestion } from "./search-suggestions";
import { ScopePicker } from "./ScopePicker";
import { Heading } from "./settings-ui";
import { PersonFace } from "./TitleExtras";
import { Carousel } from "./carousel";
import type {
  PersonHit,
  SearchClusterView,
  SearchMember,
  SearchMemberPage,
  SearchableCatalog,
  SearchSourceClass,
  SearchSourceState,
  TileShape,
} from "./types";
import type { SearchEverywhereController } from "./useSearchEverywhere";

const STATE_KEY: Record<SearchSourceState, Key> = {
  queued: "searchAll.state.queued",
  loading: "searchAll.state.loading",
  ready: "searchAll.state.ready",
  exhausted: "searchAll.state.exhausted",
  stalled: "searchAll.state.stalled",
  failed: "searchAll.state.failed",
  timedOut: "searchAll.state.timedOut",
  indexing: "searchAll.state.indexing",
  unavailable: "searchAll.state.unavailable",
};

const SOURCE_OPTIONS: Array<{ id: "all" | "catalog" | "libraries"; sources: SearchSourceClass[]; label: Key }> = [
  { id: "all", sources: [], label: "searchAll.sourceAll" },
  { id: "catalog", sources: ["catalog"], label: "searchAll.sourceCatalog" },
  { id: "libraries", sources: ["local", "remote"], label: "searchAll.sourceLibraries" },
];
const LIBRARIES_SOURCES = SOURCE_OPTIONS.find((option) => option.id === "libraries")!.sources;

const sameSources = (current: readonly SearchSourceClass[], option: readonly SearchSourceClass[]): boolean =>
  option.length === 0
    ? current.length === 0
    : current.length === option.length && option.every((source) => current.includes(source));

const kindLabel = (kind: SearchClusterView["kind"]): string => {
  if (kind === "movie") return t("catalog.oneMovie");
  if (kind === "series") return t("catalog.oneSeries");
  if (kind === "episode") return t("mediaServer.type.episode");
  if (kind === "season") return t("mediaServer.type.season");
  if (kind === "folder") return t("mediaServer.type.folder");
  return t("mediaServer.tabFiles");
};

const episodeText = (member: SearchMember): string | null => {
  if (member.season == null || member.episode == null) return null;
  if (member.episodeEnd != null && member.episodeEnd > member.episode) {
    return t("searchAll.episodeRange", { season: member.season, episode: member.episode, end: member.episodeEnd });
  }
  return t("searchAll.episodeLabel", { season: member.season, episode: member.episode });
};

/** One title, the way every other grid draws one: its picture, its name and a caption. A list is
 *  about titles, not about sources, so no card names the addon or library it came from; a copy
 *  that is already in a library only earns a small mark. */
export function SearchTile({ title, poster, background, caption, shape, local = false, folder = false, busy = false, dataAttributes, onFocus, onClick }: {
  title: string;
  poster?: string;
  background?: string;
  caption: string;
  shape: TileShape;
  local?: boolean;
  folder?: boolean;
  busy?: boolean;
  dataAttributes?: Record<string, string>;
  onFocus?: () => void;
  onClick: (button: HTMLButtonElement) => void;
}) {
  return <button type="button" className="browse-item" title={title} {...dataAttributes}
    {...(busy ? { disabled: true, "aria-busy": true } : {})} onFocus={onFocus}
    onClick={(event) => onClick(event.currentTarget)}>
    <span className="browse-art">
      <TileArt shape={shape} poster={poster} wide={background} fallback={folder ? <FolderOpen/> : <Film/>}/>
      {local && <i className="fav-mark" title={t("searchAll.badgeLocal")} aria-label={t("searchAll.badgeLocal")}><HardDrive/></i>}
    </span>
    <strong>{title}</strong>
    <small>{caption}</small>
  </button>;
}

/** Memoised: a letter typed into the field must not draw hundreds of cards again. */
const SearchCard = memo(function SearchCard({ cluster, shape, language: _language, onInteract, onOpen }: {
  cluster: SearchClusterView;
  shape: TileShape;
  /** Only here to draw the captions again when the language changes. */
  language: string;
  onInteract: () => void;
  onOpen: (button: HTMLButtonElement, cluster: SearchClusterView) => void;
}) {
  const caption = [
    cluster.year,
    kindLabel(cluster.kind),
    cluster.episodeCount ? t("searchAll.episodes", { count: cluster.episodeCount }) : undefined,
    cluster.kind === "folder" && cluster.itemCount ? t("searchAll.folderItems", { count: cluster.itemCount }) : undefined,
  ].filter(Boolean).join(" · ");
  return <SearchTile title={cluster.title} poster={cluster.poster} background={cluster.background} caption={caption} shape={shape}
    local={cluster.hasLocal} folder={cluster.kind === "folder"}
    dataAttributes={{
      "data-search-card": "true",
      "data-primary-member": cluster.primaryMemberKey,
      "data-member-keys": cluster.memberKeys.join(" "),
    }}
    onFocus={onInteract} onClick={(button) => { onInteract(); onOpen(button, cluster); }}/>;
});

/** One addon answers the same title from several of its catalogues; the chooser lists it once. */
const distinctMembers = (members: SearchMember[]): SearchMember[] => {
  const seen = new Set<string>();
  return members.filter((member) => {
    if (member.locator.kind !== "catalog") return true;
    const key = `${member.locator.addonKey}|${member.locator.type}|${member.locator.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};
/** What a card can open: a series card opens the series, never one of the episodes under it. */
const openableMembers = (cluster: SearchClusterView, members: SearchMember[]): SearchMember[] => {
  const distinct = distinctMembers(members);
  if (cluster.kind !== "series") return distinct;
  const series = distinct.filter((member) => member.kind !== "episode");
  return series.length > 0 ? series : distinct;
};

const addonLabel = (member: SearchMember): string =>
  member.locator.kind === "catalog" ? member.sourceLabel.split(" · ")[0]! : member.sourceLabel;

function MemberChooser({ cluster, members, anchorKey, onOpenMember, onOpenCanonical, onClose }: {
  cluster: SearchClusterView;
  members: SearchEverywhereController["members"];
  anchorKey: string;
  onOpenMember: (member: SearchMember, anchorKey: string, libraryFirst?: boolean) => Promise<void> | void;
  onOpenCanonical?: (canonical: NonNullable<SearchMemberPage["canonical"]>, anchorKey: string, libraryFirst?: boolean) => Promise<void> | void;
  onClose: () => void;
}) {
  const overlay = useRef<HTMLDivElement>(null);
  const [page, setPage] = useState<SearchMemberPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [canonicalError, setCanonicalError] = useState<string | null>(null);
  useDialogFocus(overlay);
  useDialogViewport(overlay);

  useEffect(() => {
    let live = true;
    setLoading(true);
    void members(cluster.primaryMemberKey).then((answer) => {
      if (!live) return;
      setPage(answer);
      setLoadError(null);
    }).catch((error: unknown) => {
      if (live) setLoadError(describeError(error));
    }).finally(() => {
      if (live) setLoading(false);
    });
    return () => { live = false; };
  }, [cluster.primaryMemberKey, members]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const loadMore = async () => {
    if (page?.nextFrom == null) return;
    setLoading(true);
    try {
      const next = await members(cluster.primaryMemberKey, page.nextFrom);
      setPage((current) => current ? {
        ...next,
        members: [...current.members, ...next.members],
      } : next);
      setLoadError(null);
    } catch (error) {
      setLoadError(describeError(error));
    } finally {
      setLoading(false);
    }
  };

  const open = async (member: SearchMember) => {
    setBusy(member.memberKey);
    setRowErrors((current) => {
      const next = { ...current };
      delete next[member.memberKey];
      return next;
    });
    try {
      const libraryFirst = cluster.hasLocal || cluster.hasRemote;
      if (libraryFirst) await onOpenMember(member, member.memberKey, true);
      else await onOpenMember(member, member.memberKey);
    } catch (error) {
      setRowErrors((current) => ({ ...current, [member.memberKey]: describeError(error) }));
    } finally {
      setBusy(null);
    }
  };

  const openCanonical = async () => {
    if (!page?.canonical || !onOpenCanonical) return;
    setBusy("canonical");
    setCanonicalError(null);
    try {
      const libraryFirst = cluster.hasLocal || cluster.hasRemote;
      if (libraryFirst) await onOpenCanonical(page.canonical, anchorKey, true);
      else await onOpenCanonical(page.canonical, anchorKey);
    } catch (error) {
      setCanonicalError(describeError(error));
    } finally {
      setBusy(null);
    }
  };

  return createPortal(<div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true"
    aria-label={t("searchAll.chooserTitle", { title: cluster.title })}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="panel identify-card dialog-split search-chooser">
      <div className="identify-head">
        <h2>{t("searchAll.chooserTitle", { title: cluster.title })}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        {loadError && <p className="login-error" role="alert">{loadError}</p>}
        {loading && !page && <p className="search-chooser-note">{t("common.loading")}</p>}
        {page && <div className="search-member-list">
          {openableMembers(cluster, page.members).map((member) => {
            const episode = episodeText(member);
            return <div className="search-member-row" key={member.memberKey}>
              <div className="search-member-copy">
                <strong>{member.title}</strong>
                <span>{[member.year, episode].filter((value) => value != null).join(" · ")}</span>
                <small>{addonLabel(member)}</small>
                {member.conflict && <em>{t("searchAll.conflict")}</em>}
                {rowErrors[member.memberKey] && <p className="login-error" role="alert">{rowErrors[member.memberKey]}</p>}
              </div>
              <button type="button" disabled={busy !== null} onClick={() => void open(member)}>{t("searchAll.openMember")}</button>
            </div>;
          })}
        </div>}
        {page?.nextFrom != null && <div className="load-more">
          <button type="button" disabled={loading} onClick={() => void loadMore()}>
            {loading ? t("common.loadingMore") : t("searchAll.loadMore")}
          </button>
        </div>}
        {page?.canonical && onOpenCanonical && <div className="search-title-page">
          <button type="button" disabled={busy !== null} onClick={() => void openCanonical()}>{t("searchAll.openTitlePage")}</button>
          {canonicalError && <p className="login-error" role="alert">{canonicalError}</p>}
        </div>}
      </div>
      <footer className="dialog-foot"><button type="button" onClick={onClose}>{t("common.close")}</button></footer>
    </div>
  </div>, document.body);
}

export function SearchResults({ search, shape, onOpenMember, onOpenCanonical, onRecord }: {
  search: SearchEverywhereController;
  shape: TileShape;
  onOpenMember: (member: SearchMember, anchorKey: string, libraryFirst?: boolean) => Promise<void> | void;
  onOpenCanonical?: (canonical: NonNullable<SearchMemberPage["canonical"]>, anchorKey: string, libraryFirst?: boolean) => Promise<void> | void;
  onRecord?: (query: string) => void;
}) {
  const root = useRef<HTMLDivElement>(null);
  const previousPosition = useRef(0);
  const membersRef = useRef(search.members);
  membersRef.current = search.members;
  const members = useCallback((memberKey: string, from = 0) => membersRef.current(memberKey, from), []);
  const [chooser, setChooser] = useState<SearchClusterView | null>(null);
  const clusters = useMemo(() => new Map((search.snapshot?.clusters ?? []).map((cluster) => [cluster.key, cluster])), [search.snapshot]);
  const unidentified = useMemo(() => new Map((search.snapshot?.unidentified ?? []).map((cluster) => [cluster.key, cluster])), [search.snapshot]);
  const mainCards = search.order.flatMap((key) => {
    const cluster = clusters.get(key);
    return cluster ? [cluster] : [];
  });
  const unidentifiedCards = search.unidentifiedOrder.flatMap((key) => {
    const cluster = unidentified.get(key);
    return cluster ? [cluster] : [];
  });
  const waiting = search.committed
    ? search.snapshot?.sources.filter((source) => source.state === "queued" || source.state === "loading" || source.state === "indexing").length
      ?? (search.sources.length || 3)
    : 0;
  const canLoadMore = search.snapshot?.sources.some((source) => source.hasMore) ?? false;
  const busy = Boolean(search.committed) && (!search.snapshot || search.previousQuery);

  const tail = useRef<HTMLDivElement>(null);
  const loadMoreRef = useRef(search.loadMore);
  loadMoreRef.current = search.loadMore;
  const markInteractedRef = useRef(search.markInteracted);
  markInteractedRef.current = search.markInteracted;
  const ready = canLoadMore && waiting === 0 && !search.previousQuery && !search.pageFailed;
  useEffect(() => {
    if (!ready) return;
    const scrollParent = root.current?.closest<HTMLElement>(".browse-scroll") ?? null;
    const check = (byScroll: boolean) => {
      const element = tail.current;
      if (!element) return;
      const margin = Math.min(600, window.innerHeight);
      const bottom = scrollParent?.getBoundingClientRect().bottom ?? window.innerHeight;
      if (element.getBoundingClientRect().top <= bottom + margin) {
        if (byScroll) markInteractedRef.current();
        loadMoreRef.current();
      }
    };
    check(false);
    const onScroll = () => check(true);
    const onResize = () => check(false);
    (scrollParent ?? window).addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onResize);
    return () => {
      (scrollParent ?? window).removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onResize);
    };
  }, [ready, search.snapshot?.revision]);

  useEffect(() => {
    if (!search.focusAnchor || chooser) return;
    const cards = [...(root.current?.querySelectorAll<HTMLElement>("[data-search-card]") ?? [])];
    if (!cards.length) return;
    const found = cards.findIndex((card) => (card.dataset.memberKeys ?? "").split(" ").includes(search.focusAnchor!));
    const index = found >= 0 ? found : Math.min(previousPosition.current, cards.length - 1);
    const card = cards[index];
    if (!card) return;
    previousPosition.current = index;
    if (found < 0) search.setFocusAnchor(card.dataset.primaryMember ?? null);
    card.focus({ preventScroll: true });
  }, [search.focusAnchor, search.order, search.unidentifiedOrder, chooser]);

  const openCluster = async (button: HTMLButtonElement, cluster: SearchClusterView) => {
    previousPosition.current = [...(root.current?.querySelectorAll<HTMLElement>("[data-search-card]") ?? [])].indexOf(button);
    const libraryFirst = cluster.hasLocal || cluster.hasRemote;
    if (search.committed && !search.previousQuery) onRecord?.(search.committed);
    try {
      const page = await members(cluster.primaryMemberKey);
      if (page.canonical && onOpenCanonical) {
        if (libraryFirst) await onOpenCanonical(page.canonical, cluster.primaryMemberKey, true);
        else await onOpenCanonical(page.canonical, cluster.primaryMemberKey);
        return;
      }
      const distinct = openableMembers(cluster, page.members);
      if (distinct.length === 1 && (page.nextFrom == null || cluster.kind === "series")) {
        if (libraryFirst) await onOpenMember(distinct[0]!, distinct[0]!.memberKey, true);
        else await onOpenMember(distinct[0]!, distinct[0]!.memberKey);
        return;
      }
    } catch { /* the chooser reports what failed */ }
    search.markInteracted();
    setChooser(cluster);
  };

  const openRef = useRef(openCluster);
  openRef.current = openCluster;
  const open = useCallback((button: HTMLButtonElement, cluster: SearchClusterView) => void openRef.current(button, cluster), []);
  const interact = useCallback(() => markInteractedRef.current(), []);

  return <div className="search-results-panel" ref={root}>
    {search.error && <p className="search-error" role="alert">{search.error}</p>}
    {search.previousQuery && <p className="search-previous-label">{t("searchAll.previousQuery")}</p>}
    <div className={`browse-grid section-grid search-results tile-shape-${shape}${search.previousQuery ? " previous-query" : ""}`} aria-busy={busy || undefined}>
      {mainCards.map((cluster) => <SearchCard key={cluster.key} cluster={cluster} shape={shape} language={locale()}
        onInteract={interact} onOpen={open}/>)}
      {search.snapshot && !busy && waiting === 0 && !canLoadMore && !mainCards.length && !unidentifiedCards.length && <Empty icon={<Search/>} title={t("catalog.emptySearchTitle")} text={t("searchAll.emptyText")}/>}
    </div>
    {(canLoadMore || waiting > 0) && search.snapshot && <div ref={tail} className="load-more" aria-hidden="true">
      {waiting > 0 && <span>{t(mainCards.length || unidentifiedCards.length ? "common.loadingMore" : "searchAll.state.loading")}</span>}
    </div>}
    {search.pageFailed && canLoadMore && <div className="load-more" role="alert">
      <span>{search.pageFailed}</span>
      <button type="button" onClick={search.loadMore}>{t("common.retry")}</button>
    </div>}
    {search.snapshot?.limitReached && <p className="search-limit">{t("searchAll.limitReached")}</p>}
    {unidentifiedCards.length > 0 && <details className="search-unidentified">
      <summary>{t("searchAll.unidentified", { count: unidentifiedCards.length })}</summary>
      <div className={`browse-grid section-grid search-results tile-shape-${shape}`}>
        {unidentifiedCards.map((cluster) => <SearchCard key={cluster.key} cluster={cluster} shape={shape} language={locale()}
          onInteract={interact} onOpen={open}/>)}
      </div>
    </details>}
    {chooser && <MemberChooser cluster={chooser} members={members} anchorKey={search.focusAnchor ?? chooser.primaryMemberKey}
      onOpenMember={onOpenMember} onOpenCanonical={onOpenCanonical} onClose={() => setChooser(null)}/>}
  </div>;
}

export function SearchEverywhere({ search, shape, onToggleShape, searchable, recent, onRecord, onForget, onRefreshRecent, onOpenMember, onOpenCanonical, onOpenPerson, nameSearchNotice = false }: {
  search: SearchEverywhereController;
  shape: TileShape;
  onToggleShape: () => void;
  searchable: SearchableCatalog[];
  /** The account's history, newest first; empty when it is not kept. */
  recent: string[];
  onRecord: (query: string) => void;
  onForget: (query: string) => void;
  /** Reads the history again as the field takes the focus. */
  onRefreshRecent: () => void;
  onOpenMember: (member: SearchMember, anchorKey: string, libraryFirst?: boolean) => Promise<void> | void;
  onOpenCanonical: (canonical: NonNullable<SearchMemberPage["canonical"]>, anchorKey: string, libraryFirst?: boolean) => Promise<void> | void;
  onOpenPerson: (person: { id: number; name: string }) => void;
  /** A person without a TMDB id was searched by name. */
  nameSearchNotice?: boolean;
  /** Returns to the Library place Search was opened from. */
}) {
  const { child, catalogue } = useChildMode();
  // A child without the catalogue has only the libraries to search, so there is nothing to pick.
  const sourceChoice = !child || catalogue;
  const root = useRef<HTMLElement>(null);
  const composing = useRef(false);
  const [people, setPeople] = useState<PersonHit[]>([]);
  const peopleSection = useRef<HTMLElement>(null);
  const peopleStrip = useRef<HTMLDivElement>(null);
  const hadPeople = useRef(false);
  const librariesOnly = sameSources(search.sources, LIBRARIES_SOURCES);
  const waiting = search.committed
    ? search.snapshot?.sources.filter((source) => source.state === "queued" || source.state === "loading" || source.state === "indexing").length
      ?? (search.sources.length || 3)
    : 0;
  const unanswered = (search.snapshot?.sources ?? []).filter((source) => source.state === "failed" || source.state === "timedOut" || source.state === "unavailable").length;
  // The strip earns its row only while sources still answer or one of them did not.
  const stripShown = !!search.committed && !(search.error && !search.snapshot) && (waiting > 0
    || (search.snapshot?.sources ?? []).some((source) => source.retryable || (source.state !== "ready" && source.state !== "exhausted")));

  const markInteracted = useRef(search.markInteracted);
  markInteracted.current = search.markInteracted;
  useEffect(() => {
    const onScroll = () => { if (window.scrollY > 200) markInteracted.current(); };
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  useEffect(() => {
    const query = search.committed.trim();
    // People come from TMDB, which a child account never reaches.
    if (child || query.length < 2 || librariesOnly) {
      setPeople([]);
      return;
    }
    const controller = new AbortController();
    setPeople([]);
    void api.searchPeople(query, locale(), controller.signal).then((answer) => {
      if (controller.signal.aborted) return;
      setPeople(Array.isArray(answer.people) ? answer.people : []);
    }).catch(() => {
      if (controller.signal.aborted) return;
      setPeople([]);
    });
    return () => controller.abort();
  }, [search.committed, librariesOnly, child]);

  useLayoutEffect(() => {
    const shown = people.length > 0;
    if (shown && !hadPeople.current && window.scrollY > 0) {
      const node = peopleSection.current;
      if (node) window.scrollBy(0, node.getBoundingClientRect().height);
    }
    hadPeople.current = shown;
  }, [people]);

  /** A phone's keyboard would cover the results, and a field that keeps the focus is scrolled back
   *  into view as the page re-renders under the reader's finger. */
  const releaseFieldOnTouch = () => {
    if (navigator.maxTouchPoints > 0 || window.matchMedia?.("(pointer: coarse)").matches) field.current?.blur();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (composing.current) return;
    recordWhenAnswered.current = search.draft.trim() || null;
    closeSuggestions();
    search.submit();
    releaseFieldOnTouch();
  };
  /** A submitted query joins the history only once its first answer is on screen. */
  const recordWhenAnswered = useRef<string | null>(null);
  useEffect(() => {
    const query = recordWhenAnswered.current;
    if (!query) return;
    if (query !== search.committed) { recordWhenAnswered.current = null; return; }
    if (!search.snapshot || search.previousQuery) return;
    recordWhenAnswered.current = null;
    onRecord(query);
  }, [search.committed, search.snapshot, search.previousQuery, onRecord]);

  // The same list the Catalog search drops under its field: recent searches only, since this
  // screen keeps no pool of titles to suggest.
  const field = useRef<HTMLInputElement>(null);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [activeSuggestion, setActiveSuggestion] = useState(-1);
  const suggestions = suggestOpen ? suggest({ draft: search.draft, recent: recent.map((query) => ({ query })), candidates: [] }) : [];
  const activeOption = activeSuggestion < suggestions.length ? activeSuggestion : -1;
  const closeSuggestions = () => { setSuggestOpen(false); setActiveSuggestion(-1); };
  const chooseSuggestion = (suggestion: Suggestion) => {
    recordWhenAnswered.current = suggestion.text;
    closeSuggestions();
    search.setDraft(suggestion.text);
    search.submit();
    releaseFieldOnTouch();
  };

  const catalogOnly = search.sources.length === 1 && search.sources[0] === "catalog";
  const [scopeOpen, setScopeOpen] = useState(false);
  const scopeValue = search.scope?.catalogId && search.scope.catalogType
    ? `catalog:${search.scope.addonKey}:${search.scope.catalogType}:${search.scope.catalogId}`
    : search.scope?.addonKey ? `addon:${search.scope.addonKey}` : "";
  const chooseScope = (value: string) => {
    const next = parseSearchScope(value);
    search.setScope(next.addonKey ? {
      addonKey: next.addonKey,
      ...(next.catalogType ? { catalogType: next.catalogType } : {}),
      ...(next.catalogId ? { catalogId: next.catalogId } : {}),
    } : null);
  };
  const scopeCatalog = search.scope?.catalogId && search.scope.catalogType
    ? searchable.find((item) => item.addonKey === search.scope?.addonKey && item.type === search.scope.catalogType && item.id === search.scope.catalogId)
    : undefined;
  const scopeAddon = search.scope?.addonKey ? searchable.find((item) => item.addonKey === search.scope?.addonKey) : undefined;
  const scopeLabel = !search.scope?.addonKey
    ? t("search.shared")
    : scopeCatalog
      ? `${scopeCatalog.name} · ${catalogTypeTag(scopeCatalog.type)}`
      : (scopeAddon?.addonName ?? t("search.shared"));
  const lockedType = search.scope?.catalogType;
  const pickScope = (value: string) => {
    chooseScope(value);
    const picked = parseSearchScope(value);
    if (picked.catalogType === "movie" || picked.catalogType === "series") search.setKind(picked.catalogType);
    setScopeOpen(false);
  };

  return <section className="search-everywhere" ref={root}>
    <Heading eyebrow={t("searchAll.eyebrow")} title={t("searchAll.title")}/>
    <form className="search-everywhere-form" role="search" onSubmit={submit}>
      <div className="search-input">
        <Search/>
        <input ref={field} data-search-input role="combobox" autoComplete="off" aria-label={t("searchAll.placeholder")}
          aria-autocomplete="list" aria-expanded={suggestions.length > 0} aria-controls="search-all-suggestions"
          aria-activedescendant={activeOption >= 0 ? `search-all-suggestion-${activeOption}` : undefined}
          autoCorrect="off" placeholder={t("searchAll.placeholder")} value={search.draft}
          onFocus={() => {
            // The query being answered has nothing to be offered, and the list would cover the results.
            setSuggestOpen(!search.committed || search.draft.trim() !== search.committed);
            onRefreshRecent();
          }} onBlur={closeSuggestions}
          onChange={(event) => { search.setDraft(event.target.value); setSuggestOpen(true); setActiveSuggestion(-1); }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              if (!suggestions.length) { setSuggestOpen(true); return; }
              event.preventDefault();
              // The cycle passes through -1, the typed text itself, between the last row and the first.
              const next = activeOption + (event.key === "ArrowDown" ? 1 : -1);
              setActiveSuggestion(next >= suggestions.length ? -1 : next < -1 ? suggestions.length - 1 : next);
            } else if (event.key === "Enter" && activeOption >= 0) { event.preventDefault(); chooseSuggestion(suggestions[activeOption]!); }
            else if (event.key === "Delete" && event.shiftKey && activeOption >= 0) { event.preventDefault(); onForget(suggestions[activeOption]!.text); }
            else if (event.key === "Escape" && suggestions.length) { event.preventDefault(); closeSuggestions(); }
          }}
          onCompositionStart={() => { composing.current = true; search.compositionStart(); }}
          onCompositionEnd={(event) => { composing.current = false; search.compositionEnd(event.currentTarget.value); }}/>
      </div>
      <button className="primary" type="submit"><Search/> {t("searchAll.submit")}</button>
      {search.committed && <button type="button" onClick={search.clear}><X/> {t("mediaServer.clearSearch")}</button>}
      {suggestions.length > 0 && <ul id="search-all-suggestions" role="listbox" aria-label={t("catalog.suggestions")} className="search-suggestions">{suggestions.map((suggestion, index) =>
        <li key={suggestion.text} id={`search-all-suggestion-${index}`} role="option" aria-selected={index === activeOption} className={index === activeOption ? "active" : undefined}
          onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()} onClick={() => chooseSuggestion(suggestion)}>
          <History/><span>{suggestion.text}</span><small>{t("catalog.suggestRecent")}</small>
          {/* Outside the tab order: the list is reached through the field, and Shift+Delete does the same. */}
          <button type="button" className="forget-recent" tabIndex={-1} aria-label={t("catalog.forgetRecent")} title={t("catalog.forgetRecent")}
            onPointerDown={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => { event.stopPropagation(); onForget(suggestion.text); }}><X/></button></li>)}</ul>}
    </form>
    <div className="filterbar section-filter search-filters">
      {sourceChoice && <div className="search-filter-group">
        <span aria-hidden="true">{t("searchAll.sourcesToggle")}</span>
        <FilterTabs label={t("searchAll.sourcesToggle")}
          value={SOURCE_OPTIONS.find((option) => sameSources(search.sources, option.sources))?.id ?? ""}
          onChange={(id) => search.setSources(SOURCE_OPTIONS.find((option) => option.id === id)!.sources)}
          tabs={SOURCE_OPTIONS.map((option) => ({ value: option.id, label: t(option.label) }))}/>
      </div>}
      {search.library && <button type="button" className="search-library-chip" aria-label={t("searchAll.libraryClear")} onClick={() => search.clearLibrary()}>{t("searchAll.libraryChip", { title: search.library.title })}</button>}
      {catalogOnly && <label><span>{t("catalog.searchScope")}</span>
        <button type="button" className="scope-trigger" aria-haspopup="dialog" aria-label={`${t("catalog.searchScope")}: ${scopeLabel}`} onClick={() => setScopeOpen(true)}>
          {scopeAddon && <AddonLogo addonKey={scopeAddon.addonKey} name={scopeAddon.addonName}/>}
          <span>{scopeLabel}</span>
          <ChevronDown className="scope-chevron"/>
        </button>
      </label>}
      {catalogOnly && scopeOpen && <ScopePicker searchable={searchable} value={scopeValue}
        type={lockedType || search.kind === "all" ? "" : search.kind} onPick={pickScope} onClose={() => setScopeOpen(false)}/>}
      <div className="search-filter-group">
        <span aria-hidden="true">{t("catalog.type")}</span>
        <FilterTabs label={t("catalog.type")} value={search.kind} onChange={search.setKind}
          tabs={([
            ["all", "searchAll.kindAll"],
            ["movie", "searchAll.kindMovies"],
            ["series", "searchAll.kindSeries"],
          ] as const).map(([value, key]) => ({ value, label: t(key), disabled: Boolean(lockedType) && value !== lockedType }))}/>
        {lockedType && <small className="filter-note">{t("catalog.typeLocked")}</small>}
      </div>
      {!child && <ShapeToggle shape={shape} onToggle={onToggleShape}/>}
    </div>
    {stripShown && <div className="search-source-strip">
      <div className="search-source-summary" aria-live="polite" role="status">
        {waiting > 0 ? t("searchAll.statusLoading", { count: waiting }) : unanswered > 0 ? t("searchAll.statusFailed", { count: unanswered }) : t("searchAll.statusDone")}
      </div>
      <details>
        <summary>{t("searchAll.sourcesToggle")}</summary>
        <div className="search-source-list">
          {(search.snapshot?.sources ?? []).map((source) => <div className={`search-source-state${source.stale ? " stale" : ""}`} key={source.id}>
            <strong>{source.label}</strong>
            <span>{t(STATE_KEY[source.state])}</span>
            {source.stale && <small>{t("searchAll.stale")}</small>}
            {source.errorCode && <small className="search-source-error">{source.errorCode}</small>}
            {source.retryable && <button type="button" onClick={() => search.retry(source.id)}>{t("searchAll.retry")}</button>}
          </div>)}
        </div>
      </details>
    </div>}
    {nameSearchNotice && <p className="person-name-search" role="note">{t("person.nameSearch")}</p>}
    {people.length > 0 && <section ref={peopleSection} className="search-people">
      <h3>{t("searchAll.people")}</h3>
      <Carousel strip={peopleStrip}>
        <div className="search-people-strip" ref={peopleStrip}>
          {people.map((person) => <button type="button" className="search-person" key={person.id}
            onClick={() => onOpenPerson({ id: person.id, name: person.name })}>
            <PersonFace name={person.name} photo={person.photo}/>
            <strong>{person.name}</strong>
            <small>{t(person.knownFor === "acting" ? "person.acting" : "person.crew")} · {person.knownTitles.slice(0, 2).join(", ")}</small>
          </button>)}
        </div>
      </Carousel>
    </section>}
    <SearchResults search={search} shape={shape} onOpenMember={onOpenMember} onOpenCanonical={onOpenCanonical} onRecord={onRecord}/>
  </section>;
}

import { FormEvent, ReactNode, Suspense, TouchEvent as ReactTouchEvent, UIEvent, WheelEvent as ReactWheelEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { genreLabel } from "./genres";
import { useCrumbsAtEnd } from "./crumbs";
import { ArrowDown, BarChart3, BellRing, History, ArrowUp, Check, RectangleHorizontal, RectangleVertical, Copy, FolderInput, FolderOpen, Home as HomeIcon, ImageOff, Images, Info, LayoutGrid, Layers, Maximize2, PanelRight, List, ListPlus, ListVideo, MoreVertical, PanelLeftClose, PanelLeftOpen, Pencil, PenLine, RotateCcw, ShieldQuestion, Shuffle, SlidersHorizontal, Sparkles, Star, Link2, ChevronDown, ChevronLeft, ChevronRight, CirclePlay, Download, Film, FolderCog, HardDrive, Library, PackagePlus, Play, Plus, RefreshCw, Search, SearchX, Settings, Subtitles, Trash2, X, WifiOff } from "lucide-react";
import { preloadLibraryPosters, scheduleIdle } from "./library-preload";
import { CLEARABLE_SETTINGS, SettingsSaves, withoutAccountSettings } from "./settings-merge";
import { addonsSectionFor, openSettingsSection, visibleSettingsSections } from "./settings-sections";
import { announceAccountChange, api, ApiError, ChildRefusedError, describeError, onAccountChange, savedText, saveToDevice } from "./api";
import { childViewAllowed, narrowSession, setChildSession } from "./child-policy";
import { ChildModeProvider } from "./child-mode";
import { markSignedIn, takeLostSession } from "./signed-out-notice";
import { LoginScreen, PasswordChangeRequired, TwoFactorSetupRequired } from "./Login";
import { clearPairLink, PairDeviceDialog, pairLinkCode } from "./PairDeviceDialog";
import { ProfileSwitcher } from "./ProfileSwitcher";
import { AccountMenu } from "./AccountMenu";
import { AvatarPicker } from "./AvatarPicker";
import { bytes, Heading, hideBroken } from "./settings-ui";
import { Player } from "./Player";
import { TrailerPlayer } from "./TrailerPlayer";
import { IdentifyDialog } from "./IdentifyDialog";
import { NameDialog } from "./NameDialog";
import { RenamePatternDialog } from "./RenamePatternDialog";
import { LibraryManagerDialog, libraryTypeLabel } from "./LibraryManager";
import { LocalLibraryDetail, boundRef, forgetKnownSeries, type AlternativePlay, type LocalDetailItem } from "./LocalLibraryDetail";
import { LibraryDeleteDialog } from "./LibraryDeleteDialog";
import { deleteQuestion, episodeInstead, folderLeft, goneWith, libraryDeleteTargets, type LibraryDeleteTarget } from "./library-delete";
import { EpisodePicker } from "./EpisodePicker";
import { LocalEpisodePicker } from "./LocalEpisodePicker";
import { chosenEpisode as chosenLocalEpisode, useLocalSeries, type WantedEpisode } from "./LocalSeriesDetail";
import { DetailDescription, DetailHero } from "./DetailHero";
import { TileMenu } from "./tile-menu";
import { folderTitle, LibraryItem, LibraryItemMenu, rowDescription } from "./library-item";
import { LibraryTile } from "./library-tile";
import { TitleChips } from "./TitleChips";
import { remoteMosaicArtwork } from "./remote-artwork";
import { PosterMosaic, TileArt } from "./TileArt";
import { MoveDialog } from "./MoveDialog";
import { heldEpisodes } from "./catalogue-bulk";
import { libraryOfPath, libraryRightsOf } from "./library-rights";
import { SaveTargetDialog } from "./SaveTargetDialog";
import { offeredLibraries, sourceTargetRule, type SaveTarget } from "./save-target";
import { SuggestionsDialog } from "./SuggestionsDialog";
import { SeriesDownloadDialog, usableDeviceProfile, usableProfile } from "./SeriesDownloadDialog";
import { SeriesBulkDialog } from "./SeriesBulkDialog";
import { FollowDialog, toEpisodes } from "./FollowDialog";
import { FollowChip, followKey, TitleFollows, type FollowTitle } from "./title-follow";
import { FollowingPage } from "./FollowingPage";
import { KeepListButton } from "./KeepListDialog";
import { ListsPage } from "./ListsPage";
import { AddToListDialog, type AddToListTitle } from "./AddToListDialog";
import { ResumeView } from "./ResumeView";
import { mergeUnfinished, sameJobs } from "./downloads-poll";
import { report } from "./diagnostics";
import { label, titleLanguage } from "./languages";
import { askConfirm } from "./confirm-dialog";
import { DEVICE_ROOT, deviceAnswers, devicePath, inDevice, isDeviceStream, serverPath } from "./device-library";
import { useDeviceLibrary, useHomeWithDevice } from "./use-device-library";
import { isComing, keepInPocket, listenToPocket, pocketLabel, pocketName, pocketSaveAction, pocketTitlesUnder, removePocketTitles, runPocketAction, usePocket, type PocketTarget, type PocketTitle } from "./pocket";
import { locale, localeTag, setLocale, t, useI18n, type Key, serverText } from "./i18n";
import { changeViewer, reconcileViewer } from "./push-viewer";
import { linkPushAfterSignIn } from "./DeviceList";
import { currentSubscription, meIdentity, pushRefreshPending, pushSupport, refreshSubscription, viewerIdentity } from "./push-subscription";
import { runtimeLabel } from "./runtime-format";
import { addonNotices, canQueue, catalogAddonCounts, catalogPlaybackChoice, catalogSourceRows, filmHasNoSource, homeFallback, isLocalStream, isRemoteStream, LOCAL_SOURCE, noticeText, offeredStreams, pickDefaultStream, pickNextEpisodeStream, remoteFilterId, remoteSourceFilter, repickStream, sortRuleId, streamLanguages, visibleCatalogStreams, type StreamOrder, pendingAcrossSettle } from "./streams";
import { deviceStreamSort, deviceStreamSortAway, effectiveStreamOrders, rememberDeviceStreamSort, rememberDeviceStreamSortAway } from "./device-stream-sort";
import { FailedLibraries } from "./FailedLibraries";
import { freshPrefetch, NEXT_PREFETCH_FRESH_MS } from "./next-prefetch";
import { providerLabel, sourceSortLabel, SourceFilters, SourceRows, streamLabel } from "./source-rows";
import { refreshNetwork, useNetworkAway } from "./network-place";
import { alternativeProgressSaved, sourceProgressOwner, type SourceProgressOwner } from "./source-progress";
import { panelProgressAddonKey } from "./player-progress";
import { alternativeSaveRequest, type AlternativeSave } from "./alternative-save";
import { catalogueSaveNamesTitle } from "./catalogue-save";
import { sourceIdentity } from "./library-detail-sources";
import { parseSearchScope } from "./search-scope";
import { createLiveSearch, type LiveSearch, type LiveSearchState } from "./live-search";
import { rankByTitle } from "./title-match";
import { CandidatePool, suggest, type Suggestion } from "./search-suggestions";
import { detailArt, galleryPayload, gridArt, listedArt, localizedDownloadTitle, mergeMetaDetail } from "./meta";
import { resumeVideo, type ResumeTarget } from "./resume-target";
import { emptyViews, mergeEarlyCatalog, prefsFor, pushRecentCatalog, scopeOf, withCatalog, withDownloads, withExtra, withLibrary } from "./views";
import type { CatalogueEpisodes } from "./season-facts";
import { StartReads } from "./start-reads";
import { ArtworkProximity } from "./artwork-proximity";
import { Empty, Nav, Onboarding } from "./app-chrome";
import { FavoritesView, favoriteKey } from "./FavoritesView";
import { CatalogueTitleDetail, catalogueStreamId, type CatalogueDetailTarget } from "./CatalogueTitleDetail";
import { AddonRowView } from "./AddonRowView";
import { DetailRatings, ratingsFrom } from "./detail-copy";
import { episodeLine } from "./episode-code";
import { TitleExtraFacts, TitleExtrasActions } from "./TitleExtras";
import { clearTitleExtrasCache, useTitleExtras } from "./title-extras";
import { clearSeasonRatingsCache } from "./episode-ratings";
import { clearFilmSeriesCache, refreshFilmSeries } from "./film-series";
import { FilmSeriesDownloadDialog, type FilmSeriesDownloadRequest } from "./FilmSeriesDownloadDialog";
import { TripNavigation, type TripLimits } from "./TripDialog";
import { Downloads } from "./DownloadsPage";
import { Home } from "./Home";
import { clearHomeCache } from "./home-cache";
import { SearchEverywhere } from "./SearchEverywhere";
import { PersonView } from "./PersonView";
import { captureScroll, restoreScroll, snapshotScrollTop, type ScrollSnapshot } from "./scroll-snapshot";
import { useSearchEverywhere } from "./useSearchEverywhere";
import { usePagedList } from "./use-paged-list";
import { useSystemBack } from "./use-system-back";
import { folderLevels, foldersBelow, foldersTo, parentFolder } from "./library-levels";
import { placesOutdated, usePagePlace } from "./page-places";
import { useCatalogLoader } from "./use-catalog-loader";
import { useLibraryBrowse } from "./use-library-browse";
import { firstVisibleAnchor, useScrollMemory, type PlaybackAnchor } from "./use-scroll-memory";
import { useFolderScroll } from "./use-folder-scroll";
import { useTitleSources } from "./use-title-sources";
import { HereMark } from "./HereMark";
import type { HomeCardActions } from "./HomeCard";
import { useHome } from "./useHome";
import type { ShowAllTarget } from "./home-cards";
import type { HomeCard } from "../../server/src/home";
import { homeListRowId, parseHomeCatalogRowId } from "../../server/src/home";
import { MoreMenu, type MoreItem } from "./MoreMenu";
import { LiveTvProvider, PlayOnTvMenuItem } from "./LiveTv";
import { PartyMenuItem, partyLinkCode, PartyProvider, useParty } from "./Party";
import { sameTitle } from "./party-sync";
import { namedTitle, targetTitle } from "./live-tv";
import { MediaGallery } from "./MediaGallery";
import { catalogueGalleryImages, mergeGallery, localGalleryImage, type GalleryImage } from "./gallery-images";
import { forgetLibraryEnrichment, loadTitleGallery, useCatalogueStills, type CatalogueRef } from "./title-enrichment";
import { lazyScreen, LazyScreenBoundary } from "./lazy-screen";
import { ViewBoundary } from "./view-boundary";
import { rememberedStartView, rememberStartView, resolveStartView } from "./start-view";
import { checkServerVersion, reloadForUpdate, reloadPage, takeUpdateResume, updatePending } from "./app-update";
import { draftEdits, hasUnsavedDrafts, useUnsavedDraft } from "./unsaved-drafts";
import { forgetPendingOp, OPS_LEFT_EVENT, pendingOps, rememberPendingOp, watchedOps } from "./pending-library-ops";
import { viewAllowed } from "./view-allowed";
import { layoutKey, rememberedLayout, rememberLayout } from "./layout-memory";
import { rememberedRootCount } from "./remote-roots-memory";
import { RemoteRootsPlaceholder } from "./RemoteRootsPlaceholder";
import { initialSidebarCollapsed, toCssPx, useUiScale } from "./ui-scale";
import { useLibrarySources } from "./library-sources";
import { streamGroupLabel } from "./source-rows";
import { playbackIdentity } from "./playback-identity";
import { episodeWatched, useWatchedTitle } from "./watch-history";
import { useTitleStatus } from "./title-status";
import { appDrawsBars, insideApp, tellApp, useAppFrame, useAppPlace, useAppStand, type PagePlace, type PageStand } from "./embedded";
import { readOpenAddress, withoutOpenAddress, type OpenAddress } from "./open-address";
import { waitForProgressSaves } from "./progress-wait";
import type { Addon, Avatar, BuildInfo, BrowseFile, BrowseItem, BrowseLibrary, BrowseSeries, CatalogueBulkRequest, DeviceTransfer, DownloadsViewPrefs, FavoriteCatalogItem, FavoriteFilter, FavoriteItem, FavoriteLibraryItem, FavoriteRemoteItem, FollowView, LibraryOp, LibraryOpsState, LibrarySort, LibraryRight, LibraryView, LibraryViewPrefs, LiveTitle, PartyTitle, MediaServerProvider, NewEpisode, PocketHere, ProfileSelection, ProfilesAnswer, ProgressEntry, RemoteLibrary, ResumeFilter, SeriesBulkRequest, TitleStatus, UserViews, WatchlistEntry, AddonDownloadSettings, Catalog, CatalogViewPrefs, Download as DownloadJob, DownloadSelection, Inspection, Meta, QueueHalt, ScanState, SearchableCatalog, Session, Settings as AppSettings, SettingsPatch, SiteLink, SourceProfile, Stream, Subtitle, TitleRow, Trailer, Video, SearchState } from "./types";
import type { DownloadDrainView, DownloadWindowState } from "../../server/src/api-types";
import { AddonLogo } from "./AddonLogo";
import { CatalogFilters, consumePickerFocusReturn } from "./CatalogFilters";
import { FilterTabs } from "./FilterTabs";
import { catalogTypeTag } from "./catalog-labels";
import { CatalogTile, catalogTileKey, progressByTile, type CatalogTileActions } from "./CatalogTile";
import { ScopePicker } from "./ScopePicker";
import {
  browseMembers,
  browseCatalogs,
  catalogRefKey,
  type BrowseCatalog,
  effectiveGenre,
  genreOptions as catalogGenreOptions,
  samePair,
  isBrowsable,
  needsSearch,
  refOf,
  sameRef,
  scopeCatalogValue,
  type CatalogRef,
} from "./catalog-picker-model";

/** The same jobs the server counts as an unfinished run of the queue. */
export const jobInRun = (job: Pick<DownloadJob, "status" | "pauseReason">): boolean =>
  ["queued", "waiting", "checking", "downloading"].includes(job.status)
  || (job.status === "paused" && (job.pauseReason === "storage" || job.pauseReason === "schedule"));

export const queueDrainNotice = (
  drain: DownloadDrainView | null,
  username: string,
  lastNotified: { current: string | null },
  storage?: Pick<Storage, "getItem" | "setItem">,
  /** The queue runs again: that it finished before is news only for what did not download. */
  running = false,
): string | null => {
  if (!drain || (running && !drain.failed) || lastNotified.current === drain.id) return null;
  const key = `downloads-drain-seen:${username}`;
  try {
    if ((storage ?? localStorage).getItem(key) === drain.id) {
      lastNotified.current = drain.id;
      return null;
    }
  } catch { /* storage may be unavailable */ }
  lastNotified.current = drain.id;
  try { (storage ?? localStorage).setItem(key, drain.id); } catch { /* storage may be unavailable */ }
  const text = drain.failed > 0
    ? drain.paused > 0 ? "downloads.queueFinishedWithPaused" : "downloads.queueFinished"
    : drain.paused > 0 ? "downloads.queueFinishedOnlyPaused" : "downloads.queueFinishedAll";
  return t(text, {
    completed: drain.completed,
    failed: drain.failed,
    paused: drain.paused,
  });
};

export const sameJson = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

const RemoteLibraryBrowser = lazyScreen(() => import("./RemoteLibraryBrowser").then((module) => module.RemoteLibraryBrowser));
const StatsPanel = lazyScreen(() => import("./Stats").then((module) => module.StatsPanel));
const SettingsPage = lazyScreen(() => import("./SettingsPage").then((module) => module.SettingsPage));

/** The library choices this browser kept before they moved onto the account. Read once and
 *  handed to the visible libraries; private mode may forbid storage, hence the try/catch. */
const recall = <T extends string>(key: string, allowed: readonly T[], fallback: T): T => {
  try { const value = localStorage.getItem(`library-${key}`); return allowed.includes(value as T) ? value as T : fallback; }
  catch { return fallback; }
};
const LEGACY_KEYS = ["sort", "order", "view", "favorites"] as const;
const legacyLibraryView = (): LibraryViewPrefs | null => {
  try {
    if (!LEGACY_KEYS.some((key) => localStorage.getItem(`library-${key}`) !== null)) return null;
    return {
      sort: recall("sort", ["name", "added", "size", "random"] as const, "name") as LibrarySort,
      order: recall("order", ["asc", "desc"] as const, "asc"),
      favoritesOnly: recall("favorites", ["0", "1"] as const, "0") === "1",
      groupSeries: false,
      view: recall("view", ["grid", "list"] as const, "grid"),
    };
  } catch { return null; }
};
const forgetLegacy = () => { try { for (const key of LEGACY_KEYS) localStorage.removeItem(`library-${key}`); } catch { /* storage may be unavailable */ } };

const TYPED_KEYS = ["tmdbApiKey", "mdblistApiKey", "traktClientId", "realDebridToken"] as const satisfies ReadonlyArray<keyof SettingsPatch>;

const withoutPictures = (item: { poster?: string; wide?: string }): boolean => !item.poster || !item.wide;

export type View = "home" | "catalog" | "library" | "search" | "resume" | "favorites" | "following" | "lists" | "downloads" | "stats" | "settings";
const KNOWN_VIEWS: readonly View[] = ["home", "catalog", "library", "search", "resume", "favorites", "following", "lists", "downloads", "stats", "settings"];
const legacyView = (value: string | undefined): string | undefined => value === "addons" ? "settings" : value;
const isView = (value: string | undefined): value is View => KNOWN_VIEWS.includes(value as View);
let firstRenderResume: ReturnType<typeof takeUpdateResume> | undefined;
let firstRenderResumeRead = false;
const takeFirstRenderResume = () => {
  if (!firstRenderResumeRead) {
    firstRenderResume = takeUpdateResume();
    firstRenderResumeRead = true;
    // StrictMode calls the lazy initializer twice in the same render.
    queueMicrotask(() => { firstRenderResumeRead = false; firstRenderResume = undefined; });
  }
  return firstRenderResume!;
};
type PersonLayer = { id: number; name: string; fromTitle?: string; backLabel?: string };
type CatalogueDetailState = CatalogueDetailTarget & {
  initialSources?: Stream[];
  libraryFirst?: boolean;
  remoteFirst?: boolean;
};
type RowLayer = {
  row: TitleRow;
  source: Pick<CatalogueDetailTarget, "type" | "id">;
  /** The title the row came from, named in the grid's breadcrumb. */
  sourceName?: string;
  remoteFirst?: boolean;
  catalogue?: true;
  detailScroll?: number;
};
type DetailStackEntry =
  | { kind: "title"; target: CatalogueDetailState; scrollTop: number }
  | { kind: "person"; person: PersonLayer; scroll: ScrollSnapshot }
  | { kind: "row"; row: RowLayer; scroll: ScrollSnapshot };
type AddressWithPlace = Extract<OpenAddress, { kind: "view" | "title" }>;
type PlacedAddress =
  | { kind: "view"; view: View }
  | { kind: "title"; type: "movie" | "series"; id: string; under?: View }
  | { kind: "library" };
type AddressOutcome = PlacedAddress | { kind: "done" };
/** One accessible remote library and the sources it reported for the title on screen. */
type RemoteGroup = { libraryId: string; name: string; provider: MediaServerProvider; order: number; streams: Stream[]; error: string };
/** What the open player plays under: the title a play was started from, with the picture and
 *  numbering that belong to it, and the catalogue key its progress is written under. Switching
 *  the source replaces the row on screen and never the subject, so the header, the star and the
 *  progress store keep naming this one rather than whatever the catalogue panel has open. */
type PlayerSubject = { title: string; poster?: string; episode: boolean; key?: string; panel?: boolean; path?: string };
const abortedRequest = (error: unknown) => error instanceof DOMException && error.name === "AbortError";

/** Addons name types freely; only the two we filter by have a translation. */
const typeLabel = (type: string) => type === "movie" ? t("catalog.movies") : type === "series" ? t("catalog.series") : type;
const touchDevice = () => (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0)
  || (typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches);
/** How the player, the up-next card and a queued download name an episode: its place in the show
 *  first, so two episodes are never told apart only by a name the addon may not even give. */
const episodeLabel = (video: Video) => {
  const name = video.title || video.name;
  if (video.season == null && video.episode == null) return name || t("episodes.one");
  return episodeLine(video.season ?? 0, video.episode ?? 0, name);
};

/** What the player names a shared detail's title: its name, and for an episode its numbering
 *  beside it, so the row on screen is never the wrong episode of the right show. */
const detailPlaybackTitle = (target: CatalogueDetailTarget) => target.season != null && target.episode != null
  ? `${target.name} · ${episodeLine(target.season, target.episode, target.episodeTitle)}`
  : target.name;


/** What of the library is on the page. */
interface LibraryPlace {
  browsePath: string; fromFavorites: boolean;
  detail: LocalDetailItem | null;
  /** The show the page belongs to, also while one of its folders or files is on the screen. */
  show: Extract<LocalDetailItem, { kind: "folder" }> | null;
  /** An open group of films of one film series. */
  group: number | null; closeGroup: () => void;
  /** The show open as a whole, its episodes and the one on the screen. */
  series: Extract<LocalDetailItem, { kind: "folder" }> | null;
  episode: BrowseFile | null; episodes: BrowseFile[];
  closeDetail: () => void; openDetail: (item: LocalDetailItem) => void;
}

/** Two bars, because the preview reserves a two-line box. */
const skeletonLines = <><span className="skeleton-line"/><span className="skeleton-line"/></>;
/** One show's episodes in the order it plays them: specials last, then by season and number. */
const orderedVideos = (videos: Video[]) => videos.map((video, index) => ({ video, index })).sort((a, b) => {
  const season = (value: Video) => value.season === 0 ? Number.MAX_SAFE_INTEGER : value.season ?? Number.MAX_SAFE_INTEGER - 1;
  return season(a.video) - season(b.video) || (a.video.episode ?? a.index) - (b.video.episode ?? b.index) || a.index - b.index;
}).map(({ video }) => video);
/** Finds the control again by its name and its place among those of the same name. */
const namedControl = (control: Element | null) => {
  if (!control?.closest("main")) return null;
  const nameOf = (node: Element) => node.getAttribute("aria-label") ?? node.textContent;
  const name = nameOf(control);
  const alike = () => [...document.querySelectorAll<HTMLElement>(`main ${control.localName}`)]
    .filter((node) => nameOf(node) === name && !node.closest('[aria-hidden="true"]'));
  const place = alike().indexOf(control as HTMLElement);
  return () => alike()[place];
};

function PartyAddressBridge({ action }: { action: { current: (() => void) | null } }) {
  const party = useParty();
  action.current = party.canJoin ? party.askToJoin : null;
  return null;
}

export function App() {
  const uiScale = useUiScale();
  const { t } = useI18n();
  const nativeApp = insideApp();
  const phoneBars = appDrawsBars();
  const updateResumeRef = useRef<ReturnType<typeof takeUpdateResume> | null>(null);
  if (updateResumeRef.current === null) updateResumeRef.current = takeFirstRenderResume();
  const updateResume = updateResumeRef.current;
  const [view, setViewState] = useState<View>(() => rememberedStartView()); const [addons, setAddons] = useState<Addon[]>([]); const [catalogs, setCatalogs] = useState<BrowseCatalog[]>([]);
  const firstView = useRef<View>(view);
  const initialViewResolved = useRef(false);
  // The Library is this visit's first page: start its chunk during this render, alongside
  // the requests the effects below fire, rather than with the idle prefetch.
  const preloadStartLibrary = useRef(firstView.current === "library");
  if (preloadStartLibrary.current) {
    preloadStartLibrary.current = false;
    void RemoteLibraryBrowser.preload();
  }
  useEffect(() => {
    const prefetch = () => {
      void RemoteLibraryBrowser.preload();
      void StatsPanel.preload();
      void SettingsPage.preload();
    };
    if ("requestIdleCallback" in window) {
      const handle = window.requestIdleCallback(prefetch, { timeout: 3000 });
      return () => window.cancelIdleCallback(handle);
    }
    const handle = setTimeout(prefetch, 1500);
    return () => clearTimeout(handle);
  }, []);
  useEffect(() => {
    const onPreloadError = () => { void checkServerVersion(); };
    window.addEventListener("vite:preloadError", onPreloadError);
    return () => window.removeEventListener("vite:preloadError", onPreloadError);
  }, []);
  // Until the first answer, an empty list means "not read yet", not "no addon installed".
  const [catalogsKnown, setCatalogsKnown] = useState(false);
  const [catalogsFailed, setCatalogsFailed] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    let stored: string | null = null;
    try { stored = localStorage.getItem("sidebar-collapsed"); } catch { /* private mode may forbid storage */ }
    return initialSidebarCollapsed(stored);
  });
  const [catalogReset, setCatalogReset] = useState(0);
  const [statsReset, setStatsReset] = useState(0);
  const libraryPrewarmStarted = useRef(false);
  const viewRef = useRef<View>(view);
  /** True once the person has chosen a view themselves, so the start-page switch never
   *  drags them away from where they went on purpose. Reset on a fresh sign-in. */
  const navigated = useRef(false);
  const openViewTicket = useRef(0);
  // Every view change, whichever path makes it, outdates a navigation still waiting for its chunk.
  const setView = useCallback((next: View) => { openViewTicket.current += 1; setViewState(next); }, []);
  const startupViewTransition = useRef(false);
  const startupPersonalRefresh = useRef(false);
  const [galleryIndex, setGalleryIndex] = useState<number | null>(null);
  const galleryRequest = useRef(0);
  const galleryTrigger = useRef<HTMLElement | null>(null);
  /** A library item's saved pictures, which take the overlay over while it is open. */
  const [storedGallery, setStoredGallery] = useState<GalleryImage[] | null>(null);
  const [detailCompact, setDetailCompact] = useState(false);
  const [catalogCompact, setCatalogCompact] = useState(false);
  const quietFocus = useRef(false);
  const [libraryCompact, setLibraryCompact] = useState(false);
  const scrollDirection = useRef(new WeakMap<HTMLElement, { top: number; travel: number; until: number }>());
  // A tap does not end the scroll: Safari's momentum runs on for a while afterwards, and those
  // events would fold the header the tap has just opened, which opens again, which folds -- the
  // flicker. So a header opened by hand is held open for as long as that fling lasts, and a
  // fling can last several seconds. Nothing counts it down: it ends when the list falls quiet,
  // or when a new gesture asks for something else. A hold on a timer was tried and it expired
  // mid-fling, folding the header under the reader; a hold that only a gesture could end was
  // tried too, and it outlived the fling and left the header stuck open.
  const heldOpen = useRef(false);
  const holdIdle = useRef(0);
  const releaseHold = () => { heldOpen.current = false; window.clearTimeout(holdIdle.current); };
  const holdHeaderOpen = () => { heldOpen.current = true; };
  useEffect(() => {
    for (const event of ["touchstart", "wheel", "keydown"]) window.addEventListener(event, releaseHold, { passive: true });
    return () => { for (const event of ["touchstart", "wheel", "keydown"]) window.removeEventListener(event, releaseHold); };
  }, []);
  // A deliberate pull towards the start restores folded headers; small direction changes do not.
  function compactOnScroll(event: UIEvent<HTMLDivElement>, compact: boolean, update: (value: boolean) => void, revealOnPull = false) {
    const element = event.currentTarget;
    const top = Math.max(0, element.scrollTop);
    // A restore is not a push: its jump is remembered as the starting point, so the viewer's
    // next small move is not read as a long travel that folds the toolbar.
    if (playerOpenRef.current || restoringScroll.current) {
      scrollDirection.current.set(element, { top, travel: 0, until: 0 });
      return;
    }
    // A source list that scrolled itself to the chosen row was not pushed by the viewer.
    if (element.dataset.autoScroll) {
      scrollDirection.current.set(element, { top, travel: 0, until: 0 });
      return;
    }
    const previous = scrollDirection.current.get(element) ?? { top: 0, travel: 0, until: 0 };
    const delta = top - previous.top;
    const travel = Math.sign(delta) === Math.sign(previous.travel) ? previous.travel + delta : delta;
    const now = performance.now();
    // Hysteresis, and it is deliberately lopsided. Hiding asks for a deliberate push down and
    // only once the list has really left its top; bringing the header back asks for much more,
    // because a thumb that drifts twenty pixels upward did not mean to ask for it.
    const next = top <= 32 ? false
      : travel > 56 && top > 80 ? true
      : revealOnPull && travel < -Math.max(120, element.clientHeight * 0.18) ? false
      : compact;
    const header = element.closest(".detail-panel")?.querySelector(".hero");
    const headerHeight = header ? toCssPx(header.getBoundingClientRect().height) : 200;
    // Keep the list scrollable after hiding its header, so reversing direction still restores it.
    const canHide = element.scrollHeight - element.clientHeight > headerHeight + 32;
    if (heldOpen.current) {
      // Still moving, so keep holding -- and let go shortly after it stops.
      window.clearTimeout(holdIdle.current);
      holdIdle.current = window.setTimeout(releaseHold, 160);
    }
    // The pause after a change stops one gesture from flipping the toolbar back and forth, but the
    // top of the list always opens it: a quick fling back up may send no further event to do so.
    const atTop = !next && top <= 32;
    const changed = !heldOpen.current && (now >= previous.until || atTop) && next !== compact && (!next || canHide);
    scrollDirection.current.set(element, { top, travel: changed ? 0 : travel, until: changed ? now + 250 : previous.until });
    if (changed) update(next);
  }
  type TreeItem = Extract<BrowseItem, { kind: "folder" | "file" }>;
  const [selectedCatalog, setSelectedCatalog] = useState(""); const [search, setSearch] = useState(""); const [selected, setSelected] = useState<Meta | null>(null); const [selectedSummary, setSelectedSummary] = useState<Meta | null>(null); const [selectedDownloadTitle, setSelectedDownloadTitle] = useState("");
  const [selectedVideo, setSelectedVideo] = useState<Video | null>(null); const [selectedStream, setSelectedStream] = useState<Stream | null>(null); const [localEpisode, setLocalEpisode] = useState(false); const [playbackPreferences, setPlaybackPreferences] = useState<{ audioLanguage?: string; subtitleLanguage?: string | null }>({});
  /** The next episode of what the shared detail is playing, read while this one runs. */
  const detailNextPrefetchRef = useRef<{ id: string; at: number; promise: Promise<{ streams: Stream[]; subtitles: Subtitle[] }> } | null>(null);
  /** Bumped while the player stays open, so each next-episode prefetch is read again before the
   *  sources it holds expire on the server. */
  const [prefetchRound, setPrefetchRound] = useState(0);
  const [remoteGroups, setRemoteGroups] = useState<RemoteGroup[]>([]);
  const [remoteLoading, setRemoteLoading] = useState(0);
  const [remoteDiscoveryError, setRemoteDiscoveryError] = useState("");
  const [remoteLibraries, setRemoteLibraries] = useState<RemoteLibrary[]>([]);
  /** Raised by the remote browser while one of its libraries or a detail is open, so the local
   *  listing steps aside and the two never draw two unrelated lists at once. */
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [remoteCompact, setRemoteCompact] = useState(false);
  const [remoteRootsPresent, setRemoteRootsPresent] = useState(false);
  const [remoteTarget, setRemoteTarget] = useState<{ libraryId: string; itemId: string; nonce: number; play?: boolean; mediaSourceId?: string } | null>(null);
  const [remotePlaceReport, setRemotePlaceReport] = useState<{ known: boolean; place: PagePlace["item"] | null }>({ known: false, place: null });
  const remoteAbortRef = useRef<AbortController | null>(null);
  const remoteEpochRef = useRef(0);
  /** The title a remote-source load was opened for, with the resolved name hint so a retry sends
   *  the same provider filter and never the title of whatever is selected by then. */
  const remoteTargetForRef = useRef<{ type: string; id: string; nameHint?: string } | null>(null);
  const remoteNextPrefetchRef = useRef<{ id: string; libraryId: string; at: number; controller: AbortController; promise: Promise<Stream[]> } | null>(null);
  const remoteTargetNonce = useRef(0);
  useEffect(() => () => { remoteAbortRef.current?.abort(); remoteNextPrefetchRef.current?.controller.abort(); }, []);
  const [metaLoading, setMetaLoading] = useState(false);
  const [titleLinks, setTitleLinks] = useState<SiteLink[]>([]);
  const [libraryLinks, setLibraryLinks] = useState<Record<string, SiteLink[]>>({});
  const [titleTrailer, setTitleTrailer] = useState<Trailer | null>(null);
  const [libraryTrailers, setLibraryTrailers] = useState<Record<string, Trailer | null>>({});
  const [trailerOpen, setTrailerOpen] = useState<Trailer | null>(null);
  /** Bumped when the Library entry returns the section to its root, so the remote browser drops
   *  its own library, folder or title without being remounted. */
  const [libraryReset, setLibraryReset] = useState(0);
  const [episodesOpen, setEpisodesOpen] = useState(true);
  const [season, setSeason] = useState<number | null>(null);
  const [bulkDownload, setBulkDownload] = useState<{ label: string; title: string; type: string; episodes: Array<{ id: string; season?: number; episode?: number; title?: string }>; media: Record<string, unknown>; exactSource?: { stream: Stream; label: string; preferred: boolean; queueable: boolean }; detail?: CatalogueDetailTarget } | null>(null);
  const [seriesBulk, setSeriesBulk] = useState<SeriesBulkRequest | null>(null);
  const [filmSeriesDownload, setFilmSeriesDownload] = useState<FilmSeriesDownloadRequest | null>(null);
  const [downloads, setDownloads] = useState<DownloadJob[]>([]); const [queueHalt, setQueueHalt] = useState<QueueHalt | null>(null); const [queueWindow, setQueueWindow] = useState<DownloadWindowState | null>(null); const [speedLimitMbps, setSpeedLimitMbps] = useState<number | null>(null); const [busy, setBusy] = useState(false); const [message, setMessage] = useState(""); const [messageWarns, setMessageWarns] = useState(false); const [error, setError] = useState(""); const [playerOpen, setPlayerOpen] = useState(false);
  const [deviceTransfers, setDeviceTransfers] = useState<DeviceTransfer[]>([]);
  const [settings, setSettings] = useState<AppSettings>(() => ({ concurrentDownloads: 1, parallelPerProvider: 1, downloadSegments: 2, uiLanguage: locale(), audioLanguage: "en", secondAudioLanguage: "en", subtitleLanguage: "en", secondSubtitleLanguage: "en", downloadTitleLanguage: "ui", mergeByName: true, streamSort: "recommended", trackProgress: true, showResumeRow: true, upNextAt: "end", skipSegmentsAuto: false, skipBackSubtitles: true, subtitleMenuPreferredOnly: false, libraryAutoScan: true, libraryScanPauseOnDownload: false, secureMode: true, addonRefreshHours: 24, tileSize: "medium", catalogTileShape: "poster", libraryTileShape: "poster", favoritesTileShape: "poster", resumeTileShape: "poster", followingTileShape: "poster", listsTileShape: "poster", homeTileShape: "wide", searchTileShape: "poster", startView: "home", libraryShelf: "resume", realDebridConfigured: false, tmdbConfigured: false, mdblistConfigured: false, ...rememberedLayout() }));
  // Only what the server said is remembered: the guess above must not overwrite the last answer.
  const settingsArrived = useRef(false);
  /** Saves in flight, so answers apply in the order the edits were made and only to the account that sent them. */
  const settingsSaves = useRef(new SettingsSaves());
  useEffect(() => { if (settingsArrived.current) rememberLayout(settings); }, [layoutKey(settings)]);
  // A browser that has never seen the settings does not know the tile size: Home's rows stay
  // hidden (still laid out and loading) until it does, so they appear at their final size.
  const [tilesKnown, setTilesKnown] = useState(() => Object.keys(rememberedLayout()).length > 0);
  const [sourceProfiles, setSourceProfiles] = useState<SourceProfile[] | null>(null);
  const [languages, setLanguages] = useState<Array<{ code: string; name: string }>>([]);
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [session, setSession] = useState<Session | null | undefined>(undefined);
  const [placementCheck, setPlacementCheck] = useState(0);
  const reportedAccount = session === undefined ? undefined : session?.username ?? null;
  // Said again when the picture or a right changes, for the app's own bars show them.
  const accountDetails = session ? JSON.stringify([session.id, session.username, session.role, session.avatar, session.child, session.catalogue, session.canSwitch]) : session;
  const lastReportedAccount = useRef<string | null | undefined>(undefined);
  // Before anything the pages ask of the app: whose films they may see depends on it.
  useLayoutEffect(() => {
    if (reportedAccount === undefined || accountDetails === lastReportedAccount.current) return;
    lastReportedAccount.current = accountDetails;
    tellApp({ type: "session", account: reportedAccount, ...(session?.id ? { id: session.id } : {}) });
  }, [accountDetails]);
  const savedLanguage = settingsArrived.current ? settings.uiLanguage : null;
  useEffect(() => { if (savedLanguage) tellApp({ type: "language", language: savedLanguage }); }, [savedLanguage]);
  const kept = usePocket();
  const keptStates = useRef<Map<string, string> | null>(null);
  const settled = useRef(new Map<string, PocketTitle>());
  useEffect(() => {
    if (!session) return undefined;
    const stop = listenToPocket();
    return () => { stop(); keptStates.current = null; settled.current.clear(); };
  }, [session?.username]);
  useEffect(() => {
    for (const title of kept ?? []) {
      const before = keptStates.current?.get(title.id);
      // One that failed at once was never seen on its way.
      if (keptStates.current && before !== title.state && (before || title.state === "failed") && !title.byItself) {
        if (title.state === "ready" || title.state === "failed") settled.current.set(title.id, title);
        else settled.current.delete(title.id);
      }
    }
    if (kept) keptStates.current = new Map(kept.map((title) => [title.id, title.state]));
    if (!settled.current.size || kept?.some(isComing)) return;
    const done = [...settled.current.values()];
    settled.current.clear();
    const ready = done.filter((title) => title.state === "ready").length;
    if (done.length > 1) notify(t("downloads.pocket.batchNotice", { ready, count: done.length }), true, ready < done.length);
    else if (ready) notify(t("downloads.pocket.readyNotice", { title: pocketName(done[0]!, true) }), true);
    else notify(`${pocketName(done[0]!, true)}: ${serverText(done[0]!.reason, t("err.downloadIncomplete"))}`, true, true);
  }, [kept]);
  const keptPaths = useRef<readonly string[]>([]);
  useEffect(() => {
    const here = (kept ?? []).filter((title) => title.state === "ready").map((title) => title.path);
    const gone = keptPaths.current.filter((path) => !here.includes(path));
    const came = here.some((path) => !keptPaths.current.includes(path));
    keptPaths.current = here;
    // Without a server the library is what the app keeps, so a removed title is gone from it.
    if (!pocket && !deviceAnswers() || !kept || !gone.length && !came) return;
    const shown = pocket || inDevice(browsePath);
    void (async () => {
      if (gone.length && await leaveDeleted(pocket ? gone : gone.map(devicePath), undefined)) return;
      if (shown) await loadBrowse(browsePath);
      if (pocket) setResume(await api.progressList());
    })().catch(() => undefined);
  }, [kept]);
  const away = useNetworkAway();
  const [rememberedAccounts, setRememberedAccounts] = useState<ProfilesAnswer | null>(null);
  const [addAccount, setAddAccount] = useState<{ username?: string } | null>(null);
  const deviceCredentialRequested = useRef(false);
  const sessionRef = useRef(session);
  sessionRef.current = session;
  // However the session ended (expired, revoked, a 401 from any call), this browser has no viewer
  // now: close titled notifications on screen and record that, so the worker shows none either.
  useEffect(() => {
    if (session === null) void reconcileViewer(null);
  }, [session]);
  useEffect(() => {
    if (!session?.username) return;
    const refresh = () => { void refreshNetwork(); };
    const onVisibility = () => { if (document.visibilityState === "visible") refresh(); };
    refresh();
    window.addEventListener("online", refresh);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("online", refresh);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [session?.username]);
  useEffect(() => {
    return onAccountChange(() => {
      clearHomeCache();
      reloadPage();
    });
  }, []);
  const requestViewRef = useRef<(target: View, settled?: () => void) => void>(() => undefined);
  const openAddressRef = useRef<(address: OpenAddress) => boolean>(() => false);
  const leaveBusy = useRef<() => boolean>(() => false);
  const leaveStand = useRef<() => PageStand | undefined>(() => undefined);
  const pendingOpenAddress = useRef<OpenAddress | null>(null);
  const startupViewAddress = useRef<View | null>(null);
  const placed = useRef(false);
  const placement = useRef<PlacedAddress | null>(null);
  const placementRequestDone = useRef(false);
  const addressOutcome = useRef<AddressOutcome | null>(null);
  const markPlaced = () => {
    if (placed.current) return;
    placed.current = true;
    placement.current = null;
    addressOutcome.current = null;
    queueMicrotask(() => tellApp({ type: "placed" }));
  };
  const finishPlacementRequest = () => {
    placementRequestDone.current = true;
    setPlacementCheck((value) => value + 1);
  };
  const settleInitialAddress = () => {
    const outcome = addressOutcome.current;
    addressOutcome.current = null;
    if (!outcome || outcome.kind === "done") {
      markPlaced();
      return;
    }
    placement.current = outcome;
    setPlacementCheck((value) => value + 1);
  };
  const reportRemotePlace = useCallback((place: PagePlace["item"] | null) => {
    setRemotePlaceReport({ known: true, place });
  }, []);
  const partyAddressRef = useRef<(() => void) | null>(null);
  const rememberedLibraryRootCount = useMemo(() => view === "library" ? rememberedRootCount(session?.username ?? "") : 0, [view, session?.username]);
  const remoteRootsFallback = rememberedLibraryRootCount > 0 ? <RemoteRootsPlaceholder count={rememberedLibraryRootCount}/> : null;
  useLayoutEffect(() => {
    if (view === "library") setRemoteRootsPresent(rememberedLibraryRootCount > 0);
  }, [view, session?.username, rememberedLibraryRootCount]);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [switcherTarget, setSwitcherTarget] = useState<string | undefined>();
  const [avatarPickerOpen, setAvatarPickerOpen] = useState(false);
  const [buildInfo, setBuildInfo] = useState<BuildInfo | null>(null);
  const buildInfoRef = useRef(buildInfo);
  buildInfoRef.current = buildInfo;
  const [internet, setInternet] = useState<{ status: "online" | "offline"; offlineSince?: string }>({ status: "online" });
  const restricted = buildInfo?.restricted === true;
  const pocket = session?.pocket === true;
  const child = narrowSession(session);
  const accountChild = session?.child === true;
  const pocketPage = pocket && !phoneBars;
  const childCatalogue = child && !pocket && session?.catalogue === true;
  const narrowViewAllowed = (target: View) => (pocket && target === "downloads")
    || (pocket && !accountChild && (target === "resume" || target === "favorites" || target === "lists"))
    || childViewAllowed(target, childCatalogue);
  useLayoutEffect(() => {
    setChildSession(session ? { child, catalogue: childCatalogue, pocket } : null);
    // A child always starts on Home, whatever this browser remembered for somebody else. Only
    // a child's session is touched here: everybody else keeps the view the first render chose.
    if (!child || initialViewResolved.current) return;
    initialViewResolved.current = true;
    firstView.current = "home";
    setViewState("home");
  }, [session]);
  // Home waits for the build's answer: a restricted build must never draw it, not even for the
  // first few frames. A failed answer reads as unrestricted, as it always has.
  const [buildKnown, setBuildKnown] = useState(false);
  useEffect(() => {
    if (!buildKnown || restricted || deviceCredentialRequested.current || session?.deviceCredential !== false || session.child) return;
    deviceCredentialRequested.current = true;
    void api.deviceCredential().catch(() => undefined);
  }, [buildKnown, restricted, session]);
  const [serverAway, setServerAway] = useState(false);
  const home = useHome({ active: view === "home" && buildKnown && !restricted, account: session?.username ?? null, admin: session?.role === "admin", playerOpen, serverAway });
  const device = useDeviceLibrary(kept, `${view}:${playerOpen}`);
  const homeRows = useHomeWithDevice(home.rows, home.order, device, session?.role === "admin");
  const [resumeFilter, setResumeFilter] = useState<ResumeFilter>("all");
  const tripAccount = session ? `${session.username}\u0000${session.id ?? ""}` : "";
  const [tripDraft, setTripDraft] = useState<{ account: string; limits: TripLimits }>();
  useEffect(() => setTripDraft(undefined), [tripAccount]);
  const [favoritesFilter, setFavoritesFilter] = useState<FavoriteFilter>("all");
  const [listsOpen, setListsOpen] = useState<string | null>(null);
  const [libraries, setLibraries] = useState<LibraryView[]>([]);
  /** Counts the answers that did not come; without the list a library shows the wrong
   *  controls and no dialog knows where to save, so it is asked for again. */
  const [librariesMissed, setLibrariesMissed] = useState(0);
  /** Raised with every sign-in, so that a late answer never lands in another account. */
  const librariesFor = useRef(0);
  const refreshLibraries = async () => {
    const mine = librariesFor.current;
    try {
      const visible = await api.libraries();
      if (mine !== librariesFor.current) return null;
      setLibraries(visible);
      setLibrariesMissed(0);
      return visible;
    } catch (error) {
      const refused = error instanceof ApiError && (error.status === 401 || error.status === 403);
      if (mine === librariesFor.current && !refused) setLibrariesMissed((misses) => misses + 1);
      return null;
    }
  };
  const libraryIds = useMemo(() => libraries.map((library) => library.id), [libraries]);
  const [views, setViews] = useState<UserViews>(() => emptyViews());
  const viewsRef = useRef(views);
  viewsRef.current = views;
  const scopePickerClosedAt = useRef(Number.NEGATIVE_INFINITY);
  /** Set once the stored views and the library list are both in, before the first listing. */
  const [viewsReady, setViewsReady] = useState(false);
  const [browseApplied, setBrowseApplied] = useState(false);
  const [browsePath, setBrowsePath] = useState(""); const [browseQuery, setBrowseQuery] = useState("");
  const [browseSort, setBrowseSort] = useState<LibrarySort>("name");
  const [browseDesc, setBrowseDesc] = useState(false);
  const [browseView, setBrowseView] = useState<"grid" | "list">("grid");
  const [browseGroupSeries, setBrowseGroupSeries] = useState(false);
  const [openSeries, setOpenSeries] = useState<{ id: number; name: string; path: string; tilePath: string } | null>(null);
  /** The local file or matched-movie folder open in the library's detail, and where its listing
   *  sat, so Back returns to the exact spot. */
  const [localDetail, setLocalDetail] = useState<{ item: TreeItem } | null>(null);
  const [localSeries, setLocalSeries] = useState<Extract<TreeItem, { kind: "folder" }> | null>(null);
  const [localSeriesEpisode, setLocalSeriesEpisode] = useState<WantedEpisode | null>(null);
  const [localSeriesSeason, setLocalSeriesSeason] = useState<number | null>(null);
  const [localFolderView, setLocalFolderView] = useState<string | null>(null);
  const [localSeriesRefresh, setLocalSeriesRefresh] = useState(0);
  const localCrumbsRef = useCrumbsAtEnd<HTMLElement>(`${browsePath}|${localDetail?.item.path ?? ""}`);
  const [identifying, setIdentifying] = useState<{ path: string; episode?: { path: string; label: string; season?: number | null; episode?: number | null } } | null>(null);
  /** Bumped once the open title is another one or lost a version, so its detail reads everything anew. */
  const [localDetailEdition, setLocalDetailEdition] = useState(0);
  /** The title whose identify button takes the focus as soon as it is drawn again. */
  const refocusIdentify = useRef<string | null>(null);
  const [deleteChoice, setDeleteChoice] = useState<LibraryDeleteTarget[] | null>(null);
  /** The deletes asked for in a detail and not finished yet, by the job that carries them out. */
  const [detailDeletes, setDetailDeletes] = useState<ReadonlyMap<string, string>>(new Map());
  /** The file or the folder that was open when a delete was asked for in its detail, by job. */
  const detailDeleteJobs = useRef(new Map<string, string | undefined>());
  /** Where the library stands now: the end of a queued job is told by a render long past. */
  const libraryPlace = useRef<LibraryPlace | null>(null);
  const [placesChanged, setPlacesChanged] = useState(0);
  // Only once the title is off the page: until then the page would be remembered with it.
  useLayoutEffect(() => { if (placesChanged) placesOutdated(); }, [placesChanged]);
  const [movePath, setMovePath] = useState<{ path: string; label: string; type?: "movie" | "series"; paths?: string[]; copy?: boolean } | null>(null);
  const [saveTargetOpen, setSaveTargetOpen] = useState(false);
  /** The shared title detail, hosted over whichever page opened it, with the rows the catalogue
   *  panel already read for the selection it was opened on. */
  const [catalogueDetail, setCatalogueDetail] = useState<CatalogueDetailState | null>(null);
  const [addressTitle, setAddressTitle] = useState<{ type: string; id: string } | null>(null);
  const [addToListTitle, setAddToListTitle] = useState<AddToListTitle | null>(null);
  const catalogueDetailScroll = useRef<HTMLDivElement | null>(null);
  const detailStack = useRef<DetailStackEntry[]>([]);
  const pendingCatalogueScroll = useRef<number | null>(null);
  /** On a phone held sideways the whole page scrolls and the detail's own box does not. */
  const detailRidesPage = () => {
    const node = catalogueDetailScroll.current;
    return node !== null && getComputedStyle(node).overflowY === "visible";
  };
  const readDetailScroll = () => (detailRidesPage() && window.scrollY) || (catalogueDetailScroll.current?.scrollTop ?? 0);
  const applyDetailScroll = (top: number) => {
    if (detailRidesPage()) window.scrollTo(0, top);
    if (catalogueDetailScroll.current) catalogueDetailScroll.current.scrollTop = top;
  };
  /** Set while the Library shows what a Search result opened. `folder` is the local folder it
   *  opened, where the device's Back turns to the results instead of climbing further. */
  const [searchReturn, setSearchReturn] = useState<{ folder?: string } | null>(null);
  /** The destination dialog the shared detail's save arrow opens, with the row it was clicked for. */
  const [catalogueSave, setCatalogueSave] = useState<{ title: string; kind: "movie" | "series"; stream: Stream; media: Record<string, unknown>; season?: number; rule?: AddonDownloadSettings; ruleUnavailable?: boolean } | null>(null);
  /** Where a freshly switched source starts; the player hands the position over. */
  const [startAtSeconds, setStartAtSeconds] = useState<number | undefined>(undefined);
  /** The catalogue title the player is running: only a catalogue identity offers other sources. */
  const [playingCatalogue, setPlayingCatalogue] = useState<{ type: "movie" | "series"; id: string } | null>(null);
  /** What the player plays under, read by its header, star and progress store. */
  const [playerSubject, setPlayerSubject] = useState<PlayerSubject | null>(null);
  /** Playback the shared catalogue detail started. It is not the browse panel, so its title,
   *  episode and row travel here: the panel's own selection stays exactly as it was left. */
  const detailStreamRef = useRef<Stream | null>(null);
  const [detailPlaying, setDetailPlaying] = useState<{ keepProvider: boolean; target: CatalogueDetailTarget; stream: Stream; title: string; subtitles: Subtitle[]; fromBeginning?: boolean } | null>(null);
  detailStreamRef.current = detailPlaying?.stream ?? null;
  const detailPlaybackId = detailPlaying ? catalogueStreamId(detailPlaying.target) : null;
  // A play the shared detail started reads its own subtitles: the panel's list belongs to whatever
  // it has selected, and an episode of another show never answers for this one. A file reads the
  // subtitles of the title it is bound to below.
  useEffect(() => {
    if (!detailPlaying) return;
    let live = true;
    const { stream, target } = detailPlaying;
    setDetailPlaying((current) => current ? { ...current, subtitles: [] } : null);
    if (!isLocalStream(stream)) {
      void api.subtitles(target.type, catalogueStreamId(target)).then((found) => {
        if (live) setDetailPlaying((current) => current ? { ...current, subtitles: found } : null);
      }).catch(() => undefined);
    }
    return () => { live = false; };
  }, [detailPlaybackId, detailPlaying?.target.type, detailPlaying?.stream.sourceId]);
  const [selectionMode, setSelectionMode] = useState(false);
  const [pickedPaths, setPickedPaths] = useState<Set<string>>(() => new Set());
  const [libraryOps, setLibraryOps] = useState<LibraryOpsState[]>([]);
  const [bulkIdentifyPaths, setBulkIdentifyPaths] = useState<string[] | null>(null);
  const [renamePaths, setRenamePaths] = useState<string[] | null>(null);
  const [naming, setNaming] = useState<{ path: string; name: string } | "folder" | null>(null);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  // Identification opened from the suggestion list sits above it rather than replacing it:
  // the list keeps its rows, its scroll position and its filter while the dialog is open.
  const [identifyFrom, setIdentifyFrom] = useState<string | null>(null);
  const [appliedSuggestion, setAppliedSuggestion] = useState<string | null>(null);
  const [libraryManagerOpen, setLibraryManagerOpen] = useState(false);
  const [suggestionCount, setSuggestionCount] = useState(0);
  const [libraryScan, setLibraryScan] = useState<ScanState | null>(null);
  const [scanHintDismissed, setScanHintDismissed] = useState(() => {
    try { return localStorage.getItem("library-scan-hint-dismissed") === "1"; }
    catch { return false; }
  });
  const scanStatus = useRef<ScanState["status"] | undefined>(undefined);
  const opsStatus = useRef(new Map<string, LibraryOpsState["status"]>());
  const finishingOps = useRef(new Set<string>());
  const scanWanted = useRef(false);
  const [scanEpoch, setScanEpoch] = useState(0);
  const [menuFor, setMenuFor] = useState<string | null>(null);
  // Not remembered between visits: this one is for working through what the scan proposed,
  // and once that queue is empty it has nothing to show.
  const [onlyUnconfirmed, setOnlyUnconfirmed] = useState(false);
  const [libraryStatus, setLibraryStatus] = useState<TitleStatus | "">("");
  // Preserve the favorites breadcrumb when entering a folder from favorites.
  const [fromFavorites, setFromFavorites] = useState(false);
  const [resume, setResume] = useState<ProgressEntry[]>([]);
  // Whether the first progress list has answered, so a series detail knows where the viewer is.
  const [resumeKnown, setResumeKnown] = useState(false);
  const resumeRead = useRef(false);
  const [watchlist, setWatchlist] = useState<WatchlistEntry[]>([]);
  const [follows, setFollows] = useState<FollowView[]>([]);
  const [followsRead, setFollowsRead] = useState<"pending" | "ready" | "failed">("pending");
  const [newEpisodes, setNewEpisodes] = useState<NewEpisode[]>([]);
  /** The follows the details asked about, shared by every one of them through `FollowChip`. */
  const [titleFollows, setTitleFollows] = useState<Record<string, FollowView | null>>({});
  /** The followed title whose settings are open. */
  const [followManaged, setFollowManaged] = useState<FollowTitle | null>(null);
  const managedFollow = followManaged ? titleFollows[followKey(followManaged)] ?? null : null;
  /** The series whose Follow chip was pressed: how to follow it is asked before anything is saved. */
  const [followStart, setFollowStart] = useState<FollowTitle | null>(null);
  // A dialog that saves into a library reads the list again as it opens: the one read at sign-in
  // fails quietly on a slow or resumed connection, and a stale empty list offered no library at
  // all until the page was reloaded.
  const savesToLibrary = Boolean(bulkDownload) || Boolean(seriesBulk) || Boolean(followStart) || Boolean(followManaged) || Boolean(movePath);
  useEffect(() => { if (savesToLibrary) void refreshLibraries(); }, [savesToLibrary]);
  const [libraryFavorites, setLibraryFavorites] = useState<string[]>([]);
  const [localPoster, setLocalPoster] = useState<string | undefined>(undefined);
  // The path the listing should scroll to and highlight after a jump from the download queue.
  const [browseFocus, setBrowseFocus] = useState<string | null>(null);
  const focusScrolled = useRef<string | null>(null);
  const focusTimer = useRef(0);
  const localDetailScroll = useRef(0);
  const localDetailScroller = useRef<HTMLElement | null>(null);
  const pendingLocalFocus = useRef<string | null>(null);
  const pendingSeriesFocus = useRef<string | null>(null);
  /** Set when the sidebar's Library entry is clicked: the root must land at the very top once its
   *  remote and local blocks have reflowed, not at the offset the old listing left behind. */
  const pendingRootReset = useRef(false);

  const toggleSelection = (itemPath: string) => setPickedPaths((current) => {
    const next = new Set(current);
    if (next.has(itemPath)) next.delete(itemPath); else if (next.size < 500) next.add(itemPath);
    return next;
  });
  const leaveSelection = () => { setSelectionMode(false); setPickedPaths(new Set()); };
  /** The device lists files where the library lists titles, so a film goes by its title, not by its file. Versions of one keep theirs. */
  const deviceFilmName = (item: BrowseFile): string => {
    const name = onDevice && item.titleType === "movie" ? item.catalogName : undefined;
    return name && (browse?.items ?? []).filter((other) => other.kind === "file" && other.titleId === item.titleId).length < 2 ? name : item.label;
  };
  const saveSelectionToDevice = () => {
    const picked = (browse?.items ?? []).filter((item) => selectedPaths.has(item.path));
    keepLibraryFiles([...selectedPaths], selectedPaths.size - picked.length + picked.reduce((sum, item) => sum + ("fileCount" in item ? item.fileCount ?? 1 : 1), 0));
    leaveSelection();
  };
  const removeSelectionFromDevice = async () => {
    const titles = pocketTitlesUnder(kept ?? [], [...selectedPaths]);
    const only = titles.length > 1 ? undefined : titles[0];
    if (await removePocketTitles(titles, { text: only ? t("downloads.pocket.removeConfirm", { title: pocketName(only, true) })
      : t("downloads.pocket.removeSelectedConfirm", { count: titles.length }) })) leaveSelection();
  };
  const refreshLibraryOps = async () => {
    const snapshot = await api.libraryOps();
    setLibraryOps((previous) => sameJson(previous, snapshot.jobs) ? previous : snapshot.jobs);
    return snapshot.jobs;
  };
  const finishLibraryOp = async (job: LibraryOpsState, reveal = true, listed = true) => {
    if (finishingOps.current.has(job.id)) return;
    finishingOps.current.add(job.id);
    placesOutdated();
    clearTitleExtrasCache();
    clearSeasonRatingsCache();
    clearFilmSeriesCache();
    opsStatus.current.set(job.id, job.status);
    const deleted = job.op === "delete" ? job.results.filter((result) => result.ok).map((result) => result.path) : [];
    try {
      const moved = deleted.length > 0 && await leaveDeleted(deleted, detailDeleteJobs.current.get(job.id));
      // A move the user asked for by hand lands somewhere they did not see before, so the
      // listing follows it there. Any other job only leaves a gap behind.
      const target = job.op === "move" && job.total === 1 && job.failed === 0 ? job.results[0]?.to : undefined;
      if (target && reveal) revealInLibrary(target);
      else if (listed && !moved) await loadBrowse(browsePath);
      // How the job ended is said even when what it changed cannot be read again.
      await Promise.all([
        api.progressList().then(setResume),
        !child || childCatalogue ? api.watchlist().then(setWatchlist) : undefined,
      ]).catch(() => undefined);
      // A job the user stopped did not finish the item, so it keeps the plain wording even
      // when it was the only one.
      const single = job.status === "completed" && job.total === 1
        ? job.op === "move" ? "library.moved" : job.op === "copy" ? "library.copied" : job.op === "delete" ? "library.deleted" : undefined
        : undefined;
      // One item that failed has one reason, and the dialog that would have shown it has
      // closed by now: a count of failures would leave the reason nowhere at all.
      const left = job.results.filter((result) => result.sourceLeft);
      const only = job.total === 1 ? job.results.find((result) => !result.ok) : undefined;
      const first = job.results.find((result) => !result.ok);
      if (job.error) fail(new ApiError(job.error, 0, undefined, job.errorKey, job.errorVars));
      else if (only) fail(new ApiError(only.error ?? t("library.bulkFinishedFailed", { failed: 1, total: 1 }), 0, undefined, only.errorKey));
      else if (first) fail(new Error([t("library.bulkFinishedFailed", { failed: job.failed, total: job.total }),
        `${first.path.split("/").at(-1)}: ${describeError(new ApiError(first.error ?? "", 0, undefined, first.errorKey))}`].join(" ")));
      else if (left.length) fail(new Error(t("library.sourceLeft", { count: left.length, name: left[0]!.path.split("/").at(-1)! })));
      else notify(job.status === "cancelled"
        ? t("library.bulkCancelled", { done: job.done, total: job.total })
        : single ? t(single) : t("library.bulkFinished"));
    } finally {
      // Only now: a page reloaded while the listing was read again still tells the end.
      forgetPendingOp(job.id);
      finishingOps.current.delete(job.id);
      if (detailDeleteJobs.current.delete(job.id)) setDetailDeletes((current) => new Map([...current].filter(([id]) => id !== job.id)));
    }
  };
  const trackQueuedOp = async (id: string) => {
    opsStatus.current.set(id, "paused");
    rememberPendingOp(id);
    const jobs = await refreshLibraryOps();
    const job = jobs.find((candidate) => candidate.id === id);
    if (job && job.status !== "running" && job.status !== "paused") await finishLibraryOp(job);
  };
  const startBulk = async (operation: LibraryOp, onQueued?: (id: string) => void) => {
    try {
      const queued = await api.startLibraryOp(operation);
      onQueued?.(queued.id);
      leaveSelection();
      await trackQueuedOp(queued.id);
    } catch (error) { fail(error); }
  };
  const startRenameOps = async (operations: LibraryOp[]) => {
    // Every batch is queued before any is tracked: a failed status read must not keep the rest
    // out of the queue. A refusal part-way says how much is already being renamed.
    const ids: string[] = [];
    let queuedItems = 0;
    const total = operations.reduce((sum, operation) => sum + operation.items.length, 0);
    try {
      for (const operation of operations) {
        ids.push((await api.startLibraryOp(operation)).id);
        queuedItems += operation.items.length;
        if (ids.length === 1) leaveSelection();
      }
    } catch (error) {
      fail(ids.length ? new Error(t("rename.partlyQueued", { queued: queuedItems, total, reason: describeError(error) })) : error);
    }
    for (const id of ids) await trackQueuedOp(id).catch(fail);
  };
  const openBulkDestination = (copy: boolean) => {
    const paths = [...selectedPaths];
    const selectedItems = browse?.items.filter((item): item is TreeItem =>
      (item.kind === "folder" || item.kind === "file") && selectedPaths.has(item.path)) ?? [];
    const kinds = new Set(selectedItems.map((item) => item.titleType).filter(Boolean));
    setMovePath({ path: paths[0]!, paths, copy, label: t("library.bulkItems", { count: paths.length }), type: kinds.size === 1 ? [...kinds][0] : undefined });
  };
  const deleteBulk = async () => {
    const items = [...selectedPaths];
    if (items.length && await askConfirm(`${t("library.bulkDeleteConfirm", { count: items.length })} ${t("library.deleteShared")}`, t("common.delete"))) void startBulk({ op: "delete", items });
  };
  const createFolder = async (name: string) => {
    await api.createLibraryFolder(browsePath, name);
    notify(t("library.folderCreated"));
    await loadBrowse(browsePath);
  };

  const removeItem = async (itemPath: string, label: string, folder: boolean) => {
    setMenuFor(null);
    if (!await askConfirm(deleteQuestion({ folder, name: label }), t("common.delete"))) return;
    void startBulk({ op: "delete", items: [itemPath] });
  };
  /** The show stays at the episode, at another copy of it, or at the one that follows. */
  const stayNearEpisode = (deleted: string[]) => {
    const { episode, episodes } = libraryPlace.current ?? {};
    if (!episode || !episodes || !goneWith(episode.path, deleted)) return false;
    const instead = episodeInstead(episodes, episode, deleted);
    setLocalSeriesEpisode({
      path: episode.path,
      ...(episode.season != null && episode.episode != null ? { season: episode.season, episode: episode.episode } : {}),
      ...(instead ? { instead: instead.path } : {}),
    });
    return true;
  };
  const openTitlePath = () => libraryPlace.current?.detail?.path ?? libraryPlace.current?.episode?.path;
  const deleteFromDetail = ({ path }: LibraryDeleteTarget) => {
    setDeleteChoice(null);
    const askedIn = openTitlePath();
    void startBulk({ op: "delete", items: [path] }, (id) => {
      // The episodes may be read again before the end of the job is told.
      stayNearEpisode([path]);
      detailDeleteJobs.current.set(id, askedIn);
      setDetailDeletes((current) => new Map(current).set(id, path));
    });
  };
  const askDetailDelete = async (targets: LibraryDeleteTarget[]) => {
    if (targets.length > 1) { setDeleteChoice(targets); return; }
    const target = targets[0];
    if (target && await askConfirm(deleteQuestion(target), t("common.delete"))) deleteFromDetail(target);
  };
  /** What is on the page may have gone with a delete: the nearest listing that still holds
   *  something takes the place of a film, and another episode the place of an episode. `askedIn`
   *  is the title whose detail asked for it. Says whether the library stands in another folder now. */
  const leaveDeleted = async (deleted: string[], askedIn: string | undefined): Promise<boolean> => {
    const opened = libraryPlace.current?.browsePath ?? "";
    const openedDetail = libraryPlace.current?.detail;
    const group = libraryPlace.current?.group ?? null;
    const empty = (path: string, series?: number) => api.browse({ path, limit: 1, ...(series === undefined ? {} : { series }) })
      .then((page) => !page.total && !page.unreachable, () => false);
    const leftOf = (folder: string) => folderLeft(folder, deleted, { empty, library: (path) => libraries.some((library) => library.id === path) });
    const [left, emptied, groupEmpty] = await Promise.all([
      opened.startsWith(":") ? opened : leftOf(opened),
      // A film's folder is a detail over the listing it lies in; its last version may be the one that went.
      openedDetail?.kind === "folder" ? leftOf(openedDetail.path).then((folder) => folder !== openedDetail.path) : false,
      group !== null && empty(opened, group),
    ]);
    // The viewer may have gone elsewhere while the folder was asked about.
    const place = libraryPlace.current;
    if (!place) return false;
    const moved = place.browsePath === opened && left !== opened;
    const detailGone = place.detail !== null && (goneWith(place.detail.path, deleted) || emptied && place.detail.path === openedDetail?.path);
    const stillThere = askedIn !== undefined && openTitlePath() === askedIn;
    if (detailGone) place.closeDetail();
    if (groupEmpty && place.group === group && (!place.detail || detailGone)) place.closeGroup();
    if (moved) {
      setMenuFor(null);
      setBrowseQuery("");
      pendingSeriesFocus.current = null;
      setBrowsePath(left || (place.fromFavorites ? ":favorites" : ""));
    } else if (place.episode && !detailGone) {
      if (!stayNearEpisode(deleted) && stillThere) setLocalDetailEdition((value) => value + 1);
      setLocalSeriesRefresh((value) => value + 1);
    } else if (place.detail && !detailGone && stillThere) setLocalDetailEdition((value) => value + 1);
    setPlacesChanged((value) => value + 1);
    return moved;
  };
  const toggleFavorite = async (itemPath: string, favorite: boolean) => {
    setMenuFor(null);
    try {
      await api.setFavorite(itemPath, favorite);
      if (localSeries?.path === itemPath) setLocalSeries({ ...localSeries, favorite });
      // One star per title: starring a bound copy stars its title too, so the catalogue's own
      // list has to be read again for the star to read filled everywhere. The star is saved by
      // now, so a list that cannot be read is no failure of it and the listing is read anyway.
      if (!child || childCatalogue) await api.watchlist().then(setWatchlist).catch(() => undefined);
      await loadBrowse(browsePath);
    } catch (error) { fail(error); }
  };
  const watchlistKeys = useMemo(() => new Set(watchlist.map((item) => item.key)), [watchlist]);
  const inWatchlist = (type?: string, id?: string) => Boolean(id && watchlistKeys.has(`${type ?? "movie"}:${id}`));
  /** `addonKey` is the add-on the title came from, picked as its playback position picks it, so
   *  that add-on's Home switch can hide the star. */
  const toggleWatchlist = async (item: Meta, addonKey?: string) => {
    if (child && !childCatalogue) return;
    const favorite = !inWatchlist(item.type, item.id);
    try {
      await api.setWatchlist({ type: item.type || "movie", id: item.id, name: item.name, poster: item.poster, ...(favorite && addonKey ? { addonKey } : {}), favorite });
      setWatchlist(await api.watchlist());
      // The library's own stars follow the title's: the listing draws them from the browse rows.
      await loadBrowse(browsePath);
      notify(t(favorite ? "favorite.added" : "favorite.removed"));
    } catch (error) { fail(error); }
  };
  /** The player's star points where it belongs: a file to the library, a title to the list. */
  const togglePlayerFavorite = async () => {
    // The server knows nothing of a copy in this device: there the title gets the star.
    const path = localStream?.localPath && !inDevice(localStream.localPath) ? localStream.localPath : undefined;
    if (path) {
      // The file plays as the title it is bound to, so its star is filled by either star and a
      // click clears whichever one stands.
      const starred = libraryFavorites.includes(path) || Boolean(playingCatalogue && inWatchlist(playingCatalogue.type, playingCatalogue.id));
      const wanted = !starred;
      try {
        await api.setFavorite(path, wanted);
        if (!child || childCatalogue) setWatchlist(await api.watchlist());
        setLibraryFavorites((current) => wanted ? [...current, path] : current.filter((item) => item !== path));
        notify(t(wanted ? "favorite.added" : "favorite.removed"));
      } catch (error) { fail(error); }
      return;
    }
    // A detail playback is its own title, not whatever the browse panel happens to hold.
    if (detailPlaying) {
      const { target } = detailPlaying;
      await toggleWatchlist({ type: target.type, id: target.id, name: target.name, ...(target.poster ? { poster: target.poster } : {}) }, detailPlaying.stream.addonKey);
      return;
    }
    if (selected) await toggleWatchlist(selected, panelAddonKey(selectedStream?.addonKey));
  };

  /** Opens a catalogue title; the resume position then follows from the key on its own. */
  /** Takes one card off Favourites. A library card that folds in a catalogue star clears that
   *  star too, or the title would keep the card on the page. */
  const removeFavorite = async (item: FavoriteItem) => {
    try {
      if (item.kind === "library") {
        await api.setFavorite(item.path, false);
        if (item.catalogId) await api.setWatchlist({ type: item.title?.type ?? "movie", id: item.catalogId, favorite: false });
      } else if (item.kind === "catalog") {
        await api.setWatchlist({ type: item.type, id: item.id, favorite: false });
      } else {
        await api.saveRemoteState(item.libraryId, item.itemId, { favorite: false });
      }
      setWatchlist(await api.watchlist());
      await favoritesList.refresh();
      notify(t("favorite.removed"));
    } catch (error) { fail(error); }
  };
  const openLocalSeriesAt = (
    seriesPath: string,
    name: string,
    options: { episodePath?: string; episode?: { season: number; episode: number }; fromFavorites?: boolean; row?: Extract<TreeItem, { kind: "folder" }> } = {},
  ) => {
    navigated.current = true;
    const stub: Extract<TreeItem, { kind: "folder" }> = options.row ?? {
      kind: "folder", path: seriesPath, name, fileCount: 0, size: 0,
      match: "matched", titleType: "series",
    };
    setBrowseQuery("");
    setFromFavorites(options.fromFavorites ?? false);
    setMenuFor(null);
    pendingSeriesFocus.current = null;
    setLocalDetail(null);
    setOpenSeries(null);
    setLocalFolderView(null);
    setLocalSeries(stub);
    setLocalSeriesEpisode(options.episodePath || options.episode ? {
      ...(options.episodePath ? { path: options.episodePath } : {}),
      ...(options.episode ? options.episode : {}),
    } : null);
    setLocalSeriesSeason(options.episode?.season ?? null);
    setBrowsePath(seriesPath);
    setRemoteOpen(false);
    setView("library");
    if (options.row) return;
    void api.browse({ path: parentFolder(seriesPath), query: name, limit: 120 }).then((page) => {
      const row = page.items.find((entry) => entry.kind === "folder" && entry.path === seriesPath);
      if (row?.kind === "folder") setLocalSeries((current) => current?.path === row.path ? row : current);
    }).catch(() => undefined);
  };
  /** A library star opens the folder or plays the file the way the library does; a catalogue
   *  star opens its detail. */
  const openFavorite = (item: FavoriteLibraryItem) => {
    if (item.itemKind === "folder") {
      if (item.title?.type === "series") {
        openLocalSeriesAt(item.path, item.label);
        return;
      }
      navigated.current = true; setBrowseQuery(""); setFromFavorites(false); setMenuFor(null);
      pendingSeriesFocus.current = null; setOpenSeries(null);
      setLocalSeries(null); setLocalFolderView(null); setBrowsePath(item.path); setView("library");
      return;
    }
    void playLocal(item.label, item.path, item.poster);
  };
  /** A favourite bound to a title is that title, whatever kind of copy it is: one star, one click. */
  const openFavoriteTitle = (item: FavoriteLibraryItem) => {
    if (pocket && item.here) { openPocketHere(item.here, item.label, item.poster); return; }
    if (item.itemKind === "folder" && item.title?.type === "series") { openFavorite(item); return; }
    if (!item.title) return;
    openCatalogueDetail({ type: item.title.type, id: item.title.id, name: item.label, ...(item.poster ? { poster: item.poster } : {}) });
  };

  const forgetWatched = async (itemPath: string): Promise<boolean> => {
    setMenuFor(null);
    try { await api.forgetProgress(`file:${itemPath}`, { unwatched: true }); await loadBrowse(browsePath); setResume(await api.progressList()); return true; }
    catch (error) { fail(error); return false; }
  };
  const renameItem = async (itemPath: string, name: string) => {
    await api.renameLibraryItem(itemPath, name);
    placesOutdated();
    notify(t("library.renamed"));
    await loadBrowse(browsePath);
  };
  const openMove = (itemPath: string, label: string, type?: "movie" | "series", copy = false) => { setMenuFor(null); setMovePath({ path: itemPath, label, type, ...(copy ? { copy } : {}) }); };
  const openIdentify = (itemPath: string) => { setMenuFor(null); setIdentifying({ path: itemPath }); };
  /** The row the library keeps for a path now, whatever listing is on the page. */
  const libraryRow = async (path: string): Promise<TreeItem | undefined> => {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const queries = [name.replace(/\.[^.]+$/, ""), name];
    for (const query of new Set(queries)) {
      // A short name is a part of many others, so the row may lie pages away.
      for (let skip = 0; ;) {
        const page = await api.browse({ path: parentFolder(path), query, skip, limit: 120 }).catch(() => null);
        const row = page?.items.find((entry): entry is TreeItem => (entry.kind === "file" || entry.kind === "folder") && entry.path === path);
        if (row) return row;
        if (!page?.items.length || (skip += page.items.length) >= page.total) break;
      }
    }
    return undefined;
  };
  /** A title was written: the listing, and a detail that is open, show it as what it is now. */
  const titleIdentified = async () => {
    setIdentifying(null);
    forgetLibraryEnrichment();
    forgetKnownSeries();
    askedLibraryLinks.current.clear();
    askedLibraryTrailers.current.clear();
    setLibraryLinks({});
    setLibraryTrailers({});
    void loadSuggestionCount();
    void loadBrowse(browsePath);
    const opened = libraryPlace.current;
    const path = opened?.detail?.path ?? opened?.series?.path;
    // One of the show's folders or files is on the screen: the show behind it may be another one now.
    const behind = opened?.series ? undefined : opened?.show?.path;
    if (behind) void libraryRow(behind).then((row) => {
      if (row?.kind !== "folder" || libraryPlace.current?.show?.path !== behind) return;
      setLocalSeries(row.match === "matched" && row.titleType === "movie" ? null : row);
      setPlacesChanged((value) => value + 1);
    });
    if (!path) return;
    const row = await libraryRow(path);
    const place = libraryPlace.current;
    // Whatever was opened meanwhile was read after the change.
    if (!place || (place.detail?.path ?? place.series?.path) !== path) return;
    const kind = row?.kind === "folder" && row.match === "matched" ? row.titleType : undefined;
    if (place.detail) {
      if (row?.kind === "folder" && kind === "series") openLocalSeriesAt(row.path, row.name, { fromFavorites: place.fromFavorites, row });
      else if (row) setLocalDetail({ item: row });
    } else if (row?.kind === "folder" && kind === "movie") {
      setLocalSeries(null);
      setBrowsePath(parentFolder(path) || (place.fromFavorites ? ":favorites" : ""));
      place.openDetail(row);
    } else {
      if (row?.kind === "folder") setLocalSeries(row);
      // The other show may have been left at another episode; the viewer stays at this one.
      if (place.episode) setLocalSeriesEpisode({ path: place.episode.path });
    }
    refocusIdentify.current = path;
    setLocalDetailEdition((value) => value + 1);
    setLocalProgressRevision((value) => value + 1);
    setPlacesChanged((value) => value + 1);
  };
  const unmatchItem = async (itemPath: string) => {
    setMenuFor(null);
    try {
      await api.matchLibraryItem({ path: itemPath, id: "", type: "movie" });
      notify(t("library.unmatched"));
      await loadBrowse(browsePath);
    } catch (error) { fail(error); }
  };
  const setCatalogLookup = async (itemPath: string, enabled: boolean) => {
    setMenuFor(null);
    try {
      await api.matchLibraryItem({ path: itemPath, skipLookup: !enabled });
      notify(t(enabled ? "library.lookupEnabled" : "library.lookupSkipped"));
      await loadBrowse(browsePath);
    } catch (error) { fail(error); }
  };
  const admin = session?.role === "admin";
  const libraryRights = libraryRightsOf(libraries, admin);
  const editsTitles = libraryRights.anywhere("editMetadata");
  const changesLibraries = editsTitles || libraryRights.anywhere("manageFiles");
  const loadSuggestionCount = async () => {
    // Only an account that may edit titles somewhere is answered, anybody else would spend a
    // refusal on every load to learn nothing.
    if (!editsTitles) { setSuggestionCount(0); return; }
    try { setSuggestionCount((await api.librarySuggestions()).total); }
    catch { /* the count is optional chrome */ }
  };
  const applyScanState = (state: ScanState) => {
    setLibraryScan(state);
    if (state.status === "completed" && scanWanted.current) {
      scanWanted.current = false;
      notify(t("library.scanDone", { matched: state.matched, skipped: state.skipped, failed: state.failed }), true);
      setScanEpoch((value) => value + 1);
      clearTitleExtrasCache();
      clearSeasonRatingsCache();
      clearFilmSeriesCache();
      void loadSuggestionCount();
    }
  };
  /** The library the browse path is inside. One configured library has no prefix on the
   *  wire path, so it is named by its own id rather than read out of the path. */
  const onDevice = pocket || inDevice(browsePath);
  const currentLibraryId = onDevice ? undefined : libraries.length === 1
    ? libraries[0]?.id
    : libraries.find((library) => browsePath === library.id || browsePath.startsWith(`${library.id}/`))?.id;
  const currentLibrary = onDevice ? libraryOfPath(libraries, browsePath) : currentLibraryId ? libraries.find((library) => library.id === currentLibraryId) : undefined;
  // The files of a read-only library can be read and copied elsewhere, never changed in place.
  const libraryReadOnly = Boolean(currentLibrary?.readOnly);
  const copyTargets = (from: LibraryView | undefined) => libraries.some((library) => library.id !== from?.id && library.enabled && !library.unreachable && !library.readOnly
    && libraryRights.inLibrary("manageFiles", library));
  const startScan = async (options: { force?: boolean } = {}) => {
    try {
      scanWanted.current = true;
      const state = await api.startLibraryScan(options);
      scanStatus.current = state.status;
      applyScanState(state);
    } catch (error) { scanWanted.current = false; fail(error); }
  };
  /** The repair path for a wrong automatic binding: one library's unlocked scan records
   *  are looked at again, and anything that now reads differently comes back as a proposal. */
  const recheckAutomatic = async () => {
    setMenuFor(null);
    const libraryId = currentLibraryId;
    if (!libraryId) { notify(t("library.recheckNeedsLibrary")); return; }
    try {
      scanWanted.current = true;
      const state = await api.startLibraryScan({ recheckScanBindings: true, libraryId });
      scanStatus.current = state.status;
      notify(t("library.recheckStarted"));
      applyScanState(state);
    } catch (error) { scanWanted.current = false; fail(error); }
  };
  const stopScan = async () => {
    try { await api.stopLibraryScan(); setLibraryScan(await api.libraryScan()); void loadSuggestionCount(); }
    catch (error) { fail(error); }
  };
  const dismissScanHint = () => {
    setScanHintDismissed(true);
    try { localStorage.setItem("library-scan-hint-dismissed", "1"); } catch { /* storage may be unavailable */ }
  };
  const confirmSuggestion = async (item: TreeItem) => {
    setMenuFor(null);
    if (!item.suggestion) return;
    try {
      await api.matchLibraryItem({ path: item.path, id: item.suggestion.id, type: item.suggestion.type });
      notify(t("library.suggestionApplied", { name: item.suggestion.name }));
      void loadSuggestionCount();
      await loadBrowse(browsePath);
    } catch (error) { fail(error); }
  };
  const dismissSuggestion = async (item: TreeItem) => {
    setMenuFor(null);
    try {
      await api.dismissLibrarySuggestion(item.path);
      void loadSuggestionCount();
      await loadBrowse(browsePath);
    } catch (error) { fail(error); }
  };
  const scanItem = async (itemPath: string) => {
    setMenuFor(null);
    try {
      scanWanted.current = true;
      const state = await api.startLibraryScan({ path: itemPath });
      scanStatus.current = state.status;
      notify(t("library.scanItemStarted"));
      // Followed to its end like a whole scan: the tile reads its new title only then.
      applyScanState(state);
    } catch (error) { scanWanted.current = false; fail(error); }
  };
  /** The mosaic on the home screen is scanned over prepared artwork, so a cover that is not
   *  for the living-room screen is kept out here, and everything below a folder with it. */
  const setMosaic = async (itemPath: string, shown: boolean) => {
    setMenuFor(null);
    try {
      await api.matchLibraryItem({ path: itemPath, skipMosaic: !shown });
      notify(t(shown ? "library.mosaicShown" : "library.mosaicHidden"));
      await loadBrowse(browsePath);
    } catch (error) { fail(error); }
  };
  /** The library menu offers the same "Add to list" as the title detail, so it asks for the
   *  title the row is bound to the same way the detail does. */
  const addLibraryItemToList = async (item: TreeItem) => {
    setMenuFor(null);
    try {
      const bound = boundRef(await api.libraryIdentity(item.path));
      if (!bound) return;
      const name = item.kind === "file" ? item.series?.name ?? item.catalogName ?? item.label : item.catalogName ?? item.name;
      setAddToListTitle({
        ...bound, name,
        ...(item.year ? { year: item.year } : {}),
        ...(item.poster ? { poster: item.poster } : {}),
        origin: { kind: "local" },
      });
    } catch (error) { fail(error); }
  };
  /** A menu is asked about once per path per session; the answer is chrome either way. */
  const loadLibraryLinks = (item: TreeItem) => {
    if (child) return;
    if (item.match !== "matched" || askedLibraryLinks.current.has(item.path)) return;
    askedLibraryLinks.current.add(item.path);
    void api.libraryLinks(item.path, settings.uiLanguage)
      .then((answer) => setLibraryLinks((current) => ({ ...current, [item.path]: answer.links })))
      .catch(() => { /* a failure only leaves the menu without the row */ });
  };
  const loadLibraryTrailer = (item: TreeItem) => {
    if (child) return;
    if (item.match !== "matched" || askedLibraryTrailers.current.has(item.path)) return;
    askedLibraryTrailers.current.add(item.path);
    void api.libraryTrailer(item.path, settings.uiLanguage)
      .then((answer) => setLibraryTrailers((current) => ({ ...current, [item.path]: answer.trailer })))
      .catch(() => setLibraryTrailers((current) => ({ ...current, [item.path]: null })));
  };
  const openMenu = (item: TreeItem) => {
    const next = menuFor === item.path ? null : item.path;
    setMenuFor(next);
    if (next) { loadLibraryLinks(item); loadLibraryTrailer(item); }
  };
  const matchActions = (item: TreeItem) => {
    const match = item.match ?? "unmatched";
    const skipped = Boolean(item.skipLookup);
    return <>
      {match === "suggested" && item.suggestion && <>
        <button onClick={() => void confirmSuggestion(item)}><Check/> {t("library.suggestionConfirmNamed", { name: item.suggestion.name })}</button>
        <button onClick={() => void dismissSuggestion(item)}><X/> {t("library.suggestionDismiss")}</button>
      </>}
      {match === "matched"
        ? <>
          <button onClick={() => openIdentify(item.path)}><Sparkles/> {t("library.fixMatch")}</button>
          <button onClick={() => void unmatchItem(item.path)}><X/> {t("library.unmatch")}</button>
        </>
        : <>
          <button onClick={() => openIdentify(item.path)}><Sparkles/> {t("library.identify")}</button>
          {admin && <button onClick={() => void scanItem(item.path)}><Search/> {t("library.scanItem")}</button>}
        </>}
      {skipped
        ? <button onClick={() => void setCatalogLookup(item.path, true)}><Search/> {t("library.allowLookup")}</button>
        : <button onClick={() => void setCatalogLookup(item.path, false)}><SearchX/> {t("library.skipLookup")}</button>}
      {item.skipMosaic
        ? <button onClick={() => void setMosaic(item.path, true)}><Images/> {t("library.mosaicShow")}</button>
        : <button onClick={() => void setMosaic(item.path, false)}><ImageOff/> {t("library.mosaicHide")}</button>}
    </>;
  };
  const fileActions = (item: TreeItem, label: string) => {
    if (inDevice(item.path)) return null;
    const library = libraryOfPath(libraries, item.path);
    if (library?.readOnly || !libraryRights.at("manageFiles", item.path)) return copyTargets(library)
      && <button onClick={() => openMove(item.path, label, item.titleType, true)}><Copy/> {t("library.copy")}</button>;
    return <>
      <button onClick={() => { setMenuFor(null); setNaming({ path: item.path, name: label }); }}><Pencil/> {t("library.rename")}</button>
      <button onClick={() => openMove(item.path, label, item.titleType)}><FolderInput/> {t("library.move")}</button>
      <button className="danger" onClick={() => void removeItem(item.path, label, item.kind === "folder")}><Trash2/> {t("common.delete")}</button>
    </>;
  };
  const libraryMeta = (item: BrowseLibrary) => [
    libraryTypeLabel(item.type),
    ...(item.unreachable ? [] : [t("library.fileCount", { count: item.fileCount }), bytes(item.size)]),
    !item.enabled ? t("library.disabled") : item.unreachable ? t("library.unreachable") : item.readOnly ? t("library.readOnly") : "",
  ].filter(Boolean).join(" · ");
  const folderCount = (item: Extract<BrowseItem, { kind: "folder" }>) => item.knownCount && item.knownCount > item.fileCount
    ? t("library.partHere", { here: item.fileCount, count: item.knownCount }) : t("library.fileCount", { count: item.fileCount });
  const folderMeta = (item: Extract<BrowseItem, { kind: "folder" }>) =>
    [item.year, folderCount(item), bytes(item.size)].filter(Boolean).join(" · ");
  const fileMeta = (item: Extract<BrowseItem, { kind: "file" }>) =>
    [item.year, bytes(item.size)].filter(Boolean).join(" · ");
  const [localStream, setLocalStream] = useState<Stream | null>(null); const [localTitle, setLocalTitle] = useState("");
  const [shuffleState, setShuffleState] = useState<{ id: string; upcoming?: { title: string }; hasPrevious: boolean; previousTitle?: string } | null>(null);
  const shuffleStateRef = useRef<{ id: string; upcoming?: { title: string }; hasPrevious: boolean; previousTitle?: string } | null>(null);
  shuffleStateRef.current = shuffleState;
  /** Whether the local film now opening must ignore its saved position and start at zero. */
  const [localFromBeginning, setLocalFromBeginning] = useState(false);
  const [localProgressRevision, setLocalProgressRevision] = useState(0);
  /** A row a library detail offered that is not one of its own files: an addon answer or a copy
   *  another media server holds. It plays on its own terms, never through the library's player.
   *  Its catalogue key identifies the other sources of the same title, and `at` is where a row
   *  the viewer switched to starts. */
  const [alternative, setAlternative] = useState<{ stream: Stream; title: string; poster?: string; owner: SourceProgressOwner; scope: number; subtitles: Subtitle[]; media: Record<string, unknown>; kind: "movie" | "series"; fromBeginning?: boolean; catalogue: CatalogueRef | null; at?: number } | null>(null);
  const alternativeScope = JSON.stringify([session?.username, view, localDetail?.item.path, remoteOpen, playerOpen]);
  const alternativeScopeRef = useRef({ key: alternativeScope, generation: 0 });
  if (alternativeScopeRef.current.key !== alternativeScope) {
    alternativeScopeRef.current = { key: alternativeScope, generation: alternativeScopeRef.current.generation + 1 };
  }
  const [alternativeSave, setAlternativeSave] = useState<AlternativeSave | null>(null);
  const [deviceSort, setDeviceSort] = useState<string | null>(deviceStreamSort);
  const [deviceSortAway, setDeviceSortAway] = useState<string | null>(deviceStreamSortAway);
  const orders = useMemo(() => effectiveStreamOrders({
    account: settings.streamSort,
    accountAway: settings.streamSortAway,
    device: deviceSort,
    deviceAway: deviceSortAway,
    profiles: sourceProfiles,
    away,
  }), [settings.streamSort, settings.streamSortAway, deviceSort, deviceSortAway, sourceProfiles, away]);
  const defaultStreamSort = orders.order;
  const homeStreamSort = orders.awayInForce ? orders.home : undefined;
  const changeDeviceSort = (value: string | null) => {
    rememberDeviceStreamSort(value);
    setDeviceSort(value);
  };
  const changeDeviceSortAway = (value: string | null) => {
    rememberDeviceStreamSortAway(value);
    setDeviceSortAway(value);
  };
  const defaultRuleId = sortRuleId(defaultStreamSort);
  const [streamAddon, setStreamAddon] = useState(""); const [streamLanguage, setStreamLanguage] = useState(""); const [streamSort, setStreamSort] = useState<StreamOrder>(defaultStreamSort);
  const streamSortRef = useRef(streamSort);
  streamSortRef.current = streamSort;
  // When the order in force changes (the device learns it is away, or a setting changes), a list
  // still on the old default follows the new one and its automatic pick moves with it; a sort the
  // viewer chose in the list stays. Kept in an effect, not in render, so a render React throws
  // away (StrictMode, an interrupted one) cannot swallow the change.
  const previousDefaultStreamSortRef = useRef(defaultStreamSort);
  const orderChangedRef = useRef(false);
  /** The viewer chose this title's list sort themselves: the default no longer moves it, even
   *  when their choice happens to equal the old or the new default. Cleared when a title opens. */
  const viewerSortedRef = useRef(false);
  const chooseStreamSort = (value: StreamOrder) => { viewerSortedRef.current = true; setStreamSort(value); };
  useEffect(() => {
    const previous = previousDefaultStreamSortRef.current;
    if (previous === defaultStreamSort) return;
    previousDefaultStreamSortRef.current = defaultStreamSort;
    const following = !viewerSortedRef.current && streamSortRef.current === previous;
    orderChangedRef.current = following;
    if (following) setStreamSort(defaultStreamSort);
  }, [defaultStreamSort]);
  const [submittedQuery, setSubmittedQuery] = useState(""); const [searchScopeValue, setSearchScopeValue] = useState(""); const [searchable, setSearchable] = useState<SearchableCatalog[]>([]); const [typeFilter, setTypeFilter] = useState(""); const [genre, setGenre] = useState(""); const [sort, setSort] = useState("default"); const [searchSort, setSearchSort] = useState("default");
  useUnsavedDraft(search.trim() !== "" && search.trim() !== submittedQuery.trim(), search);
  const [scopePickerOpen, setScopePickerOpen] = useState(false);
  const [searchPromptCatalog, setSearchPromptCatalog] = useState("");
  const catalogSearchInput = useRef<HTMLInputElement>(null);
  const [personLayer, setPersonLayer] = useState<PersonLayer | null>(null);
  const personPageSnapshot = useRef<ScrollSnapshot | null>(null);
  const pendingPersonPageRestore = useRef(false);
  const personRestoreScroll = useRef<number | undefined>(undefined);
  const [rowLayer, setRowLayer] = useState<RowLayer | null>(null);
  const pendingRowReturn = useRef<number | null>(null);
  const rowRestoreScroll = useRef<number | undefined>(undefined);
  const [personNameSearch, setPersonNameSearch] = useState<string | null>(null);
  const dropPersonLayer = () => {
    pendingPersonPageRestore.current = false;
    personRestoreScroll.current = undefined;
    setPersonLayer(null);
    detailStack.current = detailStack.current.filter((entry) => entry.kind !== "person");
  };
  const dropRowLayer = () => {
    pendingRowReturn.current = null;
    rowRestoreScroll.current = undefined;
    setRowLayer(null);
    detailStack.current = detailStack.current.filter((entry) => entry.kind !== "row");
  };
  const [liveState, setLiveState] = useState<LiveSearchState>("idle");
  // One debounce controller for the searchbox. It commits the draft to `submittedQuery`
  // itself, so nothing else has to watch keystrokes.
  const liveRef = useRef<LiveSearch | null>(null);
  if (!liveRef.current) liveRef.current = createLiveSearch({ onCommit: setSubmittedQuery, onState: setLiveState });
  const live = liveRef.current;
  const [searchState, setSearchState] = useState<SearchState | null>(null);
  const searchStateRef = useRef<SearchState | null>(null); searchStateRef.current = searchState;
  const liveSearchOn = searchState?.liveSearch !== false;
  const loadSearchState = () => api.searchState().then(setSearchState).catch(() => undefined);
  // A query is remembered once somebody acted on it -- Enter, a suggestion, an opened result --
  // and only after its first page came back. Whatever was merely typed past is not.
  const recordedQuery = useRef<string | null>(null);
  // Another account must never see this one's history, nor the library marks cached for the previous one.
  useEffect(() => { setSearchState(null); recordedQuery.current = null; clearTitleExtrasCache(); clearSeasonRatingsCache(); clearFilmSeriesCache(); }, [session?.username]);
  const recordSearch = (query: string) => {
    if (!searchStateRef.current?.saveHistory || recordedQuery.current === query) return;
    recordedQuery.current = query;
    const key = query.toLowerCase();
    api.recordSearch(query).then(() => setSearchState((current) => current?.saveHistory
      ? { ...current, recent: [{ query, usedAt: new Date().toISOString() }, ...current.recent.filter((entry) => entry.query.toLowerCase() !== key)].slice(0, 20) }
      : current)).catch(() => undefined);
  };
  /** Drops one query at once, then takes what the server holds; a failure puts it back. */
  const forgetSearch = (query: string) => {
    const key = query.toLowerCase();
    setSearchState((current) => current && { ...current, recent: current.recent.filter((entry) => entry.query.toLowerCase() !== key) });
    if (recordedQuery.current === query) recordedQuery.current = null;
    api.forgetSearch(query).then(setSearchState).catch((error) => { fail(error); void loadSearchState(); });
  };
  const poolRef = useRef<CandidatePool | null>(null);
  if (!poolRef.current) poolRef.current = new CandidatePool();
  const pool = poolRef.current;
  const [suggestOpen, setSuggestOpen] = useState(false); const [activeSuggestion, setActiveSuggestion] = useState(-1);
  const searchScope = parseSearchScope(searchScopeValue);
  const scopedCatalog = searchScope.catalogId ? searchable.find((item) => item.addonKey === searchScope.addonKey && item.type === searchScope.catalogType && item.id === searchScope.catalogId) : undefined;
  const effectiveTypeFilter = searchScope.catalogType ?? typeFilter;
  const scopeAddon = searchScope.catalogId ? undefined : searchable.find((item) => item.addonKey === searchScope.addonKey);
  const scopeFilter = !searchScope.catalogType && (typeFilter === "movie" || typeFilter === "series") ? typeFilter : "";
  const pickedRef = useRef(false); /** The viewer chose the playing source by hand, so the next episode stays with its provider. */ const viewerChoseSourceRef = useRef(false);
  const linksRequestRef = useRef(0); const trailerRequestRef = useRef(0); const askedLibraryLinks = useRef(new Set<string>()); const askedLibraryTrailers = useRef(new Set<string>());
  const gridRef = useRef<HTMLDivElement>(null); const browseScrollRef = useRef<HTMLDivElement | null>(null); const libraryPageRef = useRef<HTMLElement | null>(null); const detailRef = useRef<HTMLElement>(null); const sourceListRef = useRef<HTMLDivElement>(null);
  const playerOpenRef = useRef(false);
  const currentCatalog = catalogs.find((catalog) => catalogRefKey(refOf(catalog)) === selectedCatalog) ?? catalogs[0];
  const genreOptions = currentCatalog ? catalogGenreOptions(currentCatalog) : [];
  const activeGenre = currentCatalog ? effectiveGenre(currentCatalog, genre) : "";
  const logos = useMemo(() => Object.fromEntries(addons.map((addon) => [addon.key, addon.manifest.logo])),
    [addons]);
  const scopeLabel = scopedCatalog
    ? `${scopedCatalog.name} · ${typeLabel(scopedCatalog.type)}`
    : scopeAddon ? scopeAddon.addonName : t("search.shared");
  const panelAddonKey = (streamAddonKey?: string) => panelProgressAddonKey({
    searching: Boolean(submittedQuery), scopeAddonKey: searchScope.addonKey,
    catalogAddonKey: currentCatalog?.addonKey, streamAddonKey,
  });
  const searchRequired = Boolean(currentCatalog && needsSearch(currentCatalog));
  const downloadTitleLanguage = settings.downloadTitleLanguage === "ui" ? settings.uiLanguage : settings.downloadTitleLanguage;
  const baseDownloadTitle = selectedDownloadTitle || selected?.name || "Video";
  const videoId = selectedVideo?.id || selected?.id; const videoTitle = selectedVideo ? `${baseDownloadTitle} · ${episodeLabel(selectedVideo)}` : baseDownloadTitle;
  // Long shows run to hundreds of episodes, so the list branches by season. Specials (season 0) belong at the end.
  const seasons = [...new Set((selected?.videos ?? []).map((video) => video.season).filter((value): value is number => typeof value === "number"))].sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b));
  const activeSeason = season ?? selectedVideo?.season ?? seasons.find((value) => value > 0) ?? seasons[0] ?? null;
  const visibleEpisodes = (selected?.videos ?? []).filter((video) => seasons.length <= 1 || activeSeason === null || video.season === activeSeason);
  // Once its sources are in, the chosen episode heads the source list instead of taking a row of its own.
  const chosenEpisode = Boolean(selected?.videos?.length) && selectedVideo && !episodesOpen
    ? <div className="episode-current"><small>{t("episodes.chosen")}</small><b>{selectedVideo.season != null ? `${String(selectedVideo.season).padStart(2,"0")}×${String(selectedVideo.episode || 0).padStart(2,"0")}` : t("episodes.part")}</b><span>{selectedVideo.title || selectedVideo.name || t("episodes.one")}</span><button onClick={() => setEpisodesOpen(true)}>{t("episodes.change")}</button></div>
    : null;
  const galleryImages = useMemo(() => catalogueGalleryImages(selected), [selected]);
  // The panel's corner counts the catalogue's stills too, as the opened gallery shows them.
  const panelRef: CatalogueRef | null = selected && (selected.type === "movie" || selected.type === "series") ? { type: selected.type, id: selected.id } : null;
  const panelStills = useCatalogueStills(panelRef, settings.uiLanguage);
  const panelGallery = useMemo(() => mergeGallery(galleryImages, panelStills), [galleryImages, panelStills]);
  const shownGallery = storedGallery ?? galleryImages;
  const closeGallery = () => {
    galleryRequest.current += 1;
    setGalleryIndex(null); setStoredGallery(null);
    window.requestAnimationFrame(() => galleryTrigger.current?.isConnected && galleryTrigger.current.focus({ preventScroll: true }));
  };
  const presentGallery = (images: GalleryImage[], ref?: CatalogueRef | null, path?: string) => {
    if (!images.length) return;
    const request = ++galleryRequest.current;
    galleryTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setStoredGallery(images);
    setGalleryIndex(0);
    const saved = path ? api.libraryGallery(path).then((answer) => answer.images.map(localGalleryImage)).catch(() => []) : Promise.resolve([]);
    const extra = ref && !child ? loadTitleGallery(ref, settings.uiLanguage) : Promise.resolve([]);
    void Promise.all([saved, extra]).then(([local, catalogue]) => {
      if (request === galleryRequest.current) setStoredGallery(mergeGallery(images, local, catalogue));
    });
  };
  const openStoredGallery = async (path: string) => {
    const request = ++galleryRequest.current;
    const location = browseLocation();
    const openedView = viewRef.current;
    setMenuFor(null);
    try {
      const { images } = await api.libraryGallery(path);
      if (request !== galleryRequest.current || openedView !== viewRef.current || location !== browseLocation()) return;
      presentGallery(images.map(localGalleryImage));
    } catch (error) { fail(error); }
  };
  /** The last thing said wins: a success hidden under the error before it would read as another
   *  failure. News from the background leaves an error of the person's own doing in place. */
  const notify = (text: string, background = false, warn = false) => { if (!background) setError(""); setMessage(text); setMessageWarns(warn); clearTimeout(messageTimer.current); messageTimer.current = window.setTimeout(() => setMessage(""), 3200); };
  useEffect(() => {
    if (!session || session.mustChangePassword || session.twoFactorSetupRequired) return;
    let text = "";
    try { text = sessionStorage.getItem("two-factor-notice") ?? ""; }
    catch { return; }
    if (!text) return;
    sessionStorage.removeItem("two-factor-notice");
    notify(text);
  }, [session]);
  const updateNoticeHandled = useRef(false);
  const [pairLink, setPairLink] = useState(() => pairLinkCode());
  // The code stays in the address until a session exists, so a reload during the sign-in keeps it.
  useEffect(() => { if (pairLink && session) clearPairLink(); }, [Boolean(session)]);
  const ready = Boolean(session);
  const [signedOut, setSignedOut] = useState(false);
  useEffect(() => {
    if (!session) return;
    markSignedIn();
    setSignedOut(false);
  }, [ready]);
  /** A refused session that this browser did not end itself says so on the sign-in screen.
   *  Only the first refusal finds the mark; the others arriving with it must not hide it. */
  const loseSession = () => {
    if (takeLostSession()) setSignedOut(true);
    setSession(null);
  };
  const mainUiVisible = ready && !session?.mustChangePassword;
  // A sign-in on this page ties the browser's notifications to its device once the account is
  // past the password and two-step gates, which refuse the request until then.
  const linkPending = useRef(false);
  const pageAccount = useRef<string>(undefined);
  useEffect(() => { if (session?.username) pageAccount.current = session.username; }, [session?.username]);
  const pastGates = Boolean(session && !session.mustChangePassword && !session.twoFactorSetupRequired);
  useEffect(() => {
    if (!pastGates || !linkPending.current || !session) return;
    linkPending.current = false;
    void linkPushAfterSignIn(session);
  }, [pastGates]);
  useEffect(() => {
    if (!mainUiVisible || updateNoticeHandled.current || updateResume.expected === undefined) return;
    updateNoticeHandled.current = true;
    if (updateResume.expected === __APP_VERSION__) notify(t("app.updated", { version: __APP_VERSION__ }));
    else report("WARN", "Update reload landed on the old build", { running: __APP_VERSION__, expected: updateResume.expected });
  }, [mainUiVisible]);
  // One timer each: an earlier notice must not take a later one down with it.
  const messageTimer = useRef<number>(undefined);
  const errorTimer = useRef<number>(undefined);
  const fail = (value: unknown) => {
    if (value instanceof ChildRefusedError) return;
    if (value instanceof ApiError && value.status === 401) { loseSession(); return; }
    // A failure with a reference stays long enough to copy the reference down.
    setError(describeError(value));
    clearTimeout(errorTimer.current);
    errorTimer.current = window.setTimeout(() => setError(""), value instanceof ApiError && value.reference ? 15000 : 6000);
  };
  const favoritesList = usePagedList({
    filter: favoritesFilter,
    active: ready && view === "favorites",
    fetchPage: (filter, skip) => api.favoritesList({ filter, skip, limit: 60 }),
    keyOf: favoriteKey,
    incomplete: withoutPictures,
    onError: fail,
  });
  const resumeList = usePagedList({
    filter: resumeFilter,
    active: ready && view === "resume",
    fetchPage: (filter, skip) => api.resumeList({ filter, skip, limit: 60 }),
    keyOf: (card) => card.key,
    incomplete: withoutPictures,
    onError: fail,
  });
  const {
    browse, busy: browseBusy, failed: browseFailed, load: loadBrowse, refresh: refreshBrowse, retry: retryBrowse, location: browseLocation, prime: primeBrowse,
  } = useLibraryBrowse({
    ready,
    active: view === "library",
    applied: browseApplied,
    path: browsePath,
    query: browseQuery,
    sort: browseSort,
    desc: browseDesc,
    // The device's listing has neither filter, nor their buttons to turn them off.
    unconfirmed: onlyUnconfirmed && !onDevice,
    status: !onDevice && libraryStatus || undefined,
    groupSeries: browseGroupSeries && openSeries === null,
    series: openSeries?.id,
    scanEpoch,
    fail,
  });
  /** The picked items the listing shows now. A filter hides the others, and an action must never
   *  reach an item that is not on the screen; they are back once the filter is cleared. */
  const selectedPaths = useMemo(() => new Set((browse?.items ?? []).flatMap((item) =>
    "path" in item && pickedPaths.has(item.path) ? [item.path] : [])), [browse, pickedPaths]);
  const {
    streams, localStreams, localLoading, subtitles, sourcesLoaded, sourcesComplete, sourcesFailed, pendingSources,
    setStreams, setLocalStreams, setLocalLoading, setSubtitles, setSourcesLoaded, setPendingSources,
    begin: beginSourcesRequest, current: currentSourcesRequest, isCurrent: isCurrentSourcesRequest,
    invalidate: invalidateSourcesRequest, load: loadTitleSources,
    resetRows: resetTitleSourceRows, resetSources: resetTitleSources,
    resetParts: resetTitleSourceParts, resetEpisode: resetTitleEpisodeSources,
    dropWork: dropTitleSourcesWork, episodeSources, loadStreamPart,
    prefetchedEpisode, prefetchEpisode, subtitlesReady,
  } = useTitleSources({ setBusy, fail });
  const {
    items, hasMore, loadingMore, pageFailed, sourceCount, loadPage, autoLoadPage, actOnSearch, clearPendingRecord,
  } = useCatalogLoader({
    view,
    query: submittedQuery,
    scopeValue: searchScopeValue,
    scope: searchScope,
    typeFilter,
    effectiveTypeFilter,
    genre: activeGenre,
    catalog: currentCatalog,
    resetKey: catalogReset,
    searchSessionEnabled: buildInfo?.searchEverywhere === true,
    onFirstPageStart: () => {
      setSelected(null); resetTitleSourceRows();
    },
    onItems: (loaded, addonKey) => pool.add(loaded, addonKey),
    onRecordSearch: recordSearch,
    onSearchReset: (query) => {
      if (recordedQuery.current !== query) recordedQuery.current = null;
    },
    onError: fail,
    onBusyChange: setBusy,
  });
  // A toolbar folds to give a scrolling list more room. A list that already fits has nothing to
  // scroll, so nothing could ever unfold the toolbar again: it opens instead of staying folded.
  useEffect(() => {
    const target = view === "library" ? { compact: libraryCompact, set: setLibraryCompact, element: browseScrollRef.current }
      : view === "catalog" ? { compact: catalogCompact, set: setCatalogCompact, element: gridRef.current } : null;
    const element = target?.element;
    if (!target?.compact || !element) return;
    // A list taken off the page (the shared detail unmounts the catalogue) measures zero and
    // would "fit": the toolbar has to stay as it was for the position to come back.
    const unfoldIfFits = () => {
      if (!element.isConnected || element.clientHeight === 0) return;
      if (element.scrollHeight <= element.clientHeight + 1) target.set(false);
    };
    const observer = new ResizeObserver(unfoldIfFits);
    observer.observe(element);
    const settled = window.setTimeout(unfoldIfFits, 450);
    return () => { observer.disconnect(); window.clearTimeout(settled); };
  }, [view, libraryCompact, catalogCompact, items, browse]);
  /** Writes wait for the hand to stop: one PATCH per gesture, not per click of a shape
   *  someone is flipping through. The latest patch wins, and nothing here runs on its own --
   *  a stored view is only ever written by the control somebody just touched. */
  type ViewsPatch = Partial<Omit<UserViews, "catalog">> & { catalog?: Partial<CatalogViewPrefs> };
  const pendingViews = useRef<ViewsPatch>({});
  const viewsTimer = useRef(0);
  const startReads = useRef(new StartReads());
  /** The account's stored choices have been read. Until then the lists on screen are the defaults,
   *  and writing one of them would replace what is stored. */
  const viewsKnown = useRef(false);
  const earlyCatalog = useRef<Partial<CatalogViewPrefs>>({});
  const storedCatalog = useRef<CatalogViewPrefs | null>(null);
  const takeStoredViews = (next: UserViews) => {
    const early = earlyCatalog.current;
    earlyCatalog.current = {};
    viewsKnown.current = true;
    storedCatalog.current = next.catalog;
    viewsRef.current = next;
    setViews(next);
    if (Object.keys(early).length) persistCatalogPrefs(mergeEarlyCatalog(next.catalog, early));
  };
  const queueViews = (patch: ViewsPatch) => {
    const pending = pendingViews.current;
    const catalog = patch.catalog ? { ...pending.catalog, ...patch.catalog } : pending.catalog;
    pendingViews.current = {
      ...pending, ...patch,
      libraries: { ...pending.libraries, ...patch.libraries },
      extras: { ...pending.extras, ...patch.extras },
      ...(catalog ? { catalog } : {}),
      downloads: patch.downloads ?? pending.downloads,
    };
    window.clearTimeout(viewsTimer.current);
    viewsTimer.current = window.setTimeout(() => {
      const body = pendingViews.current;
      pendingViews.current = {};
      const mine = librariesFor.current;
      api.updateViews(body as Partial<UserViews>).then((next) => { if (mine === librariesFor.current) takeStoredViews(next); }).catch((error) => {
        fail(error);
        const stored = storedCatalog.current;
        if (!body.catalog || !stored || mine !== librariesFor.current) return;
        // Left as asked for, the same choice made again would count as unchanged and never be sent.
        const back = Object.fromEntries((Object.keys(body.catalog) as (keyof CatalogViewPrefs)[])
          .filter((key) => !(key in (pendingViews.current.catalog ?? {}))).map((key) => [key, stored[key]]));
        // A smaller count also shortened the list it counts.
        if ("recentCount" in back && !("recent" in back)) back.recent = stored.recent;
        viewsRef.current = withCatalog(viewsRef.current, back);
        setViews((current) => withCatalog(current, back));
      });
    }, 300);
  };
  const persistCatalogPrefs = (patch: Partial<CatalogViewPrefs>) => {
    const current = viewsRef.current;
    const unchanged = Object.entries(patch).every(([key, value]) =>
      sameJson(current.catalog[key as keyof CatalogViewPrefs], value));
    if (unchanged) return;
    const next = withCatalog(current, patch);
    viewsRef.current = next;
    setViews(next);
    if (viewsKnown.current) queueViews({ catalog: patch });
    else earlyCatalog.current = { ...earlyCatalog.current, ...patch };
  };
  const persistLibraryPrefs = (next: Partial<LibraryViewPrefs>) => {
    const scope = scopeOf(browsePath, libraryIds);
    if (scope.kind === "none") return;
    const prefs: LibraryViewPrefs = { sort: browseSort, order: browseDesc ? "desc" : "asc", favoritesOnly: false, groupSeries: browseGroupSeries, view: browseView, ...next };
    if (scope.kind === "library") {
      setViews((current) => withLibrary(current, scope.id, prefs));
      queueViews({ libraries: { [scope.id]: prefs } });
    } else {
      setViews((current) => withExtra(current, scope.id, prefs));
      queueViews({ extras: { [scope.id]: prefs } });
    }
  };
  const persistDownloadPrefs = (prefs: DownloadsViewPrefs) => {
    setViews((current) => withDownloads(current, prefs));
    queueViews({ downloads: prefs });
  };
  /** A remote library keeps its own grid/rows, sort and order under its id, keyed `rlib_`
   *  exactly like a local one keys `lib_`, so each remembers its chrome the same way. */
  const persistRemotePrefs = (libraryId: string, prefs: LibraryViewPrefs) => {
    setViews((current) => withLibrary(current, libraryId, prefs));
    queueViews({ libraries: { [libraryId]: prefs } });
  };
  const rememberRecentCatalog = (ref: CatalogRef) => {
    const current = viewsRef.current.catalog;
    if (current.recentCount <= 0) return;
    const recent = pushRecentCatalog(current.recent, ref, current.recentCount);
    if (!sameJson(recent, current.recent)) persistCatalogPrefs({ recent });
  };
  const selectCatalog = (ref: CatalogRef, searchHandoff = false) => {
    const catalog = catalogs.find((item) => sameRef(refOf(item), ref));
    if (!catalog) return;
    setSelectedCatalog(catalogRefKey(ref));
    setSearchPromptCatalog("");
    // A genre carries over to the same catalogue in another type, where it may wait as paused;
    // another catalogue without it starts unfiltered rather than reviving it later.
    const keepGenre = !genre || catalogGenreOptions(catalog).includes(genre) || Boolean(currentCatalog && samePair(currentCatalog, catalog));
    if (!keepGenre) setGenre("");
    rememberRecentCatalog(ref);
    if (!searchHandoff || !needsSearch(catalog) || !searchable.some((item) => sameRef(refOf(item), ref))) return;
    setSearchScopeValue(scopeCatalogValue(ref));
    setSearchPromptCatalog(catalog.name || catalog.id);
    if (!touchDevice()) {
      window.requestAnimationFrame(() => catalogSearchInput.current?.focus({ preventScroll: true }));
    }
  };
  const pickSearchScope = (value: string) => {
    setSearchPromptCatalog("");
    setSearchScopeValue(value);
    // The scope is chosen in order to type; a phone keeps its keyboard closed until the field is tapped.
    if (!touchDevice()) window.requestAnimationFrame(() => catalogSearchInput.current?.focus({ preventScroll: true }));
    const picked = parseSearchScope(value);
    if (!picked.catalogId) return;
    const ref = { addonKey: picked.addonKey!, type: picked.catalogType!, id: picked.catalogId };
    if (searchable.some((item) => sameRef(refOf(item), ref))) selectCatalog(ref);
  };
  const pickCatalog = (ref: CatalogRef) => selectCatalog(ref, true);
  const pickGenre = (next: string) => {
    setGenre(next);
  };
  const closeScopePicker = () => {
    scopePickerClosedAt.current = performance.now();
    setScopePickerOpen(false);
  };
  const sortLabel = sort === "default" ? ""
    : sort === "titleMatch" ? t("catalog.sortTitleMatch")
      : sort === "name" ? t("catalog.sortName")
        : sort === "year" ? t("catalog.sortYear") : "";

  const openPlayer = (anchor: PlaybackAnchor | undefined, subject: PlayerSubject) => {
    if (!playerOpenRef.current) scrollByView.current[view] = viewScrollTop();
    playbackReturn.current = capturePlaybackReturn(anchor);
    playerOpenRef.current = true;
    pickedRef.current = true;
    setPlayerSubject(subject);
    setLocalFromBeginning(false);
    setStartAtSeconds(undefined);
    setPlayerSourcesOpen(false);
    setPlayerOpen(true);
  };

  // Chrome that sits outside the list is a dead zone for a gesture: a finger that lands on the
  // header scrolls nothing -- and a header that has just sprung back at the top of the list is
  // exactly where the next finger lands, which made the list look stuck. A wheel or a drag that
  // starts on the chrome is handed to the list instead. Anything that scrolls on its own keeps
  // its gesture: the mobile detail panel and the episode and source lists live in here too.
  const chromeDrag = useRef<{ from: number; dragging: boolean } | null>(null);
  const ownScroller = (target: EventTarget | null, stop: HTMLElement) => {
    // An icon is an SVGElement and not an HTMLElement -- start the walk at any element, or a
    // gesture that lands on one is read as though it had landed on nothing.
    let node = target instanceof Element ? target : null;
    while (node && node !== stop) {
      const style = getComputedStyle(node);
      // A panel laid over the view -- the detail on a phone -- owns everything that happens on
      // it, scrollable or not. Forwarding from there would drag the list hidden behind it.
      if (style.position === "fixed") return true;
      if ((style.overflowY === "auto" || style.overflowY === "scroll") && node.scrollHeight > node.clientHeight) return true;
      node = node.parentElement;
    }
    return false;
  };
  const chromeGestures = (scroller: () => HTMLDivElement | null) => ({
    onWheel: (event: ReactWheelEvent<HTMLElement>) => {
      const list = scroller();
      if (!list || ownScroller(event.target, event.currentTarget)) return;
      list.scrollTop += toCssPx(event.deltaY);
    },
    onTouchStart: (event: ReactTouchEvent<HTMLElement>) => {
      // A control keeps its own touch. Nudging the list from under a button being pressed is
      // what made the header flicker: no tap is perfectly still, and every stray pixel moved
      // the list, which then folded the header the tap had just opened.
      const onControl = event.target instanceof Element && event.target.closest("button,a,input,select,textarea,label");
      chromeDrag.current = scroller() && !onControl && !ownScroller(event.target, event.currentTarget)
        ? { from: event.touches[0].clientY, dragging: false }
        : null;
    },
    onTouchMove: (event: ReactTouchEvent<HTMLElement>) => {
      const list = scroller();
      const drag = chromeDrag.current;
      if (!list || !drag) return;
      const y = event.touches[0].clientY;
      const delta = toCssPx(drag.from - y);
      // A drag has to travel before it counts as one, or a wobbling finger scrolls the list.
      if (!drag.dragging && Math.abs(delta) < 8) return;
      drag.dragging = true;
      list.scrollTop += delta;
      drag.from = y;
    },
    onTouchEnd: () => { chromeDrag.current = null; },
  });

  const {
    scrollByView, restoringScroll, playbackReturn, capturePlaybackReturn, viewScrollTop, scheduleViewAnchor,
  } = useScrollMemory({
    view,
    viewRef,
    playerOpen,
    playerOpenRef,
    gridRef,
    browseScrollRef,
    catalogCompact,
    setCatalogCompact,
  });
  const folderScroll = useFolderScroll({
    path: browsePath,
    loadedPath: browse?.path,
    active: view === "library" && !localDetail && !browseFocus,
    scroller: browseScrollRef,
    position: () => scrollByView.current.library ?? 0,
    rows: browse?.items.length,
    more: browse !== null && browse.items.length < browse.total,
  });
  useEffect(() => {
    const panel = detailRef.current;
    if (!panel || !selected) return;
    let startX = 0;
    let startY = 0;
    const onStart = (event: TouchEvent) => {
      startX = event.touches[0]?.clientX ?? 0;
      startY = event.touches[0]?.clientY ?? 0;
    };
    const onMove = (event: TouchEvent) => {
      if (!window.matchMedia("(orientation: landscape)").matches) return;
      const dx = (event.touches[0]?.clientX ?? 0) - startX;
      const dy = (event.touches[0]?.clientY ?? 0) - startY;
      if (Math.abs(dx) > Math.abs(dy)) event.preventDefault();
    };
    panel.addEventListener("touchstart", onStart, { passive: true });
    panel.addEventListener("touchmove", onMove, { passive: false });
    return () => {
      panel.removeEventListener("touchstart", onStart);
      panel.removeEventListener("touchmove", onMove);
    };
  }, [selected]);

  /** The catalogue view from the top, on its first catalogue or on the one named. */
  const resetCatalog = (pick?: { addonKey: string; type: string; id: string }) => {
    navigated.current = true;
    dropPersonLayer();
    dropRowLayer();
    live.cancel();
    cancelRemoteWork();
    setRemoteGroups([]);
    setRemoteLoading(0);
    setRemoteDiscoveryError("");
    setCatalogCompact(false);
    setSearchPromptCatalog("");
    setScopePickerOpen(false);
    const firstCatalog = (pick && catalogs.find((catalog) => !catalog[browseMembers] && catalog.addonKey === pick.addonKey && catalog.type === pick.type && catalog.id === pick.id)) ?? catalogs[0];
    scrollByView.current.catalog = 0;
    setView("catalog");
    setSearch(""); setSubmittedQuery(""); setSearchScopeValue(""); setTypeFilter(""); setGenre(""); setSort("default"); setSearchSort("default");
    setSelectedCatalog(firstCatalog ? catalogRefKey(refOf(firstCatalog)) : "");
    setSelected(null); setSelectedVideo(null); resetTitleSources(); setSelectedStream(null);
    setGalleryIndex(null);
    setStreamAddon(""); setStreamLanguage(""); setStreamSort(defaultStreamSort); viewerSortedRef.current = false;
    setEpisodesOpen(true); setSeason(null); setCatalogReset((value) => value + 1);
  };
  const resetLibrary = () => {
    pendingLocalFocus.current = null;
    pendingSeriesFocus.current = null;
    localDetailScroll.current = 0;
    localDetailScroller.current = null;
    setLibraryCompact(false);
    setMenuFor(null); setFromFavorites(false); setBrowseFocus(null);
    setLocalDetail(null);
    setOpenSeries(null);
    setBrowsePath(""); setBrowseQuery("");
    // The remote browser keeps its own library, folder and title; the signal drops all of it and
    // the one-shot remote target goes with them, so the section starts at the top.
    setRemoteTarget(null);
    setLibraryReset((value) => value + 1);
  };
  const blockingInteractions = () => ({
    player: playerOpenRef.current,
    dialog: Boolean(document.querySelector("dialog[open], [role=dialog], [aria-modal=true]")),
    drafts: hasUnsavedDrafts(),
    edits: draftEdits(),
  });
  const reloadBlocked = (interactions = blockingInteractions()) =>
    interactions.player || interactions.dialog || interactions.drafts;
  leaveBusy.current = () => {
    const interactions = blockingInteractions();
    return interactions.player || interactions.dialog
      || hasUnsavedDrafts(view === "search" && !catalogueDetail ? searchEverywhere.draftId : undefined);
  };
  const hasNewInteraction = (before: ReturnType<typeof blockingInteractions>) => {
    const now = blockingInteractions();
    return (!before.player && now.player)
      || (!before.dialog && now.dialog)
      || (!before.drafts && now.drafts)
      || before.edits !== now.edits;
  };
  const reloadSafe = (target: View, ticket: number, account: string | undefined) => {
    const currentSession = sessionRef.current;
    const interactions = blockingInteractions();
    return ticket === openViewTicket.current
      && typeof account === "string"
      && account === currentSession?.username
      && viewAllowed(target, {
        role: currentSession?.role,
        child: narrowSession(currentSession),
        childCatalogue: narrowSession(currentSession) && !currentSession?.pocket && currentSession?.catalogue === true,
        restricted: buildInfoRef.current ? buildInfoRef.current.restricted === true : undefined,
        pocket: currentSession?.pocket,
        accountChild: currentSession?.child === true,
      })
      && !reloadBlocked(interactions);
  };
  const tryUpdateReload = (target: View, ticket: number, account = sessionRef.current?.username) => {
    if (target === view || !updatePending() || !account) return false;
    return reloadSafe(target, ticket, account) && reloadForUpdate({ view: target, account });
  };
  /** Clicking the section we are already in resets it; otherwise the last filters
   * and the page position are restored. */
  const openViewNow = (target: View) => {
    if (child && !narrowViewAllowed(target)) target = "home";
    navigated.current = true;
    if (view === "lists" && target !== "lists") setListsOpen(null);
    setSearchReturn(null);
    dropPersonLayer();
    dropRowLayer();
    // A shared detail is drawn over the section that opened it, and the menu is a way out of it:
    // the entry naming that very section only puts the section back, filters and position intact.
    if (catalogueDetail) {
      closeCatalogueDetail();
      if (target === view) return;
    }
    // Leaving the Library drops the one-shot remote target, so coming back shows the list.
    if (target !== "library") setRemoteTarget(null);
    // The Library entry is the way back to the root from anywhere, another view, a folder or a
    // remote title included; nothing is remembered for it.
    if (target === "library") {
      scrollByView.current.library = 0;
      folderScroll.forget();
      setView("library");
      resetLibrary();
      pendingRootReset.current = true;
      // At the root the page itself is the scroller, so the inner pane alone is not enough.
      if (libraryPageRef.current) libraryPageRef.current.scrollTop = 0;
      if (browseScrollRef.current) browseScrollRef.current.scrollTop = 0;
      window.scrollTo(0, 0);
      return;
    }
    if (target !== view) { setView(target); return; }
    scrollByView.current[target] = 0;
    if (target === "catalog") resetCatalog();
    else if (target === "resume") setResumeFilter("all");
    else if (target === "favorites") setFavoritesFilter("all");
    else if (target === "stats") setStatsReset((value) => value + 1);
    // The catalogue and the library scroll in a box of their own, so the document offset is not
    // the one that holds their position.
    const list = target === "catalog" ? gridRef.current : null;
    if (list) list.scrollTop = 0;
    window.scrollTo(0, 0);
  };
  const openView = (target: View) => {
    if (child && !narrowViewAllowed(target)) target = "home";
    const ticket = ++openViewTicket.current;
    const lazyTarget = target === "settings" ? SettingsPage : target === "stats" ? StatsPanel : target === "library" ? RemoteLibraryBrowser : null;
    if (lazyTarget && !lazyTarget.ready()) {
      // Before the chunk arrives, so the start-page effect does not treat the click as
      // "nobody has navigated" and send them somewhere else while the import is in flight.
      navigated.current = true;
      void lazyTarget.preload().then(() => {
        if (ticket === openViewTicket.current) openViewNow(target);
      });
      return;
    }
    openViewNow(target);
  };
  const rootView: View = restricted ? "catalog" : "home";
  useSystemBack({
    view, root: rootView, enabled: session === undefined ? undefined : Boolean(session), account: session?.username,
    goRoot: () => openView(rootView),
  });
  const requestView = (target: View, settled?: () => void) => {
    const ticket = ++openViewTicket.current;
    const account = sessionRef.current?.username;
    const interactionsAtClick = blockingInteractions();
    if (tryUpdateReload(target, ticket, account)) {
      settled?.();
      return;
    }

    const lazyTarget = target === "settings" ? SettingsPage : target === "stats" ? StatsPanel : target === "library" ? RemoteLibraryBrowser : null;
    if (!lazyTarget || lazyTarget.ready()) {
      if (ticket === openViewTicket.current) openViewNow(target);
      settled?.();
      return;
    }

    navigated.current = true;
    void lazyTarget.load().then(() => {
      if (ticket !== openViewTicket.current || hasNewInteraction(interactionsAtClick)) {
        settled?.();
        return;
      }
      if (tryUpdateReload(target, ticket, account)) {
        settled?.();
        return;
      }
      openViewNow(target);
      settled?.();
    }).catch(async () => {
      if (!updatePending()) await checkServerVersion();
      if (ticket !== openViewTicket.current || hasNewInteraction(interactionsAtClick)) {
        settled?.();
        return;
      }
      if (tryUpdateReload(target, ticket, account)) {
        settled?.();
        return;
      }
      openViewNow(target);
      settled?.();
    });
  };
  requestViewRef.current = requestView;
  useEffect(() => {
    const serviceWorker = navigator.serviceWorker;
    if (!serviceWorker || nativeApp) return;
    const onMessage = (event: MessageEvent) => {
      const message: unknown = event.data;
      if (typeof message !== "object" || message === null) return;
      const { type, view: target } = message as { type?: unknown; view?: unknown };
      if (type !== "stremio-offline-open"
        || (target !== "home" && target !== "following" && target !== "downloads")) return;
      requestViewRef.current(target);
    };
    serviceWorker.addEventListener("message", onMessage);
    return () => serviceWorker.removeEventListener("message", onMessage);
  }, []);
  const toggleSidebar = () => setSidebarCollapsed((current) => {
    const next = !current;
    try { localStorage.setItem("sidebar-collapsed", next ? "1" : "0"); } catch { /* private mode may forbid storage */ }
    return next;
  });
  /** The account menu and the child switcher sign out through the same call. */
  const signOut = async () => {
    if (pocketPage) {
      tellApp({ type: "session", account: null });
      return;
    }
    const endpoint = await currentSubscription().then((subscription) => subscription?.endpoint).catch(() => undefined);
    try {
      clearHomeCache();
      const { remaining } = await changeViewer(async () => {
        const answer = await api.logout(false, endpoint);
        announceAccountChange();
        return answer;
      }, meIdentity);
      if (!remaining) setRememberedAccounts(null);
    }
    finally { reloadPage(); }
  };
  const applyOwnAvatar = (answer: { avatar: Avatar | null }) => {
    const avatar = answer.avatar ?? undefined;
    setSession((current) => {
      if (!current) return current;
      const next = { ...current };
      if (avatar) next.avatar = avatar;
      else delete next.avatar;
      return next;
    });
    return avatar;
  };
  const confirmStop = playerOpen || deviceTransfers.some((transfer) => transfer.state === "running");

  const addonReads = useRef(0);
  const refresh = async (selectFirst = false) => {
    if (child && !childCatalogue) {
      setAddons([]);
      setCatalogs([]);
      setCatalogsKnown(true);
      return [] as Catalog[];
    }
    setCatalogsFailed(false);
    const mine = ++addonReads.current;
    const [nextAddons, manifestCatalogs] = await Promise.all([api.addons(), api.catalogs()])
      .catch((error: unknown) => { if (mine === addonReads.current) setCatalogsFailed(true); throw error; });
    const nextCatalogs = browseCatalogs(manifestCatalogs);
    // Read before a later change: it would put the switch of that change back on screen.
    if (mine !== addonReads.current) return nextCatalogs;
    setAddons(nextAddons); setCatalogs(nextCatalogs); setCatalogsKnown(true);
    const firstCatalog = nextCatalogs.find(isBrowsable) ?? nextCatalogs[0];
    if ((selectFirst || !selectedCatalog) && firstCatalog) setSelectedCatalog(catalogRefKey(refOf(firstCatalog)));
    return nextCatalogs;
  };
  const downloadsSeen = useRef(false);
  const [downloadsKnown, setDownloadsKnown] = useState(false);
  const [downloadsFailed, setDownloadsFailed] = useState(false);
  const jobsRef = useRef<DownloadJob[]>([]);
  const jobStatus = useRef(new Map<string, DownloadJob["status"]>());
  const lastDrainNotified = useRef<string | null>(null);
  const applyDownloads = (snapshot: { jobs?: DownloadJob[]; halt?: QueueHalt | null; window?: DownloadWindowState | null; speedLimitMbps?: number | null; deviceTransfers?: DeviceTransfer[]; drain?: DownloadDrainView | null } | DownloadJob[]) => {
    const jobs = Array.isArray(snapshot) ? snapshot : snapshot.jobs ?? [];
    if (downloadsSeen.current) {
      for (const job of jobs) {
        const previous = jobStatus.current.get(job.id);
        if (previous === "waiting" && job.status !== "waiting" && job.status !== "paused" && job.status !== "failed") {
          notify(t("downloads.debridReady", { title: job.title }), true);
        }
        // Also a job that came and finished between two reads.
        if (previous !== "completed" && job.status === "completed") {
          notify(t("downloads.inLibrary", { title: job.title }), true);
          clearTitleExtrasCache();
          clearSeasonRatingsCache();
          clearFilmSeriesCache();
          // Ready to play and Recently added gained a card; Home refreshes only those rows, and
          // only while it is the view on screen -- the answer would otherwise land behind another view.
          if (viewRef.current === "home") home.refresh(["completed", "recent"]);
        }
      }
    }
    const drainNotice = Array.isArray(snapshot)
      ? null
      : session ? queueDrainNotice(snapshot.drain ?? null, session.username, lastDrainNotified, undefined,
        jobs.some(jobInRun)) : null;
    if (drainNotice) notify(drainNotice, true, !Array.isArray(snapshot) && Boolean(snapshot.drain?.failed));
    downloadsSeen.current = true;
    setDownloadsKnown(true);
    setDownloadsFailed(false);
    jobStatus.current = new Map(jobs.map((job) => [job.id, job.status]));
    const halt = Array.isArray(snapshot) ? null : snapshot.halt ?? null;
    const queueWindowNext = Array.isArray(snapshot) ? null : snapshot.window ?? null;
    const speedLimit = Array.isArray(snapshot) ? null : snapshot.speedLimitMbps ?? null;
    const transfers = Array.isArray(snapshot) ? [] : snapshot.deviceTransfers ?? [];
    jobsRef.current = jobs;
    setDownloads((previous) => sameJobs(previous, jobs) ? previous : jobs);
    setQueueHalt((previous) => sameJson(previous, halt) ? previous : halt);
    setQueueWindow((previous) => sameJson(previous, queueWindowNext) ? previous : queueWindowNext);
    setSpeedLimitMbps((previous) => sameJson(previous, speedLimit) ? previous : speedLimit);
    setDeviceTransfers((previous) => sameJson(previous, transfers) ? previous : transfers);
  };
  const loadDownloads = () => child ? Promise.resolve() : api.downloads().then(applyDownloads).catch(fail);
  /** Home's queue card action: the mutation, then the poll that carries its result, with the
   *  failure handed to the toast the rest of the app uses. */
  const homeAction = async (job: DownloadJob, action: "pause" | "resume" | "retry") => {
    try { await api.downloadAction(job.id, action); await loadDownloads(); } catch (error) { fail(error); }
  };
  /** The followed series and the episodes they announced: the Library row needs both. */
  const loadFollows = () => child && !childCatalogue ? Promise.resolve() : Promise.all([api.follows(), api.newEpisodes()])
    .then(([list, items]) => { setFollows(list); setNewEpisodes(items); setFollowsRead("ready"); })
    .catch(() => setFollowsRead((current) => current === "ready" ? current : "failed"));
  const applyFollowChange = (id: string, follow: FollowView | null) => {
    setTitleFollows((current) => Object.fromEntries(Object.entries(current).map(([key, known]) => [key, known?.id === id ? follow : known])));
    setFollows((current) => follow
      ? (current.some((item) => item.id === id) ? current.map((item) => item.id === id ? follow : item) : [...current, follow])
      : current.filter((item) => item.id !== id));
    void loadFollows();
    // A follow change moves the New episodes row; refresh it only while Home is on screen.
    if (viewRef.current === "home") home.refresh(["episodes"]);
  };
  /** Following from the detail hero: the chip switches state and the Library rows catch up. */
  const learnFollow = (title: Pick<FollowTitle, "type" | "id">, follow: FollowView | null) =>
    setTitleFollows((current) => ({ ...current, [followKey(title)]: follow }));
  const followed = (item: FollowTitle, follow: FollowView) => {
    // The chip of the title on screen switches at once; `applyFollowChange` only replaces a
    // follow already known, and this one did not exist a moment ago.
    learnFollow(item, follow);
    applyFollowChange(follow.id, follow);
    notify(t("follow.followed"));
    // The server checks a new follow straight away; its episodes land a moment later.
    setTimeout(() => { void api.followByMeta(follow.type, follow.metaId).then((fresh) => { if (fresh) applyFollowChange(fresh.id, fresh); }).catch(() => undefined); }, 5000);
  };
  const [setupNeeded, setSetupNeeded] = useState(false);
  const searchEverywhere = useSearchEverywhere({
    active: view === "search",
    covered: (view === "library" && searchReturn !== null) || (view === "search" && catalogueDetail !== null),
  });
  useEffect(() => {
    if (!personNameSearch) return;
    if (buildInfo?.searchEverywhere) {
      if (view !== "search" || searchEverywhere.committed !== personNameSearch) setPersonNameSearch(null);
      return;
    }
    if (view !== "catalog" || submittedQuery !== personNameSearch) setPersonNameSearch(null);
  }, [view, submittedQuery, searchEverywhere.committed, personNameSearch, buildInfo?.searchEverywhere]);
  /** The query is selected as well, so whatever is typed next starts a new search. */
  const focusSearchInput = () => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const input = document.querySelector<HTMLInputElement>("[data-search-input]");
        input?.focus();
        input?.select();
      });
    });
  };
  /** The top bar's Search always lands at the top of Search with the field ready for a new query;
   *  the way back to a position in the results is Back from the title that was opened. */
  const openSearch = (query?: string) => {
    dropPersonLayer();
    dropRowLayer();
    scrollByView.current.search = 0;
    // The top-bar button passes its click through; only a real query string starts a search.
    if (typeof query === "string" && query.trim()) {
      searchEverywhere.setDraft(query);
      searchEverywhere.submit();
    }
    if (view === "search" && !catalogueDetail) {
      window.scrollTo({ top: 0, behavior: "smooth" });
      focusSearchInput();
      return;
    }
    if (view === "search") detailReturn.current = null;
    requestView("search");
    focusSearchInput();
  };
  /** The logo leads to the account's own start page: Home or the Library when chosen (a restricted
   *  build has no Home), otherwise a clean catalogue as it always has. */
  const startPage = child ? "home" : settings.startView === "catalog" || restricted && settings.startView === "home"
    ? "catalog" : settings.startView === "library" ? "library" : "home";
  const startLabel = startPage === "home" ? "app.goToStart" : startPage === "library" ? "app.goToLibrary" : "app.goToCleanCatalog";
  const goToStart = () => {
    if (child) { requestView("home"); return; }
    dropPersonLayer();
    dropRowLayer();
    if (startPage === "catalog") {
      if (tryUpdateReload("catalog", ++openViewTicket.current)) return;
      resetCatalog();
      return;
    }
    requestView(startPage);
  };
  // What the instance owns is administrator-only, and an ordinary user gets the same
  // read-only shape the demo mode uses: the API refuses those writes either way.
  const buildInfoRequest = useRef<Promise<BuildInfo | null> | null>(null);
  const loadBuildInfo = () => buildInfoRequest.current ??= api.status().catch(() => null);
  const applyInternet = (info: Pick<BuildInfo, "internet" | "offlineSince">) => {
    const status = info.internet === "offline" ? "offline" as const : "online" as const;
    const offlineSince = status === "offline" ? info.offlineSince : undefined;
    setInternet((current) => {
      if (current.status === status && current.offlineSince === offlineSince) return current;
      return status === "offline" ? { status, ...(offlineSince ? { offlineSince } : {}) } : { status: "online" };
    });
  };
  const readBuildInfo = () => loadBuildInfo().then((info) => { setBuildInfo(info); setBuildKnown(true); if (info) applyInternet(info); });
  useEffect(() => { void readBuildInfo(); }, []);
  useEffect(() => {
    let timer: number | undefined;
    let stopped = false;
    let misses = 0;
    let asking = false;
    const clear = () => { if (timer !== undefined) { window.clearTimeout(timer); timer = undefined; } };
    const interval = internet.status === "offline" ? 10_000 : 30_000;
    const tick = async () => {
      // One question at a time: a page shown again meanwhile would count the same loss twice.
      if (stopped || asking || document.visibilityState !== "visible") return;
      asking = true;
      try {
        const info = await api.status();
        if (stopped) return;
        misses = 0;
        setServerAway(false);
        applyInternet(info);
        // A start that found no server left the application without what this build can do.
        setBuildInfo((current) => current ?? info);
      } catch (failure) {
        // The last known internet state stays; one lost request alone is no outage.
        if (stopped) return;
        if (failure instanceof ApiError && (failure.code === "NETWORK_ERROR" || failure.code === "REQUEST_TIMEOUT")) misses += 1;
        if (misses >= 2) setServerAway(true);
      } finally { asking = false; }
      if (stopped || document.visibilityState !== "visible") return;
      // A visibility change during the request may have scheduled its own timer already.
      clear();
      timer = window.setTimeout(() => { void tick(); }, misses ? 5_000 : interval);
    };
    const onVisibility = () => {
      clear();
      if (document.visibilityState === "visible") timer = window.setTimeout(() => { void tick(); }, interval);
    };
    document.addEventListener("visibilitychange", onVisibility);
    if (document.visibilityState === "visible") timer = window.setTimeout(() => { void tick(); }, interval);
    return () => { stopped = true; clear(); document.removeEventListener("visibilitychange", onVisibility); };
  }, [internet.status]);
  useEffect(() => {
    if (!buildInfo?.searchEverywhere) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.altKey || event.key.toLowerCase() !== "k" || (!event.ctrlKey && !event.metaKey)) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest("input, textarea, select, [contenteditable]")) return;
      event.preventDefault();
      openSearch();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [buildInfo?.searchEverywhere, view, catalogueDetail]);
  // The sign-in and setup screens render before anything else, so the stored language
  // rides along on this one call. Only a fresh install falls back to the browser's guess.
  const [unreachable, setUnreachable] = useState(false);
  const startRef = useRef<() => void>(() => {});
  useEffect(() => {
    let timer: number | undefined;
    let attempt = 0;
    // Overlapping presses of Try again share one answer; only the last of them acts on it.
    let turn = 0;
    const start = () => { const mine = ++turn; window.clearTimeout(timer); api.me()
      .then(async (status) => {
        if (mine !== turn) return;
        setUnreachable(false);
        if (attempt) { buildInfoRequest.current = null; void readBuildInfo(); }
        if (status.language) setLocale(status.language);
        // Recorded alongside start-up, never ahead of it: the app does not wait on IndexedDB.
        void reconcileViewer(viewerIdentity(status), {
          signIn: t("notify.push.signIn"),
          something: t("notify.push.something"),
        });
        if ("setup" in status) { setSetupNeeded(true); setRememberedAccounts(null); setSession(null); }
        else { setRememberedAccounts(null); setSession(status); }
        const requested = readOpenAddress(location.search);
        const requestedView = requested?.kind === "view" ? requested.view : undefined;
        const cleaned = withoutOpenAddress(location.href);
        if (requestedView === "following" || requestedView === "downloads") {
          if (cleaned !== location.href) history.replaceState(history.state, "", cleaned);
          startupViewAddress.current = requestedView;
          placement.current = { kind: "view", view: requestedView };
          placementRequestDone.current = false;
          window.setTimeout(() => {
            requestViewRef.current(requestedView, finishPlacementRequest);
            startupViewAddress.current = null;
            setPlacementCheck((value) => value + 1);
          }, 0);
        } else if (!("setup" in status) && (requested || cleaned !== location.href)) {
          if (cleaned !== location.href) history.replaceState(history.state, "", cleaned);
          pendingOpenAddress.current = requested;
        }
        if (!("setup" in status) && !narrowSession(status) && pushSupport() === "supported") {
          try {
            const subscription = await currentSubscription();
            if (pushRefreshPending() || subscription) {
              const view = await api.notificationSettings(subscription?.endpoint);
              await refreshSubscription(view, api.savePush);
            }
          } catch { /* a subscription refresh must not keep the signed-in app from starting */ }
        }
      })
      .catch(async (error: unknown) => {
        if (mine !== turn) return;
        // No answer says nothing about the sign-in. A sign-in form here would read as having been
        // signed out, and would stay up after the server came back.
        if (error instanceof ApiError && (error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500)) {
          setUnreachable(true);
          timer = window.setTimeout(start, Math.min(15_000, 2_000 * 2 ** attempt++));
          return;
        }
        setUnreachable(false);
        void reconcileViewer(null, {
          signIn: t("notify.push.signIn"),
          something: t("notify.push.something"),
        });
        if (error instanceof ApiError && error.status === 401) {
          if (takeLostSession()) setSignedOut(true);
          const answer = await api.profiles().catch(() => null);
          if (answer?.profiles.length) setRememberedAccounts(answer);
          setSession(null);
        } else setSession(null);
      }); };
    startRef.current = start;
    start();
    return () => { turn += 1; window.clearTimeout(timer); };
  }, []);
  // Loading data only makes sense after signing in; before that it would just throw 401s.
  // Every settings answer is merged into the state rather than assigned over it: an ordinary
  // account is not told the instance keys, and the defaults above stand in for them.
  /** The stored browsing chrome, or the defaults. The library list comes first: a leftover
   *  browser-wide choice is handed to the libraries this account can see, once, and then
   *  forgotten -- which is what ends the leak on a shared browser. */
  const loadViews = async () => {
    const mine = librariesFor.current;
    const [visible] = await Promise.all([
      refreshLibraries(),
      startReads.current.run(api.views, (next) => {
        takeStoredViews(next);
        // An answer that came late finds the library already open with the defaults.
        appliedScope.current = "";
      }),
    ]);
    if (mine !== librariesFor.current) return;
    const legacy = legacyLibraryView();
    if (legacy && viewsKnown.current) {
      if (Object.keys(viewsRef.current.libraries).length) forgetLegacy();
      else if (visible?.length) {
        const libraries = Object.fromEntries(visible.map((library) => [library.id, legacy]));
        try {
          const next = await api.updateViews({ libraries });
          if (mine !== librariesFor.current) return;
          takeStoredViews(next);
          forgetLegacy();
        } catch { /* keep the keys and try again next visit */ }
      }
    }
    setViewsReady(true);
  };
  useEffect(() => {
    // A fresh sign-in re-arms the start page: signing out again must not remember the last
    // switch as if the person had navigated.
    settingsSaves.current.reset();
    setSettings(withoutAccountSettings);
    if (!ready) { navigated.current = false; return; }
    const loaded = child && !childCatalogue
      ? Promise.resolve(null)
      : refresh().catch((error: unknown) => { fail(error); return null; });
    const saves = settingsSaves.current;
    const seq = saves.next();
    const applySettings = (seq: number, next: Awaited<ReturnType<typeof api.settings>>) => {
      settingsArrived.current = true;
      // Remembered here as well as in the effect: an answer equal to the defaults changes
      // nothing the effect watches, and would otherwise never be kept. The rows are shown in
      // the same render that applies the size.
      setSettings((current: AppSettings) => { const merged = saves.saved(seq, current, next, {}); rememberLayout(merged); return merged; });
      setTilesKnown(true);
      setLocale(next.uiLanguage);
    };
    saves.request(seq, api.settings).then(async (next) => {
      if (!next || !saves.counts(seq)) return;
      applySettings(seq, next);
      // An install with no catalogue yet keeps its first run on the catalogue's onboarding.
      const nextCatalogs = await loaded;
      // A list that did not load says nothing about whether there is one.
      const hasCatalogs = nextCatalogs === null || nextCatalogs.length > 0;
      const resolvedBuild = await loadBuildInfo();
      if (!saves.counts(seq)) return;
      // The chosen page is opened once, and only while nobody has gone anywhere yet.
      if (!navigated.current && !selected && !playerOpen) {
        const resumedValue = legacyView(updateResume.view);
        const resumeView = isView(resumedValue) ? resumedValue : undefined;
        const canResume = resumeView
          && updateResume.account === session?.username
          && viewAllowed(resumeView, {
            role: session?.role,
            child,
            childCatalogue,
            restricted: resolvedBuild ? resolvedBuild.restricted === true : undefined,
            pocket,
            accountChild,
          });
        if (canResume) {
          startupViewTransition.current = true;
          startupPersonalRefresh.current = true;
          if (updateResume.view === "addons") openSettingsSection(addonsSectionFor(session?.role === "admin"));
          if (resumeView === "catalog") setView("catalog");
          else openView(resumeView);
        } else if (child) {
          if (viewRef.current !== "home") setView("home");
        } else {
          const target = resolveStartView(next.startView, { restricted: resolvedBuild?.restricted === true, navigated: navigated.current, hasCatalogs }) ?? "catalog";
          rememberStartView(target);
          if (target !== firstView.current) {
            startupViewTransition.current = true;
            startupPersonalRefresh.current = true;
            // `refresh()` above has already picked the first catalogue; resetCatalog would read the
            // first render's empty list and clear that pick.
            if (target === "catalog") setView("catalog");
            else openView(target);
          }
        }
        navigated.current = true;
      }
    }).catch((error: unknown) => {
      if (!saves.counts(seq)) return;
      setTilesKnown(true);
      fail(error);
      // The page on screen stays: a start page opened so late would take somebody away from it.
      navigated.current = true;
      if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return;
      startReads.current.again(async () => {
        const later = saves.next();
        return { later, next: await saves.request(later, api.settings) };
      }, ({ later, next }) => { if (next) applySettings(later, next); });
    });
    void startReads.current.run(api.languages, setLanguages);
    if (!child || childCatalogue) void startReads.current.run(api.sourceProfiles, setSourceProfiles, () => setSourceProfiles([]));
    else setSourceProfiles([]);
    void loadViews();
    return () => {
      saves.reset();
      startReads.current.reset();
      viewsKnown.current = false;
      earlyCatalog.current = {};
      window.clearTimeout(viewsTimer.current);
      pendingViews.current = {};
      // A failed answer keeps the list on the page, which must never be another account's.
      librariesFor.current += 1;
      setLibraries([]);
      setLibrariesMissed(0);
    };
  }, [ready, session?.username]);
  useEffect(() => {
    if (!ready || !librariesMissed) return;
    const timer = window.setTimeout(() => void refreshLibraries(), Math.min(60_000, 2_000 * 2 ** (librariesMissed - 1)));
    return () => clearTimeout(timer);
  }, [ready, librariesMissed]);
  /** After an admin changed the rules: the sort options list them, and a deleted default came
   *  back as Balanced in the settings. */
  const reloadSourceRules = () => {
    if (!child || childCatalogue) api.sourceProfiles().then(setSourceProfiles).catch(() => undefined);
    reloadSettings();
  };
  /** After an administrator edited an account, possibly their own: the personal settings carry
   *  fields (the away-from-home limit) that account editor writes too. */
  const reloadSettings = () => {
    const saves = settingsSaves.current;
    const seq = saves.next();
    void saves.request(seq, api.settings).then((next) => {
      if (next) setSettings((current) => saves.saved(seq, current, next, {}));
    }).catch(() => undefined);
  };
  // Which addons are worth searching changes as they are switched on and off.
  useEffect(() => {
    if (!catalogsKnown || (child && !childCatalogue)) return;
    api.searchable().then(setSearchable).catch(() => undefined);
  }, [addons, catalogsKnown]);
  // Only a file probe knows the exact languages, so we run one for the chosen stream.
  useEffect(() => {
    setInspection(null);
    if (!selectedStream?.playable || selectedStream.kind === "online") return;
    let stale = false;
    api.inspect(selectedStream).then((value) => { if (!stale) setInspection(value); }).catch(() => undefined);
    return () => { stale = true; };
  }, [selectedStream]);
  /** A start page chosen or restored now is the one the next visit draws first. */
  const rememberChosenStartView = (view: AppSettings["startView"] | undefined) => {
    if (view) rememberStartView(restricted && view === "home" ? "catalog" : view);
  };
  const persistSettings = async (patch: SettingsPatch) => {
    const { realDebridToken: _token, tmdbApiKey: _apiKey, mdblistApiKey: _mdblistKey, ...rest } = patch;
    // A cleared key is stored as its absence, so neither the optimistic state nor the answer
    // may carry it on from before.
    const optimistic = { ...rest } as Partial<AppSettings>;
    for (const key of CLEARABLE_SETTINGS) if (rest[key] === null) delete optimistic[key];
    // The range form reports its refusal beside the field, so it waits for the server answer.
    if (patch.homeNetworks !== undefined) delete optimistic.homeNetworks;
    const saves = settingsSaves.current;
    const seq = saves.next();
    setSettings((current: AppSettings) => saves.begin(seq, current, rest, optimistic));
    try {
      const saved = await saves.request(seq, () => api.updateSettings(patch));
      if (!saved || !saves.counts(seq)) return;
      setSettings((current: AppSettings) => saves.saved(seq, current, saved, rest));
      return saved;
    } catch (e) {
      if (!saves.counts(seq)) return;
      setSettings((current: AppSettings) => saves.failed(seq, current));
      throw e;
    }
  };
  const saveSettings = async (patch: SettingsPatch) => {
    try {
      const saved = await persistSettings(patch);
      if (saved) { rememberChosenStartView(saved.startView); notify(t("settings.saved")); }
    } catch (e) {
      // The page switched its language with the choice, before the server had its say.
      if (patch.uiLanguage !== undefined) setLocale(settings.uiLanguage);
      // The field a key was typed into reports the failure itself, and keeps the key.
      if (TYPED_KEYS.some((key) => patch[key] !== undefined)) throw e;
      fail(e);
      if (patch.homeNetworks !== undefined) throw e;
    }
  };
  // A child picks by the picture, not by the copy: their catalogue is always the wide grid that
  // opens the full detail, with no switch to find. (A child without the catalogue never sees it.)
  const catalogOpensDetail = child || settings.catalogOpen === "detail";
  const toggleCatalogOpen = () => {
    // An open title would keep the panel on screen and the switch would seem to do nothing.
    if (!catalogOpensDetail && selected) closeMeta();
    void persistSettings({ catalogOpen: catalogOpensDetail ? "panel" : "detail" }).catch(fail);
  };
  // The filter row spans both panels and splits where they do: the catalogue button ends with the
  // results, the rest of the row stands over the sources. Its start depends on the tabs, whose
  // width follows the language, so the split is measured rather than written down.
  useLayoutEffect(() => {
    if (view !== "catalog" || catalogOpensDetail) return;
    const root = gridRef.current?.closest(".catalog-view") as HTMLElement | null;
    const panel = root?.querySelector<HTMLElement>(".catalog-layout>.result-panel");
    const bar = root?.querySelector<HTMLElement>(".filter-slot>.filterbar");
    if (!root || !panel || !bar) return;
    const measure = () => {
      const trigger = bar.querySelector<HTMLElement>(":scope>.catalog-trigger");
      if (!trigger || !trigger.offsetWidth) { root.style.removeProperty("--catalog-trigger-w"); return; }
      const box = trigger.getBoundingClientRect();
      // Rects come zoomed by the interface scale, CSS lengths do not.
      const scale = box.width / trigger.offsetWidth || 1;
      root.style.setProperty("--catalog-trigger-w", `${Math.max(0, (panel.getBoundingClientRect().right - box.left) / scale)}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel); observer.observe(bar);
    const tabs = bar.querySelector(":scope>.catalog-type-switch");
    if (tabs) observer.observe(tabs);
    return () => { observer.disconnect(); root.style.removeProperty("--catalog-trigger-w"); };
  }, [view, catalogOpensDetail, catalogCompact, currentCatalog, submittedQuery, catalogueDetail === null]);
  const toggleShape = async (key: "catalogTileShape" | "libraryTileShape" | "favoritesTileShape" | "resumeTileShape" | "followingTileShape" | "listsTileShape" | "homeTileShape" | "searchTileShape") => {
    try { await persistSettings({ [key]: settings[key] === "wide" ? "poster" : "wide" }); }
    catch (e) { fail(e); }
  };
  const rememberSourceProfile = async (downloadSourceProfile: string | null) => { await persistSettings({ downloadSourceProfile }); };
  const rememberFollowSourceProfile = async (followSourceProfile: string | null) => { await persistSettings({ followSourceProfile }); };
  // An empty path with more than one library configured is the library list; a
  // single-library install still opens straight into the tree.
  const libraryList = browsePath === "" && libraries.length > 1;
  // The favourites lie in no library of their own; there every item decides for itself.
  const mayHere = (right: LibraryRight) => currentLibrary ? libraryRights.inLibrary(right, currentLibrary) : libraryRights.anywhere(right);
  // An account that sees one library of several starts in the list of libraries too.
  const listsLibraries = Boolean(browse?.items.some((item) => item.kind === "library"));
  const mayChangeHere = !listsLibraries && (mayHere("manageFiles") || mayHere("editMetadata"));
  const mayManagePicked = !libraryReadOnly && (selectedPaths.size
    ? libraryRights.atAll("manageFiles", selectedPaths) && ![...selectedPaths].some((path) => libraryOfPath(libraries, path)?.readOnly)
    : mayHere("manageFiles"));
  const mayEditPicked = selectedPaths.size ? libraryRights.atAll("editMetadata", selectedPaths) : mayHere("editMetadata");
  const mayAddFolder = mayChangeHere && mayHere("manageFiles") && !browsePath.startsWith(":") && !libraryReadOnly;
  useEffect(() => {
    if (!ready) return;
    if (startupPersonalRefresh.current) {
      startupPersonalRefresh.current = false;
      return;
    }
    if (!child || childCatalogue) {
      api.watchlist().then(setWatchlist).catch(() => undefined);
      void loadFollows();
    }
  }, [ready, view]);
  // The player's star writes the library favourite, which the view does not read: closing the
  // player re-reads the list, so a star removed there disappears from its card.
  const playerWasOpen = useRef(false);
  useEffect(() => {
    if (playerOpen) { playerWasOpen.current = true; return; }
    if (!playerWasOpen.current) return;
    playerWasOpen.current = false;
    if (view === "favorites") void favoritesList.refresh();
    if (view === "resume") void resumeList.refresh();
  }, [playerOpen]);
  const selectedIdRef = useRef<string | null>(null);
  const selectedStreamRef = useRef<Stream | null>(null);
  selectedStreamRef.current = selectedStream;
  selectedIdRef.current = selected?.id ?? null;
  // A detail that is followed before its metadata came, or that never reads any, knows neither
  // the episodes to choose a start from nor the poster the follow keeps.
  useEffect(() => {
    if (!followStart || (followStart.poster && (followStart.type === "movie" || followStart.videos?.length))) return;
    let live = true;
    const { type, id } = followStart;
    api.meta(type, id, settings.uiLanguage)
      .then((meta) => {
        if (!live || !meta) return;
        setFollowStart((current) => current?.id !== id ? current : {
          ...current,
          ...(!current.videos?.length && meta.videos?.length ? { videos: meta.videos } : {}),
          ...(!current.poster && meta.poster ? { poster: meta.poster } : {}),
        });
      })
      .catch(() => undefined);
    return () => { live = false; };
  }, [followStart?.type, followStart?.id]);
  useEffect(() => {
    if (!browse) return;
    // Every listed entry carries its own favourite flag; collecting them is enough.
    setLibraryFavorites((current) => {
      const next = new Set(current);
      for (const item of browse.items) {
        if ((item.kind === "folder" || item.kind === "file") && item.favorite) next.add(item.path);
        else next.delete(item.path);
      }
      return [...next];
    });
  }, [browse]);
  const listingAfterPlayer = useRef(false);
  useEffect(() => {
    if (!ready) return;
    if (playerOpen) listingAfterPlayer.current = true;
    // After the player closes the last position is still on its way, so we wait a moment.
    // Both the catalogue and the library need the list; the folder listing is read again only
    // after a playback, because entering the library reads it anyway.
    // The first read is not held back: a view changed within the wait would push it out again,
    // and a detail opened meanwhile would learn of its saved position only after it had drawn.
    const first = !resumeRead.current;
    const timer = setTimeout(() => {
      resumeRead.current = true;
      api.progressList().then((entries) => {
        setResume(entries);
        if (!playerOpen) setLocalProgressRevision((value) => value + 1);
      }).catch(() => undefined).finally(() => setResumeKnown(true));
      if (!playerOpen && listingAfterPlayer.current) {
        listingAfterPlayer.current = false;
        if (view === "library") void refreshBrowse(browse?.items.length ?? 60);
      }
    }, playerOpen || first ? 0 : 900);
    return () => clearTimeout(timer);
  }, [ready, view, playerOpen]);
  const libraryShape = useRef(settings.libraryTileShape);
  libraryShape.current = settings.libraryTileShape;
  // While the user is somewhere other than the library, idle time goes into the root listing
  // and the pictures it will draw, so the first visit finds them warm. Best-effort: the
  // ordinary request on entry stays the authoritative one, and a cancelled pass starts nothing.
  useEffect(() => {
    if (!ready) { libraryPrewarmStarted.current = false; return; }
    if (!viewsReady || view === "library" || !libraries.length || libraryPrewarmStarted.current) return;
    const controller = new AbortController();
    let started = false;
    const cancelIdle = scheduleIdle(() => {
      started = true;
      libraryPrewarmStarted.current = true;
      void api.browse({ path: "", limit: 20, prewarm: true })
        .then((page) => { if (!controller.signal.aborted) primeBrowse(page); return page; })
        .then((page) => preloadLibraryPosters(page.items, { signal: controller.signal, shape: libraryShape.current }))
        .catch(() => undefined);
    });
    return () => { controller.abort(); cancelIdle(); if (!started) libraryPrewarmStarted.current = false; };
  }, [ready, viewsReady, view, libraries.length]);

  /** Each scope opens on what it was left in. Walking deeper inside one is the same scope:
   *  the tools keep what they show, and nothing is re-applied or written. */
  const scopeKey = JSON.stringify(scopeOf(browsePath, libraryIds));
  const appliedScope = useRef("");
  useEffect(() => {
    if (!viewsReady || appliedScope.current === scopeKey) return;
    appliedScope.current = scopeKey;
    const prefs = prefsFor(views, scopeOf(browsePath, libraryIds));
    setBrowseSort(prefs.sort);
    setBrowseDesc(prefs.order === "desc");
    setBrowseGroupSeries(prefs.groupSeries);
    setBrowseView(prefs.view);
    setBrowseApplied(true);
  }, [viewsReady, scopeKey, views]);
  useEffect(() => { setSelectionMode(false); setPickedPaths(new Set()); }, [browsePath]);
  // Polling only means something while a scan is on; otherwise one look on entry is enough.
  const scanning = libraryScan?.status === "running" || libraryScan?.status === "paused";
  useEffect(() => {
    // The scan state is administrator-only: asking for it as anybody else is a refusal on
    // every visit to the Library.
    if (!ready || view !== "library" || session?.role !== "admin") return;
    let cancelled = false;
    // A repeat in a hidden tab is skipped, like the downloads poll; the first read never is.
    const tick = async (repeat = false) => {
      if (repeat && document.hidden) return;
      try {
        const state = await api.libraryScan();
        if (cancelled) return;
        const previous = scanStatus.current;
        if (previous === "running" && state.status === "idle") return;
        scanStatus.current = state.status;
        applyScanState(state);
      } catch { /* scan status is optional chrome */ }
    };
    void tick();
    if (!scanning) return () => { cancelled = true; };
    const timer = window.setInterval(() => void tick(true), 2000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [ready, view, scanning, session?.role]);
  const [opsLeft, setOpsLeft] = useState(0);
  useEffect(() => {
    const left = () => setOpsLeft((count) => count + 1);
    window.addEventListener(OPS_LEFT_EVENT, left);
    return () => window.removeEventListener(OPS_LEFT_EVENT, left);
  }, []);
  const operationsActive = libraryOps.some((job) => job.status === "running" || job.status === "paused");
  useEffect(() => {
    // An account that may change nothing has no jobs of its own and is shown no others.
    const shown = view === "library";
    // Elsewhere only the jobs queued here are waited for, so that their end is told wherever the user is.
    if (!ready || !shown && !pendingOps().length || !changesLibraries) return;
    let cancelled = false;
    const tick = async (repeat = false) => {
      if (repeat && document.hidden || !shown && !pendingOps().length) return;
      try {
        const jobs = await api.libraryOps();
        if (cancelled) return;
        const completed: Array<{ job: LibraryOpsState; reveal: boolean }> = [];
        const pending = pendingOps();
        for (const job of jobs.jobs) {
          // An open dialog tells the end of its own jobs; seen here first, the end would be lost to both.
          if (watchedOps.has(job.id)) continue;
          const previous = opsStatus.current.get(job.id);
          const terminal = job.status === "completed" || job.status === "failed" || job.status === "cancelled";
          if (terminal && (previous ? previous === "running" || previous === "paused" : pending.includes(job.id))) completed.push({ job, reveal: previous !== undefined });
          opsStatus.current.set(job.id, job.status);
        }
        setLibraryOps((previous) => sameJson(previous, jobs.jobs) ? previous : jobs.jobs);
        // A failure is told last, or the good news of another job would take it off the screen.
        const bad = ({ job }: { job: LibraryOpsState }) =>
          job.failed || job.error ? 3 : job.results.some((result) => result.sourceLeft) ? 2 : job.status === "cancelled" ? 1 : 0;
        for (const { job, reveal } of completed.sort((a, b) => bad(a) - bad(b))) await finishLibraryOp(job, shown && reveal && completed.length === 1, shown);
      } catch { /* operation status is optional chrome */ }
    };
    void tick();
    // A job this tab did not queue still has to appear, so the idle wait is short enough to
    // notice one -- and slow enough not to ask the server every second for nothing.
    const timer = window.setInterval(() => void tick(true), operationsActive ? 1000 : 5000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [ready, view, changesLibraries, operationsActive, browsePath, opsLeft]);
  useEffect(() => { if (ready && view === "library") void loadSuggestionCount(); }, [ready, view, editsTitles, scanEpoch]);
  // Confirming the last title takes the button away with it, and a filter nobody can switch
  // off would leave the listing empty for good.
  useEffect(() => { if (!suggestionCount) setOnlyUnconfirmed(false); }, [suggestionCount]);
  // The To confirm shelf opens the same suggestions dialog the library page does; once it
  // closes, Home re-reads the row so a confirmed or dismissed proposal leaves the shelf.
  const suggestionsWereOpen = useRef(false);
  useEffect(() => {
    if (suggestionsWereOpen.current && !suggestionsOpen && viewRef.current === "home") home.refresh(["confirm"]);
    suggestionsWereOpen.current = suggestionsOpen;
  }, [suggestionsOpen]);
  // Page-scroll paging, the same as in the catalogue. The button stays as a fallback.
  useEffect(() => {
    if (view !== "library" || !browse) return;
    const element = browseScrollRef.current;
    if (!element) return;
    const nactenych = browse.items.length;
    if (nactenych >= browse.total) return;
    const onScroll = () => {
      // A page that failed waits for the button, or a server that is down would be asked without end.
      if (browseBusy || browseFailed || restoringScroll.current) return;
      if (element.scrollTop + element.clientHeight >= element.scrollHeight - 500) void loadBrowse(browsePath, nactenych);
    };
    element.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => element.removeEventListener("scroll", onScroll);
  }, [view, browse, browseBusy, browseFailed, browsePath]);

  // The wanted entry need not be on the first page, so pages load until it turns up.
  // Scroll and the hide timer run once per jump; a later artwork refresh must not repeat them.
  useEffect(() => {
    if (!browseFocus) {
      focusScrolled.current = null;
      window.clearTimeout(focusTimer.current);
      return;
    }
    if (view !== "library" || !browse || browse.path !== browsePath) return;
    if (!browse.items.some((item) => item.path === browseFocus)) {
      // After a page that failed the search waits for Try again, still knowing what it is after.
      if (browseBusy || browseFailed) return;
      if (browse.items.length < browse.total) void loadBrowse(browsePath, browse.items.length);
      else setBrowseFocus(null);
      return;
    }
    if (focusScrolled.current === browseFocus) return;
    document.querySelector(`[data-path="${CSS.escape(browseFocus)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    focusScrolled.current = browseFocus;
    window.clearTimeout(focusTimer.current);
    focusTimer.current = window.setTimeout(() => setBrowseFocus(null), 5000);
  }, [view, browse, browseBusy, browseFailed, browseFocus]);

  /** Jumping from the download queue: opens the folder the file sits in and finds it there.
   * The filters have to be cleared, or the wanted file would stay filtered out of the listing. */
  /** Shows a library copy where the viewer would look for it: a file inside a title's own folder
   *  is that folder in its parent listing, since the folder itself opens as the title's detail. A
   *  file straight in a library root is the file. */
  const revealLibraryCopy = (file: string) => {
    const parts = file.split("/");
    revealInLibrary(parts.length > 2 ? parts.slice(0, -1).join("/") : file);
  };
  const openTileTrailer = (trailer: Trailer) => { setMenuFor(null); setTrailerOpen(trailer); };

  const revealInLibrary = (target: string) => {
    navigated.current = true;
    setMenuFor(null); setFromFavorites(false); setBrowseQuery("");
    pendingLocalFocus.current = null;
    pendingSeriesFocus.current = null;
    setLocalDetail(null);
    setOpenSeries(null);
    // The library mounts again: a media-server item opened earlier would open over this folder.
    setRemoteTarget(null);
    const folder = parentFolder(target);
    if (folder !== browsePath) folderScroll.leave();
    setBrowsePath(folder);
    focusScrolled.current = null;
    setBrowseFocus(target);
    // The view is switched in this same tick, so the scroller of the new listing need not exist
    // yet; the stored offset is what the restore reads.
    scrollByView.current.library = 0;
    const scroller = browseScrollRef.current;
    if (scroller) scroller.scrollTop = 0;
    setView("library");
  };

  /** The live row for a path, so a detail keeps the favorite and position the listing has, not
   *  the snapshot it was opened on. */
  const browseItemAt = (path: string): TreeItem | null =>
    (browse?.items.find((entry) => (entry.kind === "folder" || entry.kind === "file") && entry.path === path) as TreeItem | undefined) ?? null;
  /** The latest file or folder an address asked for; opening another one by hand voids it. */
  const addressRow = useRef(0);
  /** The library's own detail: a file, or a folder that stands for exactly one movie. The scroll
   *  position is kept so Back lands on the tile the viewer came from. */
  const openLocalDetail = (item: TreeItem) => {
    addressRow.current += 1;
    setMenuFor(null);
    const pane = browseScrollRef.current;
    const page = pane?.closest<HTMLElement>(".library-page");
    localDetailScroller.current = page?.classList.contains("library-remote-roots") ? page : pane;
    localDetailScroll.current = localDetailScroller.current?.scrollTop ?? 0;
    pendingLocalFocus.current = null;
    holdHeaderOpen();
    setLibraryCompact(false);
    setLocalDetail({ item });
  };
  const closeLocalDetail = () => {
    if (localDetail) {
      pendingLocalFocus.current = localDetail.item.path;
      scrollByView.current.library = localDetailScroll.current;
    }
    setLocalDetail(null);
  };
  const openSeriesGroup = (item: BrowseSeries) => {
    setMenuFor(null);
    setOpenSeries({ id: item.seriesId, name: item.name, path: browsePath, tilePath: item.path });
  };
  const closeOpenSeries = (restoreFocus = false) => {
    if (!openSeries) return;
    pendingLocalFocus.current = null;
    // The tile's own path: a server with several libraries prefixes it with the library.
    if (restoreFocus) pendingSeriesFocus.current = openSeries.tilePath;
    else pendingSeriesFocus.current = null;
    setLocalDetail(null);
    setOpenSeries(null);
  };
  /** The breadcrumb Back: it closes an open detail first, then climbs one folder, then leaves. */
  const libraryBack = () => {
    setMenuFor(null);
    if (localDetail) { closeLocalDetail(); return; }
    if (openSeries) { closeOpenSeries(true); return; }
    setBrowseQuery("");
    pendingSeriesFocus.current = null;
    if (browsePath.startsWith(":")) setFromFavorites(false);
    setBrowsePath(browsePath.startsWith(":") ? "" : parentFolder(browsePath) || (fromFavorites ? ":favorites" : ""));
  };
  /** How many times the device's Back presses `libraryBack`: up to the library's first page, or to
   *  the folder a search result opened, where it goes back to the results. */
  const libraryLevels = (localDetail ? 1 : 0) + (openSeries ? 1 : 0) + (searchReturn?.folder === undefined
    ? folderLevels(browsePath, fromFavorites) : foldersBelow(browsePath, searchReturn.folder) ?? folderLevels(browsePath, fromFavorites));
  /** A crumb that names an ancestor: the detail closes even when the crumb repeats the current
   *  folder, so clicking it always lands on the listing. */
  const goLocalFolder = (path: string) => {
    setMenuFor(null);
    if (localDetail && path === browsePath) { closeLocalDetail(); return; }
    pendingLocalFocus.current = null;
    pendingSeriesFocus.current = null;
    setBrowseQuery("");
    setLocalDetail(null);
    setOpenSeries(null);
    setBrowsePath(path);
  };
  // Back puts the listing back where it was and returns focus to the tile that was opened.
  useEffect(() => {
    if (localDetail) {
      if (browseScrollRef.current) browseScrollRef.current.scrollTop = 0;
      return;
    }
    const wanted = pendingLocalFocus.current;
    if (!wanted || view !== "library" || remoteOpen) return;
    if (localDetailScroller.current?.classList.contains("library-page") && !remoteRootsPresent) return;
    pendingLocalFocus.current = null;
    const frame = window.requestAnimationFrame(() => {
      const scroller = localDetailScroller.current?.classList.contains("library-page")
        ? browseScrollRef.current?.closest<HTMLElement>(".library-page") : browseScrollRef.current;
      if (scroller) scroller.scrollTop = localDetailScroll.current;
      document.querySelector<HTMLButtonElement>(`[data-path="${CSS.escape(wanted)}"] .library-open`)?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [localDetail, view, remoteOpen, remoteRootsPresent]);
  useEffect(() => {
    const wanted = pendingSeriesFocus.current;
    if (!wanted || view !== "library" || localDetail || openSeries || !browse || browse.path !== browsePath || browse.series !== undefined) return;
    // The listing reloads from its first page; the tile may sit further down, so pages load until
    // it turns up or the listing ends, as a jump to one title does.
    if (!browse.items.some((item) => item.path === wanted)) {
      if (browseBusy || browseFailed) return;
      if (browse.items.length < browse.total) void loadBrowse(browsePath, browse.items.length);
      else pendingSeriesFocus.current = null;
      return;
    }
    pendingSeriesFocus.current = null;
    const frame = window.requestAnimationFrame(() => {
      const tile = document.querySelector<HTMLButtonElement>(`[data-path="${CSS.escape(wanted)}"] .library-open`);
      tile?.focus({ preventScroll: true });
      tile?.scrollIntoView({ block: "center" });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [browse, browseBusy, browseFailed, view, localDetail, openSeries, browsePath]);
  // A remote library or another view owns the page: the local detail must not linger behind it.
  useEffect(() => {
    if (!remoteOpen) return;
    pendingLocalFocus.current = null;
    pendingSeriesFocus.current = null;
    setLocalDetail(null);
    setOpenSeries(null);
  }, [remoteOpen]);
  useEffect(() => {
    if (view === "library") return;
    pendingLocalFocus.current = null;
    pendingSeriesFocus.current = null;
    setLocalDetail(null);
    setOpenSeries(null);
  }, [view]);
  useEffect(() => {
    if (!openSeries) return;
    if (view === "library" && browsePath === openSeries.path && browseGroupSeries) return;
    pendingSeriesFocus.current = null;
    setOpenSeries(null);
  }, [browseGroupSeries, browsePath, openSeries, view]);
  useEffect(() => {
    const path = localSeries?.path;
    if (!path) {
      if (localFolderView) setLocalFolderView(null);
      return;
    }
    if (view !== "library" || remoteOpen || (browsePath !== path && !browsePath.startsWith(`${path}/`))) {
      setLocalFolderView(null);
      setLocalSeries(null);
    }
  }, [browsePath, view, remoteOpen, localSeries?.path, localFolderView]);
  // The sidebar's Library entry returns to the root, and the root has to sit at the top once its
  // remote and local blocks have reflowed: reinserting the remote block under the scroll anchor
  // used to leave the page partway down. Applied once, after the root DOM is there, so a normal
  // scroll is never pinned and Back keeps its own restore.
  useEffect(() => {
    if (!pendingRootReset.current) return;
    if (localDetail || remoteOpen || view !== "library" || browsePath || !browse || browse.path !== "" || browseBusy) return;
    const frame = window.requestAnimationFrame(() => {
      const page = libraryPageRef.current;
      if (!page) return;
      page.scrollTop = 0;
      if (browseScrollRef.current) browseScrollRef.current.scrollTop = 0;
      window.scrollTo(0, 0);
      pendingRootReset.current = false;
    });
    return () => window.cancelAnimationFrame(frame);
  }, [localDetail, remoteOpen, view, browsePath, remoteRootsPresent, browse?.path, browseBusy]);
  /** The listing's live row for the open detail, so its favorite and position never go stale. */
  const liveLocalItem = localDetail ? browseItemAt(localDetail.item.path) : null;
  // An open group and its folder share one path, so only the answer for exactly this group (or,
  // with none open, an answer for no group) may be drawn; anything else is still on its way.
  const listedBrowse = (openSeries ? browse?.series === openSeries.id : browse?.series === undefined) ? browse : null;
  const firstSeriesItem = openSeries ? listedBrowse?.items[0] : undefined;
  const firstSeriesDetailItem = firstSeriesItem?.kind === "file" || firstSeriesItem?.kind === "folder"
    ? firstSeriesItem : null;
  const localFolderActive = localFolderView !== null && (browsePath === localFolderView || browsePath.startsWith(`${localFolderView}/`));
  const openLocalSeries = !localDetail && localSeries?.path === browsePath && localFolderView !== localSeries.path ? localSeries : null;
  const localWatched = useWatchedTitle("series", openLocalSeries ? `local:${openLocalSeries.path}` : undefined, Boolean(openLocalSeries));
  const localTitleStatus = useTitleStatus("series", !openLocalSeries ? undefined
    : inDevice(openLocalSeries.path) && openLocalSeries.titleId ? openLocalSeries.titleId : `local:${serverPath(openLocalSeries.path)}`, Boolean(openLocalSeries));
  const localWatchedRevision = useRef(localProgressRevision);
  useEffect(() => {
    if (localWatchedRevision.current === localProgressRevision) return;
    localWatchedRevision.current = localProgressRevision;
    localWatched.reload();
    localTitleStatus.reload();
  }, [localProgressRevision, localWatched.reload, localTitleStatus.reload]);
  const deviceTile = device.shelf && !browsePath && !openSeries && !browseQuery && !onlyUnconfirmed && !libraryStatus && !selectionMode
    ? <LibraryTile name={t("downloads.section.pocket")} meta={[t("library.fileCount", { count: device.shelf.fileCount }), bytes(device.shelf.size)].join(" · ")}
        posters={device.shelf.posters} fallback={<HardDrive/>} count={device.shelf.fileCount} path={DEVICE_ROOT}
        action={<><FolderOpen/> {t("library.openFolder")} <ChevronRight/></>}
        onOpen={() => openDeviceLibrary()}/>
    : null;
  const canGroupSeries = !libraryList && !onDevice && !localDetail && !openLocalSeries && !openSeries && !browsePath.startsWith(":")
    && (currentLibrary?.type === "movie" || currentLibrary?.type === "mixed");
  const liveLocalSeries = openLocalSeries ? browseItemAt(openLocalSeries.path) : null;
  const localSeriesWithin = localSeries && (browsePath === localSeries.path || browsePath.startsWith(`${localSeries.path}/`))
    ? localSeries.path
    : "";
  const localSeriesState = useLocalSeries(localSeriesWithin, localProgressRevision + localSeriesRefresh);
  const seriesEpisode = chosenLocalEpisode(localSeriesState.episodes, localSeriesEpisode, localSeriesState.resume);
  libraryPlace.current = {
    browsePath, fromFavorites, detail: localDetail?.item ?? null, series: openLocalSeries, show: localSeries,
    group: openSeries?.id ?? null, closeGroup: closeOpenSeries,
    episode: openLocalSeries ? seriesEpisode ?? null : null, episodes: localSeriesState.episodes,
    closeDetail: closeLocalDetail, openDetail: openLocalDetail,
  };
  // The detail was drawn anew under the closed dialog, and the button that opened it with it.
  useEffect(() => {
    const wanted = refocusIdentify.current;
    if (wanted === null) return;
    if ((localDetail?.item.path ?? openLocalSeries?.path) !== wanted) { refocusIdentify.current = null; return; }
    const frame = window.requestAnimationFrame(() => {
      const busy = document.activeElement && document.activeElement !== document.body;
      const button = document.querySelector<HTMLElement>('.library-local-detail [data-action="identify"]');
      // A show has no button until its episodes are read.
      if (!busy && !button) return;
      refocusIdentify.current = null;
      if (!busy) button!.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [localDetailEdition, localDetail?.item.path, openLocalSeries?.path, localSeriesState.loading]);
  const localWatchedEpisodes = useMemo(() => {
    const seen = new Set<string>();
    return localSeriesState.episodes.flatMap((file) => {
      if (typeof file.season !== "number" || typeof file.episode !== "number") return [];
      const key = `${file.season}:${file.episode}`;
      if (seen.has(key)) return [];
      seen.add(key);
      return [{ season: file.season, episode: file.episode }];
    });
  }, [localSeriesState.episodes]);
  /** A library file carries no watched flag of its own, and the store keeps resume positions only:
   *  a finished film is already dropped by the server. So "seen" for a file is that there is nothing
   *  left to resume, and marking one seen drops the position it kept. */
  const markLocalWatched = async (itemPath: string, options: { seen?: boolean } = {}): Promise<boolean> => {
    try {
      await api.forgetProgress(`file:${itemPath}`, options.seen ? { seen: true } : undefined);
      await loadBrowse(browsePath);
      setResume(await api.progressList());
      return true;
    } catch (error) { fail(error); return false; }
  };
  const markLocalSeriesWatch = async (request: Parameters<typeof localWatched.mark>[0]): Promise<boolean> => {
    const marked = await localWatched.mark({ ...request, episodes: localWatchedEpisodes });
    // Guarded by location: a mark that lands after the viewer moved on never reloads the new folder.
    if (marked) {
      localTitleStatus.reload();
      await refreshBrowse(browse?.items.length ?? 60);
    }
    return marked;
  };
  const localEpisodeWatchState = seriesEpisode
    && localWatched.answer?.enabled
    && localWatched.answer.type === "series"
    && typeof seriesEpisode.season === "number"
    && typeof seriesEpisode.episode === "number"
    ? {
      watched: episodeWatched(localWatched.answer, seriesEpisode.season, seriesEpisode.episode),
      onToggle: async () => {
        const next = !episodeWatched(localWatched.answer, seriesEpisode.season ?? undefined, seriesEpisode.episode ?? undefined);
        const marked = await markLocalSeriesWatch({
          scope: "episode",
          season: seriesEpisode.season!,
          episode: seriesEpisode.episode!,
          watched: next,
        });
        if (marked && next && (seriesEpisode.progress?.position ?? 0) > 0) await markLocalWatched(seriesEpisode.path, { seen: true });
      },
    }
    : undefined;

  const [previousFile, setPreviousFile] = useState<{ path: string; title: string } | null>(null);
  const [nextFile, setNextFile] = useState<{ path: string; title: string } | null>(null);
  const [nextBusy, setNextBusy] = useState(false);
  const nextBusyRef = useRef(false);
  const endShuffle = () => {
    const id = shuffleStateRef.current?.id;
    shuffleStateRef.current = null;
    setShuffleState(null);
    if (id) void api.deleteShuffle(id).catch(() => undefined);
  };
  const playShuffleItem = async (
    item: { path?: string; title: string; season?: number },
    state: { id: string; upcoming?: { title: string }; hasPrevious: boolean; previousTitle?: string },
  ) => {
    if (!item.path) return false;
    shuffleStateRef.current = state;
    setShuffleState(state);
    const played = await playLocal(item.title, item.path, undefined, item.season !== undefined, undefined, true, undefined, undefined, true);
    // Another run may have started while this file was being asked for.
    if (!played && shuffleStateRef.current?.id === state.id) endShuffle();
    return played;
  };
  const startingRandom = useRef<{ path: string } | null>(null);
  const startRandom = async (path: string) => {
    setMenuFor(null);
    // A second press would only cancel the first; one in another folder takes its place.
    if (startingRandom.current?.path === path) return;
    const mine = startingRandom.current = { path };
    endShuffle();
    try {
      const answer = await api.startShuffle({ path });
      if (startingRandom.current !== mine) { void api.deleteShuffle(answer.id).catch(() => undefined); return; }
      await playShuffleItem(answer.item, {
        id: answer.id,
        ...(answer.upcoming ? { upcoming: answer.upcoming } : {}),
        hasPrevious: false,
      });
    } catch (error) {
      if (startingRandom.current !== mine) return;
      if (error instanceof ApiError && error.status === 404) notify(t("library.playRandomEmpty"));
      else fail(error);
    } finally { if (startingRandom.current === mine) startingRandom.current = null; }
  };
  const nextRandom = async () => {
    const current = shuffleStateRef.current;
    if (!current || nextBusyRef.current) return false;
    nextBusyRef.current = true; setNextBusy(true);
    try {
      const answer = await api.nextShuffle(current.id);
      if (!answer.item) {
        const exhausted = { ...current, upcoming: undefined };
        shuffleStateRef.current = exhausted;
        setShuffleState(exhausted);
        return false;
      }
      return await playShuffleItem(answer.item, {
        id: current.id,
        ...(answer.upcoming ? { upcoming: answer.upcoming } : {}),
        hasPrevious: answer.hasPrevious,
        ...(localTitle ? { previousTitle: localTitle } : {}),
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) endShuffle();
      else fail(error);
      return false;
    } finally {
      nextBusyRef.current = false; setNextBusy(false);
    }
  };
  const previousRandom = async () => {
    const current = shuffleStateRef.current;
    if (!current || nextBusyRef.current) return false;
    nextBusyRef.current = true; setNextBusy(true);
    try {
      const answer = await api.previousShuffle(current.id);
      if (!answer.item) {
        const started = { ...current, hasPrevious: false };
        shuffleStateRef.current = started;
        setShuffleState(started);
        return false;
      }
      return await playShuffleItem(answer.item, {
        id: current.id,
        ...(answer.upcoming ? { upcoming: answer.upcoming } : {}),
        hasPrevious: answer.hasPrevious,
      });
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) endShuffle();
      else fail(error);
      return false;
    } finally {
      nextBusyRef.current = false; setNextBusy(false);
    }
  };
  useEffect(() => {
    setNextFile(null); setPreviousFile(null);
    if (!playerOpen || !localStream || shuffleState) return;
    let stale = false;
    void api.previousLibraryFile(localStream.sourceId).then((file) => { if (!stale) setPreviousFile(file); }).catch(() => undefined);
    void api.nextLibraryFile(localStream.sourceId).then((file) => { if (!stale) setNextFile(file); }).catch(() => undefined);
    return () => { stale = true; };
  }, [playerOpen, localStream, shuffleState]);
  const playAdjacent = async (file: { path: string; title: string }) => {
    if (!file || nextBusyRef.current) return false;
    nextBusyRef.current = true; setNextBusy(true);
    try { return await playLocal(file.title, file.path, localPoster, localEpisode); }
    finally { nextBusyRef.current = false; setNextBusy(false); }
  };
  /** Addon subtitles of the catalogue title the file on screen is bound to. */
  const [fileSubtitles, setFileSubtitles] = useState<Subtitle[]>([]);
  const fileSubtitleKey = localStream && playingCatalogue ? `${localStream.sourceId}|${playingCatalogue.type}:${playingCatalogue.id}` : "";
  useEffect(() => {
    setFileSubtitles([]);
    if (!localStream || !playingCatalogue) return;
    if (child && !childCatalogue) return;
    const controller = new AbortController();
    void api.subtitles(playingCatalogue.type, playingCatalogue.id, controller.signal)
      .then((found) => { if (!controller.signal.aborted) setFileSubtitles(found); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [fileSubtitleKey]);
  const playLocal = async (title: string, path: string, poster?: string, episode = false, anchor?: PlaybackAnchor, fromBeginning = false, identity?: { type: "movie" | "series"; id: string }, session?: { key: string; panel?: boolean }, shufflePlay = false, startAt?: number) => {
    if (!shufflePlay) endShuffle();
    // A file of the library plays as itself: the catalogue identity of whatever was open before
    // never travels with it. A caller that already knows the binding hands it over; otherwise the
    // one the matcher wrote is read beside the source, and a lookup that fails plays the file with
    // no identity at all.
    const binding = identity ? Promise.resolve(identity) : api.libraryIdentity(path).then(playbackIdentity, () => null);
    // A file of the library is never what the shared detail was playing.
    setDetailPlaying(null);
    const returning = capturePlaybackReturn(anchor ?? { kind: "library", key: path });
    try {
      const [source, bound] = await Promise.all([api.librarySource(path), binding]);
      // The identity lands only once the file itself is open. A failed open must not
      // rename the title that is still on screen.
      setPlayingCatalogue(bound);
      // A play the catalogue detail started runs under that title; a file of the library runs
      // under itself, and the header keeps naming it however the sources are switched.
      setPlayerSubject({ title, ...(poster ? { poster } : {}), episode, path, ...(session ? { key: session.key, ...(session.panel ? { panel: true } : {}) } : {}) });
      setStartAtSeconds(startAt);
      setLocalPoster(poster);
      setLocalTitle(title);
      setLocalEpisode(episode);
      setLocalStream({ ...source, localPath: path, ...(shufflePlay ? { shuffle: true as const } : {}) });
      setLocalFromBeginning(fromBeginning);
      setPlayerSourcesOpen(false);
      playbackReturn.current = returning;
      scrollByView.current[view] = returning.windowY;
      playerOpenRef.current = true;
      pickedRef.current = true;
      setPlayerOpen(true);
      return true;
    } catch (error) { fail(error); return false; }
  };
  /** Starts a row a library detail offered beside its own files: an addon answer plays under the
   *  title's catalogue key with its own subtitles, a copy from another media server under the
   *  remote identity the row carries, the viewer's own copy under its file path. None of them
   *  borrows the library file's player, and each reports to the store its owner reads. */
  const playAlternative = (request: AlternativePlay) => {
    endShuffle();
    const owner = sourceProgressOwner(request.stream, request.catalogue);
    if (!owner) return;
    const scope = ++alternativeScopeRef.current.generation;
    setAlternativeSourcesOpen(false);
    setAlternative({
      stream: request.stream, title: request.title, ...(request.poster ? { poster: request.poster } : {}),
      owner, scope, subtitles: [], media: request.media, kind: request.kind, catalogue: request.catalogue,
      ...(request.fromBeginning ? { fromBeginning: true } : {}),
    });
    // Any row of a catalogue title takes the subtitles the subtitle addons have for that title.
    if (!request.catalogue) return;
    const addon = request.catalogue;
    // The subtitles belong to one playback: another row started in the meantime never receives them.
    const key = owner.key;
    void api.subtitles(addon.type, addon.id)
      .then((found) => setAlternative((value) => value && value.scope === scope && alternativeScopeRef.current.generation === scope && value.owner.key === key ? { ...value, subtitles: found } : value))
      .catch(() => undefined);
  };
  /** Routes one row a detail saved: an exact catalogue title opens the shared rules dialog, while
   *  the other paths resolve the row's projected destination, or ask for one when it has none. */
  const openAlternativeSave = (request: { title: string; kind: "movie" | "series"; stream: Stream; media: Record<string, unknown>; choose?: boolean; catalogueDetail?: CatalogueDetailTarget | null }) => {
    if (request.catalogueDetail) {
      openCatalogueDownload(request.catalogueDetail, request.stream, false);
      return;
    }
    const save = alternativeSaveRequest(request.title, request.stream, request.media, request.kind);
    if (request.choose || (isRemoteStream(request.stream) && sourceTargetRule(request.stream) === undefined)) {
      setAlternativeSave(save);
      return;
    }
    void api.download(request.title, request.stream, request.media)
      .then(() => { setScanEpoch((value) => value + 1); notify(t("downloads.queued")); return loadDownloads(); })
      .catch(fail);
  };
  const submitAlternativeSave = async (target?: SaveTarget) => {
    const request = alternativeSave;
    if (!request) return false;
    try {
      await api.download(request.title, request.stream, request.media, target);
      setScanEpoch((value) => value + 1);
      notify(t("downloads.queued"));
      await loadDownloads();
      return true;
    } catch (error) { fail(error); return false; }
  };
  // Polling reschedules itself instead of running on a fixed interval: a hidden tab
  // does nothing, and a failing server is asked ever less often. A toast on every tick
  // would only cover the screen while the server restarts.
  useEffect(() => {
    if (!ready || child) return;
    const base = view === "downloads" ? 1200 : 5000;
    let delay = base;
    let timer: number | undefined;
    let stopped = false;
    const plan = (ms: number) => { if (!stopped) timer = window.setTimeout(tick, ms); };
    // The finished history can be long and hardly changes, so a tick reads only what is unfinished.
    // The whole list follows when a job left it, and once in a while for what another device removed.
    const fullEvery = view === "downloads" ? 25 : 12;
    let partialReads = view === "downloads" ? fullEvery : 0;
    const read = async () => {
      if (downloadsSeen.current && partialReads < fullEvery - 1) {
        const unfinished = await api.downloads(8000, true);
        const jobs = mergeUnfinished(jobsRef.current, unfinished.jobs ?? []);
        if (jobs) {
          partialReads += 1;
          return { ...unfinished, jobs };
        }
      }
      partialReads = 0;
      return api.downloads(8000);
    };
    const tick = async () => {
      if (document.hidden) return plan(base);
      try { applyDownloads(await read()); delay = base; }
      catch (error) { if (error instanceof ApiError && error.status === 401) loseSession(); setDownloadsFailed(true); delay = Math.min(delay * 2, 30_000); }
      plan(delay);
    };
    const wake = () => { if (!document.hidden) { clearTimeout(timer); delay = base; void tick(); } };
    document.addEventListener("visibilitychange", wake);
    if (startupViewTransition.current) {
      startupViewTransition.current = false;
      plan(base);
    } else void tick();
    return () => { stopped = true; clearTimeout(timer); document.removeEventListener("visibilitychange", wake); };
  }, [view, ready]);

  // After Enter or a debounced commit the committed query changes, so the note is recomputed.
  useEffect(() => { if (liveSearchOn) live.update(search, submittedQuery); }, [submittedQuery]);
  useEffect(() => { if (!liveSearchOn) live.cancel(); }, [liveSearchOn]);
  useEffect(() => {
    if (ready && (view === "catalog" || view === "settings")) void loadSearchState();
  }, [ready, view]);
  // Grants or addons changed: titles seen under the old set may no longer be offered.
  useEffect(() => { pool.clear(); }, [addons]);
  // Leaving the catalogue drops a pending commit instead of firing it from behind another view.
  useEffect(() => { if (view !== "catalog") live.cancel(); }, [view]);
  useEffect(() => () => live.cancel(), []);
  const submitSearch = (event?: FormEvent) => {
    event?.preventDefault(); live.cancel(); setSuggestOpen(false);
    const query = search.trim();
    if (query) actOnSearch(query);
    setSubmittedQuery(query);
  };
  const chooseSuggestion = (suggestion: Suggestion) => {
    setSearch(suggestion.text); live.cancel(); setSuggestOpen(false); setActiveSuggestion(-1);
    actOnSearch(suggestion.text);
    setSubmittedQuery(suggestion.text);
  };
  // Entering search starts from the addon order; browse keeps its own sort untouched.
  useEffect(() => { setSearchSort(searchStateRef.current?.defaultOrder === "titleMatch" ? "titleMatch" : "default"); }, [Boolean(submittedQuery)]);

  /** Every addon files the same film under its own id. We merge by name and year and keep
   *  the entry with an IMDb id, because that is what source addons look streams up by. */
  const groupByName = (list: Meta[]) => {
    const groups = new Map<string, Meta>();
    for (const item of list) {
      const year = String(item.releaseInfo ?? item.year ?? "").slice(0, 4);
      const key = `${item.type}|${String(item.name || item.id || "").trim().toLowerCase()}|${year}`;
      const sources = item.sources ?? [item.addonName].filter(Boolean) as string[];
      const existing = groups.get(key);
      if (!existing) { groups.set(key, { ...item, sources: [...sources] }); continue; }
      const merged = existing.sources ?? [];
      for (const source of sources) if (!merged.includes(source)) merged.push(source);
      const preferIncoming = !String(existing.id).startsWith("tt") && String(item.id).startsWith("tt");
      const winner = preferIncoming ? { ...item } : existing;
      winner.sources = merged;
      winner.poster = existing.poster || item.poster;
      winner.description = existing.description || item.description;
      groups.set(key, winner);
    }
    return [...groups.values()];
  };

  // An addon's priority is its position in the list, set by the arrows on its card.
  const addonPriority = useMemo(() => new Map(addons.map((addon, index) => [addon.manifest.name, index])), [addons]);
  // Cinemeta names the language of a few titles; it stands in where an addon admits it found none.
  const metaLanguage = useMemo(() => titleLanguage(selected?.language), [selected]);
  const offered = useMemo(() => offeredStreams(streams), [streams]);
  const notices = useMemo(() => addonNotices(streams), [streams]);
  const listedStreams = useMemo(
    () => settings.realDebridConfigured ? offered : offered.filter((stream) => stream.kind !== "torrent"),
    [offered, settings.realDebridConfigured]);
  const hiddenTorrents = listedStreams.length < offered.length;
  // The local filter is not an addon name, so the addon filtering and sorting never see it.
  // Only an addon's own name filters the addon rows: the library and remote filters are not
  // addon names, and treating them as one listed them a second time as an empty "addon".
  const addonFilter = streamAddon === LOCAL_SOURCE || remoteFilterId(streamAddon) !== undefined ? "" : streamAddon;
  const localSelected = streamAddon === LOCAL_SOURCE;
  const visibleStreams = useMemo(
    () => visibleCatalogStreams(listedStreams, { addon: addonFilter, language: streamLanguage, sort: streamSort }, settings.audioLanguage, addonPriority, true, metaLanguage),
    [listedStreams, addonFilter, streamLanguage, streamSort, settings.audioLanguage, addonPriority, metaLanguage]);
  // The counts in each menu apply to what passes the other filter, or they would contradict each other.
  const byLanguage = useMemo(
    () => streamLanguage ? listedStreams.filter((stream) => streamLanguages(stream, metaLanguage).includes(streamLanguage)) : listedStreams,
    [listedStreams, streamLanguage, metaLanguage]);
  const localByLanguage = useMemo(
    () => streamLanguage ? localStreams.filter((stream) => streamLanguages(stream, metaLanguage).includes(streamLanguage)) : localStreams,
    [localStreams, streamLanguage, metaLanguage]);
  const remoteSelected = remoteFilterId(streamAddon);
  // The language filter is applied per group, so the menu counts and the rows agree.
  const remoteByLanguage = useMemo(
    () => remoteGroups.map((group) => ({ ...group, streams: streamLanguage ? group.streams.filter((stream) => streamLanguages(stream, metaLanguage).includes(streamLanguage)) : group.streams })),
    [remoteGroups, streamLanguage, metaLanguage]);
  const remoteFlat = useMemo(() => remoteByLanguage.flatMap((group) => group.streams), [remoteByLanguage]);
  const remoteFilterStreams = remoteSelected === undefined ? [] : remoteByLanguage.find((group) => group.libraryId === remoteSelected)?.streams ?? [];
  const byAddon = useMemo(
    () => addonFilter ? listedStreams.filter((stream) => stream.addonName === addonFilter) : listedStreams,
    [listedStreams, addonFilter]);
  const languageSources = useMemo(
    () => localSelected ? localStreams : remoteSelected !== undefined ? remoteFilterStreams : streamAddon ? byAddon : [...byAddon, ...localStreams, ...remoteFlat],
    [localSelected, localStreams, remoteSelected, remoteFilterStreams, streamAddon, byAddon, remoteFlat]);

  const streamAddons = useMemo(() => catalogAddonCounts(byLanguage, streamAddon, addonPriority), [byLanguage, streamAddon, addonPriority]);
  const streamLangs = useMemo(() => {
    const counts = new Map<string, number>();
    for (const stream of languageSources) for (const code of streamLanguages(stream, metaLanguage)) counts.set(code, (counts.get(code) ?? 0) + 1);
    if (streamLanguage && !counts.has(streamLanguage)) counts.set(streamLanguage, 0);
    return [...counts.entries()].sort((a, b) => b[1] - a[1]);
  }, [languageSources, streamLanguage, metaLanguage]);
  // Recommended keeps a local copy first; alternate sort modes rank it together with addon rows.
  const sourceRows = useMemo(
    () => catalogSourceRows(localByLanguage, visibleStreams, streamAddon, streamSort, settings.audioLanguage, addonPriority, metaLanguage, remoteFlat),
    [localByLanguage, visibleStreams, streamAddon, streamSort, settings.audioLanguage, addonPriority, metaLanguage, remoteFlat]);
  const sourceTotal = localSelected ? localStreams.length
    : remoteSelected !== undefined ? remoteFilterStreams.length
    : offered.length + (streamAddon ? 0 : localStreams.length + remoteFlat.length);
  const hasPlayableMovieSource = selected?.type === "movie" && sourcesLoaded && (offered.some((stream) => stream.playable) || localStreams.some((stream) => stream.playable) || remoteFlat.some((stream) => stream.playable));
  const movieHasNoSource = selected?.type === "movie" && filmHasNoSource({ loaded: sourcesLoaded, pending: pendingSources + remoteLoading + (localLoading ? 1 : 0), playable: hasPlayableMovieSource });
  /** The source the catalog panel should reopen on, from the same title or episode position the
   *  shared detail and media-server browsers read. */
  const watchedSourceKey = useMemo(() => {
    if (!selected) return undefined;
    const type = selected.type || currentCatalog?.type || "movie";
    const streamId = catalogueStreamId({
      id: selected.id,
      ...(selectedVideo?.id != null ? { videoId: String(selectedVideo.id) } : {}),
      ...(selectedVideo?.season != null ? { season: selectedVideo.season } : {}),
      ...(selectedVideo?.episode != null ? { episode: selectedVideo.episode } : {}),
    });
    return resume.find((entry) => entry.key === `${type}:${streamId}`)?.stableKey;
  }, [selected?.id, selected?.type, selectedVideo?.id, selectedVideo?.season, selectedVideo?.episode, currentCatalog?.type, resume]);
  const pendingBeforeRef = useRef(0);
  // The chosen source decides what is still loading: the addon answers or the local probe.
  const sourcesPending = (localSelected ? localLoading : pendingSources > 0) || remoteLoading > 0;
  // When a filter removes the chosen source, the pick moves to the first one left -- unless
  // the film is already playing on it, when moving it would restart playback on another source.
  useEffect(() => {
    const fallback = homeStreamSort && streamSort === defaultStreamSort
      ? homeFallback((sort) => catalogSourceRows(
          localByLanguage,
          // The addon rows arranged by the home order too: under an addon filter they are the
          // whole list, and rows still in the away order would pick its row, not home's.
          visibleCatalogStreams(listedStreams, { addon: addonFilter, language: streamLanguage, sort }, settings.audioLanguage, addonPriority, true, metaLanguage),
          streamAddon,
          sort,
          settings.audioLanguage,
          addonPriority,
          metaLanguage,
          remoteFlat,
        ), homeStreamSort)
      : undefined;
    const preferred = pickDefaultStream(sourceRows, sortRuleId(streamSort) ?? defaultRuleId, watchedSourceKey, fallback) ?? null;
    // The last answers land in the same render that ends the loading: they still count as
    // arriving, or the first addon to answer kept the pick over every better row that came with
    // the last one (Sosáč over the rule's winner, 17 rows down).
    const pending = pendingAcrossSettle(pendingSources + (localLoading ? 1 : 0) + remoteLoading, pendingBeforeRef);
    const next = repickStream({
      playing: playerOpen, picked: pickedRef.current, pending,
      orderChanged: orderChangedRef.current && streamSort === defaultStreamSort,
      // A late local copy or remote group replaces an automatic addon pick; an explicit pick
      // and a playing source stay where they are (repickStream keeps both).
      upgrade: Boolean(preferred && selectedStream && (
        (isLocalStream(preferred) && !isLocalStream(selectedStream))
        || (isRemoteStream(preferred) && !isLocalStream(selectedStream) && !isRemoteStream(selectedStream)))),
      restore: Boolean(preferred?.stableKey && watchedSourceKey && preferred.stableKey === watchedSourceKey),
      visible: sourceRows, selected: selectedStream, preferred,
    });
    if (next.move) setSelectedStream(next.to);
    if (orderChangedRef.current && streamSort === defaultStreamSort) orderChangedRef.current = false;
  }, [sourceRows, localStreams, pendingSources, localLoading, remoteLoading, playerOpen, watchedSourceKey, streamSort, defaultStreamSort, defaultRuleId, homeStreamSort]);

  const tileProgress = useMemo(() => progressByTile(resume), [resume]);
  const forgetCatalogWatched = async (entry: ProgressEntry) => {
    setMenuFor(null);
    try { await api.forgetProgress(entry.key, { unwatched: true }); setResume(await api.progressList()); }
    catch (error) { fail(error); }
  };

  const visibleItems = useMemo(() => {
    const year = (item: Meta) => Number(String(item.releaseInfo ?? item.year ?? "").slice(0, 4)) || 0;
    const list = settings.mergeByName ? groupByName(items) : [...items];
    const active = submittedQuery ? searchSort : sort;
    if (active === "titleMatch") return rankByTitle(list, submittedQuery);
    if (active === "name") list.sort((a, b) => a.name.localeCompare(b.name, localeTag()));
    else if (active === "year") list.sort((a, b) => year(b) - year(a));
    return list;
  }, [items, sort, searchSort, submittedQuery, settings.mergeByName]);
  const activeSort = submittedQuery ? searchSort : sort;
  const expandCatalogToolbar = (button: HTMLButtonElement) => {
    holdHeaderOpen();
    setCatalogCompact(false);
    if (touchDevice()) return;
    const bar = button.closest(".catalog-view")?.querySelector(".searchbar");
    const focus = () => {
      quietFocus.current = true;
      bar?.querySelector<HTMLInputElement>(".search-input input")?.focus();
      quietFocus.current = false;
    };
    const onEnd = (ended: Event) => {
      if ((ended as TransitionEvent).propertyName !== "max-height") return;
      bar?.removeEventListener("transitionend", onEnd);
      focus();
    };
    bar?.addEventListener("transitionend", onEnd);
    window.setTimeout(() => { bar?.removeEventListener("transitionend", onEnd); focus(); }, 400);
  };
  const suggestions = suggestOpen && view === "catalog"
    ? suggest({ draft: search, recent: searchState?.saveHistory ? searchState.recent : [], candidates: pool.list(), addonKey: searchScope.addonKey, type: effectiveTypeFilter || undefined })
    : [];
  const activeOption = activeSuggestion < suggestions.length ? activeSuggestion : -1;
  const staleGrid = busy && items.length > 0;
  const remoteProviderLabel = providerLabel;
  const cancelRemoteWork = () => {
    remoteAbortRef.current?.abort();
    remoteEpochRef.current += 1;
    remoteNextPrefetchRef.current?.controller.abort();
    remoteNextPrefetchRef.current = null;
  };
  const remoteLibraryLabel = (libraryId: string) => {
    const library = remoteLibraries.find((row) => row.id === libraryId);
    return library ? `${remoteProviderLabel(library.provider)} · ${library.name}` : libraryId;
  };
  // A library's failure stays in its own row and never becomes a toast.
  const loadRemoteLibrary = async (library: { id: string; name: string; provider: MediaServerProvider; order: number }, type: string, id: string, epoch: number, nameHint: string | undefined, signal?: AbortSignal) => {
    setRemoteLoading((count) => count + 1);
    try {
      const streams = await api.remoteLibraryStreams(library.id, type, id, signal, nameHint);
      if (epoch !== remoteEpochRef.current) return;
      setRemoteGroups((previous) => previous.map((group) => group.libraryId === library.id ? { ...group, streams, error: "" } : group));
    } catch (error) {
      if (epoch !== remoteEpochRef.current || abortedRequest(error)) return;
      setRemoteGroups((previous) => previous.map((group) => group.libraryId === library.id ? { ...group, streams: [], error: describeError(error) } : group));
    } finally {
      if (epoch === remoteEpochRef.current) setRemoteLoading((count) => Math.max(0, count - 1));
    }
  };
  /** `nameHint` is the resolved catalogue title of the item being opened -- a series name for an
   *  episode, never the episode's own -- threaded straight to the provider's name filter. */
  const loadRemoteGroups = async (type: string, id: string, nameHint?: string) => {
    remoteAbortRef.current?.abort();
    const controller = new AbortController();
    remoteAbortRef.current = controller;
    const epoch = ++remoteEpochRef.current;
    remoteTargetForRef.current = { type, id, nameHint };
    setRemoteGroups([]);
    setRemoteLoading(1);
    setRemoteDiscoveryError("");
    let libraries: RemoteLibrary[];
    try {
      libraries = await api.remoteLibraries({ timeoutMs: 3_000, signal: controller.signal });
    } catch (error) {
      if (epoch !== remoteEpochRef.current || abortedRequest(error)) return;
      setRemoteLoading(0);
      setRemoteLibraries([]);
      setRemoteDiscoveryError(t("sources.remoteUnavailable"));
      return;
    }
    if (epoch !== remoteEpochRef.current) return;
    setRemoteLoading(0);
    const ordered = [...libraries].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
    setRemoteLibraries(ordered);
    setRemoteGroups(ordered.map((library) => ({ libraryId: library.id, name: library.name, provider: library.provider, order: library.order, streams: [], error: "" })));
    await Promise.all(ordered.map((library) => loadRemoteLibrary(library, type, id, epoch, nameHint, controller.signal)));
  };
  const retryRemoteLibrary = (libraryId: string) => {
    const target = remoteTargetForRef.current;
    const library = remoteLibraries.find((row) => row.id === libraryId);
    if (!target || !library) return;
    setRemoteGroups((previous) => previous.map((group) => group.libraryId === libraryId ? { ...group, error: "" } : group));
    void loadRemoteLibrary(library, target.type, target.id, remoteEpochRef.current, target.nameHint, remoteAbortRef.current?.signal);
  };
  const retryRemoteGroups = () => {
    const target = remoteTargetForRef.current;
    if (target) void loadRemoteGroups(target.type, target.id, target.nameHint);
  };
  const fetchSources = async (type: string, id: string, video?: Video, nameHint?: string) => {
    const request = beginSourcesRequest();
    cancelRemoteWork();
    setSelectedVideo(video ?? null); setSelectedStream(null);
    pickedRef.current = false; viewerChoseSourceRef.current = false;
    // Remote libraries are asked separately: an addon or subtitle failure cannot hide them.
    void loadRemoteGroups(type, id, nameHint);
    await loadTitleSources(type, id, request);
  };
  const openCatalogItem = (item: Meta) => {
    const type = item.type || currentCatalog?.type || "movie";
    if (catalogOpensDetail && (type === "movie" || type === "series")) {
      openCatalogueDetail({ type, id: item.id, name: item.name, ...listedArt(item) });
      return;
    }
    void openMeta(item);
  };
  const latestTileActions = useRef<CatalogTileActions>(undefined!);
  latestTileActions.current = {
    open: (item) => { if (submittedQuery) actOnSearch(submittedQuery); openCatalogItem(item); },
    menu: setMenuFor,
    favorite: (item) => void toggleWatchlist(item, panelAddonKey()),
    forget: (entry) => void forgetCatalogWatched(entry),
  };
  // Stable, so typing in the search field does not draw every tile again.
  const catalogTileActions = useRef<CatalogTileActions>({
    open: (item) => latestTileActions.current.open(item),
    menu: (key) => latestTileActions.current.menu(key),
    favorite: (item) => latestTileActions.current.favorite(item),
    forget: (entry) => latestTileActions.current.forget(entry),
  }).current;
  const openMeta = async (item: Meta, resume?: ResumeTarget["episode"]) => {
    let request = beginSourcesRequest();
    dropTitleSourcesWork();
    const linksRequest = ++linksRequestRef.current;
    const trailerRequest = ++trailerRequestRef.current;
    setMetaLoading(true);
    // The row the grid drew from, kept beside the merged detail: its pictures are the ones on
    // screen, and they are what a download has to carry into the library.
    setSelected(item); setSelectedSummary(item); setSelectedDownloadTitle(item.name); setSelectedVideo(null); setEpisodesOpen(true); setSeason(null); resetTitleSources(); setSelectedStream(null); setGalleryIndex(null); setDetailCompact(false); setTitleLinks([]); setTitleTrailer(null);
    requestAnimationFrame(() => detailRef.current?.scrollTo({ top: 0 }));
    const type = item.type || currentCatalog?.type || "movie";
    let detail = item;
    let earlySources = false;
    try {
      const metadata = api.meta(type, item.id, settings.uiLanguage);
      if (type === "movie" && !item.videos?.length && !resume) {
        void fetchSources(type, item.id, undefined, item.name);
        request = currentSourcesRequest();
        earlySources = true;
      }
      const answered = await metadata;
      detail = mergeMetaDetail(item, answered);
      // A title closed while its metadata was on the way (another title, or the switch to the
      // full detail) must not come back with the late answer.
      if (!isCurrentSourcesRequest(request)) return;
      setSelected(detail); setSelectedDownloadTitle(localizedDownloadTitle(item, answered, downloadTitleLanguage));
    } catch { /* catalog item is still useful */ }
    finally { if (isCurrentSourcesRequest(request)) setMetaLoading(false); }
    // The sources fetch moves the same token, so an abandoned open must not start one.
    if (!isCurrentSourcesRequest(request)) return;
    if (earlySources && detail.videos?.length) {
      // A "film" in parts: the early fetch is dropped and the parts are chosen as for a series.
      // It set the busy and loading state; nothing stale may leave it on.
      request = beginSourcesRequest();
      cancelRemoteWork();
      dropTitleSourcesWork();
      resetTitleSourceParts(); setSelectedStream(null);
    }
    // The links never hold up the description, and only the title on screen keeps them.
    if (!child) {
      void api.links(type, item.id, settings.uiLanguage)
        .then((answer) => { if (linksRequest === linksRequestRef.current) setTitleLinks(answer.links); })
        .catch(() => { if (linksRequest === linksRequestRef.current) setTitleLinks([]); });
      void api.trailer(type, item.id, settings.uiLanguage)
        .then((answer) => { if (trailerRequest === trailerRequestRef.current) setTitleTrailer(answer.trailer); })
        .catch(() => { if (trailerRequest === trailerRequestRef.current) setTitleTrailer(null); });
    }
    const remembered = resumeVideo(detail.videos, resume);
    if (remembered) {
      setSeason(remembered.season ?? null); setEpisodesOpen(false);
      await fetchSources(type, remembered.id!, remembered, detail.name);
    } else if (!earlySources && type !== "series" && !detail.videos?.length) await fetchSources(type, item.id, undefined, detail.name);
  };
  const closeMeta = () => {
    invalidateSourcesRequest();
    dropTitleSourcesWork();
    cancelRemoteWork();
    linksRequestRef.current += 1;
    trailerRequestRef.current += 1;
    setSelected(null); setSelectedSummary(null); setSelectedDownloadTitle(""); setSelectedVideo(null); resetTitleSources(); setSelectedStream(null); setGalleryIndex(null); setDetailCompact(false); setTitleLinks([]); setTitleTrailer(null);
  };
  const loadSources = async (video?: Video) => {
    if (!selected) return; await fetchSources(selected.type || currentCatalog?.type || "movie", video?.id || selected.id, video, selected.name);
  };
  const orderedEpisodes = useMemo(() => (selected?.videos ?? []).map((video, index) => ({ video, index })).sort((a, b) => {
    const season = (value: Video) => value.season === 0 ? Number.MAX_SAFE_INTEGER : value.season ?? Number.MAX_SAFE_INTEGER - 1;
    return season(a.video) - season(b.video) || (a.video.episode ?? a.index) - (b.video.episode ?? b.index) || a.index - b.index;
  }).map(({ video }) => video), [selected?.videos]);
  const nextCatalogEpisode = useMemo(() => {
    if (!selectedVideo) return null;
    const index = orderedEpisodes.findIndex((video) => video === selectedVideo || (video.id && video.id === selectedVideo.id));
    return index >= 0 ? orderedEpisodes[index + 1] ?? null : null;
  }, [orderedEpisodes, selectedVideo]);
  /** The episode the player may move on to: only a play the catalogue panel started follows its
   *  episode list, so another detail's play never offers an episode of a title nobody plays. */
  const catalogueNext = playerSubject?.panel ? nextCatalogEpisode : null;
  useEffect(() => {
    if (!playerOpen) return;
    const timer = window.setInterval(() => setPrefetchRound((round) => round + 1), NEXT_PREFETCH_FRESH_MS / 2);
    return () => window.clearInterval(timer);
  }, [playerOpen]);
  useEffect(() => {
    // A detail playback is its own title and episode, with a next episode of its own: the panel's
    // list belongs to another title and never answers for it.
    if (!playerOpen || localStream || detailPlaying || !selected || !catalogueNext?.id) return;
    const id = catalogueNext.id;
    const type = selected.type || currentCatalog?.type || "series";
    const current = selectedStreamRef.current;
    if (current && isRemoteStream(current) && current.remoteItem) {
      // The next episode of a remote source is looked for on that one library, never elsewhere.
      const libraryId = current.remoteItem.libraryId;
      // A refresh of the same episode lets the previous read finish: the hand-off may be awaiting it.
      const previous = remoteNextPrefetchRef.current;
      if (previous && (previous.id !== id || previous.libraryId !== libraryId)) previous.controller.abort();
      const controller = new AbortController();
      const promise = api.remoteLibraryStreams(libraryId, type, id, controller.signal, selected?.name);
      void promise.catch(() => undefined);
      remoteNextPrefetchRef.current = { id, libraryId, at: Date.now(), controller, promise };
      return;
    }
    prefetchEpisode(type, id);
  }, [playerOpen, localStream, detailPlaying, selected?.id, selected?.type, catalogueNext?.id, currentCatalog?.type, prefetchRound]);
  const stopPlayback = () => {
    endShuffle();
    setPlayerOpen(false); setPlayerSourcesOpen(false); setLocalStream(null); setLocalEpisode(false); setLocalFromBeginning(false); setStartAtSeconds(undefined); setPlayingCatalogue(null); setPlayerSubject(null); setDetailPlaying(null); setPlaybackPreferences({});
  };
  /** The next episode is a new subject for the player on screen: the header names it, the
   *  progress store takes its key and the source list asks for its own sources, never the
   *  episode's that just ended. */
  const followEpisode = (type: string, id: string, episode: Video) => {
    if (type === "movie" || type === "series") setPlayingCatalogue({ type, id });
    setPlayerSubject((current) => current ? { ...current, title: `${baseDownloadTitle} · ${episodeLabel(episode)}`, ...(current.key ? { key: `${type}:${id}` } : {}) } : current);
  };
  const catalogPlaybackTarget = (type: string | undefined, titleId: string, playbackId: string | undefined) => {
    const anchor = { kind: "catalog" as const, key: `${type || "movie"}:${titleId}` };
    const catalogue: { type: "movie" | "series"; id: string } | null = type === "movie" || type === "series" ? { type, id: playbackId ?? titleId } : null;
    const key = `${type ?? "movie"}:${playbackId ?? titleId}`;
    return { anchor, catalogue, key };
  };
  /** Remote hand-off: the same library and version, or that episode's own selector. */
  const playNextRemoteEpisode = async (type: string, id: string, current: Stream, episode: Video, nameHint: string | undefined) => {
    const libraryId = current.remoteItem!.libraryId;
    const request = currentSourcesRequest();
    const titleId = selectedIdRef.current;
    const sourceId = current.sourceId;
    const remoteEpoch = remoteEpochRef.current;
    const stale = () => !isCurrentSourcesRequest(request) || remoteEpoch !== remoteEpochRef.current
      || titleId !== selectedIdRef.current || selectedStreamRef.current?.sourceId !== sourceId
      || !playerOpenRef.current;
    const prefetched = freshPrefetch(remoteNextPrefetchRef.current);
    const usePrefetch = prefetched?.id === id && prefetched.libraryId === libraryId;
    let streams: Stream[] = [];
    let failure: unknown = null;
    try {
      streams = usePrefetch ? await prefetched!.promise : await api.remoteLibraryStreams(libraryId, type, id, undefined, nameHint);
    } catch (error) {
      if (abortedRequest(error) || stale()) return false;
      failure = error;
    }
    if (usePrefetch) remoteNextPrefetchRef.current = null;
    if (stale()) return false;
    const wanted = current.name?.trim();
    const pick = failure || !wanted ? null : streams.find((stream) => stream.provider === current.provider && stream.name?.trim() === wanted) ?? null;
    setSelectedVideo(episode); setEpisodesOpen(false);
    followEpisode(type, id, episode);
    resetTitleEpisodeSources();
    setRemoteDiscoveryError("");
    setRemoteGroups([{ libraryId, name: current.libraryName ?? "", provider: current.provider!, order: 0, streams, error: failure ? describeError(failure) : "" }]);
    setRemoteLoading(0);
    setSourcesLoaded(true);
    if (pick) {
      setSelectedStream(pick); pickedRef.current = true;
      return Boolean(pick.playable);
    }
    // No verified version: playback stops and this episode's real list is shown.
    setSelectedStream(null); pickedRef.current = false;
    stopPlayback();
    return false;
  };
  const playNextCatalogEpisode = async () => {
    if (!selected || !nextCatalogEpisode || nextBusyRef.current) return false;
    endShuffle();
    nextBusyRef.current = true; setNextBusy(true);
    const currentStream = selectedStream;
    const type = selected.type || currentCatalog?.type || "series";
    const id = nextCatalogEpisode.id || selected.id;
    if (currentStream && isRemoteStream(currentStream) && currentStream.remoteItem) {
      try { return await playNextRemoteEpisode(type, id, currentStream, nextCatalogEpisode, selected.name); }
      finally { nextBusyRef.current = false; setNextBusy(false); }
    }
    const request = beginSourcesRequest();
    const stale = () => !isCurrentSourcesRequest(request);
    setSelectedVideo(nextCatalogEpisode); setEpisodesOpen(false); setSourcesLoaded(false); setBusy(true);
    followEpisode(type, id, nextCatalogEpisode);
    resetTitleEpisodeSources(); setSelectedStream(null); pickedRef.current = false;
    // A rule sort chooses from the new episode's local copies and addon rows; other sorts pick
    // from the addon rows as before and only fill the library list.
    setLocalLoading(true);
    const localRequest = api.localStreams(type, id).then((found) => found.filter(isLocalStream));
    void localRequest
      .then((found) => { if (!stale()) setLocalStreams(found); })
      .catch(() => undefined)
      .finally(() => { if (!stale()) setLocalLoading(false); });
    try {
      // A source the viewer picked by hand keeps its provider for the next episode; one the rule
      // picked lets the rule choose again, among this episode's library copies too.
      const keepProvider = viewerChoseSourceRef.current;
      const ruleId = keepProvider ? undefined : sortRuleId(defaultStreamSort) ?? sortRuleId(homeStreamSort);
      const prefetched = prefetchedEpisode(id);
      const addonRequest = prefetched
        ? prefetched.promise.catch(() => episodeSources(type, id))
        : episodeSources(type, id);
      // Both lookups run side by side; the library one only holds up the pick under a rule.
      const [addonAnswer, localRows] = await Promise.all([
        addonRequest,
        ruleId ? localRequest.catch(() => [] as Stream[]) : Promise.resolve([] as Stream[]),
      ]);
      let { streams: nextStreams, subtitles: nextSubtitles } = addonAnswer;
      if (stale()) return false;
      const currentLanguage = playbackPreferences.audioLanguage ?? (currentStream ? streamLanguages(currentStream, metaLanguage)[0] : undefined);
      const preferredLanguage = currentLanguage ?? settings.audioLanguage;
      let nextStream = pickNextEpisodeStream(nextStreams, currentStream, preferredLanguage, addonPriority, metaLanguage, defaultStreamSort, localRows, keepProvider, homeStreamSort) ?? null;
      // A listing comes back without the addon that is playing when its request failed or the
      // provider was busy. Asking that one on its own keeps the viewer with the provider they
      // chose instead of moving a binge to another one, in another language.
      if (currentStream?.addonKey && !nextStreams.some((stream) => stream.addonKey === currentStream.addonKey)) {
        const again = await loadStreamPart(type, id, { key: currentStream.addonKey, name: currentStream.addonName ?? "" });
        if (stale()) return false;
        if (again.length) {
          nextStreams = [...nextStreams, ...again];
          nextStream = pickNextEpisodeStream(nextStreams, currentStream, preferredLanguage, addonPriority, metaLanguage, defaultStreamSort, localRows, keepProvider, homeStreamSort) ?? nextStream;
        }
      }
      if (currentStream && nextStream && !isLocalStream(nextStream) && nextStream.addonKey !== currentStream.addonKey) {
        report("INFO", "The addon that was playing has no source for the next episode", { addon: currentStream.addonName, using: nextStream.addonName });
      }
      setSubtitles(nextSubtitles);
      setStreams(nextStreams); setSelectedStream(nextStream); setPendingSources(0); setSourcesLoaded(true);
      if (nextStream && isLocalStream(nextStream) && nextStream.localPath) {
        const target = catalogPlaybackTarget(type, selected.id, id);
        setDetailPlaying(null);
        setPlayingCatalogue(target.catalogue);
        void playLocal(
          `${baseDownloadTitle} · ${episodeLabel(nextCatalogEpisode)}`,
          nextStream.localPath,
          selected.poster,
          true,
          target.anchor,
          false,
          target.catalogue ?? undefined,
          { key: target.key, panel: true },
        );
        return true;
      }
      return Boolean(nextStream?.playable);
    } catch (error) {
      if (!stale()) { fail(error); setSourcesLoaded(true); }
      return false;
    } finally {
      if (!stale()) setBusy(false);
      nextBusyRef.current = false; setNextBusy(false);
    }
  };
  const selectedMedia = () => {
    const art = { ...gridArt(selectedSummary, selected), gallery: galleryPayload(galleryImages) };
    // The catalogue's year, first four digits: it names the film's folder and file the way the
    // matcher reads a remake apart from the original. An episode's file carries no year.
    const rawYear = String(selectedSummary?.releaseInfo ?? selectedSummary?.year ?? selected?.releaseInfo ?? selected?.year ?? "").slice(0, 4);
    const year = Number(rawYear);
    const movieYear = rawYear && year >= 1900 && year <= 2100 ? year : undefined;
    return selectedVideo
      ? { kind: "episode", title: baseDownloadTitle, season: selectedVideo.season, episode: selectedVideo.episode, episodeTitle: selectedVideo.title || selectedVideo.name, id: selected?.id, metaType: selected?.type, ...art }
      : { kind: "movie", title: baseDownloadTitle, ...(movieYear ? { year: movieYear } : {}), id: selected?.id, metaType: selected?.type, ...art };
  };
  const canPlay = catalogPlaybackChoice(selectedStream, sourceRows) !== null;
  const canOpenSingleDownload = Boolean(selected && selectedStream
    && (selected.type === "movie" || selected.type === "series")
    && (selected.type !== "series" || (selectedVideo?.id != null && String(selectedVideo.id).trim() !== "")));
  const canSaveToDevice = Boolean(selectedStream?.playable && selectedStream.kind !== "online");
  /** When the picked source is a library copy, its path drives Play, To device and Show in library. */
  const selectedLocalPath = selectedStream && isLocalStream(selectedStream) ? selectedStream.localPath : undefined;
  const selectedPocketTarget: PocketTarget | undefined = selectedLocalPath ? { path: selectedLocalPath }
    : selected && (selected.type === "movie" || selected.type === "series")
      ? {
        type: selected.type, id: selected.id,
        ...(selectedVideo?.season != null ? { season: selectedVideo.season } : {}),
        ...(selectedVideo?.episode != null ? { episode: selectedVideo.episode } : {}),
      }
      : undefined;
  const selectedPocketAction = kept && selectedPocketTarget ? pocketSaveAction(kept, selectedPocketTarget) : { kind: "save" as const };
  const canOpenCatalogueSave = Boolean(selectedStream && selectedStream.playable && selectedStream.kind !== "online"
    && (canQueue(selectedStream, settings.realDebridConfigured)
      || (kept !== null && !child && Boolean(sourceProfiles?.some(usableDeviceProfile)))));
  /** A local row plays the library file the way the Library view plays it; every other row
   *  hands its source to the player exactly as before. */
  const startCatalogPlayback = () => {
    if (!selected) return;
    endShuffle();
    const playback = catalogPlaybackChoice(selectedStream, sourceRows);
    if (!playback) return;
    if (playback.kind === "choose") {
      sourceListRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
      return;
    }
    const stream = playback.stream;
    const { anchor, catalogue, key } = catalogPlaybackTarget(selected.type, selected.id, videoId);
    // The panel's own title is the subject of every play it starts, local row or not: the header
    // shows it and the progress is written under it for as long as the player stays open.
    const subject: PlayerSubject = { title: videoTitle, ...(selected.poster ? { poster: selected.poster } : {}), episode: Boolean(selectedVideo), key, panel: true };
    // The panel's own play is never the shared detail's.
    setDetailPlaying(null);
    setPlayingCatalogue(catalogue);
    if (isLocalStream(stream) && stream.localPath) { void playLocal(videoTitle, stream.localPath, selected.poster, Boolean(selectedVideo), anchor, false, catalogue ?? undefined, { key, panel: true }); return; }
    // The addon subtitles are asked for with the sources and are usually here by now; the server
    // binds them to the session it starts, so a play waits for any still on their way.
    const request = currentSourcesRequest();
    void subtitlesReady().then(() => { if (isCurrentSourcesRequest(request)) openPlayer(anchor, subject); });
  };
  const enqueue = async (target?: SaveTarget) => {
    if (!selectedStream || !canQueue(selectedStream, settings.realDebridConfigured)) return false;
    // The server builds the path from this; without it an episode would end up a flat file.
    const media = selectedMedia();
    // The row that plays is queued under the title the play runs under, whatever the panel holds.
    const title = localStream?.localPath ? videoTitle : playerSubject?.title || videoTitle;
    try {
      const job = await api.download(title, selectedStream, media, target);
      setScanEpoch((value) => value + 1);
      notify(t(job.status === "waiting" ? "downloads.waitingDebrid" : "downloads.queued"));
      await loadDownloads(); return true;
    } catch (e) { fail(e); return false; }
  };
  /** `playing` comes from the player: the row on screen is what the viewer means, whatever the
   *  dialog remembers from an earlier save. */
  const openSingleDownload = (playing = false) => {
    if (!selected || !selectedStream || (selected.type !== "movie" && selected.type !== "series")) return false;
    if (selected.type === "series" && (!selectedVideo || selectedVideo.id == null || String(selectedVideo.id).trim() === "")) return false;
    const episodeId = selectedVideo
      ? String(selectedVideo.id)
      : undefined;
    const detail: CatalogueDetailTarget = {
      type: selected.type,
      id: selected.id,
      name: selected.name,
      ...(selected.poster ? { poster: selected.poster } : {}),
      ...(selectedVideo?.season != null ? { season: selectedVideo.season } : {}),
      ...(selectedVideo?.episode != null ? { episode: selectedVideo.episode } : {}),
      ...(episodeId ? { videoId: episodeId } : {}),
      ...(selectedVideo?.title || selectedVideo?.name ? { episodeTitle: selectedVideo.title || selectedVideo.name } : {}),
    };
    setBulkDownload({
      label: videoTitle,
      title: baseDownloadTitle,
      type: selected.type,
      episodes: [selected.type === "movie"
        ? { id: selected.id }
        : { id: episodeId!, season: selectedVideo!.season, episode: selectedVideo!.episode, title: selectedVideo!.title || selectedVideo!.name }],
      media: selectedMedia(),
      ...(isDeviceStream(selectedStream) ? {} : { exactSource: { stream: selectedStream, label: streamLabel(selectedStream), preferred: playing || pickedRef.current, queueable: canQueue(selectedStream, settings.realDebridConfigured) } }),
      detail,
    });
    return true;
  };

  /** A native source whose server projected no destination opens the choice dialog instead of
   *  submitting a copy the server would refuse; every other source queues straight away. */
  const primarySave = () => {
    if (selectedStream && isRemoteStream(selectedStream) && sourceTargetRule(selectedStream) === undefined) { setSaveTargetOpen(true); return; }
    void enqueue();
  };

  /** The device action of the panel\u2019s player: the server fetches the row, its own proxy included,
   *  so a copy of a media server reaches the device the same way an addon answer does. */
  const downloadStreamToDevice = async () => {
    if (!selectedStream?.playable || selectedStream.kind === "online") return false;
    try {
      const filename = await saveToDevice({
        title: videoTitle, stream: selectedStream, media: selectedMedia(),
        ...(videoId ? { videoId: String(videoId) } : {}),
        ...(selectedVideo?.title || selectedVideo?.name ? { episodeTitle: selectedVideo.title || selectedVideo.name } : {}),
      });
      notify(savedText(filename, true));
      return true;
    } catch (e) { fail(e); return false; }
  };
  const downloadLibraryFile = async (filePath: string) => {
    try {
      const filename = await saveToDevice({ path: filePath });
      notify(savedText(filename));
      return true;
    } catch (e) { fail(e); return false; }
  };
  /** Hands one row a detail offered to the device at the keyboard: a file of this machine comes
   *  from its own path, and every other row is fetched by the server on the viewer's behalf. */
  const downloadAlternativeToDevice = async (stream: Stream): Promise<boolean> => {
    if (stream.localPath) return downloadLibraryFile(stream.localPath);
    if (!stream.playable || stream.kind === "online") return false;
    try {
      const filename = await saveToDevice({ title: localDetail?.item.kind === "file" ? localDetail.item.label : localDetail?.item.name ?? "", stream });
      notify(savedText(filename, true));
      return true;
    } catch (e) { fail(e); return false; }
  };

  /** Bulk download: the queue gets lazy jobs and each picks its own source (the largest in the
   *  preferred language) when its turn comes. That way addons never get an avalanche of requests. */
  const enqueueEpisodes = async (scope: "series" | "season") => {
    if (child) return;
    if (!selected?.videos?.length || remoteFilterId(streamAddon) || (selectedStream && isRemoteStream(selectedStream))) return;
    const now = Date.now();
    const episodes = selected.videos.filter((video) => {
      if (!video.id) return false;
      if (scope === "season" && video.season !== activeSeason) return false;
      // The whole show means the regular seasons; specials (season 0) and unreleased episodes are skipped.
      if (scope === "series" && typeof video.season === "number" && video.season <= 0) return false;
      if (video.released && Date.parse(String(video.released)) > now) return false;
      return true;
    });
    if (!episodes.length) { fail(new Error(t("episodes.noneToDownload"))); return; }
    const label = scope === "season"
      ? t(activeSeason === 0 ? "episodes.specialsCount" : "episodes.seasonCount", { count: episodes.length, season: activeSeason ?? 0 })
      : t("episodes.wholeShowCount", { count: episodes.length });
    const metaType = selected.type || currentCatalog?.type || "series";
    setBulkDownload({
      label, title: baseDownloadTitle, type: metaType,
      episodes: episodes.map((video) => ({ id: String(video.id), season: video.season, episode: video.episode, title: video.title || video.name })),
      media: { id: selected.id, metaType, ...gridArt(selectedSummary, selected), gallery: galleryPayload(galleryImages) },
    });
  };

  const submitBulkDownload = async (selection: DownloadSelection | ProfileSelection, target?: SaveTarget) => {
    if (!bulkDownload) return;
    const result = await api.downloadBulk(bulkDownload.title, bulkDownload.type, bulkDownload.episodes, selection, bulkDownload.media, target);
    setScanEpoch((value) => value + 1);
    notify(t("episodes.bulkAdded", { count: result.added }) + (result.skipped ? ` ${t("episodes.bulkSkipped", { count: result.skipped })}` : ""));
    await loadDownloads();
  };
  const bulkDownloadAllowed = sourceProfiles?.some(usableProfile) ?? false;
  const bulkDialogAllowed = !child && (bulkDownloadAllowed || (kept !== null && Boolean(sourceProfiles?.some(usableDeviceProfile))));
  const pocketDevice = kept !== null && !child;
  const keepLibraryFiles = (paths: readonly string[], count = paths.length) => {
    if (!paths.length) return;
    keepInPocket(paths.map((path) => ({ kind: "library" as const, path })));
    notify(t("save.startedCount", { count }));
  };
  const seriesBulkQueued = (added: number, skipped: number) => {
    setScanEpoch((value) => value + 1);
    notify(t("episodes.bulkAdded", { count: added }) + (skipped ? ` ${t("episodes.bulkSkipped", { count: skipped })}` : ""));
    void loadDownloads();
  };

  const filmSeriesQueued = (added: number, skipped: number) => {
    setScanEpoch((value) => value + 1);
    notify([added ? t("filmSeries.added", { count: added }) : "", skipped ? t("filmSeries.skipped", { count: skipped }) : ""].filter(Boolean).join(" "));
    refreshFilmSeries();
    void loadDownloads();
  };
  // A film series on screen says which of its films are on their way, so it follows the queue.
  const filmJobs = useMemo(() => downloads.filter((job) => job.mine !== false && job.media?.kind === "movie")
    .map((job) => `${job.id}:${job.status}`).join("|"), [downloads]);
  const filmJobsSeen = useRef<string | null>(null);
  useEffect(() => {
    if (!downloadsKnown) return;
    if (filmJobsSeen.current !== null && filmJobsSeen.current !== filmJobs) refreshFilmSeries();
    filmJobsSeen.current = filmJobs;
  }, [filmJobs, downloadsKnown]);

  /** A Home media card's action, by kind: a file plays, a catalogue entry opens the remembered
   *  episode the way a catalogue Continue-watching tile does, a favourite or Tonight folder opens
   *  itself, a new episode opens its show the way the Library's row does, and a suggestion opens
   *  the dialog the library page opens. */
  // Continue watching plays at once, whatever wrote the card, and the title's detail stands behind
  // the player: closing it always lands on the detail, never back on Home for one kind and on the
  // detail for another.
  const homePlay = (card: HomeCard) => {
    if (card.kind === "remote") { openRemoteCard(card, true); return; }
    if (card.kind === "episode" || card.kind === "discovery" || card.kind === "confirm" || card.kind === "favorite-catalogue" || card.kind === "list-title") return;
    // A catalogue card written from a library file plays that file; without one it has nothing to
    // play and opens its detail instead.
    if (card.kind === "resume-catalogue") {
      // The row names what wrote it: a media-server version plays in its own browser, a library
      // file plays now over the title's detail, and an addon row is pressed by the detail itself.
      // The card names its own source; the progress list is only a fallback, since it holds the
      // newest rows and the Continue watching section pages past them.
      const entry = resume.find((candidate) => candidate.key === card.key);
      const writer = card.remote ?? entry?.remote;
      const stableKey = card.stableKey ?? entry?.stableKey;
      if (writer && !card.path && (!stableKey || stableKey.startsWith("m:"))) {
        openRemoteCard(writer, true);
        return;
      }
      homeOpen(card, true);
      if (card.path) void playLocal(card.title, card.path, card.poster, card.season != null);
      return;
    }
    if (card.kind === "resume-file" && card.identity) homeOpen(card);
    const title = card.kind === "favorite" || card.kind === "recent" || card.kind === "tonight" ? card.label : card.title;
    void playLocal(title, card.path, card.poster, (card.kind === "resume-file" || card.kind === "completed" || card.kind === "recent") && card.season != null);
  };
  /** The source a Continue watching row was last played from, as the progress list names it. */
  const resumeKeyOf = (key: string) => resume.find((candidate) => candidate.key === key)?.stableKey;
  /** `autoplay` is the card's Play: the detail presses Play once its rows arrive. Opening the
   *  card on its own only shows the detail. */
  const homeOpen = (card: HomeCard, autoplay = false) => {
    if (card.kind === "remote") { openRemoteCard(card); return; }
    // A list title opens its detail; a child's card that only a media server holds opens there.
    if (card.kind === "list-title") {
      if (card.remote && !card.local) { openRemoteCard(card.remote); return; }
      openCatalogueDetail({ type: card.type, id: card.id, name: card.name, ...(card.poster ? { poster: card.poster } : {}) });
      return;
    }
    if ((card.kind === "resume-file" || card.kind === "completed" || card.kind === "recent") && card.seriesPath) {
      const name = card.seriesPath.slice(card.seriesPath.lastIndexOf("/") + 1);
      openLocalSeriesAt(card.seriesPath, name, {
        episodePath: card.path,
        ...(card.season != null && card.episode != null ? { episode: { season: card.season, episode: card.episode } } : {}),
      });
      return;
    }
    // A catalogue card opens the shared detail: the same body the libraries use, over this page.
    // Without a catalogue, as in a child's account or the phone without its server, the file opens in its library.
    if (card.kind === "resume-file" && card.identity && openCatalogueDetail({ type: card.identity.type, id: card.identity.id, name: card.title,
      ...(card.poster ? { poster: card.poster } : {}),
      ...(card.season != null && card.episode != null ? { season: card.season, episode: card.episode } : {}) })) return;
    if (card.kind === "favorite" || card.kind === "tonight") {
      if (!card.title || openCatalogueDetail({ type: card.title.type, id: card.title.id, name: card.label, ...(card.poster ? { poster: card.poster } : {}) })) return;
      if (card.itemKind === "folder") { revealInLibrary(card.path); return; }
    }
    if (card.kind === "episode") { openCatalogueDetail({ type: card.type, id: card.metaId, name: card.name, ...(card.poster ? { poster: card.poster } : {}), season: card.season, episode: card.episode }); return; }
    if (card.kind === "discovery") { openCatalogueDetail({ type: card.type, id: card.id, name: card.name, ...(card.poster ? { poster: card.poster } : {}), ...(card.wide ? { background: card.wide } : {}) }); return; }
    if (card.kind === "confirm") { setSuggestionsOpen(true); return; }
    if (card.kind === "favorite-catalogue") { openCatalogueDetail({ type: card.type, id: card.id, name: card.name, ...(card.poster ? { poster: card.poster } : {}) }); return; }
    if (card.kind === "completed" || card.kind === "recent" || card.kind === "resume-file" || card.kind === "favorite" || card.kind === "tonight") {
      const numbers = card.kind === "favorite" || card.kind === "tonight" ? undefined : card;
      navigated.current = true;
      setMenuFor(null);
      setFromFavorites(false);
      setBrowseQuery("");
      setRemoteOpen(false);
      setBrowsePath(parentFolder(card.path));
      openLocalDetail({
        kind: "file",
        path: card.path,
        label: "label" in card ? card.label : card.title,
        season: numbers?.season ?? null,
        episode: numbers?.episode ?? null,
        size: 0,
        modified: "",
        ...(card.poster ? { poster: card.poster } : {}),
        ...(card.wide ? { wide: card.wide } : {}),
      });
      setView("library");
      return;
    }
    if (card.kind !== "resume-catalogue") return;
    openCatalogueDetail({ type: card.type, id: card.id, name: card.name, ...(card.poster ? { poster: card.poster } : {}), ...(!autoplay || card.path || card.pending ? {} : { resume: { ...((card.stableKey ?? resumeKeyOf(card.key)) ? { stableKey: (card.stableKey ?? resumeKeyOf(card.key))! } : {}), ...(card.progress ? { position: card.progress.position } : {}) } }),
      ...(card.season != null && card.episode != null ? { season: card.season, episode: card.episode } : {}) });
  };
  const openDeviceLibrary = () => {
    navigated.current = true;
    dropPersonLayer();
    dropRowLayer();
    setRemoteOpen(false);
    setRemoteTarget(null);
    setLocalSeries(null);
    setLocalFolderView(null);
    goLocalFolder(pocket ? "" : DEVICE_ROOT);
    setView("library");
  };
  const openPocketHere = (here: PocketHere, title: string, poster?: string) => {
    if (here.folder) {
      if (here.episodes !== undefined) { openLocalSeriesAt(here.path, title); return; }
      navigated.current = true;
      goLocalFolder(here.path);
      setView("library");
      return;
    }
    navigated.current = true;
    setMenuFor(null);
    setFromFavorites(false);
    setBrowseQuery("");
    setRemoteOpen(false);
    setBrowsePath(parentFolder(here.path));
    openLocalDetail({
      kind: "file",
      path: here.path,
      label: title,
      season: null,
      episode: null,
      size: 0,
      modified: "",
      ...(poster ? { poster } : {}),
    });
    setView("library");
  };
  const homeShowAll = (target: ShowAllTarget) => {
    navigated.current = true;
    if (target === "downloads") requestView("downloads");
    else if (target === "following") requestView("following");
    else if (target === "resume") requestView("resume");
    else if (target === "library") requestView("library");
    else if (target === "favorites") requestView("favorites");
    else if (target === "confirm") setSuggestionsOpen(true);
    else if (target === "device") openDeviceLibrary();
  };
  /** Opens a remote card's item in the Library's native browser. */
  const openRemoteCard = (card: { libraryId: string; itemId: string; mediaSourceId?: string }, play = false) => {
    navigated.current = true;
    remoteTargetNonce.current += 1;
    setRemoteTarget({ libraryId: card.libraryId, itemId: card.itemId, nonce: remoteTargetNonce.current,
      ...(play ? { play: true, ...(card.mediaSourceId ? { mediaSourceId: card.mediaSourceId } : {}) } : {}) });
    setView("library");
  };
  /** The one shared detail a catalogue title opens: the body the libraries use, over this page.
   *  Rows the catalogue already read for the very selection being opened are handed over, so the
   *  providers are not asked the same question twice. */
  /** Where the section under the shared detail stood when it was opened, and which of its two
   *  scrollers held it: the page itself for Home, a folder or a queue, a box of its own for the
   *  catalogue's grid. The section is unmounted for as long as the detail is up, so this is the
   *  only record of it. */
  const detailReturn = useRef<{ view: View; windowY: number; pane: "catalog" | null; paneY: number; anchor: ReturnType<typeof firstVisibleAnchor> } | null>(null);
  /** The chips the shared detail draws, read for the title it holds rather than for whatever the
   *  panel has selected: a Home card or a favourite opens a title the catalogue never listed. */
  const [detailLinks, setDetailLinks] = useState<SiteLink[]>([]);
  const [detailTrailer, setDetailTrailer] = useState<Trailer | null>(null);
  /** What the shared detail holds: the metadata it drew, the episode it is on, and whether any of
   *  its rows can play. The panel's own selection is another title and never answers for it. */
  const [detailRead, setDetailRead] = useState<{ meta: Meta | null; target: CatalogueDetailTarget; pending: boolean; playable: boolean } | null>(null);
  const [detailSource, setDetailSource] = useState<Stream | null>(null);
  const [detailSourcePicked, setDetailSourcePicked] = useState(false);
  const detailType = catalogueDetail?.type;
  const detailId = catalogueDetail?.id;
  useEffect(() => {
    // Those of the previous title must not be offered while these are read.
    setDetailLinks([]);
    setDetailTrailer(null);
    if (!detailType || !detailId || child) return;
    let live = true;
    void api.links(detailType, detailId, settings.uiLanguage)
      .then((answer) => { if (live) setDetailLinks(answer.links); })
      .catch(() => { if (live) setDetailLinks([]); });
    void api.trailer(detailType, detailId, settings.uiLanguage)
      .then((answer) => { if (live) setDetailTrailer(answer.trailer); })
      .catch(() => { if (live) setDetailTrailer(null); });
    return () => { live = false; };
  }, [detailType, detailId, settings.uiLanguage]);
  /** The saved position of the episode the shared detail is on, shown for the row it has chosen. */
  const detailProgress = useMemo(() => {
    if (!detailRead || !detailSource) return undefined;
    const entry = resume.find((candidate) => candidate.key === `${detailRead.target.type}:${catalogueStreamId(detailRead.target)}`);
    return entry ? { position: entry.position, duration: entry.duration, sourceKey: sourceIdentity(detailSource) } : undefined;
  }, [detailRead, detailSource, resume]);
  /** Where Continue watching left the shared detail's title, whichever source it played from. */
  const detailResumePosition = useMemo(() => {
    if (!catalogueDetail?.resume) return undefined;
    return resume.find((candidate) => candidate.key === `${catalogueDetail.type}:${catalogueStreamId(catalogueDetail)}`)?.position;
  }, [catalogueDetail, resume]);
  const catalogueStartedEpisodeIds = useMemo(() => {
    const seriesId = catalogueDetail?.id;
    const ids = new Set<string>();
    if (!seriesId) return ids;
    for (const entry of resume) {
      if (entry.pending || entry.series?.id !== seriesId) continue;
      ids.add(entry.key);
      ids.add(`${entry.series.id}:${entry.series.season}:${entry.series.episode}`);
    }
    return ids;
  }, [catalogueDetail?.id, resume]);
  /** The episode the shared detail's series opens on: the newest row is either the episode left
   *  half-watched or the next one after a finished episode. */
  const catalogueContinueEpisode = useMemo(() => {
    const seriesId = catalogueDetail?.type === "series" ? catalogueDetail.id : undefined;
    const series = seriesId ? resume.find((entry) => entry.series?.id === seriesId)?.series : undefined;
    return series && series.season >= 0 && series.episode > 0 ? { season: series.season, episode: series.episode } : undefined;
  }, [catalogueDetail?.type, catalogueDetail?.id, resume]);
  /** The source the shared detail's title was last played from, so its row is preselected. */
  const detailResumeStableKey = useMemo(() => {
    if (!detailRead) return undefined;
    return resume.find((candidate) => candidate.key === `${detailRead.target.type}:${catalogueStreamId(detailRead.target)}`)?.stableKey;
  }, [detailRead, resume]);
  /** Starts over: the saved position of the title the shared detail holds is cleared. */
  const clearDetailProgress = async (): Promise<boolean> => {
    if (!detailRead) return false;
    try {
      await api.forgetProgress(`${detailRead.target.type}:${catalogueStreamId(detailRead.target)}`);
      setResume(await api.progressList());
      return true;
    } catch { return false; }
  };
  /** Where the section on the page stands, noted before something covers it or takes its place. */
  const sectionPlace = () => ({
    view, windowY: window.scrollY, pane: view === "catalog" ? "catalog" as const : null, paneY: gridRef.current?.scrollTop ?? 0,
    anchor: view === "catalog" && gridRef.current ? firstVisibleAnchor("catalog", gridRef.current) : null,
  });
  const detailOpener = useRef<ReturnType<typeof namedControl>>(null);
  // The page under the detail draws its cards anew, so the one that opened it is found by its name.
  useEffect(() => {
    const opener = detailOpener.current;
    if (catalogueDetail || !opener) return;
    detailOpener.current = null;
    const frame = window.requestAnimationFrame(() => {
      if (document.activeElement === document.body) opener()?.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [catalogueDetail]);
  /** Drops what was read for the title on screen. The same title opened again, from its own cast say,
   *  keeps it: nothing would read it a second time. */
  const forgetTitleUnless = (next: { type: string; id: string }) => {
    setFollowManaged(null);
    if (catalogueDetail?.type === next.type && catalogueDetail.id === next.id) return;
    setDetailRead(null); setDetailSource(null); setDetailSourcePicked(false);
  };
  const openCatalogueDetail = (
    target: Omit<CatalogueDetailTarget, "type"> & { type: string },
    initialSources?: Stream[],
    options?: { libraryFirst?: boolean; remoteFirst?: boolean; keepStack?: boolean },
  ) => {
    if (target.type !== "movie" && target.type !== "series") return false;
    if (child && !childCatalogue) return false;
    navigated.current = true;
    if (!catalogueDetail) {
      detailReturn.current = sectionPlace();
      detailOpener.current = namedControl(document.activeElement);
      detailStack.current = [];
    } else if (!options?.keepStack) detailStack.current = [];
    pendingCatalogueScroll.current = 0;
    // Nothing the previous title read survives the next one: the episode it was on, the source it
    // selected, the follow it carried and the saved position drawn beside it all belong to it.
    forgetTitleUnless(target);
    setCatalogueDetail({
      ...target,
      type: target.type,
      ...(initialSources ? { initialSources } : {}),
      ...(options?.libraryFirst ? { libraryFirst: true } : {}),
      ...(options?.remoteFirst ? { remoteFirst: true } : {}),
    });
    return true;
  };
  /** Where Search stood when a card took the reader to the Library. Search's own scroll listener
   *  can still hear the offset the browser clamps to as the shorter Library page replaces it, so
   *  the way back keeps its own copy, taken before anything moves. */
  const searchReturnTop = useRef(0);
  const openSearchMember = async (member: import("./types").SearchMember, anchorKey: string, libraryFirst = false) => {
    searchEverywhere.setFocusAnchor(anchorKey);
    searchReturnTop.current = window.scrollY;
    setSearchReturn(null);
    if (member.locator.kind === "catalog") {
      openCatalogueDetail({
        type: member.locator.type,
        id: member.locator.id,
        name: member.title,
        ...(member.poster ? { poster: member.poster } : {}),
      }, undefined, libraryFirst ? { libraryFirst } : undefined);
      return;
    }
    if (member.locator.kind === "remote") {
      setSearchReturn({});
      openRemoteCard({ libraryId: member.locator.libraryId, itemId: member.locator.itemId });
      return;
    }
    setSearchReturn({ folder: parentFolder(member.locator.key) });
    revealInLibrary(member.locator.key);
  };
  const openSearchCanonical = async (
    canonical: NonNullable<import("./types").SearchMemberPage["canonical"]>,
    anchorKey: string,
    libraryFirst = false,
  ) => {
    searchEverywhere.setFocusAnchor(anchorKey);
    setSearchReturn(null);
    openCatalogueDetail(canonical, undefined, libraryFirst ? { libraryFirst } : undefined);
  };
  const focusSearchAnchor = () => {
    const anchor = searchEverywhere.focusAnchor;
    if (!anchor) return;
    const card = [...document.querySelectorAll<HTMLElement>("[data-search-card]")]
      .find((candidate) => (candidate.dataset.memberKeys ?? "").split(" ").includes(anchor));
    card?.focus({ preventScroll: true });
  };
  // The section switch chases the offset recorded for Search, and leaving for the Library already
  // recorded the clamped top there; the position taken when the card was opened is the one meant.
  const returnToSearch = () => {
    scrollByView.current.search = searchReturnTop.current;
    setSearchReturn(null);
    setView("search");
    window.requestAnimationFrame(() => window.requestAnimationFrame(focusSearchAnchor));
  };
  /** The one way out of the shared detail: the breadcrumb's Back, the menu, and anything else
   *  that asks for the page the detail was drawn over. */
  const closeCatalogueDetail = () => {
    dropRowLayer();
    detailStack.current = [];
    pendingCatalogueScroll.current = null;
    setCatalogueDetail(null);
    setDetailSource(null); setFollowManaged(null);
  };
  const resetLibraryForAddress = () => {
    navigated.current = true;
    dropPersonLayer();
    dropRowLayer();
    if (catalogueDetail) closeCatalogueDetail();
    setAddressTitle(null);
    setSearchReturn(null);
    scrollByView.current.library = 0;
    folderScroll.forget();
    resetLibrary();
    setRemoteOpen(false);
  };
  const showAddressPage = (target: View, address: AddressWithPlace, direct: boolean) => {
    if (direct) openViewNow(target);
    else requestViewRef.current(target, placed.current ? undefined : finishPlacementRequest);
    if (target === "lists") setListsOpen(address.list ?? null);
    else if (target === "resume") {
      if (address.filter) setResumeFilter(address.filter);
    } else if (target === "favorites") {
      if (address.filter) setFavoritesFilter(address.filter);
    }
  };
  const applyOpenAddress = (address: OpenAddress): boolean => {
    if (!session || playerOpen) return false;
    addressOutcome.current = null;
    if (address.kind !== "avatar") setAvatarPickerOpen(false);
    if (address.kind === "view") {
      if (address.view === "home" && !buildKnown) return false;
      if (viewAllowed(address.view, {
        role: session.role,
        child,
        childCatalogue,
        restricted: buildKnown ? restricted : undefined,
        pocket,
        accountChild,
      })) {
        showAddressPage(address.view, address, false);
        addressOutcome.current = { kind: "view", view: address.view };
      } else addressOutcome.current = { kind: "done" };
      return true;
    }
    if (address.kind === "settings") {
      if (address.section && !buildKnown) return false;
      if (address.section && !child && visibleSettingsSections({
        admin: session.role === "admin",
        restricted,
      }).some((section) => section.id === address.section)) openSettingsSection(address.section);
      requestViewRef.current("settings", placed.current ? undefined : finishPlacementRequest);
      addressOutcome.current = { kind: "view", view: "settings" };
      return true;
    }
    if (address.kind === "title") {
      if (address.under === "home" && !buildKnown) return false;
      dropPersonLayer();
      dropRowLayer();
      const under = address.under && (address.under !== "home" || buildKnown) && viewAllowed(address.under, {
        role: session.role,
        child,
        childCatalogue,
        restricted: buildKnown ? restricted : undefined,
        pocket,
        accountChild,
      }) ? address.under : undefined;
      if (under) showAddressPage(under, address, true);
      else if (view === "library") {
        scrollByView.current.library = 0;
        folderScroll.forget();
        resetLibrary();
        setRemoteOpen(false);
      }
      setAddressTitle(null);
      const opened = openCatalogueDetail({
        type: address.type,
        id: address.id,
        name: address.id,
        ...(address.season !== undefined ? { season: address.season } : {}),
        ...(address.episode !== undefined ? { episode: address.episode } : {}),
      });
      if (opened) setAddressTitle({ type: address.type, id: address.id });
      if (opened && under) {
        detailReturn.current = {
          ...sectionPlace(), view: under, windowY: 0, pane: null, paneY: 0, anchor: null,
        };
      }
      addressOutcome.current = opened
        ? { kind: "title", type: address.type, id: address.id, ...(under ? { under } : {}) }
        : { kind: "done" };
      return true;
    }
    if (address.kind === "party") {
      if (!buildKnown) return false;
      partyAddressRef.current?.();
      addressOutcome.current = { kind: "done" };
      return true;
    }
    if (address.kind === "avatar") {
      if (!buildKnown) return false;
      if (!restricted) setAvatarPickerOpen(true);
      addressOutcome.current = { kind: "done" };
      return true;
    }
    resetLibraryForAddress();
    addressOutcome.current = { kind: "library" };
    const mine = ++addressRow.current;
    if (address.kind === "item") {
      openRemoteCard({ libraryId: address.libraryId, itemId: address.itemId });
      return true;
    }
    if (address.kind === "file") {
      const folder = parentFolder(address.path);
      setBrowsePath(folder);
      setView("library");
      void libraryRow(address.path).then((row) => {
        if (mine !== addressRow.current || row?.kind !== "file" || viewRef.current !== "library" || libraryPlace.current?.browsePath !== folder) return;
        openLocalDetail(row);
      });
      return true;
    }
    setBrowsePath(address.path);
    setView("library");
    void libraryRow(address.path).then((row) => {
      if (mine !== addressRow.current || row?.kind !== "folder" || row.match !== "matched" || row.titleType !== "series"
        || viewRef.current !== "library" || libraryPlace.current?.browsePath !== address.path) return;
      openLocalSeriesAt(row.path, row.name, { row });
    });
    return true;
  };
  openAddressRef.current = applyOpenAddress;
  useEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<unknown>).detail;
      if (typeof detail !== "string") return;
      const address = readOpenAddress(detail);
      if (!address) return;
      pendingOpenAddress.current = address;
      if (!sessionRef.current || !openAddressRef.current(address)) return;
      pendingOpenAddress.current = null;
      const cleaned = withoutOpenAddress(location.href);
      if (cleaned !== location.href) history.replaceState(history.state, "", cleaned);
    };
    window.addEventListener("stremio-offline-open", onOpen);
    window.addEventListener("stremio-offline-sidebar", toggleSidebar);
    return () => {
      window.removeEventListener("stremio-offline-open", onOpen);
      window.removeEventListener("stremio-offline-sidebar", toggleSidebar);
    };
  }, []);
  useEffect(() => {
    if (session === null) {
      markPlaced();
      return;
    }
    if (!session) return;
    if (session.mustChangePassword || session.twoFactorSetupRequired) {
      markPlaced();
      return;
    }
    if (startupViewAddress.current) return;
    const queued = pendingOpenAddress.current;
    if (queued) {
      placementRequestDone.current = false;
      if (!openAddressRef.current(queued)) return;
      pendingOpenAddress.current = null;
      const cleaned = withoutOpenAddress(location.href);
      if (cleaned !== location.href) history.replaceState(history.state, "", cleaned);
      settleInitialAddress();
      return;
    }
    const cleaned = withoutOpenAddress(location.href);
    if (cleaned === location.href) {
      markPlaced();
      return;
    }
    const address = readOpenAddress(location.search);
    if (address?.kind === "view" && (address.view === "following" || address.view === "downloads")) {
      placement.current = { kind: "view", view: address.view };
      placementRequestDone.current = false;
      history.replaceState(history.state, "", cleaned);
      requestViewRef.current(address.view, finishPlacementRequest);
      setPlacementCheck((value) => value + 1);
      return;
    }
    placementRequestDone.current = false;
    if (address && !openAddressRef.current(address)) return;
    history.replaceState(history.state, "", cleaned);
    if (address) settleInitialAddress();
    else markPlaced();
  }, [session === null ? null : session?.username, session?.mustChangePassword, session?.twoFactorSetupRequired, buildKnown, playerOpen]);
  useEffect(() => {
    if (!addressTitle) return;
    if (!catalogueDetail || catalogueDetail.type !== addressTitle.type || catalogueDetail.id !== addressTitle.id) {
      setAddressTitle(null);
      return;
    }
    if (!detailRead || detailRead.target.type !== addressTitle.type || detailRead.target.id !== addressTitle.id) return;
    const name = detailRead.meta?.name.trim();
    if (!name) return;
    setCatalogueDetail((current) => current && current.type === addressTitle.type && current.id === addressTitle.id
      ? { ...current, name } : current);
    setAddressTitle(null);
  }, [addressTitle, catalogueDetail?.type, catalogueDetail?.id, detailRead]);
  /** The title on screen, with the episode the detail last reported written over the one it was
   *  opened on. Back restores that episode; a film has none, so its target is stored as it is. */
  const detailOnScreen = () => {
    if (!catalogueDetail) return null;
    const read = detailRead;
    if (!read || read.target.type !== catalogueDetail.type || read.target.id !== catalogueDetail.id) return catalogueDetail;
    if (read.target.season == null && read.target.episode == null && read.target.videoId == null) return catalogueDetail;
    return {
      ...catalogueDetail,
      season: read.target.season,
      episode: read.target.episode,
      videoId: read.target.videoId,
      episodeTitle: read.target.episodeTitle,
    };
  };
  /** A similar title opened from the one on screen. Back returns here, with its episode and scroll. */
  const openRelatedTitle = (title: { type: "movie" | "series"; id: string; name: string; poster?: string }, options?: { remoteFirst?: boolean }) => {
    const current = detailOnScreen();
    if (current) {
      if (detailStack.current.length >= 10) detailStack.current.shift();
      detailStack.current.push({ kind: "title", target: current, scrollTop: readDetailScroll() });
    }
    openCatalogueDetail({
      type: title.type, id: title.id, name: title.name, ...(title.poster ? { poster: title.poster } : {}),
    }, undefined, { keepStack: true, ...(options?.remoteFirst ? { remoteFirst: true } : {}) });
  };
  const openRow = (row: TitleRow, source?: Pick<CatalogueDetailTarget, "type" | "id">) => {
    const current = detailOnScreen();
    const title = current ?? source;
    if (!title) return;
    rowRestoreScroll.current = undefined;
    pendingRowReturn.current = null;
    setRowLayer({
      row,
      source: { type: title.type, id: title.id },
      ...(current?.name ? { sourceName: current.name } : {}),
      ...(current?.remoteFirst ? { remoteFirst: true } : {}),
      ...(current ? { catalogue: true as const, detailScroll: readDetailScroll() } : {}),
    });
  };
  const openTitleFromRow = (title: { type: "movie" | "series"; id: string; name: string; poster?: string }) => {
    const layer = rowLayer;
    if (!layer) return;
    const under = detailOnScreen();
    const scrollTop = layer.detailScroll ?? 0;
    const rowView = document.querySelector<HTMLElement>("main > .addon-row-view");
    const rowScroll = captureScroll(rowView ?? document.querySelector("main") ?? document);
    openCatalogueDetail({ type: title.type, id: title.id, name: title.name, ...(title.poster ? { poster: title.poster } : {}) },
      undefined, { keepStack: true, ...(layer.remoteFirst ? { remoteFirst: true } : {}) });
    if (under) {
      if (detailStack.current.length >= 10) detailStack.current.shift();
      detailStack.current.push({ kind: "title", target: under, scrollTop });
    }
    if (detailStack.current.length >= 10) detailStack.current.shift();
    detailStack.current.push({ kind: "row", row: layer, scroll: rowScroll });
    rowRestoreScroll.current = undefined;
    setRowLayer(null);
  };
  const backFromRowLayer = () => {
    const layer = rowLayer;
    if (!layer) {
      dropRowLayer();
      return;
    }
    pendingRowReturn.current = layer.catalogue ? layer.detailScroll ?? 0 : null;
    setRowLayer(null);
  };
  const showCatalogueFromStack = (entry: { target: CatalogueDetailState; scrollTop: number }) => {
    pendingCatalogueScroll.current = entry.scrollTop;
    forgetTitleUnless(entry.target);
    setCatalogueDetail(entry.target);
  };
  const backFromCatalogueDetail = () => {
    const previous = detailStack.current.pop();
    if (!previous) { closeCatalogueDetail(); return; }
    if (previous.kind === "title") {
      showCatalogueFromStack(previous);
      return;
    }
    if (previous.kind === "row") {
      const next = detailStack.current[detailStack.current.length - 1];
      if (next?.kind === "title") {
        detailStack.current.pop();
        showCatalogueFromStack(next);
      } else {
        closeCatalogueDetail();
      }
      setPersonLayer(null);
      rowRestoreScroll.current = snapshotScrollTop(previous.scroll);
      setRowLayer(previous.row);
      return;
    }
    const next = detailStack.current[detailStack.current.length - 1];
    if (next?.kind === "title") {
      detailStack.current.pop();
      showCatalogueFromStack(next);
    } else {
      closeCatalogueDetail();
    }
    setRowLayer(null);
    personRestoreScroll.current = snapshotScrollTop(previous.scroll);
    setPersonLayer(previous.person);
  };
  /** A name from the cast row: leave whichever detail is covering the page, then search for it. */
  const searchPersonByName = (name: string) => {
    setPersonNameSearch(name);
    closeLocalDetail();
    if (!buildInfo?.searchEverywhere) {
      navigated.current = true;
      if (catalogueDetail) closeCatalogueDetail();
      if (view !== "catalog") {
        setRemoteTarget(null);
        setSearchReturn(null);
        setView("catalog");
      }
      live.cancel();
      setSearch(name);
      actOnSearch(name);
      setSubmittedQuery(name);
      return;
    }
    openSearch(name);
  };
  const openPersonLayer = (person: { id: number; name: string }, extra?: { fromTitle?: string; backLabel?: string }) => {
    setPersonNameSearch(null);
    personPageSnapshot.current = captureScroll();
    personRestoreScroll.current = undefined;
    pendingPersonPageRestore.current = false;
    setPersonLayer({ id: person.id, name: person.name, ...extra });
  };
  const searchPerson = (person: { name: string; id?: number }, fromTitle?: string) => {
    if (person.id) {
      openPersonLayer({ id: person.id, name: person.name }, fromTitle ? { fromTitle } : undefined);
      return;
    }
    searchPersonByName(person.name);
  };
  /** A query the viewer typed on the person page: the same search as the Search page, and no
   *  name-search notice, because they wrote the words themselves. */
  const searchTypedText = (query: string) => {
    const text = query.trim();
    if (!text) return;
    if (buildInfo?.searchEverywhere) {
      openSearch(text);
      return;
    }
    dropPersonLayer();
    closeLocalDetail();
    navigated.current = true;
    if (catalogueDetail) closeCatalogueDetail();
    if (view !== "catalog") {
      setRemoteTarget(null);
      setSearchReturn(null);
      setView("catalog");
    }
    live.cancel();
    setSearch(text);
    actOnSearch(text);
    setSubmittedQuery(text);
  };
  /** Forward puts a section and what lies over it back together, so the section keeps its layers. */
  const keepLayers = useRef(false);
  useEffect(() => {
    if (keepLayers.current) { keepLayers.current = false; return; }
    dropPersonLayer();
    dropRowLayer();
  }, [view]);
  const layerScroll = (selector: string) => {
    const layer = document.querySelector<HTMLElement>(selector);
    return layer ? snapshotScrollTop(captureScroll(layer)) : 0;
  };
  const panelEpisode = Boolean(selected?.videos?.length && selectedVideo && !episodesOpen);
  /** The place the device's Forward returns to: the section, the folder or title open in it, and
   *  every detail, person or row drawn over it. */
  usePagePlace("app", JSON.stringify([
    view, view === "library" ? [browsePath, localDetail?.item.path, openSeries?.id, localFolderView] : null,
    view === "catalog" ? [selected?.id, panelEpisode] : null,
    catalogueDetail && [catalogueDetail.type, catalogueDetail.id], detailStack.current.length,
    personLayer?.id, rowLayer && [rowLayer.source.id, rowLayer.row.kind, rowLayer.row.name],
  ]), () => ({
    view, section: catalogueDetail ? detailReturn.current : sectionPlace(), searchReturn, browsePath, fromFavorites, localDetail, openSeries, localSeries, localSeriesSeason, localFolderView,
    listTop: localDetail ? localDetailScroll.current : browseScrollRef.current?.scrollTop ?? 0,
    panel: selected && (selectedSummary ?? selected), panelEpisode,
    detail: detailOnScreen(), detailTop: readDetailScroll(), stack: [...detailStack.current],
    person: personLayer, personTop: personLayer ? layerScroll("main > .person-view") : 0,
    row: rowLayer, rowTop: rowLayer ? layerScroll("main > .addon-row-view") : 0,
  }), (place) => {
    if (child && (!narrowViewAllowed(place.view) || (place.detail && !childCatalogue))) return;
    navigated.current = true;
    openViewTicket.current += 1;
    setMenuFor(null);
    if (place.view !== view) {
      keepLayers.current = true;
      setView(place.view);
    }
    setSearchReturn(place.searchReturn);
    if (place.view === "library") {
      pendingLocalFocus.current = null;
      pendingSeriesFocus.current = null;
      setBrowseQuery("");
      setFromFavorites(place.fromFavorites);
      if (place.browsePath !== browsePath) {
        folderScroll.arrive(place.browsePath, place.listTop);
        setBrowsePath(place.browsePath);
      }
      setLocalSeries(place.localSeries);
      setLocalSeriesSeason(place.localSeriesSeason);
      setLocalFolderView(place.localFolderView);
      setOpenSeries(place.openSeries);
      if (place.localDetail && !localDetail) {
        openLocalDetail(place.localDetail.item);
        // The listing under it was not on the page, so it could not say where it stands.
        if (place.view !== view || place.browsePath !== browsePath) localDetailScroll.current = place.listTop;
      }
      else setLocalDetail(place.localDetail);
    }
    if (place.view === "catalog" && place.panel) {
      if (selected?.id !== place.panel.id) void openMeta(place.panel);
      else if (place.panelEpisode && selectedVideo) setEpisodesOpen(false);
    }
    if (place.detail) {
      if (!catalogueDetail) detailReturn.current = place.view === view ? sectionPlace() : place.section;
      if (catalogueDetail?.type !== place.detail.type || catalogueDetail.id !== place.detail.id) {
        showCatalogueFromStack({ target: place.detail, scrollTop: place.detailTop });
      }
    } else {
      if (catalogueDetail) closeCatalogueDetail();
      if (place.view !== view) detailReturn.current = place.section;
    }
    if (place.person && !personLayer) personPageSnapshot.current = captureScroll();
    pendingPersonPageRestore.current = false;
    personRestoreScroll.current = place.person ? place.personTop : undefined;
    setPersonLayer(place.person);
    pendingRowReturn.current = null;
    rowRestoreScroll.current = place.row ? place.rowTop : undefined;
    setRowLayer(place.row);
    detailStack.current = [...place.stack];
  });
  useEffect(() => {
    if (personLayer) return;
    if (!pendingPersonPageRestore.current) return;
    pendingPersonPageRestore.current = false;
    const snapshot = personPageSnapshot.current;
    if (!snapshot) return;
    restoreScroll(snapshot);
    const handle = requestAnimationFrame(() => restoreScroll(snapshot));
    return () => cancelAnimationFrame(handle);
  }, [personLayer]);
  useEffect(() => {
    if (rowLayer || pendingRowReturn.current == null) return;
    const top = pendingRowReturn.current;
    pendingRowReturn.current = null;
    const apply = () => applyDetailScroll(top);
    apply();
    const handle = requestAnimationFrame(apply);
    return () => cancelAnimationFrame(handle);
  }, [rowLayer]);
  // What was watched or followed on a title changes the page under it.
  const detailOverFollowing = useRef(false);
  useEffect(() => {
    if (!catalogueDetail && detailOverFollowing.current) void loadFollows();
    detailOverFollowing.current = catalogueDetail !== null && view === "following";
  }, [catalogueDetail === null, view]);
  // Back on the section the detail covered, its position is given back. The listing is read again
  // as the section mounts, so the offset is chased for as long as it may still be filling.
  useEffect(() => {
    if (catalogueDetail) return;
    const saved = detailReturn.current;
    if (!saved) return;
    detailReturn.current = null;
    // The menu asked for another section: that one restores its own position, or starts at the top.
    if (saved.view !== view) return;
    restoringScroll.current = true;
    const started = performance.now();
    const deadline = started + 1500;
    let handle = 0;
    let quiet = 0;
    const apply = () => {
      const pane = saved.pane === "catalog" ? gridRef.current : null;
      const card = saved.anchor && pane?.querySelector<HTMLElement>(`[data-catalog-key="${CSS.escape(saved.anchor.key)}"]`);
      const wanted = pane && card && saved.anchor
        ? pane.scrollTop + toCssPx(card.getBoundingClientRect().top - pane.getBoundingClientRect().top - saved.anchor.offset)
        : saved.paneY;
      if (pane) pane.scrollTop = wanted;
      window.scrollTo(0, saved.windowY);
      // One assignment that sticks is not a settled page: Safari can still move the list as the
      // remounted layout finishes, so the title is held until it has stayed put for a while.
      const settled = (!saved.pane || (pane !== null && Math.abs(pane.scrollTop - wanted) <= 1)) && Math.abs(window.scrollY - saved.windowY) <= 1;
      const stillAt = settled && (!card || !saved.anchor || !pane
        || Math.abs(toCssPx(card.getBoundingClientRect().top - pane.getBoundingClientRect().top) - toCssPx(saved.anchor.offset)) <= 1);
      quiet = stillAt ? quiet + 1 : 0;
      const now = performance.now();
      if (now < deadline && (quiet < 8 || now - started < 400)) { handle = requestAnimationFrame(apply); return; }
      restoringScroll.current = false;
    };
    handle = requestAnimationFrame(apply);
    const stop = () => { cancelAnimationFrame(handle); restoringScroll.current = false; };
    for (const event of ["wheel", "touchstart", "keydown"]) window.addEventListener(event, stop, { passive: true, once: true });
    return () => {
      stop();
      for (const event of ["wheel", "touchstart", "keydown"]) window.removeEventListener(event, stop);
    };
  }, [catalogueDetail, view]);
  // Every title starts at the top; Back puts the previous title's own scroll back.
  useEffect(() => {
    const top = pendingCatalogueScroll.current;
    if (top == null || !catalogueDetail) return;
    pendingCatalogueScroll.current = null;
    applyDetailScroll(top);
    const handle = requestAnimationFrame(() => applyDetailScroll(top));
    return () => cancelAnimationFrame(handle);
  }, [catalogueDetail]);
  /** The way into the full detail for whatever the panel holds: its title, the episode it is on,
   *  the row it picked and, once the panel has read them, its own metadata and rows. */
  const openSelectedDetail = () => {
    if (!selected || (selected.type !== "movie" && selected.type !== "series")) return;
    openCatalogueDetail({
      type: selected.type, id: selected.id, name: selected.name,
      ...(selected.poster ? { poster: selected.poster } : {}),
      ...listedArt(selectedSummary),
      ...(selectedVideo?.season != null ? { season: selectedVideo.season } : {}),
      ...(selectedVideo?.episode != null ? { episode: selectedVideo.episode } : {}),
      ...(selectedVideo?.id != null ? { videoId: String(selectedVideo.id) } : {}),
      // An automatic panel pick is not a viewer decision: the shared detail must be free to use
      // the title's saved source. A source they chose or played explicitly keeps its precedence.
      ...(selectedStream && pickedRef.current ? { initialSource: selectedStream } : {}),
      // The panel's own read is handed over only once it has landed: before that the shared
      // detail reads the metadata itself rather than opening half empty.
      ...(metaLoading ? {} : { initialMeta: selected }),
      // An empty list with an addon that failed is no answer: the detail asks again and can say so.
    }, sourcesComplete && (streams.length > 0 || !sourcesFailed) ? streams : undefined);
  };
  /** The subject a catalogue queue call is proved against, built the way the panel builds it. An
   *  episode's numbering has to travel with its own video: a series is never queued as a film, and
   *  a film carries the year the catalogue named, which is what names its folder. */
  const catalogueMedia = (detail: CatalogueDetailTarget): Record<string, unknown> => {
    const read = detailRead && detailRead.target.type === detail.type && detailRead.target.id === detail.id ? detailRead.meta : null;
    const release = read ?? detail.initialMeta;
    const year = Number(String(release?.releaseInfo ?? release?.year ?? "").slice(0, 4)) || 0;
    const art = detailArt(detail, release);
    return detail.type === "movie"
      ? { kind: "movie", title: detail.name, ...(year ? { year } : {}), id: detail.id, metaType: detail.type, ...art }
      : { kind: "episode", title: detail.name, id: detail.id, metaType: detail.type, ...art,
        ...(detail.season != null ? { season: detail.season } : {}), ...(detail.episode != null ? { episode: detail.episode } : {}) };
  };
  const openCatalogueDownload = (detail: CatalogueDetailTarget, stream: Stream, preferred: boolean) => {
    if (!catalogueSaveNamesTitle(detail)) return;
    const media = catalogueMedia(detail);
    setBulkDownload({
      label: detail.episodeTitle ? `${detail.name} · ${detail.episodeTitle}` : detail.name,
      title: detail.name,
      type: detail.type,
      episodes: [detail.type === "movie"
        ? { id: detail.id }
        : { id: detail.videoId!, season: detail.season, episode: detail.episode, ...(detail.episodeTitle ? { title: detail.episodeTitle } : {}) }],
      media,
      ...(isDeviceStream(stream) ? {} : { exactSource: { stream, label: streamLabel(stream), preferred, queueable: canQueue(stream, settings.realDebridConfigured) } }),
      detail,
    });
  };
  const queueCatalogueStream = async (detail: CatalogueDetailTarget, stream: Stream, target?: SaveTarget) => {
    if (!canQueue(stream, settings.realDebridConfigured)) return false;
    try {
      const job = await api.download(detail.name, stream, catalogueMedia(detail), target);
      setScanEpoch((value) => value + 1);
      notify(t(job.status === "waiting" ? "downloads.waitingDebrid" : "downloads.queued"));
      await loadDownloads();
      return true;
    } catch (error) { fail(error); return false; }
  };
  const submitCatalogueSave = async (request: NonNullable<typeof catalogueSave>, target?: SaveTarget) => {
    if (!canQueue(request.stream, settings.realDebridConfigured)) return false;
    try {
      await api.download(request.title, request.stream, request.media, target);
      setScanEpoch((value) => value + 1);
      notify(t("downloads.queued"));
      await loadDownloads();
      return true;
    } catch (error) { fail(error); return false; }
  };
  /** A title the account owns is saved from its own path; anything else is the source itself. */
  const downloadCatalogueStream = async (detail: CatalogueDetailTarget, stream: Stream) => {
    if (!stream.playable || stream.kind === "online") return false;
    try {
      if (stream.localPath) {
        const filename = await saveToDevice({ path: stream.localPath });
        notify(savedText(filename));
        return true;
      }
      const filename = await saveToDevice({
        title: detail.name, stream, media: catalogueMedia(detail),
        ...(detail.videoId ? { videoId: detail.videoId } : {}),
        ...(detail.episodeTitle ? { episodeTitle: detail.episodeTitle } : {}),
      });
      notify(savedText(filename, true));
      return true;
    } catch (error) { fail(error); return false; }
  };
  /** Plays the row the shared detail selected: a file the account owns plays as itself, and every
   *  other row travels under the detail's own title and episode. The browse panel's selection --
   *  the title it shows, the episode and source it picked -- is never moved by it. */
  /** The title a file was opened as, when the detail behind it knows one the file is not bound to. */
  const [localNamed, setLocalNamed] = useState<{ path: string; title: LiveTitle | null } | null>(null);
  const playCatalogueDetail = (stream: Stream, target: CatalogueDetailTarget, fromBeginning: boolean, startAt?: number, keepProvider = detailSourcePicked || Boolean(target.initialSource && sourceIdentity(target.initialSource) === sourceIdentity(stream))) => {
    endShuffle();
    const anchor = { kind: "catalog" as const, key: `${target.type}:${target.id}` };
    if (isLocalStream(stream) && stream.localPath) {
      setDetailPlaying(null);
      setLocalNamed({ path: stream.localPath, title: targetTitle(target) });
      void playLocal(detailPlaybackTitle(target), stream.localPath, target.poster, target.season != null, anchor, fromBeginning, undefined, undefined, false, startAt);
      return;
    }
    // A library file of the previous playback is not what is playing now, and its title, poster
    // and next-file context have no business in this player.
    setLocalStream(null); setLocalTitle(""); setLocalEpisode(false); setLocalFromBeginning(false); setLocalPoster(undefined);
    // The identity the player is identified by, so its own list can switch versions while it runs:
    // a detail's play is a catalogue play, whichever panel happens to be open behind it.
    setPlayingCatalogue({ type: target.type, id: catalogueStreamId(target) });
    setStartAtSeconds(undefined);
    setDetailPlaying({ target, stream, keepProvider, subtitles: [], title: detailPlaybackTitle(target), ...(fromBeginning ? { fromBeginning: true } : {}) });
    // The detail is the subject of the play: the header names its own title and episode, the star
    // and the progress store read its own identity, and the source list offers its own rows.
    openPlayer(anchor, { title: detailPlaybackTitle(target), ...(target.poster ? { poster: target.poster } : {}), episode: target.season != null, key: `${target.type}:${catalogueStreamId(target)}` });
  };
  /** The episode after the one the shared detail is playing, from the detail's own read: the
   *  panel's list belongs to whatever it has selected and never answers for another title. */
  const nextDetailEpisode = useMemo(() => {
    const videos = detailRead?.meta?.videos;
    if (!detailPlaying || !videos?.length) return null;
    const target = detailPlaying.target;
    const ordered = orderedVideos(videos);
    const index = ordered.findIndex((video) => (target.videoId && String(video.id) === String(target.videoId))
      || (target.season != null && target.episode != null && video.season === target.season && video.episode === target.episode));
    return index >= 0 ? ordered[index + 1] ?? null : null;
  }, [detailPlaying, detailRead?.meta?.videos]);
  const detailEpisodeTarget = (episode: Video): CatalogueDetailTarget => ({
    type: detailPlaying!.target.type, id: detailPlaying!.target.id, name: detailPlaying!.target.name,
    ...(detailPlaying!.target.poster ? { poster: detailPlaying!.target.poster } : {}),
    ...(episode.season != null ? { season: episode.season } : {}),
    ...(episode.episode != null ? { episode: episode.episode } : {}),
    ...(episode.id != null ? { videoId: String(episode.id) } : {}),
    ...(episode.title || episode.name ? { episodeTitle: episode.title || episode.name } : {}),
  });
  // The next episode's rows are read while this one plays, so the countdown meets a list already
  // there. A local file or a media server answers for its own episode, and asks for nothing here.
  useEffect(() => {
    if (!playerOpen || !detailPlaying || !nextDetailEpisode?.id) return;
    if (isLocalStream(detailPlaying.stream) || isRemoteStream(detailPlaying.stream)) return;
    const target = detailEpisodeTarget(nextDetailEpisode);
    const id = catalogueStreamId(target);
    const promise = episodeSources(target.type, id);
    void promise.catch(() => undefined);
    detailNextPrefetchRef.current = { id, at: Date.now(), promise };
  }, [playerOpen, detailPlaying?.target.videoId, detailPlaying?.target.season, detailPlaying?.target.episode, detailPlaying?.stream.sourceId, nextDetailEpisode?.id, prefetchRound]);
  /** Plays on from the shared detail: the next episode's own sources are read, and the row that is
   *  playing is picked again where that episode has it too. */
  const playNextDetailEpisode = async () => {
    const playing = detailPlaying;
    const episode = nextDetailEpisode;
    if (!playing || !episode?.id || nextBusyRef.current) return false;
    nextBusyRef.current = true; setNextBusy(true);
    const target = detailEpisodeTarget(episode);
    const id = catalogueStreamId(target);
    try {
      const current = playing.stream;
      const libraryId = isRemoteStream(current) ? current.remoteItem?.libraryId : undefined;
      const prefetched = freshPrefetch(detailNextPrefetchRef.current);
      const stale = () => !playerOpenRef.current || detailStreamRef.current !== current;
      if (libraryId) {
        const versions = await api.remoteLibraryStreams(libraryId, target.type, id, undefined, target.name);
        const wanted = current.name?.trim();
        const match = wanted && versions.find((row) => row.playable && row.provider === current.provider && row.name?.trim() === wanted);
        if (!match || stale()) return false;
        playCatalogueDetail(match, target, false, undefined, playing.keepProvider);
        return true;
      }
      const includeLocal = !playing.keepProvider && (sortRuleId(defaultStreamSort) ?? sortRuleId(homeStreamSort));
      const [answer, localRows] = await Promise.all([
        prefetched?.id === id ? prefetched.promise.catch(() => episodeSources(target.type, id)) : episodeSources(target.type, id),
        includeLocal ? api.localStreams(target.type, id).then((rows) => rows.filter(isLocalStream)).catch(() => []) : [],
      ]);
      if (stale()) return false;
      let nextStreams = answer.streams;
      if (playing.keepProvider && current.addonKey && !nextStreams.some((row) => row.addonKey === current.addonKey)) {
        const again = await loadStreamPart(target.type, id, { key: current.addonKey, name: current.addonName ?? "" });
        if (stale()) return false;
        nextStreams = [...nextStreams, ...again];
      }
      const preferred = playbackPreferences.audioLanguage ?? (current ? streamLanguages(current, metaLanguage)[0] : undefined) ?? settings.audioLanguage;
      const nextStream = pickNextEpisodeStream(nextStreams, current, preferred, addonPriority, metaLanguage, defaultStreamSort, localRows, playing.keepProvider, homeStreamSort);
      if (!nextStream?.playable) return false;
      playCatalogueDetail(nextStream, target, false, undefined, playing.keepProvider);
      return true;
    } catch { return false; }
    finally { nextBusyRef.current = false; setNextBusy(false); }
  };

  /** Opens what the others watch, as this account has it. Whatever played here stops first: the
   *  film of a minute ago must not go on behind the one being looked up. */
  const [partyOpening, setPartyOpening] = useState(0);
  const openForParty = async (own: PartyTitle, source?: string) => {
    const { title } = own;
    setAlternative(null);
    if (title.kind === "title" && nextDetailEpisode && playerOpen && detailPlaying
      && sameTitle(targetTitle(detailEpisodeTarget(nextDetailEpisode)), title) && await playNextDetailEpisode()) return;
    stopPlayback();
    if (title.kind === "file") { void playLocal(own.name, title.path, own.poster, Boolean(own.episode)); return; }
    if (title.kind === "remote") {
      setCatalogueDetail(null);
      openRemoteCard({ libraryId: title.libraryId, itemId: title.itemId }, true);
      return;
    }
    // Opened afresh, so an episode of the show already on screen starts as well.
    setPartyOpening((value) => value + 1);
    openCatalogueDetail({ type: title.type, id: title.id, name: own.name, ...(own.poster ? { poster: own.poster } : {}),
      ...(title.season !== undefined ? { season: title.season, episode: title.episode! } : {}), resume: source ? { stableKey: source } : {} });
  };

  /** Whether the player's own Sources panel is open. The panel and the detail's chooser read the
   *  same groups; recovery can also read them on demand while this stays closed. */
  const [playerSourcesOpen, setPlayerSourcesOpen] = useState(false);
  /** The playing title's other sources: the viewer's copies, the libraries and the addons. Read
   *  when the panel opens or recovery needs a fresh source, only for the title being played. */
  const playingSources = useLibrarySources({
    scope: `player:${playingCatalogue ? `${playingCatalogue.type}:${playingCatalogue.id}` : "-"}`,
    open: !child && playerOpen && playerSourcesOpen,
    catalogue: child ? null : playingCatalogue,
    libraries: null,
    localCopies: true,
  });
  /** The same state for the second player, which is opened on one row of a title beside the
   *  first: its own identity, its own groups, and the same single intent that reads them. */
  const [alternativeSourcesOpen, setAlternativeSourcesOpen] = useState(false);
  const alternativeSources = useLibrarySources({
    scope: `alternative:${alternative?.catalogue ? `${alternative.catalogue.type}:${alternative.catalogue.id}` : "-"}`,
    open: !child && alternativeSourcesOpen,
    catalogue: child ? null : alternative?.catalogue ?? null,
    libraries: null,
    localCopies: true,
  });

  /** The catalogue identity the player is identified by: the title playback started on, and an
   *  episode the exact video on screen. An identified library file plays under the same identity
   *  as the catalogue row of its title, so a local row never loses it. */
  const playbackCatalogueRef = (): { type: "movie" | "series"; id: string } | null => playingCatalogue;
  /** Handing the player another source of the same title: it starts through the ordinary play
   *  path at the position it was chosen at, and the title's own progress is left untouched. */
  const switchPlaybackSource = async (stream: Stream, positionSeconds: number | undefined): Promise<void> => {
    const ref = playbackCatalogueRef();
    if (!ref) throw new Error(t("player.noOtherSource"));
    playbackReturn.current = capturePlaybackReturn({ kind: "catalog", key: `${ref.type}:${ref.id}` });
    pickedRef.current = true; viewerChoseSourceRef.current = true;
    setStartAtSeconds(positionSeconds);
    // The shared detail's player keeps its own title, episode and progress key: only the row
    // changes, and the browse panel's selection is never moved by it. A local row still replaces
    // the file on screen through the shared branch below.
    if (detailPlaying) {
      setDetailPlaying((current) => current ? { ...current, stream, keepProvider: true, subtitles: [] } : current);
      if (isLocalStream(stream) && stream.localPath) {
        setLocalTitle(stream.behaviorHints?.filename || localTitle);
        setLocalStream(stream);
        setSubtitles([]);
      } else {
        setLocalStream(null);
      }
      return;
    }
    // A row of the viewer's own files replaces the file on screen and keeps playing under the same
    // identity; every other row leaves that file behind, so it can never stay on screen.
    if (isLocalStream(stream) && stream.localPath) {
      // The header follows localTitle while a file is on screen: the title the session plays
      // under when a catalogue detail started it, the file's own name when it is a library play.
      if (!localStream) setLocalTitle(playerSubject?.key ? playerSubject.title
        : stream.localPath === playerSubject?.path ? localTitle
        : stream.behaviorHints?.filename || localTitle);
      if (playerSubject?.key) { setLocalPoster(playerSubject.poster); setLocalEpisode(playerSubject.episode); }
      setLocalStream(stream);
      setSubtitles([]);
      return;
    }
    setLocalStream(null);
    setSelectedStream(stream);
    void api.subtitles(ref.type, ref.id).then(setSubtitles, () => setSubtitles([]));
  };
  /** The same switch for the second player, which is opened on one row of a title and replaces
   *  that row alone: the library player on screen behind it is never touched. */
  const switchAlternativeSource = (stream: Stream, positionSeconds: number | undefined): void => {
    if (!alternative?.catalogue) throw new Error(t("player.noOtherSource"));
    const catalogue = alternative.catalogue;
    setAlternative((value) => value ? { ...value, stream, at: positionSeconds } : value);
    void api.subtitles(catalogue.type, catalogue.id).then(
      (found) => setAlternative((value) => value && value.stream.sourceId === stream.sourceId ? { ...value, subtitles: found } : value),
      () => setAlternative((value) => value && value.stream.sourceId === stream.sourceId ? { ...value, subtitles: [] } : value),
    );
  };
  const refreshPersonal = () => {
    home.refresh(["resume", "favorites"]);
  };
  /** The Continue watching view's menu action: forgetting every key a card stands for, then
   *  re-reading both lists, so a card that stays cannot look removed and come back on a poll. */
  const forgetResume = async (card: HomeCard) => {
    if (card.kind === "remote") {
      if (!await askConfirm(t("home.forgetConfirm", { title: card.title }), t("home.forget"))) return;
      // Only the position is cleared; the remote favourite and watched flags are kept. A card that
      // won a merged group forgets the library files and catalogue rows behind it with it.
      void api.saveRemoteState(card.libraryId, card.itemId, { position: 0, duration: 0, final: true })
        .then(() => (card.forgetKeys?.length ? api.forgetManyProgress(card.forgetKeys) : Promise.resolve()))
        .then(() => { void resumeList.refresh(); home.refresh(["resume"]); refreshPersonal(); }, fail);
      return;
    }
    if (card.kind !== "resume-file" && card.kind !== "resume-catalogue") return;
    if (!await askConfirm(t("home.forgetConfirm", { title: card.title }), t("home.forget"))) return;
    void api.forgetManyProgress(card.forgetKeys)
      .then(() => { void resumeList.refresh(); home.refresh(["resume"]); }, fail);
  };
  const resumeActions: HomeCardActions = { play: homePlay, open: homeOpen, reveal: revealInLibrary, forget: forgetResume };

  const activeLibraryOp = libraryOps.find((job) => job.status === "running" || job.status === "paused");
  const operationProgress = activeLibraryOp
    ? activeLibraryOp.bytesTotal > 0 ? activeLibraryOp.bytes / activeLibraryOp.bytesTotal : (activeLibraryOp.done + activeLibraryOp.failed) / Math.max(1, activeLibraryOp.total)
    : 0;

  /** The chips the shared detail draws: the watchlist star, and the follow chip for a show the
   *  account can follow. A film is only worth following while no source of it can play. */
  const detailWatchlisted = inWatchlist(catalogueDetail?.type, catalogueDetail?.id);
  // The shared detail has no catalogue behind it: the source it has selected names the add-on.
  const detailAddonKey = detailSource?.addonKey || catalogueDetail?.initialSource?.addonKey || undefined;
  const detailWatchTitle = t(detailWatchlisted ? "favorite.remove" : "favorite.add");
  const underTitle = { hidden: catalogueDetail ? true : undefined, ...(catalogueDetail || personLayer || rowLayer ? { "data-covered": "" } : {}) };
  const detailChips = catalogueDetail ? <TitleChips
    kind={t(catalogueDetail.type === "series" ? "catalog.oneSeries" : "catalog.oneMovie")}
    onTrailer={setTrailerOpen} secureMode={settings.secureMode}
    trailing={<FollowChip
      title={{ type: catalogueDetail.type, id: catalogueDetail.id, name: catalogueDetail.name, ...(catalogueDetail.poster ? { poster: catalogueDetail.poster } : {}), ...(detailRead?.meta?.videos ? { videos: detailRead.meta.videos } : {}), ...(detailAddonKey ? { addonKey: detailAddonKey } : {}) }}
      offer={catalogueDetail.type === "series" || (detailRead !== null && !detailRead.pending && !detailRead.playable)}/>}/> : undefined;
  const panelFollowTitle = (item: Meta): FollowTitle => {
    const addonKey = panelAddonKey(selectedStream?.addonKey);
    return { type: item.type || "series", id: item.id, name: item.name, ...(item.poster ? { poster: item.poster } : {}), ...(item.videos ? { videos: item.videos } : {}), ...(addonKey ? { addonKey } : {}) };
  };
  const panelExtras = useTitleExtras(child ? undefined : selected?.type, child ? undefined : selected?.id);

  const localLibraryDetailProps = (
    item: TreeItem,
    options: {
      live?: TreeItem | null;
      show?: { path: string; title: string; episodes: number };
      episodes?: (catalogue: CatalogueEpisodes | null) => ReactNode;
      seriesPoster?: string;
      seriesKey?: string;
      favorite?: boolean;
      favoritePath?: string;
      onBulkDownload?: (request: CatalogueBulkRequest) => void;
      onOpenFolder?: () => void;
      watchState?: { watched: boolean; onToggle: () => Promise<void> };
    } = {},
  ) => {
    const progress = options.live?.kind === "file" ? options.live.progress : item.kind === "file" ? item.progress : undefined;
    const favoritePath = options.favoritePath ?? item.path;
    return {
      item,
      ...(options.episodes !== undefined ? { episodes: options.episodes } : {}),
      ...(options.seriesPoster ? { seriesPoster: options.seriesPoster } : {}),
      ...(options.seriesKey ? { seriesKey: options.seriesKey } : {}),
      ...(options.onBulkDownload ? { onBulkDownload: options.onBulkDownload } : {}),
      ...(options.watchState ? { watchState: options.watchState } : {}),
      progressRevision: localProgressRevision,
      favorite: options.favorite ?? options.live?.favorite ?? item.favorite ?? false,
      ...(progress ? { progress } : {}),
      onToggleFavorite: (favorite: boolean) => toggleFavorite(favoritePath, favorite),
      deviceFavorite: (title: { type: string; id: string; name: string; poster?: string }) => ({ on: inWatchlist(title.type, title.id), toggle: () => toggleWatchlist(title) }),
      onResetProgress: (path: string) => forgetWatched(path),
      onToggleWatched: async (path: string, options?: { seen?: boolean }) => { await markLocalWatched(path, options); },
      onOpenFolder: options.onOpenFolder ?? (() => {
        if (item.kind === "folder") goLocalFolder(item.path);
        else revealInLibrary(item.path);
      }),
      ...(libraryRights.at("editMetadata", options.show?.path ?? item.path) ? {
        onIdentify: () => setIdentifying(options.show && item.kind === "file"
          ? { path: options.show.path, episode: { path: item.path, label: item.path.slice(item.path.lastIndexOf("/") + 1), season: item.season, episode: item.episode } }
          : { path: item.path }),
      } : {}),
      deleteTargets: (shown: string | undefined) => libraryDeleteTargets({
        files: [shown, item.kind === "file" ? item.path : undefined],
        ...(options.show ? { folder: { ...options.show, videos: options.show.episodes } }
          : item.kind === "folder" ? { folder: { path: item.path, title: item.catalogName || item.name, videos: options.live?.kind === "folder" ? options.live.fileCount : item.fileCount } } : {}),
        may: (path) => !libraryOfPath(libraries, path)?.readOnly && libraryRights.at("manageFiles", path),
        libraries,
      }),
      onDelete: (targets: LibraryDeleteTarget[]) => void askDetailDelete(targets),
      isDeleting: (path: string) => goneWith(path, [...detailDeletes.values()]),
      uiLanguage: settings.uiLanguage,
      secureMode: settings.secureMode,
      onTrailer: setTrailerOpen,
      accountScope: session!.username,
      preferredLanguage: settings.audioLanguage,
      onGallery: (images: GalleryImage[], path: string, ref?: CatalogueRef | null) => { setMenuFor(null); presentGallery(images, ref, path); },
      onPlayAlternative: playAlternative,
      sourceProfiles,
      defaultSort: defaultStreamSort,
      homeSort: homeStreamSort,
      realDebridConfigured: settings.realDebridConfigured,
      onSaveAlternative: openAlternativeSave,
      onDownloadToDevice: (stream: Stream) => void downloadAlternativeToDevice(stream),
      onPlay: (stream: Stream, fromBeginning: boolean | undefined, catalogue: CatalogueRef | null) => {
        if (!stream.localPath) return;
        void playLocal(item.kind === "file" ? item.label : item.name, stream.localPath, item.poster,
          item.kind === "file" && item.season != null, { kind: "library", key: item.path }, fromBeginning,
          catalogue ?? undefined);
      },
    };
  };

  // `badge` on Following and on More: new episodes plus attention.
  const followingBadge = (newEpisodes.length + follows.reduce((sum, follow) => sum + follow.downloads.attention, 0)) || undefined;
  const downloadsBadge = (kept ?? []).filter((title) => title.state === "waiting" || title.state === "loading" || title.state === "checking").length + downloads.filter((job) => job.status === "checking" || job.status === "downloading" || job.status === "queued" || job.status === "waiting").length;
  // The person layer is drawn like Search: no sidebar or bottom-bar entry stays lit for the page underneath.
  const personCoversNav = personLayer !== null || rowLayer !== null;
  const addonsShown = !child || childCatalogue;
  const addonsEnabled = catalogsKnown ? addons.filter((addon) => addon.enabled).length : null;
  const appShellMounted = ready && !addAccount && !session?.mustChangePassword && !session?.twoFactorSetupRequired;
  const screenDetail = detailOnScreen();
  const remotePlace = view === "library" ? remotePlaceReport.known
    ? remotePlaceReport.place
    : remoteOpen && remoteTarget ? { library: remoteTarget.libraryId, item: remoteTarget.itemId } : null : null;
  const place: PagePlace = {
    view,
    ...(view === "lists" && listsOpen ? { list: listsOpen } : {}),
    ...(view === "resume" && resumeFilter !== "all" ? { filter: resumeFilter } : {}),
    ...(view === "favorites" && favoritesFilter !== "all" ? { filter: favoritesFilter } : {}),
    ...(screenDetail
      ? { title: {
          type: screenDetail.type,
          id: screenDetail.id,
          ...(screenDetail.season !== undefined ? { season: screenDetail.season } : {}),
          ...(screenDetail.episode !== undefined ? { episode: screenDetail.episode } : {}),
        } }
      : remotePlace
        ? { item: remotePlace }
        : localDetail
          ? { file: localDetail.item.path }
          : view === "library" && (openSeries || browsePath)
            ? { folder: openSeries?.tilePath ?? browsePath }
            : {}),
  };
  const standFolder = view === "library" && !libraryList && !openLocalSeries && !openSeries && (onDevice || browsePath && !browsePath.startsWith(":"))
    ? serverPath(browsePath) : undefined;
  leaveStand.current = () => {
    if (screenDetail || localDetail || remoteOpen || playerOpen || trailerOpen || personLayer || rowLayer) return;
    if (view === "search") {
      const query = searchEverywhere.draft.trim().slice(0, 1024);
      return query ? { view, query } : undefined;
    }
    if (view === "library" && standFolder !== undefined) {
      return { view, library: { folder: standFolder, query: browseQuery.slice(0, 512), sort: browseSort, desc: browseDesc, rows: browseView === "list" } };
    }
    if (view !== "favorites" && view !== "resume" && view !== "lists") return;
    const top = Math.trunc(window.scrollY);
    if (top <= 0) return;
    return {
      view,
      ...(place.list ? { list: place.list } : {}),
      ...(place.filter ? { filter: place.filter } : {}),
      top,
    };
  };
  useEffect(() => {
    const expected = placement.current;
    if (!expected || placed.current) return;
    const shown = expected.kind === "view"
      ? view === expected.view || placementRequestDone.current
      : expected.kind === "title"
        ? catalogueDetail?.type === expected.type && catalogueDetail.id === expected.id
          && (expected.under === undefined || view === expected.under)
        : view === "library" && !browseBusy && (Boolean(listedBrowse) || Boolean(browseFailed));
    if (shown) markPlaced();
  }, [placementCheck, view, catalogueDetail?.type, catalogueDetail?.id, browseBusy, listedBrowse, browseFailed]);
  useAppPlace(appShellMounted ? place : null, session ? `${session.username}\u0000${session.id ?? ""}` : "");
  useAppStand({
    place: !screenDetail && !localDetail && !remoteOpen && !playerOpen && !trailerOpen
      && !personLayer && !rowLayer
      ? {
          view,
          ...(standFolder !== undefined ? { folder: standFolder } : {}),
          ...(place.list ? { list: place.list } : {}),
          ...(place.filter ? { filter: place.filter } : {}),
        }
      : null,
    takeLibrary: (library) => {
      setBrowseQuery(library.query);
      setBrowseSort(library.sort);
      setBrowseDesc(library.desc);
      setBrowseView(library.rows ? "list" : "grid");
    },
    takeQuery: (query) => {
      searchEverywhere.setDraft(query);
      searchEverywhere.submit();
    },
  });
  useAppFrame(appShellMounted ? {
    view: personCoversNav ? null : view, downloads: child && !pocket ? 0 : downloadsBadge, following: child ? 0 : followingBadge ?? 0,
    ...(addonsShown ? { addons: addonsEnabled } : {}), collapsed: sidebarCollapsed, scale: uiScale.effective,
  } : null);
  useEffect(() => {
    if (!nativeApp || !appShellMounted) return;
    const leave = async () => {
      await waitForProgressSaves();
      const busy = leaveBusy.current();
      if (busy) return { busy: true };
      const stand = leaveStand.current();
      return stand ? { busy: false, stand } : { busy: false };
    };
    window.stremioOfflineLeave = leave;
    return () => {
      if (window.stremioOfflineLeave === leave) delete window.stremioOfflineLeave;
    };
  }, [nativeApp, appShellMounted]);

  if (session === undefined && unreachable) return <div className="login-screen"><div role="status"><Empty icon={<WifiOff/>} title={t("tv.offlineTitle")} onRetry={() => startRef.current()}/></div></div>;
  if (session === undefined) return <div className="login-screen"><div className="loading">{t("common.loading")}</div></div>;
  const signedIn = (next: Session) => {
    // The session ran out and somebody else signs in on the same page: what it holds in memory
    // is the previous account's, so it starts over instead of showing it to them.
    if (pageAccount.current && pageAccount.current !== next.username) {
      clearHomeCache();
      reloadPage();
      return;
    }
    setSetupNeeded(false);
    setSession(next);
    linkPending.current = true;
    // Safari leaves the page shifted by the keyboard that has just closed.
    window.scrollTo(0, 0);
  };
  if (addAccount) return <LoginScreen
    setup={false}
    add={{ ...(addAccount.username === undefined ? {} : { username: addAccount.username }), onBack: () => setAddAccount(null) }}
    phoneSignIn={!restricted}
    tmdbStep={!restricted}
    onSession={(next) => { signedIn(next); }}
  />;
  if (!ready && rememberedAccounts?.profiles.length) return <ProfileSwitcher
    fullPage
    confirmStop={false}
    onAddAccount={() => setAddAccount({})}
  />;
  if (!ready) return <LoginScreen setup={setupNeeded} signedOut={signedOut} pairCode={pairLink} partyCode={partyLinkCode()} phoneSignIn={!restricted} tmdbStep={!restricted} onSession={(next) => { signedIn(next); }}/>;
  // Signed in, but on a password an administrator chose: the server allows this form, reading
  // one's own name and signing out, and nothing else. Rendering the application here would
  // render a shell whose every request comes back refused with nothing to explain it.
  if (session?.mustChangePassword) return <PasswordChangeRequired session={session} onSession={(next) => setSession({ ...session, ...next })}/>;
  if (session?.twoFactorSetupRequired) return <TwoFactorSetupRequired session={session} onSession={(next) => setSession({ ...session, ...next })}/>;
  const selectedFactText = [selected?.releaseInfo || selected?.year, ...(selected?.genres || []).slice(0, 3).map(genreLabel), runtimeLabel(selected?.runtime ?? selectedSummary?.runtime, localeTag())].filter(Boolean).join(" · ");
  // The panel draws the same ratings row as the full detail: the scores link their sites, and the
  // site chips it used to carry (TMDB, IMDb, ČSFD) are in that row now.
  const panelScores = ratingsFrom(panelExtras.extras, selected);
  const panelAge = TitleExtraFacts({ extras: panelExtras.extras, language: settings.uiLanguage, name: selected?.name }).ageBadge;

  // Favourites, Following, Settings and Statistics are the destinations the compact
  // chrome folds into More, which is what keeps the bar at exactly five slots.
  const moreItems: MoreItem[] = [
    { key: "favorites", icon: <Star/>, label: t("nav.favorites"), active: !personCoversNav && view === "favorites", onSelect: () => requestView("favorites") },
    { key: "lists", icon: <ListVideo/>, label: t("nav.lists"), active: !personCoversNav && view === "lists", onSelect: () => requestView("lists") },
    { key: "resume", icon: <History/>, label: t("nav.resume"), active: !personCoversNav && view === "resume", onSelect: () => requestView("resume") },
    { key: "following", icon: <BellRing/>, label: t("nav.following"), badge: followingBadge, active: !personCoversNav && view === "following", onSelect: () => requestView("following") },
    { key: "settings", icon: <Settings/>, label: t("nav.settings"), active: !personCoversNav && view === "settings", onSelect: () => requestView("settings") },
    ...(session!.role === "admin" ? [{ key: "stats", icon: <BarChart3/>, label: t("nav.stats"), active: !personCoversNav && view === "stats", onSelect: () => requestView("stats") }] : []),
  ];
  const moreActive = !personCoversNav && (view === "favorites" || view === "lists" || view === "resume" || view === "following" || view === "settings" || view === "stats");

  // The row the main player is on: the file of the library, the row the shared detail started, or
  // the row a catalogue tile played. It leads the player's chooser under its own class's name.
  const playingStream = localStream ?? detailPlaying?.stream ?? selectedStream;
  const shuffleActive = shuffleState !== null;
  const playerNextTitle = shuffleActive
    ? shuffleState?.upcoming?.title
    : localStream ? nextFile?.title : detailPlaying ? (nextDetailEpisode ? episodeLabel(nextDetailEpisode) : undefined) : catalogueNext ? episodeLabel(catalogueNext) : undefined;
  const playerOnNext = shuffleActive
    ? (shuffleState?.upcoming ? nextRandom : undefined)
    : localStream ? (nextFile ? () => playAdjacent(nextFile) : undefined) : detailPlaying ? (nextDetailEpisode ? playNextDetailEpisode : undefined) : catalogueNext ? playNextCatalogEpisode : undefined;
  const playerAutoNext = shuffleActive
    ? true
    : localStream ? localEpisode : detailPlaying ? Boolean(nextDetailEpisode) : Boolean(catalogueNext);
  const playerPreviousTitle = shuffleActive
    ? (shuffleState?.hasPrevious ? shuffleState.previousTitle : undefined)
    : previousFile?.title;
  const playerOnPrevious = shuffleActive
    ? (shuffleState?.hasPrevious ? previousRandom : undefined)
    : previousFile ? () => playAdjacent(previousFile) : undefined;
  const playerStreamKey = playingStream ? sourceIdentity(playingStream) : "none";

  // Without the server there is nobody to say what the titles are.
  const keepButton = (id: "favorites" | "resume", name: string) => pocket ? undefined
    : <KeepListButton list={{ id, name }} icon profiles={sourceProfiles} preferredProfileId={settings.downloadSourceProfile}/>;
  return <ChildModeProvider child={child} catalogue={childCatalogue} pocket={pocket}>
  <LiveTvProvider account={session!.username} enabled={!restricted && !pocket}>
  <PartyProvider account={session!.username} child={child} enabled={!restricted && !pocket} onNotify={notify} onOpen={(own, source) => void openForParty(own, source)}>
  <PartyAddressBridge action={partyAddressRef}/>
  <TitleFollows.Provider value={{ known: titleFollows, learn: learnFollow, start: setFollowStart, manage: setFollowManaged }}>
  <TitleExtrasActions.Provider value={{ searchPerson, openTitle: openRelatedTitle, openRow, ...(bulkDialogAllowed ? { downloadFilmSeries: setFilmSeriesDownload } : {}) }}>
  <div className={`app-shell${phoneBars ? " inside-app" : ""}${tilesKnown ? "" : " tiles-pending"} tile-size-${settings.tileSize} catalog-shape-${settings.catalogTileShape} library-shape-${settings.libraryTileShape} home-shape-${settings.homeTileShape}${sidebarCollapsed ? " sidebar-collapsed" : ""}`}>
    <header className="topbar"><button className="brand brand-home" title={t(startLabel)} onClick={goToStart}><div className="brand-mark"><CirclePlay/></div><div><small>{t("auth.brandEyebrow")}</small><h1>Stremio <span>Offline</span></h1></div></button><div className="topbar-right">{restricted && <div className="restricted-chip">{t("restricted.chip")}</div>}{buildInfo?.searchEverywhere && !pocketPage && <button className="topbar-search" aria-label={t("searchAll.open")} title={t("searchAll.open")} onClick={() => openSearch()}><Search/><span>{t("searchAll.open")}</span></button>}{serverAway
        ? phoneBars ? null : <div className="online offline" role="status"><i/> {t("tv.offlineTitle")}</div>
        : internet.status === "offline"
        ? <div className="online offline" title={t("app.serverNoInternetHint")} role="status"><i/> {t("app.serverNoInternet")}</div>
        : <div className="online"><i/> {t("app.serverOnline")}</div>}
      <AccountMenu session={session!} {...(pocketPage ? {} : {
        onSwitchTo: (id?: string) => { setSwitcherTarget(id); setSwitcherOpen(true); },
        onAddAccount: () => setAddAccount({}),
        ...(!restricted ? { onChangeAvatar: () => setAvatarPickerOpen(true) } : {}),
        ...(child ? {} : { onSettings: () => { openSettingsSection("account"); requestView("settings"); } }),
      })} onSignOut={() => void signOut()}/>
      </div></header>
    <aside className={`sidebar${child ? " sidebar-child" : ""}`}><nav>
      {pocketPage ? <>
        <Nav icon={<HomeIcon/>} label={t("nav.home")} active={!personCoversNav && view === "home"} onClick={() => requestView("home")}/>
        <Nav icon={<HardDrive/>} label={t("nav.library")} active={!personCoversNav && view === "library"} onClick={() => requestView("library")}/>
        {!accountChild && <>
          <Nav icon={<History/>} label={t("nav.resume")} active={!personCoversNav && view === "resume"} onClick={() => requestView("resume")}/>
          <Nav icon={<Star/>} label={t("nav.favorites")} active={!personCoversNav && view === "favorites"} onClick={() => requestView("favorites")}/>
          <Nav icon={<ListVideo/>} label={t("nav.lists")} active={!personCoversNav && view === "lists"} onClick={() => requestView("lists")}/>
        </>}
        <Nav icon={<Download/>} label={t("nav.downloads")} active={!personCoversNav && view === "downloads"} onClick={() => requestView("downloads")}/>
      </> : child ? <>
        <Nav icon={<HomeIcon/>} label={t("nav.home")} active={view === "home"} onClick={() => requestView("home")}/>
        {childCatalogue && <Nav icon={<Library/>} label={t("nav.catalog")} active={view === "catalog"} onClick={() => requestView("catalog")}/>}
        <Nav icon={<HardDrive/>} label={t("nav.library")} active={view === "library"} onClick={() => requestView("library")}/>
      </> : <>
      {/* Restricted accounts have no Home: the view needs the personal data they are not
          given, so the destination is not offered at all. */}
      {!restricted && <Nav icon={<HomeIcon/>} label={t("nav.home")} active={!personCoversNav && view === "home"} onClick={() => requestView("home")}/>}
      <Nav icon={<Library/>} label={t("nav.catalog")} active={!personCoversNav && view === "catalog"} onClick={() => requestView("catalog")}/>
      <Nav icon={<HardDrive/>} label={t("nav.library")} active={!personCoversNav && view === "library"} onClick={() => requestView("library")}/>
      <Nav secondary icon={<Star/>} label={t("nav.favorites")} active={!personCoversNav && view === "favorites"} onClick={() => requestView("favorites")}/>
      <Nav secondary icon={<ListVideo/>} label={t("nav.lists")} active={!personCoversNav && view === "lists"} onClick={() => requestView("lists")}/>
      <Nav secondary icon={<History/>} label={t("nav.resume")} active={!personCoversNav && view === "resume"} onClick={() => requestView("resume")}/>
      <Nav secondary icon={<BellRing/>} label={t("nav.following")} active={!personCoversNav && view === "following"} badge={followingBadge} onClick={() => requestView("following")}/>
      <Nav icon={<Download/>} label={t("nav.downloads")} active={!personCoversNav && view === "downloads"} badge={downloadsBadge} onClick={() => requestView("downloads")}/>
      <Nav secondary icon={<Settings/>} label={t("nav.settings")} active={!personCoversNav && view === "settings"} onClick={() => requestView("settings")}/>
      {/* `/api/stats` is administrator-only, so for anybody else this is a tab that loads an
          error. */}
      {session!.role === "admin" && <Nav secondary icon={<BarChart3/>} label={t("nav.stats")} active={!personCoversNav && view === "stats"} onClick={() => requestView("stats")}/>}
      <MoreMenu items={moreItems} badge={followingBadge} active={moreActive}/>
      </>}
    </nav><div className="sidebar-bottom"><button className="sidebar-toggle" onClick={toggleSidebar} title={t(sidebarCollapsed ? "app.expandMenu" : "app.collapseMenu")} aria-label={t(sidebarCollapsed ? "app.expandMenu" : "app.collapseMenu")}>{sidebarCollapsed ? <PanelLeftOpen/> : <PanelLeftClose/>}<span>{t(sidebarCollapsed ? "app.expandMenu" : "app.collapseMenu")}</span></button>{addonsShown && <div className="addon-status"><small>{t("app.activeAddons")}</small><strong>{addonsEnabled ?? "–"}</strong><span>{t("app.catalogsAndSources")}</span></div>}</div></aside>
    <main className={`view-${view}${catalogueDetail ? " view-title-detail" : ""}${personLayer ? " person-open" : ""}${rowLayer ? " row-open" : ""}`}>
      {personLayer && <ViewBoundary resetKey={String(personLayer.id)} fallbackClassName="person-view"><PersonView key={personLayer.id} person={personLayer} language={settings.uiLanguage} shape={settings.searchTileShape}
        onToggleShape={() => void toggleShape("searchTileShape")} onSearchText={searchTypedText}
        {...(personLayer.fromTitle ? { fromTitle: personLayer.fromTitle } : {})}
        {...(personLayer.backLabel ? { backLabel: personLayer.backLabel } : {})}
        {...(personRestoreScroll.current != null ? { initialScroll: personRestoreScroll.current } : {})}
        onBack={() => {
          pendingPersonPageRestore.current = true;
          setPersonLayer(null);
        }}
        onUnavailable={(name) => {
          dropPersonLayer();
          searchPersonByName(name);
        }}
        onOpenTitle={(title, notice) => {
          const person = personLayer;
          if (!person) return;
          const under = detailOnScreen();
          const scrollTop = detailRidesPage() ? personPageSnapshot.current?.windowY ?? 0 : readDetailScroll();
          const personView = document.querySelector<HTMLElement>("main > .person-view");
          const personScroll = captureScroll(personView ?? document.querySelector("main") ?? document);
          openCatalogueDetail({ type: title.type, id: title.id, name: title.name, ...(title.poster ? { poster: title.poster } : {}) }, undefined, { keepStack: true });
          if (under) {
            if (detailStack.current.length >= 10) detailStack.current.shift();
            detailStack.current.push({ kind: "title", target: under, scrollTop });
          }
          if (detailStack.current.length >= 10) detailStack.current.shift();
          detailStack.current.push({ kind: "person", person, scroll: personScroll });
          pendingPersonPageRestore.current = false;
          setPersonLayer(null);
          if (notice === "noImdb") notify(t("person.noImdb"));
        }}
        onNotify={notify}/></ViewBoundary>}
      {rowLayer && <ViewBoundary resetKey={`${rowLayer.row.kind}:${rowLayer.row.name}`} fallbackClassName="addon-row-view"><AddonRowView
        key={`${rowLayer.source.type}:${rowLayer.source.id}:${rowLayer.row.kind}:${rowLayer.row.name}`}
        row={rowLayer.row}
        currentTitle={rowLayer.source}
        {...(rowLayer.sourceName ? { sourceName: rowLayer.sourceName } : {})}
        {...(rowRestoreScroll.current != null ? { initialScroll: rowRestoreScroll.current } : {})}
        onBack={backFromRowLayer}
        onOpenTitle={openTitleFromRow}/></ViewBoundary>}
      {/* The shared catalogue detail is hosted over the page that opened it, so closing it simply
          puts that page back: Home is never turned into an unfiltered catalogue on the way. Its
          browse bar holds its place while the body inside the panel is the only thing that
          scrolls, so the way back is reachable wherever the viewer has read to. */}
      {catalogueDetail && <section className="panel browse-panel" aria-label={catalogueDetail.name} {...(personLayer || rowLayer ? { "data-covered": "" } : {})}>
        <div className="browse-head"><div className="browse-bar">
          <nav className="crumbs" aria-label={t("library.breadcrumbs")}>
            <button type="button" data-back={1 + detailStack.current.length} className="library-back" aria-label={t("mediaServer.back")} title={t("mediaServer.back")} onClick={backFromCatalogueDetail}><ChevronLeft/></button>
            <button type="button" disabled>{catalogueDetail.name}</button>
          </nav>
        </div></div>
        <div className="browse-scroll" ref={catalogueDetailScroll}>
          <ViewBoundary resetKey={`${catalogueDetail.type}:${catalogueDetail.id}`}>
          <CatalogueTitleDetail
            key={partyOpening}
            target={catalogueDetail}
            {...(catalogueDetail.initialSources ? { initialSources: catalogueDetail.initialSources } : {})}
            {...(catalogueDetail.libraryFirst ? { libraryFirst: true } : {})}
            {...(catalogueDetail.remoteFirst ? { remoteFirst: true } : {})}
            onGallery={(images, effective) => presentGallery(images, { type: effective.type, id: effective.id })}
            preferredLanguage={settings.audioLanguage}
            sourceProfiles={sourceProfiles}
            defaultSort={defaultStreamSort}
            homeSort={homeStreamSort}
            addonPriority={addonPriority} showTorrents={settings.realDebridConfigured}
            {...(detailPlaying && detailPlaying.target.type === catalogueDetail.type && detailPlaying.target.id === catalogueDetail.id ? {
              playingEpisode: {
                ...(detailPlaying.target.season != null ? { season: detailPlaying.target.season } : {}),
                ...(detailPlaying.target.episode != null ? { episode: detailPlaying.target.episode } : {}),
                ...(detailPlaying.target.videoId != null ? { videoId: detailPlaying.target.videoId } : {}),
              },
            } : {})}
            onRead={setDetailRead}
            {...(detailChips ? { chips: detailChips } : {})}
            siteLinks={detailLinks}
            trailer={detailTrailer} onTrailer={setTrailerOpen} secureMode={settings.secureMode}
            hideSpoilers={settings.hideSpoilers === true}
            startedEpisodeIds={catalogueStartedEpisodeIds}
            {...(catalogueContinueEpisode ? { continueEpisode: catalogueContinueEpisode } : {})}
            continueKnown={resumeKnown}
            favorite={detailWatchlisted}
            favoriteAriaLabel={detailWatchTitle} favoriteTitle={detailWatchTitle}
            onToggleFavorite={() => toggleWatchlist({ type: catalogueDetail.type, id: catalogueDetail.id, name: catalogueDetail.name, ...(catalogueDetail.poster ? { poster: catalogueDetail.poster } : {}) }, detailAddonKey)}
            {...(!child ? { onAddToList: () => setAddToListTitle({
              type: catalogueDetail.type,
              id: catalogueDetail.id,
              name: catalogueDetail.name,
              ...(detailRead?.meta?.year ?? catalogueDetail.initialMeta?.year
                ? { year: String(detailRead?.meta?.year ?? catalogueDetail.initialMeta?.year) } : {}),
              ...(catalogueDetail.poster ?? detailRead?.meta?.poster ? { poster: catalogueDetail.poster ?? detailRead?.meta?.poster } : {}),
              origin: { kind: "catalog" as const },
            }) } : {})}
            onSourceChange={(stream, explicitlyPicked) => { setDetailSource(stream); setDetailSourcePicked(explicitlyPicked); }}
            {...(detailProgress ? { progress: detailProgress } : {})}
            progressPending={!detailProgress && resume.some((entry) => entry.key === `${catalogueDetail.type}:${catalogueStreamId(catalogueDetail)}`)}
            {...(detailResumeStableKey ? { resumeStableKey: detailResumeStableKey } : {})}
            onClearProgress={() => clearDetailProgress()}
            // The same pair a library detail draws: the position it holds for the episode on screen,
            // and the way to say that episode is seen -- which is that position going away.
            {...(detailProgress ? { watched: true, watchedLabel: t("mediaServer.markWatched"), onToggleWatched: () => void clearDetailProgress() } : {})}
            onPlay={playCatalogueDetail}
            offline={internet.status === "offline"}
            watchHistory
            {...(detailResumePosition !== undefined ? { resumePosition: detailResumePosition } : {})}
            onSaveToLibrary={(stream, effective) => void queueCatalogueStream(effective, stream)}
            onSaveElsewhere={(stream, effective) => openCatalogueDownload(effective, stream, detailSourcePicked)}
            {...(bulkDialogAllowed ? { onBulkDownload: setSeriesBulk } : {})}
            saveSupported={(stream) => canQueue(stream, settings.realDebridConfigured)}
            onDownloadToDevice={(stream, effective) => void downloadCatalogueStream(effective, stream)}/>
          </ViewBoundary>
        </div>
      </section>}
      {/* These stay mounted under a catalogue detail opened from them: the remote title, the list
          or the tab that is open lives inside, and unmounting would land Back above it. */}
      <ViewBoundary resetKey={view}>{() => (!catalogueDetail || view === "library" || view === "lists" || view === "following") && <>
      {view === "home" && buildKnown && !restricted && <Home jobs={downloads} addons={addons} libraries={libraries} onShowDownloads={() => requestView("downloads")} onAction={homeAction} admin={admin} onOpenLibrary={() => requestView("library")}
        rows={homeRows.rows} order={homeRows.order} visit={home.visit} shape={settings.homeTileShape} onToggleShape={() => void toggleShape("homeTileShape")}
        onRetry={(row) => home.refresh([row])} onShowAll={homeShowAll} onPlay={homePlay} onOpenCatalogue={homeOpen}
        onShuffle={(row, shuffle) => home.refresh([row], { shuffle })} onVisible={home.reveal} onOpenCatalog={(row) => { const pick = parseHomeCatalogRowId(row); if (pick) resetCatalog(pick); }}
        onReveal={revealInLibrary} onForgotten={refreshPersonal} onError={fail} resumePlays={settings.resumeOpen === "play"}
        {...(buildInfo?.searchEverywhere ? { onOpenSearch: () => openSearch() } : {})}/>}
      {view === "catalog" && <section {...(personLayer || rowLayer ? { "data-covered": "" } : {})} className={`catalog-view ${catalogCompact ? "catalog-compact" : ""}${catalogOpensDetail && !selected ? " catalog-open-detail" : ""}`} {...chromeGestures(() => gridRef.current)} onFocusCapture={(event) => {
        const target = event.target as HTMLElement;
        // A picker trigger opens its dialog anyway; unfolding the bar under the tap would move the
        // button away before the click lands, and the first tap on a touch screen would be lost.
        if (target.closest(".catalog-trigger,.genre-trigger")) { consumePickerFocusReturn(); return; }
        if (target.closest(".scope-trigger") && performance.now() - scopePickerClosedAt.current <= 400) {
          scopePickerClosedAt.current = Number.NEGATIVE_INFINITY;
          return;
        }
        if (target.closest(".searchbar,.filterbar")) setCatalogCompact(false);
      }}><Heading eyebrow={t("catalog.eyebrow")} title={t("catalog.title")}/>
        {!catalogs.length && !catalogsKnown && catalogsFailed ? <Empty icon={<Library/>} title={t("detail.row.failed")} onRetry={() => void refresh().catch(fail)}/>
          : !catalogs.length && !catalogsKnown ? <div className="loading" role="status">{t("common.loading")}</div> : !catalogs.length ? (restricted || session!.role !== "admin"
          // An ordinary account seeing no catalogue has not been granted an addon, and
          // cannot add one: the invitation would lead to a screen it may not use.
          ? <Empty icon={<PackagePlus/>} title={t("onboarding.noneTitle")} text={t(restricted ? "restricted.notice" : "onboarding.noneGranted")}/>
          : <Onboarding onOpen={() => {
            navigated.current = true;
            openSettingsSection(addonsSectionFor(admin));
            requestView("settings");
          }}/>) : <>
          {/* The head sits on the same columns as the panels below it: search spans both, so it ends
              with the sources panel, and the filters keep to the first, so they end with the results. */}
          <div className="catalog-head"><div className={`fold${catalogCompact ? " closed" : ""}${suggestions.length ? " suggesting" : ""}`}><form className="searchbar" onSubmit={submitSearch}>
            <div className="search-input"><Search/><input ref={catalogSearchInput} autoCorrect="off" value={search} role="combobox" aria-autocomplete="list" aria-expanded={suggestions.length > 0} aria-controls="search-suggestions" aria-activedescendant={activeOption >= 0 ? `search-suggestion-${activeOption}` : undefined}
              onChange={(e) => { setSearch(e.target.value); setSuggestOpen(true); setActiveSuggestion(-1); if (liveSearchOn) live.update(e.target.value, submittedQuery); }}
              onCompositionStart={() => live.compositionStart()} onCompositionEnd={(e) => { if (liveSearchOn) live.compositionEnd(e.currentTarget.value, submittedQuery); }}
              onFocus={() => { if (!quietFocus.current) setSuggestOpen(true); void loadSearchState(); }} onBlur={() => setSuggestOpen(false)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  if (!suggestions.length) { setSuggestOpen(true); return; }
                  e.preventDefault();
                  const step = e.key === "ArrowDown" ? 1 : -1;
                  // The cycle passes through -1, the typed text itself, between the last row and the first.
                  const next = activeOption + step;
                  setActiveSuggestion(next >= suggestions.length ? -1 : next < -1 ? suggestions.length - 1 : next);
                } else if (e.key === "Enter" && activeOption >= 0) { e.preventDefault(); chooseSuggestion(suggestions[activeOption]); }
                // Shift+Delete removes the highlighted recent search, as browsers do in their own lists.
                else if (e.key === "Delete" && e.shiftKey && suggestions[activeOption]?.kind === "recent") { e.preventDefault(); forgetSearch(suggestions[activeOption].text); }
                else if (e.key === "Escape" && suggestions.length) { e.preventDefault(); setSuggestOpen(false); setActiveSuggestion(-1); }
              }} enterKeyHint="search" placeholder={searchPromptCatalog
                ? t("catalog.needQueryIn", { catalog: searchPromptCatalog })
                : scopedCatalog || scopeAddon ? t("catalog.searchPlaceholderIn", { target: scopedCatalog ? `${scopedCatalog.addonName} · ${scopedCatalog.name}` : scopeAddon!.addonName })
                  : t("catalog.searchPlaceholder")}/>

            </div>
            <button type="button" className="scope-trigger" aria-haspopup="dialog" aria-expanded={scopePickerOpen}
              onClick={() => setScopePickerOpen(true)}>
              {scopedCatalog || scopeAddon
                ? <AddonLogo addonKey={(scopedCatalog ?? scopeAddon)!.addonKey}
                  name={(scopedCatalog ?? scopeAddon)!.addonName} src={logos[(scopedCatalog ?? scopeAddon)!.addonKey]}/>
                : <Search className="scope-shared-mark"/>}
              <span className="scope-trigger-copy"><small>{t("search.scopeTitle")}</small>
                <span className="scope-trigger-label">{scopeLabel}</span></span>
              <ChevronDown className="scope-chevron"/>
            </button>
            <button className="primary"><Search/> {t("catalog.search")}</button>
            {submittedQuery && <button type="button" className="search-cancel" onClick={() => { live.cancel(); setSearch(""); setSubmittedQuery(""); }}><X/> {t("common.cancel")}</button>}
            {/* Under the whole bar, not the field: on a narrow screen the scope and the Search
                button wrap below the field, and a list hanging from it would cover them. */}
            {suggestions.length > 0 && <ul id="search-suggestions" role="listbox" aria-label={t("catalog.suggestions")} className="search-suggestions">{suggestions.map((suggestion, index) =>
                <li key={`${suggestion.kind}:${suggestion.text}`} id={`search-suggestion-${index}`} role="option" aria-selected={index === activeOption} className={index === activeOption ? "active" : undefined}
                  onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={() => chooseSuggestion(suggestion)}>
                  {suggestion.kind === "recent" ? <History/> : <Film/>}<span>{suggestion.text}</span><small>{t(suggestion.kind === "recent" ? "catalog.suggestRecent" : "catalog.suggestTitle")}</small>
                  {/* Outside the tab order: the list is reached through the field, and Shift+Delete does the same. */}
                  {suggestion.kind === "recent" && <button type="button" className="forget-recent" tabIndex={-1} aria-label={t("catalog.forgetRecent")} title={t("catalog.forgetRecent")}
                    onPointerDown={(e) => e.preventDefault()} onMouseDown={(e) => e.preventDefault()} onClick={(e) => { e.stopPropagation(); forgetSearch(suggestion.text); }}><X/></button>}</li>)}</ul>}
          </form></div>
          {scopePickerOpen && <ScopePicker searchable={searchable} value={searchScopeValue} type={scopeFilter} logos={logos}
            onPick={(value) => { closeScopePicker(); pickSearchScope(value); }}
            onClose={closeScopePicker}/>}
          <div className="filter-slot"><div className="filterbar">
            {submittedQuery
              ? <>
                  <FilterTabs className="catalog-type-switch results-filter" label={t("catalog.resultsFilter")}
                    value={searchScope.catalogType || typeFilter} onChange={setTypeFilter}
                    tabs={[
                      { value: "", label: t("common.all") },
                      { value: "movie", label: t("catalog.movies") },
                      { value: "series", label: t("catalog.series") },
                    ].map((tab) => ({ ...tab, disabled: Boolean(searchScope.catalogType) && searchScope.catalogType !== tab.value }))}/>
                  <span className="scope-badge">{t("catalog.searchedCatalogs", { count: sourceCount })} {scopedCatalog ? t("catalog.inCatalog", { addon: scopedCatalog.addonName, catalog: scopedCatalog.name }) : searchScope.addonKey ? t("catalog.inAddon", { addon: searchable.find((item) => item.addonKey === searchScope.addonKey)?.addonName ?? "" }) : t("catalog.inAllAddons")}</span>
                  {searchScope.catalogType && <small className="filter-note">{t("catalog.typeLocked")}</small>}
                </>
              : currentCatalog && <CatalogFilters catalogs={catalogs} current={currentCatalog} genre={genre}
                prefs={views.catalog} logos={logos} compact={catalogCompact} sortLabel={sortLabel}
                onPickCatalog={pickCatalog} onGenre={pickGenre} onPrefs={persistCatalogPrefs}/>}
            <label><span>{t("common.sorting")}</span><select aria-label={t("catalog.sorting")} value={activeSort} onChange={(e) => {
              if (submittedQuery) setSearchSort(e.target.value);
              else setSort(e.target.value);
            }}><option value="default">{t("catalog.sortAddon")}</option>{submittedQuery && <option value="titleMatch">{t("catalog.sortTitleMatch")}</option>}<option value="name">{t("catalog.sortName")}</option><option value="year">{t("catalog.sortYear")}</option></select></label>
            {activeSort !== "default" && <small className="filter-note">{t("catalog.sortNote")}</small>}
            {!child && <button className="shape-toggle" title={t(settings.catalogTileShape === "wide" ? "catalog.shapePoster" : "catalog.shapeWide")} aria-pressed={settings.catalogTileShape === "wide"} onClick={() => void toggleShape("catalogTileShape")}>{settings.catalogTileShape === "wide" ? <RectangleVertical/> : <RectangleHorizontal/>}</button>}
            <button className="header-expand" title={t("catalog.showTools")} aria-label={t("catalog.showTools")}
              aria-expanded={!catalogCompact} onClick={(event) => expandCatalogToolbar(event.currentTarget)}><SlidersHorizontal/></button>
            {catalogCompact && submittedQuery && <button type="button" className="search-summary"
              onClick={(event) => expandCatalogToolbar(event.currentTarget)}>„{submittedQuery}“ · {scopeLabel}</button>}
          </div></div></div>
          <div className="catalog-layout"><section className={`panel result-panel${staleGrid ? " refreshing" : ""}`}><div className={`panel-head${submittedQuery ? " search-head" : ""}`}><h3>{submittedQuery ? t("catalog.searchHeading", { query: submittedQuery }) : t("catalog.results")}</h3><small className="search-status" role="status">{liveState === "pending" || (busy && submittedQuery) ? t("catalog.searchUpdating") : liveState === "tooShort" ? t("catalog.searchMinChars") : ""}</small>{!(pageFailed && !items.length) && <span>{t(hasMore ? "catalog.itemCountMore" : "catalog.itemCount", { count: visibleItems.length })}</span>}
            {!child && !restricted && <span className="open-mode" role="group" aria-label={t("catalog.openMode")}>
              <button type="button" aria-pressed={!catalogOpensDetail} title={t("catalog.openInPanel")} onClick={() => { if (catalogOpensDetail) toggleCatalogOpen(); }}><PanelRight/>{t("catalog.openModePanel")}</button>
              <button type="button" aria-pressed={catalogOpensDetail} title={t("catalog.openInDetail")} onClick={() => { if (!catalogOpensDetail) toggleCatalogOpen(); }}><Maximize2/>{t("catalog.openModeDetail")}</button>
            </span>}</div>
            {personNameSearch && !buildInfo?.searchEverywhere && <p className="person-name-search" role="note">{t("person.nameSearch")}</p>}
            <div className={`poster-grid${staleGrid ? " stale" : ""}`} aria-busy={staleGrid || undefined} ref={gridRef} onScroll={(event) => {
              compactOnScroll(event, catalogCompact, setCatalogCompact);
              scheduleViewAnchor();
              const grid = event.currentTarget;
              if (!restoringScroll.current && !playerOpenRef.current &&
                  grid.scrollHeight - grid.scrollTop - grid.clientHeight <= Math.min(400, grid.clientHeight)) autoLoadPage();
            }}>
              <ArtworkProximity scroller={gridRef}>
              {visibleItems.map((item) => {
                const key = catalogTileKey(item);
                const mixedType = !submittedQuery && currentCatalog?.[browseMembers] ? catalogTypeTag(item.type) : null;
                const metadata = [item.releaseInfo || item.year, mixedType, submittedQuery ? (item.sources ?? [item.addonName]).filter(Boolean).join(", ") : null].filter(Boolean).join(" · ") || catalogTypeTag(item.type);
                return <CatalogTile key={key} item={item} shape={settings.catalogTileShape} metadata={metadata} favorite={watchlistKeys.has(key)} progress={tileProgress.get(key)}
                  selected={selected?.id === item.id} menuOpen={menuFor === key} actions={catalogTileActions}/>;
              })}
              {hasMore && !(pageFailed && !items.length) && <div className="load-more">{loadingMore ? <span>{t("common.loadingMore")}</span> : <button onClick={() => void loadPage(false)}>{t(pageFailed ? "common.retry" : "common.loadMore")}</button>}</div>}
              </ArtworkProximity>
            </div>
            {!items.length && !busy && pageFailed && <Empty icon={<Search/>} title={t("detail.row.failed")} onRetry={() => void loadPage(true)}/>}
            {!items.length && !busy && !pageFailed && <Empty icon={<Search/>}
              title={t(submittedQuery ? "catalog.emptySearchTitle" : searchRequired ? "catalog.needQueryTitle" : "catalog.emptyTitle")}
              text={submittedQuery ? t("catalog.emptySearchText", { count: sourceCount }) : t(searchRequired ? "catalog.needQueryText" : "catalog.emptyText")}/>}
            {busy && <div className="loading">{t("common.loading")}</div>}
          </section><section ref={detailRef} className={`panel detail-panel ${selected ? "mobile-open" : ""} ${selected?.videos?.length && episodesOpen ? "series-episodes-layout" : ""} ${sourcesLoaded && (selected?.videos?.length ? selectedVideo && !episodesOpen : true) ? "series-sources-layout" : ""} ${detailCompact ? "hero-compact" : ""}`}>{selected ? <>
            <div className="mobile-detail-head catalog-detail-head"><button data-back={selected.videos?.length && selectedVideo && !episodesOpen ? 2 : 1} onClick={selected.videos?.length && selectedVideo && !episodesOpen ? () => setEpisodesOpen(true) : closeMeta}><ChevronLeft/> {t(selected.videos?.length && selectedVideo && !episodesOpen ? "episodes.heading" : "catalog.results")}</button><strong>{selected.name}</strong>
              {/* A phone has no room for one more chip in the row, and the head is where that
                  layout keeps its chrome: the same control, in the corner its own spacer held. */}
              {(selected.type === "movie" || selected.type === "series") && <button type="button" className="detail-info detail-info-head" aria-label={t("catalog.openDetail")} title={t("catalog.openDetail")} onClick={openSelectedDetail}><Info/></button>}
            </div>
            <div className="detail-primary"><DetailHero className={selected.videos?.length ? "series-hero" : ""} background={selected.background}
              gallery={panelGallery.length > 0 ? <button className={`gallery-open ${panelGallery[0].shape}`} onClick={() => presentGallery(panelGallery, panelRef)} title={t("gallery.openHint")}><img src={panelGallery[0].url} alt="" onError={hideBroken}/><span><Images/> {panelGallery.length > 1 ? t("gallery.stillCount", { count: panelGallery.length }) : t("gallery.enlarge")}</span></button> : undefined}
              chips={<TitleChips leading={<><button className={`watch-star ${inWatchlist(selected.type, selected.id) ? "on" : ""}`} title={t(inWatchlist(selected.type, selected.id) ? "favorite.remove" : "favorite.add")}
                onClick={() => void toggleWatchlist(selected, panelAddonKey(selectedStream?.addonKey))}><Star/></button>{!child && (selected.type === "movie" || selected.type === "series") && <button className="list-chip" aria-label={t("lists.addTo")} title={t("lists.addTo")} onClick={() => setAddToListTitle({ type: selected.type as "movie" | "series", id: selected.id, name: selected.name, ...(selected.year ? { year: String(selected.year) } : {}), ...(selected.poster ? { poster: selected.poster } : {}), origin: { kind: "catalog" as const } })}><ListPlus/></button>}{(selected.type === "series" || selected.type === "movie" || Boolean(selected.videos?.length)) && <FollowChip title={panelFollowTitle(selected)} offer={selected.type !== "movie" || movieHasNoSource}/>}</>} kind={t(selected.type === "series" ? "catalog.oneSeries" : "catalog.oneMovie")} age={panelAge} trailer={titleTrailer} onTrailer={setTrailerOpen} secureMode={settings.secureMode}
                {...(selected.type === "movie" || selected.type === "series" ? { trailing: <button type="button" className="detail-info" aria-label={t("catalog.openDetail")} title={t("catalog.openDetail")} onClick={openSelectedDetail}><Info/></button> } : {})}/>}
              copy={<><h2>{selected.name}</h2>{selectedFactText && <p className="meta-line">{selectedFactText}</p>}<DetailRatings imdb={panelScores.imdb} tmdb={panelScores.tmdb} tmdbVotes={panelScores.tmdbVotes} rottenTomatoes={panelScores.rottenTomatoes} metacritic={panelScores.metacritic} letterboxd={panelScores.letterboxd} {...(panelScores.links ? { links: panelScores.links } : {})} sites={titleLinks}/><DetailDescription text={selected.description} loading={metaLoading} identityKey={selected.id} skeleton={skeletonLines}/></>}/></div>

            <div className="detail-workflow">
            {selected.videos?.length ? !(chosenEpisode && sourcesLoaded) && <div className={`episodes ${chosenEpisode ? "collapsed" : ""}`}>{chosenEpisode ?? <><div className="subhead episode-head"><h3>{t("episodes.heading")}</h3><div className="episode-tools">{seasons.length > 1 && <select className="season-select" aria-label={t("episodes.season")} value={activeSeason ?? ""} onChange={(event) => setSeason(Number(event.target.value))}>{seasons.map((value) => <option key={value} value={value}>{value === 0 ? t("episodes.specials") : t("episodes.seasonNumber", { season: value })}</option>)}</select>}{!child && activeSeason != null && !remoteFilterId(streamAddon) && !(selectedStream && isRemoteStream(selectedStream)) && <button title={activeSeason === 0 ? t("episodes.downloadSpecials") : t("episodes.downloadSeason", { season: activeSeason })} onClick={() => void enqueueEpisodes("season")}><Download/> {activeSeason === 0 ? t("episodes.specials") : t("episodes.seasonShort", { season: activeSeason })}</button>}{!child && !remoteFilterId(streamAddon) && !(selectedStream && isRemoteStream(selectedStream)) && <button title={t("episodes.downloadShow")} onClick={() => void enqueueEpisodes("series")}><Download/> {t("episodes.wholeShow")}</button>}{selectedVideo ? <button onClick={() => setEpisodesOpen(false)}>{t("common.collapse")}</button> : <span>{visibleEpisodes.length}</span>}</div></div><div className="episode-list" onScroll={(event) => compactOnScroll(event, detailCompact, setDetailCompact, true)}>{visibleEpisodes.map((video, index) => <button key={video.id || index} className={selectedVideo?.id === video.id ? "selected" : ""} onClick={() => { setEpisodesOpen(false); void loadSources(video); }}><b>{video.season != null ? `${String(video.season).padStart(2,"0")}×${String(video.episode || 0).padStart(2,"0")}` : index + 1}</b><span>{video.title || video.name || t("episodes.one")}</span><ChevronRight/></button>)}</div></>}</div> : !sourcesLoaded && <button className="primary wide" onClick={() => loadSources()} disabled={busy}>{t("sources.load")}</button>}
            {sourcesLoaded && (!selected.videos?.length || !episodesOpen) && <div className="sources"><div className={`subhead ${chosenEpisode ? "sources-episode" : ""}`}>{chosenEpisode ?? <h3>{t("sources.heading")}</h3>}<span>{sourceRows.length === sourceTotal ? sourceTotal : t("sources.ofTotal", { shown: sourceRows.length, total: sourceTotal })}{pendingSources > 0 ? ` · ${t("sources.loadingFrom", { count: pendingSources })}` : ""}</span></div>
              <SourceFilters visible={offered.length > 1 || localStreams.length > 0 || remoteGroups.length > 0} addon={{
                value: streamAddon, onChange: setStreamAddon,
                all: { label: t("sources.allAddons"), count: byLanguage.length + localByLanguage.length + remoteFlat.length },
                options: [
                  ...((localStreams.length > 0 || localSelected) ? [{ value: LOCAL_SOURCE, label: t("sources.localFilter"), count: localStreams.length }] : []),
                  // Local copies, remote libraries, then addons: the order the rows themselves take.
                  ...remoteByLanguage.map((group) => ({ value: remoteSourceFilter(group.libraryId), label: `${remoteProviderLabel(group.provider)} · ${group.name}`, count: group.streams.length })),
                  ...(remoteSelected !== undefined && !remoteByLanguage.some((group) => group.libraryId === remoteSelected) ? [{ value: streamAddon, label: remoteLibraryLabel(remoteSelected), count: 0 }] : []),
                  ...streamAddons.map(([name, count]) => ({ value: name, label: name, count })),
                ],
              }} {...(streamLangs.length > 0 ? { language: {
                value: streamLanguage, onChange: setStreamLanguage,
                all: { label: t("sources.anyLanguage"), count: languageSources.length },
                options: streamLangs.map(([code, count]) => ({ value: code, label: label(code), count })),
              } } : {})} sort={{ value: streamSort, onChange: chooseStreamSort }} profiles={sourceProfiles}
              {...(homeStreamSort && streamSort === defaultStreamSort ? { awayOrder: sourceSortLabel(defaultStreamSort, sourceProfiles) } : {})}/>
              <SourceRows rows={sourceRows} selected={selectedStream} onSelect={setSelectedStream} onPicked={() => { pickedRef.current = true; viewerChoseSourceRef.current = true; }}
                titleLanguage={metaLanguage} ruleId={sortRuleId(streamSort) ?? defaultRuleId}
                listRef={sourceListRef}
                onScroll={(event) => compactOnScroll(event, detailCompact, setDetailCompact, true)}
                probe={(stream) => isLocalStream(stream) && selectedStream === stream
                  ? [...new Set((inspection?.audioTracks ?? []).map((track) => track.language).filter((language): language is string => Boolean(language)))] : []}/>
              {!sourceRows.length && sourcesPending && <div className="no-sources">{t("sources.asking")}</div>}
              {!sourceRows.length && !sourcesPending && (!offered.length || localSelected || remoteSelected !== undefined) && <div className="no-sources">{sourcesFailed && !localSelected && remoteSelected === undefined
                ? <>{t("player.sourcesFailed")} <button type="button" className="link-button" onClick={() => void loadSources(selectedVideo ?? undefined)}>{t("common.retry")}</button></>
                : t("sources.none")}</div>}
              {!child && Boolean(offered.length) && !sourceRows.length && !sourcesPending && !localSelected && hiddenTorrents && !addonFilter && !streamLanguage && <div className="no-sources">
                {admin
                  ? <>{t("sources.onlyTorrentsBefore")} <button className="link-button" onClick={() => { openSettingsSection("services"); requestView("settings"); }}>{t("nav.settings")}</button> {t("sources.onlyTorrentsAfter")}</>
                  : t("sources.onlyTorrentsUser")}
              </div>}
              {Boolean(offered.length) && !sourceRows.length && !sourcesPending && !localSelected && !(hiddenTorrents && !addonFilter && !streamLanguage) && <div className="no-sources">{t("sources.noneMatchFilter", { count: offered.length })} <button className="link-button" onClick={() => { setStreamAddon(""); setStreamLanguage(""); }}>{t("sources.clearFilters")}</button></div>}
              {notices.map((notice) => <p className="notice" key={notice.sourceId}><b>{notice.addonName}</b> {noticeText(notice)}</p>)}
              {remoteDiscoveryError && <p className="notice" role="alert"><b>{t("mediaServer.remoteTitle")}</b> {remoteDiscoveryError} <button className="link-button" onClick={() => retryRemoteGroups()}>{t("home.retry")}</button></p>}
              <FailedLibraries failed={remoteGroups.filter((group) => group.error)} retry={retryRemoteLibrary}/>
              {selectedStream?.kind === "torrent" && <p className="notice">{t("sources.torrentNotice")}</p>}
              <div className="source-footer"><div className="source-info"><Subtitles/> {t("sources.subtitleCount", { count: selectedLocalPath ? 0 : subtitles.length + (selectedStream?.subtitles?.length || 0) })}
                {inspection && <> · <b>{t("sources.audioInFile")}</b> {inspection.audioTracks.length ? inspection.audioTracks.map((track, index) => <em className="lang-badge" key={index}>{label(track.language)}</em>) : "—"}
                · <b>{t("sources.subtitlesInFile")}</b> {inspection.subtitleTracks.length ? inspection.subtitleTracks.map((track, index) => <em className="lang-badge" key={index}>{label(track.language)}</em>) : "—"}</>}
              {selectedStream?.playable && selectedStream.kind !== "online" && !inspection && <> · {t("sources.probing")}</>}</div><div className="action-slot"><div className="actions"><button className="primary" disabled={!canPlay} onClick={startCatalogPlayback}><CirclePlay/> {t("player.play")}</button>{selectedLocalPath ? <button onClick={() => revealLibraryCopy(selectedLocalPath)}><FolderOpen/> {t("library.showInLibrary")}</button> : !child && <div className="split-button"><button disabled={!selectedStream || !canQueue(selectedStream, settings.realDebridConfigured)} onClick={primarySave}><HardDrive/> {t("save.toLibrary")}</button><button className="split-button-toggle" disabled={!canOpenCatalogueSave} aria-haspopup="dialog" aria-label={t("save.toLibraryElsewhere")} title={t("save.toLibraryElsewhere")} onClick={() => openSingleDownload()}><ChevronDown/></button></div>}{!child && (() => {
                const action = selectedPocketAction;
                const disabled = action.kind === "saving" || (action.kind === "save"
                  && (!canSaveToDevice || (!kept && Boolean(selectedStream && isRemoteStream(selectedStream)))));
                const label = pocketLabel(action, "save.toDevice");
                return <button disabled={disabled} aria-label={label} title={label} onClick={() => {
                  const save = () => selectedLocalPath ? downloadLibraryFile(selectedLocalPath) : downloadStreamToDevice();
                  void (selectedPocketTarget ? runPocketAction(kept, selectedPocketTarget, save) : save());
                }}>{action.kind === "remove" ? <Trash2/> : <Download/>} {action.kind === "save" ? label : t(action.kind === "saving" ? "common.saving" : "common.remove")}</button>;
              })()}</div></div></div>
            </div>}
            </div>
          </> : <Empty icon={<Film/>} title={t("catalog.pickTitle")} text={t("catalog.pickText")}/>}</section></div>
        </>}
      </section>}
      {view === "search" && buildInfo?.searchEverywhere && <SearchEverywhere search={searchEverywhere} shape={settings.searchTileShape} onToggleShape={() => void toggleShape("searchTileShape")}
        searchable={searchable} recent={searchState?.saveHistory ? searchState.recent.map((entry) => entry.query) : []}
        onRecord={recordSearch} onForget={forgetSearch} onRefreshRecent={() => void loadSearchState()} onOpenMember={openSearchMember} onOpenCanonical={openSearchCanonical}
        onOpenPerson={(person) => openPersonLayer(person, { backLabel: t("searchAll.backToSearch") })}
        nameSearchNotice={Boolean(personNameSearch)}/>}
      {view === "library" && <section ref={libraryPageRef} hidden={catalogueDetail ? true : undefined} {...(catalogueDetail || personLayer || rowLayer ? { "data-covered": "" } : {})} className={`library-page${remoteRootsPresent && !remoteOpen && !browsePath && !localDetail ? " library-remote-roots" : ""}${(remoteOpen ? remoteCompact : libraryCompact) ? " library-compact" : ""}`} {...chromeGestures(() => browseScrollRef.current)} onKeyDown={(event) => { if (event.key === "Escape") setMenuFor(null); }} onClick={() => menuFor && setMenuFor(null)}>
        {searchReturn && <button type="button" data-back="" className="search-return" onClick={returnToSearch}><ChevronLeft/> {t("searchAll.backToSearch")}</button>}
        <Heading eyebrow={t("library.eyebrow")} title={t("library.title")}/>
        <LazyScreenBoundary><Suspense fallback={remoteRootsFallback}><RemoteLibraryBrowser.Screen onRootPresenceChange={setRemoteRootsPresent} hideRoots={Boolean(browsePath) || Boolean(localDetail)} audioLanguage={settings.audioLanguage} subtitleLanguage={settings.subtitleLanguage} secondSubtitleLanguage={settings.secondSubtitleLanguage ?? "en"} subtitleMenuPreferredOnly={settings.subtitleMenuPreferredOnly === true} onError={fail} hideSpoilers={settings.hideSpoilers === true} onOpenItemChange={reportRemotePlace}
          sourceProfiles={sourceProfiles} defaultSort={defaultStreamSort} homeSort={homeStreamSort}
          libraryTileShape={settings.libraryTileShape} onToggleLibraryShape={() => void toggleShape("libraryTileShape")}
          views={views} onPersistPrefs={persistRemotePrefs}
          onOpenChange={(open) => { setRemoteOpen(open); if (!open) setRemoteCompact(false); }}
          compact={remoteCompact} onCompactChange={setRemoteCompact}
          {...(remoteTarget ? { initialTarget: remoteTarget } : {})} fromSearch={searchReturn !== null} onPersonalChange={refreshPersonal}
          uiLanguage={settings.uiLanguage} secureMode={settings.secureMode} onTrailer={setTrailerOpen}
          onGallery={presentGallery} resetSignal={libraryReset}
          downloadLibraries={libraries} onDownloadQueued={() => { notify(t("downloads.queued")); void loadDownloads(); }}
          mayManageFiles={(library) => libraryRights.inLibrary("manageFiles", library)} onLibraryJob={(id) => void trackQueuedOp(id)}
          onCatalogueDownload={(stream, detail) => openCatalogueDownload(detail, stream, false)}
          {...(!child && (bulkDownloadAllowed || pocketDevice) ? { onSeriesBulk: setSeriesBulk } : {})}
          onNotify={notify}
          accountScope={session!.username} addons={addons} realDebridConfigured={settings.realDebridConfigured}
         /></Suspense></LazyScreenBoundary>
        {!remoteOpen && <div className="panel browse-panel">
        <div className="browse-head">
        <div className="browse-bar">
          <nav className="crumbs" ref={localCrumbsRef} aria-label={t("library.breadcrumbs")}>
            {(browsePath || localDetail || openSeries) && <button data-back={libraryLevels || undefined} className="library-back" aria-label={localDetail ? t("mediaServer.back") : t("library.folderUp")} onClick={libraryBack}><ChevronLeft/></button>}
            <button onClick={() => {
              setFromFavorites(false);
              // The root crumb is the group's own listing only while the group sits at the root.
              if (openSeries && browsePath === "") closeOpenSeries(true);
              else goLocalFolder("");
            }}
              disabled={!browsePath && !localDetail && !openSeries}><HardDrive/> {t("nav.library")}</button>
            {(fromFavorites || browsePath === ":favorites") && <span>
              <ChevronRight/>
              <button disabled={browsePath === ":favorites" && !localDetail} onClick={() => { setBrowseQuery(""); setLocalDetail(null); setBrowsePath(":favorites"); }}>{t("favorite.off")}</button>
            </span>}
            {!browsePath.startsWith(":") && foldersTo(browsePath).map((folder, index, all) => <span key={folder}>
              <ChevronRight/>
              {/* Segment zero is a library id; the id is never shown. */}
              <button
                aria-current={index === all.length - 1 && openLocalSeries && !openSeries ? "page" : undefined}
                disabled={index === all.length - 1 && !localDetail && !openSeries}
                onClick={() => {
                  if (openSeries && index === all.length - 1) closeOpenSeries(true);
                  else goLocalFolder(folder);
                }}
              >{folder === DEVICE_ROOT ? t("downloads.section.pocket") : libraries.find((library) => library.id === folder)?.name ?? folder.slice(folder.lastIndexOf("/") + 1)}</button>
            </span>)}
            {openSeries && <span>
              <ChevronRight/>
              <button aria-current={localDetail ? undefined : "page"} disabled={!localDetail} onClick={closeLocalDetail}>
                {openSeries.name}
              </button>
            </span>}
            {localDetail && <span>
              <ChevronRight/>
              <button aria-current="page" disabled>{localDetail.item.kind === "file" ? (localDetail.item.season != null ? `${localDetail.item.season}×${String(localDetail.item.episode ?? 0).padStart(2, "0")} ${localDetail.item.label}` : localDetail.item.label) : localDetail.item.name}</button>
            </span>}
          </nav>
          <div className="browse-tools">
            <div className={`fold browse-fold${libraryCompact ? " closed" : ""}`}><div className="browse-fold-inner" data-phone-tools={phoneBars || undefined}>
            {!libraryList && !localDetail && !openLocalSeries && <div className="search-input"><Search/><input autoCorrect="off" value={browseQuery} aria-label={t("library.filter")} placeholder={t("library.filterPlaceholder")} onChange={(event) => setBrowseQuery(event.target.value)}/></div>}
            {!libraryList && !localDetail && !openLocalSeries && <select aria-label={t("common.sorting")} value={browseSort} onChange={(event) => {
              const next = event.target.value as LibrarySort;
              setBrowseSort(next);
              // Dates and sizes start with the largest value; names start with A.
              setBrowseDesc(next === "added" || next === "size");
              persistLibraryPrefs({ sort: next, order: next === "added" || next === "size" ? "desc" : "asc" });
            }}>
              <option value="name">{t("library.sortName")}</option><option value="added">{t("library.sortAdded")}</option>
              <option value="size">{t("library.sortSize")}</option><option value="random">{t("library.sortRandom")}</option>
            </select>}
            {!libraryList && !localDetail && !openLocalSeries && !onDevice && browsePath !== ":favorites" && <select className="status-filter" aria-label={t("library.statusFilter")} value={libraryStatus} onChange={(event) => {
              setLibraryStatus(event.target.value as TitleStatus | "");
            }}>
              <option value="">{t("library.statusAll")}</option>
              <option value="watching">{t("titleStatus.watching")}</option>
              <option value="planned">{t("titleStatus.planned")}</option>
              <option value="finished">{t("titleStatus.finished")}</option>
              <option value="dropped">{t("titleStatus.dropped")}</option>
            </select>}
            {!libraryList && !localDetail && !openLocalSeries && <button title={t(browseDesc ? "common.descending" : "common.ascending")} aria-label={t(browseDesc ? "common.descending" : "common.ascending")} onClick={() => { setBrowseDesc((value) => !value); persistLibraryPrefs({ order: browseDesc ? "asc" : "desc" }); }} disabled={browseSort === "random"}>
              {browseDesc ? <ArrowDown/> : <ArrowUp/>}
            </button>}
            {/* Plays this folder and every folder under it in random order; the player then moves on to
                the next random title instead of the next file. */}
            {!libraryList && !listsLibraries && !localDetail && !openLocalSeries && !onDevice && !browsePath.startsWith(":") && <button title={t("library.playRandom")} aria-label={t("library.playRandom")} onClick={() => void startRandom(browsePath)}>
              <Shuffle/>
            </button>}
            {/* Only while the scan has something waiting: with nothing to confirm the filter
                would list an empty folder and say nothing about why. */}
            {!libraryList && !localDetail && !openLocalSeries && !onDevice && suggestionCount > 0 && <button className={onlyUnconfirmed ? "active-filter" : ""} title={t("library.onlyUnconfirmed")} aria-label={t("library.onlyUnconfirmed")}
              aria-pressed={onlyUnconfirmed} disabled={browsePath === ":favorites"}
              onClick={() => setOnlyUnconfirmed((value) => !value)}><Sparkles/></button>}
            {canGroupSeries && <button className={browseGroupSeries ? "active-filter" : ""} title={t("filmSeries.group")} aria-label={t("filmSeries.group")}
              aria-pressed={browseGroupSeries} onClick={() => {
                const next = !browseGroupSeries;
                setBrowseGroupSeries(next);
                persistLibraryPrefs({ groupSeries: next });
              }}><Layers/></button>}
            {!libraryList && !localDetail && !openLocalSeries && <button title={t(browseView === "grid" ? "library.viewRows" : "library.viewTiles")} aria-label={t(browseView === "grid" ? "library.viewRows" : "library.viewTiles")} onClick={() => { setBrowseView((value) => value === "grid" ? "list" : "grid"); persistLibraryPrefs({ view: browseView === "grid" ? "list" : "grid" }); }}>
              {browseView === "grid" ? <List/> : <LayoutGrid/>}
            </button>}
            {(onDevice || mayChangeHere || pocketDevice) && !libraryList && !localDetail && !openLocalSeries && <button className={selectionMode ? "active-filter" : ""} title={t("library.selectMode")} aria-label={t("library.selectMode")} aria-pressed={selectionMode}
              onClick={() => { setMenuFor(null); if (selectionMode) leaveSelection(); else setSelectionMode(true); }}><Check/></button>}
            </div></div>
            {/* What a folded header keeps: where the tiles stand, the tools, and the way back. */}
            <div className="browse-keep">
            {localFolderActive && localSeries && !localDetail && <button className="title-detail-toggle" aria-label={t("library.titleDetail")} title={t("library.titleDetail")} onClick={() => {
              setMenuFor(null);
              setLocalFolderView(null);
              setBrowsePath(localSeries.path);
              setLocalSeriesRefresh((value) => value + 1);
            }}><Info/><span>{t("library.titleDetail")}</span></button>}
            {openSeries && !localDetail && firstSeriesDetailItem && <button className="title-detail-toggle" aria-label={t("filmSeries.full")} title={t("filmSeries.full")} onClick={() => {
              setMenuFor(null);
              openLocalDetail(firstSeriesDetailItem);
            }}><Film/><span>{t("filmSeries.full")}</span></button>}
            {!child && !libraryList && !localDetail && !openLocalSeries && browseView === "grid" && <button className="shape-toggle" title={t(settings.libraryTileShape === "wide" ? "library.shapePoster" : "library.shapeWide")} aria-pressed={settings.libraryTileShape === "wide"} onClick={() => void toggleShape("libraryTileShape")}>{settings.libraryTileShape === "wide" ? <RectangleVertical/> : <RectangleHorizontal/>}</button>}
            {!child && !onDevice && (admin || libraries.length > 1 || mayAddFolder && !libraryList && !localDetail && !openLocalSeries) && <div className="library-maintenance" onKeyDown={(event) => {
              if (event.key === "Escape" && menuFor === ":library-tools") event.currentTarget.querySelector<HTMLButtonElement>(".library-maintenance-toggle")?.focus();
            }}>
              <button className="library-maintenance-toggle" aria-label={t("library.tools")} title={t("library.tools")} aria-expanded={menuFor === ":library-tools"} aria-controls="library-maintenance-actions" onClick={(event) => {
                event.stopPropagation();
                setMenuFor(menuFor === ":library-tools" ? null : ":library-tools");
              }}><MoreVertical/></button>
              <div id="library-maintenance-actions" className={`library-maintenance-actions${menuFor === ":library-tools" ? " open" : ""}`}>
                {admin && <><button title={t("library.scan")} onClick={() => void startScan()} disabled={scanning}>
                  <Sparkles/> {t("library.scan")}
                </button>
                <button title={t("library.rescanHint")} onClick={() => void startScan({ force: true })} disabled={scanning}>
                  <RefreshCw/> {t("library.rescan")}
                </button>
                <button title={t("library.recheckAutomaticHint")} onClick={() => void recheckAutomatic()} disabled={scanning || !currentLibraryId}>
                  <ShieldQuestion/> {t("library.recheckAutomatic")}
                </button></>}
                {mayAddFolder && !libraryList && !localDetail && !openLocalSeries && <button title={t("library.createFolder")} onClick={() => { setMenuFor(null); setNaming("folder"); }}>
                  <Plus/> {t("library.createFolder")}
                </button>}
                {/* One library is one thing to manage: the settings section holds it, and the
                    toolbar stays the row it has always been. More than one and managing them
                    is a browse-time job, so the shortcut appears. */}
                {libraries.length > 1 && <button className="library-manager-shortcut" title={t("library.libraries")} onClick={() => { setMenuFor(null); setLibraryManagerOpen(true); }}>
                  <Library/> {t("library.libraries")}
                </button>}
              </div>
            </div>}
            <button className="header-expand" title={t("library.showTools")} aria-label={t("library.showTools")} aria-expanded={!libraryCompact} onClick={() => { holdHeaderOpen(); setLibraryCompact(false); }}><SlidersHorizontal/></button>
            </div>
          </div>
        </div>
        {libraryScan && (libraryScan.status === "running" || libraryScan.status === "paused") && <div className="library-scan-status" role="status">
          <span>{t("library.scanProgress", { done: libraryScan.done, total: libraryScan.total, matched: libraryScan.matched })}</span>
          {libraryScan.pauseReason === "playback" && <span>{t("library.scanPausedPlayback")}</span>}
          {libraryScan.pauseReason === "download" && <span>{t("library.scanPausedDownload")}</span>}
          {libraryScan.pauseReason === "breaker" && <span>{t("library.scanPausedAddon")}</span>}
          {libraryScan.pauseReason === "operation" && <span>{t("library.scanPausedOperation")}</span>}
          <button type="button" onClick={() => void stopScan()}>{t("library.scanStop")}</button>
        </div>}
        {activeLibraryOp && <div className="library-op-status" role="status">
          <div><strong>{t(`library.bulkOp.${activeLibraryOp.op}` as Key)}</strong>
            <span>{t("library.bulkProgress", { done: activeLibraryOp.done + activeLibraryOp.failed, total: activeLibraryOp.total, failed: activeLibraryOp.failed })}</span></div>
          <span className="library-op-progress"><i style={{ width: `${Math.min(100, Math.round(operationProgress * 100))}%` }}/></span>
          {activeLibraryOp.pauseReason && activeLibraryOp.pauseReason !== "queue" && <small>{t(`library.bulkPaused.${activeLibraryOp.pauseReason}` as Key)}</small>}
          <button type="button" onClick={() => void api.cancelLibraryOp(activeLibraryOp.id).then(refreshLibraryOps).catch(fail)}>{t("common.cancel")}</button>
        </div>}
        {selectionMode && <div className="library-bulk-bar" role="toolbar" aria-label={t("library.bulkActions")}>
          <strong>{t("library.selectedCount", { count: selectedPaths.size })}</strong>
          {onDevice ? <button className="danger" disabled={!selectedPaths.size} onClick={() => void removeSelectionFromDevice()}><Trash2/> {t("downloads.pocket.remove")}</button> : <>
          {pocketDevice && <button disabled={!selectedPaths.size} onClick={saveSelectionToDevice}><Download/> {t("library.downloadToDevice")}</button>}
          {mayManagePicked && <button disabled={!selectedPaths.size} onClick={() => openBulkDestination(false)}><FolderInput/> {t("library.move")}</button>}
          {(mayManagePicked || copyTargets(currentLibrary)) && <button disabled={!selectedPaths.size} onClick={() => openBulkDestination(true)}><Copy/> {t("library.copy")}</button>}
          {mayManagePicked && <button disabled={!selectedPaths.size} onClick={() => setRenamePaths([...selectedPaths])}><PenLine/> {t("library.renamePattern")}</button>}
          {admin && <><button disabled={!selectedPaths.size} onClick={() => void startBulk({ op: "favorite", items: [...selectedPaths], favorite: true })}><Star/> {t("favorite.add")}</button>
          <button disabled={!selectedPaths.size} onClick={() => void startBulk({ op: "favorite", items: [...selectedPaths], favorite: false })}><Star/> {t("favorite.remove")}</button></>}
          {mayEditPicked && <><button disabled={!selectedPaths.size} onClick={() => setBulkIdentifyPaths([...selectedPaths])}><Sparkles/> {t("library.identify")}</button>
          <button disabled={!selectedPaths.size} onClick={() => void startBulk({ op: "unmatch", items: [...selectedPaths] })}><X/> {t("library.unmatch")}</button>
          <button disabled={!selectedPaths.size} onClick={() => void startBulk({ op: "skipLookup", items: [...selectedPaths], skipLookup: true })}><SearchX/> {t("library.skipLookup")}</button>
          <button disabled={!selectedPaths.size} onClick={() => void startBulk({ op: "skipLookup", items: [...selectedPaths], skipLookup: false })}><Search/> {t("library.allowLookup")}</button>
          <button disabled={!selectedPaths.size} onClick={() => void startBulk({ op: "mosaic", items: [...selectedPaths], mosaic: false })}><ImageOff/> {t("library.mosaicHide")}</button>
          <button disabled={!selectedPaths.size} onClick={() => void startBulk({ op: "mosaic", items: [...selectedPaths], mosaic: true })}><Images/> {t("library.mosaicShow")}</button>
          <button disabled={!selectedPaths.size} onClick={() => void startBulk({ op: "artwork", items: [...selectedPaths] })}><Images/> {t("library.regenerateArtwork")}</button></>}
          {admin && <button disabled={!selectedPaths.size} onClick={() => void startBulk({ op: "forget", items: [...selectedPaths] })}><RotateCcw/> {t("library.markUnwatched")}</button>}
          {mayManagePicked && <button className="danger" disabled={!selectedPaths.size} onClick={deleteBulk}><Trash2/> {t("common.delete")}</button>}
          </>}
          <button onClick={leaveSelection}><X/> {t("common.cancel")}</button>
        </div>}
        </div>
        <div className="browse-scroll" ref={browseScrollRef} onScroll={(event) => {
          if (!restoringScroll.current && !playerOpenRef.current && !localDetail) scrollByView.current.library = event.currentTarget.scrollTop;
          compactOnScroll(event, libraryCompact, setLibraryCompact);
          scheduleViewAnchor();
        }}>
        <ArtworkProximity scroller={browseScrollRef}>
        {localDetail ? <LocalLibraryDetail key={`${localDetailEdition}:${localDetail.item.path}`}
          {...localLibraryDetailProps(localDetail.item, { live: liveLocalItem })}/> : openLocalSeries ? localSeriesState.loading
          ? <div className="loading" role="status">{t("common.loading")}</div>
          : localSeriesState.error ? <div className="remote-error" role="alert"><span>{localSeriesState.error}</span>
            <button type="button" onClick={() => setLocalSeriesRefresh((value) => value + 1)}>{t("common.retry")}</button></div>
          : !localSeriesState.episodes.length ? <p className="identify-hint">{t("mediaServer.noEpisodes")}</p>
          : seriesEpisode ? <>
            {localWatched.failed && <div className="remote-error" role="alert">{t("episodes.markFailed")}</div>}
            <LocalLibraryDetail key={`${localDetailEdition}:${seriesEpisode.path}`}
            {...localLibraryDetailProps({ kind: "file", ...seriesEpisode, series: { name: openLocalSeries.catalogName || openLocalSeries.name } }, {
              show: { path: openLocalSeries.path, title: openLocalSeries.catalogName || openLocalSeries.name, episodes: localSeriesState.episodes.length },
              episodes: (catalogue) => <LocalEpisodePicker
                files={localSeriesState.episodes}
                {...(pocketDevice ? { onKeep: (paths: string[]) => { keepLibraryFiles(paths); } } : {})}
                catalogue={catalogue}
                selectedPath={seriesEpisode.path}
                isWatched={(file) => episodeWatched(localWatched.answer, file.season ?? undefined, file.episode ?? undefined)}
                hideSpoilers={settings.hideSpoilers === true}
                onPick={(path) => setLocalSeriesEpisode({ path })}
                season={localSeriesSeason}
                onSeason={setLocalSeriesSeason}
                {...(localWatched.answer?.enabled && localWatched.answer.type === "series" ? {
                  watchedMenu: {
                    onSeason: (season: number, watched: boolean) => void markLocalSeriesWatch({ scope: "season", season, watched }),
                    onUpTo: (key: string) => {
                      const file = localSeriesState.episodes.find((episode) => episode.path === key);
                      if (typeof file?.season === "number" && typeof file.episode === "number") {
                        void markLocalSeriesWatch({
                          scope: "upTo",
                          season: file.season,
                          episode: file.episode,
                          watched: true,
                        });
                      }
                    },
                    onShow: (watched: boolean) => void markLocalSeriesWatch({ scope: "title", watched }),
                  },
                } : {})}/>,
              seriesPoster: liveLocalSeries?.poster ?? openLocalSeries.poster,
              seriesKey: openLocalSeries.path,
              favorite: liveLocalSeries?.favorite ?? openLocalSeries.favorite ?? false,
              favoritePath: openLocalSeries.path,
              watchState: localEpisodeWatchState,
              ...(bulkDialogAllowed ? {
                onBulkDownload: (request: CatalogueBulkRequest) => {
                  const library = libraryOfPath(libraries, openLocalSeries.path);
                  const prefix = library ? `${library.id}/` : "";
                  const relative = library
                    ? openLocalSeries.path === library.id ? ""
                      : openLocalSeries.path.startsWith(prefix) ? openLocalSeries.path.slice(prefix.length)
                        : openLocalSeries.path
                    : "";
                  const own = library && relative && offeredLibraries(libraries, "series").some((candidate) => candidate.id === library.id)
                    ? {
                      target: { libraryId: library.id, subfolder: relative, layout: "structured" as const },
                      title: relative.split("/").at(-1)!,
                    }
                    : undefined;
                  setSeriesBulk({
                    ...request,
                    held: heldEpisodes(localSeriesState.episodes),
                    ...(own ? { own } : {}),
                  });
                },
              } : {}),
              onOpenFolder: () => {
                setMenuFor(null);
                setLocalFolderView(openLocalSeries.path);
              },
            })}
            ratedSeries={openLocalSeries.path}
            titleStatus={localTitleStatus}
            hideSpoilers={settings.hideSpoilers === true}/>
          </> : null : <>
        {!browsePath && !scanHintDismissed && !libraryScan?.finishedAt && (browse?.total ?? 0) >= 10 && <div className="library-scan-hint" role="status">
          <span>{t("library.scanHint")}</span>
          <button type="button" onClick={dismissScanHint}>{t("library.dismissHint")}</button>
        </div>}
        {suggestionCount > 0 && !scanning && <div className="library-scan-hint" role="status">
          <span>{t("library.suggestionsWaiting", { count: suggestionCount })}</span>
          <button type="button" onClick={() => setSuggestionsOpen(true)}>{t("library.suggestionsReview")}</button>
        </div>}
        {deviceTile && !listedBrowse?.items.length && <div className="browse-grid">{deviceTile}</div>}
        {!listedBrowse || !listedBrowse.items.length
          ? (browseBusy || (!listedBrowse && !browseFailed) ? <div className="loading">{t("common.loading")}</div>
            : browseFailed ? <Empty icon={<HardDrive/>} title={t("mediaServer.loadFailed")} onRetry={() => void loadBrowse(browsePath)}/>
            : listedBrowse?.unreachable ? <Empty icon={<HardDrive/>} title={t("library.unreachableTitle")} text={admin ? t("library.unreachableText") : undefined} onRetry={() => void loadBrowse(browsePath)}/>
            : <Empty icon={<HardDrive/>} title={t(browseQuery ? "library.emptyFilterTitle" : onlyUnconfirmed ? "library.emptyUnconfirmedTitle" : browsePath === ":favorites" ? "library.emptyFavoritesTitle" : child ? "library.childEmptyTitle" : "library.emptyTitle")} text={t(browseQuery ? "library.emptyFilterText" : onlyUnconfirmed ? "library.emptyUnconfirmedText" : browsePath === ":favorites" ? "library.emptyFavoritesText" : child ? "library.childEmptyText" : !admin && !onDevice && !libraries.length ? "library.noneGranted" : "library.emptyText")}/>)
          : <>
            <div className={browseView === "grid" ? "browse-grid" : "browse-rows"}>
              {deviceTile}
              {listedBrowse.items.map((item) => item.kind === "library"
                ? <LibraryTile key={item.path} name={item.name} meta={libraryMeta(item)} posters={item.posters} mosaic={item.mosaic} poster={item.poster}
                    fallback={<HardDrive/>} count={item.unreachable ? undefined : item.fileCount} enabled={item.enabled} unreachable={item.unreachable} path={item.path}
                    action={item.enabled ? <><FolderOpen/> {t("library.openFolder")} <ChevronRight/></> : t("library.disabled")}
                    onOpen={() => {
                      pendingSeriesFocus.current = null;
                      setBrowseQuery(""); setFromFavorites(false); setMenuFor(null); setOpenSeries(null); setBrowsePath(item.path);
                    }}/>
                : item.kind === "folder"
                ? <LibraryItem key={item.path} folder focused={browseFocus === item.path} selected={selectedPaths.has(item.path)} dataPath={item.path}
                    onOpen={() => {
                      if (selectionMode) { toggleSelection(item.path); return; }
                      // A folder matched to one movie holds that title's versions, so it opens the
                      // detail; any other folder keeps browsing its own contents.
                      if (item.match === "matched" && item.titleType === "movie") { openLocalDetail(item); return; }
                      if (item.match === "matched" && item.titleType === "series" && !localFolderActive) {
                        openLocalSeriesAt(item.path, item.name, { fromFavorites: browsePath === ":favorites" || fromFavorites, row: item });
                        return;
                      }
                      pendingSeriesFocus.current = null;
                      setBrowseQuery(""); setFromFavorites(browsePath === ":favorites" || fromFavorites); setOpenSeries(null); setBrowsePath(item.path);
                    }}
                    art={<>
                      {item.mosaic
                        ? <TileArt hold shape={settings.libraryTileShape} poster={remoteMosaicArtwork(item.mosaic, settings.libraryTileShape)} wide={item.poster ?? item.wide} fallback={<FolderOpen/>}/>
                        : (item.posters?.length ?? 0) > 1
                          ? <PosterMosaic hold posters={item.posters ?? []} label={t("library.mosaicAlt", { count: item.posters?.length ?? 0 })}/>
                          : <TileArt hold shape={settings.libraryTileShape} poster={item.poster} wide={item.wide} fallback={<FolderOpen/>}/>}
                      <i className="browse-badge">{item.fileCount}</i>{item.favorite && <i className="fav-mark"><Star/></i>}
                      <HereMark path={item.path}/>
                    </>}
                    title={folderTitle(item)} meta={folderMeta(item)} description={rowDescription(item)}
                    action={item.match === "matched" && (item.titleType === "movie" || (item.titleType === "series" && !localFolderActive))
                      ? <>{t("home.openTitle")}<ChevronRight/></> : <><FolderOpen/> {t("library.openFolder")} <ChevronRight/></>}>
                    {selectionMode && <button className="browse-select" aria-label={t("library.selectItem", { name: item.name })} aria-pressed={selectedPaths.has(item.path)} onClick={(event) => { event.stopPropagation(); toggleSelection(item.path); }}>{selectedPaths.has(item.path) && <Check/>}</button>}
                    {!selectionMode && (item.gallery ?? 0) > 0 && <button className="browse-gallery" aria-label={t("gallery.openStored", { name: item.name })} title={t("gallery.openStored", { name: item.name })} onClick={(event) => { event.stopPropagation(); void openStoredGallery(item.path); }}><Images/></button>}
                    {!selectionMode && <LibraryItemMenu name={item.name} open={menuFor === item.path} onToggle={() => openMenu(item)}>
                      {!onDevice && !inDevice(item.path) && <button onClick={() => void startRandom(item.path)}><Shuffle/> {t("library.playRandom")}</button>}
                      {item.match === "matched" && <TitleChips trailer={libraryTrailers[item.path] ?? null} links={libraryLinks[item.path] ?? []} onTrailer={openTileTrailer} secureMode={settings.secureMode}/>}
                      {libraryRights.at("editMetadata", item.path) && matchActions(item)}
                      {!onDevice && !inDevice(item.path) && <button onClick={() => void toggleFavorite(item.path, !item.favorite)}><Star/> {t(item.favorite ? "favorite.remove" : "favorite.add")}</button>}
                      {!child && item.match === "matched" && <button onClick={() => void addLibraryItemToList(item)}><ListPlus/> {t("detail.action.list")}</button>}
                      {(pocketDevice || pocket) && (() => {
                        const target: PocketTarget = { path: item.path, files: item.fileCount };
                        const action = pocketSaveAction(kept, target);
                        if (pocket && action.kind !== "remove") return null;
                        return <button disabled={action.kind === "saving"} onClick={() => {
                          setMenuFor(null);
                          void runPocketAction(kept, target, () => downloadLibraryFile(item.path),
                            { text: t("downloads.pocket.removeConfirm", { title: item.catalogName ?? item.name }) });
                        }}>{action.kind === "remove" ? <Trash2/> : <Download/>} {pocketLabel(action, "library.downloadToDevice")}</button>;
                      })()}
                      {fileActions(item, item.name)}
                    </LibraryItemMenu>}
                  </LibraryItem>
                : item.kind === "series"
                ? <LibraryItem key={item.path} dataPath={item.path} onOpen={() => { if (!selectionMode) openSeriesGroup(item); }}
                    art={<>
                      {item.posters.length > 1
                        ? <PosterMosaic hold posters={item.posters} label={t("library.mosaicAlt", { count: item.posters.length })}/>
                        : <TileArt hold shape={settings.libraryTileShape} poster={item.posters[0]} fallback={<Layers/>}/>}
                      <i className="browse-badge">{item.filmCount}</i>
                    </>}
                    title={item.name} meta={t("filmSeries.films", { count: item.filmCount })}
                    action={<><FolderOpen/> {t("library.openFolder")} <ChevronRight/></>}/>
                : <LibraryItem key={item.path} focused={browseFocus === item.path} selected={selectedPaths.has(item.path)} dataPath={item.path}
                    onOpen={() => selectionMode ? toggleSelection(item.path) : openLocalDetail(item)}
                    art={<><TileArt hold shape={settings.libraryTileShape} poster={item.poster} wide={item.wide} fallback={<Film/>}/>{item.favorite && <i className="fav-mark"><Star/></i>}
                      <HereMark path={item.path}/>
                      {browseFocus === item.path && <i className="browse-focus-mark">{t("library.thisFile")}</i>}
                      {item.progress && <i className="resume-bar"><i style={{ width: `${Math.min(100, Math.round(item.progress.position / (item.progress.duration || 1) * 100))}%` }}/></i>}</>}
                    title={item.season != null ? `${item.season}×${String(item.episode ?? 0).padStart(2, "0")} ${item.label}` : deviceFilmName(item)}
                    meta={fileMeta(item)} description={rowDescription(item)}
                    action={<>{t("home.openTitle")}<ChevronRight/></>}>
                    {selectionMode && <button className="browse-select" aria-label={t("library.selectItem", { name: item.label })} aria-pressed={selectedPaths.has(item.path)} onClick={(event) => { event.stopPropagation(); toggleSelection(item.path); }}>{selectedPaths.has(item.path) && <Check/>}</button>}
                    {!selectionMode && (item.gallery ?? 0) > 0 && <button className="browse-gallery" aria-label={t("gallery.openStored", { name: item.label })} title={t("gallery.openStored", { name: item.label })} onClick={(event) => { event.stopPropagation(); void openStoredGallery(item.path); }}><Images/></button>}
                    {!selectionMode && <LibraryItemMenu name={item.label} open={menuFor === item.path} onToggle={() => openMenu(item)}>
                      {item.match === "matched" && <TitleChips trailer={libraryTrailers[item.path] ?? null} links={libraryLinks[item.path] ?? []} onTrailer={openTileTrailer} secureMode={settings.secureMode}/>}
                      {libraryRights.at("editMetadata", item.path) && matchActions(item)}
                      {!onDevice && !inDevice(item.path) && <button onClick={() => void toggleFavorite(item.path, !item.favorite)}><Star/> {t(item.favorite ? "favorite.remove" : "favorite.add")}</button>}
                      {!child && item.match === "matched" && <button onClick={() => void addLibraryItemToList(item)}><ListPlus/> {t("detail.action.list")}</button>}
                      {item.progress && <button onClick={() => revealInLibrary(item.path)}><HardDrive/> {t("library.showInLibrary")}</button>}
                      {item.progress && <button onClick={() => void forgetWatched(item.path)}><RotateCcw/> {t("library.markUnwatched")}</button>}
                      {!onDevice && !inDevice(item.path) && <><PlayOnTvMenuItem title={{ kind: "file", path: item.path }} onSelect={() => setMenuFor(null)}/>
                      <PartyMenuItem title={{ kind: "file", path: item.path }} position={item.progress?.position ?? 0} onSelect={() => setMenuFor(null)}
                        onStarted={() => void playLocal(item.label, item.path, item.poster, item.season != null)}/></>}
                      {(!child || pocket) && (() => {
                        const action = pocketSaveAction(kept, { path: item.path });
                        if (pocket && action.kind !== "remove") return null;
                        return <button disabled={action.kind === "saving"} onClick={() => {
                          setMenuFor(null);
                          void runPocketAction(kept, { path: item.path }, () => downloadLibraryFile(item.path));
                        }}>{action.kind === "remove" ? <Trash2/> : <Download/>} {pocketLabel(action, "library.downloadToDevice")}</button>;
                      })()}
                      {fileActions(item, item.label)}
                    </LibraryItemMenu>}
                  </LibraryItem>)}
            </div>
            {browseBusy && <div className="loading">{t("common.loading")}</div>}
            {(() => {
              const nactenych = listedBrowse.items.length;
              return !browseBusy && (browseFailed || nactenych < listedBrowse.total) && <div className="load-more">
                <button onClick={() => void (browseFailed ? retryBrowse() : loadBrowse(browsePath, nactenych))}>{t(browseFailed ? "common.retry" : "common.loadMore")}{nactenych < listedBrowse.total ? ` (${listedBrowse.total - nactenych})` : ""}</button>
              </div>;
            })()}
          </>}
        </>}
        </ArtworkProximity>
        </div>
        </div>}
      </section>}
      {view === "resume" && <ResumeView
        filter={resumeFilter} onFilter={setResumeFilter}
        items={resumeList.items} busy={resumeList.busy} shape={settings.resumeTileShape} onToggleShape={() => void toggleShape("resumeTileShape")} keep={keepButton("resume", t("resume.title"))} actions={resumeActions} resumePlays={settings.resumeOpen === "play"}
        hasMore={resumeList.hasMore} loadingMore={resumeList.loadingMore}
        onLoadMore={() => void resumeList.loadMore()} failed={resumeList.failed} onRetry={() => void resumeList.refresh()}/>}
      {view === "favorites" && <FavoritesView
        filter={favoritesFilter} onFilter={setFavoritesFilter}
        items={favoritesList.items} busy={favoritesList.busy} shape={settings.favoritesTileShape} onToggleShape={() => void toggleShape("favoritesTileShape")} keep={keepButton("favorites", t("favorites.title"))} syncedAt={favoritesList.syncedAt}
        onPlay={(item) => pocket && item.here ? openPocketHere(item.here, item.label, item.poster) : openFavorite(item)}
        onOpenFolder={(item) => pocket && item.here ? openPocketHere(item.here, item.label, item.poster) : openFavorite(item)}
        onOpenTitle={openFavoriteTitle}
        onOpenCatalog={(item: FavoriteCatalogItem) => pocket && item.here
          ? openPocketHere(item.here, item.name, item.poster)
          : openCatalogueDetail({ type: item.type, id: item.id, name: item.name, ...(item.poster ? { poster: item.poster } : {}) })}
        onOpenRemote={(item: FavoriteRemoteItem) => pocket && item.here ? openPocketHere(item.here, item.title, item.poster) : openRemoteCard(item)}
        onRemove={(item) => void removeFavorite(item)}
        hasMore={favoritesList.hasMore} loadingMore={favoritesList.loadingMore}
        onLoadMore={() => void favoritesList.loadMore()} failed={favoritesList.failed} onRetry={() => void favoritesList.refresh()}/>}
      {view === "lists" && <div {...underTitle}><ListsPage covered={Boolean(catalogueDetail)} sourceProfiles={sourceProfiles} preferredProfileId={settings.downloadSourceProfile} openList={listsOpen} onOpenList={setListsOpen} shape={settings.listsTileShape} onToggleShape={() => void toggleShape("listsTileShape")} onOpenTitle={(item) => pocket && item.here ? openPocketHere(item.here, item.name, item.poster) : openCatalogueDetail(item)} onPinned={(id) => home.refresh([homeListRowId(id)])}/></div>}
      {view === "downloads" && <TripNavigation.Provider value={child || pocket ? null : {
        limits: tripDraft?.account === tripAccount ? tripDraft?.limits : undefined,
        browse: (limits) => { setTripDraft({ account: tripAccount, limits }); requestView("catalog"); },
        clear: () => setTripDraft(undefined),
      }}><Downloads jobs={downloads} known={downloadsKnown || pocket} failed={downloadsFailed} deviceTransfers={deviceTransfers} libraries={libraries} halt={queueHalt} queueWindow={queueWindow} speedLimitMbps={speedLimitMbps} admin={session!.role === "admin"} userId={session!.id} refresh={loadDownloads} onError={fail} onOpenDevice={() => openDeviceLibrary()} sourceProfiles={sourceProfiles} preferredProfileId={settings.downloadSourceProfile} onReveal={revealInLibrary} prefs={views.downloads} onPrefs={persistDownloadPrefs} onOpenSettings={() => { openSettingsSection("downloads"); requestView("settings"); }}/></TripNavigation.Provider>}
      {view === "stats" && <LazyScreenBoundary><Suspense fallback={null}><StatsPanel.Screen key={statsReset} onError={fail}/></Suspense></LazyScreenBoundary>}
      {view === "following" && <div {...underTitle}><FollowingPage covered={Boolean(catalogueDetail)} read={followsRead} onRetry={() => { setFollowsRead("pending"); void loadFollows(); }} canRetain={session!.role === "admin"} follows={follows} newEpisodes={newEpisodes} libraries={libraries} shape={settings.followingTileShape} onToggleShape={() => void toggleShape("followingTileShape")} downloadSourceProfileId={settings.downloadSourceProfile} followSourceProfileId={settings.followSourceProfile} onRememberDownloadSourceProfile={rememberSourceProfile} onRememberFollowSourceProfile={rememberFollowSourceProfile} onChanged={applyFollowChange} onOpenSeries={openCatalogueDetail} onNotify={notify}/></div>}
      {view === "settings" && <LazyScreenBoundary><Suspense fallback={null}><SettingsPage.Screen build={buildInfo} restricted={restricted} settings={settings} deviceStreamSort={deviceSort} onDeviceStreamSort={changeDeviceSort} deviceStreamSortAway={deviceSortAway} onDeviceStreamSortAway={changeDeviceSortAway} search={searchState} onSearch={(next) => { if (!next.saveHistory || !next.recent.length) clearPendingRecord(); setSearchState(next); }} languages={languages} libraries={libraries} addons={addons} addonsMissing={catalogsKnown ? undefined : catalogsFailed ? "failed" : "loading"} onAddonsChanged={async () => { await refresh(); }} onSignInHere={(username) => setAddAccount({ username })} session={session!} onSession={setSession} sourceProfiles={sourceProfiles} onSourceProfilesChanged={reloadSourceRules} onAccountSettingsChanged={reloadSettings} onSave={saveSettings} onLibrariesChanged={refreshLibraries} onImported={async (backup, skipMissing) => {
        const restored = await api.importSettings(backup, skipMissing);
        setSettings(restored.settings);
        rememberChosenStartView(restored.settings.startView);
        setSelectedCatalog("");
        // Rules that named a library of the machine the backup came from are pointed at this
        // instance's own, or at the default; say how many had to move.
        // The backup is restored by now; a catalogue that cannot be read is told on its own.
        await refresh(true).catch(fail);
        return restored.remapped ? t("settings.importRemapped", { count: restored.remapped }) : undefined;
      }} onNotify={notify} onError={fail}/></Suspense></LazyScreenBoundary>}
      </>}</ViewBoundary>
    </main>
    <TrailerPlayer trailer={trailerOpen} onClose={() => setTrailerOpen(null)}/>
    {switcherOpen && <ProfileSwitcher confirmStop={confirmStop} preselectId={switcherTarget} session={session!} onClose={() => { setSwitcherOpen(false); setSwitcherTarget(undefined); }} {...(child ? { onSignOut: () => void signOut() } : {})}/>}
    {!restricted && avatarPickerOpen && <AvatarPicker
      name={session!.username}
      avatar={session!.avatar}
      allowUpload={!child}
      onPreset={async (preset) => applyOwnAvatar(await api.setAvatar(preset))}
      onUpload={async (image) => applyOwnAvatar(await api.uploadAvatar(image))}
      onClose={() => setAvatarPickerOpen(false)}
    />}
    <ViewBoundary resetKey={playerOpen ? `open:${playerStreamKey}` : "closed"} {...(playerOpen ? { onClose: stopPlayback } : {})}>
    <Player nextTitle={playerNextTitle} nextBusy={nextBusy} onNext={playerOnNext} autoNext={playerAutoNext} previousTitle={playerPreviousTitle} onPrevious={playerOnPrevious} open={playerOpen} title={localStream ? localTitle : detailPlaying ? detailPlaying.title : playerSubject?.title || localTitle} stream={localStream ?? detailPlaying?.stream ?? selectedStream} subtitles={localStream ? fileSubtitles : detailPlaying ? detailPlaying.subtitles : subtitles} subtitleLanguage={settings.subtitleLanguage} secondSubtitleLanguage={settings.secondSubtitleLanguage ?? "en"} subtitleMenuPreferredOnly={settings.subtitleMenuPreferredOnly === true} askUnderstood={settings.askUnderstood === true} subtitleAutoSync={settings.subtitleAutoSync === true} styledSubtitles={settings.styledSubtitles === true} audioLanguage={settings.audioLanguage} secondAudioLanguage={settings.secondAudioLanguage ?? "en"} subtitleStyle={settings.subtitleStyle} subtitleStyleHdr={settings.subtitleStyleHdr} upNextAt={settings.upNextAt} skipSegmentsAuto={settings.skipSegmentsAuto} skipBackSubtitles={settings.skipBackSubtitles !== false} stillWatching={settings.stillWatching} shuffle={shuffleActive} onPreferences={setPlaybackPreferences}
      catalogueKey={localStream && playingCatalogue ? `${playingCatalogue.type}:${playingCatalogue.id}` : undefined}
      pocketTarget={localStream?.localPath ? { path: localStream.localPath }
        : detailPlaying ? {
          type: detailPlaying.target.type,
          ...(detailPlaying.target.id ? { id: detailPlaying.target.id } : {}),
          ...(detailPlaying.target.season != null ? { season: detailPlaying.target.season } : {}),
          ...(detailPlaying.target.episode != null ? { episode: detailPlaying.target.episode } : {}),
        }
          : playerSubject?.panel && selected ? {
            type: selected.type,
            id: selected.id,
            ...(selectedVideo?.season != null ? { season: selectedVideo.season } : {}),
            ...(selectedVideo?.episode != null ? { episode: selectedVideo.episode } : {}),
          } : undefined}
      progressKey={localStream?.localPath ? `file:${localStream.localPath}` : detailPlaying ? `${detailPlaying.target.type}:${catalogueStreamId(detailPlaying.target)}` : playerSubject?.key ?? (playingCatalogue ? `${playingCatalogue.type}:${playingCatalogue.id}` : undefined)}
      progressPoster={localStream ? localPoster : detailPlaying ? detailPlaying.target.poster : playerSubject?.poster ?? localPoster}
      progressAddonKey={localStream ? undefined : detailPlaying ? detailPlaying.stream.addonKey : playerSubject?.panel ? panelAddonKey(selectedStream?.addonKey) : selectedStream?.addonKey}
      favorite={localStream?.localPath ? libraryFavorites.includes(localStream.localPath) || Boolean(playingCatalogue && inWatchlist(playingCatalogue.type, playingCatalogue.id)) : detailPlaying ? inWatchlist(detailPlaying.target.type, detailPlaying.target.id) : playerSubject?.panel && selected ? inWatchlist(selected.type, selected.id) : false}
      fromBeginning={localStream ? localFromBeginning : detailPlaying?.fromBeginning}
      onToggleFavorite={localStream?.localPath && !pocket && !inDevice(localStream.localPath) || detailPlaying || (playerSubject?.panel && selected) ? () => void togglePlayerFavorite() : undefined}
      onDownload={detailPlaying ? () => queueCatalogueStream(detailPlaying.target, detailPlaying.stream) : enqueue}
      onSaveElsewhere={detailPlaying
        ? catalogueSaveNamesTitle(detailPlaying.target) ? () => openCatalogueDownload(detailPlaying.target, detailPlaying.stream, true) : undefined
        : canOpenSingleDownload ? () => { openSingleDownload(true); } : undefined}
      onDeviceDownload={() => localStream?.localPath ? downloadLibraryFile(localStream.localPath) : detailPlaying ? downloadCatalogueStream(detailPlaying.target, detailPlaying.stream) : downloadStreamToDevice()}
      // The title's sources are offered on every play, a file with no catalogue identity
      // included: its own row leads, and the groups of whatever title it is bound to follow.
      sources={{
        lead: playingStream ? [playingStream] : [],
        leadLabel: playingStream ? streamGroupLabel(playingStream) : t("sources.heading"),
        groups: child ? [] : playingSources.groups,
        ...(!child ? { panel: { groups: playingSources.groups, retry: playingSources.retry, renew: playingSources.renew, refind: playingSources.refind } } : {}),
        onOpen: () => setPlayerSourcesOpen(true),
        onSwitch: switchPlaybackSource,
      }}
      sourceProfiles={sourceProfiles}
      defaultSort={defaultStreamSort}
      homeSort={homeStreamSort}
      {...(startAtSeconds !== undefined ? { startAtSeconds } : {})}
      tvTitle={localStream ? (localNamed?.path === localStream.localPath ? localNamed?.title : null) : detailPlaying ? targetTitle(detailPlaying.target)
        : playerSubject?.panel && selected && (selected.type === "movie" || selected.type === "series")
          ? targetTitle({ type: selected.type, id: selected.id, ...(selectedVideo ? { season: selectedVideo.season, episode: selectedVideo.episode } : {}) }) : null}
      onClose={stopPlayback}/>
    </ViewBoundary>
    <ViewBoundary resetKey={alternative ? `open:${sourceIdentity(alternative.stream)}` : "closed"} {...(alternative ? { onClose: () => { setAlternative(null); } } : {})}>
    {alternative && <Player open title={alternative.stream.localPath ? alternative.stream.behaviorHints?.filename ?? alternative.title : alternative.title} stream={alternative.stream} subtitles={alternative.subtitles}
      subtitleLanguage={settings.subtitleLanguage} secondSubtitleLanguage={settings.secondSubtitleLanguage ?? "en"} subtitleMenuPreferredOnly={settings.subtitleMenuPreferredOnly === true} askUnderstood={settings.askUnderstood === true} subtitleAutoSync={settings.subtitleAutoSync === true} styledSubtitles={settings.styledSubtitles === true} audioLanguage={settings.audioLanguage} secondAudioLanguage={settings.secondAudioLanguage ?? "en"}
      {...(alternative.stream.localPath ? { progressKey: `file:${alternative.stream.localPath}` } : alternative.owner.kind === "remote" ? {} : { progressKey: alternative.owner.progressKey })}
      progressPoster={alternative.poster}
      tvTitle={namedTitle(alternative.catalogue)}
      pocketTarget={alternative.stream.localPath ? { path: alternative.stream.localPath }
        : alternative.catalogue ? {
          type: alternative.catalogue.type,
          id: alternative.catalogue.id,
          ...(typeof alternative.media.season === "number" ? { season: alternative.media.season } : {}),
          ...(typeof alternative.media.episode === "number" ? { episode: alternative.media.episode } : {}),
        } : undefined}
      {...(alternative.fromBeginning ? { fromBeginning: true } : {})} nextBusy={false}
      // The row this play started on leads, and the title's other groups follow once the panel
      // asks for them -- the same state the library detail behind the player offers.
      sources={{
        lead: [alternative.stream],
        leadLabel: streamGroupLabel(alternative.stream),
        groups: child ? [] : alternativeSources.groups,
        ...(!child ? { panel: { groups: alternativeSources.groups, retry: alternativeSources.retry, renew: alternativeSources.renew, refind: alternativeSources.refind } } : {}),
        onOpen: () => setAlternativeSourcesOpen(true),
        onSwitch: switchAlternativeSource,
      }}
      sourceProfiles={sourceProfiles}
      defaultSort={defaultStreamSort}
      homeSort={homeStreamSort}
      {...(alternative.at !== undefined ? { startAtSeconds: alternative.at } : {})}
      onDownload={async () => {
        // The exact row that is playing is the row that is saved, through the same dialog and the
        // same destination the detail would use; a copy of another media server keeps its own
        // projected target, an addon answer the addon's rule.
        openAlternativeSave({ stream: alternative.stream, title: alternative.title, media: alternative.media, kind: alternative.kind });
        return false;
      }}
      onSaveElsewhere={() => openAlternativeSave({ stream: alternative.stream, title: alternative.title, media: alternative.media, kind: alternative.kind, choose: true })}
      onDeviceDownload={async () => {
        // The device action is offered for this row wherever its own source allows it -- a copy of
        // another media server included, whose bytes the server fetches through its scoped
        // transport -- so the handler takes whatever row the player is showing.
        try {
          const filename = await saveToDevice({ title: alternative.title, stream: alternative.stream, media: alternative.media });
          notify(savedText(filename, true));
          return true;
        } catch (error) { fail(error); return false; }
      }}
      onProgressSaved={(key) => {
        // The row's own final write landed: the shelves that read that store are refreshed then,
        // never on close, which happens while the write is still out. A generic addon answer
        // writes the same catalogue progress the Home shelves read, so it redraws them too.
        alternativeProgressSaved(alternative.owner, key, {
          personal: refreshPersonal,
          detail: () => setLocalProgressRevision((value) => value + 1),
        }, { captured: alternative.scope, current: alternativeScopeRef.current.generation });
      }}
      onClose={() => {
        setAlternative(null);
      }}/>}
    </ViewBoundary>
    {libraryManagerOpen && <LibraryManagerDialog restricted={restricted || !admin} onClose={() => setLibraryManagerOpen(false)} onChanged={refreshLibraries} onError={fail} onNotify={notify}/>}
    {movePath && <MoveDialog path={movePath.path} paths={movePath.paths} copy={movePath.copy} label={movePath.label}
      itemType={movePath.type} libraries={libraries} mayWrite={(library) => libraryRights.inLibrary("manageFiles", library)} onClose={() => setMovePath(null)}
      onQueued={(id) => { leaveSelection(); void trackQueuedOp(id); }}/>}
    {saveTargetOpen && selectedStream && <SaveTargetDialog
      label={videoTitle} kind={selectedMedia().kind === "episode" ? "series" : "movie"} title={baseDownloadTitle}
      season={selectedVideo?.season} libraries={libraries}
      rule={sourceTargetRule(selectedStream) ?? addons.find((addon) => addon.key === selectedStream.addonKey)?.downloadSettings}
      ruleUnavailable={isRemoteStream(selectedStream) && sourceTargetRule(selectedStream) === undefined}
      onClose={() => setSaveTargetOpen(false)} onSubmit={enqueue}/>}
    {alternativeSave && <SaveTargetDialog
      label={alternativeSave.title} kind={alternativeSave.kind} title={alternativeSave.title}
      libraries={libraries}
      {...(alternativeSave.season !== undefined ? { season: alternativeSave.season } : {})}
      rule={alternativeSave.rule ?? addons.find((addon) => addon.key === alternativeSave.stream.addonKey)?.downloadSettings}
      ruleUnavailable={alternativeSave.ruleUnavailable ?? false}
      onClose={() => setAlternativeSave(null)} onSubmit={submitAlternativeSave}/>}
    {catalogueSave && <SaveTargetDialog
      label={catalogueSave.title} kind={catalogueSave.kind} title={catalogueSave.title}
      libraries={libraries}
      {...(catalogueSave.season !== undefined ? { season: catalogueSave.season } : {})}
      rule={catalogueSave.rule ?? addons.find((addon) => addon.key === catalogueSave.stream.addonKey)?.downloadSettings}
      ruleUnavailable={catalogueSave.ruleUnavailable ?? false}
      onClose={() => setCatalogueSave(null)} onSubmit={(target) => submitCatalogueSave(catalogueSave, target)}/>}
    {identifying && <IdentifyDialog {...identifying} onClose={() => setIdentifying(null)} onApplied={() => void titleIdentified()}/>}
    {deleteChoice && <LibraryDeleteDialog targets={deleteChoice} onClose={() => setDeleteChoice(null)} onDelete={deleteFromDetail}/>}
    {bulkIdentifyPaths?.length && <IdentifyDialog path={bulkIdentifyPaths[0]!} paths={bulkIdentifyPaths}
      onClose={() => setBulkIdentifyPaths(null)} onApplied={(id) => { setBulkIdentifyPaths(null); leaveSelection(); if (id) void trackQueuedOp(id); }}/>}
    {naming && <NameDialog title={t(naming === "folder" ? "library.createFolder" : "library.rename")}
      label={t(naming === "folder" ? "library.createFolderPrompt" : "library.renamePrompt")}
      submitLabel={t(naming === "folder" ? "lists.create" : "common.save")}
      initial={naming === "folder" ? "" : naming.name} onClose={() => setNaming(null)}
      onSubmit={(name) => naming === "folder" ? createFolder(name) : renameItem(naming.path, name)}/>}
    {renamePaths?.length ? <RenamePatternDialog paths={renamePaths} onClose={() => setRenamePaths(null)}
      onStart={(operations) => { void startRenameOps(operations); }}/> : null}
    {suggestionsOpen && <SuggestionsDialog
      {...(currentLibraryId ? { libraryId: currentLibraryId } : {})}
      identifyPath={identifyFrom}
      appliedKey={appliedSuggestion}
      onClose={() => { setSuggestionsOpen(false); setIdentifyFrom(null); setAppliedSuggestion(null); }}
      onChanged={() => { void loadSuggestionCount(); void loadBrowse(browsePath); }}
      onIdentify={setIdentifyFrom}/>}
    {identifyFrom && <IdentifyDialog path={identifyFrom}
      onClose={() => setIdentifyFrom(null)}
      onApplied={() => { setAppliedSuggestion(identifyFrom); setIdentifyFrom(null); void loadBrowse(browsePath); }}/>}
    {bulkDownload && <SeriesDownloadDialog type={bulkDownload.type} label={bulkDownload.label} title={bulkDownload.title} episodes={bulkDownload.episodes} media={bulkDownload.media} onKept={(count) => notify(t("save.startedCount", { count }))} libraries={libraries} canRetain={session!.role === "admin"} downloadSourceProfileId={settings.downloadSourceProfile} followSourceProfileId={settings.followSourceProfile} onRememberDownloadSourceProfile={rememberSourceProfile} onRememberFollowSourceProfile={rememberFollowSourceProfile} {...(bulkDownload.exactSource ? { exactSource: bulkDownload.exactSource } : {})} onExactSave={async (target) => {
      if (!bulkDownload.exactSource || !bulkDownload.detail) return false;
      return queueCatalogueStream(bulkDownload.detail, bulkDownload.exactSource.stream, target);
    }} onClose={() => setBulkDownload(null)} onSubmit={submitBulkDownload}/>}
    {seriesBulk && <SeriesBulkDialog request={seriesBulk} libraries={libraries} {...(settings.downloadSourceProfile ? { downloadSourceProfileId: settings.downloadSourceProfile } : {})}
      onQueued={seriesBulkQueued} onNext={() => notify(t("seriesBulk.nextStarted"))} onKept={(count) => notify(t("save.startedCount", { count }))} onClose={() => setSeriesBulk(null)}/>}
    {filmSeriesDownload && <FilmSeriesDownloadDialog request={filmSeriesDownload} libraries={libraries} {...(settings.downloadSourceProfile ? { downloadSourceProfileId: settings.downloadSourceProfile } : {})}
      onQueued={filmSeriesQueued} onKept={(count) => notify(t("save.startedCount", { count }))} onClose={() => setFilmSeriesDownload(null)}/>}
    {followManaged && managedFollow && <FollowDialog follow={managedFollow} videos={followManaged.videos} libraries={libraries} canRetain={session!.role === "admin"} downloadSourceProfileId={settings.downloadSourceProfile} followSourceProfileId={settings.followSourceProfile} onRememberDownloadSourceProfile={rememberSourceProfile} onRememberFollowSourceProfile={rememberFollowSourceProfile} onChanged={(updated) => applyFollowChange(managedFollow.id, updated)} onClose={() => setFollowManaged(null)} onNotify={notify}/>}
    {followStart && <SeriesDownloadDialog type={followStart.type} label={followStart.name} title={followStart.name} episodes={followStart.type === "movie" ? [{ id: followStart.id }] : toEpisodes(followStart.videos)} libraries={libraries}
      canRetain={session!.role === "admin"}
      downloadSourceProfileId={settings.downloadSourceProfile}
      followSourceProfileId={settings.followSourceProfile}
      onRememberDownloadSourceProfile={rememberSourceProfile}
      onRememberFollowSourceProfile={rememberFollowSourceProfile}
      follow={{ create: { metaId: followStart.id, name: followStart.name, poster: followStart.poster, ...(followStart.addonKey ? { addonKey: followStart.addonKey } : {}) }, onFollowed: (follow) => followed(followStart, follow) }} onClose={() => setFollowStart(null)}/>}
    {galleryIndex !== null && shownGallery[galleryIndex] && <MediaGallery images={shownGallery} index={galleryIndex} onIndex={setGalleryIndex} onClose={closeGallery}/>}
    {pairLink && !restricted && <PairDeviceDialog session={session!} initialCode={pairLink} onClose={() => setPairLink(null)} onNotify={notify}/>}
    {addToListTitle && !child && <AddToListDialog title={addToListTitle} onClose={() => setAddToListTitle(null)}/>}
    {(message || error) && <div role={error ? "alert" : "status"} className={`toast ${error ? "error" : messageWarns ? "warn" : ""}`}>{error || message}<button aria-label={t("common.close")} title={t("common.close")} onClick={() => {setError("");setMessage("");}}><X aria-hidden="true"/></button></div>}
  </div>
  </TitleExtrasActions.Provider>
  </TitleFollows.Provider>
  </PartyProvider>
  </LiveTvProvider>
  </ChildModeProvider>;
}

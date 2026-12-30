import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { placesOutdated, usePagePlace } from "./page-places";
import { genreLabel } from "./genres";
import { useCrumbsAtEnd } from "./crumbs";
import { ArrowDown, ArrowUp, Check, ChevronLeft, ChevronRight, CirclePlay, Download, Film, FolderInput, FolderOpen, HardDrive, LayoutGrid, List, ListPlus, Pencil, Play, RectangleHorizontal, RectangleVertical, Search, Shuffle, SlidersHorizontal, RefreshCw, Sparkles, Star, Trash2, X } from "lucide-react";
import { ApiError, api, describeError, savedText, saveToDevice, type ShuffleItem } from "./api";
import { AddToListDialog, type AddToListTitle } from "./AddToListDialog";
import { useChildMode } from "./child-mode";
import { relativeAge } from "./home-cards";
import { formatRuntime } from "./runtime-format";
import { localeTag, t, useI18n } from "./i18n";
import { clampMediaServerSort, mediaServerLabel, memberMediaServerSorts, type MediaServerSort } from "./media-server-kinds";
import { LibraryItem, LibraryItemMenu } from "./library-item";
import { HereMark } from "./HereMark";
import { keepInPocket, pocketLabel, pocketSaveAction, runPocketAction, usePocket, type PocketTarget } from "./pocket";
import { remoteIdentity, remoteKeepRequests } from "./remote-keep";
import { RemoteDeleteDialog, type RemoteDeleteTarget } from "./RemoteDeleteDialog";
import { RemoteMoveDialog, type RemoteMoveKind } from "./RemoteMoveDialog";
import { RemoteIdentifyDialog } from "./RemoteIdentifyDialog";
import { LibraryTile } from "./library-tile";
import { LibraryTitleDetail } from "./LibraryTitleDetail";
import { namedTitle, tvRequest } from "./live-tv";
import { EpisodeCard, EpisodePicker, episodePickerSeason } from "./EpisodePicker";
import type { EpisodeRating } from "./episode-ratings";
import { episodeFacts, useSeasonFacts, useSeasonPosters } from "./season-facts";
import { NativeLibrarySaveDialog, type NativeSaveLibrary } from "./NativeLibrarySaveDialog";
import { defaultSource, sourceIdentity } from "./library-detail-sources";
import { useLibrarySources } from "./library-sources";
import { episodeLine } from "./episode-code";
import { Player } from "./Player";
import { streamGroupLabel } from "./source-rows";
import { SaveTargetDialog } from "./SaveTargetDialog";
import { alternativeSaveRequest } from "./alternative-save";
import { addonMediaSubject, genericProgressKey, listTitleIdentity, supplementaryIdentity } from "./native-addon-sources";
import { sourceProgressOwner, versionSavedRow, type SourceProgressOwner } from "./source-progress";
import { canQueue, isLocalStream, isRemoteStream, type StreamOrder } from "./streams";
import { sourceTargetRule } from "./save-target";
import { DetailRatings, ratingsFrom, useCopyPending } from "./detail-copy";
import type { CatalogueDetailTarget } from "./CatalogueTitleDetail";
import { seriesEntry } from "./resume-target";
import { remoteDetailArtwork } from "./remote-artwork";
import { RemoteFolderArt, RemoteLibraryArt, RemoteTileArt } from "./remote-mosaic";
import { rememberedRootCount, rememberedRoots, rememberRoots } from "./remote-roots-memory";
import { RemoteRootsPlaceholder } from "./RemoteRootsPlaceholder";
import { pickTileArt } from "./tile-shape";
import { TitleChips } from "./TitleChips";
import { titleActions } from "./title-actions";
import { FollowChip } from "./title-follow";
import { useTitleStatus } from "./title-status";
import { episodeWatched, useWatchedTitle } from "./watch-history";
import { catalogueGalleryImages, mergeGallery, posterAndWide, type GalleryImage } from "./gallery-images";
import { createCompactOnScroll } from "./scroll-fold";
import { bytes } from "./settings-ui";
import { ArtworkProximity } from "./artwork-proximity";
import { toCssPx } from "./ui-scale";
import { catalogueRef, useCatalogueStills, useTitleEnrichment, type CatalogueRef } from "./title-enrichment";
import { TitleExtraFacts, TitleExtrasRows, trailerFromExtras } from "./TitleExtras";
import { useTitleExtras } from "./title-extras";
import { useFilmSeries } from "./film-series";
import type { PagePlace } from "./embedded";
import type { SaveTarget } from "./save-target";
import type { Addon, AddonDownloadSettings, LibraryType, LibraryView, LibraryViewPrefs, RemoteBrowseMode, RemoteBulkRequest, RemoteCapabilities, RemoteItem, RemoteItemState, RemoteItemType, RemoteLibrary, RemoteMatchResult, RemoteStreamContext, SourceProfile, Stream, Subtitle, TileShape, Trailer, UserViews, Video } from "./types";

interface Props {
  onRootPresenceChange?: (visible: boolean) => void;
  /** Drop the root library block while a local folder owns the page; only the roots hide. */
  hideRoots?: boolean;
  audioLanguage: string; subtitleLanguage: string; secondSubtitleLanguage: string; subtitleMenuPreferredOnly: boolean; onError: (error: unknown) => void;
  /** The one library tile shape, so a remote tile sits in the same grid as a local one. */
  libraryTileShape: TileShape;
  /** Turns the shared shape over, the way the library toolbar's own switch does. */
  onToggleLibraryShape: () => void;
  /** The stored browsing chrome, so a remote library keeps its sort, order and grid/rows. */
  views: UserViews;
  onPersistPrefs: (libraryId: string, prefs: LibraryViewPrefs) => void;
  /** Raised while a remote library or its detail is open, so the local panel steps aside. */
  onOpenChange: (open: boolean) => void;
  /** The film or show open over the media-server listing, for the page's place. */
  onOpenItemChange?: (item: PagePlace["item"] | null) => void;
  /** The library toolbar's folded state, shared so the remote one folds identically. */
  compact: boolean;
  onCompactChange: (value: boolean) => void;
  /** The item this browser should open once its libraries are known; a new nonce opens it again. */
  /** An item to open; `play` starts the version the detail selects as soon as it can play, the way
   *  a Continue watching card plays whatever wrote it. */
  /** `mediaSourceId` names the version a Play should start: the one the viewer stopped in. */
  initialTarget?: { libraryId: string; itemId: string; nonce: number; play?: boolean; mediaSourceId?: string };
  /** A search result opened `initialTarget`: from there the device's Back goes to the results. */
  fromSearch?: boolean;
  /** A favourite, a watched flag or a position changed here, so Home and the shelf re-read. */
  onPersonalChange?: () => void;
  /** The reader's interface language, so the catalogue is asked in it. */
  uiLanguage: string;
  /** Secure Mode, which decides how the trailer chip behaves. */
  secureMode: boolean;
  hideSpoilers?: boolean;
  /** The app owns the trailer overlay; the chip only asks for it. */
  onTrailer: (trailer: Trailer) => void;
  /** Opens the app's gallery overlay with the pictures this detail already holds. */
  onGallery?: (images: GalleryImage[], ref?: CatalogueRef | null) => void;
  /** Bumped when the sidebar returns to the Library: the browser drops back to the roots. */
  resetSignal?: number;
  /** The libraries this account may write to, so a native copy can choose a destination. */
  downloadLibraries: LibraryView[];
  /** A copy was queued here: the app refreshes its downloads and shows the toast. */
  onDownloadQueued?: () => void;
  /** Whether the account may move files in a local library. */
  mayManageFiles?: (library: LibraryView) => boolean;
  /** A job of the local library's queue was started from here. */
  onLibraryJob?: (id: string) => void;
  /** Opens the shared rules dialog for a title with an exact bulk-route target. */
  onCatalogueDownload?: (stream: Stream, detail: CatalogueDetailTarget) => void;
  onSeriesBulk?: (request: RemoteBulkRequest) => void;
  /** A short message the app shows, such as a device save that started through the server. */
  onNotify?: (text: string) => void;
  /** The signed-in account: supplementary source state never spans accounts. */
  accountScope?: string;
  /** This account's addons, so a loaded row names its provider and takes its download rule. */
  addons?: Addon[];
  /** Whether a debrid token is configured, so a torrent row may be queued. */
  realDebridConfigured?: boolean;
  sourceProfiles?: SourceProfile[] | null;
  defaultSort?: string;
  homeSort?: StreamOrder;
}

type Status = { items: RemoteItem[]; cursor?: string; total: number; loading: boolean; error: string };
/** The captured identity of an addon row: everything its progress, subtitles and saves need,
 *  so nothing it does can be routed through the native item it was opened beside. */
type AddonPlayback = {
  identity: CatalogueRef;
  progressKey: string;
  /** The title/library/account scope this playback belongs to, so a late answer cannot land
   *  on another title that happens to reuse the same source id. */
  scope: string;
  media: Record<string, unknown>;
  subtitles: Subtitle[];
  poster?: string;
};
/** A copy that belongs to another library, to the viewer's own files or to an addon is played on
 *  its own terms: no native favourite, no episode hand-off, and its own progress store, named by
 *  the owner captured at the click. */
type Playing = {
  stream: Stream; libraryId: string; item: RemoteItem; title: string; favorite: boolean; fromBeginning?: boolean;
  addon?: AddonPlayback; foreign?: boolean;
  /** The catalogue/show poster captured for progress, never an episode still when a title has one. */
  poster?: string;
  /** The position a switch handed over; a playback started here resumes from the store instead. */
  at?: number;
  /** Where this row's saved position lives; the same owner the detail reads and clears. */
  owner: SourceProgressOwner;
  /** The title/library/account scope the playback belongs to, so a late answer cannot land on
   *  another title that happens to reuse the same source id. */
  scope: string;
  /** Addon subtitles of the catalogue title a library copy or a file stands for. */
  subtitles?: Subtitle[];
};
type DetailPlaybackContext = {
  detail: RemoteItem;
  series: RemoteItem | null;
  favorite: boolean;
  identity: CatalogueRef | null;
  scope: string;
  poster?: string;
};
type RemoteShuffleRun = {
  id: string;
  libraryId: string;
  itemId: string;
  upcoming?: { title: string };
  hasPrevious: boolean;
  previousTitle?: string;
};
/** The addon save the viewer opened: the exact stream, subject and labels captured at the click,
 *  so no later state change can alter what is submitted. `title` labels the episode, while
 *  `previewTitle` is the media subject's own title the storage preview resolves. */
type AddonSaveRequest = {
  stream: Stream;
  media: Record<string, unknown>;
  title: string;
  previewTitle: string;
  kind: "movie" | "series";
  season?: number;
  /** The destination the exact source projects; an addon answer leaves it to the addon's rule. */
  rule?: AddonDownloadSettings;
  /** A native copy whose server projected no destination: the viewer picks one themselves. */
  ruleUnavailable?: boolean;
};
/** The open native-copy dialog: the library and item captured at the click, the versions the
 *  detail already holds (or nothing, so the dialog reads them once) and an exact artwork hint. */
type SaveRequest = {
  library: NativeSaveLibrary;
  item: RemoteItem;
  series?: RemoteItem | null;
  knownSources?: Stream[] | null;
  initialSource?: Stream | null;
  artwork?: { poster?: string; background?: string };
};
type TileRef = { current: HTMLElement | null };

/** The attached library a native copy lands through: its id scopes the version read, the provider
 *  and name label the chooser. The source projection is the copy's only preselected destination. */
const saveLibrary = (library: RemoteLibrary): NativeSaveLibrary => ({
  id: library.id, provider: library.provider,
  ...(library.name ? { name: library.name } : {}),
});
/** One ancestor listing kept while its children are open, so a jump back needs no new page. */
type ListingSnapshot = {
  libraryId: string;
  parentId?: string;
  mode: RemoteBrowseMode;
  searchInput: string;
  query: string;
  sort: RemoteItemSort;
  desc: boolean;
  status: Status;
  scrollTop: number;
  /** The folder that was entered from this listing, so focus can return to it. */
  focusId: string;
  /** A title it lists was deleted, so its cursor no longer fits. */
  stale?: boolean;
};

const PAGE_SIZE = 60;
const NO_VIDEOS: Video[] = [];
const CATALOGUE_EPISODE_PAGE_LIMIT = 20;
/** The shared history knows an episode by its season and number; any other has only its own mark. */
const isNumbered = (episode: RemoteItem): boolean => typeof episode.season === "number" && typeof episode.episode === "number";
const emptyStatus = (): Status => ({ items: [], total: 0, loading: false, error: "" });
/** The episodes of the show named by `of`, so another show never draws them as its own. */
type ShowEpisodes = Status & { of?: string };
const NO_EPISODES: ShowEpisodes = emptyStatus();
const EPISODES_TO_COME: ShowEpisodes = { ...emptyStatus(), loading: true };
const aborted = (error: unknown) => error instanceof DOMException && error.name === "AbortError";
const isStale = (error: unknown) => error instanceof ApiError && (error.status === 409 || error.messageKey === "err.mediaServerStale");

const libraryTypeKey = (type: LibraryType) =>
  type === "movie" ? "mediaServer.type.movie" as const : type === "series" ? "mediaServer.type.series" as const : "library.libraryTypeMixed" as const;
const itemTypeKey = (type: RemoteItemType) =>
  type === "movie" ? "mediaServer.type.movie" as const
  : type === "series" ? "mediaServer.type.series" as const
  : type === "season" ? "mediaServer.type.season" as const
  : type === "episode" ? "mediaServer.type.episode" as const
  : "mediaServer.type.folder" as const;
/** The stored state of one item, keyed by library and item so two listings never share it. */
const stateKey = (libraryId: string, itemId: string) => `${libraryId}:${itemId}`;
const runtimeLabel = (ticks?: number): string | undefined => {
  if (!ticks || ticks <= 0) return undefined;
  const seconds = Math.round(ticks / 10_000_000);
  if (seconds < 60) return new Intl.NumberFormat(localeTag(), { style: "unit", unit: "second", unitDisplay: "short" }).format(seconds);
  return formatRuntime(Math.round(seconds / 60), localeTag());
};
/** A remote tile's line: when it was made, how long it runs, and what it is. */
const itemMetaLine = (item: RemoteItem) => {
  const playable = item.type === "movie" || item.type === "episode";
  return [item.year, playable ? runtimeLabel(item.durationTicks) : undefined, t(itemTypeKey(item.type))].filter(Boolean).join(" · ");
};
/** Mixed libraries keep the provider's folders; a library of one medium flattens to titles. */
const effectiveMode = (library: RemoteLibrary): RemoteBrowseMode =>
  library.browseMode ?? (library.type === "mixed" ? "folders" : "titles");
const mergeDetailMeta = (base: RemoteItem, full: RemoteItem): RemoteItem => {
  const hasCatalogueId = Boolean(base.providerIds.imdb || base.providerIds.tmdb);
  return {
    ...base,
    ...(hasCatalogueId ? {} : {
      providerIds: { ...full.providerIds, ...base.providerIds },
      ...(full.providerIdsMatched ? { providerIdsMatched: true } : {}),
    }),
    overview: full.overview ?? base.overview,
    genres: full.genres?.length ? full.genres : base.genres,
    year: full.year ?? base.year,
    durationTicks: full.durationTicks ?? base.durationTicks,
    size: full.size ?? base.size,
    addedAt: full.addedAt ?? base.addedAt,
  };
};
const sortFor = (sort: LibraryViewPrefs["sort"]): RemoteItemSort =>
  sort === "added" || sort === "size" ? sort : "name";
type RemoteItemSort = "name" | "added" | "size";
const SORT_LABEL: Record<MediaServerSort, "library.sortName" | "library.sortAdded" | "library.sortSize"> = {
  name: "library.sortName", added: "library.sortAdded", size: "library.sortSize",
};
const defaultPrefs = (): LibraryViewPrefs => ({ sort: "name", order: "asc", favoritesOnly: false, groupSeries: false, view: "grid" });

/** Carry-over key: the provider's version name alone, so a title or a library label can never match. */
const versionKey = (stream: Stream) => stream.name?.trim() ?? "";

const episodeOrder = (left: RemoteItem, right: RemoteItem) =>
  (left.season ?? 0) - (right.season ?? 0) || (left.episode ?? 0) - (right.episode ?? 0) || left.name.localeCompare(right.name);

export function RemoteLibraryBrowser({ onRootPresenceChange, hideRoots, audioLanguage, subtitleLanguage, secondSubtitleLanguage, subtitleMenuPreferredOnly, onError, libraryTileShape, onToggleLibraryShape, views, onPersistPrefs, onOpenChange, onOpenItemChange, compact, onCompactChange, fromSearch = false, initialTarget, onPersonalChange, uiLanguage, secureMode, hideSpoilers, onTrailer, onGallery, resetSignal, downloadLibraries, onDownloadQueued, mayManageFiles = () => false, onLibraryJob, onCatalogueDownload, onSeriesBulk, onNotify, accountScope = "", addons = [], realDebridConfigured = false, sourceProfiles = null, defaultSort, homeSort }: Props) {
  useI18n();
  const { child } = useChildMode();
  // The listing effect must not restart when the shape changes. It still warms only the
  // picture that shape draws, so the other role is fetched when a tile actually asks for it.
  const tileShape = useRef(libraryTileShape);
  tileShape.current = libraryTileShape;
  const [libraries, setLibraries] = useState<RemoteLibrary[] | null>(() => rememberedRoots(accountScope));
  const [placeholders] = useState(() => rememberedRoots(accountScope) ? 0 : rememberedRootCount(accountScope));
  const onRootPresenceChangeRef = useRef(onRootPresenceChange);
  onRootPresenceChangeRef.current = onRootPresenceChange;
  const [librariesError, setLibrariesError] = useState("");
  const [librariesMissed, setLibrariesMissed] = useState(0);
  const [selected, setSelected] = useState<RemoteLibrary | null>(null);
  const [stack, setStack] = useState<RemoteItem[]>([]);
  const [listing, setListing] = useState<Status>(emptyStatus);
  const [searchInput, setSearchInput] = useState("");
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<RemoteItemSort>("name");
  const [desc, setDesc] = useState(false);
  const [view, setView] = useState<"grid" | "list">("grid");
  const [nonce, setNonce] = useState(0);
  const [detail, setDetail] = useState<RemoteItem | null>(null);
  const [series, setSeries] = useState<RemoteItem | null>(null);
  const crumbsRef = useCrumbsAtEnd<HTMLElement>([selected?.id, ...stack.map((folder) => folder.id), series?.id, detail?.id].join("/"));
  const [readEpisodes, setEpisodes] = useState<ShowEpisodes>(NO_EPISODES);
  const episodes = !selected || !series ? NO_EPISODES
    : readEpisodes.of === stateKey(selected.id, series.id) ? readEpisodes : EPISODES_TO_COME;
  const [episodeSeason, setEpisodeSeason] = useState<number | null>(null);
  const [episodeNonce, setEpisodeNonce] = useState(0);
  const [sources, setSources] = useState<Stream[] | null>(null);
  const [sourceError, setSourceError] = useState("");
  const [state, setState] = useState<RemoteItemState | null>(null);
  const [stateError, setStateError] = useState("");
  /** The version the detail's own selector currently holds, so its state can be matched. */
  const [detailStream, setDetailStream] = useState<Stream | null>(null);
  /** The source list the detail has already reported a selection for. A null report only counts
   *  once that list is the one on screen, so a list still loading is not a refusal. */
  const [decidedSources, setDecidedSources] = useState<Stream[] | null>(null);
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;
  const [detailNonce, setDetailNonce] = useState(0);
  const [playing, setPlaying] = useState<Playing | null>(null);
  const [shuffleRun, setShuffleRun] = useState<RemoteShuffleRun | null>(null);
  const shuffleRunRef = useRef<RemoteShuffleRun | null>(null);
  const startingRandom = useRef<{ place: string } | null>(null);
  const shuffleAbort = useRef<AbortController | null>(null);
  const shuffleReturn = useRef<{
    detail: RemoteItem | null;
    series: RemoteItem | null;
    sources: Stream[] | null;
    state: RemoteItemState | null;
    detailStream: Stream | null;
    decidedSources: Stream[] | null;
    sourceError: string;
    stateError: string;
  } | null>(null);
  /** The source the title's stored position names, read for the row the detail has selected. */
  const [resumeStableKey, setResumeStableKey] = useState<string | undefined>(undefined);
  /** The item a Continue watching card asked to play, until its detail can. */
  const autoPlay = useRef<string | null>(null);
  const autoPlayVersion = useRef<string | undefined>(undefined);
  /** True while a target episode's series is still being read, which its autoplay waits for. */
  const [seriesLookup, setSeriesLookup] = useState(false);
  const [nextBusy, setNextBusy] = useState(false);
  const [targetError, setTargetError] = useState("");
  const [targetAttempt, setTargetAttempt] = useState(0);
  /** The one overflow menu that may be open, its item's state and how that read went. */
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const kept = usePocket();
  const pocketDevice = kept !== null && !child;
  /** The tiles picked for the device, null while nothing is being picked. */
  const [picks, setPicks] = useState<ReadonlyMap<string, RemoteItem> | null>(null);
  const [keeping, setKeeping] = useState(false);
  const togglePick = (item: RemoteItem) => setPicks((current) => {
    const next = new Map(current);
    if (!next.delete(item.id)) next.set(item.id, item);
    return next;
  });
  const [menuState, setMenuState] = useState<RemoteItemState | null>(null);
  const [menuLoading, setMenuLoading] = useState(false);
  const [menuError, setMenuError] = useState("");
  const [menuBusy, setMenuBusy] = useState(false);
  /** Whether the server would delete an item, for those whose record was read. */
  /** What each item read so far lets this account change on its server. */
  const [allowed, setAllowed] = useState<Record<string, RemoteCapabilities>>({});
  const [identifying, setIdentifying] = useState<{ libraryId: string; item: RemoteItem } | null>(null);
  const [moving, setMoving] = useState<{ kind: RemoteMoveKind; libraryId: string; itemId: string; label: string } | null>(null);
  const [deleting, setDeleting] = useState<{ libraryId: string; targets: RemoteDeleteTarget[] } | null>(null);
  /** The last known state of each item, so a tile keeps its badges across a re-render. */
  const [itemStates, setItemStates] = useState<Record<string, RemoteItemState>>({});
  const itemStatesRef = useRef(itemStates);
  /** The open native-copy dialog: the exact item, its parent series and the versions the
   *  detail already holds, or nothing so the dialog reads them once after the click. */
  const [saveRequest, setSaveRequest] = useState<SaveRequest | null>(null);
  /** The open addon-save dialog: the exact stream and media subject captured at the click, so no
   *  later state change can alter what is submitted. */
  const [addonSave, setAddonSave] = useState<AddonSaveRequest | null>(null);
  /** The saved position of the selected version; the item's own state is read for the row it owns. */
  const [alternativeProgress, setAlternativeProgress] = useState<{ sourceKey: string; position: number; duration: number } | null>(null);
  /** Whether the source chooser is open: the one intent that reads every extra source group. */
  const [chooserOpen, setChooserOpen] = useState(false);
  const [addToListOpen, setAddToListOpen] = useState(false);
  /** The title a row's own menu offers to a list: the same dialog as the detail's, for that row. */
  const [rowListTitle, setRowListTitle] = useState<AddToListTitle | null>(null);
  /** Whether the player's own Sources panel is open: the same intent, from the play on screen. */
  const [playerSourcesOpen, setPlayerSourcesOpen] = useState(false);
  const listEpoch = useRef(0);
  const episodeEpoch = useRef(0);
  const detailEpoch = useRef(0);
  /** The state read the open detail started, for the selected version's fallback to share. */
  const detailStateRead = useRef<{ libraryId: string; itemId: string; read: Promise<RemoteItemState> } | null>(null);
  const handoffEpoch = useRef(0);
  const targetEpoch = useRef(0);
  const librariesEpoch = useRef(0);
  const librariesAbort = useRef<AbortController | null>(null);
  const itemsMoreAbort = useRef<AbortController | null>(null);
  const episodesMoreAbort = useRef<AbortController | null>(null);
  const handoffAbort = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  const pendingFocus = useRef<string | null>(null);
  const pendingRootFocus = useRef<string | null>(null);
  /** The listing offset to put back when a detail closes over it. */
  const savedScroll = useRef(0);
  /** The ancestor listings of the open library, indexed by depth; cleared with the library. */
  const snapshots = useRef<ListingSnapshot[]>([]);
  /** One-use token; the listing effect keeps the restored listing instead of reading page one. */
  const pendingRestore = useRef<ListingSnapshot | null>(null);
  /** The listing a return put back, so its offset is applied once that listing is on screen. */
  const restoredListing = useRef<{ status: Status; offset: number } | null>(null);
  /** One stable ref per remote tile, so the lazy preview can watch the element it draws. */
  const tileRefs = useRef(new Map<string, TileRef>());
  const [fold] = useState(createCompactOnScroll);
  useEffect(() => { fold.attach(); return fold.dispose; }, [fold]);
  /** The streams a hand-off already fetched, so the panel does not scan the same item twice. */
  const handoffStreams = useRef<{ itemId: string; streams: Stream[] } | null>(null);
  const selectedRef = useRef<RemoteLibrary | null>(null);
  const detailRef = useRef<RemoteItem | null>(null);
  const playingRef = useRef<Playing | null>(null);
  const detailStreamRef = useRef<Stream | null>(null);
  /** The latest listing page, read by the observer and the scroll fallback, which are set up once
   *  and never capture a stale render. */
  const listingRef = useRef(listing);
  /** One synchronous guard per loader: a second callback for the same cursor is dropped, not
   *  restarted, so a fling near the sentinel cannot abort and refetch its own page. */
  const itemsMoreBusy = useRef(false);
  const episodesMoreBusy = useRef(false);
  const loadMoreItemsRef = useRef<HTMLDivElement | null>(null);
  const autoLoadRef = useRef<() => void>(() => {});
  const menuEpoch = useRef(0);
  const menuAbort = useRef<AbortController | null>(null);
  const addonProgressEpoch = useRef(0);
  const addonSubtitleAbort = useRef<AbortController | null>(null);
  /** Set when a detail was opened from a listing, whose page carries no overview or genres, so its
   *  full record is read once; the direct Home card path already reads it and clears this. */
  const needsDetailMeta = useRef(false);
  const needsSeriesMeta = useRef(false);
  const metaEpoch = useRef(0);
  const seriesMetaEpoch = useRef(0);
  selectedRef.current = selected;
  detailRef.current = detail;
  playingRef.current = playing;
  shuffleRunRef.current = shuffleRun;
  detailStreamRef.current = detailStream;
  listingRef.current = listing;

  const artRef = (key: string): TileRef => {
    let ref = tileRefs.current.get(key);
    if (!ref) { ref = { current: null }; tileRefs.current.set(key, ref); }
    return ref;
  };
  const cancelItemsMore = () => {
    itemsMoreAbort.current?.abort();
    itemsMoreAbort.current = null;
    itemsMoreBusy.current = false;
    // Leaving a listing cancels the page it was reading, and a canceled page is not a page being
    // read: the action has to be usable again the moment the listing comes back, whether or not a
    // request was still in flight when it was left.
    setListing((current) => (current.loading ? { ...current, loading: false } : current));
  };
  const cancelEpisodesMore = () => {
    episodesMoreAbort.current?.abort();
    episodesMoreAbort.current = null;
    episodesMoreBusy.current = false;
    setEpisodes((current) => (current.loading ? { ...current, loading: false } : current));
  };
  const cancelHandoff = () => {
    handoffEpoch.current += 1;
    handoffAbort.current?.abort();
    handoffAbort.current = null;
    setNextBusy(false);
  };
  const endShuffle = () => {
    const id = shuffleRunRef.current?.id;
    shuffleAbort.current?.abort();
    shuffleAbort.current = null;
    shuffleRunRef.current = null;
    setShuffleRun(null);
    const previous = shuffleReturn.current;
    if (previous) {
      shuffleReturn.current = null;
      setDetail(previous.detail);
      setSeries(previous.series);
      setSources(previous.sources);
      setState(previous.state);
      setDetailStream(previous.detailStream);
      setDecidedSources(previous.decidedSources);
      setSourceError(previous.sourceError);
      setStateError(previous.stateError);
    }
    if (id) void api.deleteShuffle(id).catch(() => undefined);
  };
  const rememberState = (libraryId: string, itemId: string, value: RemoteItemState) => {
    itemStatesRef.current = { ...itemStatesRef.current, [stateKey(libraryId, itemId)]: value };
    setItemStates(itemStatesRef.current);
  };
  /** Keeps a saved star on every already-known item of the same show in this library. */
  const rememberSavedState = (libraryId: string, itemId: string, value: RemoteItemState, favoriteChanged: boolean) => {
    const currentKey = stateKey(libraryId, itemId);
    const next = { ...itemStatesRef.current, [currentKey]: value };
    if (favoriteChanged) {
      const shows = new Map<string, string>();
      const rememberItem = (item: RemoteItem, parentId?: string) => {
        const showId = item.type === "series" ? item.id
          : item.type === "episode" ? item.seriesId ?? parentId : undefined;
        if (showId) shows.set(stateKey(libraryId, item.id), showId);
      };
      for (const item of listingRef.current.items) rememberItem(item);
      const episodeShow = episodes.of === stateKey(libraryId, series?.id ?? "") ? series?.id : undefined;
      for (const episode of episodes.items) rememberItem(episode, episodeShow);
      if (detailRef.current) rememberItem(detailRef.current, series?.id);
      if (series) rememberItem(series);
      if (playingRef.current) rememberItem(playingRef.current.item, series?.id);
      const showId = shows.get(currentKey);
      if (showId) {
        const prefix = `${libraryId}:`;
        for (const [key, held] of Object.entries(itemStatesRef.current)) {
          if (key !== currentKey && key.startsWith(prefix) && shows.get(key) === showId) {
            next[key] = { ...held, favorite: value.favorite };
          }
        }
      }
    }
    itemStatesRef.current = next;
    setItemStates(next);
  };
  const noteAllowed = (libraryId: string, itemId: string, answer: { capabilities: RemoteCapabilities }) =>
    setAllowed((current) => ({ ...current, [stateKey(libraryId, itemId)]: answer.capabilities }));
  /** Dismiss the menu and cancel whatever it was reading; every navigation does this too. */
  const closeMenu = () => {
    menuEpoch.current += 1;
    menuAbort.current?.abort();
    menuAbort.current = null;
    setMenuFor(null);
    setMenuState(null);
    setMenuError("");
    setMenuLoading(false);
    setMenuBusy(false);
  };
  const toggleItemMenu = (item: RemoteItem) => {
    const library = selectedRef.current;
    if (menuFor === item.id || !library) { closeMenu(); return; }
    menuEpoch.current += 1;
    const epoch = menuEpoch.current;
    menuAbort.current?.abort();
    const controller = new AbortController();
    menuAbort.current = controller;
    setMenuFor(item.id);
    setMenuState(itemStates[stateKey(library.id, item.id)] ?? null);
    setMenuError("");
    setMenuLoading(true);
    setMenuBusy(false);
    if (library.capabilities.delete || library.capabilities.identify || library.capabilities.move) void api.remoteItem(library.id, item.id, controller.signal)
      .then((answer) => { if (!controller.signal.aborted) noteAllowed(library.id, item.id, answer); })
      .catch(() => undefined);
    // One read per open, never a state call for every tile in the listing.
    void api.remoteState(library.id, item.id, controller.signal)
      .then((value) => {
        if (epoch !== menuEpoch.current || controller.signal.aborted || selectedRef.current?.id !== library.id) return;
        setMenuState(value);
        setMenuLoading(false);
        rememberState(library.id, item.id, value);
      })
      .catch((error) => {
        if (epoch !== menuEpoch.current || controller.signal.aborted || aborted(error)) return;
        setMenuError(describeError(error));
        setMenuLoading(false);
      });
  };
  /** A detail or the player showing the same item takes the saved state too. */
  const syncPersonal = (libraryId: string, itemId: string, saved: RemoteItemState) => {
    if (selectedRef.current?.id === libraryId && detailRef.current?.id === itemId) setState(saved);
    const current = playingRef.current;
    if (current?.libraryId === libraryId && current.item.id === itemId)
      setPlaying((value) => value && value.libraryId === libraryId && value.item.id === itemId ? { ...value, favorite: saved.favorite } : value);
  };
  const writeMenuState = async (patch: { favorite?: boolean; watched?: boolean }) => {
    const library = selectedRef.current;
    const itemId = menuFor;
    if (!library || !itemId) return;
    const epoch = menuEpoch.current;
    setMenuBusy(true);
    try {
      const saved = await api.saveRemoteState(library.id, itemId, patch);
      if (selectedRef.current?.id !== library.id) return;
      rememberSavedState(library.id, itemId, saved, patch.favorite !== undefined);
      syncPersonal(library.id, itemId, saved);
      onPersonalChange?.();
      if (epoch === menuEpoch.current) {
        setMenuState(saved);
        setMenuError("");
      }
    } catch (error) {
      if (epoch === menuEpoch.current) setMenuError(describeError(error));
      onError(error);
    } finally {
      if (epoch === menuEpoch.current) setMenuBusy(false);
    }
  };
  const focusMenuTrigger = (itemId: string) => {
    const container = scrollRef.current;
    if (!container) return;
    const tile = [...container.querySelectorAll<HTMLElement>("[data-remote-id]")].find((node) => node.dataset.remoteId === itemId);
    tile?.querySelector<HTMLButtonElement>(".browse-menu")?.focus();
  };

  const loadLibraries = async (quietly = false) => {
    librariesAbort.current?.abort();
    const controller = new AbortController();
    librariesAbort.current = controller;
    const epoch = ++librariesEpoch.current;
    if (!quietly) setLibrariesError("");
    try {
      const rows = await api.remoteLibraries({ signal: controller.signal });
      if (epoch !== librariesEpoch.current || controller.signal.aborted) return;
      const ordered = [...rows].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
      setLibraries(ordered);
      setLibrariesError("");
      setLibrariesMissed(0);
      rememberRoots(accountScope, ordered);
    } catch (error) {
      if (epoch !== librariesEpoch.current || controller.signal.aborted || aborted(error)) return;
      setLibrariesError(describeError(error));
      if (!(error instanceof ApiError) || error.status === 0 || error.status >= 500) setLibrariesMissed((misses) => misses + 1);
    }
  };
  useEffect(() => { void loadLibraries(); }, []);
  // A server that was away for a while comes back by itself, and so do its libraries.
  useEffect(() => {
    if (!librariesMissed) return;
    const timer = window.setTimeout(() => void loadLibraries(true), Math.min(60_000, 2_000 * 2 ** (librariesMissed - 1)));
    return () => clearTimeout(timer);
  }, [librariesMissed]);
  // Remembered roots hold their place until discovery answers; a failure with nothing known
  // falls back to the bare error, as an account that never had roots sees it.
  const holding = libraries === null && placeholders > 0 && !librariesError;
  const remoteRootsPresent = !selected && !hideRoots && Boolean(libraries?.length || holding);
  useEffect(() => {
    onRootPresenceChange?.(remoteRootsPresent);
  }, [remoteRootsPresent, onRootPresenceChange]);
  useEffect(() => () => onRootPresenceChangeRef.current?.(false), []);
  useEffect(() => {
    const wanted = selected ? pendingFocus.current : pendingRootFocus.current;
    const container = selected ? scrollRef.current : rootRef.current;
    if (!wanted || !container) return;
    const button = Array.from(container.querySelectorAll<HTMLButtonElement>(".library-open")).find((node) => {
      const tile = node.closest<HTMLElement>("[data-remote-id], [data-path]");
      return tile?.dataset.remoteId === wanted || tile?.dataset.path === wanted;
    });
    if (!button) return;
    button.focus({ preventScroll: false });
    if (selected) pendingFocus.current = null;
    else pendingRootFocus.current = null;
  }, [selected, detail, listing.items, episodes.items]);

  const prefsOf = (libraryId: string): LibraryViewPrefs => ({ ...(views.libraries[libraryId] ?? defaultPrefs()), groupSeries: false });
  const mosaicOn = (library: RemoteLibrary | null) => Boolean(library) && library!.mosaic !== false;
  const mode: RemoteBrowseMode = selected && stack.length ? "folders" : selected ? effectiveMode(selected) : "folders";
  const parentId = stack.length ? stack[stack.length - 1]!.id : undefined;
  /** The identity of the listing on screen: the library and the folder path that leads to it. */
  const navKey = selected ? `${selected.id}:${stack.map((folder) => folder.id).join("/")}` : "";

  // One bounded page per request; a fresh search, sort, folder or library starts the listing over.
  useEffect(() => {
    const library = selected;
    if (!library) return;
    const epoch = ++listEpoch.current;
    cancelItemsMore();
    const restore = pendingRestore.current;
    pendingRestore.current = null;
    // An ancestor return keeps the page it left, but only for the exact listing it was saved from.
    if (restore && restore.libraryId === library.id && restore.parentId === parentId && restore.mode === mode
      && restore.query === query && restore.sort === sort && restore.desc === desc) {
      const status: Status = { ...restore.status, loading: false, error: "" };
      restoredListing.current = { status, offset: restore.scrollTop };
      setListing(status);
      return () => { if (listEpoch.current === epoch) listEpoch.current += 1; cancelItemsMore(); };
    }
    const controller = new AbortController();
    setListing({ items: [], total: 0, loading: true, error: "" });
    api.remoteBrowse(library.id, { parentId, mode, limit: PAGE_SIZE, search: query || undefined, sort, order: desc ? "desc" : "asc", signal: controller.signal })
      .then((page) => {
        if (epoch !== listEpoch.current) return;
        setListing({ items: page.items, cursor: page.cursor, total: page.total, loading: false, error: "" });
      })
      .catch((error) => {
        if (epoch !== listEpoch.current || controller.signal.aborted || aborted(error)) return;
        setListing({ items: [], total: 0, loading: false, error: describeError(error) });
      });
    return () => { controller.abort(); if (listEpoch.current === epoch) listEpoch.current += 1; cancelItemsMore(); };
  }, [selected, parentId, mode, query, sort, desc, nonce]);

  // Series episodes are one more lazy page of the provider's own listing, not a stored snapshot.
  useEffect(() => {
    const library = selected;
    if (!library || !series) {
      // A show half read when it was left starts over: its old cursor must not go on beside the new first page.
      setEpisodes(NO_EPISODES);
      return;
    }
    const of = stateKey(library.id, series.id);
    const catalogue = catalogueRef("series", series.providerIds);
    const epoch = ++episodeEpoch.current;
    const controller = new AbortController();
    cancelEpisodesMore();
    setEpisodes({ of, items: [], total: 0, loading: true, error: "" });
    const resume = api.remotePersonal("resume", { limit: 60, signal: controller.signal })
      .then((answer) => answer.items)
      .catch(() => []);
    const stored = catalogue
      ? api.progressList().catch(() => [])
      : Promise.resolve([]);
    const history = catalogue
      ? api.watchedTitle("series", catalogue.id).catch(() => null)
      : Promise.resolve(null);
    api.remoteBrowse(library.id, { parentId: series.id, mode: "titles", type: "episode", limit: PAGE_SIZE, signal: controller.signal })
      .then(async (page) => {
        if (epoch !== episodeEpoch.current) return;
        // The list is drawn as soon as it is here; only the choice of an episode waits for the positions.
        setEpisodes({ of, items: page.items, cursor: page.cursor, total: page.total, loading: false, error: "" });
        const [resumeItems, progressEntries, seen] = await Promise.all([resume, stored, history]);
        if (epoch !== episodeEpoch.current) return;
        if (!page.items.length || detailRef.current?.type !== "series" || detailRef.current.id !== series.id) return;
        const mine = resumeItems.filter((card) => card.libraryId === library.id);
        const resumedId = mine.find((card) => page.items.some((episode) => episode.id === card.itemId))?.itemId;
        let resumedCard = mine.find((card) => card.itemId === resumedId);
        let resumed = page.items.find((episode) => episode.id === resumedId);
        // The episode in progress may sit past the first page. A card names no series, so each
        // remaining episode card is read by its id and kept only when it belongs to this one.
        for (const card of resumed ? [] : mine.filter((entry) => entry.itemType === "episode").slice(0, 6)) {
          const found = await api.remoteItem(library.id, card.itemId, controller.signal).then(({ item }) => item, () => null);
          if (epoch !== episodeEpoch.current || controller.signal.aborted) return;
          if (found?.type === "episode" && found.seriesId === series.id) {
            resumed = found;
            resumedCard = card;
            break;
          }
        }
        const read = [...page.items];
        let cursor = page.cursor;
        let pagesLeft = CATALOGUE_EPISODE_PAGE_LIMIT;
        /** The first episode that fits, on the pages read so far or on a later one, which joins the
         *  list; nothing once the viewer left or chose an episode. */
        const findEpisode = async (matches: (episode: RemoteItem) => boolean): Promise<RemoteItem | undefined> => {
          let found = read.find(matches);
          for (; !found && cursor && pagesLeft > 0 && detailRef.current?.type === "series"; pagesLeft -= 1) {
            const next = await api.remoteBrowse(library.id, {
              parentId: series.id, mode: "titles", type: "episode", limit: PAGE_SIZE, cursor, signal: controller.signal,
            }).catch(() => null);
            // The episodes already here stay; only the one looked for is not found.
            if (epoch !== episodeEpoch.current || controller.signal.aborted || !next) return undefined;
            const held = new Set(read.map((item) => item.id));
            const added = next.items.filter((item) => !held.has(item.id));
            read.push(...added);
            // A page that brings nothing new ends the reading, as in the rest of the list.
            cursor = added.length ? next.cursor : undefined;
            // A chosen episode has the rest of the list read already, from where it stands.
            if (detailRef.current?.type !== "series") return undefined;
            const { total } = next;
            setEpisodes({ of, items: [...read], cursor, total, loading: false, error: "" });
            found = added.find(matches);
          }
          return found;
        };
        const catalogueEntry = catalogue ? seriesEntry(progressEntries, catalogue.id) : undefined;
        const target = catalogueEntry?.series;
        const inProgress = Boolean(catalogueEntry && !catalogueEntry.pending && catalogueEntry.position > 30 &&
          (!(catalogueEntry.duration > 0) || catalogueEntry.position / catalogueEntry.duration < 0.94));
        if (inProgress && target) {
          const matches = (episode: RemoteItem) =>
            episode.type === "episode" && episode.season === target.season && episode.episode === target.episode;
          const cardTime = Date.parse(resumedCard?.updatedAt ?? "");
          const storedTime = Date.parse(catalogueEntry.updatedAt);
          const storedIsNewer = !resumedCard || !Number.isFinite(cardTime) ||
            (Number.isFinite(storedTime) && storedTime > cardTime);
          if (storedIsNewer) {
            const catalogueEpisode = await findEpisode(matches);
            if (epoch !== episodeEpoch.current || controller.signal.aborted) return;
            if (catalogueEpisode) resumed = catalogueEpisode;
          }
        }
        // The shared history knows every episode of a named show, this browser only those it opened.
        const firstUnwatched = resumed ? undefined : seen?.enabled
          ? await findEpisode((episode) => episode.type === "episode" && (episode.season ?? 0) > 0 && !(isNumbered(episode)
            ? episodeWatched(seen, episode.season, episode.episode)
            : itemStatesRef.current[stateKey(library.id, episode.id)]?.watched))
          : page.items.find((episode) => !itemStatesRef.current[stateKey(library.id, episode.id)]?.watched);
        if (epoch !== episodeEpoch.current || controller.signal.aborted) return;
        if (detailRef.current?.type !== "series" || detailRef.current.id !== series.id) return;
        const first = resumed ?? firstUnwatched ?? page.items[0]!;
        needsDetailMeta.current = true;
        setEpisodeSeason(null);
        setDetail(first);
      })
      .catch((error) => {
        if (epoch !== episodeEpoch.current || controller.signal.aborted || aborted(error)) return;
        setEpisodes({ of, items: [], total: 0, loading: false, error: describeError(error) });
      });
    return () => { controller.abort(); if (episodeEpoch.current === epoch) episodeEpoch.current += 1; cancelEpisodesMore(); };
  }, [selected, series?.id, series?.providerIds.imdb, series?.providerIds.tmdb, episodeNonce]);

  // A series read from a listing has only the row's summary. Its full record is needed even after
  // the first episode replaces the temporary series detail.
  useEffect(() => {
    const library = selected;
    const opened = series;
    if (!library || !opened || !needsSeriesMeta.current) return;
    needsSeriesMeta.current = false;
    const epoch = ++seriesMetaEpoch.current;
    const itemId = opened.id;
    const controller = new AbortController();
    void api.remoteItem(library.id, itemId, controller.signal)
      .then((answer) => {
        const full = answer.item;
        if (!full || full.id !== itemId) return;
        if (epoch !== seriesMetaEpoch.current || controller.signal.aborted || selectedRef.current?.id !== library.id) return;
        noteAllowed(library.id, itemId, answer);
        setSeries((current) => current?.id === itemId ? mergeDetailMeta(current, full) : current);
        setDetail((current) => current?.type === "series" && current.id === itemId ? mergeDetailMeta(current, full) : current);
      })
      .catch(() => undefined);
    return () => { controller.abort(); if (seriesMetaEpoch.current === epoch) seriesMetaEpoch.current += 1; };
  }, [selected, series?.id]);

  // Read detail metadata once; merging it does not restart sources or personal state.
  useEffect(() => {
    const library = selected;
    const opened = detail;
    if (!library || !opened || opened.type === "folder" || opened.type === "season") return;
    if (!needsDetailMeta.current) return;
    needsDetailMeta.current = false;
    const epoch = ++metaEpoch.current;
    const itemId = opened.id;
    const controller = new AbortController();
    void api.remoteItem(library.id, itemId, controller.signal)
      .then((answer) => {
        const full = answer.item;
        if (!full || full.id !== itemId) return;
        if (epoch !== metaEpoch.current || controller.signal.aborted || selectedRef.current?.id !== library.id) return;
        noteAllowed(library.id, itemId, answer);
        setDetail((current) => current && current.id === itemId ? mergeDetailMeta(current, full) : current);
        if (full.type === "series") setSeries((current) => current?.id === itemId ? mergeDetailMeta(current, full) : current);
      })
      .catch(() => undefined);
    return () => { controller.abort(); if (metaEpoch.current === epoch) metaEpoch.current += 1; };
  }, [selected, detail?.id, detailNonce]);

  useEffect(() => {
    const library = selected;
    if (!library || !detail || detail.type === "series") return;
    const epoch = ++detailEpoch.current;
    const itemId = detail.id;
    const controller = new AbortController();
    const handoff = handoffStreams.current?.itemId === itemId ? handoffStreams.current : null;
    handoffStreams.current = null;
    const live = () => epoch === detailEpoch.current && selectedRef.current?.id === library.id && detailRef.current?.id === itemId;
    setSources(handoff?.streams ?? null);
    setSourceError("");
    setState(null);
    setStateError("");
    setDetailStream(null);
    setAlternativeProgress(null);
    setChooserOpen(false);
    setPlayerSourcesOpen(false);
    if (!handoff) {
      void api.remoteSources(library.id, itemId, controller.signal)
        .then((found) => {
          if (!live()) return;
          setSources(found);
        })
        .catch((error) => {
          if (!live() || controller.signal.aborted || aborted(error)) return;
          setSourceError(describeError(error));
        });
    }
    const read = api.remoteState(library.id, itemId, controller.signal);
    detailStateRead.current = { libraryId: library.id, itemId, read };
    void read
      .then((value) => {
        if (!live()) return;
        setState(value);
        rememberState(library.id, itemId, value);
      })
      .catch((error) => {
        if (!live() || controller.signal.aborted || aborted(error)) return;
        setStateError(describeError(error));
      });
    return () => { controller.abort(); if (detailEpoch.current === epoch) detailEpoch.current += 1; };
    // Keyed on the id, not the object: folding the overview in above must not restart this read.
  }, [selected, detail?.id, detailNonce]);

  // A debounce keeps typing in the search box from firing one provider read per keystroke.
  useEffect(() => {
    const handle = window.setTimeout(() => setQuery(searchInput.trim()), 300);
    return () => window.clearTimeout(handle);
  }, [searchInput]);
  // The listing keeps its offset while a detail is open over it; the panel is restored after.
  useEffect(() => {
    if (!scrollRef.current) return;
    if (!detail) scrollRef.current.scrollTop = savedScroll.current;
    // A film or an episode opens at its top, the way a local file's detail does, not at the offset
    // of the tile it was opened from.
    else scrollRef.current.scrollTop = 0;
  }, [detail?.id, detail?.type, navKey]);
  // An ancestor return puts the offset it left back, once the restored listing itself is on screen.
  useEffect(() => {
    const restore = restoredListing.current;
    if (!restore || restore.status !== listing) return;
    restoredListing.current = null;
    savedScroll.current = restore.offset;
    if (scrollRef.current && !detail) scrollRef.current.scrollTop = restore.offset;
  }, [listing, navKey]);
  useEffect(() => () => {
    endShuffle();
    cancelItemsMore();
    cancelEpisodesMore();
    handoffAbort.current?.abort();
    menuAbort.current?.abort();
    librariesAbort.current?.abort();
    snapshots.current = [];
    pendingRestore.current = null;
    restoredListing.current = null;
    // The page that draws the local listing may outlive this browser; make sure it comes back.
    onOpenChange(false);
  }, []);

  // The sidebar's Library entry returns to the roots from anywhere: a remote library, a folder,
  // a title or the player. It is a deliberate jump to the top, so no offset or focus comes back.
  const resetSeen = useRef(resetSignal ?? 0);
  useEffect(() => {
    if (resetSignal === undefined || resetSignal === resetSeen.current) return;
    resetSeen.current = resetSignal;
    closeMenu();
    cancelItemsMore();
    cancelEpisodesMore();
    cancelHandoff();
    snapshots.current = [];
    pendingRestore.current = null;
    restoredListing.current = null;
    pendingFocus.current = null;
    pendingRootFocus.current = null;
    savedScroll.current = 0;
    setSelected(null);
    setStack([]);
    setListing(emptyStatus());
    setDetail(null);
    needsDetailMeta.current = false;
    needsSeriesMeta.current = false;
    setSeries(null);
    setEpisodeSeason(null);
    setSources(null);
    setState(null);
    setSearchInput("");
    setQuery("");
    onOpenChange(false);
  }, [resetSignal]);

  // One next page arrives on its own as the listing nears its end: an observer on the sentinel
  // the manual button already sits in, rooted in the scroll pane, with the scroll handler as the
  // fallback for a viewport that never crosses the threshold. It disconnects on every navigation.
  useEffect(() => {
    const root = scrollRef.current;
    const target = detail ? null : loadMoreItemsRef.current;
    if (!root || !target || typeof IntersectionObserver === "undefined") return;
    const margin = Math.min(400, root.clientHeight || toCssPx(window.innerHeight) || 800);
    const observer = new IntersectionObserver((entries) => {
      // An entry is computed a frame before its callback runs, and a page that lands in between
      // moves the sentinel down: only a sentinel that is still near the pane's end asks again.
      if (!entries.some((entry) => entry.isIntersecting)) return;
      if (target.getBoundingClientRect().top <= root.getBoundingClientRect().bottom + margin) autoLoadRef.current();
    }, { root, rootMargin: `0px 0px ${margin}px 0px` });
    observer.observe(target);
    return () => observer.disconnect();
  }, [selected, detail?.type, detail?.id, listing.cursor, nonce]);

  // A remote card from Home or Favourites opens its item in the native browser.
  /** What it opened: the library and the items the target landed on. */
  const arrived = useRef<{ libraryId: string; ids: string[] } | null>(null);
  useEffect(() => {
    const target = initialTarget;
    if (!target || !libraries) return;
    arrived.current = { libraryId: target.libraryId, ids: [] };
    const library = libraries.find((row) => row.id === target.libraryId);
    if (!library) { setTargetError(t("mediaServer.itemUnavailable")); return; }
    setTargetError("");
    autoPlay.current = target.play ? `${target.libraryId}\u0000${target.itemId}` : null;
    autoPlayVersion.current = target.play ? target.mediaSourceId : undefined;
    const epoch = ++targetEpoch.current;
    setSeriesLookup(false);
    const controller = new AbortController();
    openLibrary(library);
    void api.remoteItem(library.id, target.itemId, controller.signal)
      .then((answer) => {
        const { item } = answer;
        if (epoch !== targetEpoch.current) return;
        noteAllowed(library.id, item.id, answer);
        arrived.current = { libraryId: library.id, ids: [item.id, ...(item.seriesId ? [item.seriesId] : [])] };
        // This path already read the full record, so the detail effect must not read it again.
        needsDetailMeta.current = false;
        if (item.type === "folder" || item.type === "season") {
          setDetail(null);
          setSeries(null);
          setSources(null);
          setState(null);
          setStack([item]);
          return;
        }
        if (item.type === "series") {
          needsSeriesMeta.current = false;
          setSeries(item);
          setDetail(item);
          return;
        }
        setDetail(item);
        if (item.type !== "episode" || !item.seriesId) return;
        setSeriesLookup(true);
        void api.remoteItem(library.id, item.seriesId, controller.signal)
          .then((answer) => {
            if (epoch !== targetEpoch.current || answer.item.type !== "series") return;
            noteAllowed(library.id, answer.item.id, answer);
            setSeries(answer.item);
          })
          .catch(() => undefined)
          .finally(() => { if (epoch === targetEpoch.current) setSeriesLookup(false); });
      })
      .catch((value) => { if (epoch === targetEpoch.current && !aborted(value)) setTargetError(t("mediaServer.itemUnavailable")); });
    return () => controller.abort();
  }, [initialTarget?.libraryId, initialTarget?.itemId, initialTarget?.nonce, targetAttempt, libraries]);
  // A card that asked to play presses Play once, the first time the item it named is on screen and
  // its detail has selected a row; an item without a playable version stays on its detail.
  useEffect(() => {
    if (!autoPlay.current || !selected || !detail || `${selected.id}\u0000${detail.id}` !== autoPlay.current || sources === null) return;
    // An episode plays under its series' catalogue identity, so its position is read and written
    // there: the play waits until that series has answered or failed.
    if (seriesLookup) return;
    autoPlay.current = null;
    // The row the detail holds when it is one of this item's versions, else the default it offers:
    // a selection left over from the previous item is never what plays.
    // A card that names its version plays that one, whether or not its saved state has arrived.
    const named = autoPlayVersion.current ? sources.find((stream) => stream.remoteItem?.mediaSourceId === autoPlayVersion.current && stream.playable) : undefined;
    autoPlayVersion.current = undefined;
    const held = named ?? (detailStream && sources.some((stream) => stream.sourceId === detailStream.sourceId) ? detailStream : defaultSource(sources));
    if (held?.playable) playDetailStream(held);
  });

  useEffect(() => {
    const current = playingRef.current;
    if (!state || !current || detailRef.current?.id !== current.item.id || selectedRef.current?.id !== current.libraryId || state.favorite === current.favorite) return;
    setPlaying((value) => value && value.libraryId === current.libraryId && value.item.id === current.item.id ? { ...value, favorite: state.favorite } : value);
  }, [state]);

  // A menu belongs to the listing it was opened on: a new library, folder, query, sort or detail
  // dismisses it, so its state read and its writes can never belong to a listing that is gone.
  useEffect(() => { closeMenu(); }, [selected, parentId, mode, query, sort, desc, nonce, detail]);
  useEffect(() => { setPicks(null); }, [selected, parentId, detail]);

  const openLibrary = (library: RemoteLibrary) => {
    endShuffle();
    closeMenu();
    cancelItemsMore();
    cancelEpisodesMore();
    cancelHandoff();
    snapshots.current = [];
    pendingRestore.current = null;
    restoredListing.current = null;
    const prefs = prefsOf(library.id);
    setSelected(library);
    setStack([]);
    setSearchInput("");
    setQuery("");
    setSort(clampMediaServerSort(sortFor(prefs.sort), memberMediaServerSorts(library.provider)));
    setDesc(prefs.order === "desc");
    setView(prefs.view);
    setNonce(0);
    setListing(emptyStatus());
    setDetail(null);
    needsDetailMeta.current = false;
    needsSeriesMeta.current = false;
    setSeries(null);
    setEpisodeSeason(null);
    setSources(null);
    setState(null);
    savedScroll.current = 0;
    onOpenChange(true);
  };
  const closeLibrary = () => {
    closeMenu();
    pendingRootFocus.current = selected?.id ?? null;
    cancelItemsMore();
    cancelEpisodesMore();
    cancelHandoff();
    snapshots.current = [];
    pendingRestore.current = null;
    restoredListing.current = null;
    setSelected(null);
    setStack([]);
    setListing(emptyStatus());
    setDetail(null);
    needsDetailMeta.current = false;
    needsSeriesMeta.current = false;
    setSeries(null);
    setEpisodeSeason(null);
    setSources(null);
    setState(null);
    setSearchInput("");
    setQuery("");
    savedScroll.current = 0;
    onOpenChange(false);
  };
  const levels = 1 + stack.length + (detail ? 1 : 0);
  /** What stands right on the library's listing: the first folder, or the title open over it. */
  const lowest = stack[0] ? [stack[0].id] : detail ? [detail.id, detail.seriesId, series?.id] : [];
  const levelsHere = fromSearch && selected && arrived.current?.libraryId === selected.id
    && (!lowest.length || lowest.some((id) => id !== undefined && arrived.current?.ids.includes(id))) ? Math.max(0, levels - 2) : levels;
  const stepBack = () => {
    closeMenu();
    if (detail) { returnToListing(); return; }
    if (stack.length) { returnToAncestor(stack.length - 1); return; }
    closeLibrary();
  };
  const openItem = (item: RemoteItem) => {
    endShuffle();
    closeMenu();
    setSources(null); setSourceError(""); setState(null); setStateError("");
    cancelItemsMore();
    cancelHandoff();
    if (item.type === "folder" || item.type === "season") {
      const library = selectedRef.current;
      // Keep the listing this folder is entered from, so the return reads no page again.
      if (library) snapshots.current = [...snapshots.current.slice(0, stack.length), {
        libraryId: library.id, parentId, mode, searchInput, query, sort, desc,
        status: { ...listingRef.current, loading: false },
        scrollTop: scrollRef.current?.scrollTop ?? 0, focusId: item.id,
      }];
      savedScroll.current = 0;
      if (scrollRef.current) scrollRef.current.scrollTop = 0;
      setDetail(null);
      needsDetailMeta.current = false;
      needsSeriesMeta.current = false;
      setSeries(null);
      setEpisodeSeason(null);
      setSearchInput("");
      setQuery("");
      setStack([...stack, item]);
      return;
    }
    savedScroll.current = scrollRef.current?.scrollTop ?? 0;
    needsDetailMeta.current = item.type !== "series";
    needsSeriesMeta.current = item.type === "series";
    if (item.type === "series") {
      setSeries(item);
      setDetail(item);
      setEpisodeSeason(null);
      setSources(null);
      setState(null);
      return;
    }
    setSeries(null);
    setDetail(item);
  };
  // Another episode of the open series is the same place: it is picked on the page, not entered.
  usePagePlace("remote", `${navKey}:${(series ?? detail)?.id ?? ""}`, () => (selected ? {
    library: selected, stack, detail, series, snapshots: snapshots.current, arrived: arrived.current,
    listing: {
      libraryId: selected.id, parentId, mode, searchInput, query, sort, desc,
      status: { ...listing, loading: false }, scrollTop: detail ? savedScroll.current : scrollRef.current?.scrollTop ?? 0, focusId: "",
    } satisfies ListingSnapshot,
  } : null), (place) => {
    if (!place) return;
    endShuffle();
    closeMenu();
    cancelItemsMore();
    cancelEpisodesMore();
    cancelHandoff();
    const same = navKey === `${place.library.id}:${place.stack.map((folder) => folder.id).join("/")}`;
    arrived.current = place.arrived;
    if (selected?.id !== place.library.id) openLibrary(place.library);
    if (!same) {
      snapshots.current = place.snapshots;
      setStack(place.stack);
      setSearchInput(place.listing.searchInput);
      setQuery(place.listing.query);
      setSort(place.listing.sort);
      setDesc(place.listing.desc);
      if (place.listing.status.items.length) pendingRestore.current = place.listing;
    }
    savedScroll.current = place.listing.scrollTop;
    needsDetailMeta.current = place.detail !== null && place.detail.type !== "series";
    needsSeriesMeta.current = place.series !== null;
    setSources(null); setSourceError(""); setState(null); setStateError("");
    setSeries(place.series);
    setDetail(place.detail);
  });
  const remoteItemKey = selected && detail ? `${selected.id}\u0000${(series ?? detail).id}` : "";
  const reportedRemoteItem = useRef("\u0000");
  useEffect(() => {
    if (remoteItemKey === reportedRemoteItem.current) return;
    reportedRemoteItem.current = remoteItemKey;
    onOpenItemChange?.(selected && detail ? { library: selected.id, item: (series ?? detail).id } : null);
  }, [remoteItemKey, onOpenItemChange]);
  useEffect(() => () => { onOpenItemChange?.(null); }, [onOpenItemChange]);
  const openEpisode = (episode: RemoteItem) => {
    endShuffle();
    closeMenu();
    setSources(null); setSourceError(""); setState(null); setStateError("");
    cancelEpisodesMore();
    cancelHandoff();
    needsDetailMeta.current = true;
    setDetail(episode);
  };
  const returnToListing = () => {
    closeMenu();
    cancelEpisodesMore();
    cancelHandoff();
    pendingFocus.current = series?.id ?? detail?.id ?? null;
    needsDetailMeta.current = false;
    needsSeriesMeta.current = false;
    setDetail(null);
    setSeries(null);
    setEpisodeSeason(null);
  };
  /** What the open title can delete on its server: the picked episode, its season, the show. */
  const deleteTargets = (): RemoteDeleteTarget[] => {
    if (!selected || !detail) return [];
    const may = (id: string | undefined) => id !== undefined && allowed[stateKey(selected.id, id)]?.delete === true;
    const show = series ?? (detail.type === "series" ? detail : null);
    return [
      ...(detail.type !== "series" && may(detail.id) ? [{ id: detail.id, label: detail.type === "episode" ? t("remoteDelete.episode", { episode: episodeTitle(detail) }) : detail.name }] : []),
      ...(detail.type === "episode" && detail.seasonId && may(show?.id) ? [{ id: detail.seasonId, label: t("remoteDelete.season", { season: detail.season ?? 0 }) }] : []),
      ...(show && may(show.id) ? [{ id: show.id, label: t("remoteDelete.series", { name: show.name }) }] : []),
    ];
  };
  const afterDelete = (itemId: string, said: string) => {
    setDeleting(null);
    onNotify?.(said);
    onPersonalChange?.();
    const without = (status: Status): Status => status.items.some((item) => item.id === itemId)
      ? { ...status, items: status.items.filter((item) => item.id !== itemId), total: Math.max(0, status.total - 1) } : status;
    // A cursor counts the titles before it, so a listing with more pages is read again.
    const part = Boolean(series && series.id !== itemId);
    const outdated = (status: Status): boolean => status.cursor !== undefined && (!part || status.items.some((item) => item.id === itemId));
    snapshots.current = snapshots.current.map((held) => ({ ...held, status: without(held.status), stale: held.stale || outdated(held.status) }));
    if (outdated(listing)) setNonce((value) => value + 1);
    else setListing(without);
    if (!detail) return;
    if (series && series.id !== itemId) {
      // The show stays open and picks an episode among those that are left.
      setSources(null); setSourceError(""); setState(null); setStateError("");
      setDetail(series);
      setEpisodeNonce((value) => value + 1);
      return;
    }
    returnToListing();
  };
  /** The film or the whole show the detail stands for: identifying and refreshing are about it. */
  const wholeTitle = series ?? (detail?.type === "episode" ? null : detail);
  /** Offered while the server has not answered yet, and gone once it says no. */
  const titleChange = (what: "identify" | "refresh" | "move", title = wholeTitle): { offered: boolean; ready: boolean } => {
    if (!selected?.capabilities[what] || !detail) return { offered: false, ready: false };
    const answer = title ? allowed[stateKey(selected.id, title.id)] : undefined;
    return { offered: !answer || answer[what] === true, ready: answer?.[what] === true };
  };
  /** An episode of an open show goes with the show, one opened by itself alone. */
  const movable = wholeTitle ?? detail;
  const startMove = (kind: RemoteMoveKind, item: RemoteItem) => {
    if (selected) setMoving({ kind, libraryId: selected.id, itemId: item.id, label: item.type === "episode" ? episodeTitle(item) : item.name });
  };
  const afterMoveQueued = (jobId: string) => {
    onNotify?.(t("remoteMove.queued"));
    onLibraryJob?.(jobId);
    if (detail) returnToListing();
  };
  const afterIdentify = (item: RemoteItem, result: RemoteMatchResult) => {
    setIdentifying(null);
    const name = result.name ?? item.name;
    if (result.outcome === "joined") { afterDelete(item.id, t("remoteMatch.joined", { name })); return; }
    if (result.outcome === "changed") onNotify?.(t("remoteMatch.done", { name }));
    onPersonalChange?.();
    placesOutdated();
    snapshots.current = snapshots.current.map((held) => ({ ...held, stale: true }));
    setNonce((value) => value + 1);
    const library = selectedRef.current;
    if (!library || wholeTitle?.id !== item.id) return;
    void api.remoteItem(library.id, item.id).then((answer) => {
      if (selectedRef.current?.id !== library.id) return;
      noteAllowed(library.id, item.id, answer);
      setSeries((current) => current?.id === item.id ? answer.item : current);
      if (item.type !== "series") { setDetail((current) => current?.id === item.id ? answer.item : current); return; }
      const open = detailRef.current;
      if (open?.id !== item.id && open?.seriesId !== item.id) return;
      // The open episode is of the old title too; the show picks one again.
      setSources(null); setSourceError(""); setState(null); setStateError("");
      setDetail(answer.item);
      setEpisodeNonce((value) => value + 1);
    }).catch(() => undefined);
  };
  const refreshData = (libraryId: string, itemId: string) => {
    void api.refreshRemoteItem(libraryId, itemId).then(() => onNotify?.(t("remoteRefresh.done")), (error: unknown) => onNotify?.(describeError(error)));
  };
  /** The one return path for stepBack, an ancestor breadcrumb and the library root. */
  const returnToAncestor = (depth: number) => {
    closeMenu();
    cancelItemsMore();
    cancelHandoff();
    needsDetailMeta.current = false;
    needsSeriesMeta.current = false;
    setDetail(null);
    setSeries(null);
    setEpisodeSeason(null);
    setSources(null);
    setState(null);
    const library = selectedRef.current;
    const snapshot = library ? snapshots.current[depth] : undefined;
    if (library && snapshot && snapshot.libraryId === library.id) {
      // Drop every deeper listing: the ones below this depth belong to a history left behind.
      snapshots.current = snapshots.current.slice(0, depth + 1);
      pendingRestore.current = snapshot.stale ? null : snapshot;
      pendingFocus.current = snapshot.focusId;
      setSearchInput(snapshot.searchInput);
      setQuery(snapshot.query);
      setSort(clampMediaServerSort(snapshot.sort, memberMediaServerSorts(library.provider)));
      setDesc(snapshot.desc);
      setStack(stack.slice(0, depth));
      return;
    }
    snapshots.current = [];
    pendingRestore.current = null;
    restoredListing.current = null;
    pendingFocus.current = stack[depth]?.id ?? null;
    savedScroll.current = 0;
    setSearchInput("");
    setQuery("");
    setStack(stack.slice(0, depth));
  };
  const goToFolder = (index: number) => {
    if (detail && index === stack.length - 1) { returnToListing(); return; }
    returnToAncestor(index + 1);
  };
  const goLibraryRoot = () => {
    if (detail && !stack.length) { returnToListing(); return; }
    returnToAncestor(0);
  };
  const retryListing = () => setNonce((value) => value + 1);
  const retryEpisodes = () => setEpisodeNonce((value) => value + 1);
  const retryDetail = () => { needsDetailMeta.current = true; setDetailNonce((value) => value + 1); };

  const persistPrefs = (patch: Partial<LibraryViewPrefs>) => {
    const library = selectedRef.current;
    if (!library) return;
    onPersistPrefs(library.id, { sort, order: desc ? "desc" : "asc", favoritesOnly: false, view, ...patch, groupSeries: false });
  };
  const changeSort = (next: RemoteItemSort) => {
    setSort(next);
    const order = next === "added" || next === "size" ? "desc" : "asc";
    setDesc(order === "desc");
    persistPrefs({ sort: next, order });
  };
  const changeView = () => {
    const next = view === "grid" ? "list" : "grid";
    setView(next);
    persistPrefs({ view: next });
  };

  const loadMoreItems = async () => {
    const library = selectedRef.current;
    const cursor = listing.cursor;
    if (!library || !cursor || itemsMoreBusy.current) return;
    const epoch = listEpoch.current;
    const controller = new AbortController();
    itemsMoreAbort.current = controller;
    itemsMoreBusy.current = true;
    setListing((current) => ({ ...current, loading: true }));
    try {
      const page = await api.remoteBrowse(library.id, { parentId, mode, limit: PAGE_SIZE, search: query || undefined, sort, order: desc ? "desc" : "asc", cursor, signal: controller.signal });
      if (epoch !== listEpoch.current || controller.signal.aborted) return;
      setListing((current) => {
        const seen = new Set(current.items.map((item) => item.id));
        return { items: [...current.items, ...page.items.filter((item) => !seen.has(item.id))], cursor: page.cursor, total: page.total, loading: false, error: "" };
      });
    } catch (error) {
      if (epoch !== listEpoch.current || controller.signal.aborted || aborted(error)) return;
      // A cursor from another snapshot restarts the listing instead of mixing two pages.
      if (isStale(error)) { setNonce((value) => value + 1); return; }
      setListing((current) => ({ ...current, loading: false, error: describeError(error) }));
    } finally {
      if (itemsMoreAbort.current === controller) { itemsMoreAbort.current = null; itemsMoreBusy.current = false; }
    }
  };
  const loadEpisodes = async () => {
    const library = selectedRef.current;
    const heading = series;
    const cursor = episodes.cursor;
    if (!library || !heading || !cursor || episodesMoreBusy.current) return;
    const epoch = episodeEpoch.current;
    const controller = new AbortController();
    episodesMoreAbort.current = controller;
    episodesMoreBusy.current = true;
    setEpisodes((current) => ({ ...current, loading: true }));
    try {
      const page = await api.remoteBrowse(library.id, { parentId: heading.id, mode: "titles", type: "episode", limit: PAGE_SIZE, cursor, signal: controller.signal });
      if (epoch !== episodeEpoch.current || controller.signal.aborted) return;
      setEpisodes((current) => {
        const seen = new Set(current.items.map((item) => item.id));
        const added = page.items.filter((item) => !seen.has(item.id));
        // A page that brings nothing new ends the reading: a provider repeating itself never loops.
        return { of: current.of, items: [...current.items, ...added], ...(added.length && page.cursor ? { cursor: page.cursor } : {}), total: page.total, loading: false, error: "" };
      });
    } catch (error) {
      if (epoch !== episodeEpoch.current || controller.signal.aborted || aborted(error)) return;
      setEpisodes((current) => ({ ...current, loading: false, error: describeError(error), cursor: isStale(error) ? undefined : cursor }));
    } finally {
      if (episodesMoreAbort.current === controller) { episodesMoreAbort.current = null; episodesMoreBusy.current = false; }
    }
  };
  // The episode list is always drawn, so the rest of the show is read once the opening episode is
  // settled (the resume search reads its own pages first).
  const episodeChosen = detail?.type === "episode";
  useEffect(() => {
    if (!episodeChosen || !episodes.cursor || episodes.loading || episodes.error) return;
    void loadEpisodes();
  }, [episodeChosen, episodes.cursor, episodes.loading, episodes.error, series?.id]);

  // The one entry point the observer and the scroll fallback share: it reads the current screen
  // and asks for its next page only while the provider still points at one and the last read was
  // clean, so an error or an exhausted cursor never turns into a retry loop.
  autoLoadRef.current = () => {
    if (detailRef.current) return;
    const page = listingRef.current;
    if (page.cursor && !page.loading && !page.error) void loadMoreItems();
  };

  /** Writes one patch to the open title's state and says whether it landed. Clearing the
   *  position goes through here too: favourite and watched are left out of the patch, so the
   *  server keeps them, and a detail the reader has left is never overwritten. */
  const toggleState = async (patch: { favorite?: boolean; watched?: boolean; position?: number; duration?: number; final?: true }): Promise<boolean> => {
    const library = selectedRef.current;
    const item = detailRef.current;
    if (!library || !item || item.type === "series" || !state) return false;
    const epoch = detailEpoch.current;
    try {
      const saved = await api.saveRemoteState(library.id, item.id, patch);
      if (epoch !== detailEpoch.current || detailRef.current?.id !== item.id || selectedRef.current?.id !== library.id) return false;
      setState(saved);
      rememberSavedState(library.id, item.id, saved, patch.favorite !== undefined);
      setStateError("");
      onPersonalChange?.();
      return true;
    } catch (error) { onError(error); return false; }
  };
  const togglePlayingFavorite = async () => {
    const current = playingRef.current;
    if (!current) return;
    try {
      const saved = await api.saveRemoteState(current.libraryId, current.item.id, { favorite: !current.favorite });
      reloadTitleStatus();
      setPlaying((value) => value && value.libraryId === current.libraryId && value.item.id === current.item.id ? { ...value, favorite: saved.favorite } : value);
      rememberSavedState(current.libraryId, current.item.id, saved, true);
      if (selectedRef.current?.id === current.libraryId) {
        if (detailRef.current?.id === current.item.id) setState(saved);
      }
      onPersonalChange?.();
    } catch (error) { onError(error); }
  };
  /** Marking the item watched also forgets the title's position: the position row and the card
   *  Continue watching draws would otherwise disagree about a title that is finished. */
  const toggleWatched = async (): Promise<void> => {
    const next = !(state?.watched ?? false);
    const scope = titleScope;
    if (!await toggleState({ watched: next })) return;
    if (next && addonIdentity) {
      // With a history the show stands where its marks put it; only the position goes.
      await api.forgetProgress(genericProgressKey(addonIdentity), watchedTitle.answer?.enabled === false ? undefined : { seen: true }).catch(() => undefined);
      if (titleScopeRef.current === scope) setAlternativeProgress(null);
      onPersonalChange?.();
    }
    reloadTitleStatus();
    reloadWatchedTitle();
  };
  /** Marks several episodes of the open show at once. What the open episode says is read again. */
  const markEpisodes = async (request: Parameters<typeof watchedTitle.mark>[0]): Promise<void> => {
    if (!await watchedTitle.mark(request)) return;
    // An episode toggled meanwhile may have read the marks before these were saved.
    reloadWatchedTitle();
    reloadTitleStatus();
    await refreshState();
  };
  const refreshState = async () => {
    const library = selectedRef.current;
    const item = detailRef.current;
    if (!library || !item || item.type === "series") return;
    const epoch = detailEpoch.current;
    try {
      const saved = await api.remoteState(library.id, item.id);
      if (epoch !== detailEpoch.current || detailRef.current?.id !== item.id || selectedRef.current?.id !== library.id) return;
      setState(saved);
      rememberState(library.id, item.id, saved);
      setStateError("");
      onPersonalChange?.();
    } catch { /* the panel keeps the state it had */ }
  };

  const sequence = [...episodes.items].sort(episodeOrder);
  const episodeTitle = (item: RemoteItem) => episodeLine(item.season ?? 0, item.episode ?? 0, item.name);
  const playIndex = playing ? sequence.findIndex((item) => item.id === playing.item.id) : -1;
  const playPrevious = playIndex > 0 ? sequence[playIndex - 1] : null;
  const playNext = playIndex >= 0 && playIndex < sequence.length - 1 ? sequence[playIndex + 1] : null;

  /** Hand-off: the running player is left alone until the next episode's version is in hand —
   *  its only one, or the one named like the version playing; without one it stops and the panel
   *  asks for an explicit play. */
  const changeEpisode = async (episode: RemoteItem) => {
    const library = selectedRef.current;
    const current = playingRef.current;
    if (!library || !current) return false;
    endShuffle();
    const epoch = ++handoffEpoch.current;
    handoffAbort.current?.abort();
    const controller = new AbortController();
    handoffAbort.current = controller;
    const live = () => epoch === handoffEpoch.current
      && selectedRef.current?.id === library.id
      && playingRef.current?.libraryId === library.id
      && playingRef.current?.item.id === current.item.id
      && playingRef.current?.stream.sourceId === current.stream.sourceId;
    setNextBusy(true);
    try {
      const streams = await api.remoteSources(library.id, episode.id, controller.signal);
      if (!live()) return false;
      const wanted = versionKey(current.stream);
      // A lone version is the episode itself: servers name it after the episode or its file, so
      // it never shares a name with the one playing. Only a choice between versions needs a match.
      const pick = (wanted ? streams.find((stream) => versionKey(stream) === wanted) : undefined)
        ?? (streams.length === 1 && streams[0]!.playable !== false ? streams[0]! : null);
      handoffStreams.current = { itemId: episode.id, streams };
      if (!pick) {
        setPlaying(null);
        needsDetailMeta.current = true;
        setDetail(episode);
        setEpisodeSeason(null);
        return true;
      }
      // The hand-off stays a version of this library's own item, so the owner is the copy's own
      // remote context: the next episode reports its position under its own identity.
      const identity = supplementaryIdentity(episode, series);
      const owner = sourceProgressOwner(pick, identity);
      if (!owner) return false;
      const poster = playbackPoster(episode);
      const scope = `${accountScope}\u0000${library.id}\u0000${episode.id}\u0000${identity ? `${identity.type}:${identity.id}` : ""}`;
      setPlaying({ stream: pick, libraryId: library.id, item: episode, title: episodeTitle(episode), favorite: false, owner, scope, ...(poster ? { poster } : {}) });
      needsDetailMeta.current = true;
      setDetail(episode);
      setEpisodeSeason(null);
      return true;
    } catch (error) {
      if (epoch === handoffEpoch.current && !aborted(error)) onError(error);
      return false;
    } finally {
      if (epoch === handoffEpoch.current) { setNextBusy(false); handoffAbort.current = null; }
    }
  };

  // The catalogue identity this record carries and the title's extra facts. An episode is asked
  // about through its series, never its own ids, and nothing is guessed without a valid id; a
  // folder or a season has no title to ask after. Not one of these calls happens for a listing row.
  const catalogue = detail?.type === "movie" || detail?.type === "series"
    ? catalogueRef(detail.type, detail.providerIds)
    : detail?.type === "episode" ? catalogueRef("series", series?.providerIds) : null;
  const enrichment = useTitleEnrichment(catalogue ? { kind: "catalogue", ref: catalogue } : null, catalogue, uiLanguage);
  const playbackPoster = (item: RemoteItem): string | undefined =>
    enrichment.meta?.poster ?? (item.type === "episode" ? series?.poster ?? item.poster : item.poster);
  const titleExtras = useTitleExtras(catalogue?.type, catalogue?.id);
  const filmSeries = useFilmSeries(catalogue?.type, catalogue?.id);
  const copyPending = useCopyPending(`${detail?.id ?? ""}`, titleExtras.loading);
  const heroItem = detail?.type === "episode" && series ? series : detail;
  const detailDescription = detail?.type === "episode" ? series?.overview || enrichment.meta?.description || undefined : detail?.overview;
  const detailPreview = remoteDetailArtwork(heroItem?.poster);
  const detailBackdrops: Array<string | undefined> = detail
    ? [enrichment.meta?.background, heroItem?.fanart, detailPreview]
    : [];
  // The corner counts the catalogue's stills too, which the opened gallery adds.
  const catalogueStills = useCatalogueStills(catalogue, uiLanguage, Boolean(onGallery));
  const seriesGallery: GalleryImage[] = mergeGallery(posterAndWide(detailPreview, heroItem?.wide), catalogueGalleryImages(enrichment.meta), catalogueStills);
  // The supplementary identity of the title on screen: the exact key its addons, the viewer's own
  // copies of it and the other libraries are asked by. Nothing is read until the chooser opens.
  const addonIdentity = supplementaryIdentity(detail, series);
  const listIdentity = listTitleIdentity(detail, series);
  // Kept with the title, not with the item, so it is the status the other details show. An item
  // nobody can name has none.
  const titleStatus = useTitleStatus(listIdentity?.type ?? "movie", listIdentity?.id, listIdentity !== null);
  const reloadTitleStatus = titleStatus.reload;
  // Which episodes of a named show were seen, wherever they were played or marked.
  const watchedTitle = useWatchedTitle("series", listIdentity?.type === "series" ? listIdentity.id : undefined, listIdentity?.type === "series");
  const reloadWatchedTitle = watchedTitle.reload;
  const episodeSeen = (episode: RemoteItem): boolean => watchedTitle.answer?.enabled && isNumbered(episode)
    ? episodeWatched(watchedTitle.answer, episode.season, episode.episode)
    : Boolean(itemStates[stateKey(selected?.id ?? "", episode.id)]?.watched);
  // The tiles behind the detail draw the states this browser holds, so those follow the history.
  useEffect(() => {
    const library = selectedRef.current;
    if (!library || !watchedTitle.answer?.enabled) return;
    const changed = episodes.items.filter(isNumbered).flatMap((episode) => {
      const key = stateKey(library.id, episode.id);
      const held = itemStatesRef.current[key];
      const seen = episodeWatched(watchedTitle.answer, episode.season, episode.episode);
      return held && held.watched !== seen ? [[key, { ...held, watched: seen }] as const] : [];
    });
    if (!changed.length) return;
    itemStatesRef.current = { ...itemStatesRef.current, ...Object.fromEntries(changed) };
    setItemStates(itemStatesRef.current);
  }, [watchedTitle.answer]);
  const pickerEpisodes = detail?.type === "episode" && !episodes.items.some((episode) => episode.id === detail.id)
    ? [detail, ...episodes.items]
    : episodes.items;
  const catalogueVideos = enrichment.meta?.videos ?? NO_VIDEOS;
  const shownSeason = pickerEpisodes.length ? episodePickerSeason(pickerEpisodes.map((episode) => ({
    key: episode.id, ...(episode.season != null ? { season: episode.season } : {}),
  })), detail?.type === "episode" ? detail.id : null, episodeSeason) : null;
  const seasonFacts = useSeasonFacts(catalogue?.type === "series" ? catalogue.id : undefined, catalogueVideos, shownSeason,
    !child && Boolean(titleExtras.extras) && catalogueVideos.some((video) => video.season === shownSeason));
  const seasonPosters = useSeasonPosters(titleExtras.extras);
  const listTitle: AddToListTitle | null = !child && detail && selected && listIdentity
    && (listIdentity.type === "movie" || listIdentity.type === "series") ? {
    type: listIdentity.type,
    id: listIdentity.id,
    name: (detail.type === "episode" ? series?.name : heroItem?.name) ?? detail.name,
    ...(heroItem?.year != null ? { year: String(heroItem.year) } : {}),
    ...(heroItem?.poster ?? detail.poster ? { poster: heroItem?.poster ?? detail.poster } : {}),
    origin: { kind: "remote", libraryId: selected.id },
  } : null;
  const addonKey = addonIdentity ? `${addonIdentity.type}:${addonIdentity.id}` : "";
  // Which store the selected row's position lives in, read from the row itself: the title's own key
  // for every version when the catalogue can name it, this item's own remote state while its library
  // owns a version nothing names, and the viewer's own file under its path.
  const detailStreamKey = detailStream ? sourceIdentity(detailStream) : null;
  const detailOwner = detailStream ? sourceProgressOwner(detailStream, addonIdentity) : null;
  // The row is one of this item's own versions only when it carries this item's own context.
  const ownVersion = Boolean(detailOwner?.kind === "remote" && detailOwner.item.libraryId === selected?.id && detailOwner.item.itemId === detail?.id);
  // Only while a detail is open: the row it selected outlives it for a moment, and a read for a
  // detail that is already gone would be thrown away.
  const alternativeSelected = Boolean(detail && detailStream && detailOwner && !ownVersion);
  const detailProgress = detailStreamKey
    ? ownVersion
      ? (detailOwner?.kind === "remote" && state && state.mediaSourceId === detailOwner.item.mediaSourceId
        ? { position: state.position, duration: state.duration, sourceKey: detailStreamKey } : undefined)
      : (alternativeProgress && alternativeProgress.sourceKey === detailStreamKey
        ? { position: alternativeProgress.position, duration: alternativeProgress.duration, sourceKey: detailStreamKey } : undefined)
    : undefined;
  // The version's own remote context, whichever kind of owner the row resolved to: a media-server
  // version named by the catalogue carries it too, and its own store is still the fallback.
  const ownerRemote = detailOwner?.kind === "catalogue" ? detailOwner.remote : detailOwner?.kind === "remote" ? detailOwner.item : undefined;
  // The owner's own fields, as primitives: the read effect must restart on a change of version,
  // never on a redraw that happens to rebuild the object.
  const ownerKind = detailOwner?.kind ?? "";
  const ownerLibrary = ownerRemote?.libraryId ?? "";
  const ownerItemId = ownerRemote?.itemId ?? "";
  const ownerSourceId = ownerRemote?.mediaSourceId ?? "";
  const ownerProgressKey = detailOwner && detailOwner.kind !== "remote" ? detailOwner.progressKey : "";
  // Everything one title's supplementary work is bound to: the account, the library, the item and
  // the exact catalogue key. A late answer from another scope is refused by comparing this string.
  const titleScope = `${accountScope}\u0000${selected?.id ?? ""}\u0000${detail?.id ?? ""}\u0000${addonKey}`;
  const titleScopeRef = useRef(titleScope);
  titleScopeRef.current = titleScope;
  // What this item's own versions are called, in the detail's menu and above the rows the player
  // leads with: the provider and the library they belong to.
  const ownLabel = selected ? `${mediaServerLabel(selected.provider)} · ${selected.name}` : "";
  // No row selected, and the list on screen has already said so: the title's catalogue record
  // is the one a non-file version wrote, the same key the selected-row read uses.
  const selectionSettled = sources !== null && decidedSources === sources;
  const noRow = selectionSettled && !detailStream && addonIdentity !== null;
  // A resumed version that none of this item's own rows carries is loaded without opening the
  // chooser, and only while nothing is selected. A selected row keeps the chooser as the one
  // intent that reads groups, which is what a detail that merely opened relies on.
  const resumeElsewhere = Boolean(resumeStableKey && sources !== null && !sources.some((stream) => stream.stableKey === resumeStableKey));
  // Opening the chooser is the one intent that reads every group: the addons that offer this
  // title, the viewer's own copies of it, and every other library the account may browse. The
  // library the detail already came from is never asked again. A refused list is the exception:
  // the version the title was last played from cannot be selected until its group has answered.
  const extra = useLibrarySources({
    scope: titleScope, open: !child && (chooserOpen || playerSourcesOpen || (noRow && resumeElsewhere)), catalogue: child ? null : addonIdentity,
    ...(series?.name ? { nameHint: series.name } : {}),
    libraries, localCopies: true, ...(selected ? { originLibraryId: selected.id } : {}),
  });
  // The selected row's saved position: the title's own key for every version of a title the
  // catalogue can name, the viewer's own file under its path, and a media-server version's own
  // store only while no title names it -- or as the fallback for a position kept there before the
  // title held it. A late answer can never land on another row or another title.
  useEffect(() => {
    if (noRow && addonIdentity) {
      const mine = ++addonProgressEpoch.current;
      const scope = titleScope;
      const controller = new AbortController();
      setAlternativeProgress(null);
      void versionSavedRow(genericProgressKey(addonIdentity), undefined, controller.signal)
        .then((entry) => {
          if (mine !== addonProgressEpoch.current || titleScopeRef.current !== scope || controller.signal.aborted) return;
          setResumeStableKey(entry?.stableKey);
        })
        .catch(() => undefined);
      return () => { controller.abort(); if (addonProgressEpoch.current === mine) addonProgressEpoch.current += 1; };
    }
    if (!alternativeSelected || !detailStreamKey || !detailOwner) { setAlternativeProgress(null); setResumeStableKey(undefined); return; }
    const mine = ++addonProgressEpoch.current;
    const scope = titleScope;
    const controller = new AbortController();
    // The item on screen had its own state read as the detail opened; that answer is the fallback.
    const shared = detailStateRead.current;
    const readRemote = (remote: RemoteStreamContext, signal?: AbortSignal) =>
      shared && shared.libraryId === remote.libraryId && shared.itemId === remote.itemId ? shared.read : api.remoteState(remote.libraryId, remote.itemId, signal);
    void versionSavedRow(ownerProgressKey || undefined, ownerRemote, controller.signal, readRemote)
      .then((entry) => {
        if (mine !== addonProgressEpoch.current || titleScopeRef.current !== scope || controller.signal.aborted) return;
        setAlternativeProgress(entry && entry.position > 0
          ? { sourceKey: detailStreamKey, position: entry.position, duration: entry.duration } : null);
        // The same record names the source it was played from, which is what the detail opens on.
        setResumeStableKey(entry?.stableKey);
      })
      .catch(() => undefined);
    return () => { controller.abort(); if (addonProgressEpoch.current === mine) addonProgressEpoch.current += 1; };
  }, [noRow, addonKey, alternativeSelected, detailStreamKey, detailNonce, titleScope, selected?.id, ownerKind, ownerLibrary, ownerItemId, ownerSourceId, ownerProgressKey]);

  // A library copy or a file plays as itself, but the subtitle addons still know the catalogue
  // title it is matched to; an addon row reads its own above.
  const playingIdentity = playing && !playing.addon ? supplementaryIdentity(playing.item, series) : null;
  const playingIdentityKey = playingIdentity ? `${playingIdentity.type}:${playingIdentity.id}` : "";
  useEffect(() => {
    if (!playing || playing.addon || !playingIdentity) return;
    const controller = new AbortController();
    const { sourceId } = playing.stream;
    void api.subtitles(playingIdentity.type, playingIdentity.id, controller.signal)
      .then((found) => {
        if (controller.signal.aborted) return;
        setPlaying((value) => value && !value.addon && value.stream.sourceId === sourceId ? { ...value, subtitles: found } : value);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [playing?.stream.sourceId, playingIdentityKey]);

  if (!librariesError && !targetError && !libraries?.length && !holding) return null;

  const shuffleActive = Boolean(
    shuffleRun
    && playing
    && playing.libraryId === shuffleRun.libraryId
    && playing.item.id === shuffleRun.itemId,
  );
  const previewKey = { libraryId: selected?.id ?? "", generation: nonce };

  const detailActions = titleActions({
    child, name: heroItem?.name ?? "",
    favorite: { on: state?.favorite ?? false, disabled: !state, toggle: (next) => toggleState({ favorite: next }) },
    openLists: listTitle ? () => setAddToListOpen(true) : "unknown-title",
    rated: selected && heroItem?.type === "series" ? { libraryId: selected.id, itemId: heroItem.id }
      : selected && heroItem?.type === "movie" ? { libraryId: selected.id, itemId: heroItem.id, rating: state ? state.rating ?? null : "loading" }
        : "unknown-title",
    status: listIdentity ? titleStatus : "unknown-title",
  });

  /** One kind pill and the sites, in the same row the catalogue draws: no provider, library or
   *  series-name chip. The trailer and the star are secondary actions, and an episode's numbering
   *  travels under the title. */
  const detailChips = (item: RemoteItem): ReactNode =>
    <TitleChips
      kind={t(item.type === "movie" ? "catalog.oneMovie" : item.type === "series" ? "catalog.oneSeries" : "episodes.one")}
      onTrailer={onTrailer} secureMode={secureMode}
      trailing={catalogue && <FollowChip title={{ type: catalogue.type, id: catalogue.id, name: item.name,
        ...(enrichment.meta?.poster ? { poster: enrichment.meta.poster } : {}),
        ...(enrichment.meta?.videos ? { videos: enrichment.meta.videos } : {}) }}/>}/>;
  /** The metadata line: what the provider normalized, plus the genres it gave. */
  // One facts line on every detail: year, genres, runtime. Size and the added date belong to the
  // version, so the source box carries them.
  const detailFacts = (item: RemoteItem): string =>
    [enrichment.meta?.releaseInfo?.trim() || (item.year != null ? String(item.year) : ""),
      ...(item.genres ?? []).slice(0, 3).map(genreLabel),
      runtimeLabel(item.durationTicks) ?? (detail?.type === "episode" ? runtimeLabel(detail.durationTicks) : undefined) ?? ""]
      .filter(Boolean).join(" · ");
  const detailPieces = TitleExtraFacts({ extras: titleExtras.extras, language: uiLanguage, name: heroItem?.name });
  const detailScores = ratingsFrom(titleExtras.extras, enrichment.meta);
  const seriesBulkRequest = (scope: "season" | "series", season?: number): RemoteBulkRequest | null => {
    if (!selected || !series) return null;
    return {
      scope,
      ...(scope === "season" && season !== undefined ? { season } : {}),
      title: series.name,
      libraryId: selected.id,
      libraryName: selected.name,
      provider: selected.provider,
      seriesItemId: series.id,
      series,
    };
  };
  // How far the viewer got in each episode, from the states this browser already holds.
  const rowProgress = (episode: RemoteItem): { progress?: number } => {
    const saved = itemStates[stateKey(selected?.id ?? "", episode.id)];
    return saved && !episodeSeen(episode) && saved.duration > 0 && saved.position > 0 ? { progress: Math.min(1, saved.position / saved.duration) } : {};
  };
  const episodeSpoilersVisible = (episode: RemoteItem): boolean => {
    const stored = itemStates[stateKey(selected?.id ?? "", episode.id)];
    return !hideSpoilers || episodeSeen(episode) || (stored?.position ?? 0) > 0;
  };
  const chosenEpisodeSpoilersVisible = detail?.type === "episode" && episodeSpoilersVisible(detail);
  // The catalogue's rating of an episode, kept back like its picture where that would spoil it.
  const ratingOf = (episode: RemoteItem): EpisodeRating | undefined => {
    if (!episodeSpoilersVisible(episode)) return undefined;
    // A server may number a season its own way; its own id then says it is another episode.
    const rated = seasonFacts.tmdbIds?.get(episode.episode ?? -1);
    if (rated !== undefined && episode.providerIds.tmdb && episode.providerIds.tmdb !== String(rated)) return undefined;
    return episodeFacts(catalogueVideos, seasonFacts, episode.season, episode.episode).rating;
  };
  const chosenEpisodeRating = detail?.type === "episode" ? ratingOf(detail) : undefined;
  const chosenEpisodeStill = chosenEpisodeSpoilersVisible ? detail.wide ?? detail.poster : undefined;
  const chosenEpisodeOverview = chosenEpisodeSpoilersVisible ? detail.overview : undefined;
  const episodePicker = series && detail && (detail.type === "series" || detail.type === "episode") ? <>
    <EpisodePicker
      episodes={pickerEpisodes.map((episode) => {
        const spoilersVisible = episodeSpoilersVisible(episode);
        const still = spoilersVisible ? episode.wide ?? episode.poster : undefined;
        return {
          key: episode.id,
          ...(episode.season != null ? { season: episode.season } : {}),
          ...(episode.episode != null ? { episode: episode.episode } : {}),
          title: episode.name,
          ...(episode.durationTicks ? { runtimeMinutes: episode.durationTicks / 600_000_000 } : {}),
          watched: episodeSeen(episode),
          ...rowProgress(episode),
          ...(still ? { still } : {}),
          ...(spoilersVisible && episode.overview && episode.overview.trim() !== episode.name.trim() ? { overview: episode.overview } : {}),
        };
      })}
      cards
      selectedKey={detail.type === "episode" ? detail.id : null}
      onPick={(key) => {
        const episode = pickerEpisodes.find((candidate) => candidate.id === key);
        if (episode) openEpisode(episode);
      }}
      loading={episodes.loading}
      season={episodeSeason}
      onSeason={setEpisodeSeason}
      ratings={new Map(pickerEpisodes.flatMap((episode) => {
        const rating = ratingOf(episode);
        return rating ? [[episode.id, rating] as const] : [];
      }))}
      // Only the whole show says how many seasons it has; the tiles would come and go page by page.
      {...(episodes.cursor || episodes.error ? {} : { seasonPosters })}
      {...(detail.type === "series" ? { headClassName: "remote-episodes-head" } : {})}
      {...(!child && onSeriesBulk ? {
        bulk: {
          onSeason: (season: number) => { const request = seriesBulkRequest("season", season); if (request) onSeriesBulk(request); },
          onSeries: () => { const request = seriesBulkRequest("series"); if (request) onSeriesBulk(request); },
        },
      } : {})}
      {...(watchedTitle.answer?.enabled ? {
        watchedMenu: {
          onSeason: (season: number, watched: boolean) => void markEpisodes({ scope: "season", season, watched }),
          onUpTo: (key: string) => {
            const episode = pickerEpisodes.find((candidate) => candidate.id === key);
            if (typeof episode?.season === "number" && typeof episode.episode === "number") {
              void markEpisodes({ scope: "upTo", season: episode.season, episode: episode.episode, watched: true });
            }
          },
          onShow: (watched: boolean) => void markEpisodes({ scope: "title", watched }),
        },
      } : {})}/>
    {watchedTitle.failed && <div className="remote-error" role="alert">{t("episodes.markFailed")}</div>}
    {episodes.error && <div className="remote-error" role="alert">
      <span>{episodes.error}</span>
      <button type="button" onClick={retryEpisodes}>{t("mediaServer.retry")}</button>
    </div>}
  </> : undefined;
  const detailCrumb = (item: RemoteItem) => item.type === "episode" ? series?.name ?? item.name : item.name;

  /** The title line a detail's playback and saves are labelled with. */
  const detailTitle = (item: RemoteItem, parent = series) =>
    item.type === "episode" ? `${parent ? `${parent.name} · ` : ""}${episodeTitle(item)}` : item.name;
  const catalogueDownloadDetail = (item: RemoteItem, title: string): CatalogueDetailTarget | null => {
    if (item.type === "movie") {
      const ref = catalogueRef("movie", item.providerIds);
      return ref ? { type: ref.type, id: ref.id, name: title, ...(item.poster ? { poster: item.poster } : {}) } : null;
    }
    if (item.type !== "episode" || !series) return null;
    const ref = catalogueRef("series", series.providerIds);
    const season = item.season;
    const episode = item.episode;
    if (!ref || typeof season !== "number" || !Number.isInteger(season) || season < 0) return null;
    if (typeof episode !== "number" || !Number.isInteger(episode) || episode < 1) return null;
    return {
      type: "series", id: ref.id, name: series.name, season, episode,
      videoId: `${ref.id}:${season}:${episode}`, episodeTitle: episodeTitle(item),
      ...(series.poster ?? item.poster ? { poster: series.poster ?? item.poster } : {}),
    };
  };
  /** Catalogue artwork only: a provider proxy path never travels into an addon save. */
  const addonArtwork = () => ({
    ...(enrichment.meta?.poster ? { poster: enrichment.meta.poster } : {}),
    ...(enrichment.meta?.background ? { background: enrichment.meta.background } : {}),
  });

  /** Reads the subtitles of an explicitly started generic playback; an empty or failing answer
   *  never blocks the film, and a late one belongs to a playback that is gone. */
  const loadAddonSubtitles = (ref: CatalogueRef, stream: Stream) => {
    addonSubtitleAbort.current?.abort();
    const controller = new AbortController();
    addonSubtitleAbort.current = controller;
    const key = genericProgressKey(ref);
    void api.subtitles(ref.type, ref.id, controller.signal)
      .then((found) => {
        if (controller.signal.aborted) return;
        // The playback it answers for must be the one still on screen: another title reusing the
        // same source id has a different catalogue key and never receives these subtitles.
        setPlaying((value) => value && value.stream.sourceId === stream.sourceId && value.addon?.progressKey === key
          ? { ...value, addon: { ...value.addon, subtitles: found } } : value);
      })
      .catch(() => undefined);
  };

  const startRemoteRow = (
    stream: Stream,
    item: RemoteItem,
    title: string,
    originLibraryId: string,
    favorite: boolean,
    fromBeginning: boolean | undefined,
    identity: CatalogueRef | null,
    scope: string,
    poster: string | undefined,
    at?: number,
  ): boolean => {
    const owner = sourceProgressOwner(stream, identity);
    if (!owner) return false;
    const foreign = stream.remoteItem && stream.remoteItem.libraryId !== originLibraryId ? stream.remoteItem : null;
    const position = at !== undefined ? { at } : {};
    setPlaying({
      stream,
      libraryId: foreign?.libraryId ?? originLibraryId,
      item,
      title,
      favorite: foreign ? false : favorite,
      fromBeginning,
      owner,
      scope,
      ...(foreign ? { foreign: true } : {}),
      ...(poster ? { poster } : {}),
      ...position,
    });
    return true;
  };

  /** Play from the detail: a version of this detail's own library keeps the provider's path and
   *  its favorite and hand-off, while a row of the viewer's own files, a copy from another library
   *  and an addon answer play on their own terms -- the file under its path, the copy under its own
   *  remote identity, the addon under the catalogue key -- and none of them borrows this item's
   *  history. */
  const playDetailStream = (
    stream: Stream,
    fromBeginning?: boolean,
    at?: number,
    options: { shuffle?: boolean; context?: DetailPlaybackContext } = {},
  ): boolean => {
    const subject = options.context?.detail ?? detail;
    const parent = options.context ? options.context.series : series;
    const identity = options.context ? options.context.identity : addonIdentity;
    const scope = options.context?.scope ?? titleScope;
    const favorite = options.context?.favorite ?? state?.favorite ?? false;
    if (!subject || !selected) return false;
    if (!options.shuffle) endShuffle();
    const owner = sourceProgressOwner(stream, identity);
    if (!owner) return false;
    // A switch hands over the position the row on screen reached; a play from the detail resumes
    // from the store instead.
    const position = at !== undefined ? { at } : {};
    const poster = options.context ? options.context.poster : playbackPoster(subject);
    if (isRemoteStream(stream)) {
      return startRemoteRow(stream, subject, detailTitle(subject, parent), selected.id, favorite, fromBeginning, identity, scope, poster, at);
    }
    // The viewer's own copy of the title is a file on this server's disk: it plays and reports
    // under its own path, never under the catalogue key of the title it was listed beside, and
    // the catalogue is asked for no subtitles for it. Like a copy from another library it is not
    // this item's own version, so it borrows neither its favorite nor its hand-off.
    if (owner.kind === "file") {
      setPlaying({ stream, libraryId: selected.id, item: subject, title: detailTitle(subject, parent), favorite: false, fromBeginning, owner, scope, foreign: true, ...(poster ? { poster } : {}), ...position });
      return true;
    }
    const ref = identity;
    if (!ref) return false;
    const addonPoster = enrichment.meta?.poster;
    setPlaying({
      stream, libraryId: selected.id, item: subject, title: detailTitle(subject, parent), favorite: false, fromBeginning,
      owner, scope, ...(poster ? { poster } : {}), ...position,
      addon: {
        identity: ref, progressKey: genericProgressKey(ref), scope, media: addonMediaSubject(subject, parent, addonArtwork()),
        subtitles: [], ...(addonPoster ? { poster: addonPoster } : {}),
      },
    });
    loadAddonSubtitles(ref, stream);
    return true;
  };

  const playShuffleItem = async (library: RemoteLibrary, item: ShuffleItem, run: RemoteShuffleRun): Promise<boolean> => {
    if (!item.remote) return false;
    const controller = new AbortController();
    shuffleAbort.current?.abort();
    shuffleAbort.current = controller;
    try {
      const [{ item: full }, streams, remoteState] = await Promise.all([
        api.remoteItem(item.remote.libraryId, item.remote.itemId, controller.signal),
        api.remoteSources(item.remote.libraryId, item.remote.itemId, controller.signal),
        api.remoteState(item.remote.libraryId, item.remote.itemId, controller.signal),
      ]);
      const parent = full.type === "episode" && full.seriesId
        ? await api.remoteItem(library.id, full.seriesId, controller.signal).then(({ item: found }) => found.type === "series" ? found : null).catch(() => null)
        : null;
      if (controller.signal.aborted || selectedRef.current?.id !== library.id) return false;
      const stream = defaultSource(streams);
      if (!stream) {
        onError(new Error(t("mediaServer.itemUnavailable")));
        return false;
      }
      const identity = supplementaryIdentity(full, parent);
      const scope = `${accountScope}\u0000${library.id}\u0000${full.id}\u0000${identity ? `${identity.type}:${identity.id}` : ""}`;
      if (!shuffleReturn.current) {
        shuffleReturn.current = { detail, series, sources, state, detailStream, decidedSources, sourceError, stateError };
      }
      shuffleRunRef.current = run;
      setShuffleRun(run);
      handoffStreams.current = { itemId: full.id, streams };
      detailStateRead.current = { libraryId: library.id, itemId: full.id, read: Promise.resolve(remoteState) };
      needsDetailMeta.current = false;
      needsSeriesMeta.current = false;
      setDetail(full);
      setSeries(parent);
      setEpisodeSeason(null);
      setSources(streams);
      setSourceError("");
      setState(remoteState);
      setStateError("");
      rememberState(library.id, full.id, remoteState);
      setDetailStream(null);
      setAlternativeProgress(null);
      setChooserOpen(false);
      setPlayerSourcesOpen(false);
      const poster = full.poster ?? parent?.poster;
      return playDetailStream(stream, true, undefined, {
        shuffle: true,
        context: {
          detail: full,
          series: parent,
          favorite: remoteState.favorite,
          identity,
          scope,
          ...(poster ? { poster } : {}),
        },
      });
    } catch (error) {
      if (!aborted(error)) onError(error);
      return false;
    } finally {
      if (shuffleAbort.current === controller) shuffleAbort.current = null;
    }
  };

  const startRandom = async () => {
    const library = selectedRef.current;
    // A second press would cancel the first one's title and be cancelled by it in turn.
    if (!library) return;
    const place = `${library.id}/${parentId ?? ""}`;
    if (startingRandom.current?.place === place) return;
    const mine = startingRandom.current = { place };
    endShuffle();
    try {
      const answer = await api.startShuffle({ remote: { libraryId: library.id, ...(parentId === undefined ? {} : { parentId }) } });
      if (startingRandom.current !== mine) { void api.deleteShuffle(answer.id).catch(() => undefined); return; }
      const run: RemoteShuffleRun = {
        id: answer.id,
        libraryId: library.id,
        itemId: answer.item.remote?.itemId ?? "",
        ...(answer.upcoming ? { upcoming: answer.upcoming } : {}),
        hasPrevious: false,
      };
      const played = await playShuffleItem(library, answer.item, run);
      if (!played && startingRandom.current === mine) endShuffle();
    } catch (error) {
      if (startingRandom.current !== mine) return;
      if (error instanceof ApiError && error.status === 404) onNotify?.(t("library.playRandomEmpty"));
      else onError(error);
    } finally { if (startingRandom.current === mine) startingRandom.current = null; }
  };

  const nextRandom = async (): Promise<boolean> => {
    const current = shuffleRunRef.current;
    const library = selectedRef.current;
    if (!current || !library || nextBusy) return false;
    setNextBusy(true);
    try {
      const answer = await api.nextShuffle(current.id);
      if (!answer.item) {
        const exhausted = { ...current, upcoming: undefined };
        shuffleRunRef.current = exhausted;
        setShuffleRun(exhausted);
        return false;
      }
      return await playShuffleItem(library, answer.item, {
        ...current,
        itemId: answer.item.remote?.itemId ?? "",
        ...(answer.upcoming ? { upcoming: answer.upcoming } : { upcoming: undefined }),
        hasPrevious: answer.hasPrevious,
        ...(playingRef.current ? { previousTitle: playingRef.current.title } : {}),
      });
    } catch (error) {
      onError(error);
      return false;
    } finally {
      setNextBusy(false);
    }
  };

  const previousRandom = async (): Promise<boolean> => {
    const current = shuffleRunRef.current;
    const library = selectedRef.current;
    if (!current || !library || nextBusy) return false;
    setNextBusy(true);
    try {
      const answer = await api.previousShuffle(current.id);
      if (!answer.item) {
        const first = { ...current, hasPrevious: false };
        shuffleRunRef.current = first;
        setShuffleRun(first);
        return false;
      }
      return await playShuffleItem(library, answer.item, {
        ...current,
        itemId: answer.item.remote?.itemId ?? "",
        ...(answer.upcoming ? { upcoming: answer.upcoming } : { upcoming: undefined }),
        hasPrevious: answer.hasPrevious,
      });
    } catch (error) {
      onError(error);
      return false;
    } finally {
      setNextBusy(false);
    }
  };

  /** A switch starts the chosen row through the very path the detail's Play uses, at the position
   *  the row on screen was left at. The player stays mounted, so its track choices stand. */
  const switchDetailSource = (stream: Stream, positionSeconds: number | undefined) => {
    const current = playingRef.current;
    const run = shuffleRunRef.current;
    const keepShuffle = Boolean(current && run && current.libraryId === run.libraryId && current.item.id === run.itemId);
    const context = keepShuffle && current ? {
      detail: current.item,
      series,
      favorite: current.favorite,
      identity: supplementaryIdentity(current.item, series),
      scope: current.scope,
      ...(current.poster ? { poster: current.poster } : {}),
    } : undefined;
    if (!playDetailStream(stream, false, positionSeconds, keepShuffle ? { shuffle: true, ...(context ? { context } : {}) } : {})) {
      throw new Error(t("player.noOtherSource"));
    }
  };

  /** The exact subject and labels one addon row is saved under: the media identity keeps the
   *  parent series' catalogue id with no episode suffix, while the label stays episode-specific
   *  and the storage preview resolves the media subject's own title. */
  const addonSaveState = (stream: Stream, item: RemoteItem, title: string, media: Record<string, unknown>): AddonSaveRequest => {
    const kind = item.type === "movie" ? "movie" : "series";
    // The exact source decides the destination: another library's copy brings its own projection,
    // an addon answer the rule of its own addon.
    const destination = alternativeSaveRequest(title, stream, media, kind);
    return {
      stream, media, title, previewTitle: typeof media.title === "string" ? media.title : title, kind,
      ...(item.type === "episode" && item.season != null ? { season: item.season } : {}),
      ...(destination.rule ? { rule: destination.rule } : {}),
      ...(destination.ruleUnavailable ? { ruleUnavailable: true } : {}),
    };
  };

  /** Opens the destination dialog for the exact addon row that was clicked; a row the existing
   *  capability checks would refuse is never offered a queue. */
  /** Saves one row: the server resolves the destination the row's own source projected, and the
   *  viewer may ask to name one instead -- which is the whole job of the arrow half of the button.
   *  A copy whose library projected nothing asks for a destination rather than queueing a copy the
   *  server would refuse. */
  const openAddonSave = (request: AddonSaveRequest, choose = false) => {
    if (!canQueue(request.stream, realDebridConfigured)) return;
    if (choose || (isRemoteStream(request.stream) && sourceTargetRule(request.stream) === undefined)) {
      setAddonSave(request);
      return;
    }
    void api.download(request.title, request.stream, request.media)
      .then(() => onDownloadQueued?.())
      .catch(onError);
  };

  /**
   * Saves one row of this detail exactly as the row itself is: a version of the library the detail
   * was opened on keeps the native dialog and the versions already read for it, a copy that belongs
   * elsewhere is queued as the copy it is with the destination its own source projected, an addon
   * answer takes its addon's rule, and the viewer's own file is never offered. The detail's Save
   * action and the player of an already started row both come through here, so neither can drift.
   */
  const saveDetailStream = (stream: Stream, item: RemoteItem, title: string, media?: Record<string, unknown>, choose = false) => {
    const library = selectedRef.current;
    // A version of this library's own is the one row the arrow keeps a dialog of its own for: it
    // lists the versions already read for the item, and the button queues the row as it stands.
    if (choose && isRemoteStream(stream) && library && stream.remoteItem?.libraryId === library.id) {
      setSaveRequest({ library: saveLibrary(library), item, series, knownSources: sources, initialSource: stream, artwork: addonArtwork() });
      return;
    }
    openAddonSave(addonSaveState(stream, item, title, media ?? addonMediaSubject(item, series, addonArtwork())), choose);
  };
  const submitAddonSave = async (request: AddonSaveRequest, target?: SaveTarget) => {
    await api.download(request.title, request.stream, request.media, target);
    onDownloadQueued?.();
    return true;
  };
  const keepRemote = async (items: readonly RemoteItem[]) => {
    const library = selectedRef.current;
    if (!library || !items.length) return false;
    setKeeping(true);
    try {
      const { requests, unnumbered } = await remoteKeepRequests(library.id, items, series);
      if (requests.length) keepInPocket(requests);
      onNotify?.([
        requests.length ? t("save.startedCount", { count: requests.length }) : t("seriesBulk.nothing"),
        unnumbered ? t("seriesBulk.unnumbered", { count: unnumbered }) : "",
      ].filter(Boolean).join(" "));
      return true;
    } catch (error) { onError(error); return false; }
    finally { setKeeping(false); }
  };
  /** Reading a long show takes a while. What was picked meanwhile was not sent, so it stays picked. */
  const keepPicked = async (sent: ReadonlyMap<string, RemoteItem>) => {
    if (!await keepRemote([...sent.values()])) return;
    setPicks((current) => {
      const left = new Map([...current ?? []].filter(([id, item]) => sent.get(id) !== item));
      return left.size ? left : null;
    });
  };
  const saveAddonToDevice = async (request: { stream: Stream; media: Record<string, unknown>; title: string; item?: RemoteItem }) => {
    const library = selectedRef.current;
    try {
      const filename = await saveToDevice({
        title: request.title, stream: request.stream, media: request.media,
        ...(library && request.item ? { remote: remoteIdentity(library.id, request.item, request.item.type === "episode" ? series : null) } : {}),
      });
      onNotify?.(savedText(filename, true));
      return true;
    } catch (error) { onError(error); return false; }
  };
  /** A file of the viewer's own library reaches the device from its own path, exactly as the
   *  library listing offers it: the server resolves the file again rather than trusting the row. */
  const saveLibraryFileToDevice = async (path: string) => {
    try {
      const filename = await saveToDevice({ path });
      onNotify?.(savedText(filename, true));
      return true;
    } catch (error) { onError(error); return false; }
  };
  const pocketTargetFor = (stream: Stream, item: RemoteItem, parent: RemoteItem | null): PocketTarget | undefined =>
    stream.localPath ? { path: stream.localPath } : pocketTargetOf(item, parent);
  const pocketTargetOf = (item: RemoteItem, parent: RemoteItem | null) => {
    const ref = listTitleIdentity(item, parent);
    const library = selectedRef.current?.id;
    if (!ref && !library) return undefined;
    return {
      type: ref?.type ?? (item.type === "movie" ? "movie" : "series"),
      ...(ref ? { id: ref.id } : {}),
      ...(library ? { remote: `${library}/${item.id}` } : {}),
      ...(item.type === "episode" && item.season != null ? { season: item.season } : {}),
      ...(item.type === "episode" && item.episode != null ? { episode: item.episode } : {}),
    };
  };

  /** Clears the selected row's own stores and nothing else: the title's key every version of a
   *  named title shares, the viewer's own file under its path, and the version's own remote state.
   *  The item on screen keeps its favorite and its watched flag, and a scope that moved on keeps its
   *  state. */
  const clearAlternativeProgress = async (stream: Stream): Promise<boolean> => {
    const owner = sourceProgressOwner(stream, addonIdentity);
    if (!owner || (owner.kind === "remote" && owner.item.libraryId === selected?.id && owner.item.itemId === detail?.id)) return false;
    const scope = titleScope;
    try {
      if (owner.kind === "file") await api.forgetProgress(owner.progressKey);
      else {
        if (owner.kind === "catalogue") await api.forgetProgress(owner.progressKey);
        // The version's own row goes with the title's: a position kept there before the title held
        // it is what the read falls back to, and it would hand the dropped position straight back.
        const remote = owner.kind === "remote" ? owner.item : owner.remote;
        if (remote) await api.saveRemoteState(remote.libraryId, remote.itemId, { position: 0, duration: 0, mediaSourceId: remote.mediaSourceId, final: true });
      }
      if (titleScopeRef.current !== scope) return false;
      setAlternativeProgress((current) => current && current.sourceKey === sourceIdentity(stream) ? null : current);
      return true;
    } catch (error) { onError(error); return false; }
  };
  /** After playback the panel shows what was really written, and only for the row still on screen
   *  in the scope the playback belonged to. A remote answer stands in only when it reports the very
   *  version that was played. */
  const refreshPlayedProgress = async (current: Playing) => {
    const owner = current.owner;
    const scope = current.scope;
    // Playing a title changes what its status says and what was seen, whichever of its versions was played.
    reloadTitleStatus();
    reloadWatchedTitle();
    try {
      if (owner.kind === "remote" && owner.item.libraryId === selectedRef.current?.id && owner.item.itemId === detailRef.current?.id) {
        // The read itself is scoped to the item on screen: it is refused there when the reader
        // has moved on, so a completed hand-off still reports what it wrote.
        await refreshState();
        return;
      }
      const entry = owner.kind === "remote"
        ? await api.remoteState(owner.item.libraryId, owner.item.itemId)
          .then((value) => value && value.mediaSourceId === owner.item.mediaSourceId ? value : null)
        : await api.progressOf(owner.progressKey);
      if (titleScopeRef.current !== scope) return;
      if (owner.kind === "catalogue") void refreshState();
      const shown = detailStreamRef.current;
      if (!shown || sourceIdentity(shown) !== sourceIdentity(current.stream)) return;
      setAlternativeProgress(entry && entry.position > 0
        ? { sourceKey: sourceIdentity(current.stream), position: entry.position, duration: entry.duration } : null);
      onPersonalChange?.();
    } catch { /* the panel keeps the position it had */ }
  };

  /** A row's catalogue title, the way the detail names it: an episode stands for its show. */
  const rowListRef = (item: RemoteItem) => {
    const ref = listTitleIdentity(item, item.type === "episode" ? series : null);
    return ref && (ref.type === "movie" || ref.type === "series") ? { type: ref.type, id: ref.id } as const : null;
  };
  const rowListEntry = (item: RemoteItem, libraryId: string): AddToListTitle | null => {
    const ref = rowListRef(item);
    if (!ref) return null;
    const shown = item.type === "episode" && series ? series : item;
    return {
      ...ref,
      name: shown.name,
      ...(shown.year != null ? { year: String(shown.year) } : {}),
      ...(shown.poster ? { poster: shown.poster } : {}),
      origin: { kind: "remote", libraryId },
    };
  };
  const renderTile = (item: RemoteItem, onOpen: (item: RemoteItem) => void, preview: PreviewInput): ReactNode => {
    const key = `${preview.parentId ?? "root"}:${item.id}`;
    if (item.type === "folder" || item.type === "season") {
      // A season never previews: its children are episodes, whose collage says nothing about it.
      return <LibraryItem key={item.id} folder dataRemoteId={item.id} artRef={artRef(key)} onOpen={() => onOpen(item)}
        art={<RemoteFolderArt {...previewKey} parentId={item.id} enabled={preview.enabled && item.type !== "season"} target={artRef(key)} shape={libraryTileShape} poster={item.poster} wide={item.wide}/>}
        title={item.name} meta={itemMetaLine(item)} description={item.overview}
        action={<><FolderOpen/> {t("library.openFolder")} <ChevronRight/></>}/>;
    }
    const playable = item.type === "movie" || item.type === "episode";
    const stored = itemStates[stateKey(selected?.id ?? "", item.id)];
    const locked = menuLoading || menuBusy || Boolean(menuError);
    // A show the server could not identify has no picture of its own; it borrows the folder fan,
    // which the server draws from its episodes when its seasons have none either.
    const unpictured = item.type === "series" && !item.poster && !item.wide;
    const pickable = picks !== null;
    return <LibraryItem key={item.id} dataRemoteId={item.id} artRef={artRef(key)} selected={pickable && picks.has(item.id)} onOpen={() => pickable ? togglePick(item) : onOpen(item)}
      art={<>
        {unpictured
          ? <RemoteFolderArt {...previewKey} parentId={item.id} enabled={preview.enabled} target={artRef(key)} shape={libraryTileShape}/>
          : <RemoteTileArt shape={libraryTileShape} poster={item.poster} wide={item.wide} fallback={<Film/>}/>}
        {stored?.favorite && <i className="fav-mark"><Star/></i>}
        {stored?.watched && <i className="browse-badge">{t("mediaServer.watched")}</i>}
        <HereMark {...pocketTargetOf(item, series)}/>
      </>}
      title={item.type === "episode" ? `${t("mediaServer.episodeLabel", { season: item.season ?? 0, episode: item.episode ?? 0 })} · ${item.name}` : item.name}
      meta={itemMetaLine(item)} description={item.overview}
      action={playable ? <><Play/> {t("player.play")}</> : <><FolderOpen/> {t("library.openFolder")} <ChevronRight/></>}>
      {pickable && <button className="browse-select" aria-label={t("library.selectItem", { name: item.name })} aria-pressed={picks.has(item.id)}
        onClick={(event) => { event.stopPropagation(); togglePick(item); }}>{picks.has(item.id) && <Check/>}</button>}
      {!pickable && <LibraryItemMenu name={item.name} open={menuFor === item.id} onToggle={() => toggleItemMenu(item)}>
        {menuLoading && <span className="identify-hint" role="status">{t("common.loading")}</span>}
        {menuError && <span className="identify-hint" role="alert">{menuError}</span>}
        <button disabled={locked || !menuState} aria-pressed={menuState?.favorite ?? false} onClick={() => void writeMenuState({ favorite: !(menuState?.favorite ?? false) })}>
          <Star/> {t(menuState?.favorite ? "favorite.remove" : "favorite.add")}
        </button>
        {playable && <button disabled={locked || !menuState} aria-pressed={menuState?.watched ?? false} onClick={() => void writeMenuState({ watched: !(menuState?.watched ?? false) })}>
          <Check/> {t(menuState?.watched ? "mediaServer.markUnwatched" : "mediaServer.markWatched")}
        </button>}
        {/* Only a playable original can be copied; a folder, a series or a season never is. The
            versions are read once when this is pressed, never while the tile merely draws. */}
        {!child && selected && rowListRef(item) && <button onClick={() => { closeMenu(); setRowListTitle(rowListEntry(item, selected.id)); }}><ListPlus/> {t("detail.action.list")}</button>}
        {pocketDevice && selected && playable && (() => {
          const wanted = pocketTargetOf(item, series);
          const action = wanted ? pocketSaveAction(kept, wanted) : { kind: "save" as const };
          return <button disabled={action.kind === "saving"} onClick={() => {
            closeMenu();
            void runPocketAction(kept, wanted ?? [], () => keepRemote([item]), { text: t("downloads.pocket.removeConfirm", { title: item.name }) });
          }}>{action.kind === "remove" ? <Trash2/> : <Download/>} {pocketLabel(action, "library.downloadToDevice")}</button>;
        })()}
        {item.type === "series" && !child && selected && onSeriesBulk && <button onClick={() => {
          closeMenu();
          onSeriesBulk({ scope: "series", title: item.name, libraryId: selected.id, libraryName: selected.name, provider: selected.provider, seriesItemId: item.id, series: item });
        }}><Download/> {t("episodes.downloadShow")}</button>}
        {!child && playable && <button onClick={() => { closeMenu(); if (selectedRef.current) setSaveRequest({ library: saveLibrary(selectedRef.current), item, knownSources: null }); }}><HardDrive/> {t("save.toLibrary")}</button>}
        <button onClick={() => { closeMenu(); onOpen(item); }}>{item.type === "series" ? <><FolderOpen/> {t("library.openFolder")}</> : <><CirclePlay/> {t("mediaServer.versions")}</>}</button>
        {selected && allowed[stateKey(selected.id, item.id)]?.identify && <button
          onClick={() => { closeMenu(); setIdentifying({ libraryId: selected.id, item }); }}><Sparkles/> {t("library.identify")}</button>}
        {selected && allowed[stateKey(selected.id, item.id)]?.refresh && <button
          onClick={() => { closeMenu(); refreshData(selected.id, item.id); }}><RefreshCw/> {t("remoteRefresh.action")}</button>}
        {selected && allowed[stateKey(selected.id, item.id)]?.move && <>
          <button onClick={() => { closeMenu(); startMove("rename", item); }}><Pencil/> {t("library.rename")}</button>
          <button onClick={() => { closeMenu(); startMove("move", item); }}><FolderInput/> {t("library.move")}</button>
        </>}
        {selected && allowed[stateKey(selected.id, item.id)]?.delete && <button className="danger"
          onClick={() => { closeMenu(); setDeleting({ libraryId: selected.id, targets: [{ id: item.id, label: item.name }] }); }}><Trash2/> {t("common.delete")}</button>}
      </LibraryItemMenu>}
    </LibraryItem>;
  };

  const onBrowseScroll = (event: Parameters<typeof fold.compactOnScroll>[0]) => {
    fold.compactOnScroll(event, compact, onCompactChange);
    const element = event.currentTarget;
    if (element.scrollHeight - element.scrollTop - element.clientHeight <= Math.min(400, element.clientHeight || toCssPx(window.innerHeight) || 800)) autoLoadRef.current();
  };

  const rootsVisible = !selected && !hideRoots && Boolean(libraries?.length || holding);
  const placeholdersVisible = holding;
  const librariesAlert = librariesError ? <div className="remote-error" role="alert">
    <span>{t("mediaServer.loadFailed")} {librariesError}</span>
    <button type="button" onClick={() => void loadLibraries()}>{t("mediaServer.retry")}</button>
  </div> : null;

  return <>
    {rootsVisible && (placeholdersVisible
      ? <RemoteRootsPlaceholder count={placeholders}/>
      : libraries && <section className="panel browse-panel remote-libraries" ref={rootRef} aria-label={t("mediaServer.remoteTitle")}>
      {/* The remote roots are the same panel the local listing is, so the two blocks share their
          heading, borders and grid padding; only the label says which is which. */}
      <div className="browse-head">
        <div className="browse-bar">
          <nav className="crumbs" aria-label={t("library.breadcrumbs")}>
            <button type="button" disabled><HardDrive/> {t("mediaServer.remoteTitle")}</button>
          </nav>
        </div>
      </div>
      {librariesAlert}
      <div className="browse-scroll">
        <div className="browse-grid">
          {libraries.map((library) => {
          const key = `root:${library.id}`;
          return <LibraryTile key={library.id} path={library.id}
            name={library.name}
            meta={[mediaServerLabel(library.provider), t(libraryTypeKey(library.type)), t("mediaServer.readOnly")].join(" · ")}
            fallback={<HardDrive/>}
            enabled={library.enabled}
            action={library.enabled ? <><FolderOpen/> {t("library.openFolder")} <ChevronRight/></> : t("library.disabled")}
            containerRef={artRef(key)}
            art={<RemoteLibraryArt libraryId={library.id} enabled={library.mosaic !== false} generation={0} target={artRef(key)} poster={library.poster}/>}
            onOpen={() => openLibrary(library)}
          />;
          })}
        </div>
      </div>
    </section>)}
    {!rootsVisible && librariesAlert}
    {targetError && <div className="remote-error" role="alert">
      <span>{targetError}</span>
      <button type="button" onClick={() => setTargetAttempt((value) => value + 1)}>{t("mediaServer.retry")}</button>
    </div>}
    {selected && <div className="panel browse-panel remote-browse-panel" onClick={() => menuFor && closeMenu()}
      onKeyDown={(event) => { if (event.key === "Escape" && menuFor) { const id = menuFor; closeMenu(); focusMenuTrigger(id); } }}>
      <div className="browse-head">
        <div className="browse-bar">
          <nav className="crumbs" ref={crumbsRef} aria-label={t("library.breadcrumbs")}>
            <button data-back={levelsHere || undefined} className="library-back" aria-label={detail || stack.length ? t("mediaServer.back") : t("mediaServer.backToLibraries")}
              title={detail || stack.length ? t("mediaServer.back") : t("mediaServer.backToLibraries")} onClick={stepBack}><ChevronLeft/></button>
            {/* The same first step the library's own listing keeps: whichever library is open, the
                way back to the section is named the same way, and only that step wears the icon. It
                closes the remote library the way Back from its listing does, so no detail stays behind. */}
            <button onClick={closeLibrary}><HardDrive/> {t("nav.library")}</button>
            <span><ChevronRight/></span>
            <button onClick={goLibraryRoot} disabled={!detail && !stack.length}>{selected.name}</button>
            {stack.map((folder, index) => <span key={folder.id}>
              <ChevronRight/>
              <button disabled={index === stack.length - 1 && !detail} onClick={() => goToFolder(index)}>{folder.name}</button>
            </span>)}
            {detail && !(detail.type === "episode" && series && stack.some((folder) => folder.id === series.id)) && <span>
              <ChevronRight/>
              <button aria-current="page" disabled>{detailCrumb(detail)}</button>
            </span>}
          </nav>
          <div className="browse-tools">
            <div className={`fold browse-fold${compact ? " closed" : ""}`}><div className="browse-fold-inner">
              {!detail && <div className="search-input"><Search/><input autoCorrect="off" value={searchInput} aria-label={t("library.filter")} placeholder={t("library.filterPlaceholder")} onChange={(event) => setSearchInput(event.target.value)}/></div>}
              {!detail && <select aria-label={t("common.sorting")} value={sort} onChange={(event) => changeSort(event.target.value as RemoteItemSort)}>
                {memberMediaServerSorts(selected.provider).map((value) => <option key={value} value={value}>{t(SORT_LABEL[value])}</option>)}
              </select>}
              {!detail && <button title={t(desc ? "common.descending" : "common.ascending")} aria-label={t(desc ? "common.descending" : "common.ascending")} aria-pressed={desc}
                onClick={() => { const next = !desc; setDesc(next); persistPrefs({ order: next ? "desc" : "asc" }); }}>{desc ? <ArrowDown/> : <ArrowUp/>}</button>}
              {!detail && <button title={t("library.playRandom")} aria-label={t("library.playRandom")} onClick={() => void startRandom()}><Shuffle/></button>}
              {!detail && <button title={t(view === "grid" ? "library.viewRows" : "library.viewTiles")} aria-label={t(view === "grid" ? "library.viewRows" : "library.viewTiles")} aria-pressed={view === "list"}
                onClick={changeView}>{view === "grid" ? <List/> : <LayoutGrid/>}</button>}
              {!detail && pocketDevice && <button className={picks ? "active-filter" : ""} title={t("library.selectMode")} aria-label={t("library.selectMode")} aria-pressed={picks !== null}
                onClick={() => { closeMenu(); setPicks(picks ? null : new Map()); }}><Check/></button>}
            </div></div>
            <div className="browse-keep">
              {!child && !detail && view === "grid" && <button className="shape-toggle" title={t(libraryTileShape === "wide" ? "library.shapePoster" : "library.shapeWide")} aria-pressed={libraryTileShape === "wide"} onClick={onToggleLibraryShape}>{libraryTileShape === "wide" ? <RectangleVertical/> : <RectangleHorizontal/>}</button>}
              <button className="header-expand" title={t("library.showTools")} aria-label={t("library.showTools")} aria-expanded={!compact} onClick={() => { fold.hold(); onCompactChange(false); }}><SlidersHorizontal/></button>
            </div>
          </div>
        </div>
        {picks && !detail && <div className="library-bulk-bar" role="toolbar" aria-label={t("library.bulkActions")}>
          <strong>{t("library.selectedCount", { count: picks.size })}</strong>
          <button disabled={!picks.size || keeping} aria-busy={keeping} onClick={() => void keepPicked(picks)}>
            <Download/> {t("library.downloadToDevice")}</button>
          <button onClick={() => setPicks(null)}><X/> {t("common.cancel")}</button>
        </div>}
      </div>
      <div className="browse-scroll" ref={scrollRef} onScroll={onBrowseScroll}>
        <ArtworkProximity scroller={scrollRef}>
        {!detail && <>
          {listing.error && <div className="remote-error" role="alert">
            <span>{listing.error}</span>
            <button type="button" onClick={retryListing}>{t("mediaServer.retry")}</button>
          </div>}
          {listing.loading && !listing.items.length ? <div className="loading" role="status">{t("common.loading")}</div>
            : listing.items.length > 0 ? <div className={view === "grid" ? "browse-grid" : "browse-rows"}>
              {listing.items.map((item) => renderTile(item, openItem, { enabled: mosaicOn(selected), parentId }))}
            </div>
            : !listing.error ? <p className="identify-hint">{query ? t("mediaServer.emptySearch") : t("mediaServer.emptyItems")}</p> : null}
          {listing.cursor && <div className="load-more" ref={loadMoreItemsRef}><button type="button" disabled={listing.loading} onClick={() => void loadMoreItems()}>{t("common.loadMore")}</button></div>}
          {listing.loading && listing.items.length > 0 && <div className="loading" role="status">{t("common.loadingMore")}</div>}
        </>}
        {detail && <div className="remote-detail">
          <LibraryTitleDetail
            identityKey={`${selected!.id}:${detail.id}`}
            backdropKey={`${selected!.id}:${heroItem?.id ?? detail.id}`}
            inspect={(stream, signal) => api.inspect(stream, signal)}
            title={heroItem!.name}
            {...(detail.type === "episode" ? { episodeCard: <EpisodeCard episode={{
              key: detail.id,
              ...(detail.season != null ? { season: detail.season } : {}),
              ...(detail.episode != null ? { episode: detail.episode } : {}),
              title: detail.name,
              ...(detail.durationTicks ? { runtimeMinutes: detail.durationTicks / 600_000_000 } : {}),
            }} {...(chosenEpisodeStill ? { still: chosenEpisodeStill } : {})}
              {...(chosenEpisodeOverview ? { overview: chosenEpisodeOverview } : {})}
              {...(chosenEpisodeRating ? { rating: new Intl.NumberFormat(localeTag(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(chosenEpisodeRating.rating) } : {})}
              {...(detailProgress && detailProgress.duration > 0 && detailProgress.position > 0 ? { remainingMinutes: (detailProgress.duration - detailProgress.position) / 60 } : {})}/> } : {})}
            {...(detail.addedAt && Number.isFinite(Date.parse(detail.addedAt)) ? { added: relativeAge(detail.addedAt, Date.now(), localeTag()) } : {})}
            {...(heroItem?.poster ? { poster: heroItem.poster } : {})}
            backdrops={detailBackdrops}
            gallery={seriesGallery}
            {...(onGallery ? { onGallery: (images) => onGallery(images, catalogue) } : {})}
            {...(heroItem && detailFacts(heroItem) ? { facts: detailFacts(heroItem) } : {})}
            originalLine={detailPieces.originalLine}
            age={detailPieces.ageBadge}
      ratings={<DetailRatings imdb={detailScores.imdb} tmdb={detailScores.tmdb} tmdbVotes={detailScores.tmdbVotes} rottenTomatoes={detailScores.rottenTomatoes} metacritic={detailScores.metacritic} letterboxd={detailScores.letterboxd} {...(detailScores.links ? { links: detailScores.links } : {})} sites={enrichment.links ?? []}/>}
            heroExtra={detailPieces.nextLine}
            {...(!child && titleExtras.extras?.people ? { people: titleExtras.extras.people } : {})}
            {...(!child ? { trailer: enrichment.trailer ?? trailerFromExtras(titleExtras.extras, uiLanguage), onTrailer } : {})}
            secureMode={secureMode}
            {...(!child ? { extras: <TitleExtrasRows extras={titleExtras.extras} loading={titleExtras.loading} filmSeries={filmSeries} secureMode={secureMode} onTrailer={onTrailer} remoteFirst {...(catalogue ? { currentTitle: { type: catalogue.type, id: catalogue.id } } : {})} {...(heroItem?.name ? { titleName: heroItem.name } : {})}/> } : {})}
            copyPending={copyPending}
            trailerPending={copyPending}
            {...(detailDescription ? { description: detailDescription } : {})}
            {...(heroItem ? { chips: detailChips(heroItem) } : {})}
            actions={detailActions}
            watched={state?.watched ?? false}
            watchedDisabled={!state}
            onToggleWatched={() => void toggleWatched()}
            sources={detail.type === "series" ? [] : sources}
            defaultSources={sources}
            ownFallback
            episodes={episodePicker}
            placeholder={detail.type === "series" ? <></> : undefined}
            sourceProfiles={sourceProfiles}
            {...(defaultSort ? { defaultSort } : {})}
            {...(homeSort ? { homeSort } : {})}
            {...(!child && addonIdentity ? {
              sourceGroups: { groups: extra.groups, retry: extra.retry, renew: extra.renew, refind: extra.refind },
              onOpenSources: () => setChooserOpen(true),
              nativeSourceLabel: ownLabel,
              preferredLanguage: audioLanguage,
            } : {})}
            {...(sourceError ? { sourceError } : {})}
            onRetry={retryDetail}
            {...(resumeStableKey ? { resumeStableKey } : {})}
            {...(detailProgress ? { progress: detailProgress } : {})}
            onSourceChange={(stream) => {
              setDetailStream(stream);
              const current = sourcesRef.current;
              if (current) setDecidedSources(current);
            }}
            // Only the item's own version drops the media-server item's own state; every other row
            // -- and every version of a title the catalogue can name -- clears what the row itself
            // stands for.
            onClearProgress={async (stream) => {
              const owner = sourceProgressOwner(stream, addonIdentity);
              try {
                return await (owner?.kind === "remote" && owner.item.libraryId === selected!.id && owner.item.itemId === detail?.id
                  ? toggleState({ position: 0, duration: 0, final: true })
                  : clearAlternativeProgress(stream));
              } finally {
                // A show keeps its status while the viewer moves on to another episode, so a
                // position dropped behind their back changes it just the same.
                reloadTitleStatus();
              }
            }}
            onPlay={playDetailStream}
            tvRequest={(stream) => tvRequest(stream, stream.remoteItem?.libraryId === selected!.id ? null : namedTitle(addonIdentity))}
            // Every row is saved as the row it is: the native dialog for this library's own
            // version, the copy's own projected destination for another library's, the addon's
            // rule for an answer, and nothing at all for a file that is already here.
            {...(!child ? { onSaveToLibrary: (stream: Stream) => saveDetailStream(stream, detail, detailTitle(detail)) } : {})}
            // The arrow opens the shared rules when the item has an exact catalogue identity;
            // otherwise it keeps the destination dialog this row already used.
            {...(!child ? { onSaveElsewhere: (stream: Stream) => {
              const target = catalogueDownloadDetail(detail, detailTitle(detail));
              if (target && onCatalogueDownload) onCatalogueDownload(stream, target);
              else saveDetailStream(stream, detail, detailTitle(detail), undefined, true);
            } } : {})}
            // Only a source the server proved may be copied is offered the action, so a click
            // always reaches a real decision instead of a button that does nothing.
            saveSupported={(stream) => canQueue(stream, realDebridConfigured)}
            // The device at the keyboard: the server fetches the row it plays through its own
            // proxy, so a copy of this library reaches the device the way an addon answer does.
            {...(!child ? { onDownloadToDevice: (stream: Stream) => void (isLocalStream(stream) && stream.localPath
              ? saveLibraryFileToDevice(stream.localPath)
              : saveAddonToDevice({ stream, media: addonMediaSubject(detail, series, addonArtwork()), title: detailTitle(detail), item: detail })) } : {})}
            pocketTarget={(stream) => pocketTargetFor(stream, detail, series)}
            sourceBadge={() => mediaServerLabel(selected!.provider)}
            {...(titleChange("identify").offered ? {
              identify: {
                label: t("remoteMatch.title"), disabled: !titleChange("identify").ready,
                run: () => { if (wholeTitle) setIdentifying({ libraryId: selected!.id, item: wholeTitle }); },
              },
            } : {})}
            {...(titleChange("refresh").offered ? {
              onRefreshData: () => { if (wholeTitle) refreshData(selected!.id, wholeTitle.id); },
              refreshDataDisabled: !titleChange("refresh").ready,
            } : {})}
            {...(titleChange("move", movable).offered ? {
              onRename: () => { if (movable) startMove("rename", movable); },
              onMove: () => { if (movable) startMove("move", movable); },
              moveDisabled: !titleChange("move", movable).ready,
            } : {})}
            {...(selected!.capabilities.delete ? {
              remove: {
                label: t("remoteDelete.title"), disabled: !deleteTargets().length,
                run: () => setDeleting({ libraryId: selected!.id, targets: deleteTargets() }),
              },
            } : {})}
          />
          {stateError && <div className="remote-error" role="alert">
            <span>{stateError}</span>
            <button type="button" onClick={retryDetail}>{t("mediaServer.retry")}</button>
          </div>}
        </div>}
        </ArtworkProximity>
      </div>
    </div>}
    {playing && (() => {
      // A row that is not one of this item's own versions -- the viewer's own file, another
      // library's copy, an addon answer -- plays on its own terms: no native favorite, no
      // next/previous hand-off, and its own progress store. A version of this detail's own
      // library keeps every one of them.
      const addon = playing.addon;
      const away = Boolean(addon || playing.foreign);
      return <Player
        open
        title={playing.title}
        stream={playing.stream}
        subtitles={addon?.subtitles ?? playing.subtitles ?? []}
        subtitleLanguage={subtitleLanguage}
        secondSubtitleLanguage={secondSubtitleLanguage}
        subtitleMenuPreferredOnly={subtitleMenuPreferredOnly}
        audioLanguage={audioLanguage}
        previousTitle={shuffleActive ? (shuffleRun?.hasPrevious ? shuffleRun.previousTitle : undefined) : away ? undefined : playPrevious ? episodeTitle(playPrevious) : undefined}
        onPrevious={shuffleActive ? (shuffleRun?.hasPrevious ? previousRandom : undefined) : away ? undefined : playPrevious ? () => changeEpisode(playPrevious) : undefined}
        nextTitle={shuffleActive ? shuffleRun?.upcoming?.title : away ? undefined : playNext ? episodeTitle(playNext) : undefined}
        onNext={shuffleActive ? (shuffleRun?.upcoming ? nextRandom : undefined) : away ? undefined : playNext ? () => changeEpisode(playNext) : undefined}
        autoNext={shuffleActive || false}
        shuffle={shuffleActive}
        nextBusy={nextBusy}
        favorite={away ? undefined : playing.favorite}
        fromBeginning={playing.fromBeginning}
        pocketTarget={pocketTargetFor(playing.stream, playing.item, series)}
        onToggleFavorite={away ? undefined : () => void togglePlayingFavorite()}
        progressKey={playing.owner.kind === "remote" ? undefined : playing.owner.progressKey}
        tvTitle={playing.stream.remoteItem ? null : namedTitle(addon?.identity)}
        progressPoster={addon?.poster ?? playing.poster ?? playing.item.poster}
        // The row that is playing is the row that is saved, whichever way it was started: an addon
        // answer through its own captured subject, a copy of another media server through the
        // destination that copy projects, a version of this detail's own library through the
        // native dialog. The viewer's own file is already here and is never queued as a copy.
        onDownload={async () => {
          if (addon) openAddonSave(addonSaveState(playing.stream, playing.item, playing.title, addon.media));
          else saveDetailStream(playing.stream, playing.item, playing.title);
          return false;
        }}
        onDeviceDownload={addon
          ? () => saveAddonToDevice({ stream: playing.stream, media: addon.media, title: playing.title, item: playing.item })
          : async () => {
            // A file of the viewer's own library is pulled down from the path it already has;
            // every other row the server offered for the device travels through its proxy.
            const path = playing.owner.kind === "file" ? playing.stream.localPath : undefined;
            return path
              ? saveLibraryFileToDevice(path)
              : saveAddonToDevice({ stream: playing.stream, media: addonMediaSubject(playing.item, series, addonArtwork()), title: playing.title, item: playing.item });
          }}
        // The final write names its own version: another source's completion never redraws this
        // panel, and the refresh waits for the write itself rather than for a guessed delay.
        onProgressSaved={(key) => {
          if (key === playing.owner.key && !playingRef.current) void refreshPlayedProgress(playing);
        }}
        // Every media-server play offers the Sources control, as every other play does: this
        // item's own versions lead, and the title's other groups follow once the panel asks for
        // them. Nothing is read before that: the panel is the hook's own `open`.
        sources={{
          lead: sources ?? [], leadLabel: ownLabel, groups: child ? [] : extra.groups,
          ...(!child ? { panel: { groups: extra.groups, retry: extra.retry, renew: extra.renew, refind: extra.refind } } : {}),
          onOpen: () => setPlayerSourcesOpen(true),
          onSwitch: switchDetailSource,
        }}
        sourceProfiles={sourceProfiles}
        {...(defaultSort ? { defaultSort } : {})}
        {...(homeSort ? { homeSort } : {})}
        {...(playing.at !== undefined ? { startAtSeconds: playing.at } : {})}
        onClose={() => {
          endShuffle(); cancelHandoff(); addonSubtitleAbort.current?.abort(); setPlayerSourcesOpen(false); setPlaying(null);
        }}/>;
    })()}
    {addonSave && <SaveTargetDialog
      label={addonSave.title} kind={addonSave.kind} title={addonSave.previewTitle}
      {...(addonSave.season != null ? { season: addonSave.season } : {})}
      libraries={downloadLibraries}
      rule={addonSave.rule ?? addons.find((addon) => addon.key === addonSave.stream.addonKey)?.downloadSettings}
      ruleUnavailable={addonSave.ruleUnavailable ?? false}
      onClose={() => setAddonSave(null)}
      onSubmit={(target) => submitAddonSave(addonSave, target)}/>}
    {addToListOpen && listTitle && <AddToListDialog title={listTitle} onClose={() => setAddToListOpen(false)}/>}
    {identifying && <RemoteIdentifyDialog libraryId={identifying.libraryId} item={identifying.item} onClose={() => setIdentifying(null)} onDone={(result) => afterIdentify(identifying.item, result)}/>}
    {deleting && <RemoteDeleteDialog libraryId={deleting.libraryId} targets={deleting.targets} onClose={() => setDeleting(null)} onDeleted={afterDelete}/>}
    {moving && <RemoteMoveDialog key={`${moving.kind}:${moving.itemId}`} {...moving} libraries={downloadLibraries} mayWrite={mayManageFiles} onClose={() => setMoving(null)} onQueued={afterMoveQueued}/>}
    {rowListTitle && <AddToListDialog title={rowListTitle} onClose={() => setRowListTitle(null)}/>}
    {saveRequest && <NativeLibrarySaveDialog
      key={`${saveRequest.item.id}:${saveRequest.knownSources ? "known" : "lazy"}`}
      library={saveRequest.library}
      item={saveRequest.item}
      series={saveRequest.series ?? null}
      knownSources={saveRequest.knownSources}
      initialSource={saveRequest.initialSource}
      libraries={downloadLibraries}
      {...(saveRequest.artwork ? { artwork: saveRequest.artwork } : {})}
      onClose={() => setSaveRequest(null)}
      onQueued={() => onDownloadQueued?.()}/>}
  </>;
}

interface PreviewInput { enabled: boolean; parentId?: string }

import { serverText, t } from "./i18n";
import type { MediaServerKindCapabilities } from "./media-server-kinds";
import { noteServerVersion } from "./app-update";
import { childRefuses, childSession } from "./child-policy";
import type { SaveTarget } from "./save-target";
import type { TripOffer } from "./trip";
import type { StatsActivityPage, ActiveStream, ActivityItem, CalendarItem, UndatedCalendarItem, BulkDownloadOrigin, BulkPrepareResponse, ClientLogBundle, ClientLogSummary, Diagnostics, BuildInfo, AuthStatus, Avatar, StatsSummary, AccountRole, RoleRights, AdminRemoteLibrary, Addon, AddonDownloadSettings, AddonOrdersView, Capabilities, Catalog, CatalogSearchPollResult, CatalogSearchRequest, CatalogSearchSnapshot, DesktopRecoveryKey, DesktopRecoveryKeyStatus, DeviceList, Download, DownloadBulkAction, DownloadBulkResponse, DownloadRules, DownloadSelection, DownloadSnapshot, FavoriteFilter, FavoriteItem, FilmSeriesResponse, FollowDefaults, FollowEpisodeRow, FollowPreview, FollowStartMode, FollowView, Inspection, BrowseResult, IdentityPreview, IntroSegments, LibraryFolder, LibraryMatchResult, LibraryOp, LibraryOpsState, ListItemView, ListSort, ListSummary, MarkWatchedRequest, MediaServerConnection, MediaServerProvider, NewEpisode, PlexPin, PlexPinStatus, NotificationAdminView, NotificationKind, NotificationSettingsView, OnlineAccess, PairingApproved, PairingInspection, PairingStart, PersonFilmography, PersonHit, ProfileSelection, ProfilesAnswer, ProgressEntry, ProviderLibrary, PushSaveBody, RemoteBrowseMode, RemoteBrowseOrder, RemoteBrowseSort, RemoteDeletion, RemoteChangeRights, RemoteDeletionOutcome, RemoteMatches, RemoteMatchResult, RemotePlacement, RemoteHomeCard, RemoteItem, RemoteItemPage, RemoteItemState, RemoteItemType, RemoteLibrary, ResumeCard, ResumeFilter, UserViews, WatchlistEntry, WatchedTitleAnswer, TitleStatus, TitleStatusAnswer, GrantBrowse, LibraryEstimate, LibraryGrant, LibrarySummary, LibraryType, LibraryView, LiveAction, LiveResult, LiveTelevision, LiveTitle, PartyCommand, PartyListed, PartyPreview, PartyStatus, PartyTimeline, SplitPlan, Meta, PlaybackSession, PlaybackStatus, ScanState, SearchMemberPage, SearchPollResult, SearchPreferences, SearchResult, SearchSnapshot, SearchStartBody, SearchState, SearchableCatalog, SeasonRatings, SiteLink, SuggestionRow, Session, Settings, SettingsBackup, SettingsImportPreview, SettingsPatch, SettingsView, SourceProfile, AdminSourceProfile, Stream, Subtitle, TitleExtras, TrackerConnectStatus, TrackerOverview, Trailer, TvUpdateRequest, TwoFactorAppSetup, TwoFactorSetup, TwoFactorStatus, UserAccount, UserPermissions, UserRole, RenamePlanRow, SignInOutcome, SignInSummary, SignInPage, BanRule, AllowEntry, SignInRules, SignInLock, BanDuration, BackupSchedule, InstanceBackupStatus, RestorePreview, Unavailable, RemoteQualitySetting } from "./types";
import type { HomeLayoutResponse, HomeResponse, HomeRowId } from "../../server/src/home";
import { deviceName } from "./device-name";
import { markSignedOut } from "./signed-out-notice";
import { noteNetwork } from "./network-place";
import { TELEVISION_CAPABILITIES, type TelevisionSession } from "./safari-airplay";
import { browserDevice, browserDrm, offerOnline, variantFor } from "./online-playback";
import { tellApp, type CatalogueKeepRequest, type KeepRemote, type KeepSource } from "./embedded";
import { catalogueKeepRequest, keepInPocket, pocketTitles } from "./pocket";
import { askDevice, deviceAnswers, deviceCopies, forDevice, inDevice, withoutServer } from "./device-library";
import { trackProgressSave } from "./progress-wait";

const ONLINE_SESSION = "online:";
/** Where one playback is kept alive and ended. An online film has its own place on the server. */
const sessionPath = (id: string) => id.startsWith(ONLINE_SESSION) ? `/api/online/${id.slice(ONLINE_SESSION.length)}` : `/api/playback/${id}`;

/** The status code has to reach the top, or a sign-out is indistinguishable from an ordinary error. */
export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string,
    /** Catalogue key for the message, so it can be shown in the reader's language. */
    readonly messageKey?: string, readonly vars?: Record<string, string | number>,
    /** What kind of failure it is and whether trying again helps, as the server classified it. */
    readonly category?: string, readonly retry?: string,
    /** The request id of a failure the server could not explain, to quote when reporting it. */
    readonly reference?: string,
    /** The parsed JSON of a refusal, so a caller can read fields such as `challenge`. */
    readonly body?: Record<string, unknown>) { super(message); }
}

/** The request may have reached the server, and nobody said what became of it. */
export const unanswered = (error: unknown): boolean => error instanceof ApiError && error.messageKey === undefined
  && (error.status === 0 || error.status === 408 || error.code === "BAD_RESPONSE" || (error.status >= 502 && error.status <= 504));

export class ChildRefusedError extends ApiError {
  constructor() {
    super(t("err.notAllowed"), 403, "CHILD_REFUSED", "err.notAllowed");
  }
}

/** Every failure the interface shows goes through here: a known key wins, the
 *  server's English text is the fallback. A failure the server could not explain carries the
 *  reference that finds it in the log. */
export const describeError = (error: unknown): string => {
  if (error instanceof ChildRefusedError) return "";
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : String(error);
  const text = serverText(error.messageKey, error.message, error.vars);
  return error.reference ? `${text} ${t("error.reference", { reference: error.reference })}` : text;
};

export interface ProgressPayload {
  key: string; position: number; duration: number; title?: string; path?: string; poster?: string; addonKey?: string;
  /** The playback is ending, so the server writes this position immediately. */
  final?: true;
  /** The source the position was played from, as the server handed it over: a later read of the
   *  title resumes from that source again. */
  stableKey?: string;
  /** The media-server version this position was played from, so the detail can say which one. */
  remote?: { libraryId: string; itemId: string; mediaSourceId: string };
  /** This was a random-run play, so the server leaves the series marker alone. */
  shuffle?: true;
}

/** The party this device plays in. The server takes the progress of one device per account from it,
 *  and has to know which reports those are. */
let reportingParty: string | undefined;
const partyReports = new Set<Promise<unknown>>();
export const reportForParty = (id: string | undefined) => { reportingParty = id; };
const partyHeader = (): Record<string, string> => reportingParty ? { "x-party": reportingParty } : {};
const reported = <T,>(report: Promise<T>): Promise<T> => {
  if (reportingParty) {
    partyReports.add(report);
    const done = () => { partyReports.delete(report); };
    void report.then(done, done);
  }
  return report;
};
export const partyReportsSent = () => Promise.allSettled([...partyReports]);

export interface ShuffleItem {
  path?: string;
  remote?: { libraryId: string; itemId: string };
  title: string;
  season?: number;
  episode?: number;
}
export interface ShuffleStep { item: ShuffleItem; hasNext: boolean; hasPrevious: boolean; upcoming?: { title: string } }
export interface ShuffleStart extends ShuffleStep { id: string; total: number; capped?: true }

const inFlightGets = new Map<string, Promise<unknown>>();
const earlyGets = new Map<string, Promise<unknown>>();
const EARLY_GET_MS = 10_000;

export const STARTUP_GETS = ["/api/auth/me", "/api/status", "/api/settings"] as const;

export const ACCOUNT_CHANNEL = "stremio-offline-account";

let accountChannel: BroadcastChannel | undefined;
let accountListeners = 0;

export function announceAccountChange(): void {
  if (typeof BroadcastChannel === "undefined") return;
  if (accountChannel) {
    accountChannel.postMessage({ type: "account-changed" });
    return;
  }
  const channel = new BroadcastChannel(ACCOUNT_CHANNEL);
  channel.postMessage({ type: "account-changed" });
  channel.close();
}

export function onAccountChange(listener: () => void): () => void {
  if (typeof BroadcastChannel === "undefined") return () => undefined;
  accountChannel ??= new BroadcastChannel(ACCOUNT_CHANNEL);
  const channel = accountChannel;
  const handle = (event: MessageEvent) => {
    if (event.data?.type === "account-changed") listener();
  };
  channel.addEventListener("message", handle);
  accountListeners += 1;
  return () => {
    channel.removeEventListener("message", handle);
    accountListeners -= 1;
    if (accountListeners === 0 && accountChannel === channel) {
      channel.close();
      accountChannel = undefined;
    }
  };
}

const requestPath = (url: string) => url.split(/[?#]/, 1)[0] ?? url;

/** Whether the signed-in child must not send this request at all. */
export function childBlocks(method: string, url: string): boolean {
  const current = childSession();
  return Boolean(current?.child && childRefuses(method, requestPath(url), current.catalogue, current.pocket));
}

export function guardChildRequest(method: string, url: string): void {
  if (childBlocks(method, url)) throw new ChildRefusedError();
}

/** The start-up reads. Settings needs a session, so it waits for /api/auth/me to name an account:
 *  a signed-out start must not cost a refused request and a server log line. */
export function startStartupGets(): void {
  startEarlyGets(["/api/auth/me", "/api/status"]);
  void earlyGets.get("/api/auth/me")?.then((status) => {
    if (typeof status === "object" && status !== null && typeof (status as { username?: unknown }).username === "string") startEarlyGets(["/api/settings"]);
  }, () => undefined);
}

/** Starts GETs the first render will need, before it exists. Each answer is handed to its
 *  first reader only, a failure included; it is not a cache. */
export function startEarlyGets(urls: readonly string[]): void {
  for (const url of urls) {
    if (earlyGets.has(url)) continue;
    const pending = performRequest(url);
    earlyGets.set(url, pending);
    // A refusal is handed out like an answer: a signed-out start must not ask /api/auth/me twice.
    void pending.catch(() => undefined);
    setTimeout(() => {
      if (earlyGets.get(url) === pending) earlyGets.delete(url);
    }, EARLY_GET_MS);
  }
}

/** Every call gets a deadline. A stalled connection would otherwise be held until the
 * operating system gives up, which takes minutes, and six of those exhaust the browser's
 * per-origin pool -- the app then looks dead on that one device while others are fine. */
async function request<T>(url: string, options?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? 30_000;
  const method = options?.method;
  guardChildRequest(method ?? "GET", url);
  const read = method === undefined || method === "GET";
  // A write -- sign-in and sign-out included -- may change what any read returns: a read asked
  // after it must not join one that left before it, and never another account's.
  if (!read) {
    inFlightGets.clear();
    earlyGets.clear();
  }
  const coalescible = read && options?.body == null && options?.signal === undefined;
  if (!coalescible) return performRequest<T>(url, options);

  if (options?.timeoutMs === undefined || options.timeoutMs === 30_000) {
    const early = earlyGets.get(url);
    if (early) {
      earlyGets.delete(url);
      return early as Promise<T>;
    }
  }
  const key = `${url}\n${timeoutMs}`;
  const existing = inFlightGets.get(key);
  if (existing) return existing as Promise<T>;
  const pending = performRequest<T>(url, options);
  inFlightGets.set(key, pending);
  pending.then(
    () => { if (inFlightGets.get(key) === pending) inFlightGets.delete(key); },
    () => { if (inFlightGets.get(key) === pending) inFlightGets.delete(key); },
  );
  return pending;
}

/** The start-up call tells the server what this device calls itself; a header carries no
 *  Czech letters, so the name is percent-encoded. */
const deviceNameHeader = (url: string): Record<string, string> => {
  if (requestPath(url) !== "/api/auth/me") return {};
  // Always sent: an empty value tells the server the name was cleared, while a request with no
  // header at all (the desktop shell's own session check) leaves the name alone.
  return { "x-device-name": encodeURIComponent(deviceName() ?? "") };
};

async function performRequest<T>(url: string, options?: RequestInit & { timeoutMs?: number }): Promise<T> {
  const { timeoutMs = 30_000, signal: callerSignal, ...init } = options ?? {};
  guardChildRequest(init.method ?? "GET", url);
  // `AbortSignal.any` is not in Safari < 17.4, so the deadline and the caller's own signal are
  // wired into one controller by hand. The timeout aborts with a TimeoutError reason, which the
  // catch below turns into a 408; a caller abort keeps its own reason and passes through.
  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  const timer = setTimeout(() => controller.abort(new DOMException("The request timed out.", "TimeoutError")), timeoutMs);
  callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
  if (callerSignal?.aborted) controller.abort(callerSignal.reason);
  // The deadline also covers reading the body: a stalled answer holds the connection just the same.
  try {
    let response: Response;
    try {
      response = forDevice(url, init.body) ? await askDevice(url, init) : await fetch(url, {
        ...init,
        signal: controller.signal,
        headers: { "content-type": "application/json", ...deviceNameHeader(url), ...init.headers },
      });
    } catch (error) {
      // An abort is a DOMException; a TypeError is the browser saying the server could not be
      // reached at all, in its own English ("Failed to fetch", "Load failed"), which nobody
      // should have to read.
      if (error instanceof TypeError) {
        tellApp({ type: "unreachable" });
        throw new ApiError(t("api.unreachable"), 0, "NETWORK_ERROR");
      }
      throw error;
    }
    const header = (name: string) =>
      response.headers && typeof response.headers.get === "function" ? response.headers.get(name) : null;
    noteNetwork(header("x-network"));
    noteServerVersion(header("x-app-version"));
    if (!response.ok) {
      const parsed: unknown = await response.json().catch(() => ({}));
      const body = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
        ? parsed as { error?: string; code?: string; messageKey?: string; vars?: Record<string, string | number>; category?: string; retry?: string; reference?: string }
        : {};
      if (response.status === 403 && body.messageKey === "err.notAllowed" && childSession()?.child) throw new ChildRefusedError();
      if (response.status >= 502 && response.status <= 504 && !body.error) tellApp({ type: "unreachable" });
      // The sign-in page of a hotel or a proxy says nothing about our session.
      if (response.status === 401 && !body.error && !body.messageKey) {
        tellApp({ type: "unreachable" });
        throw new ApiError(t("api.badResponse"), 502, "BAD_RESPONSE");
      }
      const retryAfter = Number(response.headers.get("retry-after"));
      const vars = response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0 && body.vars?.seconds === undefined
        ? { ...body.vars, seconds: retryAfter }
        : body.vars;
      throw new ApiError(body.error ?? `HTTP ${response.status}`, response.status, body.code, body.messageKey, vars, body.category, body.retry, body.reference,
        parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined);
    }
    if (header("x-source-failed")) throw new ApiError(t("player.sourcesFailed"), 502, "SOURCE_FAILED");
    if (response.status === 204) return undefined as T;
    try {
      return await response.json();
    } catch (error) {
      // A success that is not JSON is most often a proxy's sign-in page in front of the server.
      // Safari throws a DOMException of that name here, not a SyntaxError.
      if ((error as Error | undefined)?.name === "SyntaxError") {
        // Our server answers an address it does not know with the page of the application.
        if (header("x-app-version")) throw new ApiError(t("api.olderServer"), 404, "OLDER_SERVER");
        tellApp({ type: "unreachable" });
        throw new ApiError(t("api.badResponse"), response.status, "BAD_RESPONSE");
      }
      throw error;
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === "TimeoutError") throw new ApiError(t("api.timeout"), 408, "REQUEST_TIMEOUT");
    throw error;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}
/** A conversion restart waits for the first segments and retries once. */
const PLAYBACK_RESTART_MS = 120_000;
const PLAYBACK_START_MS = 180_000;

const q = (values: Record<string, string | number | undefined>) => new URLSearchParams(Object.entries(values).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString();
const tvAddonInstallationPath = (childId?: string) => {
  const query = q({ childId });
  return `/api/tv-addon/installation${query ? `?${query}` : ""}`;
};

const postsUnderWay = new Map<string, Promise<unknown>>();

/** A second click while the server is still answering the first joins it; the server would refuse
 *  it as already done, and that error would cover the success. */
function postOnce<T>(url: string, body?: string): Promise<T> {
  const key = `${url}\n${body ?? ""}`;
  const running = postsUnderWay.get(key);
  if (running) return running as Promise<T>;
  const sent = request<T>(url, { method: "POST", ...(body === undefined ? {} : { body }) }).finally(() => { postsUnderWay.delete(key); });
  postsUnderWay.set(key, sent);
  return sent;
}

const namedDevice = (stream: Stream): Stream => ({ ...stream, libraryName: t("downloads.section.pocket") });

/** The last place in a film the server did not take waits in the phone app, which tells it when it answers again. */
function putAside(payload: ProgressPayload): [(() => Promise<unknown>)?, ((error: unknown) => boolean)?] {
  const body = JSON.stringify(payload);
  if (!payload.final || !deviceAnswers() || forDevice("/api/progress", body)) return [];
  const at = new Date().toISOString();
  return [
    () => askDevice("/api/progress", { method: "POST", body: JSON.stringify({ ...payload, at }) }),
    (error) => !(error instanceof ApiError) || error.status === 0 || error.status === 408 || error.status === 429 || error.status >= 500,
  ];
}

export const api = {
  pocketMembership: ({ type, id, name }: { type: string; id: string; name: string },
    changes?: Array<{ id: string; revision: string; before: boolean; wanted: boolean }>) =>
    request<{ options: Array<{ id: string; name?: string; selected: boolean; revision: string }>; conflict: boolean }>(
      "/api/pocket-membership", { method: "POST", body: JSON.stringify({ type, id, name, changes }) }),
  startPairing: (deviceLabel: string, signal?: AbortSignal) =>
    request<PairingStart>("/api/auth/pair/start", { method: "POST", body: JSON.stringify({ deviceLabel }), signal }),
  /** `signedOut` asks the server not to replace a session this browser gained meanwhile. */
  pollPairing: (pollToken: string, signedOut = true) =>
    request<PairingApproved | { status: "pending" }>("/api/auth/pair/poll", {
      method: "POST",
      body: JSON.stringify({ pollToken, signedOut }),
    }),
  /** Keepalive, so a request abandoned by leaving the page still reaches the server. */
  cancelPairing: (pollToken: string) =>
    request<void>("/api/auth/pair/cancel", { method: "POST", body: JSON.stringify({ pollToken }), keepalive: true }),
  inspectPairing: (code: string, signal?: AbortSignal) =>
    request<PairingInspection>("/api/auth/pair/inspect", {
      method: "POST",
      body: JSON.stringify({ code }),
      headers: { "x-pairing-intent": "approve" },
      signal,
    }),
  approvePairing: (code: string, nonce: string, signal?: AbortSignal) =>
    request<void>("/api/auth/pair/approve", {
      method: "POST",
      body: JSON.stringify({ code, nonce }),
      headers: { "x-pairing-intent": "approve" },
      signal,
    }),
  denyPairing: (code: string, nonce: string, signal?: AbortSignal) =>
    request<void>("/api/auth/pair/deny", {
      method: "POST",
      body: JSON.stringify({ code, nonce }),
      headers: { "x-pairing-intent": "approve" },
      signal,
    }),
  addons: () => request<Addon[]>("/api/addons"),
  addAddon: (url: string, role: string) => request<Addon>("/api/addons", { method: "POST", body: JSON.stringify({ url, role }) }),
  moveAddon: (key: string, direction: -1 | 1) => request<void>(`/api/addons/${key}/move`, { method: "POST", body: JSON.stringify({ direction }) }),
  setAddonOrder: (order: string[]) => request<void>("/api/addons/order", { method: "PUT", body: JSON.stringify({ order }) }),
  addonOrders: () => request<AddonOrdersView>("/api/addons/orders"),
  setAddonResourceOrder: (resource: "catalogs" | "search", order: string[] | null) =>
    request<void>(`/api/addons/orders/${resource}`, { method: "PUT", body: JSON.stringify({ order }) }),
  exportAddon: (key: string) => request<Record<string, unknown>>(`/api/addons/${key}/export`),
  deleteAddon: (key: string) => request<void>(`/api/addons/${key}`, { method: "DELETE" }),
  refreshAddon: (key: string) => request<{ addon: Addon; changed: boolean; previousVersion: string; version: string }>(`/api/addons/${key}/refresh`, { method: "POST" }),
  refreshAddons: () => request<{ changed: number; failed: number; addons: Addon[] }>("/api/addons/refresh", { method: "POST", timeoutMs: 120_000 }),
  activity: (hours: number, kind: string, user: string, before?: number) => request<StatsActivityPage>(`/api/stats/activity?${new URLSearchParams({ hours: String(hours), kind, user, ...(before ? { before: String(before) } : {}) })}`),
  stats: (hours: number) => request<StatsSummary>(`/api/stats?hours=${hours}`),
  activeStreams: () => request<ActiveStream[]>("/api/stats/streams"),
  signInSummary: (hours: number) =>
    request<({ available: true } & SignInSummary) | Unavailable>(`/api/security/sign-ins/summary?${new URLSearchParams({ hours: String(hours) })}`),
  signIns: (query: { hours: number; before?: string; outcome?: SignInOutcome; source?: string }) =>
    request<({ available: true } & SignInPage) | Unavailable>(`/api/security/sign-ins?${new URLSearchParams({
      hours: String(query.hours),
      ...(query.before ? { before: query.before } : {}),
      ...(query.outcome ? { outcome: query.outcome } : {}),
      ...(query.source ? { source: query.source } : {}),
    })}`),
  signInRules: () => request<({ available: true } & SignInRules) | Unavailable>("/api/security/rules"),
  addSignInBan: (body: { range: string; duration: BanDuration; reason: string }) =>
    request<BanRule>("/api/security/bans", { method: "POST", body: JSON.stringify(body) }),
  removeSignInBan: (id: string) =>
    request<{ removed: BanRule; overlapping: BanRule[] }>(`/api/security/bans/${encodeURIComponent(id)}`, { method: "DELETE" }),
  addSignInException: (range: string) =>
    request<AllowEntry>("/api/security/exceptions", { method: "POST", body: JSON.stringify({ range }) }),
  removeSignInException: (id: string) =>
    request<void>(`/api/security/exceptions/${encodeURIComponent(id)}`, { method: "DELETE" }),
  signInLocks: () => request<{ available: false } | { available: true; locks: SignInLock[] }>("/api/security/locks"),
  unlockSignIn: (userId: string) =>
    request<void>(`/api/security/locks/${encodeURIComponent(userId)}`, { method: "DELETE" }),
  updateAddon: (key: string, patch: { enabled?: boolean; globalSearch?: boolean; showInContinueWatching?: boolean; showOnHome?: boolean; homeCatalogs?: string[] | null; url?: string; role?: string; allowedUsers?: string[]; downloadSettings?: AddonDownloadSettings }) => request<Addon>(`/api/addons/${key}`, { method: "PATCH", body: JSON.stringify(patch) }),
  toggleAddon: (key: string, enabled: boolean) => request<Addon>(`/api/addons/${key}`, { method: "PATCH", body: JSON.stringify({ enabled }) }),
  catalogs: () => request<Catalog[]>("/api/catalogs"),
  catalog: (catalog: Catalog, search = "", skip = 0, genre = "") => request<Meta[]>(`/api/catalog?${q({ addon: catalog.addonKey, type: catalog.type, id: catalog.id, search: search || undefined, skip: skip || undefined, genre: genre || undefined })}`),
  catalogPage: (addonKey: string, type: string, id: string, extra: Record<string, string>, skip = 0, signal?: AbortSignal) =>
    request<Meta[]>(`/api/catalog?${q({
      addon: addonKey,
      type,
      id,
      ...Object.fromEntries(Object.entries(extra).map(([name, value]) => [`extra.${name}`, value])),
      skip: skip || undefined,
    })}`, { signal }),
  search: (query: string, options: { type?: string; cursor?: string; addonKey?: string; catalogType?: string; catalogId?: string; signal?: AbortSignal } = {}) => request<SearchResult>(`/api/search?${q({ query, type: options.type || undefined, cursor: options.cursor || undefined, addon: options.addonKey || undefined, catalogType: options.catalogType || undefined, catalogId: options.catalogId || undefined })}`, { signal: options.signal }),
  searchable: () => request<SearchableCatalog[]>("/api/searchable"),
  searchState: () => request<SearchState>("/api/search/state"),
  searchPreferences: () => request<{ liveSearch: boolean }>("/api/search/preferences"),
  searchEverywhereStart: (body: SearchStartBody, signal?: AbortSignal) =>
    request<{ id: string; snapshot: SearchSnapshot }>("/api/search/everywhere", { method: "POST", body: JSON.stringify(body), signal }),
  searchEverywherePoll: (id: string, revision: number, signal?: AbortSignal) =>
    request<SearchPollResult>(`/api/search/everywhere/${encodeURIComponent(id)}/poll`, { method: "POST", body: JSON.stringify({ revision }), signal }),
  searchEverywherePage: (id: string) =>
    request<{ revision: number }>(`/api/search/everywhere/${encodeURIComponent(id)}/page`, { method: "POST" }),
  searchEverywhereRetry: (id: string, sourceId: string) =>
    request<{ revision: number }>(`/api/search/everywhere/${encodeURIComponent(id)}/sources/${encodeURIComponent(sourceId)}/retry`, { method: "POST" }),
  searchEverywhereMembers: (id: string, memberKey: string, from = 0) =>
    request<SearchMemberPage>(`/api/search/everywhere/${encodeURIComponent(id)}/members/${encodeURIComponent(memberKey)}?from=${from}`),
  searchEverywhereDelete: (id: string) => {
    const url = `/api/search/everywhere/${encodeURIComponent(id)}`;
    if (childBlocks("DELETE", url)) return;
    void fetch(url, { method: "DELETE", keepalive: true }).catch(() => undefined);
  },
  startCatalogSearch: (body: CatalogSearchRequest, signal?: AbortSignal) =>
    request<{ id: string; snapshot: CatalogSearchSnapshot }>("/api/search/catalog", { method: "POST", body: JSON.stringify(body), signal }),
  pollCatalogSearch: (id: string, revision: number, signal?: AbortSignal) =>
    request<CatalogSearchPollResult>(`/api/search/catalog/${encodeURIComponent(id)}/poll`, { method: "POST", body: JSON.stringify({ revision }), signal }),
  pageCatalogSearch: (id: string) =>
    request<{ revision: number }>(`/api/search/catalog/${encodeURIComponent(id)}/page`, { method: "POST" }),
  deleteCatalogSearch: (id: string) => {
    const url = `/api/search/catalog/${encodeURIComponent(id)}`;
    if (childBlocks("DELETE", url)) return;
    void fetch(url, { method: "DELETE", keepalive: true }).catch(() => undefined);
  },
  updateSearchPreferences: (patch: Partial<SearchPreferences>) => request<SearchState>("/api/search/preferences", { method: "PATCH", body: JSON.stringify(patch) }),
  recordSearch: (query: string) => request<void>("/api/search/history", { method: "POST", body: JSON.stringify({ query }) }),
  clearSearchHistory: () => request<SearchState>("/api/search/history", { method: "DELETE" }),
  forgetSearch: (query: string) => request<SearchState>("/api/search/history/forget", { method: "POST", body: JSON.stringify({ query }) }),
  meta: (type: string, id: string, language?: string) => request<Meta>(`/api/meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}${language ? `?${q({ language })}` : ""}`),
  titleExtras: (type: string, id: string, language?: string) => request<TitleExtras>(`/api/meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}/extras${language ? `?${q({ language })}` : ""}`),
  seasonRatings: (id: string, season: number, signal?: AbortSignal) =>
    request<SeasonRatings>(`/api/meta/series/${encodeURIComponent(id)}/seasons/${season}/ratings`, { signal }),
  filmSeries: (type: string, id: string, language?: string, signal?: AbortSignal) => request<FilmSeriesResponse>(`/api/meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}/film-series${language ? `?${q({ language })}` : ""}`, { signal }),
  lists: () => request<{ lists: ListSummary[]; available: boolean; mdblist: boolean; tmdb: boolean; syncedAt?: string }>("/api/lists"),
  createList: (body: {
    name?: string;
    description?: string;
    sort?: ListSort;
    source?: { kind: "mdblist"; id: number; mode: "link" | "copy" };
  }) =>
    request<ListSummary & { fetched?: { skipped: number; truncated: boolean } }>("/api/lists", { method: "POST", body: JSON.stringify(body) }),
  list: (id: string, offset = 0, limit = 60) =>
    request<{ list: ListSummary; items: ListItemView[]; total: number; syncedAt?: string }>(`/api/lists/${encodeURIComponent(id)}?${q({ offset, limit })}`),
  updateList: (id: string, patch: { name?: string; description?: string | null; sort?: ListSort; shares?: string[]; source?: null }) =>
    request<ListSummary>(`/api/lists/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  /** What the phone app will be told when it keeps this list. Refused for an account that may not save to a device. */
  deviceList: (id: string) => request<unknown>(`/api/device-list/${encodeURIComponent(id)}`, { timeoutMs: 60_000 }),
  /** What the account could take on a trip, the best first. It asks about many titles, so it takes its time. */
  deviceTrip: (profile?: string, signal?: AbortSignal) => request<TripOffer>(`/api/device-trip${profile ? `?profile=${encodeURIComponent(profile)}` : ""}`, { timeoutMs: 90_000, signal }),
  deleteList: (id: string) => request<void>(`/api/lists/${encodeURIComponent(id)}`, { method: "DELETE" }),
  addToList: (id: string, item: {
    type: "movie" | "series"; id: string; name: string; year?: string; poster?: string;
    origin: { kind: "catalog" } | { kind: "local" } | { kind: "remote"; libraryId: string };
  }) => request<ListItemView>(`/api/lists/${encodeURIComponent(id)}/items`, { method: "POST", body: JSON.stringify(item) }),
  removeFromList: (id: string, type: "movie" | "series", titleId: string) =>
    request<void>(`/api/lists/${encodeURIComponent(id)}/items/${encodeURIComponent(type)}/${encodeURIComponent(titleId)}`, { method: "DELETE" }),
  reorderList: (id: string, keys: string[]) =>
    request<void>(`/api/lists/${encodeURIComponent(id)}/order`, { method: "PUT", body: JSON.stringify({ keys }) }),
  pinList: (id: string, pinned: boolean) =>
    request<{ pinned: boolean }>(`/api/lists/${encodeURIComponent(id)}/pin`, { method: "PUT", body: JSON.stringify({ pinned }) }),
  syncList: (id: string) =>
    request<ListSummary>(`/api/lists/${encodeURIComponent(id)}/sync`, { method: "POST", timeoutMs: 35_000 }),
  searchMdblist: (query: string, signal?: AbortSignal) =>
    request<{ lists: Array<{ id: number; name: string; user: string; slug: string; items: number; mediatype?: "movie" | "show"; url: string; description?: string }> }>(
      `/api/mdblist/lists/search?${q({ q: query })}`,
      { signal },
    ),
  resolveMdblist: (url: string, signal?: AbortSignal) =>
    request<{ lists: Array<{ id: number; name: string; user: string; slug: string; items: number; mediatype?: "movie" | "show"; url: string; description?: string }> }>(
      `/api/mdblist/lists/resolve?${q({ url })}`,
      { signal },
    ),
  importList: (body: { format?: "auto" | "imdb" | "letterboxd"; text: string; name?: string; listId?: string }) =>
    request<{
      list: ListSummary;
      added: number;
      duplicates: number;
      skipped: number;
      overLimit: number;
      unmatchedCount: number;
      unmatched: Array<{ name: string; year?: string }>;
    }>("/api/lists/import", { method: "POST", body: JSON.stringify(body), timeoutMs: 100_000 }),
  listsContaining: (type: "movie" | "series", id: string) =>
    request<{ lists: string[] }>(`/api/lists/containing?${q({ type, id })}`).then((answer) => answer.lists),
  shareTargets: () => request<{ accounts: Array<{ id: string; name: string }> }>("/api/share-targets").then((answer) => answer.accounts),
  searchPeople: (query: string, language?: string, signal?: AbortSignal) =>
    request<{ people: PersonHit[] }>(`/api/person/search?${q({ query, language })}`, { signal }),
  person: (tmdbId: number, language?: string, signal?: AbortSignal) =>
    request<PersonFilmography>(`/api/person/${encodeURIComponent(String(tmdbId))}${language ? `?${q({ language })}` : ""}`, { signal }),
  personTitle: (type: "movie" | "series", tmdbId: number, signal?: AbortSignal) =>
    request<{ id: string; imdb?: "none" }>(`/api/person/title/${encodeURIComponent(type)}/${encodeURIComponent(String(tmdbId))}`, { signal }),
  links: (type: string, id: string, language: string) => request<{ links: SiteLink[] }>(`/api/links/${encodeURIComponent(type)}/${encodeURIComponent(id)}?${q({ language })}`, { timeoutMs: 60_000 }),
  libraryLinks: (path: string, language: string) => request<{ links: SiteLink[] }>(`/api/library/links?${q({ path, language })}`, { timeoutMs: 60_000 }),
  trailer: (type: string, id: string, language: string) => request<{ trailer: Trailer | null }>(`/api/trailer/${encodeURIComponent(type)}/${encodeURIComponent(id)}?${q({ language })}`),
  libraryTrailer: (path: string, language: string) => request<{ trailer: Trailer | null }>(`/api/library/trailer?${q({ path, language })}`),
  titleGallery: (type: string, id: string, language: string) => request<{ images: Array<{ url: string; kind: "poster" | "background" | "logo" | "still"; shape: "poster" | "wide" }> }>(`/api/meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}?${q({ language, gallery: "1" })}`),
  libraryGallery: (path: string) => request<{ images: Array<{ url: string; kind: "poster" | "background" | "logo" | "still"; shape: "poster" | "wide" }> }>(`/api/library/gallery?${q({ path })}`),
  streamSources: (type: string, id: string, signal?: AbortSignal) => request<Array<{ key: string; name: string }>>(`/api/stream-sources/${encodeURIComponent(type)}/${encodeURIComponent(id)}`, { signal }),
  sourceProfiles: () => request<{ profiles: SourceProfile[] }>("/api/source-profiles").then((answer) => answer.profiles),
  adminSourceProfiles: () => request<{ profiles: AdminSourceProfile[] }>("/api/admin/source-profiles"),
  createAdminSourceProfile: (body: { name: string; rules: DownloadRules }) =>
    request<AdminSourceProfile>("/api/admin/source-profiles", { method: "POST", body: JSON.stringify(body) }),
  duplicateAdminSourceProfile: (id: string, name: string) =>
    request<AdminSourceProfile>(`/api/admin/source-profiles/${encodeURIComponent(id)}/duplicate`, { method: "POST", body: JSON.stringify({ name }) }),
  updateAdminSourceProfile: (id: string, body: { revision: number; name?: string; rules?: DownloadRules }) =>
    request<AdminSourceProfile>(`/api/admin/source-profiles/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteAdminSourceProfile: (id: string, revision: number) =>
    request<void>(`/api/admin/source-profiles/${encodeURIComponent(id)}?revision=${revision}`, { method: "DELETE" }),
  streams: (type: string, id: string, addon?: string, signal?: AbortSignal) => request<Stream[]>(`/api/streams/${encodeURIComponent(type)}/${encodeURIComponent(id)}${addon ? `?addon=${encodeURIComponent(addon)}` : ""}`, { signal }).then(offerOnline),
  /** The copies in the libraries, those in this device first: they need no server and no data. */
  localStreams: async (type: string, id: string, signal?: AbortSignal): Promise<Stream[]> => {
    const asked = request<Stream[]>(`/api/local-streams/${encodeURIComponent(type)}/${encodeURIComponent(id)}`, { signal });
    if (withoutServer()) return (await asked).map(namedDevice);
    if (!deviceAnswers()) return asked;
    // The device is asked last: a slow server must not bring back a copy removed meanwhile.
    try {
      const served = await asked, copies = await api.deviceStreams(type, id);
      signal?.throwIfAborted();
      return [...copies, ...served];
    } catch (error) {
      const copies = await api.deviceStreams(type, id);
      if (signal?.aborted || !copies.length) throw error;
      return copies;
    }
  },
  deviceStreams: async (type: string, id: string): Promise<Stream[]> => (await deviceCopies(type, id)).map(namedDevice),
  subtitles: (type: string, id: string, signal?: AbortSignal) => request<Subtitle[]>(`/api/subtitles/${encodeURIComponent(type)}/${encodeURIComponent(id)}`, { signal }),
  /** `active` answers with the running jobs alone, without building the finished history. */
  downloads: (timeoutMs?: number, active = false) => request<DownloadSnapshot>(`/api/downloads${active ? "?active=1" : ""}`, { timeoutMs }),
  download: (title: string, stream: Stream, media?: Record<string, unknown>, target?: SaveTarget) => postOnce<Download>("/api/downloads", JSON.stringify({ title, sourceId: stream.sourceId, media, ...(target ? { target } : {}) })),
  prepareDeviceDownload: (payload: { title?: string; stream?: Stream; media?: Record<string, unknown>; path?: string }) =>
    request<{ url: string; filename: string }>("/api/device-download", { method: "POST", body: JSON.stringify({ title: payload.title, sourceId: payload.stream?.sourceId, media: payload.media }) }),
  prepareBulk: (body: {
    scope: "season" | "series";
    season?: number;
    specials: boolean;
    title: string;
    selection: ProfileSelection;
    target?: SaveTarget;
    origin:
      | { kind: "catalogue"; media: Record<string, unknown>; episodes: Array<{ id: string; season?: number; episode?: number; title?: string; released?: string }> }
      | { kind: "remote"; libraryId: string; seriesItemId: string };
  }, signal?: AbortSignal) =>
    request<BulkPrepareResponse>("/api/downloads/bulk/prepare", { method: "POST", body: JSON.stringify(body), signal }),
  downloadBulk: (
    title: string,
    type: string,
    episodes: Array<{ id: string; season?: number; episode?: number; title?: string; remoteItemId?: string }>,
    selection: DownloadSelection | ProfileSelection,
    media?: Record<string, unknown>,
    target?: SaveTarget,
    origin?: BulkDownloadOrigin,
  ) => request<{ added: number; skipped: number; results?: Array<{ id: string; outcome: string }> }>("/api/downloads/bulk", {
    method: "POST",
    body: JSON.stringify({ title, type, episodes, selection, media, ...(target ? { target } : {}), ...(origin ? { origin } : {}) }),
  }),
  downloadAction: (id: string, action: "pause" | "resume" | "retry" | "now") => postOnce<void>(`/api/downloads/${id}/${action}`),
  downloadFilmSeries: (id: string, parts: number[], selection: ProfileSelection, target?: SaveTarget) =>
    request<{ added: number; skipped: number; results: Array<{ tmdbId: number; outcome: string }> }>("/api/downloads/film-series", {
      method: "POST",
      body: JSON.stringify({ id, parts, selection, ...(target ? { target } : {}) }),
    }),
  downloadsBulkAction: (action: DownloadBulkAction, ids: string[], requestId?: string) =>
    request<DownloadBulkResponse>("/api/downloads/actions", { method: "POST", body: JSON.stringify({ action, ids, requestId }) }),
  reorderDownloads: (ids: string[], position: "top" | "bottom") =>
    request<{ moved: number }>("/api/downloads/reorder", { method: "POST", body: JSON.stringify({ ids, position }) }),
  moveDownload: (id: string, direction: -1 | 1) => request<void>(`/api/downloads/${id}/move`, { method: "POST", body: JSON.stringify({ direction }) }),
  removeDownload: (id: string) => request<void>(`/api/downloads/${id}`, { method: "DELETE" }),
  clearCompleted: () => request<void>("/api/downloads", { method: "DELETE" }),
  abortDeviceTransfer: (id: string) => request<void>(`/api/device-transfers/${encodeURIComponent(id)}`, { method: "DELETE" }),
  clearDeviceTransfers: () => request<void>("/api/device-transfers", { method: "DELETE" }),
  settings: () => request<SettingsView>("/api/settings"),
  updateSettings: (patch: SettingsPatch) => request<SettingsView>("/api/settings", { method: "PATCH", body: JSON.stringify(patch) }),
  network: () => request<{ away: boolean }>("/api/network"),
  trackers: () => request<TrackerOverview>("/api/trackers"),
  startTraktConnect: () => request<TrackerConnectStatus>("/api/trackers/trakt/connect", { method: "POST", body: "{}" }),
  traktConnectStatus: () => request<TrackerConnectStatus>("/api/trackers/trakt/connect"),
  cancelTraktConnect: () => request<void>("/api/trackers/trakt/connect", { method: "DELETE" }),
  disconnectTrakt: () => request<void>("/api/trackers/trakt", { method: "DELETE" }),
  syncTrakt: () => request<{ syncing: boolean }>("/api/trackers/trakt/sync", { method: "POST", body: "{}" }),
  tvAddonInstallation: (childId?: string) =>
    request<{ active: boolean }>(tvAddonInstallationPath(childId)),
  issueTvAddonInstallation: (childId?: string) =>
    request<{ active: boolean; manifestUrl: string }>(tvAddonInstallationPath(childId), { method: "POST", body: "{}" }),
  revealTvAddonInstallation: (body: { currentPassword: string; code?: string; recoveryCode?: string }, childId?: string) => {
    const query = q({ childId });
    return request<{ active: boolean; manifestUrl: string }>(`/api/tv-addon/installation/reveal${query ? `?${query}` : ""}`,
      { method: "POST", body: JSON.stringify(body) });
  },
  revokeTvAddonInstallation: (childId?: string) =>
    request<{ active: boolean }>(tvAddonInstallationPath(childId), { method: "DELETE", body: "{}" }),
  /** With the subscription this browser holds, so a device signed out from the list stops
   *  getting notifications. */
  notificationSettings: (pushEndpoint?: string) => request<NotificationSettingsView>("/api/notifications/settings",
    pushEndpoint ? { headers: { "x-push-endpoint": pushEndpoint } } : undefined),
  updateNotificationSettings: (patch: { events?: Partial<Record<NotificationKind, boolean>>; allAccounts?: boolean; quiet?: { from: string; to: string } | null }) =>
    request<NotificationSettingsView>("/api/notifications/settings", { method: "PATCH", body: JSON.stringify(patch) }),
  setUpNtfy: () => request<NotificationSettingsView>("/api/notifications/ntfy", { method: "POST", body: "{}" }),
  savePush: (body: PushSaveBody) => request<NotificationSettingsView>("/api/notifications/push", { method: "POST", body: JSON.stringify(body) }),
  removePush: (endpoint: string) => request<NotificationSettingsView>("/api/notifications/push", { method: "DELETE", body: JSON.stringify({ endpoint }) }),
  updateNotificationDestination: (id: string, patch: { detail: "titles" | "plain" }) =>
    request<NotificationSettingsView>(`/api/notifications/destinations/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  removeNotificationDestination: (id: string) =>
    request<NotificationSettingsView>(`/api/notifications/destinations/${encodeURIComponent(id)}`, { method: "DELETE", body: "{}" }),
  testNotificationDestination: (id: string) =>
    request<{ ok: boolean }>(`/api/notifications/destinations/${encodeURIComponent(id)}/test`, { method: "POST", body: "{}" }),
  notificationAdmin: () => request<NotificationAdminView>("/api/notifications/admin"),
  updateNotificationAdmin: (patch: { ntfy?: { enabled?: boolean; server?: string; allowLan?: boolean; token?: string; expectedOrigin?: string }; push?: { enabled: boolean } }) =>
    request<NotificationAdminView>("/api/notifications/admin", { method: "PATCH", body: JSON.stringify(patch) }),
  views: () => request<UserViews>("/api/views"),
  updateViews: (patch: Partial<UserViews>) => request<UserViews>("/api/views", { method: "PATCH", body: JSON.stringify(patch) }),
  exportSettings: () => request<SettingsBackup>("/api/settings/export"),
  exportRedactedSettings: () => request<unknown>("/api/settings/export?redacted=1"),
  exportEncryptedSettings: (password: string) => request<unknown>("/api/settings/export", { method: "POST", body: JSON.stringify({ password }) }),
  backups: (timeoutMs?: number) => request<InstanceBackupStatus>("/api/backups", timeoutMs ? { timeoutMs } : undefined),
  setBackupSchedule: (schedule: BackupSchedule) => request<InstanceBackupStatus>("/api/backups", { method: "PATCH", body: JSON.stringify({ schedule }) }),
  createBackup: () => request<InstanceBackupStatus>("/api/backups", { method: "POST", body: "{}" }),
  /** Reads the whole backup, which takes minutes for a big one on a slow disk. */
  /** A long check is answered with "still running" every few seconds, so no proxy cuts it off. */
  checkBackup: async (name: string, signal?: AbortSignal): Promise<RestorePreview> => {
    for (;;) {
      const answer = await request<RestorePreview | { pending: true }>(`/api/backups/${encodeURIComponent(name)}/check`, { method: "POST", body: "{}", timeoutMs: 60_000, signal });
      if (!("pending" in answer)) return answer;
    }
  },
  restoreBackup: (name: string, body: { currentPassword: string; code?: string; recoveryCode?: string }) =>
    request<InstanceBackupStatus>(`/api/backups/${encodeURIComponent(name)}/restore`, { method: "POST", body: JSON.stringify(body) }),
  downloadBackup: async (name: string, body: { currentPassword: string; code?: string; recoveryCode?: string; filePassword: string }, signal?: AbortSignal) => {
    openTicket(await request<{ url: string; filename: string }>(`/api/backups/${encodeURIComponent(name)}/download`, { method: "POST", body: JSON.stringify(body), signal }));
  },
  /** The password goes in front of the file, with its length: an address or a header may end up in a log. */
  uploadBackup: async (file: File, password: string, signal?: AbortSignal) => {
    const secret = new TextEncoder().encode(password);
    const body = new Blob([new Uint8Array([secret.length >> 8, secret.length & 255]), secret, file]);
    try {
      return await request<InstanceBackupStatus>("/api/backups/upload", { method: "POST", body, headers: { "content-type": "application/octet-stream" }, timeoutMs: 60 * 60_000, signal });
    } catch (error) {
      // This server has no limit of its own, so it is something on the way.
      if (error instanceof ApiError && error.status === 413) throw new ApiError(t("backupFile.tooBig"), 413);
      throw error;
    }
  },
  previewSettingsImport: (backup: unknown) => request<SettingsImportPreview>("/api/settings/import/preview", { method: "POST", body: JSON.stringify(backup), timeoutMs: 120_000 }),
  /** `skipMissing` restores without the addons that do not answer; otherwise they stop it. */
  importSettings: (backup: unknown, skipMissing = false) => request<{ settings: Settings; addons: Addon[]; remapped: number }>(`/api/settings/import${skipMissing ? "?skipMissing=1" : ""}`, { method: "POST", body: JSON.stringify(backup), timeoutMs: 120_000 }),
  languages: () => request<Array<{ code: string; name: string }>>("/api/languages"),
  inspect: (stream: Stream, signal?: AbortSignal) => request<Inspection>("/api/inspect", {
    method: "POST",
    body: JSON.stringify({ sourceId: stream.sourceId }),
    signal,
  }),
  logs: (options: { tail?: number; level?: string; hours?: number; search?: string; inline?: boolean } = {}) => {
    const url = `/api/logs?${q({ tail: options.tail, level: options.level || undefined, hours: options.hours || undefined, q: options.search || undefined, inline: options.inline ? 1 : undefined })}`;
    if (childBlocks("GET", url)) return Promise.reject(new ChildRefusedError());
    return fetch(url)
      .then(async (response) => { if (!response.ok) throw new Error(`HTTP ${response.status}`); return response.text(); });
  },
  clearLogs: () => request<void>("/api/logs", { method: "DELETE" }),
  diagnostics: () => request<Diagnostics>("/api/diagnostics"),
  clientLogs: () => request<ClientLogSummary[]>("/api/client-logs"),
  clientLog: (id: string) => request<ClientLogBundle>(`/api/client-logs/${encodeURIComponent(id)}`),
  deleteClientLog: (id: string) => request<void>(`/api/client-logs/${encodeURIComponent(id)}`, { method: "DELETE" }),
  introSegments: (query: { imdb: string; season?: number; episode?: number }, signal?: AbortSignal) =>
    request<IntroSegments>(`/api/intro-segments?${q({ imdb: query.imdb, season: query.season, episode: query.episode })}`, { signal }),
  // Start waits for the source probe (up to 20 s quick, 45 s deep) and then for FFmpeg's
  // first segments (up to 40 s). A shorter deadline does not cancel the session, it only
  // leaves it running with nobody watching.
  startPlayback: (stream: Stream, capabilities: Capabilities, time = 0, subtitleIds: string[] = [], preferences?: { audioLanguage?: string; subtitleLanguage?: string | null; addonSubtitleLanguages?: string[]; audioTrack?: number; subtitleTrack?: number | null; quality?: number | null }) => request<PlaybackSession>("/api/playback", { method: "POST", body: JSON.stringify({ sourceId: stream.sourceId, capabilities, time, subtitleIds, ...preferences }), timeoutMs: PLAYBACK_START_MS }),
  /** An online film comes as a session of its own shape: played directly, tracks not known yet. */
  startOnline: async (stream: Stream): Promise<PlaybackSession> => {
    const variant = variantFor(stream, await browserDrm());
    if (!variant) throw new Error(t("sources.onlineNoProtection"));
    const device = await browserDevice(variant.drm);
    const { id, ...online } = await request<OnlineAccess & { id: string }>("/api/online", {
      method: "POST",
      body: JSON.stringify({ sourceId: stream.sourceId, ...variant, ...(device ? { device } : {}) }),
      timeoutMs: PLAYBACK_START_MS,
    });
    return {
      id: `${ONLINE_SESSION}${id}`, mode: "direct", url: online.manifestUrl, offset: 0, hardware: false, acceleration: false,
      audioTracks: [], subtitleTracks: [], audioTrack: 0, subtitleTrack: null, quality: null, online,
      ...(online.leadIn ? { streamStart: -online.leadIn } : {}),
      // An addon's subtitles are asked for by their own ids, not by those of the playback before.
      subtitleIds: {},
    };
  },
  /** A playback a television reads by itself over AirPlay. */
  startForTelevision: (sourceId: string, body: { time: number; audioTrack: number; ordinaryPicture: boolean; texts?: object }) =>
    request<TelevisionSession>("/api/playback", { method: "POST", body: JSON.stringify({ sourceId, capabilities: TELEVISION_CAPABILITIES, subtitleTrack: null, ...body }), timeoutMs: PLAYBACK_START_MS }),
  setTrack: (id: string, changes: { audio?: number; subtitle?: number | null; quality?: number | null; maxAudioChannels?: number | null; note?: true; time: number }) => request<PlaybackSession>(`/api/playback/${id}/track`, { method: "POST", body: JSON.stringify(changes), timeoutMs: PLAYBACK_RESTART_MS }),
  understoodSound: (id: string, audioTrack: number, understood: boolean) =>
    request<unknown>(`/api/playback/${id}/understood`, { method: "POST", body: JSON.stringify({ audioTrack, understood }) }),
  subtitleSync: (id: string, body: { subtitleId: string; lang?: string; audioTrack: number; label?: string }, signal?: AbortSignal) =>
    request<{ outcome: "shifted"; shift: number; stretch: number } | { outcome: "inStep" | "unsure" | "unsupported" }>(
      `/api/playback/${id}/subtitle-sync`, { method: "POST", body: JSON.stringify(body), signal, timeoutMs: 105_000 },
    ),
  seekPlayback: (id: string, time: number, channels: { maxAudioChannels?: 6 | null } = {}) => request<PlaybackSession>(`/api/playback/${id}/seek`, { method: "POST", body: JSON.stringify({ time, ...channels }), timeoutMs: PLAYBACK_RESTART_MS }),
  seekSidecar: (id: string, position: number, seekId: number, signal?: AbortSignal) =>
    request<{ sidecarUrl?: string; seekId: number }>(`/api/playback/${id}/sidecar/seek`, {
      method: "POST", body: JSON.stringify({ position, seekId }), signal,
    }),
  playbackStatus: (id: string) => request<PlaybackStatus>(`/api/playback/${id}/status`, { timeoutMs: 5_000 }),
  /** The browser refused the stream: the server stops copying and really transcodes. */
  escalatePlayback: (id: string, time: number, stalled = false, channels: { maxAudioChannels?: 6 | null } = {}) => request<PlaybackSession>(`/api/playback/${id}/escalate`, { method: "POST", body: JSON.stringify(stalled ? { time, stalled, ...channels } : { time, ...channels }), timeoutMs: PLAYBACK_RESTART_MS }),
  pingPlayback: (id: string, body?: { paused?: boolean; waitingFor?: number }) =>
    request<void>(`${sessionPath(id)}/ping`, { method: "POST", ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
  stopPlayback: (id: string) => request<void>(sessionPath(id), { method: "DELETE" }),
  nextLibraryFile: (sourceId: string) => request<{ path: string; title: string } | null>(`/api/library/next/${encodeURIComponent(sourceId)}`),
  previousLibraryFile: (sourceId: string) => request<{ path: string; title: string } | null>(`/api/library/previous/${encodeURIComponent(sourceId)}`),
  startShuffle: (target: { path: string } | { remote: { libraryId: string; parentId?: string } }) =>
    request<ShuffleStart>("/api/shuffle", { method: "POST", body: JSON.stringify(target) }),
  nextShuffle: (id: string) => request<ShuffleStep | { item: null; exhausted: true }>(`/api/shuffle/${encodeURIComponent(id)}/next`, { method: "POST" }),
  previousShuffle: (id: string) => request<ShuffleStep | { item: null }>(`/api/shuffle/${encodeURIComponent(id)}/previous`, { method: "POST" }),
  deleteShuffle: (id: string) => request<void>(`/api/shuffle/${encodeURIComponent(id)}`, { method: "DELETE" }),
  librarySource: async (path: string, signal?: AbortSignal) => {
    const source = await request<Stream>("/api/library/source", { method: "POST", body: JSON.stringify({ path }), signal });
    return inDevice(path) || withoutServer() ? namedDevice(source) : source;
  },
  library: () => request<LibrarySummary[]>("/api/library"),
  deleteLibraryItem: (path: string) => request<void>(`/api/library/item?${q({ path })}`, { method: "DELETE" }),
  renameLibraryItem: (path: string, name: string) => request<{ path: string }>("/api/library/rename", { method: "POST", body: JSON.stringify({ path, name }) }),
  libraryFolders: (path = "", forFiles = false) => request<{ path: string; folders: LibraryFolder[] }>(`/api/library/folders?${q({ path: path || undefined, for: forFiles ? "files" : undefined })}`),
  moveLibraryItem: (path: string, folder: string) => request<{ path: string }>("/api/library/move", { method: "POST", body: JSON.stringify({ path, folder }) }),
  createLibraryFolder: (path: string, name: string) => request<{ path: string }>("/api/library/folder", { method: "POST", body: JSON.stringify({ path, name }) }),
  libraryOps: () => request<{ jobs: LibraryOpsState[] }>("/api/library/ops"),
  startLibraryOp: (operation: LibraryOp) => request<{ id: string }>("/api/library/ops", { method: "POST", body: JSON.stringify(operation) }),
  cancelLibraryOp: (id: string) => request<void>(`/api/library/ops/${encodeURIComponent(id)}`, { method: "DELETE" }),
  renamePlan: (body: { items: string[]; moviePattern: string; episodePattern: string }) =>
    request<{ rows: RenamePlanRow[] }>("/api/library/rename-plan", { method: "POST", body: JSON.stringify(body) }),
  libraryIdentity: (path: string, signal?: AbortSignal) => request<IdentityPreview>(`/api/library/identity?${q({ path })}`, { signal }),
  matchLibraryItem: (body: { path?: string; key?: string; id?: string; type?: string; scope?: "unit" | "file"; season?: number; episode?: number; skipLookup?: boolean; skipMosaic?: boolean; replacesId?: string }) =>
    request<{ key: string; type: string; id: string | null }>("/api/library/match", { method: "POST", body: JSON.stringify(body) }),
  librarySuggestions: (libraryId?: string) => request<{ items: SuggestionRow[]; total: number }>(`/api/library/suggestions${libraryId ? `?${q({ libraryId })}` : ""}`),
  /** The trusted identity search: TMDB first, Cinemeta as the fallback, nothing else. */
  librarySearch: (options: { path?: string; query: string; type?: string; year?: number }) =>
    request<{ items: LibraryMatchResult[]; total: number }>(`/api/library/search?${q({ path: options.path || undefined, query: options.query, type: options.type || undefined, year: options.year })}`),
  dismissLibrarySuggestion: (key: string) => request<void>(`/api/library/suggestion?${q({ key })}`, { method: "DELETE" }),
  libraryScan: () => request<ScanState>("/api/library/scan"),
  startLibraryScan: (body: { force?: boolean; path?: string; libraryId?: string; recheckScanBindings?: boolean } = {}) =>
    request<ScanState>("/api/library/scan", { method: "POST", body: JSON.stringify(body) }),
  stopLibraryScan: () => request<void>("/api/library/scan/stop", { method: "POST" }),
  watchlist: () => request<WatchlistEntry[]>("/api/watchlist"),
  /** The one Favourites list: library stars, catalogue stars and media-server stars merged.
   *  `partial` says a media server could not be read, so the local stars are all there is. */
  favoritesList: (options: { filter?: FavoriteFilter; skip?: number; limit?: number } = {}) =>
    request<{ items: FavoriteItem[]; total: number; pending: boolean; partial?: boolean; syncedAt?: string }>(`/api/favorites?${q({
      filter: options.filter && options.filter !== "all" ? options.filter : undefined,
      skip: options.skip || undefined,
      limit: options.limit ?? 60,
    })}`),
  /** The one Continue watching list: Home's first page, carried past its bound by filter. */
  resumeList: (options: { filter?: ResumeFilter; skip?: number; limit?: number } = {}) =>
    request<{ items: ResumeCard[]; total: number; pending: boolean }>(`/api/resume?${q({
      filter: options.filter && options.filter !== "all" ? options.filter : undefined,
      skip: options.skip || undefined,
      limit: options.limit ?? 60,
    })}`),
  setWatchlist: (payload: { type: string; id: string; name?: string; poster?: string; addonKey?: string; favorite: boolean }) =>
    request<{ key: string; favorite: boolean }>("/api/watchlist", { method: "POST", body: JSON.stringify(payload) }),
  follows: () => request<{ follows: FollowView[] }>("/api/follows").then((answer) => answer.follows),
  /** The follow of one title, or nothing. A title nobody follows answers 404, which is not an error. */
  followByMeta: (type: string, id: string) => request<{ follow: FollowView | null }>(`/api/follows/by-meta/${encodeURIComponent(type)}/${encodeURIComponent(id)}`)
    .then((answer) => answer.follow),
  follow: (payload: { type: string; id: string; name: string; poster?: string; addonKey?: string }) =>
    request<FollowView>("/api/follows", { method: "POST", body: JSON.stringify(payload) }),
  updateFollow: (id: string, patch: { enabled?: boolean; retention?: { afterWatchedDays: number } | null; autoDownload?: { startMode: FollowStartMode; startSeason?: number; startEpisode?: number; aheadCount?: number; graceDays?: number; selection: DownloadSelection | ProfileSelection; target?: SaveTarget } | null }) =>
    request<FollowView>(`/api/follows/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  unfollow: (id: string) => request<void>(`/api/follows/${encodeURIComponent(id)}`, { method: "DELETE" }),
  checkFollow: (id: string) => request<FollowView>(`/api/follows/${encodeURIComponent(id)}/check`, { method: "POST" }),
  followEpisodes: (id: string) => request<{ episodes: FollowEpisodeRow[] }>(`/api/follows/${encodeURIComponent(id)}/episodes`).then((answer) => answer.episodes),
  followPreview: (id: string, start: { startMode: FollowStartMode; startSeason?: number; startEpisode?: number; aheadCount?: number }) =>
    request<FollowPreview>(`/api/follows/${encodeURIComponent(id)}/preview?${q({ startMode: start.startMode, startSeason: start.startSeason, startEpisode: start.startEpisode, aheadCount: start.aheadCount })}`),
  skipFollowEpisode: (id: string, key: string) => request<void>(`/api/follows/${encodeURIComponent(id)}/episodes/${encodeURIComponent(key)}/skip`, { method: "POST" }),
  retryFollowEpisode: (id: string, key: string) => request<void>(`/api/follows/${encodeURIComponent(id)}/episodes/${encodeURIComponent(key)}/retry`, { method: "POST" }),
  newEpisodes: () => request<{ items: NewEpisode[] }>("/api/follows/new-episodes").then((answer) => answer.items),
  /** The episodes of the caller's follows releasing inside `[from, to)`; the route reads ISO dates. */
  followCalendar: (from: number, to: number) =>
    request<{ items: CalendarItem[]; undated?: UndatedCalendarItem[] }>(`/api/follows/calendar?${q({ from: new Date(from).toISOString(), to: new Date(to).toISOString() })}`)
      .then((answer) => ({ items: answer.items, undated: answer.undated ?? [] })),
  followActivity: (limit?: number) =>
    request<{ items: ActivityItem[] }>(`/api/follows/activity${limit ? `?${q({ limit })}` : ""}`).then((answer) => answer.items),
  /** The token a calendar app subscribes to this account's feed with, or null while none exists. */
  followCalendarFeed: () => request<{ token: string | null }>("/api/follows/calendar-feed").then((answer) => answer.token),
  createFollowCalendarFeed: () => request<{ token: string }>("/api/follows/calendar-feed", { method: "POST" }).then((answer) => answer.token),
  revokeFollowCalendarFeed: () => request<void>("/api/follows/calendar-feed", { method: "DELETE" }),
  followDefaults: () => request<{ defaults: FollowDefaults | null }>("/api/follows/defaults").then((answer) => answer.defaults),
  saveFollowDefaults: (defaults: FollowDefaults) => request<void>("/api/follows/defaults", { method: "PUT", body: JSON.stringify(defaults) }),
  progressList: () => request<ProgressEntry[]>("/api/progress"),
  /** The page itself is going away -- a closed tab, a reload, the browser being quit. A
   *  keepalive request outlives the page that sent it, so the server hears that the film is
   *  over instead of converting and reading the source until it works out nobody is there. */
  stopPlaybackOnUnload: (id: string) => {
    const url = sessionPath(id);
    if (childBlocks("DELETE", url)) return;
    if (forDevice(url)) { void askDevice(url, { method: "DELETE" }).catch(() => undefined); return; }
    void fetch(url, { method: "DELETE", keepalive: true }).catch(() => undefined);
  },
  saveProgressOnUnload: (payload: ProgressPayload) => {
    if (childBlocks("POST", "/api/progress")) return;
    const body = JSON.stringify(payload);
    const save = forDevice("/api/progress", body)
      ? askDevice("/api/progress", { method: "POST", body })
      : fetch("/api/progress", {
        method: "POST", keepalive: true, headers: { "content-type": "application/json", ...partyHeader() }, body,
      });
    trackProgressSave(save.then((answer) => { if (answer.status >= 500) throw new TypeError("The server did not take it"); }), ...putAside(payload));
  },
  progressOf: (key: string, signal?: AbortSignal) => request<ProgressEntry | null>(`/api/progress/${encodeURIComponent(key)}`, { signal }),
  saveProgress: (payload: ProgressPayload) => {
    const save = reported(request<void>("/api/progress", { method: "POST", headers: partyHeader(), body: JSON.stringify(payload) }));
    trackProgressSave(save, ...putAside(payload));
    return save;
  },
  clearProgress: () => request<void>("/api/progress", { method: "DELETE" }),
  watchedTitle: (type: "movie" | "series", id: string) =>
    request<WatchedTitleAnswer>(`/api/watched/title/${type}/${encodeURIComponent(id)}`),
  titleStatus: (type: "movie" | "series", id: string) =>
    request<TitleStatusAnswer>(`/api/title-status/${type}/${encodeURIComponent(id)}`),
  setTitleStatus: (type: "movie" | "series", id: string, status: TitleStatus | null, name?: string) =>
    request<TitleStatusAnswer>(`/api/title-status/${type}/${encodeURIComponent(id)}`, {
      method: "PUT", body: JSON.stringify({ status, ...(name === undefined ? {} : { name }) }),
    }),
  titleRating: (type: "movie" | "series", id: string, signal?: AbortSignal) =>
    request<{ enabled: boolean; rating: number | null }>(`/api/title-rating/${type}/${encodeURIComponent(id)}`, { signal }),
  setTitleRating: (type: "movie" | "series", id: string, rating: number | null) =>
    request<{ enabled: boolean; rating: number | null }>(`/api/title-rating/${type}/${encodeURIComponent(id)}`, { method: "PUT", body: JSON.stringify({ rating }) }),
  markWatched: (body: MarkWatchedRequest) =>
    request<WatchedTitleAnswer>("/api/watched", { method: "POST", body: JSON.stringify(body) }),
  /** `seen` drops only the position, for a title just marked seen: the show's pointer stays. */
  forgetProgress: (key: string, options?: { unwatched?: boolean; seen?: boolean }) =>
    request<void>(`/api/progress/${encodeURIComponent(key)}${options?.unwatched ? "?unwatched=1" : options?.seen ? "?seen=1" : ""}`, { method: "DELETE" }),
  /** Forgets every key a merged Home card stands for in one owner-scoped write. */
  forgetManyProgress: (keys: string[]) => request<void>("/api/progress/forget", { method: "POST", body: JSON.stringify({ keys }) }),
  /** Home's rows. Naming rows re-requests only those; a shuffle seed reorders a supported row.
   *  The seed cycles 0..99 so one long session keeps the server's per-day order reachable. */
  home: (rows?: HomeRowId[], options?: { shuffle?: number }) => {
    const query = q({
      rows: rows && rows.length ? rows.join(",") : undefined,
      shuffle: options?.shuffle == null ? undefined : ((Math.trunc(options.shuffle) % 100) + 100) % 100,
    });
    return request<HomeResponse>(`/api/home${query ? `?${query}` : ""}`);
  },
  /** Everything this account can arrange on Home, and its current arrangement. */
  homeLayout: () => request<HomeLayoutResponse>("/api/home/layout"),
  setFavorite: (path: string, favorite: boolean) => request<{ path: string; favorite: boolean }>("/api/library/favorite", { method: "POST", body: JSON.stringify({ path, favorite }) }),
  favorites: (options: { skip?: number; limit?: number; sort?: string; order?: string; seed?: string }) =>
    request<BrowseResult>(`/api/library/favorites?${q({ skip: options.skip || undefined, limit: options.limit ?? 60, sort: options.sort || undefined, order: options.order || undefined, seed: options.seed || undefined })}`),
  /** The configured libraries. `root` is withheld in restricted mode. */
  libraries: () => request<LibraryView[]>("/api/libraries"),
  librarySplitPlan: (id: string) => request<SplitPlan>(`/api/libraries/${encodeURIComponent(id)}/split-plan`),
  createLibrary: (body: { name: string; type: LibraryType; root: string; create?: boolean; fresh?: boolean; grantsFrom?: string; within?: string; writeArtwork?: boolean; autoScanMetadata?: boolean; readNfo?: boolean; writeNfo?: boolean }) =>
    request<LibraryView>("/api/libraries", { method: "POST", body: JSON.stringify(body) }),
  updateLibrary: (id: string, patch: { name?: string; type?: LibraryType; enabled?: boolean; order?: number; writeArtwork?: boolean; autoScanMetadata?: boolean; readNfo?: boolean; writeNfo?: boolean; mosaic?: boolean; showInContinueWatching?: boolean; showOnHome?: boolean; showInFavorites?: boolean; showInSearch?: boolean; defaultMovie?: boolean; defaultSeries?: boolean; visibleTo?: string[]; root?: string; create?: boolean }) =>
    request<LibraryView>(`/api/libraries/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  /** Re-rooting that carries the content over. Queued, so it answers with the job id and
   *  the library only follows once every item is across. */
  rerootLibrary: (id: string, body: { root: string; create?: boolean }) =>
    request<{ id: string }>(`/api/libraries/${encodeURIComponent(id)}/reroot`, { method: "POST", body: JSON.stringify({ ...body, moveContent: true }) }),
  deleteLibrary: (id: string, forget = false) =>
    request<void>(`/api/libraries/${encodeURIComponent(id)}${forget ? "?forget=1" : ""}`, { method: "DELETE" }),
  libraryGrants: () => request<LibraryGrant[]>("/api/libraries/grants"),
  grantLibraryRoot: (path: string) => request<LibraryGrant[]>("/api/libraries/grants", { method: "POST", body: JSON.stringify({ path }) }),
  revokeLibraryGrant: (path: string) => request<LibraryGrant[]>(`/api/libraries/grants?${q({ path })}`, { method: "DELETE" }),
  browseGrants: (path = "") => request<GrantBrowse>(`/api/libraries/browse?${q({ path: path || undefined })}`),
  previewLibrary: (body: { root: string; type: LibraryType }) =>
    request<LibraryEstimate>("/api/libraries/preview", { method: "POST", body: JSON.stringify(body) }),
  browse: (options: { path?: string; query?: string; skip?: number; limit?: number; sort?: string; order?: string; seed?: string; favorites?: boolean; unconfirmed?: boolean; status?: TitleStatus; prewarm?: boolean; groupSeries?: boolean; series?: number }) =>
    request<BrowseResult>(`/api/library/browse?${q({
      path: options.path || undefined, query: options.query || undefined,
      skip: options.skip || undefined, limit: options.limit ?? 60,
      sort: options.sort || undefined, order: options.order || undefined, seed: options.seed || undefined,
      favorites: options.favorites ? 1 : undefined,
      unconfirmed: options.unconfirmed ? 1 : undefined,
      status: options.status,
      prewarm: options.prewarm ? 1 : undefined,
      groupSeries: options.groupSeries ? 1 : undefined,
      series: options.series,
    })}`),
  status: () => request<BuildInfo>("/api/status"),
  me: () => request<AuthStatus>("/api/auth/me"),
  setup: (username: string, password: string, language: string) => request<Session>("/api/auth/setup", { method: "POST", body: JSON.stringify({ username, password, language }) }),
  login: (username: string, password: string, remember: boolean) => {
    const name = deviceName();
    return request<Session>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password, remember, ...(name ? { deviceName: name } : {}) }),
    });
  },
  loginCode: (body: { challenge: string; code?: string; recoveryCode?: string }) => {
    const name = deviceName();
    return request<Session & { recoveryCodesLeft?: number }>("/api/auth/login/code", {
      method: "POST",
      body: JSON.stringify({ ...body, ...(name ? { deviceName: name } : {}) }),
    });
  },
  devices: () => request<DeviceList>("/api/auth/devices"),
  liveTelevisions: (signal?: AbortSignal) => request<{ targets: LiveTelevision[] }>("/api/live/targets", { signal }),
  liveStreamUrl: (id: string) => `/api/live?watch=${encodeURIComponent(id)}`,
  playOnTelevision: (id: string, body: { commandId: string; title: LiveTitle; source?: string; position?: number; audio?: string; subtitle?: string | null; replace?: true }) =>
    request<{ result: LiveResult }>(`/api/live/targets/${encodeURIComponent(id)}/play`, { method: "POST", body: JSON.stringify(body) }),
  controlTelevision: (id: string, body: { commandId: string; playId: string } & LiveAction) =>
    request<{ result: LiveResult }>(`/api/live/targets/${encodeURIComponent(id)}/command`, { method: "POST", body: JSON.stringify(body) }),
  inviteTelevision: (id: string, body: { commandId: string; nonce: string; replace?: true }) =>
    request<{ result: LiveResult }>(`/api/live/targets/${encodeURIComponent(id)}/join`, { method: "POST", body: JSON.stringify(body) }),
  liveClock: () => request<{ now: number }>("/api/live/clock", { timeoutMs: 5_000 }),
  partyStreamUrl: (id: string) => `/api/live?party=${encodeURIComponent(id)}`,
  parties: () => request<{ parties: PartyListed[] }>("/api/parties"),
  startParty: (body: { title: LiveTitle; source?: string; position?: number }) =>
    request<{ id: string; code: string; expiresIn: number }>("/api/parties", { method: "POST", body: JSON.stringify(body) }),
  inspectParty: (wanted: { code: string } | { id: string }, signal?: AbortSignal) =>
    request<PartyPreview>("/api/parties/inspect", { method: "POST", body: JSON.stringify(wanted), signal }),
  joinParty: (nonce: string) => request<{ id: string }>("/api/parties/join", { method: "POST", body: JSON.stringify({ nonce }) }),
  partyCode: (id: string) => request<{ code: string; expiresIn: number }>(`/api/parties/${encodeURIComponent(id)}/code`, { method: "POST" }),
  changeParty: (id: string, body: { control?: "all" | "host"; revision?: number; title?: LiveTitle; source?: string; position?: number }) =>
    request<void>(`/api/parties/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  commandParty: (id: string, command: PartyCommand) =>
    request<{ timeline: PartyTimeline }>(`/api/parties/${encodeURIComponent(id)}/command`, { method: "POST", body: JSON.stringify(command) }),
  reportToParty: (id: string, body: { revision: number; status: PartyStatus; duration?: number; position?: number }) =>
    request<{ timeline: PartyTimeline }>(`/api/parties/${encodeURIComponent(id)}/member`, { method: "PUT", body: JSON.stringify(body) }),
  leaveParty: (id: string) => request<void>(`/api/parties/${encodeURIComponent(id)}/member`, { method: "DELETE" }),
  requestDeviceUpdate: (id: string) =>
    request<{ request: TvUpdateRequest }>(`/api/auth/devices/${encodeURIComponent(id)}/update-request`, {
      method: "POST", body: "{}",
    }),
  renameDevice: (id: string, name: string) =>
    request<void>(`/api/auth/devices/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  signOutDevice: (id: string) => request<void>(`/api/auth/devices/${encodeURIComponent(id)}`, { method: "DELETE" }),
  signOutOtherDevices: (body: { currentPassword: string; code?: string; recoveryCode?: string; pushEndpoint?: string }) =>
    request<void>("/api/auth/devices/sign-out-others", { method: "POST", body: JSON.stringify(body) }),
  userDevices: (userId: string) => request<DeviceList>(`/api/users/${encodeURIComponent(userId)}/devices`),
  requestUserDeviceUpdate: (userId: string, id: string) =>
    request<{ request: TvUpdateRequest }>(
      `/api/users/${encodeURIComponent(userId)}/devices/${encodeURIComponent(id)}/update-request`,
      { method: "POST", body: "{}" },
    ),
  renameUserDevice: (userId: string, id: string, name: string) =>
    request<void>(`/api/users/${encodeURIComponent(userId)}/devices/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify({ name }) }),
  signOutUserDevice: (userId: string, id: string) =>
    request<void>(`/api/users/${encodeURIComponent(userId)}/devices/${encodeURIComponent(id)}`, { method: "DELETE" }),
  signOutUser: (userId: string) => request<void>(`/api/users/${encodeURIComponent(userId)}/sign-out`, { method: "POST" }),
  logout: async (everywhere = false, endpoint?: string, device = false): Promise<{ remaining?: number }> => {
    markSignedOut();
    const answer = await request<{ remaining?: number } | undefined>("/api/auth/logout", {
      method: "POST",
      body: JSON.stringify({ everywhere, ...(device ? { device: true } : {}), ...(endpoint ? { pushEndpoint: endpoint } : {}) }),
    });
    return answer ?? {};
  },
  deviceCredential: () => request<void>("/api/auth/device", { method: "POST" }),
  changeCredentials: (payload: { username?: string; currentPassword?: string; newPassword: string; code?: string; recoveryCode?: string }) => request<Session>("/api/auth/password", { method: "PATCH", body: JSON.stringify(payload) }),
  twoFactor: () => request<TwoFactorStatus>("/api/auth/two-factor"),
  twoFactorSetup: (currentPassword: string) => request<TwoFactorSetup>("/api/auth/two-factor/setup", { method: "POST", body: JSON.stringify({ currentPassword }) }),
  twoFactorEnable: (code: string, name?: string) => request<{ recoveryCodes: string[] }>("/api/auth/two-factor/enable", {
    method: "POST", body: JSON.stringify({ code, ...(name === undefined ? {} : { name }) }),
  }),
  twoFactorAppSetup: (body: { currentPassword: string; code?: string; recoveryCode?: string }) =>
    request<TwoFactorAppSetup>("/api/auth/two-factor/apps/setup", { method: "POST", body: JSON.stringify(body) }),
  addTwoFactorApp: (body: { setupId: string; code: string; name: string }) =>
    request<TwoFactorStatus>("/api/auth/two-factor/apps", { method: "POST", body: JSON.stringify(body) }),
  removeTwoFactorApp: (id: string, body: { currentPassword: string; code?: string; recoveryCode?: string }) =>
    request<TwoFactorStatus>(`/api/auth/two-factor/apps/${encodeURIComponent(id)}`, { method: "DELETE", body: JSON.stringify(body) }),
  twoFactorRecoveryCodes: (code: string) => request<{ recoveryCodes: string[] }>("/api/auth/two-factor/recovery-codes", { method: "POST", body: JSON.stringify({ code }) }),
  twoFactorDisable: (body: { currentPassword: string; code?: string; recoveryCode?: string }) =>
    request<void>("/api/auth/two-factor", { method: "DELETE", body: JSON.stringify(body) }),
  desktopRecoveryKey: () => request<DesktopRecoveryKeyStatus>("/api/auth/desktop-recovery-key"),
  issueDesktopRecoveryKey: (body: { currentPassword: string; code?: string; recoveryCode?: string }) =>
    request<DesktopRecoveryKey>("/api/auth/desktop-recovery-key", { method: "POST", body: JSON.stringify(body) }),
  profiles: () => request<ProfilesAnswer>("/api/profiles"),
  avatarPresets: () => request<{ presets: string[] }>("/api/avatar/presets"),
  setAvatar: (preset: string | null) =>
    request<{ avatar: Avatar | null }>("/api/auth/avatar", { method: "PATCH", body: JSON.stringify({ preset }) }),
  uploadAvatar: (image: Blob) =>
    request<{ avatar: Avatar | null }>("/api/auth/avatar/image", {
      method: "PUT",
      body: image,
      headers: { "content-type": image.type },
    }),
  switchProfile: (body: { id: string; pin?: string; password?: string; code?: string; recoveryCode?: string }) =>
    request<Session>("/api/profiles/switch", { method: "POST", body: JSON.stringify(body) }),
  forgetProfile: (body: { id: string; pin?: string; password?: string }) =>
    request<void>("/api/profiles/forget", { method: "POST", body: JSON.stringify(body) }),
  setOwnPin: (body: { currentPassword: string; pin: string | null }) =>
    request<{ hasPin: boolean }>("/api/auth/pin", { method: "PATCH", body: JSON.stringify(body) }),
  setOwnUnlock: (body: { currentPassword: string; unlock: "none" | "pin" }) =>
    request<void>("/api/auth/unlock", { method: "PATCH", body: JSON.stringify(body) }),
  /** The accounts an administrator manages. The grants themselves live on the resource:
   *  a library tick writes `visibleTo` through `updateLibrary`, an addon tick
   *  `allowedUsers` through `updateAddon`. */
  users: () => request<UserAccount[]>("/api/users"),
  createUser: (body: { username: string; password: string; role?: UserRole; roleId?: string }) =>
    request<UserAccount>("/api/users", { method: "POST", body: JSON.stringify(body) }),
  updateUser: (id: string, patch: { role?: UserRole; roleId?: string; disabled?: boolean; unlock?: "none" | "pin"; child?: boolean; catalogue?: boolean; homeList?: string | null; sessionDays?: number; remoteQuality?: RemoteQualitySetting | null; subtitleAutoSync?: boolean; styledSubtitles?: boolean }) =>
    request<UserAccount>(`/api/users/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  roles: () => request<AccountRole[]>("/api/roles"),
  createRole: (body: { name: string; rights: RoleRights }) =>
    request<AccountRole>("/api/roles", { method: "POST", body: JSON.stringify(body) }),
  updateRole: (id: string, body: { name: string; rights: RoleRights }) =>
    request<AccountRole>(`/api/roles/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteRole: (id: string) => request<void>(`/api/roles/${encodeURIComponent(id)}`, { method: "DELETE" }),
  /** The role of one account in one library; `null` gives back the account's own. */
  setLibraryRole: (libraryId: string, userId: string, roleId: string | null, remote = false) =>
    request<{ libraryId: string; userId: string; roleId: string | null }>(`/api/${remote ? "remote-libraries" : "libraries"}/${encodeURIComponent(libraryId)}/roles/${encodeURIComponent(userId)}`, { method: "PUT", body: JSON.stringify({ roleId }) }),
  setUserPassword: (id: string, password: string) =>
    request<UserAccount>(`/api/users/${encodeURIComponent(id)}/password`, { method: "PATCH", body: JSON.stringify({ password }) }),
  setUserPin: (id: string, pin: string | null) =>
    request<UserAccount>(`/api/users/${encodeURIComponent(id)}/pin`, { method: "PATCH", body: JSON.stringify({ pin }) }),
  setUserAvatar: (id: string, preset: string | null) =>
    request<{ avatar: Avatar | null }>(`/api/users/${encodeURIComponent(id)}/avatar`, {
      method: "PATCH",
      body: JSON.stringify({ preset }),
    }),
  uploadUserAvatar: (id: string, image: Blob) =>
    request<{ avatar: Avatar | null }>(`/api/users/${encodeURIComponent(id)}/avatar/image`, {
      method: "PUT",
      body: image,
      headers: { "content-type": image.type },
    }),
  deleteUser: (id: string) => request<void>(`/api/users/${encodeURIComponent(id)}`, { method: "DELETE" }),
  twoFactorRequirement: () => request<{ required: boolean }>("/api/users/two-factor-requirement"),
  setTwoFactorRequirement: (required: boolean) =>
    request<{ required: boolean }>("/api/users/two-factor-requirement", { method: "PUT", body: JSON.stringify({ required }) }),
  disableUserTwoFactor: (id: string) => request<UserAccount>(`/api/users/${encodeURIComponent(id)}/two-factor`, { method: "DELETE" }),
  disconnectUserTracker: (userId: string, provider: "trakt") =>
    request<void>(`/api/users/${encodeURIComponent(userId)}/trackers/${encodeURIComponent(provider)}`, { method: "DELETE" }),

  // Media-server administration. Every identifier travels percent-encoded; the remote
  // library and item ids stay opaque strings the interface never parses.
  mediaServers: () => request<{ connections: MediaServerConnection[]; keyConfigured: boolean; kinds?: MediaServerKindCapabilities[] }>("/api/media-servers"),
  createMediaServer: (body:
    | { provider: "jellyfin" | "emby"; name: string; baseUrl: string; allowLan: boolean; allowLoopback: boolean; username: string; password: string }
    | { provider: "plex"; name: string; pin: string; resource: number; connection: number; allowLan: boolean; allowLoopback: boolean }) =>
    request<MediaServerConnection>("/api/media-servers", { method: "POST", body: JSON.stringify(body), timeoutMs: 60_000 }),
  /** Starts a plex.tv sign-in. `create` is a new connection; `reauthenticate` is an existing one. */
  createPlexPin: (body: { purpose: "create" } | { purpose: "reauthenticate"; connectionId: string }, signal?: AbortSignal) =>
    request<PlexPin>("/api/media-servers/plex/pins", { method: "POST", body: JSON.stringify(body), signal }),
  plexPin: (handle: string, signal?: AbortSignal) =>
    request<PlexPinStatus>(`/api/media-servers/plex/pins/${encodeURIComponent(handle)}`, { signal }),
  /** What the connected account may change on its server. */
  mediaServerChanges: (id: string, signal?: AbortSignal) =>
    request<RemoteChangeRights>(`/api/media-servers/${encodeURIComponent(id)}/changes`, { signal }),
  updateMediaServer: (id: string, patch: { name?: string; enabled?: boolean; allowChanges?: boolean; marksFrom?: string | null }) =>
    request<MediaServerConnection>(`/api/media-servers/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  /** Removing a connection always revokes access now. Forgetting additionally drops the local
   *  history and favorites of every account; the remote server is never touched either way. */
  deleteMediaServer: (id: string, forget = false) =>
    request<void>(`/api/media-servers/${encodeURIComponent(id)}${forget ? "?forget=true" : ""}`, { method: "DELETE" }),
  reauthenticateMediaServer: (id: string, body: { username: string; password: string } | { pin: string; connection: number }) =>
    request<MediaServerConnection>(`/api/media-servers/${encodeURIComponent(id)}/reauthenticate`, { method: "POST", body: JSON.stringify(body), timeoutMs: 60_000 }),
  /** The provider libraries the stored account can currently see, for the attach picker. */
  discoverMediaServerLibraries: (id: string, signal?: AbortSignal) =>
    request<{ items: ProviderLibrary[] }>(`/api/media-servers/${encodeURIComponent(id)}/libraries`, { timeoutMs: 60_000, signal }),
  attachMediaServerLibrary: (id: string, body: { remoteId: string; name?: string; order?: number; showOnHome?: boolean; showInContinueWatching?: boolean }) =>
    request<AdminRemoteLibrary>(`/api/media-servers/${encodeURIComponent(id)}/libraries`, { method: "POST", body: JSON.stringify(body) }),
  /** Every attached library, disabled ones included: what the administrator list works on. */
  adminRemoteLibraries: () => request<{ libraries: AdminRemoteLibrary[] }>("/api/media-servers/libraries").then((answer) => answer.libraries),
  updateRemoteLibrary: (id: string, patch: { name?: string; enabled?: boolean; order?: number; showOnHome?: boolean; showInContinueWatching?: boolean; allowedUsers?: string[]; browseMode?: RemoteBrowseMode; mosaic?: boolean; showInFavorites?: boolean; showInSearch?: boolean; downloadLibraryId?: string | null; downloadSettings?: AddonDownloadSettings | null }) =>
    request<AdminRemoteLibrary>(`/api/remote-libraries/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  /** Says which local library holds the same files; the server compares them first. */
  linkRemoteLibrary: (id: string, libraryId: string | null) =>
    request<AdminRemoteLibrary>(`/api/remote-libraries/${encodeURIComponent(id)}/folder-link`, { method: "PUT", body: JSON.stringify({ libraryId }), timeoutMs: 120_000 }),
  /** Detaching a library revokes access now; forgetting also drops every account's local
   *  history and favorites for it. */
  deleteRemoteLibrary: (id: string, forget = false) =>
    request<void>(`/api/remote-libraries/${encodeURIComponent(id)}${forget ? "?forget=true" : ""}`, { method: "DELETE" }),
  /** The remote libraries this account may browse. No upstream call. */
  remoteLibraries: (options: { timeoutMs?: number; signal?: AbortSignal } = {}) =>
    request<{ libraries: RemoteLibrary[] }>("/api/remote-libraries", { timeoutMs: options.timeoutMs ?? 3_000, signal: options.signal })
      .then((answer) => answer.libraries),
  /** One library's own answer for a catalogue id; a library with no match answers an empty list.
   *  `nameHint` is the resolved catalogue title (a series name, never an episode's), carried only as
   *  the provider's supported name filter and sent as a `name` query when there is one. */
  remoteLibraryStreams: (libraryId: string, type: string, catalogId: string, signal?: AbortSignal, nameHint?: string) =>
    request<{ streams: Stream[] }>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/streams/${encodeURIComponent(type)}/${encodeURIComponent(catalogId)}${nameHint ? `?${q({ name: nameHint })}` : ""}`, { signal, timeoutMs: 8_000 })
      .then((answer) => answer.streams),
  /** This account's own remote favourites or Continue watching, already permission filtered. */
  remotePersonal: (filter: "favorites" | "resume", options: { skip?: number; limit?: number; signal?: AbortSignal } = {}) =>
    request<{ items: RemoteHomeCard[]; total: number; partial?: boolean }>(`/api/remote-libraries/personal?${q({ filter, skip: options.skip, limit: options.limit ?? 40 })}`, { signal: options.signal }),
  remoteItems: (libraryId: string, options: { limit?: number; cursor?: string; search?: string; type?: string; signal?: AbortSignal } = {}) =>
    request<RemoteItemPage>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items?${q({ limit: options.limit ?? 100, cursor: options.cursor, search: options.search, type: options.type })}`, { signal: options.signal }),
  /** One bounded page of a remote library or one folder inside it. `parentId` absent means the
   *  attached root; the cursor, search, sort and order all stay inside that same directory. */
  remoteBrowse: (libraryId: string, options: { parentId?: string; mode?: RemoteBrowseMode; limit?: number; cursor?: string; search?: string; type?: RemoteItemType; sort?: RemoteBrowseSort; order?: RemoteBrowseOrder; signal?: AbortSignal } = {}) =>
    request<RemoteItemPage>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/browse?${q({ parentId: options.parentId, mode: options.mode, limit: options.limit ?? 60, cursor: options.cursor, search: options.search, type: options.type, sort: options.sort, order: options.order })}`, { signal: options.signal }),
  /** What a tile draws for a library root or one folder: `mosaic`, one address the server
   *  composes and caches when more than one picture stands behind it, or `posters`, the single
   *  picture the folder carries itself. A library with mosaics off answers neither without
   *  touching the provider. `preferChildren` asks for the children's pictures rather than the
   *  root's own, which a root tile that stands for its films wants. */
  remotePreview: (libraryId: string, parentId?: string, signal?: AbortSignal, preferChildren = false) =>
    request<{ posters: string[]; mosaic?: string }>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/preview?${q({ parentId, artwork: preferChildren ? "children" : undefined })}`, { signal }),
  remoteItem: (libraryId: string, itemId: string, signal?: AbortSignal) =>
    request<{ item: RemoteItem; capabilities: RemoteItemPage["capabilities"] }>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}`, { signal }),
  remoteDeletion: (libraryId: string, itemId: string, signal?: AbortSignal) =>
    request<RemoteDeletion>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/deletion`, { method: "POST", signal, timeoutMs: 60_000 }),
  /** Never repeated on its own: the server says afterwards what became of the title. */
  deleteRemoteItem: (libraryId: string, itemId: string, body: { token: string; title?: string }) =>
    request<{ outcome: RemoteDeletionOutcome }>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/delete`, { method: "POST", body: JSON.stringify(body), timeoutMs: 120_000 }).then((answer) => answer.outcome),
  remoteMatches: (libraryId: string, itemId: string, body: { title: string; year?: number }, signal?: AbortSignal) =>
    request<RemoteMatches>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/matches`, { method: "POST", body: JSON.stringify(body), signal, timeoutMs: 90_000 }),
  matchRemoteItem: (libraryId: string, itemId: string, body: { token: string; id: string; join?: true }) =>
    request<RemoteMatchResult>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/match`, { method: "POST", body: JSON.stringify(body), timeoutMs: 120_000 }),
  refreshRemoteItem: (libraryId: string, itemId: string) =>
    request<{ outcome: "requested" }>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/refresh`, { method: "POST" }),
  remotePlacement: (libraryId: string, itemId: string, signal?: AbortSignal) =>
    request<RemotePlacement>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/placement`, { method: "POST", signal, timeoutMs: 60_000 }),
  moveRemoteItem: (libraryId: string, itemId: string, body: { paths: string[]; target: string }) =>
    request<{ id: string }>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/move`, { method: "POST", body: JSON.stringify(body), timeoutMs: 60_000 }),
  renameRemoteItem: (libraryId: string, itemId: string, body: { paths: string[]; name: string }) =>
    request<{ id: string }>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/rename`, { method: "POST", body: JSON.stringify(body), timeoutMs: 60_000 }),
  remoteEpisodes: (libraryId: string, itemId: string, options: { limit?: number; cursor?: string; signal?: AbortSignal } = {}) =>
    request<RemoteItemPage>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/episodes?${q({ limit: options.limit ?? 100, cursor: options.cursor })}`, { signal: options.signal }),
  /** Playable versions of a remote movie or episode; a source id is only ever sent to inspect and playback. */
  remoteSources: (libraryId: string, itemId: string, signal?: AbortSignal) =>
    request<{ streams: Stream[] }>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/sources`, { signal }).then((answer) => answer.streams),
  remoteState: (libraryId: string, itemId: string, signal?: AbortSignal) =>
    request<RemoteItemState>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/state`, { signal }),
  saveRemoteState: (libraryId: string, itemId: string, body: { position?: number; duration?: number; favorite?: boolean; watched?: boolean; rating?: number | null; mediaSourceId?: string; final?: true }) => {
    const save = reported(request<RemoteItemState>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/state`, { method: "PATCH", headers: partyHeader(), body: JSON.stringify(body) }));
    trackProgressSave(save);
    return save;
  },
  /** The page is going away: a keepalive PATCH outlives it, so the last position still lands. */
  saveRemoteStateOnUnload: (libraryId: string, itemId: string, body: { position?: number; duration?: number; mediaSourceId?: string; final?: true }) => {
    const url = `/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/state`;
    if (childBlocks("PATCH", url)) return;
    trackProgressSave(fetch(url, { method: "PATCH", keepalive: true, headers: { "content-type": "application/json", ...partyHeader() }, body: JSON.stringify(body) }));
  },
  reportRemotePlayback: (libraryId: string, itemId: string, body: { mediaSourceId: string; position: number; paused: boolean; event: "start" | "progress" | "stop"; playId?: string }) =>
    reported(request<void>(`/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/playing`, { method: "POST", headers: partyHeader(), body: JSON.stringify(body) })),
  reportRemotePlaybackOnUnload: (libraryId: string, itemId: string, body: { mediaSourceId: string; position: number; paused: boolean; event: "start" | "progress" | "stop"; playId?: string }) => {
    const url = `/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/playing`;
    if (childBlocks("POST", url)) return;
    void fetch(url, { method: "POST", keepalive: true, headers: { "content-type": "application/json", ...partyHeader() }, body: JSON.stringify(body) }).catch(() => undefined);
  },
};

const catalogueNumber = (value: unknown): number | undefined => {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value.slice(0, 4)) : NaN;
  return Number.isFinite(number) ? number : undefined;
};

const catalogueText = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

/** What the app is asked to keep for a title the server's download would be described by. */
export function mediaKeepRequest(
  media: Record<string, unknown>, source: KeepSource, spare: { title: string; videoId?: string; episodeTitle?: string },
): CatalogueKeepRequest {
  const kind = catalogueText(media.kind);
  const type = kind === "episode" || catalogueText(media.metaType) === "series" ? "series" : "movie";
  const id = catalogueText(media.id);
  const year = catalogueNumber(media.year), season = catalogueNumber(media.season), episode = catalogueNumber(media.episode);
  const videoId = spare.videoId ?? catalogueText(media.videoId)
    ?? (type === "series" && id && season !== undefined && episode !== undefined ? `${id}:${season}:${episode}` : id);
  const episodeTitle = spare.episodeTitle ?? catalogueText(media.episodeTitle);
  const poster = catalogueText(media.poster), background = catalogueText(media.background);
  const art = { ...(poster ? { poster } : {}), ...(background ? { background } : {}) };
  // An episode without a number has no place in its show, so it lies there as a video of its own.
  if ("remote" in source && source.remote && type === "series" && (season === undefined || episode === undefined)) {
    return catalogueKeepRequest({ type: "movie", title: [catalogueText(media.title) ?? spare.title, episodeTitle].filter(Boolean).join(" – "), ...art },
      { ...source, remote: { libraryId: source.remote.libraryId, itemId: source.remote.itemId } });
  }
  return catalogueKeepRequest({
    type,
    ...(id ? { id } : {}),
    ...(videoId ? { videoId } : {}),
    title: catalogueText(media.title) ?? spare.title,
    ...(year !== undefined ? { year } : {}),
    ...(season !== undefined ? { season } : {}),
    ...(episode !== undefined ? { episode } : {}),
    ...(episodeTitle ? { episodeTitle } : {}),
    ...art,
  }, source);
}

/** Hand the same-origin ticket to the browser so large files never pass through JavaScript memory. */
export async function saveToDevice(payload: {
  title?: string;
  stream?: Stream;
  media?: Record<string, unknown>;
  path?: string;
  videoId?: string;
  episodeTitle?: string;
  /** The media server's title it was chosen on. */
  remote?: KeepRemote;
}) {
  if (pocketTitles()) {
    if (payload.path) {
      keepInPocket([{ kind: "library", path: payload.path }]);
      return payload.path.split("/").at(-1)!;
    }
    if (!payload.stream) throw new Error("A stream or a library path is required.");
    if (payload.stream.localPath) {
      keepInPocket([{ kind: "library", path: payload.stream.localPath }]);
      return payload.stream.localPath.split("/").at(-1)!;
    }
    const request = mediaKeepRequest(payload.media ?? {}, { sourceId: payload.stream.sourceId, ...(payload.remote ? { remote: payload.remote } : {}) }, {
      title: payload.title ?? payload.stream.title ?? payload.stream.name ?? "Video",
      videoId: payload.videoId, episodeTitle: payload.episodeTitle,
    });
    keepInPocket([request]);
    return request.title;
  }
  const stream = payload.stream ?? (payload.path ? await api.librarySource(payload.path) : undefined);
  const prepared = await api.prepareDeviceDownload({ title: payload.title, stream, media: payload.media, path: payload.path });
  openTicket(prepared);
  return prepared.filename;
}

/** What to say once `saveToDevice` took a file of the library: the app also says where it will be found. */
export const savedText = (filename: string, viaServer = false) =>
  t(pocketTitles() ? "save.startedInApp" : viaServer ? "save.startedViaServer" : "save.started", { filename });

function openTicket({ url, filename }: { url: string; filename: string }): void {
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

/** The download has to be the log the viewer is looking at, filters and all. */
export const logDownloadUrl = (options: { tail?: number; level?: string; hours?: number; search?: string } = {}) => {
  const query = [
    options.tail ? `tail=${options.tail}` : "",
    options.level ? `level=${encodeURIComponent(options.level)}` : "",
    options.hours ? `hours=${options.hours}` : "",
    options.search ? `q=${encodeURIComponent(options.search)}` : "",
  ].filter(Boolean).join("&");
  return `/api/logs${query ? `?${query}` : ""}`;
};

/** The original of an ASS subtitle; `lang` as below. */
export const styledSubtitleUrl = (subtitleId: string, lang = "") =>
  `/api/subtitle/${encodeURIComponent(subtitleId)}?format=ass${lang ? `&lang=${encodeURIComponent(lang)}` : ""}`;

/** `lang` is the language the track is shown under: the server reads a file that is not
 *  Unicode in that language's code page. */
export const subtitleUrl = (subtitleId: string, offset = 0, delay = 0, lang = "", sync = 0, stretch = 1) => {
  const query = [
    offset ? `offset=${offset.toFixed(3)}` : "",
    delay ? `delay=${delay.toFixed(2)}` : "",
    lang ? `lang=${encodeURIComponent(lang)}` : "",
    sync ? `sync=${sync.toFixed(2)}` : "",
    stretch !== 1 ? `stretch=${stretch.toFixed(6)}` : "",
  ].filter(Boolean).join("&");
  return `/api/subtitle/${encodeURIComponent(subtitleId)}${query ? `?${query}` : ""}`;
};

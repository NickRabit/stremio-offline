import type { BackupSchedule } from "./instance-backup.js";
import { isDeepStrictEqual } from "node:util";
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AddonOrders, AddonRecord } from "./types.js";
import { hashPassword, type AuthState } from "./auth.js";
import { renameWithRetry } from "./fs-retry.js";
import { normalizeDownloadSettings } from "./naming.js";
import type { UiLanguage } from "./language.js";
import type { HomeLayout } from "./home.js";
import { newLibraryId, type DepartedLibrary, type LibraryRecord, type RootGrant } from "./libraries.js";
import { log } from "./logger.js";
import type { ProgressSeries } from "./progress-series.js";
import type { MediaConnectionRecord, RemoteLibraryRecord } from "./media-server-types.js";
import type { DownloadRules } from "./download-rules.js";
import type { SubtitleStyle } from "./subtitle-style.js";
import {
  buildTemplatePolicy,
  parseTemplateParameters,
  RULE_PRESETS,
  rulesForLegacyVariant,
  rulesForPreset,
  SOURCE_PROFILE_IDS,
  SOURCE_PROFILE_LIMIT,
  type ProviderPriorityParameters,
  type SourceProfileTemplate,
  type TravelParameters,
} from "./source-profiles.js";
import { checkNewPassword, claimLegacyData, emptyUserData, type EnvReset, envResetApplied, envResetPending, findUser, findUserById, type MigratableState, migrateUsers, newUserId, type UserData, type UserRecord } from "./users.js";
import type { AppDatabase, Statement } from "./storage/app-database.js";
import type { DownloadWindow } from "./api-types.js";
import { assignRoles, readRoles, sweepOverrides, type RoleRecord } from "./account-roles.js";
import { AppError } from "./errors.js";
import { desktopRecoveryKeyMatches } from "./desktop-recovery.js";
import { normalizeTwoFactor } from "./two-factor.js";
import {
  parseWatchedItemKey,
  watchedItemKey,
  type WatchedFloor,
  type WatchedItem,
  type WatchedKind,
} from "./watch-history.js";
import { removeAccountFromDevices, type DeviceAccounts } from "./device-accounts.js";
import type { RemoteQualitySetting, RemoteQualityTier } from "./remote-quality.js";

/** `state.json` shape version. 2 is the libraries shape, 3 the accounts one; a state
 *  without a version predates both and is migrated on the way in. */
export const SCHEMA_VERSION = 3;

export type EnvResetOutcome =
  | { outcome: "reset"; user: UserRecord; hadTwoFactor: boolean; cleanup?: PendingPolicyCleanup }
  | { outcome: "unknown-account" }
  | { outcome: "already-applied"; user: UserRecord };

const PERSONAL_MARKER = "domain.personal";
const PERSONAL_MAP_DOMAINS = ["progress", "watchedSeries", "watchedTitles", "watchlist", "titleStatus", "remoteMedia"] as const;
const PERSONAL_DOMAINS = [...PERSONAL_MAP_DOMAINS, "favorites"] as const;
const WATCH_DOMAINS = ["watched", "watchedFloors", "trackerOutbox"] as const;
type PersonalDomain = typeof PERSONAL_DOMAINS[number];
type PersonalMapDomain = typeof PERSONAL_MAP_DOMAINS[number];

/** The in-memory key of one row. JSON, not a separator: a map key may contain any character,
 *  NUL included, and splitting on a separator would merge two different keys into one. */
const personalKey = (userId: string, domain: PersonalDomain, key: string) =>
  JSON.stringify([userId, domain, key]);
const splitPersonalKey = (stored: string) => JSON.parse(stored) as [string, PersonalDomain, string];
/** One row change, as the state file journals it for a write that changes both files. */
type PersonalOp = [userId: string, domain: string, key: string, data: string | null];
const PERSONAL_JOURNAL = "personalPending";
const WATCH_MIGRATED_META = "watchHistory.migratedAt";
const LEGACY_PERSONAL_KEYS = ["favorites", "watchlist", "progress", "watchedSeries", "watchedTitles"] as const;
const WATCH_JOURNAL = "watchedPending";
const PERSONAL_INSERT = "INSERT INTO personal_rows (user_id, domain, key, data) VALUES (?, ?, ?, ?)";
const PERSONAL_UPSERT = "INSERT INTO personal_rows (user_id, domain, key, data) VALUES (?, ?, ?, ?) ON CONFLICT (user_id, domain, key) DO UPDATE SET data = excluded.data";
const PERSONAL_DELETE = "DELETE FROM personal_rows WHERE user_id = ? AND domain = ? AND key = ?";
const WATCH_ITEM_UPSERT = "INSERT INTO watched_items (user_id, kind, title_id, season, episode, played, plays, last_played, origin, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (user_id, kind, title_id, season, episode) DO UPDATE SET played = excluded.played, plays = excluded.plays, last_played = excluded.last_played, origin = excluded.origin, updated_at = excluded.updated_at";
const WATCH_ITEM_DELETE = "DELETE FROM watched_items WHERE user_id = ? AND kind = ? AND title_id = ? AND season = ? AND episode = ?";
const WATCH_FLOOR_UPSERT = "INSERT INTO watched_floors (user_id, title_id, season, episode, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (user_id, title_id) DO UPDATE SET season = excluded.season, episode = excluded.episode, at = excluded.at";
const WATCH_FLOOR_DELETE = "DELETE FROM watched_floors WHERE user_id = ? AND title_id = ?";
const TRACKER_OUTBOX_UPSERT = "INSERT INTO tracker_outbox (user_id, id, data) VALUES (?, ?, ?) ON CONFLICT (user_id, id) DO UPDATE SET data = excluded.data";
const TRACKER_OUTBOX_DELETE = "DELETE FROM tracker_outbox WHERE user_id = ? AND id = ?";
type WatchOp = [key: string, value: string | null];

type WatchKey =
  | ["item", string, WatchedKind, string, number, number]
  | ["floor", string, string]
  | ["outbox", string, string];

const parseWatchKey = (stored: string): WatchKey => {
  const value: unknown = JSON.parse(stored);
  if (!Array.isArray(value)) throw new Error("A watched row key is malformed.");
  if (value.length === 6 && value[0] === "item" && typeof value[1] === "string"
    && (value[2] === "movie" || value[2] === "episode") && typeof value[3] === "string"
    && Number.isInteger(value[4]) && Number.isInteger(value[5])) {
    return value as WatchKey;
  }
  if (value.length === 3 && value[0] === "floor" && typeof value[1] === "string" && typeof value[2] === "string") {
    return value as WatchKey;
  }
  if (value.length === 3 && value[0] === "outbox" && typeof value[1] === "string" && typeof value[2] === "string") {
    return value as WatchKey;
  }
  throw new Error("A watched row key is malformed.");
};

const validOutboxEntry = (value: unknown): boolean => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Record<string, unknown>;
  if (entry.provider !== "trakt" || (entry.kind !== "movie" && entry.kind !== "episode" && entry.kind !== "show")
    || !entry.ids || typeof entry.ids !== "object" || Array.isArray(entry.ids)
    || !Number.isInteger(entry.season) || !Number.isInteger(entry.episode)
    || (typeof entry.watchedAt !== "string" && entry.watchedAt !== "released")
    || typeof entry.queuedAt !== "string"
    || (entry.action !== undefined && entry.action !== "remove"
      && entry.action !== "watchlist-add" && entry.action !== "watchlist-remove")) return false;
  const watchlist = entry.action === "watchlist-add" || entry.action === "watchlist-remove";
  if (entry.kind === "show" && !watchlist) return false;
  if (watchlist && (entry.kind === "episode" || entry.season !== 0 || entry.episode !== 0)) return false;
  const ids = entry.ids as Record<string, unknown>;
  return (ids.imdb === undefined || (typeof ids.imdb === "string" && /^tt\d+$/.test(ids.imdb)))
    && (ids.tmdb === undefined || (Number.isInteger(ids.tmdb) && Number(ids.tmdb) >= 0))
    && (ids.imdb !== undefined || ids.tmdb !== undefined);
};

/** The shapes inside `UserData`. It keeps its maps opaque so the user model stays clear of
 *  the progress and library modules; they are pinned here, once, because both `index.ts` and
 *  the route modules read the same rows and two copies would drift apart in silence. */
/** `addonKey` is the add-on the title was starred from; older entries carry none. */
export type WatchlistEntry = { type: string; id: string; name: string; poster?: string; addedAt: string; addonKey?: string };
/** The media-server version a title's position was played from, so the detail can name it. */
export type RemoteProgressWriter = { libraryId: string; itemId: string; mediaSourceId: string };
export type StoredProgress = { position: number; duration: number; title: string; path?: string; poster?: string; addonKey?: string; series?: ProgressSeries; remote?: RemoteProgressWriter; stableKey?: string; updatedAt: string };
/** `ended`: the listing had nothing after this episode when it was last read. */
export type WatchedMarker = { name: string; poster?: string; addonKey?: string; season: number; episode: number; updatedAt: string; ended?: true };


export type TileSize = "compact" | "small" | "medium" | "large" | "xlarge";
export type TileShape = "poster" | "wide";
export type CatalogOpen = "panel" | "detail";
export type ResumeOpen = "detail" | "play";
export type StartView = "catalog" | "home" | "library";
/** Which segment the library root's shelf shows. */
export type LibraryShelf = "resume" | "episodes" | "favorites";
export type UpNextAt = "end" | "pct97" | "pct98" | "pct99" | "sec30" | "sec60" | "sec120" | "sec180";
export const UP_NEXT_AT: readonly UpNextAt[] = ["end", "pct97", "pct98", "pct99", "sec30", "sec60", "sec120", "sec180"];
export type StillWatching = "off" | "2" | "3" | "4" | "5";
export const STILL_WATCHING: readonly StillWatching[] = ["off", "2", "3", "4", "5"];
/** Settings that belong to the instance. Only an administrator changes these. */
export interface InstanceSettings {
  concurrentDownloads: number; parallelPerProvider: number;
  /** Connections one file is split across. Above one, each part is fetched over its own range request. */
  downloadSegments: number;
  /** Look up metadata for titles copied into the download folder without asking. */
  libraryAutoScan: boolean;
  /** Hold the library scan back while a file is downloading. Off by default: the scan
   *  only makes a few small addon calls, which no transfer notices. */
  libraryScanPauseOnDownload: boolean;
  /** Artwork is fetched by the server, so no provider ever sees the browser. */
  secureMode: boolean;
  /** What the server records. Left out, the container's LOG_LEVEL decides. */
  logLevel?: "DEBUG" | "INFO" | "WARN" | "ERROR";
  /** Hours between automatic addon manifest refreshes; 0 leaves it to the buttons. */
  addonRefreshHours: number;
  /** Local wall-clock hours during which new transfers may start. Absent means any time. */
  downloadWindow?: DownloadWindow;
  /** Shared cap for every queued transfer, in Mbit/s. Absent means no limit. */
  downloadSpeedLimitMbps?: number;
  /** Extra ranges that count as home. Absent means only private addresses do. */
  homeNetworks?: string[];
  /** Away-from-home resolution limit. Absent means no limit. */
  remoteQualityDefault?: RemoteQualityTier;
  /** Whether sources that exist only online, encrypted, may be played. Absent means no. */
  protectedPlayback?: boolean;
  /** Where a download lands when the addon rule names no library. An empty id falls
   *  back to the first enabled library of the kind, then to the first `mixed` one. */
  defaultMovieLibrary: string; defaultSeriesLibrary: string;
  /** Stored locally; never returned by GET /api/settings. */
  realDebridToken: string;
  /** Stored locally; never returned by GET /api/settings. */
  tmdbApiKey: string;
  /** Stored locally; never returned by GET /api/settings. */
  mdblistApiKey?: string;
  /** Public Trakt application id; an administrator's override wins over the shipped default. */
  traktClientId?: string;
  /** Administrators must enrol before they can use anything else. */
  requireAdminTwoFactor?: boolean;
  /** How often the server copies its own data aside. Absent means the default. */
  instanceBackup?: BackupSchedule;
}

/** Settings that belong to the person. Each user has their own. The keys are the ones
 *  `PERSONAL_SETTINGS` names in `users.ts`; a test holds the two lists together. */
export interface UserPrefs {
  uiLanguage: UiLanguage; audioLanguage: string; secondAudioLanguage: string; subtitleLanguage: string; secondSubtitleLanguage: string; downloadTitleLanguage: "ui" | string;
  mergeByName: boolean; streamSort: string; trackProgress: boolean; showResumeRow: boolean;
  tileSize: TileSize;
  catalogTileShape: TileShape; libraryTileShape: TileShape; favoritesTileShape: TileShape;
  resumeTileShape: TileShape; followingTileShape: TileShape; listsTileShape: TileShape; homeTileShape: TileShape; searchTileShape: TileShape;
  /** What selecting a film or series in the catalogue opens: the side panel with its sources, or the full detail. */
  catalogOpen: CatalogOpen;
  /** What selecting a Continue watching card does: open the title detail, or play from the saved position. */
  resumeOpen: ResumeOpen;
  /** The view the app opens on; the catalogue unless the person chose otherwise. */
  startView: StartView;
  /** The segment the library root's one shelf shows; Continue unless the person chose otherwise. */
  libraryShelf: LibraryShelf;
  /** When the next episode is offered: "end" (when playback ends), "pct97"/"pct98"/"pct99"
   *  (that share of the duration), or "sec30"/"sec60"/"sec120"/"sec180" (that long before the end). */
  upNextAt: UpNextAt;
  /** Skip intro and recap segments without asking. */
  skipSegmentsAuto: boolean;
  /** Measure subtitles against library audio and apply a confident correction. */
  subtitleAutoSync?: boolean;
  /** Ask in the player whether an audio track of an unnamed language is understood. */
  askUnderstood?: boolean;
  /** ASS and SSA subtitles drawn with their own fonts, colours and positions. */
  styledSubtitles?: boolean;
  /** Blur stills of episodes this account has not watched. */
  hideSpoilers: boolean;
  /** Show subtitles after a short skip back while they are off or hidden. */
  skipBackSubtitles: boolean;
  /** Keep the player's subtitle menu to the first and second subtitle languages. */
  subtitleMenuPreferredOnly: boolean;
  /** Ask whether anyone is still watching after this many automatic hand-overs. */
  stillWatching: StillWatching;
  /** How this account's subtitles look; absent means the player's original appearance. */
  subtitleStyle?: SubtitleStyle;
  /** The HDR-specific appearance; absent follows `subtitleStyle`. */
  subtitleStyleHdr?: SubtitleStyle;
  /** One account's own Home: the row order it placed, the rows it hid and the extra feeds it
   *  added. Absent means the instance's default Home. */
  homeLayout?: HomeLayout;
  /** The source profile one account prefers for a new download. Absent means no default. */
  downloadSourceProfile?: string;
  /** The source profile one account prefers for a new follow. Absent means no default. */
  followSourceProfile?: string;
  /** Rules that rank and label playback sources; absent means the balanced preset. */
  defaultRulesProfileId?: string;
  /** Away-from-home resolution limit; absent inherits the instance default. */
  remoteQuality?: RemoteQualitySetting;
  /** Away-from-home source order; absent means the same order as at home. */
  streamSortAway?: string;
}

/** The flat shape of the settings file and of the settings backup: the instance's half and
 *  one person's half in one object. GET /api/settings answers with it, and no part of the
 *  server stores it that way. */
export type Settings = InstanceSettings & UserPrefs;

export type PublicSettings = Omit<InstanceSettings, "realDebridToken" | "tmdbApiKey" | "mdblistApiKey"> & {
  realDebridConfigured: boolean;
  tmdbConfigured: boolean;
  mdblistConfigured: boolean;
};

export function publicSettings(settings: InstanceSettings): PublicSettings {
  const { realDebridToken: token, tmdbApiKey: apiKey, mdblistApiKey: mdblistKey, ...rest } = settings;
  return {
    ...rest,
    realDebridConfigured: Boolean(token),
    tmdbConfigured: Boolean(apiKey),
    mdblistConfigured: Boolean(mdblistKey),
  };
}

/** The instance half an ordinary account is answered with, and the only part of it the
 *  ordinary interface behaves on: `secureMode` decides whether a trailer is framed or opens
 *  in a new tab, and `realDebridConfigured` whether torrent sources are offered at all.
 *  Everything else -- how the instance downloads, what it scans and when, which providers it
 *  holds a token for, where a download lands -- is the operator's business and says more
 *  about the host than an account has any reason to learn. An allow-list on purpose: an
 *  instance key added later stays hidden until somebody decides otherwise. */
export type MemberSettings = Pick<PublicSettings, "secureMode" | "realDebridConfigured">;

export const memberSettings = (settings: PublicSettings): MemberSettings =>
  ({ secureMode: settings.secureMode, realDebridConfigured: settings.realDebridConfigured });

export interface StoredSourceProfile {
  id: string;
  revision: number;
  template: SourceProfileTemplate;
  nameKey?: string;
  name?: string;
  parameters?: DownloadRules | TravelParameters | ProviderPriorityParameters;
  createdAt: string;
  updatedAt: string;
}

/** Code sign-ins whose factor was spent but whose success row may not be in SQLite yet. */
export interface PendingSignIn {
  recovery?: { hash: string; secretTag: string };
  /** Issuance id; also the history event id of the success row. */
  id: string;
  userId: string;
  /** Epoch milliseconds of the spend. */
  at: number;
  /** Canonical client address when resolved, otherwise absent. */
  source?: string;
  /** A device description, never the raw user agent. */
  device: string;
}

export const PENDING_SIGN_IN_CAP = 64;

/** Policy cleanups a recovery committed in state.json but SQLite may not have applied yet. */
export interface PendingPolicyCleanup {
  id: string;
  scope: { kind: "all" } | { kind: "account"; id: string };
  at: string;
}

export interface State { schemaVersion?: number;
  /** The configured libraries, in display order. A migrated install has exactly one. */
  libraries?: LibraryRecord[];
  /** Roots the person at the keyboard granted. The operator's `LIBRARY_ROOTS` are rebuilt
   *  from the environment on every boot and never stored. */
  grants?: RootGrant[];
  /** Libraries removed without forgetting, so a folder added again keeps what it remembers. */
  departed?: DepartedLibrary[];
  addons: AddonRecord[];
  /** Optional catalog and search orders; absent means both follow the streams order. */
  addonOrders?: AddonOrders;
  /** The instance's half of the settings; a person's half lives under `userData`. */
  settings: InstanceSettings;
  defaultsInstalled: boolean;
  /** The accounts. A migrated install has exactly one: the administrator. */
  users?: UserRecord[];
  /** The roles an administrator made; the built-in ones are code. */
  roles?: RoleRecord[];
  /** One record per user: the personal settings and the personal maps. */
  userData?: Record<string, UserData>;
  deviceAccounts?: DeviceAccounts;
  legacySeeds?: Record<string, { activeUserId: string; userIds: string[]; until: number }>;
  deviceAccountsMigratedAt?: string;
  /** The `ADMIN_PASSWORD_RESET` value the server last acted on. */
  envReset?: EnvReset;
  /** The account object from before there was a list of accounts. `load()` migrates it
   *  away; the only one left behind is the default admin/admin, which boot throws out. */
  auth?: AuthState;
  /** When the addon manifests were last refreshed in the background. */
  addonsRefreshedAt?: string;
  /** Remote media-server connections, stored apart from the filesystem libraries so every
   *  `libraries()` consumer keeps its local-only contract. */
  mediaConnections?: MediaConnectionRecord[];
  /** Remote libraries attached to those connections. */
  remoteLibraries?: RemoteLibraryRecord[];
  sourceProfiles?: StoredSourceProfile[];
  deletedSourceProfileIds?: string[];
  /** Secret-vault references whose ciphertext file is waiting to be deleted. Internal
   *  only: it never leaves the process except as a store write, and never names a token. */
  mediaSecretCleanup?: string[];
  /** Code sign-ins whose factor was spent but whose success row may not be in SQLite yet. */
  pendingSignIns?: PendingSignIn[];
  /** Policy cleanups a recovery committed in state.json but SQLite may not have applied yet. */
  pendingPolicyCleanups?: PendingPolicyCleanup[];
  /** Set after the legacy watched maps have become rows and floors. */
  watchHistoryMigratedAt?: string }
const baseInstanceSettings: InstanceSettings = { concurrentDownloads: 1, parallelPerProvider: 1, downloadSegments: 2, libraryAutoScan: true, libraryScanPauseOnDownload: false, secureMode: true, addonRefreshHours: 24, defaultMovieLibrary: "", defaultSeriesLibrary: "", realDebridToken: "", tmdbApiKey: "" };
const basePrefs: UserPrefs = { uiLanguage: "en", audioLanguage: "en", secondAudioLanguage: "en", subtitleLanguage: "en", secondSubtitleLanguage: "en", downloadTitleLanguage: "ui", mergeByName: true, streamSort: "recommended", trackProgress: true, showResumeRow: true, tileSize: "medium", catalogOpen: "panel", resumeOpen: "detail", catalogTileShape: "poster", libraryTileShape: "poster", favoritesTileShape: "poster", resumeTileShape: "poster", followingTileShape: "poster", listsTileShape: "poster", homeTileShape: "wide", searchTileShape: "poster", startView: "home", libraryShelf: "resume", upNextAt: "end", skipSegmentsAuto: false, hideSpoilers: false, skipBackSubtitles: true, subtitleMenuPreferredOnly: false, stillWatching: "3" };

/** A fresh install starts with the one library the download directory has always been,
 *  so it never runs the migration an upgrade needs. */
const initialState = (downloadDir: string): State => ({
  schemaVersion: SCHEMA_VERSION,
  libraries: [{
    id: newLibraryId(), name: path.basename(downloadDir) || "Library", type: "mixed", root: downloadDir,
    enabled: true, order: 0, addedAt: new Date().toISOString(), writeArtwork: false,
  }],
  addons: [],
  settings: structuredClone(baseInstanceSettings),
  defaultsInstalled: false,
});

/** Settings written before the interface spoke anything but Czech. Defaulting them
 *  to the new English default would flip a running install on upgrade. */
function migrate(loaded?: Partial<Settings>): Partial<Settings> | undefined {
  if (!loaded || loaded.uiLanguage) return loaded;
  return { ...loaded, uiLanguage: "cs" };
}

export const defaultInstanceSettings = (): InstanceSettings => structuredClone(baseInstanceSettings);

export const defaultPrefs = (): UserPrefs => structuredClone(basePrefs);

/** The flat default the settings backup falls back to, both halves in one object. */
export const defaultSettings = (): Settings => ({ ...defaultInstanceSettings(), ...defaultPrefs() });

export const appendPendingSignIn = (state: State, pending: PendingSignIn): void => {
  state.pendingSignIns = [...(state.pendingSignIns ?? []), pending].slice(-PENDING_SIGN_IN_CAP);
};

/** The pieces a test replaces: the writer is here so one particular save can be made to fail
 *  while the writes around it still land. */
export interface StoreHooks {
  writeState?: (file: string, data: string) => Promise<void>;
}

export class Store {
  private state: State;
  private loaded = false;
  private database?: AppDatabase;
  private persistedRows = new Map<string, string>();
  private persistedWatchRows = new Map<string, string>();
  private persistedCold?: string;
  private coldStripPending = false;
  /** Whether the hot personal data is persisted as rows. Only after an import or a marker load;
   *  until then (JSON mode, or a first start that found no state.json) state.json holds it. */
  private personalActive = false;
  /** No import marker yet (a first start, or pre-accounts data waiting to be claimed): the first
   *  write that names an account and holds no unclaimed data imports the personal rows at once,
   *  so a new install does not wait for a restart. */
  private importOnFirstWrite = false;
  /** Whether a real `state.json` has been read or written successfully in this process.
   *  Startup reconciliation that deletes files must not run off a swallowed ENOENT. */
  private persisted = false;
  /** Whether a loaded or saved state actually carried the media-server fields. A legacy
   *  state from before those existed must not authorize deleting a newer vault. */
  private mediaState = false;
  private readonly dataDir: string;
  private readonly filename: string;
  private readonly downloadDir: string;
  private readonly writeState: (file: string, data: string) => Promise<void>;
  private deferredTimer?: NodeJS.Timeout;
  private deferredDueAt?: number;
  private deferredPending = false;
  private deferredRevision = 0;
  private deferredDelayMs = 60_000;
  constructor(dataDir = process.env.DATA_DIR ?? "/data", downloadDir = process.env.DOWNLOAD_DIR ?? "/downloads", hooks: StoreHooks = {}) {
    this.dataDir = dataDir;
    this.filename = path.join(dataDir, "state.json");
    this.downloadDir = downloadDir;
    this.writeState = hooks.writeState ?? ((file, data) => writeFile(file, data, { mode: 0o600 }));
    this.state = initialState(downloadDir);
  }
  attachDatabase(database: AppDatabase): void {
    if (this.loaded) throw new Error("The store database must be attached before load.");
    this.database = database;
  }
  async load() {
    this.loaded = true;
    await mkdir(path.dirname(this.filename), { recursive: true });
    let sourceProfilesChanged = false;
    let rolesReplaced = false;
    let raw: string | undefined;
    try {
      raw = await readFile(this.filename, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (raw !== undefined) {
      const loaded = JSON.parse(raw) as Partial<State>;
      this.persisted = true;
      this.mediaState = Object.prototype.hasOwnProperty.call(loaded, "mediaConnections")
        || Object.prototype.hasOwnProperty.call(loaded, "mediaSecretCleanup");
      const fresh = initialState(this.downloadDir);
      // `migrate` answers Czech for a state written before the interface spoke anything else.
      // A state that already has users is past that point: the language is the person's and
      // the instance settings carry none, so reading them as a pre-i18n install would put a
      // stray personal key back on the instance on every boot.
      const storedSettings = loaded.users ? loaded.settings : migrate(loaded.settings);
      this.state = { ...fresh, ...loaded, settings: { ...fresh.settings, ...storedSettings } };
      this.state.pendingSignIns = Array.isArray(this.state.pendingSignIns)
        ? this.state.pendingSignIns.slice(-PENDING_SIGN_IN_CAP)
        : undefined;
      this.state.pendingPolicyCleanups = Array.isArray(this.state.pendingPolicyCleanups)
        ? this.state.pendingPolicyCleanups
        : undefined;
      if (!this.state.libraries?.length) this.state.libraries = fresh.libraries;
      this.state.addons = this.state.addons.map((addon) => ({ ...addon, globalSearch: addon.globalSearch !== false, downloadSettings: normalizeDownloadSettings(addon.downloadSettings) }));
      sourceProfilesChanged = this.normalizeSourceProfiles();
      // After `migrate`, which still reads the personal keys off the flat settings object.
      // The cast is that moment: on disk the settings are both halves in one object.
      const migration = migrateUsers(this.state as unknown as MigratableState);
      if (this.state.users) {
        this.state.users = this.state.users.map((user) => {
          const twoFactor = normalizeTwoFactor(user.twoFactor);
          if (twoFactor) return { ...user, twoFactor };
          const { twoFactor: _removed, ...rest } = user;
          return rest;
        });
        if (this.state.roles !== undefined) this.state.roles = readRoles(this.state.roles);
        const roles = assignRoles(this.state.users, this.state.roles);
        this.state.users = roles.users;
        const local = sweepOverrides(this.state.libraries ?? [], this.state.users, (library) => library.visibleTo ?? []);
        if (local.changed) this.state.libraries = local.libraries;
        const remote = sweepOverrides(this.state.remoteLibraries ?? [], this.state.users, (library) => library.allowedUsers ?? []);
        if (remote.changed) this.state.remoteLibraries = remote.libraries;
        rolesReplaced = roles.replaced.length > 0 || local.changed || remote.changed;
        if (roles.replaced.length) {
          log("WARN", "Account roles did not match the stored download permissions and were taken from them", { userIds: roles.replaced });
        }
      }
      // A replaced role is written at once: left on disk, an older server could edit the account
      // back into the shape that matches it.
      if (migration.migrated || sourceProfilesChanged || rolesReplaced) {
        if (migration.migrated) {
          log("INFO", "The account was moved into the list of users", { userId: migration.userId });
        }
        // Written out now. The old shape stays readable for one release, and leaving it on
        // disk would mean the next boot migrating an account whose sessions are already
        // keyed by an id the file does not have.
        // This runs before the personal rows are imported: a pre-accounts file mints a new
        // random account id on every boot until this write lands, so rows imported first would
        // be keyed by an id the next boot no longer knows.
        await this.update(() => {});
      }
      const personalLoad = this.database ? await this.loadPersonalRows() : undefined;
      if (personalLoad === "import") await this.writePersisted(true);
      await this.migrateWatchHistory();
    } else {
      this.normalizeSourceProfiles();
      // No state.json was read. With no import marker this is a first start: nothing is imported
      // and no marker is written, so the personal data stays in state.json until a later start
      // finds the file and imports it. With a marker, the file has gone missing while the rows
      // still hold somebody's data: the start stops (see below) and nothing is deleted.
      if (this.database) {
        const marker = await this.database.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [PERSONAL_MARKER]);
        if (!marker) this.importOnFirstWrite = true;
        if (marker) {
          // Carrying on would start with no accounts at all, and an install with no accounts
          // offers first-run setup: anybody who reached it would create a new administrator.
          // The rows say this install had accounts, so the start stops until the file is back.
          const held = await this.database.get<{ n: number }>("SELECT count(DISTINCT user_id) AS n FROM personal_rows");
          log("ERROR", "state.json is missing while application.sqlite holds the data of existing accounts; restore state.json from a backup or from migration-backup/ and start again", {
            accounts: held?.n ?? 0,
          });
          throw new Error("state.json is missing while application.sqlite holds existing accounts. Restore state.json from a backup or from migration-backup/ and start again.");
        }
      }
    }
  }
  addons() { return this.state.addons; }
  addonOrders(): AddonOrders | undefined { return this.state.addonOrders; }
  settings() { return this.state.settings; }
  /** One person's settings over the defaults. A read with no request in hand -- a
   *  background refresh or the scan -- has no user to speak for and answers the defaults. */
  prefs(userId: string | undefined): UserPrefs {
    if (!userId) return defaultPrefs();
    const stored = this.state.userData?.[userId]?.prefs as Partial<UserPrefs> | undefined;
    const prefs = { ...defaultPrefs(), ...stored };
    if (stored?.tileSize === undefined) {
      const previous = (stored as Record<string, unknown> | undefined)?.libraryTileSize ?? (stored as Record<string, unknown> | undefined)?.catalogTileSize;
      if (previous === "compact" || previous === "small" || previous === "medium" || previous === "large" || previous === "xlarge") prefs.tileSize = previous;
    }
    delete (prefs as Record<string, unknown>).catalogTileSize;
    delete (prefs as Record<string, unknown>).libraryTileSize;
    delete (prefs as Record<string, unknown>).favoritesTileSize;
    delete (prefs as Record<string, unknown>).resumeTileSize;
    delete (prefs as Record<string, unknown>).followingTileSize;
    if (stored?.favoritesTileShape === undefined) prefs.favoritesTileShape = stored?.libraryTileShape ?? prefs.favoritesTileShape;
    if (stored?.resumeTileShape === undefined) prefs.resumeTileShape = stored?.libraryTileShape ?? prefs.resumeTileShape;
    if (stored?.followingTileShape === undefined) prefs.followingTileShape = stored?.libraryTileShape ?? prefs.followingTileShape;
    return prefs;
  }
  /** One person's data. A user nothing was written for yet answers the empty shape. */
  userData(userId: string): UserData { return this.state.userData?.[userId] ?? emptyUserData(); }
  users() { return this.state.users ?? []; }
  roles(): RoleRecord[] { return this.state.roles ?? []; }
  deviceAccounts() { return this.state.deviceAccounts ?? {}; }
  legacySeeds() { return this.state.legacySeeds ?? {}; }
  deviceAccountsMigratedAt() { return this.state.deviceAccountsMigratedAt; }
  envReset() { return this.state.envReset; }
  /** The operator's password reset, applied only when the environment names a user and the
   *  value differs from the one this state acted on last, unless a manual recovery forces it. */
  async resetPasswordFromEnv(
    username: string | undefined,
    password: string,
    options?: { force?: boolean; recoveryKey?: string; policyCleanup?: boolean },
  ): Promise<EnvResetOutcome> {
    const target = findUser(this.users(), username ?? "");
    if (!target) return { outcome: "unknown-account" };
    if (!options?.force && !await envResetPending(this.envReset(), target.id, password)) {
      return { outcome: "already-applied", user: target };
    }
    const passwordHash = await hashPassword(password);
    let outcome: EnvResetOutcome | undefined;
    await this.update((state) => {
      const live = findUserById(state.users ?? [], target.id);
      if (!live) {
        outcome = { outcome: "unknown-account" };
        return false;
      }
      if (options?.force) {
        if (live.child || live.disabled || !options.recoveryKey || !desktopRecoveryKeyMatches(live.desktopRecoveryKey?.digest, options.recoveryKey)) {
          throw new AppError("The recovery key is invalid.", "err.desktopRecoveryInvalidKey", 400);
        }
      }
      const cleanup = options?.policyCleanup
        ? {
          id: randomUUID(),
          scope: !options.force || live.role === "admin"
            ? { kind: "all" as const }
            : { kind: "account" as const, id: live.id },
          at: new Date().toISOString(),
        }
        : undefined;
      if (cleanup) state.pendingPolicyCleanups = [...(state.pendingPolicyCleanups ?? []), cleanup];
      outcome = { outcome: "reset", user: live, hadTwoFactor: Boolean(live.twoFactor), ...(cleanup ? { cleanup } : {}) };
      state.users = (state.users ?? []).map((user) => {
        if (user.id !== target.id) return user;
        checkNewPassword(password, user.role);
        const { twoFactor: _removed, desktopRecoveryKey: _recoveryKey, ...rest } = user;
        return {
          ...rest,
          ...(rest.unlock === "none" ? { unlock: "password" as const } : {}),
          passwordHash,
          secret: randomBytes(32).toString("hex"),
          mustChangePassword: false,
          revoked: {},
        };
      });
      removeAccountFromDevices(state, target.id, Date.now());
      if (!options?.force) state.envReset = envResetApplied(target.id, passwordHash);
    });
    return outcome ?? { outcome: "unknown-account" };
  }

  /** An install configured only with `ADMIN_USERNAME` / `ADMIN_PASSWORD` never created a
   *  stored account, so after accounts there is nobody for a session to name and nobody to
   *  own a row. It is a working install and must not be sent to the setup screen, so the
   *  credentials it already has become a real administrator on the first boot. From then on
   *  it is indistinguishable from any other install and the variables can be removed.
   *
   *  `envReset` is deliberately not written: it tracks `ADMIN_PASSWORD_RESET`, a different
   *  variable, and an explicit recovery must still fire against the account created here. */
  async adoptEnvCredentials(credentials: { username: string; password: string } | undefined): Promise<UserRecord | undefined> {
    if (!credentials || this.users().length) return undefined;
    const record: UserRecord = {
      id: newUserId(),
      username: credentials.username,
      passwordHash: await hashPassword(credentials.password),
      secret: randomBytes(32).toString("hex"),
      role: "admin",
      createdAt: new Date().toISOString(),
      permissions: { downloadToLibrary: true, downloadToDevice: true },
      roleId: "downloader",
      permissionsVersion: 0,
    };
    // Whatever the install already had is this account's: an install running on the variables
    // alone has no `auth` block, so `migrateUsers` never ran and its favourites, history and
    // language are still at the top level in the shape that predates accounts.
    await this.update((state) => {
      state.users = [record];
      claimLegacyData(state as unknown as MigratableState, record.id);
      state.schemaVersion = 3;
    });
    return record;
  }
  defaultsInstalled() { return this.state.defaultsInstalled; }
  addonsRefreshedAt() { return this.state.addonsRefreshedAt; }
  /** The pre-accounts account object, read once at boot to throw it out. */
  auth() { return this.state.auth; }
  libraries() { return this.state.libraries ?? []; }
  mediaConnections(): MediaConnectionRecord[] { return structuredClone(this.state.mediaConnections ?? []); }
  remoteLibraries(): RemoteLibraryRecord[] { return structuredClone(this.state.remoteLibraries ?? []); }
  sourceProfiles(): readonly StoredSourceProfile[] { return this.state.sourceProfiles ?? []; }
  deletedSourceProfileIds(): readonly string[] { return this.state.deletedSourceProfileIds ?? []; }
  mediaSecretCleanup(): string[] { return [...(this.state.mediaSecretCleanup ?? [])]; }
  /** True once a state file has actually been read or written here. A missing or corrupt
   *  file leaves it false, so a reconciliation step must not treat an empty in-memory state
   *  as proof that the vault's files are orphans. */
  hasPersistedState(): boolean { return this.persisted; }
  /** True once a state that owned `mediaConnections` or `mediaSecretCleanup` was read or
   *  written. The in-memory default that has neither is not proof that the vault is orphaned. */
  hasMediaServerState(): boolean { return this.mediaState; }
  get watchHistoryActive(): boolean { return Boolean(this.database) && this.personalActive; }
  pendingSignIns() { return this.state.pendingSignIns ?? []; }
  pendingPolicyCleanups() { return this.state.pendingPolicyCleanups ?? []; }
  grants() { return this.state.grants ?? []; }
  departed() { return this.state.departed ?? []; }
  private personalRows(): Map<string, string> {
    const rows = new Map<string, string>();
    for (const [userId, data] of Object.entries(this.state.userData ?? {})) {
      for (const domain of PERSONAL_MAP_DOMAINS) {
        const values = data[domain] as Record<string, unknown> | undefined;
        for (const [key, value] of Object.entries(values ?? {})) {
          rows.set(personalKey(userId, domain, key), JSON.stringify(value) ?? "null");
        }
      }
      rows.set(personalKey(userId, "favorites", ""), JSON.stringify(data.favorites ?? []));
    }
    return rows;
  }
  private watchRows(): Map<string, string> {
    const rows = new Map<string, string>();
    for (const [userId, data] of Object.entries(this.state.userData ?? {})) {
      for (const [key, value] of Object.entries(data.watched ?? {})) {
        const target = parseWatchedItemKey(key);
        const item = value as WatchedItem;
        rows.set(
          JSON.stringify(["item", userId, target.kind, target.titleId, target.season, target.episode]),
          JSON.stringify([item.played, item.plays, item.lastPlayed ?? null, item.origin, item.updatedAt]),
        );
      }
      for (const [titleId, value] of Object.entries(data.watchedFloors ?? {})) {
        const floor = value as WatchedFloor;
        rows.set(JSON.stringify(["floor", userId, titleId]), JSON.stringify([floor.season, floor.episode, floor.at]));
      }
      for (const [id, value] of Object.entries(data.trackerOutbox ?? {})) {
        rows.set(JSON.stringify(["outbox", userId, id]), JSON.stringify(value));
      }
    }
    return rows;
  }
  private watchStatements(ops: readonly WatchOp[]): Statement[] {
    return ops.map(([key, value]) => {
      const parsed = parseWatchKey(key);
      if (parsed[0] === "item") {
        const [, userId, kind, titleId, season, episode] = parsed;
        if (value === null) return { sql: WATCH_ITEM_DELETE, params: [userId, kind, titleId, season, episode] };
        const item = JSON.parse(value) as unknown;
        if (!Array.isArray(item) || item.length !== 5 || (item[0] !== 0 && item[0] !== 1)
          || !Number.isInteger(item[1]) || (item[2] !== null && typeof item[2] !== "string")
          || typeof item[3] !== "string" || typeof item[4] !== "string") {
          throw new Error("A watched item row is malformed.");
        }
        return {
          sql: WATCH_ITEM_UPSERT,
          params: [userId, kind, titleId, season, episode, item[0], item[1], item[2], item[3], item[4]],
        };
      }
      if (parsed[0] === "floor") {
        const [, userId, titleId] = parsed;
        if (value === null) return { sql: WATCH_FLOOR_DELETE, params: [userId, titleId] };
        const floor = JSON.parse(value) as unknown;
        if (!Array.isArray(floor) || floor.length !== 3 || !Number.isInteger(floor[0])
          || !Number.isInteger(floor[1]) || typeof floor[2] !== "string") {
          throw new Error("A watched floor row is malformed.");
        }
        return { sql: WATCH_FLOOR_UPSERT, params: [userId, titleId, floor[0], floor[1], floor[2]] };
      }
      const [, userId, id] = parsed;
      if (value === null) return { sql: TRACKER_OUTBOX_DELETE, params: [userId, id] };
      const entry = JSON.parse(value) as unknown;
      if (!validOutboxEntry(entry)) throw new Error("A tracker outbox row is malformed.");
      return { sql: TRACKER_OUTBOX_UPSERT, params: [userId, id, value] };
    });
  }
  private coldJson(): string {
    const userData = Object.fromEntries(Object.entries(this.state.userData ?? {}).map(([userId, data]) => {
      const copy = { ...data };
      for (const domain of PERSONAL_DOMAINS) delete copy[domain];
      for (const domain of WATCH_DOMAINS) delete copy[domain];
      return [userId, copy];
    }));
    const state = this.state.userData === undefined ? { ...this.state } : { ...this.state, userData };
    delete (state as unknown as Record<string, unknown>)[PERSONAL_JOURNAL];
    delete (state as unknown as Record<string, unknown>)[WATCH_JOURNAL];
    return JSON.stringify(state, null, 2);
  }
  private async loadPersonalRows(): Promise<"import" | undefined> {
    const database = this.database!;
    const marker = await database.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [PERSONAL_MARKER]);
    if (!marker) {
      // Personal data still kept at the top level, from before accounts, belongs to no account
      // yet: the first sign-in or the environment credentials claim it later. Importing now and
      // claiming afterwards would move it out of state.json and into rows in two writes, and a
      // failure between them would lose it. It stays in state.json until a start that finds it
      // claimed.
      const legacy = this.state as unknown as MigratableState;
      if (LEGACY_PERSONAL_KEYS.some((key) => Object.prototype.hasOwnProperty.call(legacy, key))) {
        this.importOnFirstWrite = true;
        return undefined;
      }
      return await this.importPersonalRows();
    }

    // A write that changed both files journals its row changes in state.json first. Found here,
    // the process stopped before the rows landed: they are applied now (upserts and deletes are
    // idempotent, so a journal whose rows did land is harmless) and the next write drops it.
    const journal = (this.state as unknown as Record<string, unknown>)[PERSONAL_JOURNAL];
    let journalReplayed = false;
    if (journal !== undefined) {
      if (!Array.isArray(journal) || journal.some((op) => !Array.isArray(op) || op.length !== 4
        || typeof op[0] !== "string" || typeof op[1] !== "string" || typeof op[2] !== "string"
        || (op[3] !== null && typeof op[3] !== "string")
        || !(PERSONAL_DOMAINS as readonly string[]).includes(op[1]))) {
        throw new Error("The pending personal changes in state.json are malformed.");
      }
      const ops = journal as PersonalOp[];
      if (ops.length) {
        await database.batch(ops.map(([userId, domain, key, data]) => data === null
          ? { sql: PERSONAL_DELETE, params: [userId, domain, key] }
          : { sql: PERSONAL_UPSERT, params: [userId, domain, key, data] }));
      }
      delete (this.state as unknown as Record<string, unknown>)[PERSONAL_JOURNAL];
      journalReplayed = true;
    }
    const watchJournal = (this.state as unknown as Record<string, unknown>)[WATCH_JOURNAL];
    let watchJournalReplayed = false;
    if (watchJournal !== undefined) {
      const valid = Array.isArray(watchJournal) && watchJournal.every((op) => {
        if (!Array.isArray(op) || op.length !== 2 || typeof op[0] !== "string"
          || (op[1] !== null && typeof op[1] !== "string")) return false;
        try {
          parseWatchKey(op[0]);
          return true;
        } catch {
          return false;
        }
      });
      if (!valid) throw new Error("The pending watched changes in state.json are malformed.");
      const ops = watchJournal as WatchOp[];
      if (ops.length) await database.batch(this.watchStatements(ops));
      delete (this.state as unknown as Record<string, unknown>)[WATCH_JOURNAL];
      watchJournalReplayed = true;
    }
    // The key is read as bytes: node:sqlite returns TEXT only up to its first NUL, and a map key
    // may hold one, so two different keys would come back as the same string.
    const raw = await database.all<{ user_id: string; domain: string; key: Uint8Array | string; data: string }>(
      "SELECT user_id, domain, CAST(key AS BLOB) AS key, data FROM personal_rows ORDER BY user_id, domain, key",
    );
    // ignoreBOM: a leading U+FEFF is part of the key, not a byte-order mark to drop.
    const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    const stored = raw.map((row) => ({
      ...row,
      key: typeof row.key === "string" ? row.key : utf8.decode(row.key),
    }));
    const users = this.state.userData ?? {};
    const known = new Set(Object.keys(users));
    const itemRows = await database.all<{
      user_id: string;
      kind: string;
      title_id: string;
      season: number;
      episode: number;
      played: number;
      plays: number;
      last_played: string | null;
      origin: string;
      updated_at: string;
    }>("SELECT user_id, kind, title_id, season, episode, played, plays, last_played, origin, updated_at FROM watched_items ORDER BY user_id, kind, title_id, season, episode");
    const floorRows = await database.all<{
      user_id: string;
      title_id: string;
      season: number;
      episode: number;
      at: string;
    }>("SELECT user_id, title_id, season, episode, at FROM watched_floors ORDER BY user_id, title_id");
    const outboxRows = await database.all<{
      user_id: string;
      id: string;
      data: string;
    }>("SELECT user_id, id, data FROM tracker_outbox ORDER BY user_id, id");
    const watchedByUser = new Map<string, Record<string, WatchedItem>>();
    const floorsByUser = new Map<string, Record<string, WatchedFloor>>();
    const outboxByUser = new Map<string, Record<string, unknown>>();
    this.persistedWatchRows = new Map();
    for (const row of itemRows) {
      if (!known.has(row.user_id)) continue;
      const key = watchedItemKey(row.kind as WatchedKind, row.title_id, row.season, row.episode);
      const item: WatchedItem = {
        played: row.played === 1 ? 1 : 0,
        plays: row.plays,
        ...(row.last_played === null ? {} : { lastPlayed: row.last_played }),
        origin: row.origin as WatchedItem["origin"],
        updatedAt: row.updated_at,
      };
      const values = watchedByUser.get(row.user_id) ?? {};
      values[key] = item;
      watchedByUser.set(row.user_id, values);
      this.persistedWatchRows.set(
        JSON.stringify(["item", row.user_id, row.kind, row.title_id, row.season, row.episode]),
        JSON.stringify([item.played, item.plays, item.lastPlayed ?? null, item.origin, item.updatedAt]),
      );
    }
    for (const row of floorRows) {
      if (!known.has(row.user_id)) continue;
      const floor: WatchedFloor = { season: row.season, episode: row.episode, at: row.at };
      const values = floorsByUser.get(row.user_id) ?? {};
      values[row.title_id] = floor;
      floorsByUser.set(row.user_id, values);
      this.persistedWatchRows.set(
        JSON.stringify(["floor", row.user_id, row.title_id]),
        JSON.stringify([floor.season, floor.episode, floor.at]),
      );
    }
    let malformedOutbox = 0;
    for (const row of outboxRows) {
      if (!known.has(row.user_id)) continue;
      // A queue entry that cannot be read is only a view Trakt will not get; it must not stop startup.
      let entry: unknown;
      try {
        entry = JSON.parse(row.data);
      } catch {
        entry = undefined;
      }
      if (!validOutboxEntry(entry)) {
        malformedOutbox += 1;
        continue;
      }
      const values = outboxByUser.get(row.user_id) ?? {};
      values[row.id] = entry;
      outboxByUser.set(row.user_id, values);
      this.persistedWatchRows.set(
        JSON.stringify(["outbox", row.user_id, row.id]),
        JSON.stringify(entry),
      );
    }
    if (malformedOutbox) log("WARN", "Tracker queue entries that could not be read were left out", { count: malformedOutbox });
    const byUser = new Map<string, Map<PersonalDomain, Map<string, unknown>>>();
    for (const row of stored) {
      if (typeof row.user_id !== "string" || typeof row.domain !== "string"
        || typeof row.key !== "string" || typeof row.data !== "string") {
        throw new Error("A personal state row is malformed.");
      }
      if (!known.has(row.user_id)) continue;
      if (!(PERSONAL_DOMAINS as readonly string[]).includes(row.domain)) {
        throw new Error(`A personal state row has an invalid domain: ${row.domain}`);
      }
      const domain = row.domain as PersonalDomain;
      const domains = byUser.get(row.user_id) ?? new Map<PersonalDomain, Map<string, unknown>>();
      const values = domains.get(domain) ?? new Map<string, unknown>();
      values.set(row.key, JSON.parse(row.data) as unknown);
      domains.set(domain, values);
      byUser.set(row.user_id, domains);
    }

    const map = (domains: Map<PersonalDomain, Map<string, unknown>> | undefined, domain: PersonalMapDomain) => {
      const value = Object.fromEntries(domains?.get(domain) ?? []);
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error(`A ${domain} personal state row is not a map.`);
      }
      return value as Record<string, unknown>;
    };

    let stripCold = false;
    for (const [userId, data] of Object.entries(users)) {
      const domains = byUser.get(userId);
      stripCold ||= [...PERSONAL_DOMAINS, ...WATCH_DOMAINS]
        .some((domain) => Object.prototype.hasOwnProperty.call(data, domain));
      const hadRemoteMedia = Object.prototype.hasOwnProperty.call(data, "remoteMedia");
      data.progress = map(domains, "progress");
      data.watchedSeries = map(domains, "watchedSeries");
      data.watchedTitles = map(domains, "watchedTitles");
      data.watchlist = map(domains, "watchlist");
      data.titleStatus = map(domains, "titleStatus");
      const favorites = domains?.get("favorites");
      if (!favorites) {
        data.favorites = [];
      } else {
        const [entry] = favorites;
        if (favorites.size !== 1 || !entry || entry[0] !== "" || !Array.isArray(entry[1])
          || entry[1].some((value) => typeof value !== "string")) {
          throw new Error("The favorites personal state row is malformed.");
        }
        data.favorites = entry[1] as string[];
      }
      const remoteMedia = domains?.get("remoteMedia");
      if (remoteMedia) data.remoteMedia = map(domains, "remoteMedia");
      else if (hadRemoteMedia) data.remoteMedia = {};
      else delete data.remoteMedia;
      data.watched = watchedByUser.get(userId) ?? {};
      data.watchedFloors = floorsByUser.get(userId) ?? {};
      data.trackerOutbox = outboxByUser.get(userId) ?? {};
    }

    this.persistedRows = new Map();
    for (const row of stored) {
      if (known.has(row.user_id)) {
        this.persistedRows.set(
          personalKey(row.user_id, row.domain as PersonalDomain, row.key),
          row.data,
        );
      }
    }
    // Rows of an account this state.json does not name are neither loaded nor deleted. Account ids
    // are random and never reused, so such rows cannot surface under someone else, and keeping
    // them means a missing, replaced or older state.json can never destroy the only copy of
    // anybody's data. A deleted account's rows go with the write that deletes it.
    this.persistedCold = this.coldJson();
    this.coldStripPending = stripCold || journalReplayed || watchJournalReplayed;
    this.personalActive = true;
    return undefined;
  }
  private async importPersonalRows(): Promise<"import"> {
    const database = this.database!;
    for (const data of Object.values(this.state.userData ?? {})) {
      data.watched = {};
      data.watchedFloors = {};
      data.trackerOutbox = {};
    }
    this.persistedWatchRows = new Map();
    const rows = this.personalRows();
    const importedAt = Date.now();
    if (this.persisted) {
      const backupDir = path.join(this.dataDir, "migration-backup");
      await mkdir(backupDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") await chmod(backupDir, 0o700);
      // The file as it stands after this boot's account migration was saved: it still holds
      // every personal collection, and its account ids are the ones the rows are keyed by, so
      // putting it back reattaches them. A pre-accounts original would mint a new id instead.
      await writeFile(path.join(backupDir, `state-${importedAt}.json`), await readFile(this.filename, "utf8"), { mode: 0o600 });
    }
    const statements: Statement[] = [...rows].map(([storedKey, data]) => {
      const [userId, domain, key] = splitPersonalKey(storedKey);
      return { sql: PERSONAL_INSERT, params: [userId!, domain!, key!, data] };
    });
    statements.push({
      sql: "INSERT INTO meta (key, value) VALUES (?, ?)",
      params: [PERSONAL_MARKER, JSON.stringify({
        importedAt,
        source: "state.json",
        users: Object.keys(this.state.userData ?? {}).length,
        rows: rows.size,
      })],
    });
    await database.batch(statements);
    this.persistedRows = rows;
    this.personalActive = true;
    return "import";
  }
  private async migrateWatchHistory(): Promise<void> {
    if (!this.watchHistoryActive || this.state.watchHistoryMigratedAt !== undefined) return;
    // The database remembers the migration too: a state.json restored from before it (the
    // import's own backup) must not turn today's pointers into floors a second time.
    const recorded = await this.database!.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", [WATCH_MIGRATED_META]);
    if (recorded) {
      await this.update((state) => { state.watchHistoryMigratedAt = recorded.value; });
      return;
    }
    const now = new Date().toISOString();
    await this.update((state) => {
      for (const data of Object.values(state.userData ?? {})) {
        const watched = { ...(data.watched ?? {}) };
        for (const [key, value] of Object.entries(data.watchedTitles ?? {})) {
          const id = /^movie:(.+)$/.exec(key)?.[1];
          const finishedAt = value && typeof value === "object" && !Array.isArray(value)
            ? (value as { finishedAt?: unknown }).finishedAt
            : undefined;
          if (!id || typeof finishedAt !== "string") continue;
          const itemKey = watchedItemKey("movie", id, 0, 0);
          if (Object.prototype.hasOwnProperty.call(watched, itemKey)) continue;
          watched[itemKey] = {
            played: 1,
            plays: 1,
            lastPlayed: finishedAt,
            origin: "migration",
            updatedAt: now,
          } satisfies WatchedItem;
        }
        data.watched = watched;

        const floors = { ...(data.watchedFloors ?? {}) };
        for (const [id, value] of Object.entries(data.watchedSeries ?? {})) {
          if (!value || typeof value !== "object" || Array.isArray(value)
            || Object.prototype.hasOwnProperty.call(floors, id)) continue;
          const marker = value as { season?: unknown; episode?: unknown; updatedAt?: unknown };
          if (!Number.isInteger(marker.season) || !Number.isInteger(marker.episode) || typeof marker.updatedAt !== "string") continue;
          floors[id] = {
            season: marker.season as number,
            episode: marker.episode as number,
            at: marker.updatedAt,
          } satisfies WatchedFloor;
        }
        data.watchedFloors = floors;
      }
      state.watchHistoryMigratedAt = now;
    });
    await this.database!.run("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)", [WATCH_MIGRATED_META, now]);
  }
  private normalizeSourceProfiles(): boolean {
    const rawProfiles: unknown = this.state.sourceProfiles;
    if (rawProfiles !== undefined && !Array.isArray(rawProfiles)) {
      log("ERROR", "The stored source profile catalogue is not a list", {
        file: path.basename(this.filename),
      });
    }
    const candidates = Array.isArray(rawProfiles) ? rawProfiles : [];
    const seen = new Set<string>();
    const profiles: StoredSourceProfile[] = [];
    const legacyIds = new Set<string>([
      SOURCE_PROFILE_IDS.recommended,
      SOURCE_PROFILE_IDS.providerPriority,
      SOURCE_PROFILE_IDS.travel,
    ]);
    let changed = false;
    const dropped = new Set<string>();
    for (const candidate of candidates) {
      try {
        let profile = this.parseStoredSourceProfile(candidate);
        if (legacyIds.has(profile.id)) {
          changed = true;
          continue;
        }
        if (profile.template === "travel" || profile.template === "providerPriority") {
          const template = profile.template;
          profile = {
            ...profile,
            revision: profile.revision + 1,
            template: "rules",
            parameters: rulesForLegacyVariant(
              template,
              profile.parameters as TravelParameters | ProviderPriorityParameters,
            ),
            updatedAt: new Date().toISOString(),
          };
          delete profile.nameKey;
          changed = true;
        }
        if (seen.has(profile.id)) {
          log("ERROR", "A stored source profile was dropped", {
            id: profile.id,
            reason: "duplicate id",
          });
          continue;
        }
        if (profile.id === SOURCE_PROFILE_IDS.myLanguage && profile.revision === 1) {
          const rules = rulesForPreset("myLanguage");
          const original = { ...rules, resolution: { min: 720, max: 1080 } };
          if (isDeepStrictEqual(profile.parameters, original)) {
            profile = { ...profile, parameters: rules, revision: 2, updatedAt: new Date().toISOString() };
            changed = true;
          }
        }
        seen.add(profile.id);
        profiles.push(profile);
      } catch {
        const id = candidate !== null && typeof candidate === "object"
          && typeof (candidate as { id?: unknown }).id === "string"
          ? (candidate as { id: string }).id
          : undefined;
        if (id !== undefined) dropped.add(id);
        log("ERROR", "A stored source profile was dropped", {
          id,
          reason: "invalid record",
        });
      }
    }

    const deleted = new Set((this.state.deletedSourceProfileIds ?? [])
      .filter((id): id is string => typeof id === "string"));
    for (const id of legacyIds) {
      if (!deleted.has(id)) {
        deleted.add(id);
        changed = true;
      }
    }
    const remap = new Map<string, string>([
      [SOURCE_PROFILE_IDS.travel, SOURCE_PROFILE_IDS.smaller],
      [SOURCE_PROFILE_IDS.providerPriority, SOURCE_PROFILE_IDS.balanced],
      [SOURCE_PROFILE_IDS.recommended, SOURCE_PROFILE_IDS.balanced],
    ]);
    for (const data of Object.values(this.state.userData ?? {})) {
      for (const key of ["downloadSourceProfile", "followSourceProfile"] as const) {
        const selected = data.prefs[key];
        if (typeof selected === "string" && dropped.has(selected)) {
          delete data.prefs[key];
          changed = true;
          continue;
        }
        const mapped = typeof selected === "string" ? remap.get(selected) : undefined;
        if (mapped) {
          data.prefs[key] = mapped;
          changed = true;
        }
      }
    }
    // Older clients saved 4K drafts as ordinary profiles with localized names and random IDs.
    const draftNames = new Map<string, string[]>([
      [SOURCE_PROFILE_IDS.uhd, [
        "4K", "4K avec priorité à la langue", "4K com prioridade de idioma", "4K con prioridad de idioma",
        "4K con priorità alla lingua", "4K mit Sprachpriorität", "4K s prednosťou jazyka",
        "4K s předností jazyka", "4K with language first", "4K z priorytetem języka",
        "4K с приоритетом языка",
      ]],
      [SOURCE_PROFILE_IDS.maximum, ["4K Maksimum", "4K Massimo", "4K Maximum", "4K Máximo", "4K Максимум"]],
    ]);
    const firstCustom = profiles.findIndex((profile) => profile.name !== undefined);
    let insertAt = firstCustom > 0 ? firstCustom : profiles.length;
    for (const definition of RULE_PRESETS) {
      if (seen.has(definition.id) || deleted.has(definition.id)) continue;
      if (profiles.length >= SOURCE_PROFILE_LIMIT) break;
      changed = true;
      const names = draftNames.get(definition.id);
      if (names && profiles.some((profile) => profile.name && names.includes(profile.name.trim()))) {
        deleted.add(definition.id);
        continue;
      }
      const now = new Date().toISOString();
      profiles.splice(insertAt++, 0, {
        id: definition.id,
        revision: 1,
        template: "rules",
        nameKey: definition.nameKey,
        parameters: structuredClone(definition.rules),
        createdAt: now,
        updatedAt: now,
      });
      seen.add(definition.id);
    }
    this.state.sourceProfiles = profiles;
    this.state.deletedSourceProfileIds = [...deleted];
    return changed;
  }
  private parseStoredSourceProfile(input: unknown): StoredSourceProfile {
    if (input === null || typeof input !== "object" || Array.isArray(input)) throw new Error("invalid profile");
    const profile = input as Record<string, unknown>;
    const id = profile.id;
    const revision = profile.revision;
    const template = profile.template;
    const nameKey = profile.nameKey;
    const name = profile.name;
    const createdAt = profile.createdAt;
    const updatedAt = profile.updatedAt;
    if (typeof id !== "string"
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
      || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1
      || (template !== "recommended" && template !== "travel"
        && template !== "providerPriority" && template !== "rules")
      || typeof createdAt !== "string" || createdAt.length === 0
      || typeof updatedAt !== "string" || updatedAt.length === 0) {
      throw new Error("invalid profile");
    }

    const preset = RULE_PRESETS.find((candidate) => candidate.id === id);
    const builtInTemplate = id === SOURCE_PROFILE_IDS.recommended
      ? "recommended"
      : id === SOURCE_PROFILE_IDS.travel
        ? "travel"
        : id === SOURCE_PROFILE_IDS.providerPriority
          ? "providerPriority"
          : preset?.template;
    if (builtInTemplate !== undefined && (template !== builtInTemplate || typeof nameKey !== "string" || name !== undefined)) {
      throw new Error("invalid built-in profile");
    }
    if (preset !== undefined && nameKey !== preset.nameKey) throw new Error("invalid built-in profile");
    if (builtInTemplate === undefined && (template === "recommended"
      || typeof name !== "string" || name.trim().length === 0 || name.length > 60 || nameKey !== undefined)) {
      throw new Error("invalid custom profile");
    }

    let parameters: DownloadRules | TravelParameters | ProviderPriorityParameters | undefined;
    if (template === "recommended") {
      if (profile.parameters !== undefined) throw new Error("invalid recommended parameters");
      parseTemplateParameters(template, profile.parameters);
    } else {
      parameters = parseTemplateParameters(template, profile.parameters);
    }
    buildTemplatePolicy(template, parameters);
    return {
      id,
      revision,
      template,
      ...(typeof nameKey === "string" ? { nameKey } : {}),
      ...(typeof name === "string" ? { name } : {}),
      ...(parameters === undefined ? {} : { parameters: structuredClone(parameters) }),
      createdAt,
      updatedAt,
    };
  }
  private chain: Promise<void> = Promise.resolve();
  private deferredRetry(delayMs = this.deferredDelayMs): void {
    this.deferredPending = true;
    this.deferredRevision += 1;
    if (this.deferredTimer) return;
    const due = Date.now() + delayMs;
    this.deferredDueAt = due;
    this.deferredTimer = setTimeout(() => {
      this.deferredTimer = undefined;
      this.deferredDueAt = undefined;
      void this.writeDeferred();
    }, delayMs);
    this.deferredTimer.unref?.();
  }
  private async writeJson(data: string): Promise<void> {
    const temp = `${this.filename}.tmp`;
    await this.writeState(temp, data);
    await renameWithRetry(temp, this.filename);
    this.persisted = true;
    if (!this.mediaState) {
      this.mediaState = Object.prototype.hasOwnProperty.call(this.state, "mediaConnections")
        || Object.prototype.hasOwnProperty.call(this.state, "mediaSecretCleanup");
    }
  }
  private async writePersisted(forceCold = false): Promise<void> {
    if (!this.database || !this.personalActive) {
      const importNow = this.importOnFirstWrite && Boolean(this.database) && Boolean(this.state.users?.length)
        && !LEGACY_PERSONAL_KEYS.some((key) => Object.prototype.hasOwnProperty.call(this.state, key));
      await this.writeJson(JSON.stringify(this.state, null, 2));
      if (!importNow) return;
      this.importOnFirstWrite = false;
      try {
        await this.importPersonalRows();
        this.persistedCold = undefined;
        this.coldStripPending = true;
        // Claimed pre-account data may hold old markers: they become floors once, after this
        // write has released the queue. A failure leaves the stamp unset for the next start.
        setImmediate(() => {
          this.migrateWatchHistory().catch((error: unknown) => log("WARN", "The watch history will be migrated on the next start", {
            reason: error instanceof Error ? error.message : String(error),
          }));
        });
      } catch (error) {
        log("WARN", "The personal rows will be imported on the next start", {
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    const nextRows = this.personalRows();
    const ops: PersonalOp[] = [];
    for (const [key, data] of nextRows) {
      if (this.persistedRows.get(key) !== data) ops.push([...splitPersonalKey(key), data]);
    }
    for (const key of this.persistedRows.keys()) {
      if (!nextRows.has(key)) ops.push([...splitPersonalKey(key), null]);
    }
    const nextWatchRows = this.watchRows();
    const watchOps: WatchOp[] = [];
    for (const [key, data] of nextWatchRows) {
      if (this.persistedWatchRows.get(key) !== data) watchOps.push([key, data]);
    }
    for (const key of this.persistedWatchRows.keys()) {
      if (!nextWatchRows.has(key)) watchOps.push([key, null]);
    }
    const statements: Statement[] = ops.map(([userId, domain, key, data]) => data === null
      ? { sql: PERSONAL_DELETE, params: [userId, domain, key] }
      : { sql: PERSONAL_UPSERT, params: [userId, domain, key, data] });
    statements.push(...this.watchStatements(watchOps));

    // state.json first, rows second: state.json names the accounts and is the commit point.
    const cold = this.coldJson();
    const writeCold = forceCold || this.coldStripPending || cold !== this.persistedCold;

    if (writeCold && statements.length) {
      // A write that changes both files (an account, a library, a media server, an import)
      // journals its row changes inside the state file it commits. If the process stops
      // before the rows land, the next start replays them, so the change is never left half
      // done -- a forgotten library cannot keep its favourites, with nothing left to retry.
      const journaled = JSON.parse(cold) as Record<string, unknown>;
      journaled[PERSONAL_JOURNAL] = ops;
      journaled[WATCH_JOURNAL] = watchOps;
      await this.writeJson(JSON.stringify(journaled, null, 2));
      // What is on disk now is not `cold`: the next write must replace it either way.
      this.persistedCold = undefined;
      try {
        await this.database.batch(statements);
        this.persistedRows = nextRows;
        this.persistedWatchRows = nextWatchRows;
      } catch (error) {
        // The journaled state.json is the commit: a restart replays it, so the change has
        // happened whatever happens next. Rolling memory back now would answer "failed" for a
        // change the next start completes, so it stands; the rows are retried from memory,
        // and the journal stays on disk until they land.
        log("WARN", "Personal changes are saved in state.json and will be written to the database again", {
          reason: error instanceof Error ? error.message : String(error),
        });
        this.deferredRetry();
        return;
      }
      try {
        await this.writeJson(cold);
        this.persistedCold = cold;
        this.coldStripPending = false;
      } catch (error) {
        // Both halves are durable; only the journal is left, and replaying it is harmless.
        this.coldStripPending = true;
        log("WARN", "The state file still carries pending personal changes that are already saved", {
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      return;
    }

    if (writeCold) {
      await this.writeJson(cold);
      this.persistedCold = cold;
      this.coldStripPending = false;
    }
    if (!statements.length) return;
    await this.database.batch(statements);
    this.persistedRows = nextRows;
    this.persistedWatchRows = nextWatchRows;
  }
  /** Writes run one after another, or two concurrent saves would fight over the same .tmp file.
   *
   *  The change is made only when this write's turn comes and taken back if the write fails,
   *  so a change nobody could save is not left in memory for a later write to carry to disk.
   *  The caller still gets the rejection and the chain carries on past it. */
  async update(mutator: (state: State) => unknown) {
    const write = this.chain.then(async () => {
      const before = structuredClone(this.state);
      let result: unknown;
      try {
        result = mutator(this.state);
      } catch (error) {
        // A refusal is not a save failure: take the change back and let the caller hear it.
        this.state = before;
        throw error;
      }
      // The mutator found nothing to change, judged inside the chain so it sees the state after
      // any earlier write and its rollback. Only a deferred change still owed is written then.
      if (result === false) {
        this.state = before;
        if (!this.deferredPending) return;
      }
      try {
        const writtenRevision = this.deferredRevision;
        await this.writePersisted();
        if (this.deferredPending && this.deferredRevision === writtenRevision) this.clearDeferred();
      } catch (error) {
        this.state = before;
        // The state carries the account and the addon tokens, so only the reason is recorded.
        log("ERROR", "The state could not be saved", {
          file: path.basename(this.filename),
          code: (error as NodeJS.ErrnoException)?.code,
          reason: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    });
    // Chaining onto the rejection itself would skip every later save without a word, and the
    // state would only live in memory until the next restart threw it away.
    this.chain = write.catch(() => undefined);
    return write;
  }
  /** What a change would do, tried on a copy: nothing is kept and nothing is written. */
  rehearse<T>(work: (state: State) => T): T { return work(structuredClone(this.state)); }
  /** Applies a change in memory after the writes already queued and writes it once within
   *  `maxDelayMs`. A crash can lose up to that delay for a position whose playback has not ended. */
  async updateLater(mutator: (state: State) => void, maxDelayMs = 60_000): Promise<void> {
    const apply = this.chain.then(() => {
      const before = structuredClone(this.state);
      try {
        mutator(this.state);
      } catch (error) {
        this.state = before;
        throw error;
      }
      this.deferredPending = true;
      this.deferredRevision += 1;
      this.deferredDelayMs = Number.isFinite(maxDelayMs) && maxDelayMs > 0 ? maxDelayMs : 60_000;
      const due = Date.now() + this.deferredDelayMs;
      if (this.deferredTimer && this.deferredDueAt !== undefined && this.deferredDueAt <= due) return;
      if (this.deferredTimer) clearTimeout(this.deferredTimer);
      this.deferredDueAt = due;
      this.deferredTimer = setTimeout(() => {
        this.deferredTimer = undefined;
        this.deferredDueAt = undefined;
        void this.writeDeferred();
      }, this.deferredDelayMs);
      this.deferredTimer.unref?.();
    });
    this.chain = apply.catch(() => undefined);
    return apply;
  }
  private clearDeferred(): void {
    if (this.deferredTimer) clearTimeout(this.deferredTimer);
    this.deferredTimer = undefined;
    this.deferredDueAt = undefined;
    this.deferredPending = false;
  }
  private writeDeferred(): Promise<void> {
    const write = this.chain.then(async () => {
      if (!this.deferredPending) return;
      const writtenRevision = this.deferredRevision;
      try {
        await this.writePersisted();
        if (this.deferredRevision === writtenRevision) this.clearDeferred();
      } catch (error) {
        log("ERROR", "The state could not be saved", {
          file: path.basename(this.filename),
          code: (error as NodeJS.ErrnoException)?.code,
          reason: error instanceof Error ? error.message : String(error),
        });
        if (this.deferredPending && !this.deferredTimer) {
          this.deferredDueAt = Date.now() + this.deferredDelayMs;
          this.deferredTimer = setTimeout(() => {
            this.deferredTimer = undefined;
            this.deferredDueAt = undefined;
            void this.writeDeferred();
          }, this.deferredDelayMs);
          this.deferredTimer.unref?.();
        }
      }
    });
    this.chain = write.catch(() => undefined);
    return write;
  }
  /** Runs between two writes, so the state file and what it names stay as they are meanwhile. */
  async betweenWrites(work: () => Promise<void>): Promise<void> {
    const turn = this.chain.then(work);
    this.chain = turn.catch(() => undefined);
    return turn;
  }
  /** Settles once every write queued so far has landed or failed. */
  async flush(): Promise<void> {
    if (this.deferredTimer) clearTimeout(this.deferredTimer);
    this.deferredTimer = undefined;
    this.deferredDueAt = undefined;
    await this.chain;
    if (this.deferredPending) await this.writeDeferred();
  }
}

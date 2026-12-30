import type { AddonDownloadSettings, AddonRecord, AddonRole } from "./types.js";
import { normalizeDownloadSettings } from "./naming.js";
import { prepareMediaServerConfiguration, projectMediaServerConfiguration, type MediaServerConfigurationExport } from "./media-server-store.js";
import { defaultSettings, STILL_WATCHING, UP_NEXT_AT, type Settings, type StillWatching, type UpNextAt } from "./store.js";
import { isUiLanguage, normalizeLanguage } from "./language.js";
import { AppError } from "./errors.js";
import { normalizeRefreshHours } from "./addon-refresh.js";
import { parseHomeLayout } from "./home.js";
import { sameFile, toPosix, type LibraryRecord, type LibraryType } from "./libraries.js";
import {
  RULE_PRESETS,
  SOURCE_PROFILE_IDS,
} from "./source-profiles.js";
import { parseDownloadRules } from "./download-rules.js";
import type { StoredSourceProfile } from "./store.js";
import { REDACTED_FORMAT } from "./backup-redaction.js";
import { BACKUP_SCHEDULES, type BackupSchedule } from "./instance-backup.js";
import { STREAM_SORTS } from "./stream-sort.js";
import { DOWNLOAD_SPEED_LIMITS } from "./byte-rate.js";
import { parseDownloadWindow } from "./download-window.js";
import { normalizeSubtitleStyle } from "./subtitle-style.js";
import { parseHomeNetworks } from "./home-network.js";
import { isRemoteQualitySetting, isRemoteQualityTier } from "./remote-quality.js";

export const BACKUP_FORMAT = "stremio-offline-settings";
/** 2 adds the library roster, so a rule that names a library survives the trip to another
 *  instance by root and then by name. 3 adds the media-server metadata, so the attached
 *  connections and their libraries travel with the settings while no credential does. 4 adds
 *  source profiles and tombstones. Older files still import. */
export const BACKUP_VERSION = 4;
const READABLE_VERSIONS = [1, 2, 3, 4];
const ROLES = new Set<AddonRole>(["catalog", "source", "both"]);
const TILE_SIZES = new Set(["compact", "small", "medium", "large", "xlarge"]);
const TILE_SHAPES = new Set(["poster", "wide"]);
const START_VIEWS = new Set(["catalog", "home", "library"]);
const LIBRARY_SHELVES = new Set(["resume", "episodes", "favorites"]);

export interface BackupAddon {
  manifestUrl: string;
  role: AddonRole;
  enabled: boolean;
  globalSearch: boolean;
  showOnHome?: boolean;
  homeCatalogs?: string[];
  addedAt: string;
  downloadSettings: AddonDownloadSettings;
}

/** A library as the backup carries it. `id` is a key the rules in the same file refer to, not
 *  something the import installs: the id a library gets here is always this instance's own. */
export interface BackupLibrary { id: string; name: string; type: LibraryType; root: string }

/** What one library reference had to become on the way in. */
export interface LibraryRemap { what: string; addon?: string; from: string; to?: string }

export interface BackupSourceProfiles {
  profiles: StoredSourceProfile[];
  deletedIds: string[];
}

export interface SettingsBackup {
  format: typeof BACKUP_FORMAT;
  version: number;
  exportedAt: string;
  settings: Settings;
  libraries: BackupLibrary[];
  addons: BackupAddon[];
  /** Present from version 3 on: the media-server connections and libraries as metadata only.
   *  An older file carries none, and an import then leaves the current remote configuration
   *  exactly as it is. */
  mediaServers?: MediaServerConfigurationExport;
  /** Present from version 4 on: all source profiles and tombstones from the exporting
   *  instance. Versions 1 to 3 leave the importing catalogue exactly as it is. */
  sourceProfiles?: BackupSourceProfiles;
}

const object = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new AppError("The backup file has an invalid format.", "err.backupFormat");
  return value as Record<string, unknown>;
};

export function createSettingsBackup(
  settings: Settings,
  addons: AddonRecord[],
  libraries: LibraryRecord[] = [],
  mediaServers: unknown = { version: 1, connections: [], libraries: [] },
  sourceProfiles: { profiles: readonly StoredSourceProfile[]; deletedIds: readonly string[] } = {
    profiles: [],
    deletedIds: [],
  },
): SettingsBackup {
  const backedUpSettings = structuredClone(settings);
  delete backedUpSettings.requireAdminTwoFactor;
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: new Date().toISOString(),
    settings: backedUpSettings,
    mediaServers: projectMediaServerConfiguration(mediaServers),
    libraries: libraries.map(({ id, name, type, root }) => ({ id, name, type, root: toPosix(root) })),
    addons: addons.map(({ manifestUrl, role, enabled, globalSearch, showOnHome, homeCatalogs, addedAt, downloadSettings }) => ({
      manifestUrl, role, enabled, globalSearch,
      ...(showOnHome !== undefined ? { showOnHome } : {}),
      ...(homeCatalogs !== undefined ? { homeCatalogs: [...homeCatalogs] } : {}),
      addedAt, downloadSettings: structuredClone(downloadSettings),
    })),
    sourceProfiles: {
      profiles: structuredClone([...sourceProfiles.profiles]),
      deletedIds: [...sourceProfiles.deletedIds],
    },
  };
}

/** `0` and anything outside the offered caps restore as absent, which means no limit. */
function parseDownloadSpeedLimit(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value === 0) return undefined;
  return (DOWNLOAD_SPEED_LIMITS as readonly number[]).includes(value) ? value : undefined;
}

function parseSettings(value: unknown): Settings {
  const source = object(value);
  const fallback = defaultSettings();
  const number = (name: keyof Settings, maximum: number) => Math.max(1, Math.min(maximum, Number(source[name]) || fallback[name] as number));
  const boolean = (name: keyof Settings) => typeof source[name] === "boolean" ? source[name] as boolean : fallback[name] as boolean;
  // A backup taken before the interface was translated restores as Czech, the
  // only language it could have been written in.
  const uiLanguage = isUiLanguage(source.uiLanguage) ? source.uiLanguage : "cs";
  const audioLanguage = normalizeLanguage(String(source.audioLanguage ?? "")) ?? fallback.audioLanguage;
  const postedSecondAudioLanguage = typeof source.secondAudioLanguage === "string" ? source.secondAudioLanguage : undefined;
  const secondAudioLanguage = postedSecondAudioLanguage === "none"
    ? "none"
    : normalizeLanguage(postedSecondAudioLanguage) ?? fallback.secondAudioLanguage;
  const subtitleLanguage = normalizeLanguage(String(source.subtitleLanguage ?? "")) ?? fallback.subtitleLanguage;
  const postedSecondSubtitleLanguage = typeof source.secondSubtitleLanguage === "string" ? source.secondSubtitleLanguage : undefined;
  const secondSubtitleLanguage = postedSecondSubtitleLanguage === "none"
    ? "none"
    : normalizeLanguage(postedSecondSubtitleLanguage) ?? fallback.secondSubtitleLanguage;
  const downloadTitleLanguage = source.downloadTitleLanguage === "ui" ? "ui" : normalizeLanguage(String(source.downloadTitleLanguage ?? "")) ?? fallback.downloadTitleLanguage;
  const streamSort = String(source.streamSort ?? "");
  const postedStreamSortAway = typeof source.streamSortAway === "string" ? source.streamSortAway : "";
  const streamSortAway = STREAM_SORTS.has(postedStreamSortAway)
    || (postedStreamSortAway.startsWith("rule:") && postedStreamSortAway.length > "rule:".length)
    ? postedStreamSortAway
    : undefined;
  const tileSize = String(source.tileSize ?? source.libraryTileSize ?? source.catalogTileSize ?? "");
  const catalogTileShape = String(source.catalogTileShape ?? "");
  const catalogOpen = String(source.catalogOpen ?? "");
  const resumeOpen = String(source.resumeOpen ?? "");
  const libraryTileShape = String(source.libraryTileShape ?? "");
  const favoritesTileShape = String(source.favoritesTileShape ?? "");
  const resumeTileShape = String(source.resumeTileShape ?? "");
  const followingTileShape = String(source.followingTileShape ?? "");
  const listsTileShape = String(source.listsTileShape ?? "");
  const sharedLibraryShape = TILE_SHAPES.has(libraryTileShape) ? libraryTileShape as Settings["libraryTileShape"] : undefined;
  const homeTileShape = String(source.homeTileShape ?? "");
  const searchTileShape = String(source.searchTileShape ?? "");
  const startView = String(source.startView ?? "");
  const libraryShelf = String(source.libraryShelf ?? "");
  const downloadSourceProfile = typeof source.downloadSourceProfile === "string" ? source.downloadSourceProfile : "";
  const followSourceProfile = typeof source.followSourceProfile === "string" ? source.followSourceProfile : "";
  const defaultRulesProfileId = typeof source.defaultRulesProfileId === "string" ? source.defaultRulesProfileId : "";
  const upNextAt = String(source.upNextAt ?? "");
  const stillWatching = source.stillWatching;
  const subtitleStyle = normalizeSubtitleStyle(source.subtitleStyle);
  const subtitleStyleHdr = normalizeSubtitleStyle(source.subtitleStyleHdr);
  // A personal Home arrangement rides in the backup like every other personal setting; a
  // shape that is not the three arrays is dropped rather than failing the whole import.
  const homeLayout = parseHomeLayout(source.homeLayout);
  const downloadWindow = parseDownloadWindow(source.downloadWindow);
  const downloadSpeedLimitMbps = parseDownloadSpeedLimit(source.downloadSpeedLimitMbps);
  const homeNetworks = source.homeNetworks === undefined ? undefined : parseHomeNetworks(source.homeNetworks);
  const remoteQualityDefault = isRemoteQualityTier(source.remoteQualityDefault) ? source.remoteQualityDefault : undefined;
  const remoteQuality = isRemoteQualitySetting(source.remoteQuality) ? source.remoteQuality : undefined;
  return {
    concurrentDownloads: number("concurrentDownloads", 8),
    parallelPerProvider: number("parallelPerProvider", 8),
    downloadSegments: number("downloadSegments", 8),
    uiLanguage, audioLanguage, secondAudioLanguage, subtitleLanguage, secondSubtitleLanguage, downloadTitleLanguage,
    mergeByName: boolean("mergeByName"),
    streamSort: STREAM_SORTS.has(streamSort) || streamSort === "recommended" || streamSort.startsWith("rule:")
      ? streamSort
      : fallback.streamSort,
    trackProgress: boolean("trackProgress"),
    showResumeRow: boolean("showResumeRow"),
    upNextAt: UP_NEXT_AT.includes(upNextAt as UpNextAt) ? upNextAt as UpNextAt : fallback.upNextAt,
    skipSegmentsAuto: boolean("skipSegmentsAuto"),
    subtitleAutoSync: source.subtitleAutoSync === true,
    askUnderstood: source.askUnderstood === true,
    styledSubtitles: source.styledSubtitles === true,
    hideSpoilers: boolean("hideSpoilers"),
    skipBackSubtitles: boolean("skipBackSubtitles"),
    subtitleMenuPreferredOnly: boolean("subtitleMenuPreferredOnly"),
    stillWatching: STILL_WATCHING.includes(stillWatching as StillWatching)
      ? stillWatching as StillWatching
      : fallback.stillWatching,
    ...(subtitleStyle ? { subtitleStyle } : {}),
    ...(subtitleStyleHdr ? { subtitleStyleHdr } : {}),
    libraryAutoScan: boolean("libraryAutoScan"),
    libraryScanPauseOnDownload: boolean("libraryScanPauseOnDownload"),
    secureMode: boolean("secureMode"),
    addonRefreshHours: normalizeRefreshHours(source.addonRefreshHours ?? fallback.addonRefreshHours),
    ...(downloadWindow === undefined || downloadWindow === "invalid" ? {} : { downloadWindow }),
    ...(typeof downloadSpeedLimitMbps === "number" ? { downloadSpeedLimitMbps } : {}),
    ...(homeNetworks?.length ? { homeNetworks } : {}),
    ...(remoteQualityDefault !== undefined ? { remoteQualityDefault } : {}),
    ...(source.protectedPlayback === true ? { protectedPlayback: true } : {}),
    ...(BACKUP_SCHEDULES.includes(source.instanceBackup as BackupSchedule) ? { instanceBackup: source.instanceBackup as BackupSchedule } : {}),
    ...(remoteQuality !== undefined ? { remoteQuality } : {}),
    ...(streamSortAway !== undefined ? { streamSortAway } : {}),
    tileSize: TILE_SIZES.has(tileSize) ? tileSize as Settings["tileSize"] : fallback.tileSize,
    catalogTileShape: TILE_SHAPES.has(catalogTileShape) ? catalogTileShape as Settings["catalogTileShape"] : fallback.catalogTileShape,
    catalogOpen: catalogOpen === "detail" || catalogOpen === "panel" ? catalogOpen : fallback.catalogOpen,
    resumeOpen: resumeOpen === "play" || resumeOpen === "detail" ? resumeOpen : fallback.resumeOpen,
    libraryTileShape: TILE_SHAPES.has(libraryTileShape) ? libraryTileShape as Settings["libraryTileShape"] : fallback.libraryTileShape,
    favoritesTileShape: TILE_SHAPES.has(favoritesTileShape) ? favoritesTileShape as Settings["favoritesTileShape"] : sharedLibraryShape ?? fallback.favoritesTileShape,
    resumeTileShape: TILE_SHAPES.has(resumeTileShape) ? resumeTileShape as Settings["resumeTileShape"] : sharedLibraryShape ?? fallback.resumeTileShape,
    followingTileShape: TILE_SHAPES.has(followingTileShape) ? followingTileShape as Settings["followingTileShape"] : sharedLibraryShape ?? fallback.followingTileShape,
    listsTileShape: TILE_SHAPES.has(listsTileShape) ? listsTileShape as Settings["listsTileShape"] : fallback.listsTileShape,
    homeTileShape: TILE_SHAPES.has(homeTileShape) ? homeTileShape as Settings["homeTileShape"] : fallback.homeTileShape,
    searchTileShape: TILE_SHAPES.has(searchTileShape) ? searchTileShape as Settings["searchTileShape"] : fallback.searchTileShape,
    startView: START_VIEWS.has(startView) ? startView as Settings["startView"] : fallback.startView,
    libraryShelf: LIBRARY_SHELVES.has(libraryShelf) ? libraryShelf as Settings["libraryShelf"] : fallback.libraryShelf,
    ...(homeLayout ? { homeLayout } : {}),
    ...(downloadSourceProfile ? { downloadSourceProfile } : {}),
    ...(followSourceProfile ? { followSourceProfile } : {}),
    ...(defaultRulesProfileId ? { defaultRulesProfileId } : {}),
    // Whatever the backup names here is another instance's id; the import maps it onto a local
    // library by root or name, and falls back to the default when it cannot.
    defaultMovieLibrary: typeof source.defaultMovieLibrary === "string" ? source.defaultMovieLibrary : "",
    defaultSeriesLibrary: typeof source.defaultSeriesLibrary === "string" ? source.defaultSeriesLibrary : "",
    realDebridToken: typeof source.realDebridToken === "string" ? source.realDebridToken.trim() : fallback.realDebridToken,
    tmdbApiKey: typeof source.tmdbApiKey === "string" ? source.tmdbApiKey.trim() : fallback.tmdbApiKey,
    ...(typeof source.mdblistApiKey === "string"
      ? { mdblistApiKey: source.mdblistApiKey.trim() }
      : fallback.mdblistApiKey ? { mdblistApiKey: fallback.mdblistApiKey } : {}),
    ...(typeof source.traktClientId === "string"
      ? { traktClientId: source.traktClientId.trim() }
      : fallback.traktClientId ? { traktClientId: fallback.traktClientId } : {}),
  };
}

export function parseSettingsBackup(value: unknown): Omit<SettingsBackup, "exportedAt"> & { exportedAt?: string } {
  const root = object(value);
  const version = Number(root.version);
  if (root.format === REDACTED_FORMAT) throw new AppError("This file was made for sharing: its secrets are left out, so it cannot be restored.", "err.backupRedacted");
  if (root.format === BACKUP_FORMAT && version > BACKUP_VERSION) {
    throw new AppError("This backup was made by a newer version of the application.", "err.backupNewer");
  }
  if (root.format !== BACKUP_FORMAT || !READABLE_VERSIONS.includes(version)) throw new AppError("This is not a Stremio Offline settings backup.", "err.backupUnsupported");
  if (!Array.isArray(root.addons) || root.addons.length > 100) throw new AppError("The addon list in the backup is not valid.", "err.backupAddons");
  // A version 3 file carries the media-server setup, and the whole of it is validated here,
  // before a single manifest is fetched or anything is written. A file from before then
  // carries none, and the import leaves the current remote configuration alone.
  const mediaServers = version >= 3 ? readMediaServerConfiguration(root.mediaServers) : undefined;
  const sourceProfiles = version >= 4 ? readSourceProfiles(root.sourceProfiles) : undefined;
  const addons = root.addons.map((raw, index): BackupAddon => {
    const item = object(raw);
    const manifestUrl = typeof item.manifestUrl === "string" ? item.manifestUrl.trim() : "";
    if (!manifestUrl) throw new AppError("An addon in the backup has no manifest URL.", "err.backupAddonUrl");
    const role = item.role as AddonRole;
    if (!ROLES.has(role)) throw new AppError("An addon in the backup has an invalid role.", "err.backupAddonRole");
    return {
      manifestUrl,
      role,
      enabled: typeof item.enabled === "boolean" ? item.enabled : true,
      globalSearch: item.globalSearch !== false,
      ...(typeof item.showOnHome === "boolean" ? { showOnHome: item.showOnHome } : {}),
      ...(Array.isArray(item.homeCatalogs) ? { homeCatalogs: [...new Set(item.homeCatalogs.filter((key): key is string => typeof key === "string"))] } : {}),
      addedAt: typeof item.addedAt === "string" && !Number.isNaN(Date.parse(item.addedAt)) ? item.addedAt : new Date().toISOString(),
      downloadSettings: normalizeDownloadSettings(item.downloadSettings),
    };
  });
  return {
    format: BACKUP_FORMAT,
    version,
    exportedAt: typeof root.exportedAt === "string" ? root.exportedAt : undefined,
    settings: parseSettings(root.settings),
    libraries: Array.isArray(root.libraries) ? root.libraries.map(parseLibrary) : [],
    addons,
    ...(mediaServers === undefined ? {} : { mediaServers }),
    ...(sourceProfiles === undefined ? {} : { sourceProfiles }),
  };
}

const PROFILE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LEGACY_PROFILE_IDS = new Set<string>([
  SOURCE_PROFILE_IDS.recommended,
  SOURCE_PROFILE_IDS.travel,
  SOURCE_PROFILE_IDS.providerPriority,
]);

function readSourceProfiles(value: unknown): BackupSourceProfiles {
  try {
    const source = object(value);
    if (!Array.isArray(source.profiles) || !Array.isArray(source.deletedIds)) {
      throw new Error("invalid source profiles");
    }
    const profiles = source.profiles.map(readSourceProfile);
    if (new Set(profiles.map((profile) => profile.id)).size !== profiles.length) {
      throw new Error("duplicate source profile id");
    }
    const deletedIds = [...new Set(source.deletedIds.map((id) => {
      if (typeof id !== "string" || !PROFILE_ID.test(id)) throw new Error("invalid source profile tombstone");
      return id;
    }))];
    return { profiles, deletedIds };
  } catch {
    throw new AppError("The source profiles in the backup are not valid.", "err.backupFormat");
  }
}

function readSourceProfile(value: unknown): StoredSourceProfile {
  const profile = object(value);
  const id = profile.id;
  const revision = profile.revision;
  const template = profile.template;
  const nameKey = profile.nameKey;
  const name = profile.name;
  const createdAt = profile.createdAt;
  const updatedAt = profile.updatedAt;
  if (typeof id !== "string" || !PROFILE_ID.test(id)
    || typeof revision !== "number" || !Number.isSafeInteger(revision)
    || revision < 1 || revision > Number.MAX_SAFE_INTEGER - 1
    || template !== "rules"
    || LEGACY_PROFILE_IDS.has(id)
    || typeof createdAt !== "string" || createdAt.length === 0
    || typeof updatedAt !== "string" || updatedAt.length === 0) {
    throw new Error("invalid source profile");
  }

  const preset = RULE_PRESETS.find((candidate) => candidate.id === id);
  if (preset !== undefined && (typeof nameKey !== "string" || name !== undefined)) {
    throw new Error("invalid built-in source profile");
  }
  if (preset !== undefined && nameKey !== preset.nameKey) {
    throw new Error("invalid built-in source profile");
  }
  if (preset === undefined
    && (typeof name !== "string" || name.trim().length === 0 || name.length > 60 || nameKey !== undefined)) {
    throw new Error("invalid custom source profile");
  }

  const parameters = parseDownloadRules(profile.parameters);
  return {
    id,
    revision,
    template,
    ...(typeof nameKey === "string" ? { nameKey } : {}),
    ...(typeof name === "string" ? { name } : {}),
    parameters: structuredClone(parameters),
    createdAt,
    updatedAt,
  };
}

/** The media-server half of a version 3 backup. It has to stand on its own: a bad handle, a
 *  dangling attachment or a repeated remote account refuses the whole file here rather than
 *  after an addon has been fetched. */
function readMediaServerConfiguration(value: unknown): MediaServerConfigurationExport {
  try {
    prepareMediaServerConfiguration(value);
    return projectMediaServerConfiguration(value);
  } catch {
    throw new AppError("The media servers in the backup are not valid.", "err.backupFormat");
  }
}

/** A roster entry of a backup. A malformed one is dropped rather than failing the import:
 *  the rules that pointed at it fall back to the default. */
function parseLibrary(raw: unknown): BackupLibrary {
  const item = object(raw);
  const type = item.type;
  return {
    id: typeof item.id === "string" ? item.id : "",
    name: typeof item.name === "string" ? item.name : "",
    type: type === "movie" || type === "series" || type === "mixed" ? type : "mixed",
    root: typeof item.root === "string" ? item.root : "",
  };
}

/** Turns the backup's library references into this instance's. The same root wins, then the
 *  same name and type; a reference that matches nothing becomes the default, so a backup from
 *  another machine restores instead of failing. The list of what had to move is returned for
 *  the response and the log. */
export function remapBackupLibraries(
  backup: Omit<SettingsBackup, "exportedAt"> & { exportedAt?: string },
  libraries: LibraryRecord[],
): Omit<SettingsBackup, "exportedAt"> & { exportedAt?: string; remaps: LibraryRemap[] } {
  const local = new Map<string, LibraryRecord | undefined>();
  const resolve = (id: string) => {
    if (!local.has(id)) {
      const source = backup.libraries.find((item) => item.id === id);
      local.set(id, source
        ? libraries.find((library) => sameFile(toPosix(library.root), toPosix(source.root)))
          ?? libraries.find((library) => library.name === source.name && library.type === source.type)
        : undefined);
    }
    return local.get(id);
  };

  const remaps: LibraryRemap[] = [];
  const settle = (id: string, what: string, addon?: string): string => {
    if (!id) return "";
    const match = resolve(id);
    // Restoring onto the instance the backup came from changes nothing, and nothing is reported.
    if (match?.id === id) return id;
    remaps.push({ what, ...(addon ? { addon } : {}), from: id, ...(match ? { to: match.id } : {}) });
    return match?.id ?? "";
  };

  const settings = structuredClone(backup.settings);
  settings.defaultMovieLibrary = settle(settings.defaultMovieLibrary, "defaultMovieLibrary");
  settings.defaultSeriesLibrary = settle(settings.defaultSeriesLibrary, "defaultSeriesLibrary");
  const addons = backup.addons.map((addon) => {
    const downloadSettings = structuredClone(addon.downloadSettings);
    for (const kind of ["movie", "series"] as const) {
      const wanted = downloadSettings[kind].libraryId;
      if (!wanted) continue;
      const to = settle(wanted, kind, manifestName(addon));
      if (to) downloadSettings[kind].libraryId = to;
      else delete downloadSettings[kind].libraryId;
    }
    return { ...addon, downloadSettings };
  });
  return { ...structuredClone(backup), settings, addons, remaps };
}

const manifestName = (addon: BackupAddon) => addon.manifestUrl.replace(/^https?:\/\//, "").split("/")[0] ?? addon.manifestUrl;

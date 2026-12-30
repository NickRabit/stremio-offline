import { randomUUID } from "node:crypto";
import type express from "express";
import { addonIdentity } from "../addon-identity.js";
import { normalizeRefreshHours } from "../addon-refresh.js";
import { allowedAddons, loadAddon } from "../addons.js";
import { decryptSettingsBackup, encryptSettingsBackup, isEncryptedBackup, requireBackupPassword } from "../backup-encryption.js";
import { redactSettingsBackup } from "../backup-redaction.js";
import { changedAddons, changedSettings } from "../backup-preview.js";
import { createSettingsBackup, parseSettingsBackup, remapBackupLibraries } from "../backup.js";
import { normalizeToken, verifyRealDebridToken } from "../debrid.js";
import type { DownloadQueue } from "../downloads.js";
import { AppError } from "../errors.js";
import { MEDIA_SERVER_CONFIGURATION_MAX_BYTES } from "../media-server-store.js";
import type { MediaServerAuthority, MediaServerManager } from "../media-server-manager.js";
import { ResourceError } from "../media-resources.js";
import { homeCatalogOfferings } from "../home-catalogs.js";
import { HOME_FILTER_LIMIT, HOME_LAYOUT_FEED_LIMIT, HOME_LAYOUT_ROW_LIMIT, HOME_SPOTLIGHT_LIMIT, homeCatalogRowId, homeFeedSelectionKey, homeFilterRowId, homeRowOrder, parseHomeLayout } from "../home.js";
import { LANGUAGE_NAMES, isUiLanguage, normalizeLanguage } from "../language.js";
import { DEFAULT_BACKUP_SCHEDULE } from "../instance-backup.js";
import type { LibraryMetaStore } from "../library-meta-store.js";
import { currentLevel, log, parseLevel, setLevel } from "../logger.js";
import { verifyMdblistKey } from "../mdblist.js";
import { publicAddon, publicAddonRestricted } from "../security.js";
import { assertStillAdmin, ForbiddenError } from "../roles.js";
import {
  declaresStream,
  RULE_PRESETS,
  SOURCE_PROFILE_IDS,
  sourceProfilesForViewer,
  viewerOfProfileAccount,
  type ProviderPriorityParameters,
  type SourceProfileTemplate,
  type TravelParameters,
} from "../source-profiles.js";
import type { DownloadRules } from "../download-rules.js";
import { defaultPrefs, memberSettings, publicSettings, STILL_WATCHING, UP_NEXT_AT, type InstanceSettings, type Settings, type State, type StoredSourceProfile, type StillWatching, type UpNextAt, type UserPrefs } from "../store.js";
import { normalizeStreamSort, normalizeStreamSortAway } from "../stream-sort.js";
import { verifyTmdbKey } from "../tmdb.js";
import { clearTrailerCache } from "../trailers.js";
import type { AddonRecord } from "../types.js";
import { findUserById, PERSONAL_SETTINGS, type UserData, type UserRecord } from "../users.js";
import { asyncRoute, type RouteContext } from "./context.js";
import { DOWNLOAD_SPEED_LIMITS } from "../byte-rate.js";
import { parseDownloadWindow, serverTimeZone } from "../download-window.js";
import { parseHomeNetworks } from "../home-network.js";
import { DEFAULT_SUBTITLE_STYLE, canonicalSubtitleStyle, isDefaultSubtitleStyle, isSubtitleStyle, type SubtitleStyle } from "../subtitle-style.js";
import type { PlaybackManager } from "../playback.js";
import { isRemoteQualitySetting, isRemoteQualityTier, remoteQualityInvalid, type RemoteQualitySetting, type RemoteQualityTier } from "../remote-quality.js";

/** Backups outgrow the general body limit, for the preview as much as for the import. */
export const isSettingsImportPath = (path: string): boolean => /^\/api\/settings\/import(\/preview)?\/?$/i.test(path);

/** The instance settings, one person's own preferences and the backup that carries both. */
export interface SettingsDeps extends RouteContext {
  STREAM_SORTS: Set<string>;
  accountIdOf(req?: express.Request): string | undefined;
  invalidateLibrary(): void;
  invalidateLibraryMeta(): void;
  /** The media-server configuration the backup carries. A settings export is an
   *  administrator's act like every other read of it. */
  mediaServers: MediaServerManager;
  metaCache: { clear(): void };
  metaStore: LibraryMetaStore;
  mutateData(state: State, id: string, mutate: (data: UserData) => void): void;
  playback: Pick<PlaybackManager, "conversionState" | "bitrateControl">;
  prefsOf(req?: express.Request): UserPrefs;
  queue: DownloadQueue;
  streamCache: { clear(): void };
  publicAddonView: (addon: AddonRecord) => ReturnType<typeof publicAddon> | ReturnType<typeof publicAddonRestricted>;
}

interface SourceProfileImportSummary {
  imported: number;
  reused: number;
  renamed: number;
  dormant: string[];
}

const BUILT_IN_PROFILE_NAMES: Record<SourceProfileTemplate, string> = {
  recommended: "Recommended",
  providerPriority: "Addon order, verified",
  travel: "Travel (small files)",
  rules: "Download rules",
};
const BUILT_IN_PROFILE_IDS = new Set<string>(RULE_PRESETS.map((preset) => preset.id));

const sameParameters = (
  left: StoredSourceProfile["parameters"],
  right: StoredSourceProfile["parameters"],
): boolean => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

const sameProfileDefinition = (left: StoredSourceProfile, right: StoredSourceProfile): boolean =>
  left.template === right.template
  && left.revision === right.revision
  && sameParameters(left.parameters, right.parameters)
  && left.name === right.name
  && left.nameKey === right.nameKey;

const remapProfileAddonKeys = (
  profile: StoredSourceProfile,
  installedKeys: ReadonlySet<string>,
): StoredSourceProfile | undefined => {
  if (profile.parameters === undefined) return structuredClone(profile);
  const parameters = structuredClone(profile.parameters);
  if (profile.template !== "rules") {
    const legacy = parameters as TravelParameters | ProviderPriorityParameters;
    if ("scope" in legacy && legacy.scope.mode === "selected") {
      legacy.scope.addonKeys = legacy.scope.addonKeys.filter((key) => installedKeys.has(key));
      if (!legacy.scope.addonKeys.length) return undefined;
    }
    if ("providerOrder" in legacy && "addonKeys" in legacy.providerOrder) {
      legacy.providerOrder.addonKeys = legacy.providerOrder.addonKeys.filter((key) => installedKeys.has(key));
    }
  } else {
    const rules = parameters as DownloadRules;
    const keepKey = (key: string) =>
      key === "local" || key.startsWith("remote:") || installedKeys.has(key);
    if (rules.addons.scope !== "all") {
      rules.addons.scope.selected = rules.addons.scope.selected.filter(keepKey);
      if (!rules.addons.scope.selected.length) return undefined;
    }
    if (rules.addons.order !== "viewer") {
      rules.addons.order.explicit = rules.addons.order.explicit.filter(keepKey);
    }
  }
  return { ...structuredClone(profile), parameters };
};

const importedProfileName = (
  base: string,
  forceSuffix: boolean,
  profiles: readonly StoredSourceProfile[],
): { name: string; renamed: boolean } => {
  for (let suffix = forceSuffix ? 1 : 0; ; suffix += 1) {
    const tail = suffix === 0 ? "" : ` (imported${suffix === 1 ? "" : ` ${suffix}`})`;
    const name = suffix === 0 ? base : `${base.slice(0, 60 - tail.length).trimEnd()}${tail}`;
    if (!profiles.some((profile) => profile.name?.toLowerCase() === name.toLowerCase())) {
      return { name, renamed: suffix > 0 };
    }
  }
};

const restoreSourceProfiles = (
  state: State,
  profiles: readonly StoredSourceProfile[],
  deletedIds: readonly string[],
): {
  idMap: Map<string, string>;
  summary: SourceProfileImportSummary;
} => {
  const localProfiles = [...(state.sourceProfiles ?? [])];
  const tombstones = new Set([...(state.deletedSourceProfileIds ?? []), ...deletedIds]);
  const installedKeys = new Set(state.addons.filter(declaresStream).map((addon) => addon.key));
  const idMap = new Map<string, string>();
  const summary: SourceProfileImportSummary = { imported: 0, reused: 0, renamed: 0, dormant: [] };

  for (const original of profiles) {
    const sourceName = original.name ?? BUILT_IN_PROFILE_NAMES[original.template];
    const mapped = remapProfileAddonKeys(original, installedKeys);
    if (mapped === undefined) {
      summary.dormant.push(sourceName);
      continue;
    }

    const collision = localProfiles.find((profile) => profile.id === mapped.id);
    const builtInId = BUILT_IN_PROFILE_IDS.has(mapped.id);
    const builtInEqual = builtInId && collision !== undefined
      && collision.revision === mapped.revision
      && sameParameters(collision.parameters, mapped.parameters);
    if (builtInEqual || (collision !== undefined && sameProfileDefinition(collision, mapped))) {
      idMap.set(original.id, collision.id);
      summary.reused += 1;
      continue;
    }

    const preserveId = collision === undefined && !tombstones.has(mapped.id);
    let id = preserveId ? mapped.id : randomUUID();
    const used = new Set([...localProfiles.map((profile) => profile.id), ...tombstones, ...idMap.values()]);
    while (used.has(id)) id = randomUUID();
    const builtInVariant = builtInId && !builtInEqual;
    const named = importedProfileName(
      builtInVariant ? BUILT_IN_PROFILE_NAMES[mapped.template] : mapped.name!,
      builtInVariant,
      localProfiles,
    );
    const imported: StoredSourceProfile = { ...structuredClone(mapped), id, name: named.name };
    if (builtInVariant) delete imported.nameKey;
    localProfiles.push(imported);
    idMap.set(original.id, id);
    summary.imported += 1;
    if (named.renamed) summary.renamed += 1;
  }

  const live = new Set(localProfiles.map((profile) => profile.id));
  state.sourceProfiles = localProfiles;
  state.deletedSourceProfileIds = [...tombstones].filter((id) => !live.has(id));
  return { idMap, summary };
};

const addonHost = (manifestUrl: string): string => {
  try { return new URL(manifestUrl).host || "?"; } catch { return "?"; }
};

export function registerSettingsRoutes(app: express.Application, deps: SettingsDeps): void {
  const { store, STREAM_SORTS, accountIdOf, currentUser, invalidateLibraryMeta, mediaServers, metaCache, metaStore, mutateData, playback, prefsOf, queue, requireAccess, stopContentAccess, streamCache, publicAddonView } = deps;

  /** The acting account as the media-server surface reads it: the captured id and secret with
   *  the route's own access gate re-run on every check. */
  const authorityOf = (req: express.Request): MediaServerAuthority => {
    const user = currentUser(req);
    if (!user) throw new ResourceError(401, "AUTH_REQUIRED");
    return { actor: { id: user.id, secret: user.secret }, assertCurrent: () => requireAccess(req) };
  };

  /** The one flat object the interface reads: the instance's settings and the caller's own.
   *  An ordinary account is answered with its own half and the two instance flags the
   *  ordinary interface behaves on -- see `memberSettings`. Not rendering the instance
   *  panels was never enough on its own: a control the interface hides is still a value the
   *  endpoint handed out, and this is where it was read from. */
  const settingsView = (req: express.Request) => {
    const instance = publicSettings(store.settings());
    const prefs = prefsOf(req);
    const { streamSortAway: storedStreamSortAway, askUnderstood, ...personal } = prefs;
    const streamSortAway = normalizeStreamSortAway(storedStreamSortAway, store.sourceProfiles());
    return {
      ...(currentUser(req)?.role === "admin"
        ? { ...instance, serverTimeZone: serverTimeZone(), conversion: playback.conversionState(), bitrateControl: playback.bitrateControl() }
        : memberSettings(instance)),
      ...personal,
      // A child could not turn the question off again.
      ...(askUnderstood === undefined || currentUser(req)?.child ? {} : { askUnderstood }),
      streamSort: normalizeStreamSort(prefs.streamSort, store.sourceProfiles(), prefs.defaultRulesProfileId),
      ...(streamSortAway === undefined ? {} : { streamSortAway }),
    };
  };
  const offeredDownloadProfiles = (state: State, actor: UserRecord | undefined) => actor
    ? sourceProfilesForViewer({
        viewer: viewerOfProfileAccount(actor),
        profiles: state.sourceProfiles ?? [],
        addons: state.addons,
        libraries: state.libraries ?? [],
        remoteLibraries: state.remoteLibraries ?? [],
        mediaConnections: state.mediaConnections ?? [],
      }).filter((profile) => profile.operations.includes("downloadToLibrary"))
    : [];
  app.get("/api/settings", (req, res) => res.json(settingsView(req)));

  /** The backup file carries both halves of the settings in one flat object, the way the
   *  interface reads them, so an import has to put every key back where it now belongs. The
   *  two halves are spelled out rather than looped over `PERSONAL_SETTINGS`, so a key added
   *  to one of them and forgotten here fails the build. */
  const splitSettings = (flat: Settings): { instance: InstanceSettings; prefs: Partial<UserPrefs> } => {
    const {
      uiLanguage, audioLanguage, secondAudioLanguage, subtitleLanguage, secondSubtitleLanguage, downloadTitleLanguage,
      mergeByName, streamSort, trackProgress, showResumeRow,
      upNextAt, skipSegmentsAuto, subtitleAutoSync, askUnderstood, styledSubtitles, hideSpoilers, skipBackSubtitles, subtitleMenuPreferredOnly, stillWatching,
      subtitleStyle, subtitleStyleHdr,
      tileSize, catalogTileShape, catalogOpen, resumeOpen, libraryTileShape, favoritesTileShape, resumeTileShape, followingTileShape, listsTileShape, homeTileShape, searchTileShape, startView, libraryShelf,
      homeLayout, downloadSourceProfile, followSourceProfile, defaultRulesProfileId, remoteQuality, streamSortAway,
      ...instance
    } = flat;
    return {
      instance,
      prefs: {
        uiLanguage, audioLanguage, secondAudioLanguage, subtitleLanguage, secondSubtitleLanguage, downloadTitleLanguage,
        mergeByName, streamSort, trackProgress, showResumeRow, tileSize,
        upNextAt, skipSegmentsAuto, hideSpoilers, skipBackSubtitles, subtitleMenuPreferredOnly, stillWatching,
        ...(subtitleAutoSync === undefined ? {} : { subtitleAutoSync }),
        ...(askUnderstood === undefined ? {} : { askUnderstood }),
        ...(styledSubtitles === undefined ? {} : { styledSubtitles }),
        ...(subtitleStyle ? { subtitleStyle } : {}),
        ...(subtitleStyleHdr ? { subtitleStyleHdr } : {}),
        catalogTileShape, catalogOpen, resumeOpen, libraryTileShape, favoritesTileShape, resumeTileShape,
        followingTileShape, listsTileShape, homeTileShape, searchTileShape, startView, libraryShelf,
        ...(homeLayout ? { homeLayout } : {}),
        ...(downloadSourceProfile ? { downloadSourceProfile } : {}),
        ...(followSourceProfile ? { followSourceProfile } : {}),
        ...(defaultRulesProfileId ? { defaultRulesProfileId } : {}),
        ...(remoteQuality !== undefined ? { remoteQuality } : {}),
        ...(streamSortAway ? { streamSortAway } : {}),
      },
    };
  };

  const settingsBackup = async (req: express.Request) => {
    // Read before anything is awaited: the media-server half of the file is an administrator's
    // read, and an account signed out while the export waited must not be the one that lands in
    // it. The same captured identity answers the access gate and the configuration read.
    const authority = authorityOf(req);
    mediaServers.exportConfiguration(authority);
    await metaStore.flush();
    const mediaServersView = mediaServers.exportConfiguration(authority);
    const prefs = prefsOf(req);
    const { streamSortAway: storedStreamSortAway, ...personal } = prefs;
    const streamSortAway = normalizeStreamSortAway(storedStreamSortAway, store.sourceProfiles());
    return createSettingsBackup(
      {
        ...store.settings(),
        ...personal,
        // Always present, so restoring a backup of the default look restores the default look.
        subtitleStyle: prefs.subtitleStyle ?? DEFAULT_SUBTITLE_STYLE,
        streamSort: normalizeStreamSort(prefs.streamSort, store.sourceProfiles(), prefs.defaultRulesProfileId),
        ...(streamSortAway === undefined ? {} : { streamSortAway }),
      },
      store.addons(),
      store.libraries(),
      mediaServersView,
      { profiles: store.sourceProfiles(), deletedIds: store.deletedSourceProfileIds() },
    );
  };
  const sendExport = (res: express.Response, body: unknown, suffix = "") => {
    res.setHeader("content-disposition", `attachment; filename=stremio-offline-settings${suffix}-${new Date().toISOString().slice(0, 10)}.json`);
    res.json(body);
  };

  app.get("/api/settings/export", asyncRoute(async (req, res) => {
    const backup = await settingsBackup(req);
    if (req.query.redacted === "1") sendExport(res, redactSettingsBackup(backup), "-redacted");
    else sendExport(res, backup);
  }));
  // A POST, so the password stays out of addresses and access logs.
  app.post("/api/settings/export", asyncRoute(async (req, res) => {
    const password = requireBackupPassword(req.body?.password);
    sendExport(res, await encryptSettingsBackup(await settingsBackup(req), password), "-encrypted");
  }));
  type ImportedBackup = ReturnType<typeof remapBackupLibraries>;
  /** The file somebody picked, unlocked and checked, with its libraries turned into this
   *  instance's: a rule that names one from somewhere else is remapped by root, then by name. */
  const readImport = async (req: express.Request): Promise<ImportedBackup> => {
    const file: unknown = isEncryptedBackup(req.body?.backup) ? req.body.backup : req.body;
    const posted = isEncryptedBackup(file) ? await decryptSettingsBackup(file, req.body.password) : file;
    const parsed = remapBackupLibraries(parseSettingsBackup(posted), store.libraries());
    // Its size is bounded like the media-server import's own, so a file can never smuggle an
    // unbounded roster in.
    if (parsed.mediaServers !== undefined
      && Buffer.byteLength(JSON.stringify(parsed.mediaServers), "utf8") > MEDIA_SERVER_CONFIGURATION_MAX_BYTES) {
      throw new AppError("The media server configuration in the backup is too large.", "err.invalidRequest", 413);
    }
    return parsed;
  };
  const loadImportedAddons = async (backup: Pick<ImportedBackup, "addons">): Promise<{ loaded: AddonRecord[]; missing: string[] }> => {
    // Manifests are loaded before a single write, so a broken backup changes no part of the configuration.
    const answers = await Promise.allSettled(backup.addons.map(async (saved) => {
      const addon = await loadAddon(saved.manifestUrl, saved.role).catch((error: unknown) => {
        // An addon this server already has needs no answer: what it last said about itself is held.
        const held = store.addons().find((item) => item.manifestUrl === saved.manifestUrl);
        if (!held) throw error;
        log("INFO", "An addon in the backup did not answer, its installed copy is used", { host: addonHost(saved.manifestUrl), error: error instanceof Error ? error.message : String(error) });
        return { ...structuredClone(held), role: saved.role };
      });
      addon.enabled = saved.enabled;
      addon.globalSearch = saved.globalSearch;
      addon.showOnHome = saved.showOnHome !== false;
      if (saved.homeCatalogs !== undefined) {
        const known = new Set(addon.manifest.catalogs?.map((catalog) => `${encodeURIComponent(catalog.type)}:${encodeURIComponent(catalog.id)}`) ?? []);
        addon.homeCatalogs = saved.homeCatalogs.filter((key) => known.has(key));
      }
      addon.addedAt = saved.addedAt;
      addon.downloadSettings = saved.downloadSettings;
      return addon;
    }));
    const loaded = answers.flatMap((answer) => answer.status === "fulfilled" ? [answer.value] : []);
    // Only the host: an addon's address often carries the account's own keys.
    const missing = answers.flatMap((answer, index) => {
      if (answer.status === "fulfilled") return [];
      const host = addonHost(backup.addons[index]!.manifestUrl);
      log("WARN", "An addon in the backup could not be loaded", { host, error: answer.reason instanceof Error ? answer.reason.message : String(answer.reason) });
      return [host];
    });
    const identities = new Set<string>();
    for (const addon of loaded) {
      const identity = `${addon.manifest.id}\n${addon.manifestUrl}`;
      if (identities.has(identity)) {
        throw new AppError(`The backup holds the addon "${addon.manifest.name}" more than once.`, "err.backupAddonTwice", 400, { addon: addon.manifest.name });
      }
      identities.add(identity);
    }
    return { loaded, missing: [...new Set(missing)] };
  };
  /** The whole change an import makes to the state, except the media servers. The preview runs
   *  the same one on a copy, so the two cannot tell different stories. */
  const applyImport = (state: State, req: express.Request, actor: UserRecord | undefined, backup: ImportedBackup, loaded: AddonRecord[]) => {
    let sourceProfileSummary: SourceProfileImportSummary = { imported: 0, reused: 0, renamed: 0, dormant: [] };
    // Every manifest was fetched before this point, which is ample time for the gate's
    // answer to go stale.
    assertStillAdmin(state.users ?? [], actor);
    const before = state.addons.map((addon) => ({
      key: addon.key,
      enabled: addon.enabled,
      identity: addonIdentity(addon),
    }));
    // A backup carries the instance's configuration, not its accounts: the ids in a grant
    // list belong to this install and would mean nothing in a backup taken from another. So
    // the grants are not read from the file -- they are kept from the record this state holds
    // for the same manifest right now, which is what stops an import of one's own backup
    // quietly taking every addon away from every ordinary account, and what keeps a grant an
    // edit changed while the manifests were fetched. The key is kept for the same reason: it
    // is what a grant and a personal order both point at.
    const held = new Map(state.addons.map((addon) => [`${addon.manifest.id}\n${addon.manifestUrl}`, addon]));
    for (const addon of loaded) {
      const record = held.get(`${addon.manifest.id}\n${addon.manifestUrl}`);
      if (!record) continue;
      addon.key = record.key;
      if (record.allowedUsers) addon.allowedUsers = record.allowedUsers;
    }
    const split = splitSettings(backup.settings);
    // Who may sign in is not part of a settings backup, in either direction.
    const requireAdminTwoFactor = state.settings.requireAdminTwoFactor;
    state.settings = { ...split.instance, ...(requireAdminTwoFactor ? { requireAdminTwoFactor } : {}) };
    state.addons = loaded;
    state.defaultsInstalled = true;
    let profileIdMap = new Map<string, string>();
    if (backup.sourceProfiles !== undefined) {
      const restored = restoreSourceProfiles(
        state,
        backup.sourceProfiles.profiles,
        backup.sourceProfiles.deletedIds,
      );
      profileIdMap = restored.idMap;
      sourceProfileSummary = restored.summary;
      for (const key of ["downloadSourceProfile", "followSourceProfile"] as const) {
        const requested = split.prefs[key];
        if (requested !== undefined) {
          const mapped = profileIdMap.get(requested);
          if (mapped) split.prefs[key] = mapped;
          else delete split.prefs[key];
        }
      }
      const requestedRules = split.prefs.defaultRulesProfileId;
      if (requestedRules !== undefined) {
        const mapped = profileIdMap.get(requestedRules);
        if (mapped) split.prefs.defaultRulesProfileId = mapped;
        else delete split.prefs.defaultRulesProfileId;
      }
    }
    const offered = new Set(offeredDownloadProfiles(state, actor).map((profile) => profile.id));
    for (const key of ["downloadSourceProfile", "followSourceProfile"] as const) {
      if (split.prefs[key] && !offered.has(split.prefs[key])) delete split.prefs[key];
    }
    const rulesProfiles = new Set((state.sourceProfiles ?? [])
      .filter((profile) => profile.template === "rules")
      .map((profile) => profile.id));
    if (split.prefs.defaultRulesProfileId && !rulesProfiles.has(split.prefs.defaultRulesProfileId)) {
      delete split.prefs.defaultRulesProfileId;
    }
    if (split.prefs.streamSort !== undefined) {
      const requested = split.prefs.streamSort;
      const requestedRule = requested.startsWith("rule:") ? requested.slice("rule:".length) : "";
      const mappedRule = requestedRule ? profileIdMap.get(requestedRule) : undefined;
      if (mappedRule) split.prefs.streamSort = `rule:${mappedRule}`;
      split.prefs.streamSort = normalizeStreamSort(
        split.prefs.streamSort,
        state.sourceProfiles ?? [],
        split.prefs.defaultRulesProfileId,
      );
    }
    if (split.prefs.streamSortAway !== undefined) {
      const requested = split.prefs.streamSortAway;
      const requestedRule = requested.startsWith("rule:") ? requested.slice("rule:".length) : "";
      const mappedRule = requestedRule ? profileIdMap.get(requestedRule) : undefined;
      if (mappedRule) split.prefs.streamSortAway = `rule:${mappedRule}`;
      const normalized = normalizeStreamSortAway(split.prefs.streamSortAway, state.sourceProfiles ?? []);
      if (normalized === undefined) delete split.prefs.streamSortAway;
      else split.prefs.streamSortAway = normalized;
    }
    const userId = accountIdOf(req);
    if (userId) mutateData(state, userId, (data) => {
      data.prefs = { ...data.prefs, ...split.prefs };
      if (split.prefs.remoteQuality === undefined) delete data.prefs.remoteQuality;
      if (split.prefs.streamSortAway === undefined) delete data.prefs.streamSortAway;
      // A backup that carries one style speaks for both: the other one was the default there.
      if (split.prefs.subtitleStyle !== undefined && split.prefs.subtitleStyleHdr === undefined) {
        delete data.prefs.subtitleStyleHdr;
      }
      if (split.prefs.subtitleStyleHdr !== undefined && split.prefs.subtitleStyle === undefined) {
        delete data.prefs.subtitleStyle;
      }
      if (split.prefs.subtitleStyle && isDefaultSubtitleStyle(split.prefs.subtitleStyle)) delete data.prefs.subtitleStyle;
    });
    if (backup.sourceProfiles !== undefined) {
      const live = new Set((state.sourceProfiles ?? []).map((profile) => profile.id));
      for (const data of state.userData ? Object.values(state.userData) : []) {
        for (const key of ["downloadSourceProfile", "followSourceProfile", "defaultRulesProfileId"] as const) {
          const selected = data.prefs[key];
          if (typeof selected === "string" && selected && !live.has(selected)) delete data.prefs[key];
        }
      }
    }
    return { before, sourceProfiles: sourceProfileSummary };
  };

  /** One person's view of the state as flat settings, with what is only implied spelled out, so
   *  a default written down is not reported as a change. */
  const effectiveSettings = (state: State, userId: string | undefined): Record<string, unknown> => {
    const prefs = { ...defaultPrefs(), ...(userId ? state.userData?.[userId]?.prefs as Partial<UserPrefs> : undefined) };
    const profiles = state.sourceProfiles ?? [];
    return {
      ...state.settings,
      ...prefs,
      instanceBackup: state.settings.instanceBackup ?? DEFAULT_BACKUP_SCHEDULE,
      subtitleAutoSync: prefs.subtitleAutoSync === true,
      askUnderstood: prefs.askUnderstood === true,
      styledSubtitles: prefs.styledSubtitles === true,
      subtitleStyle: prefs.subtitleStyle ?? DEFAULT_SUBTITLE_STYLE,
      streamSort: normalizeStreamSort(prefs.streamSort, profiles, prefs.defaultRulesProfileId),
      streamSortAway: normalizeStreamSortAway(prefs.streamSortAway, profiles),
    };
  };

  /** What an import of this file would change, by name only: a value may be a secret. */
  app.post("/api/settings/import/preview", asyncRoute(async (req, res) => {
    const actor = currentUser(req);
    const authority = authorityOf(req);
    const backup = await readImport(req);
    const { loaded, missing } = await loadImportedAddons(backup);
    const servers = mediaServers.exportConfiguration(authority).connections;
    const preview = store.rehearse((state) => {
      const userId = accountIdOf(req);
      const settingsBefore = effectiveSettings(state, userId);
      const addonsBefore = structuredClone(state.addons);
      const { sourceProfiles } = applyImport(state, req, actor, backup, loaded);
      return {
        ...(backup.exportedAt ? { exportedAt: backup.exportedAt } : {}),
        settings: changedSettings(settingsBefore, effectiveSettings(state, userId)),
        addons: changedAddons(addonsBefore, state.addons),
        missing,
        newRules: sourceProfiles.imported,
        ...(backup.mediaServers === undefined ? {} : {
          mediaServers: {
            before: servers.map(({ name }) => name),
            after: backup.mediaServers.connections.map(({ name }) => name),
          },
        }),
      };
    });
    res.json(preview);
  }));
  app.post("/api/settings/import", asyncRoute(async (req, res) => {
    // Captured before the manifests are fetched: read again inside the mutator it would
    // answer `undefined` for an account switched off or signed out while this waited, and a
    // record compared against itself proves nothing.
    const actor = currentUser(req);
    const backup = await readImport(req);
    for (const remap of backup.remaps) {
      log("INFO", "A save rule named a library this instance does not have", { what: remap.what, addon: remap.addon, from: remap.from, to: remap.to ?? "default" });
    }
    // Manifests are loaded before a single write, so a broken backup changes no part of the configuration.
    const { loaded, missing } = await loadImportedAddons(backup);
    // Left out only when the person restoring was told which ones and said so.
    if (missing.length && req.query.skipMissing !== "1") {
      const addons = missing.join(", ");
      throw new AppError(`These addons from the backup could not be loaded: ${addons}. Nothing was changed.`, "err.backupAddonLoad", 502, { addons });
    }
    // The list as it is on either side of the write, read from the state the write lands on:
    // the sweep below needs the transition that really happened, not an earlier read.
    let before: ReturnType<typeof applyImport>["before"] = [];
    let sourceProfileSummary: SourceProfileImportSummary = { imported: 0, reused: 0, renamed: 0, dormant: [] };
    const applySettings = (state: State) => {
      ({ before, sourceProfiles: sourceProfileSummary } = applyImport(state, req, actor, backup, loaded));
    };
    // The remote setup a version 3 backup carries rides in the same write as the settings; a
    // file from before then leaves the current one exactly as it is.
    const mediaServersToRestore = backup.mediaServers;
    if (mediaServersToRestore === undefined) {
      await store.update(applySettings);
    } else {
      // Both halves of the file land in one update: the settings and addons the route writes
      // and the remote configuration the manager replaces, so a refusal leaves neither behind.
      await mediaServers.restoreSettingsConfiguration(authorityOf(req), mediaServersToRestore, applySettings);
    }
    streamCache.clear();
    queue.changed();
    // An import is also a removal and a switch-off: an addon the backup does not carry is gone
    // for everybody, and one it carries switched off is unusable. Both have to reach what is
    // already running on them, which no counter records.
    for (const addon of before) {
      const after = store.addons().find((item) => item.key === addon.key);
      if (addon.enabled && (!after || !after.enabled || addon.identity !== addonIdentity(after))) {
        await stopContentAccess({ addonKey: addon.key });
      }
    }
    log("INFO", "Settings backup imported", {
      addons: loaded.length,
      version: backup.version,
      remapped: backup.remaps.length,
      sourceProfiles: sourceProfileSummary,
    });
    res.json({
      settings: settingsView(req),
      addons: store.addons().map(publicAddonView),
      remapped: backup.remaps.length,
      sourceProfiles: sourceProfileSummary,
    });
  }));
  app.patch("/api/settings", asyncRoute(async (req, res) => {
    // The path is open to an ordinary user, the instance keys are not: a body that names
    // any of them is refused whole, rather than answered with a success that changed nothing.
    const body = (req.body ?? {}) as Record<string, unknown>;
    const touchesInstance = Object.keys(body).some((key) => !(PERSONAL_SETTINGS as readonly string[]).includes(key));
    // Captured here, before the token checks go out over the network: read again at the write
    // it would answer nobody for an account switched off or signed out while they ran.
    const actor = currentUser(req);
    if (actor?.role !== "admin" && touchesInstance) throw new ForbiddenError();
    const postedRemoteQuality = req.body.remoteQuality;
    if (postedRemoteQuality !== undefined) {
      if (actor?.child) throw new ForbiddenError();
      if (postedRemoteQuality !== null && !isRemoteQualitySetting(postedRemoteQuality)) throw remoteQualityInvalid();
    }
    const postedRemoteQualityDefault = req.body.remoteQualityDefault;
    if (postedRemoteQualityDefault !== undefined && postedRemoteQualityDefault !== null && !isRemoteQualityTier(postedRemoteQualityDefault)) {
      throw remoteQualityInvalid();
    }
    const postedDownloadWindow = req.body.downloadWindow === undefined
      ? undefined
      : parseDownloadWindow(req.body.downloadWindow);
    if (postedDownloadWindow === "invalid") {
      throw new AppError("The download window is not valid.", "err.downloadWindowInvalid", 400);
    }
    const postedHomeNetworks = req.body.homeNetworks === undefined
      ? undefined
      : parseHomeNetworks(req.body.homeNetworks);
    const postedSpeedLimit = req.body.downloadSpeedLimitMbps;
    let speedLimitTouched = false;
    let speedLimitUpdate = 0;
    if (postedSpeedLimit !== undefined) {
      if (typeof postedSpeedLimit !== "number" || !Number.isFinite(postedSpeedLimit)
        || !(DOWNLOAD_SPEED_LIMITS as readonly number[]).includes(postedSpeedLimit)) {
        throw new AppError("The speed limit is not valid.", "err.downloadSpeedLimitInvalid", 400);
      }
      speedLimitTouched = true;
      speedLimitUpdate = postedSpeedLimit;
    }
    let realDebridToken: string | undefined;
    if (req.body.realDebridToken !== undefined) {
      realDebridToken = normalizeToken(req.body.realDebridToken);
      if (realDebridToken) await verifyRealDebridToken(realDebridToken);
    }
    let tmdbApiKey: string | undefined;
    if (req.body.tmdbApiKey !== undefined) {
      tmdbApiKey = String(req.body.tmdbApiKey).trim();
      if (tmdbApiKey) await verifyTmdbKey(tmdbApiKey);
    }
    let mdblistApiKey: string | undefined;
    if (req.body.mdblistApiKey !== undefined) {
      mdblistApiKey = String(req.body.mdblistApiKey).trim();
      if (mdblistApiKey) await verifyMdblistKey(mdblistApiKey);
    }
    let traktClientId: string | undefined;
    if (req.body.traktClientId !== undefined) {
      traktClientId = String(req.body.traktClientId).trim();
      if (traktClientId && !/^[A-Za-z0-9_-]{16,128}$/.test(traktClientId)) {
        throw new AppError("The request is invalid.", "err.invalidRequest", 400);
      }
    }
    const languageBefore = prefsOf(req).uiLanguage;
    const userId = accountIdOf(req);
    const touchesPrefs = PERSONAL_SETTINGS.some((key) => req.body[key] !== undefined);
    if (req.body.upNextAt !== undefined && !UP_NEXT_AT.includes(req.body.upNextAt as UpNextAt)) {
      throw new AppError("The request was not understood.", "err.invalidRequest", 400);
    }
    if (req.body.stillWatching !== undefined && !STILL_WATCHING.includes(req.body.stillWatching as StillWatching)) {
      throw new AppError("The request was not understood.", "err.invalidRequest", 400);
    }
    let secondAudioLanguage: string | undefined;
    if (req.body.secondAudioLanguage !== undefined) {
      const posted = req.body.secondAudioLanguage;
      if (typeof posted !== "string" || (posted !== "none" && !normalizeLanguage(posted))) {
        throw new AppError("The request was not understood.", "err.invalidRequest", 400);
      }
      secondAudioLanguage = posted === "none" ? "none" : normalizeLanguage(posted)!;
    }
    let secondSubtitleLanguage: string | undefined;
    if (req.body.secondSubtitleLanguage !== undefined) {
      const posted = req.body.secondSubtitleLanguage;
      if (typeof posted !== "string" || (posted !== "none" && !normalizeLanguage(posted))) {
        throw new AppError("The request was not understood.", "err.invalidRequest", 400);
      }
      secondSubtitleLanguage = posted === "none" ? "none" : normalizeLanguage(posted)!;
    }
    // The shape is checked before the write so a malformed body is refused whole; a
    // well-formed one that names a feed the caller may not use has that feed dropped below.
    // A body whose arrays are larger than any account could arrange is refused too, so a
    // client cannot persist far more ids than there are rows.
    const postedLayout = req.body.homeLayout !== undefined && req.body.homeLayout !== null ? parseHomeLayout(req.body.homeLayout) : undefined;
    if (req.body.homeLayout !== undefined && req.body.homeLayout !== null
      && (!postedLayout || postedLayout.order.length > HOME_LAYOUT_ROW_LIMIT || postedLayout.hidden.length > HOME_LAYOUT_ROW_LIMIT || postedLayout.feeds.length > HOME_LAYOUT_FEED_LIMIT)) {
      throw new AppError("A Home layout must list an order, the hidden rows and the feeds.", "err.homeLayoutShape", 400);
    }
    const postedFilters = (req.body.homeLayout as Record<string, unknown> | null | undefined)?.filters;
    if (req.body.homeLayout !== undefined && req.body.homeLayout !== null && postedFilters !== undefined
      && (!Array.isArray(postedFilters)
        || postedFilters.length > HOME_FILTER_LIMIT
        || (postedLayout?.filters?.length ?? 0) !== postedFilters.length)) {
      throw new AppError("A filtered row is not valid.", "err.homeFilterInvalid", 400);
    }
    const subtitleStyle: unknown = req.body.subtitleStyle;
    const subtitleStyleHdr: unknown = req.body.subtitleStyleHdr;
    if ((subtitleStyle !== undefined && subtitleStyle !== null && !isSubtitleStyle(subtitleStyle))
      || (subtitleStyleHdr !== undefined && subtitleStyleHdr !== null && !isSubtitleStyle(subtitleStyleHdr))) {
      throw new AppError("A subtitle style must be an object of the known options.", "err.subtitleStyleShape", 400);
    }
    const postedProfile = req.body.downloadSourceProfile;
    const postedFollowProfile = req.body.followSourceProfile;
    const postedDefaultRulesProfile = req.body.defaultRulesProfileId;
    if (postedProfile !== undefined && postedProfile !== null && typeof postedProfile !== "string") {
      throw new AppError("This source profile is not available to this account.", "err.sourceProfileUnavailable", 400);
    }
    if (postedFollowProfile !== undefined && postedFollowProfile !== null && typeof postedFollowProfile !== "string") {
      throw new AppError("This source profile is not available to this account.", "err.sourceProfileUnavailable", 400);
    }
    if (postedDefaultRulesProfile !== undefined && postedDefaultRulesProfile !== null
      && typeof postedDefaultRulesProfile !== "string") {
      throw new AppError("These rules are not available.", "err.sourceProfileUnavailable", 400);
    }
    await store.update((state) => {
      // Only when the body reaches the instance half: an ordinary account writing its own
      // preferences is not making an administrator's change and must not be asked to be one.
      if (touchesInstance) assertStillAdmin(state.users ?? [], actor);
      // The limit a child is held to is the administrator's: an account made a child, switched off
      // or deleted while this write waited in the queue must not lift or recreate a limit.
      if (postedRemoteQuality !== undefined && actor) {
        const record = findUserById(state.users ?? [], actor.id);
        if (!record || record.child || record.disabled) throw new ForbiddenError();
      }
      const touched = () => JSON.stringify([state.settings, userId ? state.userData?.[userId]?.prefs : undefined]);
      const unchanged = touched();
      // The body is one flat object; each key goes to the half that owns it. Only the keys the
      // body names are written, so a preference nobody touched keeps the value it had.
      const prefs: Record<string, unknown> = { ...(userId ? state.userData?.[userId]?.prefs : undefined) };
      const offered = offeredDownloadProfiles(state, actor);
      if (postedProfile && !offered.some((profile) => profile.id === postedProfile)) {
        throw new AppError("This source profile is not available to this account.", "err.sourceProfileUnavailable", 400);
      }
      if (postedFollowProfile && !offered.some((profile) => profile.id === postedFollowProfile)) {
        throw new AppError("This source profile is not available to this account.", "err.sourceProfileUnavailable", 400);
      }
      if (postedDefaultRulesProfile
        && !(state.sourceProfiles ?? []).some((profile) =>
          profile.id === postedDefaultRulesProfile && profile.template === "rules")) {
        throw new AppError("These rules are not available.", "err.sourceProfileUnavailable", 400);
      }
      if (req.body.concurrentDownloads !== undefined) state.settings.concurrentDownloads = Math.max(1, Math.min(8, Number(req.body.concurrentDownloads) || 1));
      if (req.body.parallelPerProvider !== undefined) state.settings.parallelPerProvider = Math.max(1, Math.min(8, Number(req.body.parallelPerProvider) || 1));
      if (req.body.downloadSegments !== undefined) state.settings.downloadSegments = Math.max(1, Math.min(8, Number(req.body.downloadSegments) || 1));
      if (req.body.downloadWindow !== undefined) {
        if (postedDownloadWindow === undefined) delete state.settings.downloadWindow;
        else state.settings.downloadWindow = postedDownloadWindow;
      }
      if (postedHomeNetworks !== undefined) {
        if (postedHomeNetworks.length) state.settings.homeNetworks = postedHomeNetworks;
        else delete state.settings.homeNetworks;
      }
      if (postedRemoteQualityDefault !== undefined) {
        if (postedRemoteQualityDefault === null) delete state.settings.remoteQualityDefault;
        else state.settings.remoteQualityDefault = postedRemoteQualityDefault as RemoteQualityTier;
      }
      if (speedLimitTouched) {
        if (speedLimitUpdate === 0) delete state.settings.downloadSpeedLimitMbps;
        else state.settings.downloadSpeedLimitMbps = speedLimitUpdate;
      }
      if (req.body.uiLanguage !== undefined && isUiLanguage(req.body.uiLanguage)) prefs.uiLanguage = req.body.uiLanguage;
      if (req.body.audioLanguage !== undefined) prefs.audioLanguage = normalizeLanguage(String(req.body.audioLanguage)) ?? prefs.audioLanguage;
      if (secondAudioLanguage !== undefined) prefs.secondAudioLanguage = secondAudioLanguage;
      if (req.body.subtitleLanguage !== undefined) prefs.subtitleLanguage = normalizeLanguage(String(req.body.subtitleLanguage)) ?? prefs.subtitleLanguage;
      if (secondSubtitleLanguage !== undefined) prefs.secondSubtitleLanguage = secondSubtitleLanguage;
      if (req.body.downloadTitleLanguage !== undefined) prefs.downloadTitleLanguage = req.body.downloadTitleLanguage === "ui" ? "ui" : normalizeLanguage(String(req.body.downloadTitleLanguage)) ?? prefs.downloadTitleLanguage;
      if (req.body.mergeByName !== undefined) prefs.mergeByName = Boolean(req.body.mergeByName);
      if (req.body.trackProgress !== undefined) prefs.trackProgress = Boolean(req.body.trackProgress);
      if (req.body.showResumeRow !== undefined) prefs.showResumeRow = Boolean(req.body.showResumeRow);
      if (req.body.upNextAt !== undefined) prefs.upNextAt = req.body.upNextAt as UpNextAt;
      if (req.body.skipSegmentsAuto !== undefined) prefs.skipSegmentsAuto = Boolean(req.body.skipSegmentsAuto);
      if (req.body.subtitleAutoSync !== undefined) prefs.subtitleAutoSync = Boolean(req.body.subtitleAutoSync);
      if (req.body.askUnderstood !== undefined) prefs.askUnderstood = Boolean(req.body.askUnderstood);
      if (req.body.styledSubtitles !== undefined) prefs.styledSubtitles = Boolean(req.body.styledSubtitles);
      if (req.body.hideSpoilers !== undefined) prefs.hideSpoilers = Boolean(req.body.hideSpoilers);
      if (req.body.skipBackSubtitles !== undefined) prefs.skipBackSubtitles = Boolean(req.body.skipBackSubtitles);
      if (req.body.subtitleMenuPreferredOnly !== undefined) prefs.subtitleMenuPreferredOnly = Boolean(req.body.subtitleMenuPreferredOnly);
      if (req.body.stillWatching !== undefined) prefs.stillWatching = req.body.stillWatching as StillWatching;
      if (subtitleStyle !== undefined) {
        if (subtitleStyle === null) delete prefs.subtitleStyle;
        else prefs.subtitleStyle = canonicalSubtitleStyle(subtitleStyle as SubtitleStyle);
      }
      if (subtitleStyleHdr !== undefined) {
        if (subtitleStyleHdr === null) delete prefs.subtitleStyleHdr;
        else prefs.subtitleStyleHdr = canonicalSubtitleStyle(subtitleStyleHdr as SubtitleStyle);
      }
      if (req.body.libraryAutoScan !== undefined) state.settings.libraryAutoScan = Boolean(req.body.libraryAutoScan);
      if (req.body.libraryScanPauseOnDownload !== undefined) state.settings.libraryScanPauseOnDownload = Boolean(req.body.libraryScanPauseOnDownload);
      // Detail has to be recorded before it can be read: a line the server never wrote is not
      // something the log view can filter back into sight.
      if (req.body.logLevel !== undefined) {
        const wanted = parseLevel(req.body.logLevel);
        state.settings.logLevel = wanted;
        setLevel(wanted ?? parseLevel(process.env.LOG_LEVEL) ?? "INFO");
        log("INFO", "The server log level was changed from the interface", { level: currentLevel(), user: currentUser(req)?.username });
      }
      if (req.body.secureMode !== undefined) state.settings.secureMode = Boolean(req.body.secureMode);
      if (req.body.protectedPlayback !== undefined) state.settings.protectedPlayback = req.body.protectedPlayback === true;
      if (req.body.addonRefreshHours !== undefined) state.settings.addonRefreshHours = normalizeRefreshHours(req.body.addonRefreshHours);
      if (req.body.streamSort !== undefined) {
        const value = String(req.body.streamSort);
        const defaultRulesProfileId = postedDefaultRulesProfile === undefined
          ? prefs.defaultRulesProfileId as string | undefined
          : postedDefaultRulesProfile as string | null;
        prefs.streamSort = normalizeStreamSort(
          STREAM_SORTS.has(value) || value.startsWith("rule:") ? value : "recommended",
          state.sourceProfiles ?? [],
          defaultRulesProfileId ?? undefined,
        );
      }
      if (req.body.streamSortAway !== undefined) {
        const value: unknown = req.body.streamSortAway;
        if (value === null || value === "") {
          delete prefs.streamSortAway;
        } else {
          const normalized = normalizeStreamSortAway(value, state.sourceProfiles ?? []);
          if (normalized === undefined || normalized !== value) {
            throw new AppError("Unknown source order", "err.streamSortAwayInvalid", 400);
          }
          prefs.streamSortAway = normalized;
        }
      }
      if (req.body.tileSize !== undefined) {
        const value = String(req.body.tileSize);
        prefs.tileSize = value === "compact" || value === "small" || value === "large" || value === "xlarge" ? value : "medium";
      }
      if (req.body.catalogTileShape !== undefined) {
        prefs.catalogTileShape = String(req.body.catalogTileShape) === "wide" ? "wide" : "poster";
      }
      if (req.body.catalogOpen !== undefined) {
        prefs.catalogOpen = String(req.body.catalogOpen) === "detail" ? "detail" : "panel";
      }
      if (req.body.resumeOpen !== undefined) {
        prefs.resumeOpen = String(req.body.resumeOpen) === "play" ? "play" : "detail";
      }
      if (req.body.libraryTileShape !== undefined) {
        prefs.libraryTileShape = String(req.body.libraryTileShape) === "wide" ? "wide" : "poster";
      }
      for (const key of ["favoritesTileShape", "resumeTileShape", "followingTileShape", "listsTileShape", "searchTileShape"] as const) {
        if (req.body[key] !== undefined) prefs[key] = String(req.body[key]) === "wide" ? "wide" : "poster";
      }
      if (req.body.homeTileShape !== undefined) {
        prefs.homeTileShape = String(req.body.homeTileShape) === "wide" ? "wide" : "poster";
      }
      if (req.body.startView !== undefined) {
        const value = String(req.body.startView);
        prefs.startView = value === "catalog" || value === "library" ? value : "home";
      }
      if (req.body.libraryShelf !== undefined) {
        const value = String(req.body.libraryShelf);
        prefs.libraryShelf = value === "episodes" || value === "favorites" ? value : "resume";
      }
      if (req.body.homeLayout !== undefined) {
        if (req.body.homeLayout === null) {
          // Reset puts the rows back in their default order; the filters are rows the user
          // wrote, not an arrangement, so they stay (in their default place).
          const filters = parseHomeLayout(prefs.homeLayout)?.filters;
          if (filters?.length) prefs.homeLayout = { order: [], hidden: [], feeds: [], filters };
          else delete prefs.homeLayout;
        } else {
          const parsed = postedLayout!;
          const existingFilters = parseHomeLayout(prefs.homeLayout)?.filters;
          const filters = parsed.filters !== undefined ? parsed.filters : existingFilters;
          const usable = actor ? allowedAddons(state.addons, { id: actor.id, role: actor.role }) : [];
          const offerings = homeCatalogOfferings(usable);
          const valid = new Set(offerings.map((target) => homeFeedSelectionKey(target.addon.key, target.definition.type, target.definition.id)));
          // Only ids the account could actually arrange are kept: the built-ins it may have and
          // every catalogue its usable addons offer (its own feeds are a subset of those).
          const arrangeable = new Set<string>([
            ...homeRowOrder(actor?.role === "admin", []).map((entry) => entry.id),
            ...offerings.map((target) => homeCatalogRowId(target.addon.key, target.definition.type, target.definition.id)),
            ...(filters ?? []).map((filter) => homeFilterRowId(filter.id)),
          ]);
          const ids = (values: string[]) => [...new Set(values)].filter((id) => arrangeable.has(id)).slice(0, HOME_LAYOUT_ROW_LIMIT);
          const storedSpotlight = parseHomeLayout(prefs.homeLayout)?.spotlight ?? [];
          const rawSpotlight = (req.body.homeLayout as Record<string, unknown> | undefined)?.spotlight;
          const postedSpotlight = Array.isArray(rawSpotlight) && rawSpotlight.every((id) => typeof id === "string")
            ? rawSpotlight as string[]
            : storedSpotlight;
          const spotlight = [...new Set(postedSpotlight)]
            // Pinned lists are not known here; /api/home flags only the rows the account shows.
            .filter((id) => id !== "confirm" && (arrangeable.has(id) || /^list:[\w-]{1,80}$/.test(id)))
            .slice(0, HOME_SPOTLIGHT_LIMIT);
          prefs.homeLayout = {
            order: ids(parsed.order),
            hidden: ids(parsed.hidden),
            feeds: [...new Set(parsed.feeds.filter((key) => valid.has(key)))].slice(0, HOME_LAYOUT_FEED_LIMIT),
            ...(filters !== undefined ? { filters } : {}),
            ...(spotlight.length ? { spotlight } : {}),
          };
        }
      }
      if (postedProfile !== undefined) {
        if (postedProfile) prefs.downloadSourceProfile = postedProfile;
        else delete prefs.downloadSourceProfile;
      }
      if (postedFollowProfile !== undefined) {
        if (postedFollowProfile) prefs.followSourceProfile = postedFollowProfile;
        else delete prefs.followSourceProfile;
      }
      if (postedDefaultRulesProfile !== undefined) {
        if (postedDefaultRulesProfile) prefs.defaultRulesProfileId = postedDefaultRulesProfile;
        else delete prefs.defaultRulesProfileId;
      }
      if (postedRemoteQuality !== undefined) {
        if (postedRemoteQuality === null) delete prefs.remoteQuality;
        else prefs.remoteQuality = postedRemoteQuality as RemoteQualitySetting;
      }
      if (realDebridToken !== undefined) state.settings.realDebridToken = realDebridToken;
      if (tmdbApiKey !== undefined) state.settings.tmdbApiKey = tmdbApiKey;
      if (mdblistApiKey !== undefined) {
        if (mdblistApiKey) state.settings.mdblistApiKey = mdblistApiKey;
        else delete state.settings.mdblistApiKey;
      }
      if (traktClientId !== undefined) {
        if (traktClientId) state.settings.traktClientId = traktClientId;
        else delete state.settings.traktClientId;
      }
      if (userId && touchesPrefs) mutateData(state, userId, (data) => { data.prefs = prefs; });
      // A save that changes nothing is not written to disk.
      if (touched() === unchanged) return false;
    });
    const languageChanged = prefsOf(req).uiLanguage !== languageBefore;
    if (tmdbApiKey !== undefined || languageChanged) {
      // The metadata cache key cannot see a TMDB key change on its own.
      metaCache.clear();
      clearTrailerCache();
      // The seven-day backfill floor is measured from the last lookup, and neither a new key
      // nor a new language is visible to it. Clearing the stamps is what lets the next browse
      // ask again; needsBackfill then decides on the language, as it already does.
      await metaStore.updateAll((file) => {
        for (const [key, record] of Object.entries(file.meta)) {
          if (!record.backfilledAt) continue;
          const { backfilledAt: _dropped, ...rest } = record;
          file.meta[key] = rest;
        }
      });
      invalidateLibraryMeta();
    }
    queue.changed(); res.json(settingsView(req));
  }));
  app.get("/api/languages", (_req, res) => res.json(Object.entries(LANGUAGE_NAMES).map(([code, name]) => ({ code, name }))));
}

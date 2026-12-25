import type express from "express";
import { randomBytes } from "node:crypto";
import { allowedAddons } from "../addons.js";
import { rulesAudioMode } from "../download-rules.js";
import { ownerMayDownload, type DownloadSelection } from "../downloads.js";
import { AppError } from "../errors.js";
import { images } from "../images.js";
import { activityItems, calendarFeed, calendarItems, CALENDAR_MAX_SPAN_MS, downloadEligibility, parseFollowDefaults, undatedCalendarItems, type Follow, type FollowAutoDownload, type FollowEpisode, type FollowService, type FollowStore } from "../follows.js";
import { libraryVisible, type LibraryRecord, type Viewer } from "../libraries.js";
import type { UserPrefs } from "../store.js";
import type { DownloadTargetSettings, MetaItem } from "../types.js";
import { feedTokenMatches, type FollowDefaults, type UserData, type UserRecord } from "../users.js";
import { furthestWatched, watchedUpTo } from "../progress-series.js";
import { ForbiddenError } from "../roles.js";
import { asyncRoute, viewerOf, type RouteContext } from "./context.js";
import { createSelectionParser } from "./downloads.js";
import { admitsRemoteProviders, legacySelectionFromAdmission, materializeSourceProfileAdmission, profileSelectionReference, sourceProfileSnapshotForAdmission } from "./source-profile-selection.js";

export interface FollowDeps extends RouteContext {
  follows: FollowService;
  followStore: FollowStore;
  prefsOf(req?: express.Request): UserPrefs;
  nestedHidden(library: LibraryRecord, relative: string, viewer: Viewer | undefined): boolean;
  dataOf(req: express.Request): UserData;
  updateData(req: express.Request | undefined, mutate: (data: UserData) => void): Promise<void>;
  posterOf(value: unknown): string | undefined;
  cachedMeta(type: string, id: string, language?: string, viewer?: Viewer): Promise<MetaItem | null>;
  /** The library a rule with no library of its own lands in, resolved as the queue resolves it. */
  defaultDownloadLibrary(kind: "movie" | "series"): LibraryRecord | undefined;
  /** The ids one title goes by: a media server may know a show only by its TMDB id. */
  titleIdentity?(type: "movie" | "series", id: string): { canonical: string; aliases: string[] };
  /** Finds out the ids a title goes by when they are not known yet. */
  learnTitleIdentity?(type: "movie" | "series", id: string): Promise<void>;
}

interface FollowEpisodeView { season: number; episode: number; title?: string; released?: string; releasedSource?: "addon" | "tmdb"; dateUncertain?: boolean }
interface FollowDownloads { queued: number; waiting: number; completed: number; skipped: number; attention: number }
type FollowAutoDownloadView = Omit<FollowAutoDownload, "sourceProfile"> & {
  sourceProfile?: { profileId: string; revision: number };
};
/** The delays a follow may delete watched episodes after. */
const RETENTION_DAYS = [1, 7, 30] as const;
interface FollowView {
  id: string;
  ownerUserId: string;
  type: string;
  metaId: string;
  name: string;
  poster?: string;
  createdAt: string;
  updatedAt: string;
  enabled: boolean;
  revision: number;
  lastCheckedAt?: string;
  lastSuccessfulCheckAt?: string;
  nextCheckAt: string;
  failures: number;
  lastErrorKey?: string;
  episodeCount: number;
  nextEpisode?: FollowEpisodeView;
  latestEpisode?: FollowEpisodeView;
  autoDownload?: FollowAutoDownloadView;
  downloads: FollowDownloads;
  movie?: { released?: string; releaseKind?: FollowEpisode["releaseKind"]; theatricalAt?: string; dateUncertain?: boolean; state?: string; reasonKey?: string; reasonVars?: Record<string, string | number>; nextAttemptAt?: string; graceUntil?: string };
}

const episodeView = (episode: FollowEpisode): FollowEpisodeView => ({
  season: episode.season, episode: episode.episode,
  ...(episode.title ? { title: episode.title } : {}),
  ...(episode.released ? { released: episode.released } : {}),
  ...(episode.releasedSource ? { releasedSource: episode.releasedSource } : {}),
  ...(episode.dateUncertain ? { dateUncertain: true } : {}),
});

/** `reserved` is an episode being queued, so it counts as queued for the summary. */
const downloadsSummary = (follow: Follow): FollowDownloads => {
  const counts: FollowDownloads = { queued: 0, waiting: 0, completed: 0, skipped: 0, attention: 0 };
  for (const episode of Object.values(follow.episodes)) {
    switch (episode.download?.state) {
      case "reserved":
      case "queued": counts.queued += 1; break;
      case "waiting": counts.waiting += 1; break;
      case "completed": counts.completed += 1; break;
      case "skipped": counts.skipped += 1; break;
      case "attention": counts.attention += 1; break;
    }
  }
  return counts;
};

/** The follow as the interface reads it: the episode map is replaced by a count and
 *  the nearest episode on either side of now. */
const followView = (follow: Follow, now: number): FollowView => {
  const episodes = Object.values(follow.episodes);
  let next: FollowEpisode | undefined;
  let latest: FollowEpisode | undefined;
  for (const episode of episodes) {
    if (!episode.released) continue;
    const released = Date.parse(episode.released);
    if (released > now) {
      if (!next || released < Date.parse(next.released!)
        || (released === Date.parse(next.released!) && (episode.season < next.season || (episode.season === next.season && episode.episode < next.episode)))) next = episode;
    } else if (!latest || released > Date.parse(latest.released!)
      // A season dropped in one day answers with its last episode, not its first.
      || (released === Date.parse(latest.released!) && (episode.season > latest.season || (episode.season === latest.season && episode.episode > latest.episode)))) {
      latest = episode;
    }
  }
  const { episodes: _episodes, poster, autoDownload, ...rest } = follow;
  const autoDownloadView: FollowAutoDownloadView | undefined = autoDownload
    ? {
        ...autoDownload,
        ...(autoDownload.sourceProfile
          ? { sourceProfile: {
              profileId: autoDownload.sourceProfile.profileId,
              revision: autoDownload.sourceProfile.revision,
            } }
          : {}),
      }
    : undefined;
  return {
    ...rest,
    // Stored as the provider's address; the page only ever loads our own proxy.
    ...(poster ? { poster: images.proxied(poster) } : {}),
    episodeCount: episodes.length,
    downloads: downloadsSummary(follow),
    ...(next ? { nextEpisode: episodeView(next) } : {}),
    ...(latest ? { latestEpisode: episodeView(latest) } : {}),
    ...(autoDownloadView ? { autoDownload: autoDownloadView } : {}),
    // A film is one record; the dialog and the card read its release and download from here.
    ...(follow.type === "movie" && follow.episodes["1:1"] ? { movie: movieView(follow.episodes["1:1"]) } : {}),
  };
};

const movieView = (episode: FollowEpisode) => ({
  ...(episode.released ? { released: episode.released } : {}),
  ...(episode.releaseKind ? { releaseKind: episode.releaseKind } : {}),
  ...(episode.theatricalAt ? { theatricalAt: episode.theatricalAt } : {}),
  ...(episode.dateUncertain ? { dateUncertain: true } : {}),
  ...(episode.download ? { state: episode.download.state, ...(episode.download.reasonKey ? { reasonKey: episode.download.reasonKey } : {}), ...(episode.download.reasonVars ? { reasonVars: episode.download.reasonVars } : {}), ...(episode.download.nextAttemptAt ? { nextAttemptAt: episode.download.nextAttemptAt } : {}), ...(episode.download.graceUntil ? { graceUntil: episode.download.graceUntil } : {}) } : {}),
});

/** The pinned destination a follow stores. An explicit choice is already concrete; a rule
 *  that names no library takes the same default for the kind the door and the queue resolve,
 *  and so does a rule naming one that is gone. The caller then runs the owner check on the
 *  result, so the rule can never be pinned to a library the door would refuse. */
const pinnedTarget = (
  selection: DownloadSelection,
  libraries: LibraryRecord[],
  defaultLibraryFor: (kind: "movie" | "series") => LibraryRecord | undefined,
  kind: "movie" | "series",
): DownloadTargetSettings => {
  const rule = selection.targetSettings;
  if (rule.explicit) return rule;
  const named = rule.libraryId ? libraries.find((library) => library.id === rule.libraryId) : undefined;
  const library = named ?? defaultLibraryFor(kind);
  if (!library) throw kind === "movie"
    ? new AppError("No library takes films.", "err.noLibraryForMovies")
    : new AppError("No library takes series.", "err.noLibraryForSeries");
  return { libraryId: library.id, subfolder: rule.subfolder, layout: rule.layout, explicit: true };
};

export interface CalendarFeedDeps {
  users(): UserRecord[];
  userData(id: string): UserData;
  followsOf(id: string): Follow[];
  languageOf(id: string): string;
}

/** The public feed, reached with a token instead of a session. index.ts registers it outside
 *  `/api`, ahead of the SPA fallback, so it carries no session middleware. An unknown token,
 *  a gone account and a disabled one all answer the same bare 404, and the token is never
 *  written to the log. */
export function calendarFeedHandler(deps: CalendarFeedDeps): express.RequestHandler {
  return (req, res) => {
    const token = String(req.params.token ?? "");
    let owner: UserRecord | undefined;
    if (token) {
      for (const user of deps.users()) {
        if (!owner && feedTokenMatches(deps.userData(user.id).calendarFeedToken, token)) owner = user;
      }
    }
    if (!owner || owner.disabled || owner.child) { res.status(404).end(); return; }
    const body = calendarFeed(deps.followsOf(owner.id), Date.now(), {
      name: `${owner.username} – Stremio Offline`,
      language: deps.languageOf(owner.id),
    });
    res.setHeader("content-type", "text/calendar; charset=utf-8");
    res.setHeader("cache-control", "private, max-age=900");
    res.send(body);
  };
}

export function registerFollowRoutes(app: express.Application, deps: FollowDeps): void {
  const { store, followStore, follows, currentUser, dataOf, updateData, nestedHidden, posterOf, cachedMeta, prefsOf, defaultDownloadLibrary } = deps;
  const parseSelection = createSelectionParser({ store, currentUser, cachedMeta, nestedHidden, prefsOf, defaultDownloadLibrary });

  /** The follow the caller owns, or nothing. A follow owned by somebody else answers
   *  exactly like one that does not exist, so the route never confirms it is there. */
  const owned = (req: express.Request, id: string): Follow => {
    const owner = viewerOf(currentUser(req));
    const follow = followStore.get(id);
    if (!follow || follow.ownerUserId !== owner.id) throw new AppError("The item was not found.", "err.itemNotFound", 404);
    return follow;
  };

  const idsOf = (type: string, metaId: string): string[] => {
    const identity = type === "movie" || type === "series" ? deps.titleIdentity?.(type, metaId) : undefined;
    return [...new Set([metaId, ...(identity ? [identity.canonical, ...identity.aliases] : [])])];
  };
  const watchedOf = (data: UserData, metaId: string) => furthestWatched(idsOf("series", metaId), (id) => watchedUpTo(data, id));
  /** The follow of a title under any id it goes by, the asked one first. */
  const followOf = (ownerUserId: string, type: string, metaId: string): Follow | undefined => {
    for (const id of idsOf(type, metaId)) {
      const follow = followStore.findByMeta(ownerUserId, type, id);
      if (follow) return follow;
    }
    return undefined;
  };

  app.get("/api/follows", (req, res) => {
    const owner = viewerOf(currentUser(req));
    const now = Date.now();
    res.json({ follows: followStore.listForOwner(owner.id).map((follow) => followView(follow, now)) });
  });

  /** The stored wizard choices as the caller may still use them: addon keys they can no
   *  longer reach and a target library they can no longer see are dropped. What is left is a
   *  suggestion the wizard opens with, never a grant. */
  const visibleFollowDefaults = (req: express.Request): FollowDefaults | null => {
    const stored = dataOf(req).followDefaults;
    if (!stored) return null;
    const viewer = viewerOf(currentUser(req));
    const allowed = new Set(allowedAddons(store.addons(), viewer).filter((addon) => addon.enabled && addon.role !== "catalog").map((addon) => addon.key));
    const libraries = store.libraries();
    const { selection, target, ...rest } = stored;
    const targetVisible = target && libraries.some((library) =>
      library.id === target.libraryId && libraryVisible(library, viewer) && !nestedHidden(library, target.subfolder ?? "", viewer));
    return {
      ...rest,
      ...(selection ? { selection: { ...selection, addonKeys: selection.addonKeys.filter((key) => allowed.has(key)) } } : {}),
      ...(target && targetVisible ? { target } : {}),
    };
  };

  // Registered before any `/api/follows/:id`, so `defaults`, `calendar` and `activity`
  // are never read as an id.
  app.get("/api/follows/defaults", (req, res) => {
    res.json({ defaults: visibleFollowDefaults(req) });
  });

  app.put("/api/follows/defaults", asyncRoute(async (req, res) => {
    const defaults = parseFollowDefaults(req.body);
    if (!defaults) throw new AppError("The follow defaults are not valid.", "err.followInvalid");
    await updateData(req, (data) => { data.followDefaults = defaults; });
    res.status(204).end();
  }));

  app.get("/api/follows/calendar", (req, res) => {
    const owner = viewerOf(currentUser(req));
    const from = Date.parse(String(req.query.from ?? ""));
    const to = Date.parse(String(req.query.to ?? ""));
    if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from) || to - from > CALENDAR_MAX_SPAN_MS) {
      throw new AppError("The calendar window is not valid.", "err.followInvalid");
    }
    const items = calendarItems(followStore.listForOwner(owner.id), from, to, Date.now())
      .map((item) => ({ ...item, poster: images.proxied(item.poster) }));
    const undated = undatedCalendarItems(followStore.listForOwner(owner.id), 100)
      .map((item) => ({ ...item, poster: images.proxied(item.poster) }));
    res.json({ items, undated });
  });

  app.get("/api/follows/activity", (req, res) => {
    const owner = viewerOf(currentUser(req));
    const requested = Number(req.query.limit);
    const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, Math.trunc(requested))) : 50;
    const items = activityItems(followStore.listForOwner(owner.id), limit)
      .map((item) => ({ ...item, poster: images.proxied(item.poster) }));
    res.json({ items });
  });

  // The private feed a calendar app subscribes to. Registered before `/api/follows/:id`, so
  // `calendar-feed` is never read as an id.
  app.get("/api/follows/calendar-feed", (req, res) => {
    res.json({ token: dataOf(req).calendarFeedToken ?? null });
  });

  app.post("/api/follows/calendar-feed", asyncRoute(async (req, res) => {
    const token = randomBytes(32).toString("base64url");
    await updateData(req, (data) => { data.calendarFeedToken = token; });
    res.json({ token });
  }));

  app.delete("/api/follows/calendar-feed", asyncRoute(async (req, res) => {
    await updateData(req, (data) => { delete data.calendarFeedToken; });
    res.status(204).end();
  }));

  app.post("/api/follows", asyncRoute(async (req, res) => {
    const account = currentUser(req);
    const owner = viewerOf(account);
    if (account?.child && (req.body?.autoDownload != null || req.body?.retention != null)) throw new ForbiddenError();
    const type = String(req.body?.type ?? "").trim();
    const metaId = String(req.body?.id ?? "").trim();
    const name = String(req.body?.name ?? "").trim();
    if (!type || !metaId || !name || (type !== "series" && type !== "movie")) throw new AppError("The followed series is missing a type, an id or a name.", "err.followInvalid");
    const addonKey = typeof req.body?.addonKey === "string" ? req.body.addonKey.trim() : "";
    if (!followOf(owner.id, type, metaId)) await deps.learnTitleIdentity?.(type, metaId).catch(() => undefined);
    // Most add-ons list episodes and sources by IMDb id only. A title picked in an add-on keeps the
    // id that add-on gave it.
    const kept = addonKey ? metaId : deps.titleIdentity?.(type, metaId).canonical ?? metaId;
    const follow = followOf(owner.id, type, metaId) ?? await followStore.create({ ownerUserId: owner.id, type, metaId: kept, name, poster: posterOf(req.body?.poster), ...(addonKey ? { addonKey } : {}) }, Date.now());
    // The first check runs now rather than at the next tick, so the episodes are known
    // while the person who just followed is still looking.
    void follows.check(follow.id, "schedule").catch(() => undefined);
    res.status(201).json(followView(follow, Date.now()));
  }));

  app.patch("/api/follows/:id", asyncRoute(async (req, res) => {
    const account = currentUser(req);
    const owner = viewerOf(account);
    const follow = owned(req, String(req.params.id));
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (account?.child && ((body.autoDownload !== undefined && body.autoDownload !== null)
      || (body.retention !== undefined && body.retention !== null))) {
      throw new ForbiddenError();
    }
    // Judged before anything is stored, so a refused change leaves nothing behind.
    // Retention opts the follow in on its own; a non-administrator may not turn it on, and a
    // film has nothing to delete. `null` clears it and is allowed for anyone.
    let retention: FollowAutoDownload["retention"] | null | undefined;
    if ("retention" in body) {
      if (body.retention === null) {
        retention = null;
      } else {
        const item = typeof body.retention === "object" && body.retention ? body.retention as Record<string, unknown> : {};
        const afterWatchedDays = Number(item.afterWatchedDays);
        if (follow.type === "movie" || !RETENTION_DAYS.includes(afterWatchedDays as 1 | 7 | 30)) {
          throw new AppError("The followed series is missing a type, an id or a name.", "err.followInvalid");
        }
        if (owner.role !== "admin") throw new AppError("Only an administrator can delete watched episodes automatically.", "err.followRetentionAdmin", 403);
        retention = { afterWatchedDays: afterWatchedDays as 1 | 7 | 30 };
      }
    }
    if ("autoDownload" in body) {
      const raw = body.autoDownload;
      if (raw === null) {
        await follows.setAutoDownload(follow.id, owner.id, null);
      } else {
        const item = typeof raw === "object" && raw ? raw as Record<string, unknown> : {};
        // A film has no episodes to start from; it downloads whenever it comes out.
        if (follow.type === "movie" && item.startMode === "ahead") throw new AppError("The followed series is missing a type, an id or a name.", "err.followInvalid");
        const startMode = follow.type === "movie" ? "new" : item.startMode === "from" ? "from" : item.startMode === "new" ? "new" : item.startMode === "ahead" ? "ahead" : undefined;
        if (!startMode) throw new AppError("The followed series is missing a type, an id or a name.", "err.followInvalid");
        let startSeason: number | undefined;
        let startEpisode: number | undefined;
        if (startMode === "from" && follow.type !== "movie") {
          startSeason = Number(item.startSeason);
          startEpisode = Number(item.startEpisode);
          if (!Number.isInteger(startSeason) || startSeason < 1 || !Number.isInteger(startEpisode) || startEpisode < 1) {
            throw new AppError("The followed series is missing a type, an id or a name.", "err.followInvalid");
          }
        }
        let aheadCount: number | undefined;
        if (startMode === "ahead") {
          aheadCount = Number(item.aheadCount);
          if (!Number.isInteger(aheadCount) || aheadCount < 1 || aheadCount > 10) {
            throw new AppError("The followed series is missing a type, an id or a name.", "err.followInvalid");
          }
        }
        let graceDays: number | undefined;
        if (item.graceDays !== undefined && item.graceDays !== null) {
          graceDays = Number(item.graceDays);
          if (!Number.isInteger(graceDays) || graceDays < 0 || graceDays > 30) throw new AppError("The followed series is missing a type, an id or a name.", "err.followInvalid");
        }
        const profileReference = profileSelectionReference(item.selection);
        const admission = profileReference.present
          ? materializeSourceProfileAdmission(
              deps,
              currentUser(req),
              profileReference.reference,
              follow.type === "movie" ? "movie" : "episode",
            )
          : undefined;
        if (admission && graceDays !== undefined && graceDays > 0
          && (admission.profile.template !== "rules"
            || rulesAudioMode(admission.policy) !== "prefer")) {
          throw new AppError("The followed series is missing a type, an id or a name.", "err.followInvalid");
        }
        const sourceProfile = admission
          ? sourceProfileSnapshotForAdmission(store.sourceProfiles(), admission.profile)
          : undefined;
        const selection = await parseSelection(req, {
          selection: admission ? legacySelectionFromAdmission(admission) : item.selection,
          remoteProviders: admitsRemoteProviders(admission),
          target: item.target,
          metaType: follow.type,
          parentId: follow.metaId,
        });
        const libraries = store.libraries();
        const targetSettings = pinnedTarget(selection, libraries, defaultDownloadLibrary, follow.type === "movie" ? "movie" : "series");
        // The rule may name a library that is gone, in which case the pinned target is the
        // default the door did not look at. Check it here too, so the rule is refused rather
        // than stored and paused by the queue's first check.
        if (!ownerMayDownload({ owner: currentUser(req), addons: store.addons(), libraries }, { libraryId: targetSettings.libraryId })) {
          throw new AppError("This account may not download to the library.", "err.downloadLibraryNotAllowed", 403);
        }
        const value: Omit<FollowAutoDownload, "enabledAt" | "blockedKey"> = {
          startMode,
          ...(startSeason != null ? { startSeason } : {}),
          ...(startEpisode != null ? { startEpisode } : {}),
          ...(aheadCount != null ? { aheadCount } : {}),
          ...(graceDays ? { graceDays } : {}),
          selection: admission
            ? {
                ...legacySelectionFromAdmission(admission),
                titleLanguage: selection.titleLanguage,
                targetSettings,
              }
            : { ...selection, targetSettings },
          ...(sourceProfile ? { sourceProfile } : {}),
        };
        await follows.setAutoDownload(follow.id, owner.id, value);
      }
    }
    const updated = await followStore.update(follow.id, (current) => {
      if (typeof body.enabled === "boolean") current.enabled = body.enabled;
      if (retention !== undefined && current.autoDownload) {
        if (retention === null) delete current.autoDownload.retention;
        else current.autoDownload.retention = retention;
      }
      current.revision += 1;
    });
    res.json(followView(updated, Date.now()));
  }));

  app.delete("/api/follows/:id", asyncRoute(async (req, res) => {
    const follow = owned(req, String(req.params.id));
    await followStore.remove(follow.id);
    res.status(204).end();
  }));

  app.post("/api/follows/:id/check", asyncRoute(async (req, res) => {
    const owner = viewerOf(currentUser(req));
    const follow = owned(req, String(req.params.id));
    const checked = await follows.checkNow(follow.id, owner.id);
    res.json(followView(checked ?? follow, Date.now()));
  }));

  app.get("/api/follows/new-episodes", (req, res) => {
    const owner = viewerOf(currentUser(req));
    const data = dataOf(req);
    res.json({ items: follows.newEpisodes(owner.id, (metaId) => watchedOf(data, metaId)).map((item) => ({ ...item, poster: images.proxied(item.poster) })) });
  });

  app.get("/api/follows/by-meta/:type/:id", (req, res) => {
    const owner = viewerOf(currentUser(req));
    const follow = followOf(owner.id, String(req.params.type), String(req.params.id));
    // Not following is an ordinary answer for every series detail, not a failure to log.
    res.json({ follow: follow ? followView(follow, Date.now()) : null });
  });

  app.get("/api/follows/:id/episodes", (req, res) => {
    const follow = owned(req, String(req.params.id));
    const now = Date.now();
    const watched = watchedOf(dataOf(req), follow.metaId);
    const episodes = Object.values(follow.episodes)
      .map((episode) => ({
        key: episode.key, season: episode.season, episode: episode.episode,
        ...(episode.title ? { title: episode.title } : {}),
        ...(episode.released ? { released: episode.released } : {}),
        ...(episode.releasedSource ? { releasedSource: episode.releasedSource } : {}),
        ...(episode.dateUncertain ? { dateUncertain: true } : {}),
        ...(episode.ambiguous ? { ambiguous: true } : {}),
        eligibility: downloadEligibility(follow, episode, now, watched),
        ...(episode.download ? {
          download: Object.fromEntries(
            Object.entries(episode.download).filter(([key]) =>
              key !== "sourceAdmission" && key !== "sourceGraceDays" && key !== "legacyRule"
              && key !== "localCopy"),
          ),
        } : {}),
      }))
      .sort((left, right) => left.season - right.season || left.episode - right.episode);
    res.json({ episodes });
  });

  app.get("/api/follows/:id/preview", (req, res) => {
    const follow = owned(req, String(req.params.id));
    const startMode = req.query.startMode === "from" ? "from" : req.query.startMode === "new" ? "new" : req.query.startMode === "ahead" ? "ahead" : undefined;
    if (!startMode) throw new AppError("The followed series is missing a type, an id or a name.", "err.followInvalid");
    let startSeason: number | undefined;
    let startEpisode: number | undefined;
    if (startMode === "from") {
      startSeason = Number(req.query.startSeason);
      startEpisode = Number(req.query.startEpisode);
      if (!Number.isInteger(startSeason) || startSeason < 1 || !Number.isInteger(startEpisode) || startEpisode < 1) {
        throw new AppError("The followed series is missing a type, an id or a name.", "err.followInvalid");
      }
    }
    let aheadCount: number | undefined;
    if (startMode === "ahead") {
      aheadCount = Number(req.query.aheadCount);
      if (!Number.isInteger(aheadCount) || aheadCount < 1 || aheadCount > 10) {
        throw new AppError("The followed series is missing a type, an id or a name.", "err.followInvalid");
      }
    }
    const eligible = follows.preview(follow, {
      startMode,
      ...(startSeason != null ? { startSeason } : {}),
      ...(startEpisode != null ? { startEpisode } : {}),
      ...(aheadCount != null ? { aheadCount } : {}),
    });
    const episodes = eligible.slice(0, 50).map((episode) => ({
      key: episode.key, season: episode.season, episode: episode.episode,
      ...(episode.title ? { title: episode.title } : {}),
    }));
    res.json({ count: eligible.length, episodes });
  });

  app.post("/api/follows/:id/episodes/:key/skip", asyncRoute(async (req, res) => {
    const owner = viewerOf(currentUser(req));
    const follow = owned(req, String(req.params.id));
    await follows.skipEpisode(follow.id, owner.id, String(req.params.key));
    res.status(204).end();
  }));

  app.post("/api/follows/:id/episodes/:key/retry", asyncRoute(async (req, res) => {
    const owner = viewerOf(currentUser(req));
    const follow = owned(req, String(req.params.id));
    await follows.retryEpisode(follow.id, owner.id, String(req.params.key));
    res.status(204).end();
  }));
}

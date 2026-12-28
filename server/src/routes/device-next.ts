import type express from "express";
import { deviceNext } from "../device-next.js";
import { mayDownloadToDevice } from "../downloads.js";
import { AppError } from "../errors.js";
import type { Viewer } from "../libraries.js";
import { furthestWatched, watchedUpTo } from "../progress-series.js";
import type { MetaItem } from "../types.js";
import type { UserData } from "../users.js";
import { isFilmWatched, seriesWatchState } from "../watch-history.js";
import { asyncRoute, viewerOf, type RouteContext } from "./context.js";
import type { ListRoutes } from "./lists.js";

export interface DeviceNextDeps extends RouteContext {
  cachedMeta(type: string, id: string, language?: string, viewer?: Viewer): Promise<MetaItem | null>;
  dataOf(req: express.Request): UserData;
  /** Every id a film goes by, its own first. */
  filmIds(id: string): string[];
  listTitles: ListRoutes["titlesOf"];
  localCopyForDevice(type: string, id: string, viewer: Viewer): Promise<{ path: string; libraryId: string } | undefined>;
  prefsOf(req: express.Request): { uiLanguage: string };
  /** Every id the show goes by, its own first. */
  seriesIds(id: string): string[];
}

/** More than the ten a person may ask for, because the device leaves out what was removed from it by hand. */
const MOST = 40;
/** What a list brings at once, from its top. The rest comes as these are watched. */
const LIST_FILMS = 50;
const LIST_SHOWS = 20;

export function registerDeviceNextRoutes(app: express.Application, deps: DeviceNextDeps): void {
  const { store, currentUser, cachedMeta, dataOf, filmIds, listTitles, localCopyForDevice, prefsOf, requireAccess, seriesIds } = deps;

  const saver = (req: express.Request) => {
    const user = currentUser(req);
    if (!user || !mayDownloadToDevice(user)) {
      throw new AppError("This account may not save to the device.", "err.downloadDeviceNotAllowed", 403);
    }
    return user;
  };
  /** Rules change under the same name, and a source is chosen only by their newest wording. */
  const newestRules = (req: express.Request) => {
    const asked = String(req.query.profile ?? "");
    const profile = asked ? store.sourceProfiles().find((candidate) => candidate.id === asked) : undefined;
    return profile ? { profile: { profileId: profile.id, revision: profile.revision } } : {};
  };

  /** Which episodes of a show the phone app is to have in the device now, and which it may let go. */
  app.get("/api/device-next/:id", asyncRoute(async (req, res) => {
    const user = saver(req);
    const count = Number(req.query.count);
    if (!Number.isInteger(count) || count < 1 || count > MOST) {
      throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    }
    const id = String(req.params.id), viewer = viewerOf(user);
    const meta = await cachedMeta("series", id, prefsOf(req).uiLanguage, viewer);
    const ids = [...new Set([id, ...seriesIds(id)])], data = dataOf(req);
    const answer = deviceNext(meta?.videos, furthestWatched(ids, (one) => watchedUpTo(data, one)), seriesWatchState(data, ids), count, Date.now());
    if (!answer) throw new AppError("The metadata was not found.", "err.metaNotFound", 404);
    const next = await Promise.all(answer.next.map(async (episode) => {
      const local = await localCopyForDevice("series", episode.videoId, viewer);
      return local ? { ...episode, path: local.path } : episode;
    }));
    requireAccess(req, { permission: "downloadToDevice" });
    res.setHeader("cache-control", "private, no-store");
    res.json({ next, watched: answer.watched, ids, ...newestRules(req) });
  }));

  /** What a list holds, which of its films were watched, and which titles the phone app is to have now. */
  app.get("/api/device-list/:id", asyncRoute(async (req, res) => {
    const user = saver(req), viewer = viewerOf(user);
    const { name, items, local } = await listTitles(req, String(req.params.id));
    const data = dataOf(req);
    let films = 0, shows = 0;
    const titles = await Promise.all(items.map(async (item) => {
      const film = item.type === "movie", ids = film ? filmIds(item.id) : seriesIds(item.id);
      const watched = film && isFilmWatched(data, ids);
      const wanted = film ? !watched && films++ < LIST_FILMS : shows++ < LIST_SHOWS;
      // With one id only, the library may hold it under the other, which is then looked up.
      const copy = film && wanted && local.size && (ids.length < 2 || ids.some((id) => local.has(`movie:${id}`))) ? await localCopyForDevice("movie", item.id, viewer) : undefined;
      return {
        type: item.type, id: item.id, ids: [...new Set([item.id, ...ids])], title: item.name,
        ...(item.year ? { year: Number.parseInt(item.year, 10) || undefined } : {}), ...(item.poster ? { poster: item.poster } : {}),
        ...(watched ? { watched } : {}), ...(wanted ? { wanted } : {}), ...(copy ? { path: copy.path } : {}),
      };
    }));
    requireAccess(req, { permission: "downloadToDevice" });
    res.setHeader("cache-control", "private, no-store");
    res.json({ name, titles, ...newestRules(req) });
  }));
}

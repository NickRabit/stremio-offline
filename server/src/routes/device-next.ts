import type express from "express";
import { deviceNext } from "../device-next.js";
import { mayDownloadToDevice } from "../downloads.js";
import { AppError } from "../errors.js";
import type { Viewer } from "../libraries.js";
import { finishedUpTo, furthestWatched, watchedUpTo } from "../progress-series.js";
import type { MetaItem } from "../types.js";
import type { UserData } from "../users.js";
import { seriesWatchState } from "../watch-history.js";
import { asyncRoute, viewerOf, type RouteContext } from "./context.js";

export interface DeviceNextDeps extends RouteContext {
  cachedMeta(type: string, id: string, language?: string, viewer?: Viewer): Promise<MetaItem | null>;
  dataOf(req: express.Request): UserData;
  localCopyForDevice(type: string, id: string, viewer: Viewer): Promise<{ path: string; libraryId: string } | undefined>;
  prefsOf(req: express.Request): { uiLanguage: string };
  /** Every id the show goes by, its own first. */
  seriesIds(id: string): string[];
}

/** More than the ten a person may ask for, because the device leaves out what was removed from it by hand. */
const MOST = 40;

export function registerDeviceNextRoutes(app: express.Application, deps: DeviceNextDeps): void {
  const { store, currentUser, cachedMeta, dataOf, localCopyForDevice, prefsOf, requireAccess, seriesIds } = deps;

  /** Which episodes of a show the phone app is to have in the device now, and which it may let go. */
  app.get("/api/device-next/:id", asyncRoute(async (req, res) => {
    const user = currentUser(req);
    if (!user || !mayDownloadToDevice(user)) {
      throw new AppError("This account may not save to the device.", "err.downloadDeviceNotAllowed", 403);
    }
    const count = Number(req.query.count);
    if (!Number.isInteger(count) || count < 1 || count > MOST) {
      throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    }
    const id = String(req.params.id), viewer = viewerOf(user);
    const meta = await cachedMeta("series", id, prefsOf(req).uiLanguage, viewer);
    const ids = [...new Set([id, ...seriesIds(id)])], data = dataOf(req);
    const finished = furthestWatched(ids, (one) => finishedUpTo(data, one));
    const answer = deviceNext(meta?.videos, furthestWatched(ids, (one) => watchedUpTo(data, one)), { finished, ...seriesWatchState(data, ids) }, count, Date.now());
    if (!answer) throw new AppError("The metadata was not found.", "err.metaNotFound", 404);
    const next = await Promise.all(answer.next.map(async (episode) => {
      const local = await localCopyForDevice("series", episode.videoId, viewer);
      return local ? { ...episode, path: local.path } : episode;
    }));
    requireAccess(req, { permission: "downloadToDevice" });
    const asked = String(req.query.profile ?? "");
    const profile = asked ? store.sourceProfiles().find((candidate) => candidate.id === asked) : undefined;
    res.setHeader("cache-control", "private, no-store");
    // Rules change under the same name, and a source is chosen only by their newest wording.
    res.json({ next, watched: answer.watched, ids, ...(profile ? { profile: { profileId: profile.id, revision: profile.revision } } : {}) });
  }));
}

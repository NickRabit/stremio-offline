import type express from "express";
import { deviceNext } from "../device-next.js";
import { mayDownloadToDevice } from "../downloads.js";
import { AppError } from "../errors.js";
import type { Viewer } from "../libraries.js";
import { runtimeMinutes } from "../library-runtime.js";
import { mapBounded } from "../map-bounded.js";
import { furthestWatched, watchedUpTo } from "../progress-series.js";
import type { MetaItem } from "../types.js";
import type { UserData } from "../users.js";
import { isFilmWatched, seriesWatchState } from "../watch-history.js";
import { asyncRoute, viewerOf, type RouteContext } from "./context.js";
import type { ListRoutes } from "./lists.js";
import type { NamedTitle } from "./personal.js";

export interface DeviceNextDeps extends RouteContext {
  cachedMeta(type: string, id: string, language?: string, viewer?: Viewer): Promise<MetaItem | null>;
  dataOf(req: express.Request): UserData;
  /** Every id a film goes by, its own first. */
  filmIds(id: string): string[];
  listTitles: ListRoutes["titlesOf"];
  listsOf: ListRoutes["listsOf"];
  favoriteTitles(req: express.Request): Promise<{ items: NamedTitle[]; partial: boolean }>;
  startedTitles(req: express.Request): Promise<{ items: NamedTitle[]; partial: boolean }>;
  /** Asks once for the other id of a title known only by its TMDB one. */
  learnTitleIdentity(type: "movie" | "series", id: string): Promise<void>;
  /** The titles a library is bound to, by "type:id". */
  localTitles(viewer: Viewer): ReadonlyMap<string, string>;
  localCopyForDevice(type: string, id: string, viewer: Viewer): Promise<{ path: string; libraryId: string } | undefined>;
  prefsOf(req: express.Request): { uiLanguage: string };
  /** The address a client loads a picture from. */
  proxied(url?: string): string | undefined;
  /** Bytes of a file of the library, when it is known. */
  sizeOf(path: string): Promise<number | undefined>;
  /** Every id the show goes by, its own first. */
  seriesIds(id: string): string[];
}

/** More than the ten a person may ask for, because the device leaves out what was removed from it by hand. */
const MOST = 40;
/** What a list brings at once, from its top. The rest comes as these are watched. */
const LIST_FILMS = 50;
const LIST_SHOWS = 20;
const STARTED = 5;
const LEARN_MS = 3_000;
const TRIP_FILMS = 30;
const TRIP_SHOWS = 12;
const TRIP_LISTS = 5;
const TRIP_EPISODES = 10;

export function registerDeviceNextRoutes(app: express.Application, deps: DeviceNextDeps): void {
  const { store, currentUser, cachedMeta, dataOf, favoriteTitles, filmIds, learnTitleIdentity, listTitles, listsOf, localCopyForDevice, localTitles, prefsOf, proxied, requireAccess, seriesIds, sizeOf, startedTitles } = deps;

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

  const nextOf = async (req: express.Request, id: string, ids: string[], viewer: Viewer, count: number) => {
    const meta = await cachedMeta("series", id, prefsOf(req).uiLanguage, viewer), data = dataOf(req);
    return { meta, answer: deviceNext(meta?.videos, furthestWatched(ids, (one) => watchedUpTo(data, one)), seriesWatchState(data, ids), count, Date.now()) };
  };

  /** Which episodes of a show the phone app is to have in the device now, and which it may let go. */
  app.get("/api/device-next/:id", asyncRoute(async (req, res) => {
    const user = saver(req);
    const count = Number(req.query.count);
    if (!Number.isInteger(count) || count < 1 || count > MOST) {
      throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    }
    const id = String(req.params.id), viewer = viewerOf(user);
    const ids = [...new Set([id, ...seriesIds(id)])];
    const { answer } = await nextOf(req, id, ids, viewer, count);
    if (!answer) throw new AppError("The metadata was not found.", "err.metaNotFound", 404);
    const next = await Promise.all(answer.next.map(async (episode) => {
      const local = await localCopyForDevice("series", episode.videoId, viewer);
      return local ? { ...episode, path: local.path } : episode;
    }));
    requireAccess(req, { permission: "downloadToDevice" });
    res.setHeader("cache-control", "private, no-store");
    res.json({ next, watched: answer.watched, ids, ...newestRules(req) });
  }));

  const idsOf = (item: NamedTitle) => [...new Set([item.id, ...(item.type === "movie" ? filmIds(item.id) : seriesIds(item.id))])];
  /** The add-on and the media server may know one title by different ids. */
  const learnIds = async (items: NamedTitle[]): Promise<void> => {
    const unknown = items.filter((item) => item.id.startsWith("tmdb:") && idsOf(item).length === 1), until = Date.now() + LEARN_MS;
    for (let at = 0; at < unknown.length && Date.now() < until; at += 8) {
      await Promise.all(unknown.slice(at, at + 8).map(({ type, id }) => learnTitleIdentity(type, id).catch(() => undefined)));
    }
  };
  /** A title starred or begun in more places is one title. */
  const once = (items: NamedTitle[]): NamedTitle[] => {
    const seen = new Set<string>();
    return items.filter((item) => {
      const keys = idsOf(item).map((id) => `${item.type}:${id}`), known = keys.some((key) => seen.has(key));
      for (const key of keys) seen.add(key);
      return !known;
    });
  };
  /** A list, the stars under "favorites" and what was begun under "resume". No list has such an id. */
  const titlesOf = async (req: express.Request, id: string): Promise<{ name?: string; items: NamedTitle[]; partial?: boolean }> => {
    if (id !== "favorites" && id !== "resume") return listTitles(req, id);
    const { items, partial } = await (id === "favorites" ? favoriteTitles : startedTitles)(req);
    await learnIds(items);
    return { items: id === "resume" ? once(items).slice(0, STARTED) : once(items), partial };
  };

  /** What a list holds, which of its films were watched, and which titles the phone app is to have now. */
  app.get("/api/device-list/:id", asyncRoute(async (req, res) => {
    const user = saver(req), viewer = viewerOf(user), list = String(req.params.id);
    const { name, items, partial } = await titlesOf(req, list);
    const data = dataOf(req), local = localTitles(viewer);
    let films = 0, shows = 0;
    const titles = await Promise.all(items.map(async (item) => {
      const film = item.type === "movie", ids = idsOf(item);
      // Begun once more, whether it was ever finished says nothing.
      const watched = film && list !== "resume" && isFilmWatched(data, ids);
      const wanted = film ? !watched && films++ < LIST_FILMS : shows++ < LIST_SHOWS;
      // With one id only, the library may hold it under the other, which is then looked up.
      const copy = film && wanted && local.size && (ids.length < 2 || ids.some((id) => local.has(`movie:${id}`))) ? await localCopyForDevice("movie", item.id, viewer) : undefined;
      return {
        type: item.type, id: item.id, ids, title: item.name,
        ...(item.year ? { year: Number.parseInt(item.year, 10) || undefined } : {}), ...(item.poster ? { poster: item.poster } : {}),
        ...(watched ? { watched } : {}), ...(wanted ? { wanted } : {}), ...(copy ? { path: copy.path } : {}),
      };
    }));
    requireAccess(req, { permission: "downloadToDevice" });
    res.setHeader("cache-control", "private, no-store");
    res.json({ ...(name === undefined ? {} : { name }), titles, ...(partial ? { partial } : {}), ...newestRules(req) });
  }));

  /** What the account could take on a trip, the best first. The page chooses from it, so nothing is ever removed by this answer. */
  app.get("/api/device-trip", asyncRoute(async (req, res) => {
    const user = saver(req), viewer = viewerOf(user), data = dataOf(req);
    const lists = listsOf(req).slice(0, TRIP_LISTS);
    const [started, starred, ...listed] = await Promise.all([startedTitles(req), favoriteTitles(req), ...lists.map((id) => listTitles(req, id).catch(() => ({ items: [] })))]);
    const began = new Set(started.items);
    const all = [...started.items, ...starred.items, ...listed.flatMap(({ items }) => items)];
    await learnIds(all);
    const local = localTitles(viewer);
    // A star in the library names no poster, and the same title in a list may.
    const posters = new Map<string, string>();
    for (const item of all) for (const id of item.poster ? idsOf(item) : []) if (!posters.has(`${item.type}:${id}`)) posters.set(`${item.type}:${id}`, item.poster!);
    const pictured = (item: NamedTitle, meta: MetaItem | null) => {
      const poster = item.poster ?? idsOf(item).map((id) => posters.get(`${item.type}:${id}`)).find(Boolean) ?? proxied(meta?.poster);
      return poster ? { poster } : {};
    };
    let films = 0, shows = 0;
    const chosen = once(all).filter((item) => item.type === "movie"
      ? (began.has(item) || !isFilmWatched(data, idsOf(item))) && films++ < TRIP_FILMS : shows++ < TRIP_SHOWS);
    const copied = async (type: "movie" | "series", id: string, ids: string[], held: string) => {
      if (!local.size || ids.length > 1 && !ids.some((one) => local.has(`${type}:${one}`))) return {};
      const copy = await localCopyForDevice(type, held, viewer), size = copy && await sizeOf(copy.path);
      return copy ? { path: copy.path, ...(size ? { size } : {}) } : {};
    };
    const language = prefsOf(req).uiLanguage;
    const titles = await mapBounded(chosen, 4, async (item) => {
      const ids = idsOf(item);
      const about = { type: item.type, id: item.id, ids, title: item.name };
      const year = Number.parseInt(item.year ?? "", 10) || undefined;
      if (item.type === "movie") {
        const [copy, meta] = await Promise.all([copied("movie", item.id, ids, item.id), cachedMeta("movie", item.id, language, viewer).catch(() => null)]);
        const minutes = runtimeMinutes(meta);
        return { ...about, ...pictured(item, meta), ...(year ? { year } : {}), ...(minutes ? { minutes } : {}), ...copy };
      }
      const { meta, answer } = await nextOf(req, item.id, ids, viewer, TRIP_EPISODES).catch(() => ({ meta: null, answer: undefined }));
      const runtimes = new Map((meta?.videos ?? []).map((video) => [String(video.id ?? "").trim(), video.runtime]));
      const episodes = await Promise.all((answer?.next ?? []).map(async (episode) => {
        const minutes = runtimeMinutes({ runtime: runtimes.get(episode.videoId) }) ?? runtimeMinutes(meta);
        return { ...episode, ...(minutes ? { minutes } : {}), ...await copied("series", item.id, ids, episode.videoId) };
      }));
      return episodes.length ? { ...about, ...pictured(item, meta), episodes } : undefined;
    });
    requireAccess(req, { permission: "downloadToDevice" });
    res.setHeader("cache-control", "private, no-store");
    res.json({ titles: titles.filter((title) => title !== undefined), ...(started.partial || starred.partial ? { partial: true } : {}), ...newestRules(req) });
  }));
}

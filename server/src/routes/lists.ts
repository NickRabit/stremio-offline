import { membershipEdits } from "../offline-membership.js";
import type express from "express";
import type { FetchLike } from "../debrid.js";
import { AppError } from "../errors.js";
import type { Viewer } from "../libraries.js";
import {
  itemAvailability,
  itemVisible,
  listPoster,
  LIST_LIMITS,
  listDescription,
  listName,
  listSort,
  listYear,
  newListId,
  readableBy,
  sortItems,
  type ListItemView,
  type ListSource,
  type ListStore,
  type ListSummary,
  type StoredList,
  type StoredListItem,
} from "../lists.js";
import { matchListFile, readListFile } from "../list-import.js";
import type { ListSync } from "../list-sync.js";
import { isMediaServerKind, type MediaServerKind, type PublicRemoteLibrary } from "../media-server-types.js";
import { mdblistPaused } from "../mdblist.js";
import {
  MdblistError,
  mdblistListCacheKey,
  mdblistListInfo,
  mdblistListItems,
  mdblistSearchLists,
  parseMdblistListUrl,
  type MdblistListInfo,
} from "../mdblist-lists.js";
import { ForbiddenError } from "../roles.js";
import type { Store } from "../store.js";
import type { TmdbConfig } from "../tmdb.js";
import { trackerIds } from "../trackers/outbox.js";
import type { TrackerSync } from "../trackers/sync.js";
import type { UserRecord } from "../users.js";
import { asyncRoute, viewerOf } from "./context.js";

export interface ListRouteDeps {
  store: Store;
  currentUser(req: express.Request): UserRecord | undefined;
  lists: ListStore;
  localTitles(viewer: Viewer): ReadonlyMap<string, string>;
  listsRemoved(ids: string[]): Promise<void>;
  remoteLibraries(req: express.Request): Promise<PublicRemoteLibrary[]>;
  posterOf(value: unknown): string | undefined;
  proxied(value: string | undefined): string | undefined;
  mdblistKey?(): string | undefined;
  tmdb?(): TmdbConfig | undefined;
  listSync?: ListSync;
  trackerSync?: Pick<TrackerSync, "request">;
  traktWatchlist?: {
    /** The list id the account's Trakt link keeps its watchlist in, if linked. */
    listId(userId: string): string | undefined;
    /** Queues the change in the account's outbox and kicks the worker.
     *  Returns false when the title has no id Trakt understands. */
    queue(userId: string, item: { type: "movie" | "series"; titleId: string }, action: "watchlist-add" | "watchlist-remove"): Promise<boolean>;
  };
  fetchImpl?: FetchLike;
  now?: () => Date;
  newId?: () => string;
}

interface ReadableList {
  list: StoredList;
  own: boolean;
  pinned: boolean;
}

interface Viewing {
  user: UserRecord;
  viewer: Viewer;
  local: ReadonlyMap<string, string>;
  remoteEnabled: ReadonlySet<string>;
  providers: ReadonlyMap<string, MediaServerKind>;
}

const missingTitleId = () => new AppError("Missing title id.", "err.missingTitleId");
const listNotFound = () => new AppError("This list does not exist.", "err.listNotFound", 404);
const listsUnavailable = () => new AppError("Lists cannot be stored right now.", "err.listsUnavailable", 503);
const invalidRequest = () => new AppError("The request was not understood.", "err.invalidRequest", 400);
const traktWatchlistUnsupported = () => new AppError(
  "This title cannot be added to the Trakt watchlist.",
  "err.traktWatchlistUnsupported",
  400,
);
const linked = () => new AppError(
  "This list follows MDBList; unlink it to edit its titles.",
  "err.listLinked",
  409,
);
const importFormat = () => new AppError("This file is not an IMDb or Letterboxd export.", "err.listImportFormat", 400);
const mdblistQuota = () => new AppError("MDBList's limit is used up for now. Try again later.", "err.mdblistQuota", 429);
const MD_BLIST_CACHE_MS = 10 * 60_000;
const MD_BLIST_CACHE_LIMIT = 200;
const MD_BLIST_CALL_LIMIT = 30;
const adultEnabled = (user: UserRecord | undefined): user is UserRecord =>
  Boolean(user && !user.disabled && !user.child);
const bodyOf = (req: express.Request): Record<string, unknown> =>
  req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
const nameOf = (users: UserRecord[], id: string) => users.find((user) => user.id === id)?.username ?? id;
const sourceForSummary = (source: ListSource): NonNullable<ListSummary["source"]> => {
  const common = {
    url: source.url,
    ...(source.syncedAt === undefined ? {} : { syncedAt: source.syncedAt }),
    ...(source.skipped === undefined ? {} : { skipped: source.skipped }),
    ...(source.truncated === undefined ? {} : { truncated: source.truncated }),
  };
  if (source.kind === "trakt") {
    return {
      ...common,
      kind: "trakt",
      ...(source.error === undefined ? {} : { error: source.error }),
    };
  }
  return {
    ...common,
    kind: "mdblist",
    ...(source.error === undefined ? {} : { error: source.error }),
  };
};

export interface ListRoutes {
  /** The titles of a list as the account sees them, in the list's order. */
  titlesOf(req: express.Request, id: string): Promise<{ name: string; items: ListItemView[] }>;
  /** The account's own lists, the one changed last first, and then the shared ones it pinned. */
  listsOf(req: express.Request): string[];
}

export function registerListRoutes(app: express.Application, deps: ListRouteDeps): ListRoutes {
  const nowOf = () => deps.now?.() ?? new Date();
  const newId = () => deps.newId?.() ?? newListId();
  const mdblistKey = () => deps.mdblistKey?.()?.trim() || undefined;
  const tmdb = () => deps.tmdb?.();
  const mdblistInfoCache = new Map<string, { expiresAt: number; value: MdblistListInfo[] }>();
  const mdblistCalls = new Map<string, number[]>();
  const actor = (req: express.Request): { user: UserRecord; viewer: Viewer } => {
    const user = deps.currentUser(req);
    const viewer = viewerOf(user);
    return { user: user!, viewer };
  };

  const readable = (user: UserRecord, listId: string): ReadableList => {
    const list = deps.lists.get(listId);
    const access = list ? readableBy(list, user, deps.lists) : undefined;
    if (!list || !access) throw listNotFound();
    return { list, ...access };
  };

  const owner = (user: UserRecord, listId: string): StoredList => {
    const access = readable(user, listId);
    if (!access.own) throw new ForbiddenError();
    return access.list;
  };

  const assertEditable = (list: StoredList) => {
    if (list.source) throw linked();
  };

  const titleEditor = (user: UserRecord, list: StoredList) => {
    if (!list.source) return undefined;
    if (list.source.kind === "trakt" && deps.traktWatchlist?.listId(user.id) === list.id) return deps.traktWatchlist;
    throw linked();
  };

  const editable = (list: StoredList, own: boolean): boolean =>
    own && (!list.source || (list.source.kind === "trakt" && deps.traktWatchlist?.listId(list.ownerId) === list.id));

  const rememberMdblist = (key: string, value: MdblistListInfo[]) => {
    const now = Date.now();
    mdblistInfoCache.delete(key);
    mdblistInfoCache.set(key, { expiresAt: now + MD_BLIST_CACHE_MS, value });
    while (mdblistInfoCache.size > MD_BLIST_CACHE_LIMIT) {
      const oldest = mdblistInfoCache.keys().next().value;
      if (oldest === undefined) break;
      mdblistInfoCache.delete(oldest);
    }
    for (const info of value) rememberMdblistInfoByListId(info);
  };

  const rememberMdblistInfoByListId = (info: MdblistListInfo) => {
    const key = `id:${info.id}`;
    mdblistInfoCache.delete(key);
    mdblistInfoCache.set(key, { expiresAt: Date.now() + MD_BLIST_CACHE_MS, value: [info] });
    while (mdblistInfoCache.size > MD_BLIST_CACHE_LIMIT) {
      const oldest = mdblistInfoCache.keys().next().value;
      if (oldest === undefined) break;
      mdblistInfoCache.delete(oldest);
    }
  };

  const cachedMdblist = (key: string): MdblistListInfo[] | undefined => {
    const found = mdblistInfoCache.get(key);
    if (!found) return undefined;
    if (found.expiresAt <= Date.now()) {
      mdblistInfoCache.delete(key);
      return undefined;
    }
    return found.value;
  };

  const consumeMdblistCall = (userId: string) => {
    const now = Date.now();
    const recent = (mdblistCalls.get(userId) ?? []).filter((at) => at > now - 60 * 60_000);
    if (recent.length >= MD_BLIST_CALL_LIMIT) throw mdblistQuota();
    recent.push(now);
    mdblistCalls.set(userId, recent);
  };

  const requireMdblist = () => {
    const key = mdblistKey();
    if (!key) throw new MdblistError("noKey");
    return key;
  };

  const infoForId = async (id: number): Promise<MdblistListInfo> => {
    const key = `id:${id}`;
    const cached = cachedMdblist(key);
    if (cached?.[0]) return cached[0];
    const lists = await mdblistListInfo({ id }, requireMdblist(), { fetchImpl: deps.fetchImpl });
    rememberMdblist(key, lists);
    const found = lists.find((list) => list.id === id) ?? lists[0];
    if (!found) throw new MdblistError("notFound");
    return found;
  };

  const remoteState = async (req: express.Request) => {
    const libraries = (await deps.remoteLibraries(req)).filter((library) => library.enabled);
    const enabled = new Set(libraries.map((library) => library.id));
    const providers = new Map<string, MediaServerKind>();
    for (const library of libraries) {
      if (isMediaServerKind(library.provider)) providers.set(library.id, library.provider);
    }
    return { enabled, providers };
  };

  const viewing = async (req: express.Request, user: UserRecord, viewer: Viewer): Promise<Viewing> => {
    const remote = await remoteState(req);
    return {
      user,
      viewer,
      local: deps.localTitles(viewer),
      remoteEnabled: remote.enabled,
      providers: remote.providers,
    };
  };

  const visibleItems = (list: StoredList, view: Viewing): StoredListItem[] =>
    sortItems(
      deps.lists.items(list.id).filter((item) =>
        itemVisible(item, { child: Boolean(view.user.child) }, view.local, view.remoteEnabled)),
      list.sort,
    );

  const summary = (list: StoredList, own: boolean, pinned: boolean, view: Viewing): ListSummary => {
    const items = visibleItems(list, view);
    const users = deps.store.users();
    const posters = items
      .map((item) => deps.proxied(listPoster(item, own)))
      .filter((poster): poster is string => Boolean(poster))
      .slice(0, 4);
    return {
      id: list.id,
      name: list.name,
      ...(list.description === undefined ? {} : { description: list.description }),
      sort: list.sort,
      own,
      editable: editable(list, own),
      owner: { id: list.ownerId, name: nameOf(users, list.ownerId) },
      pinned,
      count: items.length,
      posters,
      updatedAt: list.updatedAt,
      ...(list.source === undefined ? {} : {
        source: sourceForSummary(list.source),
      }),
      ...(own ? {
        shares: deps.lists.shares(list.id).map((share) => ({ id: share.userId, name: nameOf(users, share.userId) })),
      } : {}),
    };
  };

  const itemView = (item: StoredListItem, view: Viewing, own: boolean): ListItemView => ({
    type: item.type,
    id: item.titleId,
    name: item.name,
    ...(item.year === undefined ? {} : { year: item.year }),
    ...(listPoster(item, own) === undefined ? {} : { poster: deps.proxied(listPoster(item, own)) }),
    addedAt: item.addedAt,
    available: itemAvailability(item, view.local, view.providers),
  });

  app.get("/api/lists", asyncRoute(async (req, res) => {
    const { user, viewer } = actor(req);
    if (!deps.lists.persistent) {
      res.json({ lists: [], available: false, mdblist: Boolean(mdblistKey()), tmdb: Boolean(tmdb()) });
      return;
    }
    const view = await viewing(req, user, viewer);
    const own = deps.lists.ownedBy(user.id)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
    for (const list of own) deps.listSync?.scheduleIfDue(list);
    const summaries = own.map((list) => summary(list, true, list.pinned, view));
    if (adultEnabled(user)) {
      const users = deps.store.users();
      const sharedLists = deps.lists.sharedWith(user.id);
      for (const { list } of sharedLists) deps.listSync?.scheduleIfDue(list);
      const shared = sharedLists
        .map(({ list, pinned }) => summary(list, false, pinned, view))
        .sort((left, right) =>
          nameOf(users, left.owner.id).localeCompare(nameOf(users, right.owner.id), undefined, { sensitivity: "base" })
          || left.name.localeCompare(right.name, undefined, { sensitivity: "base" })
          || left.id.localeCompare(right.id));
      summaries.push(...shared);
    }
    res.json({ lists: summaries, available: true, mdblist: Boolean(mdblistKey()), tmdb: Boolean(tmdb()) });
  }));

  app.post("/api/lists", asyncRoute(async (req, res) => {
    const { user, viewer } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const body = bodyOf(req);
    if (deps.lists.ownedBy(user.id).length >= 200) {
      throw new AppError("An account can have at most 200 lists.", "err.listLimit");
    }
    const description = listDescription(body.description);
    const sort = body.sort === undefined ? "manual" : listSort(body.sort);
    const rawSource = body.source;
    if (rawSource !== undefined) {
      if (!rawSource || typeof rawSource !== "object" || Array.isArray(rawSource)) throw invalidRequest();
      const source = rawSource as Record<string, unknown>;
      const id = source.id;
      const mode = source.mode;
      if (source.kind !== "mdblist" || !Number.isSafeInteger(id) || Number(id) <= 0 || (mode !== "link" && mode !== "copy")) {
        throw invalidRequest();
      }
      const apiKey = requireMdblist();
      const info = await (async () => {
        consumeMdblistCall(user.id);
        return infoForId(Number(id));
      })();
      const fetched = await mdblistListItems(info.id, apiKey, { fetchImpl: deps.fetchImpl });
      const now = nowOf().toISOString();
      const name = typeof body.name === "string" && body.name.trim()
        ? listName(body.name)
        : listName(Array.from(info.name).slice(0, LIST_LIMITS.name).join(""));
      const input = { name, ...(description ? { description } : {}), sort };
      const listSource = mode === "link"
        ? {
          kind: "mdblist" as const,
          id: info.id,
          url: info.url,
          ...(info.mediatype === undefined ? {} : { mediatype: info.mediatype }),
          syncedAt: now,
          skipped: fetched.skipped,
          truncated: fetched.truncated,
        }
        : undefined;
      const list = await deps.lists.create(user.id, input, now, newId(), {
        ...(listSource === undefined ? {} : { source: listSource }),
        items: fetched.items.map((item) => ({
          ...item,
          origins: { catalog: true, remote: [] },
        })),
      });
      const view = await viewing(req, user, viewer);
      res.status(201).json({
        ...summary(list, true, list.pinned, view),
        fetched: { skipped: fetched.skipped, truncated: fetched.truncated },
      });
      return;
    }
    const name = listName(body.name);
    const list = await deps.lists.create(user.id, { name, ...(description ? { description } : {}), sort }, nowOf().toISOString(), newId());
    const view = await viewing(req, user, viewer);
    res.status(201).json(summary(list, true, list.pinned, view));
  }));

  app.get("/api/mdblist/lists/search", asyncRoute(async (req, res) => {
    const { user } = actor(req);
    const query = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (Array.from(query).length < 2 || Array.from(query).length > 100) {
      throw new AppError("Type at least 2 characters.", "err.mdblistQuery", 400);
    }
    const apiKey = requireMdblist();
    const cacheKey = `search:${query.toLowerCase()}`;
    const cached = cachedMdblist(cacheKey);
    if (cached) {
      res.json({ lists: cached });
      return;
    }
    if (mdblistPaused()) throw mdblistQuota();
    consumeMdblistCall(user.id);
    const lists = await mdblistSearchLists(query, apiKey, { fetchImpl: deps.fetchImpl });
    rememberMdblist(cacheKey, lists);
    res.json({ lists });
  }));

  app.get("/api/mdblist/lists/resolve", asyncRoute(async (req, res) => {
    actor(req);
    const address = typeof req.query.url === "string" ? req.query.url : "";
    const ref = parseMdblistListUrl(address);
    if (!ref) throw new AppError("This is not an MDBList list address.", "err.mdblistListAddress", 400);
    const apiKey = requireMdblist();
    const cacheKey = `resolve:${mdblistListCacheKey(ref)}`;
    const cached = cachedMdblist(cacheKey);
    if (cached) {
      res.json({ lists: cached });
      return;
    }
    if (mdblistPaused()) throw mdblistQuota();
    consumeMdblistCall(actor(req).user.id);
    const lists = await mdblistListInfo(ref, apiKey, { fetchImpl: deps.fetchImpl });
    rememberMdblist(cacheKey, lists);
    res.json({ lists });
  }));

  app.get("/api/lists/containing", (req, res) => {
    const { user } = actor(req);
    const id = typeof req.query.id === "string" ? req.query.id.trim() : "";
    if (!id) throw missingTitleId();
    if (!deps.lists.persistent) {
      res.json({ lists: [] });
      return;
    }
    const type = typeof req.query.type === "string" ? req.query.type : "";
    res.json({
      lists: deps.lists.ownedBy(user.id)
        .filter((list) => deps.lists.has(list.id, type, id))
        .map((list) => list.id),
    });
  });

  app.get("/api/lists/:id", asyncRoute(async (req, res) => {
    const { user, viewer } = actor(req);
    const access = readable(user, String(req.params.id));
    deps.listSync?.scheduleIfDue(access.list);
    const view = await viewing(req, user, viewer);
    const items = visibleItems(access.list, view);
    const offsetValue = Number(req.query.offset ?? 0);
    const limitValue = Number(req.query.limit ?? 60);
    const offset = Number.isSafeInteger(offsetValue) && offsetValue >= 0 ? offsetValue : 0;
    const limit = Number.isSafeInteger(limitValue) && limitValue >= 1 ? Math.min(limitValue, 200) : 60;
    res.json({
      ...(req.query.offline === "1" && access.own && !access.list.source && !user.child
        ? { membershipRevision: deps.lists.membershipRevision(access.list.id) } : {}),
      list: summary(access.list, access.own, access.pinned, view),
      items: items.slice(offset, offset + limit).map((item) => itemView(item, view, access.own)),
      total: items.length,
    });
  }));

  app.patch("/api/lists/:id", asyncRoute(async (req, res) => {
    const { user, viewer } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const list = owner(user, String(req.params.id));
    const body = bodyOf(req);
    const patch: { name?: string; description?: string | null; sort?: ReturnType<typeof listSort> } = {};
    // Unlinking a list that follows nothing changes nothing, so it writes nothing.
    const unlink = Object.prototype.hasOwnProperty.call(body, "source") && body.source === null && list.source !== undefined;
    if (Object.prototype.hasOwnProperty.call(body, "name")) patch.name = listName(body.name);
    if (Object.prototype.hasOwnProperty.call(body, "description")) {
      patch.description = body.description === null ? null : listDescription(body.description) ?? "";
    }
    if (Object.prototype.hasOwnProperty.call(body, "sort")) patch.sort = listSort(body.sort);

    let shares: string[] | undefined;
    if (Object.prototype.hasOwnProperty.call(body, "shares")) {
      if (!Array.isArray(body.shares) || body.shares.some((id) => typeof id !== "string")) {
        throw new AppError("A list can be shared only with enabled adult accounts.", "err.listShareTarget");
      }
      shares = [...new Set(body.shares as string[])];
      const users = deps.store.users();
      if (shares.some((id) => id === list.ownerId || !adultEnabled(users.find((candidate) => candidate.id === id)))) {
        throw new AppError("A list can be shared only with enabled adult accounts.", "err.listShareTarget");
      }
    }

    const now = nowOf().toISOString();
    let updated = Object.keys(patch).length ? await deps.lists.update(list.id, patch, now) : list;
    if (unlink) updated = await deps.lists.setSource(list.id, undefined);
    if (shares !== undefined) {
      await deps.lists.setShares(list.id, shares, now);
      updated = deps.lists.get(list.id)!;
    }
    const view = await viewing(req, user, viewer);
    res.json(summary(updated, true, updated.pinned, view));
  }));

  app.delete("/api/lists/:id", asyncRoute(async (req, res) => {
    const { user } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const list = owner(user, String(req.params.id));
    await deps.lists.remove(list.id);
    await deps.listsRemoved([list.id]);
    res.status(204).end();
  }));

  app.post("/api/lists/:id/offline", asyncRoute(async (req, res) => {
    const { user } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const list = owner(user, String(req.params.id));
    assertEditable(list);
    const { revision, edits } = membershipEdits(req.body);
    const applied = await deps.lists.editOffline(list.id, user.id, revision, edits, nowOf().toISOString());
    res.json({ applied });
  }));

  app.post("/api/lists/:id/items", asyncRoute(async (req, res) => {
    const { user, viewer } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const list = owner(user, String(req.params.id));
    const watchlist = titleEditor(user, list);
    const body = bodyOf(req);
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id) throw missingTitleId();
    const type = body.type;
    if (type !== "movie" && type !== "series") {
      throw new AppError("Only films and series can be added to a list.", "err.listItemType");
    }
    if (watchlist && !trackerIds(id)) throw traktWatchlistUnsupported();

    let origins: StoredListItem["origins"];
    const origin = body.origin;
    if (!origin || typeof origin !== "object" || Array.isArray(origin)) {
      throw new AppError("This title cannot be added from here.", "err.listItemOrigin");
    }
    const selected = origin as Record<string, unknown>;
    if (selected.kind === "catalog") {
      origins = { catalog: true, remote: [] };
    } else if (selected.kind === "local") {
      // Added from a library copy: readers see it only through a copy they are granted.
      origins = { catalog: false, remote: [] };
    } else if (selected.kind === "remote" && typeof selected.libraryId === "string") {
      const libraries = (await deps.remoteLibraries(req)).filter((library) => library.enabled);
      if (!libraries.some((library) => library.id === selected.libraryId)) {
        throw new AppError("This title cannot be added from here.", "err.listItemOrigin");
      }
      origins = { catalog: false, remote: [selected.libraryId] };
    } else {
      throw new AppError("This title cannot be added from here.", "err.listItemOrigin");
    }

    const rawName = body.name === undefined || body.name === null ? id : String(body.name);
    const name = (rawName.trim() || id).slice(0, 300);
    const year = listYear(body.year);
    const poster = deps.posterOf(body.poster);
    const added = !deps.lists.has(list.id, type, id);
    const stored = await deps.lists.addItem(list.id, {
      type,
      titleId: id,
      name,
      ...(year === undefined ? {} : { year }),
      ...(poster === undefined ? {} : { poster }),
      origins,
    }, nowOf().toISOString());
    if (added && watchlist) await watchlist.queue(user.id, { type, titleId: id }, "watchlist-add");
    const view = await viewing(req, user, viewer);
    res.status(added ? 201 : 200).json(itemView(stored, view, true));
  }));

  app.delete("/api/lists/:id/items/:type/:titleId", asyncRoute(async (req, res) => {
    const { user } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const list = owner(user, String(req.params.id));
    const watchlist = titleEditor(user, list);
    const type = String(req.params.type);
    const titleId = String(req.params.titleId);
    const removed = await deps.lists.removeItem(list.id, type, titleId, nowOf().toISOString());
    if (removed && watchlist && (type === "movie" || type === "series")) {
      await watchlist.queue(user.id, { type, titleId }, "watchlist-remove");
    }
    res.status(204).end();
  }));

  app.put("/api/lists/:id/order", asyncRoute(async (req, res) => {
    const { user } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const list = owner(user, String(req.params.id));
    assertEditable(list);
    const keys = bodyOf(req).keys;
    if (!Array.isArray(keys) || keys.some((key) => typeof key !== "string")) {
      throw new AppError("The order does not match the list.", "err.listOrder");
    }
    await deps.lists.reorder(list.id, keys as string[], nowOf().toISOString());
    res.status(204).end();
  }));

  app.put("/api/lists/:id/pin", asyncRoute(async (req, res) => {
    const { user } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const access = readable(user, String(req.params.id));
    const pinned = bodyOf(req).pinned;
    if (typeof pinned !== "boolean") throw invalidRequest();
    await deps.lists.setPinned(access.list.id, user.id, pinned);
    res.json({ pinned });
  }));

  app.post("/api/lists/:id/sync", asyncRoute(async (req, res) => {
    const { user, viewer } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const list = owner(user, String(req.params.id));
    if (!list.source) throw new AppError("This list is not linked to MDBList.", "err.listNotLinked", 409);
    if (list.source.kind === "trakt") {
      if (!deps.trackerSync) throw listsUnavailable();
      deps.trackerSync.request(user.id);
      const view = await viewing(req, user, viewer);
      res.json(summary(list, true, list.pinned, view));
      return;
    }
    if (!deps.listSync) throw listsUnavailable();
    consumeMdblistCall(user.id);
    const synced = await deps.listSync.syncNow(list.id, new AbortController().signal);
    const view = await viewing(req, user, viewer);
    res.json(summary(synced, true, synced.pinned, view));
  }));

  app.post("/api/lists/import", asyncRoute(async (req, res) => {
    const { user, viewer } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const body = bodyOf(req);
    const text = typeof body.text === "string" ? body.text : "";
    if (Buffer.byteLength(text, "utf8") > 2 * 1024 * 1024) {
      throw new AppError("The file is too large (at most 2 MB).", "err.listImportTooLarge", 413);
    }
    const requestedFormat = body.format === undefined || body.format === "auto" ? "auto" : body.format;
    if (requestedFormat !== "auto" && requestedFormat !== "imdb" && requestedFormat !== "letterboxd") throw importFormat();
    const detected = readListFile(text);
    if (!detected || (requestedFormat !== "auto" && requestedFormat !== detected.format)) throw importFormat();
    if (detected.format === "letterboxd" && !tmdb()) {
      throw new AppError(
        "A Letterboxd file needs a TMDB key to find the films.",
        "err.listImportNeedsTmdb",
        409,
      );
    }

    const rawTarget = typeof body.listId === "string" ? body.listId.trim() : "";
    const target = rawTarget ? owner(user, rawTarget) : undefined;
    if (target) assertEditable(target);
    if (!target && deps.lists.ownedBy(user.id).length >= LIST_LIMITS.lists) {
      throw new AppError("An account can have at most 200 lists.", "err.listLimit");
    }

    // Settle the new list's name before matching, which may spend a minute and many TMDB calls.
    const fallback = typeof body.name === "string" && body.name.trim() ? body.name : detected.name;
    const name = target ? undefined : listName(Array.from(fallback?.trim() || "").slice(0, LIST_LIMITS.name).join(""));

    const controller = new AbortController();
    const matched = await matchListFile(detected, {
      ...(tmdb() === undefined ? {} : { tmdb: tmdb() }),
      fetchImpl: deps.fetchImpl,
      signal: controller.signal,
    });
    const present = new Set((target ? deps.lists.items(target.id) : []).map((item) => `${item.type}:${item.titleId}`));
    const seen = new Set<string>();
    const candidates: typeof matched.items = [];
    let duplicates = 0;
    for (const item of matched.items) {
      const key = `${item.type}:${item.titleId}`;
      if (present.has(key) || seen.has(key)) duplicates += 1;
      else {
        seen.add(key);
        candidates.push(item);
      }
    }
    const capacity = target ? Math.max(0, LIST_LIMITS.items - deps.lists.items(target.id).length) : LIST_LIMITS.items;
    const items = candidates.slice(0, capacity);
    const overLimit = candidates.length - items.length;
    const now = nowOf().toISOString();
    let list: StoredList;
    if (target) {
      await deps.lists.addItems(target.id, items, now);
      list = deps.lists.get(target.id)!;
    } else {
      list = await deps.lists.create(user.id, { name: name!, sort: "manual" }, now, newId(), { items });
    }
    const view = await viewing(req, user, viewer);
    res.status(201).json({
      list: summary(list, true, list.pinned, view),
      added: items.length,
      duplicates,
      skipped: matched.skipped,
      overLimit,
      unmatchedCount: matched.unmatched.length,
      unmatched: matched.unmatched.slice(0, 50),
    });
  }));

  app.get("/api/share-targets", (req, res) => {
    const { user } = actor(req);
    const accounts = deps.store.users()
      .filter((candidate) => candidate.id !== user.id && adultEnabled(candidate))
      .map((candidate) => ({ id: candidate.id, name: candidate.username }))
      .sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
    res.json({ accounts });
  });

  return {
    listsOf: (req) => {
      const { user } = actor(req);
      const own = deps.lists.ownedBy(user.id).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
      const pinned = adultEnabled(user) ? deps.lists.sharedWith(user.id).filter((shared) => shared.pinned) : [];
      return [...own, ...pinned.map(({ list }) => list)].map((list) => list.id);
    },
    titlesOf: async (req, id) => {
      const { user, viewer } = actor(req);
      const { list, own } = readable(user, id);
      deps.listSync?.scheduleIfDue(list);
      const view = await viewing(req, user, viewer);
      return { name: list.name, items: visibleItems(list, view).map((item) => itemView(item, view, own)) };
    },
  };
}

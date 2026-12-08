import { randomBytes } from "node:crypto";
import type express from "express";
import { AppError } from "../errors.js";
import type { Viewer } from "../libraries.js";
import {
  itemAvailability,
  itemVisible,
  listDescription,
  listName,
  listSort,
  listYear,
  readableBy,
  sortItems,
  type ListItemView,
  type ListStore,
  type ListSummary,
  type StoredList,
  type StoredListItem,
} from "../lists.js";
import { isMediaServerKind, type MediaServerKind, type PublicRemoteLibrary } from "../media-server-types.js";
import { ForbiddenError } from "../roles.js";
import type { Store } from "../store.js";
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
const adultEnabled = (user: UserRecord | undefined): user is UserRecord =>
  Boolean(user && !user.disabled && !user.child);
const bodyOf = (req: express.Request): Record<string, unknown> =>
  req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body as Record<string, unknown> : {};
const nameOf = (users: UserRecord[], id: string) => users.find((user) => user.id === id)?.username ?? id;

export function registerListRoutes(app: express.Application, deps: ListRouteDeps): void {
  const nowOf = () => deps.now?.() ?? new Date();
  const newId = () => deps.newId?.() ?? `lst_${randomBytes(6).toString("hex")}`;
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
      .map((item) => deps.proxied(item.poster))
      .filter((poster): poster is string => Boolean(poster))
      .slice(0, 4);
    return {
      id: list.id,
      name: list.name,
      ...(list.description === undefined ? {} : { description: list.description }),
      sort: list.sort,
      own,
      owner: { id: list.ownerId, name: nameOf(users, list.ownerId) },
      pinned,
      count: items.length,
      posters,
      updatedAt: list.updatedAt,
      ...(own ? {
        shares: deps.lists.shares(list.id).map((share) => ({ id: share.userId, name: nameOf(users, share.userId) })),
      } : {}),
    };
  };

  const itemView = (item: StoredListItem, view: Viewing): ListItemView => ({
    type: item.type,
    id: item.titleId,
    name: item.name,
    ...(item.year === undefined ? {} : { year: item.year }),
    ...(item.poster === undefined ? {} : { poster: deps.proxied(item.poster) }),
    addedAt: item.addedAt,
    available: itemAvailability(item, view.local, view.providers),
  });

  app.get("/api/lists", asyncRoute(async (req, res) => {
    const { user, viewer } = actor(req);
    if (!deps.lists.persistent) {
      res.json({ lists: [], available: false });
      return;
    }
    const view = await viewing(req, user, viewer);
    const own = deps.lists.ownedBy(user.id)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id));
    const summaries = own.map((list) => summary(list, true, list.pinned, view));
    if (adultEnabled(user)) {
      const users = deps.store.users();
      const shared = deps.lists.sharedWith(user.id)
        .map(({ list, pinned }) => summary(list, false, pinned, view))
        .sort((left, right) =>
          nameOf(users, left.owner.id).localeCompare(nameOf(users, right.owner.id), undefined, { sensitivity: "base" })
          || left.name.localeCompare(right.name, undefined, { sensitivity: "base" })
          || left.id.localeCompare(right.id));
      summaries.push(...shared);
    }
    res.json({ lists: summaries, available: true });
  }));

  app.post("/api/lists", asyncRoute(async (req, res) => {
    const { user, viewer } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const body = bodyOf(req);
    const name = listName(body.name);
    const description = listDescription(body.description);
    const sort = body.sort === undefined ? "manual" : listSort(body.sort);
    if (deps.lists.ownedBy(user.id).length >= 200) {
      throw new AppError("An account can have at most 200 lists.", "err.listLimit");
    }
    const list = await deps.lists.create(user.id, { name, ...(description ? { description } : {}), sort }, nowOf().toISOString(), newId());
    const view = await viewing(req, user, viewer);
    res.status(201).json(summary(list, true, list.pinned, view));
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
    const view = await viewing(req, user, viewer);
    const items = visibleItems(access.list, view);
    const offsetValue = Number(req.query.offset ?? 0);
    const limitValue = Number(req.query.limit ?? 60);
    const offset = Number.isSafeInteger(offsetValue) && offsetValue >= 0 ? offsetValue : 0;
    const limit = Number.isSafeInteger(limitValue) && limitValue >= 1 ? Math.min(limitValue, 200) : 60;
    res.json({
      list: summary(access.list, access.own, access.pinned, view),
      items: items.slice(offset, offset + limit).map((item) => itemView(item, view)),
      total: items.length,
    });
  }));

  app.patch("/api/lists/:id", asyncRoute(async (req, res) => {
    const { user, viewer } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const list = owner(user, String(req.params.id));
    const body = bodyOf(req);
    const patch: { name?: string; description?: string | null; sort?: ReturnType<typeof listSort> } = {};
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

  app.post("/api/lists/:id/items", asyncRoute(async (req, res) => {
    const { user, viewer } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const list = owner(user, String(req.params.id));
    const body = bodyOf(req);
    const id = typeof body.id === "string" ? body.id.trim() : "";
    if (!id) throw missingTitleId();
    const type = body.type;
    if (type !== "movie" && type !== "series") {
      throw new AppError("Only films and series can be added to a list.", "err.listItemType");
    }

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
    const view = await viewing(req, user, viewer);
    res.status(added ? 201 : 200).json(itemView(stored, view));
  }));

  app.delete("/api/lists/:id/items/:type/:titleId", asyncRoute(async (req, res) => {
    const { user } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const list = owner(user, String(req.params.id));
    await deps.lists.removeItem(list.id, String(req.params.type), String(req.params.titleId), nowOf().toISOString());
    res.status(204).end();
  }));

  app.put("/api/lists/:id/order", asyncRoute(async (req, res) => {
    const { user } = actor(req);
    if (!deps.lists.persistent) throw listsUnavailable();
    const list = owner(user, String(req.params.id));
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

  app.get("/api/share-targets", (req, res) => {
    const { user } = actor(req);
    const accounts = deps.store.users()
      .filter((candidate) => candidate.id !== user.id && adultEnabled(candidate))
      .map((candidate) => ({ id: candidate.id, name: candidate.username }))
      .sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
    res.json({ accounts });
  });
}

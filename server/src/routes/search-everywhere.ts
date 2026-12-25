import type express from "express";
import {
  isOpaqueId,
  parseRevision,
  parseStartRequest,
  SearchError,
  type SearchClusterView,
  type SearchMemberPage,
  type SearchSnapshot,
} from "../search-contracts.js";
import {
  parseCatalogSearchRequest,
  type CatalogSearchManager,
} from "../search-catalog-session.js";
import { artworkAsked, images } from "../images.js";
import { secureMode } from "../secure.js";
import type { SearchAuthority, SearchSessionManager } from "../search-session.js";
import type { MetaItem } from "../types.js";
import { asyncRoute } from "./context.js";

/** On unless the variable is exactly `0`, so an installation can still switch it off. */
export const searchEverywhereEnabled = (): boolean =>
  process.env.SEARCH_EVERYWHERE_ENABLED !== "0";

export interface SearchEverywhereRouteDeps {
  manager: SearchSessionManager;
  catalogManager: CatalogSearchManager;
  authorityOf(req: express.Request): SearchAuthority;
  liveSearchOf(req: express.Request): boolean;
}

const noStore = (res: express.Response): void => {
  res.setHeader("Cache-Control", "private, no-store");
};

const opaque = (value: unknown): string => {
  const id = typeof value === "string" ? value : "";
  if (!isOpaqueId(id)) throw new SearchError("search-not-found", 404);
  return id;
};

/** A search session is filled by work that another request started. Picture links are chosen here,
 *  for the request being answered. Already proxied links are left alone. */
const answeringClientWantsPictures = (): boolean => artworkAsked.getStore() === true && !secureMode();

const pictureOf = (value: string | undefined): string | undefined =>
  typeof value === "string" ? images.proxied(value) : value;

const clustersWithPictures = (clusters: SearchClusterView[]): SearchClusterView[] | undefined => {
  let changed = false;
  const next = clusters.map((cluster) => {
    const poster = pictureOf(cluster.poster);
    const background = pictureOf(cluster.background);
    if (poster === cluster.poster && background === cluster.background) return cluster;
    changed = true;
    return {
      ...cluster,
      ...(poster === cluster.poster ? {} : { poster }),
      ...(background === cluster.background ? {} : { background }),
    };
  });
  return changed ? next : undefined;
};

const snapshotWithPictures = (snapshot: SearchSnapshot): SearchSnapshot => {
  const clusters = clustersWithPictures(snapshot.clusters);
  const unidentified = clustersWithPictures(snapshot.unidentified);
  if (!clusters && !unidentified) return snapshot;
  return { ...snapshot, ...(clusters ? { clusters } : {}), ...(unidentified ? { unidentified } : {}) };
};

const membersWithPictures = (page: SearchMemberPage): SearchMemberPage => {
  let changed = false;
  const members = page.members.map((member) => {
    const poster = pictureOf(member.poster);
    if (poster === member.poster) return member;
    changed = true;
    return { ...member, poster };
  });
  const poster = page.canonical ? pictureOf(page.canonical.poster) : undefined;
  const canonicalChanged = page.canonical !== undefined && poster !== page.canonical.poster;
  if (!changed && !canonicalChanged) return page;
  return {
    ...page,
    ...(changed ? { members } : {}),
    ...(canonicalChanged && page.canonical ? { canonical: { ...page.canonical, poster } } : {}),
  };
};

const itemsWithPictures = (items: MetaItem[]): MetaItem[] | undefined => {
  let changed = false;
  const next = items.map((item) => {
    const mapped = images.rewriteMeta(item);
    if (mapped !== item) changed = true;
    return mapped;
  });
  return changed ? next : undefined;
};

function present<T>(body: T): T {
  if (!answeringClientWantsPictures() || body === null || typeof body !== "object") return body;
  const record = body as { snapshot?: { items?: MetaItem[] }; members?: SearchMemberPage["members"] };
  const snapshot = record.snapshot;
  if (snapshot && Array.isArray(snapshot.items)) {
    const items = itemsWithPictures(snapshot.items);
    if (!items) return body;
    return { ...record, snapshot: { ...snapshot, items } } as T;
  }
  if (snapshot && Array.isArray((snapshot as SearchSnapshot).clusters)) {
    const next = snapshotWithPictures(snapshot as SearchSnapshot);
    if (next === snapshot) return body;
    return { ...record, snapshot: next } as T;
  }
  if (Array.isArray(record.members)) {
    const next = membersWithPictures(record as SearchMemberPage);
    if (next === (record as SearchMemberPage)) return body;
    return next as T;
  }
  return body;
}

export function registerSearchEverywhereRoutes(
  app: express.Express,
  deps: SearchEverywhereRouteDeps,
): void {
  app.get("/api/search/preferences", asyncRoute(async (req, res) => {
    noStore(res);
    deps.authorityOf(req);
    res.json({ liveSearch: deps.liveSearchOf(req) });
  }));

  app.post("/api/search/everywhere", asyncRoute(async (req, res) => {
    noStore(res);
    const authority = deps.authorityOf(req);
    const request = parseStartRequest(req.body);
    res.json(present(await deps.manager.start(authority, request)));
  }));

  app.post("/api/search/everywhere/:id/poll", asyncRoute(async (req, res) => {
    noStore(res);
    const id = opaque(req.params.id);
    const authority = deps.authorityOf(req);
    const revision = parseRevision(req.body);
    const controller = new AbortController();
    const abort = () => {
      if (!res.writableEnded) controller.abort();
    };
    const onRequestClose = () => {
      if (!req.complete) abort();
    };
    req.once("close", onRequestClose);
    res.once("close", abort);
    try {
      const answer = await deps.manager.poll(authority, id, revision, controller.signal);
      if (!res.destroyed) res.json(present(answer));
    } finally {
      req.off("close", onRequestClose);
      res.off("close", abort);
    }
  }));

  app.post("/api/search/everywhere/:id/page", asyncRoute(async (req, res) => {
    noStore(res);
    const id = opaque(req.params.id);
    res.status(202).json(await deps.manager.pageAll(deps.authorityOf(req), id));
  }));

  app.post("/api/search/everywhere/:id/sources/:sourceId/retry", asyncRoute(async (req, res) => {
    noStore(res);
    const id = opaque(req.params.id);
    const sourceId = opaque(req.params.sourceId);
    res.status(202).json(await deps.manager.retry(deps.authorityOf(req), id, sourceId));
  }));

  app.get("/api/search/everywhere/:id/members/:memberKey", asyncRoute(async (req, res) => {
    noStore(res);
    const id = opaque(req.params.id);
    const memberKey = opaque(req.params.memberKey);
    const raw = req.query.from;
    let from = 0;
    if (raw !== undefined) {
      if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
        throw new SearchError("search-invalid-request", 400);
      }
      from = Number(raw);
      if (!Number.isSafeInteger(from)) throw new SearchError("search-invalid-request", 400);
    }
    res.json(present(await deps.manager.members(deps.authorityOf(req), id, memberKey, from)));
  }));

  app.delete("/api/search/everywhere/:id", asyncRoute(async (req, res) => {
    noStore(res);
    const id = opaque(req.params.id);
    await deps.manager.delete(deps.authorityOf(req), id);
    res.status(204).end();
  }));

  app.post("/api/search/catalog", asyncRoute(async (req, res) => {
    noStore(res);
    const authority = deps.authorityOf(req);
    const request = parseCatalogSearchRequest(req.body);
    res.json(present(await deps.catalogManager.start(authority, request)));
  }));

  app.post("/api/search/catalog/:id/poll", asyncRoute(async (req, res) => {
    noStore(res);
    const id = opaque(req.params.id);
    const authority = deps.authorityOf(req);
    const revision = parseRevision(req.body);
    const controller = new AbortController();
    const abort = () => {
      if (!res.writableEnded) controller.abort();
    };
    const onRequestClose = () => {
      if (!req.complete) abort();
    };
    req.once("close", onRequestClose);
    res.once("close", abort);
    try {
      const answer = await deps.catalogManager.poll(authority, id, revision, controller.signal);
      if (!res.destroyed) res.json(present(answer));
    } finally {
      req.off("close", onRequestClose);
      res.off("close", abort);
    }
  }));

  app.post("/api/search/catalog/:id/page", asyncRoute(async (req, res) => {
    noStore(res);
    const id = opaque(req.params.id);
    res.status(202).json(deps.catalogManager.page(deps.authorityOf(req), id));
  }));

  app.delete("/api/search/catalog/:id", asyncRoute(async (req, res) => {
    noStore(res);
    const id = opaque(req.params.id);
    deps.catalogManager.delete(deps.authorityOf(req), id);
    res.status(204).end();
  }));
}

import type express from "express";
import { allowedAddons, catalog, catalogNamedExtras, orderedForUser, orderFor, pinnedCatalogue, pinnedCatalogueAccepts, searchAll, searchableCatalogs, storeOrderSource, streamCandidates, streams, subtitleTarget, subtitles, supports, type AddonOrderResource, type MetaProvider } from "../addons.js";
import { CatalogPageCache } from "../catalog-page-cache.js";
import { OfflineError, type Connectivity } from "../connectivity.js";
import { DetailGalleryCache } from "../detail-gallery.js";
import { AppError } from "../errors.js";
import { ExternalIdStore, imdbOf, siteLinks } from "../external-ids.js";
import { requestIsAway } from "../home-network.js";
import { askedSurface, imageSurface, logPoster, noteImage } from "../image-stats.js";
import { images, type ImageProxy } from "../images.js";
import { normalizeLanguage } from "../language.js";
import { libraryFor, libraryVisible, parseLibraryPath, posixBase, type LibraryRecord, type Viewer } from "../libraries.js";
import { episodeNumberOf, knownTitleEntry, unitFor, type LibraryMetaRecord, type TitleUnit } from "../library-match.js";
import { localCopySummary } from "../library-file-facts.js";
import type { LibraryMetaStore } from "../library-meta-store.js";
import { mediaResources, ResourceError, safeSourceText, type ResourceOwner } from "../media-resources.js";
import { readMediaBytes } from "../media-playlist.js";
import { composePerson, personCredits, searchPeople, type OwnershipPerson } from "../person-filmography.js";
import type { MediaInfo } from "../probe.js";
import { isRemoteMediaStream } from "../media-server-reference.js";
import type { MediaServerSources } from "../media-server-sources.js";
import { guardedBody } from "../outbound.js";
import { titleLanguage } from "../ranking.js";
import { contentOf } from "../revocation.js";
import { cancelResponseBody } from "../response-body.js";
import type { UserPrefs } from "../store.js";
import { trailerFor } from "../trailers.js";
import { imdbIdOfMeta, seasonRatings, titleExtras } from "../title-extras.js";
import { tmdbExternalIdResult, tmdbGallery } from "../tmdb.js";
import { tmdbIds } from "../tmdb-ids.js";
import type { MetaItem, StreamItem } from "../types.js";
import { readSubtitleFile, SUBTITLE_MAX_BYTES } from "../subtitle-file.js";
import { RecentBytes } from "../recent-bytes.js";
import { ASS_TYPE, decodeSubtitle, isAss, spelledForRenderer, subtitleVtt, toWebVtt } from "../subtitle-text.js";
import { shiftVtt, transformVtt } from "../vtt.js";
import { listedLocalCopyEvidence } from "../local-copy-admission.js";
import { listedAddonSourceEvidence, onlineVideoFacts } from "../source-addon-evidence.js";
import { ruleSnapshots, ruleVerdictsForProfiles, sourceVideoFacts } from "../source-rule-verdict.js";
import { asyncRoute, routeDisconnectSignal, viewerOf, type RouteContext } from "./context.js";

/** The language the player shows a subtitle under, which is what a file that is not Unicode
 *  is read by. Only ever picks a code page, so anything unrecognised just falls back. */
const subtitleLanguage = (value: unknown) => typeof value === "string" ? value.slice(0, 32) : undefined;

export interface CatalogDeps extends RouteContext {
  /** Catalogue pages answered from memory for a few minutes; a test hands in its own. */
  catalogPages?: CatalogPageCache;
  tmdbProvider(language: string): MetaProvider | undefined;
  cachedMeta(type: string, id: string, language?: string, viewer?: Viewer, opts?: { artwork?: boolean; signal?: AbortSignal }): Promise<MetaItem | null>;
  prefsOf(req?: express.Request): UserPrefs;
  libraryTarget(value: string, viewer: Viewer | undefined): Promise<string>;
  nestedHidden(library: LibraryRecord, relative: string, viewer: Viewer | undefined): boolean;
  ownerOf(req: express.Request): ResourceOwner;
  trackMedia(owner: ResourceOwner, res: express.Response, resourceId?: string): void;
  libraryKey(value: string): string;
  /** The caller's library copies of one catalogue title or episode, in answer order. */
  localCopies(type: string, id: string, viewer: Viewer): Promise<Array<{ key: string; libraryId: string; libraryName: string; path: string; size: number; modified: string }>>;
  /** `${type}:${tmdbId}` of the titles in the libraries this viewer may see. */
  ownedTitles(viewer: Viewer): ReadonlySet<string>;
  /** `${type}:${tmdbId}` of the titles on the media-server libraries this request may see that
   *  list the person by this name; a library that fails adds nothing. */
  remoteOwnedTitles?(req: express.Request, person: OwnershipPerson, signal: AbortSignal): Promise<ReadonlySet<string>>;
  /** What ffprobe read out of each copy, and the languages of the subtitle files beside it. A
   *  copy not read yet is missing, and is read behind the answer for the next one. */
  localCopyFacts(copies: ReadonlyArray<{ key: string; size: number; modified: string }>): Promise<Map<string, { info: MediaInfo; subtitleSidecars: Array<string | undefined> }>>;
  /** The title units of the current walks, and the binding stored on one path itself. Both are
   *  what the identity route derives an episode number from. */
  libraryUnits(): Promise<TitleUnit[]>;
  ownRecord(relative: string, records: Record<string, LibraryMetaRecord>): LibraryMetaRecord | undefined;
  metaStore: LibraryMetaStore;
  externalIds: ExternalIdStore;
  connectivity: Pick<Connectivity, "state">;
  debridReady?: (infoHash: string) => boolean;
  /** Leaves out the sources whose host gives out no files right now. */
  offeredSources?(streams: StreamItem[]): StreamItem[];
  subtitleDelay(value: unknown): number;
  mediaSources: MediaServerSources;
  imageProxy?: ImageProxy;
  readSubtitleFile?: typeof readSubtitleFile;
}

const SUBTITLE_DEADLINE_MS = 20_000;
const SUBTITLE_SYNC_LIMIT_S = 90;
const SUBTITLE_STRETCH_MIN = 0.95;
const SUBTITLE_STRETCH_MAX = 1.05;
const SVG_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
const TMDB_ID = /^[1-9]\d{0,9}$/;

const malformedPersonRequest = () =>
  new AppError("The request was not understood.", "err.invalidRequest", 400);

export interface SubtitleReadDeps {
  currentUser: CatalogDeps["currentUser"];
  libraryTarget: CatalogDeps["libraryTarget"];
  ownerOf: CatalogDeps["ownerOf"];
  requireAccess: CatalogDeps["requireAccess"];
  readSubtitleFile?: typeof readSubtitleFile;
  /** Where the two forms of one subtitle share its download. */
  recent?: RecentBytes;
}

export const readSubtitleVtt = async (...args: Parameters<typeof readSubtitleText>): Promise<string> =>
  toWebVtt(await readSubtitleText(...args));

/** A subtitle as its author wrote it. */
export async function readSubtitleText(
  resource: { id: string; stream: StreamItem },
  req: express.Request,
  lang: string | undefined,
  signal: AbortSignal,
  deps: SubtitleReadDeps,
): Promise<string> {
  requireSubtitleAccess(resource, req, deps);
  const raw = resource.stream.url!;
  if (raw.startsWith("file://")) {
    const key = raw.slice(7);
    const parsed = parseLibraryPath(key);
    const target = await deps.libraryTarget(key, deps.currentUser(req));
    const bytes = await (deps.readSubtitleFile ?? readSubtitleFile)(target);
    if (!bytes) throw new Error("Subtitle source unavailable.");
    const text = decodeSubtitle(bytes, lang);
    signal.throwIfAborted();
    const need = contentOf(resource.stream);
    if (parsed) need.libraryId = parsed.libraryId;
    deps.requireAccess(req, need);
    mediaResources.get(resource.id, deps.ownerOf(req).sid, "subtitle");
    return text;
  }

  // A shared download outlives the request that began it: the other one may be waiting for it.
  const downloaded = deps.recent
    ? await deps.recent.get(resource.id, () => downloadSubtitle(raw))
    : await downloadSubtitle(raw, signal);
  signal.throwIfAborted();
  const text = decodeSubtitle(downloaded, lang);
  requireSubtitleAccess(resource, req, deps);
  return text;
}

async function downloadSubtitle(url: string, signal?: AbortSignal): Promise<Buffer> {
  const downloaded = await guardedBody<Buffer | null>(
    url,
    {},
    async (response, downloadSignal) => {
      if (!response.ok) {
        cancelResponseBody(response);
        return null;
      }
      return readMediaBytes(response, SUBTITLE_MAX_BYTES, downloadSignal);
    },
    { signal, deadlineMs: SUBTITLE_DEADLINE_MS },
  );
  if (downloaded === null) throw new Error("Subtitle source unavailable.");
  return downloaded;
}

function requireSubtitleAccess(
  resource: { id: string; stream: StreamItem },
  req: express.Request,
  deps: SubtitleReadDeps,
): void {
  deps.requireAccess(req, { addonKey: resource.stream.addonKey });
  mediaResources.get(resource.id, deps.ownerOf(req).sid, "subtitle");
}

const optionalSync = (value: unknown): number | undefined => {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= -SUBTITLE_SYNC_LIMIT_S && parsed <= SUBTITLE_SYNC_LIMIT_S ? parsed : undefined;
};

const optionalStretch = (value: unknown): number | undefined => {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= SUBTITLE_STRETCH_MIN && parsed <= SUBTITLE_STRETCH_MAX ? parsed : undefined;
};

export function registerCatalogRoutes(app: express.Application, deps: CatalogDeps): void {
  const { store, currentUser, cachedMeta, prefsOf, libraryTarget, nestedHidden, ownerOf, trackMedia, libraryKey, localCopies, ownedTitles, localCopyFacts, libraryUnits, ownRecord, metaStore, externalIds, connectivity, subtitleDelay, mediaSources, requireAccess } = deps;
  const imageProxy = deps.imageProxy ?? images;
  const catalogPages = deps.catalogPages ?? new CatalogPageCache();
  const orderSource = storeOrderSource(store);
  const recentSubtitles = new RecentBytes();
  const subtitleReadDeps: SubtitleReadDeps = { currentUser, libraryTarget, ownerOf, requireAccess, readSubtitleFile: deps.readSubtitleFile };
  const serveSubtitle = (text: string, req: express.Request): string => {
    const offset = Number(req.query.offset) || 0;
    const delay = subtitleDelay(req.query.delay);
    const sync = optionalSync(req.query.sync);
    const stretch = optionalStretch(req.query.stretch);
    if (sync !== undefined || stretch !== undefined) {
      return transformVtt(text, { offset, delay, sync: sync ?? 0, stretch: stretch ?? 1 });
    }
    const shift = offset - delay;
    return shift ? shiftVtt(text, shift) : text;
  };

  /** The addons this caller may use, read once per request. A disabled addon is left out
   *  later by the helpers that honour `enabled`; visibility narrows an enabled addon only. */
  const usable = (req: express.Request) => allowedAddons(store.addons(), viewerOf(currentUser(req)));
  /** The same addons, in the effective order for the resource being read. */
  const inOrder = (req: express.Request, resource: AddonOrderResource) =>
    orderedForUser(usable(req), orderFor(currentUser(req), resource, orderSource));
  const rulesFor = (req: express.Request, type: string) => ruleSnapshots({
    user: currentUser(req),
    store,
    preferences: prefsOf(req),
    mediaKind: type === "series" ? "episode" : "movie",
  });

  /** The binding key for a path the caller may see. A path in an invisible library reads
   *  exactly like one that carries no binding, which is what these two endpoints already
   *  answer for a path nothing is bound to. */
  const boundKey = (raw: string, viewer: Viewer) => {
    const key = libraryKey(raw);
    const parsed = parseLibraryPath(key);
    const library = parsed ? libraryFor(store.libraries(), parsed.libraryId) : undefined;
    return parsed && library && libraryVisible(library, viewer) && !nestedHidden(library, parsed.relative, viewer) ? key : undefined;
  };

  const titleTrailer = (type: string, id: string, language: string, viewer: Viewer, signal?: AbortSignal) => {
    const apiKey = store.settings().tmdbApiKey;
    return trailerFor(allowedAddons(store.addons(), viewer), type, id, language, apiKey ? { apiKey, language } : undefined, signal);
  };

  const detailGallery = new DetailGalleryCache((type, id, config, signal) => tmdbGallery(type, id, config, undefined, signal));

  app.get("/api/catalogs", (req, res) => res.json(inOrder(req, "catalogs").filter((a) => a.enabled && a.role !== "source").flatMap((addon) => (addon.manifest.catalogs ?? [])
    .filter((item) => !pinnedCatalogue(item))
    .map((item) => ({ ...item, addonKey: addon.key, addonName: addon.manifest.name })) )));
  app.get("/api/catalog", asyncRoute(async (req, res) => {
    const disconnect = routeDisconnectSignal(req, res);
    try {
      if (disconnect.signal.aborted) return;
      // Switched off as well as allowed: `usable` narrows by who is asking, and the listing
      // above drops the disabled ones, but a catalogue id somebody already has is a direct
      // request that never passes the listing. Answered as a miss, which is what it now is.
      const addon = usable(req).find((a) => a.key === req.query.addon && a.enabled);
      if (!addon) throw new AppError("The addon was not found.", "err.addonNotFound");
      const type = String(req.query.type);
      const id = String(req.query.id);
      const search = req.query.search ? String(req.query.search) : undefined;
      const skip = Number(req.query.skip) || 0;
      const genre = req.query.genre ? String(req.query.genre) : undefined;
      const named = catalogNamedExtras(req.query, addon, type, id);
      // Paging back through a listing asks the same pages again; a search is always asked anew.
      const key = search ? undefined : catalogPages.key(addon, { type, id, skip, genre, extra: named });
      const held = key ? catalogPages.get(key) : undefined;
      const items = held ?? await catalog(addon, type, id, search, skip, genre, true, disconnect.signal, named);
      if (disconnect.signal.aborted) return;
      requireAccess(req, { addonKey: addon.key });
      const answer = items.map((item) => images.rewriteMeta(item));
      // Kept only once the page has been read through: a malformed answer fails here and is asked
      // again next time. An empty page is often an addon whose own source is down, so it is too.
      if (key && !held && items.length) catalogPages.set(key, items);
      res.json(answer);
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  app.get("/api/search", asyncRoute(async (req, res) => {
    const disconnect = routeDisconnectSignal(req, res);
    try {
      if (disconnect.signal.aborted) return;
      const query = String(req.query.query ?? "").trim();
      if (!query) throw new AppError("Enter a search term.", "err.emptyQuery");
      res.set("Cache-Control", "no-store");
      const type = req.query.type ? String(req.query.type) : undefined;
      const addonKey = req.query.addon ? String(req.query.addon) : undefined;
      const addons = inOrder(req, "search");
      const scope = {
        addonKey,
        catalogType: addonKey && req.query.catalogType ? String(req.query.catalogType) : undefined,
        catalogId: addonKey && req.query.catalogId ? String(req.query.catalogId) : undefined,
        respectGlobalSearch: !addonKey,
      };
      // Read before the wait: an addon switched off meanwhile drops out of a list read after it,
      // and would then escape the check. The results do not say reliably which addon produced
      // them, so every addon asked is checked.
      const asked = new Set(searchableCatalogs(addons, type, scope).map(({ addon }) => addon.key));
      const found = await searchAll(addons, query, type, req.query.cursor ? String(req.query.cursor) : undefined, scope, true, { signal: disconnect.signal, key: currentUser(req)?.id ?? "" });
      if (disconnect.signal.aborted) return;
      for (const addonKey of asked) requireAccess(req, { addonKey });
      res.json({ ...found, items: found.items.map((item) => images.rewriteMeta(item)) });
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  app.get("/api/searchable", (req, res) => res.json(searchableCatalogs(inOrder(req, "search")).map(({ addon, definition }) => ({ addonKey: addon.key, addonName: addon.manifest.name, globalSearch: addon.globalSearch, type: definition.type, id: definition.id, name: definition.name ?? definition.id }))));
  app.get("/api/meta/:type/:id", asyncRoute(async (req, res) => {
    const language = normalizeLanguage(String(req.query.language ?? "")) ?? prefsOf(req).uiLanguage;
    const gallery = req.query.gallery === "1";
    const disconnect = routeDisconnectSignal(req, res);
    try {
      if (disconnect.signal.aborted) return;
      // The detail page is the one reader that wants the wider backdrop, so it asks for the
      // artwork reading and keeps a Metahub background at its full size.
      const meta = await cachedMeta(
        String(req.params.type),
        String(req.params.id),
        language,
        viewerOf(currentUser(req)),
        { artwork: true, signal: disconnect.signal },
      );
      if (disconnect.signal.aborted) return;
      if (!meta) {
        requireAccess(req);
        if (connectivity.state === "offline") throw new OfflineError();
        throw new AppError("The metadata was not found.", "err.metaNotFound", 404);
      }
      if (gallery) {
        const pictures = await detailGallery.get(String(req.params.type), String(req.params.id), language, store.settings().tmdbApiKey, disconnect.signal);
        if (disconnect.signal.aborted) return;
        requireAccess(req);
        res.json(images.rewriteMeta({ ...meta, images: pictures.map((picture) => ({ ...picture, shape: picture.kind === "poster" ? "poster" : "wide" })) }, true));
        return;
      }
      requireAccess(req);
      res.json(images.rewriteMeta(meta, true));
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  app.get("/api/meta/:type/:id/extras", asyncRoute(async (req, res) => {
    const language = normalizeLanguage(String(req.query.language ?? "")) ?? prefsOf(req).uiLanguage;
    const disconnect = routeDisconnectSignal(req, res);
    try {
      if (disconnect.signal.aborted) return;
      const type = String(req.params.type);
      const id = String(req.params.id);
      const viewer = viewerOf(currentUser(req));
      const apiKey = store.settings().tmdbApiKey;
      const mdblistApiKey = store.settings().mdblistApiKey?.trim();
      const metaAddons = viewer ? allowedAddons(store.addons(), viewer) : store.addons();
      const extras = await titleExtras(type, id, language, {
        ...(apiKey ? { tmdb: { apiKey, language } } : {}),
        ...(mdblistApiKey ? { mdblist: { apiKey: mdblistApiKey } } : {}),
        meta: () => cachedMeta(type, id, language, viewer, { artwork: true, signal: disconnect.signal }),
        copies: (copyType, copyId) =>
          viewer ? localCopies(copyType, copyId, viewer) : Promise.resolve([]),
        claimsMeta: (addonKey, targetType, targetId) => {
          const addon = metaAddons.find((candidate) => candidate.key === addonKey);
          return Boolean(addon && addon.enabled && addon.role !== "source"
            && supports(addon, "meta", targetType, targetId));
        },
        pinnedCatalogue: (addonKey, targetType, catalogId, names) => {
          const addon = metaAddons.find((candidate) => candidate.key === addonKey);
          if (!addon || !addon.enabled || addon.role === "source") return false;
          const definition = addon.manifest.catalogs?.find((candidate) => candidate.type === targetType && candidate.id === catalogId);
          return Boolean(definition && pinnedCatalogueAccepts(definition, names));
        },
        signal: disconnect.signal,
      });
      if (disconnect.signal.aborted) return;
      requireAccess(req);
      res.json(imageProxy.rewriteExtras(extras));
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  app.get("/api/meta/series/:id/seasons/:season/ratings", asyncRoute(async (req, res) => {
    const rawSeason = String(req.params.season);
    if (!/^\d{1,3}$/.test(rawSeason)) throw malformedPersonRequest();
    const season = Number(rawSeason);
    const language = normalizeLanguage(String(req.query.language ?? "")) ?? prefsOf(req).uiLanguage;
    const disconnect = routeDisconnectSignal(req, res);
    try {
      if (disconnect.signal.aborted) return;
      const id = String(req.params.id);
      const viewer = viewerOf(currentUser(req));
      const apiKey = store.settings().tmdbApiKey;
      const ratings = await seasonRatings(id, season, {
        ...(apiKey ? { tmdb: { apiKey, language } } : {}),
        meta: () => cachedMeta("series", id, language, viewer, { artwork: true, signal: disconnect.signal }),
        signal: disconnect.signal,
      });
      if (disconnect.signal.aborted) return;
      requireAccess(req);
      res.json(ratings);
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  app.get("/api/person/search", asyncRoute(async (req, res) => {
    const query = String(req.query.query ?? "");
    const language = normalizeLanguage(String(req.query.language ?? "")) ?? prefsOf(req).uiLanguage;
    const apiKey = store.settings().tmdbApiKey;
    if (!apiKey) { res.json({ people: [] }); return; }
    const people = await searchPeople(query, language, { tmdb: { apiKey, language } });
    if (!people) throw new AppError("The people could not be looked up.", "err.personLookupFailed", 502);
    res.json(imageProxy.rewritePeople({ people }));
  }));
  app.get("/api/person/:tmdbId", asyncRoute(async (req, res) => {
    const rawId = String(req.params.tmdbId);
    if (!TMDB_ID.test(rawId)) throw malformedPersonRequest();
    const tmdbId = Number(rawId);
    const language = normalizeLanguage(String(req.query.language ?? "")) ?? prefsOf(req).uiLanguage;
    const disconnect = routeDisconnectSignal(req, res);
    try {
      if (disconnect.signal.aborted) return;
      const apiKey = store.settings().tmdbApiKey;
      if (!apiKey) throw new AppError("Nothing is known about this person.", "err.personUnavailable", 404);
      const lookup = await personCredits(tmdbId, language, {
        tmdb: { apiKey, language },
        signal: disconnect.signal,
      });
      if (disconnect.signal.aborted) return;
      if (lookup.status === "missing") {
        throw new AppError("Nothing is known about this person.", "err.personUnavailable", 404);
      }
      if (lookup.status === "failed") {
        throw new AppError("The filmography could not be loaded.", "err.personLookupFailed", 502);
      }
      const remote = deps.remoteOwnedTitles
        ? await deps.remoteOwnedTitles(req, lookup.credits, disconnect.signal)
        : undefined;
      if (disconnect.signal.aborted) return;
      requireAccess(req);
      const viewer = viewerOf(currentUser(req));
      const local = ownedTitles(viewer);
      const person = composePerson(lookup.credits, {
        owned: remote?.size ? new Set([...local, ...remote]) : local,
        imdbOf: (type, id) => tmdbIds.imdbOf(type, id),
      });
      res.json(imageProxy.rewritePerson(person));
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  app.get("/api/person/title/:type/:tmdbId", asyncRoute(async (req, res) => {
    const type = String(req.params.type);
    const rawId = String(req.params.tmdbId);
    if ((type !== "movie" && type !== "series") || !TMDB_ID.test(rawId)) throw malformedPersonRequest();
    const tmdbId = Number(rawId);
    const language = normalizeLanguage(String(req.query.language ?? "")) ?? prefsOf(req).uiLanguage;
    const disconnect = routeDisconnectSignal(req, res);
    try {
      if (disconnect.signal.aborted) return;
      const apiKey = store.settings().tmdbApiKey;
      if (!apiKey) throw new AppError("Nothing is known about this person.", "err.personUnavailable", 404);
      const result = await tmdbExternalIdResult(type, tmdbId, { apiKey, language }, undefined, disconnect.signal);
      if (disconnect.signal.aborted) return;
      if (result.status === "failed") {
        throw new AppError("The filmography could not be loaded.", "err.personLookupFailed", 502);
      }
      res.json(result.status === "found"
        ? { id: result.imdb }
        : { id: `tmdb:${tmdbId}`, imdb: "none" });
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  app.get("/api/library/trailer", asyncRoute(async (req, res) => {
    const disconnect = routeDisconnectSignal(req, res);
    try {
      const language = normalizeLanguage(String(req.query.language ?? "")) ?? prefsOf(req).uiLanguage;
      const viewer = viewerOf(currentUser(req));
      const raw = String(req.query.path ?? "").trim();
      const key = raw ? boundKey(raw, viewer) : undefined;
      const entry = key ? knownTitleEntry(key, metaStore.qualifiedMeta()) : undefined;
      if (disconnect.signal.aborted) return;
      const trailer = entry ? await titleTrailer(entry.record.type, entry.record.id, language, viewer, disconnect.signal) : null;
      if (disconnect.signal.aborted) return;
      res.json({ trailer });
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  app.get("/api/trailer/:type/:id", asyncRoute(async (req, res) => {
    const disconnect = routeDisconnectSignal(req, res);
    try {
      const language = normalizeLanguage(String(req.query.language ?? "")) ?? prefsOf(req).uiLanguage;
      const trailer = await titleTrailer(
        String(req.params.type),
        String(req.params.id),
        language,
        viewerOf(currentUser(req)),
        disconnect.signal,
      );
      if (disconnect.signal.aborted) return;
      res.json({ trailer });
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  /** The same row for a folder that is bound to a title. A path with no binding asks
   *  Wikidata nothing and answers no links. */
  app.get("/api/library/links", asyncRoute(async (req, res) => {
    const disconnect = routeDisconnectSignal(req, res);
    try {
      const language = normalizeLanguage(String(req.query.language ?? "")) ?? prefsOf(req).uiLanguage;
      const raw = String(req.query.path ?? "").trim();
      const key = raw ? boundKey(raw, viewerOf(currentUser(req))) : undefined;
      const entry = key ? knownTitleEntry(key, metaStore.qualifiedMeta()) : undefined;
      if (!entry) return res.json({ links: [] });
      const ids = (await externalIds.ids(entry.record.id, disconnect.signal)) ?? {};
      if (disconnect.signal.aborted) return;
      res.json({ links: siteLinks(entry.record.type, entry.record.id, ids, language) });
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  /** The catalogue title a library file is bound to, so a play that started from the library can
   *  ask the addons about it the way the catalogue detail does. A path the caller may not see, an
   *  invalid path and a file with no binding all answer an empty object, which the client reads as
   *  "no sources": none of them is an error. */
  app.get("/api/library/title", asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const raw = String(req.query.path ?? "").trim();
    const key = raw ? boundKey(raw, viewerOf(currentUser(req))) : undefined;
    const records = metaStore.qualifiedMeta();
    const entry = key ? knownTitleEntry(key, records) : undefined;
    if (!key || !entry) return res.json({});
    const record = entry.record;
    // The clicked file's own number, derived exactly as the identity route derives it, so a
    // series file names the video id the addon stream endpoint takes for its episode.
    const numbers = record.type === "series"
      ? episodeNumberOf(key, ownRecord(key, records), { loose: unitFor(key, await libraryUnits())?.kind === "series" })
      : undefined;
    res.json({
      type: record.type,
      id: record.id,
      name: record.name ?? "",
      ...(numbers ? { videoId: `${record.id}:${numbers.season}:${numbers.episode}` } : {}),
    });
  }));
  /** The sites worth checking before watching. Wikidata supplies two ids, the catalogue id
   *  the rest; when it cannot be reached the links it would have added are simply missing. */
  app.get("/api/links/:type/:id", asyncRoute(async (req, res) => {
    const disconnect = routeDisconnectSignal(req, res);
    try {
      const type = String(req.params.type);
      const id = String(req.params.id);
      const language = normalizeLanguage(String(req.query.language ?? "")) ?? prefsOf(req).uiLanguage;
      // An addon that names titles its own way (`mpa:sosac-series:141`) still carries the IMDb id
      // in its meta, the same one the ratings use; the links then name that title.
      const imdbId = imdbOf(id) ?? ((type === "movie" || type === "series")
        ? imdbIdOfMeta(await cachedMeta(type, id, language, viewerOf(currentUser(req)), { signal: disconnect.signal }).catch(() => null))
        : undefined);
      if (disconnect.signal.aborted) return;
      const ids = imdbId ? await externalIds.ids(imdbId, disconnect.signal) : {};
      if (disconnect.signal.aborted) return;
      requireAccess(req);
      res.json({ links: siteLinks(type, imdbId && !imdbOf(id) ? imdbId : id, ids ?? {}, language) });
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  /** Opaque id in, cached bytes out. An id we never handed out means nothing here. The id is a
   *  hash of the address, not of the bytes, so it stays a day rather than a year: the bytes may
   *  be replaced under the same id. */
  app.get("/api/image/:id", asyncRoute(async (req, res) => {
    const disconnect = routeDisconnectSignal(req, res);
    try {
      if (disconnect.signal.aborted) return;
      const id = String(req.params.id);
      const cached = await imageProxy.fetch(id, disconnect.signal);
      if (disconnect.signal.aborted) return;
      if (!cached) return res.status(404).end();
      const surface = imageSurface(req.query.surface, "catalog");
      const asked = askedSurface(req.query.surface);
      const cache = "private, max-age=86400";
      res.setHeader("content-type", cached.type);
      if (cached.type === "image/svg+xml") res.setHeader("content-security-policy", SVG_CONTENT_SECURITY_POLICY);
      res.setHeader("etag", cached.etag);
      res.setHeader("cache-control", cache);
      if (req.headers["if-none-match"] === cached.etag) {
        imageProxy.takeFetched(id);
        logPoster({ kind: "catalog", surface, asked, status: 304, bytes: 0, cache });
        return res.status(304).end();
      }
      // The bytes come from memory when they are already there, and from one read otherwise;
      // sendFile would refuse a data directory that sits inside a dotted folder.
      const warm = imageProxy.inMemory(id);
      const bytes = await imageProxy.readCached(id, disconnect.signal);
      if (disconnect.signal.aborted) return;
      if (!bytes) {
        imageProxy.takeFetched(id);
        return res.status(404).end();
      }
      const from = imageProxy.takeFetched(id) ? "upstream" : warm ? "memory" : "disk";
      noteImage(surface, from);
      logPoster({ kind: "catalog", surface, asked, from, status: 200, bytes: bytes.length, cache });
      res.end(bytes);
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  app.get("/api/stream-sources/:type/:id", asyncRoute(async (req, res) => {
    // The picker lists these in the caller's own order, the same one `GET /api/addons` answers.
    const candidates = await streamCandidates(inOrder(req, "streams"), String(req.params.type), String(req.params.id), true);
    for (const { addon } of candidates) requireAccess(req, { addonKey: addon.key });
    res.json(candidates.map(({ addon }) => ({ key: addon.key, name: addon.manifest.name })));
  }));
  app.get("/api/streams/:type/:id", asyncRoute(async (req, res) => {
    const disconnect = routeDisconnectSignal(req, res);
    try {
      if (disconnect.signal.aborted) return;
      const owner = ownerOf(req);
      const type = String(req.params.type);
      const id = String(req.params.id);
      const snapshots = rulesFor(req, type);
      const parentId = type === "series" ? /^(.+):\d+:\d+$/.exec(id)?.[1] ?? id : id;
      const titleMeta = snapshots.length
        ? cachedMeta(
            type,
            parentId,
            prefsOf(req).uiLanguage,
            viewerOf(currentUser(req)),
            { signal: disconnect.signal },
          ).catch(() => null)
        : Promise.resolve(null);
      const addonKey = req.query.addon ? String(req.query.addon) : undefined;
      let addonFailed = false;
      const found = await streams(inOrder(req, "streams"), type, id, addonKey, true, disconnect.signal, undefined, () => { addonFailed = true; });
      const items = deps.offeredSources?.(found) ?? found;
      if (found.length && !items.length) addonFailed = true;
      if (disconnect.signal.aborted) return;
      const metaLanguage = titleLanguage((await titleMeta)?.language);
      if (disconnect.signal.aborted) return;
      // The listing hands out one resource per source, and the addons that answered took as
      // long as they liked: an addon switched off, or a grant withdrawn, while they were
      // answering must not get one. Nothing is awaited between the check and the listing.
      for (const addonKey of new Set(items.map((item) => item.addonKey).filter((key): key is string => Boolean(key)))) {
        requireAccess(req, { addonKey });
      }
      const candidates = items.map((stream, providerResponseIndex) => {
        const addonKey = stream.addonKey;
        if (typeof addonKey !== "string" || addonKey.length === 0) return undefined;
        return listedAddonSourceEvidence({
          providerKey: `addon:${addonKey}`,
          stream,
          providerResponseIndex,
          available: true,
          ...(deps.debridReady === undefined ? {} : { debridReady: deps.debridReady }),
          ...(metaLanguage === undefined ? {} : { titleLanguage: metaLanguage }),
        });
      });
      const verdicts = ruleVerdictsForProfiles(snapshots, candidates.filter((candidate) => candidate !== undefined));
      const videoFacts = new Map(candidates.flatMap((candidate) => {
        if (candidate === undefined) return [];
        const facts = sourceVideoFacts(candidate);
        return facts === undefined ? [] : [[candidate.sourceId, facts] as const];
      }));
      const listed = mediaResources.listing(items, owner);
      const playsOnline = store.settings().protectedPlayback === true;
      // A header, not an error status: TV apps already installed read the empty list.
      if (addonKey && addonFailed) res.setHeader("x-source-failed", "1");
      res.setHeader("x-network", requestIsAway(req, store) ? "away" : "home");
      res.setHeader("cache-control", "private, no-store").json(listed.map((stream, index) => {
        const candidate = candidates[index];
        const verdict = candidate === undefined ? undefined : verdicts.get(candidate.sourceId);
        const facts = candidate === undefined ? onlineVideoFacts(items[index]!) : videoFacts.get(candidate.sourceId);
        return {
          ...stream,
          // With the switch off a player has nothing to try.
          ...(playsOnline ? {} : { online: undefined }),
          ...(verdict === undefined ? {} : { rules: verdict }),
          ...(facts === undefined ? {} : { videoFacts: facts }),
        };
      }));
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  app.get("/api/local-streams/:type/:id", asyncRoute(async (req, res) => {
    const viewer = viewerOf(currentUser(req));
    const owner = ownerOf(req);
    const type = String(req.params.type);
    const id = String(req.params.id);
    let copies = await localCopies(type, id, viewer);
    if (!copies.length) {
      const fallbackId = await subtitleTarget(inOrder(req, "streams"), type, id, true);
      if (fallbackId && fallbackId !== id) copies = await localCopies(type, fallbackId, viewer);
    }
    const facts = await localCopyFacts(copies);
    // A grant withdrawn while the walk was being read must not get a resource, the same way
    // the addon listing re-checks. Nothing is awaited between the check and the listing.
    for (const libraryId of new Set(copies.map((copy) => copy.libraryId))) requireAccess(req, { libraryId });
    const listed = mediaResources.listing(copies.map((copy) => ({
      url: `file://${copy.key}`,
      behaviorHints: { filename: posixBase(copy.key), videoSize: copy.size },
    })), owner);
    // The listing redacts long path segments as if they were an addon's secrets; the name of the
    // viewer's own file is not one, and it is what the row shows.
    const snapshots = rulesFor(req, String(req.params.type));
    const candidates = copies.map((copy, index) => listedLocalCopyEvidence(copy, index, posixBase(copy.key), facts.get(copy.key)));
    const verdicts = ruleVerdictsForProfiles(snapshots, candidates);
    const videoFacts = new Map(candidates.flatMap((candidate) => {
      const facts = sourceVideoFacts(candidate);
      return facts === undefined ? [] : [[candidate.sourceId, facts] as const];
    }));
    res.setHeader("x-network", requestIsAway(req, store) ? "away" : "home");
    res.setHeader("cache-control", "private, no-store").json(listed.map((stream, index) => {
      const verdict = verdicts.get(candidates[index]!.sourceId);
      const video = videoFacts.get(candidates[index]!.sourceId);
      const read = facts.get(copies[index]!.key);
      const summary = read ? localCopySummary(read.info, read.subtitleSidecars) : undefined;
      return {
        ...stream, behaviorHints: { ...stream.behaviorHints, filename: posixBase(copies[index]!.key) },
        ...(summary?.audioLanguages.length ? { audioLanguages: summary.audioLanguages } : {}),
        ...(summary?.subtitleLanguages.length ? { subtitleLanguages: summary.subtitleLanguages } : {}),
        ...(summary?.audioFacts ? { audioFacts: summary.audioFacts } : {}),
        localPath: copies[index]!.path, libraryId: copies[index]!.libraryId,
        libraryName: copies[index]!.libraryName,
        ...(verdict === undefined ? {} : { rules: verdict }),
        ...(video === undefined ? {} : { videoFacts: video }),
      };
    }));
  }));
  app.get("/api/subtitles/:type/:id", asyncRoute(async (req, res) => {
    const disconnect = routeDisconnectSignal(req, res);
    try {
      if (disconnect.signal.aborted) return;
      const owner = ownerOf(req);
      const items = await subtitles(inOrder(req, "streams"), String(req.params.type), String(req.params.id), true, disconnect.signal);
      if (disconnect.signal.aborted) return;
      // Per addon, the way the stream listing does it: a bare re-check never reaches the
      // addon, so a grant withdrawn while the addon was answering would still be listed --
      // language, addon name and an issued id for a source the account may no longer use.
      for (const addonKey of new Set(items.map((item) => item.addonKey).filter((key): key is string => Boolean(key)))) {
        requireAccess(req, { addonKey });
      }
      if (disconnect.signal.aborted) return;
      // The addon travels with the resource. Without it the record names no content, so the
      // sweep that runs when an addon is removed or taken away cannot recognise it, and the
      // subtitle keeps being served from an addon the account may no longer use.
      res.setHeader("cache-control", "private, no-store").json(items.map((item) => ({
        subtitleId: mediaResources.add({ url: item.url, addonKey: item.addonKey }, owner, "subtitle"),
        lang: safeSourceText(item.lang, { url: item.url }), addonName: safeSourceText(item.addonName, { url: item.url }),
      })));
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  app.get("/api/subtitle/:subtitleId", asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    if ("url" in req.query || "headers" in req.query) throw new ResourceError(400, "UNSAFE_SOURCE_INPUT");
    const owner = ownerOf(req);
    const resource = mediaResources.get(String(req.params.subtitleId), owner.sid, "subtitle");
    // A player that draws ASS asks for the text itself; a subtitle that is no ASS has only the
    // plain form.
    const original = req.query.format === "ass";
    const styled = prefsOf(req).styledSubtitles === true;
    // A media-server subtitle is a sealed reference, never a URL: it is read through the
    // scoped transport, converted locally and guarded again before it is sent. A malformed
    // media-server attempt refuses here rather than reaching the generic URL fetch below.
    if (isRemoteMediaStream(resource.stream)) {
      const need = contentOf(resource.stream);
      requireAccess(req, need);
      mediaResources.get(resource.id, owner.sid, "subtitle");
      if (original) return void res.status(406).end();
      trackMedia(owner, res, resource.parent ?? resource.id);
      const controller = new AbortController();
      res.once("close", () => { if (!res.writableEnded) controller.abort(); });
      const asset = await mediaSources.readSubtitle(resource.stream, owner, controller.signal);
      let text = subtitleVtt(asset.bytes, subtitleLanguage(req.query.lang));
      text = serveSubtitle(text, req);
      // The session, the grant and the resource are all re-read after the await and the
      // conversion, so a revocation that landed while the bytes were in flight refuses.
      requireAccess(req, need);
      mediaResources.get(resource.id, owner.sid, "subtitle");
      if (res.destroyed || res.writableEnded) return;
      return void res.type("text/vtt; charset=utf-8")
        .setHeader("cache-control", "private, no-store")
        .setHeader("x-content-type-options", "nosniff")
        .send(text);
    }
    if (original && !styled) return void res.status(406).end();
    trackMedia(owner, res, resource.parent ?? resource.id);
    const disconnect = routeDisconnectSignal(req, res);
    try {
      if (disconnect.signal.aborted) return;
      const read = await readSubtitleText(resource, req, subtitleLanguage(req.query.lang), disconnect.signal, {
        ...subtitleReadDeps,
        ...(styled ? { recent: recentSubtitles } : {}),
      });
      if (disconnect.signal.aborted || res.destroyed || res.writableEnded) return;
      if (original && !isAss(read)) return void res.status(406).end();
      const text = original ? spelledForRenderer(read) : serveSubtitle(toWebVtt(read), req);
      res.type(original ? ASS_TYPE : "text/vtt; charset=utf-8")
        .setHeader("cache-control", "private, no-store")
        .setHeader("x-content-type-options", "nosniff")
        .send(text);
    } catch (error) {
      if (disconnect.signal.aborted) return;
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
}

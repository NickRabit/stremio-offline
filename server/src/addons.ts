import { AppError } from "./errors.js";
import { addonMeta, addonMetas } from "./addon-meta.js";
import { createHash, randomUUID } from "node:crypto";
import type { Viewer } from "./libraries.js";
import type { Store } from "./store.js";
import type { AddonOrders, AddonRecord, AddonRole, CatalogDefinition, MetaItem, StremioManifest, StreamItem, SubtitleItem } from "./types.js";
import { validateRemoteUrl } from "./security.js";
import { GuardRejection, OutboundError, guardedJson, raceAbort, type GuardedAddon } from "./outbound.js";
import { defaultDownloadSettings } from "./naming.js";
import { log } from "./logger.js";
import { normalizeLanguage } from "./language.js";
import { imdbOf } from "./external-ids.js";
import { onlineOnly } from "./media-resources.js";

export type { AddonOrders } from "./types.js";

const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);

const TIMEOUT_MS = 12_000;
export const SEARCH_TIMEOUT_MS = 12_000;
export const CATALOG_MAX_BYTES = 8 * 1024 * 1024;
export const STREAM_TIMEOUT_MS = Number(process.env.STREAM_ADDON_TIMEOUT_MS ?? 60_000);
/** Far past any real manifest, stream list or long series' metadata; an addon sending more is
 *  broken, and reading it whole would only fill the server's memory for the length of the timeout. */
const ADDON_MAX_BYTES = 16 * 1024 * 1024;

const notJson = () => new AppError("The addon did not return JSON.", "err.addonNotJson");

const guardedAs = (addon: AddonRecord): GuardedAddon => ({ key: addon.key, name: addon.manifest.name });

async function jsonFetch<T>(rawUrl: string, addon?: AddonRecord, timeoutMs = TIMEOUT_MS, interactive = false, signal?: AbortSignal): Promise<T> {
  const url = await validateRemoteUrl(rawUrl);
  try {
    return await guardedJson<T>(url.toString(), {
      headers: { accept: "application/json", "user-agent": "StremioOffline/0.3.1" },
    }, {
      signal,
      deadlineMs: timeoutMs,
      maxBytes: ADDON_MAX_BYTES,
      interactive,
      addon: addon && guardedAs(addon),
    });
  } catch (error) {
    if (!(error instanceof OutboundError)) throw error;
    if (error.code === "invalid-json") throw notJson();
    if (error.code === "too-large") throw new Error(`The addon answered with more than ${Math.round(ADDON_MAX_BYTES / (1024 * 1024))} MB.`);
    const status = /^http-(\d+)$/.exec(error.code)?.[1];
    if (status) throw new AppError(`The addon answered HTTP ${status}.`, "err.addonHttp", undefined, { status: Number(status) });
    throw error;
  }
}

export async function loadAddon(rawUrl: string, role: AddonRole): Promise<AddonRecord> {
  const url = await validateRemoteUrl(rawUrl);
  if (!url.pathname.endsWith("/manifest.json") && url.pathname !== "/manifest.json") {
    url.pathname = `${url.pathname.replace(/\/$/, "")}/manifest.json`;
  }
  const manifest = await jsonFetch<StremioManifest>(url.toString()).catch((error) => {
    if (!(error instanceof OutboundError) || (error.code !== "network" && error.code !== "timeout")) throw error;
    throw new AppError("The addon could not be reached.", "err.addonUnreachable");
  });
  if (!manifest.id || !manifest.name || !manifest.version) throw new AppError("The manifest is missing id, name or version.", "err.manifestIncomplete");
  return {
    key: randomUUID(), manifestUrl: url.toString(), role, enabled: true, globalSearch: true, showInContinueWatching: true,
    showOnHome: true,
    addedAt: new Date().toISOString(), manifest, downloadSettings: defaultDownloadSettings(),
  };
}

/** May this account use this addon? An administrator may use every addon,
 *  including ones nobody has been granted -- but never a disabled one: the
 *  `enabled` switch is enforced by the helpers below (`searchableCatalogs`,
 *  `streamCandidates`, `metadata`, `subtitles`), which drop a disabled addon
 *  before its audience is considered. */
export const addonAllowed = (addon: AddonRecord, viewer: Viewer): boolean =>
  viewer.role === "admin" || (addon.allowedUsers ?? []).includes(viewer.id);

export const allowedAddons = (addons: AddonRecord[], viewer: Viewer): AddonRecord[] =>
  addons.filter((addon) => addonAllowed(addon, viewer));

export type AddonOrderResource = "catalogs" | "search" | "streams";
/** The orders that can be set apart from the streams order. */
export const CUSTOM_ORDER_RESOURCES = ["catalogs", "search"] as const;
export type CustomOrderResource = typeof CUSTOM_ORDER_RESOURCES[number];

export interface AddonOrderSource {
  instance(): AddonOrders | undefined;
  personal(userId: string): { addonOrder?: string[]; addonOrders?: AddonOrders };
}

/** The effective order one account reads for a resource. An administrator reads the
 *  instance order, because that is the one their arrows edit. An ordinary account's
 *  catalog and search orders layer over the instance's and fall back to its streams order. */
export const orderFor = (
  user: { id: string; role: string } | undefined,
  resource: AddonOrderResource,
  source: AddonOrderSource,
): string[] | undefined => {
  const personal = user && user.role !== "admin" ? source.personal(user.id) : undefined;
  const layers = resource === "streams"
    ? [personal?.addonOrder]
    : user?.role === "admin"
      ? [source.instance()?.[resource]]
      : [personal?.addonOrders?.[resource], source.instance()?.[resource], personal?.addonOrder];
  const order: string[] = [];
  for (const layer of layers) {
    for (const key of layer ?? []) if (!order.includes(key)) order.push(key);
  }
  return order.length ? order : undefined;
};

/** The order Home's default addon rows follow: only a catalogs order somebody actually set,
 *  never the streams fallback. Until then Home keeps the instance order it always had, so an
 *  account's personal sources order does not quietly reshuffle its Home. */
export const homeOrderFor = (
  user: { id: string; role: string } | undefined,
  source: AddonOrderSource,
): string[] | undefined => {
  const layers = user?.role === "admin"
    ? [source.instance()?.catalogs]
    : [user ? source.personal(user.id).addonOrders?.catalogs : undefined, source.instance()?.catalogs];
  const order: string[] = [];
  for (const layer of layers) {
    for (const key of layer ?? []) if (!order.includes(key)) order.push(key);
  }
  return order.length ? order : undefined;
};

/** The order source for call sites holding the real store. */
export const storeOrderSource = (store: Pick<Store, "addonOrders" | "userData">): AddonOrderSource => ({
  instance: () => store.addonOrders(),
  personal: (userId) => store.userData(userId),
});

/** The addons this account sees, in the order it prefers them. Unknown keys
 *  are dropped and unlisted addons follow in the instance's own order, so a
 *  personal list never has to be repaired when the instance changes. */
export const orderedForUser = (addons: AddonRecord[], order: string[] | undefined): AddonRecord[] => {
  if (!order?.length) return addons;
  const present = new Set(addons.map((addon) => addon.key));
  const rank = new Map<string, number>();
  for (const key of order) if (present.has(key) && !rank.has(key)) rank.set(key, rank.size);
  if (!rank.size) return addons;
  // `sort` is stable, so the addons no list names keep the instance's own order.
  return [...addons].sort((a, b) => (rank.get(a.key) ?? rank.size) - (rank.get(b.key) ?? rank.size));
};

function baseUrl(addon: AddonRecord): URL { return new URL("./", addon.manifestUrl); }

export function addonMetadataLanguage(addon: AddonRecord): string | undefined {
  if (addon.manifest.id === "com.linvo.cinemeta") return "en";
  const url = new URL(addon.manifestUrl);
  for (const value of [url.searchParams.get("language"), url.searchParams.get("lang")]) {
    const language = normalizeLanguage(value ?? undefined);
    if (language) return language;
  }
  for (const segment of url.pathname.split("/")) {
    try {
      const config = JSON.parse(decodeURIComponent(segment)) as Record<string, unknown>;
      const language = normalizeLanguage(typeof config.language === "string" ? config.language : undefined);
      if (language) return language;
    } catch { /* not a JSON configuration segment */ }
  }
  return undefined;
}
function resourceUrl(addon: AddonRecord, resource: string, type: string, id: string, extras?: Record<string, string | number>) {
  const base = baseUrl(addon);
  const parts = [resource, encodeURIComponent(type), encodeURIComponent(id)];
  if (extras && Object.keys(extras).length) {
    parts.push(Object.entries(extras).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("&"));
  }
  return new URL(`${parts.join("/")}.json`, base).toString();
}

export function supports(addon: AddonRecord, resource: string, type: string, id?: string): boolean {
  const declared = addon.manifest.resources ?? [];
  const match = declared.find((entry) => typeof entry === "string" ? entry === resource : entry.name === resource);
  if (!match) return false;
  if (typeof match !== "string" && match.types?.length && !match.types.includes(type)) return false;
  const prefixes = typeof match !== "string" ? match.idPrefixes : addon.manifest.idPrefixes;
  return !id || !prefixes?.length || prefixes.some((prefix) => id.startsWith(prefix));
}

export async function catalogWithExtras(
  addon: AddonRecord,
  type: string,
  catalogId: string,
  extras: Record<string, string | number> = {},
  interactive = false,
  signal?: AbortSignal,
) {
  const response = await jsonFetch<{ metas?: unknown } | null>(resourceUrl(addon, "catalog", type, catalogId, extras), addon, TIMEOUT_MS, interactive, signal);
  try {
    return addonMetas(response?.metas, type);
  } catch (error) {
    throw error instanceof OutboundError ? notJson() : error;
  }
}

export async function catalog(
  addon: AddonRecord,
  type: string,
  catalogId: string,
  search?: string,
  skip = 0,
  genre?: string,
  interactive = false,
  signal?: AbortSignal,
  named: Record<string, string> = {},
) {
  const extras: Record<string, string | number> = {};
  if (search) extras.search = search;
  if (genre) extras.genre = genre;
  for (const name of Object.keys(named).sort()) extras[name] = named[name]!;
  if (skip) extras.skip = skip;
  return catalogWithExtras(addon, type, catalogId, extras, interactive, signal);
}

/** Addons declare extras support in three different ways; the protocol changed over time. */
export function declaresExtra(definition: CatalogDefinition, name: string): boolean {
  if (definition.extra?.some((item) => item.name === name)) return true;
  return Array.isArray(definition.extraSupported) && definition.extraSupported.includes(name);
}

export function supportsSkip(definition: CatalogDefinition): boolean {
  return declaresExtra(definition, "skip");
}

export function requiredExtras(definition: CatalogDefinition): string[] {
  const fromExtra = (definition.extra ?? []).filter((item) => item.isRequired).map((item) => item.name);
  return [...new Set([...fromExtra, ...(definition.extraRequired ?? [])])];
}

const BUILT_IN_CATALOG_EXTRAS = new Set(["search", "skip", "genre"]);
const NAMED_EXTRA_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const invalidRequest = () =>
  new AppError("The request was not understood.", "err.invalidRequest", 400);

/** A catalogue opened only from a detail row with its named extra: it requires an
 *  extra other than search, skip and genre, so no list or Home shelf may show it. */
export function pinnedCatalogue(definition: CatalogDefinition): boolean {
  return requiredExtras(definition).some((name) => !BUILT_IN_CATALOG_EXTRAS.has(name));
}

/** Whether a row may open this catalogue with exactly these named extras: it must be pinned,
 *  declare every name, and get every name it requires beyond search, skip and genre, or
 *  `/api/catalog` would refuse the row's own request. */
export function pinnedCatalogueAccepts(definition: CatalogDefinition, names: string[]): boolean {
  if (!pinnedCatalogue(definition) || !names.every((name) => declaresExtra(definition, name))) return false;
  return requiredExtras(definition).every((name) => BUILT_IN_CATALOG_EXTRAS.has(name) || names.includes(name));
}

export function normalizeNamedExtra(name: unknown, value: unknown): { name: string; value: string } | undefined {
  if (typeof name !== "string" || !NAMED_EXTRA_NAME.test(name) || BUILT_IN_CATALOG_EXTRAS.has(name)) return undefined;
  if (typeof value !== "string" || CONTROL_CHARACTER.test(value)) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 200) return undefined;
  return { name, value: trimmed };
}

export function catalogNamedExtras(
  query: Record<string, unknown>,
  addon: AddonRecord,
  type: string,
  id: string,
): Record<string, string> {
  const named: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(query)) {
    if (!key.startsWith("extra.")) continue;
    count += 1;
    if (count > 2) throw invalidRequest();
    const normalized = normalizeNamedExtra(key.slice("extra.".length), value);
    if (!normalized) throw invalidRequest();
    named[normalized.name] = normalized.value;
  }

  const definition = (addon.manifest.catalogs ?? []).find((item) => item.type === type && item.id === id);
  const entries = Object.entries(named).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  if (entries.length && (!definition || !entries.every(([name]) => declaresExtra(definition, name)))) {
    throw invalidRequest();
  }
  if (definition && pinnedCatalogue(definition)) {
    const required = requiredExtras(definition).filter((name) => !BUILT_IN_CATALOG_EXTRAS.has(name));
    if (!required.every((name) => Object.hasOwn(named, name))) throw invalidRequest();
  }
  return Object.fromEntries(entries);
}

/** Catalogues worth querying: they support search and demand nothing we cannot supply. */
export interface SearchScope {
  addonKey?: string;
  catalogType?: string;
  catalogId?: string;
  respectGlobalSearch?: boolean;
}

export function searchableCatalogs(addons: AddonRecord[], type?: string, scope?: SearchScope) {
  return addons.filter((addon) =>
    addon.enabled
    && addon.role !== "source"
    && (!scope?.addonKey || addon.key === scope.addonKey)
    && (!scope?.respectGlobalSearch || scope.addonKey || addon.globalSearch !== false))
    .flatMap((addon) =>
    (addon.manifest.catalogs ?? [])
      .filter((definition) => (!type || definition.type === type) && declaresExtra(definition, "search"))
      .filter((definition) => !scope?.catalogId || (definition.id === scope.catalogId && (!scope.catalogType || definition.type === scope.catalogType)))
      .filter((definition) => requiredExtras(definition).every((name) => name === "search"))
      .map((definition) => ({ addon, definition })));
}

export interface SearchResult { items: MetaItem[]; cursor: string; hasMore: boolean; sources: number }

export interface CatalogTarget { addon: AddonRecord; definition: CatalogDefinition }

export const catalogTargetKey = (target: CatalogTarget) =>
  `${target.addon.key}:${target.definition.type}:${target.definition.id}`;

const invalidCatalogUrls = new WeakSet<object>();

export async function fetchCatalogPage(target: CatalogTarget, query: string, skip: number, options?: {
  signal?: AbortSignal; key?: string; interactive?: boolean;
}): Promise<MetaItem[]> {
  const { addon, definition } = target;
  const extras: Record<string, string | number> = {};
  if (query) extras.search = query;
  if (skip > 0) extras.skip = skip;
  const raw = resourceUrl(addon, "catalog", definition.type, definition.id, extras);
  let url: URL;
  try {
    url = await validateRemoteUrl(raw);
  } catch (error) {
    if (typeof error === "object" && error !== null) invalidCatalogUrls.add(error);
    throw error;
  }
  const payload = await guardedJson<{ metas?: unknown } | null>(url.toString(), {
    headers: { accept: "application/json", "user-agent": "StremioOffline/0.3.1" },
  }, {
    signal: options?.signal,
    key: options?.key,
    interactive: options?.interactive,
    deadlineMs: SEARCH_TIMEOUT_MS,
    maxBytes: CATALOG_MAX_BYTES,
    addon: guardedAs(addon),
  });
  return addonMetas(payload?.metas, definition.type);
}

/** Every source returns batches of a different size, so each carries its own offset. A shared
 *  number would skip items nobody has seen yet in the smaller catalogues. -1 means exhausted. */
const decodeCursor = (cursor?: string): Record<string, number> => {
  if (!cursor) return {};
  try { return JSON.parse(Buffer.from(cursor, "base64url").toString()) as Record<string, number>; }
  catch { return {}; }
};
const encodeCursor = (offsets: Record<string, number>) => Buffer.from(JSON.stringify(offsets)).toString("base64url");

/** Stremio asks every addon at once; one slow or broken addon must not bring the rest down. */
export async function searchAll(addons: AddonRecord[], query: string, type: string | undefined, cursor?: string, scope?: SearchScope, interactive = false,
  options?: { signal?: AbortSignal; key?: string; outcome?: { failed: boolean; notFoundIsAbsent?: boolean } }): Promise<SearchResult> {
  const targets = searchableCatalogs(addons, type, scope);
  const offsets = decodeCursor(cursor);
  const nextOffsets: Record<string, number> = {};

  const settled = await Promise.allSettled(targets.map(async (target) => {
    const { addon, definition } = target;
    const key = catalogTargetKey(target);
    const from = offsets[key] ?? 0;
    if (from < 0) return { key, from, metas: [] as MetaItem[] };
    const metas = await fetchCatalogPage(target, query, from, { interactive, signal: options?.signal, key: options?.key });
    return { key, from, metas: metas.map((meta) => ({ ...meta, type: meta.type || definition.type, addonName: addon.manifest.name })) };
  }));

  const seen = new Map<string, MetaItem>();
  settled.forEach((result, index) => {
    const { addon, definition } = targets[index];
    const key = catalogTargetKey(targets[index]);
    if (result.status === "rejected") {
      const reason = result.reason;
      const code = reason instanceof OutboundError ? reason.code
        : reason instanceof GuardRejection ? "breaker-open"
        : typeof reason === "object" && reason !== null && invalidCatalogUrls.has(reason) ? "invalid-url"
        : "error";
      if (!options?.signal?.aborted) log("WARN", "Addon request failed", { operation: "search", addon: addon.manifest.name, catalog: definition.id, reason: code });
      // Some catalogues answer 404 when a search finds nothing; see `metadata`.
      if (options?.outcome && !(code === "http-404" && options.outcome.notFoundIsAbsent)) options.outcome.failed = true;
      nextOffsets[key] = -1;
      return;
    }
    const { from, metas } = result.value;
    nextOffsets[key] = metas.length ? from + metas.length : -1;
    for (const meta of metas) {
      const id = `${meta.type}:${meta.id}`;
      const existing = seen.get(id);
      if (existing) { const sources = (existing.sources as string[]) ?? []; if (!sources.includes(String(meta.addonName))) sources.push(String(meta.addonName)); existing.sources = sources; }
      else seen.set(id, { ...meta, sources: [String(meta.addonName)] });
    }
  });

  return {
    items: [...seen.values()],
    cursor: encodeCursor(nextOffsets),
    hasMore: Object.values(nextOffsets).some((offset) => offset >= 0),
    sources: targets.length,
  };
}

/** An empty string, an empty array and null all mean "this answer did not carry it". */
const carries = (value: unknown) =>
  value != null && value !== "" && !(Array.isArray(value) && value.length === 0);

/** Everything `base` does not carry, taken from `extra`. Naming the fields instead would
 *  quietly drop every other one an addon answers with -- the IMDb rating, the cast, the
 *  logo -- which is what happened while this listed eight of them by hand. */
export function fillMissingMeta(base: MetaItem, extra: MetaItem): MetaItem {
  const filled: MetaItem = { ...base };
  for (const [key, value] of Object.entries(extra)) if (!carries(filled[key]) && carries(value)) filled[key] = value;
  return filled;
}

export type MetaProvider = (type: string, id: string, signal?: AbortSignal) => Promise<MetaItem | null>;

export interface OfflineRelatedSource {
  /** `AddonRecord.key` of the addon whose meta answer carried the extension. */
  addon: string;
  /** The raw `stremioOffline` value, unchecked. */
  extension: unknown;
}
export const OFFLINE_RELATED_FIELD = "offlineRelated";

const throwIfCancelled = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new OutboundError("cancelled");
};

/** What a metadata lookup says beside the title itself. */
export interface MetaOutcome {
  failed: boolean;
  notFoundIsAbsent?: boolean;
  /** The shortest time an addon gave its answer (`cacheMaxAge`). One still reading a long
   *  series sends the episodes it has and a minute, and the rest follows. */
  maxAgeSeconds?: number;
}

/** One metadata answer, kept public for focused consumers such as trailers that must not
 * use the aggregate's provider order. */
export async function addonMetadata(
  addon: AddonRecord,
  type: string,
  id: string,
  interactive = false,
  signal?: AbortSignal,
  outcome?: MetaOutcome,
): Promise<MetaItem | null> {
  if (!addon.enabled || addon.role === "source" || !supports(addon, "meta", type, id)) return null;
  const response = await jsonFetch<{ meta?: unknown; cacheMaxAge?: unknown } | null>(resourceUrl(addon, "meta", type, id), addon, TIMEOUT_MS, interactive, signal);
  const maxAge = response?.cacheMaxAge;
  if (outcome && typeof maxAge === "number" && maxAge >= 0) outcome.maxAgeSeconds = Math.min(maxAge, outcome.maxAgeSeconds ?? Infinity);
  const answered = addonMeta(response?.meta);
  if (!answered) return null;
  // The internal field is the server's alone: an addon that sends it itself could credit its list
  // to another addon.
  let meta: MetaItem = answered;
  delete meta[OFFLINE_RELATED_FIELD];
  if (answered.stremioOffline !== undefined) {
    meta = {
      ...meta,
      [OFFLINE_RELATED_FIELD]: {
        addon: addon.key,
        extension: answered.stremioOffline,
      } satisfies OfflineRelatedSource,
    };
    delete meta.stremioOffline;
  }
  const language = addonMetadataLanguage(addon);
  return { ...meta, ...(language ? { nameLanguage: language } : {}) };
}

/** `requireArtwork` keeps the loop going past a description that carries no backdrop, so a
 *  later addon can supply one. Only the explicit detail request asks for it. */
export async function metadata(
  addons: AddonRecord[],
  type: string,
  id: string,
  preferredLanguage?: string,
  provider?: MetaProvider,
  interactive = false,
  requireArtwork = false,
  signal?: AbortSignal,
  /** Set when a provider or an addon failed rather than answered: a `null` then means
   *  "unknown", not "this title has no metadata", and must not be remembered as one. An addon's
   *  404 may be either; `notFoundIsAbsent` is for a caller that would ask about it for ever. */
  outcome?: MetaOutcome,
) {
  throwIfCancelled(signal);
  let best: MetaItem | null = null;
  if (provider) {
    try {
      best = await provider(type, id, signal);
      throwIfCancelled(signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (outcome) outcome.failed = true;
      best = null;
    }
  }
  const candidates = addons.filter((a) => a.enabled && a.role !== "source" && supports(a, "meta", type, id));
  const ordered = preferredLanguage
    ? [...candidates.filter((addon) => addonMetadataLanguage(addon) === preferredLanguage), ...candidates.filter((addon) => addonMetadataLanguage(addon) !== preferredLanguage)]
    : candidates;
  for (const addon of ordered) {
    throwIfCancelled(signal);
    try {
      const meta = await addonMetadata(addon, type, id, interactive, signal, outcome);
      throwIfCancelled(signal);
      if (!meta) continue;
      best = best ? fillMissingMeta(best, meta) : meta;
      if (best.description && (type !== "series" || (best.videos?.length ?? 0) > 0) && (!requireArtwork || Boolean(best.background))) return best;
    } catch (error) {
      if (signal?.aborted) throw error;
      const notFound = error instanceof AppError && error.vars?.status === 404;
      if (outcome && !(notFound && outcome.notFoundIsAbsent)) outcome.failed = true;
      /* try next metadata provider */
    }
  }
  throwIfCancelled(signal);
  return best;
}

export interface StreamCandidate {
  addon: AddonRecord;
  id: string;
}

/** The addons that can return streams for this title, and the id each one takes. The client then
 *  asks them one by one. */
export async function streamCandidates(
  addons: AddonRecord[],
  type: string,
  id: string,
  interactive = false,
  signal?: AbortSignal,
): Promise<StreamCandidate[]> {
  const offered = addons.filter((addon) => addon.enabled && addon.role !== "catalog" && supports(addon, "stream", type));
  const direct = new Set(offered.filter((addon) => supports(addon, "stream", type, id)).map((addon) => addon.key));
  if (offered.every((addon) => direct.has(addon.key))) {
    return offered.map((addon) => ({ addon, id }));
  }

  const imdb = await subtitleTarget(addons, type, id, interactive, signal);
  if (!imdb || signal?.aborted) return offered.filter((addon) => direct.has(addon.key)).map((addon) => ({ addon, id }));

  return offered.flatMap((addon) => {
    const target = direct.has(addon.key) ? id : supports(addon, "stream", type, imdb) ? imdb : undefined;
    return target === undefined ? [] : [{ addon, id: target }];
  });
}

export type StreamListing =
  | { addonKey: string; status: "success"; items: StreamItem[] }
  | { addonKey: string; status: "failure" };

function mapStreams(response: unknown, addon: AddonRecord): StreamItem[] {
  if (typeof response !== "object" || response === null || Array.isArray(response)) {
    throw new Error("The addon stream response was not an object.");
  }
  if (!Object.hasOwn(response, "streams")) return [];
  const streams = (response as { streams?: unknown }).streams;
  if (!Array.isArray(streams)) throw new Error("The addon streams field was not an array.");
  return streams.map((stream) => {
    if (typeof stream !== "object" || stream === null || Array.isArray(stream)) {
      throw new Error("The addon stream listing contained a non-object item.");
    }
    return onlineOnly({ ...stream, addonKey: addon.key, addonName: addon.manifest.name });
  });
}

export async function streamListings(
  addons: AddonRecord[],
  type: string,
  id: string,
  interactive = false,
  signal?: AbortSignal,
): Promise<StreamListing[]> {
  return streamListingCandidates(await streamCandidates(addons, type, id, interactive, signal), type, interactive, signal);
}

async function streamListingCandidates(
  candidates: StreamCandidate[],
  type: string,
  interactive: boolean,
  signal?: AbortSignal,
  limit?: { timeoutMs: number; until: AbortSignal },
): Promise<StreamListing[]> {
  const results = await Promise.allSettled(candidates.map(async (addon) => {
    const asked = jsonFetch<unknown>(resourceUrl(addon.addon, "stream", type, addon.id), addon.addon, limit?.timeoutMs ?? STREAM_TIMEOUT_MS, interactive, limit?.until ?? signal);
    if (!limit) return mapStreams(await asked, addon.addon);
    // The request stops by itself; a name server that does not answer has to be left behind.
    return mapStreams(await raceAbort(asked, limit.until), addon.addon);
  }));
  if (!signal?.aborted) {
    results.forEach((result, index) => {
      const candidate = candidates[index]!;
      if (result.status === "rejected") log("WARN", "Addon request failed", { operation: "streams", addon: candidate.addon.manifest.name, type, id: candidate.id, reason: reasonOf(result.reason) });
    });
  }
  return results.map((result, index) => result.status === "fulfilled"
    ? { addonKey: candidates[index]!.addon.key, status: "success", items: result.value }
    : { addonKey: candidates[index]!.addon.key, status: "failure" });
}

/** `withinMs` bounds the lookup, a wait in a host's queue included: an addon that did not
 *  make it is left out and the others are kept. Each addon's own deadline ends a tenth earlier:
 *  only that one counts its silence against its host, and it starts later than ours. */
export async function streams(
  addons: AddonRecord[],
  type: string,
  id: string,
  addonKey?: string,
  interactive = false,
  signal?: AbortSignal,
  withinMs?: number,
  onFailure?: () => void,
): Promise<StreamItem[]> {
  const endsAt = Date.now() + (withinMs ?? 0);
  const until = (ms: number) => withinMs === undefined
    ? signal
    : AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(ms)]);
  const asked = until((withinMs ?? 0) / 2);
  const named = streamCandidates(addons, type, id, interactive, asked);
  // Past its half of the time the lookup is asked again with an ended signal: it then answers
  // from what is known, without waiting for a name server.
  const candidates = (await (asked && withinMs !== undefined
    ? raceAbort(named, asked).catch((error: unknown) => {
      if (!asked.aborted) throw error;
      return streamCandidates(addons, type, id, interactive, asked);
    })
    : named)).filter((candidate) => !addonKey || candidate.addon.key === addonKey);
  const leftMs = Math.max(1, endsAt - Date.now());
  const cutOff = until(leftMs);
  const listings = await streamListingCandidates(candidates, type, interactive, signal, withinMs === undefined || !cutOff
    ? undefined
    : { timeoutMs: Math.min(STREAM_TIMEOUT_MS, Math.ceil(leftMs * 0.9)), until: cutOff });
  if (signal?.aborted) return [];
  if (listings.some((listing) => listing.status === "failure")) onFailure?.();
  return listings.flatMap((listing) => listing.status === "success" ? listing.items : []);
}

const IMDB_TARGET_TTL_MS = 6 * 60 * 60_000;
const IMDB_MISS_TTL_MS = 60_000;
const IMDB_TARGET_CACHE_LIMIT = 2_000;
const imdbTargets = new Map<string, { imdb: string | null; at: number }>();

/** Test seam only: forgets the IMDb ids read from metadata. */
export function resetImdbTargets() { imdbTargets.clear(); }

const cacheImdbTarget = (key: string, imdb: string | null): void => {
  if (!imdbTargets.has(key) && imdbTargets.size >= IMDB_TARGET_CACHE_LIMIT) {
    const oldest = imdbTargets.keys().next().value;
    if (oldest !== undefined) imdbTargets.delete(oldest);
  }
  imdbTargets.delete(key);
  imdbTargets.set(key, { imdb, at: Date.now() });
};

/** The IMDb id of what `id` names: the title itself, or one episode in the show's list. Nothing
 *  for an episode the list lacks or gives no numbering for. */
function numberedImdb(meta: MetaItem, id: string, imdb: string): string | null {
  const video = Array.isArray(meta.videos) ? meta.videos.find((entry) => entry?.id === id) : undefined;
  if (!video) return id.startsWith(`${meta.id}:`) ? null : imdb;
  const { season, episode = video.number } = video;
  return Number.isInteger(season) && Number.isInteger(episode) ? `${imdb}:${season}:${episode}` : null;
}

/** The IMDb id a title of an addon with its own ids stands for: carried in the id itself
 *  (`mpa:webshare-index:tt2709692`) or named by the addon's metadata as `imdb_id`. An episode the
 *  addon names in its own way (`<show>:p215`) gets its numbering from the show's list. */
async function imdbTitle(addons: AddonRecord[], type: string, id: string, interactive: boolean, signal?: AbortSignal): Promise<string | null> {
  const carried = imdbOf(id);
  if (carried) return carried;
  const key = `${type}:${id}`;
  const cached = imdbTargets.get(key);
  if (cached && Date.now() - cached.at < (cached.imdb === null ? IMDB_MISS_TTL_MS : IMDB_TARGET_TTL_MS)) {
    return cached.imdb;
  }
  let imdb: string | null = null;
  for (const addon of addons.filter((a) => a.enabled && a.role !== "source" && supports(a, "meta", type, id))) {
    if (signal?.aborted) return null;
    try {
      const meta = await addonMetadata(addon, type, id, interactive, signal);
      const named = [meta?.imdb_id, meta?.id].find((value): value is string => typeof value === "string" && /^tt\d+$/.test(value));
      if (!meta || !named) continue;
      imdb = type === "series" ? numberedImdb(meta, id, named) : named;
      if (imdb) break;
    } catch {
      if (signal?.aborted) return null;
      /* the next metadata addon may know it */
    }
  }
  if (signal?.aborted) return null;
  cacheImdbTarget(key, imdb);
  return imdb;
}

/** The IMDb id used by addon, copy and library lookups, with an episode's numbering kept. */
export async function subtitleTarget(addons: AddonRecord[], type: string, id: string, interactive: boolean, signal?: AbortSignal): Promise<string | null> {
  const episode = type === "series" ? /^(.+):(\d+):(\d+)$/.exec(id) : null;
  const title = episode ? episode[1]! : id;
  const imdb = await imdbTitle(addons, type, title, interactive, signal);
  return imdb ? (episode ? `${imdb}:${episode[2]}:${episode[3]}` : imdb) : null;
}

export async function subtitles(
  addons: AddonRecord[],
  type: string,
  id: string,
  interactive = false,
  signal?: AbortSignal,
): Promise<SubtitleItem[]> {
  const offered = addons.filter((a) => a.enabled && supports(a, "subtitles", type));
  let candidates = offered.filter((a) => supports(a, "subtitles", type, id));
  if (!candidates.length && offered.length) {
    const target = await subtitleTarget(addons, type, id, interactive, signal);
    if (signal?.aborted) return [];
    if (target) { id = target; candidates = offered.filter((a) => supports(a, "subtitles", type, id)); }
  }
  const results = await Promise.allSettled(candidates.map(async (addon) => {
    const response = await jsonFetch<{ subtitles?: SubtitleItem[] }>(resourceUrl(addon, "subtitles", type, id), addon, TIMEOUT_MS, interactive, signal);
    // The key as well as the name, the way a stream carries it: the name is for the person
    // choosing, the key is what a permission check and a revocation sweep match on.
    return (response.subtitles ?? []).map((subtitle) => ({ ...subtitle, addonKey: addon.key, addonName: addon.manifest.name }));
  }));
  if (signal?.aborted) return [];
  results.forEach((result, index) => {
    if (result.status === "rejected") log("WARN", "Addon request failed", { operation: "subtitles", addon: candidates[index].manifest.name, type, id, reason: reasonOf(result.reason) });
  });
  return results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
}

export function streamToken(stream: StreamItem): string {
  return createHash("sha256").update(JSON.stringify(stream)).digest("hex").slice(0, 32);
}

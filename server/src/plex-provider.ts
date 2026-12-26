import { log } from "./logger.js";
import { normalizeLanguage } from "./language.js";
import {
  MediaServerError,
  MEDIA_SERVER_LIMITS,
  validateMediaServerToken,
  type RemoteLibraryType,
} from "./media-server-types.js";
import {
  decodeCursor,
  encodeCursor,
  providerVideoCodec,
  validatedProviderId,
  type MediaServerProvider,
  type ProviderDirectoryOptions,
  type ProviderItem,
  type ProviderItemType,
  type ProviderLibrary,
  type ProviderLibraryScope,
  type ProviderPage,
  type ProviderPlacement,
  type ProviderTarget,
  type ProviderVersion,
  type RemoteAccountPolicy,
} from "./media-server-provider.js";
import { imdbNumber, internetPicture, PLEX_MATCH_GUID, type ChangeRights, type MatchQuery, type ProviderMatch } from "./remote-matching.js";
import { folderToLook, placeKey, spreadSample, type PlacedFile, type PlaceHint, type PlaceToLook } from "./remote-places.js";
import { deletionNotAllowed, deletionShared, deletionUnclear, placesMeet, type ProviderDeletion } from "./remote-deletion.js";
import type { MediaServerTransport } from "./media-server-security.js";
import {
  isPlexPartPath,
  isPlexSubtitlePath,
  type PlexOperationArgs,
  type PlexSectionSort,
} from "./plex-vocabulary.js";

const MINIMUM_VERSION = [1, 43, 3, 10861] as const;
const VERSION = /^(\d+)\.(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z]+)?$/;
const DIGITS = /^\d{1,20}$/;
const STREAM_PATH = /^\/library\/streams\/\d{1,20}$/;
const PAGE_MAX = 200;
/** A sample of a library: pages from all over it, because rows come sorted by name. */
const SAMPLE_PAGES = 4;
const INDEX_MAX = 20_000;
const INDEX_TTL_MS = 10 * 60_000;
/** How long an interrupted index scan may be resumed, counted from its first page. */
const INDEX_SCAN_MAX_MS = 60 * 60_000;
const METADATA_TTL_MS = 2_000;
const METADATA_CACHE_MAX = 32;
const ITEM_TYPES_MAX = 4_096;
const VERSIONS_MAX = 200;
const STREAMS_MAX = 64;
const SUBTITLE_INDEX_MAX = 1023;
const EPISODES_MAX = 5_000;
const PATH_MAX = 4_096;
/** Films or episodes read at most when a moved title is looked for. */
const FIND_MAX = 50_000;

export const OWNER_POLICY: RemoteAccountPolicy = Object.freeze({
  disabled: false,
  mediaPlayback: true,
  contentDownloading: true,
  allFolders: true,
  folderIds: [],
  hasAdditionalRestrictions: false,
});

const invalid = (message: string): MediaServerError => new MediaServerError("invalid-input", message);
const invalidResponse = (message: string): MediaServerError => new MediaServerError("invalid-response", message);
const notFoundVersion = (): MediaServerError => new MediaServerError("not-found", "The Plex version is unavailable.");
const notInLibrary = (): MediaServerError => new MediaServerError("not-found", "That item is not in this library.");

const asObject = (value: unknown, context: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidResponse(`${context} is malformed.`);
  return value as Record<string, unknown>;
};

const requiredString = (value: unknown, max: number, field: string): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > max) {
    throw invalidResponse(`The Plex ${field} is missing or too long.`);
  }
  return value;
};

const optionalString = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;

const optionalSafeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const requiredDigits = (value: unknown, field: string): string => {
  if (typeof value !== "string" || !DIGITS.test(value)) throw invalidResponse(`The Plex ${field} is malformed.`);
  return value;
};

const optionalDigits = (value: unknown): string | undefined =>
  typeof value === "string" && DIGITS.test(value) ? value : undefined;

const partId = (value: unknown): string | undefined => {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  return optionalDigits(value);
};

const sectionNumber = (value: unknown): string | undefined => {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value === "string" && /^\d{1,20}$/.test(value)) return value;
  return undefined;
};

const parseVersion = (version: string): number[] => {
  const match = VERSION.exec(version);
  if (!match) throw invalidResponse("The Plex Media Server version is malformed.");
  return match.slice(1, 5).map(Number);
};

const supportedVersion = (version: string): boolean => {
  const parsed = parseVersion(version);
  for (let index = 0; index < MINIMUM_VERSION.length; index += 1) {
    if (parsed[index]! > MINIMUM_VERSION[index]) return true;
    if (parsed[index]! < MINIMUM_VERSION[index]) return false;
  }
  return true;
};

const authenticationFailure = (error: unknown): MediaServerError | undefined =>
  error instanceof MediaServerError && (error.code === "authentication-required" || error.code === "forbidden")
    ? new MediaServerError("authentication-required", "The Plex Media Server refused the credentials.", error.status)
    : undefined;

const sectionType = (value: unknown): RemoteLibraryType | undefined =>
  value === "movie" ? "movie" : value === "show" ? "series" : undefined;

const itemType = (value: unknown): ProviderItemType | undefined => {
  if (value === "movie") return "movie";
  if (value === "show") return "series";
  if (value === "season") return "season";
  if (value === "episode") return "episode";
  return undefined;
};

const artworkStamp = (value: unknown, ratingKey: string, role: "thumb" | "art"): string | undefined => {
  if (typeof value !== "string") return undefined;
  const match = new RegExp(`^/library/metadata/${ratingKey}/${role}/(\\d{1,20})$`).exec(value);
  return match?.[1];
};

const dateFromSeconds = (value: unknown): string | undefined => {
  const seconds = typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : typeof value === "string" && /^\d{1,12}$/.test(value) ? Number(value) : undefined;
  if (seconds === undefined) return undefined;
  const date = new Date(seconds * 1000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
};

const dateFromString = (value: unknown): string | undefined => {
  const raw = optionalString(value, 64);
  if (raw === undefined) return undefined;
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
};

interface IndexEntry {
  ids: Map<string, string[]>;
  at: number;
}

/** The pages an interrupted scan had read; `at` is when it read the last of them. */
interface PartialIndex extends IndexEntry {
  startedAt: number;
  next: number;
  read: number;
  total: number;
}

interface SectionPage extends ProviderPage {
  rawCount: number;
}

export function createPlexProvider(plex: MediaServerTransport<PlexOperationArgs>): MediaServerProvider {
  const sectionTypes = new Map<string, RemoteLibraryType>();
  const itemTypes = new Map<string, ProviderItemType>();
  const metadataCache = new Map<string, { body: unknown; at: number }>();
  const indexes = new Map<string, IndexEntry>();
  const indexBuilds = new Map<string, { promise: Promise<IndexEntry | undefined>; controller: AbortController; waiters: number }>();
  const partialIndexes = new Map<string, PartialIndex>();
  const indexWarnings = new Set<string>();

  const requestRoot = plex.requestJson as (
    operation: keyof PlexOperationArgs,
    args: unknown,
    token?: string,
    signal?: AbortSignal,
  ) => Promise<unknown>;
  const requestWithHeaders = plex.requestJsonWithHeaders as ((
    operation: keyof PlexOperationArgs,
    args: unknown,
    token?: string,
    signal?: AbortSignal,
  ) => Promise<{ body: unknown; headers: Headers }>) | undefined;

  async function requestJson(
    operation: keyof PlexOperationArgs,
    args: unknown,
    token?: string,
    signal?: AbortSignal,
  ): Promise<{ body: unknown; headers: Headers }> {
    if (requestWithHeaders) return requestWithHeaders.call(plex, operation, args, token, signal);
    return { body: await requestRoot.call(plex, operation, args, token, signal), headers: new Headers() };
  }

  async function verifyIdentity(signal?: AbortSignal): Promise<{ serverId: string; version: string }> {
    const response = asObject(await plex.requestJson("identity", {}, undefined, signal), "The Plex identity");
    const container = asObject(response.MediaContainer, "The Plex identity container");
    const serverId = requiredString(container.machineIdentifier, MEDIA_SERVER_LIMITS.upstreamId, "machine identifier");
    const version = requiredString(container.version, 128, "version");
    if (!supportedVersion(version)) {
      throw new MediaServerError("unsupported-policy", "The Plex Media Server is too old.");
    }
    return { serverId, version };
  }

  async function ownershipProof(token: string, signal?: AbortSignal): Promise<void> {
    const bearer = validateMediaServerToken(token);
    try {
      await plex.requestJson("ownerProbe", {}, bearer, signal);
    } catch (error) {
      const authentication = authenticationFailure(error);
      if (authentication) throw authentication;
      throw error;
    }
    try {
      await plex.requestJson("ownerProbe", {}, undefined, signal);
    } catch (error) {
      if (error instanceof MediaServerError && (error.code === "authentication-required" || error.code === "forbidden")) return;
      // Only an answer means open access; a body that does not parse still came with a 2xx.
      // Every other failure (unavailable, timeout, rate limit) is not a verdict and goes up unchanged.
      if (!(error instanceof MediaServerError) || error.code !== "invalid-response") throw error;
      throw new MediaServerError("unsupported-policy", "The Plex server lets this address in without sign-in.");
    }
    throw new MediaServerError("unsupported-policy", "The Plex server lets this address in without sign-in.");
  }

  async function adoptToken(
    token: string,
    expected: { serverId: string; accountId: string },
    signal?: AbortSignal,
  ): Promise<{ serverId: string; accountId: string; token: string }> {
    const identity = await verifyIdentity(signal);
    if (identity.serverId !== expected.serverId) {
      throw new MediaServerError("identity-changed", "The media-server identity is not the configured one.");
    }
    const bearer = validateMediaServerToken(token);
    await ownershipProof(bearer, signal);
    return { serverId: identity.serverId, accountId: expected.accountId, token: bearer };
  }

  async function currentAccount(token: string, accountId: string, signal?: AbortSignal): Promise<{ accountId: string; policy: RemoteAccountPolicy }> {
    await ownershipProof(token, signal);
    return { accountId, policy: OWNER_POLICY };
  }

  async function listLibraries(token: string, _accountId: string, signal?: AbortSignal): Promise<ProviderLibrary[]> {
    const response = asObject(await plex.requestJson("sections", {}, token, signal), "The Plex library response");
    const container = asObject(response.MediaContainer, "The Plex library container");
    if (!Array.isArray(container.Directory)) throw invalidResponse("The Plex library response has no directory array.");
    if (container.Directory.length > MEDIA_SERVER_LIMITS.libraries) throw invalidResponse("The Plex library response has too many entries.");
    const libraries: ProviderLibrary[] = [];
    let missingUuid = 0;
    for (const raw of container.Directory) {
      const directory = asObject(raw, "The Plex library entry");
      const type = sectionType(directory.type);
      if (!type) continue;
      const id = requiredDigits(directory.key, "library id");
      if (typeof directory.uuid !== "string" || directory.uuid.length === 0 || directory.uuid.length > MEDIA_SERVER_LIMITS.upstreamId) {
        missingUuid += 1;
        continue;
      }
      sectionTypes.set(id, type);
      libraries.push({
        id,
        name: requiredString(directory.title, MEDIA_SERVER_LIMITS.name, "library name"),
        type,
        uuid: directory.uuid,
      });
    }
    if (missingUuid > 0) log("WARN", "Plex libraries without a section UUID were skipped", { count: missingUuid });
    return libraries;
  }

  function libraryScope(library: ProviderLibraryScope): ProviderLibraryScope {
    if (typeof library !== "object" || library === null || Array.isArray(library) || !DIGITS.test(library.remoteId)
      || (library.uuid !== undefined && (typeof library.uuid !== "string" || library.uuid.length === 0 || library.uuid.length > MEDIA_SERVER_LIMITS.upstreamId))) {
      throw invalid("The Plex library scope is malformed.");
    }
    return library;
  }

  function rememberItemType(item: ProviderItem): void {
    if (itemTypes.size >= ITEM_TYPES_MAX && !itemTypes.has(item.id)) itemTypes.delete(itemTypes.keys().next().value as string);
    itemTypes.set(item.id, item.type);
  }

  function mapItem(raw: unknown): ProviderItem | undefined {
    const row = asObject(raw, "The Plex metadata row");
    const type = itemType(row.type);
    const id = optionalDigits(row.ratingKey);
    const name = optionalString(row.title, MEDIA_SERVER_LIMITS.name);
    if (!type || id === undefined || name === undefined) return undefined;

    const result: ProviderItem = { id, name, type, providerIds: {} };
    const duration = optionalSafeInt(row.duration);
    if (duration !== undefined && duration <= Math.floor(Number.MAX_SAFE_INTEGER / 10_000)) {
      result.durationTicks = duration * 10_000;
    }
    if (type === "episode") {
      const seriesId = optionalDigits(row.grandparentRatingKey);
      const seriesName = optionalString(row.grandparentTitle, MEDIA_SERVER_LIMITS.name);
      const parentId = optionalDigits(row.parentRatingKey);
      const season = optionalSafeInt(row.parentIndex);
      const episode = optionalSafeInt(row.index);
      if (seriesId !== undefined) result.seriesId = seriesId;
      if (seriesName !== undefined) result.seriesName = seriesName;
      if (parentId !== undefined) { result.parentId = parentId; result.seasonId = parentId; }
      if (season !== undefined) result.season = season;
      if (episode !== undefined) result.episode = episode;
    } else if (type === "season") {
      const parentId = optionalDigits(row.parentRatingKey);
      const seriesName = optionalString(row.parentTitle, MEDIA_SERVER_LIMITS.name);
      const season = optionalSafeInt(row.index);
      if (seriesName !== undefined) result.seriesName = seriesName;
      if (parentId !== undefined) result.parentId = parentId;
      if (season !== undefined) result.season = season;
    }

    const year = optionalSafeInt(row.year);
    if (year !== undefined && year >= 1800 && year <= 3000) result.year = year;
    const overview = optionalString(row.summary, 4096);
    if (overview !== undefined) result.overview = overview;
    if (Array.isArray(row.Genre)) {
      const genres = row.Genre.slice(0, 20).flatMap((entry) => {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) return [];
        const tag = optionalString((entry as Record<string, unknown>).tag, 128);
        return tag === undefined ? [] : [tag];
      });
      if (genres.length) result.genres = [...new Set(genres)];
    }
    const addedAt = dateFromSeconds(row.addedAt);
    if (addedAt !== undefined) result.addedAt = addedAt;
    const premiereDate = dateFromString(row.originallyAvailableAt);
    if (premiereDate !== undefined) result.premiereDate = premiereDate;
    const childCount = optionalSafeInt(row.childCount) ?? optionalSafeInt(row.leafCount);
    if (childCount !== undefined) result.childCount = childCount;
    const originalTitle = optionalString(row.originalTitle, MEDIA_SERVER_LIMITS.name);
    if (originalTitle !== undefined) result.originalTitle = originalTitle;

    if (Array.isArray(row.Guid)) {
      for (const entry of row.Guid) {
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
        const guid = (entry as Record<string, unknown>).id;
        if (typeof guid !== "string") continue;
        const match = /^(imdb|tmdb|tvdb):\/\/(.+)$/.exec(guid);
        if (!match) continue;
        const provider = match[1] as "imdb" | "tmdb" | "tvdb";
        const value = validatedProviderId(provider, match[2]);
        if (value !== undefined && result.providerIds[provider] === undefined) result.providerIds[provider] = value;
      }
    }
    if (typeof row.guid === "string" && row.guid.length <= 512
      && (row.guid.startsWith("plex://") || row.guid.startsWith("tv.plex.agents.none://"))) {
      result.plexGuid = row.guid;
    }

    const thumb = artworkStamp(row.thumb, id, "thumb");
    result.hasPrimaryImage = thumb !== undefined;
    if (thumb !== undefined) result.primaryImageTag = thumb;
    const art = artworkStamp(row.art, id, "art");
    result.hasBackdropImage = art !== undefined;
    if (art !== undefined) result.backdropImageTag = art;
    if (type === "episode" && thumb !== undefined) {
      result.hasThumbImage = true;
      result.thumbImageTag = thumb;
    }

    rememberItemType(result);
    return result;
  }

  function containerFrom(body: unknown, context: string): Record<string, unknown> {
    return asObject(asObject(body, context).MediaContainer, `${context} container`);
  }

  function assertContainerSection(container: Record<string, unknown>, library: ProviderLibraryScope): void {
    if (sectionNumber(container.librarySectionID) !== library.remoteId
      || (library.uuid !== undefined && container.librarySectionUUID !== library.uuid)) {
      throw notInLibrary();
    }
  }

  function metadataResponse(token: string, ratingKey: string, signal?: AbortSignal): Promise<{ body: unknown; headers: Headers }> {
    const cached = metadataCache.get(ratingKey);
    if (cached && Date.now() - cached.at <= METADATA_TTL_MS) {
      return Promise.resolve({ body: structuredClone(cached.body), headers: new Headers() });
    }
    return requestJson("metadata", { ratingKey }, token, signal).then((response) => {
      metadataCache.set(ratingKey, { body: structuredClone(response.body), at: Date.now() });
      while (metadataCache.size > METADATA_CACHE_MAX) metadataCache.delete(metadataCache.keys().next().value as string);
      return response;
    });
  }

  function metadataRow(body: unknown, ratingKey: string): Record<string, unknown> {
    const container = containerFrom(body, "The Plex metadata response");
    if (!Array.isArray(container.Metadata)) throw invalidResponse("The Plex metadata response has no row array.");
    const rows = container.Metadata.map((raw) => asObject(raw, "The Plex metadata row"));
    const row = rows.find((candidate) => candidate.ratingKey === ratingKey);
    if (!row) throw new MediaServerError("not-found", "The Plex item does not exist.");
    return row;
  }

  function totalFrom(container: Record<string, unknown>, headers: Headers): number {
    const raw = container.totalSize ?? headers.get("x-plex-container-total-size");
    const total = typeof raw === "number" ? raw
      : typeof raw === "string" && /^\d{1,10}$/.test(raw) ? Number(raw) : NaN;
    if (!Number.isSafeInteger(total) || total < 0 || total > 1_000_000_000) {
      throw invalidResponse("The Plex page has no supported total.");
    }
    return total;
  }

  async function sectionPage(
    token: string,
    accountId: string,
    target: ProviderTarget,
    library: ProviderLibraryScope,
    operation: "sectionAll" | "children" | "allLeaves",
    args: Record<string, unknown>,
    start: number,
    size: number,
    search: string,
    signal?: AbortSignal,
    parent?: { field: "parentRatingKey" | "grandparentRatingKey"; id: string },
    filter?: (item: ProviderItem) => boolean,
  ): Promise<SectionPage> {
    const response = await requestJson(operation, args, token, signal);
    const container = containerFrom(response.body, `The Plex ${operation} response`);
    assertContainerSection(container, library);
    // An empty page (no search hits, an empty library) carries no Metadata key at all.
    const rows: unknown[] | undefined = container.Metadata === undefined && container.size === 0 ? [] : container.Metadata as unknown[] | undefined;
    if (!Array.isArray(rows)) throw invalidResponse("The Plex page has no row array.");
    if (rows.length > size) throw invalidResponse("The Plex page returned more rows than requested.");
    let sectionMismatch = 0;
    let parentMismatch = 0;
    const items: ProviderItem[] = [];
    for (const raw of rows) {
      const row = asObject(raw, "The Plex page row");
      const rowSection = row.librarySectionID;
      if (rowSection !== undefined && sectionNumber(rowSection) !== library.remoteId) {
        sectionMismatch += 1;
        continue;
      }
      if (parent !== undefined && row[parent.field] !== parent.id) {
        parentMismatch += 1;
        continue;
      }
      const item = mapItem(row);
      if (item !== undefined && (filter === undefined || filter(item))) items.push(item);
    }
    if (sectionMismatch > 0 || parentMismatch > 0) {
      log("WARN", "Plex rows outside the requested section were dropped", {
        sectionMismatch,
        parentMismatch,
      });
    }
    const rawCount = rows.length;
    const total = totalFrom(container, response.headers);
    if (rawCount === 0 && start < total) throw invalidResponse("The Plex page is inconsistent with its total.");
    // An empty page from at or past the end is a real answer (the other type of a merged search);
    // rows reaching past the total are not.
    if (rawCount > 0 && start + rawCount > total) throw invalidResponse("The Plex page is inconsistent with its total.");
    const page: SectionPage = { items, total, rawCount };
    if (rawCount > 0 && start + rawCount < total) {
      page.cursor = encodeCursor({ offset: start + rawCount, accountId, target, search });
    }
    return page;
  }

  function sectionTypesForDirectory(library: ProviderLibraryScope, type: ProviderItemType | undefined): number[] {
    if (type === "movie") return [1];
    if (type === "series" || type === "season") return [2];
    if (type === "episode") return [4];
    const known = sectionTypes.get(library.remoteId);
    return known === "movie" ? [1] : known === "series" ? [2] : [1, 2];
  }

  /** Same contract as the Jellyfin provider: the requested field, ascending unless `desc` is asked for. */
  function sortValue(options: ProviderDirectoryOptions): PlexSectionSort {
    const sort = options.sort ?? "name";
    const suffix = options.order === "desc" ? ":desc" : "";
    if (sort === "name") return `titleSort${suffix}`;
    if (sort === "added") return `addedAt${suffix}`;
    throw invalid("The Plex sort is not supported.");
  }

  /** Merges two section listings by the key Plex sorted each of them with. */
  function compareBy(sort: PlexSectionSort): (left: ProviderItem, right: ProviderItem) => number {
    const direction = sort.endsWith(":desc") ? -1 : 1;
    if (sort.startsWith("addedAt")) {
      return (left, right) => direction * (left.addedAt ?? "").localeCompare(right.addedAt ?? "");
    }
    return (left, right) => direction * left.name.localeCompare(right.name);
  }

  function pageOffset(options: { cursor?: string }, accountId: string, target: ProviderTarget, search: string): number {
    if (options.cursor === undefined) return 0;
    const decoded = decodeCursor(options.cursor);
    if (decoded.accountId !== accountId || decoded.target.kind !== target.kind || decoded.target.id !== target.id || decoded.search !== search) {
      throw invalid("The Plex paging cursor does not belong to this query.");
    }
    return decoded.offset;
  }

  async function pageDirectory(
    token: string,
    accountId: string,
    target: ProviderTarget,
    rawLibrary: ProviderLibraryScope,
    options: ProviderDirectoryOptions,
    signal?: AbortSignal,
  ): Promise<ProviderPage> {
    const library = libraryScope(rawLibrary);
    if (typeof target !== "object" || target === null || Array.isArray(target)
      || (target.kind !== "library" && target.kind !== "item") || !DIGITS.test(target.id)) {
      throw invalid("The Plex parent target is malformed.");
    }
    if (typeof options !== "object" || options === null || Array.isArray(options)) throw invalid("The Plex browse options are malformed.");
    if (options.mode !== "titles") throw invalid("The Plex browse mode is not supported.");
    const limit = options.limit ?? 60;
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) throw invalid("The Plex page limit is out of range.");
    const searchOption = options.search;
    if (searchOption !== undefined && (typeof searchOption !== "string" || searchOption.length > 256
      || /[\u0000-\u001f\u007f]/.test(searchOption))) throw invalid("The Plex search term is not allowed.");
    const search = searchOption ?? "";
    if (options.order !== undefined && options.order !== "asc" && options.order !== "desc") throw invalid("The Plex sort order is not supported.");
    if (options.type !== undefined && !["movie", "series", "season", "episode"].includes(options.type)) {
      throw invalid("The Plex item type is not supported.");
    }
    if (options.searchTypes !== undefined
      && options.searchTypes !== "movie" && options.searchTypes !== "series" && options.searchTypes !== "all") {
      throw invalid("The Plex search type set is not supported.");
    }
    if (options.season !== undefined
      && (typeof options.season !== "number" || !Number.isSafeInteger(options.season) || options.season < 0)) {
      throw invalid("The Plex season is out of range.");
    }
    if (options.searchTypes !== undefined && options.type !== undefined) throw invalid("A Plex search cannot also name one item type.");
    const sort = options.searchTypes === undefined ? sortValue(options) : "titleSort";
    const start = pageOffset(options, accountId, target, search);
    const page: ProviderPage = { items: [], total: 0 };

    if (target.kind === "item") {
      const parentType = itemTypes.get(target.id);
      if (options.type === "episode" && parentType === "series" && options.season !== undefined) {
        return seasonEpisodes(token, accountId, target, library, options.season, start, limit, search, signal);
      }
      const useLeaves = options.type === "episode" && parentType === "series";
      const operation = useLeaves ? "allLeaves" : "children";
      const args = {
        ratingKey: target.id,
        start,
        size: limit,
      };
      const result = await sectionPage(
        token, accountId, target, library, operation, args, start, limit, search, signal,
        { field: useLeaves ? "grandparentRatingKey" : "parentRatingKey", id: target.id },
        (item) => (options.type === undefined || item.type === options.type)
          && (options.season === undefined || item.season === options.season),
      );
      return result;
    }

    const types = options.searchTypes === "movie" ? [1]
      : options.searchTypes === "series" ? [2]
      // A Plex section holds one type, so "all" asks only for that one when it is known.
      : options.searchTypes === "all" ? sectionTypesForDirectory(library, undefined)
      : sectionTypesForDirectory(library, options.type);
    let total = 0;
    let rawCount = 0;
    for (const type of types) {
      const result = await sectionPage(
        token,
        accountId,
        target,
        library,
        "sectionAll",
        {
          key: library.remoteId,
          type,
          sort,
          start,
          size: limit,
          ...(search.length === 0 ? {} : { title: search }),
        },
        start,
        limit,
        search,
        signal,
        undefined,
        (item) => options.type === undefined || item.type === options.type,
      );
      page.items.push(...result.items);
      total += result.total;
      rawCount += result.rawCount;
    }
    // One section listing is already in Plex's order; only two merged listings need ordering again.
    if (types.length > 1) page.items.sort(compareBy(sort));
    page.items = page.items.slice(0, limit);
    page.total = total;
    if (rawCount > 0 && start + limit < total) {
      page.cursor = encodeCursor({ offset: start + limit, accountId, target, search });
    }
    return page;
  }

  /** One season's episodes of a show, paged within the season. The show's whole episode list
   *  filtered afterwards would page past a season that starts beyond its first page. */
  async function seasonEpisodes(
    token: string,
    accountId: string,
    target: ProviderTarget,
    library: ProviderLibraryScope,
    seasonNumber: number,
    start: number,
    limit: number,
    search: string,
    signal?: AbortSignal,
  ): Promise<ProviderPage> {
    let season: ProviderItem | undefined;
    for (let offset = 0; season === undefined;) {
      const seasons = await sectionPage(
        token, accountId, target, library, "children",
        { ratingKey: target.id, start: offset, size: PAGE_MAX }, offset, PAGE_MAX, "", signal,
        { field: "parentRatingKey", id: target.id },
        (item) => item.type === "season",
      );
      season = seasons.items.find((item) => item.season === seasonNumber);
      if (seasons.rawCount === 0 || offset + seasons.rawCount >= seasons.total) break;
      // A server may answer with fewer rows than asked; the next page starts after what came.
      offset += seasons.rawCount;
    }
    if (season === undefined) return { items: [], total: 0 };
    const result = await sectionPage(
      token, accountId, target, library, "children",
      { ratingKey: season.id, start, size: limit }, start, limit, search, signal,
      { field: "grandparentRatingKey", id: target.id },
      (item) => item.type === "episode" && item.season === seasonNumber,
    );
    return { items: result.items, total: result.total, ...(result.cursor === undefined ? {} : { cursor: result.cursor }) };
  }

  async function pageItems(
    token: string,
    accountId: string,
    target: ProviderTarget,
    rawLibrary: ProviderLibraryScope,
    options: { cursor?: string; offset?: number; limit?: number; search?: string; includeItemTypes?: "Movie,Episode,MusicVideo" } = {},
    signal?: AbortSignal,
  ): Promise<ProviderPage> {
    const library = libraryScope(rawLibrary);
    if (typeof target !== "object" || target === null || Array.isArray(target)
      || (target.kind !== "library" && target.kind !== "item") || !DIGITS.test(target.id)) {
      throw invalid("The Plex parent target is malformed.");
    }
    if (typeof options !== "object" || options === null || Array.isArray(options)) throw invalid("The Plex page options are malformed.");
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MAX) throw invalid("The Plex page limit is out of range.");
    const searchOption = options.search;
    if (searchOption !== undefined && (typeof searchOption !== "string" || searchOption.length > 256
      || /[\u0000-\u001f\u007f]/.test(searchOption))) throw invalid("The Plex search term is not allowed.");
    const search = searchOption ?? "";
    if (options.includeItemTypes !== undefined && options.includeItemTypes !== "Movie,Episode,MusicVideo") {
      throw invalid("The Plex item types are not allowed.");
    }
    let start = 0;
    if (options.offset !== undefined) {
      if (options.cursor !== undefined || !Number.isSafeInteger(options.offset) || options.offset < 0 || options.offset > 1_000_000_000) {
        throw invalid("The Plex page offset is out of range.");
      }
      start = options.offset;
    }
    if (options.cursor !== undefined) {
      const decoded = decodeCursor(options.cursor);
      if (decoded.accountId !== accountId || decoded.target.kind !== target.kind || decoded.target.id !== target.id || decoded.search !== search) {
        throw invalid("The Plex paging cursor does not belong to this query.");
      }
      start = decoded.offset;
    }
    if (target.kind === "item") {
      // A show or season names its own episodes: the section-wide listing would mix in every
      // other show of the library.
      const parentType = itemTypes.get(target.id) ?? (await detail(token, accountId, target.id, signal)).type;
      if (parentType !== "series" && parentType !== "season") return { items: [], total: 0 };
      const leaves = parentType === "series";
      const result = await sectionPage(
        token, accountId, target, library, leaves ? "allLeaves" : "children",
        { ratingKey: target.id, start, size: limit }, start, limit, search, signal,
        { field: leaves ? "grandparentRatingKey" : "parentRatingKey", id: target.id },
        (item) => item.type === "episode",
      );
      return { items: result.items, total: result.total, ...(result.cursor === undefined ? {} : { cursor: result.cursor }) };
    }
    const known = sectionTypes.get(library.remoteId);
    const types = known === "movie" ? [1] : known === "series" ? [4] : [1, 4];
    const items: ProviderItem[] = [];
    let total = 0;
    let rawCount = 0;
    for (const type of types) {
      const result = await sectionPage(
        token,
        accountId,
        target,
        library,
        "sectionAll",
        {
          key: library.remoteId,
          type,
          sort: "addedAt:desc",
          start,
          size: limit,
          ...(search.length === 0 ? {} : { title: search }),
        },
        start,
        limit,
        search,
        signal,
      );
      items.push(...result.items);
      total += result.total;
      rawCount += result.rawCount;
    }
    const shows = new Map<string, boolean>();
    const playable: ProviderItem[] = [];
    for (const item of items) {
      if (item.type !== "movie" && item.type !== "episode") continue;
      if (item.type === "episode") {
        const showId = item.seriesId;
        if (showId === undefined) continue;
        let member = shows.get(showId);
        if (member === undefined) {
          member = await inLibrary(token, accountId, showId, library, signal);
          shows.set(showId, member);
        }
        if (!member) continue;
      }
      playable.push(item);
      if (playable.length >= limit) break;
    }
    const page: ProviderPage = { items: playable, total };
    if (rawCount > 0 && start + limit < total) {
      page.cursor = encodeCursor({ offset: start + limit, accountId, target, search });
    }
    return page;
  }

  async function detail(token: string, _accountId: string, itemId: string, signal?: AbortSignal): Promise<ProviderItem> {
    const key = requiredDigits(itemId, "item id");
    const row = metadataRow((await metadataResponse(token, key, signal)).body, key);
    const item = mapItem(row);
    if (!item) throw new MediaServerError("not-found", "The Plex item does not exist.");
    return item;
  }

  async function inLibrary(
    token: string,
    _accountId: string,
    itemId: string,
    rawLibrary: ProviderLibraryScope,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const key = requiredDigits(itemId, "item id");
    const library = libraryScope(rawLibrary);
    const body = (await metadataResponse(token, key, signal)).body;
    const container = containerFrom(body, "The Plex metadata response");
    if (library.uuid !== undefined && container.librarySectionUUID !== library.uuid) return false;
    const row = metadataRow(body, key);
    return sectionNumber(row.librarySectionID) === library.remoteId;
  }

  function partDocuments(body: unknown, itemId: string): Array<{ media: Record<string, unknown>; part: Record<string, unknown> }> {
    const container = containerFrom(body, "The Plex metadata response");
    const row = metadataRow(body, itemId);
    if (!Array.isArray(row.Media) || row.Media.length > VERSIONS_MAX) throw invalidResponse("The Plex media array is malformed.");
    return row.Media.flatMap((raw) => {
      const media = asObject(raw, "The Plex media entry");
      if (!Array.isArray(media.Part) || media.Part.length !== 1) return [];
      return [{ media, part: asObject(media.Part[0], "The Plex media part") }];
    });
  }

  function externalSubtitles(part: Record<string, unknown>): Array<{ index: number; language?: string; title?: string }> {
    if (!Array.isArray(part.Stream)) return [];
    const subtitles: Array<{ index: number; language?: string; title?: string }> = [];
    for (const raw of part.Stream) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
      const stream = raw as Record<string, unknown>;
      if (stream.streamType !== 3 || typeof stream.codec !== "string" || stream.codec.toLowerCase() !== "srt"
        || typeof stream.key !== "string" || !STREAM_PATH.test(stream.key)) continue;
      if (subtitles.length >= STREAMS_MAX) throw invalidResponse("The Plex version offers too many subtitles.");
      const subtitle: { index: number; language?: string; title?: string } = { index: subtitles.length };
      const language = normalizeLanguage(typeof stream.languageCode === "string" ? stream.languageCode : undefined);
      if (language !== undefined) subtitle.language = language;
      const title = optionalString(stream.title, MEDIA_SERVER_LIMITS.name) ?? optionalString(stream.displayTitle, MEDIA_SERVER_LIMITS.name);
      if (title !== undefined) subtitle.title = title;
      subtitles.push(subtitle);
    }
    return subtitles;
  }

  function streams(part: Record<string, unknown>): Pick<ProviderVersion, "audioLanguages" | "embeddedSubtitleLanguages"> {
    if (!Array.isArray(part.Stream)) return {};
    const audioLanguages: Array<string | undefined> = [];
    const embeddedSubtitleLanguages: Array<string | undefined> = [];
    for (const raw of part.Stream) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue;
      const stream = raw as Record<string, unknown>;
      if (stream.streamType === 2) {
        if (audioLanguages.length >= STREAMS_MAX) throw invalidResponse("The Plex version offers too many audio streams.");
        audioLanguages.push(normalizeLanguage(typeof stream.languageCode === "string" ? stream.languageCode : undefined));
      } else if (stream.streamType === 3 && stream.key === undefined) {
        if (embeddedSubtitleLanguages.length >= STREAMS_MAX) throw invalidResponse("The Plex version offers too many embedded subtitles.");
        embeddedSubtitleLanguages.push(normalizeLanguage(typeof stream.languageCode === "string" ? stream.languageCode : undefined));
      }
    }
    return {
      ...(audioLanguages.length ? { audioLanguages } : {}),
      ...(embeddedSubtitleLanguages.length ? { embeddedSubtitleLanguages } : {}),
    };
  }

  async function versions(token: string, _accountId: string, itemId: string, signal?: AbortSignal): Promise<ProviderVersion[]> {
    const key = requiredDigits(itemId, "item id");
    const body = (await metadataResponse(token, key, signal)).body;
    const versions: ProviderVersion[] = [];
    for (const { media, part } of partDocuments(body, key)) {
      const id = partId(part.id);
      if (id === undefined) continue;
      const version: ProviderVersion = { id };
      const container = optionalString(media.container, 64);
      if (container !== undefined) version.container = container;
      const fileSize = optionalSafeInt(part.size);
      if (fileSize !== undefined) version.size = fileSize;
      const duration = optionalSafeInt(part.duration) ?? optionalSafeInt(media.duration);
      if (duration !== undefined && duration <= Math.floor(Number.MAX_SAFE_INTEGER / 10_000)) version.durationTicks = duration * 10_000;
      const bitrate = optionalSafeInt(media.bitrate);
      if (bitrate !== undefined && bitrate > 0 && bitrate <= Math.floor(Number.MAX_SAFE_INTEGER / 1000)) version.bitrate = bitrate * 1000;
      const width = optionalSafeInt(media.width);
      const height = optionalSafeInt(media.height);
      if (width !== undefined && width > 0) version.videoWidth = width;
      if (height !== undefined && height > 0) version.videoHeight = height;
      const codec = providerVideoCodec(media.videoCodec);
      if (codec !== undefined) version.videoCodec = codec;
      Object.assign(version, streams(part));
      const subtitles = externalSubtitles(part);
      if (subtitles.length) version.externalSubtitles = subtitles;
      versions.push(version);
    }
    return versions;
  }

  function findPart(body: unknown, itemId: string, mediaSourceId: string): Record<string, unknown> {
    if (!DIGITS.test(mediaSourceId)) throw notFoundVersion();
    const part = partDocuments(body, itemId)
      .map((entry) => entry.part)
      .find((candidate) => partId(candidate.id) === mediaSourceId);
    if (!part) throw notFoundVersion();
    return part;
  }

  async function originalPath(
    token: string,
    _accountId: string,
    itemId: string,
    mediaSourceId: string,
    signal?: AbortSignal,
  ): Promise<{ path: string; stamp: string }> {
    const key = requiredDigits(itemId, "item id");
    const body = (await metadataResponse(token, key, signal)).body;
    const part = findPart(body, key, mediaSourceId);
    if (!isPlexPartPath(part.key, mediaSourceId)) throw notFoundVersion();
    const changestamp = /^\/library\/parts\/\d+\/(\d+)\//.exec(part.key)![1];
    const size = optionalSafeInt(part.size);
    return { path: part.key, stamp: `${changestamp}:${size ?? "?"}` };
  }

  async function subtitlePath(
    token: string,
    _accountId: string,
    itemId: string,
    mediaSourceId: string,
    index: number,
    signal?: AbortSignal,
  ): Promise<string> {
    if (!Number.isSafeInteger(index) || index < 0 || index > SUBTITLE_INDEX_MAX) throw notFoundVersion();
    const key = requiredDigits(itemId, "item id");
    const body = (await metadataResponse(token, key, signal)).body;
    const part = findPart(body, key, mediaSourceId);
    if (!Array.isArray(part.Stream)) throw notFoundVersion();
    const streams = part.Stream.flatMap((raw) => {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return [];
      const stream = raw as Record<string, unknown>;
      return stream.streamType === 3 && typeof stream.codec === "string" && stream.codec.toLowerCase() === "srt"
        && typeof stream.key === "string" && STREAM_PATH.test(stream.key)
        ? [stream] : [];
    });
    const stream = streams[index];
    if (!stream || !isPlexSubtitlePath(stream.key)) throw notFoundVersion();
    return stream.key;
  }

  async function matchingPage(
    token: string,
    accountId: string,
    library: ProviderLibraryScope,
    type: "movie" | "series",
    args: { title?: string; guid?: string },
    signal?: AbortSignal,
  ): Promise<ProviderItem[]> {
    const target: ProviderTarget = { kind: "library", id: library.remoteId };
    const result = await sectionPage(
      token,
      accountId,
      target,
      library,
      "sectionAll",
      {
        key: library.remoteId,
        type: type === "movie" ? 1 : 2,
        sort: "titleSort",
        start: 0,
        size: 200,
        ...args,
      },
      0,
      PAGE_MAX,
      "",
      signal,
    );
    return result.items.filter((item) => item.type === type);
  }

  const indexKey = (library: ProviderLibraryScope, type: "movie" | "series") =>
    `${library.remoteId}:${library.uuid ?? ""}:${type}`;

  /** The section's provider-id index. Callers that miss at the same time share one scan of the
   *  section instead of each paging through it; each caller can stop waiting on its own, and the
   *  scan is cancelled only when the last one has gone. */
  function buildIndex(
    token: string,
    accountId: string,
    library: ProviderLibraryScope,
    type: "movie" | "series",
    signal?: AbortSignal,
  ): Promise<IndexEntry | undefined> {
    const key = indexKey(library, type);
    const cached = indexes.get(key);
    if (cached && Date.now() - cached.at <= INDEX_TTL_MS) return Promise.resolve(cached);
    if (signal?.aborted) return Promise.reject(signal.reason);
    let build = indexBuilds.get(key);
    if (!build) {
      const controller = new AbortController();
      const shared = { controller, waiters: 0 } as { promise: Promise<IndexEntry | undefined>; controller: AbortController; waiters: number };
      shared.promise = scanIndex(token, accountId, library, type, key, controller.signal)
        .finally(() => { if (indexBuilds.get(key) === shared) indexBuilds.delete(key); });
      // A scan nobody waits for any more must not surface as an unhandled rejection.
      shared.promise.catch(() => undefined);
      build = shared;
      indexBuilds.set(key, build);
    }
    const joined = build;
    joined.waiters += 1;
    return new Promise<IndexEntry | undefined>((resolve, reject) => {
      let done = false;
      const leave = () => {
        if (done) return false;
        done = true;
        signal?.removeEventListener("abort", onAbort);
        joined.waiters -= 1;
        return true;
      };
      const onAbort = () => {
        if (!leave()) return;
        if (joined.waiters === 0) {
          if (indexBuilds.get(key) === joined) indexBuilds.delete(key);
          joined.controller.abort(signal!.reason);
        }
        reject(signal!.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      joined.promise.then(
        (entry) => { if (leave()) resolve(entry); },
        (error: unknown) => { if (leave()) reject(error); },
      );
    });
  }

  /** Reads the section's ids page by page. A scan that is cancelled or fails leaves the pages it
   *  has, and the next one goes on from there: a section too large for one caller's patience is
   *  read over a few, and a page that keeps failing costs one request, not all those before it. */
  async function scanIndex(
    token: string,
    accountId: string,
    library: ProviderLibraryScope,
    type: "movie" | "series",
    key: string,
    signal: AbortSignal,
  ): Promise<IndexEntry | undefined> {
    const target: ProviderTarget = { kind: "library", id: library.remoteId };
    let partial = partialIndexes.get(key);
    if (partial && (Date.now() - partial.at > INDEX_TTL_MS || Date.now() - partial.startedAt > INDEX_SCAN_MAX_MS)) partial = undefined;
    let ids = partial?.ids ?? new Map<string, string[]>();
    let startedAt = partial?.startedAt ?? Date.now();
    let read = partial?.read ?? 0;
    let total = partial?.total;
    let start = partial?.next ?? 0;
    while (total === undefined || start < total) {
      const page = await sectionPage(
        token,
        accountId,
        target,
        library,
        "sectionAll",
        {
          key: library.remoteId,
          type: type === "movie" ? 1 : 2,
          sort: "titleSort",
          start,
          size: PAGE_MAX,
        },
        start,
        PAGE_MAX,
        "",
        signal,
      );
      if (signal.aborted) throw signal.reason;
      if (partial && page.total !== partial.total) {
        // The section changed since the scan stopped, so the rows may have moved.
        partial = undefined;
        partialIndexes.delete(key);
        ids = new Map();
        startedAt = Date.now();
        read = 0;
        start = 0;
        total = undefined;
        continue;
      }
      partial = undefined;
      total = page.total;
      if (total > INDEX_MAX) {
        if (!indexWarnings.has(key)) {
          indexWarnings.add(key);
          log("WARN", "Plex provider-id index exceeded its row cap", { count: INDEX_MAX });
        }
        indexes.set(key, { ids: new Map(), at: Date.now() });
        return undefined;
      }
      read += page.rawCount;
      if (read > INDEX_MAX) return undefined;
      for (const item of page.items) {
        if (item.type !== type) continue;
        for (const [scheme, value] of Object.entries(item.providerIds)) {
          if (value === undefined) continue;
          const id = `${scheme}:${value}`;
          const keys = ids.get(id) ?? [];
          if (!keys.includes(item.id)) keys.push(item.id);
          ids.set(id, keys);
        }
      }
      if (page.rawCount === 0) break;
      start += PAGE_MAX;
      partialIndexes.set(key, { ids, at: Date.now(), startedAt, next: start, read, total });
    }
    partialIndexes.delete(key);
    const entry: IndexEntry = { ids, at: Date.now() };
    indexes.set(key, entry);
    return entry;
  }

  async function findByProviderIds(
    token: string,
    accountId: string,
    target: ProviderTarget,
    rawLibrary: ProviderLibraryScope,
    ids: { imdb?: string; tmdb?: string; tvdb?: string },
    type: "movie" | "series",
    nameHint?: string,
    signal?: AbortSignal,
  ): Promise<ProviderItem[]> {
    const library = libraryScope(rawLibrary);
    if (typeof target !== "object" || target === null || Array.isArray(target)
      || (target.kind !== "library" && target.kind !== "item") || target.id !== library.remoteId) {
      throw invalid("The Plex match target is malformed.");
    }
    if (type !== "movie" && type !== "series") throw invalid("The Plex match type is not supported.");
    if (nameHint !== undefined && (typeof nameHint !== "string" || nameHint.length === 0
      || nameHint.length > 256 || /[\u0000-\u001f\u007f]/.test(nameHint))) {
      throw invalid("The Plex match name is not allowed.");
    }
    const valid: Array<[scheme: "imdb" | "tmdb" | "tvdb", value: string]> = [];
    for (const scheme of ["imdb", "tmdb", "tvdb"] as const) {
      const value = validatedProviderId(scheme, ids?.[scheme]);
      if (value !== undefined) valid.push([scheme, value]);
    }
    if (valid.length === 0) return [];

    const fromIndex = (index: IndexEntry): ProviderItem[] => {
      const keys: string[] = [];
      for (const [scheme, value] of valid) {
        for (const key of index.ids.get(`${scheme}:${value}`) ?? []) {
          if (!keys.includes(key)) keys.push(key);
        }
      }
      return keys.map((id) => ({ id, name: "", type, providerIds: {} }));
    };
    // A warm index already holds every row's ids from the same listing a guid query would page
    // through, so it answers without a request: a catalogue page asks about many titles at once,
    // and most of them are not in the library at all.
    const warm = nameHint === undefined ? indexes.get(indexKey(library, type)) : undefined;
    const warmIndex = warm && warm.ids.size > 0 && Date.now() - warm.at <= INDEX_TTL_MS ? warm : undefined;
    let candidates: ProviderItem[] = warmIndex ? fromIndex(warmIndex) : [];
    if (!warmIndex) {
      for (const [scheme, value] of valid) {
        candidates = await matchingPage(token, accountId, library, type, { guid: `${scheme}://${value}` }, signal);
        if (candidates.length > 0) break;
      }
      if (candidates.length === 0 && nameHint !== undefined) {
        candidates = await matchingPage(token, accountId, library, type, { title: nameHint }, signal);
      }
      if (candidates.length === 0 && nameHint === undefined) {
        const index = await buildIndex(token, accountId, library, type, signal);
        if (index) candidates = fromIndex(index);
      }
    }

    const wanted = valid.map(([scheme, value]) => `${scheme}:${value}`);
    const found: ProviderItem[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      if (seen.has(candidate.id)) continue;
      seen.add(candidate.id);
      const body = (await metadataResponse(token, candidate.id, signal)).body;
      const item = mapItem(metadataRow(body, candidate.id));
      if (!item || item.type !== type) continue;
      const actual = Object.entries(item.providerIds).flatMap(([scheme, value]) =>
        typeof value === "string" ? [`${scheme}:${value}`] : []);
      if (!actual.some((id) => wanted.includes(id))) continue;
      if (!(await inLibrary(token, accountId, item.id, library, signal))) continue;
      found.push(item);
    }
    return found;
  }

  /** Only the owner of the server is ever connected, so deleting is all that can be switched off. */
  async function changeRights(token: string, _accountId: string, signal?: AbortSignal): Promise<ChangeRights> {
    const container = containerFrom((await requestJson("serverInfo", {}, token, signal)).body, "The Plex server response");
    return { delete: container.allowMediaDeletion === true ? "all" : "none", identify: true, refresh: true };
  }

  /** Plex deletes the files of the item and of everything under it, never the rest of a folder. */
  /** Every episode below a series or a season, over pages shorter than asked. */
  async function episodeRows(token: string, operation: "children" | "allLeaves", ratingKey: string, signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    const rows: Record<string, unknown>[] = [];
    for (let total = 1; rows.length < total;) {
      const page = await requestJson(operation, { ratingKey, start: rows.length, size: PAGE_MAX }, token, signal);
      const container = containerFrom(page.body, "The Plex episode page");
      const entries = Array.isArray(container.Metadata) ? container.Metadata.map((raw) => asObject(raw, "The Plex episode row")) : [];
      total = totalFrom(container, page.headers);
      if (total > EPISODES_MAX || (!entries.length && rows.length < total)) throw deletionUnclear();
      rows.push(...entries);
    }
    return rows;
  }

  async function deletion(token: string, accountId: string, itemId: string, signal?: AbortSignal): Promise<ProviderDeletion> {
    const key = requiredDigits(itemId, "item id");
    if ((await changeRights(token, accountId, signal)).delete !== "all") throw deletionNotAllowed();
    const row = metadataRow((await requestJson("metadata", { ratingKey: key }, token, signal)).body, key);
    const item = mapItem(row);
    if (!item || item.type === "folder") throw new MediaServerError("not-found", "The Plex item does not exist.");
    const filesOf = (entry: Record<string, unknown>): { files: string[]; versions: number; stamp: string } => {
      const media = Array.isArray(entry.Media) ? entry.Media.map((raw) => asObject(raw, "The Plex media entry")) : [];
      const files = media.flatMap((version) => (Array.isArray(version.Part) ? version.Part : [])
        .map((part) => requiredString(asObject(part, "The Plex media part").file, PATH_MAX, "file")));
      if (!files.length) throw deletionUnclear();
      return { files, versions: media.length, stamp: [String(entry.ratingKey), String(entry.guid ?? ""), ...files].join("\u0000") };
    };
    if (item.type === "movie") {
      const { files, versions, stamp } = filesOf(row);
      return { item, episodeIds: [], versions, files, stamp: [stamp] };
    }
    const episodesOf = async (operation: "children" | "allLeaves", ratingKey: string) => {
      const rows = await episodeRows(token, operation, ratingKey, signal);
      if (!rows.length) throw deletionUnclear();
      return rows.map((entry) => ({ id: requiredDigits(entry.ratingKey, "item id"), ...filesOf(entry) }));
    };
    /** A file with two episodes in it is two rows on Plex, and deleting one takes the file of both. */
    const refuseShared = async (ids: ReadonlySet<string>, files: readonly string[]) => {
      const seriesId = item.type === "season" ? item.parentId : item.seriesId;
      if (seriesId === undefined) throw deletionUnclear();
      const all = await episodesOf("allLeaves", seriesId);
      if ([...ids].some((id) => !all.some((entry) => entry.id === id))) throw deletionUnclear();
      if (all.some((entry) => !ids.has(entry.id) && entry.files.some((file) => files.includes(file)))) throw deletionShared();
    };
    if (item.type === "episode") {
      const { files, versions, stamp } = filesOf(row);
      await refuseShared(new Set([key]), files);
      return { item, episodeIds: [], versions, files, stamp: [stamp] };
    }
    const episodes = await episodesOf(item.type === "season" ? "children" : "allLeaves", key);
    if (item.type === "season") await refuseShared(new Set(episodes.map((episode) => episode.id)), episodes.flatMap((episode) => episode.files));
    return {
      item,
      episodeIds: episodes.map((episode) => episode.id),
      versions: episodes.reduce((sum, episode) => sum + episode.versions, 0),
      files: episodes.flatMap((episode) => episode.files),
      stamp: [String(row.guid ?? ""), ...episodes.map((episode) => episode.stamp).sort()],
    };
  }

  async function sectionEntries(token: string, signal?: AbortSignal): Promise<Record<string, unknown>[]> {
    const container = containerFrom((await requestJson("sections", {}, token, signal)).body, "The Plex library response");
    return (Array.isArray(container.Directory) ? container.Directory : []).map((raw) => asObject(raw, "The Plex library entry"));
  }

  async function libraryHolds(token: string, _accountId: string, rawLibrary: ProviderLibraryScope, paths: readonly string[], signal?: AbortSignal): Promise<boolean> {
    const library = libraryScope(rawLibrary);
    const section = (await sectionEntries(token, signal))
      .find((entry) => sectionNumber(entry.key) === library.remoteId && (library.uuid === undefined || entry.uuid === library.uuid));
    if (!Array.isArray(section?.Location) || !section.Location.length) throw deletionUnclear();
    return section.Location.some((raw) => {
      const location = requiredString(asObject(raw, "The Plex library folder").path, PATH_MAX, "path");
      return paths.some((path) => placesMeet(path, location));
    });
  }

  async function deleteItem(token: string, itemId: string, signal?: AbortSignal): Promise<void> {
    await requestJson("deleteItem", { ratingKey: requiredDigits(itemId, "item id") }, token, signal);
  }

  async function searchMatches(token: string, item: { id: string; type: "movie" | "series" }, query: MatchQuery, signal?: AbortSignal): Promise<ProviderMatch[]> {
    const container = containerFrom((await requestJson("searchMatches", {
      ratingKey: requiredDigits(item.id, "item id"), title: imdbNumber(query.title) ?? query.title, ...(query.year === undefined ? {} : { year: query.year }),
    }, token, signal)).body, "The Plex title search");
    const rows = Array.isArray(container.SearchResult) ? container.SearchResult : [];
    return rows.flatMap((raw): ProviderMatch[] => {
      const row = asObject(raw, "The Plex title");
      const name = optionalString(row.name, MEDIA_SERVER_LIMITS.name);
      const guid = optionalString(row.guid, 512);
      if (name === undefined || guid === undefined || PLEX_MATCH_GUID.exec(guid)?.[1] !== (item.type === "movie" ? "movie" : "show")) return [];
      const year = optionalSafeInt(row.year);
      const overview = optionalString(row.summary, 4096);
      const image = internetPicture(row.thumb);
      return [{
        name, guid,
        ...(year !== undefined && year >= 1800 && year <= 3000 ? { year } : {}),
        ...(overview === undefined ? {} : { overview }),
        ...(image === undefined ? {} : { image }),
      }];
    });
  }

  /** Two titles of a library matched to the same one become a single title with the files of both. */
  async function matchTwin(token: string, rawLibrary: ProviderLibraryScope, item: { id: string; type: string }, match: ProviderMatch, signal?: AbortSignal): Promise<{ id: string; episodeIds: string[] } | undefined> {
    const library = libraryScope(rawLibrary);
    const container = containerFrom((await requestJson("sectionAll", {
      key: library.remoteId, type: item.type === "movie" ? 1 : 2, sort: "titleSort", start: 0, size: PAGE_MAX, guid: match.guid,
    }, token, signal)).body, "The Plex library page");
    const rows = Array.isArray(container.Metadata) ? container.Metadata.map((raw) => asObject(raw, "The Plex metadata row")) : [];
    const twin = rows.find((row) => row.guid === match.guid && String(row.ratingKey) !== item.id);
    if (!twin) return undefined;
    const episodes = item.type === "series" ? await episodeRows(token, "allLeaves", requiredDigits(item.id, "item id"), signal) : [];
    return { id: requiredDigits(twin.ratingKey, "item id"), episodeIds: episodes.map((row) => requiredDigits(row.ratingKey, "item id")) };
  }

  async function applyMatch(token: string, itemId: string, match: ProviderMatch, signal?: AbortSignal): Promise<void> {
    await requestJson("applyMatch", {
      ratingKey: requiredDigits(itemId, "item id"), guid: match.guid, name: match.name, ...(match.year === undefined ? {} : { year: match.year }),
    }, token, signal);
  }

  async function refreshItem(token: string, itemId: string, signal?: AbortSignal): Promise<void> {
    await requestJson("refreshItem", { ratingKey: requiredDigits(itemId, "item id") }, token, signal);
  }

  async function setMark(token: string, _accountId: string, itemId: string, mark: "favorite" | "watched", on: boolean, signal?: AbortSignal): Promise<void> {
    if (mark !== "watched") throw new MediaServerError("invalid-input", "Plex keeps no favourites.");
    await requestJson("watched", { ratingKey: requiredDigits(itemId, "item id"), on }, token, signal);
  }

  async function setRating(token: string, _accountId: string, itemId: string, rating: number | null, signal?: AbortSignal): Promise<void> {
    await requestJson("rate", { ratingKey: requiredDigits(itemId, "item id"), ...(rating === null ? {} : { rating }) }, token, signal);
  }

  const placedFiles = (row: Record<string, unknown>): PlacedFile[] => {
    const type = row.type === "movie" || row.type === "episode" ? row.type : undefined;
    const itemId = optionalDigits(row.ratingKey);
    if (type === undefined || itemId === undefined || !Array.isArray(row.Media)) return [];
    const text = (value: unknown) => optionalString(value, 512);
    const [guid, seasonGuid, seriesGuid] = [text(row.guid), text(row.parentGuid), text(row.grandparentGuid)];
    const [seasonId, seriesId] = [optionalDigits(row.parentRatingKey), optionalDigits(row.grandparentRatingKey)];
    return row.Media.flatMap((media) => {
      const parts = asObject(media, "The Plex media entry").Part;
      return (Array.isArray(parts) ? parts : []).flatMap((raw): PlacedFile[] => {
        const part = asObject(raw, "The Plex media part");
        const path = optionalString(part.file, PATH_MAX);
        const size = optionalSafeInt(part.size);
        const sourceId = partId(part.id);
        if (path === undefined) return [];
        return [{
          itemId, type, path,
          ...(size === undefined ? {} : { size }),
          ...(sourceId === undefined ? {} : { sourceId }),
          ...(guid === undefined ? {} : { guid }),
          ...(type === "movie" ? {} : {
            number: `${optionalSafeInt(row.parentIndex) ?? ""}x${optionalSafeInt(row.index) ?? ""}`,
            ...(seasonId === undefined ? {} : { seasonId }),
            ...(seriesId === undefined ? {} : { seriesId }),
            ...(seasonGuid === undefined ? {} : { seasonGuid }),
            ...(seriesGuid === undefined ? {} : { seriesGuid }),
          }),
        }];
      });
    });
  };

  async function placement(token: string, _accountId: string, itemId: string, signal?: AbortSignal): Promise<ProviderPlacement> {
    const key = requiredDigits(itemId, "item id");
    const row = metadataRow((await requestJson("metadata", { ratingKey: key }, token, signal)).body, key);
    const item = mapItem(row);
    if (!item || item.type === "folder") throw new MediaServerError("not-found", "The Plex item does not exist.");
    if (item.type === "series") return { item, files: (await episodeRows(token, "allLeaves", key, signal)).flatMap(placedFiles) };
    const files = placedFiles(row);
    if (item.type !== "episode" || item.seriesId === undefined) return { item, files };
    const own = new Set(files.map((file) => placeKey(file.path)));
    const beside = (await episodeRows(token, "allLeaves", item.seriesId, signal)).flatMap(placedFiles);
    return { item, files: [...files, ...beside.filter((file) => file.itemId !== key && own.has(placeKey(file.path)))] };
  }

  async function sectionRows(token: string, library: ProviderLibraryScope, type: 1 | 2 | 4, start: number, guid?: string, signal?: AbortSignal): Promise<{ rows: Record<string, unknown>[]; total: number }> {
    const page = await requestJson("sectionAll", { key: library.remoteId, type, sort: "titleSort", start, size: PAGE_MAX, ...(guid === undefined ? {} : { guid }) }, token, signal);
    const container = containerFrom(page.body, "The Plex library page");
    return {
      rows: Array.isArray(container.Metadata) ? container.Metadata.map((raw) => asObject(raw, "The Plex metadata row")) : [],
      total: totalFrom(container, page.headers),
    };
  }

  async function placeSample(token: string, _accountId: string, rawLibrary: ProviderLibraryScope, signal?: AbortSignal): Promise<PlacedFile[]> {
    const library = libraryScope(rawLibrary);
    const section = (await sectionEntries(token, signal)).find((entry) => sectionNumber(entry.key) === library.remoteId && (library.uuid === undefined || entry.uuid === library.uuid));
    if (!section) throw new MediaServerError("not-found", "The Plex library does not exist.");
    return (await spreadSample(SAMPLE_PAGES, PAGE_MAX, (start) => sectionRows(token, library, section.type === "show" ? 4 : 1, start, undefined, signal))).flatMap(placedFiles);
  }

  async function findPlaced(token: string, _accountId: string, rawLibrary: ProviderLibraryScope, paths: readonly string[], hint: PlaceHint, signal?: AbortSignal): Promise<PlacedFile[]> {
    const library = libraryScope(rawLibrary);
    const wanted = new Set(paths.map(placeKey));
    const found = new Map<string, PlacedFile>();
    const take = (rows: Record<string, unknown>[]) => {
      for (const file of rows.flatMap(placedFiles)) if (wanted.has(placeKey(file.path))) found.set(`${file.itemId}\u0000${placeKey(file.path)}`, file);
      return new Set([...found.values()].map((file) => placeKey(file.path))).size === wanted.size;
    };
    const film = hint.type === "movie";
    const { guid } = hint;
    // Most titles keep their address in the Plex catalogue, which finds them without reading the library.
    if (guid !== undefined && PLEX_MATCH_GUID.test(guid)) {
      const { rows } = await sectionRows(token, library, film ? 1 : 2, 0, guid, signal);
      for (const row of rows) {
        if (take(film ? [row] : await episodeRows(token, "allLeaves", requiredDigits(row.ratingKey, "item id"), signal))) return [...found.values()];
      }
    }
    for (let start = 0; start < FIND_MAX;) {
      const { rows, total } = await sectionRows(token, library, film ? 1 : 4, start, undefined, signal);
      if (take(rows) || !rows.length) break;
      start += rows.length;
      if (start >= total) break;
    }
    // Another episode of a found file can be on a page that was not read.
    if (!film) for (const id of new Set([...found.values()].flatMap(({ seriesId }) => seriesId ?? []))) take(await episodeRows(token, "allLeaves", id, signal));
    return [...found.values()];
  }

  async function lookAgain(token: string, places: readonly PlaceToLook[], { whole }: { gone: boolean; whole?: boolean }, signal?: AbortSignal): Promise<void> {
    const sections = await sectionEntries(token, signal);
    const asked = new Set<string>();
    for (const place of places) {
      const folder = folderToLook(place);
      for (const section of sections) {
        const key = sectionNumber(section.key);
        const holds = (Array.isArray(section.Location) ? section.Location : []).some((raw) => {
          const location = optionalString(asObject(raw, "The Plex library folder").path, PATH_MAX);
          return location !== undefined && `${placeKey(folder)}/`.startsWith(`${placeKey(location).replace(/\/$/, "")}/`);
        });
        const id = whole ? key : `${key}\u0000${folder}`;
        if (key === undefined || !holds || asked.has(id!)) continue;
        asked.add(id!);
        await requestJson("lookAgain", { key, ...(whole ? {} : { path: folder }) }, token, signal);
      }
    }
  }

  function forgetTitles(): void {
    metadataCache.clear();
    indexes.clear();
    partialIndexes.clear();
  }

  async function heldTitles(
    token: string,
    accountId: string,
    rawLibrary: ProviderLibraryScope,
    type: "movie" | "series",
    titles: ReadonlyArray<{ tmdb: string; imdb?: string }>,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const library = libraryScope(rawLibrary);
    if (type !== "movie" && type !== "series") throw invalid("The Plex match type is not supported.");
    if (titles.length === 0) return [];
    const index = await buildIndex(token, accountId, library, type, signal);
    if (!index) return [];
    return titles
      .filter(({ tmdb, imdb }) => index.ids.has(`tmdb:${tmdb}`) || (imdb !== undefined && index.ids.has(`imdb:${imdb}`)))
      .map(({ tmdb }) => tmdb);
  }

  return {
    verifyIdentity,
    authenticate: async () => { throw invalid("Plex does not accept a password sign-in."); },
    adoptToken,
    logout: async () => undefined,
    currentAccount,
    listLibraries,
    pageItems,
    pageDirectory,
    detail,
    inLibrary,
    versions,
    originalPath,
    subtitlePath,
    findByProviderIds,
    heldTitles,
    changeRights,
    deletion,
    libraryHolds,
    deleteItem,
    searchMatches,
    matchTwin,
    applyMatch,
    refreshItem,
    setMark,
    setRating,
    placement,
    placeSample,
    findPlaced,
    lookAgain,
    forgetTitles,
  };
}

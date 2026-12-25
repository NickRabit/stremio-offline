import { build } from "./build.js";
import type { PlexDevOverrides } from "./plex-dev.js";
import { plexDevOverrides } from "./plex-dev.js";
import type {
  ArtworkRequest,
  BuiltRequest,
  MediaServerAssetRequest,
  MediaServerVocabulary,
  OriginalMediaRequest,
} from "./media-server-security.js";
import { PLEX_MATCH_GUID } from "./remote-matching.js";
import { isServerPath } from "./remote-places.js";
import { MEDIA_SERVER_CHANGE_DEADLINE_MS, MediaServerError } from "./media-server-types.js";
import { isTitleRating } from "./title-rating.js";

/** The section listings the provider asks for: a field, ascending unless `:desc`. */
export const PLEX_SECTION_SORTS = ["titleSort", "titleSort:desc", "addedAt", "addedAt:desc"] as const;
export type PlexSectionSort = typeof PLEX_SECTION_SORTS[number];

export interface PlexOperationArgs {
  identity: Record<string, never>;
  ownerProbe: Record<string, never>;
  sections: Record<string, never>;
  sectionAll: {
    key: string;
    type: 1 | 2 | 4;
    sort: PlexSectionSort;
    start: number;
    size: number;
    title?: string;
    guid?: string;
  };
  children: { ratingKey: string; start: number; size: number };
  allLeaves: { ratingKey: string; start: number; size: number };
  metadata: { ratingKey: string };
  /** The settings the server states about itself, `allowMediaDeletion` among them. */
  serverInfo: Record<string, never>;
  /** Exactly one item: the address would take a list, and this app never sends one. */
  deleteItem: { ratingKey: string };
  searchMatches: { ratingKey: string; title: string; year?: number };
  applyMatch: { ratingKey: string; guid: string; name: string; year?: number };
  refreshItem: { ratingKey: string };
  /** Asks for a look at one folder of a library, or without a path at the whole of it. */
  lookAgain: { key: string; path?: string };
  watched: { ratingKey: string; on: boolean };
  rate: { ratingKey: string; rating?: number };
  photo: {
    ratingKey: string;
    imageType: "Primary" | "Backdrop" | "Thumb";
    stamp: string;
    size: "tile" | "detail";
  };
}

export interface PlexTvOperationArgs {
  createPin: { clientId: string };
  pollPin: { clientId: string; pinId: number };
  user: { clientId: string };
  resources: { clientId: string };
}

const unsupported = (): MediaServerError => new MediaServerError("unavailable", "Not yet supported for Plex.");
const invalid = (message: string): MediaServerError => new MediaServerError("invalid-input", message);
const DIGITS = /^\d{1,20}$/;
const GUID = /^(plex|imdb|tmdb|tvdb):\/\/[A-Za-z0-9._/-]+$/;
const PART_PATH = /^\/library\/parts\/(\d{1,20})\/(\d{1,20})\/([A-Za-z0-9._ -]{1,255})$/;
const STREAM_PATH = /^\/library\/streams\/(\d{1,20})$/;

const exactEmpty = (args: unknown): void => {
  if (typeof args !== "object" || args === null || Array.isArray(args) || Object.keys(args).length !== 0) {
    throw invalid("The Plex request arguments are malformed.");
  }
};

const plainObject = (value: unknown): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    throw invalid("The Plex request arguments are malformed.");
  }
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = typeof key === "string" ? Object.getOwnPropertyDescriptor(value, key) : undefined;
    if (typeof key !== "string" || !descriptor || !("value" in descriptor)) {
      throw invalid("The Plex request arguments are malformed.");
    }
  }
  return value as Record<string, unknown>;
};

const onlyKeys = (args: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []): void => {
  for (const key of Object.keys(args)) {
    if (!required.includes(key) && !optional.includes(key)) throw invalid("The Plex request has an unknown argument.");
  }
  for (const key of required) {
    if (!Object.hasOwn(args, key)) throw invalid(`The Plex request is missing ${key}.`);
  }
};

const ratingKey = (value: unknown): string => {
  if (typeof value !== "string" || !DIGITS.test(value)) throw invalid("The Plex rating key is malformed.");
  return value;
};

const pageStart = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 1_000_000_000) {
    throw invalid("The Plex page start is out of range.");
  }
  return value;
};

const pageSize = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 200) {
    throw invalid("The Plex page size is out of range.");
  }
  return value;
};

const boundedTerm = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > 256 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw invalid("The Plex title term is malformed.");
  }
  return value;
};

const externalGuid = (value: unknown): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length === 0 || value.length > 512 || !GUID.test(value)) {
    throw invalid("The Plex external GUID is malformed.");
  }
  return value;
};

const matchYear = (value: unknown): { year?: string } => {
  if (value === undefined) return {};
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1800 || value > 3000) throw invalid("The Plex title year is out of range.");
  return { year: String(value) };
};

const sectionAll = (baseUrl: string, args: Record<string, unknown>): BuiltRequest => {
  onlyKeys(args, ["key", "type", "sort", "start", "size"], ["title", "guid"]);
  const key = ratingKey(args.key);
  const type = args.type;
  if (type !== 1 && type !== 2 && type !== 4) throw invalid("The Plex section type is not allowed.");
  const sort = PLEX_SECTION_SORTS.find((allowed) => allowed === args.sort);
  if (sort === undefined) throw invalid("The Plex sort is not allowed.");
  const start = pageStart(args.start);
  const limit = pageSize(args.size);
  const title = boundedTerm(args.title);
  const guid = externalGuid(args.guid);
  const query = new URLSearchParams();
  query.set("type", String(type));
  query.set("sort", sort);
  query.set("includeGuids", "1");
  if (title !== undefined) query.set("title", title);
  if (guid !== undefined) query.set("guid", guid);
  return {
    method: "GET",
    url: `${baseUrl}/library/sections/${key}/all?${query.toString()}`,
    token: "required",
    headers: {
      "x-plex-container-start": String(start),
      "x-plex-container-size": String(limit),
    },
  };
};

const pagedChildren = (baseUrl: string, operation: "children" | "allLeaves", args: Record<string, unknown>): BuiltRequest => {
  onlyKeys(args, ["ratingKey", "start", "size"]);
  const key = ratingKey(args.ratingKey);
  const start = pageStart(args.start);
  const limit = pageSize(args.size);
  return {
    method: "GET",
    url: `${baseUrl}/library/metadata/${key}/${operation}`,
    token: "required",
    headers: {
      "x-plex-container-start": String(start),
      "x-plex-container-size": String(limit),
    },
  };
};

const plexArtworkPath = (
  baseUrl: string,
  itemId: string,
  imageType: "Primary" | "Backdrop" | "Thumb",
  stamp: string,
  at: "tile" | "detail",
): string => {
  const key = ratingKey(itemId);
  if (!DIGITS.test(stamp)) throw invalid("The Plex artwork stamp is malformed.");
  const role = imageType === "Backdrop" ? "art" : "thumb";
  const [width, height] = imageType === "Backdrop"
    ? at === "detail" ? [1920, 1080] : [640, 360]
    : at === "detail" ? [600, 900] : [300, 450];
  return `${baseUrl}/photo/:/transcode?url=/library/metadata/${key}/${role}/${stamp}&width=${width}&height=${height}&minSize=1&upscale=0&format=jpg`;
};

export const isPlexPartPath = (path: unknown, mediaSourceId?: string): path is string => {
  if (typeof path !== "string") return false;
  const match = PART_PATH.exec(path);
  if (!match || match[3]!.includes("..")) return false;
  return mediaSourceId === undefined || match[1] === mediaSourceId;
};

export const isPlexSubtitlePath = (path: unknown): path is string =>
  typeof path === "string" && STREAM_PATH.test(path);

const serverJson = <O extends keyof PlexOperationArgs>(operation: O, args: PlexOperationArgs[O]): BuiltRequest => {
  switch (operation) {
    case "identity":
      exactEmpty(args);
      return { method: "GET", url: "/identity", token: "forbidden" };
    case "ownerProbe":
      exactEmpty(args);
      return { method: "GET", url: "/accounts", token: "optional" };
    case "sections":
      exactEmpty(args);
      return { method: "GET", url: "/library/sections", token: "required" };
    case "sectionAll":
      return sectionAll("", plainObject(args));
    case "children":
      return pagedChildren("", "children", plainObject(args));
    case "allLeaves":
      return pagedChildren("", "allLeaves", plainObject(args));
    case "metadata": {
      const checked = plainObject(args);
      onlyKeys(checked, ["ratingKey"]);
      const key = ratingKey(checked.ratingKey);
      return { method: "GET", url: `/library/metadata/${key}?includeGuids=1`, token: "required" };
    }
    case "serverInfo":
      exactEmpty(args);
      return { method: "GET", url: "/", token: "required" };
    case "deleteItem": {
      const checked = plainObject(args);
      onlyKeys(checked, ["ratingKey"]);
      return { method: "DELETE", url: `/library/metadata/${ratingKey(checked.ratingKey)}`, token: "required", deadlineMs: MEDIA_SERVER_CHANGE_DEADLINE_MS };
    }
    case "searchMatches": {
      const checked = plainObject(args);
      onlyKeys(checked, ["ratingKey", "title"], ["year"]);
      const query = new URLSearchParams({ manual: "1", title: boundedTerm(checked.title) ?? "", ...matchYear(checked.year) });
      return { method: "GET", url: `/library/metadata/${ratingKey(checked.ratingKey)}/matches?${query.toString()}`, token: "required", deadlineMs: MEDIA_SERVER_CHANGE_DEADLINE_MS };
    }
    case "applyMatch": {
      const checked = plainObject(args);
      onlyKeys(checked, ["ratingKey", "guid", "name"], ["year"]);
      if (typeof checked.guid !== "string" || !PLEX_MATCH_GUID.test(checked.guid)) throw invalid("The Plex title address is malformed.");
      const query = new URLSearchParams({ guid: checked.guid, name: boundedTerm(checked.name) ?? "", ...matchYear(checked.year) });
      return { method: "PUT", url: `/library/metadata/${ratingKey(checked.ratingKey)}/match?${query.toString()}`, token: "required", deadlineMs: MEDIA_SERVER_CHANGE_DEADLINE_MS };
    }
    case "refreshItem": {
      const checked = plainObject(args);
      onlyKeys(checked, ["ratingKey"]);
      return { method: "PUT", url: `/library/metadata/${ratingKey(checked.ratingKey)}/refresh`, token: "required" };
    }
    case "lookAgain": {
      const checked = plainObject(args);
      onlyKeys(checked, ["key"], ["path"]);
      if (checked.path !== undefined && !isServerPath(checked.path)) throw invalid("The Plex folder is malformed.");
      return { method: "GET", url: `/library/sections/${ratingKey(checked.key)}/refresh${checked.path === undefined ? "" : `?${new URLSearchParams({ path: checked.path }).toString()}`}`, token: "required" };
    }
    case "rate": {
      const checked = plainObject(args);
      onlyKeys(checked, ["ratingKey"], ["rating"]);
      if (checked.rating !== undefined && !isTitleRating(checked.rating)) throw invalid("The Plex rating is malformed.");
      const query = new URLSearchParams({ key: ratingKey(checked.ratingKey), identifier: "com.plexapp.plugins.library", rating: String(checked.rating ?? -1) });
      return { method: "PUT", url: `/:/rate?${query.toString()}`, token: "required" };
    }
    case "watched": {
      const checked = plainObject(args);
      onlyKeys(checked, ["ratingKey", "on"]);
      if (typeof checked.on !== "boolean") throw invalid("The Plex watched mark is malformed.");
      const query = new URLSearchParams({ key: ratingKey(checked.ratingKey), identifier: "com.plexapp.plugins.library" });
      return { method: "PUT", url: `/:/${checked.on ? "scrobble" : "unscrobble"}?${query.toString()}`, token: "required" };
    }
    case "photo": {
      const checked = plainObject(args);
      onlyKeys(checked, ["ratingKey", "imageType", "stamp", "size"]);
      if (checked.imageType !== "Primary" && checked.imageType !== "Backdrop" && checked.imageType !== "Thumb") {
        throw invalid("The Plex image type is not allowed.");
      }
      if (checked.size !== "tile" && checked.size !== "detail") throw invalid("The Plex image size is not allowed.");
      return {
        method: "GET",
        url: plexArtworkPath("", ratingKey(checked.ratingKey), checked.imageType, String(checked.stamp), checked.size),
        token: "required",
      };
    }
  }
};

export const plexVocabulary: MediaServerVocabulary<PlexOperationArgs> = {
  json(baseUrl, operation, args) {
    const request = serverJson(operation, args);
    return { ...request, url: `${baseUrl}${request.url}` };
  },
  original(baseUrl, request: OriginalMediaRequest): string {
    if (!isPlexPartPath(request.path, request.mediaSourceId)) throw invalid("The Plex original path is malformed.");
    return `${baseUrl}${request.path}`;
  },
  artwork(baseUrl, request: ArtworkRequest): string {
    if (request.target.kind !== "item") throw invalid("A Plex library has no artwork target.");
    if (request.tag === undefined || !DIGITS.test(request.tag)) throw invalid("The Plex artwork stamp is missing.");
    const at = request.size ?? (request.imageType === "Backdrop" ? "detail" : "tile");
    return plexArtworkPath(baseUrl, request.target.id, request.imageType, request.tag, at);
  },
  asset(baseUrl, request: MediaServerAssetRequest): string {
    if (request.kind === "artwork") {
      if (request.tag === undefined || !DIGITS.test(request.tag)) throw invalid("The Plex artwork stamp is missing.");
      return plexArtworkPath(baseUrl, request.itemId, request.imageType, request.tag, "detail");
    }
    if (!isPlexSubtitlePath(request.path)) throw invalid("The Plex subtitle path is malformed.");
    return `${baseUrl}${request.path}`;
  },
  mediaStatusError(_kind, status) {
    if (status === 403) {
      return new MediaServerError("playback-not-allowed", "The media server does not allow playback of this item.", status);
    }
    if (status === 503 || status === 509) {
      return new MediaServerError("playback-not-allowed", "The media server refused the stream.", status);
    }
    return undefined;
  },
  assetContentTypes(kind) {
    return kind === "subtitle"
      ? ["text/plain", "text/html", "application/x-subrip", "application/srt", "text/srt", "application/octet-stream"]
      : ["image/jpeg", "image/png", "image/webp"];
  },
  headers(deviceId, token, kind) {
    const headers = plexHeaders(deviceId, token);
    if (kind === "json") return headers;
    return {
      ...headers,
      accept: kind === "original" ? "application/octet-stream" : kind === "artwork" ? "image/*" : "text/plain, text/html",
      "accept-encoding": "identity",
    };
  },
};

const clientId = (value: unknown): string => {
  if (typeof value !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) throw invalid("The Plex client identifier is malformed.");
  return value;
};

const pinId = (value: unknown): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw invalid("The Plex PIN identifier is malformed.");
  return value;
};

const plexHeaders = (deviceId: string, token?: string): Record<string, string> => ({
  accept: "application/json",
  "x-plex-product": "Stremio Offline",
  "x-plex-version": build.version,
  "x-plex-client-identifier": deviceId,
  "x-plex-platform": "Node",
  "x-plex-device": "Server",
  ...(token === undefined ? {} : { "x-plex-token": token }),
});

const tvJson = (
  plexOrigin: string,
  clientsOrigin: string,
) => <O extends keyof PlexTvOperationArgs>(operation: O, args: PlexTvOperationArgs[O]): BuiltRequest => {
  if (typeof args !== "object" || args === null || Array.isArray(args)) throw invalid("The Plex request arguments are malformed.");
  clientId((args as Record<string, unknown>).clientId);
  for (const key of Object.keys(args)) {
    if (key !== "clientId" && !(operation === "pollPin" && key === "pinId")) throw invalid("The Plex request has an unknown argument.");
  }
  switch (operation) {
    case "createPin":
      return {
        method: "POST",
        url: `${plexOrigin}/api/v2/pins?strong=true`,
        body: "",
        token: "forbidden",
      };
    case "pollPin":
      return {
        method: "GET",
        url: `${plexOrigin}/api/v2/pins/${pinId((args as Record<string, unknown>).pinId)}`,
        token: "forbidden",
      };
    case "user":
      return { method: "GET", url: `${plexOrigin}/api/v2/user`, token: "required" };
    case "resources":
      return { method: "GET", url: `${clientsOrigin}/api/v2/resources?includeHttps=1&includeIPv6=1`, token: "required" };
  }
};

/** Both plex.tv origins become the development origin when one was read at start-up. Paths stay. */
export function createPlexTvVocabulary(dev: PlexDevOverrides = plexDevOverrides): MediaServerVocabulary<PlexTvOperationArgs> {
  const buildTv = tvJson(dev.plexTvUrl ?? "https://plex.tv", dev.plexTvUrl ?? "https://clients.plex.tv");
  return {
    json(_baseUrl, operation, args) {
      return buildTv(operation, args);
    },
    original(_baseUrl: string, _request: OriginalMediaRequest): string {
      throw unsupported();
    },
    artwork(_baseUrl: string, _request: ArtworkRequest): string {
      throw unsupported();
    },
    asset(_baseUrl: string, _request: MediaServerAssetRequest): string {
      throw unsupported();
    },
    headers(deviceId, token, kind) {
      if (kind !== "json") throw unsupported();
      return plexHeaders(deviceId, token);
    },
  };
}

export const plexTvVocabulary: MediaServerVocabulary<PlexTvOperationArgs> = createPlexTvVocabulary();

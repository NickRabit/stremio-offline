import { build } from "./build.js";
import type {
  ArtworkRequest,
  BuiltRequest,
  MediaServerAssetRequest,
  MediaServerVocabulary,
  OriginalMediaRequest,
} from "./media-server-security.js";
import { MediaServerError } from "./media-server-types.js";

export interface PlexOperationArgs {
  identity: Record<string, never>;
  ownerProbe: Record<string, never>;
  sections: Record<string, never>;
}

export interface PlexTvOperationArgs {
  createPin: { clientId: string };
  pollPin: { clientId: string; pinId: number };
  user: { clientId: string };
  resources: { clientId: string };
}

const unsupported = (): MediaServerError => new MediaServerError("unavailable", "Not yet supported for Plex.");
const invalid = (message: string): MediaServerError => new MediaServerError("invalid-input", message);

const exactEmpty = (args: unknown): void => {
  if (typeof args !== "object" || args === null || Array.isArray(args) || Object.keys(args).length !== 0) {
    throw invalid("The Plex request arguments are malformed.");
  }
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

const serverJson = <O extends keyof PlexOperationArgs>(operation: O, args: PlexOperationArgs[O]): BuiltRequest => {
  exactEmpty(args);
  switch (operation) {
    case "identity":
      return { method: "GET", url: "/identity", token: "forbidden" };
    case "ownerProbe":
      return { method: "GET", url: "/accounts", token: "optional" };
    case "sections":
      return { method: "GET", url: "/library/sections", token: "required" };
  }
};

export const plexVocabulary: MediaServerVocabulary<PlexOperationArgs> = {
  json(baseUrl, operation, args) {
    const request = serverJson(operation, args);
    return { ...request, url: `${baseUrl}${request.url}` };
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

const tvJson = <O extends keyof PlexTvOperationArgs>(operation: O, args: PlexTvOperationArgs[O]): BuiltRequest => {
  if (typeof args !== "object" || args === null || Array.isArray(args)) throw invalid("The Plex request arguments are malformed.");
  clientId((args as Record<string, unknown>).clientId);
  for (const key of Object.keys(args)) {
    if (key !== "clientId" && !(operation === "pollPin" && key === "pinId")) throw invalid("The Plex request has an unknown argument.");
  }
  switch (operation) {
    case "createPin":
      return {
        method: "POST",
        url: "https://plex.tv/api/v2/pins?strong=true",
        body: "",
        token: "forbidden",
      };
    case "pollPin":
      return {
        method: "GET",
        url: `https://plex.tv/api/v2/pins/${pinId((args as Record<string, unknown>).pinId)}`,
        token: "forbidden",
      };
    case "user":
      return { method: "GET", url: "https://plex.tv/api/v2/user", token: "required" };
    case "resources":
      return { method: "GET", url: "https://clients.plex.tv/api/v2/resources?includeHttps=1&includeIPv6=1", token: "required" };
  }
};

export const plexTvVocabulary: MediaServerVocabulary<PlexTvOperationArgs> = {
  json(_baseUrl, operation, args) {
    return tvJson(operation, args);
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

import { log } from "./logger.js";
import {
  MediaServerError,
  MEDIA_SERVER_LIMITS,
  validateMediaServerToken,
  type RemoteLibraryType,
} from "./media-server-types.js";
import type { MediaServerProvider, ProviderLibrary, RemoteAccountPolicy } from "./media-server-provider.js";
import type { MediaServerTransport } from "./media-server-security.js";
import type { PlexOperationArgs } from "./plex-vocabulary.js";

const MINIMUM_VERSION = [1, 43, 3, 10861] as const;
const VERSION = /^(\d+)\.(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z]+)?$/;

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
const unavailable = (): MediaServerError => new MediaServerError("unavailable", "Not yet supported for Plex.");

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

export function createPlexProvider(plex: MediaServerTransport<PlexOperationArgs>): MediaServerProvider {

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
      if (typeof directory.uuid !== "string" || directory.uuid.length === 0 || directory.uuid.length > MEDIA_SERVER_LIMITS.upstreamId) {
        missingUuid += 1;
        continue;
      }
      libraries.push({
        id: requiredString(directory.key, MEDIA_SERVER_LIMITS.upstreamId, "library id"),
        name: requiredString(directory.title, MEDIA_SERVER_LIMITS.name, "library name"),
        type,
        uuid: directory.uuid,
      });
    }
    if (missingUuid > 0) log("WARN", "Plex libraries without a section UUID were skipped", { count: missingUuid });
    return libraries;
  }

  return {
    verifyIdentity,
    authenticate: async () => { throw invalid("Plex does not accept a password sign-in."); },
    adoptToken,
    logout: async () => undefined,
    currentAccount,
    listLibraries,
    pageItems: async () => { throw unavailable(); },
    pageDirectory: async () => { throw unavailable(); },
    detail: async () => { throw unavailable(); },
    inLibrary: async () => { throw unavailable(); },
    versions: async () => { throw unavailable(); },
    playbackInfo: async () => { throw unavailable(); },
    reportPlayback: async () => { throw unavailable(); },
    findByProviderIds: async () => { throw unavailable(); },
  };
}

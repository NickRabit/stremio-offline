import { createHash, randomBytes } from "node:crypto";
import type { ProviderItem, ProviderSort } from "./media-server-provider.js";
import type { FolderLink } from "./remote-places.js";
import type { AddonDownloadSettings } from "./types.js";

export type MediaServerKind = "jellyfin" | "emby" | "plex";
export const MEDIA_SERVER_KINDS: readonly MediaServerKind[] = ["jellyfin", "emby", "plex"];
export const isMediaServerKind = (value: unknown): value is MediaServerKind =>
  typeof value === "string" && (MEDIA_SERVER_KINDS as readonly string[]).includes(value);

/** The canonical remote identity of one item. Not a local handle: a connection or a URL is
 *  never identity, so reattaching the same verified account keeps the same key. */
export interface RemoteIdentity {
  provider: MediaServerKind;
  serverId: string;
  accountId: string;
  itemId: string;
  libraryNamespace?: string;
}

export const remoteProgressKey = (identity: RemoteIdentity): string =>
  `remote:${createHash("sha256")
    .update(JSON.stringify(identity.libraryNamespace === undefined
      ? [identity.provider, identity.serverId, identity.accountId, identity.itemId]
      : [identity.provider, identity.serverId, identity.accountId, identity.itemId, identity.libraryNamespace]))
    .digest("hex")}`;

/** Local handles for remote records. `mconn_`/`rlib_` + 32 lowercase hex cannot pass the
 *  filesystem matchers (`lib_` + 8 hex), so a remote id is never mistaken for a local one. */
export const MEDIA_CONNECTION_ID = /^mconn_[0-9a-f]{32}$/;
export const REMOTE_LIBRARY_ID = /^rlib_[0-9a-f]{32}$/;
export const MEDIA_SECRET_REF = /^msecret_[0-9a-f]{32}$/;

export const newConnectionId = (): string => `mconn_${randomBytes(16).toString("hex")}`;
export const newRemoteLibraryId = (): string => `rlib_${randomBytes(16).toString("hex")}`;
export const newSecretRef = (): string => `msecret_${randomBytes(16).toString("hex")}`;

export const MEDIA_SERVER_LIMITS = Object.freeze({
  name: 256,
  upstreamId: 512,
  url: 2048,
  token: 8192,
  allowedUsersPerLibrary: 1024,
  connections: 128,
  libraries: 1024,
  requestBody: 16 * 1024,
  responseBody: 2 * 1024 * 1024,
  secretCleanup: 2048,
});

/** A server may take a while to remove the files of a long series, or to look up all its
 *  episodes, before it answers. */
export const MEDIA_SERVER_CHANGE_DEADLINE_MS = 60_000;

export type RemoteLibraryType = "movie" | "series" | "mixed";

/** How a remote library is listed natively: one provider page per request. `folders` walks the
 *  library hierarchy (`Recursive=false`, `Folder` admitted), `titles` lists the media titles
 *  (`Recursive=true`, no `Folder`). */
export type RemoteBrowseMode = "folders" | "titles";
export const REMOTE_BROWSE_MODES: readonly RemoteBrowseMode[] = ["folders", "titles"];

export interface MediaServerKindCapabilities {
  /** Browse modes the kind supports; the first is the default. Never empty. */
  browseModes: readonly RemoteBrowseMode[];
  /** Directory sorts the kind supports, in menu order. Never empty. */
  sorts: readonly ProviderSort[];
  /** Whether an item id can never equal a library id. Compatibility treats a requested
   *  parent equal to the library's own id as the library root only when this is true. */
  distinctLibraryIds: boolean;
  /** Whether item ids are only unique within a library namespace. */
  namespacedItemIds: boolean;
  /** False while the kind's provider cannot yet serve members: its libraries are
   *  administrator-setup-only and no content path answers for them. */
  ready: boolean;
  /** Whether removing the local connection can also revoke its upstream credential. */
  upstreamSignOut: boolean;
  /** Whether playback and copy guards must prove the account policy on every check. */
  freshGuardFacts: boolean;
}

export const MEDIA_SERVER_CAPABILITIES: Readonly<Record<MediaServerKind, MediaServerKindCapabilities>> = {
  jellyfin: { browseModes: ["folders", "titles"], sorts: ["name", "added", "size"], distinctLibraryIds: true, namespacedItemIds: false, ready: true, upstreamSignOut: true, freshGuardFacts: false },
  emby: { browseModes: ["folders", "titles"], sorts: ["name", "added", "size"], distinctLibraryIds: true, namespacedItemIds: false, ready: true, upstreamSignOut: true, freshGuardFacts: false },
  plex: { browseModes: ["titles"], sorts: ["name", "added"], distinctLibraryIds: false, namespacedItemIds: true, ready: true, upstreamSignOut: false, freshGuardFacts: false },
};

export const capabilitiesOf = (kind: string): MediaServerKindCapabilities | undefined =>
  isMediaServerKind(kind) ? MEDIA_SERVER_CAPABILITIES[kind] : undefined;

export interface MediaConnectionRecord {
  id: string;
  provider: MediaServerKind;
  name: string;
  baseUrl: string;
  allowLan: boolean;
  allowLoopback: boolean;
  serverId: string;
  accountId: string;
  enabled: boolean;
  generation: number;
  secretRef?: string;
  addedAt: string;
  /** Whether this app may change anything on the server. Absent means no. */
  allowChanges?: true;
  /** The one account whose favourites, watched marks and ratings are also written to the server. */
  marksFrom?: string;
}

/** Emby takes a rating and then neither shows it nor filters by it. */
export const keepsRatings = (kind: MediaServerKind): boolean => kind !== "emby";

/** Plex has no favourites in a library; the nearest thing is a collection everybody would see. */
export const keepsFavorites = (kind: MediaServerKind): boolean => kind !== "plex";

export interface RemoteLibraryRecord {
  id: string;
  connectionId: string;
  remoteId: string;
  /** The provider's stable section identifier where the kind has one. Never a member field. */
  remoteUuid?: string;
  name: string;
  type: RemoteLibraryType;
  enabled: boolean;
  order: number;
  allowedUsers: string[];
  /** The role an account holds in this library in place of its own, by account id. */
  roleOverrides?: Record<string, string>;
  showOnHome: boolean;
  showInContinueWatching: boolean;
  /** Optional, backward-compatible display settings. Absent stays absent on the record so an
   *  old record, export or backup keeps its exact shape; the projection resolves the default. */
  browseMode?: RemoteBrowseMode;
  mosaic?: boolean;
  showInFavorites?: boolean;
  showInSearch?: boolean;
  /** The local library copies of this remote library's originals are saved into. Absent means
   *  the default for the kind; an explicitly stored handle that is gone stays stored and is
   *  refused at the door rather than redirected elsewhere. */
  downloadLibraryId?: string;
  /** How automatic copies of this library's originals are stored: the same two per-kind rules an
   *  addon carries. Absent means the legacy behaviour -- the record's `downloadLibraryId` handle
   *  when there is one, otherwise the kind's default destination with an empty subfolder and the
   *  structured layout. A stored rule that names a destination gone from this machine stays
   *  stored and is refused at the door rather than redirected elsewhere. */
  downloadSettings?: AddonDownloadSettings;
  /** The local library with the same files. Its folders on the server stay on this side. */
  folderLink?: FolderLink;
}

/** The progress identity of one item reached through one attachment. */
export const progressIdentity = (
  connection: Pick<MediaConnectionRecord, "provider" | "serverId" | "accountId">,
  library: Pick<RemoteLibraryRecord, "remoteUuid">,
  itemId: string,
): RemoteIdentity => {
  const identity: RemoteIdentity = {
    provider: connection.provider,
    serverId: connection.serverId,
    accountId: connection.accountId,
    itemId,
  };
  if (capabilitiesOf(connection.provider)?.namespacedItemIds !== true) return identity;
  if (typeof library.remoteUuid !== "string" || library.remoteUuid.length === 0 || library.remoteUuid.length > MEDIA_SERVER_LIMITS.upstreamId) {
    throw new MediaServerError("not-found", "That remote library does not exist.");
  }
  identity.libraryNamespace = library.remoteUuid;
  return identity;
};

/** The effective browse mode of a record: an explicit choice wins, otherwise a mixed library
 *  (Emby Music, say) is a folder tree and a movie or series library is a flat title list. */
export const effectiveBrowseMode = (
  record: Pick<RemoteLibraryRecord, "type" | "browseMode">,
  kind?: MediaServerKind,
): RemoteBrowseMode => {
  const supported = kind === undefined ? REMOTE_BROWSE_MODES : capabilitiesOf(kind)?.browseModes ?? REMOTE_BROWSE_MODES;
  const preferred = record.browseMode === "folders" || record.browseMode === "titles"
    ? record.browseMode
    : record.type === "mixed" ? "folders" : "titles";
  return supported.includes(preferred) ? preferred : supported[0] ?? preferred;
};

/** Whether the mosaic preview is on: only an explicit `false` turns it off. */
export const effectiveMosaic = (record: Pick<RemoteLibraryRecord, "mosaic">): boolean => record.mosaic !== false;

/** Whether the library feeds the favourites destination: only an explicit `false` opts out. */
export const effectiveShowInFavorites = (record: Pick<RemoteLibraryRecord, "showInFavorites">): boolean =>
  record.showInFavorites !== false;
export const effectiveShowInSearch = (record: Pick<RemoteLibraryRecord, "showInSearch">): boolean =>
  record.showInSearch !== false;

export interface RemoteCapabilities {
  /** Both only where the files are in a linked local library, which does the work. */
  rename: boolean;
  move: boolean;
  /** On an opened item: the account, the connection and the server all agree. On a library: the
   *  account and the connection do, so an item is worth asking about. */
  delete: boolean;
  /** Saying which title it is, and looking up what is missing. The same reading as `delete`;
   *  `refresh` is there only when it is true. */
  identify: boolean;
  refresh?: true;
  writeArtwork: false;
  /** The flags a trusted source projection may turn on: an original the acting account may copy
   *  into a local library, and one it may take to the device it is using. Both are proved by the
   *  account's own right and by what the media server lets that account download, never from
   *  caller fields; nothing else about a remote original is ever true. */
  downloadToLibrary: boolean;
  downloadToDevice: boolean;
}

export const READ_ONLY_MEDIA_CAPABILITIES: RemoteCapabilities = Object.freeze({
  rename: false,
  move: false,
  delete: false,
  identify: false,
  writeArtwork: false,
  downloadToLibrary: false,
  downloadToDevice: false,
});

export interface PublicMediaConnection {
  id: string;
  provider: MediaServerKind;
  name: string;
  enabled: boolean;
  generation: number;
  configured: boolean;
}

export const publicMediaConnection = (record: MediaConnectionRecord): PublicMediaConnection => ({
  id: record.id,
  provider: record.provider,
  name: record.name,
  enabled: record.enabled,
  generation: record.generation,
  configured: Boolean(record.secretRef),
});

export interface AdminMediaConnection {
  id: string;
  provider: MediaServerKind;
  name: string;
  baseUrl: string;
  allowLan: boolean;
  allowLoopback: boolean;
  serverId: string;
  accountId: string;
  enabled: boolean;
  generation: number;
  configured: boolean;
  allowChanges: boolean;
  marksFrom?: string;
}

export const adminMediaConnection = (record: MediaConnectionRecord): AdminMediaConnection => ({
  id: record.id,
  provider: record.provider,
  name: record.name,
  baseUrl: record.baseUrl,
  allowLan: record.allowLan,
  allowLoopback: record.allowLoopback,
  serverId: record.serverId,
  accountId: record.accountId,
  enabled: record.enabled,
  generation: record.generation,
  configured: Boolean(record.secretRef),
  allowChanges: record.allowChanges === true,
  ...(record.marksFrom === undefined ? {} : { marksFrom: record.marksFrom }),
});

export interface PublicRemoteLibrary {
  poster?: string;
  id: string;
  connectionId: string;
  remoteId: string;
  name: string;
  type: RemoteLibraryType;
  enabled: boolean;
  order: number;
  showOnHome: boolean;
  showInContinueWatching: boolean;
  /** Resolved display settings: the effective values the interface renders. */
  browseMode: RemoteBrowseMode;
  mosaic: boolean;
  showInFavorites: boolean;
  showInSearch: boolean;
  /** The stored copy destination, when one is configured for this library. */
  downloadLibraryId?: string;
  /** The stored storage rules for automatic copies, when this library has its own. */
  downloadSettings?: AddonDownloadSettings;
  capabilities: RemoteCapabilities;
  /** What the asking account may do here, in its own listing only. */
  rights?: { editMetadata: boolean; manageFiles: boolean };
  /** The provider of the stored connection, when it still exists. Never a secret or address. */
  provider?: MediaServerKind;
}

export const publicRemoteLibrary = (record: RemoteLibraryRecord, provider?: MediaServerKind): PublicRemoteLibrary => ({
  id: record.id,
  connectionId: record.connectionId,
  remoteId: record.remoteId,
  name: record.name,
  type: record.type,
  enabled: record.enabled,
  order: record.order,
  showOnHome: record.showOnHome,
  showInContinueWatching: record.showInContinueWatching,
  browseMode: effectiveBrowseMode(record, provider),
  mosaic: effectiveMosaic(record),
  showInFavorites: effectiveShowInFavorites(record),
  showInSearch: effectiveShowInSearch(record),
  ...(record.downloadLibraryId === undefined ? {} : { downloadLibraryId: record.downloadLibraryId }),
  ...(record.downloadSettings === undefined ? {} : { downloadSettings: structuredClone(record.downloadSettings) }),
  capabilities: READ_ONLY_MEDIA_CAPABILITIES,
  ...(provider === undefined ? {} : { provider }),
});

export const adminRemoteLibrary = (
  record: RemoteLibraryRecord,
  provider?: MediaServerKind,
): PublicRemoteLibrary & { allowedUsers: string[]; remoteUuid?: string; linkedLibraryId?: string } => ({
  ...publicRemoteLibrary(record, provider),
  ...(record.folderLink === undefined ? {} : { linkedLibraryId: record.folderLink.libraryId }),
  ...(record.remoteUuid === undefined ? {} : { remoteUuid: record.remoteUuid }),
  allowedUsers: [...record.allowedUsers],
});

/** A provider item as the interface may see it: the internal shape (never an image flag or an
 *  image tag) plus the same-origin artwork paths the client loads instead of any upstream
 *  address. A path is omitted only when the provider metadata proves that role absent, so an
 *  unknown fact keeps the legacy URL. Two optional paths built from an encoded local library and
 *  item handle, a fixed image role and a validated tag can never turn a cached provider row into
 *  a client-admitted URL. */
export type PublicRemoteItem = Omit<ProviderItem, "hasPrimaryImage" | "hasBackdropImage" | "hasThumbImage" | "primaryImageTag" | "backdropImageTag" | "thumbImageTag" | "canDelete"> & {
  poster?: string;
  wide?: string;
  fanart?: string;
  providerIdsMatched?: true;
};

/** The one shape an artwork tag may take: bounded, URL-safe and credential-free, so it can travel
 *  in a query string verbatim and never smuggle a remote path, query or address. */
export const ARTWORK_TAG = /^[A-Za-z0-9._~-]{1,128}$/;

export function validateArtworkTag(value: unknown): string {
  if (typeof value !== "string" || !ARTWORK_TAG.test(value)) {
    throw new MediaServerError("invalid-input", "The media-server artwork tag is not allowed.");
  }
  return value;
}

export const remoteArtworkPath = (libraryId: string, itemId: string, imageType: "Primary" | "Backdrop" | "Thumb", tag?: string): string => {
  const path = `/api/remote-libraries/${encodeURIComponent(libraryId)}/items/${encodeURIComponent(itemId)}/artwork/${imageType}`;
  return `${path}?c=2${tag === undefined ? "" : `&tag=${encodeURIComponent(tag)}`}`;
};

export const remoteLibraryArtworkPath = (libraryId: string, imageType: "Primary" | "Backdrop" | "Thumb", tag?: string): string => {
  const path = `/api/remote-libraries/${encodeURIComponent(libraryId)}/artwork/${imageType}`;
  return `${path}?c=2${tag === undefined ? "" : `&tag=${encodeURIComponent(tag)}`}`;
};

/** The picture a wide tile draws: the provider's landscape Thumb when the row has one, else its
 *  Backdrop. A role the metadata proved absent is omitted, and a row that names neither keeps no
 *  wide path at all. The Backdrop is also carried as `fanart`, which is what a full-bleed hero
 *  reads; a tile never does. */
export const publicRemoteItem = (item: ProviderItem, libraryId: string): PublicRemoteItem => {
  const thumb = item.thumbImageTag === undefined ? undefined : remoteArtworkPath(libraryId, item.id, "Thumb", item.thumbImageTag);
  const backdrop = item.hasBackdropImage === false ? undefined : remoteArtworkPath(libraryId, item.id, "Backdrop", item.backdropImageTag);
  const wide = thumb ?? backdrop;
  return {
    ...scrubInternalItemFields(item),
    ...(item.hasPrimaryImage === false ? {} : { poster: remoteArtworkPath(libraryId, item.id, "Primary", item.primaryImageTag) }),
    ...(wide === undefined ? {} : { wide }),
    ...(backdrop === undefined ? {} : { fanart: backdrop }),
  };
};

/** Internal provider-only facts never reach a client projection. A captured tag proves the exact
 *  image version the manager must ask for; the resolved tag role is carried on the public URL, so
 *  the raw tags never leave the server. */
const scrubInternalItemFields = (item: ProviderItem): Omit<ProviderItem, "hasPrimaryImage" | "hasBackdropImage" | "hasThumbImage" | "primaryImageTag" | "backdropImageTag" | "thumbImageTag" | "plexGuid" | "canDelete"> => {
  if (item.hasPrimaryImage === undefined && item.hasBackdropImage === undefined
    && item.hasThumbImage === undefined && item.primaryImageTag === undefined
    && item.backdropImageTag === undefined && item.thumbImageTag === undefined
    && item.plexGuid === undefined && item.canDelete === undefined) return item;
  const clone: ProviderItem = { ...item };
  delete clone.hasPrimaryImage;
  delete clone.hasBackdropImage;
  delete clone.hasThumbImage;
  delete clone.primaryImageTag;
  delete clone.backdropImageTag;
  delete clone.thumbImageTag;
  delete clone.plexGuid;
  delete clone.canDelete;
  return clone;
};

export type MediaServerErrorCode =
  | "invalid-input"
  | "unsafe-address"
  | "timeout"
  | "cancelled"
  | "busy"
  | "closed"
  | "authentication-required"
  | "forbidden"
  | "not-found"
  | "rate-limited"
  | "unavailable"
  | "invalid-response"
  | "response-too-large"
  | "stale-generation"
  | "identity-changed"
  | "unsupported-policy"
  | "playback-not-allowed"
  | "no-compatible-stream"
  | "bitrate-limit"
  | "secret-key-unavailable"
  | "secret-unavailable"
  | "delete-not-allowed"
  | "delete-unclear"
  | "delete-shared-folder"
  | "change-not-allowed";

/** The single failure type for these modules. It carries a stable code plus fixed English
 *  text: upstream payloads, tokens, raw URLs and remote error messages never reach it. */
export class MediaServerError extends Error {
  constructor(
    readonly code: MediaServerErrorCode,
    message: string,
    readonly status?: number,
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = "MediaServerError";
  }
}

export const isMediaServerError = (value: unknown): value is MediaServerError =>
  value instanceof MediaServerError;

/** A provider-issued bearer token used in a quoted `Authorization` header. Printable ASCII
 *  with neither quote nor backslash, so it can be quoted verbatim; shared by transport and
 *  vault so a token one accepts the other accepts too. */
export function validateMediaServerToken(token: unknown): string {
  if (typeof token !== "string" || token.length === 0 || token.length > MEDIA_SERVER_LIMITS.token) {
    throw new MediaServerError("invalid-input", "The token is missing or too long.");
  }
  for (let index = 0; index < token.length; index += 1) {
    const code = token.charCodeAt(index);
    if (code < 0x21 || code > 0x7e || code === 0x22 || code === 0x5c) {
      throw new MediaServerError("invalid-input", "The token contains a character that cannot be sent.");
    }
  }
  return token;
}

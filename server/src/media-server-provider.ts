import { containerExtension, nameExtension } from "./naming.js";
import { normalizeLanguage } from "./language.js";
import {
  ARTWORK_TAG,
  MediaServerError,
  MEDIA_SERVER_LIMITS,
  validateMediaServerToken,
  type MediaServerKind,
  type RemoteLibraryType,
} from "./media-server-types.js";
import { LOOK_PATHS_MAX, type MediaServerTransport } from "./media-server-security.js";
import { createPlexProvider } from "./plex-provider.js";
import {
  deletionNotAllowed, deletionShared, deletionUnclear, insidePlace, placesMeet, remoteFolder, samePlace,
  type ProviderDeletion,
} from "./remote-deletion.js";
import { placeKey, REMOTE_PATH_MAX, spreadSample, type PlacedFile, type PlaceHint, type PlaceToLook } from "./remote-places.js";
import { imdbNumber, internetPicture, MATCH_ID_NAME, MATCH_IDS_MAX, type ChangeRights, type MatchQuery, type ProviderMatch } from "./remote-matching.js";
import type { VideoCodec, VideoRange } from "./source-policy.js";

/** Facts read from a remote account policy. This is not an authorization decision: an unknown
 *  field is not proof of permission, and `hasAdditionalRestrictions` is never exhaustive. */
export interface RemoteAccountPolicy {
  disabled: boolean;
  mediaPlayback: boolean;
  /** Whether the account may download content at all. Absent when the server did not report the
   *  field: a missing fact is not a permission, so it never permits a copy. Local to download
   *  admission and never consulted for ordinary playback. */
  contentDownloading?: boolean;
  allFolders: boolean;
  folderIds: string[];
  hasAdditionalRestrictions: boolean;
  /** Remote bitrate the account may stream at, in bits per second. Absent when unlimited. */
  bitrateLimit?: number;
  /** Concurrent streams the account may hold. Absent when unlimited. */
  streamLimit?: number;
}

export interface ProviderLibrary {
  id: string;
  name: string;
  type: RemoteLibraryType;
  /** A provider section identity that remains stable when its display key changes. */
  uuid?: string;
  /** The view's own Primary image tag, when the server reports one, so a library tile can prefer
   *  its own poster without traversing a child. Never part of a client projection. */
  primaryImageTag?: string;
}

export type ProviderItemType = "movie" | "series" | "season" | "episode" | "folder";

/** A folder is navigable but never playable and never a catalogue match. */
export const PLAYABLE_ITEM_TYPES: readonly ProviderItemType[] = ["movie", "episode"];

export type ProviderSort = "name" | "added" | "size";
export type ProviderOrder = "asc" | "desc";
export const PROVIDER_SORTS: readonly ProviderSort[] = ["name", "added", "size"];
export const PROVIDER_ORDERS: readonly ProviderOrder[] = ["asc", "desc"];

/** One native browse page: exactly the arguments a client may choose, mapped one-to-one onto
 *  the fixed transport operation. `mode` decides `Recursive` and whether `Folder` is admitted. */
export interface ProviderDirectoryOptions {
  mode: "folders" | "titles";
  limit?: number;
  cursor?: string;
  search?: string;
  type?: ProviderItemType;
  /** A root-scoped recursive title search. When set, `type` must be absent and the mode
   *  must be `titles`. */
  searchTypes?: "movie" | "series" | "all";
  sort?: ProviderSort;
  order?: ProviderOrder;
  /** The bounded `ParentIndexNumber` of a season page: one episode page for exactly that season. */
  season?: number;
  /** The rows' overviews too, which a grid leaves to the detail. */
  overviews?: boolean;
}

export const DIRECTORY_MEDIA_TYPES = "Movie,Series,Season,Episode,MusicVideo";
export const DIRECTORY_FOLDER_TYPES = `Folder,${DIRECTORY_MEDIA_TYPES}`;
export const DIRECTORY_TITLE_TYPES = "Movie,Series,MusicVideo";
export const SHUFFLE_ITEM_TYPES = "Movie,Episode,MusicVideo";
export const MOVIE_ITEM_TYPES = "Movie";

export interface ProviderItem {
  id: string;
  name: string;
  type: ProviderItemType;
  parentId?: string;
  seriesId?: string;
  /** The series an episode belongs to, as the server names it; no request is needed for it. */
  seriesName?: string;
  /** The season of an episode, whatever folder its file lies in. */
  seasonId?: string;
  season?: number;
  episode?: number;
  episodeEnd?: number;
  providerIds: { imdb?: string; tmdb?: string; tvdb?: string };
  originalTitle?: string;
  musicVideo?: true;
  durationTicks?: number;
  overview?: string; year?: number; genres?: string[]; size?: number; addedAt?: string;
  /** The provider's premiere date, when it reported a parseable one. */
  premiereDate?: string;
  /** Internal only: whether the provider row carries an actual Primary image tag. Never part of
   *  a client projection; the mosaic preview uses it to prefer tiles that have real artwork. */
  hasPrimaryImage?: boolean;
  /** Internal only: whether the provider row carries an actual Backdrop image. Never part of a
   *  client projection; the item projection omits the wide path only when this is explicitly
   *  false, so a row that never reported image metadata keeps the legacy path. */
  hasBackdropImage?: boolean;
  /** Internal only: whether the provider row carries an actual Thumb image. Never part of a
   *  client projection; a wide tile draws the provider's landscape still when there is one. */
  hasThumbImage?: boolean;
  /** Internal only: the exact Primary image tag the row reported, so the client URL can request
   *  that version and a 404 proves the membership is gone. Never part of a client projection. */
  primaryImageTag?: string;
  /** Internal only: the exact Backdrop image tag the row reported, read from BackdropImageTags or
   *  the legacy ImageTags.Backdrop. Never part of a client projection. */
  backdropImageTag?: string;
  /** Internal only: the exact Thumb image tag the row reported, read from the legacy
   *  ImageTags.Thumb. Never part of a client projection. */
  thumbImageTag?: string;
  /** Internal only: Plex's stable metadata GUID for this row, never projected. */
  plexGuid?: string;
  /** Internal only: whether the server lets the connected account delete this row. */
  canDelete?: boolean;
  /** The bounded number of children the row reports, when the server calculates one. */
  childCount?: number;
}

export interface ProviderPage {
  items: ProviderItem[];
  total: number;
  cursor?: string;
}

export type ProviderTarget = { kind: "library"; id: string } | { kind: "item"; id: string };

export interface ProviderLibraryScope {
  remoteId: string;
  uuid?: string;
}

export interface ProviderVersion {
  id: string;
  name?: string;
  container?: string;
  size?: number;
  durationTicks?: number;
  bitrate?: number;
  videoWidth?: number;
  videoHeight?: number;
  videoCodec?: VideoCodec | "other";
  videoRange?: VideoRange;
  audioLanguages?: Array<string | undefined>;
  embeddedSubtitleLanguages?: Array<string | undefined>;
  /** External text subtitles the provider offers for this exact file version. */
  externalSubtitles?: Array<{ index: number; language?: string; title?: string }>;
}

export interface ProviderPlaybackSource {
  id: string;
  bitrate?: number;
  supportsDirectPlay: boolean;
  supportsDirectStream: boolean;
  supportsTranscoding: boolean;
}

export interface ProviderPlaybackInfo {
  mediaSources: ProviderPlaybackSource[];
  playSessionId?: string;
  errorCode?: "NotAllowed" | "NoCompatibleStream" | "RateLimitExceeded";
}

export interface ProviderPlaybackReport {
  kind: "playing" | "progress" | "stopped";
  mediaSourceId: string;
  playSessionId: string;
  positionTicks: number;
  isPaused: boolean;
  eventName?: "TimeUpdate" | "Pause" | "Unpause";
}

export interface MediaServerProvider {
  verifyIdentity(signal?: AbortSignal): Promise<{ serverId: string; version: string }>;
  authenticate(username: string, password: string, signal?: AbortSignal): Promise<{ serverId: string; accountId: string; token: string }>;
  adoptToken?(
    token: string,
    expected: { serverId: string; accountId: string },
    signal?: AbortSignal,
  ): Promise<{ serverId: string; accountId: string; token: string }>;
  logout(token: string, signal?: AbortSignal): Promise<void>;
  currentAccount(token: string, accountId: string, signal?: AbortSignal): Promise<{ accountId: string; policy: RemoteAccountPolicy }>;
  listLibraries(token: string, accountId: string, signal?: AbortSignal): Promise<ProviderLibrary[]>;
  pageItems(token: string, accountId: string, target: ProviderTarget, library: ProviderLibraryScope, options?: { cursor?: string; offset?: number; limit?: number; search?: string; includeItemTypes?: typeof SHUFFLE_ITEM_TYPES | typeof MOVIE_ITEM_TYPES }, signal?: AbortSignal): Promise<ProviderPage>;
  /** One native browse page of `target`: a folder's children or a library's titles. The
   *  options map strictly onto the fixed transport operation; one page per request, no scan. */
  pageDirectory(token: string, accountId: string, target: ProviderTarget, library: ProviderLibraryScope, options: ProviderDirectoryOptions, signal?: AbortSignal): Promise<ProviderPage>;
  detail(token: string, accountId: string, itemId: string, signal?: AbortSignal): Promise<ProviderItem>;
  /** Whether `itemId` lies inside the library `libraryRemoteId` for this account. */
  inLibrary(token: string, accountId: string, itemId: string, library: ProviderLibraryScope, signal?: AbortSignal): Promise<boolean>;
  versions(token: string, accountId: string, itemId: string, signal?: AbortSignal): Promise<ProviderVersion[]>;
  originalPath?(token: string, accountId: string, itemId: string, mediaSourceId: string, signal?: AbortSignal): Promise<{ path: string; stamp: string }>;
  subtitlePath?(token: string, accountId: string, itemId: string, mediaSourceId: string, index: number, signal?: AbortSignal): Promise<string>;
  playbackInfo?(
    token: string,
    accountId: string,
    itemId: string,
    options: {
      mediaSourceId?: string;
      maxStreamingBitrate?: number;
      isPlayback: boolean;
    },
    signal?: AbortSignal,
  ): Promise<ProviderPlaybackInfo>;
  reportPlayback?(token: string, itemId: string, report: ProviderPlaybackReport, signal?: AbortSignal): Promise<void>;
  /** Resolve a catalogue id to the one library item that carries it: exactly one bounded list
   *  query, with every returned row re-checked locally for the exact provider id. Emby answers
   *  `AnyProviderIdEquals`; Jellyfin answers a `Has<Name>Id` page narrowed by the caller's title. */
  findByProviderIds(
    token: string,
    accountId: string,
    target: ProviderTarget,
    library: ProviderLibraryScope,
    ids: { imdb?: string; tmdb?: string; tvdb?: string },
    type: "movie" | "series",
    nameHint?: string,
    signal?: AbortSignal,
  ): Promise<ProviderItem[]>;
  /** The movies and shows in `target` that list a person of exactly this name: one bounded
   *  person search, then one bounded list by the ids it found -- nothing when it found none. */
  titlesWithPerson?(
    token: string,
    accountId: string,
    target: ProviderTarget,
    name: string,
    signal?: AbortSignal,
  ): Promise<ProviderItem[]>;
  /** Which of `titles` the library holds, by their TMDB ids, from an index of the whole library
   *  the provider keeps for a while. Only Plex has one; the others are asked by person. */
  heldTitles?(
    token: string,
    accountId: string,
    library: ProviderLibraryScope,
    type: "movie" | "series",
    titles: ReadonlyArray<{ tmdb: string; imdb?: string }>,
    signal?: AbortSignal,
  ): Promise<string[]>;
  changeRights?(token: string, accountId: string, signal?: AbortSignal): Promise<ChangeRights>;
  /** What deleting the item would take, read past every cache. Refuses what the server does not
   *  allow, and a delete whose reach cannot be told or would take another title along. */
  deletion?(token: string, accountId: string, itemId: string, signal?: AbortSignal): Promise<ProviderDeletion>;
  /** Whether a library of the server keeps any of `paths`, by the folders it is made of. */
  libraryHolds?(token: string, accountId: string, library: ProviderLibraryScope, paths: readonly string[], signal?: AbortSignal): Promise<boolean>;
  deleteItem?(token: string, itemId: string, signal?: AbortSignal): Promise<void>;
  /** What the server's own search offers for a film or a series. */
  searchMatches?(token: string, item: { id: string; type: "movie" | "series" }, query: MatchQuery, signal?: AbortSignal): Promise<ProviderMatch[]>;
  /** The title of the library that `match` would join the item with. Only Plex joins. */
  matchTwin?(token: string, library: ProviderLibraryScope, item: { id: string; type: string }, match: ProviderMatch, signal?: AbortSignal): Promise<{ id: string; episodeIds: string[] } | undefined>;
  applyMatch?(token: string, itemId: string, match: ProviderMatch, signal?: AbortSignal): Promise<void>;
  /** Asks the server to look up what the item lacks. It answers before it has done so. */
  refreshItem?(token: string, itemId: string, signal?: AbortSignal): Promise<void>;
  /** The item and the files behind it, read past every cache. Every episode for a series; for an
   *  episode also the others in the same file. */
  placement?(token: string, accountId: string, itemId: string, signal?: AbortSignal): Promise<ProviderPlacement>;
  /** Some files of a library, to tell whether a local folder holds the same ones. */
  placeSample?(token: string, accountId: string, library: ProviderLibraryScope, signal?: AbortSignal): Promise<PlacedFile[]>;
  /** What the library keeps at `paths` now. */
  findPlaced?(token: string, accountId: string, library: ProviderLibraryScope, paths: readonly string[], hint: PlaceHint, signal?: AbortSignal): Promise<PlacedFile[]>;
  /** Asks the server to look at places where something appeared or went away. `whole` asks for the
   *  entire library where a server ignores a single folder. It answers before it has looked. */
  lookAgain?(token: string, places: readonly PlaceToLook[], how: { gone: boolean; whole?: boolean }, signal?: AbortSignal): Promise<void>;
  /** Sets or takes off one mark of the connected account. Plex has no favourites. */
  setMark?(token: string, accountId: string, itemId: string, mark: "favorite" | "watched", on: boolean, signal?: AbortSignal): Promise<void>;
  /** Rates the item for the connected account, 1 to 10, or takes its rating off. */
  setRating?(token: string, accountId: string, itemId: string, rating: number | null, signal?: AbortSignal): Promise<void>;
  /** Drops what the provider itself keeps about the server's titles. */
  forgetTitles?(): void;
}

export interface ProviderPlacement { item: ProviderItem; files: PlacedFile[] }

const LIBRARIES_MAX = MEDIA_SERVER_LIMITS.libraries;
const ANCESTORS_MAX = 128;
const VERSIONS_MAX = 200;
const EXTERNAL_SUBTITLES_MAX = 64;
const SUBTITLE_INDEX_MAX = 1023;
const SUBTITLE_TEXT_CODECS = new Set(["subrip", "srt"]);
const PLAY_SESSION_ID = /^[0-9a-f]{32}$/;
const PLAYBACK_ERROR_CODES = new Set<NonNullable<ProviderPlaybackInfo["errorCode"]>>(["NotAllowed", "NoCompatibleStream", "RateLimitExceeded"]);
const PROVIDER_ID_MAX = 512;
const CURSOR_MAX = 8192;
const CURSOR_JSON_BYTES_MAX = 6144;
const CURSOR_OFFSET_MAX = 1_000_000_000;
const SEARCH_MAX = 256;
const DIRECTORY_LIMIT_DEFAULT = 60;
const SEASON_MAX = 10_000;
const MATCH_LIMIT = 200;
const PERSON_SEARCH_LIMIT = 20;
const PERSON_IDS_MAX = 10;
const PLACES_PAGE = 200;
/** A row with its file versions and their streams may take tens of kilobytes. */
const FILES_PAGE = 40;
/** A sample of a library: pages from all over it, because rows come sorted by name. */
const SAMPLE_PAGES = 10;
const FIND_TITLES_MAX = 50_000;
const DELETE_EPISODES_MAX = 5_000;
const LIBRARY_LOCATIONS_MAX = 16;
const LIBRARY_TITLES_MAX = 10_000;

/** Two spellings of one name compare equal across case, composition and spacing. */
const personName = (value: string): string => value.normalize("NFC").trim().replace(/\s+/gu, " ").toLocaleLowerCase("en");

const invalid = (message: string): MediaServerError => new MediaServerError("invalid-input", message);
const invalidResponse = (message: string): MediaServerError => new MediaServerError("invalid-response", message);

const asObject = (value: unknown, context: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw invalidResponse(`${context} is malformed.`);
  return value as Record<string, unknown>;
};

const requiredString = (value: unknown, max: number, field: string): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > max) throw invalidResponse(`The media-server ${field} is missing or too long.`);
  return value;
};

const optionalString = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;

const optionalSafeInt = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const requiredBool = (value: unknown, field: string): boolean => {
  if (typeof value !== "boolean") throw invalidResponse(`The media-server policy field ${field} is not a boolean.`);
  return value;
};

/** A policy fact a server may or may not report. A missing field keeps the fact unproven rather
 *  than granting it; a present non-boolean is malformed and refused like any other bad field. */
const optionalBool = (value: unknown, field: string): boolean | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw invalidResponse(`The media-server policy field ${field} is not a boolean.`);
  return value;
};

const requiredStringArray = (value: unknown, field: string): string[] => {
  if (!Array.isArray(value) || value.length > MEDIA_SERVER_LIMITS.allowedUsersPerLibrary) {
    throw invalidResponse(`The media-server policy field ${field} is not a bounded string array.`);
  }
  return value.map((entry) => {
    if (typeof entry !== "string" || entry.length === 0 || entry.length > MEDIA_SERVER_LIMITS.upstreamId) {
      throw invalidResponse(`The media-server policy field ${field} has a malformed entry.`);
    }
    return entry;
  });
};

const ITEM_TYPES = new Map<string, ProviderItemType>([
  ["Movie", "movie"],
  ["MusicVideo", "movie"],
  ["Series", "series"],
  ["Season", "season"],
  ["Episode", "episode"],
  ["Folder", "folder"],
]);

const DIRECTORY_ITEM_TYPE_NAMES: ReadonlyMap<ProviderItemType, string> = new Map([
  ["movie", "Movie"],
  ["series", "Series"],
  ["season", "Season"],
  ["episode", "Episode"],
]);

const SORT_BY: Record<ProviderSort, string> = { name: "SortName", added: "DateCreated", size: "Size" };
const SORT_ORDER: Record<ProviderOrder, string> = { asc: "Ascending", desc: "Descending" };

/** A row's image tag is trusted only in the exact URL-safe alphabet a client URL may carry; a
 *  blank, over-long or foreign-character tag is treated as absent rather than forwarded. */
const lenientArtworkTag = (value: unknown): string | undefined =>
  typeof value === "string" && ARTWORK_TAG.test(value) ? value : undefined;

/** The Primary tag `ImageTags` reports, or undefined for a missing, blank or malformed one. */
function readPrimaryTag(raw: unknown): string | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  return lenientArtworkTag((raw as Record<string, unknown>).Primary);
}

/** The Thumb tag `ImageTags` reports, or undefined for a missing, blank or malformed one. */
function readThumbTag(raw: unknown): string | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  return lenientArtworkTag((raw as Record<string, unknown>).Thumb);
}

/** The first trustworthy tag from `BackdropImageTags`, else the legacy `ImageTags.Backdrop`. An
 *  empty or malformed list is the metadata's own statement of absence. */
function readBackdropTag(backdropTags: unknown, imageTags: unknown): string | undefined {
  if (Array.isArray(backdropTags)) {
    for (const entry of backdropTags) {
      const tag = lenientArtworkTag(entry);
      if (tag !== undefined) return tag;
    }
  }
  if (typeof imageTags === "object" && imageTags !== null && !Array.isArray(imageTags)) {
    return lenientArtworkTag((imageTags as Record<string, unknown>).Backdrop);
  }
  return undefined;
}

export function validatedProviderId(name: "imdb" | "tmdb" | "tvdb", value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > PROVIDER_ID_MAX) return undefined;
  if (name === "imdb") return /^tt\d+$/i.test(trimmed) ? trimmed.toLowerCase() : undefined;
  return /^[1-9][0-9]*$/.test(trimmed) ? trimmed : undefined;
}

function readProviderIds(raw: unknown): { imdb?: string; tmdb?: string; tvdb?: string } {
  const result: { imdb?: string; tmdb?: string; tvdb?: string } = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return result;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const name = key.toLowerCase();
    if (name !== "imdb" && name !== "tmdb" && name !== "tvdb") continue;
    const checked = validatedProviderId(name, value);
    if (checked !== undefined) result[name] = checked;
  }
  return result;
}

function providerItem(raw: unknown): ProviderItem {
  const item = asObject(raw, "The media-server item");
  const type = typeof item.Type === "string" ? ITEM_TYPES.get(item.Type) : undefined;
  if (!type) throw invalidResponse("The media-server item has an unsupported type.");
  const result: ProviderItem = {
    id: requiredString(item.Id, MEDIA_SERVER_LIMITS.upstreamId, "item id"),
    name: requiredString(item.Name, MEDIA_SERVER_LIMITS.name, "item name"),
    type,
    providerIds: item.Type === "MusicVideo" ? {} : readProviderIds(item.ProviderIds),
    ...(item.Type === "MusicVideo" ? { musicVideo: true as const } : {}),
  };
  const originalTitle = optionalString(item.OriginalTitle, MEDIA_SERVER_LIMITS.name);
  if (originalTitle !== undefined) result.originalTitle = originalTitle;
  const parentId = optionalString(item.ParentId, MEDIA_SERVER_LIMITS.upstreamId);
  if (parentId !== undefined) result.parentId = parentId;
  const seriesId = optionalString(item.SeriesId, MEDIA_SERVER_LIMITS.upstreamId);
  if (seriesId !== undefined) result.seriesId = seriesId;
  const seriesName = optionalString(item.SeriesName, MEDIA_SERVER_LIMITS.name);
  if (seriesName !== undefined) result.seriesName = seriesName;
  const seasonId = optionalString(item.SeasonId, MEDIA_SERVER_LIMITS.upstreamId);
  if (seasonId !== undefined) result.seasonId = seasonId;
  const season = optionalSafeInt(item.ParentIndexNumber);
  if (season !== undefined) result.season = season;
  const episode = optionalSafeInt(item.IndexNumber);
  if (episode !== undefined) result.episode = episode;
  if (item.IndexNumberEnd !== undefined && item.IndexNumberEnd !== null) {
    const episodeEnd = optionalSafeInt(item.IndexNumberEnd);
    if (episodeEnd === undefined) throw invalidResponse("The media-server episode range is malformed.");
    result.episodeEnd = episodeEnd;
  }
  const durationTicks = optionalSafeInt(item.RunTimeTicks);
  if (durationTicks !== undefined) result.durationTicks = durationTicks;
  const overview = optionalString(item.Overview, 4096);
  if (overview !== undefined) result.overview = overview;
  const year = optionalSafeInt(item.ProductionYear);
  if (year !== undefined && year >= 1800 && year <= 3000) result.year = year;
  if (Array.isArray(item.Genres)) {
    const genres = item.Genres.slice(0, 20).flatMap((value) => {
      const genre = optionalString(value, 128);
      return genre === undefined ? [] : [genre];
    });
    if (genres.length) result.genres = [...new Set(genres)];
  }
  const size = optionalSafeInt(item.Size);
  if (size !== undefined) result.size = size;
  const addedAt = optionalString(item.DateCreated, 64);
  if (addedAt !== undefined && Number.isFinite(Date.parse(addedAt))) result.addedAt = new Date(addedAt).toISOString();
  const premiereDate = optionalString(item.PremiereDate, 64);
  if (premiereDate !== undefined && Number.isFinite(Date.parse(premiereDate))) result.premiereDate = new Date(premiereDate).toISOString();
  if (item.ImageTags !== undefined) {
    const tag = readPrimaryTag(item.ImageTags);
    result.hasPrimaryImage = tag !== undefined;
    if (tag !== undefined) result.primaryImageTag = tag;
    const thumb = readThumbTag(item.ImageTags);
    result.hasThumbImage = thumb !== undefined;
    if (thumb !== undefined) result.thumbImageTag = thumb;
  }
  if (item.BackdropImageTags !== undefined) {
    const tag = readBackdropTag(item.BackdropImageTags, undefined);
    result.hasBackdropImage = tag !== undefined;
    if (tag !== undefined) result.backdropImageTag = tag;
  } else if (item.ImageTags !== undefined) {
    const tag = readBackdropTag(undefined, item.ImageTags);
    result.hasBackdropImage = tag !== undefined;
    if (tag !== undefined) result.backdropImageTag = tag;
  }
  if (typeof item.CanDelete === "boolean") result.canDelete = item.CanDelete;
  const childCount = optionalSafeInt(item.ChildCount);
  if (childCount !== undefined) result.childCount = childCount;
  return result;
}

/** External text subtitles one file version offers. Only a text SubRip track with a bounded
 *  integer index is read; an embedded track, a URL/Path/DeliveryUrl-bearing entry or any other
 *  codec is skipped, so no guessed index or address is ever sealed into a reference. */
function readExternalSubtitles(source: Record<string, unknown>): Array<{ index: number; language?: string; title?: string }> {
  const raw = source.MediaStreams;
  if (!Array.isArray(raw)) return [];
  const subtitles: Array<{ index: number; language?: string; title?: string }> = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const stream = entry as Record<string, unknown>;
    if (stream.Type !== "Subtitle" || stream.IsExternal !== true) continue;
    if (typeof stream.Codec !== "string" || !SUBTITLE_TEXT_CODECS.has(stream.Codec.toLowerCase())) continue;
    const index = stream.Index;
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 0 || index > SUBTITLE_INDEX_MAX) continue;
    if (subtitles.some((item) => item.index === index)) continue;
    if (subtitles.length >= EXTERNAL_SUBTITLES_MAX) throw invalidResponse("The media-server version offers too many subtitles.");
    const subtitle: { index: number; language?: string; title?: string } = { index };
    const language = optionalString(stream.Language, 64);
    if (language !== undefined) subtitle.language = language;
    const title = optionalString(stream.Title, MEDIA_SERVER_LIMITS.name);
    if (title !== undefined) subtitle.title = title;
    subtitles.push(subtitle);
  }
  return subtitles;
}

type MediaStreamFacts = Pick<ProviderVersion,
  "videoWidth" | "videoHeight" | "videoCodec" | "videoRange" | "audioLanguages" | "embeddedSubtitleLanguages">;

export const providerVideoCodec = (value: unknown): VideoCodec | "other" | undefined => {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const codec = value.trim().toLowerCase();
  if (codec === "hevc" || codec === "h265") return "hevc";
  if (codec === "av1") return "av1";
  if (codec === "h264" || codec === "avc") return "h264";
  return "other";
};

const providerVideoRange = (stream: Record<string, unknown>): VideoRange | undefined => {
  const value = [stream.VideoRangeType, stream.VideoRange, stream.ExtendedVideoType]
    .filter((entry): entry is string => typeof entry === "string")
    .join(" ")
    .toLowerCase();
  if (/dovi|dolby\s*vision/.test(value)) return "dolbyVision";
  if (/hdr|hlg/.test(value)) return "hdr";
  if (/sdr/.test(value)) return "sdr";
  return undefined;
};

function readMediaStreamFacts(source: Record<string, unknown>): MediaStreamFacts {
  const raw = source.MediaStreams;
  if (!Array.isArray(raw)) return {};
  const audioLanguages: Array<string | undefined> = [];
  const embeddedSubtitleLanguages: Array<string | undefined> = [];
  let videoWidth: number | undefined;
  let videoHeight: number | undefined;
  let videoCodec: VideoCodec | "other" | undefined;
  let videoRange: VideoRange | undefined;
  let foundVideo = false;
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) continue;
    const stream = entry as Record<string, unknown>;
    if (!foundVideo && stream.Type === "Video") {
      foundVideo = true;
      if (typeof stream.Width === "number" && Number.isSafeInteger(stream.Width) && stream.Width > 0) {
        videoWidth = stream.Width;
      }
      if (typeof stream.Height === "number" && Number.isSafeInteger(stream.Height) && stream.Height > 0) {
        videoHeight = stream.Height;
      }
      videoCodec = providerVideoCodec(stream.Codec);
      videoRange = providerVideoRange(stream);
      continue;
    }
    if (stream.Type === "Audio") {
      if (audioLanguages.length >= EXTERNAL_SUBTITLES_MAX) {
        throw invalidResponse("The media-server version offers too many audio streams.");
      }
      audioLanguages.push(normalizeLanguage(
        typeof stream.Language === "string" ? stream.Language : undefined,
      ));
      continue;
    }
    if (stream.Type === "Subtitle" && stream.IsExternal !== true) {
      if (embeddedSubtitleLanguages.length >= EXTERNAL_SUBTITLES_MAX) {
        throw invalidResponse("The media-server version offers too many embedded subtitle streams.");
      }
      embeddedSubtitleLanguages.push(normalizeLanguage(
        typeof stream.Language === "string" ? stream.Language : undefined,
      ));
    }
  }
  return {
    ...(videoWidth === undefined ? {} : { videoWidth }),
    ...(videoHeight === undefined ? {} : { videoHeight }),
    ...(videoCodec === undefined ? {} : { videoCodec }),
    ...(videoRange === undefined ? {} : { videoRange }),
    ...(audioLanguages.length ? { audioLanguages } : {}),
    ...(embeddedSubtitleLanguages.length ? { embeddedSubtitleLanguages } : {}),
  };
}

/** Standalone music videos use the mixed library layout and the movie playback flow. */
function libraryType(item: Record<string, unknown>): RemoteLibraryType | undefined {
  if (item.Type !== "CollectionFolder") return undefined;
  const collectionType = item.CollectionType;
  if (collectionType === null || collectionType === undefined || collectionType === "") return "mixed";
  if (collectionType === "musicvideos") return "mixed";
  if (collectionType === "movies") return "movie";
  if (collectionType === "tvshows") return "series";
  return undefined;
}

const RESTRICTION_TRUE_FLAGS = ["ForceRemoteSourceTranscoding"];
const RESTRICTION_FALSE_FLAGS = ["EnableRemoteAccess", "EnableAllDevices"];
const RESTRICTION_LISTS = [
  "BlockUnratedItems", "BlockedTags", "AllowedTags", "BlockedChannels", "EnabledChannels",
  "BlockedMediaFolders", "EnabledMediaFolders", "ExcludedTags", "AllowedMediaFolders",
  "EnabledDevices", "IncludeTags", "ExcludedSubFolders", "RestrictedFeatures",
];
/** Record known restriction facts, never a permission. A malformed *known* restriction field
 *  is refused rather than silently read as unrestricted; unknown fields stay unproven. */
function hasAdditionalRestrictions(policy: Record<string, unknown>): boolean {
  for (const field of RESTRICTION_TRUE_FLAGS) {
    const value = policy[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "boolean") throw invalidResponse(`The media-server policy field ${field} is not a boolean.`);
    if (value) return true;
  }
  for (const field of RESTRICTION_FALSE_FLAGS) {
    const value = policy[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "boolean") throw invalidResponse(`The media-server policy field ${field} is not a boolean.`);
    if (!value) return true;
  }
  for (const field of RESTRICTION_LISTS) {
    const value = policy[field];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
      throw invalidResponse(`The media-server policy field ${field} is not a string array.`);
    }
    if (value.length > 0) return true;
  }
  const rating = policy.MaxParentalRating;
  if (rating !== undefined && rating !== null) {
    if (typeof rating !== "number" || !Number.isSafeInteger(rating) || rating < 0) {
      throw invalidResponse("The media-server policy field MaxParentalRating is not a non-negative integer.");
    }
    return true;
  }
  for (const [key, value] of Object.entries(policy)) {
    if (/schedule/i.test(key) && Array.isArray(value) && value.length > 0) return true;
  }
  return false;
}

function accountLimits(policy: Record<string, unknown>): { bitrateLimit?: number; streamLimit?: number } {
  const limit = (field: string): number | undefined => {
    const value = policy[field];
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw invalidResponse(`The media-server policy field ${field} is not a non-negative integer.`);
    }
    return value === 0 ? undefined : value;
  };
  const bitrateLimit = limit("RemoteClientBitrateLimit");
  const activeSessions = limit("MaxActiveSessions");
  const simultaneousStreams = limit("SimultaneousStreamLimit");
  const streamLimit = [activeSessions, simultaneousStreams].filter((value): value is number => value !== undefined)
    .reduce<number | undefined>((minimum, value) => minimum === undefined || value < minimum ? value : minimum, undefined);
  return {
    ...(bitrateLimit === undefined ? {} : { bitrateLimit }),
    ...(streamLimit === undefined ? {} : { streamLimit }),
  };
}

export interface CursorBinding {
  offset: number;
  accountId: string;
  target: ProviderTarget;
  search: string;
}

function targetId(target: ProviderTarget): string {
  if ((target?.kind !== "library" && target?.kind !== "item")
    || typeof target.id !== "string"
    || target.id.length === 0
    || target.id.length > MEDIA_SERVER_LIMITS.upstreamId) {
    throw invalid("The media-server parent target is missing or malformed.");
  }
  return target.id;
}

export function encodeCursor(binding: CursorBinding): string {
  return Buffer.from(JSON.stringify({ o: binding.offset, a: binding.accountId, k: binding.target.kind, l: binding.target.id, s: binding.search }), "utf8").toString("base64url");
}

const cursorString = (value: unknown, max: number, allowEmpty: boolean): value is string =>
  typeof value === "string" && (allowEmpty || value.length > 0) && value.length <= max;

/** Strict, canonical decode: bounded base64url, bounded JSON bytes, bounded offset and bounded
 *  binding strings, then a re-encode equality check so no two spellings share one cursor. */
export function decodeCursor(cursor: unknown): CursorBinding {
  if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > CURSOR_MAX) throw invalid("The media-server paging cursor is malformed.");
  const json = Buffer.from(cursor, "base64url");
  if (json.length === 0 || json.length > CURSOR_JSON_BYTES_MAX) throw invalid("The media-server paging cursor is malformed.");
  let parsed: unknown;
  try { parsed = JSON.parse(json.toString("utf8")); }
  catch { throw invalid("The media-server paging cursor is malformed."); }
  if (typeof parsed !== "object" || parsed === null) throw invalid("The media-server paging cursor is malformed.");
  const { o, a, k, l, s } = parsed as Record<string, unknown>;
  if (typeof o !== "number" || !Number.isSafeInteger(o) || o < 0 || o > CURSOR_OFFSET_MAX
    || !cursorString(a, MEDIA_SERVER_LIMITS.upstreamId, false)
    || (k !== "library" && k !== "item")
    || !cursorString(l, MEDIA_SERVER_LIMITS.upstreamId, false)
    || !cursorString(s, SEARCH_MAX, true)) {
    throw invalid("The media-server paging cursor is malformed.");
  }
  const decoded: CursorBinding = { offset: o, accountId: a, target: { kind: k, id: l }, search: s };
  if (encodeCursor(decoded) !== cursor) throw invalid("The media-server paging cursor is not canonical.");
  return decoded;
}

/** A directory cursor binds the whole query identity -- account, parent, mode, type, search and
 *  the sort pair, the season and the initial total -- so a cursor from one listing can never be
 *  replayed against another, and a continuation can report the same stable total. */
interface DirectoryCursorBinding {
  o: number;
  a: string;
  k: ProviderTarget["kind"];
  p: string;
  m: string;
  t: string;
  q: string;
  s: string;
  r: string;
  i: string;
  /** The search type set, or "" for an ordinary browse. */
  y: string;
  n: number;
}

const encodeDirectoryCursor = (binding: DirectoryCursorBinding): string =>
  Buffer.from(JSON.stringify(binding), "utf8").toString("base64url");

function decodeDirectoryCursor(cursor: unknown): DirectoryCursorBinding {
  if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > CURSOR_MAX) throw invalid("The media-server paging cursor is malformed.");
  const json = Buffer.from(cursor, "base64url");
  if (json.length === 0 || json.length > CURSOR_JSON_BYTES_MAX) throw invalid("The media-server paging cursor is malformed.");
  let parsed: unknown;
  try { parsed = JSON.parse(json.toString("utf8")); }
  catch { throw invalid("The media-server paging cursor is malformed."); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalid("The media-server paging cursor is malformed.");
  const { o, a, k, p, m, t, q, s, r, i, y, n } = parsed as Record<string, unknown>;
  if (typeof o !== "number" || !Number.isSafeInteger(o) || o < 0 || o > CURSOR_OFFSET_MAX
    || !cursorString(a, MEDIA_SERVER_LIMITS.upstreamId, false)
    || (k !== "library" && k !== "item")
    || !cursorString(p, MEDIA_SERVER_LIMITS.upstreamId, false)
    || !cursorString(m, 16, false)
    || !cursorString(t, 32, true)
    || !cursorString(q, SEARCH_MAX, true)
    || !cursorString(s, 16, false)
    || !cursorString(r, 16, false)
    || !cursorString(i, 16, true)
    || !cursorString(y, 16, true)
    || typeof n !== "number" || !Number.isSafeInteger(n) || n < 0 || n > CURSOR_OFFSET_MAX) {
    throw invalid("The media-server paging cursor is malformed.");
  }
  const decoded: DirectoryCursorBinding = { o, a, k, p, m, t, q, s, r, i, y, n };
  if (encodeDirectoryCursor(decoded) !== cursor) throw invalid("The media-server paging cursor is not canonical.");
  return decoded;
}

/** A source is an ordinary safe file only when it is a local file that carries none of the
 *  remote, infinite, opening/closing or live markers. A marker present as anything other than
 *  an explicit `false` (a truthy string, say) is kept out rather than trusted. */
const UNSAFE_FLAGS = ["IsRemote", "IsInfiniteStream", "RequiresOpening", "RequiresClosing"];
function isPlainFile(source: Record<string, unknown>): boolean {
  for (const field of UNSAFE_FLAGS) {
    const value = source[field];
    if (value !== undefined && value !== false) return false;
  }
  return true;
}

const isHlsOrSegmented = (source: Record<string, unknown>): boolean =>
  [source.Protocol, source.Container, source.Path].some((value) => typeof value === "string" && /hls|m3u8/i.test(value));

function playbackInfoSource(raw: unknown): ProviderPlaybackSource | undefined {
  const source = asObject(raw, "The playback media-source entry");
  const id = requiredString(source.Id, MEDIA_SERVER_LIMITS.upstreamId, "media-source id");
  const support = (field: "SupportsDirectPlay" | "SupportsDirectStream" | "SupportsTranscoding"): boolean => {
    const value = source[field];
    if (value === undefined) return false;
    if (typeof value !== "boolean") throw invalidResponse(`The media-server ${field} field is not a boolean.`);
    return value;
  };
  const supportsDirectPlay = support("SupportsDirectPlay");
  const supportsDirectStream = support("SupportsDirectStream");
  const supportsTranscoding = support("SupportsTranscoding");
  let bitrate: number | undefined;
  if (source.Bitrate !== undefined) {
    if (typeof source.Bitrate !== "number" || !Number.isSafeInteger(source.Bitrate) || source.Bitrate < 0) {
      throw invalidResponse("The media-server media-source bitrate is malformed.");
    }
    if (source.Bitrate > 0) bitrate = source.Bitrate;
  }
  if (source.Protocol !== "File" || isHlsOrSegmented(source) || !isPlainFile(source)) return undefined;
  if (source.LiveStreamId !== undefined && source.LiveStreamId !== null && source.LiveStreamId !== "") return undefined;
  return {
    id,
    ...(bitrate === undefined ? {} : { bitrate }),
    supportsDirectPlay,
    supportsDirectStream,
    supportsTranscoding,
  };
}

function createJellyfinCompatibleProvider(kind: MediaServerKind, transport: MediaServerTransport): MediaServerProvider {
  async function verifyIdentity(signal?: AbortSignal): Promise<{ serverId: string; version: string }> {
    const info = asObject(await transport.requestJson("info", {}, undefined, signal), "The media-server identity");
    return {
      serverId: requiredString(info.Id, MEDIA_SERVER_LIMITS.upstreamId, "server id"),
      version: requiredString(info.Version, 128, "version"),
    };
  }

  async function authenticate(username: string, password: string, signal?: AbortSignal): Promise<{ serverId: string; accountId: string; token: string }> {
    if (typeof username !== "string" || typeof password !== "string") throw invalid("The media-server credentials are malformed.");
    const identity = await verifyIdentity(signal);
    const result = asObject(await transport.requestJson("login", { username, password }, undefined, signal), "The authentication response");
    const user = asObject(result.User, "The authentication response user");
    const accountId = requiredString(user.Id, MEDIA_SERVER_LIMITS.upstreamId, "account id");
    if (user.ServerId !== undefined && requiredString(user.ServerId, MEDIA_SERVER_LIMITS.upstreamId, "server id") !== identity.serverId) {
      throw invalidResponse("The server identity changed during authentication.");
    }
    if (typeof result.AccessToken !== "string") throw invalidResponse("The authentication response has no token.");
    return { serverId: identity.serverId, accountId, token: validateMediaServerToken(result.AccessToken) };
  }

  async function logout(token: string, signal?: AbortSignal): Promise<void> {
    await transport.requestJson("logout", {}, token, signal);
  }

  async function currentAccount(token: string, accountId: string, signal?: AbortSignal): Promise<{ accountId: string; policy: RemoteAccountPolicy }> {
    const user = asObject(await transport.requestJson("user", { userId: accountId }, token, signal), "The account response");
    if (user.Id !== accountId) throw invalidResponse("The account response is for another user.");
    const policy = asObject(user.Policy, "The account policy");
    const contentDownloading = optionalBool(policy.EnableContentDownloading, "EnableContentDownloading");
    const limits = accountLimits(policy);
    return {
      accountId,
      policy: {
        disabled: requiredBool(policy.IsDisabled, "IsDisabled"),
        mediaPlayback: requiredBool(policy.EnableMediaPlayback, "EnableMediaPlayback"),
        ...(contentDownloading === undefined ? {} : { contentDownloading }),
        allFolders: requiredBool(policy.EnableAllFolders, "EnableAllFolders"),
        folderIds: requiredStringArray(policy.EnabledFolders, "EnabledFolders"),
        hasAdditionalRestrictions: hasAdditionalRestrictions(policy),
        ...limits,
      },
    };
  }

  async function listLibraries(token: string, accountId: string, signal?: AbortSignal): Promise<ProviderLibrary[]> {
    const response = asObject(await transport.requestJson("views", { userId: accountId }, token, signal), "The library view response");
    if (!Array.isArray(response.Items)) throw invalidResponse("The library view response has no item array.");
    if (response.Items.length > LIBRARIES_MAX) throw invalidResponse("The library view response has too many entries.");
    const libraries: ProviderLibrary[] = [];
    for (const raw of response.Items) {
      const item = asObject(raw, "The library view entry");
      const type = libraryType(item);
      if (!type) continue;
      const library: ProviderLibrary = {
        id: requiredString(item.Id, MEDIA_SERVER_LIMITS.upstreamId, "library id"),
        name: requiredString(item.Name, MEDIA_SERVER_LIMITS.name, "library name"),
        type,
      };
      const tag = readPrimaryTag(item.ImageTags);
      if (tag !== undefined) library.primaryImageTag = tag;
      libraries.push(library);
    }
    return libraries;
  }

  async function pageItems(
    token: string,
    accountId: string,
    target: ProviderTarget,
    _library: ProviderLibraryScope,
    /** `offset` reads a page at a known position without a cursor, so a caller that already knows
     *  the total can read the remaining pages side by side. It never comes with a cursor. */
    options: { cursor?: string; offset?: number; limit?: number; search?: string; includeItemTypes?: typeof SHUFFLE_ITEM_TYPES | typeof MOVIE_ITEM_TYPES } = {},
    signal?: AbortSignal,
  ): Promise<ProviderPage> {
    targetId(target);
    const limit = options.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw invalid("The media-server page limit is out of range.");
    const search = options.search;
    if (search !== undefined && (typeof search !== "string" || search.length === 0 || search.length > SEARCH_MAX)) throw invalid("The media-server search term is not allowed.");
    const itemTypes = options.includeItemTypes ?? "Movie,Series,Season,Episode,MusicVideo";
    if (itemTypes !== "Movie,Series,Season,Episode,MusicVideo" && itemTypes !== SHUFFLE_ITEM_TYPES && itemTypes !== MOVIE_ITEM_TYPES) {
      throw invalid("The media-server item types are not allowed.");
    }
    let offset = 0;
    if (options.offset !== undefined) {
      if (options.cursor !== undefined || !Number.isSafeInteger(options.offset) || options.offset < 0 || options.offset > CURSOR_OFFSET_MAX) {
        throw invalid("The media-server page offset is out of range.");
      }
      offset = options.offset;
    }
    if (options.cursor !== undefined) {
      const decoded = decodeCursor(options.cursor);
      if (decoded.accountId !== accountId || decoded.target.kind !== target.kind || decoded.target.id !== target.id || decoded.search !== (search ?? "")) {
        throw invalid("The media-server paging cursor does not belong to this query.");
      }
      offset = decoded.offset;
    }
    const args = {
      userId: accountId,
      parentId: target.id,
      includeItemTypes: itemTypes,
      startIndex: offset,
      limit,
      ...(search !== undefined ? { searchTerm: search } : {}),
    };
    const response = asObject(await transport.requestJson("items", args, token, signal), "The item page response");
    if (!Array.isArray(response.Items)) throw invalidResponse("The item page response has no item array.");
    const reported = response.TotalRecordCount;
    if (typeof reported !== "number" || !Number.isSafeInteger(reported) || reported < 0 || reported > CURSOR_OFFSET_MAX) throw invalidResponse("The item page response has no supported total.");
    const items = response.Items.map((raw) => providerItem(raw));
    if (items.length > limit) throw invalidResponse("The item page returned more items than requested.");
    const open = search !== undefined && offset + items.length > reported;
    const total = open ? offset + items.length : reported;
    if (!open && (offset + items.length > total || (items.length === 0 && offset < total))) {
      throw invalidResponse("The item page is inconsistent with its total.");
    }
    const page: ProviderPage = { items, total };
    if (items.length > 0 && (open ? items.length === limit : offset + items.length < total)) {
      page.cursor = encodeCursor({ offset: offset + items.length, accountId, target, search: search ?? "" });
    }
    return page;
  }

  /** One page of a native browse: a folder's children (folders mode) or a library's titles
   *  (titles mode). It reads exactly one provider page and never walks a cursor itself. */
  async function pageDirectory(
    token: string,
    accountId: string,
    target: ProviderTarget,
    _library: ProviderLibraryScope,
    options: ProviderDirectoryOptions,
    signal?: AbortSignal,
  ): Promise<ProviderPage> {
    targetId(target);
    const mode = options?.mode;
    if (mode !== "folders" && mode !== "titles") throw invalid("The media-server browse mode is not supported.");
    const limit = options.limit ?? DIRECTORY_LIMIT_DEFAULT;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw invalid("The media-server page limit is out of range.");
    const search = options.search;
    if (search !== undefined && (typeof search !== "string" || search.length === 0 || search.length > SEARCH_MAX)) {
      throw invalid("The media-server search term is not allowed.");
    }
    const type = options.type;
    if (type !== undefined && !DIRECTORY_ITEM_TYPE_NAMES.has(type)) throw invalid("The media-server item type is not supported.");
    const searchTypes = options.searchTypes;
    if (
      searchTypes !== undefined
      && searchTypes !== "movie"
      && searchTypes !== "series"
      && searchTypes !== "all"
    ) {
      throw invalid("The media-server search type set is not supported.");
    }
    if (searchTypes !== undefined && mode !== "titles") {
      throw invalid("A media-server search must use titles mode.");
    }
    if (searchTypes !== undefined && type !== undefined) {
      throw invalid("A media-server search cannot also name one item type.");
    }
    const sort: ProviderSort = searchTypes === undefined ? (options.sort ?? "name") : "name";
    if (!PROVIDER_SORTS.includes(sort)) throw invalid("The media-server sort is not supported.");
    const order: ProviderOrder = searchTypes === undefined ? (options.order ?? "asc") : "asc";
    if (!PROVIDER_ORDERS.includes(order)) throw invalid("The media-server order is not supported.");
    const season = options.season;
    if (season !== undefined && (typeof season !== "number" || !Number.isSafeInteger(season) || season < 0 || season > SEASON_MAX)) {
      throw invalid("The media-server season is out of range.");
    }
    const seasonKey = season === undefined ? "" : String(season);
    // The first page carries the count; a continuation reuses the total sealed into the cursor
    // instead, so a server that omits `TotalRecordCount` when the count is off cannot make the
    // public total shrink between pages.
    const continuation = options.cursor !== undefined;
    let offset = 0;
    let storedTotal = 0;
    if (continuation) {
      const decoded = decodeDirectoryCursor(options.cursor);
      if (decoded.a !== accountId || decoded.k !== target.kind || decoded.p !== target.id || decoded.m !== mode || decoded.t !== (type ?? "")
        || decoded.q !== (search ?? "") || decoded.s !== sort || decoded.r !== order || decoded.i !== seasonKey
        || decoded.y !== (searchTypes ?? "")) {
        throw invalid("The media-server paging cursor does not belong to this query.");
      }
      offset = decoded.o;
      storedTotal = decoded.n;
    }
    const filteredTypes = type === "movie" ? "Movie,MusicVideo" : type === "series" && mode === "folders"
      ? "Series,Season,Episode" : type === undefined ? undefined : DIRECTORY_ITEM_TYPE_NAMES.get(type);
    // A music video is listed as a film the way title browse lists it: a library of clips that
    // carry no film metadata must still answer a search for their names.
    const includeItemTypes = searchTypes === "movie"
      ? "Movie,MusicVideo"
      : searchTypes === "series"
        ? "Series,Episode"
        : searchTypes === "all"
          ? "Movie,MusicVideo,Series,Episode,Folder"
          : filteredTypes === undefined
            ? mode === "folders" ? DIRECTORY_FOLDER_TYPES : DIRECTORY_TITLE_TYPES
            : mode === "folders" ? `Folder,${filteredTypes}` : filteredTypes;
    const args = {
      userId: accountId,
      parentId: target.id,
      includeItemTypes,
      // A filter in a folder looks through everything beneath it, not only its own children.
      recursive: mode === "titles" || search !== undefined,
      sortBy: type === "episode" && sort === "name" ? "ParentIndexNumber,IndexNumber,SortName" : SORT_BY[sort],
      sortOrder: SORT_ORDER[order],
      startIndex: offset,
      limit,
      enableTotalRecordCount: !continuation,
      ...(season !== undefined ? { parentIndexNumber: season } : {}),
      ...(search !== undefined ? { searchTerm: search } : {}),
      ...(options.overviews ? { overviews: true } : {}),
    };
    const response = asObject(await transport.requestJson("directory", args, token, signal), "The browse response");
    if (!Array.isArray(response.Items)) throw invalidResponse("The browse response has no item array.");
    let reported: number;
    if (continuation) {
      reported = storedTotal;
    } else {
      reported = response.TotalRecordCount as number;
      if (typeof reported !== "number" || !Number.isSafeInteger(reported) || reported < 0 || reported > CURSOR_OFFSET_MAX) {
        throw invalidResponse("The browse response has no supported total.");
      }
    }
    const items = response.Items.map((raw) => providerItem(raw));
    if (items.length > limit) throw invalidResponse("The browse page returned more items than requested.");
    // Emby answers a search with its matches and a total of 0. Such a total is unknown rather than
    // wrong: the count is what has arrived so far, and a full page means there may be another.
    const open = search !== undefined && offset + items.length > reported;
    const total = open ? offset + items.length : reported;
    if (!open && (offset + items.length > total || (items.length === 0 && offset < total))) {
      throw invalidResponse("The browse page is inconsistent with its total.");
    }
    const page: ProviderPage = { items, total };
    if (items.length > 0 && (open ? items.length === limit : offset + items.length < total)) {
      page.cursor = encodeDirectoryCursor({ o: offset + items.length, a: accountId, k: target.kind, p: target.id, m: mode, t: type ?? "", q: search ?? "", s: sort, r: order, i: seasonKey, y: searchTypes ?? "", n: total });
    }
    return page;
  }

  async function rawDetail(token: string, accountId: string, itemId: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const raw = asObject(await transport.requestJson("detail", { userId: accountId, itemId }, token, signal), "The media-server item");
    if (raw.Id !== itemId) throw invalidResponse("The media-server detail response is for another item.");
    return raw;
  }

  async function detail(token: string, accountId: string, itemId: string, signal?: AbortSignal): Promise<ProviderItem> {
    return providerItem(await rawDetail(token, accountId, itemId, signal));
  }

  /** The catalogue ids a match may use, most specific first, and the shape each one must have
   *  before it can name a provider filter. Anything else is skipped rather than sent upstream. */
  const MATCH_ID_PATTERNS: ReadonlyArray<readonly ["imdb" | "tmdb" | "tvdb", RegExp]> = [
    ["imdb", /^tt[0-9]{1,12}$/],
    ["tmdb", /^[1-9][0-9]{0,11}$/],
    ["tvdb", /^[1-9][0-9]{0,11}$/],
  ];

  /** One bounded list query scoped to the library, then a local exact-id check. Emby answers an
   *  exact `AnyProviderIdEquals` filter. Jellyfin 12.2 ignores that parameter, so it answers a
   *  documented `Has<Name>Id` page narrowed by the caller's title; a legacy caller that omits the
   *  title gets that same single page, which the local check narrows but never treats as
   *  exhaustive. Either way the returned rows are the only candidates and each is verified here. */
  async function findByProviderIds(
    token: string,
    accountId: string,
    target: ProviderTarget,
    _library: ProviderLibraryScope,
    ids: { imdb?: string; tmdb?: string; tvdb?: string },
    type: "movie" | "series",
    nameHint?: string,
    signal?: AbortSignal,
  ): Promise<ProviderItem[]> {
    targetId(target);
    if (type !== "movie" && type !== "series") throw invalid("The media-server match type is not supported.");
    let providerName: "imdb" | "tmdb" | "tvdb" | undefined;
    let providerId: string | undefined;
    for (const [name, pattern] of MATCH_ID_PATTERNS) {
      const value = ids?.[name];
      if (typeof value !== "string" || !pattern.test(value)) continue;
      providerName = name;
      providerId = name === "imdb" ? value.toLowerCase() : value;
      break;
    }
    if (providerName === undefined || providerId === undefined) return [];
    if (nameHint !== undefined && (typeof nameHint !== "string" || nameHint.length === 0 || nameHint.length > SEARCH_MAX)) {
      throw invalid("The media-server match name is not allowed.");
    }
    const response = asObject(await transport.requestJson("match", {
      userId: accountId,
      parentId: target.id,
      provider: kind,
      providerName,
      providerId,
      includeItemTypes: type === "movie" ? "Movie" : "Series",
      limit: MATCH_LIMIT,
      ...(nameHint !== undefined ? { searchTerm: nameHint } : {}),
    }, token, signal), "The match response");
    if (!Array.isArray(response.Items)) throw invalidResponse("The match response has no item array.");
    if (response.Items.length > MATCH_LIMIT) throw invalidResponse("The match response returned too many items.");
    const matched = providerName;
    const wanted = providerId;
    return response.Items.map((raw) => providerItem(raw)).filter((item) => item.providerIds[matched] === wanted);
  }

  async function titlesWithPerson(
    token: string,
    accountId: string,
    target: ProviderTarget,
    name: string,
    signal?: AbortSignal,
  ): Promise<ProviderItem[]> {
    targetId(target);
    if (typeof name !== "string" || name.trim().length === 0 || name.length > SEARCH_MAX) {
      throw invalid("The media-server person name is not allowed.");
    }
    const wanted = personName(name);
    const people = asObject(await transport.requestJson("persons", {
      userId: accountId,
      searchTerm: name.trim().replace(/\s+/gu, " "),
      limit: PERSON_SEARCH_LIMIT,
    }, token, signal), "The person response");
    if (!Array.isArray(people.Items)) throw invalidResponse("The person response has no item array.");
    if (people.Items.length > PERSON_SEARCH_LIMIT) throw invalidResponse("The person response returned too many people.");
    // The search matches parts of names; only the same name counts, so a search for one person
    // never lends the titles of a longer name that contains it.
    const personIds = people.Items
      .map((raw) => asObject(raw, "The person entry"))
      .filter((person) => typeof person.Name === "string" && personName(person.Name) === wanted)
      .map((person) => requiredString(person.Id, MEDIA_SERVER_LIMITS.upstreamId, "person id"))
      .filter((id) => !id.includes(","))
      .slice(0, PERSON_IDS_MAX);
    if (personIds.length === 0) return [];
    const response = asObject(await transport.requestJson("personItems", {
      userId: accountId,
      parentId: target.id,
      personIds,
      limit: MATCH_LIMIT,
    }, token, signal), "The person title response");
    if (!Array.isArray(response.Items)) throw invalidResponse("The person title response has no item array.");
    if (response.Items.length > MATCH_LIMIT) throw invalidResponse("The person title response returned too many items.");
    return response.Items.map((raw) => providerItem(raw)).filter((item) => item.type === "movie" || item.type === "series");
  }

  async function ancestors(token: string, accountId: string, itemId: string, signal?: AbortSignal): Promise<string[]> {
    const response = await transport.requestJson("ancestors", { itemId, userId: accountId }, token, signal);
    if (!Array.isArray(response)) throw invalidResponse("The ancestor response is not an array.");
    if (response.length > ANCESTORS_MAX) throw invalidResponse("The ancestor response has too many entries.");
    return response.map((raw) => requiredString(asObject(raw, "The ancestor entry").Id, MEDIA_SERVER_LIMITS.upstreamId, "item id"));
  }

  /** Emby names a version by the file name with its folder's name cut off the front, so
   *  `Avatar/Avatar.2009.720p.mkv` arrives as `.2009.720p`. Such a stump gets the whole file name back. */
  function versionName(name: string | undefined, sourcePath: unknown): string | undefined {
    if (name === undefined || /^[\p{L}\p{N}]/u.test(name) || typeof sourcePath !== "string") return name;
    const file = sourcePath.split(/[\\/]/).pop() ?? "";
    const dot = file.lastIndexOf(".");
    const stem = dot > 0 ? file.slice(0, dot) : file;
    return stem.length > name.length && stem.endsWith(name) && stem.length <= MEDIA_SERVER_LIMITS.name ? stem : name;
  }

  async function versions(token: string, accountId: string, itemId: string, signal?: AbortSignal): Promise<ProviderVersion[]> {
    const response = asObject(await transport.requestJson("versions", { itemId, userId: accountId }, token, signal), "The version response");
    if (!Array.isArray(response.MediaSources)) throw invalidResponse("The version response has no media-source array.");
    if (response.MediaSources.length > VERSIONS_MAX) throw invalidResponse("The version response has too many entries.");
    const versions: ProviderVersion[] = [];
    for (const raw of response.MediaSources) {
      const source = asObject(raw, "The media-source entry");
      if (source.Protocol !== "File") continue;
      if (isHlsOrSegmented(source)) continue;
      if (!isPlainFile(source)) continue;
      if (source.LiveStreamId !== undefined && source.LiveStreamId !== null && source.LiveStreamId !== "") continue;
      const version: ProviderVersion = { id: requiredString(source.Id, MEDIA_SERVER_LIMITS.upstreamId, "version id") };
      const name = versionName(optionalString(source.Name, MEDIA_SERVER_LIMITS.name), source.Path);
      if (name !== undefined) version.name = name;
      const container = optionalString(source.Container, 64);
      if (container !== undefined) version.container = container;
      if (containerExtension(container) === undefined) {
        const extension = nameExtension(source.Path);
        if (extension) version.container = extension.slice(1);
      }
      const size = optionalSafeInt(source.Size);
      if (size !== undefined) version.size = size;
      const durationTicks = optionalSafeInt(source.RunTimeTicks);
      if (durationTicks !== undefined) version.durationTicks = durationTicks;
      const bitrate = optionalSafeInt(source.Bitrate);
      if (bitrate !== undefined && bitrate > 0) version.bitrate = bitrate;
      Object.assign(version, readMediaStreamFacts(source));
      const externalSubtitles = readExternalSubtitles(source);
      if (externalSubtitles.length) version.externalSubtitles = externalSubtitles;
      versions.push(version);
    }
    return versions;
  }

  async function playbackInfo(
    token: string,
    accountId: string,
    itemId: string,
    options: {
      mediaSourceId?: string;
      maxStreamingBitrate?: number;
      isPlayback: boolean;
    },
    signal?: AbortSignal,
  ): Promise<ProviderPlaybackInfo> {
    const response = asObject(await transport.requestJson("playbackInfo", {
      userId: accountId,
      itemId,
      ...(options.mediaSourceId === undefined ? {} : { mediaSourceId: options.mediaSourceId }),
      ...(options.maxStreamingBitrate === undefined ? {} : { maxStreamingBitrate: options.maxStreamingBitrate }),
      isPlayback: options.isPlayback,
    }, token, signal), "The playback-info response");
    const rawError = response.ErrorCode;
    if (rawError !== undefined) {
      if (typeof rawError !== "string" || !PLAYBACK_ERROR_CODES.has(rawError as NonNullable<ProviderPlaybackInfo["errorCode"]>)) {
        throw invalidResponse("The media-server playback error code is not supported.");
      }
      const errorCode = rawError as NonNullable<ProviderPlaybackInfo["errorCode"]>;
      if (errorCode === "RateLimitExceeded") transport.noteRateLimit();
      return { mediaSources: [], errorCode };
    }
    let playSessionId: string | undefined;
    if (response.PlaySessionId !== undefined) {
      if (typeof response.PlaySessionId !== "string" || !PLAY_SESSION_ID.test(response.PlaySessionId)) {
        throw invalidResponse("The media-server playback session id is malformed.");
      }
      playSessionId = response.PlaySessionId;
    }
    let mediaSources: ProviderPlaybackSource[] = [];
    if (response.MediaSources !== undefined) {
      if (!Array.isArray(response.MediaSources)) throw invalidResponse("The playback-info response has no media-source array.");
      if (response.MediaSources.length > VERSIONS_MAX) throw invalidResponse("The playback-info response has too many media sources.");
      mediaSources = response.MediaSources.flatMap((source) => {
        const parsed = playbackInfoSource(source);
        return parsed === undefined ? [] : [parsed];
      });
    }
    return {
      mediaSources,
      ...(playSessionId === undefined ? {} : { playSessionId }),
    };
  }

  async function reportPlayback(token: string, itemId: string, report: ProviderPlaybackReport, signal?: AbortSignal): Promise<void> {
    if (report.kind === "playing") {
      await transport.requestJson("playing", {
        itemId,
        mediaSourceId: report.mediaSourceId,
        playSessionId: report.playSessionId,
        positionTicks: report.positionTicks,
        isPaused: report.isPaused,
      }, token, signal);
      return;
    }
    if (report.kind === "progress") {
      await transport.requestJson("playingProgress", {
        itemId,
        mediaSourceId: report.mediaSourceId,
        playSessionId: report.playSessionId,
        positionTicks: report.positionTicks,
        isPaused: report.isPaused,
        ...(report.eventName === undefined ? {} : { eventName: report.eventName }),
      }, token, signal);
      return;
    }
    await transport.requestJson("playingStopped", {
      itemId,
      mediaSourceId: report.mediaSourceId,
      playSessionId: report.playSessionId,
      positionTicks: report.positionTicks,
    }, token, signal);
  }

  async function inLibrary(token: string, accountId: string, itemId: string, library: ProviderLibraryScope, signal?: AbortSignal): Promise<boolean> {
    return (await ancestors(token, accountId, itemId, signal)).includes(library.remoteId);
  }

  interface PlaceRow { id: string; name: string; year?: number; type?: string; path?: string; parentId?: string; versions: number; ids: ReturnType<typeof readProviderIds> }

  async function places(token: string, accountId: string, parentId: string, rows: "titles" | "episodes" | "all", max: number, signal?: AbortSignal): Promise<{ rows: PlaceRow[]; total: number }> {
    const found: PlaceRow[] = [];
    for (let startIndex = 0; ;) {
      const page = asObject(await transport.requestJson("places", { userId: accountId, parentId, rows, startIndex, limit: PLACES_PAGE }, token, signal), "The media-server row page");
      if (!Array.isArray(page.Items) || page.Items.length > PLACES_PAGE) throw invalidResponse("The media-server row page has no usable item array.");
      const total = optionalSafeInt(page.TotalRecordCount);
      if (total === undefined) throw deletionUnclear();
      for (const raw of page.Items) {
        const row = asObject(raw, "The media-server row");
        if (row.LocationType === "Virtual") continue;
        found.push({
          id: requiredString(row.Id, MEDIA_SERVER_LIMITS.upstreamId, "item id"),
          name: optionalString(row.Name, MEDIA_SERVER_LIMITS.name) ?? "",
          year: optionalSafeInt(row.ProductionYear),
          type: optionalString(row.Type, 64),
          path: optionalString(row.Path, REMOTE_PATH_MAX),
          parentId: optionalString(row.ParentId, MEDIA_SERVER_LIMITS.upstreamId),
          versions: Math.max(1, optionalSafeInt(row.MediaSourceCount) ?? 1),
          ids: readProviderIds(row.ProviderIds),
        });
      }
      startIndex += page.Items.length;
      if (startIndex >= max || startIndex >= total) return { rows: found, total: Math.max(total, startIndex) };
      if (!page.Items.length) throw deletionUnclear();
    }
  }

  async function changeRights(token: string, accountId: string, signal?: AbortSignal): Promise<ChangeRights> {
    const user = asObject(await transport.requestJson("user", { userId: accountId }, token, signal), "The account response");
    if (user.Id !== accountId) throw invalidResponse("The account response is for another user.");
    const policy = asObject(user.Policy, "The account policy");
    const administrator = policy.IsAdministrator === true;
    return {
      delete: policy.EnableContentDeletion === true ? "all"
        : Array.isArray(policy.EnableContentDeletionFromFolders) && policy.EnableContentDeletionFromFolders.length > 0 ? "some" : "none",
      identify: administrator,
      refresh: administrator || kind === "emby",
    };
  }

  /** The places Emby says it would take. It answers 400 where the account may not delete. */
  async function namedPlaces(token: string, itemId: string, signal?: AbortSignal): Promise<string[]> {
    let answer: Record<string, unknown>;
    try { answer = asObject(await transport.requestJson("deleteInfo", { itemId }, token, signal), "The delete-info response"); }
    catch (error) {
      if (error instanceof MediaServerError && (error.status === 400 || error.status === 403)) throw deletionNotAllowed();
      throw error;
    }
    if (!Array.isArray(answer.Paths) || answer.Paths.length === 0 || answer.Paths.length > VERSIONS_MAX) throw deletionUnclear();
    return answer.Paths.map((path) => requiredString(path, REMOTE_PATH_MAX, "path"));
  }

  /** Both servers delete the whole folder of a film that has one to itself, and a film also has
   *  it to itself when the others lie in folders inside it. Those others would go too, although
   *  the server lists them as titles of their own, so such a delete is refused. */
  async function deletion(token: string, accountId: string, itemId: string, signal?: AbortSignal): Promise<ProviderDeletion> {
    const raw = await rawDetail(token, accountId, itemId, signal);
    const item = providerItem(raw);
    if (item.type === "folder") throw invalid("A folder of the media server cannot be deleted.");
    if (raw.CanDelete !== true) throw deletionNotAllowed();
    const own = optionalString(raw.Path, REMOTE_PATH_MAX);
    if (own === undefined) throw deletionUnclear();
    const named = kind === "emby" ? await namedPlaces(token, itemId, signal) : undefined;

    if (item.type === "season" || item.type === "series") {
      if (named && !(named.length === 1 && samePlace(named[0]!, own))) throw deletionUnclear();
      const episodesOf = async (id: string) => {
        const { rows, total } = await places(token, accountId, id, "episodes", DELETE_EPISODES_MAX, signal);
        if (!rows.length || total > DELETE_EPISODES_MAX || rows.some((row) => row.path === undefined)) throw deletionUnclear();
        return rows;
      };
      const held = await episodesOf(itemId);
      if (item.type === "season") {
        const series = item.seriesId === undefined ? undefined : await rawDetail(token, accountId, item.seriesId, signal);
        const home = optionalString(series?.Path, REMOTE_PATH_MAX);
        if (home === undefined || !insidePlace(own, home)) throw deletionUnclear();
        const ids = new Set(held.map((row) => row.id));
        if ((await episodesOf(item.seriesId!)).some((row) => !ids.has(row.id) && insidePlace(row.path!, own))) throw deletionShared();
      }
      // A series put together from several folders loses only one of them.
      if (held.some((row) => !insidePlace(row.path!, own))) throw deletionUnclear();
      return {
        item, folder: own, files: [], episodeIds: held.map((row) => row.id),
        versions: held.reduce((sum, row) => sum + row.versions, 0),
        stamp: [own, ...held.map((row) => `${row.id}\u0000${row.path}\u0000${row.versions}`).sort()],
      };
    }

    const sources = Array.isArray(raw.MediaSources) ? raw.MediaSources : [];
    let files = [...new Set([own, ...sources.flatMap((source) => {
      const path = optionalString((source as { Path?: unknown } | null)?.Path, REMOTE_PATH_MAX);
      return path === undefined ? [] : [path];
    })])];
    const disc = raw.VideoType === "Dvd" || raw.VideoType === "BluRay";
    const holds = (path: string) => files.some((file) => samePlace(file, path));
    const answer = (versions: number, folder?: string, alsoIds: string[] = []): ProviderDeletion => ({
      item, files, episodeIds: [], alsoIds, versions, ...(folder === undefined ? {} : { folder }), stamp: [folder ?? "", ...[...files].sort()],
    });
    const parentId = item.parentId;
    const parent = parentId === undefined ? undefined : await rawDetail(token, accountId, parentId, signal);
    const parentPath = optionalString(parent?.Path, REMOTE_PATH_MAX);
    const others = async () => {
      const { rows, total } = await places(token, accountId, parentId!, "all", PLACES_PAGE, signal);
      const beside = rows.filter((row) => row.id !== itemId);
      return {
        beside,
        rest: beside.filter((row) => !(row.path !== undefined && holds(row.path))),
        whole: total <= PLACES_PAGE && rows.every((row) => row.path !== undefined),
      };
    };
    const sameTitle = (row: PlaceRow) => row.type === raw.Type && (
      (["imdb", "tmdb", "tvdb"] as const).some((name) => row.ids[name] !== undefined && row.ids[name] === item.providerIds[name])
      || (item.type === "movie" && row.name === item.name && row.year === item.year));

    if (named) {
      // Emby shows films of the same title as versions of one, also those of other folders, which stay.
      files = files.filter((file) => file === own || named.some((path) => samePlace(path, file) || insidePlace(file, path)));
      if (!disc && named.every(holds)) return answer(files.length);
      const folder = named[0]!;
      if (named.length !== 1 || !(samePlace(own, folder) || insidePlace(own, folder))) throw deletionUnclear();
      if (samePlace(own, folder)) return answer(1, folder);
      if (parentPath === undefined || !samePlace(parentPath, folder)) throw deletionUnclear();
      const { beside, rest, whole } = await others();
      if (!whole) throw deletionUnclear();
      // Emby may list the versions of one film as films of their own; they go together.
      if (!rest.every(sameTitle)) throw deletionShared();
      return answer(files.length + rest.length, folder, beside.map((row) => row.id));
    }
    if (item.type === "episode") {
      if (disc) throw deletionUnclear();
      return answer(files.length);
    }
    if (disc) return answer(1, own);
    const home = remoteFolder(own);
    if (parentPath === undefined || !(samePlace(parentPath, home) || insidePlace(home, parentPath))) throw deletionUnclear();
    // Jellyfin folds a folder that holds one film into the film, so its parent is further up.
    if (!samePlace(parentPath, home)) return answer(files.length, home);
    const above = await transport.requestJson("ancestors", { itemId, userId: accountId }, token, signal);
    if (!Array.isArray(above)) throw invalidResponse("The ancestor response is not an array.");
    const nearest = (above[0] as { Type?: unknown } | undefined)?.Type;
    if (nearest === "CollectionFolder") return answer(files.length);
    if (nearest !== "Folder") throw deletionUnclear();
    const { rest, whole } = await others();
    if (rest.some((row) => row.path !== undefined && samePlace(remoteFolder(row.path), home))) return answer(files.length);
    if (!whole) throw deletionUnclear();
    if (rest.length) throw deletionShared();
    return answer(files.length, home);
  }

  /** The folders a library is made of are told to administrators only, so they are worked out
   *  from its titles. What cannot be worked out is an error, never a no. */
  async function libraryHolds(token: string, accountId: string, library: ProviderLibraryScope, paths: readonly string[], signal?: AbortSignal): Promise<boolean> {
    const { rows, total } = await places(token, accountId, library.remoteId, "titles", LIBRARY_TITLES_MAX, signal);
    const locations: string[] = [];
    for (const row of rows) {
      if (row.path === undefined) throw deletionUnclear();
      if (locations.some((location) => insidePlace(row.path!, location))) continue;
      if (locations.length >= LIBRARY_LOCATIONS_MAX) throw deletionUnclear();
      const above = await transport.requestJson("ancestors", { itemId: row.id, userId: accountId }, token, signal);
      if (!Array.isArray(above)) throw invalidResponse("The ancestor response is not an array.");
      const folders = above.filter((entry) => (entry as { Type?: unknown } | null)?.Type === "Folder");
      const top = optionalString((folders.at(-1) as { Path?: unknown } | undefined)?.Path, REMOTE_PATH_MAX);
      const location = folders.length
        ? top && remoteFolder(top)
        : row.parentId && optionalString((await rawDetail(token, accountId, row.parentId, signal)).Path, REMOTE_PATH_MAX);
      if (!location || !insidePlace(row.path, location)) throw deletionUnclear();
      if (paths.some((path) => placesMeet(path, location))) return true;
      locations.push(location);
    }
    if (!locations.length || total > LIBRARY_TITLES_MAX) throw deletionUnclear();
    return false;
  }

  async function deleteItem(token: string, itemId: string, signal?: AbortSignal): Promise<void> {
    await transport.requestJson("deleteItem", { itemId }, token, signal);
  }

  const filesOf = (raw: Record<string, unknown>): PlacedFile[] => {
    const type = raw.Type === "Episode" ? "episode" : raw.Type === "Movie" || raw.Type === "MusicVideo" ? "movie" : undefined;
    const itemId = optionalString(raw.Id, MEDIA_SERVER_LIMITS.upstreamId);
    if (type === undefined || itemId === undefined || raw.LocationType === "Virtual") return [];
    const seasonId = optionalString(raw.SeasonId, MEDIA_SERVER_LIMITS.upstreamId);
    const seriesId = optionalString(raw.SeriesId, MEDIA_SERVER_LIMITS.upstreamId);
    const shared = {
      itemId, type,
      ...(type === "episode" ? { number: `${optionalSafeInt(raw.ParentIndexNumber) ?? ""}x${optionalSafeInt(raw.IndexNumber) ?? ""}` } : {}),
      ...(seasonId === undefined ? {} : { seasonId }),
      ...(seriesId === undefined ? {} : { seriesId }),
    } satisfies Partial<PlacedFile>;
    const files = (Array.isArray(raw.MediaSources) ? raw.MediaSources : []).flatMap((source): PlacedFile[] => {
      const { Path, Size, Id } = (typeof source === "object" && source !== null ? source : {}) as Record<string, unknown>;
      const path = optionalString(Path, REMOTE_PATH_MAX);
      const size = optionalSafeInt(Size);
      const sourceId = optionalString(Id, MEDIA_SERVER_LIMITS.upstreamId);
      return path === undefined ? [] : [{ ...shared, path, ...(size === undefined ? {} : { size }), ...(sourceId === undefined ? {} : { sourceId }) }];
    });
    const own = optionalString(raw.Path, REMOTE_PATH_MAX);
    if (own === undefined) return files;
    // The item's own file comes first; the others are its versions.
    const first = files.find((file) => placeKey(file.path) === placeKey(own)) ?? { ...shared, path: own };
    return [first, ...files.filter((file) => file !== first)];
  };

  async function placedFiles(token: string, accountId: string, parentId: string, max: number, signal?: AbortSignal): Promise<PlacedFile[]> {
    const found: PlacedFile[] = [];
    for (let startIndex = 0; startIndex < max;) {
      const { files, rows, total } = await filesPage(token, accountId, parentId, startIndex, signal);
      found.push(...files);
      startIndex += rows;
      if (!rows || startIndex >= total) break;
    }
    return found;
  }

  async function filesPage(token: string, accountId: string, parentId: string, startIndex: number, signal?: AbortSignal): Promise<{ files: PlacedFile[]; rows: number; total: number }> {
    const page = asObject(await transport.requestJson("places", { userId: accountId, parentId, rows: "files", startIndex, limit: FILES_PAGE }, token, signal), "The media-server file page");
    if (!Array.isArray(page.Items) || page.Items.length > FILES_PAGE) throw invalidResponse("The media-server file page has no usable item array.");
    return {
      files: page.Items.flatMap((raw) => filesOf(asObject(raw, "The media-server file row"))),
      rows: page.Items.length, total: optionalSafeInt(page.TotalRecordCount) ?? 0,
    };
  }

  async function placement(token: string, accountId: string, itemId: string, signal?: AbortSignal): Promise<ProviderPlacement> {
    const raw = await rawDetail(token, accountId, itemId, signal);
    const item = providerItem(raw);
    if (item.type === "series") return { item, files: await placedFiles(token, accountId, itemId, DELETE_EPISODES_MAX, signal) };
    const files = filesOf(raw);
    if (item.type !== "episode" || item.seriesId === undefined) return { item, files };
    const own = new Set(files.map((file) => placeKey(file.path)));
    const beside = await placedFiles(token, accountId, item.seasonId ?? item.seriesId, DELETE_EPISODES_MAX, signal);
    return { item, files: [...files, ...beside.filter((file) => file.itemId !== itemId && own.has(placeKey(file.path)))] };
  }

  const placeSample = (token: string, accountId: string, library: ProviderLibraryScope, signal?: AbortSignal): Promise<PlacedFile[]> =>
    spreadSample(SAMPLE_PAGES, FILES_PAGE, async (start) => {
      const { files, total } = await filesPage(token, accountId, library.remoteId, start, signal);
      return { rows: files, total };
    });

  /** The files of a show that has just appeared. Jellyfin can list an identified show without its
   *  episodes until it reads the show once more, so it is asked to; the next look finds them. */
  async function showFiles(token: string, accountId: string, id: string, reread: boolean, signal?: AbortSignal): Promise<PlacedFile[]> {
    const files = await placedFiles(token, accountId, id, DELETE_EPISODES_MAX, signal);
    if (reread && !files.length) await refreshItem(token, id, signal).catch((error: unknown) => { if (!(error instanceof MediaServerError)) throw error; });
    return files;
  }

  async function findPlaced(token: string, accountId: string, library: ProviderLibraryScope, paths: readonly string[], hint: PlaceHint, signal?: AbortSignal): Promise<PlacedFile[]> {
    const wanted = new Set(paths.map(placeKey));
    const found = new Map<string, PlacedFile>();
    const take = (files: PlacedFile[]) => {
      for (const file of files) if (wanted.has(placeKey(file.path))) found.set(`${file.itemId}\u0000${placeKey(file.path)}`, file);
      return new Set([...found.values()].map((file) => placeKey(file.path))).size === wanted.size;
    };
    if (hint.seriesId !== undefined) {
      const files = await placedFiles(token, accountId, hint.seriesId, DELETE_EPISODES_MAX, signal)
        .catch((error: unknown) => { if (error instanceof MediaServerError && error.code === "not-found") return []; throw error; });
      if (take(files)) return [...found.values()];
    }
    for (let startIndex = 0; startIndex < FIND_TITLES_MAX;) {
      const page = asObject(await transport.requestJson("places", { userId: accountId, parentId: library.remoteId, rows: "titles", startIndex, limit: PLACES_PAGE }, token, signal), "The media-server row page");
      if (!Array.isArray(page.Items) || page.Items.length > PLACES_PAGE) throw invalidResponse("The media-server row page has no usable item array.");
      for (const raw of page.Items) {
        const row = asObject(raw, "The media-server row");
        const path = optionalString(row.Path, REMOTE_PATH_MAX);
        const id = optionalString(row.Id, MEDIA_SERVER_LIMITS.upstreamId);
        if (path === undefined || id === undefined) continue;
        const key = placeKey(path);
        const files = row.Type === "Series" ? [...wanted].some((place) => place.startsWith(`${key}/`)) && await showFiles(token, accountId, id, hint.reread === true, signal)
          : wanted.has(key) && filesOf(await rawDetail(token, accountId, id, signal));
        if (files && take(files)) return [...found.values()];
      }
      startIndex += page.Items.length;
      if (!page.Items.length || startIndex >= (optionalSafeInt(page.TotalRecordCount) ?? 0)) break;
    }
    return [...found.values()];
  }

  async function lookAgain(token: string, places: readonly PlaceToLook[], { gone }: { gone: boolean }, signal?: AbortSignal): Promise<void> {
    const paths = places.map((place) => place.path);
    for (let at = 0; at < paths.length; at += LOOK_PATHS_MAX) await transport.requestJson("lookAgain", { paths: paths.slice(at, at + LOOK_PATHS_MAX), gone }, token, signal);
  }

  async function searchMatches(token: string, item: { id: string; type: "movie" | "series" }, query: MatchQuery, signal?: AbortSignal): Promise<ProviderMatch[]> {
    const imdb = imdbNumber(query.title);
    const answer = await transport.requestJson("searchMatches", {
      itemId: item.id, type: item.type, ...(imdb === undefined ? { name: query.title, ...(query.year === undefined ? {} : { year: query.year }) } : { imdb }),
    }, token, signal);
    if (!Array.isArray(answer)) throw invalidResponse("The media-server title search is not an array.");
    return answer.flatMap((raw): ProviderMatch[] => {
      const row = asObject(raw, "The media-server title");
      const name = optionalString(row.Name, MEDIA_SERVER_LIMITS.name);
      const ids = Object.entries(typeof row.ProviderIds === "object" && row.ProviderIds !== null ? row.ProviderIds : {})
        .filter((entry): entry is [string, string] => MATCH_ID_NAME.test(entry[0]) && optionalString(entry[1], PROVIDER_ID_MAX) !== undefined)
        .slice(0, MATCH_IDS_MAX);
      if (name === undefined || !ids.length) return [];
      const year = optionalSafeInt(row.ProductionYear) ?? optionalSafeInt(Number(optionalString(row.PremiereDate, 64)?.slice(0, 4)));
      const overview = optionalString(row.Overview, 4096);
      const image = internetPicture(row.ImageUrl);
      const source = optionalString(row.SearchProviderName, 128);
      return [{
        name, ids: Object.fromEntries(ids),
        ...(year !== undefined && year >= 1800 && year <= 3000 ? { year } : {}),
        ...(overview === undefined ? {} : { overview }),
        ...(image === undefined ? {} : { image }),
        ...(source === undefined ? {} : { source }),
      }];
    });
  }

  async function applyMatch(token: string, itemId: string, match: ProviderMatch, signal?: AbortSignal): Promise<void> {
    await transport.requestJson("applyMatch", {
      itemId, name: match.name, ids: match.ids ?? {},
      ...(match.year === undefined ? {} : { year: match.year }),
      ...(match.image === undefined ? {} : { image: match.image }),
      ...(match.source === undefined ? {} : { source: match.source }),
    }, token, signal);
  }

  async function refreshItem(token: string, itemId: string, signal?: AbortSignal): Promise<void> {
    await transport.requestJson("refreshItem", { itemId }, token, signal);
  }

  async function setMark(token: string, accountId: string, itemId: string, mark: "favorite" | "watched", on: boolean, signal?: AbortSignal): Promise<void> {
    await transport.requestJson("mark", { userId: accountId, itemId, mark, on }, token, signal);
  }

  async function setRating(token: string, accountId: string, itemId: string, rating: number | null, signal?: AbortSignal): Promise<void> {
    if (kind !== "jellyfin") throw new MediaServerError("invalid-input", "This media server keeps no ratings.");
    await transport.requestJson("rate", { userId: accountId, itemId, ...(rating === null ? {} : { rating }) }, token, signal);
  }

  return {
    verifyIdentity, authenticate, logout, currentAccount, listLibraries, pageItems, pageDirectory, detail, findByProviderIds, titlesWithPerson, inLibrary, versions, playbackInfo, reportPlayback,
    changeRights, deletion, libraryHolds, deleteItem, searchMatches, applyMatch, refreshItem, setMark, setRating,
    placement, placeSample, findPlaced, lookAgain,
  };
}

export function createMediaServerProvider(kind: MediaServerKind, transport: MediaServerTransport): MediaServerProvider {
  switch (kind) {
    case "jellyfin":
    case "emby":
      return createJellyfinCompatibleProvider(kind, transport);
    case "plex":
      return createPlexProvider(transport as unknown as import("./media-server-security.js").MediaServerTransport<import("./plex-vocabulary.js").PlexOperationArgs>);
    default: {
      const unsupported: never = kind;
      throw invalid(`The media-server provider kind is not supported: ${String(unsupported)}.`);
    }
  }
}

import { isDeepStrictEqual } from "node:util";
import { remoteLibraryVisibleTo } from "./media-server-access.js";
import type { RemoteHomeCard } from "./home.js";
import { requestItemId, type MediaServerAuthority, type MediaServerDetail, type MediaServerManager } from "./media-server-manager.js";
import type { ProviderItem, ProviderItemType } from "./media-server-provider.js";
import type { RemoteMark, UnsentMark } from "./media-server-marks.js";
import { capabilitiesOf, keepsFavorites, keepsRatings, progressIdentity, remoteArtworkPath, remoteProgressKey } from "./media-server-types.js";
import {
  isMediaServerKind,
  MEDIA_SERVER_LIMITS,
  MediaServerError,
  REMOTE_LIBRARY_ID,
  type MediaConnectionRecord,
  type MediaServerKind,
  type PublicRemoteItem,
  type RemoteLibraryRecord,
} from "./media-server-types.js";
import { log } from "./logger.js";
import { carryMovedTitles, releaseGoneTitles } from "./media-server-retention.js";
import { ResourceError } from "./media-resources.js";
import type { State, Store } from "./store.js";
import { isTitleRating, ratingOf, withRating } from "./title-rating.js";
import { withoutStatusesBefore, type StoredTitleStatus } from "./title-status.js";
import type { TrackerProvider } from "./trackers/types.js";
import { emptyUserData, findUserById, type UserData, type UserRecord } from "./users.js";
import { isEpisodeWatched, isFilmWatched } from "./watch-history.js";
import { markByHand, stepBackBefore, type MarkedItem } from "./watched-marks.js";

/** What one account sees for one verified remote item. Never carries a URL, token, seal or
 *  owner stamp. */
export interface RemoteItemState {
  key: string;
  position: number;
  duration: number;
  favorite: boolean;
  watched: boolean;
  /** What the account gave the film or the show. */
  rating?: number;
  mediaSourceId?: string;
  updatedAt?: string;
}

/** A resume position made by a downloaded copy while it could not reach this server. */
export interface OfflineRemoteProgress {
  id: string;
  libraryId: string;
  itemId: string;
  progressKey: string;
  position: number;
  duration: number;
  at: Date;
}

interface RemoteSeries { id?: string; name?: string; season?: number; episode?: number }

/** The catalogue title a remote item stands for, when the provider named one. */
export interface RemoteTitle { type: "movie" | "series"; id: string }

interface RemoteMediaRecord {
  key: string;
  provider: MediaServerKind;
  serverId: string;
  accountId: string;
  itemId: string;
  remoteLibraryId: string;
  libraryUuid?: string;
  type: ProviderItemType;
  name: string;
  series?: RemoteSeries;
  /** The title the item stands for: an episode answers with its show's own ids. */
  title?: RemoteTitle;
  position: number;
  duration: number;
  favorite: boolean;
  watched: boolean;
  remoteGuid?: string;
  mediaSourceId?: string;
  /** A role the provider reported as absent. Only the true flag is stored: an unknown role
   *  keeps its legacy URL, and a later build clears the flag when the image appears. */
  primaryAbsent?: true;
  backdropAbsent?: true;
  /** The provider row carried a landscape Thumb, which is what a wide card prefers over its
   *  Backdrop. Only presence is stored; the URL asks for the current picture. */
  thumbPresent?: true;
  updatedAt: string;
  /** Marks the server has not been told about yet, with the time each was made. */
  unsent?: Partial<Record<RemoteMark, string>>;
}

type ShowRecord = Pick<RemoteMediaRecord, "provider" | "serverId" | "accountId" | "remoteLibraryId" | "libraryUuid" | "type" | "itemId" | "series">;

const showKeyOf = (record: ShowRecord): string | undefined => {
  const showId = record.type === "series" ? record.itemId : record.type === "episode" ? record.series?.id : undefined;
  if (showId === undefined) return undefined;
  return JSON.stringify([record.provider, record.serverId, record.accountId, record.remoteLibraryId, record.libraryUuid ?? null, showId]);
};

interface Captured {
  library: RemoteLibraryRecord;
  connection: MediaConnectionRecord;
}

interface ResolvedBase extends Captured {
  userId: string;
  actorSecret: string;
  user: UserRecord;
}

interface Resolved extends ResolvedBase {
  item: ProviderItem;
  key: string;
  showKey?: string;
  playable: boolean;
  remoteGuid?: string;
}

/** One account's projected remote cards, plus the private proof the route re-checks before the
 *  JSON leaves: the libraries and connections the projection was built against. */
export interface RemoteCardsOptions {
  filter: "resume" | "favorites";
  onHome?: boolean;
  skip?: number;
  limit?: number;
  /** Catalogue keys the caller draws elsewhere: a record of one of those titles is left out, so
   *  no title is listed twice. `movie:<id>` and `series:<id>` forms, as the watchlist stores them. */
  excludeTitles?: ReadonlySet<string>;
}

export interface RemoteCards {
  items: RemoteHomeCard[];
  total: number;
  partial?: boolean;
}

interface CardProof {
  actor: { id: string; secret: string };
  filter: "resume" | "favorites";
  onHome: boolean;
  libraries: Array<{
    libraryId: string;
    connectionId: string;
    provider: MediaServerKind;
    serverId: string;
    accountId: string;
    remoteId: string;
    remoteUuid?: string;
    generation: number;
    secretRef: string | undefined;
  }>;
}

const cardProofs = new WeakMap<object, CardProof>();

const boundedCount = (value: unknown, fallback: number, max: number): number => {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max) throw invalid("The remote card page is out of range.");
  return value;
};

/** Whether one attached library belongs in a card projection: the switch the destination
 *  honours is still on. Only an explicit false opts a library out, the same way a record
 *  written before the switches existed reads as on. Resume honours the continue-watching
 *  switch; favourites honours its own, never the continue-watching one. */
const cardLibraryWanted = (filter: "resume" | "favorites", onHome: boolean, library: RemoteLibraryRecord): boolean =>
  filter === "resume"
    ? library.showInContinueWatching !== false && (!onHome || library.showOnHome !== false)
    : library.showInFavorites !== false && (!onHome || library.showOnHome !== false);

/** The whole-projection budget of one card run. It owns a child signal that follows the
 *  caller's abort and fires once the budget is spent, which is the signal every confirmation
 *  gets: a group the budget can no longer cover is failed without a network call, and a
 *  caller that goes away aborts whatever is still in flight. */
class CardBudget {
  private readonly controller = new AbortController();
  private readonly timer: NodeJS.Timeout;
  private readonly deadline: number;
  private readonly relay: () => void;
  private spent = false;

  constructor(private readonly caller: AbortSignal | undefined, totalMs: number) {
    this.deadline = Date.now() + totalMs;
    // Deliberately not unref'd: this timer is what ends a projection whose work ignores its
    // abort, and it is cleared as soon as the projection is done.
    this.timer = setTimeout(() => this.spend(), totalMs);
    this.relay = () => this.spend();
    if (caller) {
      if (caller.aborted) this.spend();
      else caller.addEventListener("abort", this.relay, { once: true });
    }
  }

  /** The child signal every confirmation in this run is given. */
  get signal(): AbortSignal { return this.controller.signal; }

  /** Whether nothing further may start: the budget is spent or the caller is gone. */
  get exhausted(): boolean { return this.spent; }

  remainingMs(): number { return Math.max(0, this.deadline - Date.now()); }

  close(): void {
    clearTimeout(this.timer);
    if (this.caller) this.caller.removeEventListener("abort", this.relay);
  }

  private spend(): void {
    this.spent = true;
    this.controller.abort();
  }
}

/** Confirms one library inside what is left of the projection budget. The work is given its
 *  own child signal that carries both the caller's abort and the budget's deadline, so a
 *  cancellation reaches it whatever it awaits; the race answers `false` even when the work
 *  ignores its signal and keeps running, and that ignored work's failure is swallowed by the
 *  race's own handler rather than surfacing later as an unhandled rejection. The budget signal
 *  owns the only deadline; an independent timer could expire while the budget still accepts work. */
const withinDeadline = async (
  work: (signal: AbortSignal) => Promise<void>,
  caller: AbortSignal,
): Promise<boolean> => {
  const controller = new AbortController();
  const relay = () => controller.abort();
  if (caller.aborted) relay();
  else caller.addEventListener("abort", relay, { once: true });
  const outcome = work(controller.signal).then(() => true, () => false);
  const expired = new Promise<boolean>((resolve) => {
    if (controller.signal.aborted) resolve(false);
    else controller.signal.addEventListener("abort", () => resolve(false), { once: true });
  });
  try {
    return await Promise.race([outcome, expired]);
  } finally {
    caller.removeEventListener("abort", relay);
  }
};

const runBounded = async <T>(items: T[], limit: number, work: (item: T) => Promise<void>, stop: () => boolean): Promise<void> => {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (;;) {
      if (stop()) return;
      const next = queue.shift();
      if (next === undefined) return;
      await work(next);
    }
  });
  await Promise.all(workers);
};

/** The parts of the passed store state a write re-proves against, so a change queued behind
 *  another cannot land under records the mutator no longer sees. */
interface WriteState {
  users?: UserRecord[];
  userData?: Record<string, { prefs?: Record<string, unknown>; remoteMedia?: Record<string, unknown> }>;
  mediaConnections?: MediaConnectionRecord[];
  remoteLibraries?: RemoteLibraryRecord[];
}

const MAX_RECORDS = 1000;
const MAX_SECONDS = 31_536_000;
const PATCH_KEYS = ["position", "duration", "favorite", "watched", "rating", "mediaSourceId", "final"];
const CARD_LIMIT_DEFAULT = 20;
/** The most cards one call may ask for, so a whole shelf can be filtered in one read. */
export const CARD_LIMIT_MAX = 1000;
const CARD_SKIP_MAX = 1000;
const CARD_DEADLINE_HOME_MS = 1500;
const CARD_DEADLINE_MS = 5000;
const CARD_CONCURRENCY = 2;
const OFFLINE_PROGRESS_CONCURRENCY = 4;
const CARD_RESUME_MIN_POSITION = 5;
const CARD_FINISHED_RATIO = 0.94;
const REMOTE_PROGRESS_KEY = /^remote:[0-9a-f]{64}$/;
const invalid = (message: string): MediaServerError => new MediaServerError("invalid-input", message);
const notFound = (message: string): MediaServerError => new MediaServerError("not-found", message);

const seconds = (value: unknown, field: string): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > MAX_SECONDS) throw invalid(`The remote ${field} is out of range.`);
  return value;
};

const boundedId = (value: unknown): string => {
  if (typeof value !== "string" || value.length === 0 || value.length > MEDIA_SERVER_LIMITS.upstreamId) throw invalid("The remote source id is malformed.");
  return value;
};

interface Patch { position?: number; duration?: number; favorite?: boolean; watched?: boolean; rating?: number | null; mediaSourceId?: string; final?: true }

const noPlay = (patch: Patch): boolean => (patch.favorite !== undefined || patch.rating !== undefined)
  && patch.position === undefined && patch.duration === undefined
  && patch.watched === undefined && patch.mediaSourceId === undefined;

const readPatch = (body: unknown): Patch => {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw invalid("The remote item change is malformed.");
  const record = body as Record<string, unknown>;
  for (const key of Object.keys(record)) if (!PATCH_KEYS.includes(key)) throw invalid("The remote item change has an unknown field.");
  if (!PATCH_KEYS.some((key) => key !== "final" && record[key] !== undefined)) throw invalid("The remote item change names nothing to change.");
  const patch: Patch = {};
  if (record.position !== undefined) patch.position = seconds(record.position, "position");
  if (record.duration !== undefined) patch.duration = seconds(record.duration, "duration");
  if (record.favorite !== undefined) { if (typeof record.favorite !== "boolean") throw invalid("The remote favorite is malformed."); patch.favorite = record.favorite; }
  if (record.watched !== undefined) { if (typeof record.watched !== "boolean") throw invalid("The remote watched flag is malformed."); patch.watched = record.watched; }
  if (record.rating !== undefined) { if (record.rating !== null && !isTitleRating(record.rating)) throw invalid("The rating is malformed."); patch.rating = record.rating; }
  if (record.mediaSourceId !== undefined) patch.mediaSourceId = boundedId(record.mediaSourceId);
  if (record.final !== undefined) { if (record.final !== true) throw invalid("The remote final flag is malformed."); patch.final = true; }
  return patch;
};

const clearsOnly = (patch: Patch): boolean => {
  const positionClear = patch.position === 0 && patch.duration === 0;
  const favoriteClear = patch.favorite === false;
  if (!positionClear && !favoriteClear) return false;
  if (patch.favorite !== undefined && patch.favorite !== false) return false;
  if (patch.watched !== undefined || patch.rating !== undefined || patch.mediaSourceId !== undefined) return false;
  return (patch.position === undefined || positionClear) && (patch.duration === undefined || positionClear);
};

const sameRemoteRecord = (left: RemoteMediaRecord, right: RemoteMediaRecord): boolean => {
  if (Math.abs(left.position - right.position) >= 1) return false;
  const { position: _leftPosition, updatedAt: _leftUpdatedAt, ...leftRest } = left;
  const { position: _rightPosition, updatedAt: _rightUpdatedAt, ...rightRest } = right;
  return isDeepStrictEqual(leftRest, rightRest);
};

const safeString = (value: unknown, max: number): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;

/** The catalogue id forms this state accepts: the same two the interface's own identity reads,
 *  and nothing else. */
const REMOTE_TITLE_ID = /^(tt[0-9]+|tmdb:[0-9]+)$/;
const REMOTE_TITLE_ID_MAX = 64;
/** How long the show a series id names is remembered, so one episode page costs one parent read. */
const SERIES_TITLE_TTL_MS = 60 * 60_000;
/** How many untitled records one card projection reads titles for, and how many at once. */
const TITLE_BACKFILL_LIMIT = 50;
const TITLE_BACKFILL_CONCURRENCY = 4;

const validTitle = (value: unknown): RemoteTitle | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const type = record.type;
  const id = record.id;
  if (type !== "movie" && type !== "series") return undefined;
  if (typeof id !== "string" || id.length > REMOTE_TITLE_ID_MAX || !REMOTE_TITLE_ID.test(id)) return undefined;
  return { type, id };
};

/** The catalogue title a provider row names, read the way the interface's own identity reads it:
 *  an IMDb id wins, a numeric TMDb id becomes the `tmdb:` form, anything else is no title. */
export function remoteTitleOf(type: "movie" | "series", ids: ProviderItem["providerIds"] | undefined): RemoteTitle | undefined {
  const imdb = ids?.imdb;
  if (imdb && imdb.length <= REMOTE_TITLE_ID_MAX && /^tt[0-9]+$/.test(imdb)) return { type, id: imdb };
  const tmdb = ids?.tmdb;
  if (tmdb && `tmdb:${tmdb}`.length <= REMOTE_TITLE_ID_MAX && /^[0-9]+$/.test(tmdb)) return { type, id: `tmdb:${tmdb}` };
  return undefined;
}

/** The catalogue key a title is starred and forgotten under, as the personal store writes it. */
const titleKeyOf = (title: RemoteTitle): string => `${title.type}:${title.id}`;

/** Whether one forgotten key names this record's own title: a film by its key, an episode by the
 *  exact episode of the show, so forgetting one episode leaves the other ones' positions alone. */
const titleKeyForgotten = (record: RemoteMediaRecord, keys: ReadonlySet<string>): boolean => {
  if (!record.title) return false;
  if (record.title.type === "movie") return keys.has(titleKeyOf(record.title));
  const series = record.series;
  if (record.type !== "episode" || series?.season === undefined || series.episode === undefined) return false;
  return keys.has(`${titleKeyOf(record.title)}:${series.season}:${series.episode}`);
};

/** The catalogue stars of one account, as the personal routes keep them. */
const watchlistOf = (data: UserData | undefined): Record<string, unknown> =>
  (data?.watchlist as Record<string, unknown> | undefined) ?? {};

/** The shows with a star, each with the titles that gave it; an empty title is a record without one. */
type StarredShows = ReadonlyMap<string, ReadonlySet<string>>;

const starredShowsOf = (map: Record<string, unknown>, watchlist: Record<string, unknown>): StarredShows => {
  const shows = new Map<string, Set<string>>();
  for (const [key, value] of Object.entries(map)) {
    const record = projectableRecord(key, value);
    const showKey = record && showKeyOf(record);
    if (!record || showKey === undefined) continue;
    const titleKey = record.title ? titleKeyOf(record.title) : "";
    if (!record.favorite && watchlist[titleKey] === undefined) continue;
    const titles = shows.get(showKey) ?? new Set<string>();
    shows.set(showKey, titles.add(titleKey));
  }
  return shows;
};

/** A show the server identifies differently today does not take the star of its former title. */
const showStarred = (shows: StarredShows, showKey: string | undefined, title: RemoteTitle | undefined): boolean => {
  const titles = showKey === undefined ? undefined : shows.get(showKey);
  return titles !== undefined && (title === undefined || titles.has("") || titles.has(titleKeyOf(title)));
};

const validSeries = (value: unknown): RemoteSeries | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const series: RemoteSeries = {};
  const id = safeString(record.id, MEDIA_SERVER_LIMITS.upstreamId);
  const name = safeString(record.name, MEDIA_SERVER_LIMITS.name);
  if (id !== undefined) series.id = id;
  if (name !== undefined) series.name = name;
  if (typeof record.season === "number" && Number.isSafeInteger(record.season) && record.season >= 0) series.season = record.season;
  if (typeof record.episode === "number" && Number.isSafeInteger(record.episode) && record.episode >= 0) series.episode = record.episode;
  return series;
};

const validRecord = (value: unknown): RemoteMediaRecord | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const provider = record.provider;
  if (!isMediaServerKind(provider)) return undefined;
  const key = safeString(record.key, 256);
  const serverId = safeString(record.serverId, MEDIA_SERVER_LIMITS.upstreamId);
  const accountId = safeString(record.accountId, MEDIA_SERVER_LIMITS.upstreamId);
  const itemId = safeString(record.itemId, MEDIA_SERVER_LIMITS.upstreamId);
  const remoteLibraryId = safeString(record.remoteLibraryId, MEDIA_SERVER_LIMITS.upstreamId);
  const libraryUuid = record.libraryUuid === undefined ? undefined : safeString(record.libraryUuid, MEDIA_SERVER_LIMITS.upstreamId);
  const name = safeString(record.name, MEDIA_SERVER_LIMITS.name);
  const type = record.type;
  if (!key || !serverId || !accountId || !itemId || !remoteLibraryId || !name) return undefined;
  if (record.libraryUuid !== undefined && !libraryUuid) return undefined;
  if (type !== "movie" && type !== "series" && type !== "season" && type !== "episode") return undefined;
  const stored: RemoteMediaRecord = {
    key, provider, serverId, accountId, itemId, remoteLibraryId, type, name,
    position: typeof record.position === "number" && Number.isFinite(record.position) && record.position >= 0 ? Math.min(record.position, MAX_SECONDS) : 0,
    duration: typeof record.duration === "number" && Number.isFinite(record.duration) && record.duration >= 0 ? Math.min(record.duration, MAX_SECONDS) : 0,
    favorite: record.favorite === true,
    watched: record.watched === true,
    updatedAt: safeString(record.updatedAt, 64) ?? "",
  };
  const series = validSeries(record.series);
  if (series) stored.series = series;
  const title = validTitle(record.title);
  if (title) stored.title = title;
  const mediaSourceId = safeString(record.mediaSourceId, MEDIA_SERVER_LIMITS.upstreamId);
  if (mediaSourceId !== undefined) stored.mediaSourceId = mediaSourceId;
  if (libraryUuid !== undefined) stored.libraryUuid = libraryUuid;
  const remoteGuid = safeString(record.remoteGuid, 512);
  if (remoteGuid !== undefined) stored.remoteGuid = remoteGuid;
  if (record.primaryAbsent === true) stored.primaryAbsent = true;
  if (record.backdropAbsent === true) stored.backdropAbsent = true;
  if (record.thumbPresent === true) stored.thumbPresent = true;
  const waiting = record.unsent as Partial<Record<RemoteMark, unknown>> | null | undefined;
  if (typeof waiting === "object" && waiting !== null) {
    const unsent = Object.fromEntries(MARKS.flatMap((mark) => {
      const at = safeString(waiting[mark], 64);
      return at === undefined ? [] : [[mark, at]];
    }));
    if (Object.keys(unsent).length) stored.unsent = unsent;
  }
  return stored;
};

/** A persisted row that names itself: the map key and the stored key agree, and the key is the
 *  canonical remote key of the identity the row carries. A malformed row is never projected. */
const projectableRecord = (mapKey: string, value: unknown): RemoteMediaRecord | undefined => {
  const record = validRecord(value);
  if (!record || record.key !== mapKey) return undefined;
  const identity = {
    provider: record.provider,
    serverId: record.serverId,
    accountId: record.accountId,
    itemId: record.itemId,
    ...(record.libraryUuid === undefined ? {} : { libraryNamespace: record.libraryUuid }),
  };
  if (record.key !== remoteProgressKey(identity)) return undefined;
  return record;
};

/** What a rating of the item is kept under: the title where one is known, and always the item
 *  itself, so a title the server learns later does not lose it. An episode stands for its show. */
const ratedAs = ({ key, type, title }: { key: string; type: ProviderItemType; title?: RemoteTitle }): { type: "movie" | "series"; ids: string[] } | undefined => {
  if (type === "movie" || type === "series") return { type, ids: [...(title?.type === type ? [title.id] : []), key] };
  return type === "episode" && title?.type === "series" ? { type: "series", ids: [title.id] } : undefined;
};

const ratingAnswer = (ratings: Record<string, unknown> | undefined, as: ReturnType<typeof ratedAs>): { rating?: number } => {
  const rating = as && ratingOf(ratings, as.type, as.ids);
  return rating === undefined ? {} : { rating };
};

/** One record as the caller reads it. A show's star belongs to the show, not one stored row. */
const stateOf = (
  record: RemoteMediaRecord,
  watchlist: Record<string, unknown> = {},
  ratings?: Record<string, unknown>,
  starredShows: StarredShows = new Map(),
): RemoteItemState => ({
  key: record.key,
  position: record.position,
  duration: record.duration,
  favorite: record.favorite
    || (record.title !== undefined && watchlist[titleKeyOf(record.title)] !== undefined)
    || showStarred(starredShows, showKeyOf(record), record.title),
  watched: record.watched,
  ...ratingAnswer(ratings, ratedAs(record)),
  ...(record.mediaSourceId === undefined ? {} : { mediaSourceId: record.mediaSourceId }),
  ...(record.updatedAt ? { updatedAt: record.updatedAt } : {}),
});

const sameCapture = (left: Captured, right: Captured): boolean =>
  right.connection.id === left.connection.id && right.connection.generation === left.connection.generation
  && right.connection.secretRef === left.connection.secretRef && right.connection.provider === left.connection.provider
  && right.connection.serverId === left.connection.serverId && right.connection.accountId === left.connection.accountId
  && right.library.id === left.library.id && right.library.remoteId === left.library.remoteId
  && right.library.remoteUuid === left.library.remoteUuid;

const recordAttachedTo = (record: RemoteMediaRecord, library: RemoteLibraryRecord): boolean =>
  record.remoteLibraryId === library.remoteId
  && (record.libraryUuid === undefined || record.libraryUuid === library.remoteUuid);

const FLAGS = ["favorite", "watched"] as const;
const MARKS: readonly RemoteMark[] = [...FLAGS, "rating"];

/** A star and a rating here belong to the show, so the show gets them there too. */
const markTarget = (record: RemoteMediaRecord, mark: RemoteMark): string =>
  mark !== "watched" && record.type === "episode" ? record.series?.id ?? record.itemId : record.itemId;

const ofConnection = (record: RemoteMediaRecord, connection: MediaConnectionRecord): boolean =>
  record.provider === connection.provider && record.serverId === connection.serverId && record.accountId === connection.accountId;

/** History of a library that is no longer attached; its thirty days run on. */
const detached = (value: unknown): boolean => (value as { orphanedAt?: unknown } | undefined)?.orphanedAt !== undefined;

/** Notes the marks that changed between two versions of an account's records and that a server
 *  is to be told about. Answers whether there are any. */
const noteUnsent = (connections: readonly MediaConnectionRecord[], userId: string, before: Record<string, unknown>, after: Record<string, unknown>): boolean => {
  const chosen = connections.filter((connection) => connection.marksFrom === userId);
  if (!chosen.length) return false;
  let noted = false;
  const at = new Date().toISOString();
  for (const [key, value] of Object.entries(after)) {
    if (value === before[key] || detached(before[key])) continue;
    const record = projectableRecord(key, value);
    if (!record || !chosen.some((connection) => ofConnection(record, connection))) continue;
    const old = projectableRecord(key, before[key]);
    const changed = FLAGS.filter((mark) => record[mark] !== (old?.[mark] ?? false) && (mark !== "favorite" || keepsFavorites(record.provider)));
    if (!changed.length) continue;
    after[key] = { ...(value as RemoteMediaRecord), unsent: { ...record.unsent, ...Object.fromEntries(changed.map((mark) => [mark, at])) } };
    noted = true;
  }
  return noted;
};

/** The same for a rating, which is kept with the title. One record stands for each item of a server. */
const noteUnsentRating = (connections: readonly MediaConnectionRecord[], userId: string, map: Record<string, unknown>, type: "movie" | "series", ids: readonly string[]): boolean => {
  const chosen = connections.filter((connection) => connection.marksFrom === userId && isMediaServerKind(connection.provider) && keepsRatings(connection.provider));
  if (!chosen.length) return false;
  const items = new Map<string, RemoteMediaRecord>();
  for (const [key, value] of Object.entries(map)) {
    const record = detached(value) ? undefined : projectableRecord(key, value);
    const as = record && ratedAs(record);
    const connection = record && chosen.find((candidate) => ofConnection(record, candidate));
    if (!as || as.type !== type || !as.ids.some((id) => ids.includes(id)) || !connection) continue;
    const item = `${connection.id}\u0000${markTarget(record, "rating")}`;
    if (!items.has(item) || record.itemId === markTarget(record, "rating")) items.set(item, record);
  }
  const at = new Date().toISOString();
  for (const { key, unsent } of items.values()) map[key] = { ...(map[key] as RemoteMediaRecord), unsent: { ...unsent, rating: at } };
  return items.size > 0;
};

const unstarTitle = (
  map: Record<string, unknown>,
  data: UserData,
  title: RemoteTitle | undefined,
  pathTitle?: (path: string) => string | undefined,
  directShow?: string,
): { watchlist: Record<string, unknown>; favorites: string[] } => {
  const watchlist = { ...watchlistOf(data) };
  const records = Object.entries(map).flatMap(([key, value]) => {
    const record = validRecord(value);
    return record ? [{ key, value, record, showKey: showKeyOf(record) }] : [];
  });
  // Without a title of its own the show reads the star of any title its records have.
  const titleKeys = new Set(title ? [titleKeyOf(title)]
    : records.flatMap(({ record, showKey }) => directShow !== undefined && showKey === directShow && record.title ? [titleKeyOf(record.title)] : []));
  const showKeys = new Set(directShow === undefined ? [] : [directShow]);
  for (const { record, showKey } of records) {
    if (showKey !== undefined && record.title && titleKeys.has(titleKeyOf(record.title))) showKeys.add(showKey);
  }
  for (const titleKey of titleKeys) delete watchlist[titleKey];
  let favorites: string[] = Array.isArray(data.favorites) ? [...data.favorites] : [];
  if (pathTitle) favorites = favorites.filter((path) => !titleKeys.has(pathTitle(path) ?? ""));
  for (const { key, value, record, showKey } of records) {
    if (!record.favorite) continue;
    if (record.title ? titleKeys.has(titleKeyOf(record.title)) : showKey !== undefined && showKeys.has(showKey)) {
      map[key] = { ...(value as RemoteMediaRecord), favorite: false };
    }
  }
  return { watchlist, favorites };
};

const seriesOf = (item: ProviderItem): RemoteSeries | undefined => {
  if (item.type === "episode") {
    const series: RemoteSeries = {};
    if (item.seriesId !== undefined) series.id = item.seriesId;
    if (item.season !== undefined) series.season = item.season;
    if (item.episode !== undefined) series.episode = item.episode;
    return series;
  }
  if (item.type === "series") return { id: item.id, name: item.name };
  return undefined;
};

/** The watched marks every part of the app shares, kept with the title. Off, a mark stays with the
 *  media-server item it was made at. */
export interface SharedHistory {
  enabled(): boolean;
  /** The trackers the account is connected to. */
  trackers(userId: string): readonly TrackerProvider[];
  /** Called when something waits for a tracker. */
  queued(userId: string): void;
}

/** One account's own state for verified remote items. It is kept apart from the generic
 *  progress map, and every write re-proves the account, the grant and the connection against
 *  the state the write lands on. */
export class MediaServerPersonal {
  /** The show each series id names, kept for an hour so one episode page costs one parent read. */
  private readonly seriesTitles = new Map<string, { title: RemoteTitle; name?: string; at: number }>();
  /** Records a title read was already tried for in this process, so a list drawn again does not ask
   *  the media server about the same item twice. */
  private readonly titleTried = new Set<string>();
  /** The title read the last card projection started, for a caller that has to wait for it. */
  titleBackfill: Promise<void> | undefined;

  /** `titleOfPath`, when given, reads which title a starred library path stands for, so clearing a
   *  remote title's star clears the library copies' stars of that title too. It is read before a
   *  write, because the reading waits on the library's units. `titleIds` names a title by every id
   *  known for it now, which may be more than were known when something was kept under one.
   *  `history` is where the account's watched marks of known titles live. */
  constructor(private readonly store: Store, private readonly manager: MediaServerManager,
    private readonly titleOfPath?: () => Promise<(path: string) => string | undefined>,
    private readonly titleIds: (type: "movie" | "series", id: string) => string[] = (_type, id) => [id],
    private readonly history?: SharedHistory) {}

  /** The film or the episode the item is in the shared history; nothing for a title nobody can name. */
  private historyItem({ type, title, series }: Pick<RemoteMediaRecord, "type" | "title" | "series">): { ids: string[]; item: MarkedItem } | undefined {
    if (!title || !this.history?.enabled()) return undefined;
    if (type === "movie" && title.type === "movie") return { ids: this.titleIds("movie", title.id), item: { kind: "movie" } };
    if (type !== "episode" || title.type !== "series" || !Number.isInteger(series?.season) || !Number.isInteger(series?.episode)) return undefined;
    return { ids: this.titleIds("series", title.id), item: { kind: "episode", season: series!.season!, episode: series!.episode! } };
  }

  /** Whether the account has seen the item. The shared history decides for a known title, so an item
   *  reads the same here as in the catalogue; any other has only its own mark. */
  private seen(data: UserData, record: Pick<RemoteMediaRecord, "type" | "title" | "series" | "watched">): boolean {
    const known = this.historyItem(record);
    if (!known) return record.watched;
    return known.item.kind === "movie" ? isFilmWatched(data, known.ids) : isEpisodeWatched(data, known.ids, known.item.season, known.item.episode);
  }

  /** Called when a mark waits for its server. */
  onUnsent?: () => void;

  private currentActor(authority: MediaServerAuthority): UserRecord {
    authority.assertCurrent();
    const user = findUserById(this.store.users(), authority.actor.id);
    if (!user || user.secret !== authority.actor.secret || user.disabled || user.mustChangePassword) throw new ResourceError(401, "AUTH_REQUIRED");
    return user;
  }

  private capture(handle: string, user: UserRecord): Captured {
    const library = this.store.remoteLibraries().find((candidate) => candidate.id === handle);
    if (!library) throw notFound("That remote library does not exist.");
    const connection = this.store.mediaConnections().find((candidate) => candidate.id === library.connectionId);
    if (!connection || !connection.enabled || !connection.secretRef) throw notFound("That remote library does not exist.");
    if (!remoteLibraryVisibleTo(this.store.mediaConnections(), library, user)) throw notFound("That remote library does not exist.");
    return { library, connection };
  }

  private beginResolve(authority: MediaServerAuthority, libraryId: unknown): ResolvedBase {
    const user = this.currentActor(authority);
    if (typeof libraryId !== "string" || !REMOTE_LIBRARY_ID.test(libraryId)) throw notFound("That remote library does not exist.");
    const before = this.capture(libraryId, user);
    return { userId: user.id, actorSecret: user.secret, user, ...before };
  }

  private finishResolve(authority: MediaServerAuthority, before: ResolvedBase, detail: MediaServerDetail): Resolved {
    authority.assertCurrent();
    const fresh = this.capture(before.library.id, before.user);
    if (!sameCapture(before, fresh)) throw notFound("That remote library does not exist.");
    const item = detail.item;
    const key = remoteProgressKey(progressIdentity(fresh.connection, fresh.library, item.id));
    const showKey = showKeyOf({
      provider: fresh.connection.provider,
      serverId: fresh.connection.serverId,
      accountId: fresh.connection.accountId,
      remoteLibraryId: fresh.library.remoteId,
      ...(capabilitiesOf(fresh.connection.provider)?.namespacedItemIds === true ? { libraryUuid: fresh.library.remoteUuid } : {}),
      type: item.type,
      itemId: item.id,
      series: seriesOf(item),
    });
    return {
      ...before,
      library: fresh.library,
      connection: fresh.connection,
      item,
      key,
      ...(showKey === undefined ? {} : { showKey }),
      playable: item.type === "movie" || item.type === "episode",
      ...(detail.remoteGuid === undefined ? {} : { remoteGuid: detail.remoteGuid }),
    };
  }

  private async resolve(authority: MediaServerAuthority, libraryId: unknown, itemId: unknown, signal?: AbortSignal): Promise<Resolved> {
    const before = this.beginResolve(authority, libraryId);
    const detail = await this.manager.itemDetail(authority, libraryId, itemId, signal);
    return this.finishResolve(authority, before, detail);
  }

  async read(authority: MediaServerAuthority, libraryId: unknown, itemId: unknown, signal?: AbortSignal): Promise<RemoteItemState> {
    const resolved = await this.resolve(authority, libraryId, itemId, signal);
    const show = resolved.item.type === "episode" && this.history?.enabled()
      ? await this.titleOfWrite(authority, resolved.library.id, resolved.item, signal) : undefined;
    authority.assertCurrent();
    const data = this.store.userData(resolved.userId);
    const map = this.mapOf(resolved.userId);
    const stored = projectableRecord(resolved.key, map[resolved.key]);
    const record = stored && recordAttachedTo(stored, resolved.library) ? stored : undefined;
    const { type, providerIds } = resolved.item;
    const title = type === "movie" || type === "series" ? remoteTitleOf(type, providerIds) : show?.title;
    const series = seriesOf(resolved.item);
    const watchlist = watchlistOf(data);
    const starredShows = starredShowsOf(map, watchlist);
    // A mark made before the item's title was known counts for the title from now on.
    const unnamed = record?.watched === true && !record.title && title !== undefined;
    const known = unnamed ? { ...data, remoteMedia: { ...data.remoteMedia, [record.key]: { ...record, title } } } : data;
    const watched = this.seen(known, { type, watched: record?.watched ?? false, ...(title ?? record?.title ? { title: title ?? record!.title! } : {}), ...(series ? { series } : {}) });
    if (unnamed) this.nameRecord(resolved.userId, record.key, title);
    return record
      ? {
        ...stateOf(resolved.showKey === undefined ? record : { ...record, title: title ?? record.title }, watchlist, data.ratings, starredShows),
        watched,
        ...ratingAnswer(data.ratings, ratedAs({ ...record, ...(title ? { title } : {}) })),
      }
      : {
        key: resolved.key,
        position: 0,
        duration: 0,
        favorite: (title !== undefined && watchlist[titleKeyOf(title)] !== undefined)
          || showStarred(starredShows, resolved.showKey, title),
        watched,
        ...ratingAnswer(data.ratings, ratedAs({ key: resolved.key, type, ...(title ? { title } : {}) })),
      };
  }

  /** A known download already carries the server-issued identity. Recheck access locally
   *  without opening a connection to the provider for each copy on every reconnect. */
  offlinePlaces(authority: MediaServerAuthority, references: readonly unknown[]) {
    const user = this.currentActor(authority);
    const records = this.mapOf(user.id);
    return references.map((reference) => {
      const { libraryId, itemId, progressKey } = (reference ?? {}) as Record<string, unknown>;
      if (typeof libraryId !== "string" || typeof itemId !== "string" || typeof progressKey !== "string"
        || !REMOTE_PROGRESS_KEY.test(progressKey)) return null;
      const record = projectableRecord(progressKey, records[progressKey]);
      if (!record || record.itemId !== itemId) return null;
      try {
        const { library, connection } = this.capture(libraryId, user);
        if (!recordAttachedTo(record, library) || progressKey !== remoteProgressKey(progressIdentity(connection, library, itemId))) return null;
        return { key: progressKey, position: record.position, duration: record.duration, updatedAt: record.updatedAt,
          watched: record.watched, mediaSourceId: record.mediaSourceId };
      } catch (error) {
        if (error instanceof MediaServerError && error.code === "not-found") return null;
        throw error;
      }
    });
  }

  /** Keeps resume positions made offline in the account's own media-server state. Playback reports
   *  are deliberately not replayed upstream: Plex and Jellyfin tie those writes to a live player
   *  session, which an offline event no longer has. No mark is queued for later either, so one
   *  playback tick never becomes an upstream request. Positions changed directly at Plex or
   *  Jellyfin are not observed by this path. The server-issued key binds the library, connection
   *  account and item; the event time is compared with this account's stored row inside the
   *  store's write chain. */
  async applyOfflineProgress(
    authority: MediaServerAuthority,
    events: readonly OfflineRemoteProgress[],
  ): Promise<Array<{ id: string; outcome: "applied" | "older" | "invalid" | "retry" }>> {
    const user = this.currentActor(authority);
    const results: Array<{ id: string; outcome: "applied" | "older" | "invalid" | "retry" }> =
      events.map(({ id }) => ({ id, outcome: "invalid" as const }));
    const asks = new Map<string, { libraryId: string; itemId: string; indexes: number[] }>();
    events.forEach((event, index) => {
      if (!Number.isFinite(event.at.getTime()) || !REMOTE_PROGRESS_KEY.test(event.progressKey)) return;
      try {
        const libraryId = boundedId(event.libraryId);
        const itemId = boundedId(event.itemId);
        seconds(event.position, "position");
        seconds(event.duration, "duration");
        const key = JSON.stringify([libraryId, itemId]);
        const ask = asks.get(key) ?? { libraryId, itemId, indexes: [] };
        ask.indexes.push(index);
        asks.set(key, ask);
      } catch {
        // This event is already invalid.
      }
    });

    type Prepared = {
      event: OfflineRemoteProgress;
      resolved: Resolved;
      title?: RemoteTitle;
    };
    const prepared = new Map<number, Prepared>();
    await runBounded([...asks.values()], OFFLINE_PROGRESS_CONCURRENCY, async (ask) => {
      try {
        const resolved = await this.resolve(authority, ask.libraryId, ask.itemId);
        if (!resolved.playable) throw invalid("That item has no playable media.");
        const bound: Array<{ index: number; event: OfflineRemoteProgress }> = [];
        for (const index of ask.indexes) {
          const event = events[index]!;
          if (event.progressKey === resolved.key) bound.push({ index, event });
          else results[index] = { id: event.id, outcome: "older" };
        }
        if (bound.length === 0) return;
        const written = await this.titleOfWrite(authority, resolved.library.id, resolved.item);
        for (const { index, event } of bound) {
          prepared.set(index, { event, resolved, ...(written.title ? { title: written.title } : {}) });
        }
      } catch (error) {
        if (error instanceof MediaServerError) {
          const outcome = ["not-found", "invalid-input", "forbidden", "identity-changed"].includes(error.code) ? "invalid" : "retry";
          for (const index of ask.indexes) results[index] = { id: events[index]!.id, outcome };
          return;
        }
        throw error;
      }
    }, () => false);

    if (prepared.size === 0) return results;
    await this.store.update((next) => {
      const data = next.userData?.[user.id] ?? emptyUserData();
      const map = { ...(data.remoteMedia ?? {}) };
      let changed = false;
      for (const index of [...prepared.keys()].sort((left, right) =>
        events[left]!.at.getTime() - events[right]!.at.getTime() || left - right)) {
        const { event, resolved, title } = prepared.get(index)!;
        this.assertWrite(next, authority, resolved);
        if (!this.trackProgressOf(next, user.id)) {
          results[index] = { id: event.id, outcome: "applied" };
          continue;
        }
        const previous = projectableRecord(resolved.key, map[resolved.key]);
        if (previous && (!recordAttachedTo(previous, resolved.library) ||
          (resolved.remoteGuid !== undefined && previous.remoteGuid !== undefined && previous.remoteGuid !== resolved.remoteGuid))) {
          results[index] = { id: event.id, outcome: "older" };
          continue;
        }
        const was = previous ? Date.parse(previous.updatedAt) : Number.NaN;
        if (Number.isFinite(was) && was >= event.at.getTime()) {
          results[index] = { id: event.id, outcome: "older" };
          continue;
        }
        if (!previous && event.position === 0 && event.duration === 0) {
          results[index] = { id: event.id, outcome: "applied" };
          continue;
        }
        const built = this.build(previous, resolved, { position: event.position, duration: event.duration }, true, title);
        map[resolved.key] = { ...built, updatedAt: event.at.toISOString() };
        results[index] = { id: event.id, outcome: "applied" };
        changed = true;
      }
      if (!changed) return false;
      this.enforceBound(map);
      next.userData = { ...(next.userData ?? {}), [user.id]: { ...data, remoteMedia: map } };
      return true;
    });
    authority.assertCurrent();
    return results;
  }

  /** Stores the title of a record kept without one. The read that found it does not wait. */
  private nameRecord(userId: string, key: string, title: RemoteTitle): void {
    void this.store.updateLater((next) => {
      const data = next.userData?.[userId];
      const stored = validRecord(data?.remoteMedia?.[key]);
      if (!data || !stored || stored.title) return;
      next.userData = { ...next.userData, [userId]: { ...data, remoteMedia: { ...data.remoteMedia, [key]: { ...stored, title } } } };
    }).catch((error: unknown) => {
      log("WARN", "Media-server titles could not be read", { reason: error instanceof Error ? error.message : String(error) });
    });
  }

  /** The catalogue title one write stands for, resolved from the provider's own ids. An episode
   *  answers with its show's ids, which costs one parent read per show; a failed or empty read
   *  answers nothing, so the write keeps whatever title the record already had. */
  private async titleOfWrite(
    authority: MediaServerAuthority,
    libraryId: string,
    item: ProviderItem,
    signal?: AbortSignal,
  ): Promise<{ title?: RemoteTitle; name?: string; detail?: MediaServerDetail }> {
    if (item.type === "movie" || item.type === "series") return { title: remoteTitleOf(item.type, item.providerIds), name: item.name };
    if (item.type !== "episode" || item.seriesId === undefined) return {};
    const cacheKey = `${libraryId}\u0000${item.seriesId}`;
    const held = this.seriesTitles.get(cacheKey);
    if (held && held.at > Date.now() - SERIES_TITLE_TTL_MS) return { title: held.title, name: held.name };
    const parent = await this.manager.itemDetail(authority, libraryId, item.seriesId, signal).catch(() => undefined);
    const title = parent ? remoteTitleOf("series", parent.item.providerIds) : undefined;
    if (!title) return parent ? { detail: parent } : {};
    this.seriesTitles.set(cacheKey, { title, name: parent!.item.name, at: Date.now() });
    return { title, name: parent!.item.name, detail: parent };
  }

  /** A card of an item gone upstream must stay removable. Only the caller's own stored row is
   *  touched, after the same library and write checks as a live item. */
  private async patchGoneUpstream(
    authority: MediaServerAuthority,
    before: ResolvedBase,
    itemId: unknown,
    patch: Patch,
    gone: MediaServerError,
  ): Promise<RemoteItemState> {
    let requested: string;
    try {
      requested = requestItemId(itemId);
    } catch {
      throw gone;
    }
    const key = remoteProgressKey(progressIdentity(before.connection, before.library, requested));
    // The key names the item on the connection, not the library: a row stored through another
    // library of the same server must not be cleared through this one.
    const ownRow = (record: RemoteMediaRecord | undefined) => record !== undefined && recordAttachedTo(record, before.library);
    if (!ownRow(projectableRecord(key, this.mapOf(before.userId)[key]))) throw gone;
    const pathTitle = patch.favorite === false ? await this.titleOfPath?.() : undefined;
    authority.assertCurrent();
    let fresh: Captured;
    try {
      fresh = this.capture(before.library.id, before.user);
    } catch (error) {
      if (error instanceof MediaServerError && error.code === "not-found") throw gone;
      throw error;
    }
    if (!sameCapture(before, fresh)) throw gone;
    const proof: ResolvedBase = { ...before, library: fresh.library, connection: fresh.connection };
    let state!: RemoteItemState;
    try {
      await this.store.update((next) => {
        this.assertWrite(next, authority, proof);
        const map = this.mapOf(before.userId, next);
        const stored = projectableRecord(key, map[key]);
        if (!stored || !ownRow(stored) || !recordAttachedTo(stored, fresh.library)) throw gone;
        const cleared = { ...stored, updatedAt: new Date().toISOString() };
        if (patch.position === 0 && patch.duration === 0) {
          cleared.position = 0;
          cleared.duration = 0;
        }
        if (patch.favorite === false) cleared.favorite = false;
        map[key] = cleared;
        const data = next.userData?.[before.userId] ?? emptyUserData();
        let watchlist = { ...watchlistOf(data) };
        let favorites: string[] = Array.isArray(data.favorites) ? [...data.favorites] : [];
        if (patch.favorite === false) {
          ({ watchlist, favorites } = unstarTitle(map, data, cleared.title, pathTitle, showKeyOf(cleared)));
        }
        if (noteUnsent(next.mediaConnections ?? [], before.userId, this.mapOf(before.userId, next), map)) this.onUnsent?.();
        next.userData = { ...(next.userData ?? {}), [before.userId]: { ...data, remoteMedia: map, watchlist, favorites } };
        const kept = validRecord(map[key]) ?? cleared;
        state = { ...stateOf(kept, watchlist, data.ratings, starredShowsOf(map, watchlist)), watched: this.seen(data, kept) };
      });
    } catch (error) {
      if (error instanceof MediaServerError && error.code === "not-found") throw gone;
      throw error;
    }
    authority.assertCurrent();
    return state;
  }

  async patch(authority: MediaServerAuthority, libraryId: unknown, itemId: unknown, body: unknown, signal?: AbortSignal): Promise<RemoteItemState> {
    const patch = readPatch(body);
    const before = this.beginResolve(authority, libraryId);
    let detail: MediaServerDetail;
    try {
      detail = await this.manager.itemDetail(authority, libraryId, itemId, signal);
    } catch (error) {
      if (clearsOnly(patch) && error instanceof MediaServerError && error.code === "not-found") {
        return this.patchGoneUpstream(authority, before, itemId, patch, error);
      }
      throw error;
    }
    const resolved = this.finishResolve(authority, before, detail);
    if (resolved.item.type === "folder") throw invalid("That folder has no personal playback state.");
    if (!resolved.playable && (patch.position !== undefined || patch.duration !== undefined || patch.mediaSourceId !== undefined)) {
      throw invalid("That item has no playable media.");
    }
    if (patch.rating !== undefined && resolved.item.type === "episode") throw invalid("Only a film or a series can be rated.");
    if (patch.mediaSourceId !== undefined) {
      const versions = await this.manager.itemVersions(authority, resolved.library.id, resolved.item.id, signal);
      authority.assertCurrent();
      if (!versions.versions.some((version) => version.id === patch.mediaSourceId)) throw notFound("That media-server source is no longer available.");
    }
    // The title the write stands for, resolved before the state mutator: an episode needs one
    // parent read, which is the only thing here that waits.
    const written = await this.titleOfWrite(authority, resolved.library.id, resolved.item, signal);
    const centralStar = patch.favorite === true && resolved.item.type === "episode" && resolved.showKey !== undefined
      && written.title === undefined && written.detail?.item.type === "series"
      ? this.finishResolve(authority, before, written.detail) : undefined;
    const pathTitle = patch.favorite === false ? await this.titleOfPath?.() : undefined;
    authority.assertCurrent();
    const previousMap = this.mapOf(resolved.userId);
    const previous = projectableRecord(resolved.key, previousMap[resolved.key]);
    const record = this.build(previous, resolved, patch, this.store.prefs(resolved.userId).trackProgress, written.title);
    const onlyFavorite = patch.favorite !== undefined && patch.position === undefined && patch.duration === undefined
      && patch.watched === undefined && patch.rating === undefined && patch.mediaSourceId === undefined;
    // A star request also changes the title's shared watchlist, which the record alone does not
    // show: an episode can carry favorite: false while its show is starred through another item.
    // An explicit change (the last report of a playback, a watched toggle) is judged inside the
    // store's chain instead, so a concurrent write that failed and rolled back cannot make it
    // answer success without its own write. Only a periodic position may short-cut here.
    const explicit = patch.final === true || patch.watched !== undefined || (patch.position === 0 && patch.duration === 0);
    if (!explicit && previous && patch.favorite === undefined && sameRemoteRecord(previous, record)) {
      const data = this.store.userData(resolved.userId);
      const watchlist = watchlistOf(data);
      const same = {
        ...stateOf(previous, watchlist, data.ratings, starredShowsOf(previousMap, watchlist)),
        watched: this.seen(data, previous),
      };
      if (patch.rating === undefined || patch.rating === (same.rating ?? null)) return same;
    }
    let state!: RemoteItemState;
    let queued = 0;
    const apply = (next: State) => {
      this.assertWrite(next, authority, resolved);
      const beforeMap = this.mapOf(resolved.userId, next);
      const stored = projectableRecord(resolved.key, beforeMap[resolved.key]);
      const trackProgress = this.trackProgressOf(next, resolved.userId);
      const episodePatch = centralStar
        ? (({ favorite: _favorite, ...rest }) => rest)(patch)
        : patch;
      const built = this.build(stored, resolved, centralStar ? episodePatch : patch, trackProgress, written.title);
      if (centralStar) built.favorite = false;
      // An explicit change that changes nothing is judged here, in the store's chain, so a
      // concurrent write that failed and rolled back cannot make this one skip its own change.
      // Only a deferred change still owed is written then, and a failure still rejects.
      const held = next.userData?.[resolved.userId] ?? emptyUserData();
      const seen = this.seen(held, built);
      if (explicit && stored && patch.favorite === undefined && patch.rating === undefined && sameRemoteRecord(stored, built)
        && (patch.watched === undefined || patch.watched === seen)) {
        const watchlist = watchlistOf(held);
        state = { ...stateOf(stored, watchlist, held.ratings, starredShowsOf(beforeMap, watchlist)), watched: seen };
        return false;
      }
      let map: Record<string, unknown> = { ...beforeMap };
      // A read without the watch history knows an episode's title only from its record, and would
      // go on showing the star of a title the show no longer has.
      const formerStar = written.title !== undefined && resolved.showKey !== undefined
        && [...starredShowsOf(beforeMap, watchlistOf(held)).get(resolved.showKey) ?? []]
          .some((titleKey) => titleKey !== "" && titleKey !== titleKeyOf(written.title!));
      const skipCurrent = (centralStar !== undefined && onlyFavorite)
        || (patch.favorite === false && onlyFavorite && !stored && resolved.showKey !== undefined && !formerStar);
      if (!skipCurrent) map[resolved.key] = built;
      if (centralStar) {
        const show = this.build(
          projectableRecord(centralStar.key, map[centralStar.key]),
          centralStar,
          { favorite: true },
          trackProgress,
          written.title,
        );
        map[centralStar.key] = show;
        const showKey = centralStar.showKey ?? showKeyOf(show);
        for (const [key, value] of Object.entries(map)) {
          if (key === centralStar.key) continue;
          const other = validRecord(value);
          if (other?.type === "episode" && other.favorite && showKeyOf(other) === showKey) {
            map[key] = { ...(value as RemoteMediaRecord), favorite: false };
          }
        }
      }
      this.enforceBound(map, resolved.key, centralStar?.key);
      const data = { ...held };
      // One star per title: starring a remote item stars its title, and clearing the star clears
      // every remote record of that title with it.
      let watchlist = { ...watchlistOf(data) };
      let favorites: string[] = Array.isArray(data.favorites) ? [...data.favorites] : [];
      if (patch.favorite !== undefined && built.title) {
        const titleKey = titleKeyOf(built.title);
        if (patch.favorite && !centralStar) {
          if (watchlist[titleKey] === undefined) {
            watchlist[titleKey] = {
              type: built.title.type, id: built.title.id,
              name: written.name ?? built.name, addedAt: new Date().toISOString(),
            };
          }
        } else if (!patch.favorite) {
          ({ watchlist, favorites } = unstarTitle(map, data, built.title, pathTitle, resolved.showKey));
        }
      } else if (patch.favorite === false) {
        ({ watchlist, favorites } = unstarTitle(map, data, undefined, pathTitle, resolved.showKey));
      }
      if (noteUnsent(next.mediaConnections ?? [], resolved.userId, this.mapOf(resolved.userId, next), map)) this.onUnsent?.();
      const as = patch.rating === undefined ? undefined : ratedAs(built);
      let ratings = data.ratings;
      if (as) {
        ratings = withRating(ratings, as.type, as.ids, patch.rating!);
        if (!ratings) throw new MediaServerError("busy", "There is no room for another rating.");
        if (noteUnsentRating(next.mediaConnections ?? [], resolved.userId, map, as.type, as.ids)) this.onUnsent?.();
      }
      // A mark of a known title is the title's own: it goes to the history the catalogue reads. With
      // no history a film's mark still takes over from the status chosen before it.
      const known = patch.watched === undefined ? undefined : this.historyItem(built);
      if (known) {
        const trackers = this.trackProgressOf(next, resolved.userId) ? this.history!.trackers(resolved.userId) : [];
        queued = markByHand(data, known.ids, known.item, patch.watched!, new Date(), trackers);
        const episode = known.item.kind === "episode" ? known.item : undefined;
        if (!patch.watched && episode) stepBackBefore(data, known.ids, episode.season, episode.episode);
        // Another server may hold the same title.
        data.remoteMedia = map;
        this.noteWatched(data, episode ? "series" : "movie", known.ids, episode ? [episode] : [], patch.watched!, resolved.userId);
        map = data.remoteMedia ?? map;
      }
      const titleStatus = !known && patch.watched === true && !stored?.watched && built.title?.type === "movie"
        ? withoutStatusesBefore((data.titleStatus ?? {}) as Record<string, StoredTitleStatus>, "movie", this.titleIds("movie", built.title.id), new Date())
        : undefined;
      next.userData = { ...(next.userData ?? {}), [resolved.userId]: { ...data, remoteMedia: map, watchlist, favorites, ...(ratings ? { ratings } : {}), ...(titleStatus ? { titleStatus } : {}) } };
      const kept = validRecord(map[resolved.key]) ?? built;
      state = {
        ...stateOf(kept, watchlist, ratings, starredShowsOf(map, watchlist)),
        watched: this.seen(next.userData[resolved.userId]!, kept),
      };
      if (patch.favorite !== undefined && onlyFavorite
        && isDeepStrictEqual(beforeMap, map)
        && isDeepStrictEqual(watchlistOf(held), watchlist)
        && isDeepStrictEqual(Array.isArray(held.favorites) ? held.favorites : [], favorites)) return false;
    };
    const progressOnly = patch.position !== undefined || patch.duration !== undefined || patch.mediaSourceId !== undefined;
    // Clearing a position is an explicit action, not a periodic report: it is written at once,
    // also for clients that do not send final with it.
    const forgetting = patch.position === 0 && patch.duration === 0;
    if (patch.final !== true && !forgetting && patch.favorite === undefined && patch.watched === undefined && patch.rating === undefined && progressOnly) {
      await this.store.updateLater(apply);
    } else {
      await this.store.update(apply);
    }
    if (queued) this.history!.queued(resolved.userId);
    authority.assertCurrent();
    return state;
  }

  /** The account's own valid records, filtered to libraries still reachable by the verified
   *  identity. Used by later Home integration; nothing here reads another account's rows. */
  async list(authority: MediaServerAuthority, signal?: AbortSignal): Promise<RemoteItemState[]> {
    const user = this.currentActor(authority);
    const connections = this.store.mediaConnections();
    const libraries = this.store.remoteLibraries();
    const map = this.mapOf(user.id);
    const watchlist = watchlistOf(this.store.userData(user.id));
    const starredShows = starredShowsOf(map, watchlist);
    const out: RemoteItemState[] = [];
    for (const [key, value] of Object.entries(map)) {
      const record = projectableRecord(key, value);
      if (!record) continue;
      const connection = connections.find((candidate) => candidate.enabled && candidate.provider === record.provider && candidate.serverId === record.serverId && candidate.accountId === record.accountId);
      const library = connection ? libraries.find((candidate) => candidate.connectionId === connection.id && recordAttachedTo(record, candidate)) : undefined;
      if (!library || !remoteLibraryVisibleTo(connections, library, user)) continue;
      out.push(stateOf(record, watchlist, undefined, starredShows));
    }
    if (signal?.aborted) throw new ResourceError(401, "AUTH_REQUIRED");
    authority.assertCurrent();
    return out;
  }

  /** One account's own resume or favourite cards. Each distinct library is confirmed against
   *  the live remote policy before any of its stored labels are projected; a library that
   *  cannot be confirmed inside its deadline is dropped and the answer is marked partial,
   *  never returned as an empty or stale list. Local and add-on rows are built elsewhere and
   *  never depend on this call. */
  async cards(authority: MediaServerAuthority, options: RemoteCardsOptions, signal?: AbortSignal): Promise<RemoteCards> {
    const filter = options?.filter;
    if (filter !== "resume" && filter !== "favorites") throw invalid("The remote card filter is not supported.");
    const onHome = options.onHome === true;
    const skip = boundedCount(options.skip, 0, CARD_SKIP_MAX);
    const limit = boundedCount(options.limit, CARD_LIMIT_DEFAULT, CARD_LIMIT_MAX);
    const excluded = options.excludeTitles;
    const user = this.currentActor(authority);
    const connections = this.store.mediaConnections();
    const libraries = this.store.remoteLibraries();
    const attachments: Array<{ library: RemoteLibraryRecord; connection: MediaConnectionRecord }> = [];
    for (const library of libraries) {
      if (!remoteLibraryVisibleTo(connections, library, user)) continue;
      if (!cardLibraryWanted(filter, onHome, library)) continue;
      const connection = connections.find((candidate) => candidate.id === library.connectionId);
      if (!connection || !connection.enabled || !connection.secretRef) continue;
      attachments.push({ library, connection });
    }
    attachments.sort((left, right) => left.library.order - right.library.order || left.library.id.localeCompare(right.library.id));
    const groups = new Map<string, { library: RemoteLibraryRecord; connection: MediaConnectionRecord; records: RemoteMediaRecord[] }>();
    for (const [key, value] of Object.entries(this.mapOf(user.id))) {
      const record = projectableRecord(key, value);
      if (!record || !this.cardWanted(filter, record)) continue;
      // A title the caller draws elsewhere -- its own watchlist entry, or the library copy it is
      // folded onto -- is left out before anything is paged or counted.
      if (record.title && excluded?.has(titleKeyOf(record.title))) continue;
      const attachment = attachments.find((entry) => recordAttachedTo(record, entry.library)
        && entry.connection.provider === record.provider && entry.connection.serverId === record.serverId && entry.connection.accountId === record.accountId);
      if (!attachment) continue;
      const bucket = groups.get(attachment.library.id);
      if (bucket) bucket.records.push(record);
      else groups.set(attachment.library.id, { ...attachment, records: [record] });
    }
    const budget = new CardBudget(signal, onHome ? CARD_DEADLINE_HOME_MS : CARD_DEADLINE_MS);
    let partial = false;
    const confirmed: Array<{ library: RemoteLibraryRecord; connection: MediaConnectionRecord; records: RemoteMediaRecord[] }> = [];
    try {
      await runBounded([...groups.values()], CARD_CONCURRENCY, async (group) => {
        // A group the budget can no longer cover is a partial answer, never a network call.
        if (budget.exhausted || budget.remainingMs() <= 0) { partial = true; return; }
        const ok = await withinDeadline(
          (child) => this.manager.verifyLibrary(authority, group.library.id, child),
          budget.signal,
        );
        authority.assertCurrent();
        if (ok) confirmed.push(group);
        else partial = true;
      }, () => signal?.aborted === true);
    } finally {
      budget.close();
    }
    const seen = new Set<string>();
    const cards: RemoteHomeCard[] = [];
    for (const group of confirmed) {
      for (const record of group.records) {
        if (seen.has(record.key)) continue;
        seen.add(record.key);
        cards.push(this.cardOf(record, group.library));
      }
    }
    cards.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || left.key.localeCompare(right.key));
    // A record written before titles were stored has none: read it once, in the background, so the
    // next list draws it with the title it stands for. This answer is not held up by it.
    const untitled = confirmed.flatMap((group) => group.records
      .filter((record) => !record.title && !this.titleTried.has(record.key))
      .map((record) => ({ libraryId: group.library.id, record })))
      .slice(0, TITLE_BACKFILL_LIMIT);
    // A star given before stars were the title's: it becomes the title's star the first time a list
    // meets it. Clearing a star on any side clears these flags, so nothing else leaves one behind.
    const watchlist = watchlistOf(this.store.userData(user.id));
    const loose = confirmed.flatMap((group) => group.records)
      .filter((record) => record.favorite && record.title && watchlist[titleKeyOf(record.title)] === undefined);
    const stars = loose.length ? this.adoptStars(user.id, loose) : Promise.resolve();
    this.titleBackfill = untitled.length ? Promise.all([stars, this.backfillTitles(authority, user.id, untitled)]).then(() => undefined) : stars;
    const proof: CardProof = {
      actor: { id: user.id, secret: user.secret },
      filter,
      onHome,
      libraries: confirmed.map((group) => ({
        libraryId: group.library.id,
        connectionId: group.connection.id,
        provider: group.connection.provider,
        serverId: group.connection.serverId,
        accountId: group.connection.accountId,
        remoteId: group.library.remoteId,
        ...(group.library.remoteUuid === undefined ? {} : { remoteUuid: group.library.remoteUuid }),
        generation: group.connection.generation,
        secretRef: group.connection.secretRef,
      })),
    };
    if (signal?.aborted) throw new ResourceError(401, "AUTH_REQUIRED");
    authority.assertCurrent();
    const result: RemoteCards = { items: cards.slice(skip, skip + limit), total: cards.length, ...(partial ? { partial: true } : {}) };
    cardProofs.set(result, proof);
    this.assertCardsCurrent(authority, result);
    return result;
  }

  /** Writes the title's watchlist entry for remote records starred before a star was the title's. */
  private async adoptStars(userId: string, records: RemoteMediaRecord[]): Promise<void> {
    try {
      await this.store.update((next) => {
        const data = next.userData?.[userId];
        if (!data) return;
        const watchlist = { ...watchlistOf(data) };
        for (const record of records) {
          if (!record.title || watchlist[titleKeyOf(record.title)] !== undefined) continue;
          watchlist[titleKeyOf(record.title)] = { type: record.title.type, id: record.title.id, name: record.name, addedAt: record.updatedAt || new Date().toISOString() };
        }
        next.userData = { ...(next.userData ?? {}), [userId]: { ...data, watchlist } };
      });
    } catch (error) {
      log("WARN", "Media-server stars could not be kept", { reason: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Reads the title of records stored before titles were, a few at a time, and stores what it
   *  found. Nothing here fails a request: an item the server no longer answers is simply left. */
  private async backfillTitles(authority: MediaServerAuthority, userId: string, untitled: Array<{ libraryId: string; record: RemoteMediaRecord }>): Promise<void> {
    for (const { record } of untitled) this.titleTried.add(record.key);
    const found = new Map<string, RemoteTitle>();
    const names = new Map<string, string>();
    try {
      await runBounded(untitled, TITLE_BACKFILL_CONCURRENCY, async ({ libraryId, record }) => {
        const detail = await this.manager.itemDetail(authority, libraryId, record.itemId).catch(() => undefined);
        if (!detail) return;
        const { title, name } = await this.titleOfWrite(authority, libraryId, detail.item);
        if (title) found.set(record.key, title);
        if (name) names.set(record.key, name);
      }, () => false);
      if (!found.size) return;
      await this.store.update((next) => {
        const data = next.userData?.[userId];
        if (!data) return;
        const map = { ...(data.remoteMedia ?? {}) };
        const watchlist = { ...watchlistOf(data) };
        for (const [key, title] of found) {
          const stored = validRecord(map[key]);
          if (!stored || stored.title) continue;
          map[key] = { ...stored, title };
          // A star given before titles were stored is the title's star from now on.
          if (stored.favorite && watchlist[titleKeyOf(title)] === undefined) {
            watchlist[titleKeyOf(title)] = { type: title.type, id: title.id, name: names.get(key) ?? stored.name, addedAt: stored.updatedAt || new Date().toISOString() };
          }
        }
        next.userData = { ...(next.userData ?? {}), [userId]: { ...data, remoteMedia: map, watchlist } };
      });
    } catch (error) {
      log("WARN", "Media-server titles could not be read", { reason: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Clears the star of one title's remote records, inside a write the caller already has open:
   *  the title's own star is the one the catalogues and the library keep. */
  clearTitleFavorites(data: UserData, typeId: string, userId?: string): void {
    const map = { ...(data.remoteMedia ?? {}) };
    const shows = new Set<string>();
    for (const value of Object.values(data.remoteMedia ?? {})) {
      const record = validRecord(value);
      const showKey = record && showKeyOf(record);
      if (record?.title && titleKeyOf(record.title) === typeId && showKey !== undefined) shows.add(showKey);
    }
    let touched = false;
    for (const [key, value] of Object.entries(map)) {
      const record = validRecord(value);
      const showKey = record && showKeyOf(record);
      if (!record?.favorite || !(record.title ? titleKeyOf(record.title) === typeId : showKey !== undefined && shows.has(showKey))) continue;
      map[key] = { ...(value as RemoteMediaRecord), favorite: false };
      touched = true;
    }
    if (!touched) return;
    if (userId && noteUnsent(this.store.mediaConnections(), userId, data.remoteMedia ?? {}, map)) this.onUnsent?.();
    data.remoteMedia = map;
  }

  /** A mark made elsewhere reaches the account's own items of that film or of those episodes, inside
   *  a write the caller already has open, so their server hears of it as of a mark made here. */
  noteWatched(data: UserData, type: "movie" | "series", ids: readonly string[],
    episodes: ReadonlyArray<{ season: number; episode: number }>, watched: boolean, userId: string | undefined): void {
    const before = data.remoteMedia ?? {};
    const wanted = new Set(episodes.map(({ season, episode }) => `${season}:${episode}`));
    const map = { ...before };
    let touched = false;
    for (const [key, value] of Object.entries(before)) {
      // Read as it is stored first: forgetting a folder asks this once for each of its files.
      const held = value as Partial<RemoteMediaRecord> | null | undefined;
      if ((held?.watched === true) === watched || held?.title?.type !== type || !ids.includes(held.title.id)) continue;
      const record = projectableRecord(key, value);
      if (!record?.title) continue;
      if (type === "movie" ? record.type !== "movie" : record.type !== "episode" || !wanted.has(`${record.series?.season}:${record.series?.episode}`)) continue;
      map[key] = { ...(value as RemoteMediaRecord), watched };
      touched = true;
    }
    if (!touched) return;
    if (userId && noteUnsent(this.store.mediaConnections(), userId, before, map)) this.onUnsent?.();
    data.remoteMedia = map;
  }

  /** The ids a rating of the title may be kept under: the given ones, and the account's own items
   *  of media servers that are that title. */
  ratedIds(data: UserData, type: "movie" | "series", ids: readonly string[]): string[] {
    const items = Object.entries(data.remoteMedia ?? {}).flatMap(([key, value]) => {
      const record = projectableRecord(key, value);
      const as = record && ratedAs(record);
      return as?.type === type && as.ids.some((id) => ids.includes(id)) ? as.ids : [];
    });
    return [...new Set([...ids, ...items])];
  }

  /** Lets the media servers know of a rating changed with the title, inside an open write. */
  noteRating(data: UserData, type: "movie" | "series", ids: readonly string[], userId: string | undefined): void {
    const map = { ...(data.remoteMedia ?? {}) };
    if (!userId || !noteUnsentRating(this.store.mediaConnections(), userId, map, type, ids)) return;
    data.remoteMedia = map;
    this.onUnsent?.();
  }

  /** The marks of an account that its server has not been told about, one for each title there. */
  unsent(userId: string, connection: MediaConnectionRecord): UnsentMark[] {
    const records = Object.entries(this.mapOf(userId)).flatMap(([key, value]) => {
      const record = projectableRecord(key, value);
      return record && ofConnection(record, connection) ? [record] : [];
    });
    const ratings = this.store.userData(userId).ratings;
    const marks = new Map<string, UnsentMark>();
    for (const record of records) {
      for (const mark of MARKS) {
        const at = record.unsent?.[mark];
        if (at === undefined) continue;
        const itemId = markTarget(record, mark);
        const id = `${mark}\u0000${itemId}`;
        let found = marks.get(id);
        if (!found) {
          const same = records.filter((other) => markTarget(other, mark) === itemId);
          const { rating } = mark === "rating" ? ratingAnswer(ratings, ratedAs(record)) : {};
          const guid = same.find((other) => other.itemId === itemId)?.remoteGuid;
          found = {
            mark, itemId, rows: [],
            libraries: same.map((other) => ({ remoteId: other.remoteLibraryId, ...(other.libraryUuid === undefined ? {} : { uuid: other.libraryUuid }) })),
            on: mark === "rating" ? rating !== undefined : same.some((other) => other[mark]),
            ...(rating === undefined ? {} : { rating }),
            ...(guid === undefined ? {} : { guid }),
          };
          marks.set(id, found);
        }
        found.rows.push({ key: record.key, at });
      }
    }
    return [...marks.values()];
  }

  /** Forgets that marks wait, except those changed since. */
  async settle(userId: string, mark: RemoteMark, rows: UnsentMark["rows"]): Promise<void> {
    await this.store.update((state) => {
      const data = state.userData?.[userId];
      if (!data) return false;
      const map = this.mapOf(userId, state);
      let changed = false;
      for (const { key, at } of rows) {
        const record = map[key] as RemoteMediaRecord | undefined;
        if (record?.unsent?.[mark] !== at) continue;
        const { unsent, ...rest } = record;
        const { [mark]: _sent, ...waiting } = unsent!;
        map[key] = Object.keys(waiting).length ? { ...rest, unsent: waiting } : rest;
        changed = true;
      }
      if (!changed) return false;
      state.userData = { ...state.userData, [userId]: { ...data, remoteMedia: map } };
    });
  }

  /** Takes titles that were deleted from their server out of every account's records. */
  async forgetGoneTitles(titles: { provider: MediaServerKind; serverId: string; itemIds: ReadonlySet<string> }): Promise<void> {
    const held = Object.fromEntries(this.store.users().map((user) => {
      const data = this.store.userData(user.id);
      return [user.id, { ...data, remoteMedia: { ...(data.remoteMedia ?? {}) } }];
    }));
    if (!releaseGoneTitles({ userData: held }, titles, Date.now())) return;
    await this.store.update((next) => { releaseGoneTitles(next, titles, Date.now()); });
  }

  /** Puts the records of moved titles under the ids their server gave them, for every account. */
  async carryMoved(titles: Parameters<typeof carryMovedTitles>[1]): Promise<void> {
    const held = Object.fromEntries(this.store.users().map((user) => [user.id, { ...this.store.userData(user.id) }]));
    for (const id of titles.items.keys()) for (const key of [...this.seriesTitles.keys()]) if (key.endsWith(`\u0000${id}`)) this.seriesTitles.delete(key);
    if (!carryMovedTitles({ userData: held }, titles)) return;
    await this.store.update((state) => { carryMovedTitles(state, titles); });
  }

  /** Puts another title into every account's records of an item its server was told about: the
   *  film itself, or the episodes of the series. Positions and stars stay. */
  async retitle({ provider, serverId, item }: { provider: MediaServerKind; serverId: string; item: ProviderItem }): Promise<void> {
    if (item.type !== "movie" && item.type !== "series") return;
    const title = remoteTitleOf(item.type, item.providerIds);
    const next = (record: RemoteMediaRecord, stored: unknown, ratings: UserData["ratings"]): RemoteMediaRecord | undefined => {
      if (record.provider !== provider || record.serverId !== serverId) return undefined;
      const own = record.itemId === item.id;
      if (!own && record.series?.id !== item.id) return undefined;
      const { title: _old, ...rest } = stored as RemoteMediaRecord;
      const changed: RemoteMediaRecord = {
        ...rest,
        ...(own ? { name: item.name } : {}),
        ...(own && item.plexGuid !== undefined ? { remoteGuid: item.plexGuid } : {}),
        ...(record.series?.name === undefined ? {} : { series: { ...record.series, name: item.name } }),
        ...(title === undefined ? {} : { title }),
      };
      // A rating that stays with the old title is not one taken away from the new one.
      if (changed.unsent?.rating !== undefined && ratingAnswer(ratings, ratedAs(record)).rating !== ratingAnswer(ratings, ratedAs(changed)).rating) {
        const { rating: _waited, ...unsent } = changed.unsent;
        if (Object.keys(unsent).length) changed.unsent = unsent;
        else delete changed.unsent;
      }
      return changed;
    };
    for (const key of [...this.seriesTitles.keys()]) if (key.endsWith(`\u0000${item.id}`)) this.seriesTitles.delete(key);
    const touched = (data: UserData) => Object.entries(data.remoteMedia ?? {}).flatMap(([key, value]) => {
      const record = projectableRecord(key, value);
      const changed = record && next(record, value, data.ratings);
      return changed ? [[key, changed] as const] : [];
    });
    if (!this.store.users().some((user) => touched(this.store.userData(user.id)).length)) return;
    await this.store.update((state) => {
      for (const [userId, data] of Object.entries(state.userData ?? {})) {
        const changed = touched(data);
        if (!changed.length) continue;
        for (const [key] of changed) this.titleTried.delete(key);
        state.userData = { ...state.userData, [userId]: { ...data, remoteMedia: { ...data.remoteMedia, ...Object.fromEntries(changed) } } };
      }
    });
  }

  /** Zeroes the position of every remote record the given title keys stand for, and nothing else:
   *  a series key names one episode, so only that episode's record loses its place. The favourite
   *  and watched flags stay. */
  async forgetTitlePositions(userId: string | undefined, keys: ReadonlySet<string>): Promise<void> {
    if (!userId || !keys.size) return;
    await this.store.update((next) => {
      const data = next.userData?.[userId];
      if (!data) return;
      const map = { ...(data.remoteMedia ?? {}) };
      let touched = false;
      for (const [key, value] of Object.entries(map)) {
        const record = validRecord(value);
        if (!record?.title || !titleKeyForgotten(record, keys)) continue;
        if (record.position === 0 && record.duration === 0) continue;
        map[key] = { ...record, position: 0, duration: 0 };
        touched = true;
      }
      if (touched) next.userData = { ...(next.userData ?? {}), [userId]: { ...data, remoteMedia: map } };
    });
  }

  /** Re-proves a card projection before its JSON leaves. It reads the private proof, so a
   *  caller cannot mint one, and refuses unless the acting account is exactly the one the
   *  cards were projected for and every library still stands as it was captured: the same
   *  granted, enabled connection and identity, the same generation and secret, the same
   *  upstream library, and the switch that put the library in this projection still on. */
  assertCardsCurrent(authority: MediaServerAuthority, cards: unknown): void {
    const proof = typeof cards === "object" && cards !== null ? cardProofs.get(cards) : undefined;
    if (!proof) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
    authority.assertCurrent();
    if (authority.actor.id !== proof.actor.id || authority.actor.secret !== proof.actor.secret) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
    const user = findUserById(this.store.users(), proof.actor.id);
    if (!user || user.secret !== proof.actor.secret || user.disabled || user.mustChangePassword) throw new ResourceError(401, "AUTH_REQUIRED");
    const connections = this.store.mediaConnections();
    const libraries = this.store.remoteLibraries();
    for (const ref of proof.libraries) {
      const library = libraries.find((candidate) => candidate.id === ref.libraryId);
      const connection = connections.find((candidate) => candidate.id === ref.connectionId);
      if (!library || !connection || library.connectionId !== ref.connectionId || !connection.enabled || !connection.secretRef
        || connection.generation !== ref.generation || connection.secretRef !== ref.secretRef
        || connection.provider !== ref.provider || connection.serverId !== ref.serverId || connection.accountId !== ref.accountId
        || library.remoteId !== ref.remoteId || library.remoteUuid !== ref.remoteUuid || !cardLibraryWanted(proof.filter, proof.onHome, library)
        || !remoteLibraryVisibleTo(connections, library, user)) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
    }
  }

  /** Only a playable item with a real, unfinished position is a resume card; a favourite is
   *  whatever the account starred. A season is neither a card kind nor playable. */
  private cardWanted(filter: "resume" | "favorites", record: RemoteMediaRecord): boolean {
    if (record.type !== "movie" && record.type !== "series" && record.type !== "episode") return false;
    if (filter === "favorites") return record.favorite;
    if (record.type !== "movie" && record.type !== "episode") return false;
    if (record.watched || !(record.duration > 0)) return false;
    if (record.position < CARD_RESUME_MIN_POSITION) return false;
    return record.position / record.duration < CARD_FINISHED_RATIO;
  }

  private cardOf(record: RemoteMediaRecord, library: RemoteLibraryRecord): RemoteHomeCard {
    // A wide card draws the provider's landscape Thumb when the row reported one, else the
    // Backdrop it always drew; a role proved absent is left off rather than guessed at.
    const wide = record.thumbPresent === true
      ? remoteArtworkPath(library.id, record.itemId, "Thumb")
      : record.backdropAbsent === true ? undefined : remoteArtworkPath(library.id, record.itemId, "Backdrop");
    return {
      kind: "remote",
      key: record.key,
      title: record.name,
      provider: record.provider,
      libraryId: library.id,
      libraryName: library.name,
      itemId: record.itemId,
      itemType: record.type as "movie" | "series" | "episode",
      ...(record.mediaSourceId !== undefined ? { mediaSourceId: record.mediaSourceId } : {}),
      ...(record.series?.season !== undefined ? { season: record.series.season } : {}),
      ...(record.series?.episode !== undefined ? { episode: record.series.episode } : {}),
      ...(record.series?.name ? { seriesName: record.series.name } : {}),
      ...(record.primaryAbsent === true ? {} : { poster: remoteArtworkPath(library.id, record.itemId, "Primary") }),
      ...(wide === undefined ? {} : { wide }),
      ...(record.duration > 0 ? { progress: { position: record.position, duration: record.duration } } : {}),
      // The catalogue title this item stands for, when the provider named one: the merged
      // Continue watching card it belongs to.
      ...(record.title ? { identity: { type: record.title.type, id: record.title.id } } : {}),
      updatedAt: record.updatedAt,
    };
  }

  private mapOf(userId: string, state?: WriteState): Record<string, unknown> {
    const data = state ? state.userData?.[userId] : this.store.userData(userId);
    return { ...(data?.remoteMedia ?? {}) };
  }

  private assertWrite(state: WriteState, authority: MediaServerAuthority, resolved: ResolvedBase): void {
    authority.assertCurrent();
    const user = (state.users ?? []).find((candidate) => candidate.id === resolved.userId);
    if (!user || user.secret !== resolved.actorSecret || user.disabled || user.mustChangePassword) throw new ResourceError(401, "AUTH_REQUIRED");
    const connections = state.mediaConnections ?? [];
    const library = (state.remoteLibraries ?? []).find((candidate) => candidate.id === resolved.library.id);
    const connection = connections.find((candidate) => candidate.id === resolved.connection.id);
    if (!library || !connection || library.connectionId !== resolved.connection.id) throw notFound("That remote library does not exist.");
    if (connection.generation !== resolved.connection.generation || connection.secretRef !== resolved.connection.secretRef
      || connection.provider !== resolved.connection.provider || connection.serverId !== resolved.connection.serverId
      || connection.accountId !== resolved.connection.accountId || !connection.enabled) throw notFound("That remote library does not exist.");
    if (!remoteLibraryVisibleTo(connections, library, user)) throw notFound("That remote library does not exist.");
  }

  /** The preference as the state a write lands on holds it, with the same default the store's
   *  own `prefs` reader applies: absent means on. */
  private trackProgressOf(state: WriteState, userId: string): boolean {
    const prefs = state.userData?.[userId]?.prefs as Record<string, unknown> | undefined;
    return prefs?.trackProgress === undefined ? true : prefs.trackProgress === true;
  }

  private build(previous: RemoteMediaRecord | undefined, resolved: Resolved, patch: Patch, trackProgress: boolean, title?: RemoteTitle): RemoteMediaRecord {
    // The detail route answers the public projection, so an absent role reads as a missing
    // path here. Unknown roles keep a path, which leaves the flag unset. The wide path is the
    // Thumb when the row had one, which is what tells the two landscape roles apart.
    const shown = resolved.item as PublicRemoteItem;
    const record: RemoteMediaRecord = {
      key: resolved.key,
      provider: resolved.connection.provider,
      serverId: resolved.connection.serverId,
      accountId: resolved.connection.accountId,
      itemId: resolved.item.id,
      remoteLibraryId: resolved.library.remoteId,
      ...(capabilitiesOf(resolved.connection.provider)?.namespacedItemIds === true
        ? { libraryUuid: resolved.library.remoteUuid }
        : {}),
      type: resolved.item.type,
      name: resolved.item.name,
      position: resolved.playable ? previous?.position ?? 0 : 0,
      duration: resolved.playable ? previous?.duration ?? 0 : 0,
      favorite: previous?.favorite ?? false,
      watched: previous?.watched ?? false,
      // The time of the last play or watched mark: Continue watching orders by it and a title
      // marked dropped comes back only after it. A favourite or a rating is not a play.
      updatedAt: noPlay(patch) && previous?.updatedAt ? previous.updatedAt : new Date().toISOString(),
    };
    if (resolved.remoteGuid !== undefined) record.remoteGuid = resolved.remoteGuid;
    if (shown.poster === undefined) record.primaryAbsent = true;
    if (shown.fanart === undefined) record.backdropAbsent = true;
    if (shown.wide !== undefined && shown.wide !== shown.fanart) record.thumbPresent = true;
    const series = seriesOf(resolved.item);
    if (series) record.series = series;
    if (resolved.playable && previous?.mediaSourceId !== undefined) record.mediaSourceId = previous.mediaSourceId;
    if (resolved.playable && trackProgress) {
      // Switching the chosen version is switching the stream, so a stale position no longer
      // belongs to what a resume would find.
      if (patch.mediaSourceId !== undefined && patch.mediaSourceId !== record.mediaSourceId) {
        record.position = 0;
        record.duration = 0;
      }
      if (patch.position !== undefined) record.position = patch.position;
      if (patch.duration !== undefined) record.duration = patch.duration;
      if (patch.mediaSourceId !== undefined) record.mediaSourceId = patch.mediaSourceId;
    }
    if (previous?.unsent) record.unsent = previous.unsent;
    if (title) record.title = title;
    else if (previous?.title) record.title = previous.title;
    if (patch.favorite !== undefined) record.favorite = patch.favorite;
    if (patch.watched !== undefined) record.watched = patch.watched;
    return record;
  }

  /** Bounds one account's map. A full map with no non-favorite row to drop refuses the write
   *  rather than silently discarding a favorite. A row whose mark still waits goes last. */
  private enforceBound(map: Record<string, unknown>, ...protectedKeys: Array<string | undefined>): void {
    if (Object.keys(map).length <= MAX_RECORDS) return;
    const protectedSet = new Set(protectedKeys);
    const evictable = Object.keys(map)
      .filter((candidate) => !protectedSet.has(candidate))
      .map((candidate) => ({ key: candidate, record: validRecord(map[candidate]) }))
      .filter((entry): entry is { key: string; record: RemoteMediaRecord } => entry.record !== undefined && !entry.record.favorite)
      .sort((left, right) => Number(Boolean(left.record.unsent)) - Number(Boolean(right.record.unsent)) || left.record.updatedAt.localeCompare(right.record.updatedAt));
    while (Object.keys(map).length > MAX_RECORDS && evictable.length) {
      const victim = evictable.shift()!;
      delete map[victim.key];
    }
    if (Object.keys(map).length > MAX_RECORDS) throw new MediaServerError("busy", "The remote media state has no room for a new item.");
  }
}

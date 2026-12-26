import { createHash, randomBytes } from "node:crypto";
import { AppError } from "./errors.js";
import { log } from "./logger.js";
import { gatewayGaveUp, type ServerTitles } from "./media-server-delete.js";
import type { MediaServerAuthority, MediaServerManager, RemoteChange } from "./media-server-manager.js";
import { waiting } from "./media-server-moves.js";
import type { ProviderItem } from "./media-server-provider.js";
import { isMediaServerError, MediaServerError, type MediaServerKind } from "./media-server-types.js";
import { changeNotAllowed, MATCHES_MAX, type MatchQuery, type ProviderMatch } from "./remote-matching.js";

const HELD_MS = 15 * 60_000;
const SEARCHES_MAX = 200;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** Plex sets the name at once and the ids a moment later, Emby 4.9 the other way round for a series. */
const LOOK_AGAIN_MS = [0, 700, 1_500, 3_000];
const REFUSED = new Set([401, 403]);

export interface MatchSearch {
  token: string;
  name: string;
  type: "movie" | "series";
  server: string;
  library: string;
  items: Array<{ id: string; name: string; year?: number; overview?: string; poster?: string; source?: string }>;
}

/** `joined`: Plex made one title of two, and `itemId` is the one that stayed.
 *  `unknown`: the title is still as it was, and the server may yet change it. */
export interface MatchResult { outcome: "changed" | "joined" | "not-changed" | "unknown"; itemId?: string; name?: string }

export interface MediaServerMatchingDeps {
  mediaServers: Pick<MediaServerManager, "openChange" | "forgetTitles" | "forgetTitleData">;
  inUse(titles: ServerTitles): boolean;
  /** Whether a title is being moved, so its id here may be about to end. */
  moving(titles: ServerTitles): boolean;
  markGone(titles: ServerTitles): Promise<void>;
  /** Puts the new title into the records every account has of the item. */
  retitle(item: { provider: MediaServerKind; serverId: string; item: ProviderItem }): Promise<void>;
  forgetSearches(connectionId: string): void;
  /** Serves a picture from the internet through this app. */
  poster(url: string): string | undefined;
  /** The servers a title is being changed on right now, deletes included. */
  running: Set<string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface Held {
  actorId: string;
  actorSecret: string;
  libraryId: string;
  itemId: string;
  stamp: string;
  matches: ProviderMatch[];
  expiresAt: number;
}

const invalid = (message: string) => new MediaServerError("invalid-input", message);
const changed = () => new AppError("The title changed in the meantime. Search again.", "err.remoteMatchChanged", 409);
const joins = () => new AppError("The library already holds that title, and Plex would join the two.", "err.remoteMatchJoins", 409);
const inUseError = () => new AppError("The title is being played or copied. Try again when it ends.", "err.remoteDeleteInUse", 409);
const plain = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};

const readQuery = (body: unknown): MatchQuery => {
  const { title, year } = plain(body);
  if (typeof title !== "string" || !title.trim() || title.length > 256 || /[\u0000-\u001f\u007f]/.test(title)) throw invalid("The title to search for is malformed.");
  if (year !== undefined && (typeof year !== "number" || !Number.isInteger(year) || year < 1800 || year > 3000)) throw invalid("The year to search for is malformed.");
  return { title: title.trim(), ...(year === undefined ? {} : { year: year as number }) };
};

/** Who the server says the item is. */
const identityOf = (item: ProviderItem): string => createHash("sha256").update(JSON.stringify([
  item.type, item.name, item.year ?? null, item.plexGuid ?? "",
  item.providerIds.imdb ?? "", item.providerIds.tmdb ?? "", item.providerIds.tvdb ?? "",
])).digest("hex");

/** Whether the item already is the title that was chosen. */
const isMatch = (item: ProviderItem, match: ProviderMatch): boolean => match.guid !== undefined
  ? item.plexGuid === match.guid
  : Object.entries(match.ids ?? {}).some(([name, id]) => (item.providerIds as Record<string, string | undefined>)[name.toLowerCase()] === id);

/** Telling a media server which title an item is, and asking it to look up what it lacks. */
export class MediaServerMatching {
  private readonly searches = new Map<string, Held>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: MediaServerMatchingDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  }

  async search(authority: MediaServerAuthority, libraryId: unknown, itemId: unknown, body: unknown, signal?: AbortSignal): Promise<MatchSearch> {
    const query = readQuery(body);
    const change = await this.deps.mediaServers.openChange(authority, "editMetadata", libraryId, itemId, signal);
    const { provider, token, connection } = change;
    const { searchMatches } = provider;
    if (!searchMatches || !(await this.rights(change)).identify) throw changeNotAllowed();
    const item = await this.item(change);
    const matches = (await change.read(() => searchMatches.call(provider, token, item, query, change.signal))).slice(0, MATCHES_MAX);
    change.stillMay();
    for (const [key, held] of this.searches) if (held.expiresAt <= this.now()) this.searches.delete(key);
    while (this.searches.size >= SEARCHES_MAX) this.searches.delete(this.searches.keys().next().value as string);
    const key = randomBytes(32).toString("base64url");
    this.searches.set(key, {
      actorId: authority.actor.id,
      actorSecret: authority.actor.secret,
      libraryId: change.library.id,
      itemId: change.itemId,
      stamp: this.stamp(change, item),
      matches,
      expiresAt: this.now() + HELD_MS,
    });
    return {
      token: key,
      name: item.name,
      type: item.type,
      server: connection.name,
      library: change.library.name,
      items: matches.map((match, index) => {
        const poster = match.image === undefined ? undefined : this.deps.poster(match.image);
        return {
          id: String(index),
          name: match.name,
          ...(match.year === undefined ? {} : { year: match.year }),
          ...(match.overview === undefined ? {} : { overview: match.overview }),
          ...(poster === undefined ? {} : { poster }),
          ...(match.source === undefined ? {} : { source: match.source }),
        };
      }),
    };
  }

  async apply(authority: MediaServerAuthority, libraryId: unknown, itemId: unknown, body: unknown, signal?: AbortSignal): Promise<MatchResult> {
    const { token, id, join } = plain(body);
    const held = typeof token === "string" && TOKEN.test(token) ? this.searches.get(token) : undefined;
    if (!held || held.expiresAt <= this.now() || held.actorId !== authority.actor.id || held.actorSecret !== authority.actor.secret
      || held.libraryId !== libraryId || held.itemId !== itemId) throw changed();
    const match = typeof id === "string" && /^\d{1,2}$/.test(id) ? held.matches[Number(id)] : undefined;
    if (!match) throw invalid("The chosen title is not one of those found.");

    const change = await this.deps.mediaServers.openChange(authority, "editMetadata", libraryId, itemId, signal);
    const lock = `${change.connection.provider}\u0000${change.connection.serverId}`;
    if (this.deps.running.has(lock)) throw new MediaServerError("busy", "Another title of the server is being changed.");
    this.deps.running.add(lock);
    try {
      const { provider, connection } = change;
      const before = await this.item(change);
      if (this.stamp(change, before) !== held.stamp) throw changed();
      const scope = { remoteId: change.library.remoteId, type: change.library.type, ...(change.library.remoteUuid === undefined ? {} : { uuid: change.library.remoteUuid }) };
      const twin = provider.matchTwin && await change.read(() => provider.matchTwin!(change.token, scope, before, match, change.signal));
      if (twin && join !== true) throw joins();
      const result = await this.send(change, before, match, twin);
      this.searches.delete(token as string);
      log("INFO", "Media-server title identification ended", {
        actor: change.user.username, connectionId: connection.id, libraryId: change.library.id, itemId: change.itemId,
        before: before.name, after: result.name, outcome: result.outcome,
      });
      return result;
    } finally {
      this.deps.running.delete(lock);
    }
  }

  async refresh(authority: MediaServerAuthority, libraryId: unknown, itemId: unknown, signal?: AbortSignal): Promise<{ outcome: "requested" }> {
    const change = await this.deps.mediaServers.openChange(authority, "editMetadata", libraryId, itemId, signal);
    const { provider, token, connection } = change;
    const { refreshItem } = provider;
    if (!refreshItem || !(await this.rights(change)).refresh) throw changeNotAllowed();
    const item = await change.read(() => provider.detail(token, connection.accountId, change.itemId, change.signal));
    if (item.type === "folder") throw invalid("A folder of the media server cannot be refreshed.");
    try {
      await change.send((leaving) => refreshItem.call(provider, token, change.itemId, leaving));
    } catch (error) {
      if (isMediaServerError(error) && error.status !== undefined && REFUSED.has(error.status)) throw changeNotAllowed();
      throw error;
    }
    this.deps.mediaServers.forgetTitleData(connection.id);
    this.deps.forgetSearches(connection.id);
    return { outcome: "requested" };
  }

  private async rights(change: RemoteChange) {
    const { provider, token, connection } = change;
    if (!provider.changeRights) throw changeNotAllowed();
    return change.read(() => provider.changeRights!(token, connection.accountId, change.signal));
  }

  private async item(change: RemoteChange): Promise<ProviderItem & { type: "movie" | "series" }> {
    const { provider, token, connection } = change;
    provider.forgetTitles?.();
    const item = await change.read(() => provider.detail(token, connection.accountId, change.itemId, change.signal));
    if ((item.type !== "movie" && item.type !== "series") || item.musicVideo) throw invalid("Only a film or a series can be identified.");
    return item as ProviderItem & { type: "movie" | "series" };
  }

  private stamp(change: RemoteChange, item: ProviderItem): string {
    return `${change.connection.id}:${change.connection.generation}:${identityOf(item)}`;
  }

  private async send(change: RemoteChange, before: ProviderItem, match: ProviderMatch, twin: { id: string; episodeIds: string[] } | undefined): Promise<MatchResult> {
    const { provider, token, connection, itemId } = change;
    if (!provider.applyMatch) throw changeNotAllowed();
    const titles: ServerTitles = { provider: connection.provider, serverId: connection.serverId, itemIds: new Set([itemId, ...twin?.episodeIds ?? []]) };
    let sent = false;
    let failure: unknown;
    try {
      await change.send((signal) => {
        if (this.deps.moving(titles)) throw waiting();
        // A joined item loses its id, and whatever plays it with it.
        if (twin && this.deps.inUse(titles)) throw inUseError();
        sent = true;
        return provider.applyMatch!(token, itemId, match, signal);
      });
    } catch (error) {
      if (!sent) throw error;
      failure = error;
    }
    if (isMediaServerError(failure) && failure.status !== undefined && REFUSED.has(failure.status)) throw changeNotAllowed();
    const after = await this.look(change, before, match);
    if (after === "gone") {
      this.deps.mediaServers.forgetTitles(connection.id, titles.itemIds);
      this.deps.forgetSearches(connection.id);
      if (!twin) return { outcome: "unknown" };
      await this.records(connection.id, () => this.deps.markGone(titles));
      return { outcome: "joined", itemId: twin.id, name: match.name };
    }
    this.deps.mediaServers.forgetTitleData(connection.id);
    this.deps.forgetSearches(connection.id);
    const other = after !== undefined && identityOf(after) !== identityOf(before);
    if (other) await this.records(connection.id, () => this.deps.retitle({ provider: connection.provider, serverId: connection.serverId, item: after }));
    // Choosing the title it already is changes nothing, and the server says yes to that too.
    if (other || (failure === undefined && after !== undefined && isMatch(after, match))) return { outcome: "changed", itemId, name: after.name };
    const refused = isMediaServerError(failure) && failure.status !== undefined && !gatewayGaveUp(failure.status);
    return { outcome: refused && after !== undefined ? "not-changed" : "unknown" };
  }

  /** The item as it is afterwards. No answer is undefined. */
  private async look(change: RemoteChange, before: ProviderItem, match: ProviderMatch): Promise<ProviderItem | "gone" | undefined> {
    const { provider, token, connection, itemId } = change;
    let found: ProviderItem | undefined;
    for (const wait of LOOK_AGAIN_MS) {
      if (wait) await this.sleep(wait);
      provider.forgetTitles?.();
      try {
        found = await change.look((signal) => provider.detail(token, connection.accountId, itemId, signal));
        if ((identityOf(found) !== identityOf(before) || isMatch(found, match)) && Object.keys(found.providerIds).length
          && (found.name !== before.name || found.name === match.name)) return found;
      } catch (error) {
        if (isMediaServerError(error) && error.code === "not-found") return "gone";
      }
    }
    return found;
  }

  private async records(connectionId: string, write: () => Promise<void>): Promise<void> {
    await write().catch((error: unknown) =>
      log("WARN", "The records of an identified media-server title were not updated", { connectionId, reason: error instanceof Error ? error.message : String(error) }));
  }
}

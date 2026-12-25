import { createHash, randomBytes } from "node:crypto";
import { AppError } from "./errors.js";
import { log } from "./logger.js";
import type { MediaServerAuthority, MediaServerManager, RemoteChange } from "./media-server-manager.js";
import type { ProviderItem } from "./media-server-provider.js";
import { isMediaServerError, MediaServerError, type MediaServerKind } from "./media-server-types.js";
import { deletionNotAllowed, remoteName, type ProviderDeletion } from "./remote-deletion.js";

const CONFIRM_MS = 5 * 60_000;
const SNAPSHOTS_MAX = 200;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** A server may answer before its own list has caught up with the delete. */
const LOOK_AGAIN_MS = [0, 500, 1_500, 3_000];
const REFUSED = new Set([400, 401, 403]);

export interface DeletionPreview {
  token: string;
  name: string;
  type: ProviderItem["type"];
  seriesName?: string;
  season?: number;
  server: string;
  library: string;
  episodes: number;
  versions: number;
  /** The last part of the folder that goes whole. */
  folder?: string;
  /** What has to be typed first. */
  confirmTitle?: string;
}

/** `gone`: no longer on the server, although it never said that it deleted the item.
 *  `unknown`: the server does not answer, or did not answer the delete and still lists the item. */
export type DeletionOutcome = "deleted" | "gone" | "not-deleted" | "unknown";

/** Titles of one server, whichever connection or library here leads to them. */
/** What a proxy in front of the server answers when it stopped waiting for it. */
export const gatewayGaveUp = (status: number): boolean => status === 408 || (status >= 502 && status <= 504);

export interface ServerTitles { provider: MediaServerKind; serverId: string; itemIds: ReadonlySet<string> }

export interface MediaServerDeletionsDeps {
  mediaServers: Pick<MediaServerManager, "openChange" | "restrictedLibraries" | "forgetTitles">;
  /** Whether anybody plays or copies one of the titles through this app right now. */
  inUse(titles: ServerTitles): boolean;
  /** Takes the titles out of the records of every account. */
  markGone(titles: ServerTitles): Promise<void>;
  /** Drops what was found before the titles went. */
  forgetSearches(connectionId: string): void;
  /** The servers a title is being changed on right now. */
  running: Set<string>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface Snapshot {
  actorId: string;
  actorSecret: string;
  libraryId: string;
  itemId: string;
  stamp: string;
  confirmTitle?: string;
  expiresAt: number;
}

const changed = () => new AppError("The title or its files changed. Look at what would be deleted again.", "err.remoteDeleteChanged", 409);
const inUseError = () => new AppError("The title is being played or copied. Try again when it ends.", "err.remoteDeleteInUse", 409);
const plainTitle = (value: string): string => value.normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();

const stampOf = (change: RemoteChange, found: ProviderDeletion): string => createHash("sha256").update(JSON.stringify([
  change.connection.id, change.connection.generation, change.connection.secretRef ?? "",
  found.item.id, found.item.type, found.item.name, found.item.year ?? null, found.item.plexGuid ?? "",
  found.item.providerIds.imdb ?? "", found.item.providerIds.tmdb ?? "", found.item.providerIds.tvdb ?? "",
  [...found.episodeIds].sort(), [...found.alsoIds ?? []].sort(), found.versions, found.folder ?? "", [...found.files].sort(), found.stamp,
])).digest("hex");

/** Deleting one title of a media server: what would go, then the delete itself, which happens
 *  only when everything read again right before it is the same. */
export class MediaServerDeletions {
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly deps: MediaServerDeletionsDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => { setTimeout(resolve, ms); }));
  }

  async preview(authority: MediaServerAuthority, libraryId: unknown, itemId: unknown, signal?: AbortSignal): Promise<DeletionPreview> {
    const change = await this.deps.mediaServers.openChange(authority, "manageFiles", libraryId, itemId, signal);
    const found = await this.read(change);
    const { item } = found;
    const typed = item.type === "season" || item.type === "series" || found.folder !== undefined;
    const confirmTitle = typed ? (item.type === "season" ? item.seriesName ?? item.name : item.name) : undefined;
    for (const [token, held] of this.snapshots) if (held.expiresAt <= this.now()) this.snapshots.delete(token);
    while (this.snapshots.size >= SNAPSHOTS_MAX) this.snapshots.delete(this.snapshots.keys().next().value as string);
    const token = randomBytes(32).toString("base64url");
    this.snapshots.set(token, {
      actorId: authority.actor.id,
      actorSecret: authority.actor.secret,
      libraryId: change.library.id,
      itemId: change.itemId,
      stamp: stampOf(change, found),
      ...(confirmTitle === undefined ? {} : { confirmTitle }),
      expiresAt: this.now() + CONFIRM_MS,
    });
    return {
      token,
      name: item.name,
      type: item.type,
      ...(item.seriesName === undefined ? {} : { seriesName: item.seriesName }),
      ...(item.season === undefined ? {} : { season: item.season }),
      server: change.connection.name,
      library: change.library.name,
      episodes: found.episodeIds.length,
      versions: found.versions,
      ...(found.folder === undefined ? {} : { folder: remoteName(found.folder) }),
      ...(confirmTitle === undefined ? {} : { confirmTitle }),
    };
  }

  async remove(authority: MediaServerAuthority, libraryId: unknown, itemId: unknown, body: unknown, signal?: AbortSignal): Promise<{ outcome: DeletionOutcome }> {
    const { token, title } = (typeof body === "object" && body !== null && !Array.isArray(body) ? body : {}) as { token?: unknown; title?: unknown };
    const held = typeof token === "string" && TOKEN.test(token) ? this.snapshots.get(token) : undefined;
    if (!held || held.expiresAt <= this.now() || held.actorId !== authority.actor.id || held.actorSecret !== authority.actor.secret
      || held.libraryId !== libraryId || held.itemId !== itemId) throw changed();
    if (held.confirmTitle !== undefined && (typeof title !== "string" || plainTitle(title) !== plainTitle(held.confirmTitle))) {
      throw new AppError("The typed title is not the title to delete.", "err.remoteDeleteTitle", 400);
    }
    this.snapshots.delete(token as string);

    const change = await this.deps.mediaServers.openChange(authority, "manageFiles", libraryId, itemId, signal);
    const lock = `${change.connection.provider}\u0000${change.connection.serverId}`;
    if (this.deps.running.has(lock)) throw new MediaServerError("busy", "Another title of the server is being changed.");
    this.deps.running.add(lock);
    try {
      const found = await this.read(change);
      if (stampOf(change, found) !== held.stamp) throw changed();
      const outcome = await this.send(change, found);
      log("INFO", "Media-server title delete ended", {
        actor: change.user.username, connectionId: change.connection.id, libraryId: change.library.id,
        itemId: change.itemId, title: found.item.name, episodes: found.episodeIds.length, outcome,
      });
      return { outcome };
    } finally {
      this.deps.running.delete(lock);
    }
  }

  private async read(change: RemoteChange): Promise<ProviderDeletion> {
    const read = change.provider.deletion;
    const holds = change.provider.libraryHolds;
    if (!read || !holds) throw deletionNotAllowed();
    const { provider, token, connection, signal } = change;
    const found = await change.read(() => read.call(provider, token, connection.accountId, change.itemId, signal));
    const paths = [...(found.folder === undefined ? [] : [found.folder]), ...found.files];
    for (const library of this.deps.mediaServers.restrictedLibraries(change)) {
      const scope = { remoteId: library.remoteId, type: library.type, ...(library.remoteUuid === undefined ? {} : { uuid: library.remoteUuid }) };
      // A library that cannot be read may hold the files as well as not, so nothing is deleted.
      const held = await change.read(() => holds.call(provider, token, connection.accountId, scope, paths, signal))
        .catch((error: unknown) => {
          if (signal.aborted) throw error;
          throw new AppError("It could not be checked whether the files are in another library too.", "err.remoteDeleteUnchecked", 409);
        });
      if (held) throw new AppError("The files are in another library too, where this account may not delete.", "err.remoteDeleteElsewhere", 403);
    }
    if (this.deps.inUse(this.titles(change, found))) throw inUseError();
    change.stillMay();
    return found;
  }

  private titles(change: RemoteChange, found: ProviderDeletion): ServerTitles {
    return { provider: change.connection.provider, serverId: change.connection.serverId, itemIds: new Set([change.itemId, ...found.episodeIds, ...found.alsoIds ?? []]) };
  }

  private async send(change: RemoteChange, found: ProviderDeletion): Promise<DeletionOutcome> {
    const { provider, token, itemId } = change;
    if (!provider.deleteItem) throw deletionNotAllowed();
    const titles = this.titles(change, found);
    let sent = false;
    let failure: unknown;
    try {
      await change.send((signal) => {
        if (this.deps.inUse(titles)) throw inUseError();
        sent = true;
        return provider.deleteItem!(token, itemId, signal);
      });
    } catch (error) {
      if (!sent) throw error;
      failure = error;
    }
    const refused = isMediaServerError(failure) && failure.status !== undefined && REFUSED.has(failure.status);
    const there = await this.stillThere(change, found.item, refused ? [0] : LOOK_AGAIN_MS);
    if (there && refused) throw deletionNotAllowed();
    this.deps.mediaServers.forgetTitles(change.connection.id, titles.itemIds);
    this.deps.forgetSearches(change.connection.id);
    if (there === undefined) return "unknown";
    // Without an answer the server may still be at it: a long series takes longer than a request.
    const answered = failure === undefined || (isMediaServerError(failure) && failure.status !== undefined && !gatewayGaveUp(failure.status));
    if (there) return answered ? "not-deleted" : "unknown";
    await this.deps.markGone(titles).catch((error: unknown) =>
      log("WARN", "The records of a deleted media-server title were not updated", { connectionId: change.connection.id, reason: error instanceof Error ? error.message : String(error) }));
    return failure === undefined ? "deleted" : "gone";
  }

  /** Looks the item up by its id, not in its library: one that only left the library was not
   *  deleted. No answer is undefined. */
  private async stillThere(change: RemoteChange, before: ProviderItem, waits: readonly number[]): Promise<boolean | undefined> {
    const { provider, token, connection, itemId } = change;
    let there: boolean | undefined;
    for (const wait of waits) {
      if (wait) await this.sleep(wait);
      provider.forgetTitles?.();
      try {
        const now = await change.look((signal) => provider.detail(token, connection.accountId, itemId, signal));
        // Plex gives the id of a deleted title to a new one.
        if (now.plexGuid !== before.plexGuid) return false;
        there = true;
      } catch (error) {
        if (isMediaServerError(error) && error.code === "not-found") return false;
      }
    }
    return there;
  }
}

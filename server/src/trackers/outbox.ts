import { randomBytes } from "node:crypto";
import type { UserData } from "../users.js";
import type { OutboxEntry, TrackerProvider } from "./types.js";

/** `tt\d+` → { imdb }, `tmdb:\d+` → { tmdb }; anything else → undefined. */
export function trackerIds(titleId: string): OutboxEntry["ids"] | undefined {
  if (/^tt\d+$/.test(titleId)) return { imdb: titleId };
  const tmdb = /^tmdb:(\d+)$/.exec(titleId);
  if (tmdb) return { tmdb: Number(tmdb[1]) };
  return undefined;
}

export function outboxOf(data: Pick<UserData, "trackerOutbox">): Record<string, OutboxEntry> {
  return (data.trackerOutbox ?? {}) as Record<string, OutboxEntry>;
}

function idsFor(titleId: string, aliases: readonly string[]): OutboxEntry["ids"] | undefined {
  const ids = [titleId, ...aliases].map(trackerIds).filter((value) => value !== undefined);
  const imdb = ids.find((value) => value.imdb !== undefined)?.imdb;
  const tmdb = ids.find((value) => value.tmdb !== undefined)?.tmdb;
  if (imdb === undefined && tmdb === undefined) return undefined;
  return {
    ...(imdb === undefined ? {} : { imdb }),
    ...(tmdb === undefined ? {} : { tmdb }),
  };
}

function nextOutboxId(outbox: Record<string, OutboxEntry>): string {
  let id = randomBytes(16).toString("hex");
  while (Object.prototype.hasOwnProperty.call(outbox, id)) id = randomBytes(16).toString("hex");
  return id;
}

function sameItem(
  entry: OutboxEntry,
  provider: TrackerProvider,
  item: { kind: "movie" | "episode"; season: number; episode: number },
  ids: OutboxEntry["ids"],
): boolean {
  return entry.provider === provider
    && entry.kind === item.kind
    && entry.season === (item.kind === "movie" ? 0 : item.season)
    && entry.episode === (item.kind === "movie" ? 0 : item.episode)
    && entry.ids.imdb === ids.imdb
    && entry.ids.tmdb === ids.tmdb;
}

/** Adds one entry per provider to `data.trackerOutbox` (key: random 16-byte hex id). */
export function queueTrackerSend(
  data: UserData,
  providers: readonly TrackerProvider[],
  item: { kind: "movie" | "episode"; titleId: string; aliases?: readonly string[]; season: number; episode: number },
  watchedAt: string | "released",
  now: Date,
): number {
  if (providers.length === 0) return 0;
  const ids = idsFor(item.titleId, item.aliases ?? []);
  if (!ids) return 0;
  const outbox = { ...outboxOf(data) };
  let added = 0;
  for (const provider of providers) {
    for (const [id, entry] of Object.entries(outbox)) {
      if (entry.action === "remove" && sameItem(entry, provider, item, ids)) delete outbox[id];
    }
    const id = nextOutboxId(outbox);
    outbox[id] = {
      provider,
      kind: item.kind,
      ids,
      season: item.kind === "movie" ? 0 : item.season,
      episode: item.kind === "movie" ? 0 : item.episode,
      watchedAt,
      queuedAt: now.toISOString(),
    };
    added += 1;
  }
  if (added > 0) data.trackerOutbox = outbox;
  return added;
}

/** Queues one history removal per provider and drops every still-queued entry
 *  (add or remove) for the same provider and item, so a mark undone before
 *  delivery costs no request and two unwatch marks cost one. Returns the number
 *  of entries added. */
export function queueTrackerRemoval(
  data: UserData,
  providers: readonly TrackerProvider[],
  item: { kind: "movie" | "episode"; titleId: string; aliases?: readonly string[]; season: number; episode: number },
  now: Date,
): number {
  if (providers.length === 0) return 0;
  const ids = idsFor(item.titleId, item.aliases ?? []);
  if (!ids) return 0;
  const outbox = { ...outboxOf(data) };
  let added = 0;
  for (const provider of providers) {
    for (const [id, entry] of Object.entries(outbox)) {
      if (sameItem(entry, provider, item, ids)) delete outbox[id];
    }
    const id = nextOutboxId(outbox);
    outbox[id] = {
      provider,
      kind: item.kind,
      ids,
      season: item.kind === "movie" ? 0 : item.season,
      episode: item.kind === "movie" ? 0 : item.episode,
      watchedAt: now.toISOString(),
      queuedAt: now.toISOString(),
      action: "remove",
    };
    added += 1;
  }
  if (added > 0) data.trackerOutbox = outbox;
  return added;
}

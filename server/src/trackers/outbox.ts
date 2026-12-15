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

export function sharesId(left: OutboxEntry["ids"], right: OutboxEntry["ids"]): boolean {
  return (left.imdb !== undefined && left.imdb === right.imdb)
    || (left.tmdb !== undefined && left.tmdb === right.tmdb);
}

export function watchlistRowsToDrop<T extends { type: "movie" | "series"; titleId: string }>(
  list: { source?: { kind: string } } | undefined,
  items: readonly T[],
  dropped: readonly OutboxEntry[],
  outbox: Readonly<Record<string, OutboxEntry>>,
): T[] {
  if (!list || list.source?.kind !== "trakt") return [];
  const queued = Object.values(outbox);
  return items.filter((item) => {
    const kind = item.type === "series" ? "show" : "movie";
    const ids = trackerIds(item.titleId);
    if (!ids) return false;
    if (!dropped.some((entry) => entry.provider === "trakt" && entry.action === "watchlist-add"
      && entry.kind === kind && sharesId(entry.ids, ids))) return false;
    return !queued.some((entry) => entry.provider === "trakt" && entry.action === "watchlist-add"
      && entry.kind === kind && sharesId(entry.ids, ids));
  });
}

export function idsFor(titleId: string, aliases: readonly string[]): OutboxEntry["ids"] | undefined {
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
  item: { kind: "movie" | "episode" | "show"; season: number; episode: number },
  ids: OutboxEntry["ids"],
): boolean {
  return entry.provider === provider
    && entry.kind === item.kind
    && entry.season === (item.kind === "movie" ? 0 : item.season)
    && entry.episode === (item.kind === "movie" ? 0 : item.episode)
    && sharesId(entry.ids, ids);
}

type WatchlistAction = "watchlist-add" | "watchlist-remove";

const isWatchlistAction = (action: OutboxEntry["action"]): action is WatchlistAction =>
  action === "watchlist-add" || action === "watchlist-remove";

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
      if ((entry.action === undefined || entry.action === "remove") && sameItem(entry, provider, item, ids)) {
        delete outbox[id];
      }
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

/** Queues one watchlist change per provider. Drops every still-queued
 *  watchlist entry (add or remove) for the same provider and title first, so
 *  add-then-remove before delivery leaves only the remove and a repeated
 *  change costs one request. Returns entries added; 0 when the title has no
 *  IMDb or TMDB id. Never assigns `data.trackerOutbox` when it adds nothing. */
export function queueWatchlistChange(
  data: UserData,
  providers: readonly TrackerProvider[],
  item: { type: "movie" | "series"; titleId: string; aliases?: readonly string[] },
  action: WatchlistAction,
  now: Date,
): number {
  if (providers.length === 0) return 0;
  const ids = idsFor(item.titleId, item.aliases ?? []);
  if (!ids) return 0;
  const kind = item.type === "series" ? "show" : "movie";
  const outbox = { ...outboxOf(data) };
  const at = now.toISOString();
  let added = 0;
  for (const provider of providers) {
    for (const [id, entry] of Object.entries(outbox)) {
      if (isWatchlistAction(entry.action) && sameItem(entry, provider, { kind, season: 0, episode: 0 }, ids)) {
        delete outbox[id];
      }
    }
    const id = nextOutboxId(outbox);
    outbox[id] = {
      provider,
      kind,
      ids,
      season: 0,
      episode: 0,
      watchedAt: at,
      queuedAt: at,
      action,
    };
    added += 1;
  }
  data.trackerOutbox = outbox;
  return added;
}

export interface PendingWatchlistChange {
  kind: "movie" | "show";
  ids: OutboxEntry["ids"];
  action: WatchlistAction;
}

export function pendingWatchlistChanges(
  data: Pick<UserData, "trackerOutbox">,
  provider: TrackerProvider,
): PendingWatchlistChange[] {
  const entries = Object.values(outboxOf(data)).filter((entry): entry is OutboxEntry & {
    kind: "movie" | "show";
    action: WatchlistAction;
  } => entry.provider === provider && entry.kind !== "episode" && isWatchlistAction(entry.action));
  const parent = entries.map((_, index) => index);
  const root = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]!]!;
      index = parent[index]!;
    }
    return index;
  };
  for (let left = 0; left < entries.length; left += 1) {
    for (let right = left + 1; right < entries.length; right += 1) {
      if (entries[left]!.kind === entries[right]!.kind && sharesId(entries[left]!.ids, entries[right]!.ids)) {
        parent[root(right)] = root(left);
      }
    }
  }
  const groups = new Map<number, Array<{ entry: OutboxEntry & { kind: "movie" | "show"; action: WatchlistAction }; order: number }>>();
  entries.forEach((entry, order) => {
    const key = root(order);
    const group = groups.get(key) ?? [];
    group.push({ entry, order });
    groups.set(key, group);
  });
  return [...groups.values()]
    .map((group) => {
      const latest = group.reduce((chosen, candidate) => {
        const chosenAt = Date.parse(chosen.entry.queuedAt);
        const candidateAt = Date.parse(candidate.entry.queuedAt);
        if (!Number.isFinite(candidateAt)) return chosen;
        if (!Number.isFinite(chosenAt) || candidateAt > chosenAt
          || candidateAt === chosenAt && candidate.order > chosen.order) return candidate;
        return chosen;
      });
      const ids = { ...latest.entry.ids };
      for (const { entry } of group) {
        if (ids.imdb === undefined && entry.ids.imdb !== undefined) ids.imdb = entry.ids.imdb;
        if (ids.tmdb === undefined && entry.ids.tmdb !== undefined) ids.tmdb = entry.ids.tmdb;
      }
      return {
        order: group[0]!.order,
        change: { kind: latest.entry.kind, ids, action: latest.entry.action },
      };
    })
    .sort((left, right) => left.order - right.order)
    .map(({ change }) => change);
}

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
  for (const provider of providers) {
    let id = randomBytes(16).toString("hex");
    while (Object.prototype.hasOwnProperty.call(outbox, id)) id = randomBytes(16).toString("hex");
    outbox[id] = {
      provider,
      kind: item.kind,
      ids,
      season: item.kind === "movie" ? 0 : item.season,
      episode: item.kind === "movie" ? 0 : item.episode,
      watchedAt,
      queuedAt: now.toISOString(),
    };
  }
  data.trackerOutbox = outbox;
  return providers.length;
}

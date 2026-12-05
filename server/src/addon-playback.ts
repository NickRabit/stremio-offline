import type express from "express";
import { createHash } from "node:crypto";
import type { TrafficMeta } from "./stats.js";

/** A TV player reads a film as a run of Range requests with gaps between them. It counts as
 *  still playing this long after its last request closed. */
const ADDON_ACTIVE_GRACE_MS = 60_000;
/** Opening the same ticket again after this long is a new viewing, not the same one resumed. */
const ADDON_REPLAY_GAP_MS = 30 * 60_000;
const ADDON_PLAYBACK_LIMIT = 1_000;

export interface AddonPlaybackInfo {
  meta: TrafficMeta;
  addonName?: string;
  userId: string;
  username?: string;
}

export interface AddonPlaybackEntry extends AddonPlaybackInfo {
  /** An opaque id for the statistics: never the ticket or grant that reads the media. */
  id: string;
  /** The internal key the transfer's bytes are counted under. */
  key: string;
  startedAt: string;
  idleSeconds: number;
}

interface Entry extends AddonPlaybackInfo {
  /** Set once media bytes have actually left: a check, a redirect or an error is no viewing. */
  startedAt?: number;
  lastSeen: number;
  open: number;
}

/** The public face of an internal key: stable for one viewing, useless as a credential. */
const publicId = (key: string) =>
  `addon-${createHash("sha256").update(`stremio-offline/tv-viewing\0${key}`).digest("base64url").slice(0, 22)}`;

/**
 * What the TV addon is playing. The app's own player has a playback session for this; a TV
 * player only ever fetches a URL, so a viewing here is a ticket (or an addon grant) whose
 * media bytes are flowing now or were a moment ago.
 */
export class AddonPlaybacks {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly options: {
    /** A new viewing has sent its first media bytes. */
    onStart?: (info: AddonPlaybackInfo) => void;
    onForget?: (key: string) => void;
    now?: () => number;
  } = {}) {}

  private now() {
    return (this.options.now ?? Date.now)();
  }

  /** Remembers what `key` plays, without counting anything yet. */
  prepare(key: string, info: AddonPlaybackInfo): void {
    const now = this.now();
    this.prune(now);
    // Within the replay gap a reopen is the same viewing; after it, `prune` has dropped the
    // entry and the next bytes start a new one.
    if (this.entries.has(key)) return;
    while (this.entries.size >= ADDON_PLAYBACK_LIMIT) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.forget(oldest);
    }
    this.entries.set(key, { ...info, lastSeen: now, open: 0 });
  }

  /** Follows `res` for `key`: the viewing starts with its first successful media bytes, and it
   *  stays running while a transfer is open. */
  attach(key: string, res: express.Response): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.open += 1;
    entry.lastSeen = this.now();
    const write = res.write.bind(res) as (...args: unknown[]) => boolean;
    const end = res.end.bind(res) as (...args: unknown[]) => express.Response;
    let seen = false;
    const observe = (chunk: unknown) => {
      if (seen || res.statusCode >= 400) return;
      if (typeof chunk !== "string" && !(chunk instanceof Uint8Array)) return;
      if (!Buffer.byteLength(chunk)) return;
      seen = true;
      this.started(entry);
    };
    res.write = ((...args: unknown[]) => { observe(args[0]); return write(...args); }) as typeof res.write;
    res.end = ((...args: unknown[]) => { observe(args[0]); return end(...args); }) as typeof res.end;
    res.once("close", () => {
      entry.open = Math.max(0, entry.open - 1);
      entry.lastSeen = this.now();
    });
  }

  active(): AddonPlaybackEntry[] {
    const now = this.now();
    return [...this.entries]
      .filter(([, entry]) => entry.startedAt !== undefined
        && (entry.open > 0 || now - entry.lastSeen < ADDON_ACTIVE_GRACE_MS))
      .map(([key, entry]) => ({
        id: publicId(key),
        key,
        meta: entry.meta,
        addonName: entry.addonName,
        userId: entry.userId,
        username: entry.username,
        startedAt: new Date(entry.startedAt!).toISOString(),
        idleSeconds: entry.open > 0 ? 0 : Math.floor((now - entry.lastSeen) / 1000),
      }));
  }

  private started(entry: Entry) {
    const now = this.now();
    entry.lastSeen = now;
    if (entry.startedAt !== undefined) return;
    entry.startedAt = now;
    this.options.onStart?.({ meta: entry.meta, addonName: entry.addonName, userId: entry.userId, username: entry.username });
  }

  private forget(key: string) {
    if (this.entries.delete(key)) this.options.onForget?.(key);
  }

  private prune(now: number) {
    for (const [key, entry] of this.entries) {
      if (entry.open === 0 && now - entry.lastSeen >= ADDON_REPLAY_GAP_MS) this.forget(key);
    }
  }
}

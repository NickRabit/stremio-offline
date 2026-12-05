import type express from "express";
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
}

export interface AddonPlaybackEntry extends AddonPlaybackInfo {
  id: string;
  startedAt: string;
  idleSeconds: number;
}

interface Entry extends AddonPlaybackInfo {
  startedAt: number;
  lastSeen: number;
  open: number;
}

/**
 * What the TV addon is playing. The app's own player has a playback session for this; a TV
 * player only ever fetches a URL, so a viewing here is a ticket (or an addon grant) that has
 * transfers open or had one a moment ago.
 */
export class AddonPlaybacks {
  private readonly entries = new Map<string, Entry>();

  constructor(
    private readonly onForget: (id: string) => void = () => undefined,
    private readonly now: () => number = Date.now,
  ) {}

  /** Notes an open of `id` and answers whether it starts a viewing worth counting. Range
   *  requests of a running film, and a reopen within the replay gap, are the same viewing. */
  begin(id: string, info: AddonPlaybackInfo): boolean {
    const now = this.now();
    this.prune(now);
    const current = this.entries.get(id);
    if (current && (current.open > 0 || now - current.lastSeen < ADDON_REPLAY_GAP_MS)) {
      current.lastSeen = now;
      return false;
    }
    this.forget(id);
    while (this.entries.size >= ADDON_PLAYBACK_LIMIT) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.forget(oldest);
    }
    this.entries.set(id, { ...info, startedAt: now, lastSeen: now, open: 0 });
    return true;
  }

  /** Keeps `id` playing while `res` is open. */
  attach(id: string, res: express.Response): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.open += 1;
    entry.lastSeen = this.now();
    res.once("close", () => {
      entry.open = Math.max(0, entry.open - 1);
      entry.lastSeen = this.now();
    });
  }

  has(id: string): boolean {
    return this.entries.has(id);
  }

  active(): AddonPlaybackEntry[] {
    const now = this.now();
    return [...this.entries].filter(([, entry]) => entry.open > 0 || now - entry.lastSeen < ADDON_ACTIVE_GRACE_MS)
      .map(([id, entry]) => ({
        id,
        meta: entry.meta,
        addonName: entry.addonName,
        userId: entry.userId,
        startedAt: new Date(entry.startedAt).toISOString(),
        idleSeconds: entry.open > 0 ? 0 : Math.floor((now - entry.lastSeen) / 1000),
      }));
  }

  private forget(id: string) {
    if (this.entries.delete(id)) this.onForget(id);
  }

  private prune(now: number) {
    for (const [id, entry] of this.entries) {
      if (entry.open === 0 && now - entry.lastSeen >= ADDON_REPLAY_GAP_MS) this.forget(id);
    }
  }
}

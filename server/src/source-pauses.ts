import { connectivity } from "./connectivity.js";
import { log } from "./logger.js";
import type { StreamItem } from "./types.js";

/** Different files one after another that never came; the same one tried again proves nothing more. */
const LOST_FILES = 3;
/** Files lost longer ago than this say nothing about the host now. */
const LOST_WITHIN_MS = 30 * 60_000;
const PAUSE_MS = 2 * 60_000;
const PAUSE_MAX_MS = 15 * 60_000;

interface Host {
  host: string;
  addonKey: string;
  addon?: string;
  /** The files that did not come, with the time of the last try. */
  lost: Map<string, number>;
  pausedUntil?: number;
  pauseMs: number;
  asking: boolean;
}

export interface SourcePausesOptions {
  /** Waits for a link as a player would: whether the host answered for it at all. */
  ask: (stream: StreamItem) => Promise<boolean>;
  now?: () => number;
  online?: () => boolean;
}

/**
 * An addon may list its sources well while the server that holds the files gives out none of them.
 * Such sources are left out of the listings for a while. Counted for each addon and host: one host
 * often serves several addons, and one addon several hosts. When the pause is over the server asks
 * for one of the files itself, so that nobody has to wait at a film to find out.
 */
export class SourcePauses {
  private hosts = new Map<string, Host>();
  private now: () => number;
  private online: () => boolean;

  constructor(private options: SourcePausesOptions) {
    this.now = options.now ?? Date.now;
    this.online = options.online ?? (() => connectivity.state === "online");
  }

  /** What became of a file somebody asked for. */
  record(stream: StreamItem, came: boolean): void {
    const named = this.named(stream);
    if (!named) return;
    const { key, host, addonKey } = named;
    const known = this.hosts.get(key);
    if (came) {
      if (known?.pausedUntil !== undefined) log("INFO", "The host gives out files again, its sources are listed", { addon: known.addon, host });
      this.hosts.delete(key);
      return;
    }
    // Without the internet nothing comes from anywhere.
    if (!this.online()) return;
    const entry: Host = known ?? { host, addonKey, lost: new Map(), pauseMs: PAUSE_MS, asking: false };
    this.hosts.set(key, entry);
    entry.addon = stream.addonName;
    const now = this.now();
    for (const [url, at] of entry.lost) if (now - at > LOST_WITHIN_MS) entry.lost.delete(url);
    // The address may carry something new in every listing.
    entry.lost.set(stream.behaviorHints?.filename ?? stream.url!.split("?")[0]!, now);
    if (entry.pausedUntil === undefined && entry.lost.size >= LOST_FILES) this.pause(entry);
  }

  /** The sources worth offering; asks a host whose pause is over for one of those left out. */
  offered<T extends StreamItem>(streams: T[]): T[] {
    return streams.filter((stream) => {
      const named = this.named(stream);
      const entry = named && this.hosts.get(named.key);
      if (entry?.pausedUntil === undefined) return true;
      if (entry.pausedUntil <= this.now() && !entry.asking) void this.askAgain(entry, stream);
      return false;
    });
  }

  diagnostics() {
    const now = this.now();
    return [...this.hosts.values()].filter((entry) => entry.pausedUntil !== undefined).map((entry) => ({
      host: entry.host, addon: entry.addon, addonKey: entry.addonKey, lost: entry.lost.size,
      opensInSeconds: Math.max(0, Math.round((entry.pausedUntil! - now) / 1000)),
    }));
  }

  private pause(entry: Host): void {
    entry.pausedUntil = this.now() + entry.pauseMs;
    log("WARN", "The host gives out no files, its sources are not listed for a while", {
      addon: entry.addon, host: entry.host, lost: entry.lost.size, pauseSeconds: Math.round(entry.pauseMs / 1000),
    });
  }

  private async askAgain(entry: Host, stream: StreamItem): Promise<void> {
    entry.asking = true;
    const came = await this.options.ask(stream).catch(() => false);
    entry.asking = false;
    if (came) return this.record(stream, true);
    // Somebody may have got a file meanwhile.
    if (![...this.hosts.values()].includes(entry)) return;
    entry.pauseMs = Math.min(PAUSE_MAX_MS, entry.pauseMs * 2);
    this.pause(entry);
  }

  private named(stream: StreamItem): { key: string; host: string; addonKey: string } | undefined {
    const host = stream.url && /^https?:/i.test(stream.url) ? URL.parse(stream.url)?.hostname : undefined;
    return host && stream.addonKey ? { key: `${stream.addonKey} ${host}`, host, addonKey: stream.addonKey } : undefined;
  }
}

import { connectivity } from "./connectivity.js";
import { log } from "./logger.js";
import type { StreamItem } from "./types.js";

/** Different files one after another that never came; the same one tried again proves nothing more. */
const LOST_FILES = 3;
/** Files lost longer ago than this say nothing about the host now. */
const LOST_WITHIN_MS = 30 * 60_000;
const PAUSE_MS = 2 * 60_000;
const PAUSE_MAX_MS = 15 * 60_000;
/** A pause long over that nobody has asked about: the addon may be gone. */
const FORGET_MS = 60 * 60_000;

interface Host {
  host: string;
  addonKey: string;
  addon?: string;
  /** The files that did not come, with the folder of each and the time of the last try. */
  lost: Map<string, { folder: string[]; at: number }>;
  pausedUntil?: number;
  /** What the addresses of the lost files have in common; the rest of the host may be another provider's. */
  under: string[];
  pauseMs: number;
  asking: boolean;
}

export interface SourcePausesOptions {
  /** Waits for a link as a player would: whether the host answered for it at all. */
  ask: (stream: StreamItem) => Promise<boolean>;
  now?: () => number;
  online?: () => boolean;
}

const segments = (url: string): string[] => new URL(url).pathname.split("/").filter(Boolean);
const folderOf = (stream: StreamItem): string[] => segments(stream.url!).slice(0, -1);

/** A file by its name where it has one: the rest of an address may be new in every listing. */
const fileOf = (stream: StreamItem): string => {
  const name = segments(stream.url!).at(-1) ?? "";
  return stream.behaviorHints?.filename ?? (/\.[a-z0-9]{2,5}$/i.test(name) ? name : stream.url!);
};

const inCommon = (folders: string[][]): string[] =>
  folders.reduce((common, folder) => common.slice(0, common.findIndex((part, index) => part !== folder[index]) >>> 0));

const isUnder = (stream: StreamItem, under: string[]): boolean => {
  const folder = folderOf(stream);
  return under.every((part, index) => part === folder[index]);
};

/**
 * An addon may list its sources well while the server that holds the files gives out none of them.
 * Such sources are left out of the listings for a while. Counted for each addon, host and first folder
 * of the address: one host often serves several addons, and one addon several providers on one host.
 * When the pause is over the server asks for one of the files itself, so that nobody has to wait at a
 * film to find out.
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
    this.sweep();
    const known = this.hosts.get(key);
    if (came) {
      // Another folder says nothing about the paused one.
      if (known?.pausedUntil !== undefined && !isUnder(stream, known.under)) return;
      if (known?.pausedUntil !== undefined) log("INFO", "The host gives out files again, its sources are listed", { addon: known.addon, host });
      this.hosts.delete(key);
      return;
    }
    // Without the internet nothing comes from anywhere.
    if (!this.online()) return;
    const entry: Host = known ?? { host, addonKey, lost: new Map(), under: [], pauseMs: PAUSE_MS, asking: false };
    this.hosts.set(key, entry);
    entry.addon = stream.addonName;
    if (entry.pausedUntil !== undefined) return;
    entry.lost.set(fileOf(stream), { folder: folderOf(stream), at: this.now() });
    if (entry.lost.size < LOST_FILES) return;
    entry.under = inCommon([...entry.lost.values()].map(({ folder }) => folder));
    this.pause(entry);
  }

  /** The sources worth offering; asks a host whose pause is over for one of those left out. */
  offered<T extends StreamItem>(streams: T[]): T[] {
    this.sweep();
    const left = new Map<Host, T[]>();
    const kept = streams.filter((stream) => {
      const named = this.named(stream);
      const entry = named && this.hosts.get(named.key);
      if (entry?.pausedUntil === undefined || !isUnder(stream, entry.under)) return true;
      left.set(entry, [...left.get(entry) ?? [], stream]);
      return false;
    });
    for (const [entry, out] of left) {
      if (entry.pausedUntil! > this.now() || entry.asking || !this.online()) continue;
      // One that was lost before may be missing for good.
      void this.askAgain(entry, out.find((stream) => !entry.lost.has(fileOf(stream))) ?? out[0]!);
    }
    return kept;
  }

  diagnostics() {
    this.sweep();
    const now = this.now();
    return [...this.hosts.values()].filter((entry) => entry.pausedUntil !== undefined).map((entry) => ({
      host: entry.host, addon: entry.addon, addonKey: entry.addonKey, lost: entry.lost.size,
      opensInSeconds: Math.max(0, Math.round((entry.pausedUntil! - now) / 1000)),
    }));
  }

  private sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.hosts) {
      if (entry.pausedUntil !== undefined) {
        if (!entry.asking && now - entry.pausedUntil > FORGET_MS) this.hosts.delete(key);
        continue;
      }
      for (const [file, { at }] of entry.lost) if (now - at > LOST_WITHIN_MS) entry.lost.delete(file);
      if (!entry.lost.size) this.hosts.delete(key);
    }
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
    // Without the internet no answer says anything about the host, a good one included.
    if (!this.online()) return;
    if (came) return this.record(stream, true);
    // Somebody may have got a file meanwhile.
    if (![...this.hosts.values()].includes(entry)) return;
    entry.pauseMs = Math.min(PAUSE_MAX_MS, entry.pauseMs * 2);
    this.pause(entry);
  }

  private named(stream: StreamItem): { key: string; host: string; addonKey: string } | undefined {
    const host = stream.url && /^https?:/i.test(stream.url) ? URL.parse(stream.url)?.hostname : undefined;
    if (!host || !stream.addonKey) return undefined;
    return { key: `${stream.addonKey} ${host} ${folderOf(stream)[0] ?? ""}`, host, addonKey: stream.addonKey };
  }
}

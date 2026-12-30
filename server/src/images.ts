import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { RequestHandler } from "express";
import { OFFLINE_RELATED_FIELD } from "./addons.js";
import { renameWithRetry } from "./fs-retry.js";
import { log } from "./logger.js";
import { ffmpegPath, killMediaChild, mediaStopping, runMedia } from "./media-tools.js";
import { guardedBody } from "./outbound.js";
import { cancelResponseBody, readLimitedBody, ResponseTooLargeError } from "./response-body.js";
import { safeFetch } from "./security.js";
import { SlotGate } from "./slot-gate.js";
import { secureMode } from "./secure.js";
import type { AppDatabase, Statement } from "./storage/app-database.js";
import { TrackedMap } from "./storage/tracked-map.js";
import type { MetaItem } from "./types.js";

/** True while the current request sent `X-Artwork: proxied`. Any other value is ignored. */
export const artworkAsked = new AsyncLocalStorage<boolean>();

export const artworkRequests: RequestHandler = (req, _res, next) => {
  artworkAsked.run(req.get("x-artwork") === "proxied", () => next());
};

/** Secure mode, or this request asked for pictures through the server. `always` still forces it. */
function wantsProxied(always = false): boolean {
  return always || secureMode() || artworkAsked.getStore() === true;
}

/**
 * Artwork from addons -- posters, backdrops, logos, episode stills -- used to be
 * loaded by the browser straight from the provider's CDN. That hands every guest's
 * address, and the title they are looking at, to a third party, and on a managed
 * machine the request shows up in somebody's proxy log. Here the server fetches the
 * image once, caches it on disk and hands the page an opaque id, so the original
 * address never leaves this process: not in the payload, not in the image link.
 */

const PREFIX = "/api/image/";
const MAX_BYTES = 8 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;
const TILE_WIDTH = 640;
const DETAIL_WIDTH = 1920;
/** Pictures up to this width are kept for a tile as they came. */
const TILE_SLACK_WIDTH = 800;
/** How long a picture its host does not have may wait for another address of it. */
const SUBSTITUTE_WAIT_MS = 5_000;
const FFMPEG_TIMEOUT_MS = 15_000;
/** Re-encodes allowed at once. A catalogue page asks for dozens of pictures together, and on a
 *  four-core NAS throughput stops growing at about the core count: the rest only took the cores
 *  from playback and the event loop. Half of them, so the server stays responsive. */
export const RESIZE_SLOTS = Math.max(1, Math.min(4, Math.floor(os.availableParallelism() / 2)));
const resizeGate = new SlotGate(RESIZE_SLOTS);
/** How many re-encodes hold a slot and how many wait, for tests that synchronise on the queue. */
export const resizeQueue = () => ({ running: resizeGate.running, queued: resizeGate.queued });
/** Pictures between the first byte fetched and the re-encoded copy. Each one holds its whole
 *  original in memory (up to `MAX_BYTES`) while it waits for a resize slot, so their number is
 *  bounded too: a catalogue that offers pictures faster than the NAS re-encodes them waits
 *  before downloading instead of piling originals up in RAM. Enough to keep the slots busy. */
export const DOWNLOAD_SLOTS = Math.max(8, RESIZE_SLOTS * 4);
const downloadGate = new SlotGate(DOWNLOAD_SLOTS);
export const downloadQueue = () => ({ running: downloadGate.running, queued: downloadGate.queued });
const SAVE_MS = 2000;
const FAILURE_WARN_MS = 6 * 60 * 60_000;
const FAILURE_WARN_IDS = 2000;
/** How long a picture its host says does not exist is not asked for again. */
const GONE_MS = 10 * 60_000;
const GONE_IDS = 2_000;
/** Links kept without bytes behind them. Lists and stars accept any poster address, so their
 *  number needs a bound of its own next to the age; a dropped one is issued again when shown. */
const LINK_CAP = 200_000;
/** A link handed out again only moves its retirement, which is months away. An open page
 *  re-reads the same posters every few seconds, and rewriting an index of many megabytes each
 *  time kept a NAS busy while nobody was doing anything. */
const TOUCH_SAVE_MS = 10 * 60_000;
const TOUCH_INTERVAL_MS = 60 * 60_000;

const EXTENSIONS: Record<string, string> = {
  "image/jpeg": "jpg", "image/jpg": "jpg", "image/png": "png", "image/webp": "webp",
  "image/gif": "gif", "image/avif": "avif", "image/bmp": "bmp", "image/svg+xml": "svg",
};
const TYPES: Record<string, string> = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml" };

/** Only the host goes into the log; the address itself is what this module hides. */
const hostOf = (url: string) => { try { return new URL(url).host; } catch { return "?"; } };

const METAHUB_HOST = "images.metahub.space";
const WIDE_SIZES = new Set(["medium", "large"]);

/**
 * Metahub serves the same picture under several widths, and /medium/ is megabytes
 * where the grid wants a tile. Only a background is narrowed: the detail page shows
 * that field behind a gradient, while a poster has to stay readable.
 */
export function narrowArtwork(url: string): string {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return url; }
  if (parsed.host !== METAHUB_HOST) return url;
  const segments = parsed.pathname.split("/");
  for (let index = 1; index < segments.length - 1; index += 1) {
    if (segments[index] !== "background" || !WIDE_SIZES.has(segments[index + 1]!)) continue;
    segments[index + 1] = "small";
    parsed.pathname = segments.join("/");
    return parsed.toString();
  }
  return url;
}

export const imageId = (url: string) => createHash("sha256").update(url).digest("base64url").slice(0, 32);
export const isProxiedImage = (value: string) => value.startsWith(PREFIX);

/** Two widths exist: the listing tile and the wider detail backdrop. Anything else is the
 *  listing width, so a stored id can never name a size this cache does not serve. */
const artworkWidth = (width: number) => (width === DETAIL_WIDTH ? DETAIL_WIDTH : TILE_WIDTH);

/** The listing id stays the plain hash of the address; a wider variant mixes the width in, so
 *  the two never share a cache entry and a cached tile is never handed back as a backdrop. */
const idFor = (url: string, width: number) => (width === TILE_WIDTH ? imageId(url) : imageId(`${width}\n${url}`));

const jpegWidth = (data: Buffer) => {
  let offset = 2;
  while (offset + 9 <= data.length) {
    if (data[offset] !== 0xff) { offset += 1; continue; }
    const marker = data[offset + 1]!;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
    const length = data.readUInt16BE(offset + 2);
    if (length < 2) return undefined;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return data.readUInt16BE(offset + 7);
    offset += 2 + length;
  }
  return undefined;
};

/** Pixel width out of the file header, or undefined for a format this does not read. */
function imageWidth(data: Buffer): number | undefined {
  if (data.length >= 24 && data.readUInt32BE(0) === 0x89504e47 && data.toString("latin1", 12, 16) === "IHDR") return data.readUInt32BE(16);
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) return jpegWidth(data);
  if (data.length >= 30 && data.toString("latin1", 0, 4) === "RIFF" && data.toString("latin1", 8, 12) === "WEBP") {
    const chunk = data.toString("latin1", 12, 16);
    if (chunk === "VP8X") return data.readUIntLE(24, 3) + 1;
    if (chunk === "VP8 ") return data.readUInt16LE(26) & 0x3fff;
    if (chunk === "VP8L") return (data.readUInt16LE(21) & 0x3fff) + 1;
    return undefined;
  }
  if (data.length >= 26 && data[0] === 0x42 && data[1] === 0x4d) return Math.abs(data.readInt32LE(18));
  return undefined;
}

interface Entry {
  url: string;
  /** Set once the bytes are on disk; the file is `<id>.<ext>`. */
  ext?: string;
  bytes?: number;
  /** The wider detail backdrop; absent means the listing tile. */
  width?: number;
  at: number;
}

interface Inflight {
  controller: AbortController;
  waiters: number;
  promise: Promise<Entry | undefined>;
}

export interface CachedImage { file: string; type: string; etag: string }
/** The index write schedule alone, apart from the file system's own retry waits. */
export interface SaveTimers { set(run: () => void, ms: number): unknown; clear(handle: unknown): void }

const megabytes = (value: string | undefined, fallback: number) => {
  const parsed = Number(value);
  return (Number.isFinite(parsed) && parsed > 0 ? parsed : fallback) * 1024 * 1024;
};

/** Unlike `megabytes`, an explicit `0` is honoured: it turns the memory layer off. */
const memoryMegabytes = (value: string | undefined, fallback: number) => {
  const text = value?.trim();
  const parsed = Number(text);
  return (!text || !Number.isFinite(parsed) || parsed < 0 ? fallback : parsed) * 1024 * 1024;
};

/** How far below the cap a pass drops: the smaller of 8 MiB and 2% of the cap, at least one
 *  byte. A cache that stays above its cap evicts on every pass; the cap is the lever. */
function evictionFloor(cap: number): number {
  const margin = Math.min(8 * 1024 * 1024, Math.max(1, Math.floor(cap * 0.02)));
  return cap - margin;
}

/** `0`, the default, keeps the cache on its cap alone. */
const days = (value: string | undefined) => {
  const parsed = Number(value);
  return (Number.isFinite(parsed) && parsed > 0 ? parsed : 0) * 24 * 60 * 60 * 1000;
};

/**
 * How long an unused link is kept before it is forgotten. Unlike `days()` an
 * unset or empty value is 90 days rather than "off"; `0` is the only way to keep links forever.
 */
const indexDays = (value: string | undefined) => {
  const parsed = Number(value);
  return (!value?.trim() || !Number.isFinite(parsed) || parsed < 0 ? 90 : parsed) * 24 * 60 * 60 * 1000;
};

class SubstituteLateError extends Error {
  constructor() { super("The host does not have it and another address was not found in time"); }
}

export class ImageProxy {
  private index = new TrackedMap<string, Entry>();
  private inflight = new Map<string, Inflight>();
  private memory = new Map<string, Buffer>();
  private memoryBytes = 0;
  /** Ids whose bytes were downloaded by the fetch that is about to serve them. */
  private justFetched = new Set<string>();
  private saveTimer?: unknown;
  private saveDue = 0;
  private dirty = false;
  private maintenance?: Promise<void>;
  private chain: Promise<unknown> = Promise.resolve();
  private indexWrites: Promise<void> = Promise.resolve();
  private loaded = false;
  private storedBytes = 0;
  private oldestStoredAt = Infinity;
  linkCap = LINK_CAP;
  /** Another address for a picture its host says does not exist. It is kept under the same id,
   *  so whoever holds the link needs to know nothing of it. */
  substitute?: (url: string) => Promise<string | undefined>;
  substituteWaitMs = SUBSTITUTE_WAIT_MS;

  constructor(
    private dir = path.join(process.env.DATA_DIR ?? "/data", "images"),
    private cap = megabytes(process.env.IMAGE_CACHE_MB, 512),
    private ttlMs = days(process.env.IMAGE_CACHE_TTL_DAYS),
    private fetcher: (url: string, init: RequestInit) => Promise<Response> = safeFetch,
    private indexTtlMs = indexDays(process.env.IMAGE_CACHE_INDEX_TTL_DAYS),
    private now: () => number = Date.now,
    private memoryCap = memoryMegabytes(process.env.IMAGE_MEMORY_MB, 32),
    private renameFile: typeof renameWithRetry = renameWithRetry,
    private saveTimers: SaveTimers = { set: (run, ms) => setTimeout(run, ms).unref(), clear: (handle) => clearTimeout(handle as NodeJS.Timeout) },
    private database?: AppDatabase,
  ) {}

  private get indexFile() { return path.join(this.dir, "index.json"); }

  attachDatabase(database: AppDatabase): void {
    if (this.loaded) throw new Error("The image database must be attached before load.");
    this.database = database;
  }

  /**
   * The map has to survive a restart: a poster the client already holds is an id,
   * and without the address behind it the picture would be gone until the catalogue
   * is fetched again -- and a queued download would lose its poster for good.
   */
  async load() {
    await mkdir(this.dir, { recursive: true });
    this.loaded = true;
    if (this.database) {
      await this.loadDatabase(this.database);
      return;
    }
    let stored: Record<string, Entry> = {};
    try { stored = JSON.parse(await readFile(this.indexFile, "utf8")) as Record<string, Entry>; }
    catch { stored = {}; }
    const files = new Set((await readdir(this.dir).catch(() => [])).filter((name) => name !== "index.json"));
    for (const [id, entry] of Object.entries(stored)) {
      if (!entry?.url) continue;
      const at = Number.isFinite(entry.at) && entry.at > 0 ? entry.at : this.now();
      // The width has to survive a restart even before the bytes exist: the id the page holds
      // already names the size, and serving it smaller would hand back a different picture.
      const width = entry.width === DETAIL_WIDTH ? DETAIL_WIDTH : undefined;
      const sized = width ? { width } : {};
      const onDisk = entry.ext && files.has(`${id}.${entry.ext}`);
      this.setEntry(id, onDisk ? { url: entry.url, ext: entry.ext, bytes: entry.bytes, at, ...sized } : { url: entry.url, at, ...sized });
      if (onDisk) files.delete(`${id}.${entry.ext}`);
    }
    this.index.forget(this.index.snapshot());
    // Anything the index does not know about cannot be served, so it is only waste.
    for (const orphan of files) await rm(path.join(this.dir, orphan), { force: true });
    // A lowered cap, or an index nobody has touched for a long time, is dealt with here
    // as well, so the first paint after a restart already sees the enforcement.
    if (await this.enforce()) await this.writeIndex();
    this.recountStoredBytes();
  }

  private async loadDatabase(database: AppDatabase) {
    const marker = await database.get("SELECT value FROM meta WHERE key = ?", ["domain.images"]);
    const files = new Set((await readdir(this.dir)).filter((name) => name !== "index.json"));
    if (marker) {
      const rows = await database.all<{
        id: string; url: string; width: number | null; ext: string | null; bytes: number | null; at: number;
      }>("SELECT id, url, width, ext, bytes, at FROM image_sources");
      for (const row of rows) {
        const entry = this.normalizeEntry(row.id, row, files, true);
        if (entry) this.setEntry(row.id, entry);
      }
      this.index.forget(this.index.snapshot());
      await this.moveIndexToBackup();
    } else {
      const imported = await this.readIndexForImport();
      if (imported.kind === "missing") {
        await database.run("INSERT INTO meta (key, value) VALUES (?, ?)", [
          "domain.images",
          JSON.stringify({ importedAt: this.now(), source: "index.json", count: 0 }),
        ]);
      } else if (imported.kind === "invalid") {
        const importedAt = this.now();
        log("ERROR", "The image cache index could not be imported", { reason: imported.reason });
        await this.moveIndexToBackup(importedAt);
        await database.run("INSERT INTO meta (key, value) VALUES (?, ?)", [
          "domain.images",
          JSON.stringify({ importedAt, source: "unreadable", count: 0 }),
        ]);
      } else {
        const entries: Array<[string, Entry]> = [];
        for (const [id, value] of Object.entries(imported.value)) {
          const entry = this.normalizeEntry(id, value, files, true);
          if (entry) entries.push([id, entry]);
        }
        const importedAt = this.now();
        const statements: Statement[] = entries.map(([id, entry]) => ({
          sql: "INSERT INTO image_sources (id, url, width, ext, bytes, at) VALUES (?, ?, ?, ?, ?, ?)",
          params: [id, entry.url, entry.width ?? null, entry.ext ?? null, entry.bytes ?? null, entry.at],
        }));
        statements.push({
          sql: "INSERT INTO meta (key, value) VALUES (?, ?)",
          params: ["domain.images", JSON.stringify({ importedAt, source: "index.json", count: entries.length })],
        });
        await database.batch(statements);
        for (const [id, entry] of entries) this.setEntry(id, entry);
        this.index.forget(this.index.snapshot());
        await this.moveIndexToBackup(importedAt);
      }
    }
    for (const orphan of files) await rm(path.join(this.dir, orphan), { force: true });
    if (await this.enforce()) await this.writeIndex();
    this.recountStoredBytes();
  }

  private normalizeEntry(
    id: string,
    value: unknown,
    files: Set<string>,
    consumeFile: boolean,
  ): Entry | undefined {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const stored = value as Record<string, unknown>;
    if (typeof stored.url !== "string" || !stored.url) return undefined;
    const at = typeof stored.at === "number" && Number.isFinite(stored.at) && stored.at > 0 ? stored.at : this.now();
    const width = stored.width === DETAIL_WIDTH ? DETAIL_WIDTH : undefined;
    const ext = typeof stored.ext === "string" && stored.ext && files.has(`${id}.${stored.ext}`) ? stored.ext : undefined;
    const bytes = ext && typeof stored.bytes === "number" && Number.isFinite(stored.bytes) ? stored.bytes : undefined;
    if (ext && consumeFile) files.delete(`${id}.${ext}`);
    return { url: stored.url, at, ...(width ? { width } : {}), ...(ext ? { ext, bytes } : {}) };
  }

  private async readIndexForImport(): Promise<
    { kind: "missing" } | { kind: "invalid"; reason: string } | { kind: "parsed"; value: Record<string, unknown> }
  > {
    let text: string;
    try {
      text = await readFile(this.indexFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
      return { kind: "invalid", reason: String(error).slice(0, 120) };
    }
    try {
      const value = JSON.parse(text) as unknown;
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("The index is not an object.");
      return { kind: "parsed", value: value as Record<string, unknown> };
    } catch (error) {
      return { kind: "invalid", reason: String(error).slice(0, 120) };
    }
  }

  private async moveIndexToBackup(importedAt = this.now()): Promise<void> {
    try {
      await stat(this.indexFile);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const backupDir = path.join(path.dirname(this.dir), "migration-backup");
    await mkdir(backupDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") await chmod(backupDir, 0o700);
    await this.renameFile(this.indexFile, path.join(backupDir, `images-index-${importedAt}.json`));
  }

  /** Removals run one at a time: each candidate is a snapshot, and two passes must never
   *  interleave the read of an entry with its removal. */
  private exclusively<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async enforce(): Promise<boolean> {
    const evicted = await this.evict();
    // Retirement always runs, whatever the byte pass decided.
    return this.retireMappings() > 0 || evicted;
  }

  /** An explicit pass: bytes past their age or over the cap go, then links nobody used. */
  maintain(): Promise<void> {
    if (!this.maintenance) {
      this.maintenance = this.enforce().then(
        () => undefined,
        (error) => { log("WARN", "Image cache maintenance failed", { reason: String(error).slice(0, 120) }); },
      ).finally(() => { this.maintenance = undefined; });
    }
    return this.maintenance;
  }

  /** A link nobody used for `indexTtlMs` and with no bytes behind it is forgotten. Entries
   *  with bytes are left alone: byte expiry turns them into links first, and they retire later. */
  private retireMappings(): number {
    let removed = 0;
    const links: { id: string; at: number }[] = [];
    for (const [id, entry] of [...this.index.entries()]) {
      if (entry.ext || this.inflight.has(id)) continue;
      if (!(this.indexTtlMs > 0) || this.now() - entry.at <= this.indexTtlMs) {
        links.push({ id, at: entry.at });
        continue;
      }
      this.deleteEntry(id);
      removed += 1;
    }
    if (links.length > this.linkCap) {
      links.sort((left, right) => left.at - right.at);
      for (const { id } of links.slice(0, links.length - this.linkCap)) {
        this.deleteEntry(id);
        removed += 1;
      }
    }
    if (removed) { log("INFO", "Unused image links dropped", { removed }); this.save(); }
    return removed;
  }

  /** A pending write is only ever brought forward, so a later `TOUCH_SAVE_MS` never holds
   *  back a change that is already due sooner. */
  private save(delayMs = SAVE_MS) {
    this.dirty = true;
    const due = Date.now() + delayMs;
    if (this.saveTimer && this.saveDue <= due) return;
    if (this.saveTimer) this.saveTimers.clear(this.saveTimer);
    this.saveDue = due;
    this.saveTimer = this.saveTimers.set(() => {
      this.saveTimer = undefined;
      if (!this.dirty) return;
      this.dirty = false;
      void this.writeIndex();
    }, delayMs);
  }

  /** One write at a time: two would share the temporary file, and a rename could move the
   *  other's half-written bytes into place. An index that lags the files costs them all at the
   *  next load, which deletes what it does not list, so a failed write is owed again. */
  private writeIndex() {
    const run = this.indexWrites.then(async () => {
      try {
        if (this.database) {
          await this.writeDatabaseIndex(this.database);
          return;
        }
        const temp = `${this.indexFile}.tmp`;
        await writeFile(temp, JSON.stringify(Object.fromEntries(this.index)), { mode: 0o600 });
        await this.renameFile(temp, this.indexFile);
      } catch (error) {
        this.dirty = true;
        log("WARN", "The image cache index could not be saved", { reason: String(error).slice(0, 120) });
      }
    });
    this.indexWrites = run;
    return run;
  }

  private async writeDatabaseIndex(database: AppDatabase) {
    const snapshot = this.index.snapshot();
    if (snapshot.size === 0) return;
    const statements: Statement[] = [];
    for (const key of snapshot.keys()) {
      const entry = this.index.get(key);
      if (entry) {
        statements.push({
          sql: "INSERT INTO image_sources (id, url, width, ext, bytes, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET url = excluded.url, width = excluded.width, ext = excluded.ext, bytes = excluded.bytes, at = excluded.at",
          params: [key, entry.url, entry.width ?? null, entry.ext ?? null, entry.bytes ?? null, entry.at],
        });
      } else {
        statements.push({ sql: "DELETE FROM image_sources WHERE id = ?", params: [key] });
      }
    }
    await database.batch(statements);
    this.index.forget(snapshot);
  }

  async flush() {
    if (this.saveTimer) { this.saveTimers.clear(this.saveTimer); this.saveTimer = undefined; }
    if (this.dirty) { this.dirty = false; await this.writeIndex(); }
    await this.indexWrites;
    if (this.dirty) { this.dirty = false; await this.writeIndex(); }
  }

  private setEntry(id: string, entry: Entry): void {
    const previous = this.index.get(id);
    if (previous?.ext) this.storedBytes -= previous.bytes ?? 0;
    if (entry.ext) {
      this.storedBytes += entry.bytes ?? 0;
      this.oldestStoredAt = Math.min(this.oldestStoredAt, entry.at);
    }
    this.index.set(id, entry);
  }

  private deleteEntry(id: string): void {
    const previous = this.index.get(id);
    if (previous?.ext) this.storedBytes -= previous.bytes ?? 0;
    this.index.delete(id);
  }

  /** test seam */
  recountStoredBytes(): number {
    let total = 0;
    let oldest = Infinity;
    for (const entry of this.index.values()) {
      if (!entry.ext) continue;
      total += entry.bytes ?? 0;
      oldest = Math.min(oldest, entry.at);
    }
    this.storedBytes = total;
    this.oldestStoredAt = oldest;
    return total;
  }

  /** Remote address in, opaque link out. Anything already local is left alone. A width other
   *  than the listing tile registers a separate entry, so a wider picture is its own file. */
  proxied(value?: string, width: number = TILE_WIDTH, always = false): string | undefined {
    if (!value) return value ?? undefined;
    if (!wantsProxied(always) || !/^https?:\/\//i.test(value)) return value;
    const target = artworkWidth(width);
    const id = idFor(value, target);
    const known = this.index.get(id);
    if (known) {
      const now = this.now();
      if (now - known.at >= TOUCH_INTERVAL_MS) {
        this.setEntry(id, { ...known, at: now });
        this.save(TOUCH_SAVE_MS);
      }
    } else {
      this.setEntry(id, { url: value, at: this.now(), ...(target === DETAIL_WIDTH ? { width: target } : {}) });
      this.save();
    }
    return `${PREFIX}${id}`;
  }

  /** The other direction, for the poster the client hands back to us. */
  original(value?: string): string | undefined {
    if (!value || !isProxiedImage(value)) return value ?? undefined;
    return this.index.get(value.slice(PREFIX.length))?.url;
  }

  source(id: string): string | undefined { return this.index.get(id)?.url; }

  /** Whatever the interface may put in an `<img>`: the named fields, episode stills and
   *  the loose gallery arrays addons attach. */
  private rewriteGallery(value: unknown, width: number = TILE_WIDTH, always = false): unknown {
    if (!Array.isArray(value)) return value;
    return value.map((entry) => {
      if (typeof entry === "string") return this.proxied(entry, width, always);
      if (!entry || typeof entry !== "object") return entry;
      const item = entry as Record<string, unknown>;
      const next = { ...item };
      const target = item.kind === "poster" || item.shape === "poster" ? TILE_WIDTH : width;
      for (const key of ["url", "src", "thumbnail"]) if (typeof item[key] === "string") next[key] = this.proxied(item[key] as string, target, always);
      return next;
    });
  }

  /** `always` proxies even with secure mode off: a TV addon client talks to the NAS only. */
  rewriteMeta<T extends MetaItem>(item: T, detail = false, always = false): T {
    const width = detail ? DETAIL_WIDTH : TILE_WIDTH;
    // The listing narrows a Metahub backdrop to a tile; the detail page draws it full width.
    const background = typeof item.background === "string" ? (detail ? item.background : narrowArtwork(item.background)) : item.background;
    // An addon that names its own poster as the backdrop leaves every wide surface with a
    // portrait picture to draw. That is not a backdrop, so it is dropped here and the page falls
    // back to the gallery's own picture, the video frame, or its gradient.
    const duplicated = typeof item.background === "string" && item.background === item.poster;
    const carriesPrivateMeta = OFFLINE_RELATED_FIELD in item || "stremioOffline" in item;
    // Secure mode off still narrows a background: the page then loads it from the CDN itself.
    if (!wantsProxied(always)) {
      if (background === item.background && !duplicated && !carriesPrivateMeta) return item;
      const next = { ...item, background: duplicated ? undefined : background };
      delete next[OFFLINE_RELATED_FIELD];
      delete next.stremioOffline;
      return next;
    }
    const videos = item.videos?.map((video) => {
      const next = { ...video };
      for (const key of ["thumbnail", "poster"]) if (typeof video[key] === "string") next[key] = this.proxied(video[key] as string, TILE_WIDTH, always);
      return next.thumbnail === video.thumbnail && next.poster === video.poster ? video : next;
    });
    const cast = Array.isArray(item.cast)
      ? item.cast.map((member) => {
        if (!member || typeof member !== "object") return member;
        const next = { ...member as Record<string, unknown> };
        for (const key of ["profile", "photo"]) if (typeof next[key] === "string") next[key] = this.proxied(next[key] as string, TILE_WIDTH, always);
        return next;
      })
      : item.cast;
    const galleries: Record<string, unknown> = {};
    for (const key of ["images", "screenshots"]) if (key in item) galleries[key] = this.rewriteGallery(item[key], width, always);
    const safe = { ...item };
    delete safe.website;
    delete safe.links;
    delete safe[OFFLINE_RELATED_FIELD];
    delete safe.stremioOffline;
    return {
      ...safe,
      ...galleries,
      poster: this.proxied(item.poster, TILE_WIDTH, always),
      background: duplicated ? undefined : this.proxied(background, width, always),
      logo: typeof item.logo === "string" ? this.proxied(item.logo, TILE_WIDTH, always) : item.logo,
      ...(videos ? { videos } : {}),
      ...(cast !== undefined ? { cast } : {}),
    };
  }

  rewriteExtras<T extends {
    people: Array<{ photo?: string }>;
    related: Array<{ poster?: string }>;
    rows?: Array<{ items: Array<{ poster?: string }> }>;
    videos?: Array<{ thumbnail?: string }>;
    seasons?: Array<{ poster?: string }>;
  }>(extras: T): T {
    if (!wantsProxied()) return extras;
    const people = extras.people.map((person) => {
      const next = { ...person };
      if (typeof person.photo === "string") next.photo = this.proxied(person.photo);
      return next;
    });
    const related = extras.related.map((item) => {
      const next = { ...item };
      if (typeof item.poster === "string") next.poster = this.proxied(item.poster);
      return next;
    });
    const rows = extras.rows?.map((row) => ({
      ...row,
      items: row.items.map((item) => {
        const next = { ...item };
        if (typeof item.poster === "string") next.poster = this.proxied(item.poster);
        return next;
      }),
    }));
    const videos = extras.videos?.map((video) => {
      const next = { ...video };
      if (typeof video.thumbnail === "string") next.thumbnail = this.proxied(video.thumbnail);
      return next;
    });
    const seasons = extras.seasons?.map((season) => {
      const next = { ...season };
      if (typeof season.poster === "string") next.poster = this.proxied(season.poster);
      return next;
    });
    return {
      ...extras,
      people,
      related,
      ...(rows ? { rows } : {}),
      ...(videos ? { videos } : {}),
      ...(seasons ? { seasons } : {}),
    };
  }

  rewriteFilmSeries<T extends {
    series: null | {
      poster?: string;
      backdrop?: string;
      parts: Array<{ poster?: string }>;
    };
  }>(response: T): T {
    if (!wantsProxied() || !response.series) return response;
    return {
      ...response,
      series: {
        ...response.series,
        ...(typeof response.series.poster === "string" ? { poster: this.proxied(response.series.poster) } : {}),
        ...(typeof response.series.backdrop === "string" ? { backdrop: this.proxied(response.series.backdrop) } : {}),
        parts: response.series.parts.map((part) => ({
          ...part,
          ...(typeof part.poster === "string" ? { poster: this.proxied(part.poster) } : {}),
        })),
      },
    };
  }

  rewritePeople<T extends { people: Array<{ photo?: string }> }>(answer: T): T {
    if (!wantsProxied()) return answer;
    return {
      ...answer,
      people: answer.people.map((person) => ({
        ...person,
        ...(typeof person.photo === "string" ? { photo: this.proxied(person.photo) } : {}),
      })),
    };
  }

  rewritePerson<T extends {
    photo?: string;
    sections: Array<{ titles: Array<{ poster?: string; background?: string }> }>;
  }>(person: T): T {
    if (!wantsProxied()) return person;
    return {
      ...person,
      photo: typeof person.photo === "string" ? this.proxied(person.photo) : person.photo,
      sections: person.sections.map((section) => ({
        ...section,
        titles: section.titles.map((title) => ({
          ...title,
          poster: typeof title.poster === "string" ? this.proxied(title.poster) : title.poster,
          background: typeof title.background === "string" ? this.proxied(title.background) : title.background,
        })),
      })),
    };
  }

  private path(id: string, ext: string) { return path.join(this.dir, `${id}.${ext}`); }

  private warned = new Map<string, number>();

  private warnable(id: string): boolean {
    const now = this.now();
    const last = this.warned.get(id);
    if (last !== undefined && now - last < FAILURE_WARN_MS) return false;
    this.warned.delete(id);
    this.warned.set(id, now);
    if (this.warned.size > FAILURE_WARN_IDS) this.warned.delete(this.warned.keys().next().value!);
    return true;
  }

  /** Pictures whose host answered that they do not exist, with the time of that answer. Every tile
   *  that draws one would otherwise cost a round trip and a download slot on every page. */
  private gone = new Map<string, number>();

  private isGone(id: string): boolean {
    const since = this.gone.get(id);
    if (since === undefined) return false;
    if (this.now() - since < GONE_MS) return true;
    this.gone.delete(id);
    return false;
  }

  private rememberGone(id: string): void {
    this.gone.delete(id);
    this.gone.set(id, this.now());
    if (this.gone.size > GONE_IDS) this.gone.delete(this.gone.keys().next().value!);
  }

  /** Fewer bytes on disk: the fetched picture is re-encoded once, or comes back as it was.
   *  A picture already at or under the target width is never scaled up; a tile only a little
   *  wider is kept too. */
  private async downscale(data: Buffer, ext: string, width: number = TILE_WIDTH, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted();
    if (ext === "svg" || ext === "gif") return data;
    const target = artworkWidth(width);
    const current = imageWidth(data);
    // A tile only a little wider than the target (episode stills come 780 px wide) is kept: the
    // re-encode would save a few kilobytes and cost a FFmpeg run each, and on a NAS a season's
    // frames then waited in the resize queue for seconds.
    if (current !== undefined && current <= (target === TILE_WIDTH ? TILE_SLACK_WIDTH : target)) return data;
    try {
      // The temporary copy is written inside the slot, so a queued picture costs no disk.
      return await resizeGate.run(() => this.reencode(data, target, signal), signal);
    } catch (error) {
      signal?.throwIfAborted();
      // A shutdown kills the process; keeping the full-size original then would store it for good.
      if (mediaStopping()) throw error;
      log("DEBUG", "The image stays at the size it was fetched", { reason: String(error).slice(0, 120) });
      return data;
    }
  }

  private async reencode(data: Buffer, target: number, signal?: AbortSignal): Promise<Buffer> {
    signal?.throwIfAborted();
    if (mediaStopping()) throw new Error("The server is shutting down.");
    const temp = path.join(this.dir, `.resize-${randomUUID()}`);
    try {
      await writeFile(temp, data, { mode: 0o600, signal });
      const pending = runMedia(ffmpegPath(), [
        "-hide_banner", "-loglevel", "error", "-nostdin", "-threads", "1", "-filter_threads", "1", "-i", temp,
        "-vf", `scale='min(${target},iw)':-2`, "-threads", "1", "-q:v", "5", "-c:v", "mjpeg", "-f", "image2pipe", "pipe:1",
      ], { encoding: "buffer", timeout: FFMPEG_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: MAX_BYTES * 2, signal });
      try {
        const { stdout } = await pending;
        return stdout.length && stdout.length < data.length ? stdout : data;
      } catch (error) {
        // An abort rejects at once and sends only SIGTERM; the slot is not free until the process is gone.
        const child = pending.child;
        if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
          const exited = once(child, "exit");
          killMediaChild(child);
          await exited;
        }
        throw error;
      }
    } finally {
      await rm(temp, { force: true });
    }
  }

  /** Cached bytes, or one fetch shared by everyone who asked at the same time. */
  async fetch(id: string, signal?: AbortSignal): Promise<CachedImage | undefined> {
    if (signal?.aborted) return undefined;
    const entry = this.index.get(id);
    if (!entry) { log("DEBUG", "An unknown image id was requested", { id }); return undefined; }
    if (entry.ext) {
      const now = this.now();
      if (now - entry.at >= TOUCH_INTERVAL_MS) {
        this.setEntry(id, { ...entry, at: now });
        if (this.database) this.save(TOUCH_SAVE_MS);
      }
      return { file: this.path(id, entry.ext), type: TYPES[entry.ext]!, etag: `"${id}-${entry.bytes ?? 0}"` };
    }
    if (this.isGone(id)) return undefined;
    let flight = this.inflight.get(id);
    if (!flight) {
      const controller = new AbortController();
      const created: Inflight = { controller, waiters: 0, promise: Promise.resolve(undefined) };
      created.promise = this.download(id, entry, controller.signal).finally(() => {
        if (this.inflight.get(id) === created) this.inflight.delete(id);
      });
      this.inflight.set(id, created);
      flight = created;
    }
    const done = await this.waitFor(id, flight, signal);
    if (!done?.ext || signal?.aborted) return undefined;
    this.justFetched.add(id);
    return { file: this.path(id, done.ext), type: TYPES[done.ext]!, etag: `"${id}-${done.bytes ?? 0}"` };
  }

  private waitFor(id: string, flight: Inflight, signal?: AbortSignal): Promise<Entry | undefined> {
    flight.waiters += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      flight.waiters -= 1;
      if (flight.waiters > 0) return;
      if (this.inflight.get(id) === flight) this.inflight.delete(id);
      flight.controller.abort();
    };
    if (!signal) return flight.promise.finally(release);
    if (signal.aborted) {
      release();
      return Promise.resolve(undefined);
    }
    return new Promise<Entry | undefined>((resolve, reject) => {
      let settled = false;
      const finish = (value?: Entry, error?: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        release();
        if (error === undefined) resolve(value);
        else reject(error);
      };
      const onAbort = () => finish();
      signal.addEventListener("abort", onAbort, { once: true });
      flight.promise.then(
        (value) => finish(value),
        (error) => finish(undefined, error),
      );
      if (signal.aborted) onAbort();
    });
  }

  /** True when this id's bytes are already in memory, before the route reads them. */
  inMemory(id: string): boolean {
    return this.memory.has(id);
  }

  /** The fetch that just stored this id. The next read of it is not a disk hit. */
  takeFetched(id: string): boolean {
    return this.justFetched.delete(id);
  }

  private putMemory(id: string, data: Buffer) {
    if (this.memoryCap <= 0 || data.length > this.memoryCap) return;
    const known = this.memory.get(id);
    if (known) { this.memory.delete(id); this.memoryBytes -= known.length; }
    while (this.memoryBytes + data.length > this.memoryCap) {
      const oldest = this.memory.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const dropped = this.memory.get(oldest)!;
      this.memory.delete(oldest);
      this.memoryBytes -= dropped.length;
    }
    this.memory.set(id, data);
    this.memoryBytes += data.length;
  }

  /** The bytes behind an id the page holds: from memory when they are there, otherwise read
   *  once from disk and remembered. An id whose bytes were evicted holds nothing. */
  async readCached(id: string, signal?: AbortSignal): Promise<Buffer | undefined> {
    if (signal?.aborted) return undefined;
    const entry = this.index.get(id);
    if (!entry?.ext) return undefined;
    const remembered = this.memory.get(id);
    if (remembered) {
      this.memory.delete(id);
      this.memory.set(id, remembered);
      return remembered;
    }
    const data = await readFile(this.path(id, entry.ext), signal ? { signal } : undefined).catch(() => undefined);
    if (!data || signal?.aborted) return undefined;
    this.putMemory(id, data);
    return data;
  }

  /** The hottest files, newest `at` first, read into memory once at start. It never changes an
   *  entry's `at`: preheat is a copy, not a use. */
  async preheat(): Promise<void> {
    if (this.memoryCap <= 0) return;
    const ordered = [...this.index.entries()]
      .filter(([, entry]) => entry.ext !== undefined)
      .sort((left, right) => right[1].at - left[1].at);
    const warmed: string[] = [];
    let files = 0;
    let bytes = 0;
    for (const [id, entry] of ordered) {
      if (this.memory.has(id)) continue;
      const info = await stat(this.path(id, entry.ext!)).catch(() => undefined);
      if (!info?.isFile()) continue;
      if (info.size > this.memoryCap) continue;
      if (info.size > this.memoryCap - this.memoryBytes) break;
      const data = await readFile(this.path(id, entry.ext!)).catch(() => undefined);
      if (!data) continue;
      this.putMemory(id, data);
      warmed.push(id);
      files += 1;
      bytes += data.length;
    }
    // Newest was inserted first, so it would be evicted first. Replay oldest-first.
    for (const id of warmed.reverse()) {
      const data = this.memory.get(id);
      if (!data) continue;
      this.memory.delete(id);
      this.memory.set(id, data);
    }
    log("INFO", "Image cache preheat finished", { files, bytes });
  }

  /** Downloads one picture and re-encodes it to its stored size. The original is dropped as
   *  soon as this returns, so it is what `downloadGate` bounds. */
  private async fetchAndShrink(entry: Entry, signal: AbortSignal): Promise<{ data: Buffer; storedExt: string } | { reason: string; gone?: boolean }> {
    const result = await guardedBody<{ data: Buffer; ext: string } | { reason: string; gone?: boolean }>(
      entry.url,
      {},
      async (response, signal) => {
        if (!response.ok) {
          cancelResponseBody(response);
          return { reason: `HTTP ${response.status}`, gone: response.status === 404 || response.status === 410 };
        }
        const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
        const ext = EXTENSIONS[type];
        if (!ext) {
          cancelResponseBody(response);
          return { reason: `content-type ${type || "missing"}` };
        }
        let data: Buffer;
        try {
          data = await readLimitedBody(response, MAX_BYTES, signal);
        } catch (error) {
          if (error instanceof ResponseTooLargeError) return { reason: String(error) };
          throw error;
        }
        return data.length ? { data, ext } : { reason: "0 bytes" };
      },
      { deadlineMs: FETCH_TIMEOUT_MS, signal },
      this.fetcher,
    );
    if ("reason" in result) return result;
    const fetched = result.data;
    signal.throwIfAborted();
    await mkdir(this.dir, { recursive: true });
    const data = await this.downscale(fetched, result.ext, entry.width ?? TILE_WIDTH, signal);
    // The same buffer back means nothing was re-encoded; mjpeg output is a jpeg.
    return { data, storedExt: data === fetched ? result.ext : "jpg" };
  }

  /** `substitute`, but no longer than the visitor stays or a page can wait. */
  private async otherAddress(url: string, signal: AbortSignal): Promise<string | undefined> {
    const lookup = this.substitute?.(url);
    if (!lookup) return undefined;
    let stop = () => {};
    const limit = new Promise<never>((_, reject) => {
      const onAbort = () => reject(signal.reason);
      const timer = setTimeout(() => reject(new SubstituteLateError()), this.substituteWaitMs);
      stop = () => { clearTimeout(timer); signal.removeEventListener("abort", onAbort); };
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    try {
      return await Promise.race([lookup, limit]);
    } finally {
      stop();
    }
  }

  private async download(id: string, entry: Entry, signal: AbortSignal): Promise<Entry | undefined> {
    const rejected = (reason: string) => {
      // A visitor who left is no failure. Anything else is a hidden picture on someone's screen,
      // so it is a warning, once per picture per window: a failing address is asked for again
      // and again, and a log line per request would only wear the disk.
      const warn = !signal.aborted && !mediaStopping() && this.warnable(id);
      log(warn ? "WARN" : "DEBUG", "The image was not cached", { id, host: hostOf(entry.url), reason });
      return undefined;
    };
    let temp: string | undefined;
    let published: Entry | undefined;
    try {
      // The slot is held until the picture is on disk: a slow NAS write would otherwise let
      // finished downloads pile their buffers (a whole original when nothing was re-encoded)
      // up in memory past the gate's bound.
      const store = (from: Entry) => downloadGate.run(async () => {
        const prepared = await this.fetchAndShrink(from, signal);
        if ("reason" in prepared) return prepared;
        signal.throwIfAborted();
        const target = this.path(id, prepared.storedExt);
        temp = `${target}.${randomUUID()}.tmp`;
        await writeFile(temp, prepared.data, { mode: 0o600, signal });
        return { target, temp, storedExt: prepared.storedExt, bytes: prepared.data.length };
      }, signal);
      let written = await store(entry);
      if ("reason" in written && written.gone) {
        try {
          // Looked for outside the slot: it may wait for another service.
          const url = await this.otherAddress(entry.url, signal);
          const other = url ? await store({ ...entry, url }) : undefined;
          if (other && !("reason" in other)) written = other;
        } catch (error) {
          signal.throwIfAborted();
          if (temp) await rm(temp, { force: true });
          temp = undefined;
          // Still looking: the next view finds the answer ready, so this one is not remembered.
          if (error instanceof SubstituteLateError) return rejected(error.message);
          log("DEBUG", "Another address of the image did not help", { id, reason: String(error).slice(0, 120) });
        }
      }
      if ("reason" in written) {
        if (written.gone) this.rememberGone(id);
        return rejected(written.reason);
      }
      const { target, storedExt, bytes } = written;
      try {
        await this.exclusively(async () => {
          signal.throwIfAborted();
          await this.evictOnce(bytes);
          signal.throwIfAborted();
          // Rename is the irreversible byte-publish boundary, and the commit lock keeps an
          // older flight from renaming after a newer retry has already published this id.
          await this.renameFile(written.temp, target);
          signal.throwIfAborted();
          published = { ...entry, ext: storedExt, bytes, at: this.now() };
          this.setEntry(id, published);
          this.save();
        });
      } finally {
        await rm(written.temp, { force: true });
      }
      return published;
    } catch (error) {
      if (temp) await rm(temp, { force: true }).catch(() => undefined);
      return rejected(String(error).slice(0, 120));
    }
  }

  private evict(): Promise<boolean> {
    return this.exclusively(() => this.evictOnce());
  }

  /** Oldest first, down to `evictionFloor(cap)` so this does not run on every write.
   *  `IMAGE_CACHE_TTL_DAYS` also drops the bytes of anything not served for that long,
   *  while the cache still sits under its cap. */
  private async evictOnce(additionalBytes = 0): Promise<boolean> {
    let total = this.storedBytes + additionalBytes;
    let changed = false;
    const scanAged = this.ttlMs > 0 && this.now() - this.oldestStoredAt > this.ttlMs;
    const stored: Array<[string, Entry]> = [];
    const aged: Array<[string, Entry]> = [];
    if (scanAged) {
      for (const [id, entry] of this.index.entries()) {
        if (!entry.ext) continue;
        stored.push([id, entry]);
        if (!this.inflight.has(id) && this.now() - entry.at > this.ttlMs) aged.push([id, entry]);
      }
    }
    let agedRemoved = 0;
    for (const [id, snapshot] of aged) {
      const bytes = await this.dropBytes(id, snapshot);
      if (bytes === undefined) continue;
      total -= bytes;
      agedRemoved += 1;
      changed = true;
    }
    if (agedRemoved) log("INFO", "Cached images dropped past their age", { removed: agedRemoved });
    if (scanAged) {
      this.oldestStoredAt = Infinity;
      for (const [id] of stored) {
        const current = this.index.get(id);
        if (current?.ext) this.oldestStoredAt = Math.min(this.oldestStoredAt, current.at);
      }
    }

    // Sorting every id ever handed out is the cost of each new picture otherwise, and the cache
    // is under its cap nearly every time.
    const candidates = total > this.cap
      ? (scanAged ? stored.filter(([id]) => !this.inflight.has(id)) : [...this.index.entries()].filter(([id, entry]) => entry.ext && !this.inflight.has(id))).sort((a, b) => a[1].at - b[1].at)
      : [];
    const target = evictionFloor(this.cap);
    let removed = 0;
    for (const [id, snapshot] of candidates) {
      if (total <= target) break;
      const bytes = await this.dropBytes(id, snapshot);
      if (bytes === undefined) continue;
      total -= bytes;
      removed += 1;
      changed = true;
    }
    if (removed) log("INFO", "Cached images dropped to stay under the limit", { removed });
    if (changed) this.save();
    return changed;
  }

  /** Removes one snapshot's bytes, unless the entry was served or replaced meanwhile. The
   *  address stays; only the bytes go, so the id the client holds keeps working. */
  private async dropBytes(id: string, snapshot: Entry): Promise<number | undefined> {
    const current = this.index.get(id);
    if (!current?.ext || current.ext !== snapshot.ext || current.at !== snapshot.at) return undefined;
    try {
      await rm(this.path(id, current.ext), { force: true });
    } catch (error) {
      log("WARN", "A cached image could not be removed", { reason: String(error).slice(0, 120) });
      return undefined;
    }
    const bytes = current.bytes ?? 0;
    const remaining = { ...current };
    delete remaining.ext;
    delete remaining.bytes;
    this.setEntry(id, remaining);
    const remembered = this.memory.get(id);
    if (remembered) { this.memory.delete(id); this.memoryBytes -= remembered.length; }
    return bytes;
  }

  get size() { return this.index.size; }
}

export const images = new ImageProxy();

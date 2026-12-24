import { readdir } from "node:fs/promises";
import path from "node:path";
import { parseLibraryPath, posixBase, posixDir, posixJoin, readsNfo, writesNfo, type LibraryRecord } from "./libraries.js";
import { isExtraName, knownTitleForUnit, parseUnit, type LibraryMetaRecord, type TitleUnit } from "./library-match.js";
import { foldName, stemOf, videoHints, withNfoFiles, type NfoLocation } from "./library-nfo.js";
import { ownIdOf, readOwnNfo, removeOwnNfo, writeOwnNfo, type OwnNfo } from "./library-nfo-own.js";
import { isNfo, isPathWithin, isVideo } from "./library.js";
import { log } from "./logger.js";

const DELAY_MS = 30_000;
const RETRY_MS = 60_000;
/** A disk that is full or failing is not asked again every minute. */
const FAILED_MS = 30 * 60_000;
const STOP_MS = 2_000;
/** How long a request waits for what is only a clean-up. The work itself goes on. */
const CLEAN_MS = 5_000;
/** Names that speak about a folder, so a video called like that has no file of its own. */
const FOLDER_NAMES = new Set(["movie.nfo", "tvshow.nfo"]);

type Records = Record<string, LibraryMetaRecord>;

export interface NfoWriterDeps {
  library(id: string): LibraryRecord | undefined;
  units(): Promise<TitleUnit[]>;
  records(): Records;
  locate(key: string): NfoLocation | undefined;
  /** Whether nothing else works in the library and it can be written to. Asked before every
   *  title, so it must not touch the disk. */
  quiet(library: LibraryRecord): boolean;
  /** Holds the paths like a rename does, or answers nothing when one of them is held. */
  reserve(keys: string[]): Promise<(() => void) | undefined>;
  /** Our files are new to a library that reads them. */
  written(library: LibraryRecord): void;
  delayMs?: number;
  retryMs?: number;
  failedMs?: number;
  cleanMs?: number;
}

const videosOf = (unit: TitleUnit) => unit.sampleFiles.filter((file) => !isExtraName(posixBase(file)));

/** What a title's own files should be: written with this content, taken away because a person's
 *  match cannot be put into one, or left alone because nobody confirmed anything. */
export function wantedNfo(unit: TitleUnit, records: Records): { write: OwnNfo } | "clear" | undefined {
  const videos = videosOf(unit);
  const whole = knownTitleForUnit(unit, records);
  // A show is confirmed on its folder. One episode matched by hand says nothing about the rest.
  const series = unit.kind === "series";
  const bound = [...(series ? [whole] : []), ...videos.map((video) => knownTitleForUnit(unit, records, video))];
  if (!(series ? [whole] : bound).some((record) => record?.id && record.source === "user")) return undefined;
  const { id, type } = bound[0] ?? {};
  if (!id || bound.some((record) => record?.id !== id || record.type !== type)) return "clear";
  if (type !== unit.kind || whole?.episode != null) return "clear";
  if (series && isVideo(posixBase(unit.key))) return "clear";
  const write = ownIdOf(unit.kind, id);
  if (!write) return "clear";
  // An id in a name is taken before any file, and one in a video's name only once the title has
  // a file: ours would bring the wrong title to life. One of another provider cannot be compared.
  const inVideos = videoHints(unit);
  if (inVideos.conflicting) return "clear";
  for (const hints of [parseUnit(unit).providerHints, inVideos.hints]) {
    if (Object.entries(hints ?? {}).some(([provider, hint]) => provider !== write.provider || hint !== write.id)) return "clear";
  }
  return { write };
}

/** Keeps our own NFO files in step with the matches people confirmed. Nothing waits for it: a
 *  library is marked, and once it is quiet its folders are compared with the matches. */
export class NfoWriter {
  /** When each library has its turn. */
  private readonly marked = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private stopping: Promise<void> | undefined;
  /** Per library, so that a disk that hangs holds up nobody else's. */
  private readonly lines = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: NfoWriterDeps) {}

  mark(libraryId: string | undefined): void {
    if (this.stopped || !libraryId || !writesNfo(this.deps.library(libraryId))) return;
    this.later(libraryId, this.deps.delayMs ?? DELAY_MS);
    this.schedule();
  }

  /** Starts nothing more and lets the file being written finish, unless its disk hangs. */
  stop(): Promise<void> {
    clearTimeout(this.timer);
    return this.stopping ??= atMost(STOP_MS, Promise.all(this.lines.values()));
  }

  private get stopped() { return this.stopping !== undefined; }

  private later(libraryId: string, ms: number): void { this.marked.set(libraryId, Date.now() + ms); }

  private schedule(): void {
    clearTimeout(this.timer);
    if (this.stopped || this.running || !this.marked.size) return;
    this.timer = setTimeout(() => { void this.run(); }, Math.max(0, Math.min(...this.marked.values()) - Date.now()));
    this.timer.unref?.();
  }

  /** One file system change at a time, so a match removed meanwhile cannot get its file back. */
  private inLine<T>(key: string, work: () => Promise<T>): Promise<T> {
    const id = parseLibraryPath(key)?.libraryId ?? "";
    const next = (this.lines.get(id) ?? Promise.resolve()).then(work);
    this.lines.set(id, next.catch(() => undefined));
    return next;
  }

  /** Goes through the libraries whose turn has come. One that is not quiet has another later. */
  async run(until = Date.now()): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    const retry = this.deps.retryMs ?? RETRY_MS;
    for (const [id, due] of [...this.marked]) {
      if (due > until) continue;
      const library = this.deps.library(id);
      if (!writesNfo(library)) { this.marked.delete(id); continue; }
      if (!this.deps.quiet(library!)) { this.later(id, retry); continue; }
      // Taken off first: a mark made while the library is gone through counts again.
      this.marked.delete(id);
      const result = await this.tidy(library!).catch((error: unknown) => {
        log("WARN", "The NFO files could not be compared with the matches", { library: id, code: codeOf(error) });
        return "failed" as const;
      });
      if (result !== "done" && !this.marked.has(id)) this.later(id, result === "busy" ? retry : this.deps.failedMs ?? FAILED_MS);
    }
    this.running = false;
    this.schedule();
  }

  /** `busy` when something else began to work in the library before every title had its turn,
   *  `failed` when the disk refuses more than one folder. */
  private async tidy(library: LibraryRecord): Promise<"done" | "busy" | "failed"> {
    const units = (await this.deps.units()).filter((unit) => parseLibraryPath(unit.key)?.libraryId === library.id);
    const count = { written: 0, removed: 0, failed: 0 };
    let result: "done" | "busy" | "failed" = "done";
    for (const unit of units) {
      if (!wantedNfo(unit, this.deps.records())) continue;
      const release = !this.stopped && this.deps.quiet(library)
        ? await this.deps.reserve(isVideo(posixBase(unit.key)) ? videosOf(unit) : [unit.key]) : undefined;
      if (!release) { result = "busy"; break; }
      try {
        await this.inLine(unit.key, async () => { if (!this.stopped) await this.settle(unit, count); });
      } catch (error) {
        count.failed += 1;
        const code = codeOf(error);
        log("WARN", "An NFO file could not be written", { library: library.id, code });
        // A full or failing disk refuses every title; one folder without permission does not.
        if (!ONE_FOLDER.has(code)) { result = "failed"; break; }
      } finally { release(); }
    }
    if (count.written || count.removed) {
      log("INFO", "NFO files brought in step with the matches", { library: library.id, ...count });
      if (readsNfo(library)) this.deps.written(library);
    }
    return result;
  }

  private async settle(unit: TitleUnit, count: { written: number; removed: number }): Promise<void> {
    const found = await this.look(unit);
    // The match and the switch as they are now: the folders took a while to list.
    const wanted = wantedNfo(unit, this.deps.records());
    const library = this.deps.library(parseLibraryPath(unit.key)?.libraryId ?? "");
    if (!wanted || !found || !writesNfo(library)) return;
    if (wanted === "clear" || found.foreign || !found.targets) {
      count.removed += await this.remove([...found.own.keys()]);
      return;
    }
    for (const target of found.targets) {
      const location = this.deps.locate(target);
      if (location && !sameNfo(found.own.get(target), wanted.write) && await writeOwnNfo(location, wanted.write)) count.written += 1;
    }
  }

  /** What lies beside the title right now, or nothing when a video of it is not there. `targets`
   *  is missing when a name would not belong to one video alone. */
  private async look(unit: TitleUnit): Promise<{ own: Map<string, OwnNfo>; foreign: boolean; targets?: string[] } | undefined> {
    const videos = unit.kind === "series" ? [] : videosOf(unit);
    const byFolder = !isVideo(posixBase(unit.key));
    const folders = new Set([...videos.map(posixDir), ...(byFolder ? [unit.key] : [])]);
    const files: string[] = [];
    const names = new Map<string, string[]>();
    for (const folder of folders) {
      const listed = await this.list(folder);
      if (!listed) return undefined;
      const inFolder: string[] = [];
      for (const entry of listed) {
        if (isNfo(entry.name) && !entry.isDirectory()) files.push(posixJoin(folder, entry.name));
        if (isVideo(entry.name)) inFolder.push(foldName(entry.name));
      }
      names.set(folder, inFolder);
    }
    const own = new Map<string, OwnNfo>();
    let foreign = false;
    // Without the reader's limit: a file it would skip still belongs to somebody.
    for (const file of withNfoFiles([unit], files, Infinity)[0]!.nfoFiles ?? []) {
      const location = this.deps.locate(file);
      const says = location && await readOwnNfo(location).catch((error: unknown) => {
        // Refused to us is somebody else's. A disk that fails says nothing about whose it is.
        if (["EACCES", "EPERM", "ELOOP"].includes(codeOf(error))) return undefined;
        throw error;
      });
      if (says) own.set(file, says); else foreign = true;
    }
    if (unit.kind === "series") return { own, foreign, ...(byFolder ? { targets: [[...own.keys()][0] ?? posixJoin(unit.key, "tvshow.nfo")] } : {}) };
    const targets: string[] = [];
    let shared = false;
    for (const video of videos) {
      const folder = posixDir(video);
      const inFolder = names.get(folder)!;
      if (!inFolder.includes(foldName(posixBase(video)))) return undefined;
      const name = `${stemOf(video)}.nfo`;
      if (FOLDER_NAMES.has(foldName(name)) || inFolder.filter((other) => stemOf(other) === foldName(stemOf(video))).length > 1) shared = true;
      // One of ours may be spelled another way, on a volume where that is the same name.
      targets.push([...own.keys()].find((file) => posixDir(file) === folder && foldName(posixBase(file)) === foldName(name)) ?? posixJoin(folder, name));
    }
    return { own, foreign, ...(shared ? {} : { targets }) };
  }

  private async list(folder: string) {
    const location = this.deps.locate(posixJoin(folder, "x"));
    if (!location) return undefined;
    return readdir(path.dirname(location.absolute), { withFileTypes: true }).catch((error: unknown) => {
      if (codeOf(error) === "ENOENT") return undefined;
      throw error;
    });
  }

  private async remove(files: string[]): Promise<number> {
    let removed = 0;
    for (const file of files) {
      const location = this.deps.locate(file);
      if (location && await removeOwnNfo(location)) removed += 1;
    }
    return removed;
  }

  /** What the application leaves behind is cleaned up on a best effort: nothing waits for it to
   *  succeed. */
  private async cleaning(key: string, work: () => Promise<unknown>): Promise<void> {
    await atMost(this.deps.cleanMs ?? CLEAN_MS, this.inLine(key, work).catch((error: unknown) => {
      const code = codeOf(error);
      if (code !== "ENOENT") log("WARN", "An NFO file of ours could not be removed", { code });
    }));
  }

  /** A match was removed: without this the next installation would bring it back. `before` are
   *  the matches as they were. */
  async unmatched(key: string, before: Records): Promise<void> {
    if (!writesNfo(this.deps.library(parseLibraryPath(key)?.libraryId ?? ""))) return;
    await this.cleaning(key, async () => {
      const records = this.deps.records();
      for (const unit of await this.deps.units()) {
        if (!isPathWithin(unit.key, key) && !isPathWithin(key, unit.key) && !unit.sampleFiles.includes(key)) continue;
        const lost = videosOf(unit).some((video) =>
          knownTitleForUnit(unit, before, video)?.id && !knownTitleForUnit(unit, records, video)?.id);
        if (lost) await this.remove([...(await this.look(unit))?.own.keys() ?? []]);
      }
    });
  }

  /** A single video is gone from this name. Its file stays while another video shares it. */
  async videoGone(key: string): Promise<void> {
    if (!isVideo(posixBase(key))) return;
    const stem = foldName(stemOf(key));
    if (FOLDER_NAMES.has(`${stem}.nfo`)) return;
    await this.cleaning(key, async () => {
      const names = (await this.list(posixDir(key)) ?? []).map((entry) => entry.name).filter((name) => foldName(stemOf(name)) === stem);
      if (!names.some(isVideo)) await this.remove(names.filter(isNfo).map((name) => posixJoin(posixDir(key), name)));
    });
  }

  /** Takes our files out of a folder that holds nothing else, so that it can go. */
  async emptyFolder(key: string): Promise<void> {
    await this.cleaning(key, async () => {
      const entries = await this.list(key) ?? [];
      if (!entries.length || !entries.every((entry) => entry.isFile() && isNfo(entry.name))) return;
      const files = entries.map((entry) => posixJoin(key, entry.name));
      for (const file of files) {
        const location = this.deps.locate(file);
        if (!location || !await readOwnNfo(location)) return;
      }
      await this.remove(files);
    });
  }
}

async function atMost(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try { await Promise.race([work, new Promise((resolve) => { timer = setTimeout(resolve, ms); })]); }
  finally { clearTimeout(timer); }
}

/** What one folder or file can answer with, while the rest of the library is fine. */
const ONE_FOLDER = new Set(["EACCES", "EPERM", "ENOENT", "EEXIST", "EBUSY"]);

const sameNfo = (left: OwnNfo | undefined, right: OwnNfo) => left?.kind === right.kind && left.provider === right.provider && left.id === right.id;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code ?? (error instanceof Error ? error.name : "unknown");

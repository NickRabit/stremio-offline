import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AppError } from "./errors.js";
import { recoveryConflict } from "./library-recovery.js";
import { renameWithRetry, syncDirectory } from "./fs-retry.js";
import { dropKeyed, pinInherited, remapKeyed, type LibraryEpisodeRecord, type LibraryMetaRecord, type LibrarySuggestion } from "./library-match.js";
import { isPathWithin, remapPath } from "./library.js";
import { LIBRARY_ID, libraryPath, parseLibraryPath, relativeWithin } from "./libraries.js";
import { log } from "./logger.js";
import { preserveDamaged } from "./state-file.js";
import type { AppDatabase, Statement } from "./storage/app-database.js";
import { moveToMigrationBackup } from "./storage/hourly-counts.js";

/** One library's remembered matches. Keys are library-relative, so the file reads on its
 *  own and stays valid if a library is ever re-identified. */
export interface LibraryMetaFile {
  version: number;
  meta: Record<string, LibraryMetaRecord>;
  suggestions: Record<string, LibrarySuggestion>;
}

export type MetaMutator = (file: LibraryMetaFile, episodes: Record<string, LibraryEpisodeRecord>) => void;

/** A mutator working on qualified keys, the way the path handling and the scan do. */
export type QualifiedMutator = (
  meta: Record<string, LibraryMetaRecord>,
  suggestions: Record<string, LibrarySuggestion>,
  episodes: Record<string, LibraryEpisodeRecord>,
) => void;

/** A scan accepting titles arrives in bursts, and one write per library per burst is
 *  enough. The point of the split is that a match never rewrites the whole state. */
const SAVE_DEBOUNCE_MS = 2000;

/** A qualified title key as the source library's own files spell it, or nothing when it names
 *  another library. */
const unitWithin = (libraryId: string, unit: string | undefined) =>
  unit && parseLibraryPath(unit)?.libraryId === libraryId ? relativeWithin(libraryId, unit) : undefined;
const LIBRARY_META_MARKER = "domain.libraryMeta.";
const EPISODES_MARKER = "domain.libraryEpisodes";
const META_UPSERT = "INSERT INTO library_meta (library_id, kind, key, data) VALUES (?, ?, ?, ?) ON CONFLICT (library_id, kind, key) DO UPDATE SET data = excluded.data";
const META_DELETE = "DELETE FROM library_meta WHERE library_id = ? AND kind = ? AND key = ?";
const EPISODE_UPSERT = "INSERT INTO library_episodes (key, data) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET data = excluded.data";
const EPISODE_DELETE = "DELETE FROM library_episodes WHERE key = ?";
const MARKER_UPSERT = "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value";

const emptyFile = (): LibraryMetaFile => ({ version: 1, meta: {}, suggestions: {} });
type MetaKind = "meta" | "suggestion";
type PersistedKind = MetaKind | "episode";

interface PersistedRow {
  kind: PersistedKind;
  key: string;
  json: string;
}

const persistedKey = (row: Pick<PersistedRow, "kind" | "key">) => `${row.kind}\0${row.key}`;

const records = <T,>(value: unknown): Record<string, T> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, T> : {};

function fileRows(file: LibraryMetaFile): PersistedRow[] {
  const rows: PersistedRow[] = [];
  for (const [key, value] of Object.entries(file.meta)) {
    const json = JSON.stringify(value);
    if (json !== undefined) rows.push({ kind: "meta", key, json });
  }
  for (const [key, value] of Object.entries(file.suggestions)) {
    const json = JSON.stringify(value);
    if (json !== undefined) rows.push({ kind: "suggestion", key, json });
  }
  return rows;
}

function episodeRows(rows: Record<string, LibraryEpisodeRecord>): PersistedRow[] {
  return Object.entries(rows).flatMap(([key, value]) => {
    const json = JSON.stringify(value);
    return json === undefined ? [] : [{ kind: "episode" as const, key, json }];
  });
}

const libraryDir = (dataDir: string) => path.join(dataDir, "library");
const fileIn = (dataDir: string, name: string) => path.join(libraryDir(dataDir), name);
const metadataFileName = (name: string) => name === "episodes.json" || LIBRARY_ID.test(name.slice(0, -".json".length));

async function writeAtomic(file: string, data: string, durable = false) {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  await writeFile(temp, data, { mode: 0o600, flush: durable });
  await renameWithRetry(temp, file);
  if (durable) await syncDirectory(path.dirname(file));
}

/** Written by the migration as well, which runs before any store exists. */
export const writeLibraryFile = (dataDir: string, libraryId: string, meta: Record<string, LibraryMetaRecord>, suggestions: Record<string, LibrarySuggestion>) =>
  writeAtomic(fileIn(dataDir, `${libraryId}.json`), JSON.stringify({ version: 1, meta, suggestions }, null, 2));

export const writeEpisodesFile = (dataDir: string, episodes: Record<string, LibraryEpisodeRecord>) =>
  writeAtomic(fileIn(dataDir, "episodes.json"), JSON.stringify(episodes, null, 2));

function parseFile(raw: string): LibraryMetaFile {
  const parsed = JSON.parse(raw) as Partial<LibraryMetaFile>;
  return { version: parsed.version ?? 1, meta: records<LibraryMetaRecord>(parsed.meta), suggestions: records<LibrarySuggestion>(parsed.suggestions) };
}

const containsRows = <T>(stored: Record<string, T>, required: Record<string, T>): boolean =>
  Object.entries(required).every(([key, row]) => Object.hasOwn(stored, key) && isDeepStrictEqual(stored[key], row));

const metadataWriteError = () => new AppError("The library metadata could not be committed.", "err.libraryMetadataWrite", 503);

/** Where `state.json` used to keep the match history: one file per library, plus the
 *  episode rows, which are keyed by catalogue identity and shared by every library. */
export class LibraryMetaStore {
  private files = new Map<string, LibraryMetaFile>();
  private episodeRows: Record<string, LibraryEpisodeRecord> = {};
  private database?: AppDatabase;
  private loaded = false;
  private persisted = new Map<string, Map<string, PersistedRow>>();
  private markers = new Set<string>();
  private views?: { meta: Record<string, LibraryMetaRecord>; suggestions: Record<string, LibrarySuggestion> };
  private timers = new Map<string, NodeJS.Timeout>();
  private writes = new Map<string, Promise<void>>();
  private dirty = new Set<string>();
  private syncedJson = new Set<string>();
  private episodesTouched = false;
  /** Store names whose file could not be read or preserved: a later write must not put a
   *  fresh file over bytes the owner may still be able to recover. */
  private protectedNames = new Set<string>();
  /** Merging a row is what marks the shared file for a write; the map itself is live. */
  private readonly episodeMap = new Proxy(this.episodeRows, {
    set: (target, key, value) => { this.episodesTouched = true; Reflect.set(target, key, value); return true; },
    deleteProperty: (target, key) => { this.episodesTouched = true; return Reflect.deleteProperty(target, key); },
  });
  private readonly dataDir: string;

  constructor(dataDir = process.env.DATA_DIR ?? "/data") {
    this.dataDir = dataDir;
  }

  attachDatabase(database: AppDatabase): void {
    if (this.loaded) throw new Error("The library metadata database must be attached before load.");
    this.database = database;
  }

  async load() {
    const dir = libraryDir(this.dataDir);
    await mkdir(dir, { recursive: true });
    const names = (await readdir(dir).catch(() => []))
      .filter((name) => name.endsWith(".json") && metadataFileName(name));
    if (this.database) await this.loadDatabase(names);
    else await this.loadFiles(names);
    this.views = undefined;
    this.loaded = true;
  }

  private async loadFiles(names: string[]) {
    const dir = libraryDir(this.dataDir);
    for (const name of names) {
      const store = name === "episodes.json" ? "episodes" : name.slice(0, -".json".length);
      const raw = await readFile(path.join(dir, name), "utf8").catch(() => undefined);
      if (raw === undefined) {
        this.protectedNames.add(store);
        log("WARN", "Library metadata could not be read", { file: name });
        continue;
      }
      try {
        if (name === "episodes.json") this.episodeRows = records<LibraryEpisodeRecord>(JSON.parse(raw));
        else this.files.set(store, parseFile(raw));
      } catch (error) {
        try {
          const preserved = await preserveDamaged(path.join(dir, name), raw);
          log("WARN", "Damaged library metadata was copied aside", { file: name, preserved: path.basename(preserved), reason: String(error).slice(0, 120) });
        } catch (preserveError) {
          this.protectedNames.add(store);
          log("WARN", "Library metadata could not be read or preserved", { file: name, reason: String(preserveError).slice(0, 120) });
        }
      }
    }
  }

  private async loadDatabase(names: string[]) {
    const database = this.database!;
    const markerRows = await database.all<{ key: string }>(
      "SELECT key FROM meta WHERE key LIKE 'domain.libraryMeta.%'",
    );
    const libraryIds = markerRows
      .map((row) => row.key.slice(LIBRARY_META_MARKER.length))
      .filter((libraryId) => libraryId.length > 0);
    for (const libraryId of libraryIds) {
      const rows = await database.all<{ kind: MetaKind; key: string; data: string }>(
        "SELECT kind, key, data FROM library_meta WHERE library_id = ? ORDER BY kind, key",
        [libraryId],
      );
      const file = emptyFile();
      const persisted = new Map<string, PersistedRow>();
      for (const row of rows) {
        if (row.kind !== "meta" && row.kind !== "suggestion") throw new Error("A library metadata row has an invalid kind.");
        const value = JSON.parse(row.data) as LibraryMetaRecord | LibrarySuggestion;
        if (row.kind === "meta") file.meta[row.key] = value as LibraryMetaRecord;
        else file.suggestions[row.key] = value as LibrarySuggestion;
        const stored = { kind: row.kind, key: row.key, json: row.data };
        persisted.set(persistedKey(stored), stored);
      }
      this.files.set(libraryId, file);
      this.persisted.set(libraryId, persisted);
      this.markers.add(libraryId);
    }

    const episodeMarker = await database.get<{ key: string }>("SELECT key FROM meta WHERE key = ?", [EPISODES_MARKER]);
    if (episodeMarker) {
      const rows = await database.all<{ key: string; data: string }>(
        "SELECT key, data FROM library_episodes ORDER BY key",
      );
      const persisted = new Map<string, PersistedRow>();
      for (const row of rows) {
        this.episodeRows[row.key] = JSON.parse(row.data) as LibraryEpisodeRecord;
        const stored = { kind: "episode" as const, key: row.key, json: row.data };
        persisted.set(persistedKey(stored), stored);
      }
      this.persisted.set("episodes", persisted);
      this.markers.add("episodes");
    }

    const dir = libraryDir(this.dataDir);
    for (const name of names) {
      const store = name === "episodes.json" ? "episodes" : name.slice(0, -".json".length);
      const file = path.join(dir, name);
      if (this.markers.has(store)) {
        try {
          await this.moveImportedFile(file, name);
        } catch (error) {
          log("WARN", "A migrated library metadata file could not be moved aside", {
            file: name,
            reason: String(error).slice(0, 120),
          });
        }
        continue;
      }

      const raw = await readFile(file, "utf8").catch(() => undefined);
      if (raw === undefined) {
        this.protectedNames.add(store);
        log("WARN", "Library metadata could not be read", { file: name });
        continue;
      }
      if (store === "episodes") {
        let parsed: Record<string, LibraryEpisodeRecord>;
        try {
          parsed = records<LibraryEpisodeRecord>(JSON.parse(raw));
        } catch (error) {
          await this.preserveUnreadableMetadata(store, file, raw, error);
          continue;
        }
        const persisted = new Map<string, PersistedRow>();
        const statements = this.importStatements(store, episodeRows(parsed), persisted);
        await database.batch(statements);
        Object.assign(this.episodeRows, parsed);
        this.persisted.set(store, persisted);
      } else {
        let parsed: LibraryMetaFile;
        try {
          parsed = parseFile(raw);
        } catch (error) {
          await this.preserveUnreadableMetadata(store, file, raw, error);
          continue;
        }
        const persisted = new Map<string, PersistedRow>();
        const statements = this.importStatements(store, fileRows(parsed), persisted);
        await database.batch(statements);
        this.files.set(store, parsed);
        this.persisted.set(store, persisted);
      }
      this.markers.add(store);
      await this.moveImportedFile(file, name);
    }
  }

  private async preserveUnreadableMetadata(store: string, file: string, raw: string, error: unknown) {
    try {
      const preserved = await preserveDamaged(file, raw);
      log("WARN", "Damaged library metadata was copied aside", { file: path.basename(file), preserved: path.basename(preserved), reason: String(error).slice(0, 120) });
    } catch (preserveError) {
      this.protectedNames.add(store);
      log("WARN", "Library metadata could not be read or preserved", { file: path.basename(file), reason: String(preserveError).slice(0, 120) });
    }
  }

  private importStatements(name: string, rows: PersistedRow[], persisted: Map<string, PersistedRow>): Statement[] {
    const statements: Statement[] = name === "episodes"
      ? [{ sql: "DELETE FROM library_episodes" }]
      : [{ sql: "DELETE FROM library_meta WHERE library_id = ?", params: [name] }];
    for (const row of rows) {
      persisted.set(persistedKey(row), row);
      statements.push(name === "episodes"
        ? { sql: EPISODE_UPSERT, params: [row.key, row.json] }
        : { sql: META_UPSERT, params: [name, row.kind, row.key, row.json] });
    }
    statements.push({
      sql: MARKER_UPSERT,
      params: [
        name === "episodes" ? EPISODES_MARKER : `${LIBRARY_META_MARKER}${name}`,
        JSON.stringify({ importedAt: Date.now(), source: path.basename(this.fileFor(name)), count: rows.length }),
      ],
    });
    return statements;
  }

  private async moveImportedFile(file: string, name: string) {
    const stem = name.slice(0, -".json".length);
    await moveToMigrationBackup(file, this.dataDir, `library-${stem}-${Date.now()}.json`);
  }

  /** Match history of one library, keyed the way its file stores it. */
  meta(libraryId: string) { return this.files.get(libraryId)?.meta ?? {}; }
  suggestions(libraryId: string) { return this.files.get(libraryId)?.suggestions ?? {}; }
  episodes() { return this.episodeMap; }

  /** Whether the library that owns `key` remembers anything at or under it -- a match or a
   *  suggestion row. A move into a path that already holds rows must not pin the inherited
   *  identity over them, which is what a replay of a finished move would otherwise do. */
  holds(key: string): boolean {
    const parsed = parseLibraryPath(key);
    const file = parsed ? this.files.get(parsed.libraryId) : undefined;
    if (!parsed || !file) return false;
    const within = (rows: Record<string, unknown>) => Object.keys(rows).some((row) => isPathWithin(row, parsed.relative));
    return within(file.meta) || within(file.suggestions);
  }

  /** Qualified-path view, what the path handling and the scan consume. Memoised: it is
   *  read per browse row, and rebuilding it there would walk every library. Read only --
   *  write through `update`. */
  qualifiedMeta() { return this.view().meta; }
  qualifiedSuggestions() { return this.view().suggestions; }

  private view() {
    if (this.views) return this.views;
    const meta: Record<string, LibraryMetaRecord> = {};
    const suggestions: Record<string, LibrarySuggestion> = {};
    for (const [libraryId, file] of this.files) {
      for (const [key, value] of Object.entries(file.meta)) meta[`${libraryId}/${key}`] = value;
      for (const [key, value] of Object.entries(file.suggestions)) suggestions[`${libraryId}/${key}`] = value;
    }
    this.views = { meta, suggestions };
    return this.views;
  }

  /** Rebuilds the qualified view for one library after a write, instead of throwing the
   *  whole map away: a scan writes once per accepted unit. */
  private invalidate(libraryId: string) {
    const views = this.views;
    if (!views || !this.files.has(libraryId)) { this.views = undefined; return; }
    const prefix = `${libraryId}/`;
    for (const key of Object.keys(views.meta)) if (key.startsWith(prefix)) delete views.meta[key];
    for (const key of Object.keys(views.suggestions)) if (key.startsWith(prefix)) delete views.suggestions[key];
    const file = this.files.get(libraryId)!;
    for (const [key, value] of Object.entries(file.meta)) views.meta[`${prefix}${key}`] = value;
    for (const [key, value] of Object.entries(file.suggestions)) views.suggestions[`${prefix}${key}`] = value;
  }

  /** A qualified-path facade over the files: a read or a write lands on the file that
   *  owns the key, and every write names the library it touched. */
  private qualifiedView<T>(pick: (file: LibraryMetaFile) => Record<string, T>, touched: Set<string>, patch: (key: string, value: T, deleted?: boolean) => void): Record<string, T> {
    const at = (key: unknown, create: boolean) => {
      if (typeof key !== "string") return undefined;
      const parsed = parseLibraryPath(key);
      if (!parsed) return undefined;
      const file = create ? this.file(parsed.libraryId) : this.files.get(parsed.libraryId);
      if (!file) return undefined;
      if (create) touched.add(parsed.libraryId);
      return { libraryId: parsed.libraryId, relative: parsed.relative, records: pick(file) };
    };
    return new Proxy({} as Record<string, T>, {
      get: (_target, key) => { const found = at(key, false); return found?.records[found.relative]; },
      set: (_target, key, value) => {
        const found = at(key, true);
        if (found) { found.records[found.relative] = value as T; patch(`${found.libraryId}/${found.relative}`, value as T); }
        return true;
      },
      deleteProperty: (_target, key) => {
        const found = at(key, false);
        if (found) { delete found.records[found.relative]; touched.add(found.libraryId); patch(`${found.libraryId}/${found.relative}`, undefined as T, true); }
        return true;
      },
      has: (_target, key) => Boolean(at(key, false)),
      ownKeys: () => [...this.files].flatMap(([libraryId, file]) => Object.keys(pick(file)).map((key) => libraryPath(libraryId, key))),
      getOwnPropertyDescriptor: (_target, key) => {
        const found = at(key, false);
        return found ? { configurable: true, enumerable: true, writable: true, value: found.records[found.relative] } : undefined;
      },
    });
  }

  /** Qualified keys, per-library writes: what the scan needs, since a mutator handed the
   *  whole map would rewrite every library on every accepted match. */
  async updateQualified(mutator: QualifiedMutator) {
    const touched = new Set<string>();
    // The memoised view is patched key by key: rebuilding a library's slice of it per write
    // made a scan, which writes once per accepted unit, quadratic in the library's size.
    const views = this.views;
    const patch = <T>(rows: Record<string, T> | undefined) => (key: string, value: T, deleted = false) => {
      if (!rows) return;
      if (deleted) delete rows[key];
      else rows[key] = value;
    };
    mutator(
      this.qualifiedView((file) => file.meta, touched, patch(views?.meta)),
      this.qualifiedView((file) => file.suggestions, touched, patch(views?.suggestions)),
      this.episodeMap,
    );
    for (const libraryId of touched) this.save(libraryId);
    this.saveEpisodes();
  }

  /** Carries everything remembered about a path to another one. Inside a library that is a
   *  rename in place; across libraries the rows leave one file and land in the other, which
   *  is why the store owns it -- two files have to change together or the move is half done.
   *  `pin` is for a move into another folder, see `pinInherited`. */
  async relocate(from: string, to: string, pin = false, policy: "replace" | "replay" | "keep-target" = "replace", unit?: string) {
    const source = parseLibraryPath(from);
    const target = parseLibraryPath(to);
    if (!source || !target || !source.relative || !target.relative) return;
    const file = this.files.get(source.libraryId);
    if (!file) return;
    const bindings = () => pin
      ? pinInherited(file.meta, file.suggestions, source.relative, source.libraryId === target.libraryId ? target.relative : undefined, unitWithin(source.libraryId, unit))
      : file;
    if (source.libraryId === target.libraryId) {
      const pinned = bindings();
      file.meta = remapKeyed(pinned.meta, source.relative, target.relative);
      file.suggestions = remapKeyed(pinned.suggestions, source.relative, target.relative);
    } else {
      const carried = <T,>(records: Record<string, T>) => Object.fromEntries(Object.entries(records)
        .filter(([key]) => isPathWithin(key, source.relative))
        .map(([key, value]) => [remapPath(key, source.relative, target.relative), value]));
      const pinned = bindings();
      const expected = structuredClone({ meta: carried(pinned.meta), suggestions: carried(pinned.suggestions) });
      const original = structuredClone({ meta: carried(file.meta), suggestions: carried(file.suggestions) });
      const destination = this.file(target.libraryId);
      const targetMatches = () => containsRows(destination.meta, expected.meta)
        && containsRows(destination.suggestions, expected.suggestions);
      if (policy !== "replace" && this.holds(to) && !targetMatches()) {
        if (policy === "keep-target") return;
        throw recoveryConflict();
      }
      destination.meta = { ...destination.meta, ...structuredClone(expected.meta) };
      destination.suggestions = { ...destination.suggestions, ...structuredClone(expected.suggestions) };
      this.invalidate(target.libraryId);
      this.save(target.libraryId);
      await this.flushLibrary(target.libraryId);
      // A scan may already have removed the missing file. Only surviving rows would be deleted here.
      if (this.files.get(source.libraryId) !== file || this.files.get(target.libraryId) !== destination
        || !containsRows(original.meta, carried(file.meta))
        || !containsRows(original.suggestions, carried(file.suggestions)) || !targetMatches()) {
        throw recoveryConflict();
      }
      file.meta = dropKeyed(file.meta, source.relative);
      file.suggestions = dropKeyed(file.suggestions, source.relative);
    }
    this.invalidate(source.libraryId);
    this.save(source.libraryId);
  }

  async copy(from: string, to: string, unit?: string) {
    const source = parseLibraryPath(from);
    const target = parseLibraryPath(to);
    if (!source || !target || !source.relative || !target.relative) return;
    const file = this.files.get(source.libraryId);
    if (!file) return;
    // The copy is the same title as the original, including one the original only inherits
    // from its folder. The pin is computed on the side: the source keeps its rows as they are.
    const pinned = pinInherited(file.meta, file.suggestions, source.relative, source.libraryId === target.libraryId ? target.relative : undefined, unitWithin(source.libraryId, unit));
    const carried = <T,>(records: Record<string, T>) => Object.fromEntries(Object.entries(records)
      .filter(([key]) => isPathWithin(key, source.relative))
      .map(([key, value]) => [remapPath(key, source.relative, target.relative), structuredClone(value)]));
    const destination = this.file(target.libraryId);
    destination.meta = { ...destination.meta, ...carried(pinned.meta) };
    destination.suggestions = { ...destination.suggestions, ...carried(pinned.suggestions) };
    this.invalidate(target.libraryId);
    this.save(target.libraryId);
  }

  /** Mutates one library's file. Keys inside the mutator are library-relative; merge any
   *  episode rows in the same call, through the map it is handed. */
  async update(libraryId: string, mutator: MetaMutator) {
    if (!libraryId) return;
    mutator(this.file(libraryId), this.episodeMap);
    this.invalidate(libraryId);
    this.save(libraryId);
    this.saveEpisodes();
  }

  /** Every library at once, for a write driven by catalogue identity rather than by a
   *  path -- the metadata backfill. Files the mutator left untouched are not written. */
  async updateAll(
    mutator: (file: LibraryMetaFile, libraryId: string, episodes: Record<string, LibraryEpisodeRecord>) => boolean | void,
    options: { reportsChange?: boolean } = {},
  ) {
    for (const libraryId of [...this.files.keys()]) {
      // A mutator that says whether it changed a library spares serialising every library twice.
      const before = options.reportsChange ? undefined : JSON.stringify(this.files.get(libraryId));
      const changed = mutator(this.file(libraryId), libraryId, this.episodeMap);
      if (options.reportsChange ? changed !== true : JSON.stringify(this.files.get(libraryId)) === before) continue;
      this.invalidate(libraryId);
      this.save(libraryId);
    }
    this.saveEpisodes();
  }

  private saveEpisodes() {
    if (!this.episodesTouched) return;
    this.episodesTouched = false;
    this.save("episodes");
  }

  /** Throws one library's match history away. Only an explicit forget gets here. */
  async forget(libraryId: string) {
    const timer = this.timers.get(libraryId);
    if (timer) clearTimeout(timer);
    this.timers.delete(libraryId);
    this.dirty.delete(libraryId);
    this.protectedNames.delete(libraryId);
    this.syncedJson.delete(libraryId);
    this.files.delete(libraryId);
    this.views = undefined;
    // A write already under way would put the file back after the removal; it finds nothing owed
    // once it is done, so waiting for it is enough.
    await this.writes.get(libraryId);
    this.writes.delete(libraryId);
    this.dirty.delete(libraryId);
    if (this.database) {
      await this.database.batch([
        { sql: "DELETE FROM library_meta WHERE library_id = ?", params: [libraryId] },
        { sql: "DELETE FROM meta WHERE key = ?", params: [`${LIBRARY_META_MARKER}${libraryId}`] },
      ]);
      this.persisted.delete(libraryId);
      this.markers.delete(libraryId);
    }
    await rm(this.fileFor(libraryId), { force: true });
  }

  private file(libraryId: string) {
    let file = this.files.get(libraryId);
    if (!file) { file = emptyFile(); this.files.set(libraryId, file); }
    return file;
  }

  private fileFor(name: string) {
    return fileIn(this.dataDir, name === "episodes" ? "episodes.json" : `${name}.json`);
  }

  private save(name: string) {
    this.dirty.add(name);
    if (this.timers.has(name)) return;
    const timer = setTimeout(() => { this.timers.delete(name); void this.write(name); }, SAVE_DEBOUNCE_MS);
    timer.unref?.();
    this.timers.set(name, timer);
  }

  /** One write per file at a time: two would share the temporary file, and a rename could move
   *  the other's half-written bytes into place -- a file that then loads as damaged, with the
   *  library's matches copied aside. Each write takes the rows as they are when it runs. */
  private write(name: string, durable = false): Promise<void> {
    const run = (this.writes.get(name) ?? Promise.resolve()).then(() => this.writeNow(name, durable));
    this.writes.set(name, run.catch(() => undefined));
    return run;
  }

  private async writeNow(name: string, durable: boolean) {
    const dirty = this.dirty.delete(name);
    if (this.protectedNames.has(name)) {
      if (durable) throw recoveryConflict();
      log("WARN", "Library metadata was not saved over a file that could not be read", { file: path.basename(this.fileFor(name)) });
      return;
    }
    if (!dirty && !(durable && !this.database && this.files.has(name) && !this.syncedJson.has(name))) return;
    const file = this.fileFor(name);
    if (this.database) {
      try {
        const next = new Map<string, PersistedRow>();
        const rows = name === "episodes"
          ? episodeRows(this.episodeRows)
          : fileRows(this.files.get(name) ?? emptyFile());
        for (const row of rows) next.set(persistedKey(row), row);

        const statements: Statement[] = [];
        for (const [key, row] of next) {
          const stored = this.persisted.get(name)?.get(key);
          if (stored?.json === row.json) continue;
          statements.push(name === "episodes"
            ? { sql: EPISODE_UPSERT, params: [row.key, row.json] }
            : { sql: META_UPSERT, params: [name, row.kind, row.key, row.json] });
        }
        for (const [key, row] of this.persisted.get(name) ?? []) {
          if (next.has(key)) continue;
          statements.push(name === "episodes"
            ? { sql: EPISODE_DELETE, params: [row.key] }
            : { sql: META_DELETE, params: [name, row.kind, row.key] });
        }
        if (!this.markers.has(name)) {
          statements.push({
            sql: MARKER_UPSERT,
            params: [
              name === "episodes" ? EPISODES_MARKER : `${LIBRARY_META_MARKER}${name}`,
              JSON.stringify({ importedAt: Date.now(), source: path.basename(file), count: next.size }),
            ],
          });
        }
        if (statements.length) await this.database.batch(statements);
        this.persisted.set(name, next);
        this.markers.add(name);
        return;
      } catch (error) {
        this.dirty.add(name);
        log("WARN", "Library metadata could not be saved", { file: path.basename(file), reason: String(error).slice(0, 120) });
        if (durable) throw metadataWriteError();
        return;
      }
    }
    const data = JSON.stringify(name === "episodes" ? this.episodeRows : (this.files.get(name) ?? emptyFile()), null, 2);
    try {
      this.syncedJson.delete(name);
      await writeAtomic(file, data, durable);
      if (durable) this.syncedJson.add(name);
    } catch (error) {
      // Still owed: the next save or flush writes it, rather than a restart dropping the change.
      this.dirty.add(name);
      log("WARN", "Library metadata could not be saved", { file: path.basename(file), reason: String(error).slice(0, 120) });
      if (durable) throw metadataWriteError();
    }
  }

  /** A journal can be retired only after the affected bindings have reached storage. */
  async flushLibrary(libraryId: string): Promise<void> {
    await this.write(libraryId, true);
  }

  /** Called on shutdown and before a backup, so nothing is lost to the debounce. */
  async flush() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.saveEpisodes();
    for (const name of [...this.dirty]) await this.write(name);
    await Promise.all(this.writes.values());
    for (const name of [...this.dirty]) await this.write(name);
  }

  /** A flush that says so when something still could not be written: a backup would pass off old
   *  data as new. */
  async flushAll() {
    await this.flush();
    if (this.dirty.size) throw metadataWriteError();
  }
}

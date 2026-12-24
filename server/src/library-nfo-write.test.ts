import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { titleUnits, unmatchAt, type LibraryMetaRecord } from "./library-match.js";
import { NfoReader, parseNfo, withNfoFiles } from "./library-nfo.js";
import { parseOwnNfo, readOwnNfo, renderOwnNfo, writeOwnNfo } from "./library-nfo-own.js";
import { NfoWriter, wantedNfo, type NfoWriterDeps } from "./library-nfo-write.js";
import { LibraryMetaStore } from "./library-meta-store.js";
import { walkLibrary } from "./library.js";
import { parseLibraryPath, type LibraryRecord, type LibraryType } from "./libraries.js";

const LIB = "lib_aaaaaaaa";
const OTHER = "lib_bbbbbbbb";
const HEAT = "tt0113277";
const DUNE = "tt1160419";
const FOREIGN = "<movie><title>Heat</title><imdbid>tt0113277</imdbid></movie>";
const ours = (id: string, kind: "movie" | "series" = "movie") => renderOwnNfo({ kind, provider: "imdb", id });
const byHand = (id: string, more: Partial<LibraryMetaRecord> = {}): LibraryMetaRecord => ({ type: "movie", id, source: "user", locked: true, ...more });

interface Opts { type?: LibraryType; writeNfo?: boolean; nested?: string[]; deps?: Partial<NfoWriterDeps> }
const harness = async (files: Record<string, string>, opts: Opts = {}) => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), "stremio-nfo-write-")));
  const roots: Record<string, string> = { [LIB]: path.join(base, "a"), [OTHER]: path.join(base, "b") };
  for (const root of Object.values(roots)) await mkdir(root, { recursive: true });
  const put = async (file: string, content = "video") => {
    const absolute = path.join(roots[LIB]!, file);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  };
  for (const [file, content] of Object.entries(files)) await put(file, content);
  const libraries: LibraryRecord[] = Object.entries(roots).map(([id, root], order) => ({
    id, name: id, type: opts.type ?? "movie", root, enabled: true, order, addedAt: "", writeArtwork: false, writeNfo: opts.writeNfo ?? true,
  }));
  const state = {
    records: {} as Record<string, LibraryMetaRecord>, quiet: true, held: false, asked: 0, reserved: [] as string[][], told: 0,
    beforeSettle: undefined as (() => void) | undefined,
  };
  const units = async () => {
    const all = [];
    for (const library of libraries) {
      const walk = await walkLibrary(library.root);
      all.push(...titleUnits(walk.files.map((file) => ({ ...file, relative: `${library.id}/${file.relative}` })), library.type));
    }
    return all;
  };
  const locate = (key: string) => {
    const target = parseLibraryPath(key)!;
    const root = roots[target.libraryId]!;
    return { root, absolute: path.join(root, target.relative), excluded: (opts.nested ?? []).map((folder) => path.join(root, folder)) };
  };
  const writer = new NfoWriter({
    library: (id) => libraries.find((library) => library.id === id),
    units, locate,
    records: () => state.records,
    quiet: () => { state.asked += 1; return state.quiet; },
    reserve: async (keys) => {
      if (state.held) return undefined;
      state.reserved.push(keys);
      state.beforeSettle?.();
      return () => undefined;
    },
    written: () => { state.told += 1; },
    delayMs: 60_000, retryMs: 60_000,
    ...opts.deps,
  });
  const read = (file: string, library = LIB) => readFile(path.join(roots[library]!, file), "utf8").catch(() => undefined);
  const nfo = async () => (await readdir(roots[LIB]!, { recursive: true })).filter((file) => /nfo|part$/i.test(file)).map((file) => file.replaceAll(path.sep, "/")).sort();
  /** Every file and folder with what would change if it were written to. */
  const stamps = async () => Promise.all(["", ...(await readdir(roots[LIB]!, { recursive: true })).sort()].map(async (file) => {
    const info = await stat(path.join(roots[LIB]!, file), { bigint: true });
    return `${file} ${info.ino} ${info.mtimeNs} ${info.ctimeNs}`;
  }));
  const tidy = async () => { writer.mark(LIB); await writer.run(Infinity); };
  return { roots, libraries, state, writer, put, read, nfo, stamps, tidy, units, locate, close: async () => { await writer.stop(); await rm(base, { recursive: true, force: true }); } };
};
const using = async (files: Record<string, string>, body: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>, opts?: Opts) => {
  const h = await harness(files, opts);
  try { await body(h); } finally { await h.close(); }
};
const one = { "Heat (1995)/Heat.mkv": "video" };

test("our file is recognised by its bytes alone and says one id the reader understands", () => {
  const content = ours(HEAT);
  assert.deepEqual(parseOwnNfo(Buffer.from(content)), { kind: "movie", provider: "imdb", id: HEAT });
  assert.deepEqual(parseNfo(Buffer.from(content), "movie"), { ids: { imdb: HEAT }, titles: [] });
  assert.deepEqual(parseNfo(Buffer.from(renderOwnNfo({ kind: "series", provider: "tmdb", id: "1399" })), "series"), { ids: { tmdb: "1399" }, titles: [] });
  // A correction of the id alone, another line ending, a byte order mark, an added line.
  for (const edited of [content.replace(HEAT, DUNE), content.replaceAll("\n", "\r\n"), `\ufeff${content}`, `${content}\n`, content.slice(0, -3), ""]) {
    assert.equal(parseOwnNfo(Buffer.from(edited)), undefined);
  }
});

test("a film matched by hand gets a file beside each of its videos, and a second look writes nothing", async () => {
  await using({ "Heat/Heat 1080p.mkv": "a", "Heat/Heat 2160p.mkv": "b", "Heat/Heat trailer.mkv": "c", "Dune/Dune.mkv": "d" }, async ({ state, tidy, nfo, read, stamps }) => {
    state.records = { [`${LIB}/Heat`]: byHand(HEAT), [`${LIB}/Dune`]: { type: "movie", id: DUNE, source: "scan", locked: false } };
    await tidy();
    assert.deepEqual(await nfo(), ["Heat/Heat 1080p.nfo", "Heat/Heat 2160p.nfo"], "no trailer, and nothing for a match nobody confirmed");
    assert.equal(await read("Heat/Heat 1080p.nfo"), ours(HEAT));
    const before = await stamps();
    await tidy();
    assert.deepEqual(await stamps(), before);
  });
});

test("a series gets tvshow.nfo, one episode and a loose video get nothing", async () => {
  await using({ "Dark/Season 1/Dark S01E01.mkv": "a", "Lost/Season 1/Lost S01E01.mkv": "b", "Loose S01E01.mkv": "c" }, async ({ state, tidy, nfo, read }) => {
    state.records = {
      [`${LIB}/Dark`]: byHand("tt5753856", { type: "series" }),
      [`${LIB}/Lost/Season 1/Lost S01E01.mkv`]: byHand("tt0411008", { type: "series", season: 1, episode: 1 }),
      [`${LIB}/Loose S01E01.mkv`]: byHand("tt0411008", { type: "series" }),
    };
    await tidy();
    assert.deepEqual(await nfo(), ["Dark/tvshow.nfo"]);
    assert.equal(await read("Dark/tvshow.nfo"), ours("tt5753856", "series"));
    state.records[`${LIB}/Dark/Season 1/Dark S01E01.mkv`] = byHand("tt0411008", { type: "series", season: 1, episode: 1 });
    await tidy();
    assert.deepEqual(await nfo(), [], "an episode of another show cannot be told apart in one file");
  }, { type: "series" });
});

test("a changed match rewrites our file, an id no file can carry takes it away", async () => {
  await using(one, async ({ state, tidy, read, nfo }) => {
    const key = `${LIB}/Heat (1995)`;
    state.records = { [key]: byHand(HEAT) };
    await tidy();
    state.records = { [key]: byHand("tmdb:949") };
    await tidy();
    assert.equal(await read("Heat (1995)/Heat.nfo"), renderOwnNfo({ kind: "movie", provider: "tmdb", id: "949" }));
    state.records = { [key]: byHand("kitsu:12") };
    await tidy();
    assert.deepEqual(await nfo(), []);
  });
});

test("files of others, edited ones and links survive everything byte for byte", async () => {
  const edited = ours(HEAT).replace(HEAT, "tt0113278");
  await using({
    "A/A.mkv": "a", "A/A.nfo": FOREIGN, "B/B.mkv": "b", "B/B.nfo": edited, "C/C.mkv": "c", "D/D.mkv": "d", "D/movie.nfo": FOREIGN,
    "E/E.mkv": "e", "E/E.nfo": "",
  }, async ({ roots, state, writer, tidy, nfo, read, stamps }) => {
    const target = path.join(roots[OTHER]!, "elsewhere.nfo");
    await writeFile(target, ours(HEAT));
    await symlink(target, path.join(roots[LIB]!, "C/C.nfo"));
    const before = await stamps();
    for (const id of [HEAT, DUNE, "kitsu:1"]) {
      state.records = Object.fromEntries(["A", "B", "C", "D", "E"].map((name) => [`${LIB}/${name}`, byHand(id)]));
      await tidy();
    }
    const known = state.records;
    state.records = {};
    for (const name of ["A", "B", "C", "D", "E"]) {
      await writer.unmatched(`${LIB}/${name}`, known);
      await writer.emptyFolder(`${LIB}/${name}`);
    }
    assert.deepEqual(await stamps(), before);
    for (const name of ["A", "B", "C", "D", "E"]) {
      await rm(path.join(roots[LIB]!, name, `${name}.mkv`));
      await writer.videoGone(`${LIB}/${name}/${name}.mkv`);
      await writer.emptyFolder(`${LIB}/${name}`);
    }
    assert.deepEqual(await nfo(), ["A/A.nfo", "B/B.nfo", "C/C.nfo", "D/movie.nfo", "E/E.nfo"]);
    assert.equal(await read("A/A.nfo"), FOREIGN);
    assert.equal(await read("B/B.nfo"), edited);
    assert.equal(await readFile(target, "utf8"), ours(HEAT));
  });
});

test("a foreign file that appears later takes ours away", async () => {
  await using(one, async ({ state, tidy, put, nfo }) => {
    state.records = { [`${LIB}/Heat (1995)`]: byHand(HEAT) };
    await tidy();
    await put("Heat (1995)/movie.nfo", FOREIGN);
    await tidy();
    assert.deepEqual(await nfo(), ["Heat (1995)/movie.nfo"]);
  });
});

test("with the switch off a match and a removed match leave the folders alone", async () => {
  await using(one, async ({ state, writer, tidy, stamps, put }) => {
    await put("Heat (1995)/Heat.nfo", ours(HEAT));
    const key = `${LIB}/Heat (1995)`;
    const before = await stamps();
    state.records = { [key]: byHand(DUNE) };
    await tidy();
    const known = state.records;
    state.records = {};
    await writer.unmatched(key, known);
    assert.deepEqual(await stamps(), before);
    assert.equal(state.asked, 0);
  }, { writeNfo: false });
});

test("versions matched to different films, or an id of another film in a name, leave no file of ours", async () => {
  await using({ "Heat/Heat 1080p.mkv": "a", "Heat/Heat 2160p.mkv": "b", "x batch/x {imdb-tt0113277}.mkv": "c", "Dune {tmdb-438631}/Dune.mkv": "d" }, async ({ state, tidy, nfo }) => {
    state.records = { [`${LIB}/Heat`]: byHand(HEAT), [`${LIB}/x batch`]: byHand(HEAT) };
    await tidy();
    assert.deepEqual(await nfo(), ["Heat/Heat 1080p.nfo", "Heat/Heat 2160p.nfo", "x batch/x {imdb-tt0113277}.nfo"]);
    state.records[`${LIB}/Heat/Heat 2160p.mkv`] = byHand(DUNE);
    state.records[`${LIB}/x batch`] = byHand(DUNE);
    state.records[`${LIB}/Dune {tmdb-438631}`] = byHand(DUNE);
    await tidy();
    assert.deepEqual(await nfo(), []);
  });
});

test("a name two videos share, and a name that speaks of a folder, get no file", async () => {
  await using({ "Heat/Heat.mkv": "a", "Heat/Heat.mp4": "b", "Dune/movie.mkv": "c", "Up/tvshow.mkv": "d" }, async ({ state, tidy, nfo }) => {
    state.records = { [`${LIB}/Heat`]: byHand(HEAT), [`${LIB}/Dune`]: byHand(DUNE), [`${LIB}/Up`]: byHand("tt1049413") };
    await tidy();
    assert.deepEqual(await nfo(), []);
  });
});

test("after a reinstall no file is removed, and the reader finds the id again", async () => {
  await using(one, async ({ state, writer, tidy, nfo, units, locate }) => {
    state.records = { [`${LIB}/Heat (1995)`]: byHand(HEAT) };
    await tidy();
    state.records = {};
    await tidy();
    assert.deepEqual(await nfo(), ["Heat (1995)/Heat.nfo"]);
    const unit = withNfoFiles(await units(), [`${LIB}/Heat (1995)/Heat.nfo`])[0]!;
    const reading = await new NfoReader({ locate }).read(unit);
    assert.deepEqual(reading, { status: "read", file: `${LIB}/Heat (1995)/Heat.nfo`, facts: { ids: { imdb: HEAT }, titles: [] } });
    void writer;
  });
});

test("a removed match takes our file, one video's keeps the rest of the folder out of it", async () => {
  await using({ ...one, "Dune/Dune.mkv": "d" }, async ({ state, writer, tidy, nfo }) => {
    state.records = { [`${LIB}/Heat (1995)`]: byHand(HEAT), [`${LIB}/Dune`]: byHand(DUNE) };
    await tidy();
    const before = state.records;
    state.records = unmatchAt(before, `${LIB}/Heat (1995)`);
    await writer.unmatched(`${LIB}/Heat (1995)`, before);
    assert.deepEqual(await nfo(), ["Dune/Dune.nfo"]);
  });
});

test("a match removed in the real store takes our file, although the store changes its records in place", async () => {
  await using(one, async ({ roots, state, writer, tidy, nfo }) => {
    const store = new LibraryMetaStore(path.join(roots[OTHER]!, "data"));
    const key = `${LIB}/Heat (1995)`;
    await store.update(LIB, (file) => { file.meta["Heat (1995)"] = byHand(HEAT); });
    state.records = store.qualifiedMeta();
    await tidy();
    const before = { ...store.qualifiedMeta() };
    await store.update(LIB, (file) => { file.meta = unmatchAt(file.meta, "Heat (1995)"); });
    state.records = store.qualifiedMeta();
    await writer.unmatched(key, before);
    assert.deepEqual(await nfo(), []);
    await store.flushLibrary(LIB);
  });
});

test("an id of another provider in a video's name keeps our file away, it would be read before it", async () => {
  await using({ "x batch/x {tmdb-949} {imdb-tt1160419}.mkv": "a" }, async ({ state, tidy, nfo }) => {
    state.records = { [`${LIB}/x batch`]: byHand("tmdb:949") };
    await tidy();
    assert.deepEqual(await nfo(), []);
  });
});

test("names that differ in case only are one name for our file", async () => {
  // Only a disk that tells case apart can hold both, which CI has on Linux.
  await using({ "abc.mkv": "a" }, async ({ roots, state, writer, nfo, put }) => {
    await put("ABC.mkv", "b");
    if ((await readdir(roots[LIB]!)).length < 2) return;
    state.records = { [`${LIB}/abc.mkv`]: byHand(HEAT), [`${LIB}/ABC.mkv`]: byHand(DUNE) };
    writer.mark(LIB);
    await writer.run(Infinity);
    assert.deepEqual(await nfo(), []);
  });
});

test("our file goes with its video however its name is spelled", async () => {
  await using({ "Heat/HEAT.NFO": ours(HEAT), "Dune/DUNE.nfo": FOREIGN }, async ({ writer, nfo }) => {
    await writer.videoGone(`${LIB}/Heat/Heat.mkv`);
    await writer.videoGone(`${LIB}/Dune/Dune.mkv`);
    assert.deepEqual(await nfo(), ["Dune/DUNE.nfo"]);
  });
});

test("a full disk stops the pass and the library has its turn again later", async () => {
  let full = true;
  await using({ "A/A.mkv": "a", "B/B.mkv": "b" }, async (h) => {
    const { state, writer, tidy, nfo } = h;
    state.records = { [`${LIB}/A`]: byHand(HEAT), [`${LIB}/B`]: byHand(DUNE) };
    const locate = h.locate;
    located = (key) => {
      if (full && key.endsWith("A.nfo")) throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
      return locate(key);
    };
    await tidy();
    assert.deepEqual(await nfo(), []);
    assert.equal(state.reserved.length, 1, "the other titles are not tried on a disk like that");
    full = false;
    await writer.run(Infinity);
    assert.deepEqual(await nfo(), ["A/A.nfo", "B/B.nfo"]);
  }, { deps: { locate: (key) => located(key) } });
});
let located: NfoWriterDeps["locate"];

test("a busy library does not hurry one whose disk failed, and a stopped writer writes nothing", async () => {
  await using(one, async (h) => {
    h.state.records = { [`${LIB}/Heat (1995)`]: byHand(HEAT) };
    const due = (h.writer as unknown as { marked: Map<string, number> }).marked;
    located = () => { throw Object.assign(new Error("input/output error"), { code: "EIO" }); };
    await h.tidy();
    assert.ok(due.get(LIB)! - Date.now() > 20 * 60_000, "a failing disk is left alone for a while");
    h.state.quiet = false;
    h.writer.mark(OTHER);
    due.set(OTHER, 0);
    await h.writer.run();
    assert.ok(due.get(OTHER)! - Date.now() <= 60_000);
    assert.ok(due.get(LIB)! - Date.now() > 20 * 60_000);

    located = h.locate;
    h.state.quiet = true;
    h.state.beforeSettle = () => { void h.writer.stop(); };
    await h.writer.run(Infinity);
    assert.deepEqual(await h.nfo(), []);
  }, { deps: { locate: (key) => located(key) } });
});

test("work in another library does not wait for a disk that hangs in this one", async () => {
  await using(one, async ({ roots, state, writer }) => {
    let release!: () => void;
    const hanging = new Promise<void>((resolve) => { release = resolve; });
    state.records = { [`${LIB}/Heat (1995)`]: byHand(HEAT) };
    const slow = (writer as unknown as { inLine(key: string, work: () => Promise<void>): Promise<void> }).inLine(LIB, () => hanging);
    await writeFile(path.join(roots[OTHER]!, "Dune.nfo"), ours(DUNE));
    await writer.videoGone(`${OTHER}/Dune.mkv`);
    assert.deepEqual(await readdir(roots[OTHER]!), []);
    // A request in the same library waits a moment only.
    await writer.videoGone(`${LIB}/Heat (1995)/Heat.mkv`);
    assert.equal(writer.stop(), writer.stop(), "a second call does not start another wait");
    release();
    await slow;
    // Long enough for a real removal on a loaded machine.
  }, { deps: { cleanMs: 1_500 } });
});

test("a match removed right after its file was written, in the same pass, takes the file along", async () => {
  await using({ "All/Dune 2021.mkv": "a", "All/Heat 1995.mkv": "b" }, async ({ state, writer, tidy, nfo, units }) => {
    const keys = (await units()).map((unit) => unit.key);
    state.records = Object.fromEntries(keys.map((key, index) => [key, byHand(index ? HEAT : DUNE)]));
    let removed: Promise<void> | undefined;
    state.beforeSettle = () => {
      if (state.reserved.length < 2) return;
      const before = state.records;
      state.records = { [keys[1]!]: before[keys[1]!]! };
      removed = writer.unmatched(keys[0]!, before);
    };
    await tidy();
    await removed;
    assert.deepEqual(await nfo(), ["All/Heat 1995.nfo"]);
  });
});

test("a match removed while the tidy-up holds the title gets no file", async () => {
  await using(one, async ({ state, tidy, nfo }) => {
    state.records = { [`${LIB}/Heat (1995)`]: byHand(HEAT) };
    state.beforeSettle = () => { state.records = {}; };
    await tidy();
    assert.deepEqual(state.reserved, [[`${LIB}/Heat (1995)`]]);
    assert.deepEqual(await nfo(), []);
  });
});

test("a renamed or moved video leaves no file of ours behind, one still in use stays", async () => {
  await using({ "Heat/Heat.mkv": "a", "Two/Two.mkv": "b", "Two/Two.mp4": "c" }, async ({ roots, state, writer, tidy, nfo, put }) => {
    state.records = { [`${LIB}/Heat`]: byHand(HEAT) };
    await tidy();
    await rename(path.join(roots[LIB]!, "Heat/Heat.mkv"), path.join(roots[LIB]!, "Heat/Heat Remux.mkv"));
    await writer.videoGone(`${LIB}/Heat/Heat.mkv`);
    await tidy();
    assert.deepEqual(await nfo(), ["Heat/Heat Remux.nfo"]);
    await put("Two/Two.nfo", ours(DUNE));
    await rm(path.join(roots[LIB]!, "Two/Two.mp4"));
    await writer.videoGone(`${LIB}/Two/Two.mp4`);
    assert.deepEqual(await nfo(), ["Heat/Heat Remux.nfo", "Two/Two.nfo"]);
  });
});

test("two copies of one film keep both files while one of them is away", async () => {
  await using({ "Heat/Heat.mkv": "a", "Copy/Heat copy.mkv": "b" }, async ({ roots, state, tidy, nfo }) => {
    state.records = { [`${LIB}/Heat`]: byHand(HEAT), [`${LIB}/Copy`]: byHand(HEAT) };
    await tidy();
    const both = await nfo();
    assert.equal(both.length, 2);
    await rm(path.join(roots[LIB]!, "Copy/Heat copy.mkv"));
    await tidy();
    assert.deepEqual(await nfo(), both);
  });
});

test("a folder goes only when nothing but our files is left in it", async () => {
  await using({ "Dark/tvshow.nfo": ours("tt5753856", "series"), "Lost/tvshow.nfo": ours(HEAT, "series"), "Lost/poster.jpg": "p", "Mixed/a.nfo": ours(HEAT), "Mixed/b.nfo": FOREIGN }, async ({ writer, nfo }) => {
    for (const folder of ["Dark", "Lost", "Mixed", "Missing"]) await writer.emptyFolder(`${LIB}/${folder}`);
    assert.deepEqual(await nfo(), ["Lost/tvshow.nfo", "Mixed/a.nfo", "Mixed/b.nfo"]);
  }, { writeNfo: false });
});

test("a busy library is asked again later without a look at the disk", async () => {
  await using({ ...one, "Dune/Dune.mkv": "d" }, async ({ state, writer, tidy, nfo }) => {
    state.records = { [`${LIB}/Heat (1995)`]: byHand(HEAT), [`${LIB}/Dune`]: byHand(DUNE) };
    state.quiet = false;
    await tidy();
    assert.deepEqual([state.asked, state.reserved.length], [1, 0]);
    // Work that starts after the first title stops the rest, which has its turn next time.
    state.quiet = true;
    state.beforeSettle = () => { state.quiet = false; };
    await writer.run(Infinity);
    assert.equal((await nfo()).length, 1);
    state.quiet = true;
    state.held = true;
    await writer.run(Infinity);
    assert.equal((await nfo()).length, 1);
    state.held = false;
    state.beforeSettle = undefined;
    await writer.run(Infinity);
    assert.equal((await nfo()).length, 2);
    const asked = state.asked;
    await writer.run(Infinity);
    assert.equal(state.asked, asked, "nothing is marked any more");
  });
});

test("a folder without write permission does not keep the others from their files", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  await using({ "A/A.mkv": "a", "B/B.mkv": "b" }, async ({ roots, state, tidy, nfo }) => {
    state.records = { [`${LIB}/A`]: byHand(HEAT), [`${LIB}/B`]: byHand(DUNE) };
    await chmod(path.join(roots[LIB]!, "A"), 0o555);
    try {
      await tidy();
      assert.deepEqual(await nfo(), ["B/B.nfo"]);
    } finally { await chmod(path.join(roots[LIB]!, "A"), 0o755); }
  });
});

test("nothing is written into a library nested in this one or through a folder link", async () => {
  await using({ "Nested/Heat/Heat.mkv": "a" }, async ({ roots, locate, nfo }) => {
    await symlink(roots[OTHER]!, path.join(roots[LIB]!, "Out"));
    const wanted = { kind: "movie" as const, provider: "imdb" as const, id: HEAT };
    assert.equal(await writeOwnNfo(locate(`${LIB}/Nested/Heat/Heat.nfo`), wanted), false);
    assert.equal(await writeOwnNfo(locate(`${LIB}/Out/Heat.nfo`), wanted), false);
    assert.deepEqual(await nfo(), []);
    assert.deepEqual(await readdir(roots[OTHER]!), []);
  }, { nested: ["Nested"] });
});

test("our file is recognised however old it is, and only as a regular one", async () => {
  await using({ "Heat/Heat.nfo": ours(HEAT) }, async ({ roots, locate }) => {
    const file = path.join(roots[LIB]!, "Heat/Heat.nfo");
    await utimes(file, 1, 1);
    assert.equal((await readOwnNfo(locate(`${LIB}/Heat/Heat.nfo`)))?.id, HEAT);
    await mkdir(path.join(roots[LIB]!, "Heat/dir.nfo"));
    assert.equal(await readOwnNfo(locate(`${LIB}/Heat/dir.nfo`)), undefined);
    assert.equal(await readOwnNfo(locate(`${LIB}/Heat/none.nfo`)), undefined);
  });
});

test("a film a person called a series has no file to be written into", async () => {
  await using(one, async ({ units }) => {
    const unit = (await units())[0]!;
    assert.equal(wantedNfo(unit, { [unit.key]: byHand(HEAT, { type: "series" }) }), "clear");
    assert.equal(wantedNfo(unit, { [unit.key]: { type: "movie", id: HEAT, source: "download", locked: true } }), undefined);
    assert.equal(wantedNfo(unit, {}), undefined);
  });
});

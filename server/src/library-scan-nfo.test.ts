import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { CandidateSearchOptions, LibraryCandidateSource } from "./library-candidates.js";
import { scanMiss, type LibraryMetaRecord, type LibrarySuggestion, type TitleUnit } from "./library-match.js";
import { NfoReader, nfoSignature, resolveNfoIds } from "./library-nfo.js";
import { LibraryScan, type LibraryScanOpts, type ScanPauseReason } from "./library-scan.js";
import { initLogger, log, setLevel } from "./logger.js";
import type { MetaItem } from "./types.js";

const LIB = "lib_aaaaaaaa";
const INCEPTION: MetaItem = { id: "tt1375666", type: "movie", name: "Inception", releaseInfo: "2010", poster: "http://x/i.jpg" };
const ISLAND: MetaItem = { id: "tt1130884", type: "movie", name: "Shutter Island", releaseInfo: "2010" };
const HEAT: MetaItem = { id: "tt0113277", type: "movie", name: "Heat", releaseInfo: "1995" };
const NFO = "<movie><title>Inception</title><year>2010</year><imdbid>tt1375666</imdbid></movie>";

const waitFor = async (pred: () => boolean, ms = 2_000) => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
/** What a dismissal leaves, made a moment after the scan began. */
const dismissedNow = async () => {
  await new Promise((resolve) => setTimeout(resolve, 5));
  return scanMiss("movie", undefined, true);
};
/** A film in a folder of its own, with the NFO files named after `nfo`. */
const film = (name: string, video: string, ...nfo: string[]): TitleUnit => ({
  key: `${LIB}/${name}`, kind: "movie", relative: name, sampleFiles: [`${LIB}/${name}/${video}`],
  ...(nfo.length ? { nfoFiles: nfo.map((file) => `${LIB}/${name}/${file}`) } : {}),
});

/** The scan with the real reader over files in memory and providers that know a few titles. */
const harness = async (units: TitleUnit[], overrides: Partial<LibraryScanOpts> = {}) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "stremio-scan-nfo-"));
  const state = {
    units, enabled: true, busy: undefined as ScanPauseReason | undefined,
    files: {} as Record<string, string | Error>,
    titles: [INCEPTION, ISLAND, HEAT] as MetaItem[],
    down: new Set<"title" | "search" | "refused" | "one search" | "details">(),
    meta: {} as Record<string, LibraryMetaRecord>, suggestions: {} as Record<string, LibrarySuggestion>,
    opened: [] as string[], searches: [] as string[], parsedSearches: [] as Array<CandidateSearchOptions["parsed"]>, unanswered: [] as string[],
  };
  const candidates: LibraryCandidateSource = {
    searchLibraryCandidates: async (query, kind, _year, _language, _extra, options) => {
      state.searches.push(query);
      state.parsedSearches.push(options?.parsed);
      if (state.down.has("search")) { if (options?.outcome) options.outcome.failed = true; return []; }
      if (state.down.has("refused")) { if (options?.outcome) options.outcome.refused = true; return []; }
      if (state.down.has("one search") && options?.outcome) options.outcome.failed = true;
      return state.titles.filter((item) => item.type === kind && query.toLowerCase().includes(item.name.toLowerCase()))
        .map((item) => ({ item: { ...item }, provider: "cinemeta" as const }));
    },
    resolveSelected: async (candidate) => candidate.item,
    galleryOf: async () => [],
  };
  const metadata = async (id: string, outcome?: { failed: boolean }) => {
    if (state.down.has("title")) { if (outcome) outcome.failed = true; return null; }
    return state.titles.find((item) => item.id === id) ?? null;
  };
  const reader = new NfoReader({
    locate: (key) => ({ absolute: key, root: LIB, excluded: [] }),
    readFile: async ({ absolute }) => {
      state.opened.push(absolute);
      const content = state.files[absolute];
      if (content instanceof Error) throw content;
      return content === undefined ? undefined : Buffer.from(content);
    },
  });
  const scan = new LibraryScan({
    dataDir, units: async () => state.units, candidates,
    metadata: (_addons, _type, id, outcome) => {
      if (state.down.has("details")) { if (outcome) outcome.failed = true; return Promise.resolve(null); }
      return metadata(id, outcome);
    },
    nfo: {
      enabled: () => state.enabled,
      read: (unit) => reader.read(unit),
      resolve: (kind, ids) => resolveNfoIds(kind, ids, { metadata: (_kind, id, outcome) => metadata(id, outcome), prefixed: () => undefined }),
      metadata: (_kind, id, outcome) => metadata(id, outcome),
    },
    onUnanswered: (libraryId) => { state.unanswered.push(libraryId); },
    addons: () => [],
    libraryMeta: () => state.meta, librarySuggestions: () => state.suggestions,
    updateMeta: async (mutator) => { mutator(state.meta, state.suggestions, {}); },
    savePoster: () => undefined, deleteGeneratedArt: async () => undefined,
    busy: () => state.busy, pathExists: async () => true, automaticLibraryEnabled: () => true,
    gapMs: 0, wakeMs: 10,
    ...overrides,
  });
  const run = async (options: Parameters<LibraryScan["start"]>[0] = {}) => {
    await scan.start(options);
    await waitFor(() => ["completed", "idle"].includes(scan.snapshot().status));
    return scan.snapshot();
  };
  return { dataDir, scan, state, run, close: async () => { await scan.stop(); await rm(dataDir, { recursive: true, force: true }); } };
};
const using = async (units: TitleUnit[], body: (h: Awaited<ReturnType<typeof harness>>) => Promise<void>, overrides?: Partial<LibraryScanOpts>) => {
  const h = await harness(units, overrides);
  try { await body(h); } finally { await h.close(); }
};

const OPAQUE = film("x7f3 batch", "x7f3.mkv", "x7f3.nfo");
const OPAQUE_NFO = OPAQUE.nfoFiles![0]!;

test("a film whose name says nothing is bound by its NFO file", async () => {
  await using([OPAQUE], async ({ state, run }) => {
    state.files[OPAQUE_NFO] = NFO;
    const result = await run();
    assert.equal(result.matched, 1);
    assert.equal(state.meta[OPAQUE.key]?.id, "tt1375666");
    assert.equal(state.meta[OPAQUE.key]?.source, "scan");
    assert.equal(state.meta[OPAQUE.key]?.locked, false, "a recheck may still look at it");
    assert.equal(state.suggestions[OPAQUE.key], undefined);
  });
});

test("with the switch off no NFO file is opened and nothing about the scan changes", async () => {
  await using([OPAQUE], async ({ state, run }) => {
    state.files[OPAQUE_NFO] = NFO;
    state.enabled = false;
    await run();
    assert.deepEqual(state.opened, []);
    assert.equal(state.meta[OPAQUE.key], undefined);
    assert.equal(state.suggestions[OPAQUE.key]?.nfo, undefined);
    assert.deepEqual(state.unanswered, []);
  });
});

test("an id written in the name wins, and the file is not even opened", async () => {
  const named = film("Heat {imdb-tt0113277}", "a.mkv", "movie.nfo");
  await using([named], async ({ state, run }) => {
    state.files[named.nfoFiles![0]!] = NFO;
    await run();
    assert.equal(state.meta[named.key]?.id, "tt0113277");
    assert.deepEqual(state.opened, []);
  });
});

test("an id in the name of the only video counts once the title has an NFO file", async () => {
  const named = film("Batch", "x {imdb-tt0113277}.mkv", "movie.nfo");
  await using([named], async ({ state, run }) => {
    state.files[named.nfoFiles![0]!] = NFO;
    await run();
    assert.equal(state.meta[named.key]?.id, "tt0113277");
  });
});

test("a file that contradicts itself or the name of the video is only a proposal", async () => {
  const wrongFacts = film("x7f3", "x7f3.mkv", "movie.nfo");
  const wrongVideo = film("Shutter Island (2010)", "Shutter Island (2010).mkv", "movie.nfo");
  const wrongYear = film("Inception (2019)", "a.mkv", "movie.nfo");
  await using([wrongFacts, wrongVideo, wrongYear], async ({ state, run }) => {
    state.files[wrongFacts.nfoFiles![0]!] = NFO.replace("2010", "1971");
    state.files[wrongVideo.nfoFiles![0]!] = NFO;
    state.files[wrongYear.nfoFiles![0]!] = NFO;
    await run();
    assert.deepEqual(state.meta, {}, "nothing is bound");
    for (const unit of [wrongFacts, wrongVideo, wrongYear]) {
      assert.equal(state.suggestions[unit.key]?.id, "tt1375666", unit.key);
      assert.equal(state.suggestions[unit.key]?.reason, "nfo", unit.key);
    }
  });
});

test("an id nobody knows gives way to the title in the file, then to the name as ever", async () => {
  const byTitle = film("x7f3", "x7f3.mkv", "movie.nfo");
  const byName = film("Heat (1995)", "a.mkv", "movie.nfo");
  const useless = film("Shutter Island (2010)", "a.mkv", "movie.nfo");
  await using([byTitle, byName, useless], async ({ state, run }) => {
    state.files[byTitle.nfoFiles![0]!] = NFO.replace("tt1375666", "tt9999999");
    state.files[byName.nfoFiles![0]!] = "<movie><imdbid>tt9999999</imdbid></movie>";
    state.files[useless.nfoFiles![0]!] = "https://www.imdb.com/title/tt0113277/";
    await run();
    assert.equal(state.meta[byTitle.key]?.id, "tt1375666");
    assert.equal(state.meta[byName.key]?.id, "tt0113277");
    assert.equal(state.meta[useless.key]?.id, "tt1130884", "a plain-text file is as if it were not there");
  });
});

test("a provider that does not answer leaves the title for the next run", async () => {
  for (const down of ["title", "search", "refused"] as const) {
    const unit = film("Shelf", "Unknown words.mkv", "movie.nfo");
    await using([unit], async ({ state, run }) => {
      state.files[unit.nfoFiles![0]!] = NFO;
      state.down.add(down);
      const first = await run();
      assert.equal(first.failed, 1, down);
      assert.deepEqual([state.meta, state.suggestions], [{}, {}], `${down}: nothing is bound and nothing is remembered`);
      assert.deepEqual(state.unanswered, [LIB]);
      state.down.clear();
      await run();
      assert.equal(state.meta[unit.key]?.id, "tt1375666", `${down}: an ordinary run asks again`);
    });
  }
});

test("an NFO title search passes the already parsed name to the provider", async () => {
  const unit = film("Shelf", "Unknown words.mkv", "movie.nfo");
  await using([unit], async ({ state, run }) => {
    state.files[unit.nfoFiles![0]!] = "<movie><title>Inception</title><year>2010</year></movie>";
    await run();
    assert.deepEqual(state.parsedSearches[0], { title: "Inception", query: "Inception", year: 2010 });
    assert.equal(state.meta[unit.key]?.id, "tt1375666");
  });
});

test("half an answer is neither bound nor remembered", async () => {
  const titled = film("Shelf", "x7f3.mkv", "movie.nfo");
  await using([titled], async ({ state, run }) => {
    state.files[titled.nfoFiles![0]!] = "<movie><title>Inception</title><year>2010</year></movie>";
    state.down.add("one search");
    await run();
    assert.deepEqual([state.meta, state.suggestions], [{}, {}], "another title of that name may be behind the half that failed");
    assert.deepEqual(state.unanswered, [LIB]);
  });
  const named = film("Heat (1995)", "Heat (1995).mkv", "movie.nfo");
  await using([named], async ({ state, run }) => {
    state.files[named.nfoFiles![0]!] = "<movie><imdbid>tt0000009</imdbid></movie>";
    state.down.add("details");
    await run();
    assert.deepEqual([state.meta, state.suggestions], [{}, {}], "the search knew the film, its detail did not come");
    assert.deepEqual(state.unanswered, [LIB]);
  });
});

test("a title found by its name in the file waits until its identity came", async () => {
  const titled = film("Shelf", "x7f3.mkv", "movie.nfo");
  let down = true;
  const candidates: LibraryCandidateSource = {
    searchLibraryCandidates: async () => [{ item: { ...INCEPTION, id: "tmdb:27205" }, provider: "tmdb" }],
    resolveSelected: async (candidate, _kind, _language, outcome) => {
      if (down && outcome) outcome.failed = true;
      return down ? candidate.item : INCEPTION;
    },
    galleryOf: async () => [],
  };
  await using([titled], async ({ state, run }) => {
    state.titles.push({ ...INCEPTION, id: "tmdb:27205" });
    state.files[titled.nfoFiles![0]!] = "<movie><title>Inception</title><year>2010</year></movie>";
    await run();
    assert.deepEqual([state.meta, state.suggestions], [{}, {}]);
    assert.deepEqual(state.unanswered, [LIB]);
    down = false;
    await run();
    assert.equal(state.meta[titled.key]?.id, "tt1375666");
  }, { candidates });
});

test("namesakes nobody could tell apart because a detail did not come are asked about again", async () => {
  const dune = film("Dune", "Dune.mkv", "movie.nfo");
  await using([dune], async ({ state, run }) => {
    state.titles = [
      { id: "tt0087182", type: "movie", name: "Dune", releaseInfo: "1984", runtime: "137 min" },
      { id: "tt1160419", type: "movie", name: "Dune", releaseInfo: "2021", runtime: "155 min" },
    ];
    state.files[dune.nfoFiles![0]!] = "<movie><imdbid>tt0000009</imdbid></movie>";
    state.down.add("details");
    await run();
    assert.deepEqual([state.meta, state.suggestions], [{}, {}]);
    assert.deepEqual(state.unanswered, [LIB]);
    state.down.clear();
    await run();
    assert.equal(state.meta[dune.key]?.id, "tt1160419");
  }, { durationOf: async () => 155 * 60 });
});

test("a start that finds a run under way says so", async () => {
  await using([OPAQUE], async ({ scan, state }) => {
    state.busy = "playback";
    assert.equal((await scan.start()).joined, undefined);
    assert.equal((await scan.start()).joined, true);
  });
});

test("of two starts at one moment the second joins the first", async () => {
  let release!: () => void;
  const walked = new Promise<void>((resolve) => { release = resolve; });
  await using([OPAQUE], async ({ scan, state }) => {
    state.files[OPAQUE_NFO] = NFO;
    const both = [scan.start({ path: OPAQUE.key }), scan.start({ automatic: true, libraryIds: [LIB] })];
    release();
    assert.deepEqual((await Promise.all(both)).map((answer) => Boolean(answer.joined)), [false, true]);
    await waitFor(() => scan.snapshot().status === "completed");
    assert.equal(scan.snapshot().automatic, undefined);
  }, { units: async () => { await walked; return [OPAQUE]; } });
});

test("a run started while the last one is being closed gets its turn", async () => {
  let release!: () => void;
  const closing = new Promise<void>((resolve) => { release = resolve; });
  await using([OPAQUE], async ({ scan, state }) => {
    state.files[OPAQUE_NFO] = NFO;
    await scan.start();
    await waitFor(() => scan.snapshot().status === "completed");
    delete state.meta[OPAQUE.key];
    await scan.start({ force: true });
    release();
    await waitFor(() => scan.snapshot().status === "completed");
    assert.equal(state.meta[OPAQUE.key]?.id, "tt1375666");
  }, { onCompleted: () => closing });
});

test("a disk that fails leaves the title too, although its name would have matched", async () => {
  const unit = film("Heat (1995)", "a.mkv", "movie.nfo");
  await using([unit], async ({ state, run }) => {
    state.files[unit.nfoFiles![0]!] = Object.assign(new Error("EIO"), { code: "EIO" });
    await run();
    assert.deepEqual([state.meta, state.suggestions], [{}, {}]);
    assert.deepEqual(state.unanswered, [LIB]);
  });
});

test("matches of a person or a download, locked records and excluded items are never opened", async () => {
  await using([OPAQUE], async ({ state, run }) => {
    state.files[OPAQUE_NFO] = NFO;
    for (const record of [
      { type: "movie", id: "tt0113277", source: "user", locked: true },
      { type: "movie", id: "tt0113277", source: "download", locked: true },
      { type: "movie", id: "tt0113277", source: "scan", locked: true },
      { type: "movie", id: "", source: "user", skipLookup: true },
    ] as LibraryMetaRecord[]) {
      state.meta[OPAQUE.key] = { ...record };
      await run({ libraryId: LIB });
      await run({ libraryId: LIB, recheckScanBindings: true });
      await run({ libraryId: LIB, force: true });
      assert.deepEqual(state.meta[OPAQUE.key], record);
      assert.deepEqual(state.suggestions, {});
    }
    assert.deepEqual(state.opened, []);
  });
});

// ---- A library that was scanned before

test("a new NFO file brings back a title remembered as not found, once", async () => {
  await using([OPAQUE], async ({ state, run }) => {
    state.files[OPAQUE_NFO] = "<movie><title>Nobody knows this</title></movie>";
    state.suggestions[OPAQUE.key] = scanMiss("movie");
    assert.equal((await run()).total, 1);
    assert.equal(state.suggestions[OPAQUE.key]?.nfo, nfoSignature(OPAQUE));
    assert.equal((await run()).total, 0, "the same files are not read on every scan");
    state.units = [film("x7f3 batch", "x7f3.mkv", "x7f3.nfo", "movie.nfo")];
    state.files[`${LIB}/x7f3 batch/movie.nfo`] = NFO;
    assert.equal((await run()).total, 1);
  });
});

test("a dismissed proposal stays dismissed, and a new file can only propose", async () => {
  await using([OPAQUE], async ({ state, run }) => {
    state.files[OPAQUE_NFO] = NFO;
    state.suggestions[OPAQUE.key] = { ...scanMiss("movie", undefined, true), nfo: nfoSignature(OPAQUE) };
    await run();
    assert.equal(state.suggestions[OPAQUE.key]?.dismissed, true);
    assert.deepEqual(state.opened, [], "the file was seen when the proposal was dismissed");

    state.suggestions[OPAQUE.key] = scanMiss("movie", undefined, true);
    await run();
    assert.equal(state.meta[OPAQUE.key], undefined);
    assert.equal(state.suggestions[OPAQUE.key]?.id, "tt1375666");
  });
});

test("what was dismissed once is never bound by a file, however late or by whom the scan is asked for", async () => {
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  for (const [scannedAt, options] of [[old, {}], [undefined, { force: true }], [undefined, { path: OPAQUE.key }]] as const) {
    await using([OPAQUE], async ({ state, run }) => {
      state.files[OPAQUE_NFO] = NFO;
      state.suggestions[OPAQUE.key] = { ...scanMiss("movie", scannedAt, true), nfo: nfoSignature(OPAQUE) };
      await run(options);
      assert.equal(state.meta[OPAQUE.key], undefined, JSON.stringify(options));
      if (!options.force && !("path" in options)) {
        assert.equal(state.suggestions[OPAQUE.key]?.id, "", "an old dismissal is not reopened by age");
        assert.equal(state.suggestions[OPAQUE.key]?.dismissed, true);
      } else {
        assert.equal(state.suggestions[OPAQUE.key]?.id, "tt1375666");
      }
      await run({ force: true });
      assert.equal(state.meta[OPAQUE.key], undefined, "and a proposal nobody answered does not bind itself");
      assert.equal(state.suggestions[OPAQUE.key]?.id, "tt1375666");
    });
  }
});

test("a dismissal outlives a scan that could not read the file", async () => {
  for (const away of ["switch", "file"] as const) {
    await using([OPAQUE], async ({ state, run }) => {
      state.files[OPAQUE_NFO] = NFO;
      state.suggestions[OPAQUE.key] = { ...scanMiss("movie", undefined, true), nfo: nfoSignature(OPAQUE) };
      if (away === "switch") state.enabled = false;
      else state.units = [film("x7f3 batch", "x7f3.mkv")];
      await run({ force: true });
      state.enabled = true;
      state.units = [OPAQUE];
      await run();
      assert.equal(state.meta[OPAQUE.key], undefined, away);
      assert.equal(state.suggestions[OPAQUE.key]?.dismissed, true, `${away}: the file is the one that was turned down`);
    });
  }
});

test("a failed forced scan keeps the title dismissed, so an automatic run does not retry it", async () => {
  await using([OPAQUE], async ({ state, run }) => {
    state.files[OPAQUE_NFO] = NFO;
    state.suggestions[OPAQUE.key] = { ...scanMiss("movie", undefined, true), nfo: nfoSignature(OPAQUE) };
    state.down.add("title");
    await run({ force: true });
    assert.deepEqual(state.unanswered, [LIB]);
    state.down.clear();
    assert.equal((await run({ automatic: true, libraryIds: [LIB] })).total, 0);
    assert.equal(state.suggestions[OPAQUE.key]?.id, "");
    assert.equal(state.suggestions[OPAQUE.key]?.dismissed, true);
    assert.equal(state.meta[OPAQUE.key], undefined);
  });
});

test("a dismissed correction is not brought back by the name of the video", async () => {
  const unit = film("Inception (2010)", "Inception (2010).mkv", "movie.nfo");
  await using([unit], async ({ state, run }) => {
    state.titles = [INCEPTION, HEAT];
    state.files[unit.nfoFiles![0]!] = NFO;
    state.meta[unit.key] = { type: "movie", id: "tt0113277", source: "scan", locked: false, name: "Heat" };
    const dismissed = { ...scanMiss("movie", undefined, true), nfo: nfoSignature(unit) };
    state.suggestions[unit.key] = dismissed;
    await run({ libraryId: LIB, recheckScanBindings: true });
    assert.deepEqual(state.suggestions[unit.key], dismissed);
  });
});

test("a refresh leaves a dismissed correction as it is", async () => {
  const unit: TitleUnit = {
    key: `${LIB}/x7f3`, kind: "series", relative: "x7f3", sampleFiles: [`${LIB}/x7f3/S01E01.mkv`], nfoFiles: [`${LIB}/x7f3/tvshow.nfo`],
  };
  await using([unit], async ({ state, run }) => {
    state.titles.push({ id: "tt0903747", type: "series", name: "Breaking Bad" });
    state.meta[unit.key] = { type: "series", id: "tt0903747", source: "scan", locked: false, refreshedAt: "2020-01-01T00:00:00.000Z", backfilledAt: "2020-01-01T00:00:00.000Z" };
    const dismissed = { ...scanMiss("series", undefined, true), nfo: nfoSignature(unit) };
    state.suggestions[unit.key] = dismissed;
    await run();
    assert.notEqual(state.meta[unit.key]?.refreshedAt, "2020-01-01T00:00:00.000Z", "the refresh took place");
    assert.deepEqual(state.suggestions[unit.key], dismissed);
  }, { browsed: () => new Set([LIB]), metaTtlMs: 1_000 });
});

test("a dismissed correction does not come back until there is another file", async () => {
  await using([OPAQUE], async ({ state, run }) => {
    state.files[OPAQUE_NFO] = NFO;
    state.meta[OPAQUE.key] = { type: "movie", id: "tt0113277", source: "scan", locked: false, name: "Heat" };
    const recheck = { libraryId: LIB, recheckScanBindings: true };
    await run(recheck);
    const proposed = state.suggestions[OPAQUE.key]!;
    assert.equal(proposed.nfo, nfoSignature(OPAQUE));
    const dismissed = { ...scanMiss("movie", undefined, true), nfo: proposed.nfo };
    state.suggestions[OPAQUE.key] = dismissed;
    await run(recheck);
    assert.deepEqual(state.suggestions[OPAQUE.key], dismissed);

    state.units = [film("x7f3 batch", "x7f3.mkv", "x7f3.nfo", "movie.nfo")];
    state.files[`${LIB}/x7f3 batch/movie.nfo`] = NFO;
    await run(recheck);
    assert.equal(state.suggestions[OPAQUE.key]?.reason, "correction");
  });
});

test("a match removed while its refresh was waiting is not made again", async () => {
  const unit: TitleUnit = {
    key: `${LIB}/x7f3`, kind: "series", relative: "x7f3", sampleFiles: [`${LIB}/x7f3/S01E01.mkv`], nfoFiles: [`${LIB}/x7f3/tvshow.nfo`],
  };
  await using([unit], async ({ scan, state }) => {
    state.titles.push({ id: "tt0903747", type: "series", name: "Breaking Bad" });
    state.files[unit.nfoFiles![0]!] = "<tvshow><title>Breaking Bad</title><imdbid>tt0903747</imdbid></tvshow>";
    state.meta[unit.key] = { type: "series", id: "tt0903747", source: "scan", locked: false, refreshedAt: "2020-01-01T00:00:00.000Z", backfilledAt: "2020-01-01T00:00:00.000Z" };
    state.busy = "playback";
    await scan.start();
    await waitFor(() => scan.snapshot().status === "paused");
    assert.equal(scan.snapshot().remaining.length, 1, "the match is due for a refresh");
    delete state.meta[unit.key];
    state.busy = undefined;
    await waitFor(() => scan.snapshot().status === "completed");
    assert.equal(state.meta[unit.key], undefined);
    assert.deepEqual(state.opened, []);
  }, { browsed: () => new Set([LIB]), metaTtlMs: 1_000 });
});

test("a refresh is still a refresh after a restart", async () => {
  const unit: TitleUnit = {
    key: `${LIB}/x7f3`, kind: "series", relative: "x7f3", sampleFiles: [`${LIB}/x7f3/S01E01.mkv`], nfoFiles: [`${LIB}/x7f3/tvshow.nfo`],
  };
  await using([unit], async ({ dataDir, scan, state }) => {
    state.meta[unit.key] = { type: "series", id: "tt0903747", source: "scan", locked: false, refreshedAt: "2020-01-01T00:00:00.000Z", backfilledAt: "2020-01-01T00:00:00.000Z" };
    state.busy = "playback";
    await scan.start();
    await waitFor(() => scan.snapshot().status === "paused");
    assert.equal(scan.snapshot().remaining.length, 1);
    await scan.flush();
    const saved = await readFile(path.join(dataDir, "library-scan.json"), "utf8");
    await using([unit], async (next) => {
      await writeFile(path.join(next.dataDir, "library-scan.json"), saved);
      next.state.titles.push({ id: "tt0903747", type: "series", name: "Breaking Bad" });
      next.state.files[unit.nfoFiles![0]!] = "<tvshow><title>Breaking Bad</title><imdbid>tt0903747</imdbid></tvshow>";
      await next.scan.load();
      await waitFor(() => next.scan.snapshot().status === "completed");
      assert.equal(next.state.meta[unit.key], undefined, "what somebody removed is not matched anew");
      assert.deepEqual(next.state.opened, []);
    });
  }, { browsed: () => new Set([LIB]), metaTtlMs: 1_000 });
});

test("a match removed while its refresh was asking is not made again after a restart", async () => {
  const unit: TitleUnit = { key: `${LIB}/Breaking Bad`, kind: "series", relative: "Breaking Bad", sampleFiles: [`${LIB}/Breaking Bad/S01E01.mkv`] };
  const show: MetaItem = { id: "tt0903747", type: "series", name: "Breaking Bad" };
  let answer = () => {};
  const asked = new Promise<void>((resolve) => { answer = resolve; });
  let asking = false;
  await using([unit], async ({ dataDir, scan, state }) => {
    state.enabled = false;
    state.meta[unit.key] = { type: "series", id: show.id, source: "scan", locked: false, refreshedAt: "2020-01-01T00:00:00.000Z", backfilledAt: "2020-01-01T00:00:00.000Z" };
    await scan.start();
    await waitFor(() => asking);
    delete state.meta[unit.key];
    // The save before shutdown catches the title half way through.
    await (scan as unknown as { save(): Promise<void> }).save();
    const saved = await readFile(path.join(dataDir, "library-scan.json"), "utf8");
    answer();
    await using([unit], async (next) => {
      await writeFile(path.join(next.dataDir, "library-scan.json"), saved);
      next.state.enabled = false;
      next.state.titles.push(show);
      await next.scan.load();
      await waitFor(() => next.scan.snapshot().status === "completed");
      assert.equal(next.state.meta[unit.key], undefined, "what somebody removed is not matched anew");
    });
  }, { browsed: () => new Set([LIB]), metaTtlMs: 1_000, metadata: async () => { asking = true; await asked; return show; } });
});

test("a proposal dismissed while its NFO file was being checked stays dismissed", async () => {
  for (const found of [true, false]) {
    let answer = () => {};
    const asked = new Promise<void>((resolve) => { answer = resolve; });
    let asking = false;
    await using([OPAQUE], async ({ scan, state, run }) => {
      state.files[OPAQUE_NFO] = found ? NFO : NFO.replace("2010", "1995");
      state.suggestions[OPAQUE.key] = { ...scanMiss("movie"), id: "tt1375666", name: "Inception" };
      await scan.start();
      await waitFor(() => asking);
      const dismissed = await dismissedNow();
      state.suggestions[OPAQUE.key] = dismissed;
      answer();
      await waitFor(() => scan.snapshot().status === "completed");
      assert.equal(state.meta[OPAQUE.key], undefined);
      assert.deepEqual(state.suggestions[OPAQUE.key], dismissed);

      await run();
      assert.equal(state.meta[OPAQUE.key], undefined, "the file nobody had seen may only propose");
    }, { nfo: {
      enabled: () => true, metadata: async () => INCEPTION,
      read: async () => ({ status: "read", file: OPAQUE_NFO, facts: { ids: { imdb: "tt1375666" }, titles: ["Inception"], year: found ? 2010 : 1995 } }),
      resolve: async () => { asking = true; await asked; return { status: "found", item: INCEPTION, by: "imdb" }; },
    } });
  }
});

test("a dismissal made during a forced scan is not one the scan was asked to reconsider", async () => {
  const unit = film("Inception (2010)", "Inception (2010).mkv", "movie.nfo");
  for (const enabled of [false, true]) {
    let there = () => {};
    const looked = new Promise<void>((resolve) => { there = resolve; });
    let looking = false;
    await using([unit], async ({ scan, state }) => {
      state.enabled = enabled;
      state.files[unit.nfoFiles![0]!] = NFO;
      state.suggestions[unit.key] = { ...scanMiss("movie"), id: INCEPTION.id, name: "Inception", reopened: true };
      await scan.start({ force: true });
      await waitFor(() => looking);
      const dismissed = await dismissedNow();
      state.suggestions[unit.key] = dismissed;
      there();
      await waitFor(() => scan.snapshot().status === "completed");
      assert.equal(state.meta[unit.key], undefined);
      assert.deepEqual(state.suggestions[unit.key], dismissed);
    }, { pathExists: async () => { looking = true; await looked; return true; } });
  }
});

test("a correction dismissed while the recheck was asking stays dismissed", async () => {
  const unit = film("Inception (2010)", "Inception (2010).mkv");
  let answer = () => {};
  const asked = new Promise<void>((resolve) => { answer = resolve; });
  let asking = false;
  await using([unit], async ({ scan, state }) => {
    state.meta[unit.key] = { type: "movie", id: HEAT.id, source: "scan", locked: false, name: "Heat" };
    state.suggestions[unit.key] = { ...scanMiss("movie"), id: INCEPTION.id, name: "Inception", reason: "correction", replacesId: HEAT.id };
    await scan.start({ libraryId: LIB, recheckScanBindings: true });
    await waitFor(() => asking);
    const dismissed = await dismissedNow();
    state.suggestions[unit.key] = dismissed;
    answer();
    await waitFor(() => scan.snapshot().status === "completed");
    assert.deepEqual(state.suggestions[unit.key], dismissed);
  }, { candidates: {
    searchLibraryCandidates: async () => { asking = true; await asked; return [{ item: INCEPTION, provider: "cinemeta" }]; },
    resolveSelected: async (candidate) => candidate.item, galleryOf: async () => [],
  } });
});

test("the film left alone in a folder keeps its dismissal, and only gets proposals from files there", async () => {
  const inFolder = (file: string): TitleUnit => ({ key: `${LIB}/Mix/${file}`, kind: "movie", relative: `Mix/${file}`, sampleFiles: [`${LIB}/Mix/${file}`] });
  const loose = { ...inFolder("video.mkv"), nfoFiles: [`${LIB}/Mix/video.nfo`] };
  // Dismissed while the folder held two films, then the other one was deleted.
  await using([{ ...film("Mix", "video.mkv", "video.nfo") }], async ({ state, run }) => {
    state.files[`${LIB}/Mix/video.nfo`] = NFO;
    state.suggestions[loose.key] = { ...scanMiss("movie", undefined, true), nfo: nfoSignature(loose) };
    await run();
    assert.equal(state.meta[`${LIB}/Mix`], undefined);
    assert.equal(state.suggestions[`${LIB}/Mix`]?.id || "", "", "nor is it proposed again");
    assert.deepEqual(state.opened, []);
    await run({ force: true });
    assert.equal(state.meta[`${LIB}/Mix`], undefined, "asked again, the file still only proposes");
    assert.equal(state.suggestions[`${LIB}/Mix`]?.id, INCEPTION.id);
  });
  // The same when the folder was searched meanwhile without its files.
  for (const [name, dismissed] of [["video.nfo", true], ["movie.nfo", false]] as const) {
    await using([film("Mix", "video.mkv", name)], async ({ state, run }) => {
      state.files[`${LIB}/Mix/${name}`] = NFO;
      state.suggestions[loose.key] = dismissed ? { ...scanMiss("movie", undefined, true), nfo: nfoSignature(loose) } : scanMiss("movie");
      state.enabled = false;
      await run();
      if (dismissed) {
        assert.equal(state.suggestions[`${LIB}/Mix`], undefined, "the dismissal still belongs to the video");
        assert.equal(state.suggestions[loose.key]?.dismissed, true);
      } else {
        assert.ok(state.suggestions[`${LIB}/Mix`], "the folder has a row of its own now");
      }
      state.enabled = true;
      await run();
      assert.equal(state.meta[`${LIB}/Mix`], undefined, name);
      if (dismissed) assert.equal(state.suggestions[`${LIB}/Mix`], undefined);
      else assert.equal(state.suggestions[`${LIB}/Mix`]?.id, INCEPTION.id);
    });
  }
  // Never proposed: the movie.nfo in the folder was about the film that is gone.
  await using([inFolder("video.mkv"), inFolder("Inception (2010).mkv")], async ({ state, run }) => {
    await run();
    assert.equal(state.meta[`${LIB}/Mix/Inception (2010).mkv`]?.id, INCEPTION.id);
    delete state.meta[`${LIB}/Mix/Inception (2010).mkv`];
    state.units = [film("Mix", "video.mkv", "movie.nfo")];
    state.files[`${LIB}/Mix/movie.nfo`] = NFO;
    for (let round = 0; round < 2; round += 1) {
      await run({ force: round === 1 });
      assert.equal(state.meta[`${LIB}/Mix`], undefined);
      assert.equal(state.suggestions[`${LIB}/Mix`]?.id, INCEPTION.id);
    }
  });
});

test("a dismissed file proposal does not return because the name was searched meanwhile", async () => {
  const unit = film("Heat", "Heat.mkv", "movie.nfo");
  await using([unit], async ({ state, run }) => {
    state.titles = [{ ...HEAT, id: "tt0000001", releaseInfo: "1972" }, { ...HEAT, id: "tt0000002", releaseInfo: "1986" }];
    state.suggestions[unit.key] = { ...scanMiss("movie", undefined, true), nfo: nfoSignature(unit) };
    state.enabled = false;
    await run({ force: true });
    const proposed = state.suggestions[unit.key]!;
    assert.ok(proposed.id, "the name alone still proposes");
    assert.equal(proposed.nfo, nfoSignature(unit));
    state.enabled = true;
    assert.equal((await run()).total, 0, "the file is the one somebody turned down");
    assert.deepEqual(state.opened, []);
  });
});

test("a dismissed correction stays away while its file is gone or not read", async () => {
  const unit = film("Inception (2010)", "Inception (2010).mkv", "movie.nfo");
  for (const without of ["file", "switch"]) {
    await using([unit], async ({ state, run }) => {
      state.meta[unit.key] = { type: "movie", id: "tt0113277", source: "scan", locked: false, name: "Heat" };
      const dismissed = { ...scanMiss("movie", undefined, true), nfo: nfoSignature(unit) };
      state.suggestions[unit.key] = dismissed;
      if (without === "file") state.units = [film("Inception (2010)", "Inception (2010).mkv")];
      else state.enabled = false;
      await run({ libraryId: LIB, recheckScanBindings: true });
      assert.deepEqual(state.suggestions[unit.key], dismissed, without);
    });
  }
});

test("a new file with nothing to say leaves the dismissal standing", async () => {
  await using([OPAQUE], async ({ state, run }) => {
    state.files[OPAQUE_NFO] = "not an NFO file";
    state.suggestions[OPAQUE.key] = scanMiss("movie", undefined, true);
    await run();
    assert.equal(state.suggestions[OPAQUE.key]?.dismissed, true);
    assert.deepEqual(state.searches, [], "the title search is not repeated");
    assert.equal((await run()).total, 0);
  });
});

test("turning the switch on changes no match; only a recheck proposes the file's title", async () => {
  await using([OPAQUE], async ({ state, run }) => {
    state.files[OPAQUE_NFO] = NFO;
    const bound: LibraryMetaRecord = { type: "movie", id: "tt0113277", source: "scan", locked: false, name: "Heat", year: "1995" };
    state.meta[OPAQUE.key] = { ...bound };
    await run();
    assert.deepEqual(state.opened, []);
    await run({ libraryId: LIB, recheckScanBindings: true });
    assert.deepEqual(state.meta[OPAQUE.key], bound);
    assert.equal(state.suggestions[OPAQUE.key]?.id, "tt1375666");
    assert.equal(state.suggestions[OPAQUE.key]?.reason, "correction");
    assert.equal(state.suggestions[OPAQUE.key]?.replacesId, "tt0113277");
  });
});

test("a recheck finds nothing to say about a match its file confirms, or a file that fails a check", async () => {
  const confirmed = film("x7f3", "x7f3.mkv", "movie.nfo");
  const doubtful = film("Heat (1995)", "a.mkv", "movie.nfo");
  await using([confirmed, doubtful], async ({ state, run }) => {
    state.files[confirmed.nfoFiles![0]!] = NFO;
    state.files[doubtful.nfoFiles![0]!] = NFO;
    state.meta[confirmed.key] = { type: "movie", id: "tt1375666", source: "scan", locked: false };
    state.meta[doubtful.key] = { type: "movie", id: "tt0113277", source: "scan", locked: false };
    await run({ libraryId: LIB, recheckScanBindings: true });
    assert.deepEqual(state.suggestions, {});
  });
});

for (const nfo of [true, false]) {
  test(`a match removed while a recheck was paused stays removed (${nfo ? "with" : "without"} an NFO file)`, async () => {
    const unit = nfo ? OPAQUE : film("Heat (1995)", "a.mkv");
    await using([unit], async ({ scan, state }) => {
      state.files[OPAQUE_NFO] = NFO;
      state.meta[unit.key] = { type: "movie", id: "tt0113277", source: "scan", locked: false };
      state.busy = "playback";
      await scan.start({ libraryId: LIB, recheckScanBindings: true });
      await waitFor(() => scan.snapshot().status === "paused");
      delete state.meta[unit.key];
      state.suggestions[unit.key] = scanMiss("movie", undefined, true);
      state.busy = undefined;
      await waitFor(() => scan.snapshot().status === "completed");
      assert.deepEqual(state.meta, {});
      assert.equal(state.suggestions[unit.key]?.dismissed, true);
    });
  });

  test(`a match removed before an interrupted recheck resumes stays removed (${nfo ? "with" : "without"} an NFO file)`, async () => {
    const unit = nfo ? OPAQUE : film("Heat (1995)", "a.mkv");
    await using([unit], async ({ dataDir, scan, state }) => {
      state.files[OPAQUE_NFO] = NFO;
      await writeFile(path.join(dataDir, "library-scan.json"), JSON.stringify({
        status: "running", recheck: true, libraryId: LIB, total: 1, done: 0, matched: 0, skipped: 0, failed: 0,
        remaining: [unit.key], current: unit.key,
      }));
      await scan.load();
      await waitFor(() => scan.snapshot().status === "completed");
      assert.deepEqual([state.meta, state.suggestions], [{}, {}]);
    });
  });
}

test("a match replaced by hand while its recheck was asking gets no correction", async () => {
  await using([OPAQUE], async ({ scan, state }) => {
    state.files[OPAQUE_NFO] = NFO;
    state.meta[OPAQUE.key] = { type: "movie", id: "tt0113277", source: "scan", locked: false };
    const answer = state.titles;
    let asked = false;
    Object.defineProperty(state, "titles", { get: () => {
      if (!asked) { asked = true; state.meta[OPAQUE.key] = { type: "movie", id: "tt0113277", source: "user", locked: true }; }
      return answer;
    } });
    await scan.start({ libraryId: LIB, recheckScanBindings: true });
    await waitFor(() => scan.snapshot().status === "completed");
    assert.equal(asked, true);
    assert.deepEqual(state.suggestions, {});
  });
});

test("what an NFO file says is neither logged nor saved with the scan", async () => {
  await using([OPAQUE], async ({ dataDir, scan, state, run }) => {
    await initLogger(dataDir);
    setLevel("DEBUG");
    try {
      state.files[OPAQUE_NFO] = "<movie><title>Private words</title><originaltitle>Secret words</originaltitle><imdbid>tt1375666</imdbid></movie>";
      await run();
      assert.ok(state.searches.includes("Private words"), "the title was asked about");
      assert.equal(scan.snapshot().diagnostics!.some((entry) => entry.nfo?.outcome === "disagrees" && entry.nfo.file === "x7f3.nfo" && entry.nfo.id === "imdb"), true);
      log("INFO", "end of the test");
      let written = "";
      const until = Date.now() + 2_000;
      while (!written.includes("end of the test") && Date.now() < until) written = await readFile(path.join(dataDir, "app.log"), "utf8").catch(() => "");
      assert.match(written, /Library match decision/);
      const saved = await readFile(path.join(dataDir, "library-scan.json"), "utf8");
      for (const text of [written, saved, JSON.stringify(scan.snapshot())]) {
        assert.doesNotMatch(text, /Private|Secret/);
      }
    } finally { setLevel("INFO"); }
  });
});

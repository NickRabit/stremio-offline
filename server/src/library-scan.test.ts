import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { LibraryScan, PROGRESS_SAVE_MS, type LibraryScanOpts, type NfoSource, type ScanPauseReason } from "./library-scan.js";
import type { CandidateSearchOptions, LibraryCandidate, LibraryCandidateSource } from "./library-candidates.js";
import { dropKeyed, MATCH_RULE_VERSION, rememberUnmatch, scanMiss, staleScanRecordKeys, titleUnits, unmatchAt, type LibraryEpisodeRecord, type LibraryMetaRecord, type LibrarySuggestion, type TitleUnit } from "./library-match.js";
import type { FoundFile } from "./library.js";
import type { MetaItem } from "./types.js";

const movie = (key: string): TitleUnit => ({ key, kind: "movie", relative: key, sampleFiles: [`${key}/a.mkv`] });
const series = (key: string): TitleUnit => ({ key, kind: "series", relative: key, sampleFiles: [`${key}/a.mkv`] });
const TTL = 14 * 24 * 60 * 60_000;

test("scan progress checkpoints use the bounded interval", () => {
  assert.equal(PROGRESS_SAVE_MS, 30_000);
});
const stale = () => new Date(Date.now() - TTL - 60_000).toISOString();
const hit = (name: string, id = "tt1"): MetaItem =>
  ({ id, type: "movie", name, releaseInfo: "2020", poster: "http://x/p.jpg", background: "http://x/b.jpg", description: "Plot" });

const waitFor = async (pred: () => boolean | Promise<boolean>, ms = 2_000) => {
  const start = Date.now();
  while (!(await pred())) {
    if (Date.now() - start > ms) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

/** The trusted search the scan is handed: only these candidates can ever be bound. */
type Search = (
  query: string,
  kind: "movie" | "series",
  year: number | undefined,
  extra?: string[],
  outcome?: { failed: boolean; refused?: boolean },
  options?: CandidateSearchOptions,
) => Promise<MetaItem[]>;

const harness = async (overrides: Partial<LibraryScanOpts> & {
  search?: Search;
  resolve?: LibraryCandidateSource["resolveSelected"];
  gallery?: (candidate: LibraryCandidate) => Promise<Array<{ url: string; kind: "poster" | "background" | "logo" }>>;
} = {}) => {
  const dataDir = await mkdtemp(path.join(tmpdir(), "stremio-scan-"));
  const store: {
    meta: Record<string, LibraryMetaRecord>;
    suggestions: Record<string, LibrarySuggestion>;
    episodes: Record<string, LibraryEpisodeRecord>;
  } = { meta: {}, suggestions: {}, episodes: {} };
  const posters: string[] = [];
  const savedPosters: Array<{ key: string; url?: string; backdrop?: string }> = [];
  const posterBackdrops: string[] = [];
  const backdrops: string[] = [];
  const deleted: string[] = [];
  const searches: string[] = [];
  const extraSearches: string[][] = [];
  const metas: string[] = [];
  const frames: string[] = [];
  const galleries: Array<{ key: string; pictures: Array<{ url: string; kind: string }> }> = [];
  const unanswered: string[] = [];
  const updates = { count: 0 };
  let busy: ScanPauseReason | undefined;
  const search: Search = overrides.search ?? (async (query) => [hit(query)]);
  const candidates: LibraryCandidateSource = {
    searchLibraryCandidates: async (query, kind, year, _language, extra, options) => {
      searches.push(query);
      extraSearches.push(extra ?? []);
      return (await search(query, kind, year, extra, options?.outcome, options)).map((item) => ({ item, provider: "cinemeta" as const }));
    },
    resolveSelected: overrides.resolve ?? (async (candidate) => candidate.item),
    galleryOf: async (candidate) => (overrides.gallery ? overrides.gallery(candidate) : []),
  };
  const opts: LibraryScanOpts = {
    dataDir,
    units: async () => [movie("Foo")],
    candidates,
    metadata: async (_addons, type, id) => hit("Foo", id),
    addons: () => [],
    libraryMeta: () => store.meta,
    librarySuggestions: () => store.suggestions,
    updateMeta: async (mutator) => { mutator(store.meta, store.suggestions, store.episodes); },
    savePoster: (key, _url, backdrop) => { posters.push(key); if (backdrop) posterBackdrops.push(backdrop); },
    saveGallery: (key, pictures) => { galleries.push({ key, pictures: pictures.map((picture) => ({ url: picture.url, kind: picture.kind })) }); },
    fillWideArtwork: (key) => { backdrops.push(key); },
    deleteGeneratedArt: async (key) => { deleted.push(key); },
    busy: () => busy,
    pathExists: async () => true,
    automaticLibraryEnabled: () => true,
    gapMs: 0,
    wakeMs: 20,
    ...overrides,
  };
  // The wrapper sits outside the overrides so a test that brings its own metadata
  // implementation still shows up in `metas`.
  const scan = new LibraryScan({
    ...opts,
    metadata: async (addons, type, id, outcome) => {
      metas.push(id);
      return opts.metadata(addons, type, id, outcome);
    },
    onUnanswered: (libraryId) => {
      unanswered.push(libraryId);
      opts.onUnanswered?.(libraryId);
    },
    updateMeta: async (mutator) => {
      updates.count += 1;
      return opts.updateMeta(mutator);
    },
    savePoster: (key, url, backdrop) => {
      savedPosters.push({ key, ...(url ? { url } : {}), ...(backdrop ? { backdrop } : {}) });
      opts.savePoster(key, url, backdrop);
    },
  });
  return {
    dataDir, scan, store, updates, posters, savedPosters, posterBackdrops, backdrops, deleted, searches, extraSearches, metas, frames, galleries, unanswered,
    setBusy: (value: ScanPauseReason | undefined) => { busy = value; },
    close: async () => { await scan.stop(); await rm(dataDir, { recursive: true, force: true }); },
  };
};

test("a unique title auto-accepts, deletes hashed art and saves both catalog variants", async () => {
  const h = await harness();
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().matched, 1);
    assert.equal(h.store.meta.Foo?.id, "tt1");
    assert.equal(h.store.meta.Foo?.source, "scan");
    assert.equal(h.store.meta.Foo?.locked, false);
    assert.deepEqual(h.deleted, ["Foo"]);
    assert.deepEqual(h.posters, ["Foo"]);
    assert.deepEqual(h.posterBackdrops, ["http://x/b.jpg"], "the background of the match rides along");
    assert.deepEqual(h.frames, []);
  } finally { await h.close(); }
});

test("the run asks for the wide variant only for entries it will reconsider", async () => {
  const h = await harness({ units: async () => [movie("Foo"), movie("Bar")] });
  try {
    h.store.meta.Bar = { type: "movie", id: "tt9", source: "scan" };
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().matched, 1, "only the unbound title is matched again");
    assert.deepEqual([...h.backdrops].sort(), ["Foo"]);
  } finally { await h.close(); }
});

test("an unanswered forced run keeps the proposals it did not replace", async () => {
  const old = new Date(Date.now() - 60_000).toISOString();
  const h = await harness({
    units: async () => [movie("Foo"), movie("Bar")],
    search: async (_query, _kind, _year, _extra, outcome) => {
      if (outcome) outcome.failed = true;
      return [];
    },
  });
  try {
    h.store.suggestions.Foo = {
      type: "movie", id: "tt-old", name: "Old film", score: 91, scannedAt: old, rule: MATCH_RULE_VERSION,
    };
    h.store.suggestions.Bar = scanMiss("movie", old);
    await h.scan.start({ force: true });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.suggestions.Foo?.id, "tt-old");
    assert.equal(h.store.suggestions.Foo?.scannedAt, undefined);
    assert.equal(h.store.suggestions.Bar?.id, "");
    assert.equal(h.store.suggestions.Bar?.scannedAt, undefined);
  } finally { await h.close(); }
});

test("a run held back by playback asks for the wide variants once it may work", async () => {
  const h = await harness();
  try {
    h.setBusy("playback");
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "paused");
    assert.deepEqual(h.backdrops, [], "nothing is generated while a video plays");
    h.setBusy(undefined);
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.backdrops, ["Foo"]);
  } finally { await h.close(); }
});

test("excluding a parent folder skips child title units", async () => {
  const h = await harness({
    units: async () => [movie("Movies/Title")],
  });
  try {
    h.store.meta.Movies = { type: "movie", id: "", source: "user", skipLookup: true };
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().total, 0);
    assert.equal(h.searches.length, 0);
  } finally { await h.close(); }
});

test("catalog lookup skipped on a title is not searched", async () => {
  const h = await harness({ gapMs: 200 });
  try {
    h.store.meta.Foo = { type: "movie", id: "", source: "user", skipLookup: true };
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().total, 0);
    assert.equal(h.scan.snapshot().matched, 0);
    assert.equal(h.searches.length, 0);
  } finally { await h.close(); }
});

test("a nameless search hit does not fail the unit", async () => {
  const h = await harness({
    search: async () => [{ id: "x", type: "movie" } as MetaItem, hit("Foo")],
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().failed, 0);
    assert.equal(h.scan.snapshot().matched, 1);
  } finally { await h.close(); }
});

test("bound and locked units never enter the queue", async () => {
  const h = await harness({ gapMs: 200 });
  try {
    h.store.meta.Foo = { type: "movie", id: "tt1", source: "download", locked: true };
    const started = Date.now();
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().total, 0);
    assert.equal(h.scan.snapshot().matched, 0);
    assert.equal(h.searches.length, 0);
    assert.ok(Date.now() - started < 200);
  } finally { await h.close(); }
});

test("a user lock taken during search is not overwritten", async () => {
  const h = await harness({
    search: async () => {
      h.store.meta.Foo = { type: "movie", id: "tt-user", source: "user", locked: true };
      return [hit("Foo")];
    },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta.Foo?.id, "tt-user");
    assert.equal(h.scan.snapshot().matched, 0);
    assert.equal(h.posters.length, 0);
  } finally { await h.close(); }
});

test("load retries the in-flight key still listed in remaining", async () => {
  const h = await harness({
    units: async () => [movie("Foo"), movie("Bar")],
    search: async (query) => [hit(query, query === "Foo" ? "tt-foo" : "tt-bar")],
  });
  try {
    await writeFile(path.join(h.dataDir, "library-scan.json"), JSON.stringify({
      status: "running", total: 2, done: 0, matched: 0, skipped: 0, failed: 0,
      remaining: ["Foo", "Bar"], current: "Foo",
    }));
    await h.scan.load();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().matched, 2);
    assert.equal(h.store.meta.Foo?.id, "tt-foo");
    assert.equal(h.store.meta.Bar?.id, "tt-bar");
  } finally { await h.close(); }
});

test("a scan state the upgrade left behind starts idle instead of skipping everything", async () => {
  const h = await harness({ units: async () => [movie("lib_aaaaaaaa/Foo"), movie("lib_aaaaaaaa/Bar")] });
  try {
    await writeFile(path.join(h.dataDir, "library-scan.json"), JSON.stringify({
      status: "running", total: 2, done: 1, matched: 0, skipped: 1, failed: 0,
      remaining: ["Foo"], current: "Foo",
    }));
    await h.scan.load();
    assert.equal(h.scan.snapshot().status, "idle", "the run is dropped rather than resumed against keys nobody has");
    assert.deepEqual(h.scan.snapshot().remaining, []);
    assert.deepEqual(h.searches, [], "and it asks the catalogues nothing on its own");
  } finally { await h.close(); }
});

test("start while running or paused returns the current snapshot", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const h = await harness({
    search: async (query) => {
      await gate;
      return [hit(query)];
    },
  });
  try {
    const first = await h.scan.start();
    const second = await h.scan.start();
    assert.equal(first.status, "running");
    assert.equal(second.status, "running");
    assert.deepEqual(second.remaining, first.remaining);
    release();
    await waitFor(() => h.scan.snapshot().status === "completed");
  } finally { await h.close(); }
});

test("the scan pauses while busy and resumes when clear", async () => {
  const h = await harness();
  try {
    h.setBusy("playback");
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "paused");
    assert.equal(h.scan.snapshot().pauseReason, "playback");
    h.setBusy(undefined);
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().matched, 1);
  } finally { await h.close(); }
});

test("a run held back by a library operation lists the titles again once it may work", async () => {
  // A move renames the title while the run waits: the queue it listed before the pause names a
  // folder that is gone, and only a fresh listing finds the title where the move put it.
  let units = [movie("lib_aaaaaaaa/Before")];
  const h = await harness({
    units: async () => units,
    pathExists: async (key) => units.some((unit) => unit.key === key),
  });
  try {
    h.setBusy("operation");
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "paused");
    units = [movie("lib_aaaaaaaa/After")];
    h.setBusy(undefined);
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta["lib_aaaaaaaa/After"]?.id, "tt1", "the title is matched where the move put it");
    assert.equal(h.store.meta["lib_aaaaaaaa/Before"], undefined);
    assert.equal(h.scan.snapshot().matched, 1);
    assert.equal(h.scan.snapshot().total, 1, "the moved title replaces the one that left, it does not add to it");
    assert.deepEqual(h.backdrops, ["lib_aaaaaaaa/After"], "the wide variant is asked for the title where it is now");
  } finally { await h.close(); }
});

test("a run that pauses after a pass keeps the titles it already did and adds only new ones", async () => {
  let units = [movie("lib_aaaaaaaa/Alpha"), movie("lib_aaaaaaaa/Beta")];
  let h!: Awaited<ReturnType<typeof harness>>;
  let held = false;
  h = await harness({
    units: async () => units,
    pathExists: async (key) => units.some((unit) => unit.key === key),
    search: async (query) => [hit(query, `tt-${query}`)],
    // An operation takes its hold while the first title's metadata is fetched.
    metadata: async (_addons, type, id) => {
      if (!held) { held = true; h.setBusy("operation"); }
      return { ...hit(id.slice(3), id), type };
    },
  });
  try {
    await h.scan.start({ force: true });
    await waitFor(() => h.scan.snapshot().status === "paused");
    units = [...units, movie("lib_aaaaaaaa/Gamma")];
    h.setBusy(undefined);
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual([...h.searches].sort(), ["Alpha", "Beta", "Gamma"], "a title the run did is not asked again");
    assert.ok(h.store.meta["lib_aaaaaaaa/Gamma"], "a title that appeared during the pause is part of the run");
    assert.equal(h.scan.snapshot().total, 3);
    assert.equal(h.scan.snapshot().matched, 3);
  } finally { await h.close(); }
});

test("artwork of a match found while a library operation started is saved once the operation ends", async () => {
  let h!: Awaited<ReturnType<typeof harness>>;
  h = await harness({
    // The operation takes its hold while the catalogue answers.
    metadata: async (_addons, _type, id) => { h.setBusy("operation"); return hit("Foo", id); },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "paused");
    assert.deepEqual(h.posters, [], "nothing is written while the operation works");
    assert.equal(h.store.meta.Foo?.id, "tt1");
    h.setBusy(undefined);
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.deleted, ["Foo"]);
    assert.deepEqual(h.posters, ["Foo"], "the poster of the match is saved after the pause");
    assert.equal(h.scan.snapshot().matched, 1);
    const accepted = h.scan.snapshot().diagnostics?.filter((entry) => entry.decision === "accepted") ?? [];
    assert.equal(accepted.length, 1, "the match is recorded once");
  } finally { await h.close(); }
});

test("a second run of an already-matched library has nothing to do", async () => {
  const h = await harness();
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    const searches = h.searches.length;
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed" && h.scan.snapshot().total === 0);
    assert.equal(h.scan.snapshot().matched, 0);
    assert.equal(h.searches.length, searches);
  } finally { await h.close(); }
});

test("a unit searched in vain is remembered and skipped, until a forced rescan", async () => {
  const h = await harness({ search: async (query) => { searches.push(query); return []; } });
  const searches: string[] = [];
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(searches.length, 1);
    assert.ok(h.store.suggestions.Foo?.scannedAt);
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed" && h.scan.snapshot().total === 0);
    assert.equal(searches.length, 1);
    await h.scan.start({ force: true });
    await waitFor(() => h.scan.snapshot().status === "completed" && h.scan.snapshot().done === 1);
    assert.equal(searches.length, 2);
  } finally { await h.close(); }
});

test("a browsed series past the TTL is re-read, and keeps the binding it had", async () => {
  const h = await harness({
    units: async () => [series("lib_aaaaaaaa/Show")],
    browsed: () => new Set(["lib_aaaaaaaa"]),
    metaTtlMs: TTL,
    metadata: async (_addons, _type, id) => ({ id, type: "series", name: "Show, refreshed", releaseInfo: "1995" }),
  });
  const before = stale();
  try {
    h.store.meta["lib_aaaaaaaa/Show"] = { type: "series", id: "tt1", source: "user", locked: true, name: "Show", matchedAt: before, refreshedAt: before };
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    const record = h.store.meta["lib_aaaaaaaa/Show"]!;
    assert.deepEqual(h.metas, ["tt1"], "one metadata call, no search");
    assert.deepEqual(h.searches, []);
    assert.equal(record.name, "Show, refreshed");
    assert.equal(record.source, "user", "a refresh does not take the binding over");
    assert.equal(record.locked, true);
    assert.equal(record.matchedAt, before, "the match date stays the date it was matched");
    assert.notEqual(record.refreshedAt, before);
    assert.equal(h.scan.snapshot().matched, 0, "a refresh is not a new match");
    assert.deepEqual(h.deleted, [], "the poster the binding already has is left alone");
  } finally { await h.close(); }
});

test("a movie, a library nobody looked at and a switched-off TTL are left alone", async () => {
  const setup = async (overrides: Partial<LibraryScanOpts>, type: "movie" | "series") => {
    const h = await harness({ units: async () => [type === "movie" ? movie("lib_aaaaaaaa/Film") : series("lib_aaaaaaaa/Show")], ...overrides });
    const key = h.store.meta[type === "movie" ? "lib_aaaaaaaa/Film" : "lib_aaaaaaaa/Show"] = {
      type, id: "tt1", source: "scan", locked: false, name: "Title", year: "1995", description: "Plot", refreshedAt: stale(),
    } as never;
    return { h, key };
  };
  const browsed = () => new Set(["lib_aaaaaaaa"]);

  const movieCase = await setup({ browsed, metaTtlMs: TTL }, "movie");
  try {
    await movieCase.h.scan.start();
    await waitFor(() => movieCase.h.scan.snapshot().status === "completed");
    assert.deepEqual(movieCase.h.metas, [], "a movie binding carries all it will ever carry");
  } finally { await movieCase.h.close(); }

  const unbrowsed = await setup({ metaTtlMs: TTL, browsed: () => new Set() }, "series");
  try {
    await unbrowsed.h.scan.start();
    await waitFor(() => unbrowsed.h.scan.snapshot().status === "completed");
    assert.deepEqual(unbrowsed.h.metas, [], "a library nobody opened does not pay for the pass");
  } finally { await unbrowsed.h.close(); }

  const off = await setup({ browsed, metaTtlMs: 0 }, "series");
  try {
    await off.h.scan.start();
    await waitFor(() => off.h.scan.snapshot().status === "completed");
    assert.deepEqual(off.h.metas, [], "a zero TTL switches the pass off");
  } finally { await off.h.close(); }
});

test("IMDb in the path is an exact metadata lookup without search", async () => {
  const lookups: string[] = [];
  const h = await harness({
    units: async () => [movie("Show {imdb-tt123}")],
    pathExists: async () => true,
    metadata: async (_addons, type, id) => {
      lookups.push(`${type}:${id}`);
      return { id, type: "series", name: "Show", releaseInfo: "1995" };
    },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.searches.length, 0);
    assert.ok(lookups.some((item) => item.endsWith(":tt123")));
    assert.equal(h.scan.snapshot().matched, 1);
  } finally { await h.close(); }
});

test("an id in a name cannot bind a different id or kind", async () => {
  const wrongId = await harness({
    units: async () => [movie("Heat {imdb-tt0113277}")],
    metadata: async (_addons, _type, id) => ({ id: "tt9999999", type: "movie", name: "Heat" }),
  });
  try {
    await wrongId.scan.start();
    await waitFor(() => wrongId.scan.snapshot().status === "completed");
    assert.equal(wrongId.store.meta["Heat {imdb-tt0113277}"], undefined);
    assert.deepEqual(wrongId.searches, [], "a rejected id does not become a title search");
  } finally { await wrongId.close(); }

  const wrongKind = await harness({
    units: async () => [movie("Heat {imdb-tt0113277}")],
    metadata: async (_addons, type, id) => ({
      id, type: type === "movie" ? "series" : "movie", name: "Heat",
    }),
  });
  try {
    await wrongKind.scan.start();
    await waitFor(() => wrongKind.scan.snapshot().status === "completed");
    assert.equal(wrongKind.store.meta["Heat {imdb-tt0113277}"], undefined);
  } finally { await wrongKind.close(); }
});

test("a prefixed id in a name rejects another id under the same scheme", async () => {
  const prefix = {
    key: "tmdb", manifestUrl: "https://tmdb/manifest.json", role: "catalog" as const, enabled: true, globalSearch: false,
    addedAt: "2024-01-01T00:00:00.000Z",
    manifest: { id: "tmdb", name: "TMDB", version: "1", resources: ["catalog"], catalogs: [], idPrefixes: ["tmdb:"] },
    downloadSettings: { movie: { subfolder: "", layout: "structured" as const }, series: { subfolder: "", layout: "structured" as const } },
  };
  const h = await harness({
    units: async () => [movie("Heat {tmdb-42}")],
    addons: () => [prefix],
    metadata: async () => ({ id: "tmdb:43", type: "movie", name: "Heat" }),
    search: async () => [],
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta["Heat {tmdb-42}"], undefined);
    assert.deepEqual(h.searches, ["Heat"], "the rejected prefixed lookup falls back to the title");
  } finally { await h.close(); }
});

test("a written provider id uses the NFO resolver when no addon can answer it", async () => {
  const addon = {
    key: "tmdb", manifestUrl: "https://tmdb/manifest.json", role: "catalog" as const, enabled: true, globalSearch: false,
    addedAt: "2024-01-01T00:00:00.000Z",
    manifest: { id: "tmdb", name: "TMDB", version: "1", resources: ["catalog"], catalogs: [], idPrefixes: ["tmdb:"] },
    downloadSettings: { movie: { subfolder: "", layout: "structured" as const }, series: { subfolder: "", layout: "structured" as const } },
  };
  for (const withAddon of [false, true]) {
    for (const answer of ["found", "failed", "absent"] as const) {
      let resolved = 0;
      const nfo: NfoSource = {
        enabled: () => false,
        read: async () => { throw new Error("No NFO file exists for this title"); },
        resolve: async (_kind, ids) => {
          resolved += 1;
          assert.deepEqual(ids, { tmdb: "42" });
          if (answer === "failed") return { status: "failed", by: "tmdb" };
          if (answer === "absent") return { status: "absent" };
          return {
            status: "found", by: "tmdb",
            item: { id: "tt-fallback", tmdbId: "tmdb:42", type: "movie", name: "Heat", releaseInfo: "1995" },
          };
        },
        metadata: async () => null,
      };
      const h = await harness({
        units: async () => [movie("Heat {tmdb-42}")],
        addons: () => withAddon ? [addon] : [],
        nfo,
        metadata: async (_addons, _type, id) => {
          if (id === "tmdb:42") {
            assert.equal(withAddon, true);
            return null;
          }
          return { id, type: "movie", name: "Heat", releaseInfo: "1995" };
        },
        search: async () => [{ id: "tt-by-title", type: "movie", name: "Heat", releaseInfo: "1995" }],
      });
      try {
        await h.scan.start();
        await waitFor(() => h.scan.snapshot().status === "completed");
        assert.equal(resolved, 1, `${withAddon}:${answer}`);
        if (answer === "found") {
          assert.equal(h.store.meta["Heat {tmdb-42}"]?.id, "tt-fallback");
          assert.equal(h.store.meta["Heat {tmdb-42}"]?.tmdbId, "tmdb:42");
          assert.deepEqual(h.searches, []);
        } else if (answer === "failed") {
          assert.equal(h.store.meta["Heat {tmdb-42}"], undefined);
          assert.equal(h.store.suggestions["Heat {tmdb-42}"], undefined);
          assert.deepEqual(h.unanswered, [""]);
        } else {
          assert.deepEqual(h.searches, ["Heat"]);
          assert.equal(h.store.meta["Heat {tmdb-42}"]?.id, "tt-by-title");
        }
      } finally { await h.close(); }
    }
  }
});

test("a written TVDB id uses the resolver, while a usable addon answer stays direct", async () => {
  let resolved = 0;
  const nfo: NfoSource = {
    enabled: () => false,
    read: async () => { throw new Error("No NFO file exists for this title"); },
    resolve: async (_kind, ids) => {
      resolved += 1;
      assert.deepEqual(ids, { tvdb: "77" });
      return {
        status: "found", by: "tvdb",
        item: { id: "tt-tvdb", tmdbId: "tmdb:9", type: "series", name: "The Office", releaseInfo: "2005" },
      };
    },
    metadata: async () => null,
  };
  const tvdb = await harness({
    units: async () => [series("The Office [tvdbid-77]")],
    nfo,
  });
  try {
    await tvdb.scan.start();
    await waitFor(() => tvdb.scan.snapshot().status === "completed");
    assert.equal(resolved, 1);
    assert.equal(tvdb.store.meta["The Office [tvdbid-77]"]?.id, "tt-tvdb");
    assert.equal(tvdb.store.meta["The Office [tvdbid-77]"]?.tmdbId, "tmdb:9");
  } finally { await tvdb.close(); }

  const addon = {
    key: "tmdb", manifestUrl: "https://tmdb/manifest.json", role: "catalog" as const, enabled: true, globalSearch: false,
    addedAt: "2024-01-01T00:00:00.000Z",
    manifest: { id: "tmdb", name: "TMDB", version: "1", resources: ["catalog"], catalogs: [], idPrefixes: ["tmdb:"] },
    downloadSettings: { movie: { subfolder: "", layout: "structured" as const }, series: { subfolder: "", layout: "structured" as const } },
  };
  const direct = await harness({
    units: async () => [movie("Heat {tmdb-42}")],
    addons: () => [addon],
    metadata: async (_addons, _type, id) => ({ id: "tt-addon", type: "movie", name: "Heat", tmdbId: id }),
    nfo: { ...nfo, resolve: async () => { throw new Error("usable addon answer must not be resolved again"); } },
  });
  try {
    await direct.scan.start();
    await waitFor(() => direct.scan.snapshot().status === "completed");
    assert.equal(direct.store.meta["Heat {tmdb-42}"]?.id, "tt-addon");
    assert.equal(direct.store.meta["Heat {tmdb-42}"]?.tmdbId, "tmdb:42");
  } finally { await direct.close(); }
});

test("an id written in a film's own video resolves without an NFO file", async () => {
  const addon = {
    key: "tmdb", manifestUrl: "https://tmdb/manifest.json", role: "catalog" as const, enabled: true, globalSearch: false,
    addedAt: "2024-01-01T00:00:00.000Z",
    manifest: { id: "tmdb", name: "TMDB", version: "1", resources: ["catalog"], catalogs: [], idPrefixes: ["tmdb:"] },
    downloadSettings: { movie: { subfolder: "", layout: "structured" as const }, series: { subfolder: "", layout: "structured" as const } },
  };
  const h = await harness({
    units: async () => [{
      key: "Heat", kind: "movie", relative: "Heat", sampleFiles: ["Heat/Heat {tmdb-42}.mkv"],
    }],
    addons: () => [addon],
    search: async () => [],
    metadata: async (_addons, _type, id) => id === "tmdb:42"
      ? { id: "tt-video", type: "movie", name: "Heat", tmdbId: id }
      : null,
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.metas, ["tmdb:42"]);
    assert.deepEqual(h.searches, []);
    assert.equal(h.store.meta.Heat?.id, "tt-video");
  } finally { await h.close(); }
});

test("conflicting ids on a film's videos use no id at all", async () => {
  const addon = {
    key: "tmdb", manifestUrl: "https://tmdb/manifest.json", role: "catalog" as const, enabled: true, globalSearch: false,
    addedAt: "2024-01-01T00:00:00.000Z",
    manifest: { id: "tmdb", name: "TMDB", version: "1", resources: ["catalog"], catalogs: [], idPrefixes: ["tmdb:"] },
    downloadSettings: { movie: { subfolder: "", layout: "structured" as const }, series: { subfolder: "", layout: "structured" as const } },
  };
  const h = await harness({
    units: async () => [{
      key: "Heat", kind: "movie", relative: "Heat",
      sampleFiles: ["Heat/Heat {tmdb-42}.mkv", "Heat/Heat {tmdb-43}.mkv"],
    }],
    addons: () => [addon],
    search: async (query) => [hit(query, "tt-title")],
    metadata: async (_addons, _type, id) => ({ id, type: "movie", name: "Heat" }),
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, ["Heat"]);
    assert.equal(h.metas.includes("tmdb:42"), false);
    assert.equal(h.metas.includes("tmdb:43"), false);
    assert.equal(h.store.meta.Heat?.id, "tt-title");
  } finally { await h.close(); }
});

test("a recheck uses the id written in a film's own video", async () => {
  const addon = {
    key: "tmdb", manifestUrl: "https://tmdb/manifest.json", role: "catalog" as const, enabled: true, globalSearch: false,
    addedAt: "2024-01-01T00:00:00.000Z",
    manifest: { id: "tmdb", name: "TMDB", version: "1", resources: ["catalog"], catalogs: [], idPrefixes: ["tmdb:"] },
    downloadSettings: { movie: { subfolder: "", layout: "structured" as const }, series: { subfolder: "", layout: "structured" as const } },
  };
  const h = await harness({
    units: async () => [{
      key: "lib_aaaaaaaa/Heat", kind: "movie", relative: "Heat",
      sampleFiles: ["lib_aaaaaaaa/Heat/Heat {tmdb-42}.mkv"],
    }],
    addons: () => [addon],
    search: async () => [],
    metadata: async (_addons, _type, id) => id === "tmdb:42"
      ? { id: "tt-new", type: "movie", name: "Heat", year: "1995" }
      : null,
  });
  try {
    h.store.meta["lib_aaaaaaaa/Heat"] = {
      type: "movie", id: "tt-old", source: "scan", locked: false, name: "Heat", year: "1995",
    };
    await h.scan.start({ libraryId: "lib_aaaaaaaa", recheckScanBindings: true });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, []);
    assert.equal(h.store.suggestions["lib_aaaaaaaa/Heat"]?.id, "tt-new");
    assert.equal(h.store.suggestions["lib_aaaaaaaa/Heat"]?.reason, "correction");
  } finally { await h.close(); }
});

test("missing paths skip and persist without an addon call", async () => {
  const h = await harness({ pathExists: async () => false });
  try {
    await h.scan.start();
    // The scan turns the status in memory before the save lands, so waiting on the
    // snapshot alone would read the file too early.
    const saved = async () => JSON.parse(await readFile(path.join(h.dataDir, "library-scan.json"), "utf8")) as { status: string; skipped: number };
    await waitFor(async () => h.scan.snapshot().status === "completed" && (await saved()).status === "completed");
    assert.equal(h.scan.snapshot().skipped, 1);
    assert.equal(h.searches.length, 0);
    assert.equal((await saved()).skipped, 1);
  } finally { await h.close(); }
});

test("a scan for one item leaves the rest of the library alone", async () => {
  const searches: string[] = [];
  const h = await harness({
    units: async () => [movie("Foo"), movie("Bar")],
    search: async (query) => { searches.push(query); return []; },
  });
  try {
    await h.scan.start({ path: "Bar" });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().total, 1);
    assert.deepEqual(searches, ["Bar"]);
    // Asking for one item overrides the memory of an earlier fruitless search.
    await h.scan.start({ path: "Bar" });
    await waitFor(() => h.scan.snapshot().status === "completed" && h.scan.snapshot().done === 1);
    assert.deepEqual(searches, ["Bar", "Bar"]);
  } finally { await h.close(); }
});

test("a scan for one file covers the title unit that holds it", async () => {
  const searches: string[] = [];
  const h = await harness({
    search: async (query) => { searches.push(query); return []; },
  });
  try {
    await h.scan.start({ path: path.join("Foo", "a.mkv") });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(searches, ["Foo"]);
  } finally { await h.close(); }
});

test("an automatic run asks only about the libraries it was given", async () => {
  const queries: string[] = [];
  const h = await harness({
    units: async () => [
      movie("lib_aaaaaaaa/Alpha"),
      series("lib_cccccccc/Omega"),
      movie("lib_cccccccc/Other"),
    ],
    browsed: () => new Set(["lib_aaaaaaaa", "lib_cccccccc"]),
    metaTtlMs: TTL,
    search: async (query) => { queries.push(query); return [hit(query, `tt-${query}`)]; },
  });
  const before = stale();
  const bound = h.store.meta["lib_cccccccc/Omega"] = {
    type: "series", id: "tt-cccc", source: "user", locked: true, name: "Omega", matchedAt: before, refreshedAt: before,
  };
  try {
    await h.scan.start({ automatic: true, libraryIds: ["lib_aaaaaaaa"] });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(queries, ["Alpha"], "the library outside the ids is never searched");
    assert.deepEqual(h.metas, ["tt-Alpha"], "and its follow-up metadata is asked only for what is in scope");
    assert.equal(bound.name, "Omega", "the opted-out library's bound title was not refreshed");
    assert.equal(bound.refreshedAt, before);
    assert.equal(h.store.meta["lib_cccccccc/Other"], undefined, "and its unbound title was not looked up");

    // The same titles do get their turn once the run names that library: the filter is
    // what kept them out above, not the absence of anything to do.
    await h.scan.start({ automatic: true, libraryIds: ["lib_cccccccc"] });
    await waitFor(() => h.scan.snapshot().status === "completed" && h.scan.snapshot().done === 2);
    assert.ok(h.metas.includes("tt-cccc"), "a bound, browsed title due for a refresh is re-read when its library is in scope");
    assert.deepEqual(queries, ["Alpha", "Other"]);
  } finally { await h.close(); }
});

test("an automatic run with no ids scans nothing rather than the whole install", async () => {
  const h = await harness({ units: async () => [movie("lib_aaaaaaaa/Alpha")] });
  try {
    const state = await h.scan.start({ automatic: true, libraryIds: [] });
    assert.equal(state.status, "idle");
    assert.deepEqual(h.searches, []);
    assert.deepEqual(h.metas, []);
  } finally { await h.close(); }
});

test("a resumed automatic run skips a library switched off while the server was down", async () => {
  const h = await harness({
    units: async () => [movie("lib_aaaaaaaa/Alpha"), movie("lib_bbbbbbbb/Omega")],
    automaticLibraryEnabled: (libraryId) => libraryId !== "lib_bbbbbbbb",
  });
  try {
    await writeFile(path.join(h.dataDir, "library-scan.json"), JSON.stringify({
      status: "running", automatic: true, libraryIds: ["lib_aaaaaaaa", "lib_bbbbbbbb"],
      total: 2, done: 0, matched: 0, skipped: 0, failed: 0,
      remaining: ["lib_aaaaaaaa/Alpha", "lib_bbbbbbbb/Omega"], current: "lib_aaaaaaaa/Alpha",
    }));
    await h.scan.load();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, ["Alpha"], "the queued item of the opted-out library is finished without a search");
    assert.equal(h.metas.length, 1, "one follow-up metadata call, for the library still in scope");
    assert.equal(h.scan.snapshot().skipped, 1);
    assert.equal(h.store.meta["lib_bbbbbbbb/Omega"], undefined);
  } finally { await h.close(); }
});

test("a manual run still searches a library whose automatic lookup is switched off", async () => {
  const h = await harness({
    units: async () => [movie("lib_aaaaaaaa/Alpha")],
    automaticLibraryEnabled: () => false,
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, ["Alpha"]);
    assert.equal(h.scan.snapshot().matched, 1);
  } finally { await h.close(); }
});

test("a library switched off mid-run finishes the item in flight and starts no other", async () => {
  let eligible = true;
  const queries: string[] = [];
  const h = await harness({
    units: async () => [movie("lib_aaaaaaaa/Alpha"), movie("lib_aaaaaaaa/Beta")],
    automaticLibraryEnabled: () => eligible,
    search: async (query) => {
      queries.push(query);
      if (query === "Alpha") eligible = false;
      return [hit(query, `tt-${query}`)];
    },
  });
  try {
    await h.scan.start({ automatic: true, libraryIds: ["lib_aaaaaaaa"] });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(queries, ["Alpha"], "the item already being processed finished, the next was never asked");
    assert.deepEqual(h.metas, ["tt-Alpha"], "including the follow-up metadata request of the item in flight");
    assert.equal(h.scan.snapshot().skipped, 1, "the queued item that was dropped is counted as skipped");
    assert.equal(h.store.meta["lib_aaaaaaaa/Beta"], undefined);
  } finally { await h.close(); }
});

test("a same-name result the trusted providers did not offer cannot bind a title", async () => {
  // The row behind the wrong Flashdance binding came from a catalogue addon. The scan only
  // ever sees the trusted source, so what it cannot see it cannot bind.
  const h = await harness({ search: async () => [] });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().matched, 0);
    assert.equal(h.store.meta.Foo, undefined);
    assert.ok(h.store.suggestions.Foo?.scannedAt, "the fruitless search is remembered");
  } finally { await h.close(); }
});

test("an exact trusted candidate binds, and its gallery is saved beside the two pictures", async () => {
  const h = await harness({
    search: async (query) => [hit(query, "tt-exact")],
    gallery: async () => [{ url: "https://image.tmdb.org/t/p/w500/alt.jpg", kind: "poster" }],
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta.Foo?.id, "tt-exact");
    assert.deepEqual(h.posters, ["Foo"]);
    assert.deepEqual(h.galleries, [{ key: "Foo", pictures: [{ url: "https://image.tmdb.org/t/p/w500/alt.jpg", kind: "poster" }] }]);
  } finally { await h.close(); }
});

test("a failed provider search leaves the title unanswered without failing the run", async () => {
  const h = await harness({ search: async () => { throw new Error("Cinemeta is down"); } });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().failed, 1);
    assert.equal(h.scan.snapshot().error, undefined, "the run still completes");
    assert.equal(h.scan.snapshot().matched, 0);
    assert.equal(h.store.meta.Foo, undefined);
    assert.equal(h.store.suggestions.Foo, undefined, "an outage is not remembered as a miss");
    assert.deepEqual(h.unanswered, [""]);
  } finally { await h.close(); }
});

test("a failed candidate detail is unanswered even without an NFO file", async () => {
  const h = await harness({
    metadata: async (_addons, _type, _id, outcome) => {
      if (outcome) outcome.failed = true;
      return null;
    },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().failed, 1);
    assert.equal(h.store.meta.Foo, undefined);
    assert.equal(h.store.suggestions.Foo, undefined);
    assert.deepEqual(h.unanswered, [""]);
  } finally { await h.close(); }
});

test("a failed selected identity is unanswered even when the candidate year agrees", async () => {
  const h = await harness({
    units: async () => [movie("Heat (1995)")],
    search: async () => [{ id: "tt0113277", type: "movie", name: "Heat", releaseInfo: "1995" }],
    resolve: async (candidate, _kind, _language, outcome) => {
      assert.ok(outcome, "the selected identity always receives an outcome");
      outcome.failed = true;
      return candidate.item;
    },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta["Heat (1995)"], undefined);
    assert.equal(h.store.suggestions["Heat (1995)"], undefined);
    assert.deepEqual(h.unanswered, [""]);
  } finally { await h.close(); }
});

test("a failed search does not discard a candidate whose stated year agrees", async () => {
  const h = await harness({
    units: async () => [movie("Heat (1995)")],
    search: async (_query, _kind, _year, _extra, outcome) => {
      assert.ok(outcome, "the chosen candidate always receives the search outcome");
      outcome.failed = true;
      return [{ id: "tt0113277", type: "movie", name: "Heat", releaseInfo: "1995" }];
    },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta["Heat (1995)"]?.id, "tt0113277");
    assert.equal(h.scan.snapshot().failed, 0);
  } finally { await h.close(); }
});

test("a refused TMDB search still uses Cinemeta and remembers a genuine miss", async () => {
  const h = await harness({
    units: async () => [movie("Foo"), movie("Bar")],
    search: async (query, _kind, _year, _extra, outcome) => {
      assert.ok(outcome, "identify always passes the provider outcome");
      outcome.refused = true;
      outcome.failed = false;
      return query === "Foo" ? [hit("Foo")] : [];
    },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta.Foo?.id, "tt1");
    assert.equal(h.store.suggestions.Bar?.id, "");
    assert.equal(h.store.suggestions.Bar?.dismissed, undefined);
    assert.equal(h.scan.snapshot().failed, 0);
  } finally { await h.close(); }
});

test("a rate-limit pause waits once for that title and retries with a fresh outcome", async () => {
  let calls = 0;
  const times: number[] = [];
  const h = await harness({
    searchPauseMs: () => 30,
    search: async (query, _kind, _year, _extra, outcome) => {
      calls += 1;
      times.push(Date.now());
      if (calls === 1) {
        assert.ok(outcome, "identify always passes the provider outcome");
        outcome.failed = true;
        return [];
      }
      if (outcome) assert.equal(outcome.failed, false, "the retry gets a fresh outcome");
      return [hit(query)];
    },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(calls, 2);
    assert.ok(times[1]! - times[0]! >= 25);
    assert.equal(h.store.meta.Foo?.id, "tt1");
  } finally { await h.close(); }
});

test("a 100% name match with two same-name remakes stays an ambiguous proposal", async () => {
  const h = await harness({
    units: async () => [movie("Avengers")],
    search: async () => [
      { id: "tt0848228", type: "movie", name: "The Avengers", releaseInfo: "2012" },
      { id: "tt0118661", type: "movie", name: "The Avengers", releaseInfo: "1998" },
      { id: "tt2395427", type: "movie", name: "Avengers: Age of Ultron", releaseInfo: "2015" },
      { id: "tt4154796", type: "movie", name: "Avengers: Endgame", releaseInfo: "2019" },
    ],
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().matched, 0, "100% of the name is not 100% of the identity");
    const proposal = h.store.suggestions.Avengers!;
    assert.equal(proposal.id, "tt0848228");
    assert.equal(proposal.score, 100);
    assert.equal(proposal.reason, "ambiguous");
  } finally { await h.close(); }
});

test("a poster the candidate carried travels with the proposal", async () => {
  const h = await harness({
    units: async () => [movie("Flashdance (1983)")],
    search: async () => [{ id: "tt0085549", type: "movie", name: "Flashdance", releaseInfo: "1985", poster: "https://art/a.jpg" }],
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().matched, 0, "a year two off is a proposal, not a binding");
    assert.equal(h.store.suggestions["Flashdance (1983)"]?.poster, "https://art/a.jpg");
  } finally { await h.close(); }
});

test("a wrong kind or a year off by more than two is never auto-bound", async () => {
  const wrongKind = await harness({
    units: async () => [series("Foo")],
    search: async () => [hit("Foo", "tt-wrong")],
  });
  try {
    await wrongKind.scan.start();
    await waitFor(() => wrongKind.scan.snapshot().status === "completed");
    assert.equal(wrongKind.scan.snapshot().matched, 0, "a movie row does not name a series");
    assert.equal(wrongKind.store.meta.Foo, undefined);
  } finally { await wrongKind.close(); }

  const wrongYear = await harness({
    units: async () => [movie("Flashdance (1983)")],
    search: async () => [{ id: "tt-wrong", type: "movie", name: "Flashdance", releaseInfo: "2011" }],
  });
  try {
    await wrongYear.scan.start();
    await waitFor(() => wrongYear.scan.snapshot().status === "completed");
    assert.equal(wrongYear.scan.snapshot().matched, 0);
    assert.equal(wrongYear.store.meta["Flashdance (1983)"], undefined);
  } finally { await wrongYear.close(); }
});

test("binding a series removes the automatic rows and proposals inside it, keeping a person's", async () => {
  const show: TitleUnit = {
    key: "Show",
    kind: "series",
    relative: "Show",
    sampleFiles: ["Show/01 serie/01.mkv", "Show/01 serie/02.mkv"],
  };
  const h = await harness({
    units: async () => [show],
    search: async () => [{ id: "tt1", type: "series", name: "Show" }],
    metadata: async (_addons, _type, id) => ({ id, type: "series", name: "Show" }),
  });
  try {
    // What the folders inside the show used to be units for: the scan's own rows and proposal.
    h.store.meta["Show/01 serie"] = { type: "series", id: "tt-old", source: "scan", locked: false };
    h.store.suggestions["Show/01 serie"] = { type: "series", id: "tt-old", name: "Show", score: 90 };
    // A row a person made inside the show stays.
    h.store.meta["Show/01 serie/02.mkv"] = { type: "series", id: "tt-old", source: "user", locked: true };
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta.Show?.id, "tt1");
    assert.equal(h.store.meta["Show/01 serie"], undefined);
    assert.equal(h.store.suggestions["Show/01 serie"], undefined);
    assert.equal(h.store.meta["Show/01 serie/02.mkv"]?.id, "tt-old", "a person's own row is not the scan's to drop");
  } finally { await h.close(); }
});

test("a namesake series is bound when its episodes are the ones on disk", async () => {
  const blue = {
    key: "Blue",
    kind: "series" as const,
    relative: "Blue",
    sampleFiles: [
      "Blue/Season 1/Blue.S01E01.Magic.Xylophone.mkv",
      "Blue/Season 1/Blue.S01E02.Hospital.mkv",
    ],
  };
  const candidates = [
    { id: "tt-blue-1", type: "series", name: "Blue", voteCount: 3000 },
    { id: "tt-blue-2", type: "series", name: "Blue", voteCount: 3000 },
  ];
  const h = await harness({
    units: async () => [blue],
    search: async () => candidates,
    metadata: async (_addons, _type, id) => id === "tt-blue-1"
      ? { id, type: "series", name: "Blue", videos: [
        { season: 1, episode: 1, name: "Magic Xylophone" },
        { season: 1, episode: 2, name: "Hospital" },
      ] }
      : { id, type: "series", name: "Blue", videos: [
        { season: 1, episode: 1, name: "Unrelated" },
        { season: 1, episode: 2, name: "Something Else" },
      ] },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().matched, 1);
    assert.equal(h.store.meta.Blue?.id, "tt-blue-1");
    assert.equal(h.store.suggestions.Blue, undefined);
  } finally { await h.close(); }
});

test("a series proposal stays a proposal when the episode lists cannot be read", async () => {
  const blue = {
    key: "Blue",
    kind: "series" as const,
    relative: "Blue",
    sampleFiles: [
      "Blue/Season 1/Blue.S01E01.Magic.Xylophone.mkv",
      "Blue/Season 1/Blue.S01E02.Hospital.mkv",
    ],
  };
  const h = await harness({
    units: async () => [blue],
    search: async () => [
      { id: "tt-blue-1", type: "series", name: "Blue", voteCount: 3000 },
      { id: "tt-blue-2", type: "series", name: "Blue", voteCount: 3000 },
    ],
    metadata: async () => null,
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().matched, 0);
    assert.equal(h.store.meta.Blue, undefined);
    assert.equal(h.store.suggestions.Blue?.id, "tt-blue-1", "the proposal remains the ranked first candidate");
  } finally { await h.close(); }
});

test("episodes cannot confirm an unreleased series or one with the wrong part", async () => {
  const show: TitleUnit = {
    key: "Blue", kind: "series", relative: "Blue",
    sampleFiles: [
      "Blue/Season 1/Blue.S01E01.Magic.Xylophone.mkv",
      "Blue/Season 1/Blue.S01E02.Hospital.mkv",
    ],
  };
  const episodes = [
    { season: 1, episode: 1, name: "Magic Xylophone" },
    { season: 1, episode: 2, name: "Hospital" },
  ];
  const noMatch = [
    { season: 1, episode: 1, name: "Unrelated" },
    { season: 1, episode: 2, name: "Something Else" },
  ];
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const unreleased = await harness({
    units: async () => [show],
    search: async () => [
      { id: "tt-future", type: "series", name: "Blue", voteCount: 1000, released: tomorrow },
      { id: "tt-one", type: "series", name: "Blue", voteCount: 1000 },
      { id: "tt-two", type: "series", name: "Blue", voteCount: 1000 },
    ],
    metadata: async (_addons, _type, id) => ({ id, type: "series", name: "Blue", videos: id === "tt-future" ? episodes : noMatch }),
  });
  try {
    await unreleased.scan.start();
    await waitFor(() => unreleased.scan.snapshot().status === "completed");
    assert.equal(unreleased.store.meta.Blue, undefined);
    assert.equal(unreleased.metas.includes("tt-future"), false, "an unreleased candidate is not asked about at all");
  } finally { await unreleased.close(); }

  const wrongPart = await harness({
    units: async () => [show],
    search: async () => [
      { id: "tt-one", type: "series", name: "Blue", voteCount: 1000 },
      { id: "tt-two", type: "series", name: "Blue", voteCount: 1000 },
      { id: "tt-sequel", type: "series", name: "Blue Part 2", voteCount: 1000 },
    ],
    metadata: async (_addons, _type, id) => ({ id, type: "series", name: "Blue", videos: id === "tt-sequel" ? episodes : noMatch }),
  });
  try {
    await wrongPart.scan.start();
    await waitFor(() => wrongPart.scan.snapshot().status === "completed");
    assert.equal(wrongPart.store.meta.Blue, undefined);
    assert.equal(wrongPart.metas.includes("tt-sequel"), false, "a conflicting installment is not evidence");
  } finally { await wrongPart.close(); }
});

test("two copies of one episode and an unknown rival's list are not enough to confirm a series", async () => {
  const copied: TitleUnit = {
    key: "Blue", kind: "series", relative: "Blue",
    sampleFiles: [
      "Blue/Season 1/Blue.S01E01.Magic.Xylophone.mkv",
      "Blue/Season 1/Blue.S01E01.1080p.Magic.Xylophone.mkv",
    ],
  };
  const h = await harness({
    units: async () => [copied],
    search: async () => [
      { id: "tt-one", type: "series", name: "Blue", voteCount: 1000 },
      { id: "tt-two", type: "series", name: "Blue", voteCount: 1000 },
    ],
    metadata: async (_addons, _type, id) => ({
      id, type: "series", name: "Blue",
      videos: [{ season: 1, episode: 1, name: id === "tt-one" ? "Magic Xylophone" : "Unrelated" }],
    }),
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta.Blue, undefined, "one numbered title copied twice is one proof");
    assert.equal(h.store.suggestions.Blue?.id, "tt-one");
  } finally { await h.close(); }

  const unknown = await harness({
    units: async () => [{
      key: "Blue", kind: "series", relative: "Blue",
      sampleFiles: [
        "Blue/Season 1/Blue.S01E01.Magic.Xylophone.mkv",
        "Blue/Season 1/Blue.S01E02.Hospital.mkv",
      ],
    }],
    search: async () => [
      { id: "tt-one", type: "series", name: "Blue", voteCount: 1000 },
      { id: "tt-unknown", type: "series", name: "Blue", voteCount: 1000 },
    ],
    metadata: async (_addons, _type, id) => id === "tt-one"
      ? {
        id, type: "series", name: "Blue", videos: [
          { season: 1, episode: 1, name: "Magic Xylophone" },
          { season: 1, episode: 2, name: "Hospital" },
        ],
      }
      : { id, type: "series", name: "Blue" },
  });
  try {
    await unknown.scan.start();
    await waitFor(() => unknown.scan.snapshot().status === "completed");
    assert.equal(unknown.store.meta.Blue, undefined, "a rival with no episode list can still be the show");
    assert.equal(unknown.store.suggestions.Blue?.id, "tt-one");
  } finally { await unknown.close(); }
});

test("episode evidence is never asked for a movie", async () => {
  const h = await harness({
    units: async () => [movie("Blue")],
    search: async () => [
      { id: "tt-blue-1", type: "movie", name: "Blue", voteCount: 3000 },
      { id: "tt-blue-2", type: "movie", name: "Blue", voteCount: 3000 },
    ],
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.suggestions.Blue?.reason, "ambiguous");
    assert.deepEqual(h.metas, [], "no metadata lookup happens for a movie proposal");
  } finally { await h.close(); }
});

test("a nameless namesake is settled by how long the file runs", async () => {
  const probed: string[] = [];
  const h = await harness({
    units: async () => [{
      key: "Lilo & Stitch",
      kind: "movie",
      relative: "Lilo & Stitch",
      sampleFiles: ["Lilo & Stitch/Lilo.and.Stitch.mkv"],
    }],
    // Two films of the one name, the remake better known than the original.
    search: async () => [
      { id: "tt-2002", type: "movie", name: "Lilo & Stitch", releaseInfo: "2002", voteCount: 4000 },
      { id: "tt-2025", type: "movie", name: "Lilo & Stitch", releaseInfo: "2025", voteCount: 9000 },
    ],
    metadata: async (_addons, _type, id) => (id === "tt-2002"
      ? { id, type: "movie", name: "Lilo & Stitch", releaseInfo: "2002", runtime: "85 min" }
      : { id, type: "movie", name: "Lilo & Stitch", releaseInfo: "2025", runtime: 108 }),
    durationOf: async (key) => { probed.push(key); return 5100; },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().matched, 1);
    assert.deepEqual(probed, ["Lilo & Stitch/Lilo.and.Stitch.mkv"], "the file is measured once");
    assert.equal(h.store.meta["Lilo & Stitch"]?.id, "tt-2002", "the file's 85 minutes are the original, not the remake");
    assert.equal(h.store.suggestions["Lilo & Stitch"], undefined);
  } finally { await h.close(); }
});

test("a runtime fitting an unreleased namesake does not bind it", async () => {
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const h = await harness({
    units: async () => [{
      key: "Lilo & Stitch", kind: "movie", relative: "Lilo & Stitch",
      sampleFiles: ["Lilo & Stitch/Lilo.and.Stitch.mkv"],
    }],
    search: async () => [
      { id: "tt-unreleased", type: "movie", name: "Lilo & Stitch", releaseInfo: "2025", voteCount: 4000 },
      { id: "tt-animated", type: "movie", name: "Lilo & Stitch", releaseInfo: "2002", voteCount: 4000 },
    ],
    metadata: async (_addons, _type, id) => id === "tt-unreleased"
      ? { id, type: "movie", name: "Lilo & Stitch", released: tomorrow, runtime: 85 }
      : { id, type: "movie", name: "Lilo & Stitch", runtime: 108 },
    durationOf: async () => 85 * 60,
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta["Lilo & Stitch"], undefined);
    assert.equal(h.store.suggestions["Lilo & Stitch"]?.reason, "ambiguous");
  } finally { await h.close(); }
});

test("episode confirmation fetches no details when the disk has fewer than two named episodes", async () => {
  const h = await harness({
    units: async () => [{
      key: "Blue", kind: "series", relative: "Blue",
      sampleFiles: [
        "Blue/Season 1/Blue.S01E01.Magic.Xylophone.mkv",
        "Blue/Season 1/Blue.S01E01.1080p.Magic.Xylophone.mkv",
      ],
    }],
    search: async () => [
      { id: "tt-blue-1", type: "series", name: "Blue", voteCount: 3000 },
      { id: "tt-blue-2", type: "series", name: "Blue", voteCount: 3000 },
    ],
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.metas, []);
    assert.equal(h.store.meta.Blue, undefined);
    assert.equal(h.store.suggestions.Blue?.id, "tt-blue-1");
  } finally { await h.close(); }
});

test("a namesake nobody can measure stays a proposal", async () => {
  const h = await harness({
    units: async () => [{
      key: "Lilo & Stitch",
      kind: "movie",
      relative: "Lilo & Stitch",
      sampleFiles: ["Lilo & Stitch/Lilo.and.Stitch.mkv"],
    }],
    search: async () => [
      { id: "tt-2002", type: "movie", name: "Lilo & Stitch", releaseInfo: "2002", voteCount: 4000 },
      { id: "tt-2025", type: "movie", name: "Lilo & Stitch", releaseInfo: "2025", voteCount: 9000 },
    ],
    metadata: async (_addons, _type, id) => (id === "tt-2002"
      ? { id, type: "movie", name: "Lilo & Stitch", releaseInfo: "2002", runtime: 85 }
      : { id, type: "movie", name: "Lilo & Stitch", releaseInfo: "2025", runtime: 108 }),
    durationOf: async () => undefined,
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().matched, 0);
    assert.equal(h.store.meta["Lilo & Stitch"], undefined);
    assert.equal(h.store.suggestions["Lilo & Stitch"]?.reason, "ambiguous", "an unknown length settles nothing");
  } finally { await h.close(); }
});

test("a film in two CD halves is never measured against a namesake", async () => {
  const probed: string[] = [];
  const h = await harness({
    units: async () => [{
      key: "Lilo & Stitch",
      kind: "movie",
      relative: "Lilo & Stitch",
      sampleFiles: ["Lilo & Stitch/Lilo.and.Stitch.CD1.mkv", "Lilo & Stitch/Lilo.and.Stitch.CD2.mkv"],
    }],
    search: async () => [
      { id: "tt-2002", type: "movie", name: "Lilo & Stitch", releaseInfo: "2002", voteCount: 4000 },
      { id: "tt-2025", type: "movie", name: "Lilo & Stitch", releaseInfo: "2025", voteCount: 9000 },
    ],
    metadata: async (_addons, _type, id) => (id === "tt-2002"
      ? { id, type: "movie", name: "Lilo & Stitch", releaseInfo: "2002", runtime: 85 }
      : { id, type: "movie", name: "Lilo & Stitch", releaseInfo: "2025", runtime: 108 }),
    durationOf: async (key) => { probed.push(key); return 5100; },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(probed, [], "two halves are one identity already, and their length says nothing about it");
    assert.equal(h.store.meta["Lilo & Stitch"], undefined);
    assert.equal(h.store.suggestions["Lilo & Stitch"]?.reason, "ambiguous");
  } finally { await h.close(); }
});

test("Rocky 2 stays a proposal even when its running time fits Rocky", async () => {
  const probed: string[] = [];
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
  const h = await harness({
    units: async () => [movie("Rocky 2")],
    search: async () => [
      { id: "tt-rocky", type: "movie", name: "Rocky", releaseInfo: "1976", voteCount: 10 },
      { id: "tt-rocky-2", type: "movie", name: "Rocky II", releaseInfo: "1979", released: tomorrow, voteCount: 100 },
    ],
    metadata: async (_addons, _type, id) => ({
      id, type: "movie", name: id === "tt-rocky" ? "Rocky" : "Rocky II",
      runtime: id === "tt-rocky" ? 113 : 130,
    }),
    durationOf: async (key) => { probed.push(key); return 113 * 60; },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta["Rocky 2"], undefined);
    assert.equal(h.store.suggestions["Rocky 2"]?.id, "tt-rocky-2");
    assert.equal(h.store.suggestions["Rocky 2"]?.reason, "ambiguous");
    assert.deepEqual(probed, [], "another installment is never settled by the first film's length");
  } finally { await h.close(); }
});

test("a candidate that resolves to no metadata record is not bound", async () => {
  const h = await harness({
    units: async () => [movie("Foo")],
    search: async (query) => [hit(query, "tt-ghost")],
    metadata: async () => null,
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().matched, 0);
    assert.equal(h.store.meta.Foo, undefined);
    assert.deepEqual(h.posters, []);
  } finally { await h.close(); }
});

test("a recheck proposes a correction without touching the binding it would replace", async () => {
  const h = await harness({
    units: async () => [movie("lib_aaaaaaaa/Flashdance")],
    search: async (query) => [hit(query, "tt-new")],
  });
  try {
    h.store.meta["lib_aaaaaaaa/Flashdance"] = { type: "movie", id: "tt-old", source: "scan", locked: false, name: "Flashdance", year: "1983" };
    await h.scan.start({ libraryId: "lib_aaaaaaaa", recheckScanBindings: true });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().recheck, true);
    assert.equal(h.scan.snapshot().matched, 0, "a recheck binds nothing on its own");
    assert.equal(h.store.meta["lib_aaaaaaaa/Flashdance"]?.id, "tt-old", "the old binding is still the binding");
    const proposal = h.store.suggestions["lib_aaaaaaaa/Flashdance"]!;
    assert.equal(proposal.id, "tt-new");
    assert.equal(proposal.reason, "correction");
    assert.equal(proposal.replacesId, "tt-old");
    assert.equal(proposal.replacesName, "Flashdance");
    assert.equal(proposal.replacesYear, 1983);
  } finally { await h.close(); }
});

test("a dismissed correction stays dismissed without an NFO file", async () => {
  const key = "lib_aaaaaaaa/Flashdance";
  const h = await harness({
    units: async () => [movie(key)],
    search: async (query) => [hit(query, "tt-new")],
  });
  try {
    h.store.meta[key] = { type: "movie", id: "tt-old", source: "scan", locked: false, name: "Flashdance", year: "1983" };
    const dismissed = {
      ...scanMiss("movie", "2026-01-01T00:00:00.000Z", true),
      replacesId: "tt-old",
    };
    h.store.suggestions[key] = dismissed;
    await h.scan.start({ libraryId: "lib_aaaaaaaa", recheckScanBindings: true });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.store.suggestions[key], dismissed);
  } finally { await h.close(); }
});

test("a recheck interrupted by restart resumes as a recheck", async () => {
  const key = "lib_aaaaaaaa/Flashdance";
  const h = await harness({
    units: async () => [movie(key)],
    search: async (query) => [hit(query, "tt-new")],
  });
  try {
    h.store.meta[key] = { type: "movie", id: "tt-old", source: "scan", locked: false, name: "Flashdance", year: "1983" };
    await writeFile(path.join(h.dataDir, "library-scan.json"), JSON.stringify({
      status: "running", recheck: true, libraryId: "lib_aaaaaaaa", total: 1, done: 0,
      matched: 0, skipped: 0, failed: 0, remaining: [key], current: key,
    }));
    await h.scan.load();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta[key]?.id, "tt-old");
    assert.equal(h.store.suggestions[key]?.replacesId, "tt-old");
    assert.equal(h.store.suggestions[key]?.id, "tt-new");
  } finally { await h.close(); }
});

test("a recheck leaves user, download, locked and ignored bindings alone", async () => {
  const h = await harness({
    units: async () => [movie("lib_aaaaaaaa/Film")],
    search: async (query) => [hit(query, "tt-new")],
  });
  try {
    for (const [source, locked] of [["user", true], ["download", true], ["scan", true]] as const) {
      h.store.meta["lib_aaaaaaaa/Film"] = { type: "movie", id: "tt-kept", source, locked };
      h.store.suggestions = {};
      await h.scan.start({ libraryId: "lib_aaaaaaaa", recheckScanBindings: true });
      await waitFor(() => h.scan.snapshot().status === "completed" && h.scan.snapshot().done >= 0);
      assert.equal(h.scan.snapshot().total, 0, `${source} is not rechecked`);
      assert.equal(h.scan.snapshot().done, 0);
      assert.equal(h.store.meta["lib_aaaaaaaa/Film"]?.id, "tt-kept");
      assert.deepEqual(h.store.suggestions, {});
    }
  } finally { await h.close(); }
});

test("a recheck that finds the same title changes nothing", async () => {
  const h = await harness({
    units: async () => [movie("lib_aaaaaaaa/Flashdance")],
    search: async (query) => [hit(query, "tt-same")],
  });
  try {
    h.store.meta["lib_aaaaaaaa/Flashdance"] = { type: "movie", id: "tt-same", source: "scan", locked: false };
    h.store.suggestions["lib_aaaaaaaa/Flashdance"] = {
      type: "movie", id: "tt-old-proposal", name: "Wrong old result", score: 92,
      reason: "correction", replacesId: "tt-same",
    };
    await h.scan.start({ libraryId: "lib_aaaaaaaa", recheckScanBindings: true });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta["lib_aaaaaaaa/Flashdance"]?.id, "tt-same");
    assert.equal(h.store.suggestions["lib_aaaaaaaa/Flashdance"], undefined, "a fresh confirmation of the current match removes its stale correction");
  } finally { await h.close(); }
});

test("a recheck without a library rechecks nothing at all", async () => {
  const h = await harness({ units: async () => [movie("lib_aaaaaaaa/Flashdance")] });
  try {
    h.store.meta["lib_aaaaaaaa/Flashdance"] = { type: "movie", id: "tt-old", source: "scan", locked: false };
    const state = await h.scan.start({ recheckScanBindings: true });
    assert.equal(state.status, "idle");
    assert.deepEqual(h.searches, []);
  } finally { await h.close(); }
});

test("a plain scan walks past an automatic binding without proposing anything", async () => {
  const h = await harness({ units: async () => [movie("lib_aaaaaaaa/Flashdance")] });
  try {
    h.store.meta["lib_aaaaaaaa/Flashdance"] = { type: "movie", id: "tt-old", source: "scan", locked: false };
    await h.scan.start({ libraryId: "lib_aaaaaaaa" });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().total, 0);
    assert.deepEqual(h.searches, []);
    assert.deepEqual(h.store.suggestions, {});
  } finally { await h.close(); }
});

test("the run summarizes accepted, proposed, missed and excluded units", async () => {
  const h = await harness({
    units: async () => [movie("Accept Me"), movie("Ambiguous"), movie("Nothing"), movie("Gone"), movie("Broken")],
    pathExists: async (key) => {
      if (key === "Gone") return false;
      if (key === "Broken") throw new Error("the disk went away");
      return true;
    },
    search: async (query) => {
      if (query === "Accept Me") return [{ id: "tt-a", type: "movie", name: "Accept Me", releaseInfo: "2020" }];
      if (query === "Ambiguous") return [
        { id: "tt-x", type: "movie", name: "Ambiguous", releaseInfo: "2020" },
        { id: "tt-y", type: "movie", name: "Ambiguous", releaseInfo: "1990" },
      ];
      return [];
    },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    const state = h.scan.snapshot();
    assert.equal(state.accepted, 1, "one title was bound");
    assert.equal(state.proposed, 1, "one title is waiting for a person");
    assert.equal(state.missed, 1, "one search found nothing");
    assert.equal(state.excluded, 1, "one queued unit was skipped");
    assert.equal(state.failed, 1, "a provider that broke is a failed unit, not a failed run");
    assert.equal(state.ruleVersion, MATCH_RULE_VERSION);
    assert.equal(state.matched, 1);
    assert.equal(state.skipped, 3, "proposed, missed and excluded all leave the binding alone");
  } finally { await h.close(); }
});

test("a diagnostic names the unit, provider, score and decision, and carries no secret", async () => {
  const h = await harness({
    units: async () => [movie("Ambiguous")],
    search: async () => [
      { id: "tt-x", type: "movie", name: "Ambiguous", releaseInfo: "2020" },
      { id: "tt-y", type: "movie", name: "Ambiguous", releaseInfo: "1990" },
    ],
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    const [diagnostic] = h.scan.snapshot().diagnostics ?? [];
    assert.ok(diagnostic, "the run kept a diagnostic line");
    assert.equal(diagnostic!.unit, "Ambiguous");
    assert.equal(diagnostic!.decision, "proposed");
    assert.equal(diagnostic!.querySource, "search");
    assert.equal(diagnostic!.candidateId, "tt-x");
    assert.equal(diagnostic!.titleSimilarity, 100);
    assert.equal(diagnostic!.provider, "cinemeta");
    assert.ok((diagnostic!.alternatives?.length ?? 0) >= 1, "the alternatives are named");
    assert.equal(JSON.stringify(diagnostic).includes("apiKey"), false);
    assert.equal(JSON.stringify(diagnostic).includes("token"), false);
  } finally { await h.close(); }
});

test("a row written by older rules is reconsidered exactly once", async () => {
  const h = await harness({
    units: async () => [movie("Foo")],
    search: async () => [],
  });
  try {
    h.store.suggestions.Foo = { type: "movie", id: "", name: "", score: 0, scannedAt: new Date().toISOString(), rule: 8 };
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, ["Foo"], "a stale remembered miss is searched again");
    assert.equal(h.store.suggestions.Foo?.rule, MATCH_RULE_VERSION);
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed" && h.scan.snapshot().total === 0);
    assert.deepEqual(h.searches, ["Foo"], "and not on every later startup");
  } finally { await h.close(); }
});

test("a dismissal survives a rule change and is never reconsidered", async () => {
  const h = await harness({
    units: async () => [movie("Foo")],
    search: async () => [],
  });
  try {
    h.store.suggestions.Foo = {
      type: "movie", id: "", name: "", score: 0, scannedAt: new Date().toISOString(),
      dismissed: true, rule: MATCH_RULE_VERSION - 1,
    };
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed" && h.scan.snapshot().total === 0);
    assert.deepEqual(h.searches, [], "a person's dismissal outranks a rule change");
  } finally { await h.close(); }
});

test("a dismissal forty days ago is not searched by age", async () => {
  const h = await harness({
    units: async () => [movie("Foo")],
    search: async () => [hit("Foo")],
  });
  try {
    h.store.suggestions.Foo = {
      ...scanMiss("movie", new Date(Date.now() - 40 * 86_400_000).toISOString(), true),
    };
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().total, 0);
    assert.deepEqual(h.searches, []);
    assert.equal(h.store.suggestions.Foo?.dismissed, true);
  } finally { await h.close(); }
});

test("a dismissed video proposal holds when its folder becomes the movie unit", async () => {
  const fileKey = "Heat (1995)/Heat.1995.mkv";
  const h = await harness({
    units: async () => [{
      key: "Heat (1995)", kind: "movie", relative: "Heat (1995)", sampleFiles: [fileKey],
    }],
    search: async () => [hit("Heat")],
  });
  try {
    h.store.suggestions[fileKey] = scanMiss("movie", new Date(Date.now() - 40 * 86_400_000).toISOString(), true);
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, []);
    assert.equal(h.store.meta["Heat (1995)"], undefined);
  } finally { await h.close(); }
});

test("an Unmatch on a video holds when its folder becomes the movie unit", async () => {
  const fileKey = "Dune/Dune.1984.mkv";
  const h = await harness({
    units: async () => [{ key: "Dune", kind: "movie", relative: "Dune", sampleFiles: [fileKey] }],
    search: async () => [hit("Dune")],
  });
  try {
    h.store.suggestions[fileKey] = scanMiss("movie", new Date(Date.now() - 40 * 86_400_000).toISOString(), true);
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, []);
    assert.equal(h.store.meta.Dune, undefined);
  } finally { await h.close(); }
});

test("an ordinary shared video proposal still needs NFO reading to move to the folder", async () => {
  const fileKey = "Heat (1995)/Heat.1995.mkv";
  const h = await harness({
    units: async () => [{
      key: "Heat (1995)", kind: "movie", relative: "Heat (1995)", sampleFiles: [fileKey],
    }],
    search: async () => [],
  });
  try {
    h.store.suggestions[fileKey] = {
      type: "movie", id: "tt-old", name: "Heat", score: 90, scannedAt: new Date().toISOString(),
    };
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, ["Heat"], "without an NFO row the folder is searched normally");
  } finally { await h.close(); }
});

test("an unmatched title stays dismissed through plain and automatic scans, but a scoped run may propose", async () => {
  const unit = movie("lib_aaaaaaaa/Foo");
  unit.sampleFiles = ["lib_aaaaaaaa/Foo/a.mkv"];
  const bound: LibraryMetaRecord = {
    type: "movie", id: "tt-old", source: "user", locked: true, matchedAt: new Date().toISOString(),
  };
  const before = { [unit.key]: bound };
  const records = unmatchAt(before, unit.key);
  const suggestions = rememberUnmatch(before, records, {}, unit);
  assert.equal(suggestions[unit.key]?.dismissed, true);

  const h = await harness({ units: async () => [unit] });
  try {
    h.store.meta = records;
    h.store.suggestions = suggestions;
    await h.scan.start({ libraryId: "lib_aaaaaaaa" });
    await waitFor(() => h.scan.snapshot().status === "completed");
    await h.scan.start({ automatic: true, libraryIds: ["lib_aaaaaaaa"] });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, [], "neither a plain nor an automatic run asks about its dismissal");
    assert.equal(h.store.meta[unit.key], undefined);

    const scoped = await h.scan.start({ path: unit.key });
    assert.equal(scoped.total, 1);
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, ["Foo"], "asking for that one title searches it");
    assert.equal(h.store.meta[unit.key], undefined, "and only proposes it");
    assert.equal(h.store.suggestions[unit.key]?.reopened, true);

    const withChild = { [unit.key]: h.store.suggestions[unit.key]!, [`${unit.key}/child.mkv`]: scanMiss("movie", undefined, true) };
    assert.deepEqual(dropKeyed(withChild, unit.key), {}, "binding the unit clears its row");
    assert.deepEqual(dropKeyed(withChild, "lib_aaaaaaaa"), {}, "binding the folder above clears it too");
  } finally { await h.close(); }
});

test("forcing a dismissed search only proposes, and the next plain run binds nothing", async () => {
  const h = await harness({
    units: async () => [movie("Foo")],
    search: async (query) => [{ ...hit(query), released: "2021-01-01" }],
  });
  try {
    h.store.suggestions.Foo = scanMiss("movie", new Date(Date.now() - 40 * 86_400_000).toISOString(), true);
    await h.scan.start({ force: true });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta.Foo, undefined);
    assert.equal(h.store.suggestions.Foo?.id, "tt1");
    assert.equal(h.store.suggestions.Foo?.reopened, true);
    assert.deepEqual(h.searches, ["Foo"]);

    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta.Foo, undefined);
    assert.deepEqual(h.searches, ["Foo"], "the fresh proposal is not searched again by a plain run");
  } finally { await h.close(); }
});

test("an existing explicit or locked binding is never touched by a reconsideration", async () => {
  const h = await harness({
    units: async () => [movie("Foo"), movie("Bar")],
    search: async () => [{ id: "tt-new", type: "movie", name: "Foo", releaseInfo: "2020" }],
  });
  try {
    h.store.meta.Foo = { type: "movie", id: "tt-user", source: "user", locked: true };
    h.store.meta.Bar = { type: "movie", id: "tt-locked", source: "scan", locked: true };
    h.store.suggestions.Foo = { type: "movie", id: "", name: "", score: 0, rule: MATCH_RULE_VERSION - 1 };
    h.store.suggestions.Bar = { type: "movie", id: "tt-old", name: "Old", score: 90, rule: MATCH_RULE_VERSION - 1 };
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta.Foo?.id, "tt-user");
    assert.equal(h.store.meta.Bar?.id, "tt-locked");
    assert.deepEqual(h.searches, []);
  } finally { await h.close(); }
});

test("an interrupted scan still picks stale rows up on its next run", async () => {
  const h = await harness({
    units: async () => [movie("Foo")],
    search: async () => [],
  });
  try {
    // A run wrote the current rule version before it was interrupted: its own row was never
    // reconsidered, so the row -- not the state file -- is what has to keep asking.
    h.store.suggestions.Foo = { type: "movie", id: "", name: "", score: 0, scannedAt: stale(), rule: MATCH_RULE_VERSION - 1 };
    await writeFile(path.join(h.dataDir, "library-scan.json"), JSON.stringify({
      status: "completed", total: 0, done: 0, matched: 0, skipped: 0, failed: 0, remaining: [], ruleVersion: MATCH_RULE_VERSION,
    }));
    await h.scan.load();
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, ["Foo"], "the stale row is searched again");
    assert.equal(h.store.suggestions.Foo?.rule, MATCH_RULE_VERSION);
  } finally { await h.close(); }
});

test("a scan started by hand reconsiders stale rows even with no automatic pass", async () => {
  const h = await harness({
    units: async () => [movie("Foo")],
    search: async () => [],
  });
  try {
    h.store.suggestions.Foo = { type: "movie", id: "", name: "", score: 0, scannedAt: stale(), rule: MATCH_RULE_VERSION - 1 };
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, ["Foo"], "the explicit scan picks the stale row up on its own");
  } finally { await h.close(); }
});

test("a scan does not enqueue artwork for current misses it does not reconsider", async () => {
  const h = await harness({
    units: async () => [movie("Foo"), movie("Bar")],
    search: async () => [],
  });
  try {
    const currentMiss = { type: "movie", id: "", name: "", score: 0, scannedAt: new Date().toISOString(), rule: MATCH_RULE_VERSION };
    h.store.suggestions.Foo = { ...currentMiss };
    h.store.suggestions.Bar = { ...currentMiss };
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.scan.snapshot().total, 0);
    assert.deepEqual(h.backdrops, [], "walking the tree alone does not queue wide artwork for every unit");
  } finally { await h.close(); }
});

test("a loose film in a collection is searched as the film; a film folder as the folder", async () => {
  const h = await harness({
    units: async () => [
      { key: "Collection/Heat (1995).mkv", kind: "movie", relative: "Collection/Heat (1995).mkv", sampleFiles: ["Collection/Heat (1995).mkv"] },
      { key: "Practical Magic (1998)", kind: "movie", relative: "Practical Magic (1998)", sampleFiles: ["Practical Magic (1998)/a.mkv", "Practical Magic (1998)/b.mkv"] },
    ],
    search: async (query) => [{ id: `tt-${query}`, type: "movie", name: query }],
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, ["Heat", "Practical Magic"], "the film's own name, and the folder's title for an encode set");
    assert.equal(h.store.meta["Collection/Heat (1995).mkv"]?.id, "tt-Heat", "the binding lands on the unit key");
    assert.equal(h.store.meta["Practical Magic (1998)"]?.id, "tt-Practical Magic");
  } finally { await h.close(); }
});

test("a bilingual unit is searched by its whole title, not the shortened query", async () => {
  const h = await harness({ units: async () => [movie("Jižanská pohostinnost-Southern Comfort")] });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, ["Jižanská pohostinnost-Southern Comfort"], "the search service gets the whole title and tries every form of it");
  } finally { await h.close(); }
});

test("the scan gives the provider the parsed name and its year", async () => {
  let seen: CandidateSearchOptions | undefined;
  let askedYear: number | undefined;
  const h = await harness({
    units: async () => [movie("1917 (2019)")],
    search: async (_query, _kind, year, _extra, _outcome, options) => {
      askedYear = year;
      seen = options;
      return [{ id: "tt1917", type: "movie", name: "1917", releaseInfo: "2019" }];
    },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(seen?.parsed, { title: "1917", query: "1917", year: 2019 });
    assert.equal(askedYear, 2019);
    assert.equal(h.store.meta["1917 (2019)"]?.id, "tt1917");
  } finally { await h.close(); }
});

test("a Dune folder binds both films on their own files", async () => {
  const files: FoundFile[] = ["Dune/Dune.1984.mkv", "Dune/Dune.2021.mkv"].map((relative) => ({
    relative, size: 1, modified: "2026-01-01T00:00:00.000Z",
  }));
  const units = titleUnits(files);
  const h = await harness({
    units: async () => units,
    search: async (_query, _kind, year) => year === 1984
      ? [{ id: "tt-dune-1984", type: "movie", name: "Dune", releaseInfo: "1984" }]
      : year === 2021
        ? [{ id: "tt-dune-2021", type: "movie", name: "Dune", releaseInfo: "2021" }]
        : [],
    metadata: async (_addons, _type, id) => id === "tt-dune-1984"
      ? { id, type: "movie", name: "Dune", releaseInfo: "1984" }
      : { id, type: "movie", name: "Dune", releaseInfo: "2021" },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta["Dune/Dune.1984.mkv"]?.id, "tt-dune-1984");
    assert.equal(h.store.meta["Dune/Dune.2021.mkv"]?.id, "tt-dune-2021");
  } finally { await h.close(); }
});

test("a folder split between two scans is reconciled before either film is queued", async () => {
  let units: TitleUnit[] = [{
    key: "Dune", kind: "movie", relative: "Dune", sampleFiles: ["Dune/Dune.1984.mkv"],
  }];
  const h = await harness({
    units: async () => units,
    search: async (_query, _kind, year) => year === 1984
      ? [{ id: "tt-dune-1984", type: "movie", name: "Dune", releaseInfo: "1984" }]
      : [{ id: "tt-dune-2021", type: "movie", name: "Dune", releaseInfo: "2021" }],
    metadata: async (_addons, _type, id) => id === "tt-dune-1984"
      ? { id, type: "movie", name: "Dune", releaseInfo: "1984" }
      : { id, type: "movie", name: "Dune", releaseInfo: "2021" },
  });
  try {
    h.store.meta.Dune = { type: "movie", id: "tt-old", source: "scan", locked: false };
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta.Dune?.id, "tt-old");

    units = [
      { key: "Dune/Dune.1984.mkv", kind: "movie", relative: "Dune/Dune.1984.mkv", sampleFiles: ["Dune/Dune.1984.mkv"], splitFolder: true },
      { key: "Dune/Dune.2021.mkv", kind: "movie", relative: "Dune/Dune.2021.mkv", sampleFiles: ["Dune/Dune.2021.mkv"], splitFolder: true },
    ];
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta.Dune, undefined);
    assert.equal(h.store.meta["Dune/Dune.1984.mkv"]?.id, "tt-dune-1984");
    assert.equal(h.store.meta["Dune/Dune.2021.mkv"]?.id, "tt-dune-2021");
  } finally { await h.close(); }
});

test("reconciliation performs no meta-store write when the units did not change", async () => {
  const unit = movie("Dune");
  const h = await harness({ units: async () => [unit] });
  try {
    h.store.meta.Dune = { type: "movie", id: "tt-dune", source: "user", locked: true };
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.updates.count, 0);
  } finally { await h.close(); }
});

test("a show is bound through the name its episode files agree on", async () => {
  const show = titleUnits([
    "Malá velká Británie USA/Malá Velká Británie v USA 1.avi",
    "Malá velká Británie USA/Malá Velká Británie v USA 2.avi",
  ].map((relative) => ({ relative, size: 1, modified: "2026-01-01T00:00:00.000Z" })), "series");
  const h = await harness({
    units: async () => show,
    search: async (_query, _kind, _year, extra) => extra?.[0]
      ? [{ id: "tt-britain", type: "series", name: extra[0], releaseInfo: "2003" }]
      : [],
    metadata: async (_addons, _type, id) => ({ id, type: "series", name: "Malá Velká Británie v USA", releaseInfo: "2003" }),
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta["Malá velká Británie USA"]?.id, "tt-britain");
    assert.deepEqual(h.extraSearches, [["Malá Velká Británie v USA"]]);
  } finally { await h.close(); }
});

test("a loose episode in a mixed library is searched by its show and bound as a series", async () => {
  const files: FoundFile[] = [{
    relative: "Show.S01E01.mkv", size: 1, modified: "2026-01-01T00:00:00.000Z",
  }];
  const units = titleUnits(files);
  assert.deepEqual(units.map((unit) => `${unit.kind}:${unit.key}`), ["series:Show.S01E01.mkv"]);
  const h = await harness({
    units: async () => units,
    search: async (query, kind) => kind === "series"
      ? [{ id: "tt-show", type: "series", name: query, releaseInfo: "2024" }]
      : [],
    metadata: async (_addons, _type, id) => ({ id, type: "series", name: "Show", releaseInfo: "2024" }),
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, ["Show"]);
    assert.equal(h.store.meta["Show.S01E01.mkv"]?.id, "tt-show");
  } finally { await h.close(); }
});

test("a matched loose episode saves its own still, never the show poster as a fallback", async () => {
  const key = "Show.S01E01.mkv";
  const unit: TitleUnit = {
    key, kind: "series", relative: key, sampleFiles: [key], loose: true,
  };
  const h = await harness({
    units: async () => [unit],
    search: async () => [{ id: "tt-show", type: "series", name: "Show", poster: "https://art/show.jpg" }],
    metadata: async (_addons, _type, id) => ({
      id, type: "series", name: "Show", poster: "https://art/show.jpg",
      videos: [{ season: 1, episode: 1, name: "Pilot", thumbnail: "https://art/pilot.jpg" }],
    }),
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.savedPosters.find((entry) => entry.key === key), { key, url: "https://art/pilot.jpg" });
  } finally { await h.close(); }

  const missing = await harness({
    units: async () => [unit],
    search: async () => [{ id: "tt-show", type: "series", name: "Show", poster: "https://art/show.jpg" }],
    metadata: async (_addons, _type, id) => ({
      id, type: "series", name: "Show", poster: "https://art/show.jpg",
      videos: [{ season: 1, episode: 1, name: "Pilot" }],
    }),
  });
  try {
    await missing.scan.start();
    await waitFor(() => missing.scan.snapshot().status === "completed");
    assert.equal(missing.savedPosters.find((entry) => entry.key === key)?.url, undefined);
  } finally { await missing.close(); }
});

test("final pruning leaves split-folder reconciliation to the next scan and keeps the film row", () => {
  const units = titleUnits([
    "lib_aaaaaaaa/Stažené/Show.S01E01.mkv",
    "lib_aaaaaaaa/Stažené/Show.S01E02.mkv",
    "lib_aaaaaaaa/Stažené/Heat.1995.mkv",
  ].map((relative): FoundFile => ({ relative, size: 1, modified: "2026-01-01T00:00:00.000Z" })));
  const meta: Record<string, LibraryMetaRecord> = {
    "lib_aaaaaaaa/Stažené": { type: "series", id: "tt-show", source: "scan", locked: false },
    "lib_aaaaaaaa/Stažené/Show.S01E01.mkv": { type: "series", id: "tt-show", source: "scan", locked: false },
    "lib_aaaaaaaa/Stažené/Heat.1995.mkv": { type: "movie", id: "tt-heat", source: "scan", locked: false },
  };
  assert.deepEqual(staleScanRecordKeys(meta, units, new Set(["lib_aaaaaaaa"])), []);
  assert.ok(meta["lib_aaaaaaaa/Stažené/Heat.1995.mkv"], "the independently matched film keeps its row");
});

test("a folder whose film is named differently is searched by the film's own name too", async () => {
  const h = await harness({
    units: async () => [{
      key: "Sherlock Holomes",
      kind: "movie",
      relative: "Sherlock Holomes",
      sampleFiles: ["Sherlock Holomes/Sherlock Holmes.mp4"],
    }],
    search: async (query, _kind, _year, extra) => {
      const asked = [query, ...(extra ?? [])];
      return asked.includes("Sherlock Holmes") ? [{ id: "tt-sherlock", type: "movie", name: "Sherlock Holmes" }] : [];
    },
  });
  try {
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.searches, ["Sherlock Holomes"], "the unit is searched as the folder names it");
    assert.deepEqual(h.extraSearches, [["Sherlock Holmes"]], "and the film inside it beside that name");
    assert.equal(h.store.meta["Sherlock Holomes"]?.id, "tt-sherlock",
      "the folder misspells the name the file carries, so the film binds");
    assert.equal(h.store.suggestions["Sherlock Holomes"], undefined);
  } finally { await h.close(); }
});

test("a malformed scan state is copied aside and starts idle", async () => {
  const h = await harness();
  try {
    const file = path.join(h.dataDir, "library-scan.json");
    await writeFile(file, "{broken");
    await h.scan.load();
    assert.equal(h.scan.snapshot().status, "idle", "a state that cannot be parsed starts idle");
    const damaged = (await readdir(h.dataDir)).filter((name) => name.startsWith("library-scan.json.damaged-"));
    assert.equal(damaged.length, 1, "the original bytes are copied aside");
    assert.equal(await readFile(path.join(h.dataDir, damaged[0]!), "utf8"), "{broken");
  } finally { await h.close(); }
});

test("a damaged scan state that cannot be copied aside is never written over", async () => {
  const h = await harness({ preserveDamaged: async () => { throw Object.assign(new Error("read-only"), { code: "EROFS" }); } });
  try {
    const file = path.join(h.dataDir, "library-scan.json");
    await writeFile(file, "{broken");
    await h.scan.load();
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    await h.scan.stop();
    assert.equal(await readFile(file, "utf8"), "{broken", "the only copy of the bytes is still there");
  } finally { await h.close(); }
});

const splitFolder = (folder: string): TitleUnit[] => ["Dune.1984.mkv", "Dune.2021.mkv"].map((name) => {
  const key = `${folder}/${name}`;
  return { key, kind: "movie", relative: key, sampleFiles: [key], splitFolder: true };
});

test("only the folders a run covers lose the match they had before they were split", async () => {
  const units = [movie("lib_aaaaaaaa/Heat"), ...splitFolder("lib_aaaaaaaa/Dune")];
  const h = await harness({ units: async () => units });
  try {
    h.store.meta["lib_aaaaaaaa/Dune"] = { type: "movie", id: "tt-dune", source: "scan", locked: false };
    await h.scan.start({ path: "lib_aaaaaaaa/Heat" });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta["lib_aaaaaaaa/Dune"]?.id, "tt-dune");
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.meta["lib_aaaaaaaa/Dune"], undefined);
  } finally { await h.close(); }
});

test("a walk that could not read everything moves no decision", async () => {
  const whole = new Set<string>();
  const h = await harness({
    units: async () => splitFolder("lib_aaaaaaaa/Dune"),
    readWhole: async () => whole,
    search: async () => [],
  });
  try {
    const dismissed = scanMiss("movie", "2026-01-01T00:00:00.000Z", true);
    h.store.suggestions["lib_aaaaaaaa/Dune"] = dismissed;
    await h.scan.start();
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.deepEqual(h.store.suggestions["lib_aaaaaaaa/Dune"], dismissed);
    whole.add("lib_aaaaaaaa");
    await h.scan.start({ force: true });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.suggestions["lib_aaaaaaaa/Dune"], undefined);
    assert.equal(h.store.suggestions["lib_aaaaaaaa/Dune/Dune.1984.mkv"]?.reopened, true);
  } finally { await h.close(); }
});

test("a correction that names the bound title by its TMDB id is no correction", async () => {
  const key = "lib_aaaaaaaa/Heat";
  const file = `${key}/Heat {tmdb-42}.mkv`;
  const h = await harness({
    units: async () => [{ key, kind: "movie", relative: key, sampleFiles: [file] }],
    addons: () => [],
    metadata: async () => null,
    nfo: {
      read: async () => undefined,
      resolve: async () => ({ status: "found", item: hit("Heat", "tmdb:42") }),
    } as unknown as LibraryScanOpts["nfo"],
  });
  try {
    h.store.meta[key] = { type: "movie", id: "tt1234567", tmdbId: "tmdb:42", source: "scan", locked: false, name: "Heat" };
    await h.scan.start({ libraryId: "lib_aaaaaaaa", recheckScanBindings: true });
    await waitFor(() => h.scan.snapshot().status === "completed");
    assert.equal(h.store.suggestions[key], undefined);
  } finally { await h.close(); }
});

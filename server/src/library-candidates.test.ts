import assert from "node:assert/strict";
import test from "node:test";
import { LibraryCandidates, type LibraryCandidate } from "./library-candidates.js";
import { parseMediaName } from "./library-parse.js";
import { autoAccept, scoreHit } from "./library-match.js";
import type { AddonRecord, MetaItem } from "./types.js";
import type { TmdbConfig } from "./tmdb.js";

const addon = (id: string, name: string, enabled = true): AddonRecord => ({
  key: id, manifestUrl: `https://${id}/manifest.json`, role: "catalog", enabled, globalSearch: false,
  addedAt: "2024-01-01T00:00:00.000Z", manifest: { id, name, version: "1", resources: ["catalog"], catalogs: [] },
  downloadSettings: { movie: { subfolder: "", layout: "structured" }, series: { subfolder: "", layout: "structured" } },
});

const cinemeta = addon("com.linvo.cinemeta", "Cinemeta");
const pornhub = addon("org.pornhub", "Pornhub");

const meta = (over: Partial<MetaItem> & { id: string; name: string }): MetaItem => ({ type: "movie", ...over });

const config: TmdbConfig = { apiKey: "key", language: "en" };

interface Calls {
  tmdb: string[];
  tmdbYears: Array<number | undefined>;
  tmdbLanguages: string[];
  cinemeta: string[];
  external: number[];
  gallery: string[];
  logs: Array<{ level: string; message: string; fields: Record<string, unknown> }>;
}

const service = (options: {
  tmdb?: TmdbConfig | undefined;
  addons?: AddonRecord[];
  tmdbItems?: (query: string, year?: number, language?: string) => MetaItem[];
  cinemetaItems?: (query: string, kind: string) => MetaItem[];
  externalId?: string | null | ((kind: string, id: number) => string | null);
  externalIdFails?: boolean;
  gallery?: Array<{ url: string; kind: "poster" | "background" | "logo" }>;
  throwTmdb?: boolean;
  failTmdbLanguage?: string;
  refuseTmdb?: boolean;
  throwCinemeta?: boolean;
} = {}) => {
  const calls: Calls = { tmdb: [], tmdbYears: [], tmdbLanguages: [], cinemeta: [], external: [], gallery: [], logs: [] };
  const candidates = new LibraryCandidates({
    tmdb: () => options.tmdb,
    addons: () => options.addons ?? [cinemeta, pornhub],
    searchTmdb: async (_kind, query, tmdbConfig: TmdbConfig, year?: number, outcome?: { failed: boolean; refused?: boolean }) => {
      calls.tmdb.push(query);
      calls.tmdbYears.push(year);
      calls.tmdbLanguages.push(tmdbConfig.language);
      if (options.throwTmdb || options.failTmdbLanguage === tmdbConfig.language) throw new Error(`TMDB is down for ${query}`);
      if (options.refuseTmdb) {
        if (outcome) {
          outcome.failed = true;
          outcome.refused = true;
        }
        return [];
      }
      return options.tmdbItems?.(query, year, tmdbConfig.language) ?? [];
    },
    searchCinemeta: async (_addons, query, kind) => {
      calls.cinemeta.push(query);
      if (options.throwCinemeta) throw new Error(`Cinemeta is down for ${query}`);
      return options.cinemetaItems?.(query, kind) ?? [];
    },
    externalId: async (_kind, id) => {
      calls.external.push(id);
      if (options.externalIdFails) return { status: "failed" };
      const imdb = typeof options.externalId === "function" ? options.externalId("movie", id) : options.externalId;
      return imdb ? { status: "found", imdb } : { status: "none" };
    },
    gallery: async (_kind, id) => { calls.gallery.push(id); return options.gallery ?? []; },
    log: (level, message, fields) => { calls.logs.push({ level, message, fields: fields ?? {} }); },
  });
  return { candidates, calls };
};

test("a configured TMDB key takes the title search, and Cinemeta is not asked", async () => {
  const { candidates, calls } = service({
    tmdb: config,
    tmdbItems: () => [meta({ id: "tmdb:1", name: "Flashdance", releaseInfo: "1983" })],
    cinemetaItems: () => [meta({ id: "tt0085549", name: "Flashdance" })],
  });
  const found = await candidates.searchLibraryCandidates("Flashdance", "movie", 1983, "cs");
  assert.deepEqual(found.map((entry) => [entry.provider, entry.item.id]), [["tmdb", "tmdb:1"]]);
  assert.deepEqual(calls.tmdb, ["Flashdance"]);
  assert.deepEqual(calls.cinemeta, [], "the fallback is not asked when the first provider answered");
});

test("an addon that is neither TMDB nor Cinemeta is never searched", async () => {
  // The row a scan bound "Flashdance" to came from a catalogue addon. It is not a candidate
  // any more: only Cinemeta may answer when TMDB has no key.
  const { candidates, calls } = service({
    cinemetaItems: (query) => [meta({ id: `tt-${query}`, name: query })],
  });
  const found = await candidates.searchLibraryCandidates("Flashdance", "movie", undefined, "en");
  assert.deepEqual(found.map((entry) => entry.provider), ["cinemeta"]);
  assert.equal(calls.cinemeta.length, 1);
  assert.deepEqual(calls.tmdb, []);
});

test("a TMDB answer with nothing plausible falls through to Cinemeta", async () => {
  const { candidates, calls } = service({
    tmdb: config,
    tmdbItems: () => [meta({ id: "tmdb:77", name: "Something else entirely" })],
    cinemetaItems: () => [meta({ id: "tt0085549", name: "Flashdance", releaseInfo: "1983" })],
  });
  const found = await candidates.searchLibraryCandidates("Flashdance", "movie", 1983, "en");
  assert.deepEqual(found.map((entry) => [entry.provider, entry.item.id]), [["cinemeta", "tt0085549"]]);
  assert.deepEqual(calls.cinemeta, ["Flashdance"]);
});

test("a refused or broken TMDB search falls through to Cinemeta without logging the key", async () => {
  const refused = service({ tmdb: config, throwTmdb: true, cinemetaItems: () => [meta({ id: "tt1", name: "Flashdance" })] });
  const found = await refused.candidates.searchLibraryCandidates("Flashdance", "movie", undefined, "en");
  assert.deepEqual(found.map((entry) => entry.item.id), ["tt1"]);
  assert.equal(JSON.stringify(refused.calls.logs).includes("key"), false);

  const empty = service({ tmdb: config, tmdbItems: () => [], cinemetaItems: () => [] });
  assert.deepEqual(await empty.candidates.searchLibraryCandidates("Flashdance", "movie", undefined, "en"), []);
});

test("a Cinemeta failure is reported and answers nothing rather than throwing", async () => {
  const { candidates, calls } = service({ throwCinemeta: true });
  assert.deepEqual(await candidates.searchLibraryCandidates("Flashdance", "movie", undefined, "en"), []);
  assert.equal(calls.logs.some((entry) => entry.level === "WARN" && entry.message.includes("Cinemeta")), true);
});

test("a missing Cinemeta addon is not an error, it is an empty list", async () => {
  const { candidates } = service({ addons: [pornhub], cinemetaItems: () => [meta({ id: "tt1", name: "Flashdance" })] });
  assert.deepEqual(await candidates.searchLibraryCandidates("Flashdance", "movie", undefined, "en"), []);
});

test("a disabled Cinemeta addon is not asked", async () => {
  const { candidates, calls } = service({ addons: [addon("com.linvo.cinemeta", "Cinemeta", false)], cinemetaItems: () => [meta({ id: "tt1", name: "x" })] });
  assert.deepEqual(await candidates.searchLibraryCandidates("Flashdance", "movie", undefined, "en"), []);
  assert.deepEqual(calls.cinemeta, []);
});

test("the chosen candidate becomes an IMDb id when TMDB has one, and keeps its TMDB id when it has not", async () => {
  const resolved = service({ tmdb: config, externalId: "tt0085549" });
  const candidate: LibraryCandidate = { item: meta({ id: "tmdb:1", name: "Flashdance" }), provider: "tmdb" };
  const chosen = await resolved.candidates.resolveSelected(candidate, "movie", "en");
  assert.equal(chosen.id, "tt0085549");
  assert.equal(chosen.tmdbId, "tmdb:1");
  assert.deepEqual(resolved.calls.external, [1]);

  const absent = service({ tmdb: config, externalId: null });
  assert.equal((await absent.candidates.resolveSelected(candidate, "movie", "en")).id, "tmdb:1");
  assert.equal((await absent.candidates.resolveSelected({ ...candidate, provider: "cinemeta" }, "movie", "en")).id, "tmdb:1");
  assert.deepEqual(absent.calls.external, [1], "the resolution is asked only for a TMDB candidate");
});

test("an identity that did not come is told from one that does not exist", async () => {
  const candidate: LibraryCandidate = { item: meta({ id: "tmdb:1", name: "Flashdance" }), provider: "tmdb" };
  for (const externalIdFails of [false, true]) {
    const outcome = { failed: false };
    const chosen = await service({ tmdb: config, externalId: null, externalIdFails }).candidates.resolveSelected(candidate, "movie", "en", outcome);
    assert.equal(chosen.id, "tmdb:1");
    assert.equal(outcome.failed, externalIdFails);
  }
});

test("alternate artwork is asked for the chosen candidate only, and never without TMDB", async () => {
  const { candidates, calls } = service({
    tmdb: config,
    gallery: [{ url: "https://image.tmdb.org/t/p/w500/alt.jpg", kind: "poster" }],
  });
  const candidate: LibraryCandidate = { item: meta({ id: "tmdb:1", name: "Flashdance" }), provider: "tmdb" };
  assert.deepEqual(await candidates.galleryOf(candidate, "movie", "en"), [{ url: "https://image.tmdb.org/t/p/w500/alt.jpg", kind: "poster" }]);
  assert.deepEqual(calls.gallery, ["tmdb:1"]);
  assert.deepEqual(await candidates.galleryOf({ ...candidate, provider: "cinemeta" }, "movie", "en"), []);

  const keyless = service({ gallery: [{ url: "https://image.tmdb.org/t/p/w500/alt.jpg", kind: "poster" }] });
  assert.deepEqual(await keyless.candidates.galleryOf(candidate, "movie", "en"), []);
});

test("an empty query is answered without reaching any provider", async () => {
  const { candidates, calls } = service({ tmdb: config });
  assert.deepEqual(await candidates.searchLibraryCandidates("   ", "movie", undefined, "en"), []);
  assert.deepEqual(calls.tmdb, []);
  assert.deepEqual(calls.cinemeta, []);
});

test("a candidate keeps its original title so a localized file can meet it", async () => {
  const { candidates } = service({
    tmdb: config,
    tmdbItems: () => [meta({ id: "tmdb:9", name: "Sedm statečných", originalTitle: "Sirotčinec" })],
  });
  const found = await candidates.searchLibraryCandidates("Sirotčinec", "movie", undefined, "cs");
  assert.equal(found.length, 1);
  assert.equal(found[0]!.item.originalTitle, "Sirotčinec");
});

test("a TMDB hit with no title evidence falls through to the trusted Cinemeta", async () => {
  const { candidates, calls } = service({
    tmdb: config,
    // WALL-E shares a word with this title and nothing else; it is not evidence.
    tmdbItems: () => [meta({ id: "tmdb:1", name: "Eton Wall Game", releaseInfo: "2017" })],
    cinemetaItems: () => [meta({ id: "tt0910970", name: "WALL-E", releaseInfo: "2008" })],
  });
  const found = await candidates.searchLibraryCandidates("WALL-E", "movie", undefined, "en");
  assert.deepEqual(found.map((entry) => [entry.provider, entry.item.id]), [["cinemeta", "tt0910970"]]);
  assert.deepEqual(calls.cinemeta, ["WALL-E"], "the weak TMDB row permits the trusted fallback");
});

test("a low-scoring first query asks TMDB again in the title's other forms", async () => {
  const { candidates, calls } = service({ tmdb: config, tmdbItems: () => [] });
  await candidates.searchLibraryCandidates("Alita - Bojový Anděl", "movie", undefined, "en");
  assert.deepEqual(calls.tmdb, ["Alita", "Alita - Bojový Anděl", "Bojový Anděl"], "each useful form is searched in turn");
});

test("a first query that already names the title well is not asked again", async () => {
  const { candidates, calls } = service({
    tmdb: config,
    tmdbItems: (query) => (query === "Alita" ? [meta({ id: "tmdb:1", name: "Alita - Bojový Anděl" })] : []),
  });
  const found = await candidates.searchLibraryCandidates("Alita - Bojový Anděl", "movie", undefined, "en");
  assert.deepEqual(calls.tmdb, ["Alita"], "a confident first answer needs no second question");
  assert.deepEqual(found.map((entry) => entry.item.id), ["tmdb:1"]);
});

test("a year the file states narrows the search, and is dropped when it names nothing", async () => {
  const { candidates, calls } = service({
    tmdb: config,
    // The year the folder wrote down leads nowhere; the name without it finds the film.
    tmdbItems: (_query, year) => (year == null ? [meta({ id: "tmdb:1", name: "Flashdance", releaseInfo: "1983" })] : []),
  });
  const found = await candidates.searchLibraryCandidates("Flashdance", "movie", 1983, "en");
  assert.deepEqual(calls.tmdb, ["Flashdance", "Flashdance"], "the same question is asked again without the year");
  assert.deepEqual(calls.tmdbYears, [1983, undefined]);
  assert.deepEqual(found.map((entry) => entry.item.id), ["tmdb:1"]);
});

test("a year-scoped answer that names the title well is not asked again", async () => {
  const { candidates, calls } = service({
    tmdb: config,
    tmdbItems: (_query, year) => (year === 1983 ? [meta({ id: "tmdb:1", name: "Flashdance", releaseInfo: "1983" })] : []),
  });
  const found = await candidates.searchLibraryCandidates("Flashdance", "movie", 1983, "en");
  assert.deepEqual(calls.tmdb, ["Flashdance"], "a confident answer with the year needs no second question");
  assert.deepEqual(calls.tmdbYears, [1983]);
  assert.deepEqual(found.map((entry) => entry.item.id), ["tmdb:1"]);
});

test("a name the caller kept beside the title is searched after the title's own forms", async () => {
  const { candidates, calls } = service({
    tmdb: config,
    tmdbItems: (query) => (query === "Sherlock Holmes" ? [meta({ id: "tmdb:1", name: "Sherlock Holmes", releaseInfo: "2009" })] : []),
  });
  const found = await candidates.searchLibraryCandidates("Sherlock Holomes", "movie", undefined, "en", ["Sherlock Holmes"]);
  assert.deepEqual(calls.tmdb, ["Sherlock Holomes", "Sherlock Holmes"], "the file's own name is the last question asked");
  assert.deepEqual(found.map((entry) => entry.item.id), ["tmdb:1"]);
});

test("the candidates come back best-scored first, ties in the provider's order", async () => {
  const { candidates } = service({
    tmdb: config,
    tmdbItems: () => [
      meta({ id: "tmdb:1", name: "Flashdance", releaseInfo: "2030" }),
      meta({ id: "tmdb:2", name: "Flashdance", releaseInfo: "1983" }),
    ],
  });
  const found = await candidates.searchLibraryCandidates("Flashdance", "movie", 1983, "en");
  assert.deepEqual(found.map((entry) => entry.item.id), ["tmdb:2", "tmdb:1"], "the year that agrees ranks first");

  const tied = service({
    tmdb: config,
    tmdbItems: () => [
      meta({ id: "tmdb:a", name: "Flashdance", releaseInfo: "1983" }),
      meta({ id: "tmdb:b", name: "Flashdance", releaseInfo: "1983" }),
    ],
  });
  const same = await tied.candidates.searchLibraryCandidates("Flashdance", "movie", 1983, "en");
  assert.deepEqual(same.map((entry) => entry.item.id), ["tmdb:a", "tmdb:b"], "a tie keeps the order the provider gave");
});

test("a caller that asks is told which searches failed, and can keep its query out of the log", async () => {
  const run = async (options: Parameters<typeof service>[0], quiet = false) => {
    const { candidates, calls } = service(options);
    const outcome = { failed: false };
    const found = await candidates.searchLibraryCandidates("Private words", "movie", undefined, "en", [], { outcome, quiet });
    return { failed: outcome.failed, found: found.length, logs: JSON.stringify(calls.logs) };
  };
  assert.equal((await run({ tmdb: config })).failed, false, "an empty answer is an answer");
  assert.equal((await run({ tmdb: config, throwTmdb: true })).failed, true, "although Cinemeta did answer");
  assert.equal((await run({ throwCinemeta: true })).failed, true);
  for (const options of [{ tmdb: config }, { tmdb: config, throwTmdb: true, throwCinemeta: true }, { addons: [] }]) {
    assert.doesNotMatch((await run(options, true)).logs, /Private/);
  }
});

test("a refused TMDB key is not a failed search when Cinemeta answers", async () => {
  const { candidates } = service({
    tmdb: config,
    refuseTmdb: true,
    cinemetaItems: () => [meta({ id: "tt0085549", name: "Flashdance", releaseInfo: "1983" })],
  });
  const outcome: { failed: boolean; refused?: boolean } = { failed: false };
  const found = await candidates.searchLibraryCandidates("Flashdance", "movie", undefined, "en", [], { outcome });
  assert.deepEqual(found.map((entry) => entry.item.id), ["tt0085549"]);
  assert.equal(outcome.refused, true);
  assert.equal(outcome.failed, false);
});

test("an already parsed name is searched as its readings, not parsed again from the query", async () => {
  const { candidates, calls } = service({ tmdb: config });
  const parsed = parseMediaName("Wonder Woman 1984");
  await candidates.searchLibraryCandidates("ignored typed words", "movie", 2017, "en", [], { parsed });
  assert.deepEqual(calls.tmdb, ["Wonder Woman", "Wonder Woman", "Wonder Woman 1984"]);
  assert.deepEqual(calls.tmdbYears, [1984, undefined, undefined]);
  assert.equal(calls.tmdb.some((query) => query.includes("ignored")), false);
});

test("the year-title query is the one extra query, and a useful earlier answer stops it", async () => {
  const parsed = parseMediaName("Wonder Woman 1984");
  const empty = service({ tmdb: config });
  await empty.candidates.searchLibraryCandidates("Wonder Woman 1984", "movie", 1984, "en", [], { parsed });
  assert.deepEqual(empty.calls.tmdb, ["Wonder Woman", "Wonder Woman", "Wonder Woman 1984"],
    "the pre-existing year filter and retry remain, followed by one year-title reading");

  const found = service({
    tmdb: config,
    tmdbItems: (query) => query === "Wonder Woman"
      ? [meta({ id: "tmdb:1", name: "Wonder Woman 1984", releaseInfo: "2020" })]
      : [],
  });
  await found.candidates.searchLibraryCandidates("Wonder Woman 1984", "movie", 1984, "en", [], { parsed });
  assert.deepEqual(found.calls.tmdb, ["Wonder Woman"], "an exact year-title answer needs no second query");
});

test("a typed query applies its separate year without changing the parsed name", async () => {
  const { candidates, calls } = service({ tmdb: config });
  await candidates.searchLibraryCandidates("Wonder Woman 1984", "movie", 2020, "en");
  assert.deepEqual(calls.tmdb, ["Wonder Woman 1984", "Wonder Woman 1984"]);
  assert.deepEqual(calls.tmdbYears, [2020, undefined]);
});

test("a film named by a year reaches the provider as that title and its separate year", async () => {
  const { candidates, calls } = service({
    tmdb: config,
    tmdbItems: () => [meta({ id: "tmdb:1917", name: "1917", releaseInfo: "2019" })],
  });
  const parsed = parseMediaName("1917 (2019)");
  await candidates.searchLibraryCandidates("1917", "movie", 2019, "en", [], { parsed });
  assert.deepEqual(calls.tmdb, ["1917"]);
  assert.deepEqual(calls.tmdbYears, [2019]);
});

test("English names distinguish a well-known film from an exactly named namesake", async () => {
  const { candidates, calls } = service({
    tmdb: config,
    tmdbItems: (query, _year, language) => query !== "Parasite" ? [] : language === "en-US"
      ? [meta({
        id: "tmdb:762504", name: "Parasite", originalTitle: "기생충", releaseInfo: "2019", voteCount: 19_000,
      })]
      : [
        meta({ id: "tmdb:762504", name: "Parazit", originalTitle: "기생충", releaseInfo: "2019", voteCount: 19_000 }),
        meta({ id: "tmdb:11541", name: "Parasite", originalTitle: "Parasite", releaseInfo: "1982", voteCount: 200 }),
      ],
  });
  const parsed = parseMediaName("Parasite");
  const found = await candidates.searchLibraryCandidates("Parasite", "movie", undefined, "cs", [], { parsed });
  assert.deepEqual(calls.tmdbLanguages, ["cs", "en-US"], "one English question follows the localized answer");
  assert.deepEqual(calls.tmdb, ["Parasite", "Parasite"]);
  assert.deepEqual(calls.tmdbYears, [undefined, undefined]);
  assert.equal(found.find((entry) => entry.item.id === "tmdb:762504")?.item.name, "Parazit", "the shown name stays localized");
  assert.equal(found.find((entry) => entry.item.id === "tmdb:762504")?.item.englishTitle, "Parasite");
  assert.equal(found.find((entry) => entry.item.id === "tmdb:11541")?.item.englishTitle, undefined);
  assert.equal(autoAccept(found.map((entry) => scoreHit(parsed, entry.item, "movie")))?.item.id, "tmdb:762504");
});

test("an English dictionary name is added to the localized result without adding other films", async () => {
  const { candidates, calls } = service({
    tmdb: config,
    tmdbItems: (_query, _year, language) => language === "en-US"
      ? [
        meta({ id: "tmdb:129", name: "Spirited Away", originalTitle: "千と千尋の神隠し", voteCount: 16_000 }),
        meta({ id: "tmdb:999", name: "Only in English", voteCount: 16_000 }),
      ]
      : [meta({ id: "tmdb:129", name: "Cesta do fantazie", originalTitle: "千と千尋の神隠し", voteCount: 16_000 })],
  });
  const found = await candidates.searchLibraryCandidates("Spirited Away", "movie", undefined, "cs");
  assert.deepEqual(calls.tmdbLanguages, ["cs", "en-US"]);
  assert.equal(found.length, 1, "the English-only identity is ignored");
  assert.equal(found[0]!.item.englishTitle, "Spirited Away");
  assert.equal(found[0]!.item.name, "Cesta do fantazie");
});

test("an exact year-bearing match, an English configuration, and an empty answer skip the English request", async () => {
  const exact = service({
    tmdb: config,
    tmdbItems: (query) => [meta({ id: "tmdb:950", name: "Heat", originalTitle: "Heat", releaseInfo: "1995", voteCount: 10_000 })],
  });
  await exact.candidates.searchLibraryCandidates("Heat 1995", "movie", undefined, "cs");
  assert.deepEqual(exact.calls.tmdbLanguages, ["cs"]);

  const english = service({
    tmdb: config,
    tmdbItems: () => [meta({ id: "tmdb:129", name: "Cesta do fantazie", voteCount: 16_000 })],
  });
  await english.candidates.searchLibraryCandidates("Spirited Away", "movie", undefined, "en");
  assert.deepEqual(english.calls.tmdbLanguages, ["en"]);

  const empty = service({ tmdb: config, tmdbItems: () => [] });
  await empty.candidates.searchLibraryCandidates("Parasite", "movie", undefined, "cs");
  assert.deepEqual(empty.calls.tmdbLanguages, ["cs"]);
});

test("a failed English request marks the search failed and leaves the candidates unchanged", async () => {
  const { candidates, calls } = service({
    tmdb: config,
    failTmdbLanguage: "en-US",
    tmdbItems: () => [
      meta({ id: "tmdb:762504", name: "Parazit", originalTitle: "기생충", releaseInfo: "2019", voteCount: 19_000 }),
      meta({ id: "tmdb:11541", name: "Parasite", originalTitle: "Parasite", releaseInfo: "1982", voteCount: 200 }),
    ],
  });
  const outcome: { failed: boolean; refused?: boolean } = { failed: false };
  const found = await candidates.searchLibraryCandidates("Parasite", "movie", undefined, "cs", [], { outcome });
  assert.deepEqual(calls.tmdbLanguages, ["cs", "en-US"]);
  assert.equal(outcome.failed, true);
  assert.deepEqual(found.map((entry) => entry.item.id).sort(), ["tmdb:11541", "tmdb:762504"],
    "the failed answer neither adds nor removes a candidate");
  assert.equal(found.some((entry) => entry.item.englishTitle), false);
});

test("an English sequel name supplies the part the localized name hides", async () => {
  const { candidates } = service({
    tmdb: config,
    tmdbItems: (_query, _year, language) => [meta({
      id: "tmdb:693134",
      name: language === "en-US" ? "Dune: Part Two" : "Duna: Část druhá",
      originalTitle: "Duna: Část druhá",
      releaseInfo: "2024",
      voteCount: 12_000,
    })],
  });
  const parsed = parseMediaName("Dune Part Two");
  const found = await candidates.searchLibraryCandidates("Dune Part Two", "movie", undefined, "cs", [], { parsed });
  assert.equal(found[0]!.item.englishTitle, "Dune: Part Two");
  const hit = scoreHit(parsed, found[0]!.item, "movie");
  assert.equal(hit.partConflict, undefined);
  assert.equal(autoAccept([hit])?.item.id, "tmdb:693134");
});

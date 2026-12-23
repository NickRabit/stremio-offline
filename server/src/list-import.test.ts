import assert from "node:assert/strict";
import test from "node:test";
import type { FetchLike } from "./debrid.js";
import { parseCsv } from "./csv.js";
import { detectListFile, matchListFile, readListFile } from "./list-import.js";
import type { TmdbConfig } from "./tmdb.js";

const tmdb: TmdbConfig = { apiKey: "secret", language: "en" };
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

test("IMDb export detection maps only the supported title types", async () => {
  const rows = parseCsv([
    "Position,Const,Title,Year,Title Type",
    "1,tt0000001,Movie,2020,Movie",
    "2,tt0000002,Show,2021,TV Series",
    "3,tt0000003,Episode,2022,TV Episode",
    "4,nope,Game,2023,Video Game",
    "5,tt0000005,Short,2024,TV Short",
  ].join("\n"));
  const file = detectListFile(rows);
  assert.equal(file?.format, "imdb");
  const result = await matchListFile(file!, { signal: new AbortController().signal });
  assert.deepEqual(result.items.map(({ titleId, type }) => ({ titleId, type })), [
    { titleId: "tt0000001", type: "movie" },
    { titleId: "tt0000002", type: "series" },
    { titleId: "tt0000005", type: "movie" },
  ]);
  assert.equal(result.skipped, 2);
  assert.equal(result.items[0]?.poster, "https://images.metahub.space/poster/small/tt0000001/img");
});

test("Letterboxd list export detection takes the list name and items after the blank line", async () => {
  const rows = parseCsv([
    "Letterboxd list export",
    "Date,Name,Tags,URL,Description",
    "2026-01-01,Weekend,,https://letterboxd.com/ada/list/weekend/,Three films",
    "",
    "Position,Name,Year,URL,Description",
    "1,Heat,1995,https://letterboxd.com/film/heat/,",
  ].join("\r\n"));
  const file = detectListFile(rows);
  assert.deepEqual(file && { format: file.format, name: file.name, data: file.data }, {
    format: "letterboxd",
    name: "Weekend",
    data: [["1", "Heat", "1995", "https://letterboxd.com/film/heat/", ""]],
  });
});

test("Letterboxd watchlist detection reads the ordinary export header", () => {
  const file = detectListFile(parseCsv("Date,Name,Year,Letterboxd URI\n2026-01-01,Heat,1995,https://letterboxd.com/ada/film/heat/\n"));
  assert.equal(file?.format, "letterboxd");
  assert.deepEqual(file?.data, [["2026-01-01", "Heat", "1995", "https://letterboxd.com/ada/film/heat/"]]);
});

const movieFile = detectListFile(parseCsv([
  "Date,Name,Year,Letterboxd URI",
  "2026-01-01,Heat,1995,https://letterboxd.com/film/heat/",
].join("\n")))!;

const tmdbFetch = (
  results: Array<{ id: number; title: string; release_date?: string; poster_path?: string }>,
  external: (id: number) => unknown,
): FetchLike => async (raw) => {
  const url = new URL(raw);
  if (url.pathname.startsWith("/3/search/movie")) return json({ results });
  const match = /^\/3\/movie\/(\d+)\/external_ids$/.exec(url.pathname);
  if (match) return json(external(Number(match[1])));
  throw new Error(`unexpected TMDB request ${url.pathname}`);
};

test("Letterboxd matching uses the exact year and the first matching result", async () => {
  const result = await matchListFile(movieFile, {
    tmdb,
    signal: new AbortController().signal,
    fetchImpl: tmdbFetch([
      { id: 1, title: "Heat", release_date: "1986-01-01" },
      { id: 2, title: "Heat", release_date: "1995-01-01", poster_path: "/heat.jpg" },
    ], () => ({ imdb_id: "tt0113277" })),
  });
  assert.deepEqual(result.items.map(({ titleId, poster }) => ({ titleId, poster })), [
    { titleId: "tt0113277", poster: "https://image.tmdb.org/t/p/w500/heat.jpg" },
  ]);
});

test("Letterboxd matching takes one result without a year and refuses two", async () => {
  const noYear = detectListFile(parseCsv("Date,Name,Year,Letterboxd URI\n2026-01-01,Heat,,x\n"))!;
  const single = await matchListFile(noYear, {
    tmdb,
    signal: new AbortController().signal,
    fetchImpl: tmdbFetch([{ id: 2, title: "Heat", release_date: "1995-01-01" }], () => ({ imdb_id: "tt0113277" })),
  });
  assert.equal(single.items.length, 1);
  const ambiguous = await matchListFile(noYear, {
    tmdb,
    signal: new AbortController().signal,
    fetchImpl: tmdbFetch([
      { id: 2, title: "Heat", release_date: "1995-01-01" },
      { id: 3, title: "Heat", release_date: "1986-01-01" },
    ], () => ({ imdb_id: "tt0113277" })),
  });
  assert.equal(ambiguous.items.length, 0);
  assert.equal(ambiguous.unmatched.length, 1);
});

test("Letterboxd matching leaves none and failed external-id answers unmatched", async () => {
  for (const [index, external] of [
    { status: 200, body: { imdb_id: null } },
    { status: 200, body: {} },
    { status: 500, body: {} },
  ].entries()) {
    const id = 100 + index;
    const result = await matchListFile(movieFile, {
      tmdb,
      signal: new AbortController().signal,
      fetchImpl: async (raw) => {
        const url = new URL(raw);
        if (url.pathname.startsWith("/3/search/movie")) {
          return json({ results: [{ id, title: "Heat", release_date: "1995-01-01" }] });
        }
        return new Response(JSON.stringify(external.body), {
          status: external.status,
          headers: { "content-type": "application/json" },
        });
      },
    });
    assert.equal(result.items.length, 0);
    assert.equal(result.unmatched.length, 1);
  }
});

test("unknown files are refused and imports read at most 1000 rows", async () => {
  assert.equal(detectListFile(parseCsv("Name,Year\nHeat,1995\n")), undefined);
  const header = "Position,Const,Title,Year,Title Type";
  const rows = Array.from({ length: 1002 }, (_, index) => `${index + 1},tt${String(index + 1).padStart(7, "0")},Title ${index},2020,Movie`);
  const file = detectListFile(parseCsv([header, ...rows].join("\n")))!;
  const result = await matchListFile(file, { signal: new AbortController().signal });
  assert.equal(result.items.length, 1000);
  assert.equal(result.skipped, 2);
});

test("an export saved again by a spreadsheet is read with its semicolons or tabs", () => {
  const imdb = "Const;Title;Year;Title Type;IMDb Rating\ntt0000001;One, two;2020;Movie;8,3\n";
  assert.deepEqual(readListFile(imdb)?.data, [["tt0000001", "One, two", "2020", "Movie", "8,3"]]);
  assert.equal(readListFile(imdb.replaceAll(";", "\t"))?.format, "imdb");
  // The first line of a list export names no column, and the blank line comes back padded.
  const list = readListFile([
    "Letterboxd list export v7;;;;",
    "Date;Name;Tags;URL;Description",
    "2024-01-01;Mine;;https://example.com;",
    ";;;;",
    "Position;Name;Year;URL;Description",
    "1;Heat;1995;https://example.com/heat;",
  ].join("\r\n"));
  assert.equal(list?.name, "Mine");
  assert.deepEqual(list?.data[0]?.slice(0, 3), ["1", "Heat", "1995"]);
  assert.equal(readListFile("a;b\n1;2\n"), undefined);
});

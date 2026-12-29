import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { createEpisodeStills, matchEpisodeStill } from "./episode-stills.js";
import { clearTmdbCache, tmdbSeasonStills, type TmdbSeasonStill } from "./tmdb.js";

process.env.LOG_STDOUT = "0";
beforeEach(() => { clearTmdbCache(); });

const day = (number: number) => new Date(Date.UTC(2024, 0, 1 + number * 7)).toISOString();
const listed = (count: number, season = 2, from = 0) => Array.from({ length: count }, (_, index) =>
  ({ id: `tt100:${season}:${index + 1}`, season, episode: index + 1, released: day(from + index), thumbnail: address(season, index + 1) }));
const rows = (count: number, from = 0): TmdbSeasonStill[] => Array.from({ length: count }, (_, index) =>
  ({ episode: index + 1, airDate: day(from + index).slice(0, 10), still: `https://image.tmdb.org/t/p/original/s${from + index}.jpg` }));
const address = (season: number, episode: number) => `https://episodes.metahub.space/tt100/${season}/${episode}/w780.jpg`;

test("an episode of the same season gets its picture, dated or not", () => {
  assert.match(matchEpisodeStill(listed(3), 2, 2, rows(3))!, /s1\.jpg$/);
  assert.match(matchEpisodeStill(listed(3).map(({ released: _, ...video }) => video), 2, 3, rows(3))!, /s2\.jpg$/);
  assert.equal(matchEpisodeStill(listed(3), 2, 2, rows(3).map(({ still: _, ...row }) => row)), undefined);
  assert.equal(matchEpisodeStill(listed(3), 2, 9, rows(3)), undefined);
});

test("a show divided into seasons another way never shows a picture of another episode", () => {
  // Here the season goes on where TMDB starts a new one: the numbers are the same, the episodes are not.
  assert.equal(matchEpisodeStill(listed(4), 2, 1, rows(4, 10)), undefined);
  assert.equal(matchEpisodeStill(listed(6), 2, 2, rows(4, 10)), undefined);
  assert.match(matchEpisodeStill(listed(6), 2, 2, rows(4))!, /s1\.jpg$/, "a season TMDB knows only a part of");
  const undated = listed(6).map(({ released: _, ...video }) => video);
  assert.equal(matchEpisodeStill(undated, 2, 2, rows(4)), undefined, "nothing confirms the number");
});

test("episodes that aired day after day are not told apart by their date", () => {
  const daily = rows(4).map((row, index) => ({ ...row, airDate: `2024-01-0${index + 1}` }));
  const videos = listed(6).map((video, index) => ({ ...video, released: `2024-01-0${index + 1}T12:00:00.000Z` }));
  assert.equal(matchEpisodeStill(videos, 2, 2, daily), undefined);
});

test("a whole season of missing pictures is looked up once, other addresses never", async () => {
  let asked = 0;
  const find = createEpisodeStills({ season: async () => { asked += 1; return rows(3); }, videos: async () => listed(3) });
  const found = await Promise.all([1, 2, 3].map((episode) => find(address(2, episode))));
  assert.deepEqual(found.map((url) => url?.split("/").pop()), ["s0.jpg", "s1.jpg", "s2.jpg"]);
  assert.equal(asked, 1);
  for (const url of ["https://images.metahub.space/poster/small/tt100/img", "https://episodes.metahub.space.example/tt100/2/1/w780.jpg", "nonsense"]) {
    assert.equal(await find(url), undefined);
  }
  assert.equal(asked, 1);
});

test("a list that counts the episodes another way is not trusted", async () => {
  const shifted = listed(3).map((video) => ({ ...video, thumbnail: address(2, video.episode + 1) }));
  assert.equal(await createEpisodeStills({ season: async () => rows(3), videos: async () => shifted })(address(2, 2)), undefined);
  const own = listed(3).map((video) => ({ ...video, thumbnail: "https://pictures.example/1.jpg" }));
  assert.equal(await createEpisodeStills({ season: async () => rows(3), videos: async () => own })(address(2, 2)), undefined);
});

test("without a key, or when a lookup fails, the picture stays missing", async () => {
  assert.equal(await createEpisodeStills({ season: () => undefined, videos: async () => listed(3) })(address(2, 1)), undefined);
  const failing = createEpisodeStills({ season: async () => { throw new Error("no answer"); }, videos: async () => listed(3) });
  assert.equal(await failing(address(2, 1)), undefined);
  assert.equal(await createEpisodeStills({ season: async () => rows(3), videos: async () => undefined })(address(2, 1)), undefined);
});

test("TMDB's own pictures are read, and only a file it names", async () => {
  const answer = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  const stills = await tmdbSeasonStills("tmdb:7", 2, { apiKey: "k", language: "cs" }, async (url) => {
    assert.match(String(url), /\/tv\/7\/season\/2/);
    return answer({ episodes: [
      { episode_number: 1, air_date: "2024-01-01", still_path: "/one.jpg" },
      { episode_number: 2, air_date: null, still_path: null },
      { episode_number: 3, still_path: "@evil.example/x.jpg" },
    ] });
  });
  assert.deepEqual(stills, [
    { episode: 1, airDate: "2024-01-01", still: "https://image.tmdb.org/t/p/original/one.jpg" },
    { episode: 2, airDate: null }, { episode: 3, airDate: null },
  ]);
});

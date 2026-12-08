import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { FetchLike } from "./debrid.js";
import { messageKeyOf } from "./errors.js";
import { mdblistRatings, mdblistPaused, resetMdblistCache } from "./mdblist.js";
import {
  MdblistError,
  mdblistListInfo,
  mdblistListItems,
  mdblistSearchLists,
  parseMdblistListUrl,
} from "./mdblist-lists.js";
import { outbound } from "./outbound.js";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const fresh = (t: TestContext) => {
  resetMdblistCache();
  outbound.closeAfterOutage(0);
  t.after(() => {
    resetMdblistCache();
    outbound.closeAfterOutage(0);
  });
};

const info = (over: Record<string, unknown> = {}) => ({
  id: 12,
  user_name: "ada",
  name: "Weekend",
  slug: "weekend",
  description: "Three films",
  mediatype: "movie",
  items: 3,
  private: false,
  ...over,
});

test("MDBList addresses accept the documented public forms and reject everything else", () => {
  assert.deepEqual(parseMdblistListUrl("https://mdblist.com/lists/ada/weekend"), { user: "ada", slug: "weekend" });
  assert.deepEqual(parseMdblistListUrl("http://www.mdblist.com/lists/ada/weekend/?x=1#top"), { user: "ada", slug: "weekend" });
  assert.deepEqual(parseMdblistListUrl("42"), { id: 42 });
  for (const invalid of [
    "https://example.com/lists/ada/weekend",
    "https://mdblist.com/lists/ada/../weekend",
    "https://mdblist.com/lists/ada/week end",
    "0",
    "-2",
  ]) assert.equal(parseMdblistListUrl(invalid), undefined, invalid);
});

test("MDBList by-name info keeps public movie and show entries and rebuilds their URLs", async (t) => {
  fresh(t);
  const fetchImpl: FetchLike = async () => json([
    info(),
    info({ id: 13, mediatype: "show", slug: "weekend-shows" }),
    info({ id: 14, private: true }),
  ]);
  const lists = await mdblistListInfo({ user: "ada", slug: "weekend" }, "secret", { fetchImpl });
  assert.deepEqual(lists.map(({ id, mediatype, url }) => ({ id, mediatype, url })), [
    { id: 12, mediatype: "movie", url: "https://mdblist.com/lists/ada/weekend" },
    { id: 13, mediatype: "show", url: "https://mdblist.com/lists/ada/weekend-shows" },
  ]);
});

test("MDBList search keeps the first 30 public entries", async (t) => {
  fresh(t);
  const fetchImpl: FetchLike = async (raw) => {
    assert.equal(new URL(raw).searchParams.get("query"), "week end");
    return json(Array.from({ length: 35 }, (_, index) => info({ id: index + 1, slug: `list-${index}` })));
  };
  const lists = await mdblistSearchLists("week end", "secret", { fetchImpl });
  assert.equal(lists.length, 30);
  assert.equal(lists[29]?.id, 30);
});

test("MDBList items keep IMDb titles, rank order, movie tie-breaks and https posters", async (t) => {
  fresh(t);
  let requested = "";
  const fetchImpl: FetchLike = async (raw) => {
    requested = raw;
    return json({
      movies: [
        { mediatype: "movie", imdb_id: "tt0000003", title: "Third", rank: 2, poster: "http://bad/poster.jpg" },
        { mediatype: "movie", imdb_id: "tt0000001", title: "First", rank: 1, poster: "https://images.example/p.jpg" },
      ],
      shows: [
        { mediatype: "show", ids: { imdb: "tt0000002" }, title: "Show", rank: 1 },
        { mediatype: "show", imdb_id: "bad", title: "Ignored", rank: 0 },
      ],
      pagination: { total: 4, has_more: false },
    });
  };
  const result = await mdblistListItems(12, "secret", { fetchImpl });
  assert.deepEqual(result.items.map((item) => item.titleId), ["tt0000001", "tt0000002", "tt0000003"]);
  assert.equal(result.items[0]?.poster, "https://images.example/p.jpg");
  assert.equal(result.items[2]?.poster, undefined);
  assert.equal(result.skipped, 1);
  const url = new URL(requested);
  assert.equal(url.searchParams.get("limit"), "1000");
  assert.equal(url.searchParams.get("append_to_response"), "poster");
});

test("MDBList items truncate at 1000 and report a larger pagination total", async (t) => {
  fresh(t);
  const fetchImpl: FetchLike = async () => json({
    movies: Array.from({ length: 1001 }, (_, index) => ({
      imdb_id: `tt${String(index + 1).padStart(7, "0")}`,
      title: `Title ${index}`,
      rank: index,
    })),
    shows: [],
    pagination: { total: 1001, has_more: false },
  });
  const result = await mdblistListItems(12, "secret", { fetchImpl });
  assert.equal(result.items.length, 1000);
  assert.equal(result.truncated, true);
});

test("MDBList maps 404, quota, 5xx and timeout failures with no key in the error", async (t) => {
  fresh(t);
  await assert.rejects(mdblistListInfo({ id: 1 }, "top-secret", { fetchImpl: async () => json({}, 404) }),
    (error: unknown) => error instanceof MdblistError && error.kind === "notFound");
  await assert.rejects(mdblistListInfo({ id: 1 }, "top-secret", { fetchImpl: async () => json({}, 500) }),
    (error: unknown) => error instanceof MdblistError && error.kind === "unavailable");
  await assert.rejects(mdblistListInfo({ id: 1 }, "top-secret", { fetchImpl: async () => json({}, 429, { "retry-after": "60" }) }),
    (error: unknown) => error instanceof MdblistError
      && error.kind === "quota"
      && messageKeyOf(error) === "err.mdblistQuota"
      && !error.message.includes("top-secret")
      && !String(error.stack).includes("top-secret")
      && mdblistPaused());
  let called = 0;
  assert.deepEqual(await mdblistRatings("movie", { provider: "imdb", value: "tt1" }, "secret", {
    fetchImpl: async () => { called += 1; return json({ ratings: [] }); },
  }), {});
  assert.equal(called, 0);
});

test("an MDBList items timeout is reported unavailable", async (t) => {
  fresh(t);
  await assert.rejects(
    mdblistListItems(1, "secret", { fetchImpl: async () => { throw new DOMException("timed out", "TimeoutError"); } }),
    (error: unknown) => error instanceof MdblistError && error.kind === "unavailable",
  );
});

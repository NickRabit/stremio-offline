import assert from "node:assert/strict";
import { test } from "node:test";
import type { LiveTitle } from "./messages.js";
import { nextTitle, ownTitle, type PartyTitleDeps, type PartyViewer } from "./party-title.js";

const adult: PartyViewer = { id: "a", role: "user", catalogue: true, language: "en" };
const child: PartyViewer = { ...adult, id: "c", catalogue: false };
const show = { id: "tt1", type: "series", name: "Long Lane", poster: "/api/image/1", videos: [
  { season: 0, episode: 1, title: "Special" }, { season: 1, episode: 2, title: "Two" }, { season: 1, episode: 1, title: "One" }, { season: 2, episode: 1 },
] };
const deps = (over: Partial<PartyTitleDeps> = {}): PartyTitleDeps => ({
  meta: async (_type, id) => id === "tt1" ? show : null,
  file: async (value) => { if (value.startsWith("secret/")) throw new Error("hidden"); return value; },
  fileName: () => undefined,
  nextFile: async () => undefined,
  copies: async () => [],
  remote: async (_library, item) => { if (item !== "1") throw new Error("no grant"); return { name: "Remote" }; },
  ...over,
});
const episode = (season: number, number: number): LiveTitle => ({ kind: "title", type: "series", id: "tt1", season, episode: number });

test("a title needs the very episode, not only its series", async () => {
  assert.deepEqual(await ownTitle(deps(), adult, episode(1, 2)), { title: episode(1, 2), name: "Long Lane", episode: "S1 · E2 · Two", poster: "/api/image/1" });
  assert.equal(await ownTitle(deps(), adult, episode(1, 9)), undefined);
  assert.equal(await ownTitle(deps(), adult, { kind: "title", type: "movie", id: "tt9" }), undefined);
});

test("without the catalogue a title is the account's own copy or nothing", async () => {
  const asked: string[] = [];
  const held = deps({ copies: async (_type, id, viewer) => { asked.push(`${viewer.id} ${id}`); return [{ path: "Shows/Long Lane 1x02.mkv" }]; } });
  assert.deepEqual(await ownTitle(held, child, episode(1, 2)), { title: { kind: "file", path: "Shows/Long Lane 1x02.mkv" }, name: "Long Lane 1x02" });
  assert.deepEqual(asked, ["c tt1:1:2"]);
  assert.equal(await ownTitle(deps(), child, episode(1, 2)), undefined);
});

test("a file and a media-server item open only for an account that may see them", async () => {
  assert.equal((await ownTitle(deps(), adult, { kind: "file", path: "Films/Heat.mkv" }))?.name, "Heat");
  assert.equal(await ownTitle(deps(), adult, { kind: "file", path: "secret/Heat.mkv" }), undefined);
  assert.equal((await ownTitle(deps(), adult, { kind: "remote", libraryId: "rlib", itemId: "1" }))?.name, "Remote");
  assert.equal(await ownTitle(deps(), adult, { kind: "remote", libraryId: "rlib", itemId: "2" }), undefined);
});

test("the next episode goes on in the next season and never into the specials", async () => {
  assert.deepEqual(await nextTitle(deps(), adult, episode(1, 2)), { title: episode(2, 1), name: "S2 · E1" });
  assert.deepEqual((await nextTitle(deps(), adult, episode(1, 1)))?.name, "S1 · E2 · Two");
  assert.equal(await nextTitle(deps(), adult, episode(2, 1)), undefined);
  assert.equal(await nextTitle(deps(), adult, { kind: "title", type: "movie", id: "tt1" }), undefined);
});

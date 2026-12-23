import assert from "node:assert/strict";
import { test } from "node:test";
import type { LiveTitle } from "./messages.js";
import { besides, nextTitle, ownForAll, ownTitle, underOneSetOfRights, type PartyTitleDeps, type PartyViewer } from "./party-title.js";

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
  assert.deepEqual(await nextTitle(deps(), adult, episode(1, 2)), episode(2, 1));
  assert.deepEqual(await nextTitle(deps(), adult, episode(1, 1)), episode(1, 2));
  assert.equal(await nextTitle(deps(), adult, episode(2, 1)), undefined);
  assert.equal(await nextTitle(deps(), adult, { kind: "title", type: "movie", id: "tt1" }), undefined);
});

test("who does not lead the party may go only to the part before or after", async () => {
  const files = ["Films/A.mkv", "Films/B.mkv", "Films/C.mkv", "Show/Season 1/2.mkv", "Show/Season 2/1.mkv"];
  const held = deps({ nextFile: async (value) => value === "Films/C.mkv" ? undefined : files[files.indexOf(value) + 1] });
  const file = (path: string): LiveTitle => ({ kind: "file", path });
  assert.equal(await besides(held, adult, file("Films/A.mkv"), file("Films/B.mkv")), true);
  assert.equal(await besides(held, adult, file("Films/B.mkv"), file("Films/A.mkv")), true);
  assert.equal(await besides(held, adult, file("Films/A.mkv"), file("Films/C.mkv")), false, "another film of the same folder");
  assert.equal(await besides(held, adult, file("Show/Season 1/2.mkv"), file("Show/Season 2/1.mkv")), true, "the next season has a folder of its own");
  assert.equal(await besides(held, adult, episode(1, 1), episode(2, 1)), true);
  assert.equal(await besides(held, adult, episode(1, 1), { kind: "title", type: "movie", id: "tt1" }), false);
});

test("somebody who comes while a new title is checked is checked as well", async () => {
  let people = ["ann"];
  const asked: string[] = [];
  const own = await ownForAll(() => people, () => 1, async (userId) => {
    asked.push(userId);
    people = ["ann", "bob"];
    return userId === "bob" ? undefined : { title: episode(1, 2), name: userId };
  });
  assert.deepEqual(asked, ["ann", "bob"]);
  assert.deepEqual([...own.keys()], ["ann"]);
});

test("an answer found under rights that have changed since does not count", async () => {
  let version = 1;
  const answers = ["old", "new"];
  assert.equal(await underOneSetOfRights(() => version, async () => { if (answers.length === 2) version = 2; return answers.shift(); }), "new");
  assert.equal(await underOneSetOfRights(() => version, async () => { version += 1; return "never settled"; }), undefined);
  assert.equal(await underOneSetOfRights(() => undefined, async () => "signed out"), undefined);
});

test("a right withdrawn while the others are asked takes the answer back", async () => {
  const rights = { ann: 1, bob: 1 };
  const own = await ownForAll(() => ["ann", "bob"], (userId) => rights[userId as "ann" | "bob"], async (userId) => {
    if (userId === "bob") { await new Promise((resolve) => setTimeout(resolve, 5)); rights.ann = 2; }
    return userId === "ann" && rights.ann === 2 ? undefined : { title: episode(1, 2), name: userId };
  });
  assert.deepEqual([...own.keys()], ["bob"]);
});

import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { initLogger } from "./logger.js";
import { SourcePauses } from "./source-pauses.js";
import type { StreamItem } from "./types.js";

process.env.LOG_STDOUT = "0";
await initLogger(await mkdtemp(path.join(os.tmpdir(), "stremio-source-pauses-")));

const file = (name: string, { host = "files.example", addon = "a" } = {}) =>
  ({ url: `https://${host}/${name}.mkv?t=${Math.random()}`, addonKey: addon, addonName: `Addon ${addon}` }) as StreamItem;
const harness = () => {
  const state = { now: 1_000_000, online: true, asked: [] as StreamItem[], answer: async () => false };
  const pauses = new SourcePauses({ now: () => state.now, online: () => state.online, ask: (stream) => { state.asked.push(stream); return state.answer(); } });
  const lose = (count: number, where?: Parameters<typeof file>[1]) => { for (let index = 0; index < count; index += 1) pauses.record(file(`film-${index}`, where), false); };
  const listed = (where?: Parameters<typeof file>[1]) => pauses.offered([file("next", where)]).length === 1;
  return { state, pauses, lose, listed };
};
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a host that gives out none of three files is not offered, and only it", () => {
  const { lose, listed } = harness();
  lose(2);
  assert.equal(listed(), true);
  lose(3);
  assert.equal(listed(), false);
  assert.equal(listed({ addon: "b" }), true, "another addon on the same host");
  assert.equal(listed({ host: "other.example" }), true, "another host of the same addon");
});

test("one file tried again and again is one lost file, whatever its address carries", () => {
  const { pauses, listed } = harness();
  for (let index = 0; index < 5; index += 1) pauses.record(file("same"), false);
  for (let index = 0; index < 5; index += 1) pauses.record({ ...file(""), url: `https://files.example/dl/token-${index}/same.mkv` }, false);
  assert.equal(listed(), true);
});

test("files told apart only by what follows the address are different files", () => {
  const { pauses } = harness();
  const play = (id: number) => ({ ...file(""), url: `https://files.example/play?id=${id}` });
  for (let id = 0; id < 3; id += 1) pauses.record(play(id), false);
  assert.deepEqual(pauses.offered([play(9)]), []);
});

test("a dead provider does not hide another one behind the same addon and host", async () => {
  const { state, pauses } = harness();
  const at = (folder: string, name: string) => ({ ...file(""), url: `https://files.example/config/${folder}/${name}.mkv` });
  for (const name of ["a", "b", "c"]) pauses.record(at("slow", name), false);
  const names = () => pauses.offered([at("slow", "d"), at("fine", "d"), at("fine", "e")]).map((stream) => stream.url!.split("/").at(-2));
  assert.deepEqual(names(), ["fine", "fine"]);
  pauses.record(at("fine", "e"), true);
  assert.deepEqual(names(), ["fine", "fine"], "a file of the other one does not bring it back");
  pauses.record(at("slow", "d"), true);
  assert.deepEqual(names(), ["slow", "fine", "fine"]);
  assert.equal(state.asked.length, 0);
});

test("the server asks for a file that was not lost before, and never without the internet", async () => {
  const { state, pauses, lose } = harness();
  lose(3);
  state.now += 2 * 60_000;
  const next = [file("film-0"), file("new")];
  state.online = false;
  assert.deepEqual(pauses.offered(next), []);
  assert.equal(state.asked.length, 0);
  state.online = true;
  state.answer = async () => { state.online = false; return false; };
  pauses.offered(next);
  assert.equal(state.asked[0], next[1]);
  await settle();
  assert.equal(pauses.diagnostics()[0]!.opensInSeconds, 0, "an outage of our own does not make the pause longer");
});

test("a good answer that came as the internet went away proves nothing", async () => {
  const { state, pauses, lose, listed } = harness();
  lose(3);
  state.now += 2 * 60_000;
  state.answer = async () => { state.online = false; return true; };
  listed();
  await settle();
  assert.equal(pauses.diagnostics().length, 1);
  assert.equal(listed(), false);
});

test("each provider of one addon on one host is counted by itself", () => {
  const { pauses } = harness();
  const at = (folder: string, name: string) => ({ ...file(""), url: `https://files.example/${folder}/${name}.mkv` });
  const names = () => pauses.offered([at("one", "x"), at("two", "x"), at("fine", "x")]).map((stream) => stream.url!.split("/").at(-2));
  for (const name of ["a", "b", "c"]) {
    pauses.record(at("one", name), false);
    pauses.record(at("fine", name), true);
  }
  assert.deepEqual(names(), ["two", "fine"], "one that works does not cover for one that does not");
  for (const name of ["a", "b", "c"]) pauses.record(at("two", name), false);
  assert.deepEqual(names(), ["fine"], "and a second one can be left out as well");
});

test("a pause nobody asks about any more is forgotten", () => {
  const { state, pauses, lose } = harness();
  lose(3);
  state.now += 2 * 60 * 60_000;
  assert.deepEqual(pauses.diagnostics(), []);
});

test("a file that came starts the count again and brings the sources back", () => {
  const { pauses, lose, listed } = harness();
  lose(2);
  pauses.record(file("good"), true);
  lose(2);
  assert.equal(listed(), true);
  lose(3);
  assert.equal(listed(), false);
  pauses.record(file("good"), true);
  assert.equal(listed(), true);
  assert.deepEqual(pauses.diagnostics(), []);
});

test("files lost long ago and files lost without the internet do not count", () => {
  const { state, lose, pauses, listed } = harness();
  lose(2);
  state.now += 31 * 60_000;
  pauses.record(file("later"), false);
  assert.equal(listed(), true);
  state.online = false;
  lose(3);
  assert.equal(listed(), true);
});

test("after the pause the server asks once itself, and nobody is offered the sources before it knows", async () => {
  const { state, lose, listed, pauses } = harness();
  lose(3);
  assert.equal(listed(), false);
  assert.equal(state.asked.length, 0, "not during the pause");
  state.now += 2 * 60_000;
  let answer!: (came: boolean) => void;
  state.answer = () => new Promise((resolve) => { answer = resolve; });
  assert.equal(listed(), false);
  assert.equal(listed(), false);
  assert.equal(state.asked.length, 1);
  answer(false);
  await settle();
  assert.equal(pauses.diagnostics()[0]!.opensInSeconds, 4 * 60, "twice as long");
  state.now += 4 * 60_000;
  assert.equal(listed(), false);
  answer(true);
  await settle();
  assert.equal(listed(), true);
});

test("a file that came while the server was asking wins over a lost answer", async () => {
  const { state, lose, listed, pauses } = harness();
  lose(3);
  state.now += 2 * 60_000;
  let answer!: (came: boolean) => void;
  state.answer = () => new Promise((resolve) => { answer = resolve; });
  listed();
  pauses.record(file("good"), true);
  answer(false);
  await settle();
  assert.equal(listed(), true);
});

test("the pause has a ceiling", async () => {
  const { state, lose, listed, pauses } = harness();
  lose(3);
  for (let round = 0; round < 8; round += 1) { state.now += 15 * 60_000; listed(); await settle(); }
  assert.equal(pauses.diagnostics()[0]!.opensInSeconds, 15 * 60);
});

test("a source without an address of its own is always offered", () => {
  const { pauses, lose } = harness();
  lose(3);
  const others = [{ infoHash: "a".repeat(40), addonKey: "a" }, { url: "file:///films/one.mkv" }, { url: "https://files.example/x.mkv" }] as StreamItem[];
  for (const other of others) pauses.record(other, false);
  assert.deepEqual(pauses.offered(others), others);
});

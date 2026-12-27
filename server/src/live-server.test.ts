import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { spawnServer, type SpawnedServer } from "./test-server.js";

/** The whole way of a title from one signed-in device to a television, through the real gates. */

const PASSWORD = "keeper-password";
const VIDEO = "Films/Heat.mkv";
let workDir = "";
let server: SpawnedServer;

const cookieOf = (response: Response) => response.headers.getSetCookie()[0]!.split(";")[0]!;
const request = (cookie: string, pathname: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
  fetch(`${server.base}/api${pathname}`, {
    method,
    headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const key = async (response: Response) => (await response.json() as { messageKey?: string }).messageKey;

/** Signs one device in and makes it known to the device list, the way both clients start. */
const device = async (username: string, name: string | null, agent: string) => {
  const signedIn = await fetch(`${server.base}/api/auth/login`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username, password: PASSWORD }),
  });
  assert.equal(signedIn.status, 200, server.log());
  const cookie = cookieOf(signedIn);
  const me = await fetch(`${server.base}/api/auth/me`, { headers: { cookie, "user-agent": agent, ...(name ? { "x-device-name": name } : {}) } });
  assert.equal(me.status, 200);
  return cookie;
};
const television = (username: string, name: string | null) => device(username, name, "okhttp/5.5.1");
const phone = (username: string) => device(username, "Kitchen phone", "Mozilla/5.0 (iPhone) Safari/604.1");

const listen = async (cookie: string, query: string) => {
  const abort = new AbortController();
  const response = await fetch(`${server.base}/api/live?${query}`, { headers: { cookie }, signal: abort.signal });
  const events: Array<{ event: string; data: any }> = [];
  const waiting = new Set<() => void>();
  let ended = false;
  const reading = (async () => {
    let text = "";
    const decoder = new TextDecoder();
    try {
      for await (const chunk of response.body!) {
        text += decoder.decode(chunk as Uint8Array, { stream: true });
        for (let end = text.indexOf("\n\n"); end >= 0; end = text.indexOf("\n\n")) {
          const match = /^event: (.+)\ndata: (.+)$/.exec(text.slice(0, end));
          text = text.slice(end + 2);
          if (match) events.push({ event: match[1]!, data: JSON.parse(match[2]!) });
          for (const wake of [...waiting]) wake();
        }
      }
    } catch { /* closed by the test */ }
    ended = true;
    for (const wake of [...waiting]) wake();
  })();
  const until = async (what: string, met: () => unknown) => {
    const deadline = Date.now() + 5_000;
    while (!met()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}: ${JSON.stringify(events)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(done, 100);
        function done() { clearTimeout(timer); waiting.delete(done); resolve(); }
        waiting.add(done);
      });
    }
  };
  return {
    response, events, until,
    event: async (name: string) => {
      await until(name, () => events.some((entry) => entry.event === name));
      return events.find((entry) => entry.event === name)!.data;
    },
    end: () => until("the end of the stream", () => ended),
    close: async () => { abort.abort(); await reading; },
  };
};

before(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "stremio-live-"));
  const dataDir = path.join(workDir, "data");
  const downloads = path.join(workDir, "downloads");
  await mkdir(dataDir, { recursive: true });
  await mkdir(path.join(downloads, "Films"), { recursive: true });
  await writeFile(path.join(downloads, VIDEO), "video");
  await writeFile(path.join(dataDir, "state.json"), JSON.stringify({ addons: [], defaultsInstalled: true }));
  server = await spawnServer({ DATA_DIR: dataDir, DOWNLOAD_DIR: downloads, LIBRARY_AUTO_SCAN: "0", ADDON_AUTO_REFRESH: "0" });
  const setup = await fetch(`${server.base}/api/auth/setup`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "keeper", password: PASSWORD }),
  });
  assert.equal(setup.status, 201, server.log());
  const admin = cookieOf(setup);
  for (const body of [{ username: "other", password: PASSWORD, role: "user" }, { username: "kid", password: PASSWORD, role: "user", child: true }]) {
    const created = await request(admin, "/users", body);
    assert.equal(created.status, 201, await created.text());
  }
});

after(async () => {
  await server?.stop();
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

const targets = async (cookie: string) =>
  (await (await request(cookie, "/live/targets")).json() as { targets: Array<{ id: string; name: string; reachable: boolean; playing: string | null }> }).targets;

test("a television nobody named is offered as the app it runs", async () => {
  await television("other", null);
  assert.deepEqual((await targets(await phone("other"))).map((target) => target.name), ["Android TV app"]);
  await device("other", null, "StremioOfflineAppleTV/0.9.15");
  assert.deepEqual((await targets(await phone("other"))).map((target) => target.name).sort(), ["Android TV app", "Apple TV app"]);
});

test("a phone plays a file on the television of its account and follows it", async () => {
  const tv = await television("keeper", "Living room");
  const hand = await phone("keeper");
  const [listed] = await targets(hand);
  assert.equal(listed?.name, "Living room");
  assert.equal(listed?.reachable, false, "the app is closed");

  const receiver = await listen(tv, "receiver=1");
  assert.equal(receiver.response.status, 200);
  assert.match(receiver.response.headers.get("content-type") ?? "", /^text\/event-stream/);
  assert.equal(receiver.response.headers.get("x-accel-buffering"), "no");
  await receiver.event("hello");

  const sent = request(hand, `/live/targets/${listed!.id}/play`, {
    commandId: "command-1", title: { kind: "file", path: VIDEO }, position: 90,
  });
  const command = await receiver.event("play");
  assert.deepEqual(command, { id: "command-1", title: { kind: "file", path: VIDEO }, position: 90, from: "Kitchen phone" });
  const state = { playId: "play-0001", phase: "playing", title: "Heat", position: 90, duration: 6000, speed: 1, audio: [], subtitles: [] };
  assert.equal((await request(tv, "/live/receiver/reply", { id: "command-1", result: "accepted", state })).status, 204);
  assert.deepEqual(await (await sent).json(), { result: "accepted" });

  const watcher = await listen(hand, `watch=${listed!.id}`);
  assert.equal((await watcher.event("target")).state.title, "Heat");

  const pausing = request(hand, `/live/targets/${listed!.id}/command`, { commandId: "command-2", playId: "play-0001", action: "pause" });
  assert.deepEqual(await receiver.event("command"), { id: "command-2", playId: "play-0001", action: "pause" });
  await request(tv, "/live/receiver/reply", { id: "command-2", result: "accepted", state: { ...state, phase: "paused" } });
  assert.deepEqual(await (await pausing).json(), { result: "accepted" });
  await watcher.until("the paused state", () => watcher.events.at(-1)?.data.state?.phase === "paused");

  await request(tv, "/auth/logout", {});
  await receiver.end();
  await watcher.close();
});

test("a television of another account is neither listed nor reachable", async () => {
  const tv = await television("other", "Bedroom");
  const receiver = await listen(tv, "receiver=1");
  await receiver.event("hello");
  const [own] = await targets(await phone("other"));
  const hand = await phone("keeper");
  assert.equal((await targets(hand)).some((entry) => entry.name === "Bedroom"), false);
  const refused = await request(hand, `/live/targets/${own!.id}/play`, { commandId: "command-3", title: { kind: "file", path: VIDEO } });
  assert.equal(refused.status, 404);
  assert.equal(await key(refused), "err.unknownDevice");
  assert.equal((await request(hand, `/live?watch=${own!.id}`)).status, 404);
  assert.equal(receiver.events.some((entry) => entry.event === "play"), false);
  await receiver.close();
});

test("only a television receives, and a stream has to have a purpose", async () => {
  const hand = await phone("keeper");
  assert.equal((await request(hand, "/live?receiver=1")).status, 404);
  assert.equal((await request(hand, "/live")).status, 400);
  assert.equal((await request(hand, "/live/receiver/state", { state: null }, "PUT")).status, 404);
  assert.equal((await fetch(`${server.base}/api/live/targets`)).status, 401);
});

test("a title the account may not open is refused before the television hears of it", async () => {
  const tv = await television("kid", "Playroom");
  const receiver = await listen(tv, "receiver=1");
  await receiver.event("hello");
  const hand = await phone("kid");
  const id = (await targets(hand))[0]!.id;
  for (const title of [
    { kind: "title", type: "movie", id: "tt1254207" },
    { kind: "file", path: "Films/Missing.mkv" },
    { kind: "file", path: "../data/state.json" },
    { kind: "remote", libraryId: `rlib_${"0".repeat(31)}1`, itemId: "1" },
  ]) {
    const refused = await request(hand, `/live/targets/${id}/play`, { commandId: "command-4", title });
    assert.equal(refused.status, 404, JSON.stringify(title));
  }
  assert.equal(receiver.events.some((entry) => entry.event === "play"), false);
  await receiver.close();
});

test("two accounts watch one file in step, and an account without the library learns nothing about it", async () => {
  const ann = await phone("keeper");
  const libraries = await (await request(ann, "/libraries")).json() as { libraries?: Array<{ id: string }> } | Array<{ id: string }>;
  const libraryId = (Array.isArray(libraries) ? libraries : libraries.libraries!)[0]!.id;
  const users = await (await request(ann, "/users")).json() as Array<{ id: string; username: string }>;
  const other = users.find((user) => user.username === "other")!.id;
  const grant = async (visibleTo: string[]) => {
    const changed = await request(ann, `/libraries/${libraryId}`, { visibleTo }, "PATCH");
    assert.equal(changed.ok, true, await changed.text());
  };
  const bob = await phone("other");
  const kid = await phone("kid");

  assert.equal((await request(kid, "/parties", { title: { kind: "file", path: VIDEO } })).status, 403);
  const started = await request(ann, "/parties", { title: { kind: "file", path: VIDEO }, position: 60 });
  assert.equal(started.status, 201, await started.clone().text());
  const { id, code } = await started.json() as { id: string; code: string };
  const annHears = await listen(ann, `party=${id}`);
  assert.equal((await annHears.event("party")).timeline.position, 60);

  const refused = await request(bob, "/parties/inspect", { code });
  assert.equal(refused.status, 403);
  assert.doesNotMatch(await refused.clone().text(), /Heat|Films|tt\d/);
  assert.equal(await key(refused), "err.partyTitle");
  assert.equal((await request(bob, `/live?party=${id}`)).status, 404);
  assert.equal((await request(bob, `/parties/${id}/command`, { action: "pause" })).status, 404);

  await grant([other]);
  const preview = await (await request(bob, "/parties/inspect", { code })).json() as { nonce: string; name: string; host: string };
  assert.deepEqual([preview.name, preview.host], ["Heat", "keeper"]);
  assert.equal((await request(bob, "/parties/join", { nonce: preview.nonce })).status, 200);
  assert.equal(await key(await request(bob, "/parties/join", { nonce: preview.nonce })), "err.partyCode");
  const bobHears = await listen(bob, `party=${id}`);
  const first = await bobHears.event("party");
  assert.deepEqual(first.own, { title: { kind: "file", path: VIDEO }, name: "Heat" });
  assert.equal(first.host, false);

  for (const who of [ann, bob]) await request(who, `/parties/${id}/member`, { revision: 1, status: "ready", duration: 6000 }, "PUT");
  const resumed = await (await request(bob, `/parties/${id}/command`, { action: "resume" })).json() as { timeline: { state: string; at: number } };
  assert.equal(resumed.timeline.state, "playing");
  const { now } = await (await request(bob, "/live/clock")).json() as { now: number };
  assert.ok(Math.abs(now - resumed.timeline.at) < 2_000);
  await annHears.until("the start", () => annHears.events.at(-1)?.data.timeline?.state === "playing" && annHears.events.at(-1)?.data.last.by === "other");

  await grant([]);
  assert.deepEqual(await bobHears.event("party-end"), { reason: "access" });
  await bobHears.end();
  await annHears.until("the one who left", () => annHears.events.at(-1)?.data.members?.length === 1);
  assert.equal((await request(ann, `/parties/${id}/member`, undefined, "DELETE")).status, 204);
  assert.deepEqual(await annHears.event("party-end"), { reason: "left" });
  assert.deepEqual(await (await request(ann, "/parties")).json(), { parties: [] });
});

test("only one device of an account writes the progress of a party", async () => {
  const hand = await phone("keeper");
  const tv = await television("keeper", "Attic");
  const { id } = await (await request(hand, "/parties", { title: { kind: "file", path: VIDEO } })).json() as { id: string };
  const handHears = await listen(hand, `party=${id}`);
  await handHears.event("party");
  const { nonce } = await (await request(hand, "/parties/inspect", { id })).json() as { nonce: string };

  const receiver = await listen(tv, "receiver=1");
  await receiver.event("hello");
  const target = (await targets(hand)).find((entry) => entry.name === "Attic")!;
  const asked = request(hand, `/live/targets/${target.id}/join`, { commandId: "command-9", nonce });
  const invited = await receiver.event("join");
  assert.deepEqual(invited, { id: "command-9", nonce, from: "Kitchen phone" });
  assert.equal((await request(tv, "/parties/join", { nonce: invited.nonce })).status, 200);
  await request(tv, "/live/receiver/reply", { id: "command-9", result: "accepted", state: null });
  assert.deepEqual(await (await asked).json(), { result: "accepted" });
  const tvHears = await listen(tv, `party=${id}`);
  await tvHears.event("party");

  const report = (cookie: string, position: number, final = false) => fetch(`${server.base}/api/progress`, {
    method: "POST", headers: { cookie, "content-type": "application/json", "x-party": id },
    body: JSON.stringify({ key: `file:${VIDEO}`, path: VIDEO, title: "Heat", position, duration: 6000, ...(final ? { final } : {}) }),
  });
  const stored = async () => (await (await request(hand, `/progress/${encodeURIComponent(`file:${VIDEO}`)}`)).json() as { position?: number } | null)?.position;
  assert.equal((await report(hand, 300)).status, 204);
  assert.equal((await report(tv, 900, true)).status, 204);
  assert.equal(await stored(), 300, "the television is not the one that records");
  await request(hand, `/parties/${id}/member`, undefined, "DELETE");
  await tvHears.until("the television alone", () => tvHears.events.at(-1)?.data.members?.length === 1);
  await report(tv, 910, true);
  assert.equal(await stored(), 910);
  await Promise.all([receiver.close(), tvHears.close(), handHears.close()]);
});

test("an open stream does not hold the shutdown", { skip: process.platform === "win32" ? "Windows ends the process on SIGTERM without telling it" : false }, async () => {
  const receiver = await listen(await television("keeper", "Study"), "receiver=1");
  await receiver.event("hello");
  const started = Date.now();
  const stopping = server.stop();
  await receiver.event("restart");
  await stopping;
  assert.ok(Date.now() - started < 3_000, `${Date.now() - started} ms`);
});

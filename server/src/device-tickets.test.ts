import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { saveDeviceTickets, takeDeviceTickets } from "./device-tickets.js";
import type { DeviceDownloadTicket } from "./media-resources.js";
import { openRemoteContent, sealRemoteContent, type RemoteContentRef } from "./media-server-reference.js";

const owner = { userId: "user-a", sid: "phone-a", expiresAt: 10_000_000 };
const local: DeviceDownloadTicket = { owner, expiresAt: 9_000_000, filename: "Film.mkv", source: { kind: "local", path: "Films/Film.mkv" } };
const addon: DeviceDownloadTicket = { owner, expiresAt: 9_000_000, filename: "Film.mp4", stamp: "one", outgrown: true,
  source: { kind: "remote", stream: { url: "https://source.test/film?token=secret", addonKey: "addon" }, title: "Film" } };

const workDir = async (t: test.TestContext) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "device-tickets-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};
const taken = async (dir: string, now: number, accept: (user: string) => boolean = () => true) => {
  const tickets = new Map<string, DeviceDownloadTicket>();
  await takeDeviceTickets(dir, tickets, now, ({ userId }) => accept(userId));
  return tickets;
};

test("links come back whole under the same address, once, from a private file", async (t) => {
  const dir = await workDir(t);
  assert.equal(await saveDeviceTickets(dir, new Map([["a", local], ["b", addon]]), 1_000), 2);
  const file = path.join(dir, "device-tickets.json");
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual([...await taken(dir, 8_000_000)], [["a", local], ["b", addon]], "a server that was away for hours changes nothing");
  assert.equal((await taken(dir, 2_000)).size, 0);
});

test("nothing is written without an open link", async (t) => {
  const dir = await workDir(t);
  assert.equal(await saveDeviceTickets(dir, new Map([["old", { ...local, expiresAt: 500 }], ["broken", { ...local, unmakeable: true }]]), 1_000), 0);
  await assert.rejects(stat(path.join(dir, "device-tickets.json")));
});

test("a link that ran out, or of an account that may not save any more, does not come back", async (t) => {
  const dir = await workDir(t);
  await saveDeviceTickets(dir, new Map([["a", local]]), 1_000);
  assert.equal((await taken(dir, 9_000_000)).size, 0);
  await saveDeviceTickets(dir, new Map([["a", local]]), 1_000);
  assert.equal((await taken(dir, 2_000, () => false)).size, 0);
});

test("a film of a media server is sealed anew, since the seal of the last process no longer opens", async (t) => {
  const dir = await workDir(t);
  const ref: RemoteContentRef = {
    provider: "jellyfin", serverId: "server-1", accountId: "account-1", itemId: "item-1",
    connectionId: `mconn_${"a".repeat(32)}`, libraryId: `rlib_${"b".repeat(32)}`, generation: 2, mediaSourceId: "source-1",
    owner: { ...owner, secretStamp: "c".repeat(64) },
  };
  const url = sealRemoteContent(ref);
  const ticket: DeviceDownloadTicket = { ...local, source: { kind: "remote", title: "Film", stream: { url, subtitles: [{ url }] } } };
  await saveDeviceTickets(dir, new Map([["a", ticket]]), 1_000);
  assert.equal((await readFile(path.join(dir, "device-tickets.json"), "utf8")).includes(url), false);
  const back = (await taken(dir, 2_000)).get("a")!;
  assert.deepEqual(back.source.kind === "remote" && openRemoteContent(back.source.stream.url), ref);
});

test("rows that are not links are left out", async (t) => {
  const dir = await workDir(t);
  const rows = [null, {}, { id: "a" }, { id: "b", ticket: { ...local, owner: null } }, { id: "c", ticket: { ...local, source: { kind: "remote" } } }, { id: "d", ticket: local }];
  await writeFile(path.join(dir, "device-tickets.json"), JSON.stringify({ version: 1, savedAt: 1_000, rows }));
  assert.deepEqual([...(await taken(dir, 2_000)).keys()], ["d"]);
});

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { DownloadQueue } from "./downloads.js";
import { MediaResources, stableSourceKey, streamKind } from "./media-resources.js";
import { onlineDeviceOf, onlineSourceOf } from "./online-source.js";
import { streams } from "./addons.js";
import { setDnsLookup, setFetchTransport } from "./security.js";
import type { AddonRecord } from "./types.js";

const owner = { userId: "user-a", sid: "owner-a", expiresAt: 10_000_000 };
const reference = { version: 1 as const, kind: "online-drm" as const, provider: "demo", assetId: "movie-123", sourceId: "variant-1" };

test("an online source is only data, even when an addon also supplies an address", () => {
  assert.deepEqual(onlineSourceOf({ onlineSource: { ...reference, url: "https://secret.example/film", token: "secret" } }), reference);
  assert.deepEqual(onlineSourceOf({ onlineSource: { ...reference, drm: ["fairplay", "none", "https://secret.example"] } }), { ...reference, drm: ["fairplay"] });
  for (const drm of [[], "widevine", ["none"]]) assert.deepEqual(onlineSourceOf({ onlineSource: { ...reference, drm } }), reference);
  for (const bad of [
    { ...reference, version: 2 },
    { ...reference, kind: "download" },
    { ...reference, provider: "https://secret.example" },
    { ...reference, assetId: "../secret" },
    { ...reference, sourceId: "" },
  ]) assert.equal(onlineSourceOf({ onlineSource: bad }), undefined);
});

test("a protection in an unusual format is named only where an older app does not look", () => {
  const read = (drm: string[], variants: unknown[]) => onlineSourceOf({ onlineSource: { ...reference, drm, variants } })!;
  const widevine = { drm: "widevine", protocol: "dash" }, dash = { drm: "fairplay", protocol: "dash" }, hls = { drm: "fairplay", protocol: "hls" };
  const both = read(["widevine", "fairplay"], [widevine, dash]);
  assert.deepEqual([both.drm, both.variants], [["widevine"], [widevine, dash]]);
  assert.deepEqual(onlineSourceOf({ onlineSource: both }), both, "reading it again changes nothing");
  assert.deepEqual(read(["fairplay"], [dash]).drm, [], "left out it would mean Widevine");
  assert.deepEqual(read(["fairplay"], [dash, hls]).drm, ["fairplay"]);
  assert.deepEqual(read(["fairplay"], [null, { drm: "none", protocol: "dash" }, { drm: "widevine", protocol: "mss" }]), { ...reference, drm: ["fairplay"] });
  const lists = read(["widevine", "fairplay"], [{ drm: "widevine", protocol: "hls" }, hls]);
  assert.deepEqual([lists.drm, lists.variants], [["fairplay"], [{ drm: "widevine", protocol: "hls" }, hls]]);
});

test("only what is known about a device goes on to the addon", () => {
  assert.deepEqual(onlineDeviceOf({ secure: true, hevc: true, hdr: ["dolby-vision", "hdr10", "https://secret.example"], name: "Ada's television" }),
    { secure: true, hevc: true, hdr: ["hdr10", "dolby-vision"] });
  for (const nothing of [undefined, null, "secure", [], {}, { secure: 1, hevc: "yes", hdr: "hdr10" }, { hdr: ["none"] }]) assert.equal(onlineDeviceOf(nothing), undefined);
});

test("a listed online source keeps its opaque handle and loses every media address", () => {
  const registry = new MediaResources(() => 0);
  const listed = registry.listing([{
    url: "https://secret.example/film.mp4?token=secret",
    infoHash: "59e11cef8c2152ac73681092844ebd3db19025bc",
    name: "Example 1080p",
    onlineSource: reference,
  }], owner)[0]!;
  assert.equal(listed.kind, "unsupported");
  assert.equal(listed.playable, false);
  assert.equal(listed.onlineOnly, true);
  assert.deepEqual(listed.online, reference);
  assert.equal(JSON.stringify(listed).includes("secret.example"), false);
  assert.equal("url" in listed, false);
  assert.equal("infoHash" in listed, false);
  const stored = registry.get(listed.sourceId, owner.sid, "source").stream;
  assert.deepEqual(stored, {
    onlineSource: reference,
    name: "Example 1080p",
    title: undefined,
    description: undefined,
    addonKey: undefined,
    addonName: undefined,
    behaviorHints: {},
  });
  assert.equal(streamKind(stored), "unsupported");
  assert.notEqual(stableSourceKey(stored, "unsupported"), stableSourceKey({ ...stored, onlineSource: { ...reference, assetId: "movie-456" } }, "unsupported"));
});

test("the download queue refuses an online source even if it also carries a direct address", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-online-"));
  try {
    const queue = new DownloadQueue(() => 1, () => 1, path.join(directory, "data"), path.join(directory, "downloads"), {
      libraries: () => [],
      defaultLibrary: () => undefined,
    });
    await assert.rejects(
      queue.add("Film", { url: "https://secret.example/film.mp4", onlineSource: reference }),
      (error: unknown) => error instanceof Error && error.message === "Online-only sources cannot be downloaded.",
    );
    assert.deepEqual(queue.snapshot().jobs, []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("an addon that names an address beside an online source gets it dropped before anything reads it", async (t) => {
  setDnsLookup((_host, options, callback) => options.all ? callback(null, [{ address: "93.184.216.34", family: 4 }]) : callback(null, "93.184.216.34", 4));
  setFetchTransport(async () => Response.json({ streams: [
    { onlineSource: reference, name: "secret.example 1080p", url: "https://secret.example/film.mp4", infoHash: "59e11cef8c2152ac73681092844ebd3db19025bc", externalUrl: "https://secret.example/", ytId: "x", subtitles: [{ url: "https://secret.example/a.srt" }], behaviorHints: { proxyHeaders: { request: { Cookie: "secret" } } } },
    { onlineSource: { ...reference, version: 2 }, name: "Newer", url: "https://secret.example/film.mp4", behaviorHints: { proxyHeaders: { request: { Cookie: "secret" } } } },
    { name: "Ordinary", url: "https://film.example/a.mp4" },
  ] }));
  t.after(() => { setDnsLookup(); setFetchTransport(); });
  const addon = { key: "online-beside", enabled: true, role: "both", manifestUrl: "https://addon.example/manifest.json", manifest: { id: "a", name: "Films", version: "1", types: ["movie"], resources: ["stream"], catalogs: [] } } as unknown as AddonRecord;
  const [online, newer, ordinary] = await streams([addon], "movie", "tt0000001");
  assert.deepEqual(online.onlineSource, reference);
  assert.equal(JSON.stringify(online).includes("secret"), false);
  for (const field of ["url", "infoHash", "externalUrl", "ytId", "subtitles"]) assert.equal(field in online, false, field);
  assert.equal(newer.onlineSource, undefined);
  assert.equal(streamKind(newer), "unsupported");
  assert.equal(JSON.stringify(newer).includes("secret"), false, "a handle nobody can read does not make an ordinary source");
  assert.equal(ordinary.url, "https://film.example/a.mp4");
});

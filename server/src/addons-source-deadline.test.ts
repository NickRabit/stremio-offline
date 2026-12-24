import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import type { AddonRecord } from "./types.js";

process.env.LOG_STDOUT = "0";
process.env.ADDON_MAX_CONCURRENT = "1";
delete process.env.ALLOW_PRIVATE_ADDONS;
delete process.env.STREAM_ADDON_TIMEOUT_MS;

const { resetImdbTargets, streams } = await import("./addons.js");
const { flushLog, initLogger, readLog } = await import("./logger.js");
const { defaultDownloadSettings } = await import("./naming.js");
const { outbound } = await import("./outbound.js");
const { setDnsLookup, setFetchTransport } = await import("./security.js");

await initLogger(await mkdtemp(path.join(os.tmpdir(), "stremio-source-deadline-")));

/** The addons' own timeout is a minute, so an answer well before it is the deadline's work. */
const WITHIN_MS = 1_000;
const WELL_BEFORE_MS = 20_000;
const ID = "tt0241527";
const never = <T>() => new Promise<T>(() => undefined);
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });

// The deadlines are timers that do not hold the process open.
const keepAlive = setInterval(() => undefined, 1_000);
after(() => { clearInterval(keepAlive); setDnsLookup(); setFetchTransport(); });

const silentNames = new Set<string>();
beforeEach(() => {
  resetImdbTargets();
  silentNames.clear();
  setDnsLookup((host, _options, callback) => {
    if (!silentNames.has(host)) callback(null, [{ address: "93.184.216.34", family: 4 }]);
  });
  setFetchTransport(async (url) => new URL(url).hostname.startsWith("hanging")
    ? never<Response>()
    : json({ streams: [{ url: "https://cdn.example/film.mp4" }] }));
});

const addon = (host: string, resource: unknown = "stream", key = host): AddonRecord => ({
  key,
  manifestUrl: `https://${host}/manifest.json`,
  role: "both",
  enabled: true,
  globalSearch: true,
  addedAt: "2026-01-01T00:00:00.000Z",
  downloadSettings: defaultDownloadSettings(),
  manifest: { id: host, name: host, version: "1", resources: [resource], types: ["movie"] },
} as AddonRecord);

const ask = async (addons: AddonRecord[], id = ID) => {
  const startedAt = Date.now();
  const found = await streams(addons, "movie", id, undefined, true, undefined, WITHIN_MS);
  assert.ok(Date.now() - startedAt < WELL_BEFORE_MS, "the list left by its deadline");
  return found.map((stream) => stream.addonKey);
};
const failuresOf = (host: string) => outbound.diagnostics().find((entry) => entry.host === host)?.failures;
const loggedFor = async (host: string) => {
  await flushLog();
  return (await readLog({ level: "WARN" })).split("\n").filter((line) => line.includes("Addon request failed") && line.includes(host)).length;
};

test("a source list keeps the addons that answered, and a silent one counts against its host", { timeout: 30_000 }, async () => {
  // All but the first wait in the host's queue, where no deadline of their own runs yet.
  const hanging = Array.from({ length: 40 }, (_, index) => addon("hanging.example", "stream", `hanging-${index}`));
  assert.deepEqual(await ask([...hanging, addon("quick.example")]), ["quick.example"]);
  assert.equal(failuresOf("hanging.example"), 1, "the addon's own deadline ended before the list's");
  assert.equal(await loggedFor("hanging.example"), 40, "every addon left out is named, one still queued included");
});

test("a name server that never answers does not hold the list", { timeout: 30_000 }, async () => {
  silentNames.add("lost.example");
  assert.deepEqual(await ask([addon("lost.example"), addon("quick.example")]), ["quick.example"]);
  assert.equal(await loggedFor("lost.example"), 1);
});

test("looking up a title's IMDb id does not hold the list either", { timeout: 30_000 }, async () => {
  silentNames.add("lost-meta.example");
  const own = addon("own.example", { name: "stream", types: ["movie"], idPrefixes: ["own:"] });
  const imdbOnly = addon("imdb-only.example", { name: "stream", types: ["movie"], idPrefixes: ["tt"] });
  const meta = addon("lost-meta.example", { name: "meta", types: ["movie"], idPrefixes: ["own:"] });
  assert.deepEqual(await ask([meta, own, imdbOnly], "own:1"), ["own.example"], "the addon that knows the id is still asked");
});

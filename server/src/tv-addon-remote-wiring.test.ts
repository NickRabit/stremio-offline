import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { spawnServer, type SpawnedServer } from "./test-server.js";

const FILM = "remote-film-bytes";
const SEGMENT = "segment-bytes";
let workDir: string;
let server: SpawnedServer;
let upstream: Server;
let upstreamBase = "";
let base = "";
let cookie = "";
const upstreamPaths: string[] = [];
const PUBLIC = "https://nas.example/stremio";
/** The reverse proxy in front of the NAS: it publishes the app only under `/stremio/`. */
const viaProxy = (url: string) => {
  assert.ok(url.startsWith(`${PUBLIC}/`), `${url} must stay under the public prefix`);
  return `${base}${url.slice(PUBLIC.length)}`;
};

const api = (pathname: string, init: { method?: string; body?: unknown } = {}) =>
  fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers: { cookie, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

before(async () => {
  upstream = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://upstream");
    upstreamPaths.push(url.pathname);
    const json = (value: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (url.pathname === "/manifest.json") {
      return json({
        id: "test.remote",
        version: "1.0.0",
        name: "Remote",
        resources: ["catalog", "meta", "stream"],
        types: ["movie"],
        idPrefixes: ["tt", "rem:"],
        catalogs: [{ type: "movie", id: "top", name: "Top", extra: [{ name: "skip" }, { name: "search" }] }],
      });
    }
    if (decodeURIComponent(url.pathname) === "/meta/movie/rem:7.json") {
      return json({ meta: { id: "rem:7", type: "movie", name: "A private", description: "only from the first addon" } });
    }
    if (url.pathname === "/b/manifest.json") {
      return json({ id: "test.second", version: "1.0.0", name: "Second", resources: [{ name: "meta", types: ["movie"], idPrefixes: ["rem:"] }], types: ["movie"], catalogs: [] });
    }
    if (decodeURIComponent(url.pathname) === "/b/meta/movie/rem:7.json") return json({ meta: null });
    if (url.pathname === "/catalog/movie/top.json") {
      return json({ metas: [{ id: "rem:1", type: "movie", name: "Remote item" }] });
    }
    if (url.pathname === "/stream/movie/tt9.json") {
      return json({ streams: [
        { name: "Remote", title: "Remote film", url: `${upstreamBase}/secret-token/film.mp4`, behaviorHints: { filename: "film.mp4", proxyHeaders: { request: { "x-upstream-key": "do-not-leak" } } } },
        { name: "Remote", title: "Remote HLS secret-token", url: `${upstreamBase}/secret-token/hls/master.m3u8` },
        { name: "Torrent", title: "Hash only", infoHash: "0123456789abcdef0123456789abcdef01234567" },
      ] });
    }
    if (url.pathname === "/secret-token/film.mp4") {
      const range = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? ""));
      if (range) {
        const start = Number(range[1]);
        const end = range[2] ? Number(range[2]) : FILM.length - 1;
        return res.writeHead(206, {
          "content-type": "video/mp4", "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${end}/${FILM.length}`, "content-length": String(end - start + 1),
        }).end(FILM.slice(start, end + 1));
      }
      return res.writeHead(200, { "content-type": "video/mp4", "accept-ranges": "bytes", "content-length": String(FILM.length) }).end(FILM);
    }
    if (url.pathname === "/secret-token/hls/master.m3u8") {
      return res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" })
        .end("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\nseg0.ts\n#EXT-X-ENDLIST\n");
    }
    if (url.pathname === "/secret-token/hls/seg0.ts") return res.writeHead(200, { "content-type": "video/mp2t" }).end(SEGMENT);
    res.writeHead(404).end();
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  upstreamBase = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  workDir = await mkdtemp(path.join(tmpdir(), "stremio-tv-addon-remote-"));
  const dataDir = path.join(workDir, "data");
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, "state.json"), JSON.stringify({ addons: [], defaultsInstalled: true }, null, 2));
  server = await spawnServer({
    DATA_DIR: dataDir,
    DOWNLOAD_DIR: path.join(workDir, "downloads"),
    LIBRARY_AUTO_SCAN: "0",
    ADDON_AUTO_REFRESH: "0",
    ALLOW_PRIVATE_ADDONS: "1",
    PUBLIC_URL: PUBLIC,
  });
  base = server.base;
  const setup = await fetch(`${base}/api/auth/setup`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "viewer", password: "viewer-password" }),
  });
  assert.equal(setup.status, 201, `${await setup.text()}\n${server.log()}`);
  cookie = setup.headers.getSetCookie()[0]!.split(";")[0]!;
  const added = await api("/api/addons", { method: "POST", body: { url: `${upstreamBase}/manifest.json`, role: "both" } });
  assert.equal(added.status, 201, `${await added.clone().text()}\n${server.log()}`);
});

after(async () => {
  await server?.stop();
  upstream?.closeAllConnections();
  await new Promise<void>((resolve) => upstream ? upstream.close(() => resolve()) : resolve());
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

test("a cookie-free TV plays an addon's file and HLS source through the NAS without seeing upstream", async () => {
  const installed = await api("/api/tv-addon/installation", { method: "POST", body: {} });
  assert.equal(installed.status, 200, `${await installed.clone().text()}\n${server.log()}`);
  const { manifestUrl } = await installed.json() as { manifestUrl: string };
  const bearer = new URL(manifestUrl).pathname.split("/")[3]!;

  const manifest = await fetch(viaProxy(manifestUrl));
  assert.equal(manifest.status, 200);
  const tvManifest = await manifest.json() as {
    catalogs: Array<{ id: string; name: string }>;
    resources: Array<string | { name: string; idPrefixes: string[] }>;
  };
  const mirrored = tvManifest.catalogs.find((entry) => entry.name === "Remote – Top");
  assert.ok(mirrored, JSON.stringify(tvManifest.catalogs));
  const streamResource = tvManifest.resources.find((entry): entry is { name: string; idPrefixes: string[] } =>
    typeof entry !== "string" && entry.name === "stream")!;
  assert.deepEqual(streamResource.idPrefixes, ["tt", "soff:", "soffr:", "rem:"]);

  const addons = await (await api("/api/addons")).json() as Array<{ key: string; manifest: { id: string } }>;
  const remoteKey = addons.find((entry) => entry.manifest.id === "test.remote")!.key;
  const webCatalog = await api(`/api/catalog?addon=${encodeURIComponent(remoteKey)}&type=movie&id=top`);
  assert.equal(webCatalog.status, 200, `${await webCatalog.clone().text()}\n${server.log()}`);
  assert.deepEqual(await webCatalog.json(), [{ id: "rem:1", type: "movie", name: "Remote item" }]);
  const upstreamCatalog = "/catalog/movie/top.json";
  const upstreamBefore = upstreamPaths.filter((entry) => entry === upstreamCatalog).length;
  assert.equal(upstreamBefore, 1, "the web catalogue fetched the page once");
  const firstTvCatalog = await fetch(`${base}/tv-addon/${bearer}/catalog/movie/${mirrored.id}.json`);
  assert.equal(firstTvCatalog.status, 200, `${await firstTvCatalog.clone().text()}\n${server.log()}`);
  assert.deepEqual((await firstTvCatalog.json() as { metas: Array<{ name: string }> }).metas.map((entry) => entry.name), ["Remote item"]);
  const secondTvCatalog = await fetch(`${base}/tv-addon/${bearer}/catalog/movie/${mirrored.id}.json`);
  assert.equal(secondTvCatalog.status, 200);
  assert.deepEqual((await secondTvCatalog.json() as { metas: Array<{ name: string }> }).metas.map((entry) => entry.name), ["Remote item"]);
  assert.equal(upstreamPaths.filter((entry) => entry === upstreamCatalog).length, upstreamBefore, "the TV reuses the web page cache");

  const listing = await fetch(`${base}/tv-addon/${bearer}/stream/movie/tt9.json`);
  const text = await listing.text();
  for (const secret of ["secret-token", "do-not-leak", "x-upstream-key", "infoHash", upstreamBase]) {
    assert.equal(text.includes(secret), false, `the listing leaks ${secret}`);
  }
  const { streams } = JSON.parse(text) as { streams: Array<{ title: string; url: string }> };
  assert.deepEqual(streams.map((stream) => stream.title), ["Remote film", "Remote HLS [redacted]"]);

  const redirect = await fetch(viaProxy(streams[0]!.url), { redirect: "manual" });
  assert.equal(redirect.status, 302);
  const unfollowed = await (await api("/api/stats/streams")).json() as Array<{ id: string }>;
  assert.deepEqual(unfollowed.filter((row) => row.id.startsWith("addon-")), [], "a redirect nobody followed is no viewing");
  const location = redirect.headers.get("location")!;
  assert.match(location, /^https:\/\/nas\.example\/stremio\/api\/media\/[A-Za-z0-9_-]{43}\?airplay=/);
  const range = await fetch(viaProxy(location), { headers: { range: "bytes=0-5" } });
  assert.equal(range.status, 206, `${await range.clone().text()}\n${server.log()}`);
  assert.equal(await range.text(), FILM.slice(0, 6));
  const again = await fetch(viaProxy(streams[0]!.url), { redirect: "manual" });
  assert.equal(new URL(again.headers.get("location")!).pathname, new URL(location).pathname, "a reopened ticket reuses its resource");

  const running = await (await api("/api/stats/streams")).json() as Array<{ id: string; source: string; addonName?: string; bytes: number }>;
  const tv = running.filter((row) => row.id.startsWith("addon-"));
  assert.equal(tv.length, 1, JSON.stringify(running));
  assert.equal(tv[0]!.source, "catalog");
  assert.equal(tv[0]!.addonName, "Remote");
  assert.equal(tv[0]!.bytes, 6, "the proxied bytes are credited to the TV viewing");
  assert.equal(JSON.stringify(running).includes("secret-token"), false);
  const resource = new URL(location).pathname.split("/").at(-1)!;
  assert.equal(JSON.stringify(running).includes(resource), false, "the statistics id is not the proxied resource");
  const history = await (await api("/api/stats/activity?kind=playback")).json() as { items: unknown[] };
  assert.equal(history.items.length, 1, "a reopened source is one viewing");

  const playlistRedirect = await fetch(viaProxy(streams[1]!.url), { redirect: "manual" });
  const playlistUrl = viaProxy(playlistRedirect.headers.get("location")!);
  const playlist = await fetch(playlistUrl);
  assert.equal(playlist.status, 200, `${await playlist.clone().text()}\n${server.log()}`);
  const body = await playlist.text();
  assert.equal(body.includes("secret-token"), false);
  const child = viaProxy(new URL(body.split("\n").find((line) => line && !line.startsWith("#"))!, `${PUBLIC}/api/media/x`).toString());
  assert.match(child, /airplay=/);
  const segment = await fetch(child);
  assert.equal(segment.status, 200, `${await segment.clone().text()}\n${server.log()}`);
  assert.equal(await segment.text(), SEGMENT);

  const statsNow = JSON.stringify([
    await (await api("/api/stats/streams")).json(),
    await (await api("/api/stats/activity?kind=playback")).json(),
  ]);
  assert.ok(statsNow.includes("Remote HLS [redacted]"), statsNow);
  assert.equal(statsNow.includes("secret-token"), false, "statistics keep only the redacted title");

  const reopened = await fetch(viaProxy(streams[1]!.url), { redirect: "manual" });
  assert.equal(reopened.status, 302);
  const stillPlaying = await fetch(child);
  assert.equal(stillPlaying.status, 200, "a second device opening the same source keeps the first one playing");
  assert.equal(await stillPlaying.text(), SEGMENT);

  const tvOrigin = "http://tv.example";
  const preflight = await fetch(child, {
    method: "OPTIONS",
    headers: { origin: tvOrigin, "access-control-request-method": "GET", "access-control-request-headers": "range" },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), "*");
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /range/i);
  for (const url of [playlistUrl, child, viaProxy(location)]) {
    const crossOrigin = await fetch(url, { headers: { origin: tvOrigin, range: "bytes=0-1" } });
    assert.ok(crossOrigin.status < 400, `${url} answered ${crossOrigin.status}`);
    assert.equal(crossOrigin.headers.get("access-control-allow-origin"), "*", `${url} needs CORS for a web player`);
    await crossOrigin.body?.cancel();
  }
  const browserSession = await fetch(`${base}/api/media/${new URL(location).pathname.split("/").at(-1)}`, { headers: { origin: tvOrigin, cookie } });
  assert.equal(browserSession.headers.get("access-control-allow-origin"), null, "a cookie request without an addon grant gets no CORS");
  await browserSession.body?.cancel();

  const revoked = await api("/api/tv-addon/installation", { method: "DELETE", body: {} });
  assert.equal(revoked.status, 200);
  assert.equal((await fetch(viaProxy(location), { headers: { range: "bytes=0-1" } })).status >= 400, true, "revocation reaches an issued proxy URL");
  assert.equal((await fetch(child)).status >= 400, true, "revocation reaches a playlist child");
  assert.ok(upstreamPaths.includes("/secret-token/hls/seg0.ts"), "the NAS, not the TV, fetched the segment");
});

test("a malformed uppercase addon path never logs its bearer", async () => {
  const installed = await api("/api/tv-addon/installation", { method: "POST", body: {} });
  const { manifestUrl } = await installed.json() as { manifestUrl: string };
  const bearer = new URL(manifestUrl).pathname.split("/")[3]!;
  const token = bearer.slice(bearer.indexOf(".") + 1);
  for (const prefix of ["TV-ADDON", "%74v-addon"]) {
    const malformed = await fetch(`${base}/${prefix}/${bearer}/meta/movie/%ZZ.json`);
    assert.equal(malformed.status, 400);
    await malformed.arrayBuffer();
  }
  const logs = server.log();
  assert.match(logs, /\[redacted\]/);
  assert.equal(logs.includes(bearer), false);
  assert.equal(logs.includes(token), false);
});

test("a TV detail stops showing a provider's metadata once that provider is switched off", async () => {
  const second = await api("/api/addons", { method: "POST", body: { url: `${upstreamBase}/b/manifest.json`, role: "catalog" } });
  assert.equal(second.status, 201, `${await second.clone().text()}\n${server.log()}`);
  const installed = await api("/api/tv-addon/installation", { method: "POST", body: {} });
  const { manifestUrl } = await installed.json() as { manifestUrl: string };
  const bearer = new URL(manifestUrl).pathname.split("/")[3]!;
  const metaUrl = `${base}/tv-addon/${bearer}/meta/movie/rem:7.json`;
  const first = await (await fetch(metaUrl)).json() as { meta: { name: string } | null };
  assert.equal(first.meta?.name, "A private", JSON.stringify(first));

  const addons = await (await api("/api/addons")).json() as Array<{ key: string; manifest: { id: string } }>;
  const remoteKey = addons.find((entry) => entry.manifest.id === "test.remote")!.key;
  const off = await api(`/api/addons/${encodeURIComponent(remoteKey)}`, { method: "PATCH", body: { enabled: false } });
  assert.equal(off.status, 200, `${await off.clone().text()}\n${server.log()}`);
  const after = await (await fetch(metaUrl)).json() as { meta: { name: string } | null };
  assert.notEqual(after.meta?.name, "A private", "a switched-off provider must not keep answering from the cache");
});

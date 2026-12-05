import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { spawnServer, type SpawnedServer } from "./test-server.js";

let workDir: string;
let server: SpawnedServer;
let base = "";
let cookie = "";
let libraryId = "";

const api = (pathname: string, init: { method?: string; body?: unknown; cookie?: string } = {}) =>
  fetch(`${base}${pathname}`, {
    method: init.method ?? "GET",
    headers: {
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...(init.cookie ? { cookie: init.cookie } : {}),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

before(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "stremio-tv-addon-"));
  const dataDir = path.join(workDir, "data");
  const roots = path.join(workDir, "roots");
  await mkdir(dataDir, { recursive: true });
  await mkdir(path.join(roots, "Heat"), { recursive: true });
  await mkdir(path.join(roots, "Show", "Season 1"), { recursive: true });
  await writeFile(path.join(roots, "Heat", "Heat.mkv"), "0123456789abcdef");
  await writeFile(path.join(roots, "Show", "Season 1", "Show.S01E02.mkv"), "episode-data");
  await writeFile(path.join(dataDir, "state.json"), JSON.stringify({ addons: [], defaultsInstalled: true }, null, 2));
  server = await spawnServer({
    DATA_DIR: dataDir,
    DOWNLOAD_DIR: path.join(workDir, "downloads"),
    LIBRARY_ROOTS: roots,
    LIBRARY_AUTO_SCAN: "0",
    ADDON_AUTO_REFRESH: "0",
  });
  base = server.base;
  const setup = await api("/api/auth/setup", { method: "POST", body: { username: "viewer", password: "viewer-password" } });
  assert.equal(setup.status, 201, `${await setup.text()}\n${server.log()}`);
  cookie = setup.headers.getSetCookie()[0]!.split(";")[0]!;
  const created = await api("/api/libraries", { method: "POST", cookie, body: { name: "Media", type: "mixed", root: roots } });
  assert.equal(created.status, 201, `${await created.clone().text()}\n${server.log()}`);
  libraryId = ((await created.json()) as { id: string }).id;
  for (const [relative, type, id] of [["Heat", "movie", "tt1"], ["Show", "series", "tt2"]] as const) {
    const bound = await api("/api/library/match", {
      method: "POST",
      cookie,
      body: { path: `${libraryId}/${relative}`, type, id },
    });
    assert.equal(bound.status, 200, `${await bound.clone().text()}\n${server.log()}`);
  }
});

after(async () => {
  await server?.stop();
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

test("production wiring installs the addon and serves the real local movie and episode", async () => {
  const inactive = await api("/api/tv-addon/installation", { cookie });
  assert.equal(inactive.status, 200);
  assert.deepEqual(await inactive.json(), { active: false });
  const installed = await api("/api/tv-addon/installation", { method: "POST", cookie, body: {} });
  assert.equal(installed.status, 200, `${await installed.clone().text()}\n${server.log()}`);
  const { manifestUrl } = await installed.json() as { manifestUrl: string };
  assert.match(manifestUrl, new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/tv-addon/`));
  assert.equal((await api("/api/tv-addon/installation", { cookie })).status, 200);

  const manifest = await fetch(manifestUrl);
  assert.equal(manifest.status, 200);
  const bearer = new URL(manifestUrl).pathname.split("/")[2]!;
  const movie = await (await fetch(`${base}/tv-addon/${bearer}/stream/movie/tt1.json`)).json() as { streams: Array<{ url: string }> };
  const episode = await (await fetch(`${base}/tv-addon/${bearer}/stream/series/tt2:1:2.json`)).json() as { streams: Array<{ url: string }> };
  assert.equal(movie.streams.length, 1);
  assert.equal(episode.streams.length, 1);
  assert.match(movie.streams[0]!.url, new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/tv-addon/media/[A-Za-z0-9_-]{43}$`));
  assert.equal(movie.streams[0]!.url.includes(bearer), false, "player URLs must not expose the installation bearer");

  const head = await fetch(movie.streams[0]!.url, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "16");
  const range = await fetch(movie.streams[0]!.url, { headers: { range: "bytes=0-3" } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), "0123");
  assert.equal(await (await fetch(episode.streams[0]!.url)).text(), "episode-data");
});

test("production routing keeps unknown addon paths out of the SPA fallback", async () => {
  const installed = await api("/api/tv-addon/installation", { method: "POST", cookie, body: {} });
  const { manifestUrl } = await installed.json() as { manifestUrl: string };
  const bearer = new URL(manifestUrl).pathname.split("/")[2]!;
  const unknown = await fetch(`${base}/tv-addon/${bearer}/subtitles/movie/tt1.json`);
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.text()).includes("<!doctype html>"), false);
});

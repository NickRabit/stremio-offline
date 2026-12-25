import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { hashPassword } from "./auth.js";
import { spawnServer, type SpawnedServer } from "./test-server.js";

let workDir: string;
let server: SpawnedServer;
let base = "";
let cookie = "";
let libraryId = "";
const USER = "usr_00000001";
const CONNECTION = "mconn_00000000000000000000000000000001";
const REMOTE = "rlib_00000000000000000000000000000001";
const SECRET = "msecret_00000000000000000000000000000001";
const OUTSIDE_POSTER = "outside-poster-secret";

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
  const secretDir = path.join(dataDir, "media-server-secrets");
  await mkdir(dataDir, { recursive: true });
  await mkdir(secretDir, { recursive: true, mode: 0o700 });
  await mkdir(path.join(roots, "Heat"), { recursive: true });
  await mkdir(path.join(roots, "Show", "Season 1"), { recursive: true });
  await mkdir(path.join(roots, "Jak nás vidí svět"), { recursive: true });
  await mkdir(path.join(roots, "Outside"), { recursive: true });
  await writeFile(path.join(roots, "Heat", "Heat.mkv"), "0123456789abcdef");
  await writeFile(path.join(roots, "Heat", "poster.jpg"), "heat-poster");
  await writeFile(path.join(roots, "Show", "Season 1", "Show.S01E02.mkv"), "episode-data");
  await writeFile(path.join(roots, "Jak nás vidí svět", "Jak.nas.vidi.svet.mkv"), "jak-nas-data");
  await writeFile(path.join(roots, "Jak nás vidí svět", "poster.jpg"), "jak-poster");
  await writeFile(path.join(roots, "Outside", "Outside.mkv"), "outside-title");
  await writeFile(path.join(workDir, "outside-poster.jpg"), OUTSIDE_POSTER);
  await symlink(path.join(workDir, "outside-poster.jpg"), path.join(roots, "Outside", "poster.jpg"));
  await writeFile(path.join(secretDir, SECRET), "");
  await writeFile(path.join(dataDir, "state.json"), JSON.stringify({
    schemaVersion: 3,
    defaultsInstalled: true,
    addons: [],
    users: [{
      id: USER,
      username: "viewer",
      passwordHash: await hashPassword("viewer-password"),
      secret: "viewer-account-secret",
      role: "admin",
      createdAt: "2026-01-01T00:00:00.000Z",
      permissions: { downloadToLibrary: true, downloadToDevice: true },
      permissionsVersion: 0,
    }],
    mediaConnections: [{
      id: CONNECTION,
      provider: "jellyfin",
      name: "Quota server",
      baseUrl: "http://127.0.0.1:1",
      allowLan: false,
      allowLoopback: true,
      serverId: "server-wiring",
      accountId: "account-wiring",
      enabled: true,
      generation: 1,
      secretRef: SECRET,
      addedAt: "2026-01-01T00:00:00.000Z",
    }],
    remoteLibraries: [{
      id: REMOTE,
      connectionId: CONNECTION,
      remoteId: "remote-wiring",
      name: "Remote Films",
      type: "movie",
      enabled: true,
      order: 0,
      allowedUsers: [USER],
      showOnHome: true,
      showInContinueWatching: true,
    }],
  }, null, 2));
  server = await spawnServer({
    DATA_DIR: dataDir,
    DOWNLOAD_DIR: path.join(workDir, "downloads"),
    LIBRARY_ROOTS: roots,
    LIBRARY_AUTO_SCAN: "0",
    ADDON_AUTO_REFRESH: "0",
  });
  base = server.base;
  const login = await api("/api/auth/login", { method: "POST", body: { username: "viewer", password: "viewer-password" } });
  assert.equal(login.status, 200, `${await login.text()}\n${server.log()}`);
  cookie = login.headers.getSetCookie()[0]!.split(";")[0]!;
  const created = await api("/api/libraries", { method: "POST", cookie, body: { name: "Media", type: "mixed", root: roots } });
  assert.equal(created.status, 201, `${await created.clone().text()}\n${server.log()}`);
  libraryId = ((await created.json()) as { id: string }).id;
  for (const [relative, type, id] of [["Heat", "movie", "tt1"], ["Show", "series", "tt2"], ["Outside", "movie", "tt3"]] as const) {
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
  const manifestBody = await manifest.clone().json() as { catalogs: Array<{ id: string; name: string }> };
  assert.ok(
    manifestBody.catalogs.some((catalog) => catalog.id === `rem.${REMOTE}.movie` && catalog.name === "Remote Films"),
    JSON.stringify(manifestBody.catalogs),
  );
  const bearer = new URL(manifestUrl).pathname.split("/")[2]!;
  const movie = await (await fetch(`${base}/tv-addon/${bearer}/stream/movie/tt1.json`)).json() as {
    streams: Array<{ url: string; title: string; description: string }>;
  };
  const episode = await (await fetch(`${base}/tv-addon/${bearer}/stream/series/tt2:1:2.json`)).json() as {
    streams: Array<{ url: string; title: string; description: string }>;
  };
  assert.equal(movie.streams.length, 1);
  assert.equal(movie.streams[0]!.title, "Heat.mkv", "a failed media-server lookup leaves local playback intact");
  assert.equal(episode.streams.length, 1);
  assert.equal(movie.streams[0]!.title, "Heat.mkv");
  assert.equal(movie.streams[0]!.description, "Heat.mkv");
  assert.equal(episode.streams[0]!.title, "Show.S01E02.mkv");
  assert.equal(episode.streams[0]!.description, "Show.S01E02.mkv");
  assert.match(movie.streams[0]!.url, new RegExp(`^${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/tv-addon/media/[A-Za-z0-9_-]{43}$`));
  assert.equal(movie.streams[0]!.url.includes(bearer), false, "player URLs must not expose the installation bearer");

  const head = await fetch(movie.streams[0]!.url, { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-length"), "16");
  const afterHead = await (await api("/api/stats/streams", { cookie })).json() as Array<{ id: string }>;
  assert.deepEqual(afterHead.filter((row) => row.id.startsWith("addon-")), [], "a HEAD check is no viewing");
  const range = await fetch(movie.streams[0]!.url, { headers: { range: "bytes=0-3" } });
  assert.equal(range.status, 206);
  assert.equal(await range.text(), "0123");
  assert.equal(await (await fetch(episode.streams[0]!.url)).text(), "episode-data");

  const extra = `search=${encodeURIComponent("jak nas")}`;
  const listing = await fetch(`${base}/tv-addon/${bearer}/catalog/movie/lib.${libraryId}.movie/${extra}.json`);
  assert.equal(listing.status, 200, `${await listing.clone().text()}\n${server.log()}`);
  const { metas } = await listing.json() as { metas: Array<{ id: string; name: string }> };
  const title = metas.find((meta) => meta.name === "Jak nás vidí svět");
  assert.ok(title, JSON.stringify(metas));
  assert.match(title.id, /^soff:[A-Za-z0-9_-]{22}$/);
  assert.equal(JSON.stringify(metas).includes(libraryId), false);

  const meta = await fetch(`${base}/tv-addon/${bearer}/meta/movie/${title.id}.json`);
  assert.equal(meta.status, 200, `${await meta.clone().text()}\n${server.log()}`);
  assert.equal(((await meta.json()) as { meta: { id: string } }).meta.id, title.id);

  const unmatched = await fetch(`${base}/tv-addon/${bearer}/stream/movie/${title.id}.json`);
  assert.equal(unmatched.status, 200, `${await unmatched.clone().text()}\n${server.log()}`);
  const { streams: sources } = await unmatched.json() as { streams: Array<{ url: string }> };
  assert.equal(sources.length, 1);
  const unmatchedRange = await fetch(sources[0]!.url, { headers: { range: "bytes=0-3" } });
  assert.equal(unmatchedRange.status, 206);
  assert.equal(await unmatchedRange.text(), "jak-");

  // The statistics see a TV viewing as they see one in the app: running now, in the history
  // once however many Range requests the player made, and in the bytes sent.
  const running = await (await api("/api/stats/streams", { cookie })).json() as Array<{ id: string; title: string; source: string; mode: string; bytes: number }>;
  const tvRows = running.filter((row) => row.id.startsWith("addon-"));
  assert.equal(tvRows.length, 3, JSON.stringify(running));
  assert.ok(tvRows.every((row) => row.source === "library" && row.mode === "direct"));
  const sent = tvRows.reduce((sum, row) => sum + row.bytes, 0);
  assert.equal(sent, "0123".length + "episode-data".length + "jak-".length, "a HEAD sends no body; every byte sent counts");
  for (const url of [movie.streams[0]!.url, episode.streams[0]!.url, sources[0]!.url]) {
    const ticket = new URL(url).pathname.split("/").at(-1)!;
    assert.equal(JSON.stringify(running).includes(ticket), false, "the statistics must not carry a media ticket");
  }
  assert.equal(JSON.stringify(running).includes(bearer), false);
  const history = await (await api("/api/stats/activity?kind=playback", { cookie })).json() as { items: Array<{ title: string; username?: string }> };
  assert.equal(history.items.length, 3, JSON.stringify(history));
  assert.ok(history.items.every((item) => item.username === "viewer"));
});

test("production routing keeps unknown addon paths out of the SPA fallback", async () => {
  const installed = await api("/api/tv-addon/installation", { method: "POST", cookie, body: {} });
  const { manifestUrl } = await installed.json() as { manifestUrl: string };
  const bearer = new URL(manifestUrl).pathname.split("/")[2]!;
  const unknown = await fetch(`${base}/tv-addon/${bearer}/subtitles/movie/tt1.json`);
  assert.equal(unknown.status, 404);
  assert.equal((await unknown.text()).includes("<!doctype html>"), false);
});

test("local title artwork does not follow a symlink outside its library", async () => {
  const installed = await api("/api/tv-addon/installation", { method: "POST", cookie, body: {} });
  const { manifestUrl } = await installed.json() as { manifestUrl: string };
  const bearer = new URL(manifestUrl).pathname.split("/")[2]!;
  const row = `lib.${libraryId}.movie`;
  const outsideListing = await fetch(`${base}/tv-addon/${bearer}/catalog/movie/${row}/search=Outside.json`);
  assert.equal(outsideListing.status, 200, `${await outsideListing.clone().text()}\n${server.log()}`);
  const outside = ((await outsideListing.json()) as { metas: Array<{ name: string; poster: string }> }).metas
    .find((meta) => meta.name === "Outside");
  assert.ok(outside, "the linked title is listed");
  const hidden = await fetch(outside.poster);
  assert.equal(hidden.status, 404);
  assert.equal((await hidden.text()).includes(OUTSIDE_POSTER), false, "the outside file's bytes never travel");

  const normalListing = await fetch(`${base}/tv-addon/${bearer}/catalog/movie/${row}/search=Heat.json`);
  assert.equal(normalListing.status, 200, `${await normalListing.clone().text()}\n${server.log()}`);
  const heat = ((await normalListing.json()) as { metas: Array<{ name: string; poster: string }> }).metas
    .find((meta) => meta.name === "Heat");
  assert.ok(heat, "the normal title is listed");
  const normal = await fetch(heat.poster);
  assert.equal(normal.status, 200);
  assert.equal(await normal.text(), "heat-poster");
});

test("a cookie-free TV Home uses the bearer account's order and favourites", async () => {
  const created = await api("/api/users", {
    method: "POST",
    cookie,
    body: { username: "second", password: "second-password" },
  });
  assert.equal(created.status, 201, `${await created.clone().text()}\n${server.log()}`);
  const second = await created.json() as { id: string };
  const login = await api("/api/auth/login", {
    method: "POST",
    body: { username: "second", password: "second-password" },
  });
  assert.equal(login.status, 200, `${await login.clone().text()}\n${server.log()}`);
  const secondCookie = login.headers.getSetCookie()[0]!.split(";")[0]!;
  const grant = await api(`/api/libraries/${libraryId}`, {
    method: "PATCH",
    cookie,
    body: { visibleTo: [second.id] },
  });
  assert.equal(grant.status, 200, `${await grant.clone().text()}\n${server.log()}`);

  const firstFavorite = await api("/api/library/favorite", {
    method: "POST",
    cookie,
    body: { path: `${libraryId}/Jak nás vidí svět/Jak.nas.vidi.svet.mkv`, favorite: true },
  });
  assert.equal(firstFavorite.status, 200, `${await firstFavorite.clone().text()}\n${server.log()}`);
  const secondFavorite = await api("/api/library/favorite", {
    method: "POST",
    cookie: secondCookie,
    body: { path: `${libraryId}/Heat/Heat.mkv`, favorite: true },
  });
  assert.equal(secondFavorite.status, 200, `${await secondFavorite.clone().text()}\n${server.log()}`);
  const layout = await api("/api/settings", {
    method: "PATCH",
    cookie,
    body: {
      homeLayout: {
        order: ["favorites", "recent"],
        hidden: ["resume", "tonight", "because", "episodes", "completed", "confirm"],
        feeds: [],
      },
    },
  });
  assert.equal(layout.status, 200, `${await layout.clone().text()}\n${server.log()}`);

  const installed = await api("/api/tv-addon/installation", { method: "POST", cookie, body: {} });
  const { manifestUrl } = await installed.json() as { manifestUrl: string };
  const manifest = await fetch(manifestUrl);
  const { catalogs } = await manifest.json() as { catalogs: Array<{ id: string; name: string }> };
  assert.deepEqual(catalogs.slice(0, 2).map((entry) => entry.id), [
    `home.${Buffer.from("favorites").toString("base64url")}`,
    `home.${Buffer.from("recent").toString("base64url")}`,
  ]);
  assert.deepEqual(catalogs.slice(0, 2).map((entry) => entry.name), ["Favourites", "Recently added"]);

  const bearer = new URL(manifestUrl).pathname.split("/")[2]!;
  const favorites = await fetch(
    `${base}/tv-addon/${bearer}/catalog/movie/home.${Buffer.from("favorites").toString("base64url")}.json`,
    { headers: { cookie: secondCookie } },
  );
  assert.equal(favorites.status, 200, `${await favorites.clone().text()}\n${server.log()}`);
  const { metas } = await favorites.json() as { metas: Array<{ id: string; name: string; poster?: string }> };
  assert.equal(metas.length, 1, JSON.stringify(metas));
  assert.match(metas[0]!.id, /^soff:/);
  assert.equal(metas[0]!.name, "Jak nás vidí svět");
  assert.equal(metas.some((entry) => entry.id === "tt1"), false, "the request cookie's account does not replace the bearer");
  assert.ok(metas[0]!.poster);
  const poster = await fetch(metas[0]!.poster!);
  assert.equal(poster.status, 200, `${await poster.clone().text()}\n${server.log()}`);
  assert.equal(await poster.text(), "jak-poster");
  assert.equal(JSON.stringify(metas).includes(second.id), false, "the profile id never reaches a TV catalogue");
});

test("a position reported by the TV shows in the account's Continue watching", async () => {
  const installed = await api("/api/tv-addon/installation", { method: "POST", cookie, body: {} });
  const { manifestUrl } = await installed.json() as { manifestUrl: string };
  const event = (type: string, id: string, action: string, position: number) => fetch(manifestUrl.replace(
    /manifest\.json$/, `player/${type}/${encodeURIComponent(id)}/action=${action}&currentTime=${position * 1000}&duration=6000000.json`));
  const rows = async () => await (await api("/api/progress", { cookie })).json() as Array<{ key: string; position: number; duration: number; title: string; path?: string }>;
  const paused = await event("movie", "tt1", "pause", 600);
  assert.equal(paused.status, 200, server.log());
  assert.deepEqual(await paused.json(), { success: true });
  assert.deepEqual(await (await event("series", "tt2:1:2", "stop", 900)).json(), { success: true });
  const kept = await rows();
  assert.deepEqual(kept.map((row) => [row.key, row.position, row.duration]).sort(), [
    ["movie:tt1", 600, 6000], ["series:tt2:1:2", 900, 6000],
  ]);
  assert.ok(kept.every((row) => row.path?.includes("mkv")), JSON.stringify(kept));

  await event("movie", "tt1", "start", 0);
  assert.equal((await rows()).find((row) => row.key === "movie:tt1")?.position, 600, "opening the film again keeps the position");
  await event("movie", "tt1", "stop", 5_900);
  assert.equal((await rows()).some((row) => row.key === "movie:tt1"), false, "a finished film leaves the row");

  const off = await api("/api/settings", { method: "PATCH", cookie, body: { trackProgress: false } });
  assert.equal(off.status, 200, `${await off.clone().text()}\n${server.log()}`);
  assert.deepEqual(await (await event("movie", "tt1", "pause", 700)).json(), { success: false });
  assert.equal((await rows()).some((row) => row.key === "movie:tt1"), false);
  await api("/api/settings", { method: "PATCH", cookie, body: { trackProgress: true } });
});

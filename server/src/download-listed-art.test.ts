import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { defaultDownloadSettings } from "./naming.js";
import { SCHEMA_VERSION } from "./store.js";
import { spawnServer, type SpawnedServer } from "./test-server.js";

/** An addon may name one picture in its list and others on the title's own page. The library keeps
 *  the one the list drew, also when the stored copy has to be made again. */

const libraryId = "lib_12345678";
/** Its folders are never written to, so its pictures go to the generated store. */
const storedLibraryId = "lib_87654321";
const size = { listed: [640, 360], cover: [1920, 1080], sheet: [1600, 900], tall: [400, 600] } as const;

/** Enough of a PNG for its size to be read; the label tells the pictures apart. */
const picture = (name: keyof typeof size) => {
  const data = Buffer.alloc(24);
  data.writeUInt32BE(0x89504e47, 0);
  data.writeUInt32BE(size[name][0], 16);
  data.writeUInt32BE(size[name][1], 20);
  return Buffer.concat([data, Buffer.from(name)]);
};

let base = "";
let workDir = "";
let root = "";
let storedRoot = "";
let cookie = "";
let server: SpawnedServer;
let addon: Server;
let versions = 0;

const api = (pathname: string, body?: unknown) => fetch(`${server.base}${pathname}`, {
  method: body === undefined ? "GET" : "POST",
  headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

const waitFor = async <T>(what: string, read: () => Promise<T | undefined>, timeout = 20_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read().catch(() => undefined);
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${what}\n${server.log().slice(-4000)}`);
};

const pictureOf = async (file: string) => (await readFile(file)).subarray(24).toString("utf8");
const isPicture = (file: string, name: string) => async () => (await pictureOf(file)) === name ? true : undefined;

const save = async (id: string, title: string, art: Record<string, string>, target?: { root: string; libraryId: string }) => {
  const streams = await (await api(`/api/streams/movie/${id}`)).json() as Array<{ sourceId: string }>;
  assert.ok(streams[0]?.sourceId, server.log());
  const answer = await api("/api/downloads", {
    title, sourceId: streams[0].sourceId, media: { kind: "movie", title, year: 2026, id, metaType: "movie", ...art },
    ...(target ? { target: { libraryId: target.libraryId, subfolder: "", layout: "structured" } } : {}),
  });
  assert.equal(answer.status, 201, `${await answer.clone().text()}\n${server.log()}`);
  const folder = path.join(target?.root ?? root, `${title} (2026)`);
  await waitFor(`${title} in the library`, async () => (await stat(path.join(folder, `${title} (2026).mp4`))).isFile() ? true : undefined);
  return { folder, poster: path.join(folder, "poster.jpg"), backdrop: path.join(folder, "backdrop.jpg") };
};

/** The listing asks for a missing picture, which is what makes the server draw it again. */
const redraw = (file: string, name: string) => waitFor(`${path.basename(file)} drawn again as ${name}`, async () => {
  await api(`/api/library/browse?path=${libraryId}`);
  return isPicture(file, name)();
});

before(async () => {
  addon = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://addon");
    const json = (body: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    const id = /\/(tt\d+)\.json$/.exec(url.pathname)?.[1];
    if (url.pathname.startsWith("/meta/")) {
      return json({ meta: { id, type: "movie", name: id, poster: `${base}/cover.png`, background: `${base}/sheet.png` } });
    }
    if (url.pathname.startsWith("/stream/")) return json({ streams: [{ url: `${base}/${id}-${versions += 1}.mp4`, name: "Film" }] });
    const name = /^\/(\w+)\.png$/.exec(url.pathname)?.[1] as keyof typeof size | undefined;
    if (name) { res.writeHead(200, { "content-type": "image/png" }); res.end(picture(name)); return; }
    res.writeHead(200, { "content-type": "video/mp4", "content-length": "2048" });
    res.end(Buffer.alloc(2048, 1));
  });
  await new Promise<void>((resolve) => addon.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(addon.address() as { port: number }).port}`;

  workDir = await mkdtemp(path.join(tmpdir(), "stremio-listed-art-"));
  const dataDir = path.join(workDir, "data");
  root = path.join(workDir, "roots", "Films");
  storedRoot = path.join(workDir, "roots", "Stored");
  await mkdir(root, { recursive: true });
  await mkdir(storedRoot, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dataDir, "state.json"), JSON.stringify({
    schemaVersion: SCHEMA_VERSION,
    libraries: [{ id: libraryId, name: "Films", type: "movie", root, enabled: true, order: 0, addedAt: "2026-01-01T00:00:00.000Z", writeArtwork: true },
      { id: storedLibraryId, name: "Stored", type: "movie", root: storedRoot, enabled: true, order: 1, addedAt: "2026-01-01T00:00:00.000Z", writeArtwork: false }],
    addons: [{
      key: "fake", manifestUrl: `${base}/manifest.json`, role: "both", enabled: true, globalSearch: true, addedAt: "2026-01-01T00:00:00.000Z",
      manifest: { id: "fake", name: "Fake", version: "1", resources: ["meta", "stream"], types: ["movie"], idPrefixes: ["tt"] },
      downloadSettings: defaultDownloadSettings(),
    }],
    defaultsInstalled: true,
    settings: { defaultMovieLibrary: libraryId, secureMode: false },
  }, null, 2));
  server = await spawnServer({
    DATA_DIR: dataDir, DOWNLOAD_DIR: path.join(workDir, "downloads"), LIBRARY_ROOTS: path.join(workDir, "roots"),
    LIBRARY_AUTO_SCAN: "0", ADDON_AUTO_REFRESH: "0", ALLOW_PRIVATE_ADDONS: "1",
  });
  const setup = await fetch(`${server.base}/api/auth/setup`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "art", password: "art-password" }),
  });
  assert.equal(setup.status, 201, server.log());
  cookie = setup.headers.getSetCookie()[0]!.split(";")[0]!;
});

after(async () => {
  await server?.stop();
  addon?.close();
  await rm(workDir, { recursive: true, force: true });
});

test("a landscape picture from the list fills both variants, not the title page's backdrop", async () => {
  const saved = await save("tt1", "Wide", { poster: `${base}/listed.png` });
  await waitFor("the listed poster", isPicture(saved.poster, "listed"));
  await waitFor("the listed picture as the backdrop", isPicture(saved.backdrop, "listed"));
});

test("a portrait poster from the list leaves the wide variant to the title page's backdrop", async () => {
  const saved = await save("tt2", "Tall", { poster: `${base}/tall.png` });
  await waitFor("the listed poster", isPicture(saved.poster, "tall"));
  await waitFor("the title page's backdrop", isPicture(saved.backdrop, "sheet"));
});

test("a stored picture made again is still the one the list drew", async () => {
  const saved = await save("tt3", "Again", { poster: `${base}/listed.png` });
  await waitFor("the listed poster", isPicture(saved.poster, "listed"));
  await waitFor("the listed backdrop", isPicture(saved.backdrop, "listed"));
  await rm(saved.poster);
  await rm(saved.backdrop);
  await redraw(saved.poster, "listed");
  await redraw(saved.backdrop, "listed");
});

test("another version saved without the list's pictures keeps the ones the title already has", async () => {
  const saved = await save("tt4", "Twice", { poster: `${base}/listed.png` });
  await waitFor("the listed poster", isPicture(saved.poster, "listed"));
  await rm(saved.poster);
  await rm(saved.backdrop, { force: true });
  // A library tile's own address is not a picture an addon named.
  await save("tt4", "Twice", { poster: "/api/library/thumb?dir=Twice" });
  await waitFor("the listed poster again", isPicture(saved.poster, "listed"));
});

test("a poster the folder already has does not cost the title the list's wide picture", async () => {
  const folder = path.join(storedRoot, "Owned (2026)");
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, "poster.jpg"), "THE USER'S OWN POSTER");
  await save("tt5", "Owned", { poster: `${base}/listed.png` }, { root: storedRoot, libraryId: storedLibraryId });
  const store = path.join(workDir, "data", "artwork", storedLibraryId);
  const stored = async () => Promise.all((await readdir(store)).filter((file) => file.endsWith(".jpg")).map((file) => pictureOf(path.join(store, file))));
  await waitFor("the wide picture in the store", async () => (await stored()).length === 1 ? true : undefined);
  // The metadata's backdrop used to follow on its heels.
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.deepEqual(await stored(), ["listed"]);
});

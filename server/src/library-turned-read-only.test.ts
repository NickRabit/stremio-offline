import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { hashPassword } from "./auth.js";
import { spawnServer, type SpawnedServer } from "./test-server.js";

/** A library set up writable whose disk came back read-only (a NAS remounted `:ro`): the
 *  stored record still says writable and is still the movie default, but the probe says
 *  otherwise, and a download has to follow the probe. */

const ADMIN = "usr_aaaaaaaa";
const ARCHIVE = "lib_aaaaaaaa";
const DOWNLOADS = "lib_bbbbbbbb";

let workDir = "";
let archiveRoot = "";
let server: SpawnedServer | undefined;
let cookie = "";

const skip = process.platform === "win32"
  ? "a directory mode does not make a Windows folder read-only, so the probe cannot be refused"
  : typeof process.getuid === "function" && process.getuid() === 0
    ? "root ignores directory permissions, so the probe cannot be refused"
    : false;

const api = (pathname: string, init: { method?: string; body?: unknown } = {}) =>
  fetch(`${server!.base}${pathname}`, {
    method: init.method ?? "GET",
    headers: { cookie, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

before(async () => {
  if (skip) return;
  workDir = await mkdtemp(path.join(tmpdir(), "stremio-turned-read-only-"));
  const dataDir = path.join(workDir, "data");
  archiveRoot = path.join(workDir, "archive");
  const downloadsRoot = path.join(workDir, "downloads");
  await mkdir(dataDir, { recursive: true });
  await mkdir(path.join(archiveRoot, "Films"), { recursive: true });
  await mkdir(path.join(downloadsRoot, "Incoming"), { recursive: true });
  await writeFile(path.join(downloadsRoot, "Incoming", "Heat.mkv"), "video");
  await chmod(archiveRoot, 0o555);
  const library = (id: string, name: string, root: string, order: number) =>
    ({ id, name, type: "mixed", root, enabled: true, order, addedAt: "2026-01-01T00:00:00.000Z", writeArtwork: false });
  await writeFile(path.join(dataDir, "state.json"), JSON.stringify({
    schemaVersion: 3,
    addons: [],
    defaultsInstalled: true,
    // The archive was the movie default while it was still writable.
    settings: { defaultMovieLibrary: ARCHIVE },
    libraries: [library(ARCHIVE, "Archive", archiveRoot, 0), library(DOWNLOADS, "Downloads", downloadsRoot, 1)],
    users: [{
      id: ADMIN, username: "ada", passwordHash: await hashPassword("admin-password"), secret: ADMIN.padEnd(64, "0"), role: "admin",
      createdAt: "2026-01-01T00:00:00.000Z", permissions: { downloadToLibrary: true, downloadToDevice: true }, permissionsVersion: 0,
    }],
    userData: { [ADMIN]: { prefs: {}, favorites: [], watchlist: {}, progress: {}, watchedSeries: {}, watchedTitles: {} } },
  }, null, 2));
  server = await spawnServer({
    DATA_DIR: dataDir,
    DOWNLOAD_DIR: downloadsRoot,
    LIBRARY_ROOTS: `${downloadsRoot},${archiveRoot}`,
    LIBRARY_AUTO_SCAN: "0",
    ADDON_AUTO_REFRESH: "0",
  });
  const login = await api("/api/auth/login", { method: "POST", body: { username: "ada", password: "admin-password" } });
  assert.equal(login.status, 200, server.log());
  cookie = login.headers.getSetCookie()[0]!.split(";")[0]!;
});

after(async () => {
  await server?.stop();
  if (archiveRoot) await chmod(archiveRoot, 0o755).catch(() => undefined);
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

test("a download with no library skips a default whose disk turned read-only", { skip }, async () => {
  const libraries = await (await api("/api/libraries")).json() as Array<{ id: string; readOnly?: boolean }>;
  assert.equal(libraries.find((entry) => entry.id === ARCHIVE)?.readOnly, true, "the probe has to find the archive read-only");
  const source = await api("/api/library/source", { method: "POST", body: { path: `${DOWNLOADS}/Incoming/Heat.mkv` } });
  assert.equal(source.status, 200, server!.log());
  const { sourceId } = await source.json() as { sourceId: string };
  const queued = await api("/api/downloads", {
    method: "POST",
    body: { sourceId, title: "Heat", media: { kind: "movie", title: "Heat", year: 1995 } },
  });
  const job = await queued.json() as { libraryId?: string; target?: string; status?: string };
  assert.equal(queued.status, 201, JSON.stringify(job));
  assert.equal(job.libraryId, DOWNLOADS, JSON.stringify(job));
});

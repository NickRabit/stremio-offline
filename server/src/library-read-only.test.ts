import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { spawnServer, type SpawnedServer } from "./test-server.js";

/** A library whose root refuses the write probe is read-only, while the folders inside it still
 *  accept writes: whatever is refused here is refused by the server, not by the disk. */

const USERNAME = "keeper";
const PASSWORD = "keeper-password";
const VIDEO = "Films/Heat.mkv";
const SUBTITLE = "Films/Heat.en.srt";

let workDir = "";
let root = "";
let downloads = "";
let server: SpawnedServer | undefined;
let cookie = "";
let readOnlyId = "";
let downloadsId = "";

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

const refusal = async (response: Response) => ({ status: response.status, key: (await response.json() as { messageKey?: string }).messageKey });
const exists = async (file: string) => Boolean(await stat(file).catch(() => undefined));
const key = (relative: string) => `${readOnlyId}/${relative}`;

before(async () => {
  if (skip) return;
  workDir = await mkdtemp(path.join(tmpdir(), "stremio-read-only-library-"));
  const dataDir = path.join(workDir, "data");
  root = path.join(workDir, "archive");
  downloads = path.join(workDir, "downloads");
  await mkdir(dataDir, { recursive: true });
  await mkdir(downloads, { recursive: true });
  await mkdir(path.join(root, "Films"), { recursive: true });
  await writeFile(path.join(root, VIDEO), "video");
  await writeFile(path.join(root, SUBTITLE), "subtitle");
  await writeFile(path.join(dataDir, "state.json"), JSON.stringify({ addons: [], defaultsInstalled: true }));
  await chmod(root, 0o555);
  server = await spawnServer({
    DATA_DIR: dataDir,
    DOWNLOAD_DIR: downloads,
    LIBRARY_ROOTS: `${downloads},${root}`,
    LIBRARY_AUTO_SCAN: "0",
    ADDON_AUTO_REFRESH: "0",
  });
  const setup = await api("/api/auth/setup", { method: "POST", body: { username: USERNAME, password: PASSWORD } });
  assert.equal(setup.status, 201, server.log());
  cookie = setup.headers.getSetCookie()[0]!.split(";")[0]!;
  const created = await api("/api/libraries", { method: "POST", body: { name: "Archive", type: "mixed", root } });
  assert.equal(created.status, 201, server.log());
  const library = await created.json() as { id: string; readOnly?: boolean };
  assert.equal(library.readOnly, true, "the probe has to find the root read-only");
  readOnlyId = library.id;
  const listed = await (await api("/api/libraries")).json() as Array<{ id: string; root: string }>;
  downloadsId = listed.find((entry) => entry.id !== readOnlyId)!.id;
});

after(async () => {
  await server?.stop();
  if (root) await chmod(root, 0o755).catch(() => undefined);
  if (workDir) await rm(workDir, { recursive: true, force: true });
});

test("a file in a read-only library cannot be renamed", { skip }, async () => {
  const response = await api("/api/library/rename", { method: "POST", body: { path: key(VIDEO), name: "Thief.mkv" } });
  assert.deepEqual(await refusal(response), { status: 409, key: "err.libraryReadOnly" });
  assert.equal(await exists(path.join(root, VIDEO)), true);
});

test("a file in a read-only library cannot be deleted", { skip }, async () => {
  const response = await api(`/api/library/item?path=${encodeURIComponent(key(VIDEO))}`, { method: "DELETE" });
  assert.deepEqual(await refusal(response), { status: 409, key: "err.libraryReadOnly" });
  assert.equal(await exists(path.join(root, VIDEO)), true);
  assert.equal(await exists(path.join(root, SUBTITLE)), true);
});

test("no folder is created inside a read-only library", { skip }, async () => {
  const response = await api("/api/library/folder", { method: "POST", body: { path: key("Films"), name: "New" } });
  assert.deepEqual(await refusal(response), { status: 409, key: "err.libraryReadOnly" });
  assert.equal(await exists(path.join(root, "Films", "New")), false);
});

test("an item is not moved out of a read-only library, only copied", { skip }, async () => {
  const moved = await api("/api/library/move", { method: "POST", body: { path: key(VIDEO), folder: downloadsId } });
  assert.deepEqual(await refusal(moved), { status: 409, key: "err.libraryReadOnlyMove" });
  assert.equal(await exists(path.join(root, VIDEO)), true);
  assert.deepEqual(await readdir(downloads), []);

  const copied = await api("/api/library/move", { method: "POST", body: { path: key(VIDEO), folder: downloadsId, copy: true } });
  assert.equal(copied.status, 200, server!.log());
  assert.equal(await exists(path.join(root, VIDEO)), true);
  assert.equal(await exists(path.join(downloads, "Heat.mkv")), true);
});

test("nothing is moved or copied into a read-only library", { skip }, async () => {
  await writeFile(path.join(downloads, "Ronin.mkv"), "video");
  for (const copy of [false, true]) {
    const response = await api("/api/library/move", {
      method: "POST", body: { path: `${downloadsId}/Ronin.mkv`, folder: key("Films"), copy },
    });
    assert.deepEqual(await refusal(response), { status: 409, key: "err.libraryReadOnly" });
  }
  assert.equal(await exists(path.join(downloads, "Ronin.mkv")), true);
  assert.equal(await exists(path.join(root, "Films", "Ronin.mkv")), false);
});

test("a queued delete of a read-only item fails with the read-only reason", { skip }, async () => {
  const queued = await api("/api/library/ops", { method: "POST", body: { op: "delete", items: [key(VIDEO)] } });
  assert.equal(queued.status, 202, server!.log());
  const { id } = await queued.json() as { id: string };
  let job: { status: string; results: Array<{ ok: boolean; error?: string }> } | undefined;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const jobs = (await (await api("/api/library/ops")).json() as { jobs: Array<NonNullable<typeof job> & { id: string }> }).jobs;
    job = jobs.find((entry) => entry.id === id);
    // A job waits as "paused" until the queue takes it.
    if (job && job.status !== "paused" && job.status !== "running") break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(job?.status, "failed");
  assert.match(job!.results[0]!.error ?? "", /read-only/);
  assert.equal(await exists(path.join(root, VIDEO)), true);
});

test("a read-only library cannot be made the download default", { skip }, async () => {
  for (const field of ["defaultMovie", "defaultSeries"]) {
    const response = await api(`/api/libraries/${readOnlyId}`, { method: "PATCH", body: { [field]: true } });
    assert.deepEqual(await refusal(response), { status: 400, key: "err.libraryDefaultReadOnly" });
  }
  const listed = await (await api("/api/libraries")).json() as Array<{ id: string; defaultMovie: boolean; defaultSeries: boolean }>;
  const archive = listed.find((entry) => entry.id === readOnlyId)!;
  assert.equal(archive.defaultMovie, false);
  assert.equal(archive.defaultSeries, false);
});

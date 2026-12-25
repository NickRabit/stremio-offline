import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import type { OpsState } from "./library-ops.js";
import { captureTransferIdentity } from "./library-recovery.js";
import { spawnServer, type SpawnedServer } from "./test-server.js";

const PASSWORD = "library-rights-password";
let workDir = "";
let server: SpawnedServer;
let adminCookie = "";
/** Films with Kids inside it, and Shows beside them. */
const libraries = { films: "", kids: "", shows: "" };
const accounts: Record<"manager" | "viewer" | "child", { id: string; cookie: string }> = {
  manager: { id: "", cookie: "" }, viewer: { id: "", cookie: "" }, child: { id: "", cookie: "" },
};

const exists = (relative: string) => stat(path.join(workDir, "media", relative)).then(() => true, () => false);
const put = async (relative: string) => {
  const file = path.join(workDir, "media", relative);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `video ${relative}`);
};
const boot = async () => {
  server = await spawnServer({
    DATA_DIR: path.join(workDir, "data"), DOWNLOAD_DIR: path.join(workDir, "downloads"),
    LIBRARY_ROOTS: path.join(workDir, "media"), LIBRARY_AUTO_SCAN: "0", ADDON_AUTO_REFRESH: "0",
  });
};
const send = async (cookie: string, method: string, pathname: string, body?: unknown) => {
  const response = await fetch(`${server.base}${pathname}`, {
    method, headers: { cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, text, body: response.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text, cookie: response.headers.getSetCookie()[0]?.split(";")[0] ?? "" };
};
const asAdmin = async (method: string, pathname: string, body?: unknown) => {
  const answer = await send(adminCookie, method, pathname, body);
  assert.ok(answer.status < 300, `${method} ${pathname}: ${answer.status} ${answer.text}\n${server.log()}`);
  return answer.body;
};
const setRole = (account: keyof typeof accounts, library: string, roleId: string | null) =>
  asAdmin("PUT", `/api/libraries/${library}/roles/${accounts[account].id}`, { roleId });
const see = (library: string, ...ids: string[]) => asAdmin("PATCH", `/api/libraries/${library}`, { visibleTo: ids });

const finished = async (cookie: string, id: string) => {
  for (let attempt = 0; attempt < 600; attempt += 1) {
    const jobs = (await send(cookie, "GET", "/api/library/ops")).body.jobs as OpsState[];
    const job = jobs.find((entry) => entry.id === id);
    if (job?.finishedAt) return job;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`The job never finished\n${server.log()}`);
};

before(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "stremio-library-rights-"));
  await mkdir(path.join(workDir, "data"));
  await writeFile(path.join(workDir, "data", "state.json"), JSON.stringify({ addons: [], defaultsInstalled: true }));
  for (const folder of ["films", "films/Kids", "shows"]) await mkdir(path.join(workDir, "media", folder), { recursive: true });
  await boot();
  const setup = await send("", "POST", "/api/auth/setup", { username: "ada", password: PASSWORD });
  assert.equal(setup.status, 201, setup.text);
  adminCookie = setup.cookie;
  for (const [name, folder] of [["films", "films"], ["kids", "films/Kids"], ["shows", "shows"]] as const) {
    libraries[name] = (await asAdmin("POST", "/api/libraries", { name, type: "mixed", root: path.join(workDir, "media", folder) })).id;
  }
  for (const name of ["manager", "viewer", "child"] as const) {
    const { id } = await asAdmin("POST", "/api/users", { username: `${name}-account`, password: PASSWORD, child: name === "child", ...(name === "child" ? { roleId: "library-manager" } : {}) });
    accounts[name] = { id, cookie: (await send("", "POST", "/api/auth/login", { username: `${name}-account`, password: PASSWORD })).cookie };
  }
  const { manager, viewer, child } = accounts;
  await see(libraries.films, manager.id, viewer.id, child.id);
  await see(libraries.kids, manager.id, child.id);
  await see(libraries.shows, manager.id);
  await setRole("manager", libraries.films, "library-manager");
});
after(async () => {
  await server?.stop();
  await rm(workDir, { recursive: true, force: true });
});

/** Every route of the enforcement table, aimed at one item of one library. */
const attempts = (library: string, item = "Title.mkv"): Array<[string, string, unknown?]> => {
  const key = `${library}/${item}`;
  const parent = path.posix.dirname(key);
  return [
    ["DELETE", `/api/library/item?path=${encodeURIComponent(key)}`],
    ["POST", "/api/library/folder", { path: parent, name: "New" }],
    ["POST", "/api/library/rename", { path: key, name: "Other.mkv" }],
    ["POST", "/api/library/rename-plan", { items: [key] }],
    ["POST", "/api/library/move", { path: key, folder: parent }],
    ["POST", "/api/library/match", { path: key, type: "movie", id: "tt0113277" }],
    ["POST", "/api/library/match", { path: key, skipLookup: true }],
    ["DELETE", `/api/library/suggestion?key=${encodeURIComponent(key)}`],
    ["GET", `/api/library/search?query=title&type=movie&path=${encodeURIComponent(key)}`],
    ...["delete", "unmatch", "artwork"].map((op): [string, string, unknown] => ["POST", "/api/library/ops", { op, items: [key] }]),
    ["POST", "/api/library/ops", { op: "rename", items: [key], names: { [key]: "Other.mkv" } }],
    ["POST", "/api/library/ops", { op: "move", items: [key], target: parent }],
    ["POST", "/api/library/ops", { op: "match", items: [key], type: "movie", id: "tt0113277" }],
    ["POST", "/api/library/ops", { op: "skipLookup", items: [key], skipLookup: true }],
    ["POST", "/api/library/ops", { op: "mosaic", items: [key], mosaic: false }],
  ];
};

test("every route refuses without the right, hides what the account does not see, and stays shut to a child", async () => {
  await put("films/Title.mkv");
  await put("films/Kids/Title.mkv");
  await put("shows/Title.mkv");
  const refuse = async (account: keyof typeof accounts, library: string, status: number, item?: string) => {
    for (const [method, pathname, body] of attempts(library, item)) {
      const answer = await send(accounts[account].cookie, method, pathname, body);
      assert.equal(answer.status, status, `${account}: ${method} ${pathname} ${JSON.stringify(body)} ${answer.text}`);
      assert.equal(answer.text.includes(workDir), false);
    }
  };
  await refuse("viewer", libraries.films, 403);
  await refuse("viewer", libraries.shows, 404);
  // Without the right in the outer library nothing in it is looked up, so nothing is given away.
  await refuse("viewer", libraries.films, 403, "Kids/Title.mkv");
  await refuse("manager", libraries.shows, 403);
  await refuse("manager", libraries.films, 403, "Kids/Title.mkv");
  await refuse("child", libraries.films, 403);
  for (const operation of [{ op: "forget", items: [`${libraries.films}/Title.mkv`] }, { op: "favorite", favorite: true, items: [`${libraries.films}/Title.mkv`] }]) {
    assert.equal((await send(accounts.manager.cookie, "POST", "/api/library/ops", operation)).status, 403);
  }
  assert.equal((await send(accounts.manager.cookie, "GET", "/api/library/scan")).status, 403);
  for (const file of ["films/Title.mkv", "films/Kids/Title.mkv", "shows/Title.mkv"]) assert.equal(await exists(file), true, file);
});

test("a library role is enough to look after that library, and only that one", async () => {
  const { cookie } = accounts.manager;
  await put("films/Old.mkv");
  const films = libraries.films;
  assert.equal((await send(cookie, "POST", "/api/library/folder", { path: films, name: "Drama" })).status, 201);
  assert.equal((await send(cookie, "POST", "/api/library/rename", { path: `${films}/Old.mkv`, name: "New.mkv" })).status, 200);
  assert.equal((await send(cookie, "POST", "/api/library/move", { path: `${films}/New.mkv`, folder: `${films}/Drama` })).status, 200);
  assert.equal(await exists("films/Drama/New.mkv"), true);
  assert.equal((await send(cookie, "POST", "/api/library/match", { path: `${films}/Drama/New.mkv`, skipLookup: true })).status, 200);
  const away = await send(cookie, "POST", "/api/library/move", { path: `${films}/Drama/New.mkv`, folder: libraries.shows });
  assert.equal(away.status, 403);
  const copied = await send(cookie, "POST", "/api/library/move", { path: `${libraries.shows}/Title.mkv`, folder: `${films}/Drama`, copy: true });
  assert.equal(copied.status, 200, copied.text);
  assert.equal((await send(cookie, "DELETE", `/api/library/item?path=${encodeURIComponent(`${films}/Kids`)}`)).status, 403);
  assert.equal((await send(cookie, "DELETE", `/api/library/item?path=${encodeURIComponent(`${films}/Drama/New.mkv`)}`)).status, 204);
  assert.equal(await exists("films/Drama/New.mkv"), false);
  const logged = JSON.stringify(await asAdmin("GET", "/api/logs"));
  for (const line of ["Folder created in the library", "Renamed in the library", "Deleted from the library"]) {
    assert.ok(logged.includes(line), line);
  }
  assert.ok(logged.includes("manager-account"), "each change names who made it");

  const listed = (await send(cookie, "GET", "/api/libraries")).body as Array<Record<string, unknown>>;
  assert.deepEqual(Object.fromEntries(listed.map((entry) => [entry.id, entry.rights])), {
    [films]: { editMetadata: true, manageFiles: true },
    [libraries.kids]: { editMetadata: false, manageFiles: false },
    [libraries.shows]: { editMetadata: false, manageFiles: false },
  });
  for (const entry of listed) for (const secret of ["visibleTo", "roleOverrides", "root"]) assert.equal(secret in entry, false, secret);
  const rooted = async (query: string) => ((await send(cookie, "GET", `/api/library/folders${query}`)).body.folders as Array<{ path: string }>).map((entry) => entry.path.split("/")[0]);
  assert.deepEqual([...new Set(await rooted("?for=files"))], [films]);
});

test("a disk's answer reaches an ordinary account without the path on the host", { skip: process.platform === "win32" || process.getuid?.() === 0 ? "the permission bits do not lock a folder here" : false }, async () => {
  const { cookie } = accounts.manager;
  await put("films/Locked/One.mkv");
  const locked = path.join(workDir, "media", "films", "Locked");
  await chmod(locked, 0o555);
  try {
    const answer = await send(cookie, "DELETE", `/api/library/item?path=${encodeURIComponent(`${libraries.films}/Locked/One.mkv`)}`);
    assert.ok(answer.status >= 400, answer.text);
    assert.equal(answer.text.includes(workDir), false, answer.text);
    assert.equal(await exists("films/Locked/One.mkv"), true);
    const asOwner = await send(adminCookie, "DELETE", `/api/library/item?path=${encodeURIComponent(`${libraries.films}/Locked/One.mkv`)}`);
    assert.ok(asOwner.text.includes(locked), "the disk did refuse, and the administrator is told where");
  } finally { await chmod(locked, 0o755); }
});

test("a job covers every item it names, and only its owner sees or stops it", async () => {
  const { manager, viewer } = accounts;
  await put("films/Bulk.mkv");
  const mixed = { op: "delete", items: [`${libraries.films}/Bulk.mkv`, `${libraries.shows}/Title.mkv`] };
  assert.equal((await send(manager.cookie, "POST", "/api/library/ops", mixed)).status, 403);
  assert.equal(await exists("films/Bulk.mkv"), true);
  const own = await send(manager.cookie, "POST", "/api/library/ops", { op: "delete", items: [`${libraries.films}/Bulk.mkv`] });
  assert.ok(own.status < 300, own.text);
  const id = own.body.id as string;
  assert.equal((await finished(manager.cookie, id)).status, "completed");
  assert.deepEqual((await send(viewer.cookie, "GET", "/api/library/ops")).body.jobs, []);
  assert.equal((await send(viewer.cookie, "DELETE", `/api/library/ops/${id}`)).status, 404);
  assert.ok(((await asAdmin("GET", "/api/library/ops")).jobs as OpsState[]).some((job) => job.id === id));
});

test("after a restart a job goes on only as far as its account still may, and what was begun is finished", async () => {
  const { manager } = accounts;
  for (const file of ["films/First.mkv", "films/Second.mkv", "films/Unowned.mkv", "films/Moved.mkv"]) await put(file);
  await server.stop();
  // A move whose file was across when the server stopped, with nothing recorded about it yet.
  const sourceIdentity = await captureTransferIdentity(path.join(workDir, "media", "films/Moved.mkv"));
  await rename(path.join(workDir, "media", "films/Moved.mkv"), path.join(workDir, "media", "shows/Moved.mkv"));
  const now = new Date().toISOString();
  const job = (id: string, operation: Record<string, unknown>, step?: unknown) => ({
    id, operation, op: operation.op, status: "running", total: (operation.items as string[]).length, done: 0, failed: 0,
    bytes: 0, bytesTotal: 0, startedAt: now, results: [], notifyPending: true, ...(step ? { step } : {}),
  });
  const moved = `${libraries.films}/Moved.mkv`;
  const destination = `${libraries.shows}/Moved.mkv`;
  await writeFile(path.join(workDir, "data", "library-ops.json"), JSON.stringify({ version: 2, jobs: [
    job("job-lost", { op: "delete", items: [`${libraries.films}/First.mkv`, `${libraries.films}/Second.mkv`], ownerUserId: accounts.viewer.id }),
    job("job-begun", { op: "move", items: [moved], target: libraries.shows, ownerUserId: accounts.viewer.id },
      { item: moved, data: { phase: "moving", copy: false, from: moved, to: destination, sourceIdentity, publishedIdentity: null, carried: [], sidecars: [], unit: moved } }),
    job("job-server", { op: "delete", items: [`${libraries.films}/Unowned.mkv`] }),
  ] }));
  await boot();
  const lost = await finished(adminCookie, "job-lost");
  assert.deepEqual(lost.results.map((result) => result.errorKey), ["err.notAllowed", "err.notAllowed"]);
  assert.equal(await exists("films/First.mkv"), true);
  const begun = await finished(adminCookie, "job-begun");
  assert.equal(begun.status, "completed", JSON.stringify(begun.results));
  assert.equal((await finished(adminCookie, "job-server")).status, "completed");
  assert.equal(await exists("films/Unowned.mkv"), false, "the server's own clean-up names nobody");
  assert.equal((await send(manager.cookie, "GET", "/api/library/ops")).body.jobs.length, 0);
});

test("taking the visibility away takes the library role with it", async () => {
  const { manager, viewer } = accounts;
  await see(libraries.films, viewer.id);
  assert.equal((await send(manager.cookie, "POST", "/api/library/folder", { path: libraries.films, name: "Late" })).status, 404);
  await see(libraries.films, viewer.id, manager.id);
  assert.equal((await send(manager.cookie, "POST", "/api/library/folder", { path: libraries.films, name: "Late" })).status, 403);
  const state = JSON.parse(await readFile(path.join(workDir, "data", "state.json"), "utf8")) as { libraries: Array<{ roleOverrides?: unknown }> };
  assert.ok(state.libraries.every((library) => library.roleOverrides === undefined));
});

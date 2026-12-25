import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { ArtworkCache } from "./artwork-cache.js";
import { captureTransferIdentity } from "./library-recovery.js";
import { toPosix } from "./libraries.js";
import { spawnServer, type SpawnedServer } from "./test-server.js";

/** What a queued move does when the server stopped in the middle of it. The rules live in
 *  `index.ts`, so the server is booted, stopped, its data directory edited by hand the way a
 *  crash would have left it, and booted again -- which is the only way to see the resume. */

const waitFor = async <T>(what: string, read: () => Promise<T | undefined>, timeout = 30_000) => {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read().catch(() => undefined);
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
};

const exists = async (file: string) => Boolean(await stat(file).catch(() => undefined));

const USERNAME = "recoverer";
const PASSWORD = "recover-password";
const SEASON = "Show/Season 1";
const ITEM = `${SEASON}/01 - X.mkv`;
const TARGET_NAME = "01 - X.mkv";
const SECOND = "Movie";
const SECOND_ITEM = `${SECOND}/movie.mkv`;

interface OpsJob {
  id: string; status: string; done: number; failed: number;
  error?: string; errorKey?: string;
  results: Array<{ path: string; ok: boolean; to?: string; error?: string; errorKey?: string }>;
}

interface Env {
  workDir: string;
  dataDir: string;
  aRoot: string;
  bRoot: string;
  cRoot: string;
  artworkCap?: string;
  server?: SpawnedServer;
  base: string;
  cookie: string;
  a: string;
  b: string;
}

const api = (env: Env, pathname: string, init: { method?: string; body?: unknown } = {}) =>
  fetch(`${env.base}${pathname}`, {
    method: init.method ?? "GET",
    headers: { ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...(env.cookie ? { cookie: env.cookie } : {}) },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

const spawn = async (env: Env) => {
  env.server = await spawnServer({
    DATA_DIR: env.dataDir,
    DOWNLOAD_DIR: path.join(env.workDir, "downloads"),
    LIBRARY_ROOTS: path.join(env.workDir, "roots"),
    LIBRARY_AUTO_SCAN: "0",
    ...(env.artworkCap ? { ARTWORK_CACHE_MB: env.artworkCap } : {}),
    ADDON_AUTO_REFRESH: "0",
  });
  env.base = env.server.base;
};

const newEnv = async (): Promise<Env> => {
  const workDir = await mkdtemp(path.join(tmpdir(), "stremio-recovery-"));
  const dataDir = path.join(workDir, "data");
  const roots = path.join(workDir, "roots");
  const env: Env = { workDir, dataDir, aRoot: path.join(roots, "A"), bRoot: path.join(roots, "B"), cRoot: path.join(roots, "C"), base: "", cookie: "", a: "", b: "" };
  await mkdir(dataDir, { recursive: true });
  // Seeded the way the e2e fixture seeds it: without this the first boot reaches for the
  // default addons, which a unit suite must not do.
  await writeFile(path.join(dataDir, "state.json"), JSON.stringify({ addons: [], defaultsInstalled: true }, null, 2));
  await mkdir(path.dirname(path.join(env.aRoot, ITEM)), { recursive: true });
  await mkdir(env.bRoot, { recursive: true });
  // The empty folder a re-root moves the whole tree into, under the same granted root.
  await mkdir(env.cRoot, { recursive: true });
  await writeFile(path.join(env.aRoot, ITEM), "video");
  return env;
};

const addLibrary = async (env: Env, name: string, root: string) => {
  const response = await api(env, "/api/libraries", { method: "POST", body: { name, type: "series", root } });
  assert.equal(response.status, 201, `could not create the ${name} library\n${env.server?.log()}`);
  return (await response.json() as { id: string }).id;
};

/** The first boot: create the account and the two series libraries. */
const bootFresh = async (env: Env) => {
  await spawn(env);
  const setup = await api(env, "/api/auth/setup", { method: "POST", body: { username: USERNAME, password: PASSWORD } });
  assert.equal(setup.status, 201, `could not create the account\n${env.server!.log()}`);
  env.cookie = setup.headers.getSetCookie()[0]!.split(";")[0]!;
  env.a = await addLibrary(env, "A", env.aRoot);
  env.b = await addLibrary(env, "B", env.bRoot);
};

/** A later boot on the same data directory, signing in again if the cookie stopped working. */
const bootAgain = async (env: Env) => {
  await spawn(env);
  const probe = await api(env, "/api/libraries");
  if (probe.status === 401) {
    const login = await api(env, "/api/auth/login", { method: "POST", body: { username: USERNAME, password: PASSWORD } });
    assert.equal(login.status, 200, `could not sign in again\n${env.server!.log()}`);
    env.cookie = login.headers.getSetCookie()[0]!.split(";")[0]!;
  } else {
    assert.equal(probe.status, 200, `the library list did not load\n${env.server!.log()}`);
  }
};

/** A favourite, a resume position and a manual match on the item, the way a person's own
 *  rows got there. The match is written on a debounce, and on Windows stopping the server
 *  kills it without a shutdown, so the row is waited for on disk instead of trusting the stop. */
const seedState = async (env: Env) => {
  const from = `${env.a}/${ITEM}`;
  assert.equal((await api(env, "/api/library/favorite", { method: "POST", body: { path: from, favorite: true } })).status, 200);
  assert.equal((await api(env, "/api/progress", { method: "POST", body: { key: `file:${from}`, path: from, position: 120, duration: 3600, title: "X", final: true } })).status, 204);
  const matched = await api(env, "/api/library/match", { method: "POST", body: { path: from, type: "series", id: "tt0000001" } });
  assert.equal(matched.status, 200, `the manual match was refused\n${env.server!.log()}`);
  await waitFor("the match row on disk", async () => {
    const database = new DatabaseSync(path.join(env.dataDir, "application.sqlite"), { readOnly: true });
    try {
      const rows = database.prepare(
        "SELECT data FROM library_meta WHERE library_id = ? AND kind = 'meta'",
      ).all(env.a) as Array<{ data: string }>;
      return rows.some((row) => row.data.includes("tt0000001")) ? true : undefined;
    } catch {
      return undefined;
    } finally {
      database.close();
    }
  });
};

/** What the crash left in the queue: a running move job whose item carried a record. The
 *  item defaults to the file the other cases move; a folder move names the folder instead. */
const writeCrashJob = async (env: Env, data: Record<string, unknown>, item = `${env.a}/${ITEM}`) => {
  await writeFile(path.join(env.dataDir, "library-ops.json"), JSON.stringify({
    version: 1,
    jobs: [{
      id: "recover-1", operation: { op: data.copy ? "copy" : "move", items: [item], target: env.b }, op: data.copy ? "copy" : "move",
      status: "running", total: 1, done: 0, failed: 0, bytes: 0, bytesTotal: 0, current: item,
      startedAt: new Date().toISOString(), results: [], step: { item, data },
    }],
  }, null, 2));
};

/** A second top-level item in A, so a re-root has an item behind the one a crash stopped on. */
const seedSecondItem = async (env: Env) => {
  await mkdir(path.dirname(path.join(env.aRoot, SECOND_ITEM)), { recursive: true });
  await writeFile(path.join(env.aRoot, SECOND_ITEM), "video");
};

/** What a crash left for a re-root: a running job that stopped on its first item, which had a
 *  record written before the bytes moved. The roots and items are exactly what the route
 *  enqueues: `from`/`to` absolute and `items` the bare names read from the old root. */
const writeCrashReroot = async (env: Env, opts: { from: string; to: string; items: string[]; current: string; data: Record<string, unknown> }) => {
  await writeFile(path.join(env.dataDir, "library-ops.json"), JSON.stringify({
    version: 1,
    jobs: [{
      id: "recover-1",
      operation: { op: "reroot", items: opts.items, libraryId: env.a, from: opts.from, to: opts.to },
      op: "reroot",
      status: "running", total: opts.items.length, done: 0, failed: 0, bytes: 0, bytesTotal: 0,
      current: opts.current,
      startedAt: new Date().toISOString(), results: [],
      step: { item: opts.current, data: opts.data },
    }],
  }, null, 2));
};

const libraryRoot = async (env: Env, id: string) => {
  const libraries = await (await api(env, "/api/libraries")).json() as Array<{ id: string; root?: string }>;
  return libraries.find((library) => library.id === id)?.root;
};

const finishedJob = (env: Env) => waitFor("the recovered job to finish", async () => {
  const jobs = (await (await api(env, "/api/library/ops")).json() as { jobs: OpsJob[] }).jobs;
  const job = jobs.find((candidate) => candidate.id === "recover-1");
  return job && job.status !== "running" && job.status !== "paused" ? job : undefined;
});

const favouritePaths = async (env: Env) =>
  ((await (await api(env, "/api/library/favorites")).json()) as { items: Array<{ path: string }> }).items.map((item) => item.path);

const progressAt = async (env: Env, key: string) => (await api(env, `/api/progress/${encodeURIComponent(key)}`)).json();

const identityOf = async (env: Env, target: string) =>
  (await (await api(env, `/api/library/identity?path=${encodeURIComponent(target)}`)).json()) as { bound?: { id?: string } };

const fileIdentity = (target: string): Promise<string> => captureTransferIdentity(target);

/** The favourite rows as they sit in SQLite: the browse route skips a path that is not on
 *  disk, so a stored star for a gone file can only be read back here. */
const storedFavorites = async (env: Env) => {
  const database = new DatabaseSync(path.join(env.dataDir, "application.sqlite"), { readOnly: true });
  try {
    const rows = database.prepare(
      "SELECT data FROM personal_rows WHERE domain = 'favorites' AND key = ''",
    ).all() as Array<{ data: string }>;
    return rows.flatMap((row) => JSON.parse(row.data) as string[]);
  } finally {
    database.close();
  }
};
/** The progress rows as they sit in SQLite, key and stored `path`. A read through the old file
 *  key may answer the title's row -- that is the alias -- so what the move left behind is read
 *  back here. */
const storedProgress = async (env: Env) => {
  const database = new DatabaseSync(path.join(env.dataDir, "application.sqlite"), { readOnly: true });
  try {
    const rows = database.prepare(
      "SELECT key, data FROM personal_rows WHERE domain = 'progress' ORDER BY user_id, key",
    ).all() as Array<{ key: string; data: string }>;
    return rows.map((row) => [row.key, JSON.parse(row.data) as { path?: string }] as const);
  } finally {
    database.close();
  }
};
/** The state a completed cross-library move has to show: everything under the new path. */
const assertMovedState = async (env: Env) => {
  const from = `${env.a}/${ITEM}`;
  const to = `${env.b}/${TARGET_NAME}`;
  const stars = await favouritePaths(env);
  assert.ok(stars.includes(to), "the star follows the item");
  assert.ok(!stars.includes(from), "the old path is not a favourite any more");
  assert.notEqual(await progressAt(env, `file:${to}`), null, "the position is under the new key");
  const rows = await storedProgress(env);
  assert.equal(rows.filter(([key, row]) => key === `file:${from}` || row.path === from).length, 0, "nothing is stored for the old path");
  assert.equal((await identityOf(env, to)).bound?.id, "tt0000001", "the moved item resolves to the matched title");
};

const removeItem = (env: Env) => rm(path.join(env.aRoot, ITEM), { force: true });
const moveItemToTarget = (env: Env) => rename(path.join(env.aRoot, ITEM), path.join(env.bRoot, TARGET_NAME));

const withEnv = async (run: (env: Env) => Promise<void>) => {
  const env = await newEnv();
  try { await run(env); }
  finally {
    await env.server?.stop();
    await rm(env.workDir, { recursive: true, force: true });
  }
};

test("a published record finishes a move whose bytes already reached the target", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await seedState(env);
    const sourceIdentity = await fileIdentity(path.join(env.aRoot, ITEM));
    await env.server!.stop();
    const customPoster = Buffer.from("original artwork");
    await writeFile(path.join(env.aRoot, "Show", "poster.jpg"), customPoster);
    await moveItemToTarget(env);
    const record = {
      phase: "published", copy: false, from: `${env.a}/${ITEM}`, to: `${env.b}/${TARGET_NAME}`,
      carried: [`${env.a}/${ITEM}`], cover: `${env.a}/Show`, sidecars: [],
      sourceIdentity, publishedIdentity: sourceIdentity,
    };
    await writeCrashJob(env, record);
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "completed");
    assert.equal(job.done, 1);
    assert.equal(job.results[0]?.ok, true, JSON.stringify(job.results));
    assert.equal(await exists(path.join(env.bRoot, TARGET_NAME)), true, "the file stays at the target");
    assert.equal(await exists(path.join(env.aRoot, ITEM)), false, "the source stays gone");
    assert.equal(await exists(path.join(env.aRoot, "Show", "Season 1")), false,
      "the empty season left by the replay is pruned");
    assert.equal(await exists(path.join(env.aRoot, "Show")), true, "the custom poster retains its folder");
    assert.deepEqual(await readFile(path.join(env.aRoot, "Show", "poster.jpg")), customPoster);
    assert.equal(await exists(env.aRoot), true, "the library root is retained");
    await assertMovedState(env);
    await env.server!.stop();
    await writeCrashJob(env, record);
    await bootAgain(env);
    assert.equal((await finishedJob(env)).status, "completed");
    await assertMovedState(env);
    assert.deepEqual(await readFile(path.join(env.aRoot, "Show", "poster.jpg")), customPoster);
  });
});

for (const targetState of ["identical", "different", "unwritable"] as const) {
  test(`published move recovery with target artwork ${targetState}`, async () => {
    await withEnv(async env => {
      await bootFresh(env);
      await seedState(env);
      const sourceIdentity = await fileIdentity(path.join(env.aRoot, ITEM));
      await env.server!.stop();
      await moveItemToTarget(env);
      const from = `${env.a}/${ITEM}`, to = `${env.b}/${TARGET_NAME}`;
      const cache = new ArtworkCache(path.join(env.dataDir, "artwork"));
      const source = cache.file(from), target = cache.file(to);
      await mkdir(path.dirname(source), { recursive: true });
      await writeFile(source, "source poster");
      if (targetState === "unwritable") {
        await mkdir(path.dirname(target), { recursive: true });
        await rename(path.dirname(target), path.join(env.workDir, "saved-artwork"));
        await writeFile(path.dirname(target), "blocked");
      } else {
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, targetState === "identical" ? "source poster" : "target poster");
      }
      if (targetState === "different") env.artworkCap = "0.000001";
      const record = {
        phase: "published", copy: false, from, to, carried: [from], sidecars: [],
        sourceIdentity, publishedIdentity: sourceIdentity,
      };
      await writeCrashJob(env, record);
      await bootAgain(env);
      const job = await finishedJob(env);
      if (targetState === "identical") {
        assert.equal(job.status, "completed", JSON.stringify(job));
        await assertMovedState(env);
        assert.equal(await readFile(target, "utf8"), "source poster");
        assert.equal(await exists(source), false);
      } else {
        assert.equal(job.errorKey, targetState === "different" ? "err.libraryRecoveryConflict" : "err.libraryArtworkWrite");
        await env.server!.stop();
        const saved = JSON.parse(await readFile(path.join(env.dataDir, "library-ops.json"), "utf8"));
        assert.deepEqual(saved.jobs[0].step.data, record);
        await bootAgain(env);
        assert.equal((await finishedJob(env)).status, "failed");
        assert.equal(await readFile(source, "utf8"), "source poster");
        if (targetState === "different") assert.equal(await readFile(target, "utf8"), "target poster");
        assert.equal((await identityOf(env, to)).bound, undefined);
        assert.ok((await storedFavorites(env)).includes(from));
        assert.ok((await storedProgress(env)).some(([key]) => key === `file:${from}`));
        assert.ok(await exists(path.join(env.aRoot, SEASON)));
        if (targetState === "unwritable") {
          await env.server!.stop();
          await rm(path.dirname(target));
          await rename(path.join(env.workDir, "saved-artwork"), path.dirname(target));
          await bootAgain(env);
          assert.equal((await finishedJob(env)).status, "completed");
          assert.equal(await readFile(target, "utf8"), "source poster");
          await assertMovedState(env);
        }
      }
    });
  });
}

test("a moving record whose source is gone and target exists is finished", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await seedState(env);
    const sourceIdentity = await fileIdentity(path.join(env.aRoot, ITEM));
    await env.server!.stop();
    await moveItemToTarget(env);
    await writeCrashJob(env, {
      phase: "moving", copy: false, from: `${env.a}/${ITEM}`, to: `${env.b}/${TARGET_NAME}`,
      carried: [`${env.a}/${ITEM}`], cover: `${env.a}/Show`, sidecars: [],
      sourceIdentity, publishedIdentity: null,
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "completed");
    assert.equal(job.done, 1);
    assert.equal(job.results[0]?.ok, true, JSON.stringify(job.results));
    assert.equal(await exists(path.join(env.bRoot, TARGET_NAME)), true, "the file is at the target");
    await assertMovedState(env);
  });
});

test("a moving record that never landed runs the move from the start", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await seedState(env);
    const sourceIdentity = await fileIdentity(path.join(env.aRoot, ITEM));
    await env.server!.stop();
    // What the interrupted copy had written, beside a download's own partial of the same name.
    const staged = path.join(env.bRoot, `${TARGET_NAME}.0123456789abcdef.part`);
    const download = path.join(env.bRoot, `${TARGET_NAME}.part`);
    const another = path.join(env.bRoot, `${TARGET_NAME}.fedcba9876543210.part`);
    await writeFile(another, "half");
    await writeFile(staged, "half");
    await writeFile(download, "half");
    await writeCrashJob(env, {
      phase: "moving", copy: false, from: `${env.a}/${ITEM}`, to: `${env.b}/${TARGET_NAME}`,
      carried: [`${env.a}/${ITEM}`], cover: `${env.a}/Show`, sidecars: [],
      sourceIdentity, publishedIdentity: null, staging: path.basename(staged),
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(await exists(another), true, "a partial the journal does not name stays");
    assert.equal(await exists(staged), false, "the unfinished copy is gone");
    assert.equal(await exists(download), true, "a download's partial stays");
    assert.equal(job.status, "completed");
    assert.equal(job.done, 1);
    assert.equal(job.results[0]?.ok, true, JSON.stringify(job.results));
    assert.equal(job.results[0]?.to, `${env.b}/${TARGET_NAME}`);
    assert.equal(await exists(path.join(env.bRoot, TARGET_NAME)), true, "the file moved to the target");
    assert.equal(await exists(path.join(env.aRoot, ITEM)), false, "the file left the source");
    await assertMovedState(env);
  });
});

test("a moving record with the bytes at both ends leaves both files and finishes", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await seedState(env);
    const sourceIdentity = await fileIdentity(path.join(env.aRoot, ITEM));
    await env.server!.stop();
    // A copy landed; the source was not removed before the crash.
    await copyFile(path.join(env.aRoot, ITEM), path.join(env.bRoot, TARGET_NAME));
    const publishedIdentity = await fileIdentity(path.join(env.bRoot, TARGET_NAME));
    await writeCrashJob(env, {
      phase: "published", copy: false, from: `${env.a}/${ITEM}`, to: `${env.b}/${TARGET_NAME}`,
      carried: [`${env.a}/${ITEM}`], cover: `${env.a}/Show`, sidecars: [],
      sourceIdentity, publishedIdentity,
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "completed");
    assert.equal(job.done, 1);
    assert.equal(job.results[0]?.ok, true, JSON.stringify(job.results));
    assert.equal(await exists(path.join(env.aRoot, ITEM)), true, "the interrupted move deletes nothing");
    assert.equal(await exists(path.join(env.bRoot, TARGET_NAME)), true, "the target is still there");
    await assertMovedState(env);
  });
});

test("a queued move whose destination is an unverified empty file conflicts without deleting either end", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await seedState(env);
    const sourceIdentity = await fileIdentity(path.join(env.aRoot, ITEM));
    await env.server!.stop();
    await writeFile(path.join(env.bRoot, TARGET_NAME), "");
    await writeCrashJob(env, {
      phase: "moving", copy: false, from: `${env.a}/${ITEM}`, to: `${env.b}/${TARGET_NAME}`,
      carried: [`${env.a}/${ITEM}`], cover: `${env.a}/Show`, sidecars: [],
      sourceIdentity, publishedIdentity: null,
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "failed", JSON.stringify(job.results));
    assert.equal(job.results[0]?.errorKey, "err.libraryRecoveryConflict");
    assert.equal(await readFile(path.join(env.bRoot, TARGET_NAME), "utf8"), "", "the empty target is not ours to remove");
    assert.equal(await readFile(path.join(env.aRoot, ITEM), "utf8"), "video", "the source is untouched");
  });
});

test("a queued folder move whose destination is an unverified empty folder conflicts", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await seedState(env);
    const from = `${env.a}/Show`;
    const to = `${env.b}/Show`;
    const sourceIdentity = await fileIdentity(path.join(env.aRoot, "Show"));
    await env.server!.stop();
    await mkdir(path.join(env.bRoot, "Show"), { recursive: true });
    await writeCrashJob(env, {
      phase: "moving", copy: false, from, to,
      carried: [from], cover: from, sidecars: [], sourceIdentity, publishedIdentity: null,
    }, from);
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "failed", JSON.stringify(job.results));
    assert.equal(job.results[0]?.errorKey, "err.libraryRecoveryConflict");
    assert.equal(await readFile(path.join(env.aRoot, ITEM), "utf8"), "video", "the source folder is untouched");
    assert.equal(await exists(path.join(env.bRoot, ITEM)), false, "nothing was published into the empty folder");
  });
});

test("a queued move over a destination that already holds real content keeps both ends", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await seedState(env);
    const from = `${env.a}/Show`;
    const to = `${env.b}/Show`;
    const sourceIdentity = await fileIdentity(path.join(env.aRoot, "Show"));
    await env.server!.stop();
    await mkdir(path.dirname(path.join(env.bRoot, ITEM)), { recursive: true });
    await writeFile(path.join(env.bRoot, ITEM), "video");
    const publishedIdentity = await fileIdentity(path.join(env.bRoot, "Show"));
    await writeCrashJob(env, {
      phase: "published", copy: false, from, to,
      carried: [from], cover: from, sidecars: [], sourceIdentity, publishedIdentity,
    }, from);
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "completed", JSON.stringify(job.results));
    assert.equal(job.done, 1);
    assert.equal(job.results[0]?.ok, true, JSON.stringify(job.results));
    assert.equal(await exists(path.join(env.aRoot, "Show")), true, "the interrupted move deletes nothing");
    assert.equal(await readFile(path.join(env.bRoot, ITEM), "utf8"), "video", "the destination keeps what it holds");
  });
});

test("a moving record with the bytes at neither end fails and leaves the old path alone", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await seedState(env);
    const from = `${env.a}/${ITEM}`;
    const sourceIdentity = await fileIdentity(path.join(env.aRoot, ITEM));
    await env.server!.stop();
    await removeItem(env);
    await writeCrashJob(env, {
      phase: "moving", copy: false, from, to: `${env.b}/${TARGET_NAME}`,
      carried: [from], cover: `${env.a}/Show`, sidecars: [], sourceIdentity, publishedIdentity: null,
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "failed");
    assert.equal(job.failed, 1);
    assert.equal(job.results[0]?.errorKey, "err.libraryRecoveryConflict");
    const stars = await storedFavorites(env);
    assert.ok(stars.includes(from), "the favourite still names the old path");
    assert.ok(!stars.includes(`${env.b}/${TARGET_NAME}`), "nothing was written for the new path");
  });
});

test("a same-size target with another identity conflicts before metadata moves", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await seedState(env);
    const from = `${env.a}/${ITEM}`;
    const sourceIdentity = await fileIdentity(path.join(env.aRoot, ITEM));
    await env.server!.stop();
    await writeFile(path.join(env.bRoot, TARGET_NAME), "VIDEO");
    await writeCrashJob(env, {
      phase: "moving", copy: false, from, to: `${env.b}/${TARGET_NAME}`,
      carried: [from], cover: `${env.a}/Show`, sidecars: [], sourceIdentity, publishedIdentity: null,
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "failed", JSON.stringify(job.results));
    assert.equal(job.results[0]?.errorKey, "err.libraryRecoveryConflict");
    assert.deepEqual(await storedFavorites(env), [from], "the favourite was not remapped");
    assert.ok((await storedProgress(env)).some(([key, row]) => key === `file:${from}` && row.path === from));
    assert.equal((await identityOf(env, from)).bound?.id, "tt0000001");
    assert.equal((await identityOf(env, `${env.b}/${TARGET_NAME}`)).bound, undefined);
    assert.equal(await readFile(path.join(env.aRoot, ITEM), "utf8"), "video");
    assert.equal(await readFile(path.join(env.bRoot, TARGET_NAME), "utf8"), "VIDEO");
  });
});

test("a replaced source fails closed even when the published target is genuine", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await seedState(env);
    const from = `${env.a}/${ITEM}`;
    const sourceIdentity = await fileIdentity(path.join(env.aRoot, ITEM));
    await env.server!.stop();
    await moveItemToTarget(env);
    await writeFile(path.join(env.aRoot, ITEM), "VIDEO");
    await writeCrashJob(env, {
      phase: "published", copy: false, from, to: `${env.b}/${TARGET_NAME}`,
      carried: [from], cover: `${env.a}/Show`, sidecars: [], sourceIdentity, publishedIdentity: sourceIdentity,
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "failed", JSON.stringify(job.results));
    assert.equal(job.results[0]?.errorKey, "err.libraryRecoveryConflict");
    assert.equal(await readFile(path.join(env.aRoot, ITEM), "utf8"), "VIDEO", "the replacement source stays");
    assert.equal(await readFile(path.join(env.bRoot, TARGET_NAME), "utf8"), "video", "the target stays");
    assert.deepEqual(await storedFavorites(env), [from]);
  });
});

test("a published target that was replaced is not finished", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await seedState(env);
    const from = `${env.a}/${ITEM}`;
    const sourceIdentity = await fileIdentity(path.join(env.aRoot, ITEM));
    await env.server!.stop();
    await moveItemToTarget(env);
    await rm(path.join(env.bRoot, TARGET_NAME));
    await writeFile(path.join(env.bRoot, TARGET_NAME), "VIDEO");
    await writeCrashJob(env, {
      phase: "published", copy: false, from, to: `${env.b}/${TARGET_NAME}`,
      carried: [from], cover: `${env.a}/Show`, sidecars: [], sourceIdentity, publishedIdentity: sourceIdentity,
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "failed", JSON.stringify(job.results));
    assert.equal(job.results[0]?.errorKey, "err.libraryRecoveryConflict");
    assert.equal(await readFile(path.join(env.bRoot, TARGET_NAME), "utf8"), "VIDEO", "the replacement target stays");
    assert.deepEqual(await storedFavorites(env), [from]);
  });
});

test("a published target that disappeared is not finished or recreated", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    const from = `${env.a}/${ITEM}`;
    const sourceIdentity = await fileIdentity(path.join(env.aRoot, ITEM));
    await env.server!.stop();
    await rm(path.join(env.aRoot, ITEM));
    await writeCrashJob(env, {
      phase: "published", copy: false, from, to: `${env.b}/${TARGET_NAME}`,
      carried: [from], cover: `${env.a}/Show`, sidecars: [], sourceIdentity, publishedIdentity: sourceIdentity,
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "failed", JSON.stringify(job.results));
    assert.equal(job.results[0]?.errorKey, "err.libraryRecoveryConflict");
    assert.equal(await exists(path.join(env.bRoot, TARGET_NAME)), false);
  });
});

test("an old source-only record conflicts instead of guessing from the source's presence", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    const from = `${env.a}/${ITEM}`;
    await env.server!.stop();
    await writeCrashJob(env, {
      phase: "moving", copy: false, from, to: `${env.b}/${TARGET_NAME}`,
      carried: [from], cover: `${env.a}/Show`, sidecars: [],
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "failed", JSON.stringify(job.results));
    assert.equal(job.results[0]?.errorKey, "err.libraryRecoveryConflict");
    assert.equal(await readFile(path.join(env.aRoot, ITEM), "utf8"), "video");
    assert.equal(await exists(path.join(env.bRoot, TARGET_NAME)), false);
  });
});

test("an old published record conflicts instead of accepting the target by shape", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    const from = `${env.a}/${ITEM}`;
    await env.server!.stop();
    await moveItemToTarget(env);
    await writeCrashJob(env, {
      phase: "published", copy: false, from, to: `${env.b}/${TARGET_NAME}`,
      carried: [from], cover: `${env.a}/Show`, sidecars: [],
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "failed", JSON.stringify(job.results));
    assert.equal(job.results[0]?.errorKey, "err.libraryRecoveryConflict");
    assert.equal(await readFile(path.join(env.bRoot, TARGET_NAME), "utf8"), "video");
  });
});

test("a mismatched journal endpoint is rejected rather than treated as a fresh move", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    const sourceIdentity = await fileIdentity(path.join(env.aRoot, ITEM));
    await env.server!.stop();
    await writeCrashJob(env, {
      phase: "moving", copy: false, from: `${env.a}/Show/another.mkv`, to: `${env.b}/another.mkv`,
      carried: [`${env.a}/Show/another.mkv`], sidecars: [], sourceIdentity, publishedIdentity: null,
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "failed", JSON.stringify(job.results));
    assert.equal(job.results[0]?.errorKey, "err.libraryRecoveryConflict");
    assert.equal(await readFile(path.join(env.aRoot, ITEM), "utf8"), "video");
    assert.equal(await exists(path.join(env.bRoot, TARGET_NAME)), false);
  });
});

test("a verified copy replay keeps both ends and carries metadata once", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await seedState(env);
    const from = `${env.a}/${ITEM}`;
    const to = `${env.b}/${TARGET_NAME}`;
    const sourceIdentity = await fileIdentity(path.join(env.aRoot, ITEM));
    await env.server!.stop();
    await copyFile(path.join(env.aRoot, ITEM), path.join(env.bRoot, TARGET_NAME));
    const publishedIdentity = await fileIdentity(path.join(env.bRoot, TARGET_NAME));
    await writeCrashJob(env, {
      phase: "published", copy: true, from, to,
      carried: [from], cover: `${env.a}/Show`, sidecars: [], sourceIdentity, publishedIdentity,
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "completed", JSON.stringify(job.results));
    assert.equal(await readFile(path.join(env.aRoot, ITEM), "utf8"), "video");
    assert.equal(await readFile(path.join(env.bRoot, TARGET_NAME), "utf8"), "video");
    assert.ok((await storedFavorites(env)).includes(from));
    assert.ok(!(await storedFavorites(env)).includes(to));
    assert.equal((await identityOf(env, to)).bound?.id, "tt0000001");
  });
});

test("a first move over a stale row at the target still carries the item's own match", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    // A folder of the same name was matched in B and then deleted outside the app, so B
    // still remembers a binding for a path nothing holds.
    const stale = path.join(env.bRoot, "Show", "Season 1", "old.mkv");
    await mkdir(path.dirname(stale), { recursive: true });
    await writeFile(stale, "video");
    const staleMatch = await api(env, "/api/library/match", { method: "POST", body: { path: `${env.b}/Show/Season 1/old.mkv`, type: "series", id: "tt0000009" } });
    assert.equal(staleMatch.status, 200, `the stale match was refused\n${env.server!.log()}`);
    await rm(path.join(env.bRoot, "Show"), { recursive: true, force: true });
    await seedState(env);

    const queued = await api(env, "/api/library/ops", { method: "POST", body: { op: "move", items: [`${env.a}/Show`], target: env.b } });
    assert.equal(queued.status, 202);
    const { id } = await queued.json() as { id: string };
    const job = await waitFor("the move to finish", async () => {
      const jobs = (await (await api(env, "/api/library/ops")).json() as { jobs: OpsJob[] }).jobs;
      const found = jobs.find((candidate) => candidate.id === id);
      return found && found.status !== "running" && found.status !== "paused" ? found : undefined;
    });
    assert.equal(job.done, 1, JSON.stringify(job.results));
    assert.equal((await identityOf(env, `${env.b}/${ITEM}`)).bound?.id, "tt0000001", "the arriving folder's own match replaces the stale one");
  });
});

/** A crashed re-root that stopped on its first item: restart it and every item must end under
 *  the new root, with the library following once all of them are across. `prepare` leaves the
 *  disk the way the crash would have. */
const rerootRecovered = async (
  env: Env,
  prepare: (from: string, to: string, current: string) => Promise<void>,
  phase: "moving" | "published",
) => {
  await bootFresh(env);
  await env.server!.stop();
  await seedSecondItem(env);
  const from = env.aRoot;
  const to = env.cRoot;
  const items = [SECOND, "Show"];
  const current = items[0]!;
  const sourceIdentity = await fileIdentity(path.join(from, current));
  await prepare(from, to, current);
  const publishedIdentity = phase === "published" && await exists(path.join(to, current))
    ? await fileIdentity(path.join(to, current))
    : null;
  await writeCrashReroot(env, {
    from, to, items, current,
    data: {
      kind: "reroot", phase, from: path.join(from, current), to: path.join(to, current),
      sourceIdentity, publishedIdentity,
    },
  });
  await bootAgain(env);
  const job = await finishedJob(env);
  assert.equal(job.status, "completed", JSON.stringify(job.results));
  assert.equal(job.failed, 0, JSON.stringify(job.results));
  assert.equal(job.done, items.length, JSON.stringify(job.results));
  assert.ok(job.results.every((result) => result.ok), JSON.stringify(job.results));
  // The item's own file, so a name that exists but is empty does not pass for a landed item.
  const inside: Record<string, string> = { [SECOND]: SECOND_ITEM, Show: ITEM };
  for (const name of items) {
    assert.equal(await exists(path.join(to, name)), true, `${name} is under the new root`);
    assert.equal(await exists(path.join(from, name)), false, `${name} left the old root`);
    assert.equal(await readFile(path.join(to, inside[name]!), "utf8"), "video", `${name} carries its file`);
    assert.equal(await exists(path.join(from, inside[name]!)), false, `${name}'s file left the old root`);
  }
  const root = await waitFor("the library to follow its content", async () => {
    const value = await libraryRoot(env, env.a);
    return value === toPosix(to) ? value : undefined;
  });
  assert.equal(root, toPosix(to), "the library points at the new folder");
};

const movedAhead = (from: string, to: string, current: string) => rename(path.join(from, current), path.join(to, current));
const nothingMoved = async () => undefined;
const reservedFolder = async (from: string, to: string, current: string) => {
  await mkdir(path.join(to, current), { recursive: true });
};

test("a re-root whose first item landed before the crash finishes that item and moves the rest", async () => {
  await withEnv((env) => rerootRecovered(env, movedAhead, "moving"));
});

test("a published re-root record finishes the item that already reached the new root", async () => {
  await withEnv((env) => rerootRecovered(env, movedAhead, "published"));
});

test("a re-root whose first item never moved runs that item from the start", async () => {
  await withEnv((env) => rerootRecovered(env, nothingMoved, "moving"));
});

test("a re-root never treats an empty destination folder as its own placeholder", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    const from = env.aRoot;
    const to = env.cRoot;
    await env.server!.stop();
    await seedSecondItem(env);
    const current = SECOND;
    const sourceIdentity = await fileIdentity(path.join(from, current));
    await reservedFolder(from, to, current);
    await writeCrashReroot(env, {
      from, to, items: [current, "Show"], current,
      data: {
        kind: "reroot", phase: "moving", from: path.join(from, current), to: path.join(to, current),
        sourceIdentity, publishedIdentity: null,
      },
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "failed", JSON.stringify(job.results));
    assert.equal(job.results[0]?.errorKey, "err.libraryRecoveryConflict");
    assert.equal(await readFile(path.join(from, SECOND_ITEM), "utf8"), "video", "the source stays");
    assert.equal(await exists(path.join(to, SECOND_ITEM)), false, "the empty destination stays empty");
    assert.equal(await libraryRoot(env, env.a), toPosix(from), "the library did not switch roots");
  });
});

test("an old re-root record without identities conflicts and does not switch the library", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await env.server!.stop();
    await seedSecondItem(env);
    const from = env.aRoot;
    const to = env.cRoot;
    const current = SECOND;
    await writeCrashReroot(env, {
      from, to, items: [current, "Show"], current,
      data: { kind: "reroot", phase: "moving", from: path.join(from, current), to: path.join(to, current) },
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "failed", JSON.stringify(job.results));
    assert.equal(job.results[0]?.errorKey, "err.libraryRecoveryConflict");
    assert.equal(await readFile(path.join(from, SECOND_ITEM), "utf8"), "video");
    assert.equal(await exists(path.join(to, SECOND)), false);
    assert.equal(await libraryRoot(env, env.a), toPosix(from));
  });
});

test("a re-root journal naming another endpoint conflicts before moving anything", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await env.server!.stop();
    await seedSecondItem(env);
    const from = env.aRoot;
    const to = env.cRoot;
    const current = SECOND;
    await writeCrashReroot(env, {
      from, to, items: [current, "Show"], current,
      data: {
        kind: "reroot", phase: "moving", from: path.join(from, "Elsewhere"), to: path.join(to, current),
        sourceIdentity: await fileIdentity(path.join(from, current)), publishedIdentity: null,
      },
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "failed", JSON.stringify(job.results));
    assert.equal(job.results[0]?.errorKey, "err.libraryRecoveryConflict");
    assert.equal(await readFile(path.join(from, SECOND_ITEM), "utf8"), "video");
    assert.equal(await exists(path.join(to, SECOND)), false);
    assert.equal(await libraryRoot(env, env.a), toPosix(from));
  });
});

test("a replaced published re-root target is not finished and the root stays put", async () => {
  await withEnv(async (env) => {
    await bootFresh(env);
    await env.server!.stop();
    await seedSecondItem(env);
    const from = env.aRoot;
    const to = env.cRoot;
    const current = SECOND;
    const sourceIdentity = await fileIdentity(path.join(from, current));
    await movedAhead(from, to, current);
    await rm(path.join(to, current), { recursive: true, force: true });
    await mkdir(path.join(to, current), { recursive: true });
    await writeFile(path.join(to, SECOND_ITEM), "video");
    await writeCrashReroot(env, {
      from, to, items: [current, "Show"], current,
      data: {
        kind: "reroot", phase: "published", from: path.join(from, current), to: path.join(to, current),
        sourceIdentity, publishedIdentity: sourceIdentity,
      },
    });
    await bootAgain(env);
    const job = await finishedJob(env);
    assert.equal(job.status, "failed", JSON.stringify(job.results));
    assert.equal(job.results[0]?.errorKey, "err.libraryRecoveryConflict");
    assert.equal(await readFile(path.join(to, SECOND_ITEM), "utf8"), "video", "the replacement target stays");
    assert.equal(await libraryRoot(env, env.a), toPosix(from));
  });
});

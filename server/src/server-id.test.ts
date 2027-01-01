import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readServerId } from "./server-id.js";
import { openAppDatabase } from "./storage/app-database.js";

test("the server keeps its identifier over restarts, and a test instance on a copy of the data has its own", async (t) => {
  const dirs = await Promise.all([0, 1].map(() => mkdtemp(path.join(tmpdir(), "server-id-"))));
  const before = process.env.TEST_INSTANCE;
  delete process.env.TEST_INSTANCE;
  t.after(async () => {
    if (before === undefined) delete process.env.TEST_INSTANCE;
    else process.env.TEST_INSTANCE = before;
    await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
  });
  const read = async (dataDir: string) => {
    const database = await openAppDatabase({ dataDir });
    try {
      return await readServerId(database);
    } finally {
      await database.close();
    }
  };
  const first = await read(dirs[0]!);
  assert.match(first, /^[0-9a-f-]{36}$/);
  assert.equal(await read(dirs[0]!), first);
  assert.notEqual(await read(dirs[1]!), first);
  process.env.TEST_INSTANCE = "1";
  const copy = await read(dirs[0]!);
  assert.notEqual(copy, first);
  assert.equal(await read(dirs[0]!), copy);
});

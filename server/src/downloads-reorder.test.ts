import assert from "node:assert/strict";
import { rm, writeFile } from "node:fs/promises";
import test from "node:test";
import type { PublicDownload } from "./api-types.js";
import type { DownloadJob } from "./downloads.js";
import { tempQueue } from "./downloads-test-support.js";

const job = (id: string): DownloadJob => ({
  id,
  title: id,
  status: "paused",
  pauseReason: "user",
  target: `${id}.mkv`,
  received: 0,
  speed: 0,
  createdAt: "2026-12-07T00:00:00.000Z",
  updatedAt: "2026-12-07T00:00:00.000Z",
});

const order = (jobs: PublicDownload[]) =>
  jobs.map((entry) => entry.id);

test("moveBlock keeps the block's current queue order", async () => {
  const { directory, queue } = await tempQueue();
  const internal = queue as unknown as { jobs: DownloadJob[] };
  try {
    internal.jobs.push(...["A", "B", "C", "D", "E"].map(job));
    assert.equal(await queue.moveBlock(["D", "B"], "top"), 2);
    assert.deepEqual(order(queue.list()), ["B", "D", "A", "C", "E"]);
    assert.equal(await queue.moveBlock(["A", "Z"], "bottom"), 1);
    assert.deepEqual(order(queue.list()), ["B", "D", "C", "E", "A"]);
  } finally {
    await queue.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("moveBlock leaves running and finished jobs in place and does not count them", async () => {
  const { directory, queue } = await tempQueue();
  const internal = queue as unknown as { jobs: DownloadJob[] };
  try {
    internal.jobs.push(job("A"), { ...job("done"), status: "completed", pauseReason: undefined }, job("B"));
    assert.equal(await queue.moveBlock(["done", "B"], "top"), 1);
    assert.deepEqual(order(queue.list()), ["B", "A", "done"]);
  } finally {
    await queue.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("moving a block already at the top performs no save", async () => {
  let writes = 0;
  const { directory, queue } = await tempQueue({
    writeState: async (file, data) => {
      writes += 1;
      await writeFile(file, data);
    },
  });
  const internal = queue as unknown as { jobs: DownloadJob[] };
  try {
    internal.jobs.push(...["A", "B", "C"].map(job));
    const before = writes;
    assert.equal(await queue.moveBlock(["A", "B"], "top"), 2);
    assert.equal(writes, before);
    assert.deepEqual(order(queue.list()), ["A", "B", "C"]);
  } finally {
    await queue.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("find returns the public job and its order", async () => {
  const { directory, queue } = await tempQueue();
  const internal = queue as unknown as { jobs: DownloadJob[] };
  try {
    internal.jobs.push(...["A", "B", "C"].map(job));
    const listed = queue.list().find((entry) => entry.id === "B");
    assert.deepEqual(queue.find("B"), listed);
    assert.equal(queue.find("B")?.order, 1);
    assert.equal(queue.find("unknown"), undefined);
  } finally {
    await queue.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

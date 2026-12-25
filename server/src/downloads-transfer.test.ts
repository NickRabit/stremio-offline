import assert from "node:assert/strict";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { connectivity, resetConnectivityForTests } from "./connectivity.js";
import { DownloadQueue, PROGRESS_SAVE_MS, spaceOf, type DownloadJob } from "./downloads.js";
import { defaultDownloadSettings } from "./naming.js";
import { setFetchTransport } from "./security.js";
import { MB, deferred, downloadLibrary, filled, listen, queueAdmission, queuedFile, send, tempQueue, waitFor } from "./downloads-test-support.js";

const GiB = 1024 ** 3;

const TOTAL = 120 * MB;

const DROP_AFTER = 51 * MB;

test("download progress checkpoints use the bounded interval", () => {
  assert.equal(PROGRESS_SAVE_MS, 30_000);
});

test("free space is counted in fragments, not in the transfer size a shared folder prefers", () => {
  assert.deepEqual(spaceOf({ bavail: 100, blocks: 1000, bsize: 1024 ** 2, frsize: 4096 }), { freeBytes: 409_600, totalBytes: 4_096_000 });
  assert.deepEqual(spaceOf({ bavail: 100, blocks: 1000, bsize: 4096, frsize: 0 }), { freeBytes: 409_600, totalBytes: 4_096_000 });
});

const flakyServer = () => new Promise<{ server: Server; port: number; drops: () => number }>((resolve) => {
  let drops = 0;
  const server = createServer(async (req, res) => {
    const range = /bytes=(\d+)-/.exec(req.headers.range ?? "");
    if (!range) {
      res.writeHead(200, { "content-length": String(TOTAL), "content-type": "video/mp4" });
      await send(res, DROP_AFTER);
      drops += 1;
      req.socket.destroy();
      return;
    }
    const offset = Number(range[1]);
    res.writeHead(206, { "content-length": String(TOTAL - offset), "content-range": `bytes ${offset}-${TOTAL - 1}/${TOTAL}` });
    await send(res, TOTAL - offset);
    res.end();
  });
  server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port, drops: () => drops }));
});

test("flushing persists queue state without stopping an active transfer", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-dl-"));
  const downloads = path.join(directory, "downloads");
  const library = downloadLibrary(downloads);
  const finish = deferred();
  const { server, port } = await listen((_req, res) => {
    res.writeHead(200, { "content-length": "2", "content-type": "video/mp4" });
    res.write(Buffer.from([1]));
    void finish.promise.then(() => res.end(Buffer.from([2])));
  });
  const queue = new DownloadQueue(() => 1, () => 1, path.join(directory, "data"), downloads, {
    libraries: () => [library],
    defaultLibrary: () => library,
  });
  try {
    await queue.load();
    const added = await queue.add("Film", { url: `http://127.0.0.1:${port}/film.mp4` });
    await waitFor(queue, () => queue.transferring() && (queue.list()[0]?.received ?? 0) > 0);
    const internal = queue as unknown as {
      jobs: DownloadJob[];
      debridPersistencePending: Set<string>;
      flush(): Promise<void>;
    };
    internal.debridPersistencePending.add(added.id);
    const retryCount = queue.list()[0]!.retryCount;

    await internal.flush();

    assert.equal(queue.transferring(), true, "the transfer keeps running");
    assert.equal(queue.list()[0]!.retryCount, retryCount, "a clean flush does not spend a retry");
    const stored = JSON.parse(await readFile(path.join(directory, "data", "downloads.json"), "utf8")) as Array<{ received: number }>;
    assert.equal(stored[0]!.received, queue.list()[0]!.received, "the pending progress is on disk");
    finish.release();
    await waitFor(queue, () => queue.list()[0]?.status === "completed");
  } finally {
    finish.release();
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("freezing persistence suppresses a progress save", async (t) => {
  const { directory, queue } = await tempQueue({ ownerAllowed: () => false });
  try {
    await queue.add("Film", { url: "http://127.0.0.1:1/film.mp4" });
    await waitFor(queue, () => queue.list()[0]?.status === "paused");
    // A save still on its way from the pause would land on the sentinel under load; it has to
    // finish first, so only a save after the freeze is under test.
    await queue.flush();
    const file = path.join(directory, "data", "downloads.json");
    await writeFile(file, "sentinel");
    queue.freezePersistence();
    const internal = queue as unknown as {
      jobs: DownloadJob[];
      saveSoon(): void;
    };
    internal.jobs[0]!.received += 1024;
    internal.jobs[0]!.updatedAt = new Date().toISOString();
    t.mock.timers.enable({ apis: ["setTimeout"] });

    internal.saveSoon();
    t.mock.timers.tick(10_000);
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(await readFile(file, "utf8"), "sentinel", "a progress save after shutdown is a no-op");
  } finally {
    await queue.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("after an outage and a resumed transfer the retry budget comes back", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-dl-"));
  const { server, port, drops } = await flakyServer();
  const downloads = path.join(directory, "downloads");
  const library = downloadLibrary(downloads);
  const manager = new DownloadQueue(() => 1, () => 1, path.join(directory, "data"), downloads, {
    libraries: () => [library],
    defaultLibrary: () => library,
  });
  try {
    await manager.load();
    await manager.add("Pokus", { url: `http://127.0.0.1:${port}/video.mp4` });
    await waitFor(manager, () => {
      const job = manager.list()[0];
      return job.status === "completed" || job.status === "failed";
    }, 60_000);
    const job = manager.list()[0];
    assert.equal(drops(), 1, "the server should have cut the connection exactly once");
    assert.equal(job.status, "completed", `the download should have finished, status: ${job.status} ${job.error ?? ""}`);
    assert.ok(job.startedAt);
    assert.ok(job.completedAt);
    assert.ok(Date.parse(job.completedAt) >= Date.parse(job.startedAt));
    assert.equal(job.retryCount, 0, "after a resumed transfer the retry budget should be full again");
    assert.equal((await stat(queuedFile(downloads, job.target))).size, TOTAL);
  } finally {
    await manager.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

const countingServer = (bytes = 2 * MB) => new Promise<{ server: Server; port: number; peak: () => number }>((resolve) => {
  let inflight = 0; let peak = 0;
  const server = createServer(async (_req, res) => {
    inflight += 1; peak = Math.max(peak, inflight);
    res.writeHead(200, { "content-length": String(bytes), "content-type": "video/mp4" });
    await new Promise((done) => setTimeout(done, 300));
    await send(res, bytes);
    res.end();
    inflight -= 1;
  });
  server.listen(0, "127.0.0.1", () => resolve({ server, port: (server.address() as { port: number }).port, peak: () => peak }));
});

const runThree = async (perProvider: number) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-dl-"));
  const { server, port, peak } = await countingServer();
  const downloads = path.join(directory, "downloads");
  const library = downloadLibrary(downloads);
  const queue = new DownloadQueue(() => 4, () => perProvider, path.join(directory, "data"), downloads, {
    libraries: () => [library],
    defaultLibrary: () => library,
  });
  try {
    await queue.load();
    for (const name of ["Prvni", "Druhy", "Treti"]) await queue.add(name, { url: `http://127.0.0.1:${port}/${name}.mp4` });
    await waitFor(queue, () => queue.list().every((job) => job.status === "completed" || job.status === "failed"), 30_000);
    assert.deepEqual(queue.list().map((job) => job.status), ["completed", "completed", "completed"]);
    return peak();
  } finally {
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
};

test("only the allowed number of transfers runs from one provider", async () => {
  assert.equal(await runThree(1), 1, "at one, transfers from a single host must not meet");
});

test("a higher per-provider limit lets transfers run side by side again", async () => {
  assert.equal(await runThree(2), 2, "at two, exactly two should run at once");
});

test("a queue reports a transfer only while one is running", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-dl-"));
  const { server, port } = await countingServer(MB);
  const downloads = path.join(directory, "downloads");
  const library = downloadLibrary(downloads);
  const queue = new DownloadQueue(() => 1, () => 1, path.join(directory, "data"), downloads, {
    libraries: () => [library],
    defaultLibrary: () => library,
  });
  try {
    await queue.load();
    assert.equal(queue.transferring(), false, "nothing queued, nothing moving");
    await queue.add("Film", { url: `http://127.0.0.1:${port}/film.mp4` });
    await waitFor(queue, () => queue.transferring());
    assert.equal(queue.transferring(), true, "a job in flight is a transfer");
    assert.equal(queue.hasPending((job) => job.title === "Film"), true);
    assert.equal(queue.hasPending((job) => job.title === "Another"), false);
    const { jobs } = queue as unknown as { jobs: DownloadJob[] };
    assert.equal(queue.hasPending.call({ jobs: [{ ...jobs[0]!, status: "paused" }] }, () => true), false, "a paused one may stay so for ever");
    await waitFor(queue, () => queue.list()[0]?.status === "completed", 30_000);
    assert.equal(queue.transferring(), false, "a finished job is not");
  } finally {
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the same source cannot be queued twice", async () => {
  const { directory, queue } = await tempQueue();
  try {
    const url = "http://127.0.0.1:1/film.mkv";
    const first = await queue.add("Film", { url });
    await queue.pause(first.id);
    await assert.rejects(() => queue.add("Film", { url }), /already in the queue/);
    await assert.rejects(() => queue.add("A different title", { url }), /already in the queue/, "the source decides, not the title");
    const other = await queue.add("Another film", { url: "http://127.0.0.1:1/other.mkv" });
    await queue.pause(other.id);
    assert.equal(queue.list().length, 2);
  } finally {
    await queue.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a clean close short of Content-Length is retried from the .part file", async () => {
  const size = 32 * 1024;
  const drop = 8 * 1024;
  let requests = 0;
  const { server, port } = await listen(async (req, res) => {
    requests += 1;
    const range = /bytes=(\d+)-/.exec(req.headers.range ?? "");
    if (!range) {
      res.writeHead(200, { "content-length": String(size), "content-type": "video/mp4" });
      await send(res, drop);
      res.end();
      return;
    }
    const offset = Number(range[1]);
    res.writeHead(206, { "content-length": String(size - offset), "content-range": `bytes ${offset}-${size - 1}/${size}` });
    await send(res, size - offset);
    res.end();
  });
  const { directory, queue, downloads } = await tempQueue({ stallTransferMs: 200, stallInitialMs: 200 });
  try {
    await queue.add("Film", { url: `http://127.0.0.1:${port}/film.mp4` });
    await waitFor(queue, () => queue.list()[0].status === "completed" || queue.list()[0].status === "failed");
    const job = queue.list()[0];
    assert.equal(job.status, "completed", job.error);
    assert.ok(requests >= 2, "the short first response must be followed by a Range resume");
    assert.equal((await stat(queuedFile(downloads, job.target))).size, size);
  } finally {
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a clean close without a known size is not treated as finished", async () => {
  const { server, port } = await listen(async (_req, res) => {
    res.writeHead(200, { "content-type": "video/mp4" });
    await send(res, 4096);
    res.end();
  });
  const { directory, queue } = await tempQueue();
  try {
    await queue.add("Film", { url: `http://127.0.0.1:${port}/film.mp4`, behaviorHints: { videoSize: 40_000 } });
    await waitFor(queue, () => queue.list()[0].status === "failed" || queue.list()[0].retryCount === 3);
    const job = queue.list()[0];
    assert.notEqual(job.status, "completed");
    assert.match(job.error ?? "", /ended early|does not match|retry/);
  } finally {
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("ENOSPC pauses the queue and leaves later jobs untouched", async () => {
  let hits = 0;
  const { server, port } = await listen((_req, res) => {
    hits += 1;
    res.writeHead(200, { "content-length": "4096", "content-type": "video/mp4" });
    res.end(Buffer.alloc(4096));
  });
  const boom = () => new Writable({
    write(_chunk, _enc, cb) {
      cb(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }) as NodeJS.ErrnoException);
    },
  });
  const { directory, queue } = await tempQueue({
    createWriteStream: () => boom(),
    freeSpace: async () => ({ freeBytes: 0, totalBytes: 8 * GiB }),
  });
  try {
    await queue.add("Prvni", { url: `http://127.0.0.1:${port}/a.mp4` });
    await queue.add("Druhy", { url: `http://127.0.0.1:${port}/b.mp4` });
    await waitFor(queue, () => queue.haltInfo()?.reason === "storage");
    assert.equal(queue.list()[0].status, "paused");
    assert.equal(queue.list()[0].pauseReason, "storage");
    assert.equal(queue.list()[1].status, "queued");
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(hits, 1, "the second job must not start while storage is halted");
  } finally {
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a single-stream download counts only bytes the disk has written", async () => {
  const size = 64 * 1024;
  const { server, port } = await listen((_req, res) => {
    res.writeHead(200, { "content-length": String(size), "content-type": "video/mp4" });
    res.end(Buffer.alloc(size, 7));
  });
  const entered = deferred();
  const disk = deferred();
  const { directory, queue, downloads } = await tempQueue({
    createWriteStream: (file, options) => {
      const real = createWriteStream(file, options);
      let first = true;
      return new Writable({
        write(chunk, _encoding, callback) {
          const hold = first ? disk.promise : Promise.resolve();
          if (first) { first = false; entered.release(); }
          void hold.then(() => real.write(chunk, callback));
        },
        final(callback) { real.end(callback); },
      });
    },
  });
  try {
    const job = await queue.add("Film", { url: `http://127.0.0.1:${port}/film.mp4` });
    await entered.promise;
    assert.equal(queue.get(job.id)?.received, 0, "a chunk still on its way to the disk must not count as received");
    disk.release();
    await waitFor(queue, () => queue.get(job.id)?.status === "completed" || queue.get(job.id)?.status === "failed");
    assert.equal(queue.get(job.id)?.status, "completed", queue.get(job.id)?.error);
    assert.equal(queue.get(job.id)?.received, size);
    assert.equal((await stat(queuedFile(downloads, queue.get(job.id)!.target))).size, size);
  } finally {
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("the queue resumes by itself once free space returns", async () => {
  const size = 4096;
  let failWrite = true;
  let freeBytes = 0;
  const { server, port } = await listen((_req, res) => {
    res.writeHead(200, { "content-length": String(size), "content-type": "video/mp4" });
    res.end(Buffer.alloc(size));
  });
  const { directory, queue, downloads } = await tempQueue({
    spaceCheckMs: 40,
    freeSpace: async () => ({ freeBytes, totalBytes: 8 * GiB }),
    createWriteStream: (file, options) => failWrite
      ? new Writable({ write(_c, _e, cb) { cb(Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" }) as NodeJS.ErrnoException); } })
      : createWriteStream(file, options),
  });
  try {
    await queue.add("Film", { url: `http://127.0.0.1:${port}/film.mp4` });
    await waitFor(queue, () => queue.haltInfo()?.reason === "storage");
    failWrite = false;
    freeBytes = 8 * GiB;
    await waitFor(queue, () => queue.list()[0].status === "completed" || queue.list()[0].status === "failed");
    assert.equal(queue.list()[0].status, "completed", queue.list()[0].error);
    assert.equal(queue.haltInfo(), null);
    assert.equal((await stat(queuedFile(downloads, queue.list()[0].target))).size, size);
  } finally {
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a 206 that restarts at byte 0 does not append onto the .part file", async () => {
  const size = 16 * 1024;
  const drop = 4 * 1024;
  const { server, port } = await listen(async (req, res) => {
    const range = /bytes=(\d+)-/.exec(req.headers.range ?? "");
    if (!range) {
      res.writeHead(200, { "content-length": String(size) });
      res.end(Buffer.alloc(drop, 1));
      return;
    }
    res.writeHead(206, { "content-length": String(size), "content-range": `bytes 0-${size - 1}/${size}` });
    res.end(Buffer.alloc(size, 2));
  });
  const { directory, queue, downloads } = await tempQueue({ stallTransferMs: 200, stallInitialMs: 200 });
  try {
    await queue.add("Film", { url: `http://127.0.0.1:${port}/film.mp4` });
    await waitFor(queue, () => queue.list()[0].status === "completed" || queue.list()[0].status === "failed");
    const job = queue.list()[0];
    assert.equal(job.status, "completed", job.error);
    const body = await readFile(queuedFile(downloads, job.target));
    assert.equal(body.length, size);
    assert.ok(body.every((byte) => byte === 2), "the restarted payload must replace the partial, not follow it");
  } finally {
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a 416 on a resumed transfer discards the part file and finishes from byte 0", async () => {
  const total = 2 * MB;
  const drop = 512 * 1024;
  const payload = filled(0, total);
  const firstCut = deferred();
  const requests: Array<{ range?: string; status: number }> = [];
  let first = true;
  const { server, port } = await listen(async (req, res) => {
    const range = req.headers.range;
    if (range) {
      requests.push({ range, status: 416 });
      res.writeHead(416, { "content-range": `bytes */${total}` });
      res.end();
      return;
    }
    requests.push({ status: 200 });
    res.writeHead(200, { "content-length": String(total), "content-type": "video/mp4" });
    if (!first) {
      res.end(payload);
      return;
    }
    first = false;
    await send(res, drop);
    req.socket.destroy();
    firstCut.release();
  });
  const { directory, queue, downloads } = await tempQueue();
  try {
    await queue.add("Film", { url: `http://127.0.0.1:${port}/film.mp4` });
    await firstCut.promise;
    await waitFor(queue, () => (queue.list()[0]?.retryCount ?? 0) >= 1);
    await waitFor(queue, () => queue.list()[0]?.status === "completed" || queue.list()[0]?.status === "failed");
    const job = queue.list()[0];
    assert.equal(job.status, "completed", job.error);
    const body = await readFile(queuedFile(downloads, job.target));
    assert.equal(body.equals(payload), true, "the published file must match the complete payload");
    const rejectedRange = requests.findIndex((request) => request.range && request.status === 416);
    assert.notEqual(rejectedRange, -1, "the server must reject at least one ranged resume");
    assert.ok(requests.slice(rejectedRange + 1).some((request) => !request.range && request.status === 200),
      "a rejected resume must be followed by a request without Range");
    await assert.rejects(stat(`${queuedFile(downloads, job.target)}.part`), { code: "ENOENT" });
  } finally {
    firstCut.release();
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a different file behind the same address is fetched whole, never joined onto the old part", async () => {
  const before = 2 * MB;
  const after = 3 * MB;
  const replacement = Buffer.alloc(after, 7);
  const firstCut = deferred();
  let first = true;
  const { server, port } = await listen(async (req, res) => {
    if (first) {
      first = false;
      res.writeHead(200, { "content-length": String(before), "content-type": "video/mp4" });
      await send(res, 512 * 1024);
      req.socket.destroy();
      firstCut.release();
      return;
    }
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
    res.writeHead(from ? 206 : 200, {
      "content-length": String(after - from), "content-type": "video/mp4",
      ...(from ? { "content-range": `bytes ${from}-${after - 1}/${after}` } : {}),
    });
    res.end(replacement.subarray(from));
  });
  const { directory, queue, downloads } = await tempQueue();
  try {
    await queue.add("Film", { url: `http://127.0.0.1:${port}/film.mp4` });
    await firstCut.promise;
    await waitFor(queue, () => queue.list()[0]?.status === "completed" || queue.list()[0]?.status === "failed");
    const job = queue.list()[0];
    assert.equal(job.status, "completed", job.error);
    assert.equal((await readFile(queuedFile(downloads, job.target))).equals(replacement), true, "the old beginning must not survive");
  } finally {
    firstCut.release();
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a different file is still noticed after a restart when the addon had named the same size", async () => {
  const before = 2 * MB;
  const after = 3 * MB;
  const replacement = Buffer.alloc(after, 7);
  let first = true;
  const { server, port } = await listen(async (req, res) => {
    if (first) {
      first = false;
      res.writeHead(200, { "content-length": String(before), "content-type": "video/mp4" });
      await send(res, 512 * 1024);
      req.socket.destroy();
      return;
    }
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
    res.writeHead(from ? 206 : 200, {
      "content-length": String(after - from), "content-type": "video/mp4",
      ...(from ? { "content-range": `bytes ${from}-${after - 1}/${after}` } : {}),
    });
    res.end(replacement.subarray(from));
  });
  const { directory, queue, downloads } = await tempQueue({ retryDelay: () => 1_000 });
  const library = downloadLibrary(downloads);
  const restored = new DownloadQueue(() => 1, () => 1, path.join(directory, "data"), downloads, {
    retryDelay: () => 30, libraries: () => [library], defaultLibrary: () => library,
  });
  try {
    await queue.add("Film", { url: `http://127.0.0.1:${port}/film.mp4`, behaviorHints: { videoSize: before } });
    await waitFor(queue, () => queue.list()[0]?.retryCount === 1);
    assert.ok(queue.list()[0].received > 0, "a part has to be on disk for this to prove anything");
    await queue.stop();
    await restored.load();
    await waitFor(restored, () => restored.list()[0]?.status === "completed" || restored.list()[0]?.status === "failed");
    const job = restored.list()[0];
    assert.equal(job.status, "completed", job.error);
    assert.equal((await readFile(queuedFile(downloads, job.target))).equals(replacement), true, "the old beginning must not survive");
  } finally {
    await queue.stop();
    await restored.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a source that ignores the resume range is rewritten from byte 0, not appended to", async () => {
  const total = 2 * MB;
  const drop = 512 * 1024;
  const payload = filled(0, total);
  const firstCut = deferred();
  let first = true;
  let sawRange = false;
  const { server, port } = await listen(async (req, res) => {
    if (req.headers.range) sawRange = true;
    res.writeHead(200, { "content-length": String(total), "content-type": "video/mp4" });
    if (!first) {
      res.end(payload);
      return;
    }
    first = false;
    await send(res, drop);
    req.socket.destroy();
    firstCut.release();
  });
  const { directory, queue, downloads } = await tempQueue();
  try {
    await queue.add("Film", { url: `http://127.0.0.1:${port}/film.mp4` });
    await firstCut.promise;
    await waitFor(queue, () => (queue.list()[0]?.retryCount ?? 0) >= 1);
    await waitFor(queue, () => queue.list()[0]?.status === "completed" || queue.list()[0]?.status === "failed");
    const job = queue.list()[0];
    assert.equal(job.status, "completed", job.error);
    assert.equal(sawRange, true, "the retry must carry a resume range");
    const body = await readFile(queuedFile(downloads, job.target));
    assert.equal(body.length, total, "the ignored range response must replace the partial");
    assert.equal(body.equals(payload), true, "the published file must match the complete payload");
  } finally {
    firstCut.release();
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("notBefore stops pump from retrying immediately", async () => {
  let hits = 0;
  const { server, port } = await listen((_req, res) => {
    hits += 1;
    res.writeHead(429, { "retry-after": "60" });
    res.end();
  });
  const { directory, queue } = await tempQueue({ retryDelay: (_count, after) => after ?? 60_000 });
  try {
    await queue.add("Film", { url: `http://127.0.0.1:${port}/film.mp4` });
    await waitFor(queue, () => (queue.list()[0].retryCount ?? 0) >= 1);
    const hitsAfterFirst = hits;
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(hits, hitsAfterFirst, "Retry-After must be honoured");
    assert.equal(queue.list()[0].status, "queued");
  } finally {
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a job waiting for its next try holds up its own provider and nobody else", async () => {
  const { server, port } = await listen((req, res) => {
    if (req.url === "/busy.mp4") { res.writeHead(429, { "retry-after": "3600" }); res.end(); return; }
    res.writeHead(200, { "content-length": "4096" });
    res.end(Buffer.alloc(4096, 7));
  });
  const { directory, queue } = await tempQueue({ retryDelay: (_count, after) => after ?? 60_000 });
  try {
    await queue.add("Busy", { url: `http://127.0.0.1:${port}/busy.mp4` });
    await queue.add("Same provider", { url: `http://127.0.0.1:${port}/same.mp4` });
    await queue.add("Elsewhere", { url: `http://localhost:${port}/elsewhere.mp4` });
    const job = (title: string) => queue.list().find((item) => item.title === title)!;
    await waitFor(queue, () => job("Elsewhere").status === "completed");
    assert.deepEqual(["Busy", "Same provider"].map((title) => [job(title).status, job(title).retryCount ?? 0]), [["queued", 1], ["queued", 0]]);
  } finally {
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a source that is down for a while costs at most the one job that was trying it", async () => {
  let down = true;
  let tries = 0;
  const { server, port } = await listen((req, res) => {
    if (down) { tries += 1; if (tries === 4) down = false; req.socket.destroy(); return; }
    res.writeHead(200, { "content-length": "4096" });
    res.end(Buffer.alloc(4096, 7));
  });
  const { directory, queue } = await tempQueue({ retryDelay: () => 20 });
  try {
    for (let index = 0; index < 5; index += 1) await queue.add(`E${index}`, { url: `http://127.0.0.1:${port}/e${index}.mp4` });
    await waitFor(queue, () => queue.list().every((item) => item.status === "completed" || item.status === "failed"));
    assert.deepEqual(queue.list().filter((item) => item.status === "failed").map((item) => item.title), ["E0"]);
  } finally {
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

const goOffline = async () => {
  connectivity.useResolver(async () => { throw Object.assign(new Error("no answer"), { code: "EAI_AGAIN" }); });
  connectivity.recordLookupFailure("addon.example", "EAI_AGAIN");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(connectivity.state, "offline");
};
const backOnline = () => {
  resetConnectivityForTests();
  connectivity.useResolver(undefined);
};

test("without an internet connection a job waits and spends nothing, and a source on the home network goes on", async () => {
  const { server, port } = await listen((req, res) => {
    res.writeHead(200, { "content-length": "4096" });
    if (req.url === "/cut.mp4") { res.write(Buffer.alloc(100, 7)); setTimeout(() => res.destroy(), 5); return; }
    res.end(Buffer.alloc(4096, 7));
  });
  const { directory, queue } = await tempQueue({ retryDelay: () => 20 });
  const job = (title: string) => queue.list().find((item) => item.title === title)!;
  await goOffline();
  try {
    await queue.add("Far", { url: "http://films.example/far.mp4" });
    await queue.add("Far too", { url: "http://films.example/far-too.mp4" });
    await queue.add("Cut off at home", { url: `http://127.0.0.1:${port}/cut.mp4` });
    await queue.add("Good at home", { url: `http://127.0.0.1:${port}/good.mp4` });
    await waitFor(queue, () => job("Good at home").status === "completed" && job("Cut off at home").status === "failed");
    await waitFor(queue, () => job("Far").errorKey === "err.offline");
    assert.deepEqual(["Far", "Far too"].map((title) => [job(title).status, job(title).retryCount ?? 0]), [["queued", 0], ["queued", 0]]);
  } finally {
    backOnline();
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("in an outage one job of a provider keeps asking and the others wait with it", async () => {
  const { directory, queue } = await tempQueue({ retryDelay: () => 60_000 });
  await goOffline();
  try {
    for (let index = 0; index < 5; index += 1) await queue.add(`Far ${index}`, { url: `http://films.example/${index}.mp4` });
    await waitFor(queue, () => queue.list().some((job) => job.errorKey === "err.offline"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(queue.list().filter((job) => job.errorKey === "err.offline").length, 1);
  } finally {
    backOnline();
    await queue.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a transfer cut off by the outage waits for the connection, one from the home network is the source's own fault", async () => {
  const { directory, queue } = await tempQueue({ retryDelay: () => 60_000 });
  setFetchTransport(async () => { throw new TypeError("terminated"); });
  const job = (title: string) => queue.list().find((item) => item.title === title)!;
  await goOffline();
  try {
    // A public address needs no lookup, so nothing but the state of the connection explains the cut.
    await queue.add("Far", { url: "http://203.0.114.7/film.mp4" });
    await queue.add("Home", { url: "http://127.0.0.1:9/film.mp4" });
    await waitFor(queue, () => Boolean(job("Far").errorKey && job("Home").errorKey));
    assert.deepEqual([job("Far").errorKey, job("Far").retryCount ?? 0], ["err.offline", 0]);
    assert.deepEqual([job("Home").errorKey, job("Home").retryCount], ["err.retryingAfterDrop", 1]);
  } finally {
    setFetchTransport();
    backOnline();
    await queue.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a home server under a public name is not excused by an internet outage", async () => {
  const { directory, queue } = await tempQueue({ retryDelay: () => 60_000 });
  const allowed = process.env.ALLOW_ADDON_HOSTS;
  process.env.ALLOW_ADDON_HOSTS = "nas.example";
  setFetchTransport(async () => { throw new TypeError("terminated"); });
  await goOffline();
  try {
    await queue.add("Own domain", { url: "http://nas.example/film.mp4" });
    await waitFor(queue, () => Boolean(queue.list()[0]?.errorKey));
    assert.deepEqual([queue.list()[0]!.errorKey, queue.list()[0]!.retryCount], ["err.retryingAfterDrop", 1]);
  } finally {
    setFetchTransport();
    if (allowed === undefined) delete process.env.ALLOW_ADDON_HOSTS;
    else process.env.ALLOW_ADDON_HOSTS = allowed;
    backOnline();
    await queue.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a rule-picked transfer cut off by the outage goes on from the bytes it already has", async () => {
  const { directory, queue } = await tempQueue({ retryDelay: () => 20 });
  const url = "http://203.0.114.7/film.mp4";
  const total = 4 * MB;
  const half = 2 * MB;
  const admitted = deferred();
  const ranges: string[] = [];
  let cut = false;
  setFetchTransport(async (_url, init) => {
    await admitted.promise;
    const range = new Headers(init?.headers).get("range") ?? "";
    ranges.push(range);
    const offset = Number(/^bytes=(\d+)-/.exec(range)?.[1] ?? 0);
    if (cut && connectivity.state === "offline") throw new TypeError("terminated");
    if (cut) {
      return new Response(new Uint8Array(total - offset), {
        status: offset ? 206 : 200,
        headers: { "content-length": String(total - offset), ...(offset ? { "content-range": `bytes ${offset}-${total - 1}/${total}` } : {}) },
      });
    }
    cut = true;
    let sent = false;
    return new Response(new ReadableStream({
      async pull(controller) {
        // The bytes have to reach the disk before the line goes dead.
        if (sent) { await new Promise((resolve) => setTimeout(resolve, 200)); controller.error(new TypeError("terminated")); return; }
        sent = true;
        controller.enqueue(new Uint8Array(half));
      },
    }), { status: 200, headers: { "content-length": String(total) } });
  });
  await goOffline();
  try {
    const added = await queue.add("Rule picked", { url });
    const stored = (queue as unknown as { jobs: DownloadJob[] }).jobs.find((item) => item.id === added.id)!;
    stored.sourceAdmission = queueAdmission();
    stored.source = { type: "movie", videoId: "tt0000001", tried: [] };
    admitted.release();
    await waitFor(queue, () => queue.get(added.id)?.errorKey === "err.offline");
    assert.deepEqual([stored.stream?.url, stored.received > 0], [url, true]);
    const before = ranges.length;
    backOnline();
    await waitFor(queue, () => queue.get(added.id)?.status === "completed");
    assert.ok(ranges.slice(before).some((range) => /^bytes=[1-9]/.test(range)), ranges.join(", "));
  } finally {
    setFetchTransport();
    backOnline();
    await queue.stop();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a source lookup that comes back empty offline is asked again once the connection is back", async () => {
  const { server, port } = await listen((_req, res) => { res.writeHead(200, { "content-length": "4096" }); res.end(Buffer.alloc(4096, 7)); });
  const { directory, queue } = await tempQueue({ retryDelay: () => 20 });
  let asked = 0;
  queue.setResolver(async () => {
    asked += 1;
    return connectivity.state === "offline" ? undefined : { stream: { url: `http://127.0.0.1:${port}/film.mp4` }, settings: defaultDownloadSettings() };
  });
  await goOffline();
  try {
    await queue.addPending("Film", { type: "movie", videoId: "tt0000001" }, { kind: "movie", title: "Film" });
    await waitFor(queue, () => asked >= 3 && queue.list()[0].status === "queued" && queue.list()[0].errorKey === "err.offline");
    backOnline();
    await waitFor(queue, () => queue.list()[0].status === "completed");
  } finally {
    backOnline();
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("pausing the job that waits for its next try lets the rest of its provider go on", async () => {
  const { server, port } = await listen((req, res) => {
    if (req.url === "/busy.mp4") { res.writeHead(429); res.end(); return; }
    res.writeHead(200, { "content-length": "4096" });
    res.end(Buffer.alloc(4096, 7));
  });
  const { directory, queue } = await tempQueue({ retryDelay: () => 60_000 });
  const job = (title: string) => queue.list().find((item) => item.title === title)!;
  try {
    const busy = await queue.add("Busy", { url: `http://127.0.0.1:${port}/busy.mp4` });
    await queue.add("Next", { url: `http://127.0.0.1:${port}/next.mp4` });
    await waitFor(queue, () => job("Busy").retryCount === 1);
    await queue.pause(busy.id);
    await waitFor(queue, () => job("Next").status === "completed");
  } finally {
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a source that fails for good says why in words the clients can translate", async () => {
  const { server, port } = await listen((req, res) => {
    if (req.url === "/gone.mp4") { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "content-length": "4096" });
    res.write(Buffer.alloc(1024, 7), () => res.destroy());
  });
  const { directory, queue } = await tempQueue({ retryDelay: () => 1 });
  try {
    await queue.add("Gone", { url: `http://127.0.0.1:${port}/gone.mp4` });
    await queue.add("Cut", { url: `http://127.0.0.1:${port}/cut.mp4` });
    await waitFor(queue, () => queue.list().every((item) => item.status === "failed"));
    const said = (title: string) => {
      const { errorKey, errorVars } = queue.list().find((item) => item.title === title)!;
      return { errorKey, errorVars };
    };
    assert.deepEqual(said("Gone"), { errorKey: "err.sourceHttp", errorVars: { status: 404 } });
    assert.deepEqual(said("Cut"), { errorKey: "err.sourceConnectionLost", errorVars: undefined });
  } finally {
    await queue.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("a downloading job is requeued from the .part file after load", async () => {
  const size = 8192;
  const directory = await mkdtemp(path.join(os.tmpdir(), "stremio-dl-"));
  const data = path.join(directory, "data");
  const downloads = path.join(directory, "downloads");
  await mkdir(data, { recursive: true });
  await mkdir(downloads, { recursive: true });
  await writeFile(path.join(downloads, "Film.mp4.part"), Buffer.alloc(2048, 9));
  const { server, port } = await listen((req, res) => {
    const range = /bytes=(\d+)-/.exec(req.headers.range ?? "");
    assert.ok(range, "the restored job must send Range");
    assert.equal(Number(range![1]), 2048);
    res.writeHead(206, { "content-length": String(size - 2048), "content-range": `bytes 2048-${size - 1}/${size}` });
    res.end(Buffer.alloc(size - 2048, 8));
  });
  await writeFile(path.join(data, "downloads.json"), JSON.stringify([{
    id: "job-1", title: "Film", status: "downloading", target: "Film.mp4", received: 2048, total: size,
    speed: 100, createdAt: "2020-01-01T00:00:00.000Z", updatedAt: "2020-01-01T00:00:00.000Z",
    stream: { url: `http://127.0.0.1:${port}/film.mp4` },
  }]));
  const restored = new DownloadQueue(() => 1, () => 1, data, downloads, { retryDelay: () => 30 });
  try {
    await restored.load();
    await waitFor(restored, () => restored.list()[0].status === "completed" || restored.list()[0].status === "failed");
    assert.equal(restored.list()[0].status, "completed", restored.list()[0].error);
    assert.equal((await stat(path.join(downloads, "Film.mp4"))).size, size);
  } finally {
    await restored.stop();
    server.close();
    await rm(directory, { recursive: true, force: true });
  }
});

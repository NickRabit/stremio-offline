import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Readable } from "node:stream";
import { SharedReadHeld, SharedRemoteReads, SharedReadUnusable, SourceBusy, type SharedReadLimits } from "./shared-remote-read.js";

const KIB = 1024;
const limits = (over: Partial<SharedReadLimits> = {}): SharedReadLimits => ({
  tail: 64 * KIB, ahead: 128 * KIB, joinAhead: 32 * KIB, idleMs: 5_000, maxReads: 4, staleMs: 2_000, silentMs: 10_000, pin: 16 * KIB, ...over,
});
const film = (size: number) => Buffer.from(Array.from({ length: size }, (_, index) => (index * 7 + (index >> 9)) & 0xff));

/** A source body that hands over `file` from `from` in pieces, as fast as it is read, counting
 *  how far it was read; `breakAt` cuts it there. */
const body = (file: Buffer, from: number, piece = 8 * KIB, breakAt?: number) => {
  const state = { read: from };
  async function* chunks() {
    for (let at = from; at < file.length; at += piece) {
      if (breakAt !== undefined && at >= breakAt) throw new Error("connection reset");
      state.read = Math.min(at + piece, file.length);
      yield new Uint8Array(file.subarray(at, Math.min(at + piece, file.length)));
    }
  }
  return { chunks: chunks(), state };
};

const collect = async (iterable: AsyncIterable<Buffer>) => {
  const parts: Buffer[] = [];
  for await (const part of iterable) parts.push(part);
  return Buffer.concat(parts);
};

// The read's own timers do not hold the process open; this does, while the file runs.
const alive = setInterval(() => undefined, 1_000);
after(() => clearInterval(alive));

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a request just ahead of a read still waiting for the source joins it and gets its bytes", async () => {
  const reads = new SharedRemoteReads(limits());
  const file = film(256 * KIB);
  const opened = reads.open("film", 0)!;
  const probe = reads.join("film", 20 * KIB);
  assert.ok(probe, "a start within joinAhead of a read not yet answered joins it");
  const answered = probe.read.ready;
  opened.read.feed(body(file, 0).chunks, { size: file.length, end: file.length - 1, contentType: "video/mp4" }, async () => { throw new Error("no reopen"); }, 0);
  assert.equal((await answered).size, file.length);
  assert.deepEqual(await collect(probe.read.read(probe.reader, 20 * KIB + 99)), file.subarray(20 * KIB, 20 * KIB + 100));
  assert.equal(reads.join("film", 200 * KIB), undefined, "a start far past what arrived is not this read's");
});

test("a read that is never fed sends whoever waits on it back to the source", async () => {
  const reads = new SharedRemoteReads(limits());
  const opened = reads.open("film", 0)!;
  const waiting = reads.join("film", 0)!;
  opened.read.refuse();
  await assert.rejects(waiting.read.ready, SharedReadUnusable);
  assert.equal(reads.count, 0);
});

test("the source is read only so far ahead of the slowest reader, and only a tail is kept behind it", async () => {
  const reads = new SharedRemoteReads(limits({ tail: 64 * KIB, ahead: 128 * KIB }));
  const file = film(2048 * KIB);
  const { read, reader } = reads.open("film", 0)!;
  const source = body(file, 0);
  read.feed(source.chunks, { size: file.length, end: file.length - 1, contentType: undefined }, async () => { throw new Error("no reopen"); }, 0);
  await settle();
  assert.ok(source.state.read <= 128 * KIB + 8 * KIB, `read ${source.state.read} bytes ahead of a reader at 0`);

  const taken = read.read(reader, 600 * KIB - 1);
  assert.deepEqual(await collect(taken), file.subarray(0, 600 * KIB));
  await settle();
  assert.ok(read.base >= 600 * KIB - 64 * KIB - 8 * KIB, `kept from ${read.base}, more than the tail behind 600 KiB`);
  assert.ok(read.held <= 16 * KIB + 64 * KIB + 128 * KIB + 16 * KIB, `held ${read.held} bytes (pin, tail, ahead, one piece)`);
  assert.ok(reads.join("film", 560 * KIB), "a request back inside the tail still joins");
  assert.equal(reads.join("film", 100 * KIB), undefined, "one behind the tail does not");
});

test("a source transfer that breaks off is picked up from the byte it reached, and readers see one unbroken stream", async () => {
  const reads = new SharedRemoteReads(limits({ ahead: 4096 * KIB }));
  const file = film(512 * KIB);
  const reopened: number[] = [];
  const { read, reader } = reads.open("film", 1000)!;
  read.feed(body(file, 1000, 8 * KIB, 200 * KIB).chunks, { size: file.length, end: file.length - 1, contentType: undefined }, async (from) => {
    reopened.push(from);
    return body(file, from).chunks;
  }, 2);
  assert.deepEqual(await collect(read.read(reader, file.length - 1)), file.subarray(1000));
  assert.equal(reopened.length, 1);
  assert.ok(reopened[0]! >= 200 * KIB - 8 * KIB && reopened[0]! <= 200 * KIB + 8 * KIB);
});

test("a read whose source cannot be picked up again fails its readers and takes no new ones", async () => {
  const reads = new SharedRemoteReads(limits({ ahead: 4096 * KIB }));
  const file = film(128 * KIB);
  const { read, reader } = reads.open("film", 0)!;
  read.feed(body(file, 0, 8 * KIB, 64 * KIB).chunks, { size: file.length, end: file.length - 1, contentType: undefined }, async () => { throw new Error("refused again"); }, 1);
  await assert.rejects(collect(read.read(reader, file.length - 1)), /refused again/);
  assert.equal(reads.join("film", 0), undefined);
});

test("a read nobody follows keeps its slot until a new read needs one, the longest idle first", async () => {
  const reads = new SharedRemoteReads(limits({ maxReads: 2 }));
  const first = reads.open("film", 0)!;
  first.read.detach(first.reader);
  const second = reads.open("film", 50 * 1024 * KIB)!;
  assert.equal(first.read.closed, false, "Safari comes back to the start; it is kept while there is room");
  second.read.detach(second.reader);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const other = reads.open("other", 0)!;
  assert.ok(other);
  assert.equal(first.read.closed, true, "the longest idle read made room");
  assert.equal(first.read.controller.signal.aborted, true);
  assert.equal(second.read.closed, false);
  assert.ok(reads.open("third", 0), "then the next idle one");
  assert.equal(second.read.closed, true);
  assert.equal(reads.open("fourth", 0), undefined, "every slot is followed by somebody");
  assert.equal(reads.count, 2);
});

test("the blocks around where a read began stay, however far its reader has gone", async () => {
  const reads = new SharedRemoteReads(limits({ tail: 64 * KIB, ahead: 4096 * KIB, pin: 128 * KIB }));
  const file = film(2048 * KIB);
  const start = 256 * KIB;
  // Safari's read starts a little after where the shared read began.
  const { read, reader } = reads.open("film", start - 64 * KIB, start)!;
  read.feed(body(file, start - 64 * KIB).chunks, { size: file.length, end: file.length - 1, contentType: undefined }, async () => { throw new Error("no reopen"); }, 0);
  assert.deepEqual(await collect(read.read(reader, 1500 * KIB - 1)), file.subarray(start, 1500 * KIB));
  assert.ok(read.base > start, "the tail behind the reader has moved on");
  for (const probe of [start - 64 * KIB, start - 16 * KIB, start + 32 * KIB]) {
    const joined = reads.join("film", probe, probe + 16 * KIB - 1);
    assert.ok(joined, `a probe at ${probe} still joins`);
    assert.deepEqual(await collect(joined.read.read(joined.reader, probe + 16 * KIB - 1)), file.subarray(probe, probe + 16 * KIB));
    joined.read.detach(joined.reader);
  }
  assert.equal(reads.join("film", start + 128 * KIB, start + 144 * KIB), undefined, "past the pinned blocks and behind the tail it does not");
  assert.equal(reads.join("film", start), undefined, "nor does a read that would run past the kept blocks into what is gone");
});

test("forgetting a film closes its reads and their children's", () => {
  const reads = new SharedRemoteReads(limits());
  const own = reads.open("res1:", 0)!;
  const child = reads.open("res1:child", 0)!;
  const other = reads.open("res2:", 0)!;
  reads.forget("res1");
  assert.equal(own.read.closed, true);
  assert.equal(child.read.closed, true);
  assert.equal(other.read.closed, false);
});

test("a source that stops sending mid-body is dropped and picked up again from where it stopped", async () => {
  const { Readable } = await import("node:stream");
  const reads = new SharedRemoteReads(limits({ ahead: 4096 * KIB, silentMs: 50 }));
  const file = film(256 * KIB);
  let pushed = false;
  const stalled = new Readable({ read() { if (!pushed) { pushed = true; this.push(file.subarray(0, 100 * KIB)); } } });
  const reopened: number[] = [];
  const { read, reader } = reads.open("film", 0)!;
  read.feed(stalled, { size: file.length, end: file.length - 1, contentType: undefined }, async (from) => {
    reopened.push(from);
    return body(file, from).chunks;
  }, 1);
  assert.deepEqual(await collect(read.read(reader, file.length - 1)), file);
  assert.deepEqual(reopened, [100 * KIB]);
});

test("a request does not join a read whose source has stopped sending, though nobody holds it back", async () => {
  const reads = new SharedRemoteReads(limits({ staleMs: 20 }));
  const { read } = reads.open("film", 0)!;
  const silent = (async function* () { yield new Uint8Array(film(8 * KIB)); await new Promise(() => undefined); })();
  read.feed(silent, { size: 1024 * KIB, end: 1024 * KIB - 1, contentType: undefined }, async () => { throw new Error("no reopen"); }, 0);
  await settle();
  assert.ok(reads.join("film", 8 * KIB), "a fresh read is joined");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(reads.join("film", 8 * KIB), undefined);
});

test("a reader that leaves while it waits is let go at once, and the read idles out after it", async () => {
  const reads = new SharedRemoteReads(limits({ idleMs: 20 }));
  const { read, reader } = reads.open("film", 0)!;
  read.feed((async function* () { await new Promise(() => undefined); })(), { size: 1024, end: 1023, contentType: undefined }, async () => { throw new Error("no reopen"); }, 0);
  const pending = collect(read.read(reader, 1023));
  await settle();
  read.detach(reader);
  assert.equal((await pending).length, 0);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(read.closed, true);
  assert.equal(reads.count, 0);
});

test("a failed read keeps its slot until its last reader has gone", async () => {
  const reads = new SharedRemoteReads(limits({ maxReads: 1 }));
  const file = film(64 * KIB);
  const { read, reader } = reads.open("film", 0)!;
  read.feed(body(file, 0, 8 * KIB, 16 * KIB).chunks, { size: file.length, end: file.length - 1, contentType: undefined }, async () => { throw new Error("refused"); }, 0);
  await settle();
  assert.ok(read.failed !== undefined);
  assert.equal(reads.open("other", 0), undefined, "the failed read still holds its bytes and its slot");
  read.detach(reader);
  assert.equal(reads.count, 0);
  assert.ok(reads.open("other", 0));
});

test("a read that stops before a request does is no place for it, before and after the source answers", async () => {
  const reads = new SharedRemoteReads(limits());
  const file = film(512 * KIB);
  const bounded = reads.open("film", 100 * KIB, 100 * KIB, { end: 150 * KIB - 1 })!;
  assert.equal(reads.join("film", 110 * KIB), undefined, "to the end of the file it would only wait and then go to the source");
  assert.equal(reads.join("film", 110 * KIB, 200 * KIB), undefined);
  const inside = reads.join("film", 110 * KIB, 120 * KIB - 1);
  assert.ok(inside, "a request inside what it was asked for joins");
  bounded.read.feed(body(file.subarray(0, 150 * KIB), 100 * KIB).chunks, { size: file.length, end: 150 * KIB - 1, contentType: undefined }, async () => { throw new Error("no reopen"); }, 0);
  assert.deepEqual(await collect(inside.read.read(inside.reader, 120 * KIB - 1)), file.subarray(110 * KIB, 120 * KIB));
  assert.equal(reads.join("film", 140 * KIB), undefined, "nor once it has answered");
  assert.ok(reads.join("film", 140 * KIB, 149 * KIB));
});

test("a finished read whose source went quiet long ago still answers what it holds", async (t) => {
  t.mock.timers.enable({ apis: ["Date"] });
  const reads = new SharedRemoteReads(limits({ ahead: 1024 * KIB }));
  const file = film(64 * KIB);
  const tail = reads.open("film", 32 * KIB, 32 * KIB, { end: file.length - 1 })!;
  tail.read.feed(body(file, 32 * KIB).chunks, { size: file.length, end: file.length - 1, contentType: undefined }, async () => { throw new Error("no reopen"); }, 0);
  assert.deepEqual(await collect(tail.read.read(tail.reader, file.length - 1)), file.subarray(32 * KIB));
  tail.read.detach(tail.reader);
  t.mock.timers.tick(3_000);
  const again = reads.join("film", 40 * KIB, file.length - 1);
  assert.ok(again, "all of it is here; the source has nothing more to send");
  assert.deepEqual(await collect(again.read.read(again.reader, file.length - 1)), file.subarray(40 * KIB));
});

test("a reader joining a read its source has paused for wakes the source", async () => {
  const reads = new SharedRemoteReads(limits({ ahead: 64 * KIB, tail: 16 * KIB, joinAhead: 32 * KIB }));
  const file = film(1024 * KIB);
  const source = body(file, 0);
  const first = reads.open("film", 0)!;
  first.read.feed(source.chunks, { size: file.length, end: file.length - 1, contentType: undefined }, async () => { throw new Error("no reopen"); }, 0);
  for (let i = 0; i < 20; i += 1) await settle();
  // Nobody reads: it stops once it is `ahead` past the reader, then the reader leaves.
  first.read.detach(first.reader);
  for (let i = 0; i < 20; i += 1) await settle();
  const parked = first.read.filled;
  assert.ok(parked <= 64 * KIB + 8 * KIB, `parked at ${parked}`);
  const late = reads.join("film", parked + 8 * KIB);
  assert.ok(late, "just ahead of what has arrived");
  const got = await Promise.race([
    collect(late.read.read(late.reader, parked + 24 * KIB - 1)),
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 2_000)),
  ]);
  assert.ok(got, "the source was told to go on");
  assert.deepEqual(got, file.subarray(parked + 8 * KIB, parked + 24 * KIB));
});

test("a reader kept waiting by one that has stopped is told so, and the stopped one still gets every byte later", async () => {
  const reads = new SharedRemoteReads(limits({ ahead: 64 * KIB, tail: 16 * KIB }));
  const file = film(1024 * KIB);
  const source = Readable.from(body(file, 0).chunks);
  const reopened: number[] = [];
  const stopped = reads.open("film", 0)!;
  stopped.read.feed(source, { size: file.length, end: file.length - 1, contentType: undefined }, async (at) => {
    reopened.push(at);
    return Readable.from(body(file, at).chunks);
  }, 0);
  for (let i = 0; i < 20; i += 1) await settle();
  const parked = stopped.read.filled;
  assert.equal(stopped.read.heldBack, true);

  const later = reads.join("film", 32 * KIB)!;
  const got: Buffer[] = [];
  await assert.rejects(async () => { for await (const piece of later.read.read(later.reader, file.length - 1, 20)) got.push(piece); }, SharedReadHeld);
  assert.deepEqual(Buffer.concat(got), file.subarray(32 * KIB, parked), "what was there already came first");
  later.read.detach(later.reader);

  assert.equal(stopped.read.suspend(), true);
  for (let i = 0; i < 20; i += 1) await settle();
  assert.equal(source.destroyed, true, "its connection is closed");
  assert.deepEqual(reopened, [], "and not asked for again while the reader stands still");
  assert.deepEqual(await collect(stopped.read.read(stopped.reader, file.length - 1)), file);
  assert.deepEqual(reopened, [parked]);
});

test("a reader waiting on a slow source, with nobody holding it back, keeps waiting", async () => {
  const reads = new SharedRemoteReads(limits());
  const file = film(64 * KIB);
  const opened = reads.open("film", 0)!;
  const slow = async function* () { await new Promise((resolve) => setTimeout(resolve, 80)); yield new Uint8Array(file); };
  opened.read.feed(slow(), { size: file.length, end: file.length - 1, contentType: undefined }, async () => { throw new Error("no reopen"); }, 0);
  const second = reads.join("film", 0)!;
  assert.deepEqual(await collect(second.read.read(second.reader, file.length - 1, 10)), file);
});

test("a read that moves is joined before one that is held back", async () => {
  const reads = new SharedRemoteReads(limits({ ahead: 64 * KIB }));
  const file = film(1024 * KIB);
  const stopped = reads.open("film", 0)!;
  stopped.read.feed(body(file, 0).chunks, { size: file.length, end: file.length - 1, contentType: undefined }, async () => { throw new Error("no reopen"); }, 0);
  for (let i = 0; i < 20; i += 1) await settle();
  const moving = reads.open("film", stopped.read.filled)!;
  assert.ok(reads.join("film", stopped.read.filled)!.read === moving.read);
});

test("a request whose bytes are all here is answered from them, held back or not", async () => {
  const reads = new SharedRemoteReads(limits({ ahead: 64 * KIB }));
  const file = film(1024 * KIB);
  const answer = { size: file.length, end: file.length - 1, contentType: undefined };
  const stopped = reads.open("film", 128 * KIB)!;
  stopped.read.feed(Readable.from(body(file, 128 * KIB).chunks), answer, async () => { throw new Error("no reopen"); }, 0);
  const left = reads.open("film", 64 * KIB)!;
  left.read.feed(Readable.from(body(file, 64 * KIB).chunks), { ...answer }, async () => { throw new Error("no reopen"); }, 0);
  for (let i = 0; i < 20; i += 1) await settle();
  left.read.detach(left.reader);
  reads.letGo("film");
  assert.equal(stopped.read.heldBack, true);
  const from = left.read.filled + 4 * KIB;
  const probe = reads.join("film", from, from + 8 * KIB - 1)!;
  assert.ok(probe.read === stopped.read);
  assert.deepEqual(await collect(probe.read.read(probe.reader, from + 8 * KIB - 1)), file.subarray(from, from + 8 * KIB));
});

test("a reader that only pauses while its buffer is full is waited for", async () => {
  const reads = new SharedRemoteReads(limits({ stillMs: 400 }));
  const file = film(512 * KIB);
  const slow = reads.open("film", 0)!;
  slow.read.feed(body(file, 0).chunks, { size: file.length, end: file.length - 1, contentType: undefined }, async () => { throw new Error("no reopen"); }, 0);
  const pausing = (async () => {
    for await (const _ of slow.read.read(slow.reader, file.length - 1)) await new Promise((resolve) => setTimeout(resolve, 100));
  })();
  const second = reads.join("film", 0)!;
  assert.deepEqual(await collect(second.read.read(second.reader, file.length - 1, 20)), file);
  await pausing;
});

test("a read that gave its connection up waits for a busy source, but not for ever", async () => {
  for (const frees of [true, false]) {
    const reads = new SharedRemoteReads(limits({ busyMs: frees ? 5_000 : 600 }));
    const file = film(512 * KIB);
    const { read, reader } = reads.open("film", 0)!;
    let asked = 0;
    read.feed(Readable.from(body(file, 0).chunks), { size: file.length, end: file.length - 1, contentType: undefined }, async (at) => {
      asked += 1;
      if (!frees || asked < 3) throw new SourceBusy();
      return Readable.from(body(file, at).chunks);
    }, 0);
    for (let i = 0; i < 20; i += 1) await settle();
    assert.equal(read.suspend(), true);
    if (frees) assert.deepEqual(await collect(read.read(reader, file.length - 1)), file);
    else await assert.rejects(collect(read.read(reader, file.length - 1)), SourceBusy);
  }
});

test("a read that had already let go while idle waits for a busy source too", async () => {
  const reads = new SharedRemoteReads(limits({ busyMs: 5_000 }));
  const file = film(1024 * KIB);
  const { read, reader } = reads.open("film", 0)!;
  let asked = 0;
  read.feed(Readable.from(body(file, 0).chunks), { size: file.length, end: file.length - 1, contentType: undefined }, async (at) => {
    asked += 1;
    if (asked < 3) throw new SourceBusy();
    return Readable.from(body(file, at).chunks);
  }, 0);
  for (let i = 0; i < 20; i += 1) await settle();
  const more = read.read(reader, file.length - 1);
  for (let taken = 0; taken < 128 * KIB;) taken += (await more.next()).value!.length;
  for (let i = 0; i < 20; i += 1) await settle();
  read.detach(reader);
  assert.equal(read.suspend(), true);
  const from = read.base;
  const back = reads.join("film", from)!;
  assert.equal(read.heldBack, true);
  read.suspend();
  assert.ok((await collect(read.read(back.reader, file.length - 1))).equals(file.subarray(from)));
  assert.equal(asked, 3);
});

test("requests that share a read take it in small pieces", async () => {
  const reads = new SharedRemoteReads(limits({ ahead: 1024 * KIB }));
  const file = film(1024 * KIB);
  const { read, reader } = reads.open("film", 0)!;
  read.feed(body(file, 0).chunks, { size: file.length, end: file.length - 1, contentType: undefined }, async () => { throw new Error("no reopen"); }, 0);
  for (let i = 0; i < 200; i += 1) await settle();
  reads.join("film", 0);
  assert.equal((await read.read(reader, file.length - 1).next()).value!.length, 128 * KIB);
});

test("a read opened without a pin keeps nothing from where it began", async () => {
  const reads = new SharedRemoteReads(limits({ tail: 16 * KIB, ahead: 64 * KIB, pin: 128 * KIB }));
  const file = film(1024 * KIB);
  const { read, reader } = reads.open("film", 0, 0, { pin: 0 })!;
  read.feed(body(file, 0).chunks, { size: file.length, end: file.length - 1, contentType: undefined }, async () => { throw new Error("no reopen"); }, 0);
  await collect(read.read(reader, 512 * KIB - 1));
  assert.ok(read.held <= 16 * KIB + 64 * KIB + 8 * KIB, `held ${read.held}`);
  assert.equal(reads.join("film", 8 * KIB, 16 * KIB), undefined);
});

test("a read nobody follows lets go of its source for a new read of the film, and asks again once it is wanted", async () => {
  const reads = new SharedRemoteReads(limits({ tail: 64 * KIB, ahead: 128 * KIB, pin: 64 * KIB }));
  const file = film(2048 * KIB);
  const source = Readable.from(body(file, 0).chunks);
  const reopened: Array<{ at: number; resumed: boolean | undefined }> = [];
  const first = reads.open("film", 0)!;
  first.read.feed(source, { size: file.length, end: file.length - 1, contentType: undefined }, async (at, _signal, resumed) => {
    reopened.push({ at, resumed });
    return Readable.from(body(file, at).chunks);
  }, 0);
  assert.deepEqual(await collect(first.read.read(first.reader, 32 * KIB - 1)), file.subarray(0, 32 * KIB));
  first.read.detach(first.reader);
  for (let i = 0; i < 20; i += 1) await settle();
  reads.open("film", 1536 * KIB);
  for (let i = 0; i < 20; i += 1) await settle();
  assert.equal(first.read.suspended, true);
  assert.equal(source.destroyed, true, "its connection is closed");
  const held = first.read.filled;
  // A request for what it holds is answered without asking the source.
  const probe = reads.join("film", 4 * KIB, 8 * KIB - 1)!;
  assert.deepEqual(await collect(probe.read.read(probe.reader, 8 * KIB - 1)), file.subarray(4 * KIB, 8 * KIB));
  probe.read.detach(probe.reader);
  assert.deepEqual(reopened, []);
  // One that wants the rest of the film asks again from where it stopped.
  const again = reads.join("film", 16 * KIB)!;
  assert.deepEqual(await collect(again.read.read(again.reader, 1024 * KIB - 1)), file.subarray(16 * KIB, 1024 * KIB));
  assert.deepEqual(reopened, [{ at: held, resumed: true }]);
  assert.equal(first.read.suspended, false);
});

test("coming back to a read that let go makes the read it left let go in turn", async () => {
  const reads = new SharedRemoteReads(limits({ tail: 64 * KIB, ahead: 128 * KIB, pin: 64 * KIB }));
  const file = film(2048 * KIB);
  const reopen = async (at: number) => Readable.from(body(file, at).chunks);
  const a = reads.open("film", 0)!;
  a.read.feed(Readable.from(body(file, 0).chunks), { size: file.length, end: file.length - 1, contentType: undefined }, reopen, 0);
  await collect(a.read.read(a.reader, 32 * KIB - 1));
  a.read.detach(a.reader);
  const b = reads.open("film", 1536 * KIB)!;
  const bSource = Readable.from(body(file, 1536 * KIB).chunks);
  b.read.feed(bSource, { size: file.length, end: file.length - 1, contentType: undefined }, reopen, 0);
  await collect(b.read.read(b.reader, 1536 * KIB + 32 * KIB - 1));
  b.read.detach(b.reader);
  for (let i = 0; i < 20; i += 1) await settle();
  assert.equal(a.read.suspended, true);
  const back = reads.join("film", 16 * KIB)!;
  assert.equal(back.read, a.read);
  assert.equal(b.read.suspended, true, "the read it left lets go before this one asks the source again");
  assert.equal(bSource.destroyed, true);
  assert.deepEqual(await collect(back.read.read(back.reader, 512 * KIB - 1)), file.subarray(16 * KIB, 512 * KIB));
});

test("a read let go of again while it was asking the source drops the answer", async () => {
  const reads = new SharedRemoteReads(limits({ tail: 64 * KIB, ahead: 128 * KIB, pin: 64 * KIB }));
  const file = film(2048 * KIB);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let late: Readable | undefined;
  const a = reads.open("film", 0)!;
  a.read.feed(Readable.from(body(file, 0).chunks), { size: file.length, end: file.length - 1, contentType: undefined }, async (at, _signal, resumed) => {
    assert.equal(resumed, true);
    await gate;
    late = Readable.from(body(file, at).chunks);
    return late;
  }, 0);
  await collect(a.read.read(a.reader, 32 * KIB - 1));
  a.read.detach(a.reader);
  reads.open("film", 1536 * KIB);
  for (let i = 0; i < 20; i += 1) await settle();
  // Safari comes back, and leaves again before the source has answered ...
  const back = reads.join("film", 16 * KIB)!;
  const reading = collect(back.read.read(back.reader, 512 * KIB - 1)).catch(() => undefined);
  for (let i = 0; i < 20; i += 1) await settle();
  back.read.detach(back.reader);
  await reading;
  // ... for a new seek, which opens its own read.
  reads.open("film", 1024 * KIB);
  release();
  for (let i = 0; i < 40; i += 1) await settle();
  assert.ok(late, "the source answered");
  assert.equal(late.destroyed, true, "and that answer was dropped, not read on with nobody to read it");
  assert.equal(a.read.suspended, true);
});

test("a read let go of while it waits for the source's answer stops that request at once", async () => {
  const reads = new SharedRemoteReads(limits({ tail: 64 * KIB, ahead: 128 * KIB, pin: 64 * KIB }));
  const file = film(2048 * KIB);
  const signals: AbortSignal[] = [];
  const a = reads.open("film", 0)!;
  a.read.feed(Readable.from(body(file, 0).chunks), { size: file.length, end: file.length - 1, contentType: undefined }, (at, signal) => {
    signals.push(signal);
    // A source slow to answer: it answers only if nobody stops it first.
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(Readable.from(body(file, at).chunks)), 5_000);
      signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); }, { once: true });
    });
  }, 0);
  await collect(a.read.read(a.reader, 32 * KIB - 1));
  a.read.detach(a.reader);
  reads.open("film", 1536 * KIB);
  for (let i = 0; i < 20; i += 1) await settle();
  const back = reads.join("film", 16 * KIB)!;
  const reading = collect(back.read.read(back.reader, 512 * KIB - 1)).catch(() => undefined);
  for (let i = 0; i < 20; i += 1) await settle();
  assert.equal(signals.length, 1, "the read asked the source again");
  back.read.detach(back.reader);
  await reading;
  reads.open("film", 1024 * KIB);
  assert.equal(signals[0]!.aborted, true, "a newer seek stops it before the source has answered");
  for (let i = 0; i < 20; i += 1) await settle();
  assert.equal(a.read.failed, undefined, "and the read is not failed by it");
  assert.equal(a.read.suspended, true);
});

test("kept starts handed to slow requests count against their budget until those requests let them go", async () => {
  const reads = new SharedRemoteReads(limits({ tail: 64 * KIB, ahead: 4096 * KIB, pin: 128 * KIB, keptOut: 200 * KIB }));
  const file = film(2048 * KIB);
  const { read, reader } = reads.open("film", 0, 0)!;
  read.feed(body(file, 0).chunks, { size: file.length, end: file.length - 1, contentType: undefined }, async () => { throw new Error("no reopen"); }, 0);
  assert.deepEqual(await collect(read.read(reader, 1500 * KIB - 1)), file.subarray(0, 1500 * KIB));
  const first = reads.pinned("film", 16 * KIB);
  assert.ok(first, "the kept start is handed out");
  assert.deepEqual(Buffer.concat(first.parts), file.subarray(16 * KIB, 128 * KIB));
  assert.equal(reads.pinned("film", 8 * KIB), undefined, "a second one would go over the budget");
  first.release();
  first.release();
  assert.equal(reads.keptOutBytes, 0, "let go once, counted once");
  assert.ok(reads.pinned("film", 8 * KIB), "once let go of, there is room again");
});

test("a read of another version takes no new request once a fresh answer shows it", async () => {
  const reads = new SharedRemoteReads(limits());
  const file = film(256 * KIB);
  const { read, reader } = reads.open("film", 0, 0)!;
  read.feed(body(file, 0).chunks, { size: file.length, end: file.length - 1, contentType: undefined, identity: { size: file.length, etag: "\"a\"" } }, async () => { throw new Error("no reopen"); }, 0);
  await read.ready;
  assert.ok(reads.covers("film", 0, 1023, { etag: "\"a\"" }));
  assert.equal(reads.covers("film", 0, 1023, { etag: "\"b\"" }), false, "not for a player of another version");
  assert.equal(reads.retire("film", { size: file.length, etag: "\"b\"" }), 1);
  assert.equal(reads.join("film", 0, 1023), undefined);
  read.detach(reader);
});

test("a reader inside a long kept start gets it in bounded pieces", async () => {
  const reads = new SharedRemoteReads(limits({ tail: 64 * KIB, ahead: 8192 * KIB, pin: 4096 * KIB }));
  const file = film(8192 * KIB);
  const { read, reader } = reads.open("film", 0, 0)!;
  read.feed(body(file, 0, 64 * KIB).chunks, { size: file.length, end: file.length - 1, contentType: undefined }, async () => { throw new Error("no reopen"); }, 0);
  assert.deepEqual(await collect(read.read(reader, file.length - 1)), file);
  const joined = reads.join("film", 0, 4096 * KIB - 1)!;
  let largest = 0;
  for await (const piece of joined.read.read(joined.reader, 4096 * KIB - 1)) largest = Math.max(largest, piece.length);
  assert.ok(largest <= 1024 * KIB, `largest piece ${largest}`);
  joined.read.detach(joined.reader);
});

for (const [name, apart, whole] of [["far apart", 31_000, true], ["close together", 1_000, false]] as const) {
  test(`a shared read that breaks more often than it may be picked up, ${name}`, async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const reads = new SharedRemoteReads(limits());
    const file = film(256 * KIB);
    const { read, reader } = reads.open("film", 0)!;
    let asked = 0;
    const broken = (from: number) => body(file, from, 8 * KIB, from + 16 * KIB).chunks;
    read.feed(broken(0), { size: file.length, end: file.length - 1, contentType: undefined }, async (from) => {
      asked += 1;
      now += apart;
      return broken(from);
    }, 3);
    const got = await collect(read.read(reader, file.length - 1)).catch(() => undefined);
    if (whole) assert.ok(got?.equals(file));
    else assert.equal(got, undefined);
    assert.equal(asked, whole ? 15 : 3);
  });
}

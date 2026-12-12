import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { test } from "node:test";
import { RangeNotSatisfiable, ReadAheadFull, RemoteReadAhead, Superseded, UnexpectedAnswer, type OpenRange } from "./remote-read-ahead.js";

const SIZE = 64;
const file = Buffer.from(Array.from({ length: SIZE }, (_, index) => index));

const ranged = (opens: string[]): OpenRange => async (range) => {
  opens.push(range);
  const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(range)!;
  const start = Number(from);
  const end = Math.min(to ? Number(to) : SIZE - 1, SIZE - 1);
  return new Response(file.subarray(start, end + 1), { status: 206, headers: { "content-range": `bytes ${start}-${end}/${SIZE}` } });
};

const drain = async (reader: RemoteReadAhead, key: string, from: number, until: number): Promise<Buffer> => {
  const block = reader.find(key, from)!;
  const parts: Buffer[] = [];
  for await (const piece of reader.read(block, from, until)) parts.push(piece);
  return Buffer.concat(parts);
};

test("a block is read once and answers every offset inside it", async () => {
  const opens: string[] = [];
  const reader = new RemoteReadAhead(16, 1024);
  await reader.fill("film", 8, ranged(opens));
  assert.deepEqual(await drain(reader, "film", 10, 20), file.subarray(10, 20));
  assert.deepEqual(await drain(reader, "film", 23, 30), file.subarray(23, 24), "a read stops at the end of the block");
  assert.equal(reader.find("film", 24), undefined);
  assert.equal(reader.find("film", 7), undefined);
  assert.equal(reader.find("other", 10), undefined, "a block never answers another source");
  assert.deepEqual(opens, ["bytes=8-23"]);
});

test("the least recently read blocks give way once the budget is spent", async () => {
  let now = 0;
  const reader = new RemoteReadAhead(16, 32, 60_000, 30_000, () => now);
  const open = ranged([]);
  for (const offset of [0, 16, 32]) {
    now += 1;
    await reader.fill("film", offset, open);
    await drain(reader, "film", offset, offset + 16);
  }
  assert.equal(reader.size, 32);
  assert.equal(reader.find("film", 0), undefined);
  assert.ok(reader.find("film", 40));
});

test("an expired block is read again", async () => {
  let now = 0;
  const reader = new RemoteReadAhead(16, 1024, 1_000, 30_000, () => now);
  await reader.fill("film", 0, ranged([]));
  await drain(reader, "film", 0, 16);
  now = 1_001;
  assert.equal(reader.find("film", 0), undefined);
  assert.equal(reader.size, 0);
});

test("a refused or foreign answer is never kept", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  await assert.rejects(reader.fill("film", 99, async () => new Response(null, { status: 416, headers: { "content-range": "bytes */64" } })), RangeNotSatisfiable);
  await assert.rejects(reader.fill("film", 0, async () => new Response(file, { status: 200 })), UnexpectedAnswer);
  await assert.rejects(reader.fill("film", 4, async () => new Response(file, { status: 206, headers: { "content-range": "bytes 0-63/64" } })), UnexpectedAnswer);
  assert.equal(reader.find("film", 4), undefined);
});

test("a read that breaks off fails its readers and leaves nothing behind", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(file.subarray(0, 4))); controller.error(new Error("reset")); },
  });
  const block = await reader.fill("film", 0, async () => new Response(body, { status: 206, headers: { "content-range": "bytes 0-15/64" } }));
  await assert.rejects(async () => { for await (const _piece of reader.read(block, 0, 16)) { /* drained */ } });
  assert.equal(reader.find("film", 0), undefined);
  assert.equal(reader.size, 0);
});

test("two readers arriving at one offset share a single read", async () => {
  const opens: string[] = [];
  const reader = new RemoteReadAhead(16, 1024);
  const open = ranged(opens);
  const [one, two] = await Promise.all([reader.take("film", 4, open), reader.take("film", 10, open)]);
  assert.equal(one, two);
  assert.deepEqual(opens, ["bytes=4-19"]);
});

test("a host that answers a bounded read with the rest of the file fills only the block", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  const block = await reader.fill("film", 0, async () => new Response(file, { status: 206, headers: { "content-range": `bytes 0-${SIZE - 1}/${SIZE}` } }));
  assert.equal(block.end, 16);
  assert.deepEqual(await drain(reader, "film", 0, 64), file.subarray(0, 16));
  assert.equal(reader.size, 16);
});

test("a block asked past the end of the file, and answered as if it went on, is kept to the end", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  // As the source of an iPhone log did: the end it names runs past the file, the body does not.
  const answer = async () => new Response(file.subarray(56), { status: 206, headers: { "content-range": `bytes 56-71/${SIZE}` } });
  const block = await reader.fill("film", 56, answer);
  assert.equal(block.end, SIZE);
  assert.deepEqual(await drain(reader, "film", 56, 72), file.subarray(56));
  assert.equal(await reader.settled(block), true);
  assert.ok(reader.find("film", 60), "the block is still there for the next read");
});

test("a block of a film whose size is known is asked for no further than its end", async () => {
  const opens: string[] = [];
  const reader = new RemoteReadAhead(16, 1024);
  await reader.fill("film", 0, ranged(opens));
  await reader.take("film", 60, ranged(opens), 50, 32);
  assert.deepEqual(opens, ["bytes=0-15", `bytes=50-${SIZE - 1}`]);
});

test("a host that echoes a request past the end as its end and total is held to the size the film's blocks know", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  await reader.fill("film", 0, ranged([]));
  const opens: string[] = [];
  // A host that names the range it was asked for as both its end and the total.
  const echo: OpenRange = async (range) => {
    opens.push(range);
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    return new Response(file.subarray(Number(from), Number(to) + 1), { status: 206, headers: { "content-range": `bytes ${from}-${to}/${Number(to) + 1}` } });
  };
  const block = await reader.fill("film", 56, echo);
  assert.deepEqual(opens, [`bytes=56-${SIZE - 1}`], "asked no further than the known end");
  assert.equal(block.end, SIZE);
  assert.equal(block.size, SIZE);
  assert.equal(await reader.settled(block), true);
});

test("a read past the known end that the host echoes is out of range at the known size", async () => {
  // From the fresh Claude review: only a request past the known end is not cut to it, so only
  // there does the echo rule decide.
  const reader = new RemoteReadAhead(16, 1024);
  await reader.fill("film", 0, ranged([]));
  const echo: OpenRange = async (range) => {
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    return new Response(Buffer.alloc(Number(to) + 1 - Number(from)), { status: 206, headers: { "content-range": `bytes ${from}-${to}/${Number(to) + 1}` } });
  };
  await assert.rejects(reader.take("film", 70, echo), (error: unknown) => error instanceof RangeNotSatisfiable && error.contentRange === `bytes */${SIZE}`);
});

test("a read past the known end that the host answers with the whole file is out of range, and the film keeps its blocks", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  await reader.fill("film", 0, ranged([]));
  const whole: OpenRange = async () => new Response(file, { status: 200, headers: { "content-length": String(SIZE) } });
  await assert.rejects(reader.take("film", 70, whole), (error: unknown) => error instanceof RangeNotSatisfiable && error.contentRange === `bytes */${SIZE}`);
  assert.equal(reader.holds("film", 0, 15), true);
});

test("a read past the known end that the host answers with a longer whole file is not taken for out of range", async () => {
  // From the Grok review: a file that grew and a host that ignores ranges is not the end of the file.
  const reader = new RemoteReadAhead(16, 1024);
  await reader.fill("film", 0, ranged([]));
  const grown: OpenRange = async () => new Response(Buffer.alloc(200), { status: 200, headers: { "content-length": "200" } });
  await assert.rejects(reader.take("film", 70, grown), (error: unknown) => error instanceof UnexpectedAnswer);
  // An error naming a part that ends before the offset (from the DeepSeek review) is still an error.
  const broken: OpenRange = async () => new Response("busy", { status: 503, headers: { "content-range": `bytes 0-${SIZE - 1}/${SIZE}` } });
  await assert.rejects(reader.take("film", 70, broken), (error: unknown) => error instanceof UnexpectedAnswer);
  // A part from another offset, or one with no body, is out of range only by its own total.
  const elsewhere = (total: number): OpenRange => async () => new Response(Buffer.alloc(16), { status: 206, headers: { "content-range": `bytes 0-15/${total}` } });
  await assert.rejects(reader.take("film", 70, elsewhere(SIZE)), (error: unknown) => error instanceof RangeNotSatisfiable && error.contentRange === `bytes */${SIZE}`);
  await assert.rejects(reader.take("film", 70, elsewhere(200)), (error: unknown) => error instanceof UnexpectedAnswer);
});

test("a yield to a direct read keeps a block whose own request still waits for the answer", async () => {
  // From the DeepSeek review: the request that asked for a block is not in its wake list while it
  // waits for the host's answer, and must still keep the block.
  const reader = new RemoteReadAhead(16, 1024);
  let answer!: () => void;
  const slow: OpenRange = (range) => new Promise((resolve) => { answer = () => resolve(ranged([])(range, new AbortController().signal) as never); });
  const asking = reader.fill("film", 0, slow);
  reader.yieldTo("film");
  assert.equal(reader.holds("film", 0, 15), true, "the request that asked for it still waits for the answer");
  answer();
  const block = await asking;
  assert.equal(await reader.settled(block), true);
});

for (const who of ["a reader waiting for its next bytes", "only someone waiting to learn how it ends"] as const) {
  test(`a yield to a direct read ${who === "only someone waiting to learn how it ends" ? "stops" : "keeps"} a block still coming in that ${who} wants`, async () => {
    // From the third GPT Astra 6.3 review: the WebKit lead waits to learn how its block ends, and
    // that wait alone held the only connection of a host that allows one against the TV's read.
    const reader = new RemoteReadAhead(16, 1024);
    let push!: ReadableStreamDefaultController<Uint8Array>;
    const trickle: OpenRange = async (range) => {
      const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
      const body = new ReadableStream<Uint8Array>({ start(controller) { push = controller; } });
      return new Response(body, { status: 206, headers: { "content-range": `bytes ${from}-${to}/${SIZE}` } });
    };
    const block = await reader.fill("film", 0, trickle);
    push.enqueue(new Uint8Array(4));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const ending = reader.settled(block);
    const reading = who === "a reader waiting for its next bytes" ? (async () => {
      let got = 0;
      for await (const piece of reader.read(block, 0, 16)) got += piece.length;
      return got;
    })() : undefined;
    await new Promise((resolve) => setTimeout(resolve, 5));
    reader.yieldTo("film");
    if (reading) {
      assert.equal(block.held, true, "a reader keeps it");
      push.enqueue(new Uint8Array(12));
      push.close();
      assert.equal(await reading, 16);
      assert.equal(await ending, true);
    } else {
      assert.equal(block.held, false, "waiting to learn how it ends does not keep it");
      assert.equal(await ending, false);
    }
  });
}

test("a request that left while it waited for a block's answer starts no read of its own", async () => {
  // From the DeepSeek review: a host that answered less than asked made take() start a block at
  // the offset for a request whose client had already gone.
  const reader = new RemoteReadAhead(16, 1024);
  let opens = 0;
  let answer!: () => void;
  const capped: OpenRange = (range) => {
    opens += 1;
    const [, from] = /^bytes=(\d+)-/.exec(range)!;
    // Answers 8 bytes where 16 were asked for.
    const body = new Uint8Array(8);
    return new Promise((resolve) => { answer = () => resolve(new Response(body, { status: 206, headers: { "content-range": `bytes ${from}-${Number(from) + 7}/${SIZE}` } })); });
  };
  const asking = reader.fill("film", 0, capped);
  const left = new AbortController();
  const joined = reader.take("film", 12, capped, 12, 16, undefined, left.signal);
  left.abort();
  answer();
  await asking;
  await joined;
  assert.equal(opens, 1, "no read was started at 12 for a request that had left");
});

test("a yield to a direct read drops a block still coming in that nobody wants", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  let push!: ReadableStreamDefaultController<Uint8Array>;
  const trickle: OpenRange = async (range) => {
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const body = new ReadableStream<Uint8Array>({ start(controller) { push = controller; } });
    return new Response(body, { status: 206, headers: { "content-range": `bytes ${from}-${to}/${SIZE}` } });
  };
  const block = await reader.fill("film", 0, trickle);
  push.enqueue(new Uint8Array(4));
  reader.yieldTo("film");
  assert.equal(block.held, false);
  assert.equal(reader.holds("film", 0, 15), false);
});

test("a host that tells a larger total than the blocks knew is taken at its word", async () => {
  // From the DeepSeek review: a file that grew behind the same address must not be cut to the old size.
  const reader = new RemoteReadAhead(16, 1024);
  await reader.fill("film", 0, ranged([]));
  const grown = Buffer.alloc(200, 9);
  const block = await reader.fill("film", 100, async (range) => {
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    return new Response(grown.subarray(Number(from), Number(to) + 1), { status: 206, headers: { "content-range": `bytes ${from}-${to}/200` } });
  });
  assert.equal(block.size, 200);
  assert.equal(block.end, 116);
  assert.equal(await reader.settled(block), true);
});

test("the size of an address whose blocks have expired is not held against a new file behind it", async () => {
  let now = 0;
  const reader = new RemoteReadAhead(16, 1024, 1_000, 30_000, () => now);
  await reader.fill("film", 0, ranged([]));
  now = 5_000;
  const bigger = Buffer.alloc(200, 7);
  const opens: string[] = [];
  const block = await reader.take("film", 150, async (range) => {
    opens.push(range);
    const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(range)!;
    const end = Math.min(Number(to), 199);
    return new Response(bigger.subarray(Number(from), end + 1), { status: 206, headers: { "content-range": `bytes ${from}-${end}/200` } });
  });
  assert.equal(block.size, 200);
  assert.deepEqual(opens, ["bytes=150-165"]);
});

test("a host that echoes every range asked for as the total is never held to one of those totals", async () => {
  // From the Grok review: `bytes 0-15/16` for a longer file says nothing about its size, and a
  // later read further in must still be asked, not refused as out of range.
  const opens: string[] = [];
  const echo: OpenRange = async (range) => {
    opens.push(range);
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    return new Response(file.subarray(Number(from), Number(to) + 1), { status: 206, headers: { "content-range": `bytes ${from}-${to}/${Number(to) + 1}` } });
  };
  const reader = new RemoteReadAhead(16, 1024);
  await reader.fill("film", 0, echo);
  const later = await reader.take("film", 40, echo);
  assert.deepEqual(await drain(reader, "film", 40, 48), file.subarray(40, 48));
  assert.equal(later.start, 40);
  assert.deepEqual(opens, ["bytes=0-15", "bytes=40-55"]);
});

test("a block asked again after a capped answer stopped short of the offset is asked no further than the known end", async () => {
  const opens: string[] = [];
  const reader = new RemoteReadAhead(16, 1024);
  await reader.fill("film", 0, ranged(opens));
  // The host caps the next answer at 4 bytes: the block for the offset is asked for again from it.
  let capped = true;
  const capping: OpenRange = async (range) => {
    opens.push(range);
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const end = capped ? Number(from) + 3 : Math.min(Number(to), SIZE - 1);
    capped = false;
    return new Response(file.subarray(Number(from), end + 1), { status: 206, headers: { "content-range": `bytes ${from}-${end}/${SIZE}` } });
  };
  await reader.take("film", 58, capping, 50, 16);
  assert.deepEqual(opens, ["bytes=0-15", "bytes=50-63", `bytes=58-${SIZE - 1}`]);
});

test("a block whose body stops short of the end of the file is still dropped", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  const answer = async () => new Response(file.subarray(56, 60), { status: 206, headers: { "content-range": `bytes 56-63/${SIZE}` } });
  const block = await reader.fill("film", 56, answer);
  assert.equal(await reader.settled(block), false);
  assert.equal(reader.find("film", 57), undefined);
});

test("a forgotten block stops its read and leaves nothing counted", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  let push!: (bytes: Uint8Array) => void;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({ start(controller) { push = (bytes) => { try { controller.enqueue(bytes); } catch { /* cancelled */ } }; }, cancel() { cancelled = true; } });
  await reader.fill("film:", 0, async () => new Response(body, { status: 206, headers: { "content-range": "bytes 0-15/64" } }));
  push(new Uint8Array(file.subarray(0, 4)));
  await new Promise((resolve) => setTimeout(resolve, 5));
  reader.forget("film");
  push(new Uint8Array(file.subarray(4, 8)));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(reader.size, 0);
  assert.equal(cancelled, true);
});

test("blocks nobody reads again leave once they expire", async () => {
  let now = 0;
  const reader = new RemoteReadAhead(16, 1024, 1_000, 30_000, () => now);
  await reader.fill("film", 0, ranged([]));
  await drain(reader, "film", 0, 16);
  now = 1_001;
  await reader.fill("other", 0, ranged([]));
  await drain(reader, "other", 0, 16);
  assert.equal(reader.size, 16, "the expired block of the film no longer counts");
});

test("reads still under way are bounded by the budget too", async () => {
  const reader = new RemoteReadAhead(16, 32);
  const hanging = async (range: string) => new Response(new ReadableStream<Uint8Array>({ start() {} }), { status: 206, headers: { "content-range": `bytes ${/=(\d+)/.exec(range)![1]}-${Number(/=(\d+)/.exec(range)![1]) + 15}/64` } });
  await reader.fill("film", 0, hanging);
  await reader.fill("film", 16, hanging);
  await assert.rejects(reader.fill("film", 32, hanging), ReadAheadFull);
  reader.forget("film");
});

test("a reader waiting on a block that is dropped is told, even when its host ignores the cancel", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(file.subarray(0, 4))); },
    cancel() { return new Promise<void>(() => undefined); },
  });
  const block = await reader.fill("film", 0, async () => new Response(body, { status: 206, headers: { "content-range": "bytes 0-15/64" } }));
  const reading = (async () => { for await (const _piece of reader.read(block, 0, 16)) { /* waiting for the rest */ } })();
  await new Promise((resolve) => setTimeout(resolve, 5));
  reader.forget("film");
  const outcome = await Promise.race([reading.then(() => "ended", () => "failed"), new Promise((resolve) => setTimeout(() => resolve("hung"), 200))]);
  assert.equal(outcome, "failed");
});

test("a playback that stops drops the blocks still being read that only it wanted", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  const stopped: string[] = [];
  const slow: OpenRange = async (range, signal) => {
    signal.addEventListener("abort", () => stopped.push(range), { once: true });
    const [start, end] = /^bytes=(\d+)-(\d+)$/.exec(range)!.slice(1).map(Number) as [number, number];
    // Sends the first two bytes and then nothing.
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(file.subarray(start, start + 2))); } });
    return new Response(body, { status: 206, headers: { "content-range": `bytes ${start}-${Math.min(end, SIZE - 1)}/${SIZE}`, etag: "\"film\"" } });
  };
  await reader.take("film", 0, slow, 0, 16, "ada");
  await reader.take("film", 4, slow, 4, 16, "bob");
  await reader.take("film", 32, slow, 32, 16, "ada");
  reader.release("ada");
  assert.deepEqual(stopped, ["bytes=32-47"], "the block Bob also reads goes on");
  reader.release("bob");
  assert.deepEqual(stopped, ["bytes=32-47", "bytes=0-15"]);
});

/** A host serving `body` under `etag`, every answer held back until `gate` (when given) settles. */
const version = (body: Buffer, etag: string | undefined, gate?: Promise<void>): OpenRange => async (range) => {
  await gate;
  const [, from, to] = /^bytes=(\d+)-(\d*)$/.exec(range)!;
  const start = Number(from);
  const end = Math.min(to ? Number(to) : body.length - 1, body.length - 1);
  const headers: Record<string, string> = { "content-range": `bytes ${start}-${end}/${body.length}` };
  if (etag) headers.etag = etag;
  return new Response(new Uint8Array(body.subarray(start, end + 1)), { status: 206, headers });
};

test("a fresh answer of another version drops the blocks of the old one", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  await reader.fill("film", 0, version(file, "\"a\""));
  assert.ok(reader.find("film", 4));
  assert.equal(reader.observe("film", { size: SIZE, etag: "\"a\"" }), true, "the same version");
  assert.ok(reader.find("film", 4));
  assert.equal(reader.observe("film", { size: SIZE, etag: "\"b\"" }), false, "another version");
  assert.equal(reader.find("film", 4), undefined);
});

test("a block whose answer comes after a fresher answer showed another version is not used", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  let release = () => {};
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const late = reader.fill("film", 16, version(file, "\"a\"", gate));
  // Meanwhile the source answered someone else with version B.
  reader.observe("film", { size: SIZE, etag: "\"b\"" });
  release();
  await assert.rejects(late, Superseded);
  assert.equal(reader.find("film", 20), undefined);
});

test("blocks of a source that sends no validator serve only the user that read them", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  await reader.take("film", 0, version(file, undefined), 0, 16, "ada");
  assert.ok(reader.find("film", 4, "ada"));
  assert.equal(reader.find("film", 4, "bob"), undefined);
  await reader.take("film", 32, version(file, "\"a\""), 32, 16, "ada");
  assert.ok(reader.find("film", 36, "bob"), "a validated block serves anyone");
});

test("blocks expire counted from their answer, however often they are read", async () => {
  let now = 0;
  const reader = new RemoteReadAhead(16, 1024, 1_000, 30_000, () => now);
  await reader.fill("film", 0, version(file, "\"a\""));
  for (let step = 0; step < 4; step += 1) { now += 400; reader.find("film", 4); }
  assert.equal(reader.find("film", 4), undefined);
});

test("an echoed total is held to the size the film's blocks told, smaller or larger", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  await reader.fill("film", 0, version(file, "\"a\""));
  const echo: OpenRange = async (range) => {
    const [start, end] = /^bytes=(\d+)-(\d+)$/.exec(range)!.slice(1).map(Number) as [number, number];
    return new Response(file.subarray(start, end + 1), { status: 206, headers: { "content-range": `bytes ${start}-${end}/${end + 1}`, etag: "\"a\"" } });
  };
  const block = await reader.fill("film", 16, echo);
  assert.equal(block.size, SIZE);
  assert.equal(block.sizeTold, true);
});

test("a requester that leaves before the answer stops claiming its block, so a direct read can have the connection", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  let aborted = false;
  const silent: OpenRange = (_range, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
  });
  const left = new AbortController();
  const taken = reader.take("film", 0, silent, 0, 16, "probe", left.signal);
  left.abort();
  const block = await taken;
  assert.equal(block.size, 0, "handed the block as it stands");
  reader.yieldTo("film");
  assert.equal(aborted, true, "nobody claims it any more, so it was stopped");
});

test("a requester that joined a block and leaves before its answer stops claiming it at once", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  let aborted = false;
  const silent: OpenRange = (_range, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
  });
  const first = new AbortController();
  const second = new AbortController();
  const one = reader.take("film", 0, silent, 0, 16, "probe", first.signal);
  // The same playback's second request: a block nothing vouches for yet serves only its own.
  const two = reader.take("film", 4, silent, 0, 16, "probe", second.signal);
  second.abort();
  await two;
  reader.yieldTo("film");
  assert.equal(aborted, false, "the first requester still waits for it");
  first.abort();
  await one;
  reader.yieldTo("film");
  assert.equal(aborted, true);
});

test("a read nobody has asked for yet that stalls fails after its idle time", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  const stalls: OpenRange = async (range) => {
    const [start, end] = /^bytes=(\d+)-(\d+)$/.exec(range)!.slice(1).map(Number) as [number, number];
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(file.subarray(start, start + 1))); } });
    return new Response(body, { status: 206, headers: { "content-range": `bytes ${start}-${end}/${SIZE}` } });
  };
  const block = await reader.fill("film", 0, stalls, 16, undefined, { idleMs: 50 });
  const asked = Date.now();
  assert.equal(await reader.settled(block), false);
  assert.ok(Date.now() - asked < 1_000);
});

test("a block without a validator read while the source served a version vouches for nothing to another playback", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  await reader.take("film", 0, version(file, "\"a\""), 0, 16, "ada");
  await reader.take("film", 32, version(file, undefined), 32, 16, "ada");
  assert.ok(reader.find("film", 36, "ada"), "it serves the playback that read it");
  assert.equal(reader.find("film", 36, "bob"), undefined, "the version it was read under does not vouch for its bytes");
  // It still leaves with that version.
  reader.observe("film", { size: SIZE, etag: "\"b\"" });
  assert.equal(reader.find("film", 36, "ada"), undefined);
});

test("a requester that has already left starts no read of the source", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  const opens: string[] = [];
  const gone = new AbortController();
  gone.abort();
  await assert.rejects(reader.take("film", 0, ranged(opens), 0, 16, "ada", gone.signal));
  assert.deepEqual(opens, []);
  assert.equal(reader.find("film", 4, "ada"), undefined);
});

test("the size an answer outside the blocks told counts as the film's size", () => {
  const reader = new RemoteReadAhead(16, 1024);
  reader.observe("film", { size: SIZE, etag: "\"a\"" });
  assert.equal(reader.sizeOf("film"), SIZE);
});

test("a block whose size could not be told is let go of when its requester turns to the source another way", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  let stopped = false;
  const echoStalls: OpenRange = async (range, signal) => {
    signal.addEventListener("abort", () => { stopped = true; }, { once: true });
    const [start, end] = /^bytes=(\d+)-(\d+)$/.exec(range)!.slice(1).map(Number) as [number, number];
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(file.subarray(start, start + 1))); } });
    return new Response(body, { status: 206, headers: { "content-range": `bytes ${start}-${end}/${end + 1}` } });
  };
  const block = await reader.take("film", 0, echoStalls, 0, 16, "ada");
  assert.equal(block.sizeTold, false);
  reader.abandon("film", block);
  assert.equal(stopped, true, "its read of the source stopped");
  assert.equal(reader.find("film", 0, "ada"), undefined);
});

test("a requester that reads on after its block's answer leaves nothing listening on its signal", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  const left = new AbortController();
  await reader.take("film", 0, version(file, "\"a\""), 0, 16, "ada", left.signal);
  await reader.take("film", 16, version(file, "\"a\""), 16, 16, "ada", left.signal);
  assert.equal(getEventListeners(left.signal, "abort").length, 0);
});

test("blocks one playback may not be served from do not count as covering its bytes", async () => {
  const reader = new RemoteReadAhead(16, 1024);
  await reader.take("film", 0, version(file, undefined), 0, 16, "ada");
  assert.equal(reader.overlaps("film", 4, 8, "ada"), true);
  assert.equal(reader.overlaps("film", 4, 8, "bob"), false);
  assert.equal(reader.overlaps("film", 4, 8), true, "asked for nobody in particular");
});

for (const recorded of [{}, { size: 100 }]) {
  test(`an answer asked before the first validator was recorded, ${Object.keys(recorded).length ? "with only the size known" : "with nothing known"}, is late when it names another version`, () => {
    const reader = new RemoteReadAhead();
    reader.observe("film", recorded);
    const asked = reader.mark();
    reader.observe("film", { size: 100, etag: "\"b\"" });
    assert.equal(reader.superseded("film", asked, { size: 100, etag: "\"a\"" }), true);
    assert.equal(reader.superseded("film", asked, { size: 100, etag: "\"b\"" }), false, "the version recorded is not late");
    assert.equal(reader.superseded("film", reader.mark(), { size: 100, etag: "\"a\"" }), false, "asked after it: a version change, not a late answer");
  });
}

for (const kind of ["a read nobody asked for yet", "a read its own request waits on"] as const) {
  test(`a yield to a direct read ${kind === "a read nobody asked for yet" ? "stops" : "keeps"} ${kind} while the host has not answered`, async () => {
    // From the final GPT Astra 6.3 review: the WebKit lead still waiting for its headers held the
    // only connection of a host that allows one against the TV's read.
    const reader = new RemoteReadAhead(16, 1024);
    let stopped = false;
    const silent: OpenRange = (_range, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => { stopped = true; reject(new Error("stopped")); }, { once: true });
    });
    const filling = reader.fill("film", 0, silent, 16, undefined, kind === "a read nobody asked for yet" ? { speculative: true } : {});
    filling.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 5));
    reader.yieldTo("film");
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(stopped, kind === "a read nobody asked for yet");
    if (stopped) await assert.rejects(filling);
    else reader.forget("film");
  });
}

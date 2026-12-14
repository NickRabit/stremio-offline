import { test } from "node:test";
import assert from "node:assert/strict";
import { mp4Layout, mp4Patch, mp4Scan, patchChunk, SPLIT_MEDIA_BOXES } from "./mp4-layout.js";

/** A file made of top-level boxes of the given sizes; payloads are zeros. */
function file(boxes: [type: string, size: number, large?: boolean][]) {
  const total = boxes.reduce((sum, [, size]) => sum + size, 0);
  const bytes = new Uint8Array(total);
  const view = new DataView(bytes.buffer);
  let at = 0;
  for (const [type, size, large] of boxes) {
    if (large) { view.setUint32(at, 1); view.setBigUint64(at + 8, BigInt(size)); }
    else view.setUint32(at, size);
    for (let i = 0; i < 4; i += 1) bytes[at + 4 + i] = type.charCodeAt(i);
    at += size;
  }
  const reads: number[] = [];
  const read = async (start: number, length: number) => {
    reads.push(start);
    return start < total ? bytes.slice(start, Math.min(total, start + length)) : null;
  };
  return { read, reads, total };
}

test("an index followed by many separate media boxes is split, from headers alone", async () => {
  const source = file([["ftyp", 32], ["moov", 4000], ...Array.from({ length: 600 }, (): [string, number] => ["mdat", 5000])]);
  assert.equal(await mp4Layout(source.read, source.total), "split");
  assert.equal(source.reads.length, SPLIT_MEDIA_BOXES + 2);
});

test("an ordinary fast-start file with one media box is not", async () => {
  const source = file([["ftyp", 32], ["moov", 4000], ["free", 8], ["mdat", 900_000]]);
  assert.equal(await mp4Layout(source.read, source.total), "ordinary");
});

test("an index at the end is not", async () => {
  const source = file([["ftyp", 32], ["mdat", 900_000], ["moov", 4000]]);
  assert.equal(await mp4Layout(source.read, source.total), "ordinary");
});

test("a fragmented file is not", async () => {
  const source = file([["ftyp", 32], ["moov", 800], ["moof", 200], ["mdat", 5000], ["moof", 200], ["mdat", 5000]]);
  assert.equal(await mp4Layout(source.read, source.total), "ordinary");
});

test("a couple of media boxes is not enough to call a file split", async () => {
  const source = file([["ftyp", 32], ["moov", 4000], ["mdat", 5000], ["mdat", 5000]]);
  assert.equal(await mp4Layout(source.read, source.total), "unknown");
});

test("large box sizes are followed", async () => {
  const source = file([["ftyp", 32], ["moov", 4000], ...Array.from({ length: 5 }, (): [string, number, boolean] => ["mdat", 5000, true])]);
  assert.equal(await mp4Layout(source.read, source.total), "split");
});

test("a source that does not answer a range, or nonsense, says nothing", async () => {
  assert.equal(await mp4Layout(async () => null, 1000), "unknown");
  assert.equal(await mp4Layout(async () => new Uint8Array(16).fill(0xff), 1000), "unknown");
  assert.equal(await mp4Layout(async () => new Uint8Array([0, 0, 0, 4, 0x6d, 0x6f, 0x6f, 0x76]), 1000), "unknown");
});

test("padding between media boxes does not use up the look", async () => {
  const source = file([["ftyp", 32], ["moov", 4000], ["mdat", 5000], ["free", 16], ["mdat", 5000], ["free", 16], ["mdat", 5000], ["free", 16], ["mdat", 5000]]);
  assert.equal(await mp4Layout(source.read, source.total), "split");
});

test("empty media boxes are not counted as media", async () => {
  const source = file([["ftyp", 32], ["moov", 4000], ["mdat", 8], ["mdat", 8], ["mdat", 8], ["mdat", 8], ["mdat", 900_000]]);
  assert.equal(await mp4Layout(source.read, source.total), "ordinary");
});

test("endless padding is given up on", async () => {
  const source = file([["ftyp", 32], ["moov", 4000], ...Array.from({ length: 40 }, (): [string, number] => ["free", 16])]);
  assert.equal(await mp4Layout(source.read, source.total), "ordinary");
  assert.equal(source.reads.length <= SPLIT_MEDIA_BOXES + 3 + 7, true);
});

test("a split file gets a patch that makes its first media box reach the end", async () => {
  const source = file([["ftyp", 32], ["moov", 4000], ...Array.from({ length: 6 }, (): [string, number] => ["mdat", 5000])]);
  const scan = await mp4Scan(source.read, source.total);
  const patch = mp4Patch(scan, source.total)!;
  assert.equal(patch.offset, 4032);
  assert.equal(patch.bytes.readUInt32BE(0), source.total - 4032);
  assert.equal(patch.original.readUInt32BE(0), 5000);
  assert.equal(mp4Patch({ layout: "ordinary" }, source.total), undefined);
  assert.equal(mp4Patch(scan, undefined), undefined);
});

test("a large media box header is patched in its 64-bit size", async () => {
  const source = file([["ftyp", 32], ["moov", 4000], ...Array.from({ length: 5 }, (): [string, number, boolean] => ["mdat", 5000, true])]);
  const patch = mp4Patch(await mp4Scan(source.read, source.total), source.total)!;
  assert.equal(patch.offset, 4040);
  assert.equal(Number(patch.bytes.readBigUInt64BE(0)), source.total - 4032);
});

test("a served chunk is patched where it overlaps, copied, and only over the original bytes", () => {
  const patch = { offset: 10, original: Buffer.from([0, 0, 0x13, 0x88]), bytes: Buffer.from([0, 0x10, 0, 0]), fileSize: 100 };
  const chunk = Buffer.alloc(20); chunk.writeUInt32BE(5000, 10);
  const whole = patchChunk(chunk, 0, patch);
  assert.equal(whole.readUInt32BE(10), 0x100000);
  assert.equal(chunk.readUInt32BE(10), 5000, "the shared chunk itself is left alone");
  // Split across two chunks.
  const first = patchChunk(chunk.subarray(0, 12), 0, patch);
  const second = patchChunk(chunk.subarray(12), 12, patch);
  assert.equal(Buffer.concat([first, second]).readUInt32BE(10), 0x100000);
  // Not overlapping, or other bytes than expected: untouched.
  const before = chunk.subarray(0, 8);
  assert.equal(patchChunk(before, 0, patch), before);
  const changed = Buffer.alloc(20); changed.writeUInt32BE(7000, 10);
  assert.equal(patchChunk(changed, 0, patch).readUInt32BE(10), 7000);
});

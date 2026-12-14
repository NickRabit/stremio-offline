import { test } from "node:test";
import assert from "node:assert/strict";
import { mp4Layout, SPLIT_MEDIA_BOXES } from "./mp4-layout.js";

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

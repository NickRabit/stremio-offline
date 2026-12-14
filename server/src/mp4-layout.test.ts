import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mp4Layout, mp4Patch, mp4Scan, mp4SourceKey, patchChunk, patchResponse, SPLIT_MEDIA_BOXES } from "./mp4-layout.js";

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
  assert.equal(patch.offset, 4032);
  assert.equal(Number(patch.bytes.readBigUInt64BE(8)), source.total - 4032);
  assert.equal(patch.bytes.readUInt32BE(0), 1);
});

const header = (size: number) => Buffer.concat([Buffer.from([size >>> 24, (size >>> 16) & 255, (size >>> 8) & 255, size & 255]), Buffer.from("mdat")]);
const testPatch = () => ({ offset: 10, original: header(5000), bytes: header(0x100000), fileSize: 100 });

test("a served chunk is patched only when it holds the whole original header, and copied", () => {
  const patch = testPatch();
  const chunk = Buffer.alloc(30); header(5000).copy(chunk, 10);
  const whole = patchChunk(chunk, 0, patch);
  assert.equal(whole.readUInt32BE(10), 0x100000);
  assert.equal(whole.toString("latin1", 14, 18), "mdat");
  assert.equal(chunk.readUInt32BE(10), 5000, "the shared chunk itself is left alone");
  // A part of the header cannot be checked, so it is not changed.
  assert.equal(patchChunk(chunk.subarray(0, 12), 0, patch).readUInt16BE(10), 0);
  assert.equal(patchChunk(chunk.subarray(12), 12, patch).readUInt16BE(0), 5000);
  // Other bytes than the patch was made for: untouched.
  const changed = Buffer.alloc(30); header(5001).copy(changed, 10);
  assert.equal(patchChunk(changed, 0, patch).readUInt32BE(10), 5001);
});

test("a response written in pieces that cut the header is still patched whole, and only whole", async (t) => {
  const file = Buffer.alloc(100); header(5000).copy(file, 10);
  const server = createServer((req, res) => {
    patchResponse(res, testPatch());
    if (req.url === "/changed") { const other = Buffer.from(file); other.writeUInt32BE(5001, 10); res.writeHead(200, { "content-length": "100" }); res.write(other.subarray(0, 12)); res.end(other.subarray(12)); return; }
    res.writeHead(206, { "content-range": "bytes 0-99/100", "content-length": "100" });
    for (const [from, to] of [[0, 11], [11, 13], [13, 16], [16, 100]]) res.write(file.subarray(from, to));
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const got = Buffer.from(await (await fetch(`${base}/`)).arrayBuffer());
  assert.equal(got.length, 100);
  assert.equal(got.readUInt32BE(10), 0x100000);
  assert.equal(got.toString("latin1", 14, 18), "mdat");
  const changed = Buffer.from(await (await fetch(`${base}/changed`)).arrayBuffer());
  assert.equal(changed.readUInt32BE(10), 5001);
});

test("a source is known by the same key however its headers are spelled", () => {
  assert.equal(mp4SourceKey({ url: "https://x/a.mp4" }), mp4SourceKey({ url: "https://x/a.mp4", behaviorHints: { proxyHeaders: { request: {} } } }));
  assert.equal(mp4SourceKey({ url: "https://x/a.mp4", behaviorHints: { proxyHeaders: { request: { Referer: "https://y/", Host: "x" } } } }),
    mp4SourceKey({ url: "https://x/a.mp4", behaviorHints: { proxyHeaders: { request: { referer: "https://y/" } } } }));
  assert.notEqual(mp4SourceKey({ url: "https://x/a.mp4" }), mp4SourceKey({ url: "https://x/b.mp4" }));
});

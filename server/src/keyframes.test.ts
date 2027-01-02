import assert from "node:assert/strict";
import test from "node:test";
import { keyframes } from "./keyframes.js";

const bytesOf = (value: number, length: number) => { const out = Buffer.alloc(length); out.writeUIntBE(value, 0, length); return out; };
const element = (id: number, content: Buffer) => {
  const name = bytesOf(id, Math.ceil(id.toString(16).length / 2));
  const size = Buffer.alloc(8);
  size.writeBigUInt64BE((1n << 56n) | BigInt(content.length));
  return Buffer.concat([name, size, content]);
};
const number = (id: number, value: number, length = 4) => element(id, bytesOf(value, length));

/** A Matroska film with its cues behind `media` bytes of pictures. */
function matroska(times: number[], { media = 400_000, named = true, otherTrack = [] as number[], scale = 1_000_000 } = {}) {
  const info = element(0x1549a966, number(0x2ad7b1, scale));
  const track = (id: number, type: number) => element(0xae, Buffer.concat([number(0xd7, id, 1), number(0x83, type, 1)]));
  const tracks = element(0x1654ae6b, Buffer.concat([track(1, 2), track(2, 1)]));
  const cue = (time: number, of: number) => element(0xbb, Buffer.concat([number(0xb3, time), element(0xb7, Buffer.concat([number(0xf7, of, 1), number(0xf1, 99)]))]));
  const cues = element(0x1c53bb6b, Buffer.concat([...times.map((time) => cue(time, 2)), ...otherTrack.map((time) => cue(time, 1))]));
  const pictures = element(0x1f43b675, Buffer.alloc(media));
  const head = (place: number) => element(0x114d9b74, named ? element(0x4dbb, Buffer.concat([number(0x53ab, 0x1c53bb6b), number(0x53ac, place)])) : Buffer.alloc(0));
  const place = head(0).length + info.length + tracks.length + pictures.length;
  return Buffer.concat([element(0x1a45dfa3, Buffer.alloc(20)), element(0x18538067, Buffer.concat([head(place), info, tracks, pictures, cues]))]);
}

const box = (type: string, ...content: Buffer[]) => {
  const body = Buffer.concat(content), head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
const words = (...values: number[]) => { const out = Buffer.alloc(values.length * 4); values.forEach((value, n) => out.writeInt32BE(value | 0, n * 4)); return out; };

/** An MP4 of 100 pictures a second apart, with a clock of 1000. */
function mp4(sync: number[] | undefined, { shifts = [] as number[], edits = [] as number[], last = true } = {}) {
  const trak = (kind: string, ...table: Buffer[]) => box("trak", ...(edits.length ? [box("edts", box("elst", words(0, edits.length / 3, ...edits)))] : []),
    box("mdia", box("mdhd", words(0, 0, 0, 1000, 100_000)), box("hdlr", words(0, 0), Buffer.from(kind)), box("minf", box("stbl", ...table))));
  const moov = box("moov", box("mvhd", words(0, 0, 0, 600, 60_000)), trak("soun"), trak("vide", box("stts", words(0, 2, 40, 1000, 60, 1000)),
    ...(shifts.length ? [box("ctts", words(0, shifts.length / 2, ...shifts))] : []), ...(sync ? [box("stss", words(0, sync.length, ...sync))] : [])));
  const media = box("mdat", Buffer.alloc(300_000));
  return Buffer.concat(last ? [box("ftyp", words(1)), media, moov] : [box("ftyp", words(1)), moov, media]);
}

const reading = (film: Buffer) => {
  let bytes = 0;
  const read = async (start: number, length: number) => { const part = film.subarray(start, start + length); bytes += part.length; return part; };
  return { find: () => keyframes(read, () => film.length), read: () => bytes };
};

test("the index at the end of a Matroska film gives the keyframes of its picture, without reading the film", async () => {
  const film = reading(matroska([0, 1001, 4170, 9999], { media: 4_000_000, otherTrack: [500] }));
  assert.deepEqual(await film.find(), [0, 1.001, 4.17, 9.999]);
  assert.ok(film.read() < 200_000, `${film.read()} bytes read`);
  assert.deepEqual(await reading(matroska([0, 20], { scale: 100_000_000 })).find(), [0, 2]);
  assert.deepEqual(await reading(matroska([0, 5000], { media: 10 })).find(), [0, 5]);
});

test("an MP4 gives them too, also with the order and the edits of its pictures", async () => {
  for (const last of [true, false]) assert.deepEqual(await reading(mp4([1, 11, 51], { last })).find(), [0, 10, 50]);
  assert.deepEqual(await reading(mp4([1, 11, 51], { shifts: [10, 2000, 90, 2500], edits: [60_000, 2000, 65_536] })).find(), [0, 10.5, 50.5]);
  assert.deepEqual(await reading(mp4([1, 11], { edits: [300, -1, 65_536, 60_000, 0, 65_536] })).find(), [0.5, 10.5]);
});

test("a film that does not say, or says nonsense, gives nothing", async () => {
  const unsized = (id: number) => Buffer.concat([bytesOf(id, Math.ceil(id.toString(16).length / 2)), Buffer.from([0xff])]);
  const unknown = matroska([0, 1000, 2000], { media: 2000 }), lastCue = unknown.lastIndexOf(0xbb);
  const noLength = Buffer.concat([unknown.subarray(0, lastCue), unsized(0xbb), unsized(0xb3), Buffer.alloc(20)]);
  assert.equal(await reading(noLength).find(), undefined, "lengths that are not known, one in another");
  const whole = matroska([0, 1000, 2000], { media: 2000 });
  const endless = mp4([1, 11]);
  endless.writeInt32BE(0x7fffffff, endless.length - 12);
  for (const [name, film] of [
    ["no index named", matroska([0, 1000], { named: false })], ["no keyframes listed", mp4(undefined)],
    ["cut off", whole.subarray(0, whole.length - 30)], ["cut off MP4", mp4([1, 11]).subarray(0, 300_100)],
    ["another container", Buffer.alloc(200_000, 0x47)], ["short", Buffer.alloc(10)],
    ["table longer than the file", endless],
  ] as const) assert.equal(await reading(film).find(), undefined, name);
  assert.equal(await keyframes(async () => null), undefined);
  let seed = 7;
  const random = (below: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return Math.floor(seed / 2_147_483_648 * below); };
  for (let n = 0; n < 2000; n += 1) {
    const broken = Buffer.from(n % 2 ? whole : mp4([1, 11, 51], { last: false }));
    for (let hit = 0; hit < 6; hit += 1) broken[random(900)] = random(256);
    await reading(broken).find();
  }
});

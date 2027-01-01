import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { Writable } from "node:stream";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { DeviceConversionLimiter } from "./device-copy.js";
import { DeviceConversions, type ConversionStart } from "./device-conversions.js";

const LENGTH = 6_000_000;
const TOTAL = LENGTH + 500_000;
const made = Buffer.from(Uint8Array.from({ length: LENGTH }, (_, index) => (index * 7 + (index >> 9)) & 0xff));
const program = `
const all = Buffer.from(Uint8Array.from({ length: ${LENGTH} }, (_, index) => (index * 7 + (index >> 9)) & 0xff));
process.stdout.write(all, () => process.exit(Number(process.argv[1] ?? 0)));
`;

const box = (type: string, body: Buffer) => {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
/** The beginning of an MP4 whose picture goes by this name. */
const mp4Header = (name: string) => Buffer.concat([
  box("ftyp", Buffer.from("iso5")),
  ["stbl", "minf", "mdia", "trak", "moov"].reduce((inside, type) => box(type, inside),
    box("stsd", Buffer.concat([Buffer.alloc(8), box(name, Buffer.alloc(8))]))),
]);

/** A device that takes the file and may walk away after some of it. */
class Device extends Writable {
  got: Buffer[] = [];
  length = 0;
  constructor(private readonly most = Infinity) { super({ highWaterMark: 64 * 1024 }); }
  override _write(chunk: Buffer, _: string, next: () => void): void {
    this.got.push(Buffer.from(chunk));
    this.length += chunk.length;
    if (this.length >= this.most) return void this.destroy();
    setImmediate(next);
  }
  get bytes() { return Buffer.concat(this.got); }
}

const bench = (over: Partial<ConversionStart> = {}, keepMs = 60_000, limit = 1) => {
  const slots = new DeviceConversionLimiter(limit);
  const conversions = new DeviceConversions(slots, keepMs);
  const children: ChildProcess[] = [];
  let grown = 0;
  let broke = 0;
  const start = async (exit = 0): Promise<ConversionStart> => {
    const released = await conversions.slot(new AbortController().signal);
    return {
      spawn: () => { const child = spawn(process.execPath, ["-e", program, String(exit)], { stdio: ["ignore", "pipe", "pipe"] }); children.push(child); return child; },
      total: TOTAL, clientStallMs: 60_000, expired: () => false, released, outgrown: () => { grown++; }, broken: () => { broke++; }, ...over,
    };
  };
  const send = (key: string, device: Device, at: number, begin?: ConversionStart) => new Promise<string>((resolve) => {
    device.once("close", () => resolve("left"));
    conversions.send(key, { out: device, at, done: () => resolve("done"), fail: (reason) => resolve(reason) }, begin);
  });
  return { slots, conversions, start, send, children: () => children, grown: () => grown, broke: () => broke };
};

const whole = (bytes: Buffer) => {
  assert.equal(bytes.length, TOTAL);
  assert.ok(bytes.subarray(0, LENGTH).equals(made));
  assert.equal(bytes.readUInt32BE(LENGTH), TOTAL - LENGTH);
  assert.equal(bytes.toString("latin1", LENGTH + 4, LENGTH + 8), "free");
};

test("a copy is filled up to the promised length with a box players skip", async () => {
  const at = bench();
  const device = new Device();
  assert.equal(await at.send("a", device, 0, await at.start()), "done");
  whole(device.bytes);
  assert.equal(at.slots.full, false);
  assert.equal(at.conversions.holds("a", 0), false);
});

test("the picture goes out under the name a phone plays, at the same length", async () => {
  const script = `process.stdout.write(Buffer.from("${mp4Header("hev1").toString("base64")}", "base64"))`;
  const at = bench({ spawn: () => spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] }) });
  const device = new Device();
  assert.equal(await at.send("a", device, 0, await at.start()), "done");
  assert.equal(device.length, TOTAL);
  assert.ok(device.bytes.subarray(0, mp4Header("hvc1").length).equals(mp4Header("hvc1")));
});

test("a device that lost its connection goes on with the same conversion", async () => {
  const at = bench();
  const first = new Device(2_000_000);
  assert.equal(await at.send("a", first, 0, await at.start()), "left");
  assert.equal(at.conversions.holds("a", 1_900_000), true);
  const second = new Device();
  assert.equal(await at.send("a", second, 1_900_000), "done");
  whole(Buffer.concat([first.bytes.subarray(0, 1_900_000), second.bytes]));
  assert.equal(at.children().length, 1);
});

test("a conversion started over gives the rest from the middle, the filled end included", async () => {
  for (const from of [3_333_333, LENGTH + 4, TOTAL - 1]) {
    const at = bench();
    const device = new Device();
    assert.equal(await at.send("a", device, from, await at.start()), "done");
    const again = bench();
    const full = new Device();
    await again.send("a", full, 0, await again.start());
    assert.ok(device.bytes.equals(full.bytes.subarray(from)), String(from));
  }
});

test("a conversion nobody comes back for ends and gives its place away", async () => {
  const at = bench({}, 0);
  assert.equal(await at.send("a", new Device(500_000), 0, await at.start()), "left");
  await sleep(1_300);
  assert.equal(at.conversions.holds("a", 400_000), false);
  assert.equal(at.slots.full, false);
});

test("a waiting conversion makes room for another title at once", async () => {
  const at = bench();
  assert.equal(await at.send("a", new Device(500_000), 0, await at.start()), "left");
  const other = new Device();
  assert.equal(await at.send("b", other, 0, await at.start()), "done");
  whole(other.bytes);
  assert.equal(at.conversions.holds("a", 400_000), false);
});

test("a copy longer than promised is cut off and told", async () => {
  const at = bench({ total: LENGTH - 10 });
  assert.match(await at.send("a", new Device(), 0, await at.start()), /longer/);
  assert.equal(at.grown(), 1);
  assert.equal(at.slots.full, false);
});

test("a conversion that ends badly is never filled up", async () => {
  const at = bench();
  const device = new Device();
  assert.match(await at.send("a", device, 0, await at.start(3)), /code 3/);
  assert.ok(device.length <= LENGTH);
  assert.equal(at.slots.full, false);
});

test("a taken permission stops the conversion and the device", async () => {
  let allowed = true;
  const at = bench({ expired: () => !allowed });
  class Slow extends Device { override _write(chunk: Buffer, _: string, next: () => void): void { this.got.push(chunk); setTimeout(next, 300); } }
  const ended = at.send("a", new Slow(), 0, await at.start());
  await sleep(200);
  allowed = false;
  assert.equal(await ended, "left");
  assert.equal(at.slots.full, false);
});

test("a conversion started over ends the device it replaces, and one still held is not made twice", async () => {
  const at = bench({}, 60_000, 2);
  class Stuck extends Device { override _write(chunk: Buffer): void { this.got.push(chunk); } }
  const first = new Stuck();
  const ended = at.send("a", first, 0, await at.start());
  await sleep(100);
  const second = new Device();
  assert.equal(await at.send("a", second, 0, await at.start()), "done");
  assert.equal(await Promise.race([ended, sleep(500, "hangs")]), "left");
  whole(second.bytes);
  assert.equal(at.children().length, 1);
  assert.equal(at.slots.full, false);
});

test("a device that asks again once its beginning is gone starts over, and the old one ends", async () => {
  const at = bench({}, 60_000, 2);
  class Stuck extends Device { override _write(chunk: Buffer): void { this.got.push(chunk); } }
  const ended = at.send("a", new Stuck(), LENGTH - 10, await at.start());
  const held = Reflect.get(at.conversions, "running") as Map<string, { reaches(at: number): boolean }>;
  held.get("a")!.reaches = () => false;
  const second = new Device();
  assert.equal(await at.send("a", second, 0, await at.start()), "done");
  assert.equal(await Promise.race([ended, sleep(500, "hangs")]), "left");
  whole(second.bytes);
  assert.equal(at.children().length, 2);
});

test("a device that leaves while its place lies in the filled end does not hold its turn for ever", async () => {
  const at = bench({}, 0);
  const device = new Device();
  const ended = at.send("a", device, LENGTH + 100_000, await at.start());
  device.destroy();
  assert.equal(await ended, "left");
  await sleep(2_500);
  assert.equal(at.slots.full, false);
  assert.equal(at.conversions.holds("a", LENGTH + 100_000), false);
});

test("a device that is gone before its turn came starts nothing", async () => {
  const at = bench();
  const device = new Device();
  device.destroy();
  await sleep(10);
  at.conversions.send("a", { out: device, at: 0, done: () => undefined, fail: () => undefined }, await at.start());
  assert.equal(at.children().length, 0);
  assert.equal(at.slots.full, false);
});

test("a copy FFmpeg wrote a part of without its size fails, though FFmpeg calls it done", async () => {
  const film = Buffer.concat([mp4Header("avc1"), box("moof", Buffer.alloc(80)), box("mdat", Buffer.alloc(900)), Buffer.from("\0\0\0\0moof", "latin1"), Buffer.alloc(5000)]);
  const at = bench({ spawn: () => spawn(process.execPath, ["-e", `process.stdout.write(Buffer.from("${film.toString("base64")}", "base64"))`], { stdio: ["ignore", "pipe", "pipe"] }) });
  assert.match(await at.send("a", new Device(), 0, await at.start()), /without its size/);
  assert.equal(at.broke(), 1);
  assert.equal(at.slots.full, false);
});

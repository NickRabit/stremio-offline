import assert from "node:assert/strict";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable, type Transform } from "node:stream";
import test, { type TestContext } from "node:test";
import { assLines, ASS_TRACK_MAX_BYTES, assReach, AssTooLarge } from "./ass-track.js";
import { extractInto, PlayerSidecars, SIDECAR_RETRY_MS } from "./player-sidecars.js";
import { dumpFonts, FONT_LIMIT, FONT_MAX_BYTES, FONTS_MAX_BYTES, fontAttachments, writtenFont, type FontAttachment } from "./subtitle-fonts.js";

const ID = "styled";
const HEADER = "[Script Info]\r\nScriptType: v4.00+\r\n\r\n[Events]\r\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\r\n";
const stamp = (value: number) => `${Math.floor(value / 3600)}:${String(Math.floor(value / 60) % 60).padStart(2, "0")}:${(value % 60).toFixed(2).padStart(5, "0")}`;
const line = (start: number, end: number, text: string) => `Dialogue: 0,${stamp(start)},${stamp(end)},Default,,0,0,0,,${text}\r\n`;

const waitFor = async (condition: () => boolean | Promise<boolean>, message: string) => {
  const deadline = Date.now() + 3_000;
  while (!(await condition())) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};

/** A reader a test feeds piece by piece, through the same pipe the real one is written with. */
class Reader {
  readonly runs: Array<{ args: string[]; from: number; append: boolean; file: string; signal: AbortSignal; write: (text: string) => void; end: () => void; fail: (error: Error) => void; done: boolean }> = [];
  run = async (args: string[], file: string, append: boolean, signal: AbortSignal, through?: () => Transform) => {
    const out = createWriteStream(file, { flags: append ? "a" : "w" });
    await once(out, "open");
    const pipe = through?.() ?? new PassThrough();
    pipe.pipe(out);
    const written = once(out, "close");
    let finish!: (error?: Error) => void;
    const ended = new Promise<void>((resolve, reject) => { finish = (error) => error ? reject(error) : resolve(); });
    signal.addEventListener("abort", () => finish(), { once: true });
    pipe.once("error", (error) => { out.end(); finish(error); });
    if (signal.aborted) finish();
    const run = {
      args, from: Number(args[args.indexOf("-ss") + 1]), append, file, signal, done: false,
      write: (text: string) => { pipe.write(text); }, end: () => finish(), fail: (error: Error) => finish(error),
    };
    this.runs.push(run);
    try { await ended; } finally { pipe.end(); await written; run.done = true; }
  };
}

const mount = async (t: TestContext, fonts: FontAttachment[] = []) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidecar-styled-"));
  const reader = new Reader();
  const failures: unknown[] = [];
  const sidecars = new PlayerSidecars(reader.run, (_id, error) => { failures.push(error); });
  t.after(async () => { await sidecars.stop(ID, true); await rm(directory, { recursive: true, force: true }); });
  const place = (track: number, at: number) => sidecars.ensure(ID, directory, track, at, async (start, styled) => ["-ss", start.toFixed(3), "-c:s", styled ? "copy" : "webvtt"], { fonts });
  return { directory, reader, sidecars, place, failures };
};

const eventsOf = (text: string) => text.split("\r\n").filter((entry) => entry.startsWith("Dialogue:")).map((entry) => entry.split(",,").at(-1));

test("a sign that stays for a quarter of an hour neither stops the reader nor hides the dialogue after it", async (t) => {
  const { reader, sidecars, place } = await mount(t);
  place(0, 0);
  await waitFor(() => reader.runs.length === 1, "the reader did not start");
  reader.runs[0]!.write(HEADER + line(1, 1200, "SIGN") + line(3, 5, "first"));
  await waitFor(async () => (await sidecars.readiness(ID, undefined, 0)).state === "ready", "the sign is something to show");

  const state = await sidecars.readiness(ID, undefined, 0);
  assert.deepEqual(state, { state: "ready", complete: false, coverage: 3 }, "read as far as its last start");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(reader.runs[0]!.done, false, "the reader goes on");
});

test("a reader far enough ahead by its starts lets go, and the next burst loses and doubles nothing", async (t) => {
  const { reader, sidecars, place } = await mount(t);
  place(0, 0);
  await waitFor(() => reader.runs.length === 1, "the reader did not start");
  const [first] = reader.runs;
  const at = (text: string, start = 1000) => line(start, start + 4, text);
  first!.write(HEADER + at("early", 10) + at("twice") + at("twice") + at("žluť") + at("cut in the middle").slice(0, 45));
  await waitFor(async () => { await sidecars.readiness(ID, undefined, 0); return first!.done; }, "the reader did not let go");

  await waitFor(async () => { await sidecars.readiness(ID, undefined, 0, 950); return reader.runs.length === 2; }, "the reader did not pick up");
  const second = reader.runs[1]!;
  assert.equal(second.append, true);
  assert.equal(second.from, 999, "a second before the last event it holds");
  second.write(HEADER.slice(0, 40));
  second.write(HEADER.slice(40) + at("twice") + at("twice") + at("twice"));
  const letter = Buffer.from(at("žluť") + at("cut in the middle") + at("later", 1100));
  second.write(letter.toString("utf8"));
  second.end();
  // No position: asked as from the start, the reader is far enough ahead and may be let go before its end counts.
  await waitFor(async () => (await sidecars.readiness(ID, undefined, 0, null)).state === "ready" && (await sidecars.readState(ID, undefined, 0, 0, null, true) as { complete?: boolean }).complete === true, "the track did not finish");

  const whole = await sidecars.readState(ID, undefined, 0, 0, null, true);
  assert.equal(whole.state, "ready");
  const text = (whole as { text: string }).text;
  assert.deepEqual(eventsOf(text), ["early", "twice", "twice", "žluť", "twice", "cut in the middle", "later"]);
  assert.equal(text.match(/\[Script Info\]/g)?.length, 1);
});

test("both forms come from one file, the plain one moved to the picture and the original left alone", async (t) => {
  const { reader, sidecars, place } = await mount(t);
  place(0, 100);
  await waitFor(() => reader.runs.length === 1, "the reader did not start");
  assert.deepEqual(reader.runs[0]!.args.slice(-5), ["-f", "ass", "-ignore_readorder", "1", "pipe:1"]);
  reader.runs[0]!.write(HEADER + line(101, 120, "{\\pos(1,1)}SIGN") + line(102, 121, "half").slice(0, 30));
  await waitFor(async () => (await sidecars.readState(ID, undefined, 100)).state === "ready", "nothing was served");

  const plain = await sidecars.readState(ID, undefined, 100, 0.5) as { text: string; coverage: number };
  assert.equal(plain.text, "WEBVTT\n\n00:00:01.500 --> 00:00:20.500\nSIGN\n");
  const original = await sidecars.readState(ID, undefined, 100, 0.5, null, true) as { text: string; coverage: number };
  assert.equal(original.text, HEADER + line(101, 120, "{\\pos(1,1)}SIGN"), "whole lines, with the source's times");
  assert.equal(original.coverage, 101);
  assert.equal(reader.runs.length, 1);
});

test("a plain reader has no original to give and is started as before", async (t) => {
  const { directory, reader, sidecars } = await mount(t);
  sidecars.ensure(ID, directory, 0, 0, async () => ["-ss", "0"]);
  await waitFor(() => reader.runs.length === 1, "the reader did not start");
  assert.deepEqual(reader.runs[0]!.args, ["-ss", "0", "-f", "webvtt", "pipe:1"]);
  assert.match(reader.runs[0]!.file, /\.vtt$/);
  reader.runs[0]!.write("WEBVTT\n\n00:00:01.000 --> 00:00:20.000\nx\n\n");
  await waitFor(async () => (await sidecars.readState(ID, undefined, 0)).state === "ready", "nothing was served");
  assert.deepEqual(await sidecars.readState(ID, undefined, 0, 0, 0, true), { state: "not-ready" });
});

const FONT = Buffer.from("OTTO and the rest");
const FONTS = [{ index: 1, size: FONT.length }];
const dumped = (args: string[]) => args.flatMap((arg, at) => arg.startsWith("-dump_attachment") ? [args[at + 1]!] : []);

test("a session's fonts are written once, whatever its readers do later", async (t) => {
  const { reader, sidecars, place } = await mount(t, FONTS);
  place(0, 0);
  await waitFor(() => reader.runs.length === 1, "the reader did not start");
  const [file] = dumped(reader.runs[0]!.args);
  assert.equal(reader.runs[0]!.args[0], "-dump_attachment:t:1", "ahead of the input");
  await writeFile(file!, FONT);
  assert.deepEqual(await sidecars.font(ID, 0), { file, size: FONT.length });
  assert.equal(await sidecars.font(ID, 1), undefined);

  place(1, 0);
  await waitFor(() => reader.runs.length === 2, "the other track did not start");
  assert.deepEqual(dumped(reader.runs[1]!.args), []);
  await sidecars.stop(ID);
  place(0, 0);
  await waitFor(() => reader.runs.length === 3, "the track did not start again");
  assert.deepEqual(dumped(reader.runs[2]!.args), []);
  assert.deepEqual(await sidecars.font(ID, 0), { file, size: FONT.length });
});

test("a reader stopped before it had the fonts leaves them to the next one, in a new folder", async (t) => {
  const { directory, reader, place } = await mount(t, FONTS);
  place(0, 0);
  await waitFor(() => reader.runs.length === 1, "the reader did not start");
  const [first] = dumped(reader.runs[0]!.args);
  await writeFile(first!, FONT.subarray(0, 5));
  place(1, 0);
  await waitFor(() => reader.runs.length === 2, "the other track did not start");
  const [second] = dumped(reader.runs[1]!.args);
  assert.ok(second);
  assert.notEqual(path.dirname(second), path.dirname(first!));
  assert.equal((await readdir(directory)).filter((name) => name.startsWith("fonts-")).length, 1);
});

test("a reader that failed over its fonts is followed by one without them", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { reader, sidecars, place, failures } = await mount(t, FONTS);
  place(0, 0);
  const until = async (condition: () => boolean) => { for (let n = 0; !condition() && n < 400; n += 1) await new Promise((resolve) => setTimeout(resolve, 5)); assert.ok(condition()); };
  await until(() => reader.runs.length === 1);
  assert.equal(dumped(reader.runs[0]!.args).length, 1);
  reader.runs[0]!.fail(new Error("no space left on device"));
  await until(() => failures.length === 1);
  t.mock.timers.tick(SIDECAR_RETRY_MS + 1);
  await sidecars.readiness(ID, undefined, 0);
  await until(() => reader.runs.length === 2);
  assert.deepEqual(dumped(reader.runs[1]!.args), []);
  assert.equal(await sidecars.font(ID, 0), undefined);
});

test("a track counts as read only once it is written", { skip: process.platform === "win32" ? "needs a POSIX executable" : false }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidecar-flush-"));
  const executable = path.join(directory, "ffmpeg");
  await writeFile(executable, "#!/usr/bin/env node\nprocess.stdout.write('WEBVTT\\n\\nlast words\\n\\n');\n");
  await chmod(executable, 0o755);
  const original = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = executable;
  t.after(async () => {
    if (original === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = original;
    await rm(directory, { recursive: true, force: true });
  });
  let written = "";
  const slow = new Writable({ write(chunk: Buffer, _encoding, next) { setTimeout(() => { written += chunk.toString(); next(); }, 300); } });
  process.nextTick(() => slow.emit("open"));
  await extractInto(slow, [], false, new AbortController().signal);
  assert.equal(written, "WEBVTT\n\nlast words\n\n");
});

test("a track too large to be styled goes on as plain text, also after a move", async (t) => {
  const { directory, reader, sidecars, place, failures } = await mount(t);
  place(0, 100);
  await waitFor(() => reader.runs.length === 1, "the reader did not start");
  const revision = sidecars.revision(ID);
  reader.runs[0]!.write(HEADER + line(101, 120, "early"));
  const drawing = line(102, 103, "m 0 0 l".padEnd(512 * 1024, " 1"));
  for (let size = 0; size <= ASS_TRACK_MAX_BYTES; size += drawing.length) reader.runs[0]!.write(drawing);

  await waitFor(() => reader.runs.length === 2, "the plain reader did not start");
  assert.deepEqual(reader.runs[1]!.args, ["-ss", "100.000", "-c:s", "webvtt", "-f", "webvtt", "pipe:1"]);
  assert.equal(reader.runs[1]!.append, false);
  assert.equal(sidecars.revision(ID), revision, "the player keeps its address");
  reader.runs[1]!.write("WEBVTT\n\n00:01:41.000 --> 00:02:00.000\nearly\n\n");
  await waitFor(async () => (await sidecars.readState(ID, revision, 100)).state === "ready", "nothing was served");
  assert.deepEqual(await sidecars.readState(ID, revision, 100, 0, null, true), { state: "not-ready" });
  assert.deepEqual((await readdir(directory)).filter((name) => name.endsWith(".ass")), []);
  assert.deepEqual(failures, []);

  place(0, 0);
  await waitFor(() => reader.runs.length === 3, "the reader did not move");
  assert.equal(reader.runs[2]!.args.at(-2), "webvtt", "it is not tried twice");
});

test("a line without an end is given up on", async () => {
  const through = assLines();
  const failed = once(through, "error");
  through.resume();
  for (let index = 0; index < 20; index += 1) through.write(Buffer.alloc(64 * 1024, "a"));
  assert.ok((await failed)[0] instanceof AssTooLarge);
});

test("the longest line that is kept does not depend on where the pipe splits it", async () => {
  const longest = 1024 * 1024;
  const passes = (length: number, ending: string, split: number) => new Promise<boolean>((resolve) => {
    const through = assLines();
    through.on("error", (error) => resolve(!(error instanceof AssTooLarge)));
    through.on("end", () => resolve(true));
    through.resume();
    const bytes = Buffer.concat([Buffer.alloc(length, "a"), Buffer.from(ending)]);
    through.write(bytes.subarray(0, split));
    through.end(bytes.subarray(split));
  });
  for (const ending of ["\n", ""]) {
    for (const split of [1000, longest, longest + 1]) {
      assert.equal(await passes(longest, ending, split), true, `${split} ${JSON.stringify(ending)}`);
      assert.equal(await passes(longest + 1, ending, split), false, `${split} ${JSON.stringify(ending)}`);
    }
  }
});

test("a track without a last line break is held to the limit as well", async () => {
  const through = assLines(undefined, 10);
  const failed = once(through, "error");
  through.resume();
  through.end(Buffer.from("aaaa\nbbbbbbbb"));
  assert.ok((await failed)[0] instanceof AssTooLarge);
});

test("a filter that refuses the track ends its reader", { skip: process.platform === "win32" ? "needs a POSIX executable" : false }, async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "sidecar-refused-"));
  const executable = path.join(directory, "ffmpeg");
  await writeFile(executable, "#!/usr/bin/env node\nsetInterval(() => process.stdout.write('Dialogue: x\\n'.repeat(100)), 5);\n");
  await chmod(executable, 0o755);
  const original = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = executable;
  t.after(async () => {
    if (original === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = original;
    await rm(directory, { recursive: true, force: true });
  });
  const file = path.join(directory, "track.ass");
  await assert.rejects(extractInto(createWriteStream(file), [], false, new AbortController().signal, () => assLines(undefined, 5000)), AssTooLarge);
});

test("a session closed while its reader was starting leaves nothing behind", async (t) => {
  const { sidecars, place } = await mount(t, FONTS);
  const { fontFolders } = sidecars as unknown as { fontFolders: Map<string, unknown> };
  for (let turns = 0; turns < 30; turns += 1) {
    place(0, 0);
    for (let turn = 0; turn < turns; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    await sidecars.stop(ID, true);
    assert.equal(fontFolders.size, 0);
  }
});

test("a resumed burst is cut in bytes, wherever the pipe splits it", async () => {
  const held = Buffer.from(HEADER + line(1, 2, "žluť"));
  const through = assLines(held);
  const out: Buffer[] = [];
  through.on("data", (chunk: Buffer) => out.push(chunk));
  for (const byte of Buffer.from(HEADER + line(1, 2, "žluť") + line(3, 4, "kůň"))) through.write(Buffer.from([byte]));
  through.end();
  await once(through, "end");
  assert.equal(Buffer.concat(out).toString("utf8"), line(3, 4, "kůň"));
  assert.deepEqual(assReach(HEADER), { start: -Infinity, end: -Infinity });
});

test("only fonts are taken from a file's attachments, and only as many as a browser can hold", () => {
  const attachment = (filename: string, size: number, mimetype = "application/octet-stream") => ({ codec_type: "attachment", extradata_size: size, tags: { filename, mimetype } });
  assert.deepEqual(fontAttachments([
    { codec_type: "video" }, attachment("cover.jpg", 100, "image/jpeg"), attachment("../../etc/A.TTF", 100), attachment("noname", 200, "font/otf"), attachment("empty.ttf", 0),
  ]), [{ index: 1, size: 100 }, { index: 2, size: 200 }]);
  assert.equal(fontAttachments(Array.from({ length: 80 }, () => attachment("a.ttf", 10))).length, FONT_LIMIT);
  assert.deepEqual(fontAttachments([attachment("big.ttf", FONT_MAX_BYTES + 1), attachment("a.ttf", FONT_MAX_BYTES), attachment("b.ttf", FONTS_MAX_BYTES - FONT_MAX_BYTES), attachment("c.ttf", 5)]).map((font) => font.index), [1, 2]);
  assert.deepEqual(dumpFonts("/session/fonts", [{ index: 3, size: 1 }]), ["-dump_attachment:t:3", path.join("/session/fonts", "3.font")]);
});

test("a file that only calls itself a font, or is not whole, is not served", async (t) => {
  const folder = await mkdtemp(path.join(os.tmpdir(), "fonts-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await writeFile(path.join(folder, "0.font"), "<html>");
  await writeFile(path.join(folder, "1.font"), FONT);
  assert.equal(await writtenFont(folder, { index: 0, size: 6 }), undefined);
  assert.equal(await writtenFont(folder, { index: 1, size: FONT.length + 1 }), undefined);
  assert.equal(await writtenFont(folder, { index: 2, size: 1 }), undefined);
  assert.ok(await writtenFont(folder, { index: 1, size: FONT.length }));
});

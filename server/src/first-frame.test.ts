import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { FirstFrameReader, firstFrameArgs } from "./first-frame.js";
import { ffmpegPath } from "./media-tools.js";
import { handoverSegments, PlaybackManager } from "./playback.js";

const run = promisify(execFile);
const hasX264 = await run(ffmpegPath(), ["-hide_banner", "-encoders"]).then(({ stdout }) => stdout.includes("libx264"), () => false);

const workDir = async (t: TestContext) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "first-frame-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

test("the first frame is read from between the progress lines, split wherever the pipe cuts them", () => {
  const reader = new FirstFrameReader();
  reader.push("out_time_us=N/A\nprogress=continue\n#software: Lavf60\n#tb 0: 1/12");
  reader.push("288\n#media_type 0: video\n0,     -86016,     -860");
  assert.equal(reader.seconds, undefined);
  reader.push("16,      512,    12486, 0x75252b07\nout_time_us=1\nprogress=continue\n");
  assert.equal(reader.seconds, -7);
  reader.push("0,          0,          0,      512,    1, 0x1\n");
  assert.equal(reader.seconds, -7, "only the first frame counts");
});

test("a frame with no usable timestamp leaves the start unknown", () => {
  const reader = new FirstFrameReader();
  reader.push("#tb 0: 1/1000\n0, NOPTS, NOPTS, 41, 12486, 0x75252b07\n");
  assert.equal(reader.seconds, undefined);
});

/** A conversion whose FFmpeg says its picture starts `seconds` from the place asked for. */
const managerWith = async (t: TestContext, frame: () => number | undefined) => {
  const dir = await workDir(t);
  const fake = path.join(dir, "ffmpeg");
  const answer = path.join(dir, "answer");
  await writeFile(fake, `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const args = process.argv;
const folder = path.dirname(args.find((value) => value.endsWith("index-%v.m3u8")));
const answer = fs.readFileSync(${JSON.stringify(answer)}, "utf8");
process.stdout.write(answer);
for (const name of ["init.mp4", "seg-0-000000.m4s", "seg-0-000001.m4s"]) fs.writeFileSync(path.join(folder, name), "data");
const list = (count) => {
  const lines = ["#EXTM3U", '#EXT-X-MAP:URI="init.mp4"'];
  for (let n = 0; n < count; n += 1) lines.push("#EXTINF:10,", "seg-0-00000" + n + ".m4s");
  fs.writeFileSync(path.join(folder, "list.tmp"), lines.join("\\n") + "\\n");
  fs.renameSync(path.join(folder, "list.tmp"), path.join(folder, "index-0.m3u8"));
};
list(1);
if (answer) setTimeout(() => list(2), 400);
setInterval(() => {}, 1000);
`);
  await chmod(fake, 0o755);
  const before = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = fake;
  t.after(() => { if (before === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = before; });
  const manager = new PlaybackManager(path.join(dir, "playback")) as any;
  manager.capabilitiesReady = async () => {};
  manager.inspect = async () => ({ container: "matroska", duration: 7000, video: { codec: "h264" }, audio: { codec: "ac3" },
    audioTracks: [{ index: 0, codec: "ac3" }], subtitleTracks: [] });
  const arrange = async () => {
    const seconds = frame();
    await writeFile(answer, seconds === undefined ? "" : `#tb 0: 1/1000\n0, ${seconds * 1000}, ${seconds * 1000}, 41, 1, 0x1\n`);
  };
  return { manager, arrange };
};

const FAKE_SKIP = process.platform === "win32" ? "Windows cannot run a script as the FFmpeg binary" : false;

test("a copied seek reports the film time its picture really starts at", { skip: FAKE_SKIP }, async (t) => {
  let seconds: number | undefined = -7;
  const { manager, arrange } = await managerWith(t, () => seconds);
  await arrange();
  const started = await manager.start({ url: "https://cdn.example/film.mkv" }, { h264: true, aac: true, startsInside: true }, { startTime: 607 });
  t.after(() => manager.stop(started.id));
  assert.equal(started.mode, "remux");
  assert.equal(started.offset, 607, "subtitles are still served against the wanted place");
  assert.equal(started.streamStart, 600);
  const listed = async () => (await readFile(path.join(manager.sessions.get(started.id).directory, "index-0.m3u8"), "utf8")).match(/#EXTINF/g)?.length;
  assert.equal(await listed(), 2, "the wanted place may be at the very end of the first segment");

  seconds = undefined;
  await arrange();
  const unknown = await manager.seek(started.id, 1000);
  assert.equal("streamStart" in unknown, false, "an older place is never kept for a new one");
  assert.equal(await listed(), 1, "nothing more is waited for when the start is not known to be earlier");
});

test("a re-encoded picture starts where it was asked to and needs no second output", () => {
  const manager = new PlaybackManager(path.join(os.tmpdir(), "first-frame-args")) as any;
  const session = (video: object, capabilities: object) => ({
    stream: { url: "https://cdn.example/film.mkv" }, capabilities, quality: null, audioTrack: 0, subtitleTrack: null,
    info: { container: "matroska", video, audio: { codec: "ac3" }, audioTracks: [{ index: 0, codec: "ac3" }], subtitleTracks: [] },
  });
  const copied = session({ codec: "h264" }, { h264: true, aac: true, startsInside: true });
  assert.ok(manager.args(copied, 607, "/out", false).join(" ").endsWith(firstFrameArgs("0:v:0").join(" ")));
  assert.equal(manager.args(copied, 0, "/out", false).includes("framecrc"), false, "the start of the film is its first frame");
  assert.equal(manager.args(session({ codec: "mpeg4" }, { h264: true, aac: true, startsInside: true }), 607, "/out", false).includes("framecrc"), false);
  assert.equal(manager.args(session({ codec: "h264" }, { h264: true, aac: true }), 607, "/out", false).includes("framecrc"), false,
    "a browser or an older app is served as before");
});

test("a place late in the first segment waits for the next one too", () => {
  const listed = (seconds: number) => `#EXTM3U\n#EXTINF:${seconds.toFixed(6)},\nseg-0-0.m4s\n`;
  assert.equal(handoverSegments("remux", listed(10)), 1);
  assert.equal(handoverSegments("remux", listed(10), 1), 1, "nine seconds are left to play");
  assert.equal(handoverSegments("remux", listed(10), 8), 2);
  assert.equal(handoverSegments("remux", listed(2), 0.4), 2);
  assert.equal(handoverSegments("transcode", listed(10)), 2);
});

test("real FFmpeg names the keyframe a copied picture starts on", { skip: hasX264 ? false : "real FFmpeg with libx264 is not available" }, async (t) => {
  const dir = await workDir(t);
  const source = path.join(dir, "source.mkv");
  await run(ffmpegPath(), ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=160x90:rate=24", "-t", "40",
    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "240", "-keyint_min", "240", "-sc_threshold", "0", source]);
  const { stdout } = await run(ffmpegPath(), ["-v", "error", "-nostdin", "-progress", "pipe:1", "-noaccurate_seek", "-ss", "27", "-i", source,
    "-map", "0:v:0", "-c:v", "copy", "-avoid_negative_ts", "make_zero", "-f", "null", "-", ...firstFrameArgs("0:v:0")]);
  const reader = new FirstFrameReader();
  reader.push(stdout);
  assert.ok(Math.abs((reader.seconds ?? 0) + 7) < 0.1, `expected about -7, got ${reader.seconds}`);
});

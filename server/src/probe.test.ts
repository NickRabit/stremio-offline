import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { chaptersFrom, codecTag, dolbyVisionProfile, frameRate, hasDolbyVisionEnhancementLayer, hasDolbyVisionSideData, isExcerpt, looksUnreachable, pickVariant, playlistArgsFrom, probe } from "./probe.js";

test("the picky segment options are passed only to a build that has them", () => {
  assert.deepEqual(
    playlistArgsFrom("  -allowed_segment_extensions <string>\n  -extension_picky   <boolean>  reject unknown extensions"),
    ["-allowed_extensions", "ALL", "-allowed_segment_extensions", "ALL", "-extension_picky", "0"],
  );
  // An older FFmpeg dies on an option it does not know, so it must be left out entirely.
  assert.deepEqual(playlistArgsFrom("  -allowed_extensions <string>"), ["-allowed_extensions", "ALL"]);
  assert.deepEqual(playlistArgsFrom(""), ["-allowed_extensions", "ALL"]);
});

test("the opening of a film with the length of the whole one is recognized", () => {
  const video = (nb_frames?: string, r_frame_rate = "24000/1001") => ({ nb_frames, r_frame_rate });
  const audio = (nb_frames?: string, codec_name = "aac") => ({ nb_frames, codec_name, sample_rate: "48000" });
  // Numbers of a real one: 95 seconds of an episode of an hour.
  assert.equal(isExcerpt(3689.5, video("2275"), audio("4448")), true);
  assert.equal(isExcerpt(3689.5, video("88460"), audio("172945")), false);
  assert.equal(isExcerpt(3689.5, video("2275", "60/1"), audio("172945")), false, "few pictures, all of the sound");
  assert.equal(isExcerpt(3689.5, video(), audio()), false, "a container that does not count");
  assert.equal(isExcerpt(3689.5, video("2275"), audio("4448", "opus")), false);
  assert.equal(isExcerpt(Number.NaN, video("2275"), audio("4448")), false);
  assert.equal(isExcerpt(3689.5, video("2275")), false);
});

test("the frame rate is one of the usual ones, or none when the pictures come unevenly", () => {
  const told = (avg_frame_rate?: string, r_frame_rate?: string) => frameRate({ avg_frame_rate, r_frame_rate });
  assert.equal(told("24000/1001", "24000/1001"), 23.976);
  assert.equal(told("24/1"), 24);
  assert.equal(told("25/1", "50/1"), 25);
  // What some programs write instead of 24000/1001 and 30000/1001.
  assert.equal(told("2997/125", "2997/125"), 23.976);
  assert.equal(told("19001/634"), 29.97);
  assert.equal(told("0/0", "25/1"), 25);
  assert.equal(told("17/1", "120/1"), undefined);
  assert.equal(told("0/0", "0/0"), undefined);
  assert.equal(frameRate(undefined), undefined);
});

test("a dead connection or a server error is recognised as unreachable", () => {
  assert.equal(looksUnreachable("tcp://host:443: Connection refused"), true);
  assert.equal(looksUnreachable("Server returned 404 Not Found"), true);
  assert.equal(looksUnreachable("Server returned 500 Internal Server Error"), true);
  assert.equal(looksUnreachable("Failed to resolve hostname host: Name or service not known"), true);
  assert.equal(looksUnreachable("Connection timed out"), true);
});

test("a stream the source just failed to decode is not treated as unreachable", () => {
  assert.equal(looksUnreachable("Invalid data found when processing input"), false);
  assert.equal(looksUnreachable(""), false);
});

test("Dolby Vision enhancement layer is recognised from ffprobe side data", () => {
  assert.equal(hasDolbyVisionEnhancementLayer({
    side_data_list: [{ side_data_type: "DOVI configuration record", el_present_flag: 1 }],
  }), true);
  assert.equal(hasDolbyVisionEnhancementLayer({
    side_data_list: [{ name: "Dolby Vision enhancement-layer HEVC configuration" }],
  }), true);
  assert.equal(hasDolbyVisionEnhancementLayer({
    tags: { title: "Dolby Vision enhancement-layer HEVC configuration" },
  }), true);
  assert.equal(hasDolbyVisionEnhancementLayer({
    side_data_list: [{ side_data_type: "DOVI configuration record", el_present_flag: 0 }],
  }), false);
  assert.equal(hasDolbyVisionEnhancementLayer({ side_data_list: [] }), false);
  assert.equal(hasDolbyVisionSideData({
    side_data_list: [{ side_data_type: "DOVI configuration record", el_present_flag: 0 }],
  }), true);
  assert.equal(hasDolbyVisionSideData({
    side_data_list: [{ name: "Dolby Vision metadata" }],
  }), true);
  assert.equal(hasDolbyVisionSideData({ side_data_list: [] }), false);
});

test("an HLS master is read as one rendition: the tallest, with its own audio", () => {
  const rendition = (index: number, height: number, bitrate: number) => [
    { index, codec_type: "video", codec_name: "h264", height, tags: { variant_bitrate: String(bitrate) } },
    { index: index + 1, codec_type: "audio", codec_name: "aac", tags: { variant_bitrate: String(bitrate) } },
    { index: index + 2, codec_type: "data", tags: { variant_bitrate: String(bitrate) } },
  ];
  const ladder = [...rendition(0, 144, 105384), ...rendition(3, 720, 819686), ...rendition(6, 1080, 2151645), ...rendition(9, 2160, 11504545)];
  const picked = pickVariant(ladder);
  assert.equal(picked?.video.index, 9, "the 4K, not the 144p FFmpeg lists first");
  assert.equal(picked?.audio?.index, 10, "the audio of that same rendition");
  assert.equal(pickVariant(rendition(0, 720, 1)), undefined, "a single rendition needs no choosing");
  assert.equal(pickVariant([{ index: 0, codec_type: "video", height: 1080 }, { index: 1, codec_type: "video", height: 720 }]), undefined, "a file, not a playlist");
});

test("the Dolby Vision profile is read from the configuration record for the log", () => {
  assert.equal(dolbyVisionProfile({ side_data_list: [{ side_data_type: "DOVI configuration record", dv_profile: 7, el_present_flag: 1 }] }), 7);
  assert.equal(dolbyVisionProfile({ side_data_list: [{ side_data_type: "DOVI configuration record", dv_profile: 8 }] }), 8);
  assert.equal(dolbyVisionProfile({ side_data_list: [{ side_data_type: "Mastering display metadata" }] }), undefined);
  assert.equal(dolbyVisionProfile({}), undefined);
});

test("chapters are sorted, titled and require at least two valid entries", () => {
  assert.deepEqual(chaptersFrom([
    { start_time: "20.5", end_time: "30", tags: { title: "  Second  " } },
    { start_time: "10", end_time: "20", tags: { title: "First" } },
  ]), [
    { start: 10, end: 20, title: "First" },
    { start: 20.5, end: 30, title: "Second" },
  ]);
  assert.equal(chaptersFrom([{ start_time: "0", end_time: "10" }]), undefined);
});

test("invalid and duplicate chapters are dropped and blank titles are omitted", () => {
  assert.deepEqual(chaptersFrom([
    { start_time: "-1", end_time: "5" },
    { start_time: "", end_time: "5" },
    { start_time: "10", end_time: "10" },
    { start_time: "NaN", end_time: "20" },
    { start_time: "30", end_time: "25" },
    { start_time: "40", end_time: "50", tags: { title: "   " } },
    { start_time: "60", end_time: "70" },
    { start_time: "40", end_time: "55" },
  ]), [
    { start: 40, end: 50 },
    { start: 60, end: 70 },
  ]);
});

test("chapter lists are capped at the first 500 after sorting", () => {
  const chapters = chaptersFrom(Array.from({ length: 600 }, (_, index) => ({
    start_time: String(599 - index),
    end_time: String(600 - index),
  })));
  assert.equal(chapters?.length, 500);
  assert.equal(chapters?.[0]?.start, 0);
  assert.equal(chapters?.[499]?.start, 499);
});

// A real process stands in for ffprobe here: the point of these tests is that an aborted probe
// kills the running child and never reaches the deep round, which a stubbed runner could not show.
const FAKE_FFPROBE = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("-h")) process.exit(0);
const deep = args.includes("60M");
const write = (line) => fs.appendFileSync(process.env.FAKE_LOG, line + "\n");
write(deep ? "deep" : "fast");
setTimeout(() => {
  write(deep ? "deep-done" : "fast-done");
  process.stdout.write(JSON.stringify(deep
    ? { format: { format_name: "matroska", duration: "120" }, streams: [
        { index: 0, codec_type: "video", codec_name: "hevc", codec_tag_string: "hev1", color_transfer: "smpte2084" },
        { index: 1, codec_type: "audio", codec_name: "aac" }] }
    : { format: { format_name: "matroska" }, streams: [{ index: 0, codec_type: "video", codec_name: "h264" }] }));
  process.exit(0);
}, Number(deep ? process.env.FAKE_DEEP_MS : process.env.FAKE_FAST_MS) || 0);
`;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const fakeFfprobe = async (t: { after(fn: () => unknown): void }, delays: { fastMs?: number; deepMs?: number } = {}) => {
  const dir = await mkdtemp(path.join(tmpdir(), "fake-ffprobe-"));
  const binary = path.join(dir, "ffprobe");
  const logFile = path.join(dir, "calls.log");
  await writeFile(binary, FAKE_FFPROBE);
  await chmod(binary, 0o755);
  const previous = {
    binary: process.env.FFPROBE_PATH, log: process.env.FAKE_LOG,
    fast: process.env.FAKE_FAST_MS, deep: process.env.FAKE_DEEP_MS,
  };
  process.env.FFPROBE_PATH = binary;
  process.env.FAKE_LOG = logFile;
  process.env.FAKE_FAST_MS = String(delays.fastMs ?? 0);
  process.env.FAKE_DEEP_MS = String(delays.deepMs ?? 0);
  t.after(() => {
    for (const [name, value] of [["FFPROBE_PATH", previous.binary], ["FAKE_LOG", previous.log], ["FAKE_FAST_MS", previous.fast], ["FAKE_DEEP_MS", previous.deep]] as const) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
    return rm(dir, { recursive: true, force: true });
  });
  const calls = () => { try { return readFileSync(logFile, "utf8").split("\n").filter(Boolean); } catch { return []; } };
  const waitForCall = async (line: string) => {
    for (let attempt = 0; attempt < 400 && !calls().includes(line); attempt += 1) await pause(5);
    assert.ok(calls().includes(line), `the fake ffprobe never reported "${line}"`);
  };
  return { calls, waitForCall };
};

const abortError = (error: Error) => error.name === "AbortError";

test("a probe whose caller already aborted never starts ffprobe", async (t) => {
  const { calls } = await fakeFfprobe(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(probe("https://cdn.example/movie.mkv", controller.signal), abortError);
  assert.deepEqual(calls(), [], "no ffprobe process was spawned at all");
});

test("an abort during the fast probe stops it and never reaches the deep probe", { skip: process.platform === "win32" ? "The executable fixture requires a POSIX shebang." : false }, async (t) => {
  const { calls, waitForCall } = await fakeFfprobe(t, { fastMs: 5_000 });
  const controller = new AbortController();
  const startedAt = Date.now();
  const pending = probe("https://cdn.example/movie.mkv", controller.signal);
  await waitForCall("fast");
  controller.abort();
  await assert.rejects(pending, abortError);
  assert.ok(Date.now() - startedAt < 3_000, "the probe returned on the abort, not on its own delay");
  await pause(100);
  assert.deepEqual(calls(), ["fast"], "the killed ffprobe never finished and the deep probe never started");
});

test("an abort during the deep probe stops the deep round", { skip: process.platform === "win32" ? "The executable fixture requires a POSIX shebang." : false }, async (t) => {
  const { calls, waitForCall } = await fakeFfprobe(t, { deepMs: 5_000 });
  const controller = new AbortController();
  const pending = probe("https://cdn.example/movie.mkv", controller.signal);
  await waitForCall("deep");
  controller.abort();
  await assert.rejects(pending, abortError);
  await pause(100);
  assert.deepEqual(calls(), ["fast", "fast-done", "deep"], "the deep probe was started and then cancelled");
});

test("the video codec tag is kept, a missing fourcc is not", { skip: process.platform === "win32" ? "The executable fixture requires a POSIX shebang." : false }, async (t) => {
  await fakeFfprobe(t);
  const info = await probe("https://cdn.example/movie.mp4");
  assert.equal(info?.video?.codec, "hevc");
  assert.equal(info?.video?.codecTag, "hev1");
  assert.equal(info?.video?.transfer, "smpte2084");
  assert.equal(codecTag("hvc1"), "hvc1");
  assert.equal(codecTag("[0][0][0][0]"), undefined);
  assert.equal(codecTag(undefined), undefined);
});

test("the probe counts playable video streams and excludes cover art", { skip: process.platform === "win32" ? "The executable fixture requires a POSIX shebang." : false }, async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "fake-ffprobe-videos-"));
  const binary = path.join(dir, "ffprobe");
  const previous = process.env.FFPROBE_PATH;
  process.env.FFPROBE_PATH = binary;
  t.after(async () => {
    if (previous === undefined) delete process.env.FFPROBE_PATH;
    else process.env.FFPROBE_PATH = previous;
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(binary, `#!/usr/bin/env node
if (process.argv.includes("-h")) process.exit(0);
process.stdout.write(JSON.stringify({
  format: { format_name: "matroska", duration: "120", bit_rate: "2000000" },
  streams: [
    { index: 0, codec_type: "video", codec_name: "h264" },
    { index: 1, codec_type: "video", codec_name: "mjpeg", disposition: { attached_pic: 1 } },
    { index: 2, codec_type: "video", codec_name: "hevc" },
    { index: 3, codec_type: "audio", codec_name: "aac" }
  ]
}));
`);
  await chmod(binary, 0o755);

  const info = await probe("https://cdn.example/movie.mkv");
  assert.equal(info?.video?.codec, "h264");
  assert.equal(info?.videoStreams, 2);
});

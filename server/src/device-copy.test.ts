import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  BrokenCopies,
  cutAtKeyFrames,
  DeviceConversionLimiter,
  deviceCopyBound,
  deviceCopyFilename,
  deviceCopyInput,
  deviceCopyPlan,
  deviceCopyPlayback,
  deviceCopySize,
  type DeviceCopyPlan,
} from "./device-copy.js";
import { ffmpegPath, ffprobePath } from "./media-tools.js";
import type { MediaInfo } from "./probe.js";

const info = (overrides: Partial<MediaInfo> = {}): MediaInfo => ({
  container: "mov,mp4,m4a,3gp,3g2,mj2",
  duration: 7_200,
  bitrate: 8_000_000,
  video: {
    codec: "h264",
    codecTag: "avc1",
    profile: "High",
    pixelFormat: "yuv420p",
  },
  audio: { codec: "aac", channels: 2 },
  audioTracks: [{ index: 0, codec: "aac", language: "en", channels: 2 }],
  subtitleTracks: [],
  ...overrides,
});

const convert = (plan: DeviceCopyPlan) => {
  assert.equal(plan.fit, "convert");
  if (plan.fit !== "convert") throw new Error("expected a conversion");
  return plan;
};

const valueAfter = (args: string[], flag: string) => {
  const index = args.indexOf(flag);
  return index < 0 ? undefined : args[index + 1];
};

test("an ordinary MP4 with its wanted sound first is handed over unchanged", () => {
  const plan = deviceCopyPlan(info(), { audioLanguage: "en", secondAudioLanguage: "cs", layout: "ordinary" });
  assert.deepEqual(plan, { fit: "original" });
});

test("the opening of a film is never taken for the whole", () => {
  assert.equal(deviceCopyPlan(info({ excerpt: true })).fit, "no");
});

test("an H.264 source must be an eight-bit 4:2:0 picture in a supported profile", () => {
  for (const profile of ["Baseline", "Constrained Baseline", "Main", "High"]) {
    assert.equal(deviceCopyPlan(info({ video: { ...info().video!, profile } }), {}).fit, "original", profile);
  }
  for (const video of [
    { ...info().video!, profile: "High 10" },
    { ...info().video!, profile: "High 4:4:4 Predictive" },
    { ...info().video!, pixelFormat: "yuv420p10le" },
    { ...info().video!, pixelFormat: "yuv422p" },
    { ...info().video!, pixelFormat: "yuv444p" },
    { ...info().video!, pixelFormat: undefined },
  ]) {
    assert.deepEqual(deviceCopyPlan(info({ video }), {}), { fit: "no" });
  }
});

test("HEVC accepts eight and ten-bit 4:2:0 but refuses profile 5 Dolby Vision", () => {
  for (const pixelFormat of ["yuv420p", "yuv420p10le", "yuv420p10be", "p010le"]) {
    assert.notEqual(
      deviceCopyPlan(info({ video: { codec: "hevc", profile: "Main 10", pixelFormat } }), {}).fit,
      "no",
      pixelFormat,
    );
  }
  for (const video of [
    { codec: "hevc", profile: "Main 10", pixelFormat: "yuv420p10le", dolbyVision: true, dolbyVisionProfile: 5 },
    { codec: "hevc", profile: "Main 10", pixelFormat: "yuv422p10le" },
    { codec: "hevc", profile: "Main 10", pixelFormat: "yuv444p" },
    { codec: "vp9", profile: "Profile 0", pixelFormat: "yuv420p" },
    { codec: "av1", profile: "Main", pixelFormat: "yuv420p" },
  ]) {
    assert.deepEqual(deviceCopyPlan(info({ video }), {}), { fit: "no" });
  }
});

test("only the four phone containers are admitted", () => {
  for (const container of ["mov,mp4,m4a,3gp,3g2,mj2", "matroska,webm", "mpegts", "hls"]) {
    assert.notEqual(deviceCopyPlan(info({ container }), { playlist: container === "hls" }).fit, "no", container);
  }
  assert.deepEqual(deviceCopyPlan(info({ container: "hls" }), {}), { fit: "no" }, "a playlist under the name of a film");
  for (const container of ["avi", "flv", "ogg", ""]) {
    assert.deepEqual(deviceCopyPlan(info({ container }), {}), { fit: "no" }, container);
  }
});

test("HEVC keeps its parameter sets, split MP4s convert, and transport or playlist sources never direct play", () => {
  const hev1 = convert(deviceCopyPlan(info({
    video: { codec: "hevc", codecTag: "hev1", profile: "Main 10", pixelFormat: "yuv420p10le" },
  }), {}));
  assert.equal(valueAfter(hev1.args, "-tag:v"), "hev1", "renamed on its way out");
  assert.equal(valueAfter(hev1.args, "-c:v"), "copy");
  assert.equal(valueAfter(hev1.args, "-bsf:v"), "filter_units=remove_types=62|63");

  assert.equal(deviceCopyPlan(info(), { layout: "split" }).fit, "convert");
  assert.equal(deviceCopyPlan(info({ container: "matroska,webm" }), {}).fit, "convert");
  assert.equal(deviceCopyPlan(info({ container: "mpegts" }), {}).fit, "convert");
  assert.equal(deviceCopyPlan(info({ container: "hls" }), { playlist: true }).fit, "convert");
});

test("Dolby Vision and possible enhancement units are copied without their RPUs", () => {
  const plan = convert(deviceCopyPlan(info({
    container: "matroska,webm",
    video: {
      codec: "hevc",
      codecTag: "hev1",
      profile: "Main 10",
      pixelFormat: "yuv420p10le",
      dolbyVision: true,
      dolbyVisionProfile: 8,
      dolbyVisionEnhancementLayer: true,
    },
  }), {}));
  assert.equal(valueAfter(plan.args, "-bsf:v"), "filter_units=remove_types=62|63");
});

test("the wanted sound becomes track zero and is copied only when MP4 accepts it", () => {
  const tracks: MediaInfo["audioTracks"] = [
    { index: 0, codec: "aac", language: "en", channels: 2 },
    { index: 1, codec: "ac3", language: "cs", channels: 6 },
  ];
  const chosen = convert(deviceCopyPlan(info({
    container: "matroska,webm",
    audio: { codec: "ac3", channels: 6 },
    audioTracks: tracks,
  }), { audioLanguage: "cs", secondAudioLanguage: "en" }));
  assert.equal(valueAfter(chosen.args, "-map"), "0:v:0");
  assert.equal(chosen.args.filter((item, index) => item === "-map" && chosen.args[index + 1]?.startsWith("0:a:")).length, 2);
  assert.ok(chosen.args.indexOf("0:a:1") < chosen.args.indexOf("0:a:0"), "the wanted sound comes first");
  assert.equal(valueAfter(chosen.args, "-c:a:1"), "copy");
  assert.equal(valueAfter(chosen.args, "-disposition:a:0"), "default");
  assert.equal(valueAfter(chosen.args, "-disposition:a:1"), "0");
  assert.deepEqual(deviceCopyPlayback(info(), chosen).audioTracks.map((track) => [track.index, track.language, track.codec]), [[0, "cs", "aac"], [1, "en", "aac"]]);
  assert.ok(chosen.args.includes("0:a:1"));
  assert.equal(chosen.sounds[0]?.index, 1);
  assert.equal(chosen.sounds[0]?.codec, "aac");
  assert.deepEqual(chosen.args.slice(-3), ["-f", "mp4", "pipe:1"]);
  assert.equal(valueAfter(chosen.args, "-movflags"), "frag_keyframe+empty_moov+default_base_moof");
  assert.ok(chosen.args.includes("aformat=channel_layouts=5.1"));
  assert.equal(valueAfter(chosen.args, "-b:a:0"), "448k");

  const copied = convert(deviceCopyPlan(info({
    container: "matroska,webm",
    audioTracks: [{ index: 0, codec: "aac", language: "cs", channels: 6 }],
  }), { audioLanguage: "cs" }));
  assert.equal(valueAfter(copied.args, "-c:a:0"), "copy");
  assert.equal(copied.args.includes("-b:a:0"), false);
  assert.equal(valueAfter(copied.args, "-bsf:a:0"), undefined);
});

test("transported AAC is made ASC-compatible and other sounds become stereo AAC", () => {
  const transported = convert(deviceCopyPlan(info({
    container: "mpegts",
    audioTracks: [{ index: 0, codec: "aac", language: "en", channels: 2 }],
  }), {}));
  assert.equal(valueAfter(transported.args, "-c:a:0"), "copy");
  assert.equal(valueAfter(transported.args, "-bsf:a:0"), "aac_adtstoasc");

  const mp3 = convert(deviceCopyPlan(info({
    container: "matroska,webm",
    audio: { codec: "mp3", channels: 1 },
    audioTracks: [{ index: 0, codec: "mp3", language: "en", channels: 1 }],
  }), {}));
  assert.equal(valueAfter(mp3.args, "-c:a:0"), "aac");
  assert.equal(valueAfter(mp3.args, "-ar:a:0"), "48000");
  assert.equal(valueAfter(mp3.args, "-ac:a:0"), "2");
  assert.equal(valueAfter(mp3.args, "-b:a:0"), "160k");
  assert.equal(mp3.sounds[0]?.channels, 2);
});

test("a file with no sound stays silent direct, while a wide AAC track converts to 5.1", () => {
  const silent = info({ audio: undefined, audioTracks: [] });
  assert.deepEqual(deviceCopyPlan(silent, {}), { fit: "original" });
  assert.deepEqual(deviceCopyPlayback(silent, { fit: "original" }).audioTracks, []);

  const wide = convert(deviceCopyPlan(info({
    container: "matroska,webm",
    audioTracks: [{ index: 0, codec: "aac", language: "en", channels: 8 }],
  }), {}));
  assert.equal(valueAfter(wide.args, "-c:a:0"), "aac");
  assert.equal(valueAfter(wide.args, "-filter:a:0"), "aformat=channel_layouts=5.1");
  assert.equal(wide.sounds[0]?.channels, 6);
});

test("an HLS master uses the probed rendition and text subtitles keep their order and language", () => {
  const plan = convert(deviceCopyPlan(info({
    container: "hls",
    audioTracks: [{ index: 0, codec: "aac", language: "en", channels: 2 }],
    subtitleTracks: [
      { index: 0, codec: "dvd_subtitle", language: "en" },
      { index: 1, codec: "subrip", language: "cs", title: "Czech", forced: true },
      { index: 2, codec: "ass", language: "de" },
    ],
    variant: { video: 4, audio: 5 },
  }), { playlist: true }));
  assert.deepEqual(plan.args.slice(0, 6), ["-map", "0:4", "-map", "0:5", "-c:v", "copy"]);
  assert.deepEqual(plan.texts, [
    { index: 1, lang: "cs", title: "Czech", forced: true },
    { index: 2, lang: "de" },
  ]);
  assert.equal(valueAfter(plan.args, "-c:s"), "mov_text");
  assert.ok(plan.args.includes("0:s:1"));
  assert.equal(valueAfter(plan.args, "-metadata:s:s:0"), "language=cze");
  assert.equal(valueAfter(plan.args, "-metadata:s:a:0"), "language=eng");
  assert.ok(plan.args.includes("forced"));
  assert.equal(plan.args.some((item) => item.includes("dvd")), false);
  assert.deepEqual(plan.args.slice(-18, -7), [
    "-map_metadata", "-1", "-map_chapters", "-1", "-dn",
    "-avoid_negative_ts", "make_zero", "-max_muxing_queue_size", "4096",
    "-movflags", "frag_keyframe+empty_moov+delay_moov+default_base_moof",
  ]);
});

test("fragments are long, but their lists stay under what FFmpeg can go back to", () => {
  const sound = (codec: string, index: number, language: string) => ({ index, codec, language, channels: 6 });
  const length = (facts: Partial<MediaInfo>, options = {}) => {
    const { args } = convert(deviceCopyPlan(info({ container: "matroska,webm", bitrate: 5_000_000, ...facts }), { audioLanguage: "cs", secondAudioLanguage: "sk", ...options }));
    return { least: Number(valueAfter(args, "-min_frag_duration")) / 1e6, most: Number(valueAfter(args, "-frag_duration")) / 1e6 };
  };
  const video = { ...info().video!, frameRate: 24 };
  const one = [sound("ac3", 0, "cs")];
  const three = [sound("aac", 0, "cs"), sound("aac", 1, "sk"), sound("aac", 2, "en")];
  const film = length({ video, audioTracks: one });
  assert.ok(film.least > 10 && film.most * (60 * 16 + 47 * 8) < 28 * 1024, JSON.stringify(film));
  assert.equal(length({ audioTracks: one }).least, 0, "a film without one of the usual rates may have hundreds of pictures a second");
  const fast = length({ video: { ...video, frameRate: 120 }, audioTracks: three });
  assert.ok(fast.most * (120 * 16 + 3 * 94 * 8) < 28 * 1024, JSON.stringify(fast));
  const heavy = length({ video, audioTracks: one, bitrate: 80_000_000 });
  assert.ok(heavy.least < 2, JSON.stringify(heavy));
  const playlist = length({ container: "hls", video, audioTracks: one, bitrate: 9, size: 116 }, { playlist: true });
  assert.equal(playlist.least, 0, "the size of a playlist says nothing about the film");
  const texts = (count: number, codec: string) => Array.from({ length: count }, (_, index) => ({ index, codec }));
  assert.ok(length({ video, audioTracks: one, subtitleTracks: texts(2, "subrip") }).least > 9);
  assert.ok(length({ video, audioTracks: one, subtitleTracks: texts(30, "subrip") }).most * 30 * 80 < 28 * 1024, "every track may have five lines a second");
  assert.equal(length({ video, audioTracks: one, subtitleTracks: [...texts(1, "subrip"), { index: 1, codec: "ass" }] }).least, 0);
});

test("a broken copy is remembered by its film and by how it was made", () => {
  const copies = new BrokenCopies(2);
  const args = ["-min_frag_duration", "9000000", "pipe:1"];
  copies.broke("one", args, "planned");
  assert.equal(copies.form("one", args), "short");
  assert.equal(copies.form("two", args), "planned");
  copies.broke("one", args, "planned");
  assert.equal(copies.form("one", args), "short", "one that started before says nothing of the next");
  copies.broke("one", args, "short");
  copies.broke("one", args, "planned");
  assert.equal(copies.form("one", args), "none");
  copies.broke("two", cutAtKeyFrames(args), "planned");
  assert.equal(copies.form("two", cutAtKeyFrames(args)), "none", "there is no shorter form of it");
  copies.broke("three", args, "planned");
  assert.equal(copies.form("one", args), "planned", "the oldest makes room");
});

const runFfmpeg = promisify(execFile);
const hasEncoder = await runFfmpeg(ffmpegPath(), ["-hide_banner", "-encoders"]).then(({ stdout }) => stdout.includes("libx264"), () => false);
const X264 = ["-c:v", "libx264", "-preset", "ultrafast", "-sc_threshold", "0", "-pix_fmt", "yuv420p"];
const sixty = { ...info().video!, frameRate: 60 };
const hard: { name: string; picture: string; every: number; sounds: string[]; subtitles: number; facts: Partial<MediaInfo> }[] = [
  { name: "rare key frames and three sounds", picture: "testsrc=s=64x36:r=60:d=70", every: 3600, sounds: ["cs", "sk", "en"], subtitles: 0, facts: { video: sixty } },
  { name: "thirty tracks of dense subtitles", picture: "testsrc=s=64x36:r=24:d=40", every: 48, sounds: ["cs"], subtitles: 30, facts: { video: { ...sixty, frameRate: 24 } } },
  { name: "480 pictures a second", picture: "testsrc=s=64x36:r=480:d=14", every: 96, sounds: ["cs"], subtitles: 0, facts: {} },
];
for (const { name, picture, every, sounds, subtitles, facts: known } of hard) test(`a film with ${name} is copied whole`, { skip: !hasEncoder }, async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "device-copy-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const film = join(folder, "film.mkv");
  const lines = join(folder, "lines.srt");
  const at = (ms: number) => `00:00:${String(Math.floor(ms / 1000)).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
  await writeFile(lines, Array.from({ length: 200 }, (_, line) => `${line + 1}\n${at(line * 200)} --> ${at(line * 200 + 120)}\nx\n`).join("\n"));
  const texts = Array.from({ length: subtitles }, (_, index) => index);
  const quiet = ["-hide_banner", "-loglevel", "error", "-nostdin", "-y"];
  await runFfmpeg(ffmpegPath(), [...quiet, "-f", "lavfi", "-i", picture, "-f", "lavfi", "-i", `sine=440:r=48000:d=${picture.split("d=")[1]}`,
    ...texts.flatMap(() => ["-i", lines]), "-map", "0:v", ...sounds.flatMap(() => ["-map", "1:a"]), ...texts.flatMap((index) => ["-map", `${index + 2}:s`]),
    ...X264, "-g", `${every}`, "-keyint_min", `${every}`, "-c:a", "aac", "-c:s", "srt", film]);
  const facts = info({
    container: "matroska,webm", bitrate: 300_000, ...known,
    audioTracks: sounds.map((language, index) => ({ index, codec: "aac", language, channels: 1 })),
    subtitleTracks: texts.map((index) => ({ index, codec: "subrip", language: "en" })),
  });
  const plan = convert(deviceCopyPlan(facts, { audioLanguage: "cs", secondAudioLanguage: "sk" }));
  const { stdout } = await runFfmpeg(ffmpegPath(), [...quiet, ...deviceCopyInput(facts, { kind: "local", path: film }), ...plan.args], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
  const copy = stdout as unknown as Buffer;
  let end = 0;
  while (end + 8 <= copy.length) {
    const size = copy.readUInt32BE(end);
    assert.ok(size >= 8, `${copy.toString("latin1", end + 4, end + 8)} at ${end} has the size ${size}`);
    end += size;
  }
  assert.equal(end, copy.length, "the last part is whole");
  const saved = join(folder, "copy.mp4");
  await writeFile(saved, copy);
  const packets = async (file: string) => {
    const read = await runFfmpeg(ffprobePath(), ["-v", "error", "-count_packets", "-show_entries", "stream=codec_type,nb_read_packets", "-of", "json", file]);
    return (JSON.parse(read.stdout) as { streams: { codec_type: string; nb_read_packets: string }[] }).streams
      .filter(({ codec_type: kind }) => kind !== "subtitle").map(({ codec_type: kind, nb_read_packets: count }) => `${kind} ${count}`);
  };
  assert.deepEqual(await packets(saved), await packets(film));
  if (!subtitles) return;
  const cues = await runFfmpeg(ffprobePath(), ["-v", "error", "-select_streams", "s", "-show_entries", "packet=stream_index,size", "-of", "csv=p=0", saved], { maxBuffer: 16 * 1024 * 1024 });
  // An empty line of mov_text has two bytes.
  const spoken = new Map<string, number>();
  for (const [track, size] of cues.stdout.trim().split("\n").map((line) => line.split(","))) if (Number(size) > 2) spoken.set(track!, (spoken.get(track!) ?? 0) + 1);
  assert.deepEqual([...spoken.values()], texts.map(() => 200), "every line of every track");
});

test("local conversion input is absolute, pinned by demuxer, and has no network protocol", () => {
  const args = deviceCopyInput(info({ container: "matroska,webm" }), {
    kind: "local",
    path: "/library/Show/Episode.mkv",
  });
  assert.deepEqual(args, [
    "-f", "matroska", "-protocol_whitelist", "file,pipe", "-i", resolve("/library/Show/Episode.mkv"),
  ]);
  assert.throws(() => deviceCopyInput(info({ container: "hls" }), { kind: "local", path: "/library/Film.mkv" }));
  assert.deepEqual(deviceCopyInput(info({ container: "matroska,webm" }), { kind: "remote", url: "http://127.0.0.1/api/media/1" }),
    ["-f", "matroska", "-i", "http://127.0.0.1/api/media/1"]);
  assert.deepEqual(deviceCopyInput(info({ container: "hls" }), {
    kind: "remote",
    url: "http://127.0.0.1/internal.m3u8",
    playlist: true,
    playlistFlags: ["-extension_picky", "0"],
  }), [
    "-protocol_whitelist", "http,tcp,crypto", "-extension_picky", "0", "-i", "http://127.0.0.1/internal.m3u8",
  ]);
});

test("a conversion takes today's filename with an MP4 extension", () => {
  assert.equal(deviceCopyFilename("Show.S01E02.mkv", { fit: "convert" }), "Show.S01E02.mp4");
  assert.equal(deviceCopyFilename("Film.mp4", { fit: "original" }), "Film.mp4");
});

test("size is exact for an original and an estimate for a conversion", () => {
  const conversion = convert(deviceCopyPlan(info({ container: "matroska,webm" }), {}));
  assert.equal(deviceCopySize(info({ container: "matroska,webm" }), { fit: "original" }, 123), 123);
  assert.equal(deviceCopySize(info({ size: 456 }), { fit: "original" }, 123), 456);
  assert.equal(deviceCopySize(info({ container: "hls", size: 456 }), { fit: "original" }, 123), 123);
  assert.equal(deviceCopySize(info({ container: "matroska,webm" }), conversion, 123), 123);
  assert.equal(deviceCopySize(info({ container: "matroska,webm" }), conversion), 7_200_000_000);
  assert.equal(deviceCopySize(info({ duration: undefined, bitrate: undefined }), conversion), undefined);
});

test("the direct playback description lists the sounds that arrive, the wanted one first", () => {
  const source = info({
    container: "matroska,webm",
    video: { codec: "hevc", profile: "Main 10", pixelFormat: "yuv420p10le" },
    audioTracks: [
      { index: 0, codec: "ac3", language: "en", channels: 6 },
      { index: 1, codec: "aac", language: "cs", channels: 2 },
    ],
    subtitleTracks: [{ index: 0, codec: "subrip", language: "cs" }],
  });
  const plan = convert(deviceCopyPlan(source, { audioLanguage: "cs" }));
  assert.deepEqual(deviceCopyPlayback(source, plan), {
    mode: "direct",
    playlist: false,
    offset: 0,
    duration: 7_200,
    video: "hevc",
    audio: "aac",
    hardware: false,
    acceleration: false,
    audioTracks: [{ index: 0, codec: "aac", language: "cs", channels: 2 }, { index: 1, codec: "aac", language: "en", channels: 6 }],
    subtitleTracks: [],
    audioTrack: 0,
    subtitleTrack: null,
    quality: null,
  });
});

test("device conversions wait for one of three slots and a waiting client can leave", async () => {
  const limiter = new DeviceConversionLimiter(3);
  const first = await Promise.all([limiter.acquire(), limiter.acquire(), limiter.acquire()]);
  let fourthStarted = false;
  const fourth = limiter.acquire().then((release) => {
    fourthStarted = true;
    return release;
  });
  await Promise.resolve();
  assert.equal(fourthStarted, false);

  first[0]!();
  const releaseFourth = await fourth;
  assert.equal(fourthStarted, true);

  const controller = new AbortController();
  const waiting = assert.rejects(limiter.acquire(controller.signal), /left/);
  controller.abort(new Error("left"));
  await waiting;

  releaseFourth();
  first[1]!();
  first[2]!();
});

test("a copy keeps the wanted sound, the second language and English, each once", () => {
  const audioTracks: MediaInfo["audioTracks"] = ["de", "en", "cs", "en", "sk"].map((language, index) => ({ index, codec: "ac3", language, channels: 6 }));
  const kept = (audioLanguage?: string, secondAudioLanguage?: string) => convert(deviceCopyPlan(
    info({ container: "matroska,webm", audioTracks }), { audioLanguage, secondAudioLanguage })).sounds.map((sound) => sound.index);
  assert.deepEqual(kept("cs"), [2, 1]);
  assert.deepEqual(kept("cs", "sk"), [2, 4, 1]);
  assert.deepEqual(kept("cs", "none"), [2, 1]);
  assert.deepEqual(kept("en"), [1]);
  assert.deepEqual(kept("pl", "fr"), [0, 1]);
});

test("a copy is promised a length only where the source says enough, and never less than it takes", () => {
  const size = 7_000_000_000;
  const source = info({
    container: "matroska,webm", size,
    video: { ...info().video!, bytes: 5_000_000_000, frameRate: 23.976 },
    audioTracks: [{ index: 0, codec: "dts", language: "en", channels: 6 }],
  });
  const plan = deviceCopyPlan(source, {});
  const close = deviceCopyBound(source, plan)!;
  const sound = 448_000 / 8 * 7_200;
  assert.ok(close > 5_000_000_000 + sound && close < 5_000_000_000 + sound * 1.2, String(close));
  assert.equal(deviceCopySize(source, plan, 1), close);
  assert.ok(deviceCopyBound(source, plan, true)! > size + sound);
  const untold = { ...source, video: { ...source.video!, bytes: undefined } };
  assert.ok(deviceCopyBound(untold, plan)! > size);
  const boast = { ...source, video: { ...source.video!, bytes: size * 2 } };
  assert.ok(deviceCopyBound(boast, plan)! < size * 1.2);
  assert.equal(deviceCopyBound({ ...source, size: undefined }, plan), undefined);
  assert.equal(deviceCopyBound({ ...source, duration: undefined }, plan), undefined);
  assert.equal(deviceCopyBound(source, { fit: "original" }), undefined);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  audioCodecLabel,
  channelLabel,
  formatSize,
  heightLabel,
  rangeLabel,
  sourceFactsLine,
  sourceLanguagesLine,
  videoCodecLabel,
} from "./tv-source-label.js";

test("source height labels follow the TV resolution thresholds", () => {
  assert.equal(heightLabel(2160), "2160p");
  assert.equal(heightLabel(2000), "2160p");
  assert.equal(heightLabel(1999), "1440p");
  assert.equal(heightLabel(1400), "1440p");
  assert.equal(heightLabel(1000), "1080p");
  assert.equal(heightLabel(700), "720p");
  assert.equal(heightLabel(540), "576p");
  assert.equal(heightLabel(539), "539p");
  assert.equal(heightLabel(undefined), undefined);
});

test("source sizes use gigabytes with one decimal and whole megabytes below that", () => {
  assert.equal(formatSize(1024 ** 3), "1.0 GB");
  assert.equal(formatSize(1.5 * 1024 ** 3), "1.5 GB");
  assert.equal(formatSize(1024 ** 3 - 1), "1024 MB");
  assert.equal(formatSize(5.4 * 1024 ** 2), "5 MB");
  assert.equal(formatSize(0), "0 MB");
});

test("channel labels use common speaker layouts and a channel count otherwise", () => {
  assert.equal(channelLabel(1), "1.0");
  assert.equal(channelLabel(2), "2.0");
  assert.equal(channelLabel(6), "5.1");
  assert.equal(channelLabel(8), "7.1");
  assert.equal(channelLabel(3), "3 ch");
  assert.equal(channelLabel(undefined), undefined);
});

test("video and audio codecs use the labels shown on TV sources", () => {
  assert.equal(videoCodecLabel("h264"), "H.264");
  assert.equal(videoCodecLabel("hevc"), "HEVC");
  assert.equal(videoCodecLabel("av1"), "AV1");
  assert.equal(rangeLabel("hdr"), "HDR");
  assert.equal(rangeLabel("dolbyVision"), "Dolby Vision");
  assert.equal(audioCodecLabel("aac"), "AAC");
  assert.equal(audioCodecLabel("ac3"), "AC-3");
  assert.equal(audioCodecLabel("eac3"), "E-AC-3");
  assert.equal(audioCodecLabel("dts"), "DTS");
  assert.equal(audioCodecLabel("truehd"), "TrueHD");
  assert.equal(audioCodecLabel("opus"), "Opus");
  assert.equal(audioCodecLabel("flac"), "FLAC");
  assert.equal(audioCodecLabel("mp3"), "MP3");
  assert.equal(sourceFactsLine({
    size: 1.5 * 1024 ** 3,
    video: { codec: "hevc", range: "hdr" },
    audio: { codec: "eac3", channels: 6 },
  }), "1.5 GB · HEVC · HDR · E-AC-3 5.1");
});

test("language lines cap each list at six codes and report the remainder", () => {
  assert.equal(sourceLanguagesLine(
    ["cs", "en", "de", "fr", "es", "it", "pl", "sk"],
    ["cs", "en", "de", "fr", "es", "it", "pl"],
    "Subtitles",
  ), "CS, EN, DE, FR, ES, IT +2 · Subtitles: CS, EN, DE, FR, ES, IT +1");
  assert.equal(sourceLanguagesLine([], ["cs"], "Titulky"), "Titulky: CS");
  assert.equal(sourceLanguagesLine([], [], "Subtitles"), undefined);
});

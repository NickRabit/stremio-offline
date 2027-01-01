import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { codecsOf, offeredFrom, parseCues, shownTexts, streamTexts, textFile, textMasterUrl, textOutputs, textPiece, type Hdr } from "./stream-texts.js";

const srt = "WEBVTT\n\n00:00:01.000 --> 00:00:03.000 line:80%\nFirst\n\n00:00:09.500 --> 00:00:10.500\nOver\nthe edge\n";
const ask = (list: unknown[], more: object = {}) => streamTexts({ list, ...more }, (id) => id === "gone" ? undefined : async () => srt)!;

test("an offer is taken only in a shape the stream can name", () => {
  const texts = ask([
    { id: "embedded:0", embedded: 0, label: 'Čeština "x"\nURI="http://evil"', language: "cze" },
    { id: "embedded:0", embedded: 1, label: "the same id" },
    { id: "addon:0", subtitleId: "gone", label: "gone" },
    { id: "addon:1", subtitleId: "s", label: "Same", sync: 900, stretch: 3 },
    { id: "addon:2", subtitleId: "s", label: "Same", sync: -2, stretch: 1.01 },
    { id: 'bad"', subtitleId: "s", label: "bad" }, null, 4,
  ], { wanted: "addon:2", delay: 2 });
  assert.deepEqual(texts.offers.map(({ id, label, language, sync, stretch }) => ({ id, label, language, sync, stretch })), [
    { id: "embedded:0", label: "Čeština x URI= http://evil", language: "cs", sync: 0, stretch: 1 },
    { id: "addon:1", label: "Same", language: undefined, sync: 0, stretch: 1 },
    { id: "addon:2", label: "Same (2)", language: undefined, sync: -2, stretch: 1.01 },
  ]);
  assert.equal(texts.wanted, "addon:2");
  for (const nothing of [undefined, null, [], "x", {}, { list: [] }]) assert.equal(streamTexts(nothing, () => undefined), undefined);
});

test("subtitles that are pictures are left out, and the chosen one with them", () => {
  const texts = ask([{ id: "embedded:0", embedded: 0, label: "a" }, { id: "embedded:1", embedded: 1, label: "b" }], { wanted: "embedded:1" });
  const offered = offeredFrom(texts, [{ index: 0, codec: "subrip" }, { index: 1, codec: "hdmv_pgs_subtitle" }])!;
  assert.deepEqual([offered.offers.map(({ id }) => id), offered.wanted], [["embedded:0"], null]);
  assert.equal(offeredFrom(texts, []), undefined);
  assert.equal(textOutputs(offered, "/d").filter((arg) => arg === "-map").length, 1);
  offered.withoutEmbedded = true;
  assert.deepEqual([textOutputs(offered, "/d"), shownTexts(offered)], [[], []]);
});

test("a line is in every piece it lasts into, in the time of the stream", () => {
  const cues = parseCues(srt);
  const text = textPiece(cues, { start: 5, end: 10 });
  assert.match(text, /^WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:0,LOCAL:00:00:00\.000\n\n00:00:09\.500 --> 00:00:10\.500\nOver\nthe edge\n\n$/);
  assert.equal(textPiece(cues, { start: 10, end: 15 }), text);
  assert.match(textPiece(cues, { start: 0, end: 5 }), /00:00:03\.000 line:80%\nFirst/);
  assert.doesNotMatch(textPiece(cues, { start: 10.5, end: 15 }), /-->/);
});

test("the files of a playback follow the list of the picture", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "texts-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const waits: number[] = [];
  let reads = 0;
  const texts = streamTexts({ wanted: "addon:0", delay: 1, list: [{ id: "embedded:2", embedded: 2, label: "In" }, { id: "addon:0", subtitleId: "s", label: "Beside" }] },
    () => async () => { reads += 1; if (reads === 1) throw new Error("away"); return "WEBVTT\n\n00:01:02.000 --> 00:01:03.000\nBeside\n"; })!;
  const file = (name: string, hdr?: Hdr) => textFile(name, texts, { directory, offset: 60, streamStart: 58 }, hdr, (one) => `${one}?airplay=g`, async (ms) => { if (ms > 1000) return new Promise(() => undefined); waits.push(ms); });
  assert.equal(await file("text-0.m3u8"), undefined);
  const list = "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:5\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:5.000000,\nseg-0-000000.m4s\n#EXTINF:5.000000,\nseg-0-000001.m4s\n";
  await writeFile(path.join(directory, "index-0.m3u8"), list);
  await writeFile(path.join(directory, "cues-2.vtt"), "WEBVTT\n\n16:41.000 --> 16:42.000\nInside\n");
  assert.equal((await file("text-0.m3u8"))!.body,
    "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:5\n#EXTINF:5.000000,\ntext-0-0.vtt?airplay=g\n#EXTINF:5.000000,\ntext-0-1.vtt?airplay=g\n");
  // 1001 s on the disk is one second after the place at 60 s, moved by the delay of one and the start at 58.
  assert.match((await file("text-0-0.vtt"))!.body, /00:00:04\.000 --> 00:00:05\.000\nInside/);
  assert.deepEqual(waits, []);
  assert.doesNotMatch((await file("text-1-1.vtt"))!.body, /-->/, "the film goes on without them");
  await file("text-1-1.vtt");
  assert.equal(reads, 1, "and the addon is left alone for a while");
  texts.loaded.clear();
  waits.length = 0;
  assert.match((await file("text-1-1.vtt"))!.body, /00:00:05\.000 --> 00:00:06\.000\nBeside/);
  await file("text-1-0.vtt");
  assert.deepEqual([reads, waits.length], [2, 1]);
  await writeFile(path.join(directory, "index-0.m3u8"), `${list}#EXT-X-ENDLIST\n`);
  await file("text-1-1.vtt");
  assert.equal(waits.length, 1);
  for (const none of ["text-2.m3u8", "text-0-2.vtt", "text-0-x.vtt", "texts.vtt"]) assert.equal(await file(none), undefined);

  const master = (await file("texts.m3u8", { range: "PQ", width: 3840, height: 1600, frameRate: 24000 / 1001 }))!.body;
  assert.match(master, /NAME="In",DEFAULT=NO,AUTOSELECT=NO,FORCED=NO,URI="text-0\.m3u8\?airplay=g"/);
  assert.match(master, /NAME="Beside",DEFAULT=YES/);
  assert.match(master, /#EXT-X-STREAM-INF:BANDWIDTH=\d+,RESOLUTION=3840x1600,FRAME-RATE=23\.976,VIDEO-RANGE=PQ,SUBTITLES="texts"\nindex-0\.m3u8\?airplay=g\n$/);
  texts.withoutEmbedded = true;
  assert.doesNotMatch((await file("texts.m3u8"))!.body, /text-0\.m3u8|VIDEO-RANGE/);
});

test("the picture and the sound are named as the header of the stream says", () => {
  const box = Buffer.from([1, 2, 0x20, 0, 0, 0, 0xb0, 0, 0, 0, 0, 0, 153, 0xf0, 0]);
  const init = (sound: string, picture = "hvc1") => Buffer.concat([Buffer.from(`${picture}....hvcC`), box, Buffer.from(sound)]);
  assert.equal(codecsOf(init("mp4a")), "hvc1.2.4.L153.B0,mp4a.40.2");
  assert.equal(codecsOf(init("ec-3..dec3")), "hvc1.2.4.L153.B0,ec-3");
  assert.equal(codecsOf(init("opus")), undefined);
  assert.equal(codecsOf(init("mp4a", "avc1")), undefined);
  assert.equal(codecsOf(Buffer.from("hvc1hvcC")), undefined);
});

test("a slow addon does not hold the picture", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "texts-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, "index-0.m3u8"), "#EXTM3U\n#EXTINF:5,\nseg-0-000000.m4s\n#EXT-X-ENDLIST\n");
  let arrive!: (text: string) => void;
  const texts = streamTexts({ list: [{ id: "addon:0", subtitleId: "s", label: "Slow" }] }, () => () => new Promise((resolve) => { arrive = resolve; }))!;
  const file = (name: string) => textFile(name, texts, { directory, offset: 0, streamStart: 0 }, undefined, undefined, async () => undefined);
  assert.ok(await file("text-0.m3u8"));
  assert.ok(arrive, "reading starts with the list");
  assert.doesNotMatch((await file("text-0-0.vtt"))!.body, /-->/);
  arrive(srt);
  await texts.loaded.get("addon:0");
  assert.match(textPiece(await texts.loaded.get("addon:0")!, { start: 0, end: 5 }), /First/);
});

test("only the address of the master list changes", () => {
  assert.equal(textMasterUrl("/api/playback/a/2/master.m3u8"), "/api/playback/a/2/texts.m3u8");
});

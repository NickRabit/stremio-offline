import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { mkdtemp, open, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { ffmpegPath, mediaChildSuspended } from "./media-tools.js";
import { PlaybackManager } from "./playback.js";
import { offeredFrom, streamTexts } from "./stream-texts.js";
import { cutPlaces, firstPicture, headerShift, pieceAt, pieceBytes, pieceFiles, shiftPiece, wholePlaylist } from "./whole-film.js";

const run = promisify(execFile);
const encoders = await run(ffmpegPath(), ["-hide_banner", "-encoders"]).then(({ stdout }) => stdout, () => "");
const needs = (encoder: string) => ({ timeout: 60_000, skip: encoders.includes(encoder) ? false : `real FFmpeg with ${encoder} is not available` });

test("a film is cut at keyframes some seconds apart and never right before its end", () => {
  assert.deepEqual(cutPlaces(30, [0, 1, 3.99, 5, 9, 9.5, 20, 29], true), [0, 3.99, 9, 20]);
  assert.deepEqual(cutPlaces(11, undefined, false), [0, 4, 8]);
  assert.deepEqual(cutPlaces(10, undefined, false), [0, 4]);
  assert.equal(cutPlaces(100, [0, 50], true), undefined, "one piece would hold up the start for too long");
  assert.equal(cutPlaces(100, [], true), undefined);
  assert.equal(cutPlaces(100, undefined, true), undefined);
  assert.deepEqual(cutPlaces(30, [0, 9, 17], false), [0, 4, 8, 12, 16], "the sound goes on after the last picture");
  for (const duration of [undefined, 0, Number.NaN, Number.POSITIVE_INFINITY, 1e9]) assert.equal(cutPlaces(duration, undefined, false), undefined);
  assert.deepEqual([0, 3.9, 3.985, 4, 7.9, 99].map((time) => pieceAt([0, 4, 8], time)), [0, 0, 1, 1, 1, 2]);
});

test("its list is finished from the start and says where to begin", () => {
  const list = wholePlaylist({ cuts: [0, 4, 9.5], end: 12, generation: 1, at: 5, asking: new Set(), turn: 0 }, (file) => `${file}?airplay=x`);
  assert.match(list, /#EXT-X-TARGETDURATION:6\n/);
  assert.match(list, /#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-START:TIME-OFFSET=5\.000,PRECISE=YES\n/);
  assert.match(list, /URI="init\.mp4\?airplay=x"\n#EXTINF:4\.000000,\npiece-0\.m4s\?airplay=x\n#EXTINF:5\.500000,\npiece-1.*\n#EXTINF:2\.500000,\npiece-2.*\n#EXT-X-ENDLIST\n$/);
  assert.doesNotMatch(wholePlaylist({ cuts: [0], end: 3, generation: 1, at: 0, asking: new Set(), turn: 0 }), /EXT-X-START/);
});

test("a piece is made of what starts inside it, once the run is past it", () => {
  const film = { cuts: [0, 4, 8, 12], end: 15 };
  const parts = [3, 4, 6.04, 7.99, 10].map((start) => ({ file: `at-${start}`, start }));
  const made = { start: 3, end: 12, ended: false, parts };
  assert.deepEqual(pieceFiles(film, 1, made), ["at-4", "at-6.04"]);
  assert.deepEqual(pieceFiles(film, 2, made), ["at-7.99", "at-10"]);
  assert.equal(pieceFiles(film, 0, made), "never");
  assert.equal(pieceFiles(film, 3, made), "later");
  assert.equal(pieceFiles(film, 2, { ...made, end: 11 }), "later");
  assert.deepEqual(pieceFiles(film, 2, { ...made, end: 11, ended: true }), ["at-7.99", "at-10"], "the film is a little shorter than it says");
  assert.equal(pieceFiles({ ...film, end: 600 }, 2, { ...made, end: 11, ended: true }), "never", "the source died");
  assert.equal(pieceFiles(film, 3, { ...made, ended: true }), "never");
  assert.equal(pieceFiles(film, 1, undefined), "later");
});

const FILM_S = 120;
const KEYS = [0, 1, 3, 6.5, 8, 13, 18.5, 20, 26, 31, 37, 42, 48, 54, 59.5, 60, 66, 72, 77, 83, 89, 95, 100.5, 106, 112, 117];

/** A film served over HTTP and a manager that plays it. */
async function cinema(t: TestContext, { copy = true, container = "mkv", wholeList = true, cap = 0 } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "whole-film-"));
  const lines = Array.from({ length: FILM_S / 2 }, (_, n) => `${n + 1}\n00:${String(Math.floor(n / 30)).padStart(2, "0")}:${String((n * 2) % 60).padStart(2, "0")},100 --> 00:${String(Math.floor(n / 30)).padStart(2, "0")}:${String((n * 2) % 60 + 1).padStart(2, "0")},500\nline ${n * 2}\n`);
  await writeFile(path.join(dir, "lines.srt"), lines.join("\n"));
  const file = path.join(dir, `film.${container}`);
  await run(ffmpegPath(), ["-v", "error", "-f", "lavfi", "-i", `testsrc=size=160x90:rate=24:duration=${FILM_S}`, "-f", "lavfi", "-i", `sine=sample_rate=48000:duration=${FILM_S}`,
    "-i", path.join(dir, "lines.srt"), "-map", "0:v", "-map", "1:a", "-map", "2:s", "-c:v", "libx264", "-preset", "ultrafast", "-bf", "2", "-g", "1000", "-sc_threshold", "0", "-pix_fmt", "yuv420p",
    "-force_key_frames", KEYS.join(","), "-c:a", "aac", "-c:s", container === "mp4" ? "mov_text" : "srt", file]);
  const { size } = await stat(file);
  const server = createServer((req, res) => {
    const [, from = "0", to] = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "") ?? [];
    const end = Math.min(to ? Number(to) : size - 1, size - 1);
    res.writeHead(req.headers.range ? 206 : 200, { "accept-ranges": "bytes", "content-length": end - Number(from) + 1, ...(req.headers.range ? { "content-range": `bytes ${from}-${end}/${size}` } : {}) });
    createReadStream(file, { start: Number(from), end }).on("error", () => res.destroy()).pipe(res);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const manager = new PlaybackManager(path.join(dir, "data")) as any;
  Object.assign(manager, { capabilitiesProbe: Promise.resolve(), capabilityState: "ready", initialBurst: true, softwareEncoder: true });
  if (cap) Object.assign(manager, { leadCapHigh: cap, leadCapLow: cap * 0.6 });
  manager.localUrl = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/film`;
  const info = { container: container === "mp4" ? "mov,mp4,m4a,3gp,3g2,mj2" : "matroska,webm", duration: FILM_S, video: { codec: "h264", pixelFormat: "yuv420p", width: 160, height: 90 }, audio: { codec: "aac" },
    audioTracks: [{ index: 0, codec: "aac", channels: 1 }], subtitleTracks: [{ index: 0, codec: container === "mp4" ? "mov_text" : "subrip" }] };
  manager.inspectPatiently = async () => ({ info });
  const spawned: number[] = [], spawnAt = manager.spawnAt.bind(manager);
  manager.spawnAt = (session: any, at: number) => { spawned.push(at); return spawnAt(session, at); };
  const texts = offeredFrom(streamTexts({ wanted: "a", list: [{ id: "a", embedded: 0, label: "Lines" }] }, () => undefined), info.subtitleTracks);
  const made = await manager.start({ url: "https://cdn.example/film" }, { h264: copy, aac: true, containers: ["mp4"], wholeList }, { startTime: 50, texts });
  t.after(async () => { await manager.stop(made.id); server.closeAllConnections(); server.close(); await rm(dir, { recursive: true, force: true }); });
  const generation = made.url.split("/").at(-2)!;
  const ask = (name: string, signal: AbortSignal = new AbortController().signal) => manager.wholeFile(made.id, generation, name, (one: string) => one, signal);
  const times = async (piece: number) => {
    const found = await ask(`piece-${piece}.m4s`);
    if (found.type !== "piece") return found.type;
    const probed = path.join(dir, `probed-${piece}.mp4`);
    const files = await Promise.all(found.files.map((name: string) => open(name)));
    const sent = [(await ask("init.mp4")).body];
    for await (const bytes of pieceBytes(files, found.shift, 1 << 16)) sent.push(bytes);
    await Promise.all(files.map((one) => one.close()));
    await writeFile(probed, Buffer.concat(sent));
    const { stdout } = await run(ffmpegPath(), ["-v", "error", "-copyts", "-i", probed, "-map", "0:v", "-c", "copy", "-f", "framecrc", "-"]);
    const pictures = stdout.split("\n").filter((line) => line.startsWith("0,")).map((line) => Number(line.split(",")[2]));
    const clock = /^#tb 0: (\d+)\/(\d+)/m.exec(stdout)!;
    return { first: Math.min(...pictures) * Number(clock[1]) / Number(clock[2]), count: pictures.length };
  };
  return { manager, made, session: manager.sessions.get(made.id), spawned, ask, times };
}

for (const [name, options] of Object.entries({ "a copied Matroska": {}, "a copied MP4": { container: "mp4" }, "a converted": { copy: false } })) {
  test(`${name} film plays from any place, in its own time and with its lines`, needs("libx264"), async (t) => {
    const { made, spawned, ask, times } = await cinema(t, options);
    assert.equal(made.whole, true);
    assert.equal(made.offset, 0);
    assert.equal(made.streamStart, undefined);
    const copied = made.mode === "remux";
    assert.equal(copied, !("copy" in options));
    const cuts = cutPlaces(FILM_S, KEYS, copied)!;
    assert.deepEqual(spawned, [50]);
    const start = pieceAt(cuts, 50);
    for (const piece of [start, start + 1, cuts.length - 1, 1, 0, 2]) {
      const found = await times(piece);
      assert.ok(typeof found === "object", `piece ${piece} is ${JSON.stringify(found)}`);
      assert.ok(Math.abs(found.first - cuts[piece]!) < 0.05, `piece ${piece} starts at ${found.first} instead of ${cuts[piece]}`);
      assert.ok(Math.abs(found.count / 24 - ((cuts[piece + 1] ?? FILM_S) - cuts[piece]!)) < 0.1, `piece ${piece} has ${found.count} pictures`);
      const { body } = await ask(`text-0-${piece}.vtt`);
      const said = [...body.matchAll(/line (\d+)/g)].map((match) => Number(match[1]));
      const expected = Array.from({ length: FILM_S / 2 }, (_, n) => n * 2).filter((at) => at + 0.1 < (cuts[piece + 1] ?? FILM_S) && at + 1.5 > cuts[piece]!);
      assert.deepEqual(said, expected, `lines of piece ${piece}`);
    }
    assert.ok(spawned.length <= 4, `started at ${spawned}`);
    assert.equal((await ask("text-0.m3u8")).body.match(/text-0-\d+\.vtt/g).length, cuts.length);
    assert.equal((await ask(`piece-${cuts.length}.m4s`)), undefined);
  });
}

test("only the piece the player stays with moves the conversion", needs("libx264"), async (t) => {
  const { session, spawned, ask } = await cinema(t);
  const passing = ["piece-0.m4s", "piece-2.m4s"].map((name) => { const left = new AbortController(); return { answer: ask(name, left.signal), left }; });
  const last = ask("piece-18.m4s");
  passing.forEach(({ left }) => left.abort());
  assert.equal((await last).type, "piece");
  assert.deepEqual(await Promise.all(passing.map(({ answer }) => answer)), [{ type: "missing" }, { type: "missing" }]);
  assert.equal(spawned.length, 2);
  // One that was waiting is heard again when the newer one goes away.
  const staying = ask("piece-0.m4s"), quick = new AbortController(), newer = ask("piece-9.m4s", quick.signal);
  await sleep(40);
  quick.abort();
  assert.equal((await staying).type, "piece");
  await newer;
  assert.equal(spawned.length, 3);
  assert.equal((await ask("piece-18.m4s")).type, "piece");
  assert.equal(spawned.length, 4);
  // One the player gives up before the move begins.
  const left = new AbortController(), given = ask("piece-0.m4s", left.signal);
  await sleep(40);
  left.abort();
  await given;
  await sleep(300);
  assert.equal(spawned.length, 4);
  // Subtitles alone never move it.
  const lines = new AbortController(), waiting = ask("text-0-0.vtt", lines.signal);
  await sleep(300);
  lines.abort();
  await waiting;
  assert.equal(spawned.length, 4);
  assert.equal(session.stopped, false);
});

test("a place that cannot be opened is not tried for ever and leaves the film where it was", needs("libx264"), async (t) => {
  const { manager, session, spawned, ask } = await cinema(t);
  const run = manager.run.bind(manager);
  manager.run = (...args: any[]) => { session.error = "refused"; return args[1] === 0 ? Promise.resolve(undefined) : run(...args); };
  assert.equal((await ask("piece-0.m4s")).type, "missing");
  assert.deepEqual(spawned, [50, 0, 0]);
  assert.equal((await ask("piece-9.m4s")).type, "piece", "the film goes on where it can");
});

test("a source that stays silent holds nobody longer than they ask", needs("libx264"), async (t) => {
  const { manager, session, ask } = await cinema(t);
  const run = manager.run.bind(manager);
  let answer = () => {};
  manager.run = (...args: any[]) => args[1] === 0 ? new Promise<void>((resolve) => { answer = resolve; }).then(() => run(...args)) : run(...args);
  const left = new AbortController(), given = ask("piece-0.m4s", left.signal);
  while (!session.restarting) await sleep(5);
  left.abort();
  assert.equal((await given).type, "missing");
  assert.equal(session.restarting, 1);
  const again = ask("piece-0.m4s");
  answer();
  assert.equal((await again).type, "piece");
});

test("a low cap never holds back the piece somebody waits for, nor lets a run through the film", { ...needs("libx264"), skip: process.platform === "win32" || needs("libx264").skip }, async (t) => {
  const { session, spawned, ask } = await cinema(t, { cap: 5 });
  for (const piece of [9, 10, 2, 3, 4, 5]) assert.equal((await ask(`piece-${piece}.m4s`)).type, "piece", `piece ${piece}`);
  assert.equal(spawned.length, 2);
  await sleep(1200);
  assert.ok(mediaChildSuspended(session.process), "held while nobody asks");
  const held = session.process;
  assert.equal((await ask("piece-18.m4s")).type, "piece");
  assert.notEqual(session.process, held);
  await sleep(300);
  assert.ok(held.exitCode !== null || held.signalCode !== null, "the held run ends too");
});

test("asking only whether a piece is there changes nothing", needs("libx264"), async (t) => {
  const { manager, made, spawned } = await cinema(t);
  const generation = made.url.split("/").at(-2)!;
  for (const name of ["piece-0.m4s", "text-0-18.vtt"]) assert.deepEqual(await manager.wholeFile(made.id, generation, name, (one: string) => one), { type: "untold" });
  await sleep(300);
  assert.equal(spawned.length, 1);
});

test("a header that differs only in what it skips is made up for in the pieces", () => {
  const box = (type: string, ...inside: Buffer[]): Buffer => { const body = Buffer.concat(inside), head = Buffer.alloc(8); head.writeUInt32BE(body.length + 8); head.write(type, 4, "latin1"); return Buffer.concat([head, body]); };
  const words = (...values: number[]) => { const made = Buffer.alloc(values.length * 4); values.forEach((value, n) => made.writeUInt32BE(value, n * 4)); return made; };
  // FFmpeg writes the longer form of every box once a run starts late in the film.
  const header = (skips: number, scale = 90_000, long = false) => box("moov", box("trak", box("tkhd", long ? words(0x1000000, 0, 0, 0, 0, 1) : words(0, 0, 0, 1)),
    box("edts", box("elst", long ? words(0x1000000, 1, 0, 0, 0, skips, 0x10000) : words(0, 1, 0, skips, 0x10000))),
    box("mdia", box("mdhd", long ? words(0x1000000, 0, 0, 0, 0, scale) : words(0, 0, 0, scale)), box("hdlr", words(0, 0), Buffer.from("vide")), box("minf", box("stbl", box("stsd", words(0, 1)))))));
  assert.deepEqual(headerShift(header(7470), header(7470)), new Map());
  assert.deepEqual(headerShift(header(11_340), header(7470)), new Map([[1, 3870]]));
  assert.equal(headerShift(header(7470), header(7470, 24_000)), undefined);
  assert.deepEqual(headerShift(header(11_340), header(7470, 90_000, true)), new Map([[1, 3870]]), "only written wider");
  const piece = (decoded: number[], ...shown: number[]) => box("moof", box("traf", box("tfhd", words(0, 1)), box("tfdt", words(0x1000000, ...decoded)), box("trun", words(0x800, shown.length, ...shown))));
  for (const [name, decoded, shown, served, own] of [
    ["far in the film", [0, 900_000], [7470, 15_000], 11_340, 7470], ["at its very start, sooner", [0, 0], [11_340, 15_000], 7470, 11_340],
    ["decoded before the start", [0xffffffff, 0xffffffff], [11_341, 15_000], 11_340, 7470],
  ] as Array<[string, number[], number[], number, number]>) {
    const bytes = piece(decoded, ...shown), before = firstPicture(header(own), bytes);
    shiftPiece(bytes, headerShift(header(served), header(own))!);
    assert.equal(firstPicture(header(served), bytes), before, name);
  }
});

test("another sound or picture gets a list of its own, and the old one goes on until it is there", needs("libx264"), async (t) => {
  const { manager, made, session, ask } = await cinema(t);
  assert.equal((await ask("piece-8.m4s")).type, "piece");
  const change = manager.track(made.id, { quality: 480, time: 70 });
  while (session.whole === undefined || session.whole.generation === 1) await sleep(5);
  assert.equal((await ask("piece-8.m4s")).type, "piece");
  const next = await change;
  assert.equal(next.whole, true);
  assert.equal(next.offset, 0);
  assert.notEqual(next.url, made.url);
  assert.match((await ask("index-0.m3u8")).body, /piece-0\.m4s/, "a late question for the old list gets that list");
  assert.equal(await manager.wholeFile(made.id, "99", "index-0.m3u8", (one: string) => one, new AbortController().signal), undefined);
});

test("a client that does not ask for it, or a film that does not say enough, gets the list that grows", needs("libx264"), async (t) => {
  const { made, ask } = await cinema(t, { wholeList: false });
  assert.equal(made.whole, undefined);
  assert.equal(made.offset, 50);
  assert.equal(await ask("index-0.m3u8"), undefined);
});

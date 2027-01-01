import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { BoxWatch, HeaderRenamer, readyInit } from "./init-segment.js";
import { ffmpegPath } from "./media-tools.js";
import { PlaybackManager, SerialOperations } from "./playback.js";

const run = promisify(execFile);
const encoders = await run(ffmpegPath(), ["-hide_banner", "-encoders"]).then(({ stdout }) => stdout, () => "");
const needs = (encoder: string) => ({ skip: encoders.includes(encoder) ? false : `real FFmpeg with ${encoder} is not available` });

const workDir = async (t: TestContext) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "conversion-copy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

const picture = ["-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=24", "-f", "lavfi", "-i", "sine=sample_rate=48000", "-t", "6", "-pix_fmt", "yuv420p"];

/** Runs the server's own conversion of `file` to its end and returns the folder it wrote. */
const convert = async (t: TestContext, dir: string, file: string, container: string, video: string) => {
  const { size } = await stat(file);
  const server = createServer((req, res) => {
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? "")?.[1] ?? 0);
    res.writeHead(req.headers.range ? 206 : 200, {
      "accept-ranges": "bytes", "content-length": size - from,
      ...(req.headers.range ? { "content-range": `bytes ${from}-${size - 1}/${size}` } : {}),
    });
    createReadStream(file, { start: from }).on("error", () => res.destroy()).pipe(res);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const manager = new PlaybackManager(path.join(dir, "data")) as any;
  manager.capabilitiesProbe = Promise.resolve();
  manager.capabilityState = "ready";
  manager.initialBurst = false;
  manager.localUrl = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/film`;
  const session: Record<string, any> = {
    id: "copied", stream: { url: "https://cdn.example/film" },
    capabilities: { h264: true, hevc: true, aac: true },
    info: { container, duration: 6, video: { codec: video, pixelFormat: "yuv420p" }, audio: { codec: "aac" },
      audioTracks: [{ index: 0, codec: "aac" }], subtitleTracks: [] },
    mode: "remux", generation: 0, offset: 0, hardware: false, audioTrack: 0, subtitleTrack: null,
    requestedQuality: null, limit: null, quality: null, startedAt: Date.now(), lastAccess: Date.now(),
    operations: new SerialOperations(), stopped: false, claimed: true,
  };
  manager.sessions.set(session.id, session);
  t.after(() => manager.stop(session.id));
  await manager.spawnAt(session, 0);
  const child = session.process;
  if (child && child.exitCode === null && child.signalCode === null) await once(child, "exit");
  return { directory: session.directory as string, exitCode: child?.exitCode };
};

test("a transport stream with AAC in ADTS is copied to its end", needs("libx264"), async (t) => {
  const dir = await workDir(t);
  const file = path.join(dir, "film.ts");
  await run(ffmpegPath(), [...picture, "-c:v", "libx264", "-preset", "ultrafast", "-g", "48", "-c:a", "aac", "-f", "mpegts", file]);
  const { directory, exitCode } = await convert(t, dir, file, "mpegts", "h264");
  assert.equal(exitCode, 0);
  const playlist = await readFile(path.join(directory, "index-0.m3u8"), "utf8");
  const seconds = [...playlist.matchAll(/#EXTINF:([\d.]+)/g)].reduce((sum, match) => sum + Number(match[1]), 0);
  assert.ok(seconds > 5.5, `only ${seconds} s were written`);
});

test("an MP4 that marks its disposable pictures is handed over without an empty table of them", needs("libx265"), async (t) => {
  const dir = await workDir(t);
  const file = path.join(dir, "film.mp4");
  await run(ffmpegPath(), [...picture, "-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "log-level=error:keyint=48", "-tag:v", "hev1", "-c:a", "aac", file]);
  assert.ok((await readFile(file)).includes("sdtp"), "the source has to carry the table");
  const { directory, exitCode } = await convert(t, dir, file, "mov,mp4,m4a,3gp,3g2,mj2", "hevc");
  assert.equal(exitCode, 0);
  const init = await readFile(path.join(directory, "init.mp4"));
  assert.ok(init.includes("hvc1"));
  assert.equal(init.includes("sdtp"), false);
});

const pictures = async (file: string) => {
  const { stdout } = await run(ffmpegPath(), ["-v", "error", "-i", file, "-map", "0:v:0", "-fps_mode", "passthrough", "-f", "framemd5", "-"]);
  return stdout.split("\n").filter((line) => line && !line.startsWith("#")).map((line) => line.split(",").at(-1)!.trim());
};

/** The second half of this film has other picture parameters (x265 `signhide`) under the same number, as
 *  encoders that tune them for each scene write. FFmpeg 9.1 leaves them out of a copy named `hvc1`. */
test("a film that changes its picture parameters on the way is copied with all of them", needs("aac"), async (t) => {
  const dir = await workDir(t);
  const file = fileURLToPath(new URL("../test-fixtures/hevc-changing-parameters.mkv", import.meta.url));
  const { directory, exitCode } = await convert(t, dir, file, "matroska,webm", "hevc");
  assert.equal(exitCode, 0);
  const original = await pictures(file);
  assert.ok(original.length > 70, `only ${original.length} pictures in the source`);
  assert.deepEqual(await pictures(path.join(directory, "index-0.m3u8")), original);
  const init = await readFile(path.join(directory, "init.mp4"));
  assert.ok(init.includes("hvc1"), "Safari plays HEVC only under this name");
  assert.equal(init.includes("hev1"), false);
});

const box = (type: string, ...content: Buffer[]) => {
  const body = Buffer.concat(content);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8);
  head.write(type, 4, "latin1");
  return Buffer.concat([head, body]);
};
const initWith = (table: Buffer) => Buffer.concat([
  box("ftyp", Buffer.from("iso5")),
  box("moov", box("mvhd", Buffer.alloc(100)), box("trak", box("tkhd", Buffer.alloc(84)),
    box("mdia", box("mdhd", Buffer.alloc(24)), box("minf", box("stbl", box("stsd", Buffer.from("sdtp")), table, box("stco", Buffer.alloc(8))))))),
]);

test("only an empty sample table is hidden, and nothing else in the file moves", async (t) => {
  const file = path.join(await workDir(t), "init.mp4");
  const empty = box("sdtp", Buffer.alloc(4));
  await writeFile(file, initWith(empty));
  await readyInit(file);
  assert.deepEqual(await readFile(file), initWith(box("free", Buffer.alloc(4))));

  const filled = initWith(box("sdtp", Buffer.alloc(9)));
  await writeFile(file, filled);
  await readyInit(file);
  assert.deepEqual(await readFile(file), filled);

  for (const broken of [Buffer.from("init"), initWith(empty).subarray(0, 150), Buffer.alloc(64)]) {
    await writeFile(file, broken);
    await readyInit(file);
    assert.deepEqual(await readFile(file), broken);
  }
  await assert.rejects(readyInit(path.join(path.dirname(file), "missing.mp4")), { code: "ENOENT" });
});

test("a conversion hides the empty table before its address is handed over", { skip: process.platform === "win32" ? "Windows cannot run a script as the FFmpeg binary" : false }, async (t) => {
  const dir = await workDir(t);
  const fake = path.join(dir, "ffmpeg");
  const file = path.join(dir, "film.mp4");
  await writeFile(file, "film");
  await writeFile(fake, `#!/usr/bin/env node
const fs = require("fs"), path = require("path");
const write = (name, data) => fs.writeFileSync(path.join(path.dirname(process.argv.at(-1)), name), data);
write("init.mp4", Buffer.from("${initWith(box("sdtp", Buffer.alloc(4))).toString("base64")}", "base64"));
write("seg-0-000000.m4s", "segment");
write("index-0.m3u8", '#EXTM3U\\n#EXT-X-MAP:URI="init.mp4"\\n#EXTINF:6,\\nseg-0-000000.m4s\\n#EXT-X-ENDLIST\\n');
`);
  await chmod(fake, 0o755);
  const before = process.env.FFMPEG_PATH;
  process.env.FFMPEG_PATH = fake;
  t.after(() => { if (before === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = before; });
  const { directory } = await convert(t, dir, file, "mov,mp4,m4a,3gp,3g2,mj2", "hevc");
  assert.deepEqual(await readFile(path.join(directory, "init.mp4")), initWith(box("free", Buffer.alloc(4))));
});

test("a header sent in pieces is renamed and nothing else changes", () => {
  const entry = (name: string) => box(name, Buffer.from("description hev1"));
  const film = (name: string) => Buffer.concat([
    box("ftyp", Buffer.from("iso5")),
    box("moov", box("mvhd", Buffer.alloc(20)), box("trak", box("mdia", box("minf", box("stbl", box("stsd", Buffer.from([0, 0, 0, 0, 0, 0, 0, 2]), entry("mp4a"), entry(name))))))),
    box("moof", Buffer.from("hev1")), box("mdat", Buffer.from("hev1 pictures")),
  ]);
  for (const size of [1, 7, 64, 10_000]) {
    const header = new HeaderRenamer();
    const sent: Buffer[] = [];
    const source = film("hev1");
    for (let at = 0; at < source.length; at += size) sent.push(Buffer.from(header.push(source.subarray(at, at + size))));
    sent.push(header.rest());
    assert.deepEqual(Buffer.concat(sent), film("hvc1"), `pieces of ${size}`);
  }
  for (const other of [Buffer.from("converted"), film("avc1"), film("hev1").subarray(0, 40), Buffer.alloc(0)]) {
    const header = new HeaderRenamer();
    assert.deepEqual(Buffer.concat([header.push(other), header.rest()]), other);
  }
});

test("a part without its size is noticed in any pieces, and nothing else is", () => {
  const box = (type: string, body: number, size = body + 8) => {
    const bytes = Buffer.alloc(body + 8);
    bytes.writeUInt32BE(size, 0);
    bytes.write(type, 4, "latin1");
    return bytes;
  };
  const wide = Buffer.concat([box("mdat", 8, 1), Buffer.alloc(40)]);
  wide.writeBigUInt64BE(56n, 8);
  const head = [box("ftyp", 20), box("moov", 300), box("moof", 90), box("mdat", 500), wide, box("moof", 90)];
  const broken = (film: Buffer, size: number) => {
    const watch = new BoxWatch();
    for (let at = 0; at < film.length; at += size) if (watch.broken(film.subarray(at, at + size))) return true;
    return false;
  };
  for (const size of [1, 7, 8, 64, 10_000]) {
    assert.equal(broken(Buffer.concat([...head, box("mdat", 70)]), size), false, `whole in pieces of ${size}`);
    assert.equal(broken(Buffer.concat([...head, box("mdat", 70), box("moof", 90, 0), box("mdat", 70)]), size), true, `broken in pieces of ${size}`);
    assert.equal(broken(Buffer.from("converted film that is no MP4 at all"), size), false);
  }
});

// Runs inside the container of the test server: node meter.mjs OUT.jsonl
// Every 200 ms: processor time and bytes of the server and of every FFmpeg it starts, and the size of its playback folder.
import { readdirSync, readFileSync, statSync, appendFileSync } from "node:fs";
import path from "node:path";
const out = process.argv[2], ROOT = "/data/playback", TICK = 100;
const read = (file) => { try { return readFileSync(file, "utf8"); } catch { return ""; } };
const facts = (pid) => {
  const stat = read(`/proc/${pid}/stat`), io = read(`/proc/${pid}/io`);
  if (!stat) return;
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  const of = (name) => Number(new RegExp(`^${name}: (\\d+)`, "m").exec(io)?.[1] ?? 0);
  return { cpu: (Number(rest[11]) + Number(rest[12])) / TICK, read: of("rchar"), wrote: of("wchar") };
};
const size = (dir) => {
  let sum = 0;
  try { for (const one of readdirSync(dir, { withFileTypes: true })) { const file = path.join(dir, one.name); sum += one.isDirectory() ? size(file) : statSync(file, { throwIfNoEntry: false })?.size ?? 0; } } catch { /* gone meanwhile */ }
  return sum;
};
const net = () => { const line = read("/proc/net/dev").split("\n").find((one) => one.includes("eth0"))?.split(":")[1].trim().split(/\s+/).map(Number) ?? []; return { in: line[0], out: line[8] }; };
setInterval(() => {
  const kids = {};
  let server;
  for (const pid of readdirSync("/proc").filter((one) => /^\d+$/.test(one))) {
    const args = read(`/proc/${pid}/cmdline`).split("\0");
    const name = path.basename(args[0] ?? "");
    if (name === "node" && args[1]?.endsWith("server/dist/index.js")) server = facts(pid);
    if (name !== "ffmpeg" && name !== "ffprobe") continue;
    const after = (flag) => args[args.indexOf(flag) + 1];
    const work = name === "ffprobe" ? "probe" : args.includes("hls") ? `video ${after("-c:v")}, audio ${after("-c:a")}` : args.includes("-c:s") ? "subtitles" : "other";
    kids[pid] = { work, ...facts(pid) };
  }
  appendFileSync(out, JSON.stringify({ t: Date.now(), server, kids, temp: size(ROOT), net: net() }) + "\n");
}, 200);

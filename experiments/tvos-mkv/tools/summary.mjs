// node summary.mjs SERIES.jsonl METER.jsonl [RESULTS.csv] : what a series of bench came to, joined with the load of the server.
import { readFileSync, writeFileSync } from "node:fs";
const lines = (file) => readFileSync(file, "utf8").trim().split("\n").map((one) => JSON.parse(one));
const [series, meter, csv] = [lines(process.argv[2]), lines(process.argv[3]), process.argv[4]];
const at = (sorted, share) => sorted[Math.min(sorted.length - 1, Math.ceil(share * sorted.length) - 1)];
const spread = (values) => { const sorted = [...values].sort((a, b) => a - b); return sorted.length ? `median ${Math.round(at(sorted, 0.5))}  p95 ${Math.round(at(sorted, 0.95))}  max ${Math.round(sorted.at(-1))}  n ${sorted.length}` : "nothing"; };
const load = (from, to) => {
  const seen = meter.filter((one) => one.t >= from - 250 && one.t <= to + 1200);
  const kids = {};
  const ours = seen.filter((one) => one.t <= to);
  // The next run starts within a second; what it starts is not ours.
  for (const one of seen) for (const [pid, kid] of Object.entries(one.kids)) if (kids[pid] || one.t <= to) kids[pid] = kid;
  const by = {};
  for (const { work, cpu, wrote, read } of Object.values(kids)) { const sum = by[work] ??= { runs: 0, cpu: 0, wrote: 0, read: 0 }; sum.runs += 1; sum.cpu += cpu; sum.wrote += wrote; sum.read += read; }
  const [first, last] = [seen[0], ours.at(-1)];
  return { by, node: last.server.cpu - first.server.cpu, temp: Math.max(...ours.map((one) => one.temp)), out: last.net.out - first.net.out, left: seen.find((one) => one.t > to + 400)?.temp ?? last.temp };
};
const rows = [], groups = new Map();
let start;
for (const one of series) {
  if (one.kind === "start") start = one;
  const key = `${one.route.padEnd(9)} ${one.file}`;
  const group = groups.get(key) ?? groups.set(key, { starts: [], seeks: [], watches: [] }).get(key);
  if (one.kind === "start") group.starts.push(one);
  if (one.kind === "seek") group.seeks.push(one);
  if (one.kind === "watch") group.watches.push({ ...one, start });
  if (one.kind === "close" && group.watches.at(-1)?.start === start) group.watches.at(-1).load = load(start.t, one.t);
  if (one.kind !== "close") rows.push({ ...one, how: start.how, copy: start.copy, mode: start.mode });
}
const MB = (bytes) => (bytes / 1e6).toFixed(0) + " MB";
for (const [key, { starts, seeks, watches }] of groups) {
  const first = starts[0];
  console.log(`\n${key}   ${first.owner} ${first.mode} ${first.how} ${first.copy}`);
  console.log("  first frame ms:", spread(starts.filter((one) => one.ms !== null).map((one) => one.ms)), " missing", starts.filter((one) => one.ms === null).length, " started elsewhere than at 0:", starts.filter((one) => one.off > 1000).map((one) => (one.off / 1000).toFixed(0) + " s").join(", ") || "none");
  console.log("  move ms:       ", spread(seeks.filter((one) => one.ms !== null).map((one) => one.ms)), " missing", seeks.filter((one) => one.ms === null).length);
  for (const one of watches) {
    console.log(`  watched ${one.seconds} s: frames ${one.shown}, missed ${one.missed}, longest pause ${Math.round(one.longest_ms)} ms, client cpu ${one.cpu.toFixed(1)} s, client peak ${Math.round(one.peak_mb)} MB`);
    if (one.load) console.log(`    server cpu ${one.load.node.toFixed(1)} s + ${Object.entries(one.load.by).map(([work, sum]) => `${work}: ${sum.runs}x ${sum.cpu.toFixed(1)} s, wrote ${MB(sum.wrote)}`).join("; ") || "no FFmpeg"}; folder peak ${MB(one.load.temp)}, left ${MB(one.load.left)}; sent to the player ${MB(one.load.out)}`);
  }
}
if (csv) {
  const head = readFileSync(csv, "utf8").split("\n")[0].split(","), facts = JSON.parse(process.env.RUN_FACTS ?? "{}");
  const body = rows.map((one, number) => {
    const copy = one.copy && one.copy !== "null" ? JSON.parse(one.copy) : undefined, own = one.owner === "candidate";
    const watch = one.kind === "watch" ? [...groups.values()].flatMap((group) => group.watches).find((two) => two.t === one.t && two.run === one.run && two.file === one.file && two.route === one.route) : undefined;
    const ffmpeg = Object.values(watch?.load?.by ?? {});
    const known = { ...facts, run_id: number + 1, fixture: one.file, route: one.route, cache: one.kind === "start" && one.run === 1 ? "first of process" : "warm",
      video_action: own || one.mode === "direct" ? "untouched" : copy?.video ? "copy" : "encode", audio_action: own ? one.how.split("/").at(-1) : one.mode === "direct" ? "untouched" : copy?.audio ? "copy" : "encode",
      start_ms: one.kind === "start" ? one.ms ?? "missing" : "", seek_target_s: one.kind === "seek" ? one.to.toFixed(1) : one.kind === "start" ? 0 : "", seek_ms: one.kind === "seek" ? one.ms ?? "missing" : "", error_ms: one.off ?? "",
      dropped_frames: one.missed ?? "", stall_ms: one.longest_ms ?? "", client_cpu_s: one.cpu ?? "", peak_rss_mb: one.peak_mb ?? "",
      server_cpu_s: watch?.load ? watch.load.node + ffmpeg.reduce((sum, two) => sum + two.cpu, 0) : "", write_bytes: watch?.load ? ffmpeg.reduce((sum, two) => sum + two.wrote, 0) : "", peak_temp_bytes: watch?.load?.temp ?? "", network_bytes: watch?.load?.out ?? "",
      fallback_count: one.route === "candidate" && !own ? 1 : 0, result: one.ms === null ? "missing" : one.kind === "start" && one.off > 1000 ? "wrong place" : "ok" };
    return head.map((name) => { const value = known[name] ?? ""; return typeof value === "number" && !Number.isInteger(value) ? value.toFixed(1) : String(value).replaceAll(",", ";"); }).join(",");
  });
  writeFileSync(csv, [head.join(","), ...body].join("\n") + "\n");
}

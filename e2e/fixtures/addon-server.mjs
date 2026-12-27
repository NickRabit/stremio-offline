// A Stremio addon that answers from memory, so the end-to-end tests never reach
// the internet and always get the same catalog back.
import { execFile, execFileSync } from "node:child_process";
import os from "node:os";
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const port = Number(process.env.ADDON_PORT ?? 8098);
const here = path.dirname(fileURLToPath(import.meta.url));
const videoFile = path.join(here, "media", "sample.mp4");
const browserVideo = path.join(os.tmpdir(), `stremio-e2e-${process.pid}.webm`);
execFileSync("ffmpeg", ["-v", "error", "-i", videoFile, "-c:v", "libvpx-vp9", "-c:a", "libopus", "-y", browserVideo]);
// The same clip looped to a minute: a journey that switches to it and keeps working in the
// player must not race the two-second original to its end, which closes the player.
const longBrowserVideo = path.join(os.tmpdir(), `stremio-e2e-long-${process.pid}.webm`);
const longBrowserVideoReady = promisify(execFile)("ffmpeg", ["-v", "error", "-stream_loop", "29", "-i", browserVideo, "-c", "copy", "-y", longBrowserVideo])
  .then(() => longBrowserVideo);
longBrowserVideoReady.catch(() => undefined);
const travelVideo = path.join(os.tmpdir(), `stremio-e2e-travel-${process.pid}.mp4`);
// Matroska: the browser cannot play it as it is, so the server has to convert it -- the lead cap
// only acts on a conversion.
const leadCapVideo = path.join(os.tmpdir(), `stremio-e2e-lead-cap-${process.pid}.mkv`);
const execFileAsync = promisify(execFile);
let travelVideoReady;
let leadCapVideoReady;

const prepareTravelVideo = () => {
  travelVideoReady ??= execFileAsync("ffmpeg", [
    "-v", "error",
    "-stream_loop", "119",
    "-i", videoFile,
    "-t", "61",
    "-vf", "scale=-2:480",
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-crf", "30",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-b:a", "64k",
    "-movflags", "+faststart",
    "-y", travelVideo,
  ]).then(() => travelVideo);
  return travelVideoReady;
};

const prepareLeadCapVideo = () => {
  leadCapVideoReady ??= execFileAsync("ffmpeg", [
    "-v", "error",
    "-stream_loop", "59",
    "-i", videoFile,
    "-t", "120",
    "-c", "copy",
    "-y", leadCapVideo,
  ]).then(() => leadCapVideo);
  return leadCapVideoReady;
};

export const TRAVEL_VIDEO_ID = "tt-e2e-travel-episode";
export const TRAVEL_SOURCE_SECRET = "travel-signed-source-canary";
export const PROVIDER_PRIORITY_VIDEO_ID = "tt-e2e-provider-priority-episode";
export const PROVIDER_PRIORITY_SOURCE_SECRET = "provider-priority-signed-source-canary";

export const MOVIE = {
  id: "tt-e2e-movie",
  type: "movie",
  name: "Zkušební film",
  poster: `http://127.0.0.1:${port}/poster.svg`,
  background: `http://127.0.0.1:${port}/poster.svg`,
  description: "Film, který existuje jen pro testy.",
  releaseInfo: "2024",
  genres: ["Drama"],
};

export const SERIES = {
  id: "tt-e2e-series",
  type: "series",
  name: "Zkušební seriál",
  poster: `http://127.0.0.1:${port}/poster.svg`,
  description: "Seriál, který existuje jen pro testy.",
  releaseInfo: "2023",
  genres: ["Komedie"],
  videos: [
    { id: "tt-e2e-series:1:1", season: 1, episode: 1, title: "První díl", overview: "V prvním dílu se všichni seznámí.", released: "2023-01-01T00:00:00.000Z" },
    { id: "tt-e2e-series:1:2", season: 1, episode: 2, title: "Druhý díl", overview: "Ve druhém dílu se všichni pohádají.", released: "2023-01-08T00:00:00.000Z" },
    { id: "tt-e2e-series:2:1", season: 2, episode: 1, title: "Nová série", overview: "Nová série začíná jinde.", released: "2024-01-01T00:00:00.000Z" },
  ],
};

// Known by its id alone, as a title an NFO file names. It is in no catalogue and no search
// finds it, so nothing but that id can lead to it.
const NFO_MOVIE = {
  id: "tt9900001",
  type: "movie",
  name: "Film poznaný ze souboru",
  poster: `http://127.0.0.1:${port}/poster.svg`,
  description: "Film, který zná jen soubor NFO.",
  releaseInfo: "2011",
  genres: ["Drama"],
};

// Asked for by its id alone too, so no other journey has its sources read and remembered first.
export const GAPS_SERIES = {
  id: "tt-e2e-gaps",
  type: "series",
  name: "Seriál s mezerami",
  poster: `http://127.0.0.1:${port}/poster.svg`,
  description: "Seriál, kterému v knihovně chybějí díly.",
  releaseInfo: "2020",
  genres: ["Komedie"],
  videos: [
    { id: "tt-e2e-gaps:1:1", season: 1, episode: 1, title: "První díl", released: "2020-01-01T00:00:00.000Z" },
    { id: "tt-e2e-gaps:1:2", season: 1, episode: 2, title: "Druhý díl", released: "2020-01-08T00:00:00.000Z" },
    { id: "tt-e2e-gaps:2:1", season: 2, episode: 1, title: "Nová série", released: "2021-01-01T00:00:00.000Z" },
  ],
};

const MANIFEST = {
  // The library may bind a title automatically only from Cinemeta or from TMDB, and the
  // test stack has no TMDB key. The fixture names itself as Cinemeta so the scan and the
  // identity search have a trusted provider to ask, exactly as a real install would.
  id: "com.linvo.cinemeta",
  version: "1.0.0",
  name: "E2E doplněk",
  description: "Zkušební doplněk pro automatické testy.",
  resources: ["catalog", "meta", "stream"],
  types: ["movie", "series"],
  idPrefixes: ["tt-e2e", "tt99"],
  catalogs: [
    { type: "movie", id: "e2e-movies", name: "Filmy", extra: [{ name: "search" }, { name: "genre", options: ["Drama", "Akce"] }] },
    { type: "series", id: "e2e-series", name: "Seriály", extra: [{ name: "search" }] },
  ],
};

const SECONDARY_PROVIDER = "e2e.secondary.source";
const SECONDARY_MANIFEST = {
  id: SECONDARY_PROVIDER,
  version: "1.0.0",
  name: MANIFEST.name,
  description: MANIFEST.description,
  resources: ["stream"],
  types: ["series"],
  idPrefixes: ["tt-e2e"],
};

// Two sizes and two languages, so ordering and the language filter have something
// to actually order and filter.
const streamsFor = (id, provider = MANIFEST.id) => id === TRAVEL_VIDEO_ID ? [{
  name: "Travel 720p",
  title: `English \u{1F1EC}\u{1F1E7} 720p\nSRCSEL Travel fixture`,
  url: `http://127.0.0.1:${port}/travel-video.mp4?token=${TRAVEL_SOURCE_SECRET}`,
  behaviorHints: { filename: "SRCSEL Travel fixture S01E01.mp4", videoSize: 12_000_000 },
}] : id === PROVIDER_PRIORITY_VIDEO_ID ? [{
  name: "Provider priority 480p",
  title: `English \u{1F1EC}\u{1F1E7} 480p\nSRCSEL Provider priority fixture`,
  url: `http://127.0.0.1:${port}/travel-video.mp4?token=${PROVIDER_PRIORITY_SOURCE_SECRET}`,
  behaviorHints: { filename: "SRCSEL Provider priority fixture S01E01.mp4", videoSize: 12_000_000 },
}] : id === "tt-e2e-proxy" ? [{
  name: "Proxy fixture", title: "Movie query-canary", url: `http://127.0.0.1:${port}/proxy-fixture.mp4?token=query-canary`,
  behaviorHints: { proxyHeaders: { request: { Authorization: "Bearer header-canary" } } },
  subtitles: [{ url: `http://127.0.0.1:${port}/proxy-subtitle?token=subtitle-canary`, lang: "cs" }],
  extra: { url: "https://unknown-canary.test/secret" },
}] : id.startsWith(`${GAPS_SERIES.id}:`) ? [{
  name: "Episode 480p",
  title: `Czech \u{1F1E8}\u{1F1FF} 480p\n${id}`,
  url: `http://127.0.0.1:${port}/travel-video.mp4?episode=${encodeURIComponent(id)}`,
  behaviorHints: { filename: `Episode ${id.replace(/^.*:(\d+):(\d+)$/, (_, season, episode) => `S${season.padStart(2, "0")}E${episode.padStart(2, "0")}`)}.mp4`, videoSize: 12_000_000 },
}] : proxyMode === "browser" ? [{ name: "E2E WebM", url: `http://127.0.0.1:${port}/browser-video.webm` }]
  : proxyMode === "leadcap" ? [{ name: "E2E lead cap", url: `http://127.0.0.1:${port}/leadcap-video.mkv` }]
  : proxyMode === "browser-long" ? [{ name: "E2E WebM", url: `http://127.0.0.1:${port}/browser-video-long.webm` }]
  : proxyMode === "browser-pair" ? [
    { name: "E2E WebM", url: `http://127.0.0.1:${port}/browser-video-long.webm` },
    { name: "E2E WebM copy", url: `http://127.0.0.1:${port}/browser-video-long.webm?copy=1` },
  ] : [
  { name: provider === SECONDARY_PROVIDER ? "E2E secondary 1080p" : "E2E 1080p", title: `Czech \u{1F1E8}\u{1F1FF} 2.4 GB\n${id}`, url: `http://127.0.0.1:${port}/video/${encodeURIComponent(id)}.mp4${provider === SECONDARY_PROVIDER ? "?provider=secondary" : ""}` },
  { name: provider === SECONDARY_PROVIDER ? "E2E secondary 720p" : "E2E 720p", title: `English \u{1F1EC}\u{1F1E7} 900 MB\n${id}`, url: `http://127.0.0.1:${port}/video/${encodeURIComponent(id)}.mp4${provider === SECONDARY_PROVIDER ? "?provider=secondary" : ""}` },
];

const POSTER = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450" viewBox="0 0 300 450">
  <rect width="300" height="450" fill="#1b2330"/><text x="150" y="230" fill="#ff5b38" font-size="28" text-anchor="middle">E2E</text></svg>`;

const json = (res, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*", "content-length": Buffer.byteLength(payload) });
  res.end(payload);
};

// The catalog id may be followed by an extras segment, e.g. catalog/movie/id/search=x.json
const route = (pathname) => decodeURIComponent(pathname).replace(/\.json$/, "").split("/").filter(Boolean);

async function serveVideo(req, res, file = videoFile) {
  let info;
  try { info = await stat(file); }
  catch { res.writeHead(404).end(); return; }

  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  const headers = { "content-type": file.endsWith(".webm") ? "video/webm" : file.endsWith(".mkv") ? "video/x-matroska" : "video/mp4", "accept-ranges": "bytes" };
  if (!range) {
    res.writeHead(200, { ...headers, "content-length": info.size });
    return req.method === "HEAD" ? res.end() : createReadStream(file).pipe(res);
  }
  const start = range[1] ? Number(range[1]) : 0;
  const end = range[2] ? Number(range[2]) : info.size - 1;
  res.writeHead(206, { ...headers, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${info.size}` });
  return req.method === "HEAD" ? res.end() : createReadStream(file, { start, end }).pipe(res);
}

let proxyMode = "video";
// How many times the source was actually asked for the film, which is what the cache is about.
let mediaRequests = 0;
const sourceRequests = [];
let forcedSourceFailure;
// A test can slow the poster down, so the write a tile waits for lands after the listing that
// named the picture it replaces.
let posterDelayMs = 0;
const catalogDelays = new Map();
const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
  const parts = route(pathname);

  if (pathname === "/browser-video.webm") return void serveVideo(req, res, browserVideo);
  if (pathname === "/browser-video-long.webm") return void serveVideo(req, res, await longBrowserVideoReady);
  if (pathname === "/leadcap-video.mkv") {
    try {
      return void serveVideo(req, res, await prepareLeadCapVideo());
    } catch {
      res.writeHead(500, { "content-type": "text/plain" });
      return res.end("lead cap fixture media could not be generated");
    }
  }
  if (pathname === "/travel-video.mp4") {
    try {
      return void serveVideo(req, res, await prepareTravelVideo());
    } catch {
      res.writeHead(500, { "content-type": "text/plain" });
      return res.end("travel fixture media could not be generated");
    }
  }
  if (pathname === "/proxy-control") { proxyMode = searchParams.get("mode") ?? "video"; if (searchParams.get("reset")) mediaRequests = 0; return json(res, { ok: true, requests: mediaRequests }); }
  if (pathname === "/proxy-requests") return json(res, { requests: mediaRequests });
  if (pathname === "/source-control") {
    if (searchParams.get("reset")) sourceRequests.length = 0;
    if (searchParams.has("fail")) {
      const provider = searchParams.get("fail");
      const id = searchParams.get("id");
      forcedSourceFailure = provider && provider !== "none" && id ? { provider, id } : undefined;
    }
    return json(res, { ok: true, requests: sourceRequests, failure: forcedSourceFailure ?? null });
  }
  if (pathname === "/source-requests") return json(res, { requests: sourceRequests, failure: forcedSourceFailure ?? null });
  if (pathname === "/proxy-subtitle") { res.writeHead(200, { "content-type": "text/vtt" }); return res.end("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n"); }
  if (pathname === "/proxy-fixture.mp4") {
    if (req.headers.authorization !== "Bearer header-canary") return res.writeHead(403).end("header-canary");
    mediaRequests += 1;
    // A host that drops the connection once, the way the real ones do on a big file.
    if (proxyMode === "drop-once") { proxyMode = "video"; return void req.socket.destroy(); }
    // Takes the request and never answers, the way a host that has had enough behaves.
    if (proxyMode === "hang") return;
    // Hands over the first few bytes and then cuts the stream, which is the common one.
    if (proxyMode === "cut-once") {
      proxyMode = "video";
      const info = await stat(videoFile).catch(() => undefined);
      if (!info) return void res.writeHead(404).end();
      const asked = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
      const start = asked?.[1] ? Number(asked[1]) : 0;
      const end = Math.min(asked?.[2] ? Number(asked[2]) : info.size - 1, info.size - 1);
      res.writeHead(asked ? 206 : 200, {
        "content-type": "video/mp4", "accept-ranges": "bytes", "content-length": end - start + 1,
        ...(asked ? { "content-range": `bytes ${start}-${end}/${info.size}` } : {}),
      });
      createReadStream(videoFile, { start, end: Math.min(start + 15, end) }).pipe(res, { end: false });
      return void setTimeout(() => req.socket.destroy(), 30);
    }
    if (proxyMode === "video") return void serveVideo(req, res);
    if (proxyMode === "head") { res.writeHead(req.method === "HEAD" ? 200 : 405); return res.end(); }
    if (proxyMode === "playlist") {
      res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
      return res.end('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="/proxy-key"\n#EXT-X-MAP:URI="/proxy-init"\n#EXTINF:2,query-canary\n/proxy-segment\n');
    }
    const status = Number(proxyMode);
    res.writeHead(status, {
      "content-type": "application/octet-stream", "cache-control": "public, max-age=3600",
      "set-cookie": "provider-canary=secret", "link": "<https://provider-canary.test/secret>",
      "www-authenticate": "Bearer provider-canary",
      ...(status === 416 ? { "content-range": "bytes */123" } : {}),
      ...(status === 302 ? { location: "/proxy-fixture?status=403" } : {}),
    });
    return res.end(status === 200 ? "media" : "provider-canary-secret");
  }
  if (["/proxy-key", "/proxy-init", "/proxy-segment"].includes(pathname)) {
    res.writeHead(req.headers.authorization === "Bearer header-canary" ? 200 : 403);
    return res.end("media");
  }
  if (pathname === "/proxy-playlist.m3u8") {
    res.writeHead(200, { "content-type": "application/vnd.apple.mpegurl" });
    return res.end('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://cdn.test/key"\nsegment.ts\nhttps://cdn.test/segment.ts\n');
  }
  if (pathname === "/proxy-fixture") {
    const status = searchParams.has("head") && req.method !== "HEAD" ? 405 : Number(searchParams.get("status") ?? 200);
    res.writeHead(status, {
      "content-type": "application/octet-stream", "cache-control": "public, max-age=3600",
      "set-cookie": "provider-canary=secret", "link": "<https://provider-canary.test/secret>",
      "www-authenticate": "Bearer provider-canary",
      ...(status === 416 ? { "content-range": "bytes */123" } : {}),
      ...(status === 302 ? { location: "/proxy-fixture?status=403" } : {}),
    });
    return res.end(status === 200 ? req.method : "provider-canary-secret");
  }
  if (pathname === "/manifest.json") return json(res, MANIFEST);
  if (pathname === "/secondary/manifest.json") return json(res, SECONDARY_MANIFEST);
  if (pathname === "/poster-delay") { posterDelayMs = Math.max(0, Number(searchParams.get("ms")) || 0); res.writeHead(204); return res.end(); }
  if (pathname === "/catalog-delay") {
    const catalog = searchParams.get("catalog") ?? "";
    const delay = Math.max(0, Number(searchParams.get("ms")) || 0);
    if (delay) catalogDelays.set(catalog, delay); else catalogDelays.delete(catalog);
    res.writeHead(204);
    return res.end();
  }
  if (pathname === "/poster.svg") {
    if (posterDelayMs) await new Promise((resolve) => setTimeout(resolve, posterDelayMs));
    res.writeHead(200, { "content-type": "image/svg+xml" });
    return res.end(POSTER);
  }
  if (parts[0] === "video") return void serveVideo(req, res);
  // Lets a test make an addon call fail without stopping the whole fixture.
  if (pathname === "/boom.json") { res.writeHead(500, { "content-type": "application/json" }); return res.end('{"error":"rozbito"}'); }

  const provider = parts[0] === "secondary" ? SECONDARY_PROVIDER : MANIFEST.id;
  const [resource, type, id, extras] = provider === SECONDARY_PROVIDER ? parts.slice(1) : parts;
  const extra = new URLSearchParams((extras ?? "").replaceAll("&amp;", "&"));
  const search = (extra.get("search") ?? searchParams.get("search") ?? "").toLowerCase();
  const genre = extra.get("genre") ?? searchParams.get("genre") ?? "";

  if (resource === "catalog") {
    const delay = catalogDelays.get(id) ?? 0;
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    const metas = [MOVIE, SERIES]
      .filter((meta) => meta.type === type)
      .filter((meta) => !search || meta.name.toLowerCase().includes(search))
      .filter((meta) => !genre || meta.genres.includes(genre));
    return json(res, { metas });
  }
  if (resource === "meta") {
    const meta = [MOVIE, SERIES, GAPS_SERIES, NFO_MOVIE].find((item) => item.id === id && item.type === type);
    return meta ? json(res, { meta }) : json(res, {});
  }
  if (resource === "stream") {
    sourceRequests.push({ provider, type, id });
    if (forcedSourceFailure?.provider === provider && forcedSourceFailure.id === id) {
      forcedSourceFailure = undefined;
      res.writeHead(500, { "content-type": "application/json" });
      return res.end('{"error":"controlled stream failure"}');
    }
    return json(res, { streams: streamsFor(id, provider) });
  }

  res.writeHead(404, { "content-type": "application/json" });
  res.end('{"error":"not found"}');
});

server.listen(port, "127.0.0.1", () => console.log(`e2e addon listening on http://127.0.0.1:${port}/manifest.json`));

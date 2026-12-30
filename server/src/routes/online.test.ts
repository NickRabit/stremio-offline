import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import express from "express";
import { AirPlayAccess } from "../airplay-access.js";
import { messageKeyOf } from "../errors.js";
import { flushLog, initLogger, readLog } from "../logger.js";
import { mediaResources, ResourceError, type ResourceOwner } from "../media-resources.js";
import { OnlinePlaybacks } from "../online-playback.js";
import { Revocations, type ActiveTransfer } from "../revocation.js";
import type { AddonRecord, StreamItem } from "../types.js";
import type { UserRecord } from "../users.js";
import { registerOnlineRoutes, type OnlineDeps } from "./online.js";

const SECRETS = ["cdn.example", "licence.example", "licence-token", "media-cookie", "install-secret"];
const MANIFEST = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT60S"><Period><AdaptationSet mimeType="video/mp4">
  <ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>
  <SegmentTemplate timescale="1" duration="6" media="$RepresentationID$/$Number$.m4s" initialization="$RepresentationID$/init.mp4"/>
  <Representation id="1080p" bandwidth="1"/></AdaptationSet></Period></MPD>`;
const FAIRPLAY_MANIFEST = MANIFEST.replace(
  '<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cenc"/>',
  '<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cbcs"/><ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed"/>'
);
const HANDLE = { version: 1 as const, kind: "online-drm" as const, provider: "demo", assetId: "film-1", sourceId: "film", drm: ["widevine" as const, "fairplay" as const] };
const ANSWER = {
  version: 1, drm: "widevine", protocol: "dash", manifestUrl: "https://cdn.example/one/manifest.mpd",
  headers: { "X-Media": "media-cookie", Host: "evil.example", "Content-Length": "1" },
  license: { url: "https://licence.example/widevine", headers: { "X-Token": "licence-token" } },
};

const FAIRPLAY_ANSWER = {
  ...ANSWER, drm: "fairplay", protocol: "hls", manifestUrl: "https://cdn.example/one/master.m3u8",
  license: { url: "https://licence.example/fairplay", headers: { "X-Token": "licence-token" }, certificateUrl: "https://licence.example/service.cer" },
};
const MASTER = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n1080/list.m3u8\n";
const LIST = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key-1",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:6,\n1.m4s\n#EXT-X-ENDLIST\n';

type Upstream = (url: string, init: RequestInit, redirects?: number) => Response | Promise<Response>;

const mount = async (t: TestContext) => {
  const settings: { protectedPlayback?: boolean } = { protectedPlayback: true };
  const addon = { key: "film-addon", enabled: true, allowedUsers: ["ada", "bob"], manifestUrl: "https://addon.example/install-secret/manifest.json", manifest: { id: "a", name: "Films", version: "1", resources: ["stream"] } } as unknown as AddonRecord;
  const addons = [addon];
  const users = ["ada", "bob"].map((id) => ({ id, username: id, role: "user", secret: id })) as unknown as UserRecord[];
  const state = { now: Date.now(), access: true };
  const asked: Array<{ url: string; init: RequestInit; redirects?: number }> = [];
  const upstream = {
    addon: (() => Response.json(ANSWER)) as Upstream,
    public: ((url) => url.endsWith(".mpd") ? new Response(MANIFEST)
      : url.startsWith("https://licence.example") ? new Response("licence-bytes")
        : new Response("encrypted", { headers: { "content-type": "video/mp4", "content-length": "9", "set-cookie": "a=b", "x-origin": "cdn.example" } })) as Upstream,
  };
  const activeMedia = new Set<ActiveTransfer>();
  const playbackOwners = new Map<string, { owner: ResourceOwner; resourceId: string; sourceId?: string }>();
  const counted: unknown[] = [];
  const online = new OnlinePlaybacks({
    enabled: () => settings.protectedPlayback === true,
    addon: (key) => addons.find((item) => item.key === key && item.enabled),
    onStop: (id, resourceId) => {
      mediaResources.remove(resourceId, true);
      for (const active of activeMedia) if (active.resourceId === resourceId) active.res.destroy();
      playbackOwners.delete(id);
    },
    now: () => state.now,
    fetchAddon: async (url, init) => { asked.push({ url, init }); return upstream.addon(url, init); },
    fetchPublic: async (url, init = {}, redirects) => { asked.push({ url, init, redirects }); return { response: await upstream.public(url, init, redirects), url }; },
  });
  const revocations = new Revocations({
    source: { users: () => users, addons: () => addons, libraries: () => [], mediaConnections: () => [], remoteLibraries: () => [] },
    resources: mediaResources, airplay: new AirPlayAccess(mediaResources), playbackOwners, activeMedia, deviceTickets: new Map(),
    stopPlayback: async (id) => { online.stop(id); },
    queue: { ownerOf: () => undefined, pauseMatching: async () => 0, removeMatching: async () => 0 },
  });
  const sidOf = (req: express.Request) => req.get("x-sid");
  const ownerOf = (req: express.Request): ResourceOwner => {
    const sid = sidOf(req);
    if (!sid) throw new ResourceError(401, "AUTH_REQUIRED");
    return { userId: sid.split("-")[0], sid, expiresAt: Date.now() + 60 * 60_000 };
  };
  const app = express();
  app.use(express.json());
  registerOnlineRoutes(app, {
    online, ownerOf, playbackOwners,
    sourceOf: (req: express.Request) => mediaResources.get(String(req.body?.sourceId ?? ""), sidOf(req), "source").stream,
    store: { settings: () => settings },
    currentSession: (req: express.Request) => sidOf(req) ? ownerOf(req) : undefined,
    currentUser: (req: express.Request) => users.find((user) => user.id === sidOf(req)?.split("-")[0]),
    requireAccess: () => { if (!state.access) throw new ResourceError(404, "RESOURCE_NOT_FOUND"); },
    trackMedia: (owner: ResourceOwner, res: express.Response, resourceId?: string) => {
      const active = { owner, res, resourceId };
      activeMedia.add(active);
      res.once("close", () => activeMedia.delete(active));
    },
    countBytes: (_res: express.Response, meta: unknown) => { counted.push(meta); },
    playbackMeta: (stream: StreamItem) => ({ source: "catalog", provider: "unknown", title: stream.name ?? "", kind: "other" }),
    stats: { complete: async () => undefined, activity: { record: (entry: unknown) => { counted.push(entry); } } },
  } as unknown as OnlineDeps);
  app.use(((error: { status?: number; message: string }, _req, res, _next) => {
    res.status(error.status ?? 500).json({ error: error.message, messageKey: messageKeyOf(error) });
  }) as express.ErrorRequestHandler);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); mediaResources.revoke(); });

  const call = (sid: string, method: string, path: string, body?: BodyInit, headers: Record<string, string> = {}) =>
    fetch(`${base}${path}`, { method, headers: { "x-sid": sid, ...headers }, body });
  const list = (sid: string, stream: Partial<StreamItem> = {}) =>
    mediaResources.add({ onlineSource: HANDLE, name: "Demo", addonKey: addon.key, addonName: "Films", ...stream } as StreamItem, ownerOf({ get: () => sid } as unknown as express.Request), "source");
  const start = (sid: string, sourceId = list(sid), drm?: unknown, protocol?: unknown, device?: unknown) =>
    call(sid, "POST", "/api/online", JSON.stringify({ sourceId, drm, protocol, device }), { "content-type": "application/json" });
  const started = async (sid: string) => {
    const response = await start(sid);
    assert.equal(response.status, 201);
    return await response.json() as { id: string; manifestUrl: string; licenseUrl: string };
  };
  const license = (sid: string, id: string, body: BodyInit = "challenge", type = "application/octet-stream") =>
    call(sid, "POST", `/api/online/${id}/license`, body, { "content-type": type });
  return { settings, addon, users, state, asked, upstream, online, revocations, playbackOwners, activeMedia, counted, call, list, start, started, license };
};

const SEGMENT = "media/0/r0/7";

test("a film plays through this server and the player never learns where it comes from", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "online-log-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await initLogger(folder);
  const h = await mount(t);
  const response = await h.start("ada-phone");
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const text = await response.text();
  const { id, ...rest } = JSON.parse(text);
  assert.deepEqual(rest, { manifestUrl: `/api/online/${id}/dash/film/manifest.mpd`, licenseUrl: `/api/online/${id}/license`, drm: "widevine", protocol: "dash" });

  const manifest = await h.call("ada-phone", "GET", rest.manifestUrl);
  assert.match(manifest.headers.get("content-type") ?? "", /^application\/dash\+xml/);
  const xml = await manifest.text();
  assert.match(xml, new RegExp(`media="../../media/0/\\$RepresentationID\\$/\\$Number\\$"`));

  const segment = await h.call("ada-phone", "GET", `/api/online/${id}/${SEGMENT}`, undefined, { range: "bytes=0-8" });
  assert.equal(await segment.text(), "encrypted");
  const sent = h.asked.at(-1)!;
  assert.equal(sent.url, "https://cdn.example/one/1080p/7.m4s");
  assert.deepEqual(sent.init.headers, { "x-media": "media-cookie", "accept-encoding": "identity", range: "bytes=0-8" });

  const license = await h.license("ada-phone", id);
  assert.equal(await license.text(), "licence-bytes");
  assert.equal(String(h.asked.at(-1)!.init.body), String(new TextEncoder().encode("challenge")));
  const untyped = await h.call("ada-phone", "POST", rest.licenseUrl, new TextEncoder().encode("challenge"));
  assert.equal(untyped.status, 200, "a player names no type");
  assert.deepEqual(h.asked.at(-1)!.init.headers, { "x-token": "licence-token", "content-type": "application/octet-stream" });
  assert.equal(h.asked.at(-1)!.redirects, 0, "a licence request follows no redirect");

  h.upstream.public = () => { throw new Error("connect https://cdn.example/one licence-token"); };
  assert.equal((await h.license("ada-phone", id)).status, 502);
  await flushLog();
  const lines = JSON.stringify(await readLog());
  const seen = [text, xml, JSON.stringify([...response.headers, ...manifest.headers, ...segment.headers, ...license.headers]), JSON.stringify(h.counted), lines].join("\n");
  assert.match(lines, /Online playback started/);
  assert.match(lines, /An online source failed/);
  for (const secret of [...SECRETS, "set-cookie"]) assert.equal(seen.includes(secret), false, secret);
  assert.equal(h.asked[0].url, "https://addon.example/install-secret/online/resolve");
  assert.deepEqual(JSON.parse(String(h.asked[0].init.body)), { ...HANDLE, want: "widevine", protocol: "dash" });
});

test("Safari gets FairPlay: its own lists, the certificate and the licence, all from here", async (t) => {
  const h = await mount(t);
  h.upstream.addon = () => Response.json(FAIRPLAY_ANSWER);
  h.upstream.public = (url) => url.endsWith("master.m3u8") ? new Response(MASTER) : url.endsWith("list.m3u8") ? new Response(LIST)
    : url.endsWith(".cer") ? new Response("certificate") : url.startsWith("https://licence.example") ? new Response("licence-bytes")
      : new Response("encrypted", { headers: { "content-type": "video/iso.segment" } });
  const response = await h.start("ada-phone", h.list("ada-phone"), "fairplay");
  assert.equal(response.status, 201);
  const { id, ...rest } = await response.json();
  const base = `/api/online/${id}`;
  assert.deepEqual(rest, { drm: "fairplay", protocol: "hls", manifestUrl: `${base}/manifest.m3u8`, licenseUrl: `${base}/license`, certificateUrl: `${base}/certificate` });
  assert.deepEqual(JSON.parse(String(h.asked[0].init.body)), { ...HANDLE, want: "fairplay", protocol: "hls" });
  const certificate = h.asked.find(({ url }) => url.endsWith(".cer"))!;
  assert.equal(JSON.stringify(certificate.init.headers).includes("licence-token"), false, "the certificate is public, it needs no token");

  const master = await h.call("ada-phone", "GET", rest.manifestUrl);
  assert.match(master.headers.get("content-type") ?? "", /^application\/vnd\.apple\.mpegurl/);
  assert.ok((await master.text()).includes("\n./playlist/0.m3u8\n"));
  const list = await h.call("ada-phone", "GET", `${base}/playlist/0.m3u8`);
  assert.ok((await list.text()).includes(`#EXTINF:6,\n../media/0/f.m4s\n`));
  assert.equal(await (await h.call("ada-phone", "GET", `${base}/media/0/f.m4s`)).text(), "encrypted");
  assert.equal(h.asked.at(-1)!.url, "https://cdn.example/one/1080/1.m4s");
  const served = h.upstream.public;
  h.upstream.public = () => new Response("sound", { headers: { "content-type": "audio/x-m4a" } });
  assert.equal((await h.call("ada-phone", "GET", `${base}/media/0/f.m4s`)).headers.get("content-type"), "audio/mp4", "the old name of the type is one no browser plays");
  h.upstream.public = served;
  assert.equal(await (await h.call("ada-phone", "GET", rest.certificateUrl)).text(), "certificate");
  assert.equal(await (await h.license("ada-phone", id)).text(), "licence-bytes");
  assert.equal(h.asked.at(-1)!.url, "https://licence.example/fairplay");

  for (const path of ["manifest.m3u8", "playlist/0.m3u8", "certificate"]) assert.equal((await h.call("bob-phone", "GET", `${base}/${path}`)).status, 404, path);
  assert.equal((await h.call("ada-phone", "GET", `${base}/playlist/7.m3u8`)).status, 404);
});

test("a FairPlay DASH variant keeps its DASH manifest through the server", async (t) => {
  const h = await mount(t);
  const source = {
    ...HANDLE,
    variants: [{ drm: "fairplay" as const, protocol: "dash" as const }],
  };
  h.upstream.addon = () => Response.json({
    ...FAIRPLAY_ANSWER,
    protocol: "dash",
    manifestUrl: "https://cdn.example/one/manifest.mpd",
  });
  h.upstream.public = (url) => url.endsWith(".mpd") ? new Response(FAIRPLAY_MANIFEST)
    : url.endsWith(".cer") ? new Response("certificate")
      : url.startsWith("https://licence.example") ? new Response("licence-bytes") : new Response("encrypted");
  const response = await h.start("ada-phone", h.list("ada-phone", { onlineSource: source }), "fairplay", "dash");
  assert.equal(response.status, 201);
  const { id, ...rest } = await response.json();
  const base = `/api/online/${id}`;
  assert.deepEqual(rest, {
    drm: "fairplay",
    protocol: "dash",
    manifestUrl: `${base}/dash/film/manifest.mpd`,
    licenseUrl: `${base}/license`,
    certificateUrl: `${base}/certificate`,
  });
  assert.deepEqual(JSON.parse(String(h.asked[0].init.body)), { ...source, drm: [], want: "fairplay", protocol: "dash" });
  const manifest = await h.call("ada-phone", "GET", rest.manifestUrl);
  assert.match(manifest.headers.get("content-type") ?? "", /^application\/dash\+xml/);
  const text = await manifest.text();
  assert.match(text, /media="\.\.\/\.\.\/media\//);
  assert.match(text, /94ce86fb-07ff-4f43-adb8-93d2fa968ca2/);
  assert.doesNotMatch(text, /edef8ba9-79d6-4ace-a3c8-27dcd51d21ed/);
  assert.match(text, /value="cbcs"/);
  assert.equal(await (await h.call("ada-phone", "GET", rest.certificateUrl)).text(), "certificate");
  assert.equal(await (await h.license("ada-phone", id)).text(), "licence-bytes");
});

test("a film the service describes in DASH is listed as HLS for a player that reads nothing else", async (t) => {
  const h = await mount(t);
  const KEY = "01007f44922051faf544dfae6afc2594";
  const manifest = `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:cenc="urn:mpeg:cenc:2013" type="static">
    <Period duration="PT30S"><AdaptationSet contentType="video"><Representation id="t" codecs="avc1.4d401f" bandwidth="1"><BaseURL>trailer.mp4</BaseURL><SegmentBase indexRange="10-20"><Initialization range="0-9"/></SegmentBase></Representation></AdaptationSet></Period>
    <Period duration="PT8S"><AdaptationSet contentType="video"><ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" value="cbcs" cenc:default_KID="01007F44-9220-51FA-F544-DFAE6AFC2594"/>
    <Representation id="v" codecs="avc1.4d401f" bandwidth="900"><BaseURL>film.mp4?token=media-token</BaseURL><SegmentBase indexRange="700-755"><Initialization range="0-699"/></SegmentBase></Representation></AdaptationSet></Period></MPD>`;
  h.upstream.addon = () => Response.json({ ...FAIRPLAY_ANSWER, protocol: "dash", leadIn: 30, manifestUrl: "https://cdn.example/one/manifest.mpd", license: { ...FAIRPLAY_ANSWER.license, exchange: "json" } });
  const index = Buffer.alloc(56);
  index.writeUInt32BE(56, 0); index.write("sidx", 4, "latin1"); index.writeUInt32BE(1000, 16); index.writeUInt16BE(2, 30);
  for (const [at, size, time] of [[32, 5000, 5000], [44, 3000, 3000]]) { index.writeUInt32BE(size, at); index.writeUInt32BE(time, at + 4); }
  let whole = false, cut = index, place = "bytes 700-755/9000";
  h.upstream.public = (url, init) => url.endsWith(".mpd") ? new Response(manifest)
    : url.endsWith(".cer") ? new Response("certificate")
      : url.startsWith("https://licence.example") ? Response.json({ ckc: Buffer.from("content-key").toString("base64") })
        : (init.headers as Record<string, string>).range === "bytes=700-755" && !whole ? new Response(cut, { status: 206, headers: { "content-range": place } }) : new Response("encrypted");
  const source = { ...HANDLE, variants: [{ drm: "fairplay" as const, protocol: "dash" as const }] };
  const response = await h.start("ada-phone", h.list("ada-phone", { onlineSource: source }), "fairplay", "hls");
  assert.equal(response.status, 201);
  const { id, ...rest } = await response.json();
  const base = `/api/online/${id}`;
  assert.deepEqual(rest, { drm: "fairplay", protocol: "hls", manifestUrl: `${base}/manifest.m3u8`, licenseUrl: `${base}/license`, certificateUrl: `${base}/certificate` }, "the film begins at zero");
  assert.equal(JSON.parse(String(h.asked[0].init.body)).protocol, "dash");

  const master = await h.call("ada-phone", "GET", rest.manifestUrl);
  assert.match(master.headers.get("content-type") ?? "", /mpegurl/);
  const [list] = (await master.text()).match(/^\.\/playlist\/\d+\.m3u8$/m)!;
  whole = true;
  assert.equal((await h.call("ada-phone", "GET", new URL(list, `http://x${rest.manifestUrl}`).pathname)).status, 502, "a file that does not come in parts");
  whole = false;
  cut = index.subarray(0, 44);
  assert.equal((await h.call("ada-phone", "GET", new URL(list, `http://x${rest.manifestUrl}`).pathname)).status, 502, "less than was asked for");
  [cut, place] = [index, "bytes 0-55/9000"];
  assert.equal((await h.call("ada-phone", "GET", new URL(list, `http://x${rest.manifestUrl}`).pathname)).status, 502, "another part than was asked for");
  place = "bytes 700-755/9000";
  const at = new URL(list, `http://x${rest.manifestUrl}`).pathname;
  const pieces = await (await h.call("ada-phone", "GET", at)).text();
  assert.match(pieces, new RegExp(`URI="skd://${KEY}"`));
  assert.match(pieces, /#EXT-X-MAP:URI="([^"]+)",BYTERANGE="700@0"/);
  assert.match(pieces, /#EXTINF:5\.00000,\n#EXT-X-BYTERANGE:5000@756\n.*\n#EXTINF:3\.00000,\n#EXT-X-BYTERANGE:3000@5756\n/);
  assert.doesNotMatch(pieces + list, /cdn\.example|token/);
  const piece = new URL(/URI="(\.\.[^"]+)"/.exec(pieces)![1], `http://x${at}`).pathname;
  assert.equal(await (await h.call("ada-phone", "GET", piece)).text(), "encrypted");
  assert.equal(h.asked.at(-1)!.url, "https://cdn.example/one/film.mp4?token=media-token");

  assert.equal((await h.license("ada-phone", id)).status, 400, "the service has to be told the key");
  const licence = await h.call("ada-phone", "POST", `${rest.licenseUrl}?key=${KEY}`, new Uint8Array([1, 2, 3]));
  assert.equal(await licence.text(), "content-key");
});

test("a service with a JSON licence exchange is told the key and its answer is unwrapped", async (t) => {
  const h = await mount(t);
  const KEY = "01007f44922051faf544dfae6afc2594";
  h.upstream.addon = () => Response.json({
    ...FAIRPLAY_ANSWER, protocol: "dash", manifestUrl: "https://cdn.example/one/manifest.mpd",
    license: { ...FAIRPLAY_ANSWER.license, exchange: "json" },
  });
  let answer = JSON.stringify({ ckc: Buffer.from("content-key").toString("base64") });
  h.upstream.public = (url) => url.endsWith(".mpd") ? new Response(FAIRPLAY_MANIFEST)
    : url.endsWith(".cer") ? new Response("certificate") : new Response(answer);
  const source = { ...HANDLE, variants: [{ drm: "fairplay" as const, protocol: "dash" as const }] };
  const response = await h.start("ada-phone", h.list("ada-phone", { onlineSource: source }), "fairplay", "dash");
  const { id } = await response.json() as { id: string };
  const ask = (query: string) => h.call("ada-phone", "POST", `/api/online/${id}/license${query}`, "challenge", { "content-type": "application/octet-stream" });
  const before = h.asked.length;
  for (const query of ["", "?key=", "?key=nonsense", `?key=${KEY}&key=${KEY}`]) assert.equal((await ask(query)).status, 400);
  assert.equal(h.asked.length, before, "a request without a key goes nowhere");
  assert.equal(await (await ask(`?key=${KEY}`)).text(), "content-key");
  const sent = h.asked.at(-1)!;
  assert.equal(new Headers(sent.init.headers).get("content-type"), "application/json");
  assert.deepEqual(JSON.parse(String(sent.init.body)), { assetId: KEY, spc: Buffer.from("challenge").toString("base64") });
  for (const bad of ["not json", "null", "{}", '{"ckc":7}', '{"ckc":""}', '{"ckc":"A"}', '{"ckc":"<html>"}']) {
    answer = bad;
    assert.equal((await ask(`?key=${KEY}`)).status, 502, bad);
  }
});

test("a renewed answer cannot change how the licence is asked for", async (t) => {
  const h = await mount(t);
  const answer = (exchange?: string) => () => Response.json({
    ...FAIRPLAY_ANSWER, protocol: "dash", manifestUrl: "https://cdn.example/one/manifest.mpd", expiresAt: "2020-01-01T00:00:00Z",
    license: { ...FAIRPLAY_ANSWER.license, ...(exchange ? { exchange } : {}) },
  });
  h.upstream.public = (url) => url.endsWith(".mpd") ? new Response(FAIRPLAY_MANIFEST)
    : url.endsWith(".cer") ? new Response("certificate") : new Response(JSON.stringify({ ckc: "a2V5cw==" }));
  const source = { ...HANDLE, variants: [{ drm: "fairplay" as const, protocol: "dash" as const }] };
  h.upstream.addon = answer("json");
  const { id } = await (await h.start("ada-phone", h.list("ada-phone", { onlineSource: source }), "fairplay", "dash")).json() as { id: string };
  const ask = () => h.call("ada-phone", "POST", `/api/online/${id}/license?key=${"0a".repeat(16)}`, "challenge", { "content-type": "application/octet-stream" });
  assert.equal(await (await ask()).text(), "keys");
  h.upstream.addon = answer();
  assert.equal((await ask()).status, 502);
  h.upstream.addon = answer("json");
  assert.equal(await (await ask()).text(), "keys", "the playback goes on once the addon answers as before");
});

test("the player is told how long something else plays before the film", async (t) => {
  const h = await mount(t);
  const answer = async (leadIn: unknown) => { h.upstream.addon = () => Response.json({ ...ANSWER, leadIn }); return h.start("ada-phone"); };
  assert.equal((await (await answer(44.96)).json() as { leadIn?: number }).leadIn, 44.96);
  assert.equal("leadIn" in (await (await answer(0)).json() as object), false);
  for (const bad of [-1, 601, "45", null]) assert.equal((await answer(bad)).status, 502, String(bad));
});

test("a licence exchange that is not known starts nothing", async (t) => {
  const h = await mount(t);
  h.upstream.addon = () => Response.json({ ...ANSWER, license: { ...ANSWER.license, exchange: "json" } });
  assert.equal((await h.start("ada-phone")).status, 502, "the wrapping is FairPlay's");
  h.upstream.addon = () => Response.json({ ...FAIRPLAY_ANSWER, license: { ...FAIRPLAY_ANSWER.license, exchange: "json" } });
  assert.equal((await h.start("ada-phone", h.list("ada-phone"), "fairplay")).status, 502, "HLS names no key to wrap");
  h.upstream.addon = () => Response.json({ ...FAIRPLAY_ANSWER, protocol: "dash", license: { ...FAIRPLAY_ANSWER.license, exchange: "form" } });
  const source = { ...HANDLE, variants: [{ drm: "fairplay" as const, protocol: "dash" as const }] };
  assert.equal((await h.start("ada-phone", h.list("ada-phone", { onlineSource: source }), "fairplay", "dash")).status, 502);
});

test("the player is told when a service wants the key named without its prefix", async (t) => {
  const h = await mount(t);
  h.upstream.public = (url) => new Response(url.endsWith("master.m3u8") ? MASTER : "certificate");
  const start = (keyName?: unknown) => {
    h.upstream.addon = () => Response.json({ ...FAIRPLAY_ANSWER, license: { ...FAIRPLAY_ANSWER.license, ...(keyName === undefined ? {} : { keyName }) } });
    return h.start("ada-phone", h.list("ada-phone"), "fairplay");
  };
  assert.equal((await (await start("bare")).json() as { keyName?: string }).keyName, "bare");
  assert.equal("keyName" in (await (await start()).json() as object), false);
  assert.equal((await start("short")).status, 502);
  h.upstream.addon = () => Response.json({ ...ANSWER, license: { ...ANSWER.license, keyName: "bare" } });
  assert.equal((await h.start("ada-phone")).status, 502, "only FairPlay names its keys so");
});

test("a film under Widevine plays from HLS lists, in the form the device can show", async (t) => {
  const h = await mount(t);
  const PSSH = "AAAAOHBzc2gAAAAA7e+LqXnWSs6jyCfc1R0h7QAAABgSEAAAAAAAAAAAAAAAAAAAAABI49yVmwY=";
  const KEYS = `#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",URI="data:text/plain;base64,${PSSH}"`;
  h.upstream.addon = () => Response.json({ ...ANSWER, protocol: "hls", manifestUrl: "https://cdn.example/one/master.m3u8", expiresAt: new Date(h.state.now - 1).toISOString() });
  h.upstream.public = (url) => new Response(url.endsWith("master.m3u8")
    ? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.64001f",RESOLUTION=1280x720\n720.m3u8\n'
    : url.endsWith("720.m3u8") ? `#EXTM3U\n#EXT-X-TARGETDURATION:6\n${KEYS}\n#EXTINF:6,\nseg.mp4\n#EXT-X-ENDLIST\n` : "bytes");
  const source = { ...HANDLE, variants: [{ drm: "widevine" as const, protocol: "hls" as const }] };
  const response = await h.start("ada-phone", h.list("ada-phone", { onlineSource: source }), "widevine", "hls", { secure: true, hevc: true, hdr: ["hdr10"], name: "Ada" });
  assert.equal(response.status, 201);
  const { id, ...rest } = await response.json() as { id: string };
  const base = `/api/online/${id}`;
  assert.deepEqual(rest, { drm: "widevine", protocol: "hls", manifestUrl: `${base}/manifest.m3u8`, licenseUrl: `${base}/license` });
  assert.match(await (await h.call("ada-phone", "GET", `${base}/manifest.m3u8`)).text(), /\nplaylist\/0\.m3u8|\n\.\/playlist\/0\.m3u8/);
  const list = await (await h.call("ada-phone", "GET", `${base}/playlist/0.m3u8`)).text();
  assert.ok(list.includes(PSSH), list);
  assert.equal(await (await h.call("ada-phone", "GET", `${base}/media/0/f.mp4`)).text(), "bytes");
  assert.equal((await h.license("ada-phone", id)).status, 200);
  const questions = h.asked.filter(({ url }) => url.endsWith("online/resolve")).map(({ init }) => JSON.parse(String(init.body)) as { device?: unknown; protocol: string });
  assert.deepEqual(questions.map(({ device, protocol }) => [device, protocol]), Array(2).fill([{ secure: true, hevc: true, hdr: ["hdr10"] }, "hls"]), "a renewed licence is for the same form");
});

test("a protection the film or the player does not have starts nothing", async (t) => {
  const h = await mount(t);
  const only = h.list("ada-phone", { onlineSource: { ...HANDLE, drm: ["widevine"] } });
  assert.equal((await h.start("ada-phone", only, "fairplay")).status, 409);
  const widevineOnly = h.list("ada-phone", { onlineSource: { ...HANDLE, variants: [{ drm: "widevine", protocol: "dash" }] } });
  assert.equal((await h.start("ada-phone", widevineOnly, "fairplay", "hls")).status, 409);
  for (const drm of ["none", "", 1, ["fairplay"]]) assert.equal((await h.start("ada-phone", h.list("ada-phone"), drm)).status, 400);
  assert.equal((await h.start("ada-phone", h.list("ada-phone"), "widevine", "hls")).status, 409, "the film does not come in that one");
  assert.equal((await h.start("ada-phone", h.list("ada-phone"), "widevine", "mss")).status, 400);
  assert.equal(h.asked.length, 0, "the addon is not asked");
  const { drm: _, ...older } = HANDLE;
  assert.equal((await h.start("ada-phone", h.list("ada-phone", { onlineSource: older }), "fairplay")).status, 409, "a film that names none comes under Widevine");
  assert.equal(h.asked.length, 0);
  // An addon that answers with the other one is not believed.
  assert.equal((await h.start("ada-phone", h.list("ada-phone"), "fairplay")).status, 409);
  h.upstream.addon = () => Response.json({ ...FAIRPLAY_ANSWER, license: ANSWER.license });
  assert.equal((await h.start("ada-phone", h.list("ada-phone"), "fairplay")).status, 502, "no certificate");
  assert.equal(h.online.size, 0);
  assert.equal(h.playbackOwners.size, 0);
});

test("a playback answers only the sign-in that started it", async (t) => {
  const h = await mount(t);
  const { id } = await h.started("ada-phone");
  for (const sid of ["bob-phone", "ada-television"]) {
    for (const [method, path] of [["GET", "dash/film/manifest.mpd"], ["GET", SEGMENT], ["POST", "ping"]]) assert.equal((await h.call(sid, method, `/api/online/${id}/${path}`)).status, 404, `${sid} ${path}`);
    assert.equal((await h.license(sid, id)).status, 404);
    await h.call(sid, "DELETE", `/api/online/${id}`);
  }
  assert.equal((await h.call("ada-phone", "POST", `/api/online/${id}/ping`)).status, 204, "nobody else could end it");
  assert.equal((await h.start("bob-phone", h.list("ada-phone"))).status, 404, "a listed source is personal too");
});

test("only what the description named can be reached", async (t) => {
  const h = await mount(t);
  const { id } = await h.started("ada-phone");
  const before = h.asked.length;
  for (const path of ["media/0/r0", "media/0/r0/x", "media/0/1080p/7", "media/9/f", "media/0/r0/7/8", "media/0/r0/..%2F..%2Fsecret", "media/https:/evil.example/x"]) {
    assert.equal((await h.call("ada-phone", "GET", `/api/online/${id}/${path}`)).status, 404, path);
  }
  assert.equal((await h.call("ada-phone", "GET", `/api/online/${id}/${SEGMENT}`, undefined, { range: "bytes=0-1,5-6" })).status, 416);
  assert.equal(h.asked.length, before, "nothing was asked for");
});

test("the switch is off by default and switching it off ends what is playing", async (t) => {
  const h = await mount(t);
  const { id } = await h.started("ada-phone");
  delete h.settings.protectedPlayback;
  assert.equal((await h.call("ada-phone", "GET", `/api/online/${id}/dash/film/manifest.mpd`)).status, 404);
  assert.equal(h.online.size, 0);
  const asked = h.asked.length;
  const refused = await h.start("ada-phone");
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).messageKey, "err.onlineDisabled");
  assert.equal(h.asked.length, asked, "the addon is not asked either");
});

test("whatever takes access away ends the playback and cuts the piece on its way", async (t) => {
  const h = await mount(t);
  const ends: Record<string, () => Promise<void>> = {
    "the device signs out": () => h.revocations.stopSession("ada-phone"),
    "the account signs out everywhere": () => h.revocations.stopUserSessions("ada"),
    "the account is deleted": () => h.revocations.deleteUser("ada"),
    "the addon is taken away": () => h.revocations.stopContent({ userId: "ada", addonKey: "film-addon" }),
    "the addon is switched off": () => h.revocations.stopContent({ addonKey: "film-addon" }),
    "the account loses the catalogue": () => h.revocations.stopUnreachable({ ...h.users[0], child: true } as UserRecord),
  };
  for (const [why, end] of Object.entries(ends)) {
    const { id } = await h.started("ada-phone");
    let cancelled = false;
    const usual = h.upstream.public;
    h.upstream.public = (url, init) => {
      init.signal?.addEventListener("abort", () => { cancelled = true; });
      return new Response(new ReadableStream({ start: (controller) => controller.enqueue(new Uint8Array(10)) }));
    };
    const response = await h.call("ada-phone", "GET", `/api/online/${id}/${SEGMENT}`);
    await end();
    await assert.rejects(response.arrayBuffer());
    assert.equal(cancelled, true, `${why}: the source is let go`);
    assert.equal(h.online.size, 0, why);
    assert.equal(h.playbackOwners.size, 0, why);
    assert.equal((await h.license("ada-phone", id)).status, 404, why);
    h.upstream.public = usual;
  }
});

test("access withdrawn while the addon was thinking starts nothing", async (t) => {
  const h = await mount(t);
  for (const withdraw of [() => { h.state.access = false; }, () => { h.state.access = true; void h.revocations.stopSession("ada-phone"); }, () => { h.settings.protectedPlayback = false; }]) {
    const sourceId = h.list("ada-phone");
    h.upstream.addon = () => { withdraw(); return Response.json(ANSWER); };
    assert.ok((await h.start("ada-phone", sourceId)).status >= 400);
    assert.equal(h.online.size, 0);
    assert.equal(h.playbackOwners.size, 0);
  }
});

test("a playback nobody watches any more is forgotten, one that pings is not", async (t) => {
  const h = await mount(t);
  const { id } = await h.started("ada-phone");
  h.state.now += 4 * 60_000;
  assert.equal((await h.call("ada-phone", "POST", `/api/online/${id}/ping`)).status, 204);
  h.state.now += 4 * 60_000;
  h.online.sweep();
  assert.equal(h.online.size, 1);
  h.state.now += 60_001;
  h.online.sweep();
  assert.equal(h.online.size, 0);
  assert.equal(h.playbackOwners.size, 0);

  const other = await h.started("ada-phone");
  assert.equal((await h.call("ada-phone", "DELETE", `/api/online/${other.id}`)).status, 204);
  assert.equal(h.online.size, 0);
  assert.equal((await h.call("ada-phone", "GET", `/api/online/${other.id}/dash/film/manifest.mpd`)).status, 404);
});

test("one sign-in keeps at most four playbacks, the oldest makes room", async (t) => {
  const h = await mount(t);
  const other = await h.started("bob-phone");
  const ids: string[] = [];
  for (let index = 0; index < 5; index += 1) ids.push((await h.started("ada-phone")).id);
  assert.equal(h.online.size, 5);
  assert.equal((await h.call("ada-phone", "POST", `/api/online/${ids[0]}/ping`)).status, 404);
  assert.equal((await h.call("ada-phone", "POST", `/api/online/${ids[4]}/ping`)).status, 204);
  assert.equal((await h.call("bob-phone", "POST", `/api/online/${other.id}/ping`)).status, 204);
});

test("a refused licence is final, an outage is not", async (t) => {
  const h = await mount(t);
  const { id } = await h.started("ada-phone");
  h.upstream.public = () => new Response("down at licence.example", { status: 503 });
  const down = await h.license("ada-phone", id);
  assert.equal(down.status, 502);
  assert.doesNotMatch(await down.text(), /licence\.example/);
  h.upstream.public = () => new Response("no", { status: 403 });
  const refused = await h.license("ada-phone", id);
  assert.equal(refused.status, 409);
  assert.equal((await refused.json()).messageKey, "err.onlineLicenseRefused");
  const asked = h.asked.length;
  h.upstream.public = () => new Response("licence-bytes");
  assert.equal((await h.license("ada-phone", id)).status, 409);
  assert.equal(h.asked.length, asked, "the service is not asked a second time");
});

test("a refusal while the token is renewed is final too", async (t) => {
  const h = await mount(t);
  h.upstream.addon = () => Response.json({ ...ANSWER, expiresAt: new Date(h.state.now + 1_000).toISOString() });
  const { id } = await h.started("ada-phone");
  h.state.now += 2_000;
  h.upstream.addon = () => Response.json({ error: "not-entitled" }, { status: 409 });
  const before = h.asked.length;
  for (let attempt = 0; attempt < 3; attempt += 1) assert.equal((await h.license("ada-phone", id)).status, 409);
  assert.equal(h.asked.length, before + 1, "the addon was asked once");
});

test("a piece is only read, never merely asked about", async (t) => {
  const h = await mount(t);
  const { id } = await h.started("ada-phone");
  const before = h.asked.length;
  assert.equal((await h.call("ada-phone", "HEAD", `/api/online/${id}/${SEGMENT}`)).status, 405);
  assert.equal(h.asked.length, before);
});

test("the licence address takes small binary requests only, and not many of them", async (t) => {
  const h = await mount(t);
  const { id } = await h.started("ada-phone");
  const before = h.asked.length;
  assert.equal((await h.license("ada-phone", id, new Uint8Array(64 * 1024 + 1))).status, 413);
  assert.equal((await h.license("ada-phone", id, "")).status, 400);
  assert.equal((await h.license("ada-phone", id, "{}", "application/json")).status, 400);
  assert.equal(h.asked.length, before);
  for (let index = 0; index < 30; index += 1) assert.equal((await h.license("ada-phone", id)).status, 200);
  assert.equal((await h.license("ada-phone", id)).status, 429);
  h.state.now += 60_001;
  assert.equal((await h.license("ada-phone", id)).status, 200);
  h.upstream.public = () => new Response(new Uint8Array(256 * 1024 + 1));
  assert.equal((await h.license("ada-phone", id)).status, 502);
});

test("an expired token is renewed once for requests that meet, and the variant stays", async (t) => {
  const h = await mount(t);
  const answer = (token: string, minutes: number) => Response.json({ ...ANSWER, license: { ...ANSWER.license, headers: { "X-Token": token } }, expiresAt: new Date(h.state.now + minutes * 60_000).toISOString() });
  h.upstream.addon = () => answer("first", 1);
  const { id } = await h.started("ada-phone");
  await h.license("ada-phone", id);
  assert.equal(new Headers(h.asked.at(-1)!.init.headers).get("x-token"), "first");
  h.state.now += 2 * 60_000;
  h.upstream.addon = async () => { await new Promise((resolve) => setTimeout(resolve, 30)); return answer("second", 10); };
  const from = h.asked.length;
  await Promise.all([h.license("ada-phone", id), h.license("ada-phone", id)]);
  const calls = h.asked.slice(from);
  assert.equal(calls.filter(({ url }) => url.endsWith("/online/resolve")).length, 1);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { ...HANDLE, want: "widevine", protocol: "dash" });
  assert.deepEqual(calls.filter(({ url }) => url.startsWith("https://licence")).map(({ init }) => new Headers(init.headers).get("x-token")), ["second", "second"]);
});

test("each answer of the addon has its own words and an odd one is not played", async (t) => {
  const h = await mount(t);
  const cases: Array<[Upstream, string]> = [
    [() => Response.json({ error: "sign-in" }, { status: 409 }), "err.onlineSignIn"],
    [() => Response.json({ error: "not-entitled" }, { status: 409 }), "err.onlineNotEntitled"],
    [() => Response.json({ error: "not-available" }, { status: 404 }), "err.onlineNotAvailable"],
    [() => Response.json({ error: "constructor" }, { status: 409 }), "err.onlineUnavailable"],
    [() => new Response("<html>Not found</html>", { status: 404 }), "err.onlineUnavailable"],
    [() => new Response("x".repeat(70_000)), "err.onlineUnavailable"],
    [() => { throw new Error("connect https://addon.example/install-secret"); }, "err.onlineUnavailable"],
    [() => Response.json({ ...ANSWER, drm: "none" }), "err.onlineNotAvailable"],
    [() => Response.json({ ...ANSWER, protocol: "hls" }), "err.onlineNotAvailable"],
    [() => Response.json({ ...ANSWER, version: 2 }), "err.onlineUnavailable"],
    [() => Response.json({ ...ANSWER, manifestUrl: "http://cdn.example/a.mpd" }), "err.onlineUnavailable"],
    [() => Response.json({ ...ANSWER, license: { url: "file:///etc/passwd" } }), "err.onlineUnavailable"],
    [() => Response.json({ ...ANSWER, license: { ...ANSWER.license, headers: { "X-Token": "a\r\nHost: b" } } }), "err.onlineUnavailable"],
  ];
  for (const [answer, key] of cases) {
    h.upstream.addon = answer;
    const response = await h.start("ada-phone");
    const text = await response.text();
    assert.equal(JSON.parse(text).messageKey, key);
    for (const secret of SECRETS) assert.equal(text.includes(secret), false, secret);
  }
  h.upstream.addon = () => Response.json(ANSWER);
  for (const [manifest, key] of [[new Response("<html/>"), "err.onlineUnavailable"], [new Response("", { status: 403 }), "err.onlineNotAvailable"], [new Response("", { status: 500 }), "err.onlineUnavailable"]] as const) {
    h.upstream.public = () => manifest;
    assert.equal((await (await h.start("ada-phone")).json()).messageKey, key);
  }
  assert.equal(h.online.size, 0);
  assert.equal(h.playbackOwners.size, 0);
});

test("an ordinary source is not started here", async (t) => {
  const h = await mount(t);
  const ordinary = h.list("ada-phone", { onlineSource: undefined, url: "https://film.example/a.mp4" });
  assert.equal((await h.start("ada-phone", ordinary)).status, 400);
  const clear = h.list("ada-phone", { onlineSource: { ...HANDLE, kind: "online-clear" } });
  assert.equal((await h.start("ada-phone", clear)).status, 409);
  assert.equal(h.asked.length, 0);
});

test("a piece the source refuses answers with its status alone", async (t) => {
  const h = await mount(t);
  const { id } = await h.started("ada-phone");
  for (const [status, expected] of [[403, 403], [404, 404], [500, 502], [302, 502]]) {
    h.upstream.public = () => new Response("see https://cdn.example/", { status });
    const response = await h.call("ada-phone", "GET", `/api/online/${id}/${SEGMENT}`);
    assert.equal(response.status, expected);
    assert.equal(await response.text(), "");
  }
  h.upstream.public = () => new Response("<script>", { headers: { "content-type": "text/html" } });
  assert.equal((await h.call("ada-phone", "GET", `/api/online/${id}/${SEGMENT}`)).headers.get("content-type"), "application/octet-stream");
});

test("what the addon named for one host does not go to another", async (t) => {
  const h = await mount(t);
  h.upstream.addon = () => Response.json({ ...ANSWER, headers: { Authorization: "Bearer media-cookie", Cookie: "media-cookie", "X-Media": "media-cookie", Referer: "https://demo.example/", "User-Agent": "Demo", "Sec-Fetch-Site": "cross-site" } });
  h.upstream.public = (url) => new Response(url.endsWith(".mpd") ? MANIFEST.replace("<Period>", "<BaseURL>https://other.example/</BaseURL><Period>") : "encrypted");
  const { id } = await h.started("ada-phone");
  assert.equal((h.asked.at(-1)!.init.headers as Record<string, string>).authorization, "Bearer media-cookie");
  await h.call("ada-phone", "GET", `/api/online/${id}/${SEGMENT}`);
  assert.equal(h.asked.at(-1)!.url, "https://other.example/1080p/7.m4s");
  assert.deepEqual(h.asked.at(-1)!.init.headers, { referer: "https://demo.example/", "user-agent": "Demo", "sec-fetch-site": "cross-site", "accept-encoding": "identity" });
});

test("a refusal counts whatever status the addon sends it with", async (t) => {
  const h = await mount(t);
  for (const status of [200, 409]) {
    h.upstream.addon = () => Response.json({ error: "not-entitled" }, { status });
    const response = await h.start("ada-phone");
    assert.equal(response.status, 409);
    assert.equal((await response.json()).messageKey, "err.onlineNotEntitled", String(status));
  }
  h.upstream.addon = () => Response.json({ ...ANSWER, expiresAt: new Date(h.state.now + 1_000).toISOString() });
  const { id } = await h.started("ada-phone");
  h.state.now += 2_000;
  h.upstream.addon = () => Response.json({ error: "sign-in" });
  const asked = h.asked.length;
  for (let attempt = 0; attempt < 3; attempt += 1) assert.equal((await h.license("ada-phone", id)).status, 409);
  assert.equal(h.asked.length, asked + 1, "the addon is asked once, the licence server not at all");
});

test("a list that comes in place of a piece is not passed on", async (t) => {
  const h = await mount(t);
  const { id, manifestUrl } = await h.started("ada-phone");
  await h.call("ada-phone", "GET", manifestUrl);
  const plain = h.upstream.public;
  for (const [body, type] of [[MANIFEST, "video/mp4"], [`\ufeff\n${MASTER}`, "video/mp4"], ["anything", "application/vnd.apple.mpegurl"], ["anything", "application/dash+xml"]]) {
    h.upstream.public = () => new Response(body, { headers: { "content-type": type } });
    const answer = await h.call("ada-phone", "GET", `/api/online/${id}/${SEGMENT}`);
    assert.equal(answer.status, 502, type);
    assert.equal((await answer.text()).includes(body.trim().slice(0, 7)), false);
  }
  // A part from the middle does not say what it is a part of, so the beginning is asked for first.
  const text = `<?xml version="1.0"?><!-- ${"-".repeat(900).replace(/--/g, "- ")} -->${MANIFEST}`;
  h.upstream.public = (_, init) => {
    const [, from, to] = /bytes=(\d+)-(\d*)/.exec(String((init.headers as Record<string, string>).range))!;
    return new Response(text.slice(Number(from), to ? Number(to) + 1 : undefined), { status: 206, headers: { "content-type": "video/mp4" } });
  };
  for (const range of ["bytes=1000-", "bytes=0-10", "bytes=0-2000"]) assert.equal((await h.call("ada-phone", "GET", `/api/online/${id}/${SEGMENT}`, undefined, { range })).status, 502, range);
  let sent = 0;
  h.upstream.public = () => new Response(new ReadableStream({ pull(controller) { sent += 1; controller.enqueue(new Uint8Array(1024).fill(32)); } }), { headers: { "content-type": "video/mp4" } });
  assert.equal((await h.call("ada-phone", "GET", `/api/online/${id}/${SEGMENT}`)).status, 502, "blanks without an end");
  assert.ok(sent < 20);
  h.upstream.public = () => new Response('<?xml version="1.0"?><tt xmlns="x">MPD </tt>', { headers: { "content-type": "application/mp4" } });
  assert.equal((await h.call("ada-phone", "GET", `/api/online/${id}/${SEGMENT}`)).status, 200, "subtitles are text too");
  const long = "x".repeat(200_000);
  h.upstream.public = () => new Response(long, { headers: { "content-type": "video/mp4" } });
  assert.equal(await (await h.call("ada-phone", "GET", `/api/online/${id}/${SEGMENT}`)).text(), long);
  h.upstream.public = plain;
});

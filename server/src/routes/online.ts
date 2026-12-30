import express from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { AppError } from "../errors.js";
import { log } from "../logger.js";
import { mediaResources, safeSourceText, type ResourceOwner } from "../media-resources.js";
import { LICENSE_REQUEST_MAX, onlineDisabled, type OnlinePlaybacks } from "../online-playback.js";
import { ONLINE_DRM, ONLINE_PROTOCOL, onlineDeviceOf, onlineSourceOf, playableIn } from "../online-source.js";
import type { ActiveTransfer } from "../revocation.js";
import type { StatsLog, TrafficMeta } from "../stats.js";
import type { OnlineDrm, OnlineProtocol, StreamItem } from "../types.js";
import { asyncRoute, routeDisconnectSignal, type RouteContext } from "./context.js";

export interface OnlineDeps extends RouteContext {
  online: OnlinePlaybacks;
  ownerOf(req: express.Request): ResourceOwner;
  /** The listed source a request names, by its id only. */
  sourceOf(req: express.Request): StreamItem;
  playbackOwners: Map<string, { owner: ResourceOwner; resourceId: string; sourceId?: string }>;
  trackMedia(owner: ResourceOwner, res: express.Response, resourceId?: string, subject?: Pick<ActiveTransfer, "addonKey">): void;
  countBytes(res: express.Response, meta: TrafficMeta, session?: string): void;
  playbackMeta(stream: StreamItem): TrafficMeta;
  stats: Pick<StatsLog, "complete" | "activity">;
}

const MEDIA_TYPE = /^(?:video|audio)\/[a-z0-9.+-]+$|^application\/mp4$|^text\/vtt$/i;
const RANGE = /^bytes=\d{0,15}-\d{0,15}$/;

export function registerOnlineRoutes(app: express.Application, deps: OnlineDeps): void {
  const { online, ownerOf, sourceOf, playbackOwners, requireAccess, trackMedia, countBytes, playbackMeta, stats, currentSession, currentUser, store } = deps;
  const sidOf = (req: express.Request) => currentSession(req)?.sid;
  const metaOf = (stream: StreamItem): TrafficMeta =>
    ({ ...playbackMeta(stream), provider: "online", title: safeSourceText(playbackMeta(stream).title, stream) ?? "" });

  app.use("/api/online", (_req, res, next) => {
    res.setHeader("cache-control", "private, no-store");
    next();
  });

  app.post("/api/online", asyncRoute(async (req, res) => {
    const owner = ownerOf(req);
    const listed = sourceOf(req);
    const addonKey = listed.addonKey;
    if (!onlineSourceOf(listed) || !addonKey) throw new AppError("This source is not an online one.", "err.onlineNotAvailable", 400);
    if (store.settings().protectedPlayback !== true) throw onlineDisabled();
    const drm = (req.body.drm ?? "widevine") as OnlineDrm;
    if (!ONLINE_DRM.includes(drm)) throw new AppError("The protection asked for is not known.", "err.onlineNotAvailable", 400);
    const protocol = (req.body.protocol ?? ONLINE_PROTOCOL[drm]) as OnlineProtocol;
    if (!playableIn(drm, protocol)) {
      throw new AppError("The playback protocol is not supported by this protection.", "err.onlineNotAvailable", 400);
    }
    requireAccess(req, { addonKey });
    // Held like any other playback's source, so that whatever takes access away takes this too.
    const { stream, resourceId } = mediaResources.mediaStream(listed, owner);
    const disconnect = routeDisconnectSignal(req, res);
    try {
      const prepared = await online.prepare(addonKey, stream.onlineSource, drm, protocol, onlineDeviceOf(req.body.device), disconnect.signal);
      // Not awaited between here and the answer: access may have been withdrawn meanwhile.
      requireAccess(req, { addonKey });
      mediaResources.get(resourceId, owner.sid, "media");
      if (disconnect.signal.aborted) return void mediaResources.remove(resourceId);
      const started = online.open(prepared, owner, addonKey, resourceId);
      playbackOwners.set(started.id, { owner, resourceId, sourceId: String(req.body.sourceId) });
      const meta = metaOf(stream);
      const user = currentUser(req);
      void stats.complete(meta);
      stats.activity.record({ kind: "playback", title: meta.title, userId: user?.id, username: user?.username });
      log("INFO", "Online playback started", { id: started.id.slice(0, 8), addon: stream.addonName, user: user?.username });
      res.status(201).json(started);
    } catch (error) {
      mediaResources.remove(resourceId);
      if (disconnect.signal.aborted && res.destroyed) return;
      throw error;
    } finally { disconnect.dispose(); }
  }));

  app.get(["/api/online/:id/dash/film/manifest.mpd", "/api/online/:id/manifest.m3u8"], (req, res) => {
    const { text, type } = online.manifest(String(req.params.id), sidOf(req));
    res.type(type).send(text);
  });

  app.get("/api/online/:id/playlist/:index.m3u8", asyncRoute(async (req, res) => {
    const { text, type } = await online.playlist(String(req.params.id), sidOf(req), String(req.params.index));
    res.type(type).send(text);
  }));

  app.get("/api/online/:id/certificate", (req, res) => {
    res.type("application/octet-stream").send(online.certificate(String(req.params.id), sidOf(req)));
  });

  app.get("/api/online/:id/media/:entry/*rest", asyncRoute(async (req, res) => {
    // Express answers HEAD here too, and the whole piece would be fetched for nothing.
    if (req.method !== "GET") return void res.status(405).setHeader("allow", "GET").end();
    const id = String(req.params.id);
    const sid = sidOf(req);
    const range = req.headers.range;
    if (range !== undefined && !RANGE.test(range)) return void res.status(416).end();
    online.touch(id, sid);
    const resourceId = online.resourceOf(id)!;
    const stream = mediaResources.get(resourceId, sid, "media").stream;
    trackMedia(ownerOf(req), res, resourceId);
    const disconnect = routeDisconnectSignal(req, res);
    try {
      const upstream = await online.media(id, sid, String(req.params.entry), req.params.rest as unknown as string[], range, disconnect.signal);
      if (upstream.status !== 200 && upstream.status !== 206) {
        void upstream.body?.cancel().catch(() => undefined);
        return void res.status(upstream.status >= 400 && upstream.status < 500 ? upstream.status : 502).end();
      }
      const type = upstream.headers.get("content-type")?.split(";")[0].trim() ?? "";
      res.status(upstream.status);
      // Some services name MP4 sound the old way, which a browser's player does not accept.
      const known = type.toLowerCase() === "audio/x-m4a" ? "audio/mp4" : type;
      res.setHeader("content-type", MEDIA_TYPE.test(known) ? known : "application/octet-stream");
      for (const name of ["content-range", "accept-ranges", ...(upstream.headers.has("content-encoding") ? [] : ["content-length"])]) {
        const value = upstream.headers.get(name);
        if (value) res.setHeader(name, value);
      }
      countBytes(res, metaOf(stream), id);
      if (!upstream.body) return void res.end();
      await pipeline(Readable.fromWeb(upstream.body as Parameters<typeof Readable.fromWeb>[0]), res);
    } catch (error) {
      if (res.destroyed) return;
      if (res.headersSent) return void res.destroy();
      throw error;
    } finally { disconnect.dispose(); }
  }));

  app.post("/api/online/:id/license",
    (req, _res, next) => { online.touch(String(req.params.id), sidOf(req)); next(); },
    // Players send the request of the protection module as it is, without naming its type.
    express.raw({ type: () => true, limit: LICENSE_REQUEST_MAX, inflate: false }),
    asyncRoute(async (req, res) => {
      const disconnect = routeDisconnectSignal(req, res);
      try {
        const answer = await online.license(String(req.params.id), sidOf(req), req.body, req.query.key, disconnect.signal);
        res.type("application/octet-stream").send(answer);
      } catch (error) {
        if (res.destroyed) return;
        throw error;
      } finally { disconnect.dispose(); }
    }));

  app.post("/api/online/:id/ping", (req, res) => {
    const sid = sidOf(req);
    online.touch(String(req.params.id), sid);
    if (sid) mediaResources.keepListed(sid);
    res.status(204).end();
  });

  app.delete("/api/online/:id", (req, res) => {
    const id = String(req.params.id);
    // Somebody else's playback and one already over get the same answer.
    if (playbackOwners.get(id)?.owner.sid === sidOf(req)) online.stop(id);
    res.status(204).end();
  });
}

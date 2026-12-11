import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { AppError } from "./errors.js";
import { answerMediaFailure, failureCode, isMediaBytesPath, refusalCode } from "./media-failure.js";
import { ResourceError } from "./media-resources.js";

/** The central handler's media branch on a bare app: a media read gets its status alone,
 *  anything else the ordinary JSON answer. */
const mount = async (t: { after(fn: () => void): void }, routes: (app: express.Express) => void) => {
  const app = express();
  routes(app);
  app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    if (answerMediaFailure(error, req, res)) return;
    res.status(400).json({ error: error instanceof Error ? error.message : String(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

const fetchFailed = (code: string) => new TypeError("fetch failed", { cause: Object.assign(new Error("socket"), { code }) });

test("a source failure on a media read answers 502 with no body", async (t) => {
  const base = await mount(t, (app) => app.get("/api/media/:id", () => { throw fetchFailed("ECONNRESET"); }));
  const response = await fetch(`${base}/api/media/x`, { headers: { range: "bytes=3780707336-" } });
  assert.equal(response.status, 502);
  assert.equal(response.headers.get("content-length"), "0");
  assert.equal(response.headers.get("content-type"), null);
  assert.equal(await response.text(), "");
});

test("a media read keeps the resource's own status, still without a body", async (t) => {
  const base = await mount(t, (app) => {
    app.get("/api/media/:id", () => { throw new ResourceError(410, "RESOURCE_EXPIRED"); });
    app.get("/tv-addon/media/:ticket", () => { throw new ResourceError(404, "RESOURCE_NOT_FOUND"); });
  });
  const expired = await fetch(`${base}/api/media/x`);
  assert.equal(expired.status, 410);
  assert.equal(await expired.text(), "");
  const missing = await fetch(`${base}/tv-addon/media/ticket`);
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), "");
});

test("a media read that already sent part of the film is cut, not followed by an error", async (t) => {
  const base = await mount(t, (app) => app.get("/api/media/:id", (_req, res, next) => {
    res.writeHead(206, { "content-type": "video/mp4", "content-range": "bytes 0-999/1000", "content-length": "1000" });
    res.write(Buffer.alloc(100, 7), () => next(new Error("The source ended the transfer early.")));
  }));
  const url = new URL(`${base}/api/media/x`);
  const received = await new Promise<{ bytes: number; aborted: boolean }>((resolve, reject) => {
    const request = http.get({ host: url.hostname, port: url.port, path: url.pathname }, (reply) => {
      let bytes = 0;
      reply.on("data", (chunk: Buffer) => { bytes += chunk.length; });
      reply.on("aborted", () => resolve({ bytes, aborted: true }));
      reply.on("error", () => resolve({ bytes, aborted: true }));
      reply.on("end", () => resolve({ bytes, aborted: false }));
    });
    request.on("error", reject);
  });
  assert.deepEqual(received, { bytes: 100, aborted: true });
});

test("any other route keeps its JSON error", async (t) => {
  const base = await mount(t, (app) => app.get("/api/playback/:id", () => { throw new Error("gone"); }));
  const response = await fetch(`${base}/api/playback/x`);
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "gone" });
});

test("only the routes a media element reads count as media reads", () => {
  assert.equal(isMediaBytesPath("/api/media/abc"), true);
  assert.equal(isMediaBytesPath("/api/media/abc/u/signed"), true);
  assert.equal(isMediaBytesPath("/tv-addon/media/ticket"), true);
  assert.equal(isMediaBytesPath("/api/playback/abc/0/index.m3u8"), false);
  assert.equal(isMediaBytesPath("/api/media-servers"), false);
});

test("a connection the host refused is told apart from silence, aborts and our own refusals", () => {
  assert.equal(refusalCode(fetchFailed("ECONNREFUSED")), "ECONNREFUSED");
  assert.equal(refusalCode(new TypeError("fetch failed", { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) })), "UND_ERR_SOCKET");
  assert.equal(refusalCode(fetchFailed("ETIMEDOUT")), undefined);
  assert.equal(refusalCode(fetchFailed("ENOTFOUND")), undefined);
  assert.equal(refusalCode(Object.assign(new Error("aborted"), { name: "AbortError", code: "ECONNRESET" })), undefined);
  assert.equal(refusalCode(Object.assign(new AppError("Private address.", "err.privateAddress", 400), { code: "ECONNREFUSED" })), undefined);
  assert.equal(failureCode(fetchFailed("ECONNRESET")), "ECONNRESET");
  assert.equal(failureCode(new Error("plain")), undefined);
});

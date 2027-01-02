import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import express from "express";
import { configureSecureMode, contentSecurityPolicy, secureMode, securityHeaders, subtitleRendererPolicy } from "./secure.js";
import { spawnServer } from "./test-server.js";

test("an instance nobody configured is already secure", () => {
  assert.equal(secureMode(), true);
});

test("the policy lets nothing but this instance load anything", () => {
  configureSecureMode(() => true);
  const policy = contentSecurityPolicy();
  assert.match(policy, /img-src 'self' data: blob:(;|$)/);
  assert.doesNotMatch(policy, /frame-src/);
  for (const directive of ["default-src 'self'", "connect-src 'self'", "script-src 'self'", "frame-ancestors 'none'"]) {
    assert.ok(policy.includes(directive), `${directive} missing from ${policy}`);
  }
});

test("turned off in settings, remote artwork is allowed again", () => {
  configureSecureMode(() => false);
  try {
    assert.match(contentSecurityPolicy(), /img-src 'self' data: blob: https: http:/);
    assert.match(contentSecurityPolicy(), /frame-src 'self' https:\/\/www\.youtube-nocookie\.com/);
  }
  finally { configureSecureMode(() => true); }
});

test("only the worker that draws subtitles may compile WebAssembly, and nothing may evaluate text", async (t) => {
  const app = express();
  app.use(securityHeaders());
  app.use(subtitleRendererPolicy());
  app.use((_req, res) => { res.end("x"); });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const policy = async (target: string) => (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${target}`)).headers.get("content-security-policy")!;

  const worker = await policy("/assets/ass-renderer-Ab_1-x.js");
  assert.match(worker, /script-src 'self' 'wasm-unsafe-eval'(;|$)/);
  assert.equal(worker.replace(" 'wasm-unsafe-eval'", ""), contentSecurityPolicy());
  for (const target of ["/", "/index.html", "/assets/index-abc.js", "/assets/ass-renderer-a.js/x", "/x/assets/ass-renderer-a.js"]) {
    assert.equal(await policy(target), contentSecurityPolicy(), target);
  }
});

test("the page keeps its own policy also when it answers for a missing worker", async (t) => {
  const workDir = await mkdtemp(path.join(os.tmpdir(), "page-policy-"));
  const server = await spawnServer({ DATA_DIR: path.join(workDir, "data"), DOWNLOAD_DIR: path.join(workDir, "downloads"), LIBRARY_AUTO_SCAN: "0", ADDON_AUTO_REFRESH: "0" });
  t.after(async () => { await server.stop(); await rm(workDir, { recursive: true, force: true }); });

  const missing = await fetch(`${server.base}/assets/ass-renderer-missing.js`);
  assert.match(missing.headers.get("content-type") ?? "", /html/);
  assert.doesNotMatch(missing.headers.get("content-security-policy")!, /wasm/);
});

test("only the native apps may show films and pictures from the device's own address", async (t) => {
  const app = express();
  app.use(securityHeaders());
  app.get("/", (_req, res) => { res.end("page"); });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const port = (server.address() as { port: number }).port;
  const policy = async (agent: string) => (await fetch(`http://127.0.0.1:${port}/`, { headers: { "user-agent": agent } })).headers.get("content-security-policy")!;
  const phone = await policy("Mozilla/5.0 (iPhone) StremioOfflinePhone/1.0");
  assert.match(phone, /media-src pocket: 'self' blob: http:\/\/127\.0\.0\.1:\*;/);
  assert.match(phone, /img-src pocket: 'self'/);
  assert.match(phone, /connect-src 'self';/);
  assert.match(await policy("StremioOfflinePad/1.0"), /media-src pocket: /);
  const mac = await policy("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) StremioOfflineMac/1.0");
  assert.match(mac, /media-src pocket: 'self' blob: http:\/\/127\.0\.0\.1:\*;/);
  assert.match(mac, /img-src pocket: 'self'/);
  const ownServer = await policy("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) StremioOfflineMacServer/1.0");
  assert.match(ownServer, /media-src 'self' blob: http:\/\/127\.0\.0\.1:\*;/);
  assert.equal(ownServer.match(/127\.0\.0\.1/g)?.length, 1);
  assert.doesNotMatch(ownServer, /pocket:/);
  assert.doesNotMatch(await policy("Mozilla/5.0 Safari/605"), /pocket:|127\.0\.0\.1/);
});

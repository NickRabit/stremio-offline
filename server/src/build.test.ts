import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { APP_VERSION_HEADER, appVersionHeader, UNKNOWN_VERSION } from "./build.js";

const withServer = async (run: (base: string) => Promise<void>): Promise<void> => {
  const app = express();
  app.use(appVersionHeader("9.8.7"));
  app.use((_req, res, next) => {
    if (res.req.path === "/private") {
      res.sendStatus(401);
      return;
    }
    next();
  });
  app.get("/ok", (_req, res) => { res.sendStatus(200); });

  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
};

test("appVersionHeader sets the configured version on a 200 response", async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/ok`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get(APP_VERSION_HEADER), "9.8.7");
  });
});

test("appVersionHeader sets the configured version on a 401 answered later", async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/private`);
    assert.equal(response.status, 401);
    assert.equal(response.headers.get(APP_VERSION_HEADER), "9.8.7");
  });
});

test("appVersionHeader sends no header when the version is unknown", async () => {
  const app = express();
  app.use(appVersionHeader(UNKNOWN_VERSION));
  app.get("/ok", (_req, res) => { res.sendStatus(200); });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/ok`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get(APP_VERSION_HEADER), null);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

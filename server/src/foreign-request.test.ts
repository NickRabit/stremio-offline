import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import express from "express";
import { RepeatFilter } from "./access-log.js";
import { refuseForeignChanges } from "./foreign-request.js";

test("a change asked for by another site's page is refused, a read and the app's own change are not", async (t) => {
  const app = express();
  let reached = 0;
  const lines = new RepeatFilter();
  let logged = 0;
  t.mock.method(lines, "record", ((record) => (key: string) => { const line = record(key); if (line) logged += 1; return line; })(lines.record.bind(lines)));
  app.use("/api", refuseForeignChanges(lines));
  app.use("/api", (_req, res) => { reached += 1; res.status(204).end(); });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const ask = async (method: string, site?: string, path = "/auth/logout") =>
    (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api${path}`, { method, headers: site ? { "sec-fetch-site": site } : {} })).status;

  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    for (const site of ["same-site", "cross-site"]) assert.equal(await ask(method, site), 403, `${method} ${site}`);
    assert.equal(reached, 0);
    // No header: the television, Kodi, a script.
    for (const site of ["same-origin", "none", undefined]) assert.equal(await ask(method, site), 204, `${method} ${site}`);
    reached = 0;
  }
  for (const method of ["GET", "HEAD", "OPTIONS"]) assert.equal(await ask(method, "cross-site"), 204, method);

  // A page may make up as many addresses as it likes; the log gets one line a minute.
  for (let n = 0; n < 20; n += 1) assert.equal(await ask("POST", "cross-site", `/made-up/${n}`), 403);
  assert.equal(logged, 1);
});

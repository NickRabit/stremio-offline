import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { startPlexDevFixture } from "./plex-dev-fixture.mjs";

const listen = (server) => new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", () => resolve(server.address().port));
});

const close = (server) => new Promise((resolve, reject) => {
  server.closeAllConnections?.();
  server.close((error) => (error ? reject(error) : resolve()));
});

const request = (url, { method = "GET", headers = {} } = {}) => new Promise((resolve, reject) => {
  const outgoing = http.request(url, { method, headers }, (res) => {
    const chunks = [];
    res.on("data", (chunk) => chunks.push(chunk));
    res.on("end", () => resolve({
      status: res.statusCode,
      headers: res.headers,
      body: Buffer.concat(chunks),
    }));
  });
  outgoing.on("error", reject);
  outgoing.end();
});

test("the Plex dev fixture opens identity, checks the server token, and links a pin on the second poll", async () => {
  const seen = [];
  const pms = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    req.on("data", () => undefined);
    req.on("end", () => {
      seen.push({
        method: req.method,
        path: url.pathname,
        search: url.search,
        token: req.headers["x-plex-token"] ?? null,
        range: req.headers.range ?? null,
      });
      if (url.pathname === "/identity") {
        res.writeHead(200, { "content-type": "application/xml" });
        res.end('<MediaContainer machineIdentifier="dev-machine" version="1.2.3"></MediaContainer>');
        return;
      }
      if (url.pathname === "/library/sections") {
        const headers = { "content-type": "application/json", "x-fixture": "kept" };
        if (req.headers.range) {
          headers["content-range"] = "bytes 0-1/4";
          res.writeHead(206, headers);
          res.end("ab");
          return;
        }
        res.writeHead(200, headers);
        res.end('{"ok":true}');
        return;
      }
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("missing");
    });
  });
  const port = await listen(pms);
  const fixture = await startPlexDevFixture({
    plextvPort: 0,
    proxyPort: 0,
    pms: `http://127.0.0.1:${port}`,
  });
  try {
    const identity = await request(`${fixture.proxyUrl}/identity`);
    assert.equal(identity.status, 200);
    assert.match(identity.body.toString("utf8"), /machineIdentifier="dev-machine"/);
    assert.equal(seen.at(-1).token, null);

    const denied = await request(`${fixture.proxyUrl}/library/sections`);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers["content-type"], "application/json");
    assert.equal(seen.length, 1);

    const proxied = await request(`${fixture.proxyUrl}/library/sections?X-Plex-Token=dev-server-token`);
    assert.equal(proxied.status, 200);
    assert.equal(proxied.body.toString("utf8"), '{"ok":true}');
    assert.equal(proxied.headers["x-fixture"], "kept");
    assert.equal(proxied.headers["content-type"], "application/json");
    assert.equal(seen.at(-1).token, null);
    assert.equal(seen.at(-1).search, "");
    assert.equal(seen.at(-1).path, "/library/sections");

    const ranged = await request(`${fixture.proxyUrl}/library/sections`, {
      headers: { "x-plex-token": "dev-server-token", range: "bytes=0-1" },
    });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers["content-range"], "bytes 0-1/4");
    assert.equal(ranged.body.toString("utf8"), "ab");
    assert.equal(seen.at(-1).token, null);
    assert.equal(seen.at(-1).range, "bytes=0-1");

    const created = await request(`${fixture.plextvUrl}/api/v2/pins?strong=true`, { method: "POST" });
    assert.equal(created.status, 200);
    assert.equal(created.headers["content-type"], "application/json");
    const pin = JSON.parse(created.body.toString("utf8"));
    assert.equal(pin.authToken, null);
    assert.equal(pin.expiresIn, 900);
    assert.match(pin.code, /^[a-z]{25}$/);
    assert.equal(typeof pin.id, "number");
    assert.ok(pin.id >= 1001);

    const pending = await request(`${fixture.plextvUrl}/api/v2/pins/${pin.id}`);
    assert.equal(JSON.parse(pending.body.toString("utf8")).authToken, null);
    const linked = await request(`${fixture.plextvUrl}/api/v2/pins/${pin.id}`);
    assert.equal(JSON.parse(linked.body.toString("utf8")).authToken, "dev-account-token");

    const userDenied = await request(`${fixture.plextvUrl}/api/v2/user`);
    assert.equal(userDenied.status, 401);
    const user = await request(`${fixture.plextvUrl}/api/v2/user`, { headers: { "x-plex-token": "dev-account-token" } });
    assert.equal(user.status, 200);
    assert.equal(JSON.parse(user.body.toString("utf8")).username, "dev-owner");

    const resources = await request(`${fixture.plextvUrl}/api/v2/resources?includeHttps=1`, {
      headers: { "x-plex-token": "dev-account-token" },
    });
    assert.equal(resources.status, 200);
    const listed = JSON.parse(resources.body.toString("utf8"));
    assert.equal(listed[0].name, "Dev Plex");
    assert.equal(listed[0].owned, true);
    assert.equal(listed[0].productVersion, "1.2.3");
    assert.equal(listed[0].clientIdentifier, "dev-machine");
    assert.equal(listed[0].accessToken, "dev-server-token");
    assert.deepEqual(listed[0].connections, [{
      protocol: "http",
      address: "127.0.0.1",
      port: fixture.proxyPort,
      uri: fixture.proxyUrl,
      local: true,
      relay: false,
    }]);
    assert.equal(listed[1].owned, false);
    assert.equal(listed[1].provides, "server");
    assert.equal(listed[2].provides, "player");
    assert.equal(seen.some((entry) => entry.path === "/identity" && entry.token === null), true);
  } finally {
    await fixture.close();
    await close(pms);
  }
});

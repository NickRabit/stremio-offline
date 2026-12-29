import assert from "node:assert/strict";
import { createServer, type ServerResponse } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { messageKeyOf } from "./errors.js";
import { flushLog, initLogger, readLog } from "./logger.js";
import { privateAddressRefusal, publicAddon, publicAddonRestricted, publicFetch, redirectedHeaders, restoreAddonHosts, safeFetch, setDnsLookup, setFetchTransport, upstreamRequestHeaders, validateRemoteUrl } from "./security.js";
import { connectivity, OfflineError, isOfflineError, resetConnectivityForTests } from "./connectivity.js";
import { defaultDownloadSettings } from "./naming.js";
import type { AddonRecord } from "./types.js";

const source = new URL("https://provider.test/media");
const credentials = { Authorization: "Bearer secret", Cookie: "session=secret", "X-Api-Key": "secret", Referer: "https://provider.test/secret", Range: "bytes=10-20" };

type Lookup = NonNullable<Parameters<typeof setDnsLookup>[0]>;

/** A loopback server for the test's own traffic, counting the paths it was asked for. */
async function loopbackServer(handler: (path: string, response: ServerResponse) => void) {
  const hits: string[] = [];
  const server = createServer((request, response) => {
    hits.push(request.url ?? "");
    handler(request.url ?? "", response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    hits,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Test seam: answers each host from its list, repeating the last answer for later questions. */
function useLookup(t: TestContext, answers: Record<string, string[]>): void {
  const asked = new Map<string, number>();
  const lookup: Lookup = (hostname, options, callback) => {
    const list = answers[hostname] ?? ["127.0.0.1"];
    const index = Math.min(asked.get(hostname) ?? 0, list.length - 1);
    asked.set(hostname, (asked.get(hostname) ?? 0) + 1);
    const address = list[index]!;
    if (options.all) callback(null, [{ address, family: 4 }]);
    else callback(null, address, 4);
  };
  setDnsLookup(lookup);
  t.after(() => setDnsLookup());
}

const withEnv = (t: TestContext, name: string, value: string) => {
  process.env[name] = value;
  t.after(() => { delete process.env[name]; });
};

test("a public host fails immediately once the resolver is known to be unreachable", async () => {
  resetConnectivityForTests();
  let calls = 0;
  setDnsLookup((_hostname, _options, callback) => {
    calls += 1;
    setTimeout(() => callback(Object.assign(new Error("temporary DNS failure"), { code: "EAI_AGAIN" })), 100);
  });
  try {
    await assert.rejects(safeFetch("https://one.test/"));
    await new Promise((resolve) => setTimeout(resolve, 150));
    const before = calls;

    const started = performance.now();
    await assert.rejects(safeFetch("https://four.test/"), (error: unknown) => error instanceof OfflineError);
    assert.ok(performance.now() - started < 50, "the refused lookup did not reach the delayed resolver");
    assert.equal(calls, before);
  } finally {
    setDnsLookup();
    resetConnectivityForTests();
  }
});

test("ALLOW_PRIVATE_ADDONS keeps outage detection for public names and lets home names through", async (t) => {
  withEnv(t, "ALLOW_PRIVATE_ADDONS", "1");
  resetConnectivityForTests();
  const asked: string[] = [];
  setDnsLookup((hostname, _options, callback) => {
    asked.push(hostname);
    setTimeout(() => callback(Object.assign(new Error("temporary DNS failure"), { code: "EAI_AGAIN" })), 20);
  });
  try {
    await assert.rejects(safeFetch("https://one.test/"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    asked.length = 0;

    await assert.rejects(safeFetch("https://four.test/"), (error: unknown) => isOfflineError(error));
    assert.deepEqual(asked, [], "a public name is refused without asking the resolver");
    await assert.rejects(safeFetch("https://nas.local/"), (error: unknown) => !isOfflineError(error));
    assert.deepEqual(asked, ["nas.local"], "a home name still goes to the resolver");
  } finally {
    setDnsLookup();
    resetConnectivityForTests();
  }
});

test("an addon on the owner's own domain keeps working offline, and its home answer proves nothing", async (t) => {
  // Closed after each reply, so every request looks the name up again.
  const server = await loopbackServer((_path, response) => { response.writeHead(200, { "content-type": "text/plain", connection: "close" }); response.end("ok"); });
  t.after(server.close);
  withEnv(t, "ALLOW_PRIVATE_ADDONS", "1");
  resetConnectivityForTests();
  const asked: string[] = [];
  setDnsLookup((hostname, options, callback) => {
    asked.push(hostname);
    if (hostname === "addon.mydomain.test") {
      if (options.all) callback(null, [{ address: "127.0.0.1", family: 4 }]);
      else callback(null, "127.0.0.1", 4);
      return;
    }
    setTimeout(() => callback(Object.assign(new Error("temporary DNS failure"), { code: "EAI_AGAIN" })), 20);
  });
  try {
    assert.equal((await safeFetch(`http://addon.mydomain.test:${server.port}/manifest.json`)).status, 200);
    // The home answer must not become the host that cross-checks an outage.
    await assert.rejects(safeFetch("https://one.test/"));
    await new Promise((resolve) => setTimeout(resolve, 60));
    asked.length = 0;
    await assert.rejects(safeFetch("https://four.test/"), (error: unknown) => isOfflineError(error));
    assert.deepEqual(asked, [], "the server is offline for public names");

    assert.equal((await safeFetch(`http://addon.mydomain.test:${server.port}/manifest.json`)).status, 200);
    assert.deepEqual(asked, ["addon.mydomain.test"]);
  } finally {
    setDnsLookup();
    resetConnectivityForTests();
  }
});

test("an installed split-DNS addon is reachable on its first request after an offline restart", async (t) => {
  const server = await loopbackServer((_path, response) => response.end("ok"));
  t.after(server.close);
  withEnv(t, "ALLOW_PRIVATE_ADDONS", "1");
  resetConnectivityForTests();
  const asked: string[] = [];
  setDnsLookup((host, options, callback) => {
    asked.push(host);
    if (host === "api.themoviedb.org") {
      callback(Object.assign(new Error("temporary DNS failure"), { code: "EAI_AGAIN" }));
      return;
    }
    const address = host === "addon.example.org" ? "127.0.0.1" : "93.184.216.34";
    if (options.all) callback(null, [{ address, family: 4 }]);
    else callback(null, address, 4);
  });
  t.after(() => { setDnsLookup(); resetConnectivityForTests(); });
  const manifest = `http://addon.example.org:${server.port}/manifest.json`;
  restoreAddonHosts([manifest, "https://public.example/manifest.json"]);
  connectivity.recordLookupFailure("failed.example", "EAI_AGAIN");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(connectivity.state, "offline");
  assert.equal(await (await safeFetch(manifest)).text(), "ok");
  await assert.rejects(safeFetch("https://public.example"), isOfflineError);
  await assert.rejects(safeFetch("https://public.example"), isOfflineError);
  assert.equal(asked.filter((host) => host === "public.example").length, 1);
  assert.equal(connectivity.state, "offline");
});

test("names that do not exist never switch the server offline", async () => {
  resetConnectivityForTests();
  setDnsLookup((hostname, _options, callback) => {
    if (hostname === "good.test") callback(null, [{ address: "93.184.216.34", family: 4 }]);
    else callback(Object.assign(new Error("no such name"), { code: "ENOTFOUND" }));
  });
  try {
    for (const host of ["gone.test", "typo.test", "dead.test", "old.test"]) {
      await assert.rejects(validateRemoteUrl(`https://${host}/`), (error: unknown) => !(error instanceof OfflineError));
    }
    assert.equal((await validateRemoteUrl("https://good.test/")).hostname, "good.test");
  } finally {
    setDnsLookup();
    resetConnectivityForTests();
  }
});

test("a name that rebinds between the check and the connection is refused without a request", async (t) => {
  const server = await loopbackServer((_path, response) => { response.writeHead(200); response.end("ok"); });
  t.after(server.close);
  useLookup(t, { "nas.example": ["93.184.216.34", "127.0.0.1"] });

  await assert.rejects(safeFetch(`http://nas.example:${server.port}/admin`), (error: { messageKey?: string }) => {
    assert.equal(error.messageKey, "err.privateAddon");
    return true;
  });
  assert.deepEqual(server.hits, [], "the connection must not be opened at all");
});

test("an address the allow list covers still reaches the local server", async (t) => {
  const server = await loopbackServer((_path, response) => { response.writeHead(200, { "content-type": "text/plain" }); response.end("ok"); });
  t.after(server.close);
  withEnv(t, "ALLOW_ADDON_HOSTS", "lan.example");
  useLookup(t, { "lan.example": ["127.0.0.1"] });

  const response = await safeFetch(`http://lan.example:${server.port}/manifest.json`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "ok");
  assert.deepEqual(server.hits, ["/manifest.json"]);
});

test("ALLOW_PRIVATE_ADDONS reaches a local server", async (t) => {
  const server = await loopbackServer((_path, response) => { response.writeHead(200); response.end("ok"); });
  t.after(server.close);
  withEnv(t, "ALLOW_PRIVATE_ADDONS", "1");
  useLookup(t, { "local.example": ["127.0.0.1"] });

  assert.equal((await safeFetch(`http://local.example:${server.port}/manifest.json`)).status, 200);
  assert.deepEqual(server.hits, ["/manifest.json"]);
});

test("an IPv4-mapped loopback in hex form never reaches the listener", async (t) => {
  const server = await loopbackServer((_path, response) => { response.writeHead(200); response.end("ok"); });
  t.after(server.close);
  useLookup(t, { "::ffff:7f00:1": ["::ffff:7f00:1"] });

  await assert.rejects(safeFetch(`http://[::ffff:7f00:1]:${server.port}/`), (error: { messageKey?: string; vars?: Record<string, string> }) => {
    assert.equal(error.messageKey, "err.privateAddon");
    assert.equal(error.vars?.address, "::ffff:7f00:1");
    return true;
  });
  assert.deepEqual(server.hits, []);
});

test("mapped metadata, NAT64 and site-local literals are refused", async (t) => {
  useLookup(t, {
    "::ffff:a9fe:a9fe": ["::ffff:a9fe:a9fe"],
    "64:ff9b::a9fe:a9fe": ["64:ff9b::a9fe:a9fe"],
    "fec0::1": ["fec0::1"],
  });
  for (const raw of ["http://[::ffff:a9fe:a9fe]/latest/meta-data", "http://[64:ff9b::a9fe:a9fe]/", "http://[fec0::1]/"]) {
    const host = new URL(raw).hostname.replace(/^\[|\]$/g, "");
    await assert.rejects(validateRemoteUrl(raw), (error: { messageKey?: string; vars?: Record<string, string> }) => {
      assert.equal(error.messageKey, "err.privateAddon");
      assert.equal(error.vars?.address, host);
      return true;
    });
  }
});

test("a name that resolves to a mapped loopback at connection time is refused", async (t) => {
  const server = await loopbackServer((_path, response) => { response.writeHead(200); response.end("ok"); });
  t.after(server.close);
  useLookup(t, { "mapped.example": ["93.184.216.34", "::ffff:7f00:1"] });

  await assert.rejects(safeFetch(`http://mapped.example:${server.port}/admin`), (error: { messageKey?: string; vars?: Record<string, string> }) => {
    assert.equal(error.messageKey, "err.privateAddon");
    assert.equal(error.vars?.address, "::ffff:7f00:1");
    return true;
  });
  assert.deepEqual(server.hits, []);
});

test("ALLOW_ADDON_HOSTS for a named host still lets that host through", async (t) => {
  const server = await loopbackServer((_path, response) => { response.writeHead(200, { "content-type": "text/plain" }); response.end("ok"); });
  t.after(server.close);
  withEnv(t, "ALLOW_ADDON_HOSTS", "home.example");
  useLookup(t, { "home.example": ["127.0.0.1"] });

  const response = await safeFetch(`http://home.example:${server.port}/manifest.json`);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "ok");
  assert.deepEqual(server.hits, ["/manifest.json"]);
});

test("an IPv6 zone identifier is refused even where private addresses are allowed", async (t) => {
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; });
  for (const allowed of [false, true]) {
    if (allowed) process.env.ALLOW_PRIVATE_ADDONS = "1";
    for (const raw of ["http://[fe80::1%25eth0]/", "http://[fe80::1%eth0]/manifest.json", "http://["]) {
      await assert.rejects(validateRemoteUrl(raw), (error: { messageKey?: string }) => {
        assert.equal(error.messageKey, "err.invalidUrl");
        return true;
      });
    }
  }
});

test("a redirect to a name that rebinds is refused the same way", async (t) => {
  let port = 0;
  const server = await loopbackServer((path, response) => {
    if (path === "/start") {
      response.writeHead(302, { location: `http://nas.example:${port}/admin` });
      response.end();
      return;
    }
    response.writeHead(200);
    response.end("ok");
  });
  port = server.port;
  t.after(server.close);
  withEnv(t, "ALLOW_ADDON_HOSTS", "start.example");
  useLookup(t, { "start.example": ["127.0.0.1"], "nas.example": ["93.184.216.34", "127.0.0.1"] });

  await assert.rejects(safeFetch(`http://start.example:${port}/start`), (error: { messageKey?: string }) => {
    assert.equal(error.messageKey, "err.privateAddon");
    return true;
  });
  assert.deepEqual(server.hits, ["/start"]);
});

test("redirects preserve source headers only within the same origin", () => {
  assert.equal(redirectedHeaders(credentials, source, new URL("/next", source)).get("authorization"), "Bearer secret");
  for (const target of ["https://cdn.test/media", "http://provider.test/media", "https://provider.test:444/media"]) {
    assert.deepEqual(Object.fromEntries(redirectedHeaders(credentials, source, new URL(target))), { range: "bytes=10-20" });
  }
});

test("redirect bodies are canceled and credentials cannot return after an origin change", async (t) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; });
  let canceled = 0;
  const calls: Headers[] = [];
  setFetchTransport(async (_url, init) => {
    calls.push(new Headers(init.headers));
    if (calls.length === 3) return new Response("media");
    return new Response(new ReadableStream({ cancel() { canceled++; } }), {
      status: 302, headers: { location: calls.length === 1 ? "https://cdn.test/media" : source.href },
    });
  });
  t.after(() => setFetchTransport());
  const response = await safeFetch(source.href, { headers: credentials });
  assert.equal(await response.text(), "media");
  assert.equal(canceled, 2);
  assert.equal(upstreamRequestHeaders(response).get("authorization"), null);
  assert.equal(calls[0].get("authorization"), "Bearer secret");
  assert.equal(calls[1].get("authorization"), null);
  assert.equal(calls[2].get("authorization"), null);
  assert.equal(calls[2].get("range"), "bytes=10-20");
});

test("invalid, missing and excessive redirects cancel their bodies before failing", async (t) => {
  process.env.ALLOW_PRIVATE_ADDONS = "1";
  t.after(() => { delete process.env.ALLOW_PRIVATE_ADDONS; });
  t.after(() => setFetchTransport());
  for (const location of [undefined, "file:///secret", "https://cdn.test/loop"]) {
    let canceled = 0;
    setFetchTransport(async () => new Response(new ReadableStream({ cancel() { canceled++; } }), {
      status: 302, headers: location ? { location } : {},
    }));
    await assert.rejects(safeFetch(source.href, {}, 1));
    assert.equal(canceled, location === "https://cdn.test/loop" ? 2 : 1);
    setFetchTransport();
  }
});

const sampleAddon = (): AddonRecord => ({
  key: "abc",
  manifestUrl: "https://torrentio.strem.fun/secret-token/manifest.json",
  role: "source",
  enabled: true,
  globalSearch: false,
  addedAt: "2026-01-01T00:00:00.000Z",
  downloadSettings: defaultDownloadSettings(),
  manifest: {
    id: "com.torrentio",
    name: "Torrentio",
    version: "1.2.3",
    description: "Streams",
    logo: "https://torrentio.strem.fun/logo.png",
    resources: ["stream", { name: "catalog", types: ["movie"] }],
    types: ["movie"],
    idPrefixes: ["tt"],
    catalogs: [{ type: "movie", id: "top" }],
    behaviorHints: { configurable: true, configurationRequired: true, p2p: true },
  },
});

test("publicAddonRestricted is an allowlist and drops token-adjacent fields", () => {
  const addon = sampleAddon();
  (addon.manifest as { extra?: string }).extra = "should-not-leak";
  const published = publicAddonRestricted(addon);
  assert.deepEqual(Object.keys(published).sort(), ["allowedUsers", "enabled", "essential", "globalSearch", "key", "manifest", "role", "showInContinueWatching", "showOnHome"]);
  assert.deepEqual(Object.keys(published.manifest).sort(), ["behaviorHints", "description", "id", "logo", "name", "resources", "version"]);
  assert.equal("displayUrl" in published, false);
  assert.equal("downloadSettings" in published, false);
  assert.equal("addedAt" in published, false);
  assert.equal("configurable" in published, false);
  assert.equal("extra" in published.manifest, false);
  assert.equal("catalogs" in published.manifest, false);
  assert.deepEqual(published.manifest.resources, ["stream", { name: "catalog" }]);
  assert.deepEqual(published.manifest.behaviorHints, { p2p: true });
  assert.equal(published.manifest.logo, "https://torrentio.strem.fun/logo.png");
  assert.equal(published.globalSearch, false);
  assert.equal(published.showInContinueWatching, true);
  assert.equal(published.showOnHome, true);
  assert.deepEqual(published.allowedUsers, [], "the grants are shown, as the library view shows visibleTo");
});

test("publicAddon still redacts the path but keeps downloadSettings", () => {
  const published = publicAddon(sampleAddon());
  assert.equal(published.displayUrl, "https://torrentio.strem.fun/…/manifest.json");
  assert.ok(published.downloadSettings);
  assert.equal(published.globalSearch, false);
  assert.equal(published.showInContinueWatching, true);
  assert.equal(published.showOnHome, true);
});

test("a private address is refused with a translatable message that names the way out", async () => {
  await assert.rejects(validateRemoteUrl("http://127.0.0.1:7000/manifest.json"), (error: { messageKey?: string; vars?: Record<string, string> }) => {
    assert.equal(error.messageKey, "err.privateAddon");
    assert.deepEqual(error.vars, { host: "127.0.0.1", address: "127.0.0.1" });
    return true;
  });
  const server = privateAddressRefusal("nas.local", "192.168.1.20", {});
  assert.match(server.message, /ALLOW_ADDON_HOSTS=nas\.local/);
});

test("the desktop app's own backend points at its switch, not at an environment it cannot edit", () => {
  const desktop = privateAddressRefusal("nas.local", "192.168.1.20", { DESKTOP_LOCAL_BACKEND: "1" });
  assert.equal(desktop.messageKey, "err.privateAddonDesktop");
  assert.deepEqual(desktop.vars, { host: "nas.local", address: "192.168.1.20" });
  assert.doesNotMatch(desktop.message, /ALLOW_/);
  assert.match(desktop.message, /Allow addons on my home network/);
});

test("an address reached for a browser stays off the home network even where addons may live on it", async (t) => {
  withEnv(t, "ALLOW_PRIVATE_ADDONS", "1");
  withEnv(t, "ALLOW_ADDON_HOSTS", "nas.example");
  useLookup(t, { "nas.example": ["192.168.1.2"], "turning.example": ["93.184.216.34", "127.0.0.1"], "film.example": ["93.184.216.34"] });
  const asked: string[] = [];
  setFetchTransport(async (url) => { asked.push(url.href); return new Response("ok"); });
  t.after(() => setFetchTransport());
  for (const address of ["https://nas.example/a", "https://127.0.0.1/a", "https://[::1]/a", "https://[::ffff:10.0.0.1]/a", "https://2130706433/a", "http://film.example/a", "file:///etc/passwd", "https://u:p@film.example/a"]) {
    await assert.rejects(publicFetch(address), address);
  }
  assert.deepEqual(asked, []);
  assert.equal((await publicFetch("https://film.example/a")).url, "https://film.example/a");
  assert.equal((await validateRemoteUrl("https://nas.example/a")).hostname, "nas.example", "an addon there keeps working");

  // The name changes its mind between the check and the connection.
  setFetchTransport();
  await assert.rejects(publicFetch("https://turning.example/a"), (error) => messageKeyOf(error) === "err.privateAddon");
});

test("the log never names such an address, not even when it is refused or the internet goes", async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), "public-log-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await initLogger(folder);
  resetConnectivityForTests({ confirmIntervalMs: 0 });
  t.after(() => resetConnectivityForTests());
  let down = false;
  let turned = false;
  setDnsLookup((host, options, callback) => {
    if (down) return callback(Object.assign(new Error("down"), { code: "EAI_AGAIN" }));
    const address = host === "home.service.example" || (host === "turning.service.example" && turned) ? "192.168.1.2" : "93.184.216.34";
    turned ||= host === "turning.service.example";
    if (options.all) callback(null, [{ address, family: 4 }]); else callback(null, address, 4);
  });
  t.after(() => setDnsLookup());
  for (const host of ["home", "turning"]) await assert.rejects(publicFetch(`https://${host}.service.example/a`));
  setFetchTransport(async () => new Response("ok"));
  t.after(() => setFetchTransport());
  await publicFetch("https://film.service.example/a");
  down = true;
  await assert.rejects(publicFetch("https://film.service.example/b"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  await flushLog();
  const lines = JSON.stringify(await readLog());
  assert.match(lines, /Blocked an address/);
  assert.match(lines, /internet connection looks down/);
  assert.doesNotMatch(lines, /service\.example|192\.168\.1\.2/);
});

test("a redirect of such an address is checked again and carries no token to another host", async (t) => {
  useLookup(t, { "film.example": ["93.184.216.34"], "other.example": ["93.184.216.35"], "nas.example": ["192.168.1.2"] });
  let next = "https://other.example/b";
  const seen: Array<[string, string | null]> = [];
  setFetchTransport(async (url, init) => {
    seen.push([url.href, new Headers(init.headers).get("x-token")]);
    return url.hostname === "film.example" ? new Response(null, { status: 302, headers: { location: next } }) : new Response("ok");
  });
  t.after(() => setFetchTransport());
  const init = { headers: { "x-token": "secret" } };
  assert.equal((await publicFetch("https://film.example/a", init)).url, "https://other.example/b");
  assert.deepEqual(seen, [["https://film.example/a", "secret"], ["https://other.example/b", null]]);
  for (next of ["https://nas.example/b", "http://other.example/b", "https://film.example/a"]) await assert.rejects(publicFetch("https://film.example/a", init), next);
  next = "https://other.example/b";
  await assert.rejects(publicFetch("https://film.example/a", { method: "POST" }, 0), "no redirect where none is allowed");
});

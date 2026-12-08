// Development stand-in for plex.tv plus a token check in front of a local PMS.
// Not part of the image. Node built-ins only.
import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { pathToFileURL } from "node:url";

const ACCOUNT_TOKEN = "dev-account-token";
const SERVER_TOKEN = "dev-server-token";
const JSON_TYPE = "application/json";

const pinCode = () => {
  const alphabet = "abcdefghijklmnopqrstuvwxyz";
  const bytes = randomBytes(25);
  let code = "";
  for (const byte of bytes) code += alphabet[byte % 26];
  return code;
};

const listen = (server, port) => new Promise((resolve, reject) => {
  const fail = (error) => reject(error);
  server.once("error", fail);
  server.listen(port, "127.0.0.1", () => {
    server.off("error", fail);
    const address = server.address();
    resolve(typeof address === "object" && address !== null ? address.port : port);
  });
});

const closeServer = (server) => new Promise((resolve, reject) => {
  server.closeAllConnections?.();
  server.close((error) => (error ? reject(error) : resolve()));
});

const pathnameOf = (raw) => {
  try { return new URL(raw ?? "/", "http://127.0.0.1").pathname; }
  catch { return "/"; }
};

const logRequest = (name, req) => {
  console.log(`${name} ${req.method} ${pathnameOf(req.url)}`);
};

const sendJson = (res, status, body) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": JSON_TYPE, "content-length": Buffer.byteLength(payload) });
  res.end(payload);
};

const queryToken = (url) => {
  for (const [key, value] of url.searchParams) {
    if (key.toLowerCase() === "x-plex-token") return value;
  }
  return undefined;
};

const tokenMatches = (req, url, expected) => {
  const header = req.headers["x-plex-token"];
  if (header === expected) return true;
  return queryToken(url) === expected;
};

const stripTokenQuery = (url) => {
  for (const key of [...url.searchParams.keys()]) {
    if (key.toLowerCase() === "x-plex-token") url.searchParams.delete(key);
  }
};

const portOf = (value, flag) => {
  if (!/^\d+$/.test(value ?? "")) throw new Error(`${flag} needs a port from 0 to 65535.`);
  const port = Number(value);
  if (port > 65_535) throw new Error(`${flag} needs a port from 0 to 65535.`);
  return port;
};

const pmsUrl = (raw) => {
  let url;
  try { url = new URL(raw); }
  catch { throw new Error("--pms must be an http(s) URL."); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("--pms must be an http(s) URL.");
  return url;
};

const requestText = (target) => new Promise((resolve, reject) => {
  const lib = target.protocol === "https:" ? https : http;
  const req = lib.request(target, { method: "GET" }, (res) => {
    const chunks = [];
    let size = 0;
    res.on("data", (chunk) => {
      size += chunk.length;
      if (size > 65_536) {
        req.destroy(new Error("The PMS identity is too large."));
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", () => resolve({
      status: res.statusCode ?? 0,
      type: String(res.headers["content-type"] ?? ""),
      body: Buffer.concat(chunks).toString("utf8"),
    }));
  });
  req.setTimeout(5_000, () => req.destroy(new Error("The PMS identity timed out.")));
  req.on("error", reject);
  req.end();
});

const readIdentity = (body, contentType) => {
  const trimmed = body.trim();
  if (contentType.includes("json") || trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed);
    const container = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      && parsed.MediaContainer !== null && typeof parsed.MediaContainer === "object"
      ? parsed.MediaContainer
      : parsed;
    return {
      version: typeof container.version === "string" ? container.version : undefined,
      machineIdentifier: typeof container.machineIdentifier === "string" ? container.machineIdentifier : undefined,
    };
  }
  return {
    version: /(?:^|\s)version="([^"]*)"/.exec(body)?.[1],
    machineIdentifier: /(?:^|\s)machineIdentifier="([^"]*)"/.exec(body)?.[1],
  };
};

const identityTarget = (pms) => {
  const url = new URL(pms.href);
  const base = url.pathname.replace(/\/$/, "");
  url.pathname = `${base}/identity`;
  url.search = "";
  url.hash = "";
  return url;
};

const forwardTarget = (pms, pathname, search) => {
  const url = new URL(pms.href);
  const base = url.pathname.replace(/\/$/, "");
  url.pathname = `${base}${pathname}`;
  url.search = search;
  url.hash = "";
  return url;
};

/** Starts the fake plex.tv and the token proxy. A port of 0 asks the OS for an ephemeral port. */
export async function startPlexDevFixture(options = {}) {
  const plextvPort = options.plextvPort ?? 32510;
  const proxyPort = options.proxyPort ?? 32500;
  const pms = pmsUrl(options.pms ?? "http://127.0.0.1:32499");
  const pins = new Map();
  let created = 0;
  let proxyServer;

  const plextv = http.createServer((req, res) => {
    logRequest("plextv", req);
    req.resume();
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "POST" && url.pathname === "/api/v2/pins") {
      created += 1;
      const pin = {
        id: 1000 + created,
        code: pinCode(),
        expiresIn: 900,
        expiresAt: new Date(Date.now() + 900_000).toISOString(),
        polls: 0,
      };
      pins.set(String(pin.id), pin);
      sendJson(res, 200, { id: pin.id, code: pin.code, expiresIn: pin.expiresIn, expiresAt: pin.expiresAt, authToken: null });
      return;
    }
    const pinMatch = /^\/api\/v2\/pins\/(\d+)$/.exec(url.pathname);
    if (req.method === "GET" && pinMatch) {
      const pin = pins.get(pinMatch[1]);
      if (!pin) {
        sendJson(res, 404, { error: "not-found" });
        return;
      }
      pin.polls += 1;
      sendJson(res, 200, {
        id: pin.id,
        code: pin.code,
        expiresIn: pin.expiresIn,
        expiresAt: pin.expiresAt,
        authToken: pin.polls >= 2 ? ACCOUNT_TOKEN : null,
      });
      return;
    }
    if (req.method === "GET" && (url.pathname === "/api/v2/user" || url.pathname === "/api/v2/resources")) {
      if (!tokenMatches(req, url, ACCOUNT_TOKEN)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (url.pathname === "/api/v2/user") {
        sendJson(res, 200, {
          id: 4242,
          uuid: "dev",
          username: "dev-owner",
          restricted: false,
          home: false,
          homeAdmin: false,
        });
        return;
      }
      const publishedProxy = proxyServer.address();
      const port = typeof publishedProxy === "object" && publishedProxy !== null ? publishedProxy.port : proxyPort;
      requestText(identityTarget(pms)).then((identityResponse) => {
        if (identityResponse.status !== 200) {
          sendJson(res, 502, { error: "identity-unavailable" });
          return;
        }
        let identity;
        try { identity = readIdentity(identityResponse.body, identityResponse.type); }
        catch {
          sendJson(res, 502, { error: "identity-unavailable" });
          return;
        }
        if (!identity.version || !identity.machineIdentifier) {
          sendJson(res, 502, { error: "identity-unavailable" });
          return;
        }
        const uri = `http://127.0.0.1:${port}`;
        sendJson(res, 200, [
          {
            name: "Dev Plex",
            provides: "server",
            owned: true,
            productVersion: identity.version,
            clientIdentifier: identity.machineIdentifier,
            accessToken: SERVER_TOKEN,
            connections: [{
              protocol: "http",
              address: "127.0.0.1",
              port,
              uri,
              local: true,
              relay: false,
            }],
          },
          {
            name: "Shared",
            provides: "server",
            owned: false,
            productVersion: "1.0.0",
            clientIdentifier: "dev-shared",
            connections: [],
          },
          {
            name: "Dev Player",
            provides: "player",
            owned: true,
            productVersion: "1.0.0",
            clientIdentifier: "dev-player",
            connections: [],
          },
        ]);
      }).catch(() => {
        if (!res.headersSent) sendJson(res, 502, { error: "identity-unavailable" });
        else res.end();
      });
      return;
    }
    sendJson(res, 404, { error: "not-found" });
  });

  proxyServer = http.createServer((req, res) => {
    logRequest("proxy", req);
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/identity" && !tokenMatches(req, url, SERVER_TOKEN)) {
      req.resume();
      sendJson(res, 401, { error: "unauthorized" });
      return;
    }
    stripTokenQuery(url);
    const target = forwardTarget(pms, url.pathname, url.search);
    const headers = { ...req.headers };
    delete headers["x-plex-token"];
    headers.host = target.host;
    const lib = target.protocol === "https:" ? https : http;
    const upstream = lib.request(target, { method: req.method, headers }, (up) => {
      const responseHeaders = { ...up.headers };
      delete responseHeaders["transfer-encoding"];
      delete responseHeaders.connection;
      res.writeHead(up.statusCode ?? 502, responseHeaders);
      up.pipe(res);
    });
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end();
    });
    req.pipe(upstream);
  });

  const actualPlextv = await listen(plextv, plextvPort);
  let actualProxy;
  try {
    actualProxy = await listen(proxyServer, proxyPort);
  } catch (error) {
    await closeServer(plextv);
    throw error;
  }

  return {
    plextvPort: actualPlextv,
    proxyPort: actualProxy,
    plextvUrl: `http://127.0.0.1:${actualPlextv}`,
    proxyUrl: `http://127.0.0.1:${actualProxy}`,
    async close() {
      await closeServer(proxyServer);
      await closeServer(plextv);
    },
  };
}

const parseArgs = (argv) => {
  const options = { plextvPort: 32510, proxyPort: 32500, pms: "http://127.0.0.1:32499" };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const value = argv[index + 1];
    if (arg === "--plextv-port") options.plextvPort = portOf(value, arg);
    else if (arg === "--proxy-port") options.proxyPort = portOf(value, arg);
    else if (arg === "--pms") {
      if (value === undefined) throw new Error("--pms needs a URL.");
      options.pms = value;
    } else throw new Error(`Unknown argument ${arg}.`);
    index += 1;
  }
  return options;
};

const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  let fixture;
  try {
    fixture = await startPlexDevFixture(parseArgs(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  console.log(`fake plex.tv on ${fixture.plextvUrl}`);
  console.log(`token proxy on ${fixture.proxyUrl}`);
  const stop = () => { fixture.close().then(() => process.exit(0), () => process.exit(1)); };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

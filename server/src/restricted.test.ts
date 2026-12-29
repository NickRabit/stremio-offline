import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { Request, Response } from "express";
import {
  ALLOWED_MUTATIONS,
  DENIED_GETS,
  RestrictedError,
  isAllowedMutation,
  isDeniedGet,
  logoutDenied,
  restrictedMiddleware,
  restrictedMode,
} from "./restricted.js";
import { OPEN_PATHS } from "./roles.js";

const setFlag = (value: string | undefined) => {
  if (value === undefined) delete process.env.RESTRICTED_MODE;
  else process.env.RESTRICTED_MODE = value;
};

test("restrictedMode is true only for the character 1", (t) => {
  const previous = process.env.RESTRICTED_MODE;
  t.after(() => setFlag(previous));
  setFlag("1");
  assert.equal(restrictedMode(), true);
  for (const value of ["0", "", "true", "yes", "on"] as const) {
    setFlag(value);
    assert.equal(restrictedMode(), false, value);
  }
  setFlag(undefined);
  assert.equal(restrictedMode(), false);
});

test("RestrictedError is a 403 with err.restricted", () => {
  const error = new RestrictedError();
  assert.equal(error.status, 403);
  assert.equal(error.messageKey, "err.restricted");
  assert.equal(error.message, "This instance is in restricted mode.");
});

test("secret GETs match DENIED_GETS and ordinary GETs do not", () => {
  assert.equal(isDeniedGet("GET", "/addons/abc/export"), true);
  assert.equal(isDeniedGet("GET", "/settings/export"), true);
  assert.equal(isDeniedGet("GET", "/logs"), true);
  assert.equal(isDeniedGet("GET", "/diagnostics"), true);
  assert.equal(isDeniedGet("GET", "/security/rules"), true);
  assert.equal(isDeniedGet("GET", "/security/locks"), true);
  assert.equal(isDeniedGet("GET", "/live"), true, "guests share an account, and with it its televisions");
  assert.equal(isDeniedGet("GET", "/live/targets"), true);
  assert.equal(isDeniedGet("GET", "/live/clock"), true);
  assert.equal(isDeniedGet("GET", "/parties"), true);
  assert.equal(isDeniedGet("GET", "/addons"), false);
  assert.equal(isDeniedGet("GET", "/catalogs"), false);
  assert.equal(isDeniedGet("GET", "/downloads"), false);
  assert.equal(isDeniedGet("GET", "/watchlist"), false);
  assert.equal(isDeniedGet("GET", "/resume"), false, "the account's own Continue watching list stays readable");
  assert.equal(isDeniedGet("GET", "/playback/x/1/master.m3u8"), false);
  assert.equal(isDeniedGet("POST", "/settings/export"), false);
  assert.equal(isDeniedGet("GET", "/libraries/browse"), true, "the picker names directories on the host");
  assert.equal(isDeniedGet("GET", "/libraries/grants"), true);
  assert.equal(isDeniedGet("GET", "/libraries/lib_00000001/split-plan"), true, "the split plan names the root and what lies under it");
  assert.equal(isDeniedGet("GET", "/libraries"), false, "the list stays readable, minus the roots");
  assert.equal(isDeniedGet("GET", "/media-servers"), true, "the admin inventory names remote addresses and account ids");
  assert.equal(isDeniedGet("GET", "/media-servers/export"), true, "the remote export names server addresses too");
  assert.equal(isDeniedGet("GET", "/admin/source-profiles"), true, "the administrator catalogue carries raw profile definitions");
  assert.equal(isDeniedGet("GET", "/media-servers/mconn_00000000000000000000000000000001/libraries"), true);
  assert.equal(isDeniedGet("GET", "/media-servers/mconn_00000000000000000000000000000001"), false, "there is no such admin GET");
  assert.equal(isDeniedGet("GET", "/media-servers-other"), false, "the pattern does not widen to a prefix");
  assert.equal(isDeniedGet("GET", "/remote-libraries"), false, "granted remote metadata stays readable");
  assert.equal(isDeniedGet("GET", "/trackers"), false, "the account's link overview stays readable");
  assert.equal(isDeniedGet("GET", "/trackers/trakt/connect"), true, "the pending device code is a secret");
  assert.equal(isDeniedGet("GET", "/remote-libraries/rlib_00000000000000000000000000000001/items"), false);
  assert.equal(isDeniedGet("GET", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1"), false);
});

test("deny rules see the path the router matched: case and one trailing slash", () => {
  for (const path of ["/media-servers", "/media-servers/", "/MEDIA-SERVERS", "/Media-Servers/"]) {
    assert.equal(isDeniedGet("GET", path), true, path);
  }
  for (const path of ["/settings/export/", "/SETTINGS/EXPORT", "/logs/", "/LOGS", "/libraries/browse/", "/addons/abc/export/", "/admin/source-profiles/", "/ADMIN/SOURCE-PROFILES"]) {
    assert.equal(isDeniedGet("GET", path), true, path);
  }
  assert.equal(isDeniedGet("GET", `/media-servers/${"mconn_0".padEnd(38, "0")}/libraries/`), true);
  // Near misses that are not the same route as far as the router is concerned.
  assert.equal(isDeniedGet("GET", "/media-servers-extra"), false);
  assert.equal(isDeniedGet("GET", "/media-servers/abc"), false);
  assert.equal(isDeniedGet("GET", "/logs/extra"), false);
  assert.equal(isDeniedGet("GET", "/logs//"), false, "only one trailing slash is an equivalence");
  // Member metadata stays readable, and no write is exempted.
  assert.equal(isDeniedGet("GET", "/remote-libraries/"), false);
  assert.equal(isDeniedGet("GET", "/remote-libraries/x/items/"), false);
  assert.equal(isAllowedMutation("POST", "/Media-Servers/Import"), false);
  assert.equal(isAllowedMutation("DELETE", "/Remote-Libraries/x/"), false);
});

test("ALLOWED_MUTATIONS covers the demo writes and omits configuration", () => {
  assert.equal(isAllowedMutation("POST", "/auth/logout"), true);
  assert.equal(isAllowedMutation("POST", "/watchlist"), true);
  assert.equal(isAllowedMutation("PATCH", "/views"), true);
  assert.equal(isAllowedMutation("PATCH", "/search/preferences"), true);
  assert.equal(isAllowedMutation("POST", "/search/history"), true);
  assert.equal(isAllowedMutation("POST", "/search/history/forget"), true);
  assert.equal(isAllowedMutation("DELETE", "/search/history"), true);
  assert.equal(isAllowedMutation("POST", "/search/everywhere"), true);
  assert.equal(isAllowedMutation("POST", "/search/everywhere/ss_abc/poll"), true);
  assert.equal(isAllowedMutation("POST", "/search/everywhere/ss_abc/page"), true);
  assert.equal(isAllowedMutation("POST", "/search/everywhere/ss_abc/sources/s0/retry"), true);
  assert.equal(isAllowedMutation("DELETE", "/search/everywhere/ss_abc"), true);
  assert.equal(isAllowedMutation("DELETE", "/search/everywhere/ss_abc/poll"), false);
  assert.equal(isAllowedMutation("POST", "/search/catalog"), true);
  assert.equal(isAllowedMutation("POST", "/search/catalog/cs_abc/poll"), true);
  assert.equal(isAllowedMutation("POST", "/search/catalog/cs_abc/page"), true);
  assert.equal(isAllowedMutation("DELETE", "/search/catalog/cs_abc"), true);
  assert.equal(isAllowedMutation("DELETE", "/search/catalog/cs_abc/poll"), false);
  assert.equal(isAllowedMutation("POST", "/progress"), true);
  assert.equal(isAllowedMutation("POST", "/progress/offline"), true);
  assert.equal(isAllowedMutation("POST", "/progress/forget"), true);
  assert.equal(isAllowedMutation("DELETE", "/progress/movie:tt1"), true);
  assert.equal(isAllowedMutation("POST", "/remote-libraries/rlib_00000000000000000000000000000001/items/item-1/playing"), true);
  assert.equal(isAllowedMutation("POST", "/library/favorite"), true);
  assert.equal(isAllowedMutation("POST", "/library/source"), true);
  assert.equal(isAllowedMutation("POST", "/library/rename"), true);
  assert.equal(isAllowedMutation("POST", "/library/move"), true);
  assert.equal(isAllowedMutation("POST", "/library/match"), true);
  assert.equal(isAllowedMutation("POST", "/library/scan"), true);
  assert.equal(isAllowedMutation("POST", "/library/scan/stop"), true);
  assert.equal(isAllowedMutation("DELETE", "/library/suggestion"), true);
  assert.equal(isAllowedMutation("DELETE", "/library/item"), true);
  assert.equal(isAllowedMutation("POST", "/downloads"), true);
  assert.equal(isAllowedMutation("POST", "/downloads/bulk"), true);
  assert.equal(isAllowedMutation("POST", "/downloads/bulk/prepare"), true);
  assert.equal(isAllowedMutation("POST", "/downloads/actions"), true);
  assert.equal(isAllowedMutation("POST", "/downloads/reorder"), true);
  assert.equal(isAllowedMutation("POST", "/downloads/job-1/pause"), true);
  assert.equal(isAllowedMutation("POST", "/downloads/job-1/resume"), true);
  assert.equal(isAllowedMutation("POST", "/downloads/job-1/retry"), true);
  assert.equal(isAllowedMutation("POST", "/downloads/job-1/move"), true);
  assert.equal(isAllowedMutation("DELETE", "/downloads/job-1"), true);
  assert.equal(isAllowedMutation("DELETE", "/downloads"), true);
  assert.equal(isAllowedMutation("POST", "/device-download"), true);
  assert.equal(isAllowedMutation("POST", "/device-source"), true);
  assert.equal(isAllowedMutation("DELETE", "/device-transfers/x"), true);
  assert.equal(isAllowedMutation("DELETE", "/device-transfers"), true);
  assert.equal(isAllowedMutation("POST", "/client-log"), true);
  assert.equal(isAllowedMutation("POST", "/client-log/bundle"), true, "a television's report is a write like the one line beside it");
  assert.equal(isAllowedMutation("POST", "/inspect"), true);
  assert.equal(isAllowedMutation("POST", "/playback"), true);
  assert.equal(isAllowedMutation("POST", "/playback/abc/ping"), true);
  assert.equal(isAllowedMutation("POST", "/playback/abc/seek"), true);
  assert.equal(isAllowedMutation("POST", "/playback/abc/sidecar/seek"), true);
  assert.equal(isAllowedMutation("POST", "/playback/abc/escalate"), true);
  assert.equal(isAllowedMutation("POST", "/playback/abc/track"), true);
  assert.equal(isAllowedMutation("POST", "/playback/abc/understood"), true, "the player offers it over the film");
  assert.equal(isAllowedMutation("DELETE", "/playback/abc"), true);

  assert.equal(isAllowedMutation("POST", "/addons"), false);
  assert.equal(isAllowedMutation("PATCH", "/settings"), false);
  assert.equal(isAllowedMutation("PATCH", "/auth/password"), false);
  assert.equal(isAllowedMutation("DELETE", "/progress"), false);
  assert.equal(isAllowedMutation("POST", "/settings/import"), false);
  assert.equal(isAllowedMutation("DELETE", "/logs"), false);
  assert.equal(isAllowedMutation("POST", "/media-servers"), false, "media-server administration is not a demo write");
  assert.equal(isAllowedMutation("POST", "/media-servers/import"), false);
  assert.equal(isAllowedMutation("POST", "/media-servers/mconn_00000000000000000000000000000001/libraries"), false);
  assert.equal(isAllowedMutation("DELETE", "/remote-libraries/rlib_00000000000000000000000000000001"), false);
  assert.equal(isAllowedMutation("POST", "/trackers/trakt/connect"), false);
  assert.equal(isAllowedMutation("DELETE", "/trackers/trakt/connect"), false);
  assert.equal(isAllowedMutation("POST", "/trackers/trakt/sync"), false);
  assert.equal(isAllowedMutation("DELETE", "/trackers/trakt"), false);
});

test("logoutDenied blocks only everywhere:true while the flag is on", (t) => {
  const previous = process.env.RESTRICTED_MODE;
  t.after(() => setFlag(previous));
  setFlag("1");
  assert.equal(logoutDenied({ everywhere: true }), true);
  assert.equal(logoutDenied({ everywhere: false }), false);
  assert.equal(logoutDenied({}), false);
  assert.equal(logoutDenied(undefined), false);
  setFlag("0");
  assert.equal(logoutDenied({ everywhere: true }), false);
});

const invoke = (method: string, path: string, opts?: { isOpen?: boolean; isInternal?: boolean }) => {
  let passed: unknown = "not-called";
  restrictedMiddleware({
    isOpen: () => Boolean(opts?.isOpen),
    isInternal: () => Boolean(opts?.isInternal),
  })({ method, path } as Request, {} as Response, ((error?: unknown) => { passed = error; }) as () => void);
  return passed;
};

test("middleware is a no-op when the flag is off", (t) => {
  const previous = process.env.RESTRICTED_MODE;
  t.after(() => setFlag(previous));
  setFlag("0");
  assert.equal(invoke("POST", "/addons"), undefined);
  assert.equal(invoke("GET", "/addons/x/export"), undefined);
});

test("middleware fail-closes writes and secret GETs when the flag is on", (t) => {
  const previous = process.env.RESTRICTED_MODE;
  t.after(() => setFlag(previous));
  setFlag("1");
  const denied = invoke("POST", "/addons");
  assert.ok(denied instanceof RestrictedError);
  assert.ok(invoke("PATCH", "/settings") instanceof RestrictedError);
  assert.ok(invoke("PATCH", "/auth/password") instanceof RestrictedError);
  assert.ok(invoke("DELETE", "/progress") instanceof RestrictedError);
  assert.ok(invoke("GET", "/addons/x/export") instanceof RestrictedError);
  assert.ok(invoke("GET", "/settings/export") instanceof RestrictedError);
  assert.ok(invoke("GET", "/logs") instanceof RestrictedError);
  assert.ok(invoke("GET", "/diagnostics") instanceof RestrictedError);
  assert.ok(invoke("GET", "/admin/source-profiles") instanceof RestrictedError);
  assert.ok(invoke("GET", "/trackers/trakt/connect") instanceof RestrictedError);
  assert.ok(invoke("POST", "/trackers/trakt/connect") instanceof RestrictedError);
  assert.ok(invoke("DELETE", "/trackers/trakt/connect") instanceof RestrictedError);
  assert.ok(invoke("POST", "/trackers/trakt/sync") instanceof RestrictedError);
  assert.ok(invoke("DELETE", "/trackers/trakt") instanceof RestrictedError);
  assert.equal(invoke("GET", "/addons"), undefined);
  assert.equal(invoke("GET", "/trackers"), undefined);
  assert.equal(invoke("GET", "/catalogs"), undefined);
  assert.equal(invoke("GET", "/downloads"), undefined);
  assert.equal(invoke("POST", "/downloads"), undefined);
  assert.equal(invoke("POST", "/auth/logout"), undefined);
  assert.equal(invoke("POST", "/addons", { isOpen: true }), undefined);
  assert.equal(invoke("GET", "/media/abc", { isInternal: true }), undefined);
});

type Kind = "OPEN" | "DENIED_GETS" | "ALLOWED_MUTATIONS" | "ALLOW_GET" | "IMPLICIT_DENY" | "IGNORE";
type Parsed = { method: string; path: string; raw: string };

const IGNORE_PATHS = new Set(["/api/proxy", "/api/subtitle", "/api/library/file", "/{*path}"]);

const parseRoutes = (source: string): Parsed[] => {
  const routes: Parsed[] = [];
  const pattern = /app\.(get|post|patch|delete|all)\(\s*/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(source))) {
    const method = match[1].toUpperCase();
    const rest = source.slice(match.index + match[0].length).trimStart();
    if (rest.startsWith("[")) {
      const end = rest.indexOf("]");
      if (end < 0) throw new Error(`unparseable route array at index ${match.index}`);
      const paths = [...rest.slice(0, end + 1).matchAll(/"([^"]+)"/g)].map((item) => item[1]);
      if (!paths.length) throw new Error(`unparseable route array at index ${match.index}`);
      for (const path of paths) routes.push({ method, path, raw: match[0] });
      continue;
    }
    const quoted = rest.match(/^"([^"]+)"/);
    if (!quoted) throw new Error(`unparseable route at index ${match.index}: ${rest.slice(0, 80)}`);
    routes.push({ method, path: quoted[1], raw: match[0] });
  }
  return routes;
};

const classify = (route: Parsed): Kind => {
  if (IGNORE_PATHS.has(route.path)) return "IGNORE";
  if (!route.path.startsWith("/api/")) return "IGNORE";
  const stripped = route.path.slice("/api".length);
  if (OPEN_PATHS.has(stripped)) return "OPEN";
  if (route.method === "GET" && isDeniedGet("GET", stripped)) return "DENIED_GETS";
  if (route.method !== "GET" && route.method !== "ALL" && isAllowedMutation(route.method, stripped)) return "ALLOWED_MUTATIONS";
  if (route.method === "GET") return "ALLOW_GET";
  return "IMPLICIT_DENY";
};

test("index.ts route catalogue: implicit deny passes, orphan allow/deny regexes fail", () => {
  // Every file that registers a route, not only index.ts. The catalogue is a
  // security guard: left reading index.ts alone it would keep passing while
  // covering less with each area that moves into routes/.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const indexSource = readFileSync(path.join(here, "index.ts"), "utf8");
  const rolesSource = readFileSync(path.join(here, "roles.ts"), "utf8");
  const routeFiles = readdirSync(path.join(here, "routes")).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
  assert.ok(routeFiles.length, "routes/ must hold the modules the routes moved into");
  const source = [indexSource, ...routeFiles.map((name) => readFileSync(path.join(here, "routes", name), "utf8"))].join("\n");
  const openLiteral = rolesSource.match(/export const OPEN_PATHS: ReadonlySet<string> = new Set\(\[([^\]]+)\]\)/);
  assert.ok(openLiteral, "OPEN_PATHS must be readable from roles.ts");
  const listed = [...openLiteral[1].matchAll(/"([^"]+)"/g)].map((item) => item[1]);
  assert.deepEqual(new Set(listed), OPEN_PATHS);

  const routes = parseRoutes(source);
  assert.ok(routes.length > 40, `expected a full /api surface, got ${routes.length}`);

  const byKind = new Map<Kind, Parsed[]>();
  for (const route of routes) {
    const kind = classify(route);
    const bucket = byKind.get(kind) ?? [];
    bucket.push(route);
    byKind.set(kind, bucket);
  }

  assert.ok((byKind.get("IMPLICIT_DENY") ?? []).some((route) => route.path === "/api/addons" && route.method === "POST"));
  assert.ok((byKind.get("IMPLICIT_DENY") ?? []).some((route) => route.path === "/api/settings" && route.method === "PATCH"));
  assert.ok((byKind.get("IMPLICIT_DENY") ?? []).some((route) => route.path === "/api/addons/refresh" && route.method === "POST"));
  assert.ok((byKind.get("IMPLICIT_DENY") ?? []).some((route) => route.path === "/api/addons/:key/refresh" && route.method === "POST"));
  assert.ok((byKind.get("DENIED_GETS") ?? []).some((route) => route.path === "/api/addons/:key/export"));
  assert.ok((byKind.get("DENIED_GETS") ?? []).some((route) => route.path === "/api/admin/source-profiles"));
  assert.ok((byKind.get("ALLOWED_MUTATIONS") ?? []).some((route) => route.path === "/api/downloads" && route.method === "POST"));
  assert.ok((byKind.get("IGNORE") ?? []).some((route) => route.path === "/api/proxy"));
  assert.ok((byKind.get("IGNORE") ?? []).some((route) => route.path === "/{*path}"));
  assert.equal((byKind.get("OPEN") ?? []).length, OPEN_PATHS.size);

  const apiRoutes = routes.filter((route) => route.path.startsWith("/api/") && !IGNORE_PATHS.has(route.path));
  for (const rule of ALLOWED_MUTATIONS) {
    assert.ok(
      apiRoutes.some((route) => route.method === rule.method && rule.pattern.test(route.path.slice("/api".length))),
      `orphan ALLOWED_MUTATIONS ${rule.method} ${rule.pattern}`,
    );
  }
  for (const rule of DENIED_GETS) {
    assert.ok(
      apiRoutes.some((route) => route.method === "GET" && rule.pattern.test(route.path.slice("/api".length))),
      `orphan DENIED_GETS ${rule.pattern}`,
    );
  }
  for (const route of apiRoutes) {
    if (route.method === "GET" && route.path.includes("export")) {
      assert.equal(classify(route), "DENIED_GETS", `${route.path} contains export but is not denied`);
    }
  }
});

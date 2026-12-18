import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import express from "express";
import { configureClientAddresses } from "../client-address.js";
import {
  createSession,
  DEVICE_COOKIE,
  parseCookies,
  readSession,
  SESSION_COOKIE,
  type SessionInfo,
} from "../auth.js";
import {
  deviceCookieValue, hashDeviceSecret, matchCredential, parseDeviceCookie,
} from "../device-accounts.js";
import { deviceKeyOf, secretTag as deviceSecretTag } from "../devices.js";
import { messageKeyOf } from "../errors.js";
import { flushLog, initLogger, readLog } from "../logger.js";
import { PAIRING_INTERVAL_MS, PairingRegistry } from "../pairing.js";
import { authRequestLimiter } from "../request-limits.js";
import { passwordChangeMiddleware, roleMiddleware } from "../roles.js";
import { restrictedMiddleware } from "../restricted.js";
import { SignInHistory, type SignInRecordInput } from "../sign-in-history.js";
import { SignInPolicy } from "../sign-in-policy.js";
import { openAppDatabase, StorageError, type AppDatabase, type Statement } from "../storage/app-database.js";
import { defaultInstanceSettings, Store } from "../store.js";
import { emptyUserData, findUserById, type UserRecord } from "../users.js";
import type { RouteContext } from "./context.js";
import { parsePublicUrl, registerPairingRoutes } from "./pairing.js";

const OPEN = new Set(["/status", "/auth/login", "/auth/me", "/auth/setup", "/auth/pair/poll", "/auth/pair/start", "/auth/pair/cancel"]);

interface Harness {
  base: string;
  dir: string;
  store: Store;
  user: UserRecord;
  cookie: string;
  registry: PairingRegistry;
  now: { value: number };
  accessChecks: { count: number };
  stopped: string[];
  audit?: { records: SignInRecordInput[] };
  database?: AppDatabase;
  history?: SignInHistory;
  policy?: SignInPolicy;
  beforeNextUpdate(run: () => Promise<void>): void;
  close(): Promise<void>;
}

const account = (over: Partial<UserRecord> = {}): UserRecord => ({
  id: "usr_00000001",
  username: "owner",
  passwordHash: "scrypt$aa$bb",
  secret: "pairing-route-secret",
  role: "user",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary: true, downloadToDevice: true },
  permissionsVersion: 0,
  ...over,
});

const mount = async (options: {
  user?: UserRecord;
  setup?: boolean;
  restricted?: boolean;
  mustChange?: boolean;
  gates?: boolean;
  publicUrl?: string;
  audit?: { records: SignInRecordInput[] };
  database?: boolean | { now(): number; wrap?(database: AppDatabase): AppDatabase };
} = {}): Promise<Harness> => {
  const dir = await mkdtemp(path.join(tmpdir(), "routes-pairing-"));
  const user = options.user ?? account(options.mustChange ? { mustChangePassword: true } : {});
  const users = options.setup ? [] : [user];
  await writeFile(path.join(dir, "state.json"), JSON.stringify({
    schemaVersion: 3,
    addons: [],
    settings: defaultInstanceSettings(),
    defaultsInstalled: true,
    users,
    userData: Object.fromEntries(users.map((entry) => [entry.id, emptyUserData()])),
    libraries: [],
  }));
  const store = new Store(dir, dir);
  await store.load();
  const now = { value: Date.now() };
  const rawDatabase = options.database ? await openAppDatabase({ dataDir: dir }) : undefined;
  const database = rawDatabase && typeof options.database === "object" && options.database.wrap
    ? options.database.wrap(rawDatabase)
    : rawDatabase;
  const signInNow = typeof options.database === "object" ? options.database.now : () => now.value;
  const history = database ? new SignInHistory({ now: signInNow }) : undefined;
  const policy = database ? new SignInPolicy({ now: signInNow }) : undefined;
  if (database && history && policy) {
    history.attachDatabase(database);
    policy.attachDatabase(database);
  }
  let beforeUpdate: (() => Promise<void>) | undefined;
  const update = store.update.bind(store);
  store.update = async (mutator) => {
    const run = beforeUpdate;
    beforeUpdate = undefined;
    if (run) await run();
    return update(mutator);
  };
  const registry = new PairingRegistry({ now: () => now.value });
  const accessChecks = { count: 0 };
  const stopped: string[] = [];
  const currentSession = (req: express.Request): SessionInfo | undefined => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const id = token ? readSession(user.secret, token)?.userId : undefined;
    const current = id ? findUserById(store.users(), id) : undefined;
    if (!current || current.disabled) return undefined;
    const info = readSession(current.secret, token);
    if (!info || info.userId !== current.id || current.revoked?.[info.sid]) return undefined;
    return info;
  };
  const ctx: RouteContext = {
    store,
    ...(history ? { signInHistory: history } : {}),
    ...(policy ? { signInPolicy: policy } : {}),
    ...(options.audit ? {
      signInHistory: {
        record: async (input: SignInRecordInput) => {
          options.audit!.records.push(input);
          return `pair-event-${options.audit!.records.length}`;
        },
      } as unknown as SignInHistory,
    } : {}),
    needsSetup: () => !store.users().length,
    currentSession,
    currentUser: (req) => {
      const info = currentSession(req);
      return info ? findUserById(store.users(), info.userId) : undefined;
    },
    currentDevice: (req) => {
      const cookie = parseDeviceCookie(parseCookies(req.headers.cookie)[DEVICE_COOKIE]);
      const info = currentSession(req);
      const key = info ? deviceKeyOf(info) : cookie?.key;
      if (!key) return undefined;
      const record = store.deviceAccounts()[key];
      if (!record) return info ? { key, record: undefined, session: info } : undefined;
      const credential = cookie?.key === key ? matchCredential(record, cookie.secret, now.value) : undefined;
      if (!info && !credential) return undefined;
      return { key, record, ...(info ? { session: info } : {}), ...(credential ? { credential } : {}) };
    },
    isSecure: (req) => req.protocol === "https" || req.get("x-forwarded-proto") === "https",
    stopOwnedPlayback: async (sid) => { stopped.push(sid); },
    stopUserSessions: async () => undefined,
    requireAccess: () => { accessChecks.count += 1; },
    stopContentAccess: async () => undefined,
  };
  const app = express();
  // Requests name their source through `x-forwarded-for`, as behind a trusted proxy.
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  app.use(express.json());
  app.use("/api/auth/pair", (_req, res, next) => {
    res.setHeader("cache-control", "private, no-store");
    res.setHeader("pragma", "no-cache");
    next();
  });
  if (options.restricted) process.env.RESTRICTED_MODE = "1";
  if (options.gates !== false) {
    app.use("/api", roleMiddleware({
      isOpen: (req) => OPEN.has(req.path),
      isInternal: () => false,
      roleOf: (req) => ctx.currentUser(req)?.role,
      childOf: (req) => {
        const user = ctx.currentUser(req);
        return user ? { child: Boolean(user.child), catalogue: Boolean(user.catalogue) } : undefined;
      },
    }));
    app.use("/api", passwordChangeMiddleware({
      isOpen: (req) => OPEN.has(req.path),
      isInternal: () => false,
      mustChange: (req) => ctx.currentUser(req)?.mustChangePassword,
    }));
    app.use("/api", restrictedMiddleware({
      isOpen: (req) => OPEN.has(req.path),
      isInternal: () => false,
    }));
  }
  // A separate limiter, exactly like the one mounted by index.ts for password auth.
  app.post("/api/auth/login", authRequestLimiter({ userId: () => undefined }), (_req, res) => res.status(204).end());
  registerPairingRoutes(app, ctx, registry, options.publicUrl);
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    const retryAfterMs = (error as { retryAfterMs?: unknown }).retryAfterMs;
    if (typeof retryAfterMs === "number" && retryAfterMs > 0) {
      res.setHeader("retry-after", String(Math.max(1, Math.ceil(retryAfterMs / 1000))));
    }
    res.status(status).json({
      error: error instanceof Error ? error.message : String(error),
      messageKey: messageKeyOf(error),
    });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const cookieToken = options.setup
    ? ""
    : createSession(user.secret, user.id, now.value + 60_000, "phone-sid");
  return {
    base: `http://127.0.0.1:${port}`,
    dir,
    store,
    user,
    cookie: `${SESSION_COOKIE}=${cookieToken}`,
    registry,
    now,
    accessChecks,
    stopped,
    audit: options.audit,
    database,
    history,
    policy,
    beforeNextUpdate: (run) => { beforeUpdate = run; },
    close: async () => {
      delete process.env.RESTRICTED_MODE;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rawDatabase?.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
};

interface RequestOptions {
  body?: unknown;
  cookie?: string;
  headers?: Record<string, string>;
  contentType?: string;
}

const api = (harness: Harness, pathname: string, options: RequestOptions = {}) =>
  fetch(`${harness.base}${pathname}`, {
    method: "POST",
    headers: {
      "content-type": options.contentType ?? "application/json",
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...options.headers,
    },
    body: typeof options.body === "string" ? options.body : JSON.stringify(options.body ?? {}),
  });

const setCookies = (response: Response): string[] => {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const header = response.headers.get("set-cookie");
  return header ? header.split(/,\s*(?=[A-Za-z0-9_]+=)/) : [];
};

const cookieNamed = (response: Response, name: string): string =>
  setCookies(response).find((cookie) => cookie.startsWith(`${name}=`)) ?? "";

const keyOf = async (response: Response) => ((await response.json()) as { messageKey?: string }).messageKey;

const start = async (harness: Harness, headers?: Record<string, string>) => {
  const response = await api(harness, "/api/auth/pair/start", {
    body: { deviceLabel: "Living room TV" },
    ...(headers ? { headers } : {}),
  });
  assert.equal(response.status, 201);
  return await response.json() as { code: string; pollToken: string; expiresIn: number; interval: number };
};

const inspect = async (harness: Harness, code: string, headers: Record<string, string> = { "x-pairing-intent": "approve" }) => {
  const response = await api(harness, "/api/auth/pair/inspect", {
    cookie: harness.cookie,
    headers,
    body: { code },
  });
  return response;
};

test("start and poll are public, private and do not expose either secret outside its channel", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const response = await api(harness, "/api/auth/pair/start", { body: { deviceLabel: "  Bedroom TV  " } });
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const started = await response.json() as { code: string; pollToken: string; expiresIn: number; interval: number };
  assert.match(started.code, /^[0-9A-HJKMNP-TV-Z]{8}$/);
  assert.equal(started.pollToken.length, 43);
  assert.deepEqual({ expiresIn: started.expiresIn, interval: started.interval }, { expiresIn: 300, interval: 5 });
  const body = JSON.stringify(started);
  assert.equal(body.includes("Living"), false);

  const pending = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  assert.equal(pending.status, 200);
  assert.deepEqual(await pending.json(), { status: "pending" });
  assert.equal(pending.headers.get("set-cookie"), null);
  assert.equal(pending.headers.get("cache-control"), "private, no-store");
});

test("the ordinary-user flow inspects, explicitly approves, then delivers and replays one cookie", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const started = await start(harness);
  const preview = await inspect(harness, `${started.code.slice(0, 4).toLowerCase()} ${started.code.slice(4)}`);
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get("cache-control"), "private, no-store");
  const body = await preview.json() as { code: string; deviceLabel: string; username: string; nonce: string; expiresIn: number };
  assert.equal(body.code, started.code);
  assert.equal(body.deviceLabel, "Living room TV");
  assert.equal(body.username, "owner");
  assert.equal(body.nonce.length, 43);
  assert.equal(body.expiresIn, 300);
  assert.equal(JSON.stringify(body).includes(harness.user.secret), false);

  const approved = await api(harness, "/api/auth/pair/approve", {
    cookie: harness.cookie,
    headers: { "x-pairing-intent": "approve" },
    body: { code: started.code, nonce: body.nonce },
  });
  assert.equal(approved.status, 204);
  assert.equal(approved.headers.get("cache-control"), "private, no-store");
  assert.equal(approved.headers.get("set-cookie"), null);

  harness.now.value += PAIRING_INTERVAL_MS;
  const delivered = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  assert.equal(delivered.status, 200);
  assert.equal(delivered.headers.get("cache-control"), "private, no-store");
  const deliveredBody = await delivered.clone().json();
  assert.deepEqual(deliveredBody, {
    status: "approved",
    username: "owner",
    role: "user",
    language: "en",
  });
  const firstCookie = delivered.headers.get("set-cookie");
  assert.ok(firstCookie);
  const firstToken = parseCookies(firstCookie)[SESSION_COOKIE];
  assert.ok(firstToken);
  const firstSession = readSession(harness.user.secret, firstToken);
  assert.equal(firstSession?.userId, harness.user.id);
  const maxAge = Number(/Max-Age=(\d+)/.exec(firstCookie)?.[1]);
  assert.equal(maxAge, 30 * 24 * 60 * 60, "the cookie lives as long as the account's sign-in lifetime");
  assert.equal(JSON.stringify(deliveredBody).includes(firstToken), false);

  harness.now.value += PAIRING_INTERVAL_MS;
  const replay = await api(harness, "/api/auth/pair/poll", {
    body: { pollToken: started.pollToken },
    headers: { "x-forwarded-proto": "https" },
  });
  assert.equal(replay.status, 200);
  const replayCookie = replay.headers.get("set-cookie");
  assert.ok(replayCookie);
  assert.equal(parseCookies(replayCookie)[SESSION_COOKIE], firstToken);
  assert.equal(/Max-Age=(\d+)/.exec(replayCookie)?.[1], String(maxAge), "a replay answers the very same cookie");
  assert.match(replayCookie, /;\s*Secure(?:;|$)/);
  assert.ok(harness.accessChecks.count >= 2, "approval checks requireAccess in the route context");
});

test("pairing records one success at the polling address and logs only its event reference", async (t) => {
  const audit = { records: [] as SignInRecordInput[] };
  const harness = await mount({ audit });
  t.after(harness.close);
  await initLogger(harness.dir);
  const started = await start(harness);
  await approveAs(harness, started.code);
  harness.now.value += PAIRING_INTERVAL_MS;
  const delivered = await api(harness, "/api/auth/pair/poll", {
    body: { pollToken: started.pollToken },
    headers: { "x-forwarded-for": "198.51.100.25" },
  });
  assert.equal(delivered.status, 200);
  assert.equal(audit.records.length, 1);
  assert.equal(audit.records[0]?.outcome, "success");
  assert.deepEqual(audit.records[0]?.address, { resolved: true, address: "198.51.100.25" });
  assert.equal(audit.records[0]?.userId, harness.user.id);
  assert.equal(audit.records[0]?.deviceName, "Living room TV");

  harness.now.value += PAIRING_INTERVAL_MS;
  const replay = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  assert.equal(replay.status, 200);
  assert.equal(audit.records.length, 1, "a redelivered session is not a second sign-in");

  await flushLog();
  const signIn = await readLog({ level: "INFO", search: "Sign-in" });
  assert.match(signIn, /"event":"pair-event-1"/);
  assert.doesNotMatch(signIn, /"username"|"from"/);
});

test("pairing stores the device label given at start", async (t) => {
  const harness = await realPairingHarness(t);
  const started = await start(harness);
  await approveAs(harness, started.code);
  harness.now.value += PAIRING_INTERVAL_MS;
  const delivered = await api(harness, "/api/auth/pair/poll", {
    body: { pollToken: started.pollToken },
    headers: { "x-forwarded-for": "198.51.100.26" },
  });
  assert.equal(delivered.status, 200);
  assert.deepEqual(
    await harness.database!.get("SELECT device, device_name FROM sign_in_attempts WHERE outcome = 'success'"),
    { device: "Unknown", device_name: "Living room TV" },
  );
});

test("per-record polling gets retry-after and never extends the original deadline", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const started = await start(harness);
  assert.equal((await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } })).status, 200);
  const early = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  assert.equal(early.status, 429);
  assert.equal(await keyOf(early), "err.tooManyRequests");
  assert.equal(early.headers.get("retry-after"), "5");
  assert.equal(early.headers.get("set-cookie"), null);
  assert.equal(early.headers.get("cache-control"), "private, no-store");
  harness.now.value += 300_000;
  const expired = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  assert.equal(expired.status, 410);
  assert.equal(await keyOf(expired), "err.pairInvalid");
});

test("unknown, denied and expired pairing answers are one terminal translation", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const unknown = await api(harness, "/api/auth/pair/poll", { body: { pollToken: "A".repeat(43) } });
  assert.equal(unknown.status, 410);
  assert.equal(await keyOf(unknown), "err.pairInvalid");

  const started = await start(harness);
  const preview = await inspect(harness, started.code);
  const { nonce } = await preview.json() as { nonce: string };
  assert.equal((await api(harness, "/api/auth/pair/deny", {
    cookie: harness.cookie,
    headers: { "x-pairing-intent": "approve" },
    body: { code: started.code, nonce },
  })).status, 204);
  const denied = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  assert.equal(denied.status, 410);
  assert.equal(await keyOf(denied), "err.pairInvalid");
});

test("browser approvals require JSON, the custom intent and no cross-site fetch metadata", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const started = await start(harness);

  const form = await api(harness, "/api/auth/pair/inspect", {
    cookie: harness.cookie,
    contentType: "application/x-www-form-urlencoded",
    body: `code=${started.code}`,
    headers: { "x-pairing-intent": "approve" },
  });
  assert.equal(form.status, 415);
  assert.equal(await keyOf(form), "err.invalidRequest");
  assert.equal(form.headers.get("cache-control"), "private, no-store");

  const missing = await inspect(harness, started.code, {});
  assert.equal(missing.status, 403);
  assert.equal(await keyOf(missing), "err.notAllowed");
  const cross = await inspect(harness, started.code, { "x-pairing-intent": "approve", "sec-fetch-site": "cross-site" });
  assert.equal(cross.status, 403);
  const sameSite = await inspect(harness, started.code, { "x-pairing-intent": "approve", "sec-fetch-site": "same-site" });
  assert.equal(sameSite.status, 403);
  const sameOrigin = await inspect(harness, started.code, { "x-pairing-intent": "approve", "sec-fetch-site": "same-origin" });
  assert.equal(sameOrigin.status, 200);
  const legacy = await inspect(harness, started.code, { "x-pairing-intent": "approve" });
  assert.equal(legacy.status, 200);
});

test("inspect/approve/deny enforce the account and password-change gates themselves", async (t) => {
  const mustChange = await mount({ mustChange: true, gates: false });
  t.after(mustChange.close);
  const started = await start(mustChange);
  for (const path of ["inspect", "approve", "deny"]) {
    const blocked = await api(mustChange, `/api/auth/pair/${path}`, {
      cookie: mustChange.cookie,
      headers: { "x-pairing-intent": "approve" },
      body: { code: started.code, nonce: "A".repeat(43) },
    });
    assert.equal(blocked.status, 403, path);
    assert.equal(await keyOf(blocked), "err.mustChangePassword", path);
  }

  const signedOutHarness = await mount({ gates: false });
  t.after(signedOutHarness.close);
  const signedOutStart = await start(signedOutHarness);
  for (const path of ["inspect", "approve", "deny"]) {
    const signedOut = await api(signedOutHarness, `/api/auth/pair/${path}`, {
      headers: { "x-pairing-intent": "approve" },
      body: { code: signedOutStart.code, nonce: "A".repeat(43) },
    });
    assert.equal(signedOut.status, 401, path);
    assert.equal(await keyOf(signedOut), "err.notSignedIn", path);
  }
});

test("setup cannot issue a code", async (t) => {
  const harness = await mount({ setup: true });
  t.after(harness.close);
  const response = await api(harness, "/api/auth/pair/start", { body: { deviceLabel: "TV" } });
  assert.equal(response.status, 409);
  assert.equal(await keyOf(response), "err.noAccount");
  assert.equal(response.headers.get("cache-control"), "private, no-store");
});

test("restricted mode denies public start and poll in their handlers and approvals by policy", async (t) => {
  const harness = await mount({ restricted: true });
  t.after(harness.close);
  const direct = harness.registry.start("Pre-created TV");
  for (const [path, body] of [
    ["/api/auth/pair/start", { deviceLabel: "TV" }],
    ["/api/auth/pair/poll", { pollToken: direct.pollToken }],
    ["/api/auth/pair/approve", { code: direct.code, nonce: "A".repeat(43) }],
  ] as const) {
    const response = await api(harness, path, {
      cookie: harness.cookie,
      headers: { "x-pairing-intent": "approve" },
      body,
    });
    assert.equal(response.status, 403, path);
    assert.equal(await keyOf(response), "err.restricted", path);
    assert.equal(response.headers.get("cache-control"), "private, no-store", path);
  }
});

test("the start limiter has its own bounded store and does not exhaust the password limiter", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  for (let index = 0; index < 20; index += 1) {
    assert.equal((await api(harness, "/api/auth/pair/start", { body: { deviceLabel: `TV ${index}` } })).status, 201);
  }
  assert.equal((await api(harness, "/api/auth/pair/start", { body: { deviceLabel: "one too many" } })).status, 429);
  const login = await api(harness, "/api/auth/login", { body: { username: "owner", password: "wrong" } });
  assert.equal(login.status, 204);
});

test("a start keyed by IP ignores a supplied session cookie", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const starts = await Promise.all(Array.from({ length: 20 }, (_, index) =>
    api(harness, "/api/auth/pair/start", { cookie: index % 2 ? harness.cookie : "", body: { deviceLabel: `TV ${index}` } })));
  assert.equal(starts.filter((response) => response.status === 201).length, 20);
  assert.equal((await api(harness, "/api/auth/pair/start", { cookie: harness.cookie, body: { deviceLabel: "21" } })).status, 429);
});

const approveAs = async (harness: Harness, code: string) => {
  const preview = await (await inspect(harness, code)).json() as { nonce: string };
  const approved = await api(harness, "/api/auth/pair/approve", {
    cookie: harness.cookie,
    headers: { "x-pairing-intent": "approve" },
    body: { code, nonce: preview.nonce },
  });
  assert.equal(approved.status, 204);
};

test("cancelling a delivered pairing revokes the session it issued", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const started = await start(harness);
  await approveAs(harness, started.code);
  harness.now.value += PAIRING_INTERVAL_MS;
  const delivered = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  assert.equal(delivered.status, 200);
  const token = parseCookies(delivered.headers.get("set-cookie") ?? "")[SESSION_COOKIE];
  const sid = readSession(harness.user.secret, token ?? "")?.sid;
  assert.ok(sid);

  const cancelled = await api(harness, "/api/auth/pair/cancel", { body: { pollToken: started.pollToken } });
  assert.equal(cancelled.status, 204);
  assert.equal(cancelled.headers.get("cache-control"), "private, no-store");
  assert.ok(findUserById(harness.store.users(), harness.user.id)?.revoked?.[sid]);
  // The phone that approved keeps its own session.
  assert.equal(findUserById(harness.store.users(), harness.user.id)?.revoked?.["phone-sid"], undefined);

  harness.now.value += PAIRING_INTERVAL_MS;
  const replay = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  assert.equal(replay.status, 410);
  assert.equal(replay.headers.get("set-cookie"), null);
});

test("cancelling a pending or approved pairing ends it without touching any session", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const pending = await start(harness);
  assert.equal((await api(harness, "/api/auth/pair/cancel", { body: { pollToken: pending.pollToken } })).status, 204);
  assert.equal((await api(harness, "/api/auth/pair/poll", { body: { pollToken: pending.pollToken } })).status, 410);
  assert.equal((await inspect(harness, pending.code)).status, 410);

  const approved = await start(harness);
  await approveAs(harness, approved.code);
  assert.equal((await api(harness, "/api/auth/pair/cancel", { body: { pollToken: approved.pollToken } })).status, 204);
  harness.now.value += PAIRING_INTERVAL_MS;
  const late = await api(harness, "/api/auth/pair/poll", { body: { pollToken: approved.pollToken } });
  assert.equal(late.status, 410);
  assert.equal(late.headers.get("set-cookie"), null);
  assert.deepEqual(findUserById(harness.store.users(), harness.user.id)?.revoked ?? {}, {});

  assert.equal((await api(harness, "/api/auth/pair/cancel", { body: { pollToken: pending.pollToken } })).status, 204);
  assert.equal((await api(harness, "/api/auth/pair/cancel", { body: { pollToken: "short" } })).status, 400);
});

test("a signed-out poll from a browser that signed in meanwhile hands out no cookie and ends the request", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const started = await start(harness);
  await approveAs(harness, started.code);
  harness.now.value += PAIRING_INTERVAL_MS;
  const refused = await api(harness, "/api/auth/pair/poll", {
    cookie: harness.cookie,
    body: { pollToken: started.pollToken, signedOut: true },
  });
  assert.equal(refused.status, 409);
  assert.equal(await keyOf(refused), "err.pairAlreadySignedIn");
  assert.equal(refused.headers.get("set-cookie"), null);
  harness.now.value += PAIRING_INTERVAL_MS;
  assert.equal((await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } })).status, 410);

  // Without the flag the TV protocol is unchanged, and an invalid cookie does not count as signed in.
  const tv = await start(harness);
  await approveAs(harness, tv.code);
  harness.now.value += PAIRING_INTERVAL_MS;
  const delivered = await api(harness, "/api/auth/pair/poll", {
    cookie: `${SESSION_COOKIE}=garbage`,
    body: { pollToken: tv.pollToken, signedOut: true },
  });
  assert.equal(delivered.status, 200);
  assert.ok(delivered.headers.get("set-cookie"));
});

test("start offers a configured public address and never a loopback one", async (t) => {
  const harness = await mount({ publicUrl: "https://media.example.net/offline/" });
  t.after(harness.close);
  const started = await (await api(harness, "/api/auth/pair/start", { body: { deviceLabel: "Chrome on macOS" } })).json() as { publicUrl?: string };
  assert.equal(started.publicUrl, "https://media.example.net/offline/");

  assert.equal(parsePublicUrl("https://media.example.net/offline"), "https://media.example.net/offline/");
  assert.equal(parsePublicUrl("http://192.168.1.20:8090"), "http://192.168.1.20:8090/");
  for (const refused of [undefined, "", " ", "http://localhost:8090", "http://127.0.0.1:8090", "http://[::1]:8090", "http://app.localhost",
    "http://0.0.0.0:8090", "ftp://nas", "https://user:pw@nas/", "https://nas/?x=1", "not a url"]) {
    assert.equal(parsePublicUrl(refused), undefined, String(refused));
  }
});

test("a retried poll that already carries this pairing's own session replays it instead of revoking it", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const started = await start(harness);
  await approveAs(harness, started.code);
  harness.now.value += PAIRING_INTERVAL_MS;
  const delivered = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken, signedOut: true } });
  assert.equal(delivered.status, 200);
  const cookie = delivered.headers.get("set-cookie") ?? "";
  const token = parseCookies(cookie)[SESSION_COOKIE]!;
  const sid = readSession(harness.user.secret, token)!.sid;

  // The body was lost but the cookie landed: the retry sends it.
  harness.now.value += PAIRING_INTERVAL_MS;
  const retried = await api(harness, "/api/auth/pair/poll", {
    cookie: `${SESSION_COOKIE}=${token}`,
    body: { pollToken: started.pollToken, signedOut: true },
  });
  assert.equal(retried.status, 200);
  assert.equal(parseCookies(retried.headers.get("set-cookie") ?? "")[SESSION_COOKIE], token);
  assert.equal(findUserById(harness.store.users(), harness.user.id)?.revoked?.[sid], undefined);

  // Another session of the same account is still another sign-in.
  harness.now.value += PAIRING_INTERVAL_MS;
  const other = await api(harness, "/api/auth/pair/poll", { cookie: harness.cookie, body: { pollToken: started.pollToken, signedOut: true } });
  assert.equal(other.status, 409);
  assert.ok(findUserById(harness.store.users(), harness.user.id)?.revoked?.[sid]);
});

test("a revocation that fails to store can be retried with the same token", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const started = await start(harness);
  await approveAs(harness, started.code);
  harness.now.value += PAIRING_INTERVAL_MS;
  const delivered = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  const sid = readSession(harness.user.secret, parseCookies(delivered.headers.get("set-cookie") ?? "")[SESSION_COOKIE]!)!.sid;

  const update = harness.store.update.bind(harness.store);
  harness.store.update = async () => { throw new Error("disk full"); };
  const failed = await api(harness, "/api/auth/pair/cancel", { body: { pollToken: started.pollToken } });
  assert.notEqual(failed.status, 204);
  assert.equal(findUserById(harness.store.users(), harness.user.id)?.revoked?.[sid], undefined);
  // The request already answers nothing while the revocation is pending.
  harness.now.value += PAIRING_INTERVAL_MS;
  assert.equal((await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } })).status, 410);

  harness.store.update = update;
  assert.equal((await api(harness, "/api/auth/pair/cancel", { body: { pollToken: started.pollToken } })).status, 204);
  assert.ok(findUserById(harness.store.users(), harness.user.id)?.revoked?.[sid]);
});

const realPairingHarness = async (
  t: TestContext,
  options: { wrap?(database: AppDatabase): AppDatabase } = {},
): Promise<Harness> => {
  const now = { value: Date.parse("2026-11-30T12:00:00.000Z") };
  const harness = await mount({
    database: {
      now: () => now.value,
      ...(options.wrap ? { wrap: options.wrap } : {}),
    },
  });
  harness.now.value = now.value;
  t.after(harness.close);
  await harness.policy!.exclusive(async () => undefined);
  return harness;
};

const pairCount = async (database: AppDatabase, table: string, where = "", params: Parameters<AppDatabase["get"]>[1] = []) =>
  (await database.get<{ count: number }>(`SELECT COUNT(*) AS count FROM ${table} ${where}`, params))?.count ?? 0;

const lockPairingAccount = async (harness: Harness) => {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    await harness.policy!.recordFailure({
      address: { resolved: true, address: `198.51.100.${50 + Math.floor(attempt / 10)}` },
      key: { kind: "account", id: harness.user.id },
    });
  }
};

test("pair start refuses a banned source and issues nothing", async (t) => {
  const harness = await realPairingHarness(t);
  await harness.policy!.addBan({
    range: "203.0.113.80/32",
    duration: "hour",
    reason: "manual",
    actor: { id: "admin", address: { resolved: true, address: "198.51.100.40" } },
  });
  const banned = await api(harness, "/api/auth/pair/start", {
    body: { deviceLabel: "TV" },
    headers: { "x-forwarded-for": "203.0.113.80" },
  });
  assert.equal(banned.status, 429);
  const body = await banned.json() as { code?: string; messageKey?: string };
  assert.equal(body.messageKey, "err.signInBanned");
  assert.equal(banned.headers.get("set-cookie"), null);
  assert.equal(body.code, undefined);

  const clean = await api(harness, "/api/auth/pair/start", {
    body: { deviceLabel: "TV" },
    headers: { "x-forwarded-for": "203.0.113.81" },
  });
  assert.equal(clean.status, 201);
  assert.ok((await clean.json() as { code?: string }).code);
});

test("poll bans its own source, keeps locked deliveries pending, then records one success", async (t) => {
  const harness = await realPairingHarness(t);
  const started = await start(harness, { "x-forwarded-for": "203.0.113.82" });
  await approveAs(harness, started.code);
  await harness.policy!.addBan({
    range: "203.0.113.84/32",
    duration: "hour",
    reason: "manual",
    actor: { id: "admin", address: { resolved: true, address: "198.51.100.41" } },
  });
  const banned = await api(harness, "/api/auth/pair/poll", {
    body: { pollToken: started.pollToken },
    headers: { "x-forwarded-for": "203.0.113.84" },
  });
  assert.equal(banned.status, 429);
  assert.equal(await keyOf(banned), "err.signInBanned");
  assert.equal(banned.headers.get("set-cookie"), null);

  await lockPairingAccount(harness);
  const locked = await api(harness, "/api/auth/pair/poll", {
    body: { pollToken: started.pollToken },
    headers: { "x-forwarded-for": "203.0.113.83" },
  });
  assert.equal(locked.status, 200);
  assert.deepEqual(await locked.json(), { status: "pending" });
  assert.equal(locked.headers.get("set-cookie"), null);
  assert.equal(await pairCount(harness.database!, "sign_in_attempts", "WHERE outcome = 'success'"), 0);

  await harness.policy!.unlock(harness.user.id, "admin");
  const delivered = await api(harness, "/api/auth/pair/poll", {
    body: { pollToken: started.pollToken },
    headers: { "x-forwarded-for": "203.0.113.83" },
  });
  assert.equal(delivered.status, 200);
  assert.ok(delivered.headers.get("set-cookie"));
  assert.equal(await pairCount(harness.database!, "sign_in_attempts", "WHERE outcome = 'success'"), 1);

  harness.now.value += PAIRING_INTERVAL_MS;
  const replay = await api(harness, "/api/auth/pair/poll", {
    body: { pollToken: started.pollToken },
    headers: { "x-forwarded-for": "203.0.113.83" },
  });
  assert.equal(replay.status, 200);
  assert.ok(replay.headers.get("set-cookie"));
  assert.equal(await pairCount(harness.database!, "sign_in_attempts", "WHERE outcome = 'success'"), 1);
});

test("approve refuses a locked approver without changing the pending request", async (t) => {
  const harness = await realPairingHarness(t);
  const started = await start(harness, { "x-forwarded-for": "203.0.113.85" });
  const preview = await inspect(harness, started.code);
  const { nonce } = await preview.json() as { nonce: string };
  await lockPairingAccount(harness);
  const locked = await api(harness, "/api/auth/pair/approve", {
    cookie: harness.cookie,
    headers: { "x-pairing-intent": "approve", "x-forwarded-for": "203.0.113.86" },
    body: { code: started.code, nonce },
  });
  assert.equal(locked.status, 403);
  assert.equal(await keyOf(locked), "err.notAllowed");

  await harness.policy!.unlock(harness.user.id, "admin");
  const approved = await api(harness, "/api/auth/pair/approve", {
    cookie: harness.cookie,
    headers: { "x-pairing-intent": "approve", "x-forwarded-for": "203.0.113.86" },
    body: { code: started.code, nonce },
  });
  assert.equal(approved.status, 204);
});

test("a failed first-delivery success write revokes the issued session", async (t) => {
  const harness = await realPairingHarness(t, {
    wrap: (database) => new Proxy(database, {
      get(target, property) {
        if (property === "batch") {
          return (statements: Statement[]) => {
            if (statements.some((statement) =>
              statement.sql.includes("INTO sign_in_attempts") && statement.params?.[2] === "success")) {
              return Promise.reject(new StorageError("sql", "injected success failure"));
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  });
  const started = await start(harness, { "x-forwarded-for": "203.0.113.87" });
  await approveAs(harness, started.code);
  const failed = await api(harness, "/api/auth/pair/poll", {
    body: { pollToken: started.pollToken },
    headers: { "x-forwarded-for": "203.0.113.88" },
  });
  assert.equal(failed.status, 503);
  assert.equal(await keyOf(failed), "err.signInUnavailable");
  assert.equal(failed.headers.get("set-cookie"), null);
  assert.deepEqual(harness.store.deviceAccounts(), {});
  assert.equal(Object.keys(findUserById(harness.store.users(), harness.user.id)?.revoked ?? {}).length, 1);

  const next = await api(harness, "/api/auth/pair/poll", {
    body: { pollToken: started.pollToken },
    headers: { "x-forwarded-for": "203.0.113.88" },
  });
  assert.equal(next.status, 410);
  assert.equal(next.headers.get("set-cookie"), null);
});

test("pairing keeps the device key from start and hands off on first delivery", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const secret = "tv-device-secret";
  const expiresAt = harness.now.value + 60_000;
  await harness.store.update((state) => {
    state.deviceAccounts = {
      "tv-device": {
        credential: hashDeviceSecret(secret),
        description: "Living room TV",
        active: { userId: harness.user.id, sid: "old-slot", expiresAt, remember: false },
        entries: {},
      },
    };
  });
  const deviceCookie = `${DEVICE_COOKIE}=${deviceCookieValue("tv-device", secret)}`;
  const startedResponse = await api(harness, "/api/auth/pair/start", {
    cookie: deviceCookie,
    body: { deviceLabel: "Living room TV" },
  });
  assert.equal(startedResponse.status, 201);
  const started = await startedResponse.json() as { code: string; pollToken: string };
  await approveAs(harness, started.code);
  harness.now.value += PAIRING_INTERVAL_MS;
  const delivered = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  assert.equal(delivered.status, 200);
  assert.equal(cookieNamed(delivered, DEVICE_COOKIE), "", "the known device keeps its credential");
  const token = parseCookies(cookieNamed(delivered, SESSION_COOKIE))[SESSION_COOKIE];
  const session = readSession(harness.user.secret, token);
  assert.ok(session);
  assert.equal(session.device, "tv-device");
  const record = harness.store.deviceAccounts()["tv-device"]!;
  assert.equal(record.active?.sid, session.sid);
  assert.equal(record.entries[harness.user.id]?.secretTag, deviceSecretTag(harness.user.secret));
  assert.ok(findUserById(harness.store.users(), harness.user.id)?.revoked?.["old-slot"]);
  assert.deepEqual(harness.stopped, ["old-slot"]);
});

test("pairing a new device issues its first credential with the session", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const started = await start(harness);
  await approveAs(harness, started.code);
  harness.now.value += PAIRING_INTERVAL_MS;
  const delivered = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  assert.equal(delivered.status, 200);
  const token = parseCookies(cookieNamed(delivered, SESSION_COOKIE))[SESSION_COOKIE];
  const session = readSession(harness.user.secret, token);
  assert.ok(session);
  const rawDevice = parseCookies(cookieNamed(delivered, DEVICE_COOKIE))[DEVICE_COOKIE];
  const presented = parseDeviceCookie(rawDevice);
  assert.ok(presented);
  assert.equal(presented.key, session.device);
  const record = harness.store.deviceAccounts()[presented.key]!;
  assert.equal(record.active?.sid, session.sid);
  assert.equal(record.entries[harness.user.id]?.secretTag, deviceSecretTag(harness.user.secret));
  assert.equal(matchCredential(record, presented.secret, harness.now.value), "pending");
});

test("a pairing replay after the device switched away is not signed in", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const started = await start(harness);
  await approveAs(harness, started.code);
  harness.now.value += PAIRING_INTERVAL_MS;
  const delivered = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  assert.equal(delivered.status, 200);
  const token = parseCookies(cookieNamed(delivered, SESSION_COOKIE))[SESSION_COOKIE];
  const issued = readSession(harness.user.secret, token)!;
  const key = deviceKeyOf(issued);
  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === harness.user.id ? {
      ...user,
      revoked: { ...(user.revoked ?? {}), [issued.sid]: issued.expiresAt },
    } : user);
    const record = state.deviceAccounts![key]!;
    record.active = {
      userId: harness.user.id,
      sid: "switch-away",
      expiresAt: harness.now.value + 60_000,
      remember: true,
    };
  });
  harness.now.value += PAIRING_INTERVAL_MS;
  const replay = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  assert.equal(replay.status, 401);
  assert.equal(await keyOf(replay), "err.notSignedIn");
  assert.equal(replay.headers.get("set-cookie"), null);
});

test("an approving session revoked before delivery issues nothing", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const started = await start(harness);
  await approveAs(harness, started.code);
  await harness.store.update((state) => {
    state.users = (state.users ?? []).map((user) => user.id === harness.user.id ? {
      ...user,
      revoked: { ...(user.revoked ?? {}), "phone-sid": harness.now.value + 60_000 },
    } : user);
  });
  const delivered = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  assert.equal(delivered.status, 410);
  assert.equal(delivered.headers.get("set-cookie"), null);
  assert.deepEqual(harness.store.deviceAccounts(), {});
});

test("the first-delivery write re-checks the approving session", async (t) => {
  const harness = await mount();
  t.after(harness.close);
  const started = await start(harness);
  await approveAs(harness, started.code);
  harness.beforeNextUpdate(async () => {
    await harness.store.update((state) => {
      state.users = (state.users ?? []).map((user) => user.id === harness.user.id ? {
        ...user,
        revoked: { ...(user.revoked ?? {}), "phone-sid": harness.now.value + 60_000 },
      } : user);
    });
  });
  const delivered = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
  assert.equal(delivered.status, 410);
  assert.equal(delivered.headers.get("set-cookie"), null);
  assert.deepEqual(harness.store.deviceAccounts(), {});
});

test("pairing first delivery requires the starting device credential to still match", async (t) => {
  for (const change of ["changed", "missing"] as const) {
    const harness = await mount();
    t.after(harness.close);
    const secret = "tv-device-secret";
    await harness.store.update((state) => {
      state.deviceAccounts = {
        "tv-device": {
          credential: hashDeviceSecret(secret),
          description: "Living room TV",
          entries: {},
        },
      };
    });
    const startedResponse = await api(harness, "/api/auth/pair/start", {
      cookie: `${DEVICE_COOKIE}=${deviceCookieValue("tv-device", secret)}`,
      body: { deviceLabel: "Living room TV" },
    });
    assert.equal(startedResponse.status, 201);
    const started = await startedResponse.json() as { code: string; pollToken: string };
    await approveAs(harness, started.code);
    harness.now.value += PAIRING_INTERVAL_MS;
    harness.beforeNextUpdate(async () => {
      await harness.store.update((state) => {
        if (change === "missing") delete state.deviceAccounts!["tv-device"];
        else state.deviceAccounts!["tv-device"]!.credential = hashDeviceSecret("different-device-secret");
      });
    });
    const delivered = await api(harness, "/api/auth/pair/poll", { body: { pollToken: started.pollToken } });
    assert.equal(delivered.status, 410, change);
    assert.equal(await keyOf(delivered), "err.pairInvalid", change);
    assert.equal(delivered.headers.get("set-cookie"), null, change);
    const record = harness.store.deviceAccounts()["tv-device"];
    if (change === "missing") assert.equal(record, undefined);
    else {
      assert.equal(record?.active, undefined);
      assert.deepEqual(record?.entries, {});
    }
  }
});

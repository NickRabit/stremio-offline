import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import express from "express";
import { createSession, hashPassword, parseCookies, readSession, SESSION_COOKIE, type SessionInfo } from "../auth.js";
import { configureClientAddresses, clientAddress } from "../client-address.js";
import { issueAddonInstallation, revokeAddonInstallation } from "../addon-installation.js";
import { AddonUseRegistry } from "../addon-use.js";
import { DeviceRegistry, deviceKeyOf, readDeviceNameHeader, secretTag as deviceSecretTag } from "../devices.js";
import { messageKeyOf } from "../errors.js";
import { restrictedMiddleware, restrictedMode } from "../restricted.js";
import { roleMiddleware } from "../roles.js";
import { sessionRenewal } from "../session-renewal.js";
import { defaultInstanceSettings, Store } from "../store.js";
import { emptyUserData, findUserById, twoFactorSetupRequired, type UserRecord } from "../users.js";
import type { RouteContext } from "./context.js";
import { registerSignedInDeviceRoutes } from "./signed-in-devices.js";

const PASSWORD = "correct horse battery";
const DAY = 24 * 3_600_000;
const TV_AGENT = "okhttp/5.5.1";
const PHONE_AGENT = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";

const record = (over: Partial<UserRecord>): UserRecord => ({
  id: "usr_00000001",
  username: "owner",
  passwordHash: "",
  secret: "owner-secret",
  role: "user",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary: true, downloadToDevice: true },
  permissionsVersion: 0,
  ...over,
});

const mount = async (t: TestContext, options: {
  restricted?: boolean;
  requireAdminTwoFactor?: boolean;
  requirePasswordChange?: boolean;
  pushFails?: boolean;
  whileVerifying?: () => Promise<void>;
} = {}) => {
  const dir = await mkdtemp(path.join(tmpdir(), "routes-devices-"));
  const passwordHash = await hashPassword(PASSWORD);
  const users = [
    record({ passwordHash, ...(options.requirePasswordChange ? { mustChangePassword: true } : {}) }),
    record({ id: "usr_00000002", username: "admin", role: "admin", secret: "admin-secret", passwordHash }),
    record({ id: "usr_00000003", username: "kid", secret: "kid-secret", child: true, passwordHash }),
    record({ id: "usr_00000004", username: "other", secret: "other-secret", passwordHash }),
  ];
  await writeFile(path.join(dir, "state.json"), JSON.stringify({
    schemaVersion: 3, addons: [], settings: {
      ...defaultInstanceSettings(),
      requireAdminTwoFactor: options.requireAdminTwoFactor === true,
    }, defaultsInstalled: true,
    users, userData: Object.fromEntries(users.map((entry) => [entry.id, emptyUserData()])), libraries: [],
  }));
  const store = new Store(dir, dir);
  await store.load();
  const devices = new DeviceRegistry({ now: Date.now, homeNetworks: () => store.settings().homeNetworks ?? [] });
  const addonUse = new AddonUseRegistry({ now: Date.now, homeNetworks: () => store.settings().homeNetworks ?? [] });
  const addonPlaying = new Set<string>();
  const stopped: string[] = [];
  const stoppedUsers: string[] = [];
  const pushes: unknown[] = [];
  const currentSession = (req: express.Request): SessionInfo | undefined => {
    const token = parseCookies(req.headers.cookie)[SESSION_COOKIE];
    const id = token ? JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString()).u as string : undefined;
    const current = id ? findUserById(store.users(), id) : undefined;
    if (!current || current.disabled) return undefined;
    const info = readSession(current.secret, token);
    if (!info || current.revoked?.[info.sid]) return undefined;
    return info;
  };
  const currentUser = (req: express.Request) => {
    const info = currentSession(req);
    return info ? findUserById(store.users(), info.userId) : undefined;
  };
  const ctx: RouteContext = {
    store,
    needsSetup: () => false,
    currentSession,
    currentUser,
    currentDevice: () => undefined,
    isSecure: () => false,
    stopOwnedPlayback: async (sid) => { stopped.push(sid); },
    stopUserSessions: async (userId) => { stoppedUsers.push(userId); },
    forgetPush: async (_userId, target) => {
      pushes.push(target);
      if (options.pushFails) throw new Error("notification storage is down");
    },
    requireAccess: () => undefined,
    stopContentAccess: async () => undefined,
    addonUse,
  };
  configureClientAddresses({ trusted: ["127.0.0.1/32"], header: "x-forwarded-for" });
  if (options.restricted) process.env.RESTRICTED_MODE = "1";
  t.after(() => { delete process.env.RESTRICTED_MODE; });
  const app = express();
  app.use(express.json());
  app.use("/api", (req, res, next) => {
    if (req.path === "/auth/me") return next();
    if (!currentUser(req)) return res.status(401).json({ messageKey: "err.notSignedIn" });
    next();
  });
  app.use("/api", roleMiddleware({
    isOpen: (req) => req.path === "/auth/me",
    isInternal: () => false,
    roleOf: (req) => currentUser(req)?.role,
    childOf: (req) => {
      const user = currentUser(req);
      return user ? { child: Boolean(user.child), catalogue: false } : undefined;
    },
  }));
  app.use("/api", restrictedMiddleware({ isOpen: (req) => req.path === "/auth/me", isInternal: () => false }));
  app.use("/api", async (req, res, next) => {
    if (restrictedMode() || req.method !== "GET" || req.path !== "/auth/me"
      || req.get("x-tv-update-command") !== "1") return next();
    const info = currentSession(req);
    const user = info ? findUserById(store.users(), info.userId) : undefined;
    if (!info || !user || user.child || user.mustChangePassword
      || twoFactorSetupRequired(user, store.settings())) return next();
    const request = await devices.claimUpdateRequest(info, user);
    if (request) res.locals.tvUpdateRequest = request;
    next();
  });
  app.use("/api", async (req, res, next) => {
    if (req.method !== "GET" || req.path !== "/auth/me" || req.get("x-tv-update") !== "1"
      || req.get("x-tv-update-channel") !== "1") return next();
    const info = currentSession(req);
    const user = info ? findUserById(store.users(), info.userId) : undefined;
    if (!info || !user || !devices.canReportUpdate(info, user)) return next();
    res.locals.tvUpdateQuiet = true;
    if (restrictedMode() || user.child || user.mustChangePassword
      || twoFactorSetupRequired(user, store.settings())) return next();
    const channel = devices.openReportChannel(info, user);
    if (channel) res.locals.tvUpdateChannel = channel;
    next();
  });
  const renewSession = sessionRenewal({
    currentSession,
    users: () => store.users(),
    isSecure: () => false,
    adopt: (req, token) => {
      req.headers.cookie = (req.headers.cookie ?? "").replace(
        new RegExp(`(^|;\\s*)${SESSION_COOKIE}=[^;]*`),
        `$1${SESSION_COOKIE}=${token}`,
      );
    },
  });
  const reportRequest = (req: express.Request) =>
    req.method === "PUT" && /^\/auth\/devices\/current\/tv-update\/?$/i.test(req.path);
  app.use("/api", (req, res, next) =>
    reportRequest(req) || res.locals.tvUpdateRequest !== undefined || res.locals.tvUpdateQuiet === true
      ? next() : renewSession(req, res, next));
  // The observer index.ts mounts, in the same place: after every gate, on every request.
  app.use("/api", (req, res, next) => {
    if (reportRequest(req)) return next();
    const info = currentSession(req);
    const user = info ? findUserById(store.users(), info.userId) : undefined;
    if (info && user) {
      const identify = req.method === "GET" && req.path === "/auth/me";
      if (res.locals.tvUpdateQuiet !== true && res.locals.tvUpdateRequest === undefined) {
        devices.observe({
          info, user, identify,
          ...(identify ? {
            userAgent: req.get("user-agent"),
            ...(req.get("x-device-name") !== undefined ? { reportedName: readDeviceNameHeader(req.get("x-device-name")) } : {}),
          } : {}),
          address: () => clientAddress(req),
        });
      } else if (identify) {
        devices.describeCurrent(info, user, {
          userAgent: req.get("user-agent"),
          ...(req.get("x-device-name") !== undefined ? { reportedName: readDeviceNameHeader(req.get("x-device-name")) } : {}),
        });
      }
      if (identify && req.get("x-tv-update") === "1" && !user.child && !restrictedMode()
        && !user.mustChangePassword && !twoFactorSetupRequired(user, store.settings())) {
        const channel = res.locals.tvUpdateChannel ?? devices.openReportChannel(info, user);
        if (channel) res.set("X-TV-Update", channel);
      }
    }
    next();
  });
  app.get("/api/auth/me", (req, res) => currentUser(req) ? res.json({
    id: currentUser(req)!.id,
    ...(res.locals.tvUpdateRequest === undefined ? {} : { tvUpdateRequest: res.locals.tvUpdateRequest }),
  }) : res.status(401).end());
  registerSignedInDeviceRoutes(app, { ...ctx, devices, playingSids: () => new Set(["tv-sid"]), addonPlaying: (userId) => addonPlaying.has(userId) }, async (_id, verify) => {
    await options.whileVerifying?.();
    return verify();
  });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    const status = typeof (error as { status?: unknown }).status === "number" ? (error as { status: number }).status : 400;
    res.status(status).json({ messageKey: messageKeyOf(error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookieFor = (userId: string, sid: string, expiresAt = Date.now() + 30 * DAY) => {
    const user = findUserById(store.users(), userId)!;
    return `${SESSION_COOKIE}=${createSession(user.secret, userId, expiresAt, sid)}`;
  };
  const call = async (cookie: string, method: string, url: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${url}`, {
      method,
      headers: { cookie, "content-type": "application/json", "x-forwarded-for": "192.168.1.5", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { channel: response.headers.get("x-tv-update"), status: response.status, body: text ? JSON.parse(text) : undefined, setCookie: response.headers.get("set-cookie") };
  };
  /** A device starts the way every client does: with /me, its user agent and its own name. */
  const start = async (userId: string, sid: string, agent: string, name?: string, expiresAt?: number) => {
    const cookie = cookieFor(userId, sid, expiresAt);
    await call(cookie, "GET", "/api/auth/me", undefined, {
      "user-agent": agent,
      ...(name ? { "x-device-name": encodeURIComponent(name) } : {}),
    });
    return cookie;
  };
  return { store, devices, addonUse, addonPlaying, stopped, stoppedUsers, pushes, call, start, cookieFor };
};

type Listed = {
  id: string;
  name: string | null;
  customName: string | null;
  reportedName: string | null;
  description: string;
  kind: string;
  address: string | null;
  home: boolean | null;
  firstSeenAt: number;
  lastSeenAt: number;
  active: boolean;
  current: boolean;
  playing: boolean;
  expiresAt: number;
  remembered?: boolean;
  tvUpdateRequest?: { state: string; outcome: string | null };
};

test("an account lists its own devices with this one first, names, kinds and what is playing", async (t) => {
  const h = await mount(t);
  const tv = await h.start("usr_00000001", "tv-sid", TV_AGENT, "Obývák");
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  await h.start("usr_00000004", "foreign-sid", PHONE_AGENT);
  const answer = await h.call(phone, "GET", "/api/auth/devices");
  assert.equal(answer.status, 200);
  const list = answer.body.devices as Listed[];
  assert.deepEqual(list.map((device) => [device.description, device.current, device.name, device.playing]), [
    ["Safari · iOS", true, null, false],
    ["Android TV app", false, "Obývák", true],
  ]);
  assert.equal(list[0]!.home, true);
  assert.equal((await h.call(tv, "GET", "/api/auth/devices")).body.devices[0].current, true);
});

test("a used TV addon link is listed beside the devices until it is revoked, and cannot be signed out or renamed", async (t) => {
  const h = await mount(t);
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  const admin = await h.start("usr_00000002", "admin-sid", PHONE_AGENT);
  await h.store.update((state) => { issueAddonInstallation(findUserById(state.users ?? [], "usr_00000001")!); });
  const owned = (await h.call(phone, "GET", "/api/auth/devices")).body.devices as Listed[];
  assert.deepEqual(owned.map((device) => device.kind), ["phone"], "a link nobody has opened yet is not listed");

  h.addonUse.note(findUserById(h.store.users(), "usr_00000001")!, { resolved: true, address: "203.0.113.9" });
  h.addonPlaying.add("usr_00000001");
  const listed = (await h.call(admin, "GET", "/api/users/usr_00000001/devices")).body.devices as Listed[];
  const addon = listed.find((device) => device.kind === "addon")!;
  assert.deepEqual({ ...addon, firstSeenAt: 0, lastSeenAt: 0 }, {
    id: "addon", name: null, customName: null, reportedName: null, description: "Stremio addon", kind: "addon",
    address: "203.0.113.9", home: false, firstSeenAt: 0, lastSeenAt: 0, active: true, playing: true, current: false, expiresAt: 0,
  });
  assert.ok(Date.now() - addon.lastSeenAt < 60_000);
  assert.equal((await h.call(phone, "DELETE", "/api/auth/devices/addon")).status, 404);
  assert.equal((await h.call(phone, "PATCH", "/api/auth/devices/addon", { name: "Obývák" })).status, 404);

  await h.store.update((state) => { revokeAddonInstallation(findUserById(state.users ?? [], "usr_00000001")!); });
  const after = (await h.call(phone, "GET", "/api/auth/devices")).body.devices as Listed[];
  assert.deepEqual(after.map((device) => device.kind), ["phone"], "a revoked link is gone from the list");
});

test("signing out another device ends that session at once and stops what it holds", async (t) => {
  const h = await mount(t);
  const tv = await h.start("usr_00000001", "tv-sid", TV_AGENT);
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  const foreign = await h.start("usr_00000004", "foreign-sid", PHONE_AGENT);
  const list = (await h.call(phone, "GET", "/api/auth/devices")).body.devices as Listed[];
  const tvRow = list.find((device) => !device.current)!;
  const foreignRow = ((await h.call(foreign, "GET", "/api/auth/devices")).body.devices as Listed[])[0]!;

  assert.equal((await h.call(phone, "DELETE", `/api/auth/devices/${foreignRow.id}`)).status, 404, "another account's device is unknown");
  assert.equal((await h.call(phone, "DELETE", "/api/auth/devices/nope")).status, 404);
  const self = await h.call(phone, "DELETE", `/api/auth/devices/${list[0]!.id}`);
  assert.equal(self.status, 409);
  assert.equal(self.body.messageKey, "err.deviceIsCurrent");

  assert.equal((await h.call(phone, "DELETE", `/api/auth/devices/${tvRow.id}`)).status, 204);
  assert.deepEqual(h.stopped, ["tv-sid"]);
  assert.equal((await h.call(tv, "GET", "/api/auth/devices")).status, 401);
  assert.equal((await h.call(phone, "GET", "/api/auth/devices")).body.devices.length, 1);
  assert.equal((await h.call(foreign, "GET", "/api/auth/devices")).status, 200, "nobody else is touched");
});

test("a device signed out from the list loses its notifications and stays out as long as its token could live", async (t) => {
  const h = await mount(t);
  const user = findUserById(h.store.users(), "usr_00000001")!;
  // A token renewed under an unlimited lifetime keeps that ceiling after the lifetime is cut.
  const ceiling = Date.now() + 400 * DAY;
  const tv = `${SESSION_COOKIE}=${createSession(user.secret, user.id, Date.now() + 30 * DAY, "tv-sid", true, ceiling)}`;
  await h.call(tv, "GET", "/api/auth/me", undefined, { "user-agent": TV_AGENT });
  h.devices.linkPush("tv-sid", "https://push.example/tv");
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  const tvRow = ((await h.call(phone, "GET", "/api/auth/devices")).body.devices as Listed[]).find((device) => !device.current)!;
  assert.equal((await h.call(phone, "DELETE", `/api/auth/devices/${tvRow.id}`)).status, 204);
  assert.deepEqual(h.pushes, [{ endpoint: "https://push.example/tv" }]);
  const revokedUntil = findUserById(h.store.users(), user.id)!.revoked!["tv-sid"]!;
  assert.ok(revokedUntil >= ceiling, "a copied cookie cannot outlive its revocation");
});

test("signing out the other devices asks for the password and keeps this one signed in", async (t) => {
  const h = await mount(t);
  const tv = await h.start("usr_00000001", "tv-sid", TV_AGENT);
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  const legacy = h.cookieFor("usr_00000001", "never-listed");

  const wrong = await h.call(phone, "POST", "/api/auth/devices/sign-out-others", { currentPassword: "nope" });
  assert.equal(wrong.body.messageKey, "err.wrongCurrentPassword");
  assert.equal((await h.call(tv, "GET", "/api/auth/devices")).status, 200, "a wrong password changes nothing");

  const done = await h.call(phone, "POST", "/api/auth/devices/sign-out-others", { currentPassword: PASSWORD, pushEndpoint: "https://push.example/me" });
  assert.equal(done.status, 204);
  const renewed = done.setCookie!.split(";")[0]!;
  assert.equal((await h.call(tv, "GET", "/api/auth/devices")).status, 401);
  assert.equal((await h.call(legacy, "GET", "/api/auth/devices")).status, 401, "a session the list never saw is signed out too");
  assert.equal((await h.call(phone, "GET", "/api/auth/devices")).status, 401, "the old cookie is spent");
  const after = await h.call(renewed, "GET", "/api/auth/devices");
  assert.equal(after.status, 200, "this device keeps working with the cookie it was given");
  assert.deepEqual((after.body.devices as Listed[]).map((device) => device.current), [true]);
  assert.deepEqual(h.pushes, [{ all: true, keep: "https://push.example/me" }]);
  assert.deepEqual(h.stoppedUsers, ["usr_00000001"]);
});

test("a device signed out while it asks to sign out the others stays out and changes nothing", async (t) => {
  let revoke = async () => undefined;
  const h = await mount(t, { whileVerifying: () => revoke() });
  const tv = await h.start("usr_00000001", "tv-sid", TV_AGENT);
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  const phoneRow = ((await h.call(tv, "GET", "/api/auth/devices")).body.devices as Listed[]).find((device) => !device.current)!;
  const secret = findUserById(h.store.users(), "usr_00000001")!.secret;
  // The TV signs the phone out while the phone's password is being checked.
  revoke = async () => {
    revoke = async () => undefined;
    assert.equal((await h.call(tv, "DELETE", `/api/auth/devices/${phoneRow.id}`)).status, 204);
  };
  const answer = await h.call(phone, "POST", "/api/auth/devices/sign-out-others", { currentPassword: PASSWORD });
  assert.equal(answer.status, 401);
  assert.equal(answer.setCookie, null);
  assert.equal(findUserById(h.store.users(), "usr_00000001")!.secret, secret, "the secret is not rotated");
  assert.equal((await h.call(tv, "GET", "/api/auth/devices")).status, 200, "the device that did the signing out stays in");
});

test("a sign-out whose notification cleanup fails still stops the device's playback", async (t) => {
  const h = await mount(t, { pushFails: true });
  await h.start("usr_00000001", "tv-sid", TV_AGENT);
  h.devices.linkPush("tv-sid", "https://push.example/tv");
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  const tvRow = ((await h.call(phone, "GET", "/api/auth/devices")).body.devices as Listed[]).find((device) => !device.current)!;
  assert.equal((await h.call(phone, "DELETE", `/api/auth/devices/${tvRow.id}`)).status, 204);
  assert.deepEqual(h.stopped, ["tv-sid"]);
});

test("a child has no device list of its own; the administrator manages it and names its devices", async (t) => {
  const h = await mount(t);
  const kidTv = await h.start("usr_00000003", "kid-sid", TV_AGENT);
  const ownerPhone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  const admin = await h.start("usr_00000002", "admin-sid", PHONE_AGENT);
  assert.equal((await h.call(kidTv, "GET", "/api/auth/devices")).status, 403);
  assert.equal((await h.call(ownerPhone, "GET", "/api/users/usr_00000003/devices")).status, 403, "an ordinary account is no administrator");

  const kidList = (await h.call(admin, "GET", "/api/users/usr_00000003/devices")).body.devices as Listed[];
  assert.equal(kidList.length, 1);
  assert.equal((await h.call(admin, "PATCH", `/api/users/usr_00000003/devices/${kidList[0]!.id}`, { name: "Dětský pokoj" })).status, 204);
  assert.equal((await h.call(admin, "GET", "/api/users/usr_00000003/devices")).body.devices[0].name, "Dětský pokoj");

  const ownerList = (await h.call(admin, "GET", "/api/users/usr_00000001/devices")).body.devices as Listed[];
  assert.equal((await h.call(admin, "PATCH", `/api/users/usr_00000001/devices/${ownerList[0]!.id}`, { name: "x" })).status, 403, "an adult names their own devices");
  assert.equal((await h.call(admin, "DELETE", `/api/users/usr_00000001/devices/${ownerList[0]!.id}`)).status, 204);
  assert.equal((await h.call(ownerPhone, "GET", "/api/auth/devices")).status, 401);

  assert.equal((await h.call(admin, "POST", "/api/users/usr_00000003/sign-out")).status, 204);
  assert.equal((await h.call(kidTv, "GET", "/api/auth/me")).status, 401);
  assert.equal((await h.call(admin, "POST", "/api/users/usr_00000002/sign-out")).status, 409, "own devices are signed out in Account");
});

test("renaming one's own device is kept and an empty name falls back to what the device says", async (t) => {
  const h = await mount(t);
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT, "Telefon");
  const [row] = (await h.call(phone, "GET", "/api/auth/devices")).body.devices as Listed[];
  assert.equal((await h.call(phone, "PATCH", `/api/auth/devices/${row!.id}`, { name: "  Můj‮ telefon " })).status, 204);
  assert.equal((await h.call(phone, "GET", "/api/auth/devices")).body.devices[0].name, "Můj telefon");
  assert.equal((await h.call(phone, "PATCH", `/api/auth/devices/${row!.id}`, { name: "" })).status, 204);
  assert.equal((await h.call(phone, "GET", "/api/auth/devices")).body.devices[0].name, "Telefon");
  assert.equal((await h.call(phone, "PATCH", `/api/auth/devices/${row!.id}`, { name: 5 })).status, 400);
});

test("restricted mode shows no device list and signs nobody else out", async (t) => {
  const h = await mount(t, { restricted: true });
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  assert.equal((await h.call(phone, "GET", "/api/auth/devices")).body.messageKey, "err.restricted");
  assert.equal((await h.call(phone, "POST", "/api/auth/devices/sign-out-others", { currentPassword: PASSWORD })).body.messageKey, "err.restricted");
  assert.equal((await h.call(phone, "DELETE", "/api/auth/devices/x")).body.messageKey, "err.restricted");
});

test("signed-in devices list remembered entries and deleting rem_ forgets only that account", async (t) => {
  const h = await mount(t);
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  const owner = findUserById(h.store.users(), "usr_00000001")!;
  const other = findUserById(h.store.users(), "usr_00000004")!;
  const expiresAt = Date.now() + DAY;
  const addedAt = Date.now() - 12_345;
  h.devices.observe({
    info: {
      userId: other.id,
      sid: "other-row",
      expiresAt,
      maxExpiresAt: expiresAt,
      remember: true,
      device: "kitchen-tv",
    },
    user: other,
    identify: true,
    userAgent: TV_AGENT,
    reportedName: "Kitchen",
    address: () => ({ resolved: true, address: "192.168.1.20" }),
  });
  await h.store.update((state) => {
    state.deviceAccounts = {
      ...(state.deviceAccounts ?? {}),
      "kitchen-tv": {
        description: "Android TV app",
        entries: {
          [owner.id]: { secretTag: deviceSecretTag(owner.secret), expiresAt, addedAt },
          [other.id]: { secretTag: deviceSecretTag(other.secret), expiresAt, addedAt },
        },
      },
    };
  });

  const answer = await h.call(phone, "GET", "/api/auth/devices");
  assert.equal(answer.status, 200);
  const devices = answer.body.devices as Listed[];
  const remembered = devices.at(-1)!;
  assert.equal(remembered.remembered, true);
  assert.match(remembered.id, /^rem_[0-9a-f]{16}$/);
  assert.equal(JSON.stringify(remembered).includes("kitchen-tv"), false);
  assert.deepEqual(remembered, {
    id: remembered.id,
    name: "Kitchen",
    customName: null,
    reportedName: null,
    description: "Android TV app",
    kind: "tv",
    address: null,
    home: null,
    firstSeenAt: addedAt,
    lastSeenAt: addedAt,
    active: false,
    playing: false,
    current: false,
    expiresAt,
    remembered: true,
  });

  assert.equal((await h.call(phone, "DELETE", `/api/auth/devices/${remembered.id}`)).status, 204);
  const record = h.store.deviceAccounts()["kitchen-tv"]!;
  assert.equal(record.entries[owner.id], undefined);
  assert.ok(record.entries[other.id], "the device's other accounts are untouched");
  assert.equal(h.devices.nameOf("kitchen-tv"), "Kitchen", "the registry row survives while another entry remains");

  await h.store.update((state) => {
    const current = findUserById(state.users ?? [], owner.id)!;
    state.deviceAccounts = {
      ...(state.deviceAccounts ?? {}),
      "admin-rem-key": {
        description: "Safari · iOS",
        entries: {
          [owner.id]: { secretTag: deviceSecretTag(current.secret), expiresAt, addedAt },
        },
      },
    };
  });
  const admin = await h.start("usr_00000002", "admin-sid", PHONE_AGENT);
  const adminList = (await h.call(admin, "GET", `/api/users/${owner.id}/devices`)).body.devices as Listed[];
  const adminRemembered = adminList.find((device) => device.remembered === true)!;
  assert.equal(adminRemembered.remembered, true);
  assert.equal((await h.call(admin, "DELETE", `/api/users/${owner.id}/devices/${adminRemembered.id}`)).status, 204);
  assert.equal(h.store.deviceAccounts()["admin-rem-key"], undefined);
});

test("deleting an active device row also forgets the account entry and keeps the registry row", async (t) => {
  const h = await mount(t);
  const tv = await h.start("usr_00000001", "tv-sid", TV_AGENT, "TV Den");
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  const owner = findUserById(h.store.users(), "usr_00000001")!;
  const other = findUserById(h.store.users(), "usr_00000004")!;
  const expiresAt = Date.now() + DAY;
  await h.store.update((state) => {
    state.deviceAccounts = {
      ...(state.deviceAccounts ?? {}),
      "tv-sid": {
        description: "Android TV app",
        active: { userId: owner.id, sid: "tv-sid", expiresAt, remember: true },
        entries: {
          [owner.id]: { secretTag: deviceSecretTag(owner.secret), expiresAt, addedAt: Date.now() },
          [other.id]: { secretTag: deviceSecretTag(other.secret), expiresAt, addedAt: Date.now() },
        },
      },
    };
  });
  const rows = (await h.call(phone, "GET", "/api/auth/devices")).body.devices as Listed[];
  const tvRow = rows.find((device) => device.description === "Android TV app")!;
  assert.equal(tvRow.remembered, undefined);
  assert.equal((await h.call(phone, "DELETE", `/api/auth/devices/${tvRow.id}`)).status, 204);
  const record = h.store.deviceAccounts()["tv-sid"]!;
  assert.equal(record.active, undefined);
  assert.equal(record.entries[owner.id], undefined);
  assert.ok(record.entries[other.id], "the other account remains remembered");
  assert.equal(h.devices.nameOf("tv-sid"), "TV Den");
  assert.deepEqual(h.stopped, ["tv-sid"]);
  assert.equal(await h.call(tv, "GET", "/api/auth/me").then((response) => response.status), 401);
});

test("removing a remembered id for an active account revokes its slot and stops playback", async (t) => {
  const h = await mount(t);
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  const owner = findUserById(h.store.users(), "usr_00000001")!;
  const expiresAt = Date.now() + DAY;
  const addedAt = Date.now() - 5_000;
  await h.store.update((state) => {
    state.deviceAccounts = {
      ...(state.deviceAccounts ?? {}),
      "tv-key": {
        description: "Android TV app",
        entries: {
          [owner.id]: { secretTag: deviceSecretTag(owner.secret), expiresAt, addedAt },
        },
      },
    };
  });
  const before = await h.call(phone, "GET", "/api/auth/devices");
  const remembered = (before.body.devices as Listed[]).find((device) => device.remembered === true)!;
  await h.store.update((state) => {
    state.deviceAccounts!["tv-key"]!.active = {
      userId: owner.id,
      sid: "active-sid",
      expiresAt,
      remember: true,
    };
  });
  h.devices.observe({
    info: {
      userId: owner.id,
      sid: "active-sid",
      expiresAt: expiresAt + 1_000,
      maxExpiresAt: expiresAt + 1_000,
      remember: true,
      device: "tv-key",
    },
    user: owner,
    identify: true,
    userAgent: TV_AGENT,
    address: () => ({ resolved: true, address: "192.168.1.30" }),
  });

  assert.equal((await h.call(phone, "DELETE", `/api/auth/devices/${remembered.id}`)).status, 204);
  assert.equal(h.store.deviceAccounts()["tv-key"], undefined);
  assert.ok(findUserById(h.store.users(), owner.id)?.revoked?.["active-sid"]);
  assert.deepEqual(h.stopped, ["active-sid"]);
  assert.equal(h.devices.has("tv-key"), false);
});

test("a remembered id for the caller's current device is refused as current", async (t) => {
  const h = await mount(t);
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  const owner = findUserById(h.store.users(), "usr_00000001")!;
  const other = findUserById(h.store.users(), "usr_00000004")!;
  const expiresAt = Date.now() + DAY;
  await h.store.update((state) => {
    state.deviceAccounts = {
      ...(state.deviceAccounts ?? {}),
      "phone-sid": {
        description: "Phone",
        entries: {
          [owner.id]: { secretTag: deviceSecretTag(owner.secret), expiresAt, addedAt: Date.now() },
          [other.id]: { secretTag: deviceSecretTag(other.secret), expiresAt, addedAt: Date.now() },
        },
        active: { userId: other.id, sid: "other-slot", expiresAt, remember: true },
      },
    };
  });
  const listed = await h.call(phone, "GET", "/api/auth/devices");
  const remembered = (listed.body.devices as Listed[])
    .find((device) => device.remembered === true && device.description === "Phone")!;
  const refused = await h.call(phone, "DELETE", `/api/auth/devices/${remembered.id}`);
  assert.equal(refused.status, 409);
  assert.equal(refused.body.messageKey, "err.deviceIsCurrent");
  assert.ok(h.store.deviceAccounts()["phone-sid"]?.entries[owner.id]);
  assert.equal(h.store.deviceAccounts()["phone-sid"]?.active?.sid, "other-slot");
  assert.deepEqual(h.stopped, []);
});

test("an active account without a registry row is synthesized from device state", async (t) => {
  const h = await mount(t);
  const owner = findUserById(h.store.users(), "usr_00000001")!;
  const expiresAt = Date.now() + DAY;
  const entryAddedAt = Date.now() - 10_000;
  await h.store.update((state) => {
    state.deviceAccounts = {
      "state-entry": {
        description: "Android TV app",
        active: { userId: owner.id, sid: "state-entry", expiresAt, remember: true },
        entries: {
          [owner.id]: { secretTag: deviceSecretTag(owner.secret), expiresAt, addedAt: entryAddedAt },
        },
      },
      "state-oneoff": {
        description: "Browser",
        active: { userId: owner.id, sid: "state-oneoff", expiresAt, remember: false },
        entries: {},
      },
    };
  });
  const before = Date.now();
  const response = await h.call(h.cookieFor(owner.id, "state-entry"), "GET", "/api/auth/devices");
  const after = Date.now();
  assert.equal(response.status, 200);
  assert.equal(h.devices.has("state-entry"), false);
  assert.equal(h.devices.has("state-oneoff"), false);
  const devices = response.body.devices as Listed[];
  const entryView = devices.find((device) => device.description === "Android TV app")!;
  assert.match(entryView.id, /^rem_[0-9a-f]{16}$/);
  assert.equal(entryView.name, "Android TV app");
  assert.equal(entryView.customName, null);
  assert.equal(entryView.reportedName, null);
  assert.equal(entryView.kind, "tv");
  assert.equal(entryView.address, null);
  assert.equal(entryView.home, null);
  assert.equal(entryView.firstSeenAt, entryAddedAt);
  assert.equal(entryView.lastSeenAt, entryAddedAt);
  assert.equal(entryView.active, true);
  assert.equal(entryView.playing, false);
  assert.equal(entryView.current, true);
  assert.equal(entryView.expiresAt, expiresAt);
  assert.equal("remembered" in entryView, false);

  const oneOff = devices.find((device) => device.description === "Browser")!;
  assert.equal(oneOff.name, "Browser");
  assert.equal(oneOff.kind, "browser");
  assert.equal(oneOff.active, true);
  assert.equal(oneOff.current, false);
  assert.equal(oneOff.expiresAt, expiresAt);
  assert.ok(oneOff.firstSeenAt >= before && oneOff.firstSeenAt <= after);
  assert.equal(oneOff.lastSeenAt, oneOff.firstSeenAt);
});

test("a one-off session without a registry row can be signed out, and a dead slot is not listed", async (t) => {
  const h = await mount(t);
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  const owner = findUserById(h.store.users(), "usr_00000001")!;
  const expiresAt = Date.now() + DAY;
  await h.store.update((state) => {
    state.deviceAccounts = {
      ...(state.deviceAccounts ?? {}),
      "state-oneoff": {
        description: "Browser",
        active: { userId: owner.id, sid: "state-oneoff", expiresAt, remember: false },
        entries: {},
      },
      "state-expired": {
        description: "Firefox · Linux",
        active: { userId: owner.id, sid: "state-expired", expiresAt: Date.now() - DAY, remember: false },
        entries: {},
      },
      "state-revoked": {
        description: "Chrome · Windows",
        active: { userId: owner.id, sid: "state-revoked", expiresAt, remember: false },
        entries: {},
      },
    };
    state.users = (state.users ?? []).map((user) => user.id === owner.id
      ? { ...user, revoked: { ...(user.revoked ?? {}), "state-revoked": expiresAt } }
      : user);
  });
  const listed = (await h.call(phone, "GET", "/api/auth/devices")).body.devices as Listed[];
  assert.deepEqual(listed.filter((device) => device.id.startsWith("rem_")).map((device) => device.description), ["Browser"]);
  const oneOff = listed.find((device) => device.description === "Browser")!;

  assert.equal((await h.call(phone, "DELETE", `/api/auth/devices/${oneOff.id}`)).status, 204);
  assert.ok(findUserById(h.store.users(), owner.id)!.revoked?.["state-oneoff"]);
  assert.equal(h.store.deviceAccounts()["state-oneoff"], undefined);
  const after = (await h.call(phone, "GET", "/api/auth/devices")).body.devices as Listed[];
  assert.equal(after.some((device) => device.description === "Browser"), false);
});

test("signing out other devices keeps this device's entry and slot on the reissued session", async (t) => {
  const h = await mount(t);
  const phone = await h.start("usr_00000001", "phone-sid", PHONE_AGENT);
  const owner = findUserById(h.store.users(), "usr_00000001")!;
  const info = readSession(owner.secret, parseCookies(phone)[SESSION_COOKIE])!;
  const key = deviceKeyOf(info);
  const expiresAt = Date.now() + DAY;
  await h.store.update((state) => {
    state.deviceAccounts = {
      ...(state.deviceAccounts ?? {}),
      [key]: {
        description: "Safari · iOS",
        active: { userId: owner.id, sid: info.sid, expiresAt, remember: true },
        entries: {
          [owner.id]: { secretTag: deviceSecretTag(owner.secret), expiresAt, addedAt: Date.now() },
        },
      },
    };
  });
  const response = await h.call(phone, "POST", "/api/auth/devices/sign-out-others", {
    currentPassword: PASSWORD,
  });
  assert.equal(response.status, 204);
  const nextToken = parseCookies(response.setCookie ?? "")[SESSION_COOKIE];
  const updated = findUserById(h.store.users(), owner.id)!;
  const next = readSession(updated.secret, nextToken);
  assert.ok(next);
  assert.notEqual(next.sid, info.sid);
  const record = h.store.deviceAccounts()[key]!;
  assert.equal(record.active?.sid, next.sid);
  assert.equal(record.entries[owner.id]?.secretTag, deviceSecretTag(updated.secret));
});

test("an administrator signing out an account removes its entries and slots everywhere", async (t) => {
  const h = await mount(t);
  const admin = await h.start("usr_00000002", "admin-sid", PHONE_AGENT);
  const kid = findUserById(h.store.users(), "usr_00000003")!;
  const owner = findUserById(h.store.users(), "usr_00000001")!;
  await h.store.update((state) => {
    state.deviceAccounts = {
      "kid-device": {
        description: "Android TV app",
        entries: {
          [kid.id]: { secretTag: deviceSecretTag(kid.secret), expiresAt: Date.now() + DAY, addedAt: Date.now() },
          [owner.id]: { secretTag: deviceSecretTag(owner.secret), expiresAt: Date.now() + DAY, addedAt: Date.now() },
        },
        active: { userId: kid.id, sid: "kid-slot", expiresAt: Date.now() + DAY, remember: true },
      },
      "kid-only": {
        description: "Kid's phone",
        entries: {
          [kid.id]: { secretTag: deviceSecretTag(kid.secret), expiresAt: Date.now() + DAY, addedAt: Date.now() },
        },
      },
    };
  });
  assert.equal((await h.call(admin, "POST", `/api/users/${kid.id}/sign-out`)).status, 204);
  const shared = h.store.deviceAccounts()["kid-device"]!;
  assert.equal(shared.active, undefined);
  assert.equal(shared.entries[kid.id], undefined);
  assert.ok(shared.entries[owner.id]);
  assert.equal(h.store.deviceAccounts()["kid-only"], undefined);
});

const snapshot = {
  schema: 1, sequence: 1, sdk: 31, model: "TPM191E", installed: "0.7.282", target: "0.7.283",
  check: "ok", checkedAt: 123456, attemptedAt: 123450, phase: "ready", failure: null, installPermission: "allowed",
};
const tvPath = "/api/auth/devices/current/tv-update";

test("TV reports belong to this session and reject stale channels, sequence numbers and bad payloads", async (t) => {
  const h = await mount(t);
  const tv = h.cookieFor("usr_00000001", "tv-sid");
  const identify = () => h.call(tv, "GET", "/api/auth/me", undefined, { "user-agent": TV_AGENT, "x-tv-update": "1" });
  const channel = (await identify()).channel!;
  assert.ok(channel);
  const headers = { "x-tv-update": channel };
  const send = (body: unknown) => h.call(tv, "PUT", tvPath, body, headers);
  const other = await h.start("usr_00000004", "other", TV_AGENT);
  assert.equal((await h.call(other, "PUT", tvPath, snapshot, headers)).status, 409);
  for (const bad of [
    { phase: "new" }, { model: "\n" }, { model: "TV\u2028Spoof" }, { installed: "foo" },
    { requestId: "bad" }, { padding: "x".repeat(2050) },
  ]) {
    assert.equal((await send({ ...snapshot, ...bad })).status, 400);
  }
  assert.equal((await send({ ...snapshot, ignored: "discard" })).status, 204);
  assert.equal((await send(snapshot)).status, 409);
  const admin = h.cookieFor("usr_00000002", "admin");
  const view = (await h.call(admin, "GET", "/api/users/usr_00000001/devices")).body.devices[0];
  assert.equal(view.tvUpdate.installed, snapshot.installed);
  assert.ok(view.tvUpdate.reportedAt);
  assert.equal(view.tvUpdate.ignored, undefined);
  assert.equal(view.playing, true);
  assert.notEqual((await identify()).channel, channel);
  assert.equal((await send({ ...snapshot, sequence: 2 })).status, 409);
  assert.equal((await h.call(other, "GET", "/api/auth/devices")).body.devices[0].tvUpdate, undefined);
});

test("restricted accounts and children are never offered a TV reporting channel", async (t) => {
  const h = await mount(t, { restricted: true });
  for (const id of ["usr_00000001", "usr_00000003"]) {
    const cookie = h.cookieFor(id, id);
    const me = await h.call(cookie, "GET", "/api/auth/me", undefined, { "user-agent": TV_AGENT, "x-tv-update": "1" });
    assert.equal(me.channel, null);
    assert.equal((await h.call(cookie, "PUT", tvPath, snapshot)).status, 403);
  }
});

test("a browser update request is repeated until a capable TV confirms it and then completed by its report", async (t) => {
  const h = await mount(t);
  const tv = await h.start("usr_00000001", "tv-sid", TV_AGENT);
  const owner = h.cookieFor("usr_00000001", "phone-sid");
  await h.call(owner, "GET", "/api/auth/me", undefined, { "user-agent": PHONE_AGENT });
  const listed = (await h.call(owner, "GET", "/api/auth/devices")).body.devices as Listed[];
  const target = listed.find((device) => device.description === "Android TV app")!;

  const first = await h.call(owner, "POST", `/api/auth/devices/${target.id}/update-request`, {});
  assert.equal(first.status, 202);
  const repeated = await h.call(owner, "POST", `/api/auth/devices/${target.id}/update-request`, {});
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.request.id, first.body.request.id);

  const oldClient = await h.call(tv, "GET", "/api/auth/me", undefined, { "user-agent": TV_AGENT, "x-tv-update": "1" });
  assert.equal(oldClient.body.tvUpdateRequest, undefined, "an old client never consumes a command");
  const before = ((await h.call(owner, "GET", "/api/auth/devices")).body.devices as Listed[])
    .find((device) => device.id === target.id)!.lastSeenAt;
  await new Promise((done) => setTimeout(done, 5));
  const delivered = await h.call(tv, "GET", "/api/auth/me", undefined, {
    "user-agent": TV_AGENT, "x-tv-update": "1", "x-tv-update-command": "1",
    "x-device-name": encodeURIComponent("Ložnice"),
  });
  assert.equal(delivered.body.tvUpdateRequest.id, first.body.request.id);
  assert.equal(delivered.body.tvUpdateRequest.state, "delivered");
  assert.ok(delivered.channel);
  const after = ((await h.call(owner, "GET", "/api/auth/devices")).body.devices as Listed[])
    .find((device) => device.id === target.id)!;
  assert.equal(after.lastSeenAt, before, "delivery does not count as viewer activity");
  assert.equal(after.name, "Ložnice");
  const replay = await h.call(tv, "GET", "/api/auth/me", undefined, {
    "user-agent": TV_AGENT, "x-tv-update": "1", "x-tv-update-command": "1",
  });
  assert.equal(replay.body.tvUpdateRequest.id, first.body.request.id, "a lost response can collect the same command again");
  assert.equal(replay.body.tvUpdateRequest.state, "delivered");
  assert.ok(replay.channel);

  const reported = await h.call(tv, "PUT", tvPath, {
    schema: 1, sequence: 1, sdk: 31, model: "TPM191E", installed: "0.7.292", target: null,
    check: "ok", checkedAt: 100, attemptedAt: 90, phase: "idle", failure: null, installPermission: "allowed",
    requestId: first.body.request.id,
  }, { "x-tv-update": replay.channel! });
  assert.equal(reported.status, 204);
  const admin = h.cookieFor("usr_00000002", "admin");
  const view = ((await h.call(admin, "GET", "/api/users/usr_00000001/devices")).body.devices as Array<Listed & {
    tvUpdateRequest?: { state: string; outcome: string | null };
  }>).find((device) => device.id === target.id)!;
  assert.equal(view.tvUpdateRequest?.state, "completed");
  assert.equal(view.tvUpdateRequest?.outcome, "no-update");
  const acknowledged = await h.call(tv, "GET", "/api/auth/me", undefined, {
    "user-agent": TV_AGENT, "x-tv-update": "1", "x-tv-update-command": "1",
  });
  assert.equal(acknowledged.body.tvUpdateRequest, undefined, "a reported command is not delivered again");

  const adminRequest = await h.call(admin, "POST", `/api/users/usr_00000001/devices/${target.id}/update-request`, {});
  assert.equal(adminRequest.status, 202);
  assert.notEqual(adminRequest.body.request.id, first.body.request.id);
});

test("an Apple TV is a television that cannot be updated from here", async (t) => {
  const h = await mount(t);
  const agent = "StremioOfflineAppleTV/0.9.15";
  await h.start("usr_00000001", "tv-sid", agent);
  const owner = h.cookieFor("usr_00000001", "phone-sid");
  await h.call(owner, "GET", "/api/auth/me", undefined, { "user-agent": PHONE_AGENT });
  const target = ((await h.call(owner, "GET", "/api/auth/devices")).body.devices as Listed[]).find((device) => device.description === "Apple TV app")!;
  assert.equal(target.kind, "tv");
  assert.equal((await h.call(owner, "POST", `/api/auth/devices/${target.id}/update-request`, {})).status, 404);
});

test("a browser update request rejects a reported TV older than 0.7.288", async (t) => {
  const h = await mount(t);
  const tv = await h.start("usr_00000001", "tv-sid", TV_AGENT);
  const owner = h.cookieFor("usr_00000001", "phone-sid");
  await h.call(owner, "GET", "/api/auth/me", undefined, { "user-agent": PHONE_AGENT });
  const listed = await h.call(owner, "GET", "/api/auth/devices");
  assert.equal(typeof listed.body.serverVersion, "string");
  const target = (listed.body.devices as Listed[]).find((device) => device.description === "Android TV app")!;
  const channel = (await h.call(tv, "GET", "/api/auth/me", undefined, {
    "user-agent": TV_AGENT, "x-tv-update": "1",
  })).channel!;
  const report = {
    schema: 1, sequence: 1, sdk: 31, model: "TPM191E", installed: "0.7.287", target: null,
    check: "ok", checkedAt: Date.now(), attemptedAt: Date.now(), phase: "idle", failure: null,
    installPermission: "allowed",
  };
  assert.equal((await h.call(tv, "PUT", tvPath, report, { "x-tv-update": channel })).status, 204);

  const refused = await h.call(owner, "POST", `/api/auth/devices/${target.id}/update-request`, {});
  assert.equal(refused.status, 409);
  assert.equal(refused.body.messageKey, "err.tvUpdateUnsupported");

  assert.equal((await h.call(tv, "PUT", tvPath, { ...report, sequence: 2, installed: "0.7.288" }, {
    "x-tv-update": channel,
  })).status, 204);
  assert.equal((await h.call(owner, "POST", `/api/auth/devices/${target.id}/update-request`, {})).status, 202);
});

test("an acknowledged command recovers its report channel without activity or session renewal", async (t) => {
  const h = await mount(t);
  const nearExpiry = Date.now() + DAY;
  const tv = await h.start("usr_00000001", "tv-sid", TV_AGENT, undefined, nearExpiry);
  const owner = h.cookieFor("usr_00000001", "phone-sid");
  await h.call(owner, "GET", "/api/auth/me", undefined, { "user-agent": PHONE_AGENT });
  const target = ((await h.call(owner, "GET", "/api/auth/devices")).body.devices as Listed[])
    .find((device) => device.description === "Android TV app")!;
  const asked = await h.call(owner, "POST", `/api/auth/devices/${target.id}/update-request`, {});
  const delivered = await h.call(tv, "GET", "/api/auth/me", undefined, {
    "user-agent": TV_AGENT, "x-tv-update": "1", "x-tv-update-command": "1",
  });
  assert.equal(delivered.body.tvUpdateRequest.id, asked.body.request.id);
  assert.equal(delivered.setCookie, null, "command collection does not renew the session");
  const before = ((await h.call(owner, "GET", "/api/auth/devices")).body.devices as Listed[])
    .find((device) => device.id === target.id)!.lastSeenAt;
  const checking = {
    schema: 1, sequence: 1, sdk: 31, model: "TPM191E", installed: "0.7.292", target: null,
    check: "checking", checkedAt: null, attemptedAt: null, phase: "idle", failure: null,
    installPermission: "allowed", requestId: asked.body.request.id,
  };
  assert.equal((await h.call(tv, "PUT", tvPath, checking, { "x-tv-update": delivered.channel! })).status, 204);

  await new Promise((done) => setTimeout(done, 5));
  const recovered = await h.call(tv, "GET", "/api/auth/me", undefined, {
    "user-agent": TV_AGENT, "x-tv-update": "1", "x-tv-update-channel": "1",
    "x-device-name": encodeURIComponent("Ložnice"),
  });
  assert.ok(recovered.channel);
  assert.notEqual(recovered.channel, delivered.channel);
  assert.equal(recovered.body.tvUpdateRequest, undefined);
  assert.equal(recovered.setCookie, null, "report-channel recovery neither renews nor touches activity");
  const after = ((await h.call(owner, "GET", "/api/auth/devices")).body.devices as Listed[])
    .find((device) => device.id === target.id)!;
  assert.equal(after.lastSeenAt, before);
  assert.equal(after.name, "Ložnice");

  assert.equal((await h.call(tv, "PUT", tvPath, {
    ...checking, sequence: 1, check: "ok", phase: "idle",
  }, { "x-tv-update": recovered.channel! })).status, 204);
  const completed = ((await h.call(owner, "GET", "/api/auth/devices")).body.devices as Listed[])
    .find((device) => device.id === target.id)!;
  assert.equal(completed.tvUpdateRequest?.state, "completed");
  assert.equal(completed.tvUpdateRequest?.outcome, "no-update");
});

test("command recovery stays quiet when a policy change stops channel issuance", async (t) => {
  const h = await mount(t);
  const nearExpiry = Date.now() + DAY;
  const tv = await h.start("usr_00000001", "tv-sid", TV_AGENT, undefined, nearExpiry);
  const owner = h.cookieFor("usr_00000001", "phone-sid");
  await h.call(owner, "GET", "/api/auth/me", undefined, { "user-agent": PHONE_AGENT });
  const target = ((await h.call(owner, "GET", "/api/auth/devices")).body.devices as Listed[])
    .find((device) => device.description === "Android TV app")!;
  const asked = await h.call(owner, "POST", `/api/auth/devices/${target.id}/update-request`, {});
  const delivered = await h.call(tv, "GET", "/api/auth/me", undefined, {
    "user-agent": TV_AGENT, "x-tv-update": "1", "x-tv-update-command": "1",
  });
  assert.equal((await h.call(tv, "PUT", tvPath, {
    schema: 1, sequence: 1, sdk: 31, model: "TPM191E", installed: "0.7.292", target: null,
    check: "checking", checkedAt: null, attemptedAt: null, phase: "idle", failure: null,
    installPermission: "allowed", requestId: asked.body.request.id,
  }, { "x-tv-update": delivered.channel! })).status, 204);
  const before = h.devices.list("usr_00000001", h.store.users(), { playing: new Set() })
    .find((device) => device.id === target.id)!.lastSeenAt;

  process.env.RESTRICTED_MODE = "1";
  try {
    await new Promise((done) => setTimeout(done, 5));
    const recovered = await h.call(tv, "GET", "/api/auth/me", undefined, {
      "user-agent": TV_AGENT, "x-tv-update": "1", "x-tv-update-channel": "1",
    });
    assert.equal(recovered.channel, null);
    assert.equal(recovered.body.tvUpdateRequest, undefined);
    assert.equal(recovered.setCookie, null);
    const after = h.devices.list("usr_00000001", h.store.users(), { playing: new Set() })
      .find((device) => device.id === target.id)!;
    assert.equal(after.lastSeenAt, before);
  } finally {
    delete process.env.RESTRICTED_MODE;
  }
});

test("children, restricted mode and non-TV rows cannot receive update requests", async (t) => {
  const normal = await mount(t);
  const phone = await normal.start("usr_00000001", "phone-sid", PHONE_AGENT);
  const phoneRow = ((await normal.call(phone, "GET", "/api/auth/devices")).body.devices as Listed[])[0]!;
  assert.equal((await normal.call(phone, "POST", `/api/auth/devices/${phoneRow.id}/update-request`, {})).status, 404);
  const admin = await normal.start("usr_00000002", "admin-sid", PHONE_AGENT);
  const kidTv = await normal.start("usr_00000003", "kid-tv", TV_AGENT);
  const kidRow = ((await normal.call(admin, "GET", "/api/users/usr_00000003/devices")).body.devices as Listed[])[0]!;
  assert.equal((await normal.call(admin, "POST", `/api/users/usr_00000003/devices/${kidRow.id}/update-request`, {})).status, 403);
  assert.equal((await normal.call(kidTv, "POST", `/api/auth/devices/${kidRow.id}/update-request`, {})).status, 403);

  const restricted = await mount(t, { restricted: true });
  const owner = restricted.cookieFor("usr_00000001", "tv-sid");
  await restricted.call(owner, "GET", "/api/auth/me", undefined, { "user-agent": TV_AGENT });
  assert.equal((await restricted.call(owner, "POST", "/api/auth/devices/anything/update-request", {})).status, 403);
});

test("an administrator still owing two-factor setup does not consume a TV command", async (t) => {
  const h = await mount(t, { requireAdminTwoFactor: true });
  const tv = await h.start("usr_00000002", "admin-tv", TV_AGENT);
  const owner = h.cookieFor("usr_00000002", "admin-browser");
  await h.call(owner, "GET", "/api/auth/me", undefined, { "user-agent": PHONE_AGENT });
  const devices = (await h.call(owner, "GET", "/api/auth/devices")).body.devices as Listed[];
  const target = devices.find((device) => device.description === "Android TV app")!;
  assert.equal((await h.call(owner, "POST", `/api/auth/devices/${target.id}/update-request`, {})).status, 202);

  const answer = await h.call(tv, "GET", "/api/auth/me", undefined, {
    "user-agent": TV_AGENT, "x-tv-update": "1", "x-tv-update-command": "1",
  });
  assert.equal(answer.body.tvUpdateRequest, undefined);
  assert.equal(answer.channel, null);
  const listed = ((await h.call(owner, "GET", "/api/auth/devices")).body.devices as Listed[])
    .find((device) => device.id === target.id)!;
  assert.equal(listed.tvUpdateRequest?.state, "requested");
});

test("an account still owing a password change does not consume a TV command or reporting channel", async (t) => {
  const h = await mount(t, { requirePasswordChange: true });
  const tv = await h.start("usr_00000001", "owner-tv", TV_AGENT);
  const admin = h.cookieFor("usr_00000002", "admin-browser");
  await h.call(admin, "GET", "/api/auth/me", undefined, { "user-agent": PHONE_AGENT });
  const devices = (await h.call(admin, "GET", "/api/users/usr_00000001/devices")).body.devices as Listed[];
  const target = devices.find((device) => device.description === "Android TV app")!;
  assert.equal((await h.call(admin, "POST", `/api/users/usr_00000001/devices/${target.id}/update-request`, {})).status, 202);

  const answer = await h.call(tv, "GET", "/api/auth/me", undefined, {
    "user-agent": TV_AGENT, "x-tv-update": "1", "x-tv-update-command": "1",
  });
  assert.equal(answer.body.tvUpdateRequest, undefined);
  assert.equal(answer.channel, null);
  const listed = ((await h.call(admin, "GET", "/api/users/usr_00000001/devices")).body.devices as Listed[])
    .find((device) => device.id === target.id)!;
  assert.equal(listed.tvUpdateRequest?.state, "requested");
});

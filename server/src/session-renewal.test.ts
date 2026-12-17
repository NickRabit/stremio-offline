import assert from "node:assert/strict";
import { test } from "node:test";
import type express from "express";
import {
  createSession, DEVICE_COOKIE, deviceCookie, parseCookies, readSession, SESSION_COOKIE,
  sessionLifetimeMs, type SessionInfo,
} from "./auth.js";
import { sessionRenewal } from "./session-renewal.js";
import type { UserRecord } from "./users.js";

const DAY_MS = 24 * 60 * 60 * 1000;

const user = (sessionDays?: number): UserRecord => ({
  id: "usr_00000001",
  username: "owner",
  passwordHash: "scrypt$aa$bb",
  secret: "session-renewal-secret",
  role: "admin",
  ...(sessionDays === undefined ? {} : { sessionDays }),
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary: true, downloadToDevice: true },
  permissionsVersion: 0,
});

const run = (
  initialUser: UserRecord,
  remainingMs: number,
  remember = true,
  device?: { value: string; credential?: "current" | "pending" },
) => {
  const expiresAt = Date.now() + remainingMs;
  const token = createSession(initialUser.secret, initialUser.id, expiresAt, "renewed-sid", remember, expiresAt);
  const info = readSession(initialUser.secret, token) as SessionInfo;
  let account = initialUser;
  let adopted: string | undefined;
  let nextCalled = false;
  const headers = new Map<string, unknown>();
  const originalCalls: unknown[][] = [];
  const response = {
    setHeader(name: string, value: unknown) {
      headers.set(name.toLowerCase(), value);
      return response;
    },
    hasHeader(name: string) {
      return headers.has(name.toLowerCase());
    },
    writeHead(...args: unknown[]) {
      originalCalls.push(args);
      return response;
    },
  } as unknown as express.Response;
  const middleware = sessionRenewal({
    currentSession: () => info,
    currentDevice: () => device ? { credential: device.credential } : undefined,
    users: () => [account],
    isSecure: () => false,
    adopt: (_req, value) => { adopted = value; },
  });
  middleware(
    {
      headers: {
        cookie: `${SESSION_COOKIE}=${token}${device ? `; ${DEVICE_COOKIE}=${device.value}` : ""}`,
      },
    } as express.Request,
    response,
    () => { nextCalled = true; },
  );
  return {
    info,
    response,
    headers,
    originalCalls,
    nextCalled,
    adopted,
    setAccount: (next: UserRecord) => { account = next; },
    writeHead: (...args: unknown[]) => Reflect.apply(response.writeHead, response, args),
  };
};

test("a remembered session renews about once a day and emits only when headers are written", () => {
  const account = user();
  const result = run(account, 28.9 * DAY_MS);
  assert.equal(result.nextCalled, true);
  assert.equal(result.headers.has("set-cookie"), false, "middleware does not commit a cookie up front");
  assert.ok(result.adopted);
  const renewed = readSession(account.secret, result.adopted);
  assert.equal(renewed?.sid, "renewed-sid");
  assert.equal(renewed?.remember, true);
  assert.ok(renewed && Math.abs(renewed.expiresAt - (Date.now() + sessionLifetimeMs(account))) < 1_000);

  const originalHeaders = { "x-test": "same" };
  result.writeHead(201, "Created", originalHeaders);
  const header = result.headers.get("set-cookie") as string;
  assert.match(header, /Max-Age=2592000/);
  assert.equal(parseCookies(header)[SESSION_COOKIE], result.adopted);
  assert.deepEqual(result.originalCalls, [[201, "Created", originalHeaders]]);
});

test("a session with more than a day left is left untouched", () => {
  const result = run(user(), 29.5 * DAY_MS);
  assert.equal(result.nextCalled, true);
  assert.equal(result.adopted, undefined);
  result.writeHead(200, {});
  assert.equal(result.headers.has("set-cookie"), false);
});

test("a browser-session sign-in is never renewed", () => {
  const result = run(user(), 10 * DAY_MS, false);
  assert.equal(result.nextCalled, true);
  assert.equal(result.adopted, undefined);
  result.writeHead(200, {});
  assert.equal(result.headers.has("set-cookie"), false);
});

test("lowering the lifetime shortens a session and carries its furthest expiry", () => {
  const account = user(1);
  const result = run(account, 30 * DAY_MS);
  assert.ok(result.adopted);
  const renewed = readSession(account.secret, result.adopted);
  assert.equal(renewed?.sid, "renewed-sid");
  assert.ok(renewed && Math.abs(renewed.expiresAt - (Date.now() + DAY_MS)) < 1_000);
  assert.equal(renewed?.maxExpiresAt, result.info.maxExpiresAt);

  result.writeHead(200, {});
  const emitted = readSession(account.secret, parseCookies(result.headers.get("set-cookie") as string)[SESSION_COOKIE]);
  assert.equal(emitted?.maxExpiresAt, result.info.maxExpiresAt);
});

test("a revoked session does not overwrite a newer response cookie", () => {
  const account = user();
  const result = run(account, 10 * DAY_MS);
  result.setAccount({ ...account, revoked: { "renewed-sid": Date.now() + DAY_MS } });
  result.writeHead(200, {});
  assert.equal(result.headers.has("set-cookie"), false);
});

test("a changed signing secret prevents the renewed cookie from being written", () => {
  const account = user();
  const result = run(account, 10 * DAY_MS);
  result.setAccount({ ...account, secret: "rotated-secret" });
  result.writeHead(200, {});
  assert.equal(result.headers.has("set-cookie"), false);
});

test("a handler's own cookie is left alone", () => {
  const result = run(user(), 10 * DAY_MS);
  result.response.setHeader("set-cookie", "session=handler");
  result.writeHead(204);
  assert.equal(result.headers.get("set-cookie"), "session=handler");
  assert.deepEqual(result.originalCalls, [[204]]);
});

test("a renewed session refreshes a matching device cookie without writing state", () => {
  const value = "device-key.device-secret";
  const result = run(user(), 10 * DAY_MS, true, { value, credential: "current" });
  assert.ok(result.adopted);
  result.writeHead(200, {});
  const cookies = result.headers.get("set-cookie") as string[];
  assert.equal(cookies.length, 2);
  assert.equal(parseCookies(cookies[0]!)[SESSION_COOKIE], result.adopted);
  assert.equal(cookies[1], deviceCookie(value, false));

  const pending = run(user(), 10 * DAY_MS, true, { value, credential: "pending" });
  pending.writeHead(200, {});
  assert.equal(typeof pending.headers.get("set-cookie"), "string");
});

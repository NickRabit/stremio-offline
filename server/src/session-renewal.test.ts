import assert from "node:assert/strict";
import { test } from "node:test";
import type express from "express";
import {
  createSession, parseCookies, readSession, SESSION_COOKIE, sessionLifetimeMs, type SessionInfo,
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

const run = (account: UserRecord, remainingMs: number, remember = true) => {
  const expiresAt = Date.now() + remainingMs;
  const token = createSession(account.secret, account.id, expiresAt, "renewed-sid", remember);
  const info = readSession(account.secret, token) as SessionInfo;
  let header: string | undefined;
  let nextCalled = false;
  let adopted: string | undefined;
  const middleware = sessionRenewal({
    currentSession: () => info,
    users: () => [account],
    isSecure: () => false,
    adopt: (_req, value) => { adopted = value; },
  });
  middleware(
    { headers: { cookie: `${SESSION_COOKIE}=${token}` } } as express.Request,
    { setHeader: (name: string, value: string) => { if (name === "set-cookie") header = value; } } as express.Response,
    () => { nextCalled = true; },
  );
  return { header, nextCalled, adopted };
};

test("a remembered session renews near the halfway point with its full lifetime", () => {
  const account = user();
  const result = run(account, 10 * DAY_MS);
  assert.equal(result.nextCalled, true);
  assert.ok(result.header);
  const renewed = readSession(account.secret, parseCookies(result.header)[SESSION_COOKIE]);
  assert.equal(renewed?.sid, "renewed-sid");
  assert.equal(renewed?.remember, true);
  assert.ok(renewed && Math.abs(renewed.expiresAt - (Date.now() + sessionLifetimeMs(account))) < 1_000);
  assert.match(result.header, /Max-Age=2592000/);
  assert.equal(result.adopted, parseCookies(result.header)[SESSION_COOKIE], "the rest of the request runs under the renewed token");
});

test("a session with more than half its lifetime left is left untouched", () => {
  const result = run(user(), 20 * DAY_MS);
  assert.equal(result.nextCalled, true);
  assert.equal(result.header, undefined);
  assert.equal(result.adopted, undefined);
});

test("a browser-session sign-in is never renewed", () => {
  const result = run(user(), 10 * DAY_MS, false);
  assert.equal(result.nextCalled, true);
  assert.equal(result.header, undefined);
});

test("lowering the lifetime shortens a remembered session on its next request", () => {
  const account = user(7);
  const result = run(account, 20 * DAY_MS);
  assert.ok(result.header);
  const renewed = readSession(account.secret, parseCookies(result.header)[SESSION_COOKIE]);
  assert.equal(renewed?.sid, "renewed-sid");
  assert.ok(renewed && Math.abs(renewed.expiresAt - (Date.now() + 7 * DAY_MS)) < 1_000);
});

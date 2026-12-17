import assert from "node:assert/strict";
import { test } from "node:test";
import {
  clearedDeviceCookie, createSession, DECOY_HASH, DEVICE_COOKIE, deviceCookie, hashPassword, LoginThrottle,
  parseCookies, pruneRevoked, readSession, renewedExpiry, revocationExpiry, rotatedSessionCookie, rotateSession,
  secretEquals, sessionCookie, sessionLifetimeMs, SESSION_COOKIE, sessionUserId, verifyPassword,
} from "./auth.js";

const DAY_MS = 24 * 60 * 60 * 1000;

test("a password hash holds no password and the same password hashes differently every time", async () => {
  const first = await hashPassword("tajneheslo");
  const second = await hashPassword("tajneheslo");
  assert.ok(!first.includes("tajneheslo"));
  assert.notEqual(first, second, "the random salt has to make the hashes differ");
  assert.ok(await verifyPassword("tajneheslo", first));
  assert.ok(await verifyPassword("tajneheslo", second));
});

test("a wrong password does not pass", async () => {
  const stored = await hashPassword("spravne");
  assert.equal(await verifyPassword("spatne", stored), false);
  assert.equal(await verifyPassword("", stored), false);
});

test("a corrupted hash does not throw, it only fails", async () => {
  for (const broken of ["", "nesmysl", "scrypt$", "md5$aa$bb"]) {
    assert.equal(await verifyPassword("cokoli", broken), false);
  }
});

test("a valid token round-trips the user id and the session id", () => {
  const token = createSession("tajemstvi", "usr_a1b2c3d4", Date.now() + 60_000);
  const info = readSession("tajemstvi", token);
  assert.equal(info?.userId, "usr_a1b2c3d4");
  assert.ok(info?.sid, "a session needs an id, or it cannot be revoked");
  assert.equal(sessionUserId(token), "usr_a1b2c3d4", "the payload names the user before the signature is checked");
});

test("every sign-in gets a session id of its own", () => {
  const a = readSession("tajemstvi", createSession("tajemstvi", "usr_a1b2c3d4", Date.now() + 60_000));
  const b = readSession("tajemstvi", createSession("tajemstvi", "usr_a1b2c3d4", Date.now() + 60_000));
  assert.notEqual(a?.sid, b?.sid, "otherwise signing out would drop the other devices too");
});

test("the revoked list loses what has expired anyway", () => {
  const kept = Date.now() + 60_000;
  assert.deepEqual(pruneRevoked({ stara: Date.now() - 1000, platna: kept }), { platna: kept });
  assert.deepEqual(pruneRevoked(undefined), {});
});

test("a token signed with another user's secret does not pass", () => {
  const token = createSession("tajemstvi-ondry", "usr_a1b2c3d4", Date.now() + 60_000);
  assert.equal(readSession("tajemstvi-petra", token), undefined);
  assert.equal(sessionUserId(token), "usr_a1b2c3d4", "its payload still names the user it was made for");
});

test("an expired token does not pass", () => {
  const token = createSession("tajemstvi", "usr_a1b2c3d4", Date.now() - 1000);
  assert.equal(readSession("tajemstvi", token), undefined);
});

test("session lifetimes resolve the default and no-limit choices", () => {
  assert.equal(sessionLifetimeMs({}), 30 * DAY_MS);
  assert.equal(sessionLifetimeMs({ sessionDays: 0 }), 400 * DAY_MS);
  assert.equal(sessionLifetimeMs({ sessionDays: 7 }), 7 * DAY_MS);
});

test("a reissued token can retain the furthest expiry issued for its session", () => {
  const now = Date.now();
  const maxExpiresAt = now + 30 * DAY_MS;
  const token = createSession("secret", "usr_a1b2c3d4", now + DAY_MS, "sid-renew", true, maxExpiresAt);
  const info = readSession("secret", token);
  assert.equal(info?.expiresAt, now + DAY_MS);
  assert.equal(info?.maxExpiresAt, maxExpiresAt);

  const fresh = readSession("secret", createSession("secret", "usr_a1b2c3d4", maxExpiresAt));
  assert.equal(fresh?.maxExpiresAt, maxExpiresAt);

  const rotated = rotatedSessionCookie("next-secret", {
    userId: "usr_a1b2c3d4",
    sid: "sid-renew",
    expiresAt: now + DAY_MS,
    maxExpiresAt,
    remember: true,
  }, false);
  assert.equal(readSession("next-secret", parseCookies(rotated)[SESSION_COOKIE])?.maxExpiresAt, maxExpiresAt);
});

test("device cookies carry the long-lived credential, or clear it at the API path", () => {
  assert.equal(
    deviceCookie("key.secret", false),
    "stremio_offline_device=key.secret; Path=/api; HttpOnly; SameSite=Strict; Max-Age=34560000",
  );
  assert.equal(
    deviceCookie("key.secret", true),
    "stremio_offline_device=key.secret; Path=/api; HttpOnly; SameSite=Strict; Max-Age=34560000; Secure",
  );
  assert.equal(clearedDeviceCookie(), "stremio_offline_device=; Path=/api; Max-Age=0");
  assert.equal(parseCookies(`${DEVICE_COOKIE}=key.secret`)[DEVICE_COOKIE], "key.secret");
});

test("rotating a session accepts the id generated inside its write", () => {
  const info = {
    userId: "usr_a1b2c3d4",
    sid: "old-sid",
    expiresAt: Date.now() + 60_000,
    maxExpiresAt: Date.now() + 60_000,
    remember: true,
    device: "device-key",
  };
  const rotated = rotateSession("secret", info, false, "new-sid");
  assert.equal(rotated.sid, "new-sid");
  const parsed = readSession("secret", parseCookies(rotated.cookie)[SESSION_COOKIE]);
  assert.equal(parsed?.sid, "new-sid");
  assert.equal(parsed?.device, "device-key");
});

test("renewal follows the daily threshold or shortens a lowered lifetime", () => {
  const now = 1_000_000;
  const session = (remaining: number, remember = true) => ({
    userId: "usr_a1b2c3d4",
    sid: "sid-renew",
    expiresAt: now + remaining,
    maxExpiresAt: now + remaining,
    remember,
  });

  const month = 30 * DAY_MS;
  assert.equal(renewedExpiry(session(29.5 * DAY_MS, false), month, now), undefined);
  assert.equal(renewedExpiry(session(29.5 * DAY_MS), month, now), undefined);
  assert.equal(renewedExpiry(session(28.9 * DAY_MS), month, now), now + month);
  assert.equal(renewedExpiry(session(13 * 60 * 60_000), DAY_MS, now), undefined);
  assert.equal(renewedExpiry(session(11 * 60 * 60_000), DAY_MS, now), now + DAY_MS);
  assert.equal(renewedExpiry(session(month + 61_000), month, now), now + month);
});

test("revocation outlives every expiry issued for the session", () => {
  const now = 1_000_000;
  assert.equal(revocationExpiry({ expiresAt: now + DAY_MS, maxExpiresAt: now + 30 * DAY_MS }, 7 * DAY_MS, now), now + 30 * DAY_MS);
});

test("a forged token payload does not pass", () => {
  const token = createSession("tajemstvi", "usr_a1b2c3d4", Date.now() + 60_000);
  const [, signature] = token.split(".");
  const cizi = Buffer.from(JSON.stringify({ u: "usr_deadbeef", e: Date.now() + 60_000 })).toString("base64url");
  assert.equal(readSession("tajemstvi", `${cizi}.${signature}`), undefined);
});

test("a nonsensical token does not throw", () => {
  for (const token of [undefined, "", "abc", "a.b.c", "..", "eyJ9.xxx"]) {
    assert.equal(readSession("tajemstvi", token), undefined);
    assert.equal(sessionUserId(token), undefined);
  }
});

test("a cookie parses with spaces and an equals sign in the value", () => {
  assert.deepEqual(parseCookies("a=1; b=2"), { a: "1", b: "2" });
  assert.equal(parseCookies("session=abc.def%3D%3D").session, "abc.def==");
  assert.deepEqual(parseCookies(undefined), {});
  assert.deepEqual(parseCookies("=nesmysl;;"), {});
});

test("the cookie is HttpOnly and without remember-me does not outlive the browser", () => {
  const remembered = sessionCookie("t", true, false);
  assert.match(remembered, /HttpOnly/);
  assert.match(remembered, /SameSite=Lax/);
  assert.match(remembered, /Max-Age=\d+/);
  assert.ok(!sessionCookie("t", false, false).includes("Max-Age"), "no remember-me, no persistence");
  assert.ok(!sessionCookie("t", true, false).includes("Secure"), "na HTTP by Secure cookie zahodilo");
  assert.match(sessionCookie("t", true, true), /Secure/);
});

test("repeated sign-in failures buy time and a success clears the record", () => {
  let now = 0;
  const throttle = new LoginThrottle(() => now, 2, 1000, 4000);
  throttle.fail("10.0.0.1");
  assert.equal(throttle.retryAfterMs("10.0.0.1"), 0);
  throttle.fail("10.0.0.1");
  assert.equal(throttle.retryAfterMs("10.0.0.1"), 0);
  throttle.fail("10.0.0.1");
  assert.equal(throttle.retryAfterMs("10.0.0.1"), 1000);
  assert.equal(throttle.retryAfterMs("10.0.0.2"), 0, "another address is not punished for it");
  now = 1000;
  assert.equal(throttle.retryAfterMs("10.0.0.1"), 0);
  throttle.fail("10.0.0.1");
  assert.equal(throttle.retryAfterMs("10.0.0.1"), 2000);
  for (let attempt = 0; attempt < 10; attempt += 1) throttle.fail("10.0.0.1");
  assert.equal(throttle.retryAfterMs("10.0.0.1"), 4000, "the pause never grows past the cap");
  throttle.succeed("10.0.0.1");
  assert.equal(throttle.retryAfterMs("10.0.0.1"), 0);
});

test("reservations are counted synchronously, and success keeps other keys' history", () => {
  let now = 0;
  const throttle = new LoginThrottle(() => now, 5, 1000, 4000);
  for (let attempt = 0; attempt < 5; attempt += 1) throttle.fail("source");

  const successful = throttle.reserve(["source", "alice"]);
  assert.equal(successful.admitted, true);
  if (!successful.admitted) return;
  throttle.succeed("alice");
  throttle.release(successful);
  assert.equal(throttle.retryAfterMs("source"), 0, "releasing a success must not clear five earlier failures");

  const sixth = throttle.reserve(["source", "bob"]);
  assert.equal(sixth.admitted, true, "the sixth check is the one that starts the pause");
  if (!sixth.admitted) return;
  assert.equal(throttle.retryAfterMs("source"), 1000);
  const blocked = throttle.reserve(["source", "carol"]);
  assert.deepEqual(blocked, { admitted: false, retryAfterMs: 1000 });
  assert.equal(throttle.retryAfterMs("carol"), 0, "a refused reservation counts no unused key");

  now = 1000;
  const next = throttle.reserve(["source", "carol"]);
  assert.equal(next.admitted, true);
});

test("a forgotten address starts over and the record does not grow without bound", () => {
  let now = 0;
  const throttle = new LoginThrottle(() => now, 0, 1000, 4000, 10_000, 2);
  throttle.fail("10.0.0.1");
  assert.equal(throttle.retryAfterMs("10.0.0.1"), 1000);
  now = 10_000;
  assert.equal(throttle.retryAfterMs("10.0.0.1"), 0);
  for (const address of ["a", "b", "c", "d"]) throttle.fail(address);
  assert.equal(throttle.retryAfterMs("a"), 0, "the oldest records are dropped once the map is full");
  assert.equal(throttle.retryAfterMs("d"), 1000);
});

test("secrets compare in constant time whatever their length", () => {
  assert.equal(secretEquals("heslo", "heslo"), true);
  assert.equal(secretEquals("heslo", "heslx"), false);
  assert.equal(secretEquals("heslo", "heslo-delsi"), false);
  assert.equal(secretEquals("", ""), true);
  assert.equal(secretEquals("", "x"), false);
});

test("the decoy hash costs a real scrypt round and never matches", async () => {
  assert.match(DECOY_HASH, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
  assert.equal(await verifyPassword("", DECOY_HASH), false);
  assert.equal(await verifyPassword("admin", DECOY_HASH), false);
});

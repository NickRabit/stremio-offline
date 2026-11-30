import assert from "node:assert/strict";
import { test } from "node:test";
import {
  desktopRecoveryDigest, desktopRecoveryKeyMatches, isDesktopRecoveryKey,
  listenForDesktopRecoveryChecks, newDesktopRecoveryKey,
} from "./desktop-recovery.js";
import type { UserRecord } from "./users.js";

const user = (): UserRecord => ({
  id: "usr_00000001",
  username: "owner",
  passwordHash: "hash",
  secret: "secret",
  role: "admin",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary: true, downloadToDevice: true },
  permissionsVersion: 0,
});

test("desktop recovery keys carry 160 random bits and are compared by digest", () => {
  const key = newDesktopRecoveryKey();
  assert.match(key, /^(?:[0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}-){7}[0-9ABCDEFGHJKMNPQRSTVWXYZ]{4}$/);
  assert.equal(isDesktopRecoveryKey(key), true);
  assert.equal(isDesktopRecoveryKey(key.toLowerCase().replace(/-/g, " ")), true);
  assert.equal(desktopRecoveryKeyMatches(desktopRecoveryDigest(key), key), true);
  assert.equal(desktopRecoveryKeyMatches(desktopRecoveryDigest(key), newDesktopRecoveryKey()), false);
  assert.equal(desktopRecoveryKeyMatches(undefined, key), false);
});

test("the local recovery check answers without changing the account", () => {
  const key = newDesktopRecoveryKey();
  const record = {
    ...user(),
    desktopRecoveryKey: { digest: desktopRecoveryDigest(key), createdAt: "2026-01-01T00:00:00.000Z" },
  };
  const sent: unknown[] = [];
  let receive!: (message: unknown) => void;
  const parent = {
    on(_event: "message", listener: (message: unknown) => void) {
      receive = listener;
    },
    postMessage(message: unknown) {
      sent.push(message);
    },
  };
  listenForDesktopRecoveryChecks(parent, { users: () => [record] }, { DESKTOP_LOCAL_BACKEND: "1" });
  receive({
    type: "desktop-recovery-key-check",
    requestId: "00000000-0000-4000-8000-000000000001",
    username: "owner",
    key,
  });
  receive({
    type: "desktop-recovery-key-check",
    requestId: "00000000-0000-4000-8000-000000000002",
    username: "missing",
    key,
  });
  receive({
    type: "desktop-recovery-key-check",
    requestId: "00000000-0000-4000-8000-000000000003",
    username: "owner",
    key: "0000-0000-0000-0000-0000-0000-0000-0000",
  });
  assert.deepEqual(sent, [
    { type: "desktop-recovery-key-check-result", requestId: "00000000-0000-4000-8000-000000000001", outcome: "match" },
    { type: "desktop-recovery-key-check-result", requestId: "00000000-0000-4000-8000-000000000002", outcome: "unknown-account" },
    { type: "desktop-recovery-key-check-result", requestId: "00000000-0000-4000-8000-000000000003", outcome: "recovery-failed" },
  ]);
  assert.deepEqual(record.desktopRecoveryKey, { digest: desktopRecoveryDigest(key), createdAt: "2026-01-01T00:00:00.000Z" });
});

test("the local recovery check names the password rule a right key's new password breaks", () => {
  const key = newDesktopRecoveryKey();
  const record = { ...user(), desktopRecoveryKey: { digest: desktopRecoveryDigest(key), createdAt: "2026-01-01T00:00:00.000Z" } };
  const sent: unknown[] = [];
  let receive!: (message: unknown) => void;
  listenForDesktopRecoveryChecks({
    on(_event: "message", listener: (message: unknown) => void) { receive = listener; },
    postMessage(message: unknown) { sent.push(message); },
  }, { users: () => [record] }, { DESKTOP_LOCAL_BACKEND: "1" });
  const id = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  receive({ type: "desktop-recovery-key-check", requestId: id(1), username: "owner", key, password: "short-pass" });
  receive({ type: "desktop-recovery-key-check", requestId: id(2), username: "owner", key, password: "password1234" });
  receive({ type: "desktop-recovery-key-check", requestId: id(3), username: "owner", key, password: "a long enough phrase" });
  // A wrong key learns nothing about the password.
  receive({ type: "desktop-recovery-key-check", requestId: id(4), username: "owner", key: "0000-0000-0000-0000-0000-0000-0000-0000", password: "short" });
  assert.deepEqual(sent, [
    { type: "desktop-recovery-key-check-result", requestId: id(1), outcome: "weak-password", reason: "auth.adminPasswordLength" },
    { type: "desktop-recovery-key-check-result", requestId: id(2), outcome: "weak-password", reason: "auth.passwordCommon" },
    { type: "desktop-recovery-key-check-result", requestId: id(3), outcome: "match" },
    { type: "desktop-recovery-key-check-result", requestId: id(4), outcome: "recovery-failed" },
  ]);
});

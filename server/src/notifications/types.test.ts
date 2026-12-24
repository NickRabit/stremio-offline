import assert from "node:assert/strict";
import { test } from "node:test";
import {
  defaultPrefs,
  recipientsFor,
  type NotificationKind,
  type NotificationPrefs,
  type NotificationRecipient,
} from "./types.js";

const users: NotificationRecipient[] = [
  { id: "source", role: "user" },
  { id: "admin", role: "admin" },
  { id: "admin-two", role: "admin" },
  { id: "child", role: "user", child: true },
  { id: "disabled", role: "user", disabled: true },
  { id: "disabled-admin", role: "admin", disabled: true },
];

const prefsOf = (userId: string, admin: boolean): NotificationPrefs => {
  const prefs = defaultPrefs(admin);
  prefs.allAccounts = userId === "admin";
  return prefs;
};

const recipients = (kind: NotificationKind, sourceOwner: string | undefined) =>
  recipientsFor(kind, sourceOwner, users, prefsOf);

test("defaults distinguish administrators and ordinary accounts", () => {
  const admin = defaultPrefs(true);
  const user = defaultPrefs(false);
  assert.equal(admin.events["episode.released"], true);
  assert.equal(admin.events["episode.downloaded"], true);
  assert.equal(admin.events["download.completed"], false);
  assert.equal(admin.events["download.failed"], true);
  assert.equal(admin.events["follow.attention"], true);
  assert.equal(admin.events["queue.finished"], false);
  assert.equal(admin.events["queue.halted"], true);
  assert.equal(admin.events["queue.resumed"], true);
  assert.equal(admin.events["backup.failed"], true);
  assert.equal(admin.events["security.admins"], true);
  assert.equal(admin.events["security.twoFactorWeakened"], true);
  assert.equal(admin.events["security.adminSignIn"], true);
  assert.equal(admin.events["security.passwordEnvReset"], true);
  assert.equal(admin.events["security.signInBan"], true);
  assert.equal(admin.events["security.signInBurst"], true);
  assert.equal(admin.events["security.newAdminAddress"], true);
  assert.equal(user.events["queue.halted"], false);
  assert.equal(user.events["queue.resumed"], false);
  assert.equal(user.events["backup.failed"], false);
  assert.equal(user.events["security.admins"], false);
  assert.equal(user.events["security.twoFactorWeakened"], false);
  assert.equal(user.events["security.adminSignIn"], false);
  assert.equal(user.events["security.passwordEnvReset"], false);
  assert.equal(user.events["security.signInBan"], false);
  assert.equal(user.events["security.signInBurst"], false);
  assert.equal(user.events["security.newAdminAddress"], false);
  assert.equal(admin.allAccounts, false);
  assert.equal(admin.quiet, null);
});

test("source-owned kinds go only to the eligible source account", () => {
  for (const kind of ["episode.released", "episode.downloaded", "follow.attention", "queue.finished"] as const) {
    assert.deepEqual(recipients(kind, "source"), ["source"], kind);
    assert.deepEqual(recipients(kind, "admin"), ["admin"], kind);
    assert.deepEqual(recipients(kind, "child"), [], kind);
    assert.deepEqual(recipients(kind, "disabled"), [], kind);
    assert.deepEqual(recipients(kind, "missing"), [], kind);
    assert.deepEqual(recipients(kind, undefined), [], kind);
  }
});

test("downloads reach their source and opted-in administrators", () => {
  for (const kind of ["download.completed", "download.failed"] as const) {
    assert.deepEqual(recipients(kind, "source"), ["source", "admin"], kind);
    assert.deepEqual(recipients(kind, "admin"), ["admin"], kind);
    assert.deepEqual(recipients(kind, "child"), ["admin"], kind);
    assert.deepEqual(recipients(kind, "missing"), ["admin"], kind);
    assert.deepEqual(recipients(kind, undefined), ["admin"], kind);
  }
  const noOptIn = (id: string, admin: boolean) => {
    const prefs = defaultPrefs(admin);
    prefs.allAccounts = false;
    return prefs;
  };
  assert.deepEqual(
    recipientsFor("download.completed", "source", users, noOptIn),
    ["source"],
  );
  assert.deepEqual(
    recipientsFor("download.completed", "source", [
      ...users,
      { id: "source", role: "user" },
    ], prefsOf),
    ["source", "admin"],
  );
});

test("queue state changes go to every eligible administrator in user order", () => {
  assert.deepEqual(recipients("queue.halted", "source"), ["admin", "admin-two"]);
  assert.deepEqual(recipients("queue.resumed", undefined), ["admin", "admin-two"]);
  assert.deepEqual(
    recipientsFor("queue.halted", "child", [
      { id: "second", role: "admin" },
      { id: "first", role: "admin" },
      { id: "child-admin", role: "admin", child: true },
    ], prefsOf),
    ["second", "first"],
  );
});

test("security changes reach every eligible administrator", () => {
  for (const kind of [
    "security.admins",
    "security.twoFactorWeakened",
    "security.adminSignIn",
    "security.passwordEnvReset",
    "security.signInBan",
    "security.signInBurst",
    "security.newAdminAddress",
  ] as const) {
    assert.deepEqual(recipients(kind, "source"), ["admin", "admin-two"], kind);
  }
});

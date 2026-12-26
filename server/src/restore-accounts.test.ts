import assert from "node:assert/strict";
import { test } from "node:test";
import { sharesAccounts, withAccountsOfToday } from "./restore-accounts.js";
import type { State } from "./store.js";

const user = (id: string, extra: object = {}) => ({ id, username: id, role: "user", passwordHash: `old ${id}`, secret: `old ${id}`, ...extra });
const make = (value: object) => value as unknown as State;

const backup = make({
  schemaVersion: 3,
  settings: { from: "backup" },
  users: [
    user("ada", { role: "admin", revoked: {} }),
    user("bob", { addonInstallationDigest: "link", desktopRecoveryKey: { hash: "x" } }),
    user("cid", { role: "admin" }),
  ],
  userData: { ada: { history: "old", calendarFeedToken: "old token" }, bob: { history: "bob's", calendarFeedToken: "bob's token" }, cid: { history: "cid's" } },
  roles: [{ id: "r1", name: "old name" }, { id: "r2", name: "deleted since" }],
  deviceAccounts: { stolen: { entries: { ada: {} } } },
  pendingSignIns: { x: 1 },
  envReset: "used before",
});
const today = make({
  schemaVersion: 3,
  settings: { from: "today" },
  users: [
    user("ada", { role: "admin", passwordHash: "new", secret: "new", revoked: { sid: 5 }, twoFactor: { on: true } }),
    user("cid", { role: "user", disabled: true }),
    user("dan", { username: "Bob" }),
  ],
  userData: { ada: { history: "new", calendarFeedToken: "new token" }, cid: { history: "cid's new" }, dan: { history: "dan's" } },
  roles: [{ id: "r1", name: "new name" }],
  deviceAccounts: { mine: { entries: { ada: {} } } },
  envReset: "used since",
});

test("today's accounts keep their password, sign-ins and rights, and the backup brings the rest", () => {
  const merged = withAccountsOfToday(today, backup);
  assert.deepEqual(merged.users!.slice(0, 3), today.users, "nobody who was demoted, switched off or signed out is let back in");
  assert.deepEqual(merged.settings, backup.settings);
  assert.deepEqual(merged.userData!.ada, { history: "old", calendarFeedToken: "new token" });
  assert.deepEqual(merged.userData!.cid, { history: "cid's" });
  assert.deepEqual(merged.userData!.dan, { history: "dan's" }, "an account made since is unknown to the backup");
  assert.deepEqual(merged.deviceAccounts, today.deviceAccounts);
  assert.equal(merged.pendingSignIns, undefined);
  assert.equal(merged.envReset, "used since");
  assert.deepEqual(merged.roles!.map(({ id, name }) => [id, name]), [["r1", "new name"], ["r2", "deleted since"]]);
});

test("an account deleted since comes back switched off, with nothing that signs it in", () => {
  const bob = withAccountsOfToday(today, backup).users!.find(({ id }) => id === "bob")!;
  assert.equal(bob.disabled, true);
  assert.notEqual(bob.secret, "old bob");
  assert.equal(bob.username, "bob-2", "the name was taken by somebody else in the meantime");
  assert.equal(bob.addonInstallationDigest, undefined);
  assert.equal(bob.desktopRecoveryKey, undefined);
  assert.deepEqual(withAccountsOfToday(today, backup).userData!.bob, { history: "bob's" });
});

test("applying it to its own result changes nothing more", () => {
  const once = withAccountsOfToday(today, backup);
  const twice = withAccountsOfToday(today, once);
  const steady = (value: State) => ({ ...value, users: value.users!.map(({ id, username, disabled, passwordHash }) => ({ id, username, disabled, passwordHash })) });
  assert.deepEqual(steady(twice), steady(once));
});

test("who may open a library or use an addon is as today, for everybody who has an account today", () => {
  const then = make({ ...backup,
    libraries: [{ id: "adult", visibleTo: ["cid", "bob"], roleOverrides: { cid: "r1", bob: "r2" } }, { id: "films", visibleTo: [] }, { id: "removed", visibleTo: ["cid"] }],
    remoteLibraries: [{ id: "remote", allowedUsers: ["cid"], roleOverrides: { cid: "r1" } }],
    addons: [{ key: "one", allowedUsers: ["cid"] }, { key: "two" }],
  });
  const now = make({ ...today,
    libraries: [{ id: "adult", visibleTo: [] }, { id: "films", visibleTo: ["dan"], roleOverrides: { dan: "r1" } }, { id: "new", visibleTo: ["dan"] }],
    remoteLibraries: [{ id: "remote", allowedUsers: ["dan"] }],
    addons: [{ key: "one", allowedUsers: ["dan"] }, { key: "two" }],
  });
  const merged = withAccountsOfToday(now, then);
  assert.deepEqual(merged.libraries, [
    { id: "adult", visibleTo: ["bob"], roleOverrides: { bob: "r2" } },
    { id: "films", visibleTo: ["dan"], roleOverrides: { dan: "r1" } },
    { id: "removed", visibleTo: ["cid"] },
  ], "what was taken away stays away, what was given since stays given");
  assert.deepEqual(merged.remoteLibraries, [{ id: "remote", allowedUsers: ["dan"] }]);
  assert.deepEqual(merged.addons, [{ key: "one", allowedUsers: ["dan"] }, { key: "two" }]);
  assert.deepEqual(withAccountsOfToday(now, merged).libraries, merged.libraries);
});

test("whether administrators need two-factor is as today, in either direction", () => {
  const rule = (now: object, then: object) => withAccountsOfToday(make({ ...today, settings: now }), make({ ...backup, settings: then })).settings.requireAdminTwoFactor;
  assert.equal(rule({ requireAdminTwoFactor: true }, {}), true);
  assert.equal(rule({}, { requireAdminTwoFactor: true }), undefined);
});

test("a backup of another server keeps its own accounts, but a used password reset stays used", () => {
  const other = make({ ...backup, users: [user("eve", { role: "admin" })], userData: {} });
  assert.equal(sharesAccounts(today, other), false);
  const merged = withAccountsOfToday(today, other);
  assert.deepEqual(merged.users, other.users);
  assert.equal(merged.envReset, "used since");
  assert.equal(withAccountsOfToday(make({ ...today, envReset: undefined }), backup).envReset, undefined);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { createSession } from "./auth.js";
import {
  addonInstallationActive,
  addonInstallationSid,
  issueAddonInstallation,
  readAddonInstallationAccount,
  readAddonInstallation,
  rememberAddonInstallation,
  resolveAddonInstallation,
  revealAddonInstallation,
  revokeAddonInstallation,
} from "./addon-installation.js";
import type { LibraryRecord } from "./libraries.js";
import { secretTag } from "./totp.js";
import type { AddonRecord } from "./types.js";
import type { UserRecord } from "./users.js";

const user = (over: Partial<UserRecord> = {}): UserRecord => ({
  id: "usr_a1b2c3d4",
  username: "ada",
  passwordHash: "scrypt$aa$bb",
  secret: "ada-secret",
  role: "user",
  createdAt: "2026-01-01T00:00:00.000Z",
  permissions: { downloadToLibrary: false, downloadToDevice: true },
  permissionsVersion: 0,
  ...over,
});

const addon = (over: Partial<AddonRecord> = {}): AddonRecord => ({
  key: "addon-a",
  manifestUrl: "https://addon.example/manifest.json",
  role: "source",
  enabled: true,
  globalSearch: true,
  allowedUsers: ["usr_a1b2c3d4"],
  addedAt: "2026-01-01T00:00:00.000Z",
  manifest: { id: "addon-a", name: "A", version: "1", resources: ["stream"] },
  downloadSettings: {
    movie: { subfolder: "", layout: "structured" },
    series: { subfolder: "", layout: "structured" },
  },
  ...over,
});

const library = (over: Partial<LibraryRecord> = {}): LibraryRecord => ({
  id: "lib_a1b2c3d4",
  name: "Films",
  type: "movie",
  root: "/media/films",
  enabled: true,
  order: 0,
  addedAt: "2026-01-01T00:00:00.000Z",
  writeArtwork: false,
  visibleTo: ["usr_a1b2c3d4"],
  ...over,
});

const source = (users: UserRecord[], addons: AddonRecord[] = [addon()], libraries: LibraryRecord[] = [library()]) => ({
  settings: () => ({}),
  users: () => users,
  addons: () => addons,
  libraries: () => libraries,
  mediaConnections: () => [],
  remoteLibraries: () => [],
});

test("an installation token is owner-bound and only the latest one resolves", () => {
  const account = user();
  const first = issueAddonInstallation(account);
  assert.match(first, /^usr_a1b2c3d4\.[A-Za-z0-9_-]{43}$/);
  assert.equal(first.includes(account.secret), false);
  assert.equal(account.addonInstallationDigest?.includes(first), false);
  const firstSid = addonInstallationSid(account);
  assert.ok(firstSid);
  assert.equal(resolveAddonInstallation([account], first), account);

  const second = issueAddonInstallation(account);
  assert.notEqual(second, first);
  assert.notEqual(addonInstallationSid(account), firstSid);
  assert.equal(resolveAddonInstallation([account], first), undefined);
  assert.equal(resolveAddonInstallation([account], second), account);

  revokeAddonInstallation(account);
  assert.equal("addonInstallationDigest" in account, false);
  assert.equal("addonInstallationSecretTag" in account, false);
  assert.equal(addonInstallationSid(account), undefined);
  assert.equal(resolveAddonInstallation([account], second), undefined);
});

test("an installation is active only while its account secret still matches", () => {
  const account = user();
  issueAddonInstallation(account);
  assert.equal(account.addonInstallationSecretTag, secretTag(account.secret));
  assert.equal(addonInstallationActive(account), true);

  account.secret = "rotated";
  assert.equal(addonInstallationActive(account), false);

  const legacy = { ...user({ addonInstallationDigest: "a".repeat(64) }) };
  assert.equal(addonInstallationActive(legacy), true);
});

test("an installation survives JSON and fails when its account or secret stops being live", () => {
  const account = user();
  const token = issueAddonInstallation(account);
  const roundTrip = JSON.parse(JSON.stringify([account])) as UserRecord[];
  assert.equal(resolveAddonInstallation(roundTrip, token), roundTrip[0]);

  assert.equal(resolveAddonInstallation([], token), undefined);
  assert.equal(resolveAddonInstallation([{ ...account, secret: "rotated" }], token), undefined);
  assert.equal(resolveAddonInstallation([{ ...account, disabled: true }], token), undefined);
  assert.equal(resolveAddonInstallation([{ ...account, mustChangePassword: true }], token), undefined);
});

test("malformed, oversized and mismatched-owner tokens are refused", () => {
  const account = user();
  const other = user({ id: "usr_11111111", username: "other" });
  const token = issueAddonInstallation(account);
  const otherToken = issueAddonInstallation(other);

  for (const bearer of [
    "",
    "not-a-token",
    `${account.id}`,
    `${account.id}.short`,
    `${otherToken}.extra`,
    `${account.id}.${"a".repeat(43)}.extra`,
    `${"x".repeat(257)}`,
    `${account.id}.${token.slice(account.id.length + 1, -1)}!`,
  ]) {
    assert.equal(resolveAddonInstallation([account], bearer), undefined, bearer);
  }

  const mismatched = { ...account, addonInstallationDigest: other.addonInstallationDigest };
  assert.equal(resolveAddonInstallation([mismatched], token), undefined);
});

test("a browser session token cannot impersonate an addon installation", () => {
  const account = user();
  issueAddonInstallation(account);
  const browser = createSession(account.secret, account.id, Date.now() + 60_000, "phone");
  assert.equal(resolveAddonInstallation([account], browser), undefined);
  assert.equal(readAddonInstallation(source([account]), browser), undefined);
});

test("installation reads use current addon and local-library eligibility", () => {
  const account = user();
  const token = issueAddonInstallation(account);
  const addons = [addon()];
  const libraries = [library()];
  const live = source([account], addons, libraries);

  assert.equal(readAddonInstallation(live, token), account);
  assert.equal(readAddonInstallation(live, token, { addonKey: "addon-a" }), account);
  assert.equal(readAddonInstallation(live, token, { libraryId: "lib_a1b2c3d4" }), account);
  assert.equal(readAddonInstallation(live, token, { libraryId: "lib_11111111" }), undefined);

  addons[0] = addon({ enabled: false });
  assert.equal(readAddonInstallation(live, token, { addonKey: "addon-a" }), undefined);
  libraries[0] = library({ enabled: false });
  assert.equal(readAddonInstallation(live, token, { libraryId: "lib_a1b2c3d4" }), undefined);
});

test("installation reads do not claim remote-library eligibility", () => {
  const account = user();
  const token = issueAddonInstallation(account);
  const remoteLibraryId = `rlib_${"a".repeat(32)}`;
  assert.equal(readAddonInstallation(source([account]), token, { libraryId: remoteLibraryId }), undefined);
});

test("an existing installation observes an administrator's current two-factor setup requirement", () => {
  const account = user({ role: "admin" });
  const token = issueAddonInstallation(account);
  const settings = { requireAdminTwoFactor: false };
  const live = { ...source([account]), settings: () => settings };
  assert.equal(readAddonInstallation(live, token), account);
  settings.requireAdminTwoFactor = true;
  assert.equal(readAddonInstallation(live, token), undefined);
});

test("the installation session changes with either the account secret or the saved digest", () => {
  const account = user();
  const token = issueAddonInstallation(account);
  const sourceWith = (candidate: UserRecord) => source([candidate]);
  const live = sourceWith(account);
  assert.equal(readAddonInstallationAccount(live, account), account);
  assert.equal(account.addonInstallationDigest, resolveAddonInstallation([account], token)?.addonInstallationDigest);
  const first = addonInstallationSid(account);
  assert.notEqual(addonInstallationSid({ ...account, secret: "rotated" }), first);
  assert.notEqual(addonInstallationSid({ ...account, addonInstallationDigest: "b".repeat(64) }), first);
  assert.equal(readAddonInstallationAccount(sourceWith({ ...account, disabled: true }), { ...account, disabled: true }), undefined);
  assert.equal(readAddonInstallationAccount(sourceWith({ ...account, mustChangePassword: true }), { ...account, mustChangePassword: true }), undefined);
});

test("the live link can be shown again, and only the live one", () => {
  const account = user();
  assert.equal(revealAddonInstallation(account), undefined, "no link, nothing to show");
  const first = issueAddonInstallation(account);
  assert.equal(revealAddonInstallation(account), first);
  assert.equal(revealAddonInstallation(account), first, "showing it does not rotate it");
  assert.equal(resolveAddonInstallation([account], first), account);
  assert.equal(account.addonInstallationSealed?.includes(first), false, "the link is not stored in the clear");
  assert.equal(account.addonInstallationSealed?.includes(first.split(".")[1]!), false);

  const firstSealed = account.addonInstallationSealed!;
  const second = issueAddonInstallation(account);
  assert.equal(revealAddonInstallation(account), second);
  account.addonInstallationSealed = firstSealed;
  assert.equal(revealAddonInstallation(account), undefined, "an earlier sealed copy never opens beside a newer link");

  issueAddonInstallation(account);
  const other = user({ id: "usr_b1b2c3d4", secret: account.secret });
  other.addonInstallationDigest = account.addonInstallationDigest;
  other.addonInstallationSecretTag = account.addonInstallationSecretTag;
  other.addonInstallationSealed = account.addonInstallationSealed;
  assert.equal(revealAddonInstallation(other), undefined, "a copy moved to another account does not open");

  revokeAddonInstallation(account);
  assert.equal(account.addonInstallationSealed, undefined);
  assert.equal(revealAddonInstallation(account), undefined);
});

test("a rotated account secret leaves the sealed link unreadable, as it leaves the link dead", () => {
  const account = user();
  issueAddonInstallation(account);
  account.secret = "ada-secret-rotated";
  assert.equal(revealAddonInstallation(account), undefined);
});

test("a link issued before sealing is sealed once the TV presents it", () => {
  const account = user();
  const token = issueAddonInstallation(account);
  delete account.addonInstallationSealed;
  assert.equal(revealAddonInstallation(account), undefined);
  const forged = `${account.id}.${"A".repeat(43)}`;
  assert.equal(rememberAddonInstallation(account, forged), false, "a wrong bearer seals nothing");
  assert.equal(account.addonInstallationSealed, undefined);
  assert.equal(rememberAddonInstallation(account, token), true);
  assert.equal(revealAddonInstallation(account), token);
  const sealed = account.addonInstallationSealed;
  assert.equal(rememberAddonInstallation(account, token), false, "sealed once, never again");
  assert.equal(account.addonInstallationSealed, sealed);
  account.secret = "ada-secret-rotated";
  delete account.addonInstallationSealed;
  assert.equal(rememberAddonInstallation(account, token), false, "a dead link is never sealed");
});

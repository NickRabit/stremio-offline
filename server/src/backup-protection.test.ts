import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSettingsBackup, createSettingsBackup } from "./backup.js";
import { decryptSettingsBackup, encryptSettingsBackup, isEncryptedBackup, requireBackupPassword } from "./backup-encryption.js";
import { redactSettingsBackup } from "./backup-redaction.js";
import { messageKeyOf } from "./errors.js";
import { defaultSettings } from "./store.js";
import type { AddonRecord } from "./types.js";

const addon = (manifestUrl: string): AddonRecord => ({
  key: "a", manifestUrl, role: "both", enabled: true, globalSearch: true, addedAt: "2026-01-01T00:00:00.000Z",
  manifest: { id: "a", name: "A", version: "1.0.0", resources: [] },
  homeCatalogs: ["catalog-secret"],
  downloadSettings: { movie: { subfolder: "folder-secret", layout: "flat" }, series: { subfolder: "", layout: "flat" } },
});
const SECRETS = ["rd-secret", "tmdb-secret", "mdb-secret", "trakt-secret", "path-secret", "query-secret", "user-secret", "pass-secret", "203.0.113.0", "media.home.example", "server-secret", "account-secret", "Ada's Plex", "/volume1/homes/ada",
  "host-secret", "192.168.7.9", "family-nas", "Ada films", "catalog-secret", "folder-secret", "Date night", "remote-secret", "uuid-secret", "Living room", "My rules"];
const backup = () => createSettingsBackup(
  { ...defaultSettings(), realDebridToken: "rd-secret", tmdbApiKey: "tmdb-secret", mdblistApiKey: "mdb-secret", traktClientId: "trakt-secret", homeNetworks: ["203.0.113.0/24"],
    homeLayout: { order: ["resume", "feed:catalog-secret"], hidden: [], feeds: ["catalog-secret"], spotlight: ["feed:catalog-secret"],
      filters: [{ id: "abcdefgh1234", name: "Date night", type: "movie", libraries: ["lib1"], genres: [], watched: "any", sort: "random" } as never] } },
  [
    addon("https://addon.example:8443/path-secret/manifest.json?key=query-secret"),
    addon("https://user-secret:pass-secret@login.example/manifest.json"),
    addon("https://plain.example/manifest.json"),
    addon("https://host-secret.addons.example/manifest.json"),
    addon("http://192.168.7.9:7000/manifest.json"),
    addon("http://family-nas.local/manifest.json"),
  ],
  [{ id: "lib1", name: "Ada films", type: "movie", root: "/volume1/homes/ada/Films" } as never],
  { version: 1, connections: [{ id: `mconn_${"1".repeat(32)}`, provider: "plex", name: "Ada's Plex", baseUrl: "https://media.home.example", allowLan: false, allowLoopback: false, serverId: "server-secret", accountId: "account-secret" }],
    libraries: [{ id: `rlib_${"2".repeat(32)}`, connectionId: `mconn_${"1".repeat(32)}`, remoteId: "remote-secret", remoteUuid: "uuid-secret", name: "Living room", type: "movie", order: 0,
      showOnHome: true, showInContinueWatching: true, enabled: true, downloadSettings: { movie: { subfolder: "folder-secret", layout: "flat" }, series: { subfolder: "", layout: "flat" } } }] },
  { profiles: [{ id: "custom", revision: 1, template: "rules", name: "My rules", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" } as never], deletedIds: [] },
);

test("a redacted export keeps the setup and none of the secrets", () => {
  const full = JSON.stringify(backup());
  for (const secret of SECRETS) assert.ok(full.includes(secret), `the fixture carries ${secret}`);
  const redacted = redactSettingsBackup(backup());
  const text = JSON.stringify(redacted);
  for (const secret of SECRETS) assert.equal(text.includes(secret), false, secret);
  assert.deepEqual((redacted.addons as Array<{ manifestUrl: string }>).map((item) => item.manifestUrl), [
    "https://addon.example/[hidden]/manifest.json",
    "https://login.example/[hidden]/manifest.json",
    "https://plain.example/[hidden]/manifest.json",
    "https://[hidden].addons.example/[hidden]/manifest.json",
    "http://[hidden]/manifest.json",
    "http://[hidden]/manifest.json",
  ]);
  const settings = redacted.settings as { homeLayout: { order: string[] } };
  assert.deepEqual(settings.homeLayout.order, ["resume", "[hidden]"]);
});

test("a redacted export shows which keys are missing", () => {
  const redacted = redactSettingsBackup(createSettingsBackup({ ...defaultSettings(), tmdbApiKey: "x" }, []));
  const settings = redacted.settings as Record<string, unknown>;
  assert.equal(settings.tmdbApiKey, "[hidden]");
  assert.equal(settings.realDebridToken, "");
});

test("a redacted export is refused on import by name", () => {
  assert.throws(() => parseSettingsBackup(redactSettingsBackup(backup())), (error) => messageKeyOf(error) === "err.backupRedacted");
});

test("an encrypted export gives nothing away and opens with its password only", async () => {
  const original = backup();
  const file = JSON.parse(JSON.stringify(await encryptSettingsBackup(original, "correct horse"))) as Record<string, unknown>;
  assert.equal(isEncryptedBackup(file), true);
  for (const secret of SECRETS) assert.equal(JSON.stringify(file).includes(secret), false);
  assert.deepEqual(await decryptSettingsBackup(file, "correct horse"), JSON.parse(JSON.stringify(original)));
  await assert.rejects(decryptSettingsBackup(file, "wrong horse!"), (error) => messageKeyOf(error) === "err.backupPasswordWrong");
  await assert.rejects(decryptSettingsBackup(file, undefined), (error) => messageKeyOf(error) === "err.backupPasswordNeeded");
});

test("a changed, cut or newer encrypted file is refused", async () => {
  const file = await encryptSettingsBackup(backup(), "correct horse") as unknown as Record<string, unknown>;
  const data = Buffer.from(String(file.data), "base64");
  data[0]! ^= 1;
  await assert.rejects(decryptSettingsBackup({ ...file, data: data.toString("base64") }, "correct horse"), (error) => messageKeyOf(error) === "err.backupPasswordWrong");
  await assert.rejects(decryptSettingsBackup({ ...file, tag: Buffer.from(String(file.tag), "base64").subarray(0, 4).toString("base64") }, "correct horse"), (error) => messageKeyOf(error) === "err.backupFormat");
  await assert.rejects(decryptSettingsBackup({ ...file, version: 2 }, "correct horse"), (error) => messageKeyOf(error) === "err.backupNewer");
  await assert.rejects(decryptSettingsBackup({ ...file, salt: undefined }, "correct horse"), (error) => messageKeyOf(error) === "err.backupFormat");
});

test("two exports with one password do not share a key or a nonce", async () => {
  const [one, two] = await Promise.all([encryptSettingsBackup({}, "correct horse"), encryptSettingsBackup({}, "correct horse")]);
  assert.notEqual(one.salt, two.salt);
  assert.notEqual(one.iv, two.iv);
});

test("a short password is refused", () => {
  assert.throws(() => requireBackupPassword("1234567"), (error) => messageKeyOf(error) === "err.backupPasswordShort");
  assert.throws(() => requireBackupPassword(undefined));
  assert.equal(requireBackupPassword("12345678"), "12345678");
});

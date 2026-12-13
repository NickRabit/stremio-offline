import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { TrackerSecrets, type TrackerSecretBinding } from "./tracker-secrets.js";

const tokens = { accessToken: "access", refreshToken: "refresh", expiresAt: "2026-01-01T00:00:00.000Z" };
const binding = (over: Partial<TrackerSecretBinding> = {}): TrackerSecretBinding => ({
  userId: "usr_00000001",
  provider: "trakt",
  serviceUserId: "trakt-user",
  ...over,
});

test("tracker tokens round-trip and are bound to the account", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "tracker-secrets-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const keyFile = path.join(root, "media-server.key");
  await writeFile(keyFile, randomBytes(32), { mode: 0o600 });
  const vault = new TrackerSecrets(path.join(root, "tracker-secrets"), keyFile);
  const value = JSON.stringify(tokens);

  const ref = await vault.put(binding(), value);
  assert.equal(await vault.get(binding(), ref), value);
  await assert.rejects(vault.get(binding({ userId: "usr_00000002" }), ref), { code: "secret-unavailable" });
  await vault.remove(ref);
  await assert.rejects(vault.get(binding(), ref), { code: "secret-unavailable" });
});

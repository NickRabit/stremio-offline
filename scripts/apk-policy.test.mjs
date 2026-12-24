import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertCertificate, normalisePin, planApk } from "./apk-policy.mjs";

const PIN = "cc".repeat(32);
const OTHER = "ab".repeat(32);
const plan = (changes) => planApk({ tag: "v1.2.3", withoutApk: "", hasKey: true, pin: PIN, ...changes });

test("a release with the key and the pin has an APK", () => assert.equal(plan(), true));

test("an APK without a usable pin fails the release", () => {
  for (const pin of [undefined, "", "abc", `${PIN}0`]) assert.throws(() => plan({ pin }), /ANDROID_CERT_SHA256/);
});

test("a missing key fails unless the release named its tag as one without an APK", () => {
  assert.throws(() => plan({ hasKey: false }), /RELEASE_WITHOUT_APK to v1\.2\.3/);
  assert.throws(() => plan({ hasKey: false, withoutApk: "v1.2.2" }), /RELEASE_WITHOUT_APK/);
  assert.equal(plan({ hasKey: false, withoutApk: "v1.2.3", pin: "" }), false);
  assert.throws(() => plan({ tag: undefined, withoutApk: undefined }), /no release tag/);
});

test("a choice left over from an earlier release changes nothing", () => assert.equal(plan({ withoutApk: "v1.2.2" }), true));

test("the pin may be written the way keytool prints it", () => {
  assert.equal(normalisePin(Array(32).fill("CC").join(":")), PIN);
});

test("every signer has to use the pinned certificate", () => {
  const signer = (name, digest) => `${name}: certificate DN: CN=TV\n${name}: certificate SHA-256 digest: ${digest}\n${name}: certificate SHA-1 digest: 00\n`;
  assertCertificate(signer("V2 Signer", PIN), PIN);
  assertCertificate(`Signer #1 certificate SHA-256 digest: ${PIN}`, PIN.toUpperCase());
  assert.throws(() => assertCertificate(signer("V2 Signer", OTHER), PIN), /refusing to publish/);
  assert.throws(() => assertCertificate(signer("V2 Signer", PIN) + signer("V3 Signer", OTHER), PIN), /refusing to publish/);
  assert.throws(() => assertCertificate("", PIN), /no signing certificate/);
});

test("plan prints an output only when the release may go on", () => {
  const script = fileURLToPath(new URL("./apk-policy.mjs", import.meta.url));
  const run = (env) => spawnSync(process.execPath, [script, "plan"], { encoding: "utf8", env: { ...process.env, GITHUB_REF_NAME: "v1.2.3", ...env } });
  assert.equal(run({ HAS_KEY: "true", ANDROID_CERT_SHA256: PIN }).stdout, "apk=true\n");
  assert.equal(run({ HAS_KEY: "false", RELEASE_WITHOUT_APK: "v1.2.3" }).stdout, "apk=false\n");
  const refused = run({ HAS_KEY: "false", ANDROID_CERT_SHA256: PIN });
  assert.deepEqual([refused.status, refused.stdout], [1, ""]);
});

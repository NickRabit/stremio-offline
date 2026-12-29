import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appendNotes, assertMacPackages, assertPackages, checksums, expectedMacPackages, expectedPackages, formatChecksums, main, verificationNotes } from "./release-verification.mjs";

const EMPTY = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
const digest = (letter) => `sha256:${letter.repeat(64)}`;
const digests = { index: digest("a"), amd64: digest("b"), arm64: digest("c") };

function staged(files) {
  const root = mkdtempSync(join(tmpdir(), "release-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  return root;
}

test("each file is listed once, in the format sha256sum reads", async () => {
  const root = staged({ "release-b/z.zip": "", "release-a/ffmpeg.tar.xz": "", "release-b/ffmpeg.tar.xz": "" });
  assert.equal(formatChecksums(await checksums(root)), `${EMPTY}  ffmpeg.tar.xz\n${EMPTY}  z.zip\n`);
});

test("one name for two different files, a name with a space and an empty release are refused", async () => {
  await assert.rejects(checksums(staged({ "a/x": "1", "b/x": "2" })), /both named x/);
  await assert.rejects(checksums(staged({ "a/x y": "1" })), /may not hold a space/);
  await assert.rejects(checksums(staged({})), /no files/);
  await assert.rejects(checksums(staged({ "a/x": "1", "b/SHA256SUMS": "2" })), /not a release file/);
});

test("a release has every package, and an APK exactly when it was planned", () => {
  const names = expectedPackages("1.2.3", true);
  assertPackages([...names, "ffmpeg-9.0.2.tar.xz", "nv-codec-headers-12.1.14.0.tar.gz", "openssl-3.5.9.tar.gz"], "1.2.3", true);
  assert.throws(() => assertPackages(names.slice(1), "1.2.3", true), /missing Stremio-Offline-1\.2\.3-x64-unsigned-setup\.exe/);
  assert.throws(() => assertPackages(names.slice(0, -1), "1.2.3", true), /missing stremio-offline-tv-1\.2\.3\.apk/);
  assertPackages(names.slice(0, -1), "1.2.3", false);
  assert.throws(() => assertPackages(names, "1.2.3", false), /planned without an APK/);
});

test("the macOS app is checked on its own and never holds back or hides in the release", () => {
  const mac = expectedMacPackages("1.2.3");
  const sources = ["ffmpeg-9.0.2.tar.xz", "openssl-3.5.9.tar.gz"];
  assertMacPackages([...mac, ...sources], "1.2.3");
  assert.throws(() => assertMacPackages([mac[0], ...sources], "1.2.3"), /missing Stremio-Offline-1\.2\.3-arm64-unsigned\.zip/);
  assert.throws(() => assertMacPackages(mac, "1.2.4"), /missing/);
  assert.throws(() => assertMacPackages([...mac, "other.dmg"], "1.2.3"), /nobody planned/);
  assert.throws(() => assertPackages([...expectedPackages("1.2.3", true), mac[0]], "1.2.3", true), /nobody planned/);
});

test("a file nobody planned is refused, however close its name is to a package", () => {
  const names = expectedPackages("1.2.3", true);
  for (const extra of ["Stremio-Offline-1.2.3-x64-setup.exe", "stremio-offline-tv-1.2.3.apk.zip", "stremio-offline-tv-1.2.3.APK", "ffmpeg-9.0.2.tar.xz.exe", "ffmpeg.tar.xz"]) {
    assert.throws(() => assertPackages([...names, extra], "1.2.3", true), /nobody planned/, extra);
  }
});

test("the notes show all three digests and record a release without an APK", () => {
  const notes = verificationNotes({ tag: "v1.2.3", apk: true, ...digests });
  for (const value of Object.values(digests)) assert.ok(notes.includes(`\`${value}\``));
  assert.match(notes, /--source-ref refs\/tags\/v1\.2\.3/);
  assert.doesNotMatch(notes, /no Android TV APK/);
  assert.match(verificationNotes({ tag: "v1.2.3", apk: false, ...digests }), /no Android TV APK/);
  assert.throws(() => verificationNotes({ tag: "v1.2.3", apk: true, ...digests, arm64: "" }), /arm64 image digest is missing/);
});

test("a rerun does not add the section twice", () => {
  const section = verificationNotes({ tag: "v1.2.3", apk: true, ...digests });
  const once = appendNotes("Changes\n", section);
  assert.ok(once.startsWith("Changes\n\n## Verify this release\n"));
  assert.equal(appendNotes(once, section), once);
  assert.equal(appendNotes(once.replaceAll("\n", "\r\n"), section), once.replaceAll("\n", "\r\n"));
});

test("the commands fail rather than write something partial", async (t) => {
  t.mock.method(console, "error", () => {});
  t.mock.method(console, "log", () => {});
  const root = staged({ "in/a.zip": "", "notes.md": "Changes" });
  const out = join(root, "SHA256SUMS");
  assert.equal(await main(["checksums", join(root, "in"), out], { VERSION: "1.2.3", APK: "" }), 1);
  assert.equal(await main(["checksums", join(root, "in"), out], { VERSION: "1.2.3", APK: "true" }), 1);
  assert.throws(() => readFileSync(out));
  assert.equal(await main(["checksums", join(root, "in"), out], {}), 0);
  assert.equal(readFileSync(out, "utf8"), `${EMPTY}  a.zip\n`);
  assert.equal(await main(["notes", join(root, "notes.md")], { GITHUB_REF_NAME: "v1.2.3", APK: "true" }), 1);
  assert.equal(readFileSync(join(root, "notes.md"), "utf8"), "Changes");
  const macOut = join(root, "SHA256SUMS-macos");
  assert.equal(await main(["checksums-macos", join(root, "in"), macOut], {}), 1);
  assert.equal(await main(["checksums-macos", join(root, "in"), macOut], { VERSION: "1.2.3" }), 1);
  assert.throws(() => readFileSync(macOut));
  const mac = staged(Object.fromEntries(expectedMacPackages("1.2.3").map((name) => [name, ""])));
  assert.equal(await main(["checksums-macos", mac, macOut], { VERSION: "1.2.3" }), 0);
  assert.equal(readFileSync(macOut, "utf8").trim().split("\n").length, 2);
  assert.equal(await main([], {}), 1);
});

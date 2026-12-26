import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertAttestations, digestOf, evaluateReport, indexPlatforms, verifyIndex } from "./image-scan-gate.mjs";

const SCRIPT = fileURLToPath(new URL("./image-scan-gate.mjs", import.meta.url));
const IMAGE = "ghcr.io/nickrabit/stremio-offline";
const digest = (letter) => `sha256:${letter.repeat(64)}`;
const image = (architecture, value) => ({ digest: value, platform: { os: "linux", architecture } });
const attestation = (value, of) => ({
  digest: value,
  platform: { os: "unknown", architecture: "unknown" },
  annotations: { "vnd.docker.reference.type": "attestation-manifest", "vnd.docker.reference.digest": of },
});
const index = () => ({
  manifests: [
    image("amd64", digest("a")), attestation(digest("1"), digest("a")),
    image("arm64", digest("b")), attestation(digest("2"), digest("b")),
  ],
});
const evidence = () => [
  { platform: "linux/amd64", digest: digest("a"), blocking: 0 },
  { platform: "linux/arm64", digest: digest("b"), blocking: 0 },
];
const report = (vulnerabilities = []) => ({
  ArtifactName: `${IMAGE}@${digest("a")}`,
  Metadata: { ImageConfig: { architecture: "amd64" } },
  Results: [
    { Class: "os-pkgs", Packages: [{ Name: "libc6" }], Vulnerabilities: vulnerabilities },
    { Class: "lang-pkgs", Packages: [{ Name: "undici" }] },
  ],
});
const scanner = { Version: "0.77.0", VulnerabilityDB: { UpdatedAt: "2026-12-24T07:22:07Z" } };
const evaluate = (changes = {}) =>
  evaluateReport({ report: report(), scanner, image: IMAGE, digest: digest("a"), platform: "linux/amd64", ...changes });
const finding = { VulnerabilityID: "CVE-2026-1", PkgName: "libc6", Severity: "HIGH", InstalledVersion: "1", FixedVersion: "2" };

const directory = () => mkdtempSync(join(tmpdir(), "scan-gate-"));
const json = (file, value) => { writeFileSync(file, JSON.stringify(value)); return file; };
const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });

test("an index whose images were both scanned clean passes", () => {
  assert.deepEqual(verifyIndex(index(), evidence()), { "linux/amd64": digest("a"), "linux/arm64": digest("b") });
});

test("an image without a scan of its exact digest blocks the index", () => {
  assert.throws(() => verifyIndex(index(), evidence().slice(0, 1)), /linux\/arm64 .* was not scanned/);
  assert.throws(() => verifyIndex(index(), []), /was not scanned/);
  const other = evidence();
  other[1].digest = digest("c");
  assert.throws(() => verifyIndex(index(), other), /was not scanned/);
});

test("an unscanned image cannot pass as an attestation", () => {
  const runnable = { ...attestation(digest("e"), digest("a")), platform: { os: "linux", architecture: "amd64" } };
  assert.throws(() => verifyIndex({ manifests: [runnable, ...index().manifests] }, evidence()), /the linux\/amd64 image carries no attestation/);
  assert.throws(() => verifyIndex({ manifests: [...index().manifests, runnable] }, evidence()), /more than one image for linux\/amd64/);
  const stray = attestation(digest("e"), digest("f"));
  assert.throws(() => verifyIndex({ manifests: [...index().manifests, stray] }, evidence()), /attestation .* describes no image/);
  const second = attestation(digest("e"), digest("a"));
  assert.throws(() => verifyIndex({ manifests: [...index().manifests, second] }, evidence()), /more than one attestation/);
});

test("a scan that found something, or does not say, blocks the index", () => {
  for (const blocking of [1, undefined, null]) {
    const scans = evidence();
    scans[0].blocking = blocking;
    assert.throws(() => verifyIndex(index(), scans), /did not pass/);
  }
});

test("an index has to hold exactly the two published platforms", () => {
  const missing = index();
  missing.manifests.splice(2);
  assert.throws(() => verifyIndex(missing, evidence()), /no image for linux\/arm64/);
  const extra = index();
  extra.manifests.push(image("riscv64", digest("d")), attestation(digest("4"), digest("d")));
  assert.throws(() => verifyIndex(extra, evidence()), /no scan covers: linux\/riscv64/);
  const twice = index();
  twice.manifests.push(image("amd64", digest("d")), attestation(digest("4"), digest("d")));
  assert.throws(() => verifyIndex(twice, evidence()), /more than one image for linux\/amd64/);
  assert.throws(() => indexPlatforms({ manifests: [image("amd64", digest("a"))] }), /no attestation manifest/);
  assert.throws(() => indexPlatforms({ config: {} }), /not an image index/);
});

test("the SBOM and the provenance both have to be there", () => {
  const layer = (type) => ({ annotations: { "in-toto.io/predicate-type": type } });
  const sbom = layer("https://spdx.dev/Document");
  assertAttestations({ layers: [sbom, layer("https://slsa.dev/provenance/v1")] });
  assertAttestations({ layers: [sbom, layer("https://slsa.dev/provenance/v0.2")] });
  assert.throws(() => assertAttestations({ layers: [sbom] }), /without: provenance/);
  assert.throws(() => assertAttestations({}), /without: SBOM, provenance/);
});

test("a complete clean report becomes evidence", () => {
  assert.deepEqual(evaluate().evidence, {
    platform: "linux/amd64", digest: digest("a"), scanner: "0.77.0", database: "2026-12-24T07:22:07Z", blocking: 0,
  });
});

test("only fixable HIGH and CRITICAL findings block", () => {
  const count = (item) => evaluate({ report: report([{ ...finding, ...item }]) }).blocking.length;
  assert.equal(count({}), 1);
  assert.equal(count({ Severity: "CRITICAL" }), 1);
  assert.equal(count({ Severity: "MEDIUM" }), 0);
  assert.equal(count({ FixedVersion: undefined, Status: "affected" }), 0);
});

test("a report of another image, or an incomplete one, is not a clean scan", () => {
  assert.throws(() => evaluate({ digest: digest("b") }), /the report describes/);
  assert.throws(() => evaluate({ platform: "linux/arm64" }), /describes linux\/amd64, not linux\/arm64/);
  assert.throws(() => evaluate({ report: {} }), /describes nothing/);
  for (const kind of [0, 1]) {
    const partial = report();
    partial.Results.splice(kind, 1);
    assert.throws(() => evaluate({ report: partial }), /incomplete/);
  }
  const empty = report();
  empty.Results[0].Packages = [];
  assert.throws(() => evaluate({ report: empty }), /incomplete/);
  assert.throws(() => evaluate({ scanner: { Version: "0.77.0" } }), /database is not identified/);
});

test("record writes evidence only for a scan that passes", () => {
  const dir = directory();
  const scannerFile = json(join(dir, "scanner.json"), scanner);
  const out = join(dir, "evidence.json");
  const record = (reportFile) => run("record", reportFile, scannerFile, IMAGE, digest("a"), "linux/amd64", out);

  assert.equal(record(join(dir, "missing.json")).status, 1);
  writeFileSync(join(dir, "broken.json"), "{");
  assert.equal(record(join(dir, "broken.json")).status, 1);
  const blocked = record(json(join(dir, "found.json"), report([finding])));
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /HIGH CVE-2026-1 libc6 1, fixed in 2/);
  assert.equal(existsSync(out), false);

  assert.equal(record(json(join(dir, "clean.json"), report())).status, 0);
  assert.equal(JSON.parse(readFileSync(out, "utf8")).digest, digest("a"));
});

test("verify-index prints the digests, and nothing when a scan is missing", () => {
  const dir = directory();
  const scans = join(dir, "scans");
  mkdirSync(scans);
  const file = json(join(dir, "index.json"), index());
  const [amd64, arm64] = evidence();
  json(join(scans, "linux-amd64.json"), amd64);
  const missing = run("verify-index", file, scans);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.equal(run("verify-index", file, join(dir, "nothing")).status, 1);
  json(join(scans, "linux-arm64.json"), arm64);
  const passed = run("verify-index", file, scans);
  assert.equal(passed.status, 0);
  assert.equal(passed.stdout, `index=${digestOf(readFileSync(file))}\namd64=${digest("a")}\narm64=${digest("b")}\n`);
});

test("same-digest compares the exact bytes", () => {
  const file = join(directory(), "index.json");
  writeFileSync(file, "{}");
  const expected = digestOf("{}");
  assert.equal(run("same-digest", file, expected).status, 0);
  writeFileSync(file, "{}\n");
  assert.equal(run("same-digest", file, expected).status, 1);
  assert.equal(run("same-digest", file, "").status, 1);
});

test("an unknown command fails", () => {
  assert.equal(run("toString").status, 1);
  assert.equal(run().status, 1);
});

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { evaluateDependencies, lockedModules, main } from "./dependency-scan-gate.mjs";

const lockfile = [
  "# This is a Gradle generated file for dependency locking.",
  "com.example:player:1.0=releaseRuntimeClasspath",
  "com.example:shared:2.0=coreLibraryDesugaring,releaseRuntimeClasspath",
  "empty=",
  "",
].join("\n");
const report = (Vulnerabilities = [], names = ["com.example:player:1.0", "com.example:shared:2.0"]) => ({
  Results: [{
    Class: "lang-pkgs",
    Packages: names.map((name) => ({ Name: name.slice(0, name.lastIndexOf(":")), Version: name.slice(name.lastIndexOf(":") + 1) })),
    Vulnerabilities,
  }],
});
const finding = { VulnerabilityID: "CVE-2026-1", PkgName: "com.example:player", Severity: "HIGH", InstalledVersion: "1.0", FixedVersion: "1.1" };

test("reads the modules and nothing else", () => {
  assert.deepEqual(lockedModules(lockfile), ["com.example:player:1.0", "com.example:shared:2.0"]);
});

test("a complete clean scan passes", () => {
  assert.deepEqual(evaluateDependencies(lockfile, report()), { modules: 2, blocking: [] });
});

test("blocks on what the image scan blocks on", () => {
  assert.deepEqual(evaluateDependencies(lockfile, report([finding])).blocking, [finding]);
  assert.equal(evaluateDependencies(lockfile, report([{ ...finding, Severity: "CRITICAL" }])).blocking.length, 1);
  assert.equal(evaluateDependencies(lockfile, report([{ ...finding, Severity: "MEDIUM" }])).blocking.length, 0);
  assert.equal(evaluateDependencies(lockfile, report([{ ...finding, FixedVersion: undefined }])).blocking.length, 0);
});

test("a scan that left something out is not a clean one", () => {
  assert.throws(() => evaluateDependencies(lockfile, report([], ["com.example:player:1.0"])), /left out 1 of 2 modules, com\.example:shared:2\.0/);
  assert.throws(() => evaluateDependencies(lockfile, report([], ["com.example:player:1.0", "com.example:shared:1.9"])), /incomplete/);
  assert.throws(() => evaluateDependencies(lockfile, {}), /incomplete/);
  assert.throws(() => evaluateDependencies("empty=\n", report()), /no modules/);
});

test("the command fails on a finding and on a missing report", () => {
  const root = mkdtempSync(join(tmpdir(), "dependency-gate-"));
  const lock = join(root, "gradle.lockfile");
  const file = join(root, "report.json");
  writeFileSync(lock, lockfile);
  writeFileSync(file, JSON.stringify(report()));
  assert.equal(main([lock, file], {}), 0);
  writeFileSync(file, JSON.stringify(report([finding])));
  assert.equal(main([lock, file], {}), 1);
  assert.equal(main([lock, join(root, "absent.json")], {}), 1);
  assert.equal(main([lock], {}), 1);
});

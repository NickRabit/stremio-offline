import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parse } from "yaml";
import { macPackageNeeded } from "./mac-package-needed.mjs";

const lock = (own, electron) => JSON.stringify({
  version: own,
  packages: { "": { version: own }, desktop: { version: own }, "node_modules/electron": { version: electron } },
});
const manifest = (version, main = "a.js") => JSON.stringify({ version, main });
const needed = (changes) => macPackageNeeded(Object.keys(changes), (path) => changes[path]);

test("a web change with a version bump does not wait for a Mac", () => {
  assert.equal(needed({
    "web/src/App.tsx": ["a", "b"],
    "package.json": [manifest("1.0.0"), manifest("1.0.1")],
    "desktop/package.json": [manifest("1.0.0"), manifest("1.0.1")],
    "package-lock.json": [lock("1.0.0", "40.0.0"), lock("1.0.1", "40.0.0")],
    "desktop/README.md": ["a", "b"],
  }), false);
});

test("the desktop app and its dependencies do", () => {
  assert.equal(needed({ "desktop/src/main.ts": ["a", "b"] }), true);
  assert.equal(needed({ "desktop/package.json": [manifest("1.0.0"), manifest("1.0.1", "b.js")] }), true);
  assert.equal(needed({ "package-lock.json": [lock("1.0.0", "40.0.0"), lock("1.0.1", "41.0.0")] }), true);
  assert.equal(needed({ "package-lock.json": [lock("1.0.0", "40.0.0"), null] }), true);
  assert.equal(needed({ ".github/workflows/desktop-package-mac.yml": ["a", "b"] }), true);
});

test("what a pull request skips is packaged on main, and a release always packages", () => {
  const workflow = (name) => parse(readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8"));
  const mac = workflow("desktop-package-mac.yml");
  for (const path of ["desktop/**", "server/**", "web/**", "packages/**", "package-lock.json"]) {
    assert.ok(mac.on.push.paths.includes(path), path);
  }
  assert.equal(mac.jobs.package["runs-on"], "macos-15");
  const release = Object.values(workflow("release.yml").jobs).find((job) => job["runs-on"] === "macos-15");
  assert.ok(release.steps.some((step) => step.run?.includes("package:mac:arm64")));
});

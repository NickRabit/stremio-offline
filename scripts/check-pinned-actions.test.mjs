import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { actionFiles, mutableReferences } from "./check-pinned-actions.mjs";

const SHA = "3d3c42e5aac5ba805825da76410c181273ba90b1";

test("a tag or branch reference is mutable", () => {
  assert.deepEqual(mutableReferences("steps:\n  - uses: actions/checkout@v7\n  - uses: org/action/sub@main"),
    ["actions/checkout@v7", "org/action/sub@main"]);
});

test("a full commit SHA in either case, a local action and a digest-pinned image are accepted", () => {
  const source = [
    "jobs:",
    "  a:",
    `    uses: ./.github/workflows/ci.yml`,
    "    steps:",
    `      - uses: actions/checkout@${SHA} # v7.0.1`,
    `      - uses: actions/checkout@${SHA.toUpperCase()}`,
    `      - uses: docker://alpine@sha256:${"a".repeat(64)}`,
    "      # uses: an/example@v1 in a comment is not a step",
  ].join("\n");
  assert.deepEqual(mutableReferences(source), []);
});

test("a short SHA and an image tag are not pins", () => {
  assert.deepEqual(mutableReferences("- uses: actions/checkout@3d3c42e\n- uses: docker://alpine:3"),
    ["actions/checkout@3d3c42e", "docker://alpine:3"]);
});

test("a local action outside .github and an image tag in an action manifest are reported", () => {
  assert.deepEqual(mutableReferences("steps:\n  - uses: ./tools/setup\n  - uses: ./.github/../tools/setup\n  - uses: ./.github/actions/setup"),
    ["./tools/setup", "./.github/../tools/setup"]);
  assert.deepEqual(mutableReferences("runs:\n  using: docker\n  image: docker://alpine:3"), ["docker://alpine:3"]);
  assert.deepEqual(mutableReferences(`runs:\n  using: docker\n  image: docker://alpine@sha256:${"a".repeat(64)}`), []);
  assert.deepEqual(mutableReferences("runs:\n  using: docker\n  image: Dockerfile"), []);
});

test("every YAML spelling of a step is read: flow mappings, quoted keys, a value on the next line", () => {
  const source = [
    "steps: [{ uses: actions/checkout@v7 }]",
    "more:",
    '  - "uses": actions/setup-node@v7',
    "  - uses:",
    "      actions/cache@v6",
  ].join("\n");
  assert.deepEqual(mutableReferences(source), ["actions/checkout@v7", "actions/setup-node@v7", "actions/cache@v6"]);
});

test("workflows and local composite action manifests are both scanned", () => {
  const root = mkdtempSync(join(tmpdir(), "pinned-"));
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  mkdirSync(join(root, ".github", "actions", "setup", "nested"), { recursive: true });
  writeFileSync(join(root, ".github", "workflows", "ci.yml"), "on: push");
  writeFileSync(join(root, ".github", "actions", "setup", "action.yml"), "runs: {}");
  writeFileSync(join(root, ".github", "actions", "setup", "nested", "action.yaml"), "runs: {}");
  writeFileSync(join(root, ".github", "dependabot.yml"), "version: 2");
  assert.deepEqual(actionFiles(root).map((file) => relative(root, file)).sort(), [
    join(".github", "actions", "setup", "action.yml"),
    join(".github", "actions", "setup", "nested", "action.yaml"),
    join(".github", "workflows", "ci.yml"),
  ]);
});

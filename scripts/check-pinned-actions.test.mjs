import assert from "node:assert/strict";
import test from "node:test";
import { mutableReferences } from "./check-pinned-actions.mjs";

test("a tag or branch reference is mutable", () => {
  assert.deepEqual(mutableReferences("steps:\n  - uses: actions/checkout@v7\n  - uses: org/action/sub@main"), [
    { line: 2, reference: "actions/checkout@v7" },
    { line: 3, reference: "org/action/sub@main" },
  ]);
});

test("a full commit SHA, a local workflow and a docker image are accepted", () => {
  const source = [
    "    - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
    "    uses: ./.github/workflows/ci.yml",
    "    - uses: docker://alpine:3",
    "      # uses: an/example@v1 in a comment is not a step",
  ].join("\n");
  assert.deepEqual(mutableReferences(source), []);
});

test("a short SHA is not a pin", () => {
  assert.deepEqual(mutableReferences("- uses: actions/checkout@3d3c42e"), [{ line: 1, reference: "actions/checkout@3d3c42e" }]);
});

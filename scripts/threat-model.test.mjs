// docs/threat-model.md may claim a protection only with a pointer to the code or test behind it.
// This keeps the pointers true: every linked file exists and every quoted test is still in it.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const DOCS = fileURLToPath(new URL("../docs/", import.meta.url));

/** The problems of one document: links to missing files, quoted tests their file does not hold. */
export function brokenPointers(markdown, read) {
  const problems = [];
  const links = [...markdown.matchAll(/\]\(([^)#\s]+)(?:#[^)\s]*)?\)(?:\s+"([^"]+)")?/g)];
  for (const [, target, title] of links) {
    if (/^https?:/.test(target)) continue;
    const source = read(target);
    if (source === undefined) problems.push(`${target} does not exist`);
    else if (title && !source.includes(title.replace(/\s+/g, " "))) problems.push(`${target} has no test "${title}"`);
  }
  return problems;
}

test("a missing file, a renamed test and nothing else are reported", () => {
  const files = { "../a.test.ts": 'test("a door is locked", () => {})' };
  const read = (target) => files[target];
  assert.deepEqual(brokenPointers('[a](../a.test.ts) "a door is locked", [b](https://example.net/x)', read), []);
  assert.deepEqual(brokenPointers('[a](../a.test.ts)\n  "a door\n  is locked"', read), []);
  assert.deepEqual(brokenPointers('[a](../a.test.ts) "a window is locked"', read), ['../a.test.ts has no test "a window is locked"']);
  assert.deepEqual(brokenPointers("[a](../gone.ts#part)", read), ["../gone.ts does not exist"]);
});

test("every pointer of the threat model leads somewhere", () => {
  const markdown = readFileSync(join(DOCS, "threat-model.md"), "utf8");
  const quoted = [...markdown.matchAll(/\]\([^)]+\)\s+"/g)].length;
  assert.ok(quoted > 30, "the document quotes the tests behind its claims");
  assert.deepEqual(brokenPointers(markdown, (target) => {
    const file = join(DOCS, target);
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  }), []);
});

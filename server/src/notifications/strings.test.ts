import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { UI_LANGUAGES } from "../language.js";
import { NOTIFY_STRINGS } from "./strings.generated.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../../..");

test("generated notification strings are current", () => {
  execFileSync(process.execPath, [path.join(ROOT, "scripts", "notify-strings.mjs"), "--check"], {
    cwd: ROOT,
    encoding: "utf8",
  });
});

test("every interface language has every English notification key", () => {
  const source = readFileSync(path.join(ROOT, "web", "src", "i18n", "en.ts"), "utf8");
  const keys = [...source.matchAll(/^  "(notify\.[^"]+)":/gm)].map((match) => match[1]!);
  assert.ok(keys.length > 0);
  for (const language of UI_LANGUAGES) {
    const catalogue = NOTIFY_STRINGS[language];
    assert.ok(catalogue, `${language} is missing from the generated catalogue`);
    for (const key of keys) assert.ok(catalogue[key] !== undefined, `${language}: missing ${key}`);
  }
});

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  buildTextCatalogue,
  iconDrawing,
  importedIcons,
  parseShades,
  renderPlaceholders,
  renderLook,
  syncOutputs,
} from "./sync_web.mjs";

test("flattens names and plural forms like Apple TV", () => {
  const english = {
    "auth.signedInAs": "Signed in as {username}",
    "stats.items": { one: "1 item", other: "{count} items" },
    "desktop.retry": "Try again",
  };
  const czech = {
    "auth.signedInAs": "Přihlášen jako {username}",
    "stats.items": { one: "1 položka", few: "{count} položky", other: "{count} položek" },
    "desktop.retry": "Zkusit znovu",
  };
  assert.deepEqual(buildTextCatalogue(english, czech, "cs"), {
    auth_signed_in_as: "Přihlášen jako %1$s",
    "stats_items#one": "1 položka",
    "stats_items#few": "%1$s položky",
    "stats_items#many": "%1$s položek",
    "stats_items#other": "%1$s položek",
  });
  assert.deepEqual(buildTextCatalogue(english, {
    "auth.signedInAs": "Prihlásený ako {username}",
    "stats.items": { one: "1 položka", few: "{count} položky", other: "{count} položiek" },
    "desktop.retry": "Skúsiť znova",
  }, "sk")["stats_items#many"], "%1$s položiek");
});

test("keeps English placeholder positions when a translation reorders them", () => {
  const english = { "pair.instructions": "Open {folder} for {user}" };
  const czech = { "pair.instructions": "{user} otevře {folder}" };
  assert.equal(buildTextCatalogue(english, czech, "cs").pair_instructions, "%2$s otevře %1$s");
});

test("writes the ordered names of error placeholders as generated Swift", () => {
  const swift = renderPlaceholders({
    "err.hostUnavailable": "{host} did not answer in {seconds} seconds",
    "err.plain": "No placeholder",
    "settings.other": "{ignored}",
  });
  assert.match(swift, /"err_host_unavailable": \["host", "seconds"\]/);
  assert.doesNotMatch(swift, /err_plain|settings_other/);
});

test("doubles a literal percent but keeps positional placeholders", () => {
  const english = { "settings.upNextPercent": "At {time} %" };
  const czech = { "settings.upNextPercent": "V % {time} %" };
  assert.equal(buildTextCatalogue(english, czech, "cs").settings_up_next_percent, "V %% %1$s %%");
});

test("converts every supported primitive to absolute paths", () => {
  assert.equal(iconDrawing("line", [["line", { x1: "1", y1: "2", x2: "3", y2: "4" }]]).path, "M 1 2 L 3 4");
  assert.equal(iconDrawing("polyline", [["polyline", { points: "1,2 3 4 5,6" }]]).path, "M 1 2 L 3 4 L 5 6");
  assert.equal(iconDrawing("polygon", [["polygon", { points: "1,2 3,4 5,6" }]]).path, "M 1 2 L 3 4 L 5 6 Z");
  assert.equal(
    iconDrawing("rectangle", [["rect", { x: "2", y: "3", width: "8", height: "4" }]]).path,
    "M 2 3 L 10 3 L 10 7 L 2 7 Z",
  );
  assert.equal(
    iconDrawing("ellipse", [["ellipse", { cx: "12", cy: "12", rx: "4", ry: "2" }]]).path,
    "M 8 12 C 8 13.1046 9.7909 14 12 14 C 14.2091 14 16 13.1046 16 12 C 16 10.8954 14.2091 10 12 10 C 9.7909 10 8 10.8954 8 12 Z",
  );
  assert.equal(
    iconDrawing("circle", [["circle", { cx: "12", cy: "12", r: "10" }]]).path,
    "M 2 12 C 2 17.5228 6.4772 22 12 22 C 17.5228 22 22 17.5228 22 12 C 22 6.4772 17.5228 2 12 2 C 6.4772 2 2 6.4772 2 12 Z",
  );
  assert.equal(
    iconDrawing("rounded", [["rect", { x: "2", y: "4", width: "20", height: "16", rx: "2", ry: "2" }]]).path,
    "M 4 4 L 20 4 C 21.1046 4 22 4.8954 22 6 L 22 18 C 22 19.1046 21.1046 20 20 20 L 4 20 C 2.8954 20 2 19.1046 2 18 L 2 6 C 2 4.8954 2.8954 4 4 4 Z",
  );
  assert.equal(
    iconDrawing("arc", [["path", { d: "M2 12A10 10 0 0 1 12 2" }]]).path,
    "M 2 12 C 2 6.4772 6.4772 2 12 2",
  );
});

test("keeps currentColor outlines in both path and filled", () => {
  const circle = "M 12 7 C 12 7.5523 12.4477 8 13 8 C 13.5523 8 14 7.5523 14 7 C 14 6.4477 13.5523 6 13 6 C 12.4477 6 12 6.4477 12 7 Z";
  const drawing = iconDrawing("images", [
    ["path", { d: "M2 2 L4 4", fill: "none" }],
    ["circle", { cx: "13", cy: "7", r: "1", fill: "currentColor" }],
  ]);
  assert.equal(drawing.path, `M 2 2 L 4 4 ${circle}`);
  assert.equal(drawing.filled, circle);
  assert.equal(iconDrawing("outline", [["path", { d: "M2 2 L4 4" }]]).filled, null);
});

test("refuses unsupported tags with the icon name", () => {
  assert.throws(() => iconDrawing("mystery", [["path", { d: "M0 0" }], ["image", {}]]), /mystery/);
});

test("refuses fills other than none or currentColor", () => {
  assert.throws(() => iconDrawing("solid", [["path", { d: "M0 0", fill: "red" }]]), /solid/);
});

test("uses imported names and skips type-only Lucide imports", () => {
  const source = `
    import { Download as DownloadIcon, Search } from "lucide-react";
    import type { LucideIcon } from "lucide-react";
    import { Circle, type LucideIcon as IconType } from "lucide-react";
  `;
  assert.deepEqual(importedIcons(source), ["Download", "Search", "Circle"]);
});

test("backticks Swift keywords and emits the filled property", () => {
  const swift = renderLook(
    new Map([["panel2", "0xFF1B222D"]]),
    new Map([
      ["Images", { path: "M 0 0", filled: "M 0 0" }],
      ["Repeat", { path: "M 1 1", filled: null }],
    ]),
  );
  assert.match(swift, /case panel2 = 0xFF1B222D/);
  assert.match(swift, /case `repeat`/);
  assert.match(swift, /case \.`repeat`: return "M 1 1"/);
  assert.match(swift, /public var filled: String\?/);
  assert.match(swift, /case \.images: return "M 0 0"/);
  assert.doesNotMatch(swift, /public enum Icon: String/);
});

test("reads hex shades from the first root rule, including the last declaration", () => {
  const shades = parseShades(":root{--bg:#0b0e13;--panel2:#1b222d;--red:#f06a76;--not-hex:red}:root{--later:#ffffff}");
  assert.deepEqual([...shades], [
    ["bg", "0xFF0B0E13"],
    ["panel2", "0xFF1B222D"],
    ["red", "0xFFF06A76"],
  ]);
});

test("--check reports changed, missing and extra files without writing", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "ios-sync-web-"));
  try {
    mkdirSync(path.join(directory, "Generated"), { recursive: true });
    mkdirSync(path.join(directory, "Resources"), { recursive: true });
    const files = new Map([
      ["Generated/Look.swift", "new look\n"],
      ["Resources/texts-en.json", "{\n\"key\": \"value\"\n}\n"],
    ]);
    writeFileSync(path.join(directory, "Generated", "Look.swift"), "old look\n");
    writeFileSync(path.join(directory, "Resources", "texts-ja.json"), "{}\n");
    const said = [];
    assert.equal(syncOutputs(files, { directory, check: true, log: (line) => said.push(line) }), 1);
    assert.deepEqual(said, [
      "Generated/Look.swift is stale",
      "Resources/texts-en.json is stale",
      "Resources/texts-ja.json is superfluous",
    ]);
    assert.equal(readFileSync(path.join(directory, "Generated", "Look.swift"), "utf8"), "old look\n");
    assert.equal(existsSync(path.join(directory, "Resources", "texts-en.json")), false);
    assert.equal(readFileSync(path.join(directory, "Resources", "texts-ja.json"), "utf8"), "{}\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

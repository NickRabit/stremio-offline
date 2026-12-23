import assert from "node:assert/strict";
import test from "node:test";
import { parseCsv } from "./csv.js";

test("CSV parsing handles BOM, CRLF, quotes and embedded newlines", () => {
  const text = "\uFEFFName,Note\r\n\"Heat, 1995\",\"He said \"\"go\"\"\"\r\nDark,\"line one\nline two\"\r\n\r\n";
  assert.deepEqual(parseCsv(text), [
    ["Name", "Note"],
    ["Heat, 1995", "He said \"go\""],
    ["Dark", "line one\nline two"],
    [""],
  ]);
});

test("CSV parsing keeps blank lines as one empty cell", () => {
  assert.deepEqual(parseCsv("a,b\n\nc,d\n"), [["a", "b"], [""], ["c", "d"]]);
});

test("CSV parsing stops at maxRows", () => {
  assert.deepEqual(parseCsv("a\nb\nc\n", { maxRows: 2 }), [["a"], ["b"]]);
  assert.deepEqual(parseCsv("a\n", { maxRows: 0 }), []);
});

test("CSV parsing splits at the separator it is given", () => {
  assert.deepEqual(parseCsv("Name, year;Rating\nHeat;8,3\n", { separator: ";" }), [["Name, year", "Rating"], ["Heat", "8,3"]]);
});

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

test("CSV parsing takes the separator the header uses", () => {
  assert.deepEqual(parseCsv("Name;Rating\nHeat;8,3\n"), [["Name", "Rating"], ["Heat", "8,3"]]);
  assert.deepEqual(parseCsv("Name\tYear\nHeat\t1995\n"), [["Name", "Year"], ["Heat", "1995"]]);
  // A semicolon inside a quoted column name is not a separator.
  assert.deepEqual(parseCsv("\"a;b;c\",Name\n1;2,Heat\n"), [["a;b;c", "Name"], ["1;2", "Heat"]]);
});

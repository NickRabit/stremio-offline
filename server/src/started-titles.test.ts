import assert from "node:assert/strict";
import { test } from "node:test";
import { isPathWithin } from "./library.js";
import { startedTitles } from "./started-titles.js";

type Row = [string, { path?: string; series?: { id: string } }];

test("startedTitles answers what a walk over every position would", () => {
  const progress: Row[] = [
    ["movie:tt1", {}],
    ["movie:tmdb:7", {}],
    ["series:tt2:1:3", { series: { id: "tt2" } }],
    ["file:lib_1/Series/Show/Season 01/e1.mkv", { path: "lib_1/Series/Show/Season 01/e1.mkv" }],
    ["file:/lead/x.mkv", { path: "/lead/x.mkv" }],
  ];
  const walk = (key: string, id: string) => progress.some(([progressKey, value]) =>
    value.series?.id === id || progressKey === `movie:${id}` || Boolean(value.path && isPathWithin(value.path, key)));
  const started = startedTitles(progress);
  const keys = ["", "/", "/lead", "lib_1", "lib_1/Series/Show", "lib_1/Series/Sho", "lib_1/Series/Show/", "lib_1/Series/Show/Season 01",
    "lib_1/Series/Show/Season 01/e1.mkv", "lib_1/Series/Show/Season 01/e1.mkv/x", "lib_1/Films/Other"];
  for (const key of keys) for (const id of ["tt1", "tt2", "tmdb:7", "tt9"]) {
    assert.equal(started(key, id), walk(key, id), `${key} ${id}`);
  }
});

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { offeredSidecars, subtitleSidecars } from "./library-sidecars.js";
import { SUBTITLE_MAX_BYTES } from "./subtitle-file.js";

test("a shared subtitle is offered to both videos and belongs to neither", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sidecars-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["Film.mkv", "Film.en.mkv", "Film.en.srt", "Film.cs.ass"]) await writeFile(path.join(root, name), "x");

  assert.deepEqual((await offeredSidecars(path.join(root, "Film.mkv"))).names, ["Film.en.srt", "Film.cs.ass"]);
  assert.deepEqual((await offeredSidecars(path.join(root, "Film.en.mkv"))).names, ["Film.en.srt"]);
  assert.deepEqual((await subtitleSidecars(path.join(root, "Film.mkv"))).names, ["Film.cs.ass"]);
  assert.deepEqual((await subtitleSidecars(path.join(root, "Film.en.mkv"))).names, []);
});

test("a subtitle too large to be read is not offered, yet still follows its video", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "sidecars-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const name of ["Film.mkv", "Film.en.srt", "Film.de.srt"]) await writeFile(path.join(root, name), "x");
  await writeFile(path.join(root, "Film.cs.ass"), Buffer.alloc(SUBTITLE_MAX_BYTES + 1));
  await writeFile(path.join(root, "Film.de.srt"), "");

  assert.deepEqual((await offeredSidecars(path.join(root, "Film.mkv"))).names, ["Film.en.srt"]);
  assert.deepEqual((await subtitleSidecars(path.join(root, "Film.mkv"))).names.sort(), ["Film.cs.ass", "Film.de.srt", "Film.en.srt"]);
});

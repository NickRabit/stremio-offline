import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, symlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { adjacentSeasonVideo, nextVideoFile, seasonOfFolder } from "./next-file.js";

test("next video follows natural episode order and ignores folders, sidecars and symlinks", {
  skip: process.platform === "win32" ? "symlinks need developer mode or admin on Windows" : false,
}, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "next-video-"));
  try {
    for (const name of ["Episode 10.mp4", "Episode 2.mkv", "Episode 1.mp4", "Episode 3.srt", ".hidden.mp4"]) await writeFile(path.join(root, name), "");
    await mkdir(path.join(root, "Episode 3.mp4"));
    await symlink(path.join(root, "Episode 10.mp4"), path.join(root, "Episode 4.mp4"));
    assert.equal(await nextVideoFile(path.join(root, "Episode 1.mp4")), "Episode 2.mkv");
    assert.equal(await nextVideoFile(path.join(root, "Episode 2.mkv")), "Episode 10.mp4");
    assert.equal(await nextVideoFile(path.join(root, "Episode 10.mp4")), undefined);
    assert.equal(await nextVideoFile(path.join(root, "missing.mp4")), undefined);
    assert.equal(await nextVideoFile(path.join(root, "Episode 1.mp4"), -1), undefined);
    assert.equal(await nextVideoFile(path.join(root, "Episode 2.mkv"), -1), "Episode 1.mp4");
    assert.equal(await nextVideoFile(path.join(root, "Episode 10.mp4"), -1), "Episode 2.mkv");
    assert.equal(await nextVideoFile(path.join(root, "missing.mp4"), -1), undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("season folders are read in the common spellings", () => {
  for (const [name, season] of [
    ["Season 2", 2], ["Season 02", 2], ["season.10", 10], ["S03", 3], ["s3", 3], ["Série 4", 4], ["Serie 4", 4],
    ["2. série", 2], ["02 serie", 2], ["Staffel 5", 5], ["Season 1 (2019)", 1], ["Specials", undefined], ["Season 0", 0],
    ["Extras", undefined], ["Show", undefined], ["Season", undefined], ["1080p", undefined],
  ] as const) assert.equal(seasonOfFolder(name), season, name);
});

test("the next season folder carries on after the last episode of a season", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "next-season-"));
  try {
    for (const file of [
      "Season 1/E01.mkv", "Season 1/E02.mkv", "Season 2/E01.mkv", "Season 2/E02.mkv",
      "Season 4/E01.mkv", "Season 3/notes.txt", "Season 0/Special.mkv", "Extras/Trailer.mkv",
    ]) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), "");
    }
    const at = (file: string) => path.join(root, file);
    assert.deepEqual(await adjacentSeasonVideo(at("Season 1/E02.mkv")), { folder: "Season 2", name: "E01.mkv" });
    assert.deepEqual(await adjacentSeasonVideo(at("Season 2/E02.mkv")), { folder: "Season 4", name: "E01.mkv" }, "a season with no video is skipped");
    assert.equal(await adjacentSeasonVideo(at("Season 4/E01.mkv")), undefined);
    assert.deepEqual(await adjacentSeasonVideo(at("Season 2/E01.mkv"), -1), { folder: "Season 1", name: "E02.mkv" });
    assert.equal(await adjacentSeasonVideo(at("Season 1/E01.mkv"), -1), undefined, "going back never lands in the specials");
    assert.equal(await adjacentSeasonVideo(at("Season 0/Special.mkv")), undefined, "the specials lead nowhere");
    assert.equal(await adjacentSeasonVideo(at("Extras/Trailer.mkv")), undefined);
    assert.deepEqual(
      await adjacentSeasonVideo(at("Season 1/E02.mkv"), 1, async (folder) => folder !== "Season 2"),
      { folder: "Season 4", name: "E01.mkv" },
      "a refused season gives way to the one after it",
    );
  } finally { await rm(root, { recursive: true, force: true }); }
});

import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { episodesInTarget } from "./bulk-target.js";
import { targetPath } from "./naming.js";

test("structured targets report video episodes in the series folder", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "bulk-target-structured-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "Shows", "Show", "01 serie"), { recursive: true });
  await mkdir(path.join(root, "Shows", "Show", "02 serie"), { recursive: true });
  await mkdir(path.join(root, "Shows", "Other", "01 serie"), { recursive: true });
  await writeFile(path.join(root, "Shows", "Show", "01 serie", "Show - S01E01.mkv"), "");
  await writeFile(path.join(root, "Shows", "Show", "02 serie", "02.mp4"), "");
  await writeFile(path.join(root, "Shows", "Show", "02 serie", "notes.txt"), "");
  await writeFile(path.join(root, "Shows", "Other", "01 serie", "Other - S01E01.mkv"), "");

  assert.deepEqual(
    await episodesInTarget({
      root,
      settings: { subfolder: "Shows", layout: "structured" },
      seriesTitle: "Show",
    }),
    new Set(["1:1", "2:2"]),
  );
});

test("flat targets report only videos named for the requested series", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "bulk-target-flat-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "Shows"), { recursive: true });
  await writeFile(path.join(root, "Shows", "Show - S01E03.mkv"), "");
  await writeFile(path.join(root, "Shows", "Show - S01E04.srt"), "");
  await writeFile(path.join(root, "Shows", "Other - S01E04.mkv"), "");
  await writeFile(path.join(root, "Shows", "Show Trek - S01E05.mkv"), "");
  await writeFile(path.join(root, "Shows", "Show (2019) - S01E06.mkv"), "");

  assert.deepEqual(
    await episodesInTarget({
      root,
      settings: { subfolder: "Shows", layout: "flat" },
      seriesTitle: "Show",
    }),
    new Set(["1:3", "1:6"]),
  );
});

test("a missing target folder is empty", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "bulk-target-missing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(
    await episodesInTarget({
      root,
      settings: { subfolder: "Absent", layout: "structured" },
      seriesTitle: "Show",
    }),
    new Set(),
  );
});

test("an explicit show folder is not repeated and its season folders count as the target", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "bulk-target-own-show-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "Shows", "Show (2020)", "01 serie"), { recursive: true });
  await mkdir(path.join(root, "Shows", "Show (2020)", "02 serie"), { recursive: true });
  await writeFile(path.join(root, "Shows", "Show (2020)", "01 serie", "Show (2020) - S01E01.mkv"), "");
  await writeFile(path.join(root, "Shows", "Show (2020)", "02 serie", "Show (2020) - S02E01.mkv"), "");

  const settings = { subfolder: "Shows/Show (2020)", layout: "structured" as const, explicit: true as const };
  assert.equal(
    targetPath({ kind: "episode", title: "Show (2020)", season: 2, episode: 1 }, "Show (2020)", ".mkv", settings).directory,
    path.join("Shows", "Show (2020)", "02 serie"),
  );
  assert.deepEqual(
    await episodesInTarget({ root, settings, seriesTitle: "Show (2020)" }),
    new Set(["1:1", "2:1"]),
  );
});

test("a show folder whose name would be tidied is still the show's own", async (t) => {
  for (const name of ["S.W.A.T.", "What If...", "Kdo  jak", ".hack", "CON"]) {
    const root = await mkdtemp(path.join(tmpdir(), "bulk-target-tidied-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await mkdir(path.join(root, "TV", name, "01 serie"), { recursive: true });
    await writeFile(path.join(root, "TV", name, "01 serie", "S01E01.mkv"), "");
    const settings = { subfolder: `TV/${name}`, layout: "structured" as const, explicit: true as const };
    assert.equal(
      targetPath({ kind: "episode", title: name, season: 2, episode: 1 }, name, ".mkv", settings).directory,
      path.join("TV", name, "02 serie"),
    );
    assert.deepEqual(await episodesInTarget({ root, settings, seriesTitle: name }), new Set(["1:1"]), name);
  }
});

test("a file with several episodes holds each of them", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "bulk-target-joined-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, "Show", "01 serie"), { recursive: true });
  for (const file of ["Show S01E01E02.mkv", "Show S01E04-E06.mkv", "Show S01E08 1080p.mkv", "Show S01E10-11.mkv", "Show S01E13-S01E15.mkv", "Show S01E20-10bit.mkv", "Show S02E01.E14.mkv"]) await writeFile(path.join(root, "Show", "01 serie", file), "");
  assert.deepEqual(
    await episodesInTarget({ root, settings: { subfolder: "", layout: "structured" }, seriesTitle: "Show" }),
    new Set(["1:1", "1:2", "1:4", "1:5", "1:6", "1:8", "1:10", "1:11", "1:13", "1:14", "1:15", "1:20", "2:1", "2:14"]),
  );
});

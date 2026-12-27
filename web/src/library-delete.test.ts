import { beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "./i18n";
import { episodeInstead, folderLeft, libraryDeleteTargets } from "./library-delete";
import type { BrowseFile, LibraryView } from "./types";

const libraries = [{ id: "lib_a", name: "Films" }, { id: "lib_b", name: "Attic" }] as LibraryView[];
const file = (season: number, episode: number): BrowseFile => ({ path: `Show/S${season}E${episode}.mkv`, label: "", season, episode, size: 1 } as BrowseFile);

beforeEach(() => setLocale("en"));

describe("what a detail offers to delete", () => {
  it("offers only what the account may delete, library by library", () => {
    const may = (path: string) => path.startsWith("lib_a/");
    expect(libraryDeleteTargets({ files: ["lib_b/Heat.mkv", "lib_a/Heat.mkv"], may, libraries }).map((target) => target.path)).toEqual(["lib_a/Heat.mkv"]);
    expect(libraryDeleteTargets({ files: ["lib_b/Heat.mkv", undefined], may, libraries })).toEqual([]);
  });

  it("tells two versions of one name apart by where they lie", () => {
    expect(libraryDeleteTargets({ files: ["lib_b/Heat/Heat.mkv", "lib_a/Heat.mkv"], may: () => true, libraries }).map((target) => target.label))
      .toEqual(["This file only · Attic/Heat/Heat.mkv", "This file only · Films/Heat.mkv"]);
  });

  it("offers one version of a film's folder only where there are more", () => {
    const offered = (videos: number) => libraryDeleteTargets({
      files: ["Heat/Heat.mkv"], folder: { path: "Heat", title: "Heat", videos }, may: () => true, libraries: [],
    }).map((target) => target.path);
    expect(offered(1)).toEqual(["Heat"]);
    expect(offered(2)).toEqual(["Heat/Heat.mkv", "Heat"]);
  });
});

describe("the folder left after a delete", () => {
  const ask = (left: string[]) => ({ library: (path: string) => path === "lib_a", empty: vi.fn(async (path: string) => !left.includes(path)) });
  it("climbs over every folder that went with the last file", async () => {
    expect(await folderLeft("lib_a/Shows/Harbour", ["lib_a/Shows/Harbour"], ask([]))).toBe("lib_a");
    expect(await folderLeft("lib_a/Shows/Harbour", ["lib_a/Shows/Harbour"], ask(["lib_a/Shows"]))).toBe("lib_a/Shows");
  });
  it("asks nothing about a folder the delete did not touch", async () => {
    const asked = ask([]);
    expect(await folderLeft("lib_a/Shows", ["lib_a/Films/Heat.mkv"], asked)).toBe("lib_a/Shows");
    expect(asked.empty).not.toHaveBeenCalled();
  });
});

describe("the episode opened in place of a deleted one", () => {
  const show = [file(1, 1), file(1, 2), file(2, 1), file(2, 2)];
  it.each([[0, "Show/S1E2.mkv"], [1, "Show/S1E1.mkv"], [2, "Show/S2E2.mkv"], [3, "Show/S2E1.mkv"]])("stays in the season of episode %i", (index, wanted) => {
    expect(episodeInstead(show, show[index]!, [show[index]!.path])?.path).toBe(wanted);
  });
  it("goes on with the show when the season is empty, and back when nothing follows", () => {
    expect(episodeInstead([file(1, 1), file(2, 1)], file(1, 1), ["Show/S1E1.mkv"])?.path).toBe("Show/S2E1.mkv");
    expect(episodeInstead([file(1, 1), file(2, 1)], file(2, 1), ["Show/S2E1.mkv"])?.path).toBe("Show/S1E1.mkv");
    expect(episodeInstead([file(1, 1)], file(1, 1), ["Show/S1E1.mkv"])).toBeUndefined();
  });
});

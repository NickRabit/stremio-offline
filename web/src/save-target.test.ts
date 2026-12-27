import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { offeredLibraries, readRememberedTarget, rememberTarget, ruleTarget, sourceTargetRule, targetPreview } from "./save-target";
import { setLocale } from "./i18n";
import type { AddonDownloadSettings, LibraryType, LibraryView } from "./types";

beforeEach(() => {
  setLocale("en");
  window.localStorage.clear();
});
afterEach(() => vi.restoreAllMocks());

const library = (id: string, name: string, type: LibraryType, extra: Partial<LibraryView> = {}): LibraryView => ({
  id, name, type, root: `/media/${name}`, enabled: true, order: 0, addedAt: "2026-01-01T00:00:00.000Z",
  writeArtwork: true, autoScanMetadata: true, unreachable: false, readOnly: false, writable: true, defaultMovie: false, defaultSeries: false,
  titles: 0, files: 0, bytes: 0, ...extra,
});

const settings = (movie: Partial<AddonDownloadSettings["movie"]>, series: Partial<AddonDownloadSettings["series"]>): AddonDownloadSettings => ({
  movie: { subfolder: "", layout: "structured", ...movie },
  series: { subfolder: "", layout: "structured", ...series },
});

it("offers only the libraries a title of this kind can be written to", () => {
  const libraries = [
    library("lib_a", "Films", "movie"),
    library("lib_b", "Shows", "series"),
    library("lib_c", "Mixed", "mixed"),
    library("lib_d", "Off", "movie", { enabled: false }),
    library("lib_e", "Read only", "movie", { readOnly: true }),
    library("lib_f", "Away", "movie", { unreachable: true }),
  ];

  expect(offeredLibraries(libraries, "movie").map((item) => item.id)).toEqual(["lib_a", "lib_c"]);
  expect(offeredLibraries(libraries, "series").map((item) => item.id)).toEqual(["lib_b", "lib_c"]);
});

it("does not offer a library the account may not write to", () => {
  const libraries = [library("lib_a", "Films", "movie"), library("lib_b", "Locked", "movie", { writable: false })];
  expect(offeredLibraries(libraries, "movie").map((item) => item.id)).toEqual(["lib_a"]);
});

it("round-trips a remembered target under the key for its kind", () => {
  const libraries = [library("lib_a", "Films", "movie")];
  const target = { libraryId: "lib_a", subfolder: "Films/2024", layout: "flat" as const };

  rememberTarget("movie", target);

  expect(window.localStorage.getItem("stremio-offline-save-target-movie")).toBe(JSON.stringify(target));
  expect(readRememberedTarget("movie", libraries)).toEqual(target);
  expect(readRememberedTarget("series", libraries)).toBeNull();
});

it("clears only the remembered target for the selected kind", () => {
  const movie = { libraryId: "lib_a", subfolder: "", layout: "structured" as const };
  const series = { libraryId: "lib_b", subfolder: "Shows", layout: "flat" as const };
  rememberTarget("movie", movie);
  rememberTarget("series", series);

  rememberTarget("movie", null);

  expect(readRememberedTarget("movie", [library("lib_a", "Films", "movie")])).toBeNull();
  expect(readRememberedTarget("series", [library("lib_b", "Shows", "series")])).toEqual(series);
});

it("ignores invalid JSON", () => {
  window.localStorage.setItem("stremio-offline-save-target-movie", "{");
  expect(readRememberedTarget("movie", [library("lib_a", "Films", "movie")])).toBeNull();
});

it.each([
  ["null", "null"],
  ["array", "[]"],
  ["missing fields", "{}"],
  ["empty library", JSON.stringify({ libraryId: "", subfolder: "", layout: "structured" })],
  ["bad subfolder", JSON.stringify({ libraryId: "lib_a", subfolder: 1, layout: "structured" })],
  ["bad layout", JSON.stringify({ libraryId: "lib_a", subfolder: "", layout: "nested" })],
])("ignores an invalid remembered shape: %s", (_label, value) => {
  window.localStorage.setItem("stremio-offline-save-target-movie", value);
  expect(readRememberedTarget("movie", [library("lib_a", "Films", "movie")])).toBeNull();
});

it("ignores a remembered library that is no longer offered for the kind", () => {
  const target = { libraryId: "lib_a", subfolder: "", layout: "structured" as const };
  for (const extra of [{ enabled: false }, { readOnly: true }, { unreachable: true }, { writable: false }, { type: "series" as const }]) {
    rememberTarget("movie", target);
    expect(readRememberedTarget("movie", [library("lib_a", "Films", "movie", extra)]), JSON.stringify(extra)).toBeNull();
  }
});

it("swallows storage failures when reading and writing", () => {
  const getItem = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied"); });
  expect(readRememberedTarget("movie", [library("lib_a", "Films", "movie")])).toBeNull();
  getItem.mockRestore();

  const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied"); });
  const removeItem = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => { throw new Error("denied"); });
  expect(() => rememberTarget("movie", { libraryId: "lib_a", subfolder: "", layout: "structured" })).not.toThrow();
  expect(() => rememberTarget("movie", null)).not.toThrow();
  setItem.mockRestore();
  removeItem.mockRestore();
});

it("names the library a rule would use, falling back to the default-flagged one", () => {
  const libraries = [library("lib_a", "Films", "movie"), library("lib_b", "Downloads", "mixed", { defaultMovie: true })];

  expect(ruleTarget(settings({ subfolder: "Kino", layout: "flat" }, {}), "movie", libraries))
    .toEqual({ libraryId: "lib_b", subfolder: "Kino", layout: "flat" });
  expect(ruleTarget(settings({ libraryId: "lib_a" }, {}), "movie", libraries))
    .toEqual({ libraryId: "lib_a", subfolder: "", layout: "structured" });
  expect(ruleTarget(undefined, "series", libraries)).toEqual({ subfolder: "", layout: "structured" });
});

it("preselects the destination the server projected for a native source, and nothing else", () => {
  const libraries = [library("lib_a", "Films", "movie"), library("lib_b", "Downloads", "mixed", { defaultMovie: true })];
  const projected = sourceTargetRule({ downloadLibraryId: "lib_a" })!;
  expect(projected.movie).toEqual({ libraryId: "lib_a", subfolder: "", layout: "structured" });
  expect(projected.series).toEqual({ libraryId: "lib_a", subfolder: "", layout: "structured" });
  // The projected handle wins over the flagged default, and no projection invents one.
  expect(ruleTarget(projected, "movie", libraries).libraryId).toBe("lib_a");
  expect(ruleTarget(sourceTargetRule({}), "movie", libraries).libraryId).toBe("lib_b");
  expect(ruleTarget(sourceTargetRule(null), "movie", libraries).libraryId).toBe("lib_b");
  expect(sourceTargetRule(undefined)).toBeUndefined();
});

it("preselects the whole projected target, subfolder and layout included, over the legacy handle", () => {
  const target = { subfolder: "Filmy/2024", layout: "flat" as const, libraryId: "lib_a" };
  const projected = sourceTargetRule({ downloadTarget: target })!;
  expect(projected.movie).toEqual(target);
  expect(projected.series).toEqual(target);
  // The two kinds get their own copy, so editing one never rewrites the other.
  expect(projected.movie).not.toBe(projected.series);
  // A full projection wins over the older library-only handle.
  expect(sourceTargetRule({ downloadTarget: { subfolder: "S", layout: "flat" }, downloadLibraryId: "lib_b" })!.movie)
    .toEqual({ subfolder: "S", layout: "flat" });
});

it("draws the folder chain a title lands in for each layout and kind", () => {
  const libraries = [library("lib_a", "Films", "movie"), library("lib_b", "Shows", "series")];

  expect(targetPreview({ libraryId: "lib_a", subfolder: "Kino", layout: "structured" }, libraries, "Dune", "movie"))
    .toEqual(["Films", "Kino", "Dune"]);
  expect(targetPreview({ libraryId: "lib_a", subfolder: "Kino", layout: "flat" }, libraries, "Dune", "movie"))
    .toEqual(["Films", "Kino"]);
  expect(targetPreview({ libraryId: "lib_b", subfolder: "", layout: "structured" }, libraries, "Friends", "series", 1))
    .toEqual(["Shows", "Friends", "01 serie"]);
  expect(targetPreview({ libraryId: "lib_b", subfolder: "", layout: "flat" }, libraries, "Friends", "series", 3))
    .toEqual(["Shows"]);
  expect(targetPreview({ libraryId: "lib_missing", subfolder: "", layout: "structured" }, libraries, "Dune", "movie")[0])
    .toBe("Default library");
});

it("does not repeat the title folder when the folder picked is that title already", () => {
  const libraries = [library("lib_a", "Downloads", "mixed")];
  expect(targetPreview({ libraryId: "lib_a", subfolder: "Ovečka Shaun", layout: "structured" }, libraries, "Ovečka Shaun", "series", 7))
    .toEqual(["Downloads", "Ovečka Shaun", "07 serie"]);
  expect(targetPreview({ libraryId: "lib_a", subfolder: "Ovečka Shaun/07 serie", layout: "structured" }, libraries, "Ovečka Shaun", "series", 7))
    .toEqual(["Downloads", "Ovečka Shaun", "07 serie"]);
  expect(targetPreview({ libraryId: "lib_a", subfolder: "Star Wars Episode IV", layout: "structured" }, libraries, "Star Wars: Episode IV", "movie"))
    .toEqual(["Downloads", "Star Wars Episode IV"]);
  expect(targetPreview({ libraryId: "lib_a", subfolder: "Ovečka Shaun/06 serie", layout: "structured" }, libraries, "Ovečka Shaun", "series", 7))
    .toEqual(["Downloads", "Ovečka Shaun", "06 serie", "Ovečka Shaun", "07 serie"]);
});

it("does not name a flagged default that no download can land in", () => {
  for (const extra of [{ readOnly: true }, { enabled: false }, { unreachable: true }]) {
    const libraries = [library("lib_a", "Archive", "mixed", { defaultMovie: true, ...extra }), library("lib_b", "Downloads", "mixed")];
    expect(ruleTarget(undefined, "movie", libraries).libraryId, JSON.stringify(extra)).toBeUndefined();
    expect(targetPreview(ruleTarget(undefined, "movie", libraries), libraries, "Elf", "movie")).toEqual(["Default library", "Elf"]);
  }
});

it("previews a picked show folder once even when the server would tidy its name", () => {
  const libraries = [{ id: "lib_a", name: "Filmy" }] as unknown as LibraryView[];
  expect(targetPreview({ libraryId: "lib_a", subfolder: "TV/S.W.A.T.", layout: "structured" }, libraries, "S.W.A.T.", "series"))
    .toEqual(targetPreview({ libraryId: "lib_a", subfolder: "TV/S.W.A.T", layout: "structured" }, libraries, "S.W.A.T", "series").map((name) => name === "S.W.A.T" ? "S.W.A.T." : name));
});

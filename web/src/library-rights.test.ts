import { expect, it } from "vitest";
import { libraryOfPath, libraryRightsOf } from "./library-rights";
import type { LibraryView } from "./types";

const library = (id: string, rights?: { editMetadata: boolean; manageFiles: boolean }) => ({ id, name: id, ...(rights ? { rights } : {}) }) as LibraryView;
const none = { editMetadata: false, manageFiles: false };
const films = library("lib_00000001", { editMetadata: true, manageFiles: true });
const shows = library("lib_00000002", none);

it("finds the library of a path, also when the account sees one library and the paths name it", () => {
  expect(libraryOfPath([films, shows], "lib_00000002/A/B.mkv")).toBe(shows);
  expect(libraryOfPath([films, shows], "lib_00000002")).toBe(shows);
  expect(libraryOfPath([films, shows], "lib_000000021/A.mkv")).toBeUndefined();
  expect(libraryOfPath([films], "lib_00000001/A.mkv")).toBe(films);
  expect(libraryOfPath([films], "A.mkv")).toBe(films);
});

it("allows an ordinary account what the library says and nothing where it says nothing", () => {
  const rights = libraryRightsOf([films, shows, library("lib_00000003")], false);
  expect(rights.at("manageFiles", "lib_00000001/A.mkv")).toBe(true);
  expect(rights.at("manageFiles", "lib_00000002/A.mkv")).toBe(false);
  expect(rights.at("manageFiles", "lib_00000003/A.mkv")).toBe(false);
  expect(rights.at("manageFiles", "lib_00000009/A.mkv")).toBe(false);
  expect(rights.anywhere("editMetadata")).toBe(true);
  expect(libraryRightsOf([shows], false).anywhere("editMetadata")).toBe(false);
});

it("a selection across libraries is allowed only what every one of them allows", () => {
  const rights = libraryRightsOf([films, shows], false);
  expect(rights.atAll("manageFiles", ["lib_00000001/A.mkv", "lib_00000001/B.mkv"])).toBe(true);
  expect(rights.atAll("manageFiles", ["lib_00000001/A.mkv", "lib_00000002/B.mkv"])).toBe(false);
});

it("an administrator does not wait for the list of libraries", () => {
  const rights = libraryRightsOf([], true);
  expect(rights.at("manageFiles", "A.mkv") && rights.anywhere("editMetadata")).toBe(true);
});

import { describe, expect, it } from "vitest";
import { folderLevels, foldersBelow, parentFolder } from "./library-levels";

describe("library levels", () => {
  it("names the folder a path lies in", () => {
    expect(parentFolder("Films/Heat/a.mkv")).toBe("Films/Heat");
    expect(parentFolder("a.mkv")).toBe("");
  });

  it("counts the folders up to the first page", () => {
    expect(folderLevels("", false)).toBe(0);
    expect(folderLevels("Films/Heat", false)).toBe(2);
    expect(folderLevels("Films/Heat", true)).toBe(3);
    expect(folderLevels(":favorites", true)).toBe(1);
  });

  it("counts from the folder a search opened, and nothing above it", () => {
    expect(foldersBelow("Films/Heat", "Films/Heat")).toBe(0);
    expect(foldersBelow("Films/Heat/Extras/Old", "Films/Heat")).toBe(2);
    expect(foldersBelow("Films", "Films/Heat")).toBe(0);
    expect(foldersBelow("", "Films/Heat")).toBe(0);
    expect(foldersBelow("Films/Heat", "")).toBe(2);
  });

  it("leaves a folder elsewhere to the ordinary count", () => {
    expect(foldersBelow("Shows/Heat", "Films/Heat")).toBeUndefined();
    expect(foldersBelow("Films/Heat 2", "Films/Heat")).toBeUndefined();
    expect(foldersBelow(":favorites", "Films")).toBeUndefined();
  });
});

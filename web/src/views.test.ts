import { describe, expect, it } from "vitest";
import { mergeEarlyCatalog, defaultCatalogView, emptyViews, prefsFor, pushRecentCatalog, scopeOf, withCatalog, withLibrary } from "./views";
import type { CatalogRef, UserViews } from "./types";

const empty = (over: Partial<UserViews> = {}): UserViews =>
  ({ ...emptyViews(), ...over });

const ref = (id: string, addonKey = "cine", type = "movie"): CatalogRef => ({ addonKey, type, id });

describe("scopeOf", () => {
  it("reads an empty path as the only library there is", () => {
    expect(scopeOf("", ["lib_aaaaaaaa"])).toEqual({ kind: "library", id: "lib_aaaaaaaa" });
  });

  it("reads an empty path with several libraries as the list, which stores nothing", () => {
    expect(scopeOf("", ["lib_aaaaaaaa", "lib_bbbbbbbb"])).toEqual({ kind: "none" });
  });

  it("lets a folder inside a library inherit that library", () => {
    expect(scopeOf("lib_aaaaaaaa/Season 1", ["lib_aaaaaaaa", "lib_bbbbbbbb"])).toEqual({ kind: "library", id: "lib_aaaaaaaa" });
  });

  it("lets a relative folder inherit the only library, the way a single-library install speaks", () => {
    expect(scopeOf("Films", ["lib_aaaaaaaa"])).toEqual({ kind: "library", id: "lib_aaaaaaaa" });
    expect(scopeOf("Films/Heat", ["lib_aaaaaaaa"])).toEqual({ kind: "library", id: "lib_aaaaaaaa" });
  });

  it("does not guess a library from a relative path when several are configured", () => {
    expect(scopeOf("Films", ["lib_aaaaaaaa", "lib_bbbbbbbb"])).toEqual({ kind: "none" });
  });

  it("reads the Favourites folder as itself", () => {
    expect(scopeOf(":favorites", ["lib_aaaaaaaa"])).toEqual({ kind: "extra", id: ":favorites" });
  });

  it("reads an unknown library id as no bucket when several are configured", () => {
    expect(scopeOf("lib_zzzzzzzz", ["lib_aaaaaaaa", "lib_bbbbbbbb"])).toEqual({ kind: "none" });
  });
});

describe("prefsFor", () => {
  it("defaults a library to the name ascending", () => {
    expect(prefsFor(empty(), scopeOf("lib_aaaaaaaa", []))).toMatchObject({ sort: "name", order: "asc", groupSeries: false });
  });

  it("prefers what the scope stored", () => {
    const views = empty({ extras: { ":favorites": { sort: "size", order: "desc", favoritesOnly: false, groupSeries: true, view: "list" } } });
    expect(prefsFor(views, scopeOf(":favorites", []))).toEqual({ sort: "size", order: "desc", favoritesOnly: false, groupSeries: true, view: "list" });
  });
});

describe("withLibrary", () => {
  it("does not clone a sibling library's prefs", () => {
    const views = empty({ libraries: { lib_bbbbbbbb: { sort: "added", order: "desc", favoritesOnly: true, groupSeries: false, view: "list" } } });
    const next = withLibrary(views, "lib_aaaaaaaa", { sort: "size", order: "desc", favoritesOnly: false, groupSeries: true, view: "grid" });
    expect(next.libraries["lib_bbbbbbbb"]).toBe(views.libraries["lib_bbbbbbbb"]);
    expect(next.libraries["lib_aaaaaaaa"]).toEqual({ sort: "size", order: "desc", favoritesOnly: false, groupSeries: true, view: "grid" });
  });
});

describe("pushRecentCatalog", () => {
  it("puts the ref first, drops a duplicate, and cuts to the count", () => {
    expect(pushRecentCatalog([ref("tt2"), ref("tt3")], ref("tt1"), 3)).toEqual([ref("tt1"), ref("tt2"), ref("tt3")]);
    expect(pushRecentCatalog([ref("tt1"), ref("tt2")], ref("tt2"), 3)).toEqual([ref("tt2"), ref("tt1")]);
    expect(pushRecentCatalog([ref("tt1"), ref("tt2"), ref("tt3")], ref("tt4"), 3)).toEqual([ref("tt4"), ref("tt1"), ref("tt2")]);
  });

  it("returns an empty list when the count is zero", () => {
    expect(pushRecentCatalog([ref("tt1")], ref("tt2"), 0)).toEqual([]);
  });
});

describe("withCatalog", () => {
  it("replaces only the fields given and cuts recent to recentCount", () => {
    const views = withCatalog(emptyViews(), {
      recentCount: 5,
      recent: [ref("tt1"), ref("tt2")],
      hiddenAddons: ["cine"],
      last: { ...ref("tt1"), genre: "Action" },
    });
    const next = withCatalog(views, { hiddenAddons: ["other"], recentCount: 3, recent: [ref("tt1"), ref("tt2"), ref("tt3"), ref("tt4")] });
    expect(next.catalog.hiddenAddons).toEqual(["other"]);
    expect(next.catalog.recentCount).toBe(3);
    expect(next.catalog.recent).toEqual([ref("tt1"), ref("tt2"), ref("tt3")]);
    expect(next.catalog.last).toEqual({ ...ref("tt1"), genre: "Action" });
    expect(next.libraries).toEqual(views.libraries);
  });

  it("empties recent when recentCount is 0", () => {
    const views = withCatalog(emptyViews(), { recentCount: 5, recent: [ref("tt1")] });
    expect(withCatalog(views, { recentCount: 0 }).catalog).toEqual({
      ...defaultCatalogView(),
      recentCount: 0,
      recent: [],
    });
  });
});

describe("mergeEarlyCatalog", () => {
  const ref = (id: string) => ({ addonKey: "a", type: "movie", id });
  const stored = { recentCount: 3 as const, recent: [ref("one"), ref("two"), ref("three")], hiddenAddons: ["x"], last: null };

  it("lays what was chosen early over the stored lists instead of replacing them", () => {
    expect(mergeEarlyCatalog(stored, { recent: [ref("new"), ref("two")], hiddenAddons: ["y"] })).toEqual({
      recent: [ref("new"), ref("two"), ref("one")], hiddenAddons: ["x", "y"],
    });
  });

  it("touches only what was chosen", () => {
    expect(mergeEarlyCatalog(stored, { last: { ...ref("new"), genre: "" } })).toEqual({ last: { ...ref("new"), genre: "" } });
  });
});

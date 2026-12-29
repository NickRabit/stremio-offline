import { describe, expect, it } from "vitest";
import { readOpenAddress, withoutOpenAddress } from "./open-address";

describe("readOpenAddress", () => {
  it.each([
    "home", "catalog", "library", "search", "resume", "favorites",
    "following", "lists", "downloads", "stats",
  ] as const)("opens the %s view", (view) => {
    expect(readOpenAddress(`?open=${view}`)).toEqual({ kind: "view", view });
    expect(readOpenAddress(`open=${view}`)).toEqual({ kind: "view", view });
  });

  it("reads settings sections and ignores unknown ones", () => {
    expect(readOpenAddress("?open=settings")).toEqual({ kind: "settings" });
    expect(readOpenAddress("?open=settings&section=backup")).toEqual({ kind: "settings", section: "backup" });
    expect(readOpenAddress("?open=settings&section=missing")).toEqual({ kind: "settings" });
  });

  it("reads the party and avatar dialogs", () => {
    expect(readOpenAddress("?open=party")).toEqual({ kind: "party" });
    expect(readOpenAddress("?open=avatar")).toEqual({ kind: "avatar" });
  });

  it("reads the list and filter a page opens with", () => {
    expect(readOpenAddress("?open=lists&list=lst%20one")).toEqual({ kind: "view", view: "lists", list: "lst one" });
    expect(readOpenAddress("?open=resume&filter=movie")).toEqual({ kind: "view", view: "resume", filter: "movie" });
    expect(readOpenAddress("?open=resume&filter=movies")).toEqual({ kind: "view", view: "resume", filter: "movies" });
    expect(readOpenAddress("?open=favorites&filter=series")).toEqual({ kind: "view", view: "favorites", filter: "series" });
    expect(readOpenAddress("?open=favorites&filter=all")).toEqual({ kind: "view", view: "favorites", filter: "all" });
  });

  it("reads the page and its selection under a detail", () => {
    expect(readOpenAddress("?open=title&type=series&id=tt1&season=2&episode=3&under=lists&list=lst%201")).toEqual({
      kind: "title", type: "series", id: "tt1", season: 2, episode: 3, under: "lists", list: "lst 1",
    });
    expect(readOpenAddress("?open=file&path=%2Ffilms%2FHeat.mkv&under=favorites&filter=movies")).toEqual({
      kind: "file", path: "/films/Heat.mkv", under: "favorites", filter: "movies",
    });
    expect(readOpenAddress("?open=folder&path=Shows&under=resume&filter=series")).toEqual({
      kind: "folder", path: "Shows", under: "resume", filter: "series",
    });
    expect(readOpenAddress("?open=item&library=l&item=i&under=home")).toEqual({
      kind: "item", libraryId: "l", itemId: "i", under: "home",
    });
    expect(readOpenAddress("?open=item&library=l&item=i&under=resume&filter=movie")).toEqual({
      kind: "item", libraryId: "l", itemId: "i", under: "resume", filter: "movie",
    });
  });

  it("leaves out unknown selections while keeping the rest of the address", () => {
    expect(readOpenAddress("?open=lists&list=")).toEqual({ kind: "view", view: "lists" });
    expect(readOpenAddress("?open=resume&filter=documentary")).toEqual({ kind: "view", view: "resume" });
    expect(readOpenAddress("?open=favorites&filter=movie")).toEqual({ kind: "view", view: "favorites" });
    expect(readOpenAddress("?open=title&type=movie&id=tt1&under=missing&list=one&filter=documentary")).toEqual({
      kind: "title", type: "movie", id: "tt1", list: "one",
    });
    expect(readOpenAddress("?open=folder&path=Shows&under=elsewhere&filter=movies")).toEqual({
      kind: "folder", path: "Shows", filter: "movies",
    });
  });

  it("reads titles with or without an episode", () => {
    expect(readOpenAddress("?open=title&type=movie&id=tt1")).toEqual({
      kind: "title", type: "movie", id: "tt1",
    });
    expect(readOpenAddress("?open=title&type=series&id=tt2&season=0&episode=12")).toEqual({
      kind: "title", type: "series", id: "tt2", season: 0, episode: 12,
    });
    expect(readOpenAddress("?open=title&type=movie&id=tt3&season=0&episode=0")).toEqual({
      kind: "title", type: "movie", id: "tt3", season: 0, episode: 0,
    });
  });

  it.each([
    "?open=title",
    "?open=title&type=book&id=tt1",
    "?open=title&type=movie",
    "?open=title&type=movie&id=",
    "?open=title&type=movie&id=missing&season=1",
    "?open=title&type=series&id=missing&episode=1",
    "?open=title&type=series&id=missing&season=-1&episode=1",
    "?open=title&type=series&id=missing&season=1.5&episode=1",
    "?open=title&type=series&id=missing&season=9007199254740992&episode=1",
  ])("rejects a malformed title address: %s", (search) => {
    expect(readOpenAddress(search)).toBeNull();
  });

  it("decodes file and folder paths without losing characters", () => {
    const path = "Filmy/Červený & modrý + #1";
    const encoded = encodeURIComponent(path);
    expect(readOpenAddress(`?open=file&path=${encoded}`)).toEqual({ kind: "file", path });
    expect(readOpenAddress(`?open=folder&path=${encoded}`)).toEqual({ kind: "folder", path });
    expect(readOpenAddress(`?open=folder&path=${encodeURIComponent("a+b")}`)).toEqual({ kind: "folder", path: "a+b" });
  });

  it.each([
    "?open=file",
    "?open=file&path=",
    "?open=folder&path=../secret",
    "?open=folder&path=movies/../secret",
    "?open=folder&path=%2e%2e/secret",
    "?open=folder&path=movies/..",
    "?open=folder&path=movies%00secret",
    `?open=folder&path=${"ž".repeat(1025)}`,
  ])("rejects a malformed library path: %s", (search) => {
    expect(readOpenAddress(search)).toBeNull();
  });

  it("reads media-server items and rejects missing or oversized names", () => {
    expect(readOpenAddress("?open=item&library=lib_1&item=item_2")).toEqual({
      kind: "item", libraryId: "lib_1", itemId: "item_2",
    });
    expect(readOpenAddress("?open=item&library=lib_1")).toBeNull();
    expect(readOpenAddress("?open=item&item=item_2")).toBeNull();
    expect(readOpenAddress(`?open=item&library=${"a".repeat(1025)}&item=item_2`)).toBeNull();
    expect(readOpenAddress(`?open=title&type=movie&id=${"a".repeat(1025)}`)).toBeNull();
  });

  it.each(["open=elsewhere", "open=title&type=movie", "open=file&path=../x", ""])(
    "returns null for an unusable address: %s",
    (search) => expect(readOpenAddress(search)).toBeNull(),
  );
});

describe("withoutOpenAddress", () => {
  it("removes every address parameter and keeps the others and the hash verbatim", () => {
    const url = "https://example.test/page?keep=a%20b&open=title&type=series&id=tt2&season=1&episode=2&path=x&library=l&item=i&plus=%2B&many=one&many=two#section?open=keep";
    expect(withoutOpenAddress(url)).toBe(
      "https://example.test/page?keep=a%20b&plus=%2B&many=one&many=two#section?open=keep",
    );
  });

  it("removes the page and selection under a detail too", () => {
    expect(withoutOpenAddress("/page?keep=1&open=title&type=movie&id=t&under=lists&list=l&filter=movies#place"))
      .toBe("/page?keep=1#place");
  });

  it("does nothing when open is absent", () => {
    const url = "/page?type=movie&id=tt1#hash";
    expect(withoutOpenAddress(url)).toBe(url);
  });

  it("also cleans unknown and malformed addresses", () => {
    expect(withoutOpenAddress("/?keep=1&open=elsewhere&section=general&path=../x#hash"))
      .toBe("/?keep=1#hash");
    expect(withoutOpenAddress("/?open=file&path=one%00two&keep=%C4%8D")).toBe("/?keep=%C4%8D");
  });

  it("recognises an encoded open parameter", () => {
    expect(withoutOpenAddress("/?%6fpen=file&path=a%2Fb&keep=yes#h")).toBe("/?keep=yes#h");
  });
});

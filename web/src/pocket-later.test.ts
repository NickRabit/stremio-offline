import { describe, expect, it } from "vitest";
import type { PocketTitle } from "./pocket";
import { laterEpisode, laterShow, pocketLater, pocketLaterState } from "./pocket-later";
import type { FavoriteCatalogItem, FavoriteLibraryItem, FavoriteRemoteItem, ListItemView } from "./types";

const favoriteLibrary = (over: Partial<FavoriteLibraryItem> = {}): FavoriteLibraryItem => ({
  kind: "library",
  path: "lib_00000001/Films/Heat.mkv",
  label: "Heat",
  itemKind: "file",
  ...over,
});

const favoriteCatalog = (over: Partial<FavoriteCatalogItem> = {}): FavoriteCatalogItem => ({
  kind: "catalog",
  type: "movie",
  id: "tt0113277",
  name: "Heat",
  year: "1995",
  ...over,
});

const favoriteRemote = (over: Partial<FavoriteRemoteItem> = {}): FavoriteRemoteItem => ({
  kind: "remote",
  libraryId: "rlib_00000001",
  itemId: "movie-1",
  title: "Heat",
  provider: "jellyfin",
  libraryName: "Films",
  itemType: "movie",
  ...over,
});

const listItem = (over: Partial<ListItemView> = {}): ListItemView => ({
  type: "movie",
  id: "tt0113277",
  name: "Heat",
  year: "1995",
  addedAt: "2026-12-29T17:40:00.000Z",
  available: ["local"],
  ...over,
});

describe("pocketLater", () => {
  it("asks for one library file or one film folder by its path", () => {
    const file = favoriteLibrary();
    const folder = favoriteLibrary({
      path: "lib_00000001/Films/Heat",
      label: "Heat",
      itemKind: "folder",
      title: { type: "movie", id: "tt0113277" },
    });

    expect(pocketLater(file)).toEqual({ kind: "library", path: "lib_00000001/Films/Heat.mkv" });
    expect(pocketLater(folder)).toEqual({ kind: "library", path: "lib_00000001/Films/Heat" });
  });

  it("asks for a catalogue film without a source and keeps the year", () => {
    expect(pocketLater(favoriteCatalog())).toEqual({
      kind: "catalogue", type: "movie", id: "tt0113277", videoId: "tt0113277", title: "Heat", year: 1995, later: true,
    });
    expect(pocketLater(listItem())).toEqual({
      kind: "catalogue", type: "movie", id: "tt0113277", videoId: "tt0113277", title: "Heat", year: 1995, later: true,
    });
  });

  it("asks for a media-server film with its remote identity and no later flag", () => {
    expect(pocketLater(favoriteRemote())).toEqual({
      kind: "catalogue",
      type: "movie",
      title: "Heat",
      remote: { libraryId: "rlib_00000001", itemId: "movie-1" },
    });
  });

  it("leaves shows, episodes and folders without one film alone", () => {
    expect(pocketLater(favoriteCatalog({ type: "series", id: "tt-series", name: "Show" }))).toBeUndefined();
    expect(pocketLater(listItem({ type: "series", id: "tt-series", name: "Show" }))).toBeUndefined();
    expect(pocketLater(favoriteRemote({ itemType: "series" }))).toBeUndefined();
    expect(pocketLater(favoriteRemote({ itemType: "episode" }))).toBeUndefined();
    expect(pocketLater(favoriteLibrary({
      path: "lib_00000001/Shows/Show", label: "Show", itemKind: "folder", title: { type: "series", id: "tt-series" },
    }))).toBeUndefined();
    expect(pocketLater(favoriteLibrary({ path: "lib_00000001/Shows", label: "Shows", itemKind: "folder" }))).toBeUndefined();
  });
});

describe("pocketLaterState", () => {
  const folder = favoriteLibrary({
    path: "lib_00000001/Films/Heat", label: "Heat", itemKind: "folder", title: { type: "movie", id: "tt0113277" },
  });
  const kept = (over: Partial<PocketTitle>): PocketTitle => ({
    id: "wish", path: "lib_00000001/Films/Heat", name: "Heat", state: "waiting", received: 0, ...over,
  } as PocketTitle);

  it("offers only explicit missing episodes in favourites and lists, preserving opaque IDs and specials", () => {
    const episodeChoices = [
      { season: 2, episode: 3, videoId: "another" },
      { season: 0, episode: 1, videoId: "opaque-special" },
      { season: 1, episode: 2, videoId: "ready" },
      { season: 1, episode: 3, videoId: "waiting" },
      { season: 1, episode: 4, videoId: "" },
    ];
    const item = { type: "series" as const, id: "show", name: "Series", episodeChoices };
    const title = { titleType: "series", titleId: "show", season: 1 };
    const titles = [kept({ ...title, episode: 2, state: "ready" }), kept({ ...title, episode: 3 })];
    for (const row of [listItem(item), favoriteCatalog(item)]) {
      const show = laterShow(titles, row)!;
      expect(show.episodes.map((part) => part.videoId)).toEqual(["opaque-special", "another"]);
      expect(laterEpisode(show, "")).toBeUndefined();
      expect(laterEpisode(show, "ready")).toBeUndefined();
      expect(laterEpisode(show, "opaque-special")).toEqual({
        kind: "catalogue", type: "series", id: "show", title: "Series", season: 0, episode: 1, videoId: "opaque-special", later: true,
      });
    }
    expect(laterShow(titles, favoriteCatalog({ ...item, episodeChoices: [] }))).toBeUndefined();
    expect(laterShow(titles, favoriteRemote({ itemType: "series" }))).toBeUndefined();
  });

  it("waits with the folder itself and with the files it became", () => {
    const whole = kept({}), first = kept({ id: "a", path: "lib_00000001/Films/Heat/CD1.mkv" }), second = kept({ id: "b", path: "lib_00000001/Films/Heat/CD2.mkv" });
    expect(pocketLaterState([whole], folder)).toMatchObject({ waiting: true, titles: [whole] });
    expect(pocketLaterState([first, second], folder)).toMatchObject({ waiting: true, titles: [first, second] });
  });

  it("leaves a neighbour with a similar name alone", () => {
    expect(pocketLaterState([kept({ path: "lib_00000001/Films/Heat 2/Heat.mkv" })], folder)).toMatchObject({ waiting: false, titles: [] });
  });

  it("knows the same film from a list and opens the file that has come", () => {
    const wish = kept({ path: "", titleType: "movie", titleId: "tt0113277" });
    expect(pocketLaterState([wish], listItem())).toMatchObject({ waiting: true, titles: [wish] });
    expect(pocketLaterState([{ ...wish, state: "failed" }], listItem()).waiting).toBe(false);
    expect(pocketLaterState([kept({ path: "lib_00000001/Films/Heat/Heat.mkv", state: "ready" })], folder))
      .toMatchObject({ waiting: false, here: { path: "lib_00000001/Films/Heat/Heat.mkv", folder: false } });
  });
});

import { describe, expect, it } from "vitest";
import {
  bucketsPresent,
  browseCatalogs,
  catalogGroups,
  samePair,
  effectiveGenre,
  fallbackForBucket,
  foldText,
  genrePaused,
  isBrowsable,
  matchesQuery,
  needsSearch,
  pinnedCatalog,
  recentCatalogs,
  refOf,
  sameRef,
  requiredExtras,
  scopeGroups,
  typeBucket,
} from "./catalog-picker-model";
import type { Catalog, SearchableCatalog } from "./types";

const catalog = (
  addonKey: string,
  addonName: string,
  type: string,
  id: string,
  name?: string,
  extra?: Catalog["extra"],
  extraRequired?: unknown,
): Catalog => ({
  addonKey, addonName, type, id, name,
  ...(extra ? { extra } : {}),
  ...(extraRequired === undefined ? {} : { extraRequired }),
}) as Catalog;

const searchable = (addonKey: string, addonName: string, globalSearch: boolean, type: string, id: string, name: string): SearchableCatalog =>
  ({ addonKey, addonName, globalSearch, type, id, name });

describe("catalog picker model text", () => {
  it("folds diacritics and matches every query word", () => {
    expect(foldText("ČSFD")).toBe("csfd");
    expect(matchesQuery("ČSFD: Startuje na VOD", "csfd vod")).toBe(true);
    expect(matchesQuery("CZ Dabing · Netflix", "netf")).toBe(true);
    expect(matchesQuery("anything", "  ")).toBe(true);
  });
});

describe("catalogGroups", () => {
  const catalogs = [
    catalog("cinemeta", "Cinemeta", "movie", "top", "Top"),
    catalog("cinemeta", "Cinemeta", "series", "top", "Top"),
    catalog("cinemeta", "Cinemeta", "series", "last-videos", "Last videos", [{ name: "lastVideosIds", isRequired: true }]),
    catalog("cinemeta", "Cinemeta", "series", "fresh", "Fresh"),
    catalog("archive", "Archive", "movie", "classics", "Classics"),
    catalog("hidden", "Hidden addon", "movie", "secret", "Secret"),
  ];

  it("merges shared ids, omits unbrowsable catalogs and lists only the tab's type while browsing", () => {
    const groups = catalogGroups(catalogs, { bucket: "movie", query: "", hiddenAddons: [], includeHidden: false });
    const cinemeta = groups.find((group) => group.addonKey === "cinemeta")!;
    expect(cinemeta.rows.map((row) => [row.name, row.ref.type, row.otherType])).toEqual([
      ["Top", "movie", false],
    ]);
    expect(cinemeta.notBrowsable).toBe(1);
    expect(cinemeta.countInBucket).toBe(1);
  });

  it("finds other types while searching, last and one row per type", () => {
    const groups = catalogGroups(catalogs, { bucket: "movie", query: "fresh", hiddenAddons: [], includeHidden: false });
    const cinemeta = groups.find((group) => group.addonKey === "cinemeta")!;
    expect(cinemeta.rows.map((row) => [row.name, row.ref.type, row.otherType])).toEqual([
      ["Fresh", "series", true],
    ]);
    const paired = [catalog("a", "A", "movie", "nf", "Netflix"), catalog("a", "A", "series", "nf", "Netflix"), catalog("a", "A", "anime", "an", "Anime")];
    const other = catalogGroups(paired, { bucket: "other", query: "netf", hiddenAddons: [], includeHidden: false });
    expect(other[0]?.rows.map((row) => row.ref.type)).toEqual(["movie", "series"]);
  });

  it("drops an addon with nothing of the tab's type while browsing", () => {
    const paired = [catalog("a", "A", "movie", "nf", "Netflix"), catalog("b", "B", "anime", "an", "Anime")];
    expect(catalogGroups(paired, { bucket: "other", query: "", hiddenAddons: [], includeHidden: false })
      .map((group) => group.addonKey)).toEqual(["b"]);
  });

  it("finds the kinds All does not mix when searching from the All tab", () => {
    const mixed = browseCatalogs([catalog("a", "A", "movie", "nf", "Netflix"), catalog("a", "A", "series", "nf", "Netflix"), catalog("k", "Kitsu", "anime", "trend", "Trending anime")]);
    expect(catalogGroups(mixed, { bucket: "all", query: "", hiddenAddons: [], includeHidden: false }).map((group) => group.addonKey)).toEqual(["a"]);
    const found = catalogGroups(mixed, { bucket: "all", query: "anime", hiddenAddons: [], includeHidden: false });
    expect(found.map((group) => [group.addonKey, group.rows.map((row) => [row.ref.type, row.otherType])])).toEqual([["k", [["anime", true]]]]);
  });

  it("keeps one recent chip per list across its types, in the type used last", () => {
    const raw = [catalog("a", "A", "movie", "nf", "Netflix"), catalog("a", "A", "series", "nf", "Netflix"), catalog("a", "A", "movie", "box", "Box office")];
    const mixed = browseCatalogs(raw);
    const recent = [
      { addonKey: "a", type: "series", id: "nf" },
      { addonKey: "a", type: "movie", id: "nf", combined: true as const },
      { addonKey: "a", type: "movie", id: "nf" },
      { addonKey: "a", type: "movie", id: "box" },
    ];
    expect(recentCatalogs(mixed, recent, 3).map((item) => [item.id, item.type, Boolean(refOf(item).combined)]))
      .toEqual([["nf", "series", false], ["box", "movie", false]]);
  });

  it("marks a single-type catalogue in the All tab", () => {
    const mixed = browseCatalogs([catalog("a", "A", "movie", "nf", "Netflix"), catalog("a", "A", "series", "nf", "Netflix"), catalog("a", "A", "movie", "box", "Box office")]);
    const rows = catalogGroups(mixed, { bucket: "all", query: "", hiddenAddons: [], includeHidden: false })[0]!.rows;
    expect(rows.map((row) => [row.name, row.onlyType])).toEqual([["Netflix", undefined], ["Box office", "movie"]]);
  });

  it("keeps distinct custom types sharing a catalog id selectable", () => {
    const catalogs = ["channel", "tv"].map((type) => catalog("live", "Live", type, "popular", "Popular"));
    const groups = catalogGroups(catalogs, { bucket: "other", query: "", hiddenAddons: [], includeHidden: false });
    expect(groups[0]?.rows.map((row) => row.ref.type)).toEqual(["channel", "tv"]);
  });

  it("shows hidden addons for a query or when included, and preserves addon order", () => {
    const withoutHidden = catalogGroups(catalogs, { bucket: "movie", query: "", hiddenAddons: ["hidden"], includeHidden: false });
    expect(withoutHidden.map((group) => group.addonKey)).toEqual(["cinemeta", "archive"]);

    const withHidden = catalogGroups(catalogs, { bucket: "movie", query: "", hiddenAddons: ["hidden"], includeHidden: true });
    expect(withHidden.map((group) => group.addonKey)).toEqual(["cinemeta", "archive", "hidden"]);
    expect(withHidden.at(-1)?.hidden).toBe(true);

    const found = catalogGroups(catalogs, { bucket: "movie", query: "secret", hiddenAddons: ["hidden"], includeHidden: false });
    expect(found).toHaveLength(1);
    expect(found[0]?.hidden).toBe(true);
  });
});

describe("samePair", () => {
  it("links one catalogue across its types and the mixed entry, never two catalogues", () => {
    const raw = [catalog("a", "A", "movie", "nf", "Netflix"), catalog("a", "A", "series", "nf", "Netflix"), catalog("a", "A", "movie", "box", "Box office")];
    const [mixed] = browseCatalogs(raw);
    expect(samePair(raw[0]!, raw[1]!)).toBe(true);
    expect(samePair(mixed!, raw[1]!)).toBe(true);
    expect(samePair(raw[0]!, raw[2]!)).toBe(false);
    expect(samePair(raw[0]!, catalog("b", "B", "movie", "nf", "Netflix"))).toBe(false);
  });
});

describe("catalog capabilities", () => {
  it("recognises required search and genre extras", () => {
    expect(isBrowsable(catalog("a", "A", "movie", "search", "Search", [{ name: "search", isRequired: true }]))).toBe(true);
    expect(isBrowsable(catalog("a", "A", "movie", "genre", "Genre", [{ name: "genre", isRequired: true, options: ["Drama"] }]))).toBe(true);
    expect(isBrowsable(catalog("a", "A", "movie", "genre", "Genre", [{ name: "genre", isRequired: true }]))).toBe(false);
    expect(isBrowsable(catalog("a", "A", "series", "videos", "Videos", undefined, ["lastVideosIds"]))).toBe(false);
    expect(needsSearch(catalog("a", "A", "movie", "search", "Search", [{ name: "search", isRequired: true }]))).toBe(true);
  });

  it("marks catalogues that require an extra other than search, skip or genre as pinned", () => {
    expect(pinnedCatalog(catalog("a", "A", "movie", "studio", "Studio", [{ name: "studio", isRequired: true }]))).toBe(true);
    expect(pinnedCatalog(catalog("a", "A", "movie", "studio", "Studio", undefined, ["studio"]))).toBe(true);
    expect(pinnedCatalog(catalog("a", "A", "movie", "top", "Top", [
      { name: "search", isRequired: true },
      { name: "genre", isRequired: true },
      { name: "skip", isRequired: true },
    ]))).toBe(false);
  });

  it("identifies movie, series and other buckets and bucket presence", () => {
    expect(typeBucket("movie")).toBe("movie");
    expect(typeBucket("series")).toBe("series");
    expect(typeBucket("channel")).toBe("other");
    expect(bucketsPresent([
      catalog("a", "A", "series", "s"),
      catalog("a", "A", "movie", "m"),
      catalog("a", "A", "channel", "c"),
    ])).toEqual(["movie", "series", "other"]);
  });

  it("keeps a chosen genre when offered, falls back for required genre and pauses stale values", () => {
    const optional = catalog("a", "A", "movie", "id", "Name", [{ name: "genre", options: ["Action", "Drama"] }]);
    const required = catalog("a", "A", "movie", "id", "Name", [{ name: "genre", isRequired: true, options: ["Comedy", "Drama"] }]);
    expect(effectiveGenre(optional, "Drama")).toBe("Drama");
    expect(effectiveGenre(required, "Action")).toBe("Comedy");
    expect(effectiveGenre(optional, "Missing")).toBe("");
    expect(genrePaused(optional, "Missing")).toBe(true);
    expect(genrePaused(required, "Missing")).toBe(false);
    expect(genrePaused(optional, "Action")).toBe(false);
  });

  it("collects required extras once", () => {
    const value = catalog("a", "A", "movie", "id", "Name",
      [{ name: "genre", isRequired: true }, { name: "search", isRequired: true }], ["search", "skip"]);
    expect(requiredExtras(value)).toEqual(["genre", "search", "skip"]);
  });
});

describe("catalog choices", () => {
  const current = { addonKey: "cinemeta", type: "movie", id: "top" };

  it("prefers the same id in another bucket before an ordinary fallback", () => {
    const catalogs = [
      catalog("cinemeta", "Cinemeta", "movie", "top", "Top"),
      catalog("cinemeta", "Cinemeta", "series", "top", "Top"),
    ];
    expect(fallbackForBucket(catalogs, current, "series", [])).toEqual({
      ref: { addonKey: "cinemeta", type: "series", id: "top" },
      sameId: true,
    });
  });

  it("switches between the halves of one catalogue that have different ids", () => {
    const catalogs = browseCatalogs([
      catalog("a", "A", "movie", "other", "Other"),
      catalog("a", "A", "series", "other-series", "Other series"),
      catalog("a", "A", "movie", "service", "Service"),
      catalog("a", "A", "series", "service-series", "Service"),
    ]);
    const films = { addonKey: "a", type: "movie", id: "service" };
    const series = { addonKey: "a", type: "series", id: "service-series" };
    expect(fallbackForBucket(catalogs, films, "series", [])).toEqual({ ref: series, sameId: true });
    expect(fallbackForBucket(catalogs, series, "movie", [])).toEqual({ ref: films, sameId: true });
    const found = (ref: ReturnType<typeof refOf>) => catalogs.find((item) => sameRef(refOf(item), ref))!;
    expect(samePair(found(films), found(series))).toBe(true);
    expect(samePair(found(films), found({ ...series, id: "other-series" }))).toBe(false);
    expect(recentCatalogs(catalogs, [series, films], 5)).toEqual([found(series)]);
  });

  it("walks the current addon and then other non-hidden addons without choosing search", () => {
    const catalogs = [
      catalog("other", "Other", "movie", "other", "Other"),
      catalog("cinemeta", "Cinemeta", "series", "search", "Search", [{ name: "search", isRequired: true }]),
      catalog("cinemeta", "Cinemeta", "series", "first", "First"),
      catalog("hidden", "Hidden", "series", "hidden", "Hidden"),
      catalog("later", "Later", "series", "later", "Later"),
    ];
    expect(fallbackForBucket(catalogs, current, "series", ["hidden"])?.ref).toEqual({
      addonKey: "cinemeta", type: "series", id: "first",
    });
    expect(fallbackForBucket(catalogs.filter((item) => item.id !== "first"), current, "series", ["hidden"])?.ref).toEqual({
      addonKey: "later", type: "series", id: "later",
    });
    expect(fallbackForBucket(catalogs.filter((item) => item.id === "search"), current, "series", [])).toBeNull();
  });

  it("drops missing and unbrowsable recent catalogs and respects the limit", () => {
    const catalogs = [
      catalog("a", "A", "movie", "one", "One"),
      catalog("a", "A", "movie", "two", "Two", [{ name: "channelIds", isRequired: true }]),
      catalog("a", "A", "movie", "three", "Three"),
    ];
    expect(recentCatalogs(catalogs, [
      refOf(catalogs[0]!),
      refOf(catalogs[1]!),
      { addonKey: "a", type: "movie", id: "missing" },
      refOf(catalogs[2]!),
    ], 2).map((item) => item.name)).toEqual(["One", "Three"]);
  });
});

describe("scopeGroups", () => {
  const rows = [
    searchable("cinemeta", "Cinemeta", true, "movie", "top", "Top movies"),
    searchable("cinemeta", "Cinemeta", true, "series", "top", "Top series"),
    searchable("manual", "Manual", false, "movie", "films", "Films"),
  ];

  it("groups by addon in order and filters by type and query", () => {
    const all = scopeGroups(rows, { query: "", type: "" });
    expect(all.map((group) => group.addonKey)).toEqual(["cinemeta", "manual"]);
    expect(all[0]?.addonValue).toBe("addon:cinemeta");
    expect(all[0]?.rows.map((row) => row.value)).toEqual([
      "catalog:cinemeta:movie:top",
      "catalog:cinemeta:series:top",
    ]);
    expect(scopeGroups(rows, { query: "", type: "series" }).map((group) => group.addonKey)).toEqual(["cinemeta"]);
    expect(scopeGroups(rows, { query: "manual films", type: "" }).map((group) => group.addonKey)).toEqual(["manual"]);
  });
});

import { beforeEach, describe, expect, it } from "vitest";
import {
  HOME_FILTER_GENRES,
  homeFilterDraft,
  homeFilterGenreOptions,
  homeFilterProblem,
  homeFilterLibraries,
  homeFilterPayload,
  homeFilterWithType,
} from "./home-filter";
import { setLocale } from "./i18n";

beforeEach(() => setLocale("en"));

describe("home filters", () => {
  it("offers the film and series genre lists", () => {
    expect(HOME_FILTER_GENRES.movie).toEqual([
      "action", "adventure", "animation", "comedy", "crime", "documentary", "drama", "family", "fantasy",
      "history", "horror", "music", "mystery", "romance", "scifi", "tvMovie", "thriller", "war", "western",
    ]);
    expect(HOME_FILTER_GENRES.series).toEqual([
      "actionAdventure", "animation", "comedy", "crime", "documentary", "drama", "family", "kids",
      "mystery", "news", "reality", "scifiFantasy", "soap", "talk", "warPolitics", "western",
    ]);
    expect(homeFilterGenreOptions("movie").map((genre) => genre.key).slice(0, 4))
      .toEqual(["action", "adventure", "animation", "comedy"]);
    expect(homeFilterGenreOptions("series").find((genre) => genre.key === "scifiFantasy")?.label)
      .toBe("Sci-Fi & Fantasy");
  });

  it("offers libraries that take the chosen type", () => {
    const libraries = [
      { id: "all", name: "Everything" },
      { id: "films", name: "Films", type: "movie" },
      { id: "shows", name: "Shows", type: "series" },
      { id: "mixed", name: "Mixed", type: "mixed" },
    ];
    expect(homeFilterLibraries(libraries, "movie").map((library) => library.id)).toEqual(["all", "films", "mixed"]);
    expect(homeFilterLibraries(libraries, "series").map((library) => library.id)).toEqual(["all", "shows", "mixed"]);
  });

  it("drops genres the other type does not offer and clears the film length for series", () => {
    const draft = {
      ...homeFilterDraft(),
      type: "movie" as const,
      genres: ["action", "animation", "western"],
      maxMinutes: "90",
    };
    const series = homeFilterWithType(draft, "series", []);
    expect(series.type).toBe("series");
    expect(series.genres).toEqual(["animation", "western"]);
    expect(series.maxMinutes).toBe("");
    expect(homeFilterWithType(series, "series", [])).toBe(series);
  });

  it("unticks libraries the other type does not offer, so a series filter never keeps a films library", () => {
    const libraries = [
      { id: "films", name: "Films", type: "movie" },
      { id: "shows", name: "Shows", type: "series" },
      { id: "mixed", name: "Mixed", type: "mixed" },
    ];
    const draft = { ...homeFilterDraft(), type: "movie" as const, libraries: ["films", "mixed"] };
    expect(homeFilterWithType(draft, "series", libraries).libraries).toEqual(["mixed"]);
    expect(homeFilterWithType({ ...draft, libraries: ["films"] }, "series", libraries).libraries).toEqual([]);
  });

  it("rejects a blank name, out-of-range numbers and a reversed year range", () => {
    const base = { ...homeFilterDraft(), name: "Short films" };
    expect(homeFilterProblem(base)).toBe(null);
    expect(homeFilterProblem({ ...base, name: "   " })).toBe("rules.needName");
    expect(homeFilterProblem({ ...base, maxMinutes: "0" })).toBe("settings.homeFilterBadMinutes");
    expect(homeFilterProblem({ ...base, maxMinutes: "601" })).toBe("settings.homeFilterBadMinutes");
    expect(homeFilterProblem({ ...base, maxMinutes: "1.5" })).toBe("settings.homeFilterBadMinutes");
    expect(homeFilterProblem({ ...base, maxMinutes: "600" })).toBe(null);
    expect(homeFilterProblem({ ...base, yearFrom: "1869" })).toBe("settings.homeFilterBadYear");
    expect(homeFilterProblem({ ...base, yearTo: "2101" })).toBe("settings.homeFilterBadYear");
    expect(homeFilterProblem({ ...base, yearFrom: "2025", yearTo: "2024" })).toBe("settings.homeFilterYearsReversed");
    expect(homeFilterProblem({ ...base, yearFrom: "2024", yearTo: "2025" })).toBe(null);
  });

  it("trims the payload and leaves empty numbers out", () => {
    const payload = homeFilterPayload({
      ...homeFilterDraft(),
      name: "  Short films  ",
      maxMinutes: "100",
      yearFrom: "1990",
    });
    expect(payload).toEqual({
      name: "Short films",
      type: "movie",
      libraries: [],
      genres: [],
      watched: "any",
      sort: "added",
      maxMinutes: 100,
      yearFrom: 1990,
    });
  });
});

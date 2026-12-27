import { describe, expect, it } from "vitest";
import { catalogueBulkRequest, heldEpisodes } from "./catalogue-bulk";

describe("catalogueBulkRequest", () => {
  it("keeps a season scope and the catalogue's episode facts", () => {
    expect(catalogueBulkRequest({
      scope: "season",
      season: 2,
      title: "Show",
      media: { id: "tt1", metaType: "series" },
      videos: [
        { id: " tt1:2:1 ", season: 2, episode: 1, name: "Return", released: "2020-02-01" },
        { id: " ", season: 2, episode: 2 },
        { season: 2, episode: 3 },
      ],
    })).toEqual({
      scope: "season",
      season: 2,
      title: "Show",
      media: { id: "tt1", metaType: "series" },
      episodes: [{ id: "tt1:2:1", season: 2, episode: 1, title: "Return", released: "2020-02-01" }],
    });
  });

  it("leaves the season out of a whole-series request", () => {
    expect(catalogueBulkRequest({
      scope: "series",
      season: 2,
      title: "Show",
      media: {},
      videos: [{ id: "one", season: 1, episode: 2 }],
    })).toEqual({
      scope: "series",
      title: "Show",
      media: {},
      episodes: [{ id: "one", season: 1, episode: 2 }],
    });
  });
});

describe("heldEpisodes", () => {
  const numbers = (path: string, season: number | null = null, episode: number | null = null) =>
    [...new Set(heldEpisodes([{ path, season, episode }]).map((held) => `${held.season}:${held.episode}`))];

  it("counts every episode of a file that holds several", () => {
    expect(numbers("lib/Show/Show S01E01E02.mkv")).toEqual(["1:1", "1:2"]);
    expect(numbers("lib/Show/Show S01E01-E03.mkv", 1, 1)).toEqual(["1:1", "1:2", "1:3"]);
    expect(numbers("lib/Show/Show.S01E01-S01E03.1080p.mkv")).toEqual(["1:1", "1:2", "1:3"]);
    expect(numbers("lib/Show/Show S01E01-02.mkv")).toEqual(["1:1", "1:2"]);
    expect(numbers("lib/Show/Show.S02E01.E14.1080p.mkv")).toEqual(["2:1", "2:14"]);
  });

  it("takes one episode from an ordinary name and none from a file without a number", () => {
    expect(numbers("lib/Show/Show S01E04 1080p x264.mkv", 1, 4)).toEqual(["1:4"]);
    expect(numbers("lib/Show/Show.S01E04-1080p.E-AC-3.mkv", 1, 4)).toEqual(["1:4"]);
    expect(numbers("lib/Show/Show S01E04-10bit.mkv", 1, 4)).toEqual(["1:4"]);
    expect(numbers("lib/Show/Extras.mkv")).toEqual([]);
  });
});

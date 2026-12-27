import { describe, expect, it } from "vitest";
import { catalogueBulkRequest } from "./catalogue-bulk";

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

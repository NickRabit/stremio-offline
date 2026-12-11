import { describe, expect, it } from "vitest";
import type { WatchedTitleAnswer } from "./types";
import { episodeWatched, filmWatched } from "./watch-history";

const series = (over: Partial<Extract<WatchedTitleAnswer, { enabled: true; type: "series" }>> = {}): WatchedTitleAnswer => ({
  enabled: true,
  type: "series",
  id: "tt1",
  episodes: [],
  ...over,
});

describe("episodeWatched", () => {
  it("uses the listed episode's state ahead of the floor", () => {
    const answer = series({
      floor: { season: 1, episode: 5 },
      episodes: [
        { season: 1, episode: 2, watched: true, plays: 1, source: "row" },
        { season: 1, episode: 3, watched: false, plays: 1, source: "row" },
      ],
    });
    expect(episodeWatched(answer, 1, 2)).toBe(true);
    expect(episodeWatched(answer, 1, 3)).toBe(false);
  });

  it("lets the floor cover an episode with no listed row", () => {
    const answer = series({ floor: { season: 1, episode: 5 } });
    expect(episodeWatched(answer, 1, 5)).toBe(true);
    expect(episodeWatched(answer, 1, 6)).toBe(false);
  });

  it("lets a season-0 floor cover only specials", () => {
    const answer = series({ floor: { season: 0, episode: 2 } });
    expect(episodeWatched(answer, 0, 1)).toBe(true);
    expect(episodeWatched(answer, 1, 1)).toBe(false);
  });
});

describe("filmWatched", () => {
  it("reads the film's watched flag and ignores a series answer", () => {
    expect(filmWatched({ enabled: true, type: "movie", id: "tt2", watched: true, plays: 2 })).toBe(true);
    expect(filmWatched({ enabled: true, type: "movie", id: "tt2", watched: false, plays: 0 })).toBe(false);
    expect(filmWatched(series())).toBe(false);
  });
});

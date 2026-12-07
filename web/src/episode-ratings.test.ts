import { describe, expect, it } from "vitest";
import { matchSeasonRatings, type RatingCandidate } from "./episode-ratings";
import type { SeasonRatings } from "./types";

const rating = (episode: number, airDate: string | null, tmdbEpisodeId: number, value: number, votes = 100) =>
  ({ episode, airDate, tmdbEpisodeId, rating: value, votes });

const answer = (
  episodes: SeasonRatings["episodes"],
  seasonAirDates: SeasonRatings["seasonAirDates"],
  episodeNumbers: number[],
): SeasonRatings => ({ episodes, seasonAirDates, episodeNumbers });

const candidate = (key: string, episode: number, released?: string, tmdbEpisodeId?: number): RatingCandidate => ({
  key,
  episode,
  ...(released === undefined ? {} : { released }),
  ...(tmdbEpisodeId === undefined ? {} : { tmdbEpisodeId }),
});

describe("matchSeasonRatings", () => {
  it("confirms a unique date within two days and keeps the one-decimal rating", () => {
    const result = matchSeasonRatings(
      [candidate("first", 1, "2026-01-12")],
      answer(
        [rating(1, "2026-01-10", 101, 8.4, 321)],
        [{ episode: 1, airDate: "2026-01-10" }, { episode: 2, airDate: "2026-02-20" }],
        [1, 2],
      ),
    );

    expect(result).toEqual(new Map([["first", { rating: 8.4, votes: 321 }]]));
  });

  it("drops a pairing whose dates differ by three days", () => {
    const result = matchSeasonRatings(
      [
        candidate("one", 1, "2026-01-01"),
        candidate("two", 2, "2026-01-05"),
        candidate("three", 3, "2026-01-10"),
      ],
      answer(
        [
          rating(1, "2026-01-01", 101, 8.1),
          rating(2, "2026-01-06", 102, 8.2),
          rating(3, "2026-01-13", 103, 8.3),
        ],
        [
          { episode: 1, airDate: "2026-01-01" },
          { episode: 2, airDate: "2026-01-06" },
          { episode: 3, airDate: "2026-01-13" },
        ],
        [1, 2, 3, 4],
      ),
    );

    expect([...result.keys()]).toEqual(["one", "two"]);
  });

  it("drops an episode with a missing date on either side when there is no id", () => {
    const result = matchSeasonRatings(
      [
        candidate("missing tmdb date", 1, "2026-01-01"),
        candidate("missing addon date", 2),
        candidate("three", 3, "2026-01-10"),
        candidate("four", 4, "2026-01-15"),
      ],
      answer(
        [
          rating(1, null, 101, 7.1),
          rating(2, "2026-01-05", 102, 7.2),
          rating(3, "2026-01-10", 103, 7.3),
          rating(4, "2026-01-15", 104, 7.4),
        ],
        [
          { episode: 2, airDate: "2026-01-05" },
          { episode: 3, airDate: "2026-01-10" },
          { episode: 4, airDate: "2026-01-15" },
        ],
        [1, 2, 3, 4, 5],
      ),
    );

    expect([...result.keys()]).toEqual(["three", "four"]);
  });

  it("requires an episode id for same-day episodes and rejects a conflicting id", () => {
    const episodes = [
      rating(1, "2026-01-01", 101, 8.1),
      rating(2, "2026-01-01", 102, 8.2),
    ];
    const seasonAirDates = [
      { episode: 1, airDate: "2026-01-01" },
      { episode: 2, airDate: "2026-01-01" },
    ];
    const season = answer(episodes, seasonAirDates, [1, 2, 3]);

    expect(matchSeasonRatings([
      candidate("one", 1, "2026-01-01"),
      candidate("two", 2, "2026-01-01"),
    ], season)).toEqual(new Map());
    expect(matchSeasonRatings([
      candidate("one", 1, "2026-01-01", 101),
      candidate("two", 2, "2026-01-01", 102),
    ], season)).toEqual(new Map([
      ["one", { rating: 8.1, votes: 100 }],
      ["two", { rating: 8.2, votes: 100 }],
    ]));
    expect(matchSeasonRatings([
      candidate("one", 1, "2026-01-01", 999),
      candidate("two", 2, "2026-01-01"),
    ], season)).toEqual(new Map());
  });

  it("confirms a whole season by shape and falls back when the counts differ", () => {
    const eight = Array.from({ length: 8 }, (_, index) => index + 1);
    const whole = answer(
      eight.map((episode) => rating(episode, "2026-01-01", 100 + episode, 8 + episode / 10)),
      eight.map((episode) => ({ episode, airDate: "2026-01-01" })),
      eight,
    );
    const candidates = eight.map((episode) => candidate(`episode-${episode}`, episode, "2026-01-01"));

    expect(matchSeasonRatings(candidates, whole).size).toBe(8);
    expect(matchSeasonRatings([...candidates, candidate("episode-9", 9, "2026-01-01")], whole)).toEqual(new Map());
  });

  it("does not treat equal episode numbers as a whole season when one dated pair is five days apart", () => {
    const episodes = [1, 2, 3, 4];
    const season = answer(
      episodes.map((episode) => rating(episode, episode === 4 ? "2026-01-06" : "2026-01-01", 100 + episode, 8 + episode / 10)),
      episodes.map((episode) => ({ episode, airDate: episode === 4 ? "2026-01-06" : "2026-01-01" })),
      episodes,
    );

    expect(matchSeasonRatings(
      episodes.map((episode) => candidate(`episode-${episode}`, episode, "2026-01-01")),
      season,
    )).toEqual(new Map());
  });

  it("drops only the episode shifted by five days when the rest are weekly", () => {
    const episodes = [1, 2, 3, 4];
    const dates = ["2026-01-01", "2026-01-08", "2026-01-15", "2026-01-22"];
    const tmdbDates = ["2026-01-01", "2026-01-08", "2026-01-15", "2026-01-27"];
    const result = matchSeasonRatings(
      episodes.map((episode) => candidate(`episode-${episode}`, episode, dates[episode - 1])),
      answer(
        episodes.map((episode) => rating(episode, tmdbDates[episode - 1], 100 + episode, 8 + episode / 10)),
        episodes.map((episode) => ({ episode, airDate: tmdbDates[episode - 1] })),
        episodes,
      ),
    );

    expect([...result.keys()]).toEqual(["episode-1", "episode-2", "episode-3"]);
  });

  it("hides the whole season when more than half of the number matches fail", () => {
    const season = answer(
      [
        rating(1, "2026-01-01", 11, 8.1),
        rating(2, "2026-01-01", 21, 8.2),
        rating(3, "2026-01-01", 31, 8.3),
      ],
      [1, 2, 3].map((episode) => ({ episode, airDate: "2026-01-01" })),
      [1, 2, 3],
    );

    expect(matchSeasonRatings([
      candidate("one", 1, "2026-01-01", 11),
      candidate("two", 2, "2026-01-01", 22),
      candidate("three", 3, "2026-01-01", 33),
    ], season)).toEqual(new Map());
  });

  it("matches a season 0 special by its unique date", () => {
    const result = matchSeasonRatings(
      [candidate("special", 1, "2026-01-01")],
      answer(
        [rating(1, "2026-01-01", 101, 9.1)],
        [{ episode: 1, airDate: "2026-01-01" }, { episode: 2, airDate: "2026-01-10" }],
        [1, 2],
      ),
    );

    expect(result.get("special")).toEqual({ rating: 9.1, votes: 100 });
  });

  it("reads only the calendar date from an ISO release timestamp", () => {
    const result = matchSeasonRatings(
      [candidate("iso", 1, "2008-03-10T05:00:00.000Z")],
      answer(
        [rating(1, "2008-03-10", 101, 8.7)],
        [{ episode: 1, airDate: "2008-03-10" }, { episode: 2, airDate: "2008-03-20" }],
        [1, 2],
      ),
    );

    expect(result.get("iso")).toEqual({ rating: 8.7, votes: 100 });
  });
});

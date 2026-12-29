import { describe, expect, it } from "vitest";
import { chosenUnits, fillTrip, sizeOf, tripRows, tripStanding, tripSum, type Trip, type TripItem, type TripOffer } from "./trip";
import type { SourceProfile } from "./types";

const GB = 1_000_000_000;
const episode = (number: number, more = {}) => ({ season: 1, episode: number, videoId: `tt5:1:${number}`, minutes: 60, size: GB, path: `shows/${number}.mkv`, ...more });
const film = (id: string, more = {}) => ({ type: "movie" as const, id, ids: [id], title: id, minutes: 120, size: 4 * GB, path: `films/${id}.mkv`, ...more });
const offer: TripOffer = {
  profile: { profileId: "best", revision: 3 },
  titles: [
    { type: "series", id: "tt5", ids: ["tt5", "tmdb:5"], title: "Show", episodes: [1, 2, 3, 4, 5].map((number) => episode(number)) },
    film("tt1"), film("tt2", { size: 30 * GB }), film("tt3"),
  ],
};
const none = () => false;
const counts = (minutes: number, bytes: number, from = offer) => Object.fromEntries(fillTrip(tripRows(from, undefined, null, none), minutes, bytes));
const profile = (constraints: object, sizeLimits?: object) => ({ policy: { constraints }, sizeLimits }) as unknown as SourceProfile;

describe("the choice for a trip", () => {
  it("goes from the top, takes three episodes of a show at first and stops when the hours are full", () => {
    expect(counts(300, 100 * GB)).toEqual({ "series:tt5": 3, "movie:tt1": 1, "movie:tt2": 0, "movie:tt3": 0 });
  });
  it("skips what does not fit and gives the hours that are left to the rest of the show", () => {
    expect(counts(1_000, 20 * GB)).toEqual({ "series:tt5": 5, "movie:tt1": 1, "movie:tt2": 0, "movie:tt3": 1 });
  });
  it("takes nothing without hours or room", () => {
    expect(Object.values(counts(0, 100 * GB)).some(Boolean)).toBe(false);
    expect(Object.values(counts(300, 0)).some(Boolean)).toBe(false);
  });
});

describe("what can be packed", () => {
  it("asks for the file of the library as it is and for the rest by the rules", () => {
    const rows = tripRows({ ...offer, titles: [film("tt1"), film("tt4", { path: undefined, size: undefined, year: 1999 })] }, undefined, null, none);
    expect(rows.map((row) => row.units[0]!.request.request)).toEqual([
      { kind: "library", path: "films/tt1.mkv" },
      { kind: "catalogue", type: "movie", id: "tt4", ids: ["tt4"], videoId: "tt4", title: "tt4", year: 1999, profile: offer.profile },
    ]);
    expect(rows.map((row) => row.units[0]!.guessed)).toEqual([false, true]);
  });
  it("leaves out what no rules can find, and episodes after a missing one", () => {
    const titles = [film("tt4", { path: undefined }), { ...offer.titles[0]!, episodes: [episode(1), episode(2, { path: undefined }), episode(3)] }];
    const rows = tripRows({ titles }, undefined, null, none);
    expect(rows.map((row) => row.units.length)).toEqual([1]);
    expect(tripRows({ titles: [{ ...offer.titles[0]!, episodes: [episode(1, { path: undefined }), episode(2)] }] }, undefined, null, none)).toEqual([]);
  });
  it("counts a file with two episodes once, before and after it came", () => {
    const [row] = tripRows({ titles: [{ ...offer.titles[0]!, episodes: [episode(1, { path: "one" }), episode(2, { path: "one" }), episode(3)] }] }, undefined, null, none);
    expect(row!.units.map((unit) => unit.bytes)).toEqual([GB, 0, GB]);
    const item = (number: number): TripItem => ({ type: "series", id: "tt5", title: "Show", season: 1, episode: number, minutes: 60, state: "ready", size: GB, own: true, download: "a" });
    expect(tripSum({ bytes: 9 * GB, items: [item(1), item(2)] })).toEqual({ minutes: 120, bytes: GB });
  });
  it("counts what is here to the hours only and leaves out what is packed under any id", () => {
    const trip: Trip = { bytes: GB, items: [{ type: "series", id: "tmdb:5", title: "Show", season: 1, episode: 1, state: "ready" }] };
    const rows = tripRows(offer, undefined, trip, (title) => title.id === "tt1");
    expect(rows[0]!.units.map((unit) => unit.request.episode)).toEqual([2, 3, 4, 5]);
    expect(rows[1]!.units[0]).toMatchObject({ bytes: 0, minutes: 120, here: true });
    expect(chosenUnits(rows, new Map([["series:tt5", 2]])).map((unit) => unit.key)).toEqual(["series:tt5:1:2", "series:tt5:1:3"]);
  });
  it("guesses a size from the minutes and the rules, within their limits", () => {
    expect(sizeOf("movie", { size: 5 }, undefined)).toBe(5);
    const small = sizeOf("movie", { minutes: 100 }, profile({ heightPixels: { max: 720 } })), big = sizeOf("movie", { minutes: 100 }, profile({}));
    expect(small).toBeLessThan(big);
    expect(sizeOf("movie", {}, profile({ bytes: { max: GB } }))).toBe(GB);
    expect(sizeOf("series", { minutes: 1 }, profile({}, { episodeMinBytes: GB, movieBytes: 9 * GB }))).toBe(GB);
  });
});

describe("how a trip stands", () => {
  const item = (state: TripItem["state"], more = {}): TripItem => ({ type: "movie", id: state, title: state, state, ...more });
  const day = Date.parse("2027-01-10T12:00:00");
  it("is ready only with every title here and an app that opens until the end of the last day", () => {
    const items = [item("ready"), item("ready")];
    expect(tripStanding({ bytes: 1, until: "2027-01-20", opensUntil: "always", items }, day)).toEqual({ ready: 2, failed: 0, all: true, over: false, app: "safe" });
    expect(tripStanding({ bytes: 1, until: "2027-01-20", opensUntil: "2027-01-20T10:00:00.000Z", items }, day).app).toBe("ends");
    expect(tripStanding({ bytes: 1, until: "2027-01-20", items }, day).app).toBe("unknown");
    expect(tripStanding({ bytes: 1, items }, day).app).toBe("none");
    expect(tripStanding({ bytes: 1, items: [item("ready"), item("failed")] }, day)).toMatchObject({ ready: 1, failed: 1, all: false });
    expect(tripStanding({ bytes: 1, items: [] }, day).all).toBe(false);
  });
  it("is over after the day of the return, not on it", () => {
    expect(tripStanding({ bytes: 1, until: "2027-01-10", items: [] }, day).over).toBe(false);
    expect(tripStanding({ bytes: 1, until: "2027-01-09", items: [] }, day).over).toBe(true);
  });
  it("counts the bytes of what it brought itself", () => {
    expect(tripSum({ bytes: 1, items: [item("ready", { size: 5, own: true, minutes: 90 }), item("ready", { size: 7, own: false }), item("failed", { size: 9, own: true })] })).toEqual({ minutes: 290, bytes: 5 });
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearSeasonRatingsCache } from "./episode-ratings";
import { setLocale } from "./i18n";
import { LocalEpisodePicker, localEpisode } from "./LocalEpisodePicker";
import { episodeFacts } from "./season-facts";
import type { BrowseFile, Video } from "./types";

const file = (season: number, episode: number, over: Partial<BrowseFile> = {}): BrowseFile => ({
  path: `Show/S0${season}E0${episode}.mkv`, label: `Show - S0${season}E0${episode} - File name ${episode}`,
  season, episode, size: 1, modified: "2026-01-01", ...over,
});
const videos: Video[] = [1, 2, 3, 4].map((episode) => ({
  id: `tt1:1:${episode}`, season: 1, episode, title: `Title ${episode}`, overview: `Overview ${episode}.`, thumbnail: `/still-${episode}.jpg`,
}));

let root: Root;
let host: HTMLDivElement;
let asked: string[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  clearSeasonRatingsCache();
  asked = [];
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    asked.push(new URL(String(input), "http://localhost").pathname);
    return Promise.resolve(new Response(JSON.stringify({
      // No air dates at all: only the shape of the whole season can confirm the numbers.
      episodes: [1, 2, 3, 4].map((episode) => ({ episode, airDate: null, tmdbEpisodeId: episode, rating: 8 + episode / 10, votes: 10 })),
      seasonAirDates: [], episodeNumbers: [1, 2, 3, 4],
    }), { headers: { "content-type": "application/json" } }));
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

type Props = Parameters<typeof LocalEpisodePicker>[0];
const render = async (over: Partial<Props>) => {
  const files = over.files ?? [file(1, 1), file(1, 3)];
  await act(async () => {
    root.render(<LocalEpisodePicker files={files} catalogue={{ id: "tt1", videos, facts: true }} selectedPath={files[0]!.path}
      season={null} onSeason={vi.fn()} onPick={vi.fn()} isWatched={() => false} hideSpoilers={false} {...over}/>);
    await new Promise((done) => setTimeout(done, 0));
  });
};
const rows = () => [...host.querySelectorAll(".episode-list button")].map((row) => ({
  title: row.querySelector("strong")!.textContent,
  still: row.querySelector("img")?.getAttribute("src"),
  overview: row.querySelector(".episode-row-overview")?.textContent,
  rating: row.querySelector(".episode-rating")?.textContent,
}));

describe("LocalEpisodePicker", () => {
  it("rates the episodes of a season the library holds only in part", async () => {
    await render({});
    await vi.waitFor(() => expect(rows()[0]!.rating).toBeDefined());
    expect(rows()).toEqual([
      { title: "Title 1", still: "/still-1.jpg", overview: "Overview 1.", rating: "★ 8.1" },
      { title: "Title 3", still: "/still-3.jpg", overview: "Overview 3.", rating: "★ 8.3" },
    ]);
  });

  it("leaves a file of another show, or of none, with its own word", async () => {
    await render({ files: [
      file(1, 1, { titleId: "tt1" }),
      file(1, 2, { titleId: "tt2", catalogName: "Of another show", wide: "/frame.jpg" }),
      file(1, 3, { match: "unmatched" }),
    ] });
    await vi.waitFor(() => expect(rows()[0]!.rating).toBeDefined());
    expect(rows()).toEqual([
      { title: "Title 1", still: "/still-1.jpg", overview: "Overview 1.", rating: "★ 8.1" },
      { title: "Of another show", still: "/frame.jpg", overview: undefined, rating: undefined },
      { title: "File name 3", still: undefined, overview: undefined, rating: undefined },
    ]);
  });

  it("keeps the file's own word for a show nothing identifies, and asks for nothing", async () => {
    await render({ catalogue: null, files: [file(1, 1, { wide: "/frame.jpg", description: "From the file." })] });
    expect(rows()).toEqual([{ title: "File name 1", still: "/frame.jpg", overview: "From the file.", rating: undefined }]);
    expect(asked).toEqual([]);
  });

  it("asks for no ratings where the detail may not", async () => {
    await render({ catalogue: { id: "tt1", videos, facts: false } });
    expect(rows()[0]).toMatchObject({ title: "Title 1", rating: undefined });
    expect(asked).toEqual([]);
  });

  it("keeps the file's own word for an episode the catalogue does not list or number", async () => {
    await render({ files: [file(1, 9, { wide: "/frame-9.jpg" }), file(1, 9, { path: "Show/bonus.mkv", label: "Bonus", season: null, episode: null })] });
    expect(rows()[0]).toMatchObject({ title: "File name 9", still: "/frame-9.jpg" });
  });

  it("hides the picture, synopsis and rating of an unseen episode under spoilers", async () => {
    await render({
      hideSpoilers: true, files: [file(1, 1), file(1, 2), file(1, 3, { progress: { position: 30, duration: 100 } })],
      isWatched: (entry) => entry.episode === 2,
    });
    await vi.waitFor(() => expect(rows()[1]!.rating).toBeDefined());
    expect(rows()).toEqual([
      { title: "Title 1", still: undefined, overview: undefined, rating: undefined },
      { title: "Title 2", still: "/still-2.jpg", overview: "Overview 2.", rating: "★ 8.2" },
      { title: "Title 3", still: "/still-3.jpg", overview: "Overview 3.", rating: "★ 8.3" },
    ]);
    expect(host.querySelectorAll(".episode-progress")).toHaveLength(1);
  });

  it("hands the catalogue's bulk actions to the episode picker", async () => {
    const onSeason = vi.fn();
    const onSeries = vi.fn();
    await render({ catalogue: { id: "tt1", videos, facts: false, bulk: { onSeason, onSeries } } });
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".episode-bulk")];
    expect(buttons).toHaveLength(2);
    await act(async () => { buttons[0]!.click(); });
    await act(async () => { buttons[1]!.click(); });
    expect(onSeason).toHaveBeenCalledWith(1);
    expect(onSeries).toHaveBeenCalledOnce();
  });

  it("skips a synopsis that only repeats the episode's name, under whichever name it is shown", async () => {
    const named: Video[] = [{ id: "tt1:1:1", season: 1, episode: 1, title: "Title 1", overview: "Title 1" }];
    const facts = { ratings: undefined, texts: new Map([["tt1:1:1", { title: "Translated" }]]) };
    const known = episodeFacts(named, facts, 1, 1);
    expect(localEpisode(file(1, 1, { description: "The file's synopsis." }), known, true)).toEqual({ title: "Translated", overview: "The file's synopsis." });
    expect(localEpisode(file(1, 1, { catalogName: "Stored", description: "Stored" }), known, true)).toEqual({ title: "Translated" });
  });

  it("draws the file's own picture where the catalogue's does not load, then the number", async () => {
    await render({ files: [file(1, 1, { wide: "/frame.jpg" })] });
    const fail = () => act(async () => { host.querySelector(".episode-row-still img")!.dispatchEvent(new Event("error")); });
    await fail();
    expect(rows()[0]!.still).toBe("/frame.jpg");
    expect(host.querySelector(".episode-row-still b")).toBeNull();
    await fail();
    expect(host.querySelector(".episode-row-still b")!.textContent).toBe("01×01");
  });
});

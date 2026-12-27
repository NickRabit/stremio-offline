import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api } from "./api";
import { localeTag, setLocale, t } from "./i18n";
import { ChildModeProvider } from "./child-mode";
import { CrewLine } from "./detail-copy";
import { isTagLine, synopsisOf, TitleExtraFacts, TitleExtrasActions, TitleExtrasRows, trailerFromExtras, type TitleExtrasActionsValue } from "./TitleExtras";
import type { FilmSeries, FilmSeriesPart, TitleExtras, TitleRow } from "./types";

class RecordingIntersectionObserver {
  static instances: RecordingIntersectionObserver[] = [];

  readonly root: Element | Document | null;
  readonly rootMargin: string;
  readonly elements = new Set<Element>();

  constructor(readonly callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.root = options?.root ?? null;
    this.rootMargin = options?.rootMargin ?? "0px";
    RecordingIntersectionObserver.instances.push(this);
  }

  observe(element: Element) { this.elements.add(element); }
  unobserve(element: Element) { this.elements.delete(element); }
  disconnect() { this.elements.clear(); }
  takeRecords(): IntersectionObserverEntry[] { return []; }
}

const cast = {
  people: [
    { name: "Show Runner", role: "creator" as const },
    { name: "Rob Reiner", role: "director" as const },
    { name: "Nora Ephron", role: "writer" as const },
    { name: "Aaron Sorkin", role: "writer" as const },
    { name: "Jane Austen", role: "novel" as const },
    { name: "Ada Lovelace", role: "cast" as const, character: "Ada", photo: "/ada.jpg" },
    { name: "Grace Hopper", role: "cast" as const, character: "Grace" },
    { name: "Cher", role: "cast" as const, photo: "   " },
  ],
  related: [
    { type: "movie" as const, id: "tt2", name: "When Harry Met Sally", year: "1989", poster: "/sally.jpg", inLibrary: true },
    { type: "series" as const, id: "tt3", name: "Plain Show", year: "2001" },
  ],
  ageRating: "PG-13",
  originalTitle: "Když Harry potkal Sally",
  originalLanguage: "cs",
  nextEpisode: { season: 6, episode: 3, name: "The one", released: "2099-03-04" },
  source: "tmdb" as const,
};

const series = (parts: FilmSeries["parts"]): FilmSeries => ({
  tmdbId: 100,
  name: "The Series",
  poster: "/series.jpg",
  parts,
});

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const mount = (node: ReactNode, actions?: TitleExtrasActionsValue) => {
  const value = actions ?? { searchPerson: vi.fn(), openTitle: vi.fn(), openRow: vi.fn() };
  act(() => {
    root.render(<TitleExtrasActions.Provider value={value}>{node}</TitleExtrasActions.Provider>);
  });
  return value;
};

const mountChild = (node: ReactNode) => {
  act(() => root.render(<ChildModeProvider child catalogue><TitleExtrasActions.Provider value={{ searchPerson: vi.fn(), openTitle: vi.fn(), openRow: vi.fn() }}>{node}</TitleExtrasActions.Provider></ChildModeProvider>));
};

const intersect = async (observer: RecordingIntersectionObserver) => {
  await act(async () => {
    observer.callback([{ isIntersecting: true } as IntersectionObserverEntry], observer as unknown as IntersectionObserver);
    await Promise.resolve();
  });
};

describe("TitleExtrasRows", () => {
  it("names the people without a server and leads nowhere from them", () => {
    const kept = { ...cast, related: [] };
    act(() => root.render(<ChildModeProvider child catalogue={false} pocket><CrewLine people={kept.people}/><TitleExtrasRows extras={kept} loading={false}/></ChildModeProvider>));
    expect([...host.querySelectorAll(".person strong")].map((name) => name.textContent)).toContain("Ada Lovelace");
    expect(host.querySelector(".detail-crew")?.textContent).toContain("Rob Reiner");
    expect(host.querySelectorAll("button.person, .detail-crew button")).toHaveLength(0);
  });

  it("draws nothing, loading included, for a child", () => {
    mountChild(<TitleExtrasRows extras={cast} loading filmSeries={series([
      { tmdbId: 1, id: "tt1", name: "First", released: true, current: false, available: ["local"], watched: false },
      { tmdbId: 2, id: "tt2", name: "Second", released: true, current: true, available: [], watched: false },
    ])}/>);
    expect(host.querySelector(".title-extras")).toBeNull();
  });

  it("puts the film series between videos and related titles with the series name", () => {
    mount(<TitleExtrasRows extras={{
      ...cast,
      videos: [{ key: "abcdefghijk", name: "Trailer", kind: "trailer", thumbnail: "" }],
    }} loading={false} filmSeries={series([
      { tmdbId: 1, id: "tt1", name: "First", released: true, current: true, available: ["local"], watched: false },
      { tmdbId: 2, id: "tt2", name: "Second", released: true, current: false, available: [], watched: false },
    ])}/>);
    const rows = [...host.querySelectorAll(".title-extras > .extras-row")];
    const videos = rows.find((row) => row.textContent?.includes("Trailers and extras"))!;
    const filmSeriesRow = rows.find((row) => row.classList.contains("film-series"))!;
    const related = rows.find((row) => row.textContent?.includes("More like this"))!;
    expect(videos.compareDocumentPosition(filmSeriesRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(filmSeriesRow.compareDocumentPosition(related) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(filmSeriesRow.querySelector("h3 small")!.textContent).toBe("The Series");
  });

  it("does not draw a film series row for one part", () => {
    mount(<TitleExtrasRows extras={cast} loading={false} filmSeries={series([
      { tmdbId: 1, id: "tt1", name: "Only", released: true, current: true, available: ["local"], watched: false },
    ])}/>);
    expect(host.querySelector(".film-series")).toBeNull();
  });

  it("marks the current part as non-interactive and labels it", () => {
    const actions = mount(<TitleExtrasRows extras={cast} loading={false} filmSeries={series([
      { tmdbId: 1, id: "tt1", name: "First", year: "1980", released: true, current: true, available: ["local"], watched: false },
      { tmdbId: 2, id: "tt2", name: "Second", released: true, current: false, available: [], watched: false },
    ])}/>);
    const current = host.querySelector(".film-series-part.current")!;
    expect(current.getAttribute("aria-current")).toBe("true");
    expect(current.tagName).toBe("DIV");
    expect(current.textContent).toContain(t("filmSeries.current"));
    act(() => { (current as HTMLElement).click(); });
    expect(actions.openTitle).not.toHaveBeenCalled();
  });

  it("opens each released part with an id", () => {
    const actions = mount(<TitleExtrasRows extras={cast} loading={false} filmSeries={series([
      { tmdbId: 1, id: "tt1", name: "First", poster: "/first.jpg", released: true, current: true, available: ["local"], watched: false },
      { tmdbId: 2, id: "tt2", name: "Second", poster: "/second.jpg", released: true, current: false, available: [], watched: false },
    ])}/>);
    act(() => { [...host.querySelectorAll<HTMLButtonElement>(".film-series-part")].find((tile) => tile.textContent?.includes("Second"))!.click(); });
    expect(actions.openTitle).toHaveBeenCalledWith({ type: "movie", id: "tt2", name: "Second", poster: "/second.jpg" });
  });

  it("keeps the media server's copy first when the rows belong to a remote title", () => {
    const actions = mount(<TitleExtrasRows extras={cast} loading={false} remoteFirst filmSeries={series([
      { tmdbId: 1, id: "tt1", name: "First", released: true, current: true, available: ["local"], watched: false },
      { tmdbId: 2, id: "tt2", name: "Second", released: true, current: false, available: [], watched: false },
    ])}/>);
    act(() => { [...host.querySelectorAll<HTMLButtonElement>(".film-series-part")].find((tile) => tile.textContent?.includes("Second"))!.click(); });
    expect(actions.openTitle).toHaveBeenCalledWith(
      { type: "movie", id: "tt2", name: "Second", poster: undefined },
      { remoteFirst: true },
    );
  });

  it("disables a part without an IMDb id", () => {
    const actions = mount(<TitleExtrasRows extras={cast} loading={false} filmSeries={series([
      { tmdbId: 1, id: "tt1", name: "First", released: true, current: true, available: ["local"], watched: false },
      { tmdbId: 2, name: "Unmapped", released: true, current: false, available: [], watched: false },
    ])}/>);
    const tile = [...host.querySelectorAll<HTMLButtonElement>(".film-series-part")].find((part) => part.textContent?.includes("Unmapped"))!;
    expect(tile.disabled).toBe(true);
    act(() => { tile.click(); });
    expect(actions.openTitle).not.toHaveBeenCalled();
  });

  it("chooses one state line by precedence and shows watched separately", () => {
    mount(<TitleExtrasRows extras={cast} loading={false} filmSeries={series([
      { tmdbId: 1, id: "tt1", name: "Unreleased", released: false, current: false, available: [], availabilityUnknown: true, watched: true },
      { tmdbId: 2, id: "tt2", name: "Unknown", released: true, current: false, available: [], availabilityUnknown: true, watched: false },
      { tmdbId: 3, id: "tt3", name: "Available", released: true, current: false, available: ["local", "jellyfin"], watched: false },
      { tmdbId: 4, id: "tt4", name: "Missing", released: true, current: false, available: [], watched: false },
      { tmdbId: 5, id: "tt5", name: "Local, Jellyfin down", released: true, current: false, available: ["local"], availabilityUnknown: true, watched: false },
    ])}/>);
    const tiles = [...host.querySelectorAll(".film-series-part")];
    const state = (tile: Element) => tile.querySelector(".state:not(.watched)")!;
    expect(state(tiles[0]!).textContent).toBe(t("filmSeries.unreleased"));
    expect(state(tiles[1]!).textContent).toBe(t("filmSeries.unknown"));
    expect(state(tiles[1]!).classList.contains("unknown")).toBe(true);
    expect(state(tiles[2]!).textContent).toBe(`${t("filmSeries.local")}, ${t("filmSeries.jellyfin")}`);
    expect(state(tiles[2]!).classList.contains("available")).toBe(true);
    expect(state(tiles[3]!).textContent).toBe(t("filmSeries.missing"));
    // A media server that could not be asked must not hide a confirmed library copy.
    expect(state(tiles[4]!).textContent).toBe(t("filmSeries.local"));
    expect(state(tiles[4]!).classList.contains("available")).toBe(true);
    expect(tiles[0]!.querySelector(".state.watched")!.textContent).toBe(t("filmSeries.watched"));
    expect(tiles[1]!.querySelector(".state.watched")).toBeNull();
  });

  const missingParts: FilmSeries["parts"] = [
    { tmdbId: 1, id: "tt1", name: "Here", released: true, current: true, available: ["local"], watched: false },
    { tmdbId: 2, id: "tt2", name: "Missing", released: true, current: false, available: [], watched: false, downloadable: true },
    { tmdbId: 3, id: "tt3", name: "Waiting", released: true, current: false, available: ["local"], watched: false, download: "queued" },
    { tmdbId: 4, id: "tt4", name: "Running", released: true, current: false, available: [], watched: false, download: "downloading" },
    { tmdbId: 5, name: "Nameless", released: true, current: false, available: [], watched: false },
    { tmdbId: 6, name: "Lookup failed", released: true, current: false, available: [], availabilityUnknown: true, watched: false },
  ];

  it("says which films are on their way and which have no IMDb ID", () => {
    mount(<TitleExtrasRows extras={cast} loading={false} filmSeries={series(missingParts)}/>);
    const states = [...host.querySelectorAll(".film-series-part")].map((tile) => [...tile.querySelectorAll(".state")].map((line) => line.textContent));
    expect(states).toEqual([
      [t("filmSeries.local")],
      [t("filmSeries.missing")],
      [t("filmSeries.queued")],
      [t("filmSeries.downloading")],
      [t("filmSeries.missing"), t("filmSeries.noId")],
      [t("filmSeries.unknown")],
    ]);
  });

  it("offers the missing films only to an account that may download", () => {
    const downloadFilmSeries = vi.fn();
    const base: TitleExtrasActionsValue = { searchPerson: vi.fn(), openTitle: vi.fn(), openRow: vi.fn() };
    const row = (actions: TitleExtrasActionsValue, parts: FilmSeries["parts"]) => mount(<TitleExtrasActions.Provider value={actions}>
      <TitleExtrasRows extras={cast} loading={false} filmSeries={series(parts)} currentTitle={{ type: "movie", id: "tt1" }}/>
    </TitleExtrasActions.Provider>);
    row(base, missingParts);
    expect(host.querySelector(".film-series-get")).toBeNull();
    const allowed = { ...base, downloadFilmSeries };
    row(allowed, missingParts.filter((part) => !part.downloadable));
    expect(host.querySelector(".film-series-get")).toBeNull();
    row(allowed, missingParts);
    const button = host.querySelector<HTMLButtonElement>(".film-series-get")!;
    expect(button.textContent).toBe("Download 1 missing film");
    act(() => button.click());
    expect(downloadFilmSeries).toHaveBeenCalledWith({ id: "tt1", series: series(missingParts) });
  });

  it("names plex itself and folds an unknown provider into one remote label", () => {
    const unknown = ["local", "kodi", "emby", "kodi"] as unknown as FilmSeriesPart["available"];
    mount(<TitleExtrasRows extras={cast} loading={false} filmSeries={series([
      { tmdbId: 1, id: "tt1", name: "Remote", released: true, current: false, available: unknown, watched: false },
      { tmdbId: 3, id: "tt3", name: "Other", released: true, current: false, available: [], watched: false },
    ])}/>);
    expect(host.querySelector(".film-series-part .state")!.textContent).toBe(`${t("filmSeries.local")}, ${t("filmSeries.remote")}, ${t("filmSeries.emby")}`);
    mount(<TitleExtrasRows extras={cast} loading={false} filmSeries={series([
      { tmdbId: 2, id: "tt2", name: "Plex", released: true, current: false, available: ["emby", "plex", "local"], watched: false },
      { tmdbId: 4, id: "tt4", name: "Other", released: true, current: false, available: [], watched: false },
    ])}/>);
    expect(host.querySelector(".film-series-part .state")!.textContent).toBe(`${t("filmSeries.emby")}, ${t("filmSeries.plex")}, ${t("filmSeries.local")}`);
  });

  it("renders a two-part film series when no people, videos or related titles exist", () => {
    mount(<TitleExtrasRows extras={{ people: [], related: [], source: "tmdb" }} loading={false} filmSeries={series([
      { tmdbId: 1, id: "tt1", name: "First", released: true, current: true, available: ["local"], watched: false },
      { tmdbId: 2, id: "tt2", name: "Second", released: true, current: false, available: [], watched: false },
    ])}/>);
    expect(host.querySelector(".film-series")).not.toBeNull();
    expect(host.querySelectorAll(".title-extras > .extras-row")).toHaveLength(1);
  });

  it("puts the crew in the strip around the cast, with their role in place of a character", () => {
    mount(<TitleExtrasRows extras={cast} loading={false}/>);
    expect(host.querySelector(".extras-crew")).toBeNull();
    const portraits = [...host.querySelectorAll(".person")];
    expect(portraits.map((button) => button.querySelector("strong")!.textContent)).toEqual(
      ["Show Runner", "Rob Reiner", "Ada Lovelace", "Grace Hopper", "Cher", "Nora Ephron", "Aaron Sorkin", "Jane Austen"],
    );
    expect(portraits.map((button) => button.querySelector("small")?.textContent ?? null)).toEqual(
      ["Created by", "Director", "Ada", "Grace", null, "Writer", "Writer", "Novel"],
    );
    const ada = portraits[2]!;
    expect(ada.querySelector("img")!.getAttribute("src")).toBe("/ada.jpg");
    expect(portraits[3]!.querySelector("img")).toBeNull();
    expect(portraits[3]!.querySelector(".person-face")!.textContent).toBe("GH");
    expect(portraits[4]!.querySelector(".person-face")!.textContent).toBe("C");
    expect(ada.getAttribute("title")).toBe("Search for Ada Lovelace");
    expect(portraits[0]!.getAttribute("title")).toBe("Search for Show Runner");
  });

  it("falls back to initials when a portrait fails to load", () => {
    mount(<TitleExtrasRows extras={cast} loading={false}/>);
    const ada = [...host.querySelectorAll(".person")].find((button) => button.textContent?.includes("Ada Lovelace"))!;
    const image = ada.querySelector<HTMLImageElement>("img")!;
    act(() => { image.dispatchEvent(new Event("error")); });
    const face = ada.querySelector(".person-face")!;
    expect(face.querySelector("img")).toBeNull();
    expect(face.textContent).toBe("AL");
  });

  it("renders similar titles, the library mark and a plain tile when there is no poster", () => {
    mount(<TitleExtrasRows extras={cast} loading={false}/>);
    const tiles = [...host.querySelectorAll(".related")];
    expect(tiles[0]!.querySelector("img")!.getAttribute("src")).toBe("/sally.jpg");
    expect(tiles[0]!.querySelector("strong")!.textContent).toBe("When Harry Met Sally");
    expect(tiles[0]!.querySelector("small")!.textContent).toBe("1989");
    expect(tiles[0]!.querySelector(".in-library")!.textContent).toBe("In a library");
    expect(tiles[1]!.querySelector("img")).toBeNull();
    expect(tiles[1]!.querySelector(".related-art")!.textContent).toBe("Plain Show");
    expect(tiles[1]!.querySelector(".in-library")).toBeNull();
  });

  it("draws the related row in the shape named by the extras answer", () => {
    const related = {
      type: "series" as const,
      id: "mpa:test:r1.ab12.7",
      name: "Opaque Related",
      poster: "/opaque.jpg",
    };
    const extras = (relatedShape?: TitleExtras["relatedShape"]): TitleExtras => ({
      ...cast,
      related: [related],
      ...(relatedShape ? { relatedShape } : {}),
    });
    const actions = mount(<TitleExtrasRows extras={extras()} loading={false}/>);
    const relatedRow = () => [...host.querySelectorAll<HTMLElement>(".extras-row")]
      .find((row) => row.querySelector(".related"))!;
    expect(relatedRow().className).toBe("extras-row");

    mount(<TitleExtrasRows extras={extras("landscape")} loading={false}/>, actions);
    expect(relatedRow().classList.contains("related-landscape")).toBe(true);
    expect(relatedRow().classList.contains("related-square")).toBe(false);
    act(() => { relatedRow().querySelector<HTMLButtonElement>(".related")!.click(); });
    expect(actions.openTitle).toHaveBeenCalledWith({
      type: "series",
      id: "mpa:test:r1.ab12.7",
      name: "Opaque Related",
      poster: "/opaque.jpg",
    });

    mount(<TitleExtrasRows extras={extras("square")} loading={false}/>, actions);
    expect(relatedRow().classList.contains("related-square")).toBe(true);
    expect(relatedRow().classList.contains("related-landscape")).toBe(false);
  });

  it("opens the related grid from the heading and end card when relatedMore is present", () => {
    const actions = { searchPerson: vi.fn(), openTitle: vi.fn(), openRow: vi.fn() };
    const currentTitle = { type: "series" as const, id: "tt-source" };
    const relatedMore = {
      addon: "example-addon",
      type: "movie" as const,
      catalog: "example-related",
      extra: { related: "example-title" },
    };
    const row: TitleRow = {
      kind: "related",
      name: "",
      items: [],
      more: relatedMore,
      shape: "landscape",
    };
    mount(<TitleExtrasRows extras={{ ...cast, relatedShape: "landscape", relatedMore }} loading={false} currentTitle={currentTitle}/>, actions);
    const related = [...host.querySelectorAll<HTMLElement>(".title-extras > .extras-row")]
      .find((element) => element.querySelector("h3")?.textContent === t("detail.related"))!;
    const heading = related.querySelector<HTMLButtonElement>(".extras-row-head .row-head-show-all")!;
    const endCard = related.querySelector<HTMLButtonElement>(".related.row-show-all")!;
    expect(heading.textContent).toBe("Show all");
    expect(endCard.textContent).toBe("Show all");

    act(() => { heading.click(); });
    expect(actions.openRow).toHaveBeenCalledWith(row, currentTitle);
    actions.openRow.mockClear();
    act(() => { endCard.click(); });
    expect(actions.openRow).toHaveBeenCalledWith(row, currentTitle);
  });

  it("leaves the related row without grid entries when relatedMore is absent", () => {
    mount(<TitleExtrasRows extras={cast} loading={false}/>);
    const related = [...host.querySelectorAll<HTMLElement>(".title-extras > .extras-row")]
      .find((element) => element.querySelector("h3")?.textContent === t("detail.related"))!;

    expect(related.querySelector(".extras-row-head")).toBeNull();
    expect(related.querySelector(".row-head-show-all")).toBeNull();
    expect(related.querySelector(".row-show-all")).toBeNull();
  });

  it("draws addon rows with their tiles after related titles", () => {
    const row = {
      kind: "studio" as const,
      name: "Example Studio",
      shape: "landscape" as const,
      items: [
        { type: "movie" as const, id: "tt-row-1", name: "First From Studio", poster: "/first.jpg", year: "2024" },
        { type: "series" as const, id: "tt-row-2", name: "Second From Studio", year: "2025" },
      ],
    };
    mount(<TitleExtrasRows extras={{ ...cast, rows: [row] }} loading={false}/>);
    const rows = [...host.querySelectorAll<HTMLElement>(".title-extras > .extras-row")];
    const related = rows.find((element) => element.textContent?.includes("More like this"))!;
    const addon = rows.find((element) => element.textContent?.includes("Studio: Example Studio"))!;
    expect(related.compareDocumentPosition(addon) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(addon.classList.contains("related-landscape")).toBe(true);
    expect([...addon.querySelectorAll(".related strong")].map((element) => element.textContent))
      .toEqual(["First From Studio", "Second From Studio"]);
  });

  it("opens the grid from the Show all card", () => {
    const actions = { searchPerson: vi.fn(), openTitle: vi.fn(), openRow: vi.fn() };
    const currentTitle = { type: "series" as const, id: "tt-source" };
    const row = {
      kind: "cast" as const,
      name: "Example Performer",
      items: [{ type: "movie" as const, id: "tt-row-1", name: "First With Performer" }],
      more: { addon: "example-addon", type: "movie" as const, catalog: "with-performer", extra: { cast: "example" } },
    };
    mount(<TitleExtrasRows extras={{ ...cast, rows: [row] }} loading={false} currentTitle={currentTitle}/>, actions);
    const showAll = host.querySelector<HTMLButtonElement>(".row-show-all")!;
    expect(showAll.textContent).toBe("Show all");
    act(() => { showAll.click(); });
    expect(actions.openRow).toHaveBeenCalledWith(row, currentTitle);
  });

  it("offers Show all in the heading before the row has loaded", () => {
    RecordingIntersectionObserver.instances = [];
    vi.stubGlobal("IntersectionObserver", RecordingIntersectionObserver);
    const page = vi.spyOn(api, "catalogPage");
    const actions = { searchPerson: vi.fn(), openTitle: vi.fn(), openRow: vi.fn() };
    const currentTitle = { type: "movie" as const, id: "tt-source" };
    const row = {
      kind: "studio" as const,
      name: "Example Studio",
      items: [],
      more: { addon: "example-addon", type: "movie" as const, catalog: "studio", extra: { studio: "example" } },
    };
    mount(<TitleExtrasRows extras={{ ...cast, rows: [row] }} loading={false} currentTitle={currentTitle}/>, actions);
    const heading = host.querySelector<HTMLButtonElement>(".addon-row .extras-row-head .row-head-show-all")!;
    expect(heading.textContent).toBe("Show all");
    expect(host.querySelector(".addon-row h3")?.textContent).toBe("Studio: Example Studio");
    expect(page).not.toHaveBeenCalled();
    act(() => { heading.click(); });
    expect(actions.openRow).toHaveBeenCalledWith(row, currentTitle);
  });

  it("leaves the heading without Show all when the row has no grid", () => {
    const row = {
      kind: "studio" as const,
      name: "Example Studio",
      items: [{ type: "movie" as const, id: "tt-row-1", name: "First From Studio" }],
    };
    mount(<TitleExtrasRows extras={{ ...cast, rows: [row] }} loading={false}/>);
    expect(host.querySelector(".addon-row h3")?.textContent).toBe("Studio: Example Studio");
    expect(host.querySelector(".row-head-show-all")).toBeNull();
  });

  it("loads a row with only more after its placeholder nears the screen", async () => {
    RecordingIntersectionObserver.instances = [];
    vi.stubGlobal("IntersectionObserver", RecordingIntersectionObserver);
    const page = vi.spyOn(api, "catalogPage").mockResolvedValue([
      { type: "movie", id: "tt-source", name: "Source Film", posterShape: "landscape" },
      { type: "movie", id: "tt-row-1", name: "First From Studio", poster: "/first.jpg", releaseInfo: "2024", posterShape: "landscape" },
      { type: "series", id: "tt-row-2", name: "Second From Studio", releaseInfo: "2025", posterShape: "landscape" },
      { type: "movie", id: "tt-row-1", name: "First From Studio", posterShape: "landscape" },
    ]);
    const row = {
      kind: "studio" as const,
      name: "Example Studio",
      items: [],
      more: { addon: "example-addon", type: "movie" as const, catalog: "studio", extra: { studio: "example" } },
    };
    const actions = mount(<TitleExtrasRows extras={{ ...cast, rows: [row] }} loading={false}
      currentTitle={{ type: "movie", id: "tt-source" }}/>);
    expect(page).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Studio: Example Studio");
    const observer = RecordingIntersectionObserver.instances.find((item) => item.rootMargin === "800px 0px")!;
    await intersect(observer);
    await vi.waitFor(() => expect(host.querySelectorAll(".addon-row .related:not(.row-show-all)")).toHaveLength(2));
    expect(page).toHaveBeenCalledWith("example-addon", "movie", "studio", { studio: "example" }, 0, expect.any(AbortSignal));
    const addon = host.querySelector<HTMLElement>(".addon-row")!;
    expect(addon.classList.contains("related-landscape")).toBe(true);
    expect([...addon.querySelectorAll(".related:not(.row-show-all) strong")].map((element) => element.textContent))
      .toEqual(["First From Studio", "Second From Studio"]);
    expect(addon.querySelector(".row-show-all")?.textContent).toBe("Show all");
    act(() => { addon.querySelector<HTMLButtonElement>(".related")!.click(); });
    expect(actions.openTitle).toHaveBeenCalledWith({ type: "movie", id: "tt-row-1", name: "First From Studio", poster: "/first.jpg" });
  });

  it("hides an addon row whose lazy first page fails", async () => {
    RecordingIntersectionObserver.instances = [];
    vi.stubGlobal("IntersectionObserver", RecordingIntersectionObserver);
    vi.spyOn(api, "catalogPage").mockRejectedValue(new Error("failed"));
    const row = {
      kind: "collection" as const,
      name: "Example Collection",
      items: [],
      more: { addon: "example-addon", type: "movie" as const, catalog: "collection", extra: { collection: "example" } },
    };
    mount(<TitleExtrasRows extras={{ ...cast, rows: [row] }} loading={false}/>);
    await intersect(RecordingIntersectionObserver.instances.find((item) => item.rootMargin === "800px 0px")!);
    await vi.waitFor(() => expect(host.textContent).not.toContain("Collection: Example Collection"));
    expect(host.textContent).not.toContain(t("detail.row.failed"));
  });

  it("hides an addon row whose lazy first page is empty", async () => {
    RecordingIntersectionObserver.instances = [];
    vi.stubGlobal("IntersectionObserver", RecordingIntersectionObserver);
    vi.spyOn(api, "catalogPage").mockResolvedValue([]);
    const row = {
      kind: "collection" as const,
      name: "Empty Collection",
      items: [],
      more: { addon: "example-addon", type: "movie" as const, catalog: "collection", extra: { collection: "empty" } },
    };
    mount(<TitleExtrasRows extras={{ ...cast, rows: [row] }} loading={false}/>);
    await intersect(RecordingIntersectionObserver.instances.find((item) => item.rootMargin === "800px 0px")!);
    await vi.waitFor(() => expect(host.textContent).not.toContain("Collection: Empty Collection"));
    expect(host.textContent).not.toContain(t("detail.row.empty"));
  });

  it("searches a person from a cast or crew portrait, and opens a related title", () => {
    const actions = mount(<TitleExtrasRows extras={cast} loading={false}/>);
    const portrait = [...host.querySelectorAll<HTMLButtonElement>(".person")].find((button) => button.textContent?.includes("Grace Hopper"))!;
    act(() => { portrait.click(); });
    expect(actions.searchPerson).toHaveBeenCalledWith({ name: "Grace Hopper" });
    const writer = [...host.querySelectorAll<HTMLButtonElement>(".person")].find((button) => button.textContent?.includes("Aaron Sorkin"))!;
    act(() => { writer.click(); });
    expect(actions.searchPerson).toHaveBeenCalledWith({ name: "Aaron Sorkin" });
    act(() => { host.querySelector<HTMLButtonElement>(".related")!.click(); });
    expect(actions.openTitle).toHaveBeenCalledWith({ type: "movie", id: "tt2", name: "When Harry Met Sally", poster: "/sally.jpg" });
    act(() => { host.querySelectorAll<HTMLButtonElement>(".related")[1]!.click(); });
    expect(actions.openTitle).toHaveBeenCalledWith({ type: "series", id: "tt3", name: "Plain Show", poster: undefined });
  });

  it("passes a TMDB id when a cast card or crew-line name has one", () => {
    const extras = {
      ...cast,
      people: [
        { name: "Brad Pitt", role: "cast" as const, id: 287, character: "Tyler" },
        { name: "Quentin Tarantino", role: "director" as const, id: 138 },
        { name: "Quentin Tarantino", role: "director" as const, id: 999 },
      ],
    };
    const actions = mount(<><TitleExtrasRows extras={extras} loading={false}/><CrewLine people={extras.people}/></>);
    const portrait = [...host.querySelectorAll<HTMLButtonElement>(".person")].find((button) => button.textContent?.includes("Brad Pitt"))!;
    act(() => { portrait.click(); });
    expect(actions.searchPerson).toHaveBeenCalledWith({ name: "Brad Pitt", id: 287 });
    const crew = [...host.querySelectorAll<HTMLButtonElement>(".detail-crew button")].find((button) => button.textContent?.includes("Quentin Tarantino"))!;
    act(() => { crew.click(); });
    expect(actions.searchPerson).toHaveBeenCalledWith({ name: "Quentin Tarantino", id: 138 });
  });

  it("asks for the media server's copy first when the rows sit on a Jellyfin/Emby title", () => {
    const actions = mount(<TitleExtrasRows extras={cast} loading={false} remoteFirst/>);
    act(() => { host.querySelector<HTMLButtonElement>(".related")!.click(); });
    expect(actions.openTitle).toHaveBeenCalledWith(
      { type: "movie", id: "tt2", name: "When Harry Met Sally", poster: "/sally.jpg" },
      { remoteFirst: true },
    );
  });

  it("shows both headings and seven skeletons while the read is in flight", () => {
    mount(<TitleExtrasRows extras={null} loading/>);
    const section = host.querySelector(".title-extras")!;
    expect(section.getAttribute("aria-busy")).toBe("true");
    expect(section.textContent).toContain("Cast and crew");
    expect(section.textContent).toContain("Select a name to search for it");
    expect(section.textContent).toContain("More like this");
    expect(host.querySelectorAll(".extras-skeleton .person")).toHaveLength(7);
    expect(host.querySelectorAll(".extras-skeleton .related")).toHaveLength(7);
    expect(host.querySelector(".person button, .related button, button.person, button.related")).toBeNull();
  });

  it("draws trailers and extras after the cast and opens one in the overlay", () => {
    const onTrailer = vi.fn();
    mount(<TitleExtrasRows extras={{ ...cast, videos: [
      { key: "abcdefghijk", name: "Official trailer", kind: "trailer", thumbnail: "/t.jpg" },
      { key: "zzzzzzzzzzz", name: "A clip", kind: "clip", thumbnail: "" },
    ] }} loading={false} onTrailer={onTrailer}/>);
    const section = host.querySelector(".title-extras")!;
    const people = section.querySelector(".extras-row")!;
    const videosRow = [...section.querySelectorAll(".extras-row")].find((row) => row.textContent?.includes("Trailers and extras"))!;
    const related = [...section.querySelectorAll(".extras-row")].find((row) => row.textContent?.includes("More like this"))!;
    expect(people.compareDocumentPosition(videosRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(videosRow.compareDocumentPosition(related) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const videos = [...videosRow.querySelectorAll<HTMLButtonElement>(".detail-video")];
    expect(videos[0]!.querySelector(".thumb img")?.getAttribute("src")).toBe("/t.jpg");
    expect(videos[0]!.textContent).toContain("Official trailer");
    expect(videos[0]!.textContent).toContain("Trailer");
    expect(videos[1]!.textContent).toContain("Clip");
    act(() => { videos[0]!.click(); });
    expect(onTrailer).toHaveBeenCalledWith({ youtubeId: "abcdefghijk", title: "Official trailer", provider: "tmdb" });
  });

  it("observes each populated extras strip and loads its pictures near the strip", () => {
    RecordingIntersectionObserver.instances = [];
    vi.stubGlobal("IntersectionObserver", RecordingIntersectionObserver);
    const computed = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
      const style = computed(element, pseudo);
      if (element.classList.contains("extras-strip")) {
        Object.defineProperty(style, "overflowX", { configurable: true, value: "auto" });
        Object.defineProperty(style, "overflowY", { configurable: true, value: "hidden" });
      }
      return style;
    });

    mount(<TitleExtrasRows extras={{ ...cast, videos: [{ key: "abcdefghijk", name: "Trailer", kind: "trailer", thumbnail: "/trailer.jpg" }] }} loading={false}/>);

    const strips = [...host.querySelectorAll<HTMLElement>(".extras-strip")];
    expect(strips).toHaveLength(3);
    expect(strips.map((strip) => RecordingIntersectionObserver.instances.filter((observer) => observer.root === strip))).toHaveLength(3);
    expect(strips.every((strip) => RecordingIntersectionObserver.instances.filter((observer) => observer.root === strip).length === 1)).toBe(true);

    const pictures = [...host.querySelectorAll<HTMLImageElement>(".extras-strip img")];
    expect(pictures.map((picture) => picture.getAttribute("src"))).toEqual(["/ada.jpg", "/trailer.jpg", "/sally.jpg"]);
    expect(pictures.every((picture) => picture.getAttribute("loading") === "lazy" && picture.getAttribute("decoding") === "async")).toBe(true);
    expect(pictures.every((picture) => RecordingIntersectionObserver.instances.some((observer) => observer.elements.has(picture)))).toBe(true);
  });

  it("opens a video on YouTube in secure mode and ignores an id that is not a video", () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    const onTrailer = vi.fn();
    const video = (key: string) => ({ people: [], related: [], source: "tmdb" as const, videos: [
      { key, name: "Teaser", kind: "teaser" as const, thumbnail: "/t.jpg" },
    ] });
    mount(<TitleExtrasRows extras={video("abcdefghijk")} loading={false} secureMode onTrailer={onTrailer}/>);
    act(() => { host.querySelector<HTMLButtonElement>(".detail-video")!.click(); });
    expect(open).toHaveBeenCalledWith("https://www.youtube.com/watch?v=abcdefghijk", "_blank", "noopener");
    expect(onTrailer).not.toHaveBeenCalled();
    open.mockClear();
    mount(<TitleExtrasRows extras={video("short")} loading={false} secureMode onTrailer={onTrailer}/>);
    act(() => { host.querySelector<HTMLButtonElement>(".detail-video")!.click(); });
    expect(open).not.toHaveBeenCalled();
    expect(onTrailer).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it("frames a focused poster with an outline set off the border", () => {
    // jsdom does not apply style.css, so the rule is read from the sheet the app ships.
    const css = readFileSync(join(process.cwd(), "src/style.css"), "utf8");
    const rule = "outline:2px solid var(--accent);outline-offset:2px;border-color:transparent";
    expect(css).toContain(`.person:hover .person-face,.person:focus-visible .person-face{${rule}}`);
    expect(css).toContain(`.related:hover .related-art,.related:focus-visible .related-art{${rule}}`);
    expect(css).toContain(`.detail-video:hover .thumb,.detail-video:focus-visible .thumb{${rule}}`);
  });

  it("draws nothing for an empty answer and nothing when the request failed", () => {
    mount(<TitleExtrasRows extras={{ people: [], related: [], source: "addon" }} loading={false}/>);
    expect(host.querySelector(".title-extras")).toBeNull();
    mount(<TitleExtrasRows extras={null} loading={false}/>);
    expect(host.querySelector(".title-extras")).toBeNull();
    expect(host.textContent).not.toMatch(/error|failed/i);
  });
});

describe("TitleExtraFacts", () => {
  it("builds the age badge, the original title and the next episode", () => {
    const pieces = TitleExtraFacts({ extras: cast, language: "en", name: "When Harry Met Sally" });
    mount(<>{pieces.ageBadge}{pieces.heroLines}</>);
    const badge = host.querySelector(".age-badge")!;
    expect(badge.textContent).toBe("PG-13");
    expect(badge.getAttribute("title")).toBe("Age rating PG-13");
    const original = host.querySelector(".original-line")!;
    expect(original.querySelector("b")!.textContent).toBe("Když Harry potkal Sally");
    expect(original.textContent).toContain("Czech");
    const next = host.querySelector(".next-episode")!;
    expect(next.querySelector("b")!.textContent).toBe("S06E03 „The one“");
    expect(next.textContent).toContain("Next episode");
    expect(next.querySelector(".next-episode-date")!.textContent).toBe(
      new Date("2099-03-04").toLocaleDateString(localeTag("en"), { timeZone: "UTC" }),
    );
  });

  it("returns nothing to draw when the extras carry none of the hero facts", () => {
    const pieces = TitleExtraFacts({ extras: { people: [], related: [], source: "addon" }, language: "en", name: "Heat" });
    expect(pieces.ageBadge).toBeNull();
    expect(pieces.heroLines).toBeNull();
  });

  it("shows a different original title, and only the language when that is all that differs", () => {
    const same = TitleExtraFacts({
      extras: { ...cast, originalTitle: " when harry met sally ", originalLanguage: "en", nextEpisode: undefined },
      language: "en",
      name: "When Harry Met Sally",
    });
    expect(same.heroLines).toBeNull();
    const languageOnly = TitleExtraFacts({
      extras: { ...cast, originalTitle: "Heat", originalLanguage: "cs", nextEpisode: undefined },
      language: "en",
      name: "Heat",
    });
    mount(<>{languageOnly.heroLines}</>);
    const line = host.querySelector(".original-line")!;
    expect(line.textContent).toBe("Original language Czech");
    expect(line.querySelector("b")).toBeNull();
  });

  it("names the region an age rating was issued for", () => {
    const pieces = TitleExtraFacts({
      extras: { ...cast, ageRatingRegion: "US" },
      language: "en",
      name: "When Harry Met Sally",
    });
    mount(<>{pieces.ageBadge}</>);
    expect(host.querySelector(".age-badge")!.getAttribute("title")).toBe("Age rating PG-13 (United States)");
    expect(host.querySelector(".age-badge")!.textContent).toBe("PG-13");
  });

  it("drops the next episode once it has aired, without remounting", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-06-01T12:00:00Z"));
      const pieces = TitleExtraFacts({
        extras: {
          ...cast,
          originalTitle: undefined,
          originalLanguage: undefined,
          nextEpisode: { season: 6, episode: 3, name: "The one", released: "2026-06-01T12:00:30Z" },
        },
        language: "en",
        name: "Show",
      });
      mount(<>{pieces.heroLines}</>);
      expect(host.querySelector(".next-episode")).not.toBeNull();
      await act(async () => {
        vi.setSystemTime(new Date("2026-06-01T12:01:00Z"));
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(host.querySelector(".next-episode")).toBeNull();
      expect(host.querySelector(".title-extras")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("an addon that sends tags instead of a synopsis", () => {
  const extras: TitleExtras = {
    people: [], related: [], source: "tmdb", overview: "Manny a jeho stádo se ocitnou na kře.",
    videos: [
      { key: "en1", name: "Official Trailer", kind: "trailer", thumbnail: "/t1", language: "en" },
      { key: "cs1", name: "Český trailer", kind: "trailer", thumbnail: "/t2", language: "cs" },
    ],
  };

  it("shows TMDB's synopsis in place of a line of tags, and keeps a real one", () => {
    expect(isTagLine("(Ice Age: Continental Drift) · 📺 HD · 🔊 CS")).toBe(true);
    expect(synopsisOf("(Ice Age: Continental Drift) · 📺 HD · 🔊 CS", extras)).toBe(extras.overview);
    expect(synopsisOf(undefined, extras)).toBe(extras.overview);
    expect(synopsisOf("Mamut Manny se vydává na cestu. Potká piráty.", extras)).toBe("Mamut Manny se vydává na cestu. Potká piráty.");
    expect(synopsisOf("(Ice Age) · HD", null)).toBe("(Ice Age) · HD");
  });

  it("offers TMDB's trailer in the interface language first", () => {
    expect(trailerFromExtras(extras, "cs")).toEqual({ youtubeId: "cs1", title: "Český trailer", provider: "tmdb" });
    expect(trailerFromExtras(extras, "de")?.youtubeId).toBe("en1");
    expect(trailerFromExtras({ ...extras, videos: [] }, "cs")).toBeNull();
  });
});

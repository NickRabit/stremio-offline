import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { HomeCard, HomeRowId } from "../../server/src/home";
import { HomeShelf } from "./HomeShelf";
import type { HomeRowState } from "./home-state";
import { setLocale } from "./i18n";

const card = (name: string): HomeCard => ({ kind: "discovery", key: `movie:${name}`, type: "movie", id: name, name, title: name, year: "2026" });
const state = (...names: string[]): HomeRowState => ({ status: "ok", items: names.map(card), hasMore: false, partial: false, request: 1 });
const films = Array.from({ length: 20 }, (_, index) => `Film ${index}`);
const actions = { play: vi.fn(), open: vi.fn(), reveal: vi.fn(), forget: vi.fn() };

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // Never tells the shelf it is near, so what is drawn is what the shelf decided by itself.
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = (row: HomeRowId, rowState: HomeRowState) => act(() => root.render(
  <HomeShelf row={row} state={rowState} shape="wide" actions={actions} onRetry={vi.fn()} onShowAll={vi.fn()}/>));
const strip = () => host.querySelector<HTMLElement>(".resume-strip")!;
const scrollTo = (left: number) => act(() => { strip().scrollLeft = left; strip().dispatchEvent(new Event("scroll")); });
const comeBack = (row: HomeRowId, rowState: HomeRowState) => { act(() => root.render(null)); render(row, rowState); };

describe("HomeShelf", () => {
  it("stands where it was left, with every card drawn, when Home comes back from a title", () => {
    render("favorites", state(...films));
    scrollTo(900);
    comeBack("favorites", state(...films));
    expect(strip().scrollLeft).toBe(900);
    expect(strip().querySelectorAll(".browse-item")).toHaveLength(films.length);
  });

  it("starts from its first card again once the row was arranged anew", () => {
    render("resume", state(...films));
    scrollTo(900);
    comeBack("resume", state("Film 7", ...films.filter((name) => name !== "Film 7")));
    expect(strip().scrollLeft).toBe(0);
  });

  it("waits for cards that load after Home is back, also under StrictMode", () => {
    render("tonight", state(...films));
    scrollTo(900);
    act(() => root.render(null));
    const strict = (rowState: HomeRowState) => act(() => root.render(<StrictMode>
      <HomeShelf row="tonight" state={rowState} shape="wide" actions={actions} onRetry={vi.fn()} onShowAll={vi.fn()}/></StrictMode>));
    strict({ ...state(), status: "loading" });
    strict(state(...films));
    expect(strip().scrollLeft).toBe(900);
    expect(strip().querySelectorAll(".browse-item")).toHaveLength(films.length);
  });

  it("goes to the start when a refresh puts another card first, unless the viewer moved it", () => {
    const anew = state("Film 7", ...films.filter((name) => name !== "Film 7"));
    render("completed", state(...films));
    scrollTo(900);
    comeBack("completed", state(...films));
    render("completed", anew);
    expect(strip().scrollLeft).toBe(0);

    render("completed", state(...films));
    scrollTo(900);
    comeBack("completed", state(...films));
    scrollTo(400);
    scrollTo(900);
    render("completed", anew);
    expect(strip().scrollLeft).toBe(900);
  });

  it("forgets the place when the viewer returned to the start", () => {
    render("recent", state(...films));
    scrollTo(900);
    scrollTo(0);
    comeBack("recent", state(...films));
    expect(strip().scrollLeft).toBe(0);
  });

  it("goes to the start when the film played over it comes first, and stays for any other refresh", () => {
    const anew = state("Film 7", ...films.filter((name) => name !== "Film 7"));
    const drawn = (rowState: HomeRowState, visit: number) => act(() => root.render(
      <HomeShelf row="episodes" state={rowState} shape="wide" actions={actions} visit={visit} onRetry={vi.fn()} onShowAll={vi.fn()}/>));
    drawn(state(...films), 0);
    scrollTo(900);
    drawn(anew, 0);
    expect(strip().scrollLeft).toBe(900);

    drawn(anew, 1);
    drawn(state(...films), 1);
    expect(strip().scrollLeft).toBe(0);
  });

  it("stays at the start when the browser snapped to the card that used to be first", () => {
    render("recent", state(...films));
    // The snap moves the strip before its scroll event arrives.
    strip().scrollLeft = 276;
    render("recent", state("New film", ...films));
    expect(strip().scrollLeft).toBe(0);
  });

  it("forgets where the old strip stood when an error note took its place", () => {
    render("recent", state(...films));
    scrollTo(900);
    render("recent", { ...state(), status: "error" });
    expect(strip()).toBeNull();
    render("recent", state(...films));
    strip().scrollLeft = 276;
    render("recent", state("New film", ...films));
    expect(strip().scrollLeft).toBe(0);
  });
});

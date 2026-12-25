import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api } from "./api";
import { HOME_LAYOUT_SAVE_MS, HomeLayoutSettings } from "./HomeLayoutSettings";
import { setLocale } from "./i18n";
import { homeCatalogRowId, homeFeedSelectionKey, homeFilterRowId, type HomeFilterRow, type HomeLayoutResponse } from "../../server/src/home";

const movie = homeCatalogRowId("cinemeta", "movie", "top");
const trending = homeCatalogRowId("extra", "movie", "trending");
const filter = (id: string, name = `Filter ${id}`): HomeFilterRow => ({
  id, name, type: "movie", libraries: [], genres: [], watched: "any", sort: "added",
});

const layout = (): HomeLayoutResponse => ({
  rows: [
    { id: "resume", kind: "builtin", label: "home.continue", shown: true, position: 0, added: true },
    { id: "favorites", kind: "builtin", label: "home.favorites", shown: true, position: 1, added: true },
    { id: "completed", kind: "builtin", label: "home.readyToPlay", shown: false, position: 2, added: true },
    { id: movie, kind: "feed", label: "Cinemeta · Popular", shown: true, position: 3, added: true },
    { id: trending, kind: "feed", label: "Extra · Trending", shown: false, position: 4, added: false },
  ],
  layout: { order: ["resume", "favorites", "completed", movie], hidden: ["completed"], feeds: [] },
  filterOptions: { tmdb: true, libraries: [] },
});

let root: Root;
let host: HTMLDivElement;
let mounted = true;
let homeLayout: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  setLocale("en");
  mounted = true;
  homeLayout = vi.spyOn(api, "homeLayout").mockImplementation(async () => layout());
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  if (mounted) act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const render = async (disabled = false) => {
  await act(async () => { root.render(<HomeLayoutSettings disabled={disabled} onError={vi.fn()}/>); });
};

const flushSave = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(HOME_LAYOUT_SAVE_MS + 20); }); };
const labels = () => [...host.querySelectorAll(".home-layout-row .home-layout-label")].map((element) => element.textContent);

describe("HomeLayoutSettings", () => {
  it("offers to read the layout again when it cannot be read back after a change", async () => {
    vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    await render();
    const before = labels();
    homeLayout.mockRejectedValueOnce(new Error("offline"));
    await act(async () => { host.querySelector<HTMLInputElement>(".home-layout-switch input")!.click(); });
    await flushSave();
    expect(host.textContent).toContain("could not be loaded");
    expect(labels()).toEqual(before);
    await act(async () => { host.querySelectorAll<HTMLInputElement>(".home-layout-switch input")[1]!.click(); });
    expect(host.textContent, "a retry would undo the change being saved").not.toContain("could not be loaded");
    homeLayout.mockRejectedValueOnce(new Error("offline"));
    await flushSave();
    const reads = homeLayout.mock.calls.length;
    homeLayout.mockResolvedValueOnce({ ...layout(), rows: layout().rows.slice(0, 2) });
    await act(async () => { [...host.querySelectorAll("button")].find((button) => button.textContent === "Try again")!.click(); });
    expect(homeLayout.mock.calls.length).toBe(reads + 1);
    expect(labels()).toHaveLength(2);
  });

  it("puts a switch back when the server refused the change", async () => {
    vi.spyOn(api, "updateSettings").mockRejectedValue(new Error("disk full"));
    await render();
    const first = () => host.querySelector<HTMLInputElement>(".home-layout-switch input")!;
    expect(first().checked).toBe(true);
    homeLayout.mockRejectedValue(new Error("offline"));
    await act(async () => { first().click(); });
    expect(first().checked).toBe(false);
    await flushSave();
    expect(first().checked).toBe(true);
    expect(host.textContent).not.toContain("could not be loaded");
  });

  it("shows the because row's built-in label", async () => {
    homeLayout.mockResolvedValueOnce({
      rows: [
        { id: "resume", kind: "builtin", label: "home.continue", shown: true, position: 0, added: true },
        { id: "because", kind: "builtin", label: "home.becauseRow", shown: true, position: 1, added: true },
      ],
      layout: { order: ["resume", "because"], hidden: [], feeds: [] },
    });
    await render();
    expect(labels()).toContain("Because you watched");
  });

  it("renders the arranged rows and the catalogues that could be added", async () => {
    await render();
    expect(labels()).toEqual(["Continue watching", "Favourites", "Ready to play", "Cinemeta · Popular (movie)"]);
    expect([...host.querySelectorAll(".home-layout-add li span")].map((element) => element.textContent)).toEqual(["Extra · Trending (movie)"]);
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Show Favourites"]')!.checked).toBe(true);
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Show Ready to play"]')!.checked).toBe(false);
  });

  it("starts the catalogue picker closed and names how many rows it offers", async () => {
    await render();
    const picker = host.querySelector<HTMLDetailsElement>("details.home-layout-add")!;
    expect(picker).not.toBeNull();
    expect(picker.open).toBe(false);
    expect(picker.querySelector("summary")?.textContent).toBe("Add a catalogue (1 available)");
  });

  it("searches offered catalogues without requiring diacritics and reports no match", async () => {
    homeLayout.mockResolvedValueOnce({
      rows: [
        { id: "resume", kind: "builtin", label: "home.continue", shown: true, position: 0, added: true },
        { id: trending, kind: "feed", label: "Přírodní · Trending", shown: false, position: 1, added: false },
      ],
      layout: { order: ["resume"], hidden: [], feeds: [] },
    });
    await render();
    const picker = host.querySelector<HTMLDetailsElement>("details.home-layout-add")!;
    await act(async () => { picker.querySelector("summary")!.click(); });
    const search = picker.querySelector<HTMLInputElement>('input[type="search"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(search, "prirodni");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(picker.querySelectorAll("li")).toHaveLength(1);
    expect(picker.textContent).not.toContain("No catalogue matches the search.");

    await act(async () => {
      setter.call(search, "missing");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(picker.querySelectorAll("li")).toHaveLength(0);
    expect(picker.textContent).toContain("No catalogue matches the search.");
  });

  it("keeps the picker open and its search after adding a catalogue", async () => {
    vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    await render();
    const picker = host.querySelector<HTMLDetailsElement>("details.home-layout-add")!;
    await act(async () => { picker.querySelector("summary")!.click(); });
    const search = picker.querySelector<HTMLInputElement>('input[type="search"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(search, "Extra");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      picker.querySelector<HTMLButtonElement>('button[aria-label="Add Extra · Trending (movie)"]')!.click();
    });
    // The server answers with the catalogue added, so nothing is left to offer.
    homeLayout.mockImplementation(async () => {
      const next = layout();
      return { ...next, rows: next.rows.map((row) => row.id === trending ? { ...row, added: true, shown: true } : row),
        layout: { ...next.layout, order: [...next.layout.order, trending], feeds: [homeFeedSelectionKey("extra", "movie", "trending")] } };
    });
    await flushSave();
    expect(homeLayout).toHaveBeenCalledTimes(2);
    const live = host.querySelector<HTMLDetailsElement>("details.home-layout-add");
    expect(live).toBe(picker);
    expect(live!.open).toBe(true);
    expect(live!.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe("Extra");
    expect(live!.textContent).toContain("No catalogue matches the search.");
  });

  it("tells two catalogues of the same name apart by their type", async () => {
    const movieTop = homeCatalogRowId("cinemeta", "movie", "top");
    const seriesTop = homeCatalogRowId("cinemeta", "series", "top");
    homeLayout.mockResolvedValue({
      rows: [
        { id: movieTop, kind: "feed", label: "Cinemeta · Popular", shown: true, position: 0, added: true },
        { id: seriesTop, kind: "feed", label: "Cinemeta · Popular", shown: true, position: 1, added: true },
      ],
      layout: { order: [movieTop, seriesTop], hidden: [], feeds: [] },
    });
    await render();
    expect(labels()).toEqual(["Cinemeta · Popular (movie)", "Cinemeta · Popular (series)"]);
  });

  it("treats a pinned list as a built-in row and never offers it as a catalogue", async () => {
    homeLayout.mockResolvedValueOnce({
      rows: [
        { id: "resume", kind: "builtin", label: "home.continue", shown: true, position: 0, added: true },
        { id: "list:lst_weekend", kind: "list", label: "Weekend", shown: true, position: 1, added: true },
        { id: trending, kind: "feed", label: "Extra · Trending", shown: false, position: 2, added: false },
      ],
      layout: { order: ["resume", "list:lst_weekend"], hidden: [], feeds: [] },
    });
    await render();
    expect(labels()).toEqual(["Continue watching", "WeekendList"]);
    expect([...host.querySelectorAll(".home-layout-badge")].map((badge) => badge.textContent)).toEqual(["List"]);
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Move Weekend up"]')!.disabled).toBe(false);
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Move Weekend down"]')!.disabled).toBe(true);
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Show Weekend"]')!.checked).toBe(true);
    expect([...host.querySelectorAll(".home-layout-add li span")].map((element) => element.textContent)).toEqual(["Extra · Trending (movie)"]);
  });

  it("saves a pinned list's new position and hidden state", async () => {
    const update = vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    homeLayout.mockResolvedValue({
      rows: [
        { id: "resume", kind: "builtin", label: "home.continue", shown: true, position: 0, added: true },
        { id: "list:lst_weekend", kind: "list", label: "Weekend", shown: true, position: 1, added: true },
      ],
      layout: { order: ["resume", "list:lst_weekend"], hidden: [], feeds: [] },
    });
    await render();
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Move Weekend up"]')!.click(); });
    await flushSave();
    expect(update).toHaveBeenCalledWith({ homeLayout: { order: ["list:lst_weekend", "resume"], hidden: [], feeds: [] } });
    await act(async () => { host.querySelector<HTMLInputElement>('input[aria-label="Show Weekend"]')!.click(); });
    await flushSave();
    expect(update).toHaveBeenLastCalledWith({ homeLayout: { order: ["resume", "list:lst_weekend"], hidden: ["list:lst_weekend"], feeds: [] } });
  });

  it("hides a row when its switch is turned off", async () => {
    const update = vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    await render();
    await act(async () => { host.querySelector<HTMLInputElement>('input[aria-label="Show Favourites"]')!.click(); });
    await flushSave();
    expect(update).toHaveBeenCalledWith({ homeLayout: { order: ["resume", "favorites", "completed", movie], hidden: ["completed", "favorites"], feeds: [] } });
  });

  it("saves a Spotlight row choice with the rest of the Home layout", async () => {
    const update = vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    await render();
    const option = [...host.querySelectorAll<HTMLLabelElement>(".home-spotlight-settings label")]
      .find((label) => label.textContent?.includes("Continue watching"))!;
    await act(async () => { option.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    await flushSave();
    expect(update).toHaveBeenCalledWith({
      homeLayout: {
        order: ["resume", "favorites", "completed", movie],
        hidden: ["completed"],
        feeds: [],
        spotlight: ["resume"],
      },
    });
  });

  it("stops at three spotlight rows and omits confirm and hidden rows", async () => {
    homeLayout.mockResolvedValueOnce({
      rows: [
        { id: "resume", kind: "builtin", label: "home.continue", shown: true, position: 0, added: true },
        { id: "favorites", kind: "builtin", label: "home.favorites", shown: true, position: 1, added: true },
        { id: "completed", kind: "builtin", label: "home.readyToPlay", shown: false, position: 2, added: true },
        { id: movie, kind: "feed", label: "Cinemeta · Popular", shown: true, position: 3, added: true },
        { id: trending, kind: "feed", label: "Extra · Trending", shown: true, position: 4, added: true },
        { id: "confirm", kind: "builtin", label: "home.toConfirm", shown: true, position: 5, added: true },
      ],
      layout: {
        order: ["resume", "favorites", "completed", movie, trending, "confirm"],
        hidden: ["completed"],
        feeds: [],
        spotlight: ["resume", "favorites", movie],
      },
      filterOptions: { tmdb: true, libraries: [] },
    });
    await render();
    const labels = [...host.querySelectorAll<HTMLLabelElement>(".home-spotlight-settings label")].map((label) => label.textContent);
    expect(labels).toEqual(["Continue watching", "Favourites", "Cinemeta · Popular (movie)", "Extra · Trending (movie)"]);
    const inputs = [...host.querySelectorAll<HTMLInputElement>(".home-spotlight-settings input")];
    expect(inputs.slice(0, 3).every((input) => input.checked && !input.disabled)).toBe(true);
    expect(inputs[3]?.checked).toBe(false);
    expect(inputs[3]?.disabled).toBe(true);
    expect(host.querySelector(".home-spotlight-settings small")?.textContent).toContain("Three rows are chosen");
  });

  it("saves the new order when a row is moved up", async () => {
    const update = vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    await render();
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Move Favourites up"]')!.click(); });
    await flushSave();
    expect(update).toHaveBeenCalledWith({ homeLayout: { order: ["favorites", "resume", "completed", movie], hidden: ["completed"], feeds: [] } });
  });

  it("adds a catalogue feed the account could use", async () => {
    const update = vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    await render();
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Add Extra · Trending (movie)"]')!.click(); });
    await flushSave();
    expect(update).toHaveBeenCalledWith({ homeLayout: { order: ["resume", "favorites", "completed", movie], hidden: ["completed"], feeds: [homeFeedSelectionKey("extra", "movie", "trending")] } });
  });

  it("sends a change that was still waiting when the section unmounts", async () => {
    const update = vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    await render();
    await act(async () => { host.querySelector<HTMLInputElement>('input[aria-label="Show Favourites"]')!.click(); });
    expect(update).not.toHaveBeenCalled();
    mounted = false;
    await act(async () => { root.unmount(); });
    expect(update).toHaveBeenCalledWith({ homeLayout: { order: ["resume", "favorites", "completed", movie], hidden: ["completed", "favorites"], feeds: [] } });
  });

  it("says that a change sent on leaving was not saved", async () => {
    vi.spyOn(api, "updateSettings").mockRejectedValue(new Error("offline"));
    const onError = vi.fn();
    await act(async () => { root.render(<HomeLayoutSettings disabled={false} onError={onError}/>); });
    await act(async () => { host.querySelector<HTMLInputElement>('input[aria-label="Show Favourites"]')!.click(); });
    mounted = false;
    await act(async () => { root.unmount(); });
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("does not let a slow reload overwrite a newer edit", async () => {
    let release: ((value: HomeLayoutResponse) => void) | undefined;
    const slow = new Promise<HomeLayoutResponse>((resolve) => { release = resolve; });
    homeLayout.mockResolvedValueOnce(layout());
    homeLayout.mockReturnValueOnce(slow);
    vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    await render();
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Move Favourites up"]')!.click(); });
    await flushSave();
    await act(async () => { host.querySelector<HTMLInputElement>('input[aria-label="Show Ready to play"]')!.click(); });
    await act(async () => { release!(layout()); await Promise.resolve(); });
    expect(labels()).toEqual(["Favourites", "Continue watching", "Ready to play", "Cinemeta · Popular (movie)"]);
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Show Ready to play"]')!.checked).toBe(true);
  });

  it("offers confirm only a show/hide switch, with no move buttons", async () => {
    homeLayout.mockResolvedValueOnce({
      rows: [
        { id: "resume", kind: "builtin", label: "home.continue", shown: true, position: 0, added: true },
        { id: "confirm", kind: "builtin", label: "home.toConfirm", shown: true, position: 1, added: true },
        { id: "favorites", kind: "builtin", label: "home.favorites", shown: true, position: 2, added: true },
      ],
      layout: { order: ["resume", "confirm", "favorites"], hidden: [], feeds: [] },
    });
    await render();
    const byLabel = (text: string) => [...host.querySelectorAll<HTMLLIElement>(".home-layout-row")]
      .find((element) => element.querySelector(".home-layout-label")!.textContent === text)!;
    expect(byLabel("To confirm").querySelectorAll("button").length).toBe(0);
    expect(byLabel("To confirm").querySelector('input[role="switch"]')).not.toBeNull();
    expect(byLabel("Favourites").querySelectorAll("button").length).toBe(2);
  });

  it("clears the layout on reset", async () => {
    const update = vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    await render();
    await act(async () => { host.querySelector<HTMLButtonElement>(".home-layout-section .setting-actions button")!.click(); });
    expect(update).toHaveBeenCalledWith({ homeLayout: null });
  });

  it("disables its controls for a restricted account", async () => {
    await render(true);
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Show Favourites"]')!.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>('button[aria-label="Move Favourites up"]')!.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>(".home-layout-section .setting-actions button")!.disabled).toBe(true);
  });

  it("shows a filter row's name and badge and opens it filled for editing", async () => {
    const saved = filter("aaaaaaaaaaaa", "Short comedies");
    homeLayout.mockResolvedValueOnce({
      rows: [
        { id: "resume", kind: "builtin", label: "home.continue", shown: true, position: 0, added: true },
        { id: homeFilterRowId(saved.id), kind: "filter", label: saved.name, shown: true, position: 1, added: true },
      ],
      layout: { order: ["resume", homeFilterRowId(saved.id)], hidden: [], feeds: [], filters: [saved] },
      filterOptions: { tmdb: true, libraries: [] },
    });
    await render();
    const row = [...host.querySelectorAll<HTMLLIElement>(".home-layout-row")]
      .find((element) => element.querySelector(".home-layout-label")?.textContent?.includes("Short comedies"))!;
    expect(row.querySelector(".home-layout-badge")?.textContent).toBe("Filter");
    await act(async () => { row.querySelector<HTMLButtonElement>('button[aria-label="Edit"]')!.click(); });
    expect(host.querySelector<HTMLInputElement>('input[placeholder="Unwatched comedies"]')!.value).toBe("Short comedies");
  });

  it("deletes a filter from the filters, order and hidden rows", async () => {
    const saved = filter("bbbbbbbbbbbb", "Deleted row");
    const id = homeFilterRowId(saved.id);
    homeLayout.mockResolvedValueOnce({
      rows: [
        { id: "resume", kind: "builtin", label: "home.continue", shown: true, position: 0, added: true },
        { id, kind: "filter", label: saved.name, shown: false, position: 1, added: true },
      ],
      layout: { order: ["resume", id], hidden: [id], feeds: [], filters: [saved] },
      filterOptions: { tmdb: true, libraries: [] },
    });
    const update = vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    await render();
    const row = [...host.querySelectorAll<HTMLLIElement>(".home-layout-row")]
      .find((element) => element.querySelector(".home-layout-label")?.textContent?.includes("Deleted row"))!;
    await act(async () => { row.querySelector<HTMLButtonElement>('button[aria-label="Delete row"]')!.click(); });
    await flushSave();
    expect(update).toHaveBeenCalledWith({
      homeLayout: { order: ["resume"], hidden: [], feeds: [], filters: [] },
    });
  });

  it("appends a new filter without an id", async () => {
    const update = vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    await render();
    await act(async () => { host.querySelector<HTMLButtonElement>(".home-layout-filter-add button")!.click(); });
    const input = host.querySelector<HTMLInputElement>('input[placeholder="Unwatched comedies"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "Evening");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      [...host.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent === "Save")!.click();
    });
    await flushSave();
    expect(update).toHaveBeenCalledWith({
      homeLayout: {
        order: ["resume", "favorites", "completed", movie],
        hidden: ["completed"],
        feeds: [],
        filters: [{
          name: "Evening", type: "movie", libraries: [], genres: [], watched: "any", sort: "added",
        }],
      },
    });
  });

  it("disables adding filtered rows at the account limit", async () => {
    const filters = Array.from({ length: 10 }, (_, index) => filter(`cccccccccc${String(index).padStart(2, "0")}`));
    const ids = filters.map((held) => homeFilterRowId(held.id));
    homeLayout.mockResolvedValueOnce({
      rows: [
        { id: "resume", kind: "builtin", label: "home.continue", shown: true, position: 0, added: true },
        ...filters.map((held, index): HomeLayoutResponse["rows"][number] => ({
          id: ids[index]!, kind: "filter", label: held.name, shown: true, position: index + 1, added: true,
        })),
      ],
      layout: { order: ["resume", ...ids], hidden: [], feeds: [], filters },
      filterOptions: { tmdb: true, libraries: [] },
    });
    await render();
    const add = host.querySelector<HTMLButtonElement>(".home-layout-filter-add button")!;
    expect(add.disabled).toBe(true);
    expect(host.querySelector(".home-layout-filter-add small")?.textContent).toContain("at most 10");
  });
});

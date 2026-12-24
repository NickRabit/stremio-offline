import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api, ApiError } from "./api";
import { useCatalogLoader, type CatalogLoader } from "./use-catalog-loader";
import type { BrowseCatalog } from "./catalog-picker-model";
import type { Meta } from "./types";

let catalog: BrowseCatalog = { addonKey: "addon", addonName: "Addon", type: "movie", id: "top" };
const films = (start: number, count: number): Meta[] =>
  Array.from({ length: count }, (_, i) => ({ type: "movie", id: `tt${start + i}`, name: `Film ${start + i}` }));

let root: Root;
let hook: CatalogLoader;
let onError: () => void = () => undefined;
const Probe = ({ view = "catalog", query = "" }: { view?: string; query?: string }) => {
  hook = useCatalogLoader({
    view, query, scopeValue: "", scope: {}, typeFilter: "", effectiveTypeFilter: "", genre: "",
    catalog, resetKey: 0, searchSessionEnabled: false,
    onFirstPageStart: () => undefined, onItems: () => undefined, onRecordSearch: () => undefined,
    onSearchReset: () => undefined, onError: () => onError(), onBusyChange: () => undefined,
  });
  return null;
};

beforeEach(() => {
  catalog = { addonKey: "addon", addonName: "Addon", type: "movie", id: "top" };
  onError = () => undefined;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

it("a scroll that lands between a failed page and its render does not ask for the page again", async () => {
  let failNext = true;
  const catalogSpy = vi.spyOn(api, "catalog").mockImplementation(async (_catalog, _search, skip = 0) => {
    if (skip === 0) return films(0, 80);
    if (failNext) {
      failNext = false;
      throw new Error("Outbound request timed out");
    }
    return films(skip, 1);
  });
  await act(async () => root.render(<Probe/>));
  expect(hook.items).toHaveLength(80);

  // The grid's scroll handler belongs to this render. The scroll it receives right after the page
  // fails (the toolbar folding resizes the grid) can come before React renders the failure.
  const lastRender = hook;
  onError = () => queueMicrotask(() => lastRender.autoLoadPage());
  await act(async () => lastRender.autoLoadPage());
  expect(lastRender.pageFailed).toBe(false);
  expect(hook.pageFailed).toBe(true);
  expect(hook.loadingMore).toBe(false);
  expect(catalogSpy.mock.calls.filter(([, , skip]) => skip === 80)).toHaveLength(1);

  onError = () => undefined;
  await act(async () => hook.loadPage(false));
  expect(hook.pageFailed).toBe(false);
  expect(hook.items.map((item) => item.id)).toContain("tt80");
});

it("asks again for a first page that failed once the viewer comes back", async () => {
  let down = true;
  vi.spyOn(api, "catalog").mockImplementation(async () => {
    if (down) throw new Error("unreachable");
    return films(0, 3);
  });
  await act(async () => root.render(<Probe/>));
  expect([hook.items.length, hook.pageFailed]).toEqual([0, true]);

  down = false;
  await act(async () => root.render(<Probe view="home"/>));
  await act(async () => root.render(<Probe/>));
  expect([hook.items.length, hook.pageFailed]).toEqual([3, false]);
});

it("searches again after the viewer left before the search answered", async () => {
  let answers = false;
  vi.spyOn(api, "search").mockImplementation((_query, options) => answers
    ? Promise.resolve({ items: films(0, 2), sources: 1, cursor: "", hasMore: false } as Awaited<ReturnType<typeof api.search>>)
    : new Promise((_resolve, reject) => {
      options!.signal!.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    }));
  await act(async () => root.render(<Probe query="film"/>));
  await act(async () => root.render(<Probe view="home" query="film"/>));

  answers = true;
  await act(async () => root.render(<Probe query="film"/>));
  expect([hook.items.length, hook.pageFailed]).toEqual([2, false]);
});

const refused = () => new ApiError("The addon answered with error 404.", 502, undefined, "err.addonHttp", { status: 404 });
const pagesThenRefuses = () => vi.spyOn(api, "catalog").mockImplementation(async (_catalog, _search, skip = 0) => {
  if (skip === 0) return films(0, 80);
  throw refused();
});

it("takes a refused second page for the end where the catalogue never promised one", async () => {
  pagesThenRefuses();
  const failed = vi.fn();
  onError = failed;
  await act(async () => root.render(<Probe/>));
  await act(async () => hook.loadPage(false));
  expect([hook.items.length, hook.hasMore, hook.pageFailed]).toEqual([80, false, false]);
  expect(failed).not.toHaveBeenCalled();
});

it("reports a refused page where the catalogue declares paging, and any other failure everywhere", async () => {
  catalog = { ...catalog, extra: [{ name: "skip" }] } as BrowseCatalog;
  pagesThenRefuses();
  await act(async () => root.render(<Probe/>));
  await act(async () => hook.loadPage(false));
  expect([hook.items.length, hook.hasMore, hook.pageFailed]).toEqual([80, true, true]);
});

it("still reports a refused first page", async () => {
  vi.spyOn(api, "catalog").mockRejectedValue(refused());
  await act(async () => root.render(<Probe/>));
  expect([hook.items.length, hook.pageFailed]).toEqual([0, true]);
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ConfirmHost } from "./confirm-dialog";
import { App } from "./App";
import { setLocale } from "./i18n";
import { leaveWatchedOps, watchedOps } from "./pending-library-ops";
import type { BrowseItem, BrowseResult, Settings, UserViews } from "./types";
import { emptyViews } from "./views";

const libraryId = "lib_ab12cd34";
const settings: Settings = {
  concurrentDownloads: 1, parallelPerProvider: 1, downloadSegments: 2,
  uiLanguage: "en", audioLanguage: "en", subtitleLanguage: "en", downloadTitleLanguage: "ui",
  mergeByName: true, streamSort: "rule:balanced", trackProgress: true, showResumeRow: true,
  upNextAt: "end", skipSegmentsAuto: false,
  libraryAutoScan: true, libraryScanPauseOnDownload: false, secureMode: true, addonRefreshHours: 24,
  tileSize: "medium", catalogTileShape: "poster", libraryTileShape: "poster",
  favoritesTileShape: "poster", resumeTileShape: "poster", followingTileShape: "poster", listsTileShape: "poster",
  homeTileShape: "wide", searchTileShape: "poster", startView: "library", libraryShelf: "resume",
  realDebridConfigured: false, tmdbConfigured: false,
};
const library = {
  id: libraryId, name: "Films", type: "mixed", root: "/downloads", enabled: true, order: 0,
  addedAt: "2026-01-01T00:00:00.000Z", writeArtwork: false, autoScanMetadata: true,
  unreachable: false, readOnly: false, writable: true, defaultMovie: true, defaultSeries: true,
  titles: 1, files: 1, bytes: 1,
};

const folder = (name: string): BrowseItem => ({
  kind: "folder", path: `Films/${name}`, name, fileCount: 1, size: 1,
  match: "unmatched", favorite: false,
});
const page = (items: BrowseItem[], total = items.length, pending = false): BrowseResult =>
  ({ path: "", items, total, pending });
const named = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, index) => folder(`${prefix} ${String(index + 1).padStart(2, "0")}`));
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Gate {
  active: boolean;
  matches: (url: URL) => boolean;
  promise: Promise<void>;
}

let root: Root;
let host: HTMLDivElement;
let browseUrls: URL[];
let favoritesUrls: URL[];
let browseReply: (url: URL) => Response | Promise<Response>;
let favoritesReply: (url: URL) => Response | Promise<Response>;
let viewsReply: UserViews;
let librariesReply: unknown[];
let accountReply: Record<string, unknown>;
let gates: Map<number, Gate>;
let gateReleases: Array<() => void>;

const hold = (matches: (url: URL) => boolean) => {
  const id = gates.size + gateReleases.length + 1;
  let releaseGate!: () => void;
  const gate: Gate = {
    active: true,
    matches,
    promise: new Promise<void>((resolve) => { releaseGate = resolve; }),
  };
  const release = () => {
    if (!gate.active) return;
    gate.active = false;
    gates.delete(id);
    releaseGate();
  };
  gates.set(id, gate);
  gateReleases.push(release);
  return release;
};
const waitAtGate = async (url: URL) => {
  const waiting = [...gates.values()].filter((gate) => gate.active && gate.matches(url));
  await Promise.all(waiting.map((gate) => gate.promise));
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  sessionStorage.clear();
  localStorage.clear();
  vi.stubGlobal("matchMedia", () => ({
    matches: false, media: "", onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(1000);
  Element.prototype.scrollTo = () => undefined;
  browseUrls = [];
  favoritesUrls = [];
  browseReply = () => json(page([folder("Films")]));
  favoritesReply = () => json({ items: [], total: 0, pending: false });
  viewsReply = emptyViews();
  librariesReply = [library];
  accountReply = { username: "alice", role: "admin", language: "en" };
  gates = new Map();
  gateReleases = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://test");
    const path = url.pathname;
    if (path === "/api/status") return json({ status: "ok", version: "test", searchEverywhere: false });
    if (path === "/api/auth/me") return json(accountReply);
    if (path === "/api/addons" || path === "/api/catalogs" || path === "/api/searchable" || path === "/api/languages") return json([]);
    if (path === "/api/libraries") return json(librariesReply);
    if (path === "/api/views") {
      await waitAtGate(url);
      return json(viewsReply);
    }
    if (path === "/api/settings") return json(settings);
    if (path === "/api/downloads") return json({ jobs: [], halt: null, deviceTransfers: [] });
    if (path === "/api/follows") return json({ follows: [] });
    if (path === "/api/follows/new-episodes") return json({ items: [] });
    if (path === "/api/search/state") return json({ saveHistory: false, liveSearch: false, defaultOrder: "source", recent: [] });
    if (path === "/api/search/preferences") return json({ liveSearch: false });
    if (path === "/api/source-profiles") return json({ profiles: [] });
    if (path === "/api/watchlist" || path === "/api/progress") return json([]);
    if (path === "/api/remote-libraries") return json({ libraries: [] });
    if (path === "/api/library/scan") return json({ status: "idle", total: 0, done: 0, matched: 0, skipped: 0, failed: 0 });
    if (path === "/api/library/suggestions" || path === "/api/library/ops" || path === "/api/library/ops/active") return json({ items: [], total: 0, jobs: [] });
    if (path === "/api/library/browse") {
      browseUrls.push(url);
      await waitAtGate(url);
      return browseReply(url);
    }
    if (path === "/api/favorites" || path === "/api/library/favorites") {
      favoritesUrls.push(url);
      await waitAtGate(url);
      return favoritesReply(url);
    }
    return json({}, 404);
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  for (const release of gateReleases) release();
  await flush();
  if (vi.isFakeTimers()) vi.useRealTimers();
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
    else await new Promise((done) => setTimeout(done, 0));
  });
};

const until = async (ready: () => boolean, message = "condition") => {
  for (let step = 0; step < 300 && !ready(); step += 1) await flush();
  expect(ready(), message).toBe(true);
};
const insidePocketApp = () => {
  const postMessage = vi.fn();
  vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
  Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage } } } });
  return postMessage;
};
const tellPocket = (titles: unknown[]) =>
  act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: titles })); });

const openLibrary = async (app = <App/>) => {
  await act(async () => { root.render(app); });
  await until(() => host.querySelector('button[aria-label="Library"]') !== null, "Library navigation");
  await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Library"]')!.click(); });
  await until(() => host.querySelector("main.view-library .browse-bar") !== null, "library browser");
};

const typeFilter = async (value: string) => {
  const input = host.querySelector<HTMLInputElement>('input[aria-label="Filter the library"]');
  expect(input, "library filter").toBeTruthy();
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(input, value);
    input!.dispatchEvent(new Event("input", { bubbles: true }));
  });
  // The listing is read once the typing rests.
  await act(async () => {
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(250);
    else await new Promise((resolve) => setTimeout(resolve, 250));
  });
};

const labels = () => [...host.querySelectorAll(".browse-panel .browse-item .library-copy > strong")]
  .map((node) => node.textContent ?? "");
const browseLoading = () => host.querySelector(".browse-panel .loading");
const queried = (query: string) => (url: URL) => url.pathname === "/api/library/browse"
  && url.searchParams.get("query") === query;
const unfiltered = (url: URL) => url.pathname === "/api/library/browse"
  && url.searchParams.get("query") === null;
const browseWithLimit = (limit: string) => (url: URL) => url.pathname === "/api/library/browse"
  && url.searchParams.get("query") === null && url.searchParams.get("limit") === limit;

describe("library browsing", () => {
  it("says how much of a folder is in the device when only a part of it is", async () => {
    browseReply = () => json(page([{ ...folder("Part"), fileCount: 3, knownCount: 8 }, { ...folder("Whole"), fileCount: 8, knownCount: 8 }] as BrowseItem[]));
    await openLibrary();
    await until(() => labels().length === 2, "folders");
    const items = [...host.querySelectorAll(".browse-panel .browse-item")].map((node) => node.textContent ?? "");
    expect(items[0]).toContain("3 of 8 on this device");
    expect(items[1]).toContain("8 files");
  });

  it("drops a late answer for a filter that has already changed", async () => {
    const releaseFirst = hold(unfiltered);
    browseReply = (url) => json(url.searchParams.get("query") === "Filtered"
      ? page([folder("Filtered result")])
      : page([folder("Earlier result")]));

    await openLibrary();
    await until(() => browseUrls.length > 0, "held library listing");
    await typeFilter("Filtered");
    await until(() => labels().includes("Filtered result"), "filtered listing");
    expect(labels()).not.toContain("Earlier result");

    releaseFirst();
    await flush();
    await flush();

    expect(labels()).toEqual(["Filtered result"]);
  });

  it("keeps a superseded listing failure off the screen", async () => {
    const releaseFirst = hold(unfiltered);
    browseReply = (url) => url.searchParams.get("query") === "Filtered"
      ? json(page([folder("Filtered result")]))
      : json({ error: "old listing failed" }, 500);

    await openLibrary();
    await until(() => browseUrls.length > 0, "held library listing");
    await typeFilter("Filtered");
    await until(() => labels().includes("Filtered result"), "filtered listing");

    releaseFirst();
    await flush();
    await flush();

    expect(host.querySelector(".toast.error")).toBeNull();
    expect(labels()).toEqual(["Filtered result"]);
  });

  it("appends the next page after sixty items", async () => {
    const items = named("Entry", 61);
    const releaseLoadMore = hold((url) => url.pathname === "/api/library/browse"
      && url.searchParams.get("skip") === "60");
    browseReply = (url) => json(url.searchParams.get("skip") === "60"
      ? page([items[60]!], 61)
      : page(items.slice(0, 60), 61));

    await openLibrary();
    await until(() => labels().length === 60 && host.querySelector(".load-more button") !== null, "first page");

    await act(async () => { host.querySelector<HTMLButtonElement>(".browse-panel .load-more button")!.click(); });
    await until(() => browseUrls.some((url) => url.searchParams.get("skip") === "60"), "load more request");
    releaseLoadMore();
    await until(() => labels().length === 61, "second page");

    const loadMore = browseUrls.find((url) => url.searchParams.get("skip") === "60");
    expect(loadMore?.searchParams.get("skip")).toBe("60");
    expect(labels()).toEqual(items.map((item) => item.kind === "folder" ? item.name : ""));
  });

  it("does not ask for a page that failed again until somebody does", async () => {
    const items = named("Entry", 61);
    let down = true;
    const second = () => browseUrls.filter((url) => url.searchParams.get("skip") === "60").length;
    browseReply = (url) => url.searchParams.get("skip") !== "60" ? json(page(items.slice(0, 60), 61))
      : down ? json({ error: "down" }, 500) : json(page([items[60]!], 61));

    await openLibrary();
    await until(() => labels().length === 60 && host.querySelector(".browse-scroll") !== null, "first page");
    const scroller = host.querySelector<HTMLElement>(".browse-scroll")!;
    scroller.scrollTop = 600;
    const rest = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 60)); });
    // The page holds its scroll for a few frames after it opens.
    for (let turn = 0; turn < 20 && !second(); turn += 1) {
      await act(async () => { scroller.dispatchEvent(new Event("scroll")); });
      await rest();
    }
    for (let turn = 0; turn < 4; turn += 1) {
      await act(async () => { scroller.dispatchEvent(new Event("scroll")); });
      await rest();
    }
    expect(second()).toBe(1);

    down = false;
    const button = host.querySelector<HTMLButtonElement>(".browse-panel .load-more button")!;
    expect(button.textContent).toContain("Try again");
    await act(async () => { button.click(); });
    await until(() => labels().length === 61, "second page");
  });

  it("keeps the appended page when the artwork re-read lands after it", async () => {
    vi.useFakeTimers();
    const items = named("Entry", 61);
    const releaseLoadMore = hold((url) => url.pathname === "/api/library/browse"
      && url.searchParams.get("skip") === "60");
    browseReply = (url) => json(url.searchParams.get("skip") === "60"
      ? page([items[60]!], 61)
      : { ...page(items.slice(0, 60), 61), pending: true });
    const firstPage = (url: URL) => !url.searchParams.has("skip") && !url.searchParams.has("prewarm");

    await openLibrary();
    await until(() => labels().length === 60 && host.querySelector(".load-more button") !== null, "first page");
    const readsBefore = browseUrls.filter(firstPage).length;
    const releaseReread = hold((url) => url.pathname === "/api/library/browse" && firstPage(url));

    await act(async () => { host.querySelector<HTMLButtonElement>(".browse-panel .load-more button")!.click(); });
    await until(() => browseUrls.some((url) => url.searchParams.get("skip") === "60"), "load more request");
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await until(() => browseUrls.filter(firstPage).length > readsBefore, "artwork re-read");

    releaseLoadMore();
    await until(() => labels().length === 61, "second page");
    releaseReread();
    await flush();
    await flush();

    expect(labels()).toEqual(items.map((item) => item.kind === "folder" ? item.name : ""));
  });

  it("reads the listing once on entering the library", async () => {
    vi.useFakeTimers();
    browseReply = () => json(page(named("Entry", 3), 3));
    await openLibrary();
    await until(() => labels().length === 3, "first page");
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(browseUrls.filter((url) => !url.searchParams.has("prewarm"))).toHaveLength(1);
  });

  it("re-reads every loaded entry when the artwork re-read starts after an appended page", async () => {
    vi.useFakeTimers();
    const items = named("Entry", 61);
    browseReply = (url) => {
      if (url.searchParams.get("skip") === "60") return json({ ...page([items[60]!], 61), pending: true });
      return json({ ...page(items.slice(0, Number(url.searchParams.get("limit") ?? 60)), 61), pending: true });
    };
    const firstPage = (url: URL) => !url.searchParams.has("skip") && !url.searchParams.has("prewarm");

    await openLibrary();
    await until(() => labels().length === 60 && host.querySelector(".load-more button") !== null, "first page");
    const readsBefore = browseUrls.filter(firstPage).length;
    await act(async () => { host.querySelector<HTMLButtonElement>(".browse-panel .load-more button")!.click(); });
    await until(() => labels().length === 61, "second page");

    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    await until(() => browseUrls.filter(firstPage).length > readsBefore, "artwork re-read");
    await flush();
    await flush();

    expect(browseUrls.filter(firstPage).at(-1)!.searchParams.get("limit")).toBe("61");
    expect(labels()).toEqual(items.map((item) => item.kind === "folder" ? item.name : ""));
  });

  it("uses the saved library sort for the first listing", async () => {
    viewsReply = {
      ...emptyViews(),
      libraries: {
        [libraryId]: { sort: "size", order: "desc", favoritesOnly: false, groupSeries: false, view: "grid" },
      },
    };
    const releaseViews = hold((url) => url.pathname === "/api/views");

    await openLibrary();
    releaseViews();
    await until(() => browseUrls.length > 0, "first library listing");

    expect(browseUrls[0]!.searchParams.get("sort")).toBe("size");
    expect(browseUrls[0]!.searchParams.get("order")).toBe("desc");
    expect(browseUrls.some((url) => url.searchParams.get("sort") === "name")).toBe(false);
  });

  it("keeps the busy indicator tied to the newest listing as older requests settle", async () => {
    const releaseFirst = hold(unfiltered);
    const releaseLatest = hold(queried("Second"));
    browseReply = (url) => {
      const query = url.searchParams.get("query");
      if (query === "First") return json(page([folder("First result")]));
      if (query === "Second") return json(page([folder("Second result")]));
      return json(page([folder("Earlier result")]));
    };

    await openLibrary();
    await until(() => browseUrls.length > 0, "held first listing");
    expect(browseLoading()).not.toBeNull();

    await typeFilter("First");
    await until(() => labels().includes("First result"), "first filtered listing");
    expect(browseLoading()).toBeNull();

    await typeFilter("Second");
    await until(() => browseUrls.some((url) => url.searchParams.has("query") && url.searchParams.get("query") === "Second"), "held newer listing");
    expect(browseLoading()).not.toBeNull();

    releaseFirst();
    await flush();
    expect(browseLoading()).not.toBeNull();

    releaseLatest();
    await until(() => labels().includes("Second result"), "newest filtered listing");
    expect(labels()).toEqual(["Second result"]);
    expect(browseLoading()).toBeNull();
  });

  it("refreshes pending artwork with the loaded count and drops a refresh after a filter changes", async () => {
    vi.useFakeTimers();
    let refreshAnswers = 0;
    const firstPage = named("Artwork", 60);
    const loadedPage = named("Artwork", 61);
    const refreshed = named("Refreshed", 61);
    browseReply = (url) => {
      const query = url.searchParams.get("query");
      if (query === "Filtered") return json(page([folder("Filtered result")]));
      if (url.searchParams.get("skip") === "60") return json(page([loadedPage[60]!], 61, true));
      if (url.searchParams.get("limit") === "61") {
        refreshAnswers += 1;
        return json(refreshAnswers === 1
          ? page(refreshed, 61, true)
          : page([folder("Stale refresh")], 61));
      }
      return json(page(firstPage, 61, true));
    };

    try {
      await openLibrary();
      await until(() => labels().length === 60 && host.querySelector(".load-more button") !== null, "pending first page");
      await act(async () => { host.querySelector<HTMLButtonElement>(".load-more button")!.click(); });
      await until(() => labels().length === 61, "loaded second page");

      const releaseFirstRefresh = hold(browseWithLimit("61"));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      await until(() => browseUrls.some(browseWithLimit("61")), "artwork refresh");
      const refresh = browseUrls.find(browseWithLimit("61"))!;
      expect(refresh.searchParams.get("limit")).toBe("61");
      expect(refresh.searchParams.has("skip")).toBe(false);

      releaseFirstRefresh();
      await until(() => labels()[0] === "Refreshed 01" && labels().length === 61, "refreshed artwork page");

      const releaseStaleRefresh = hold(browseWithLimit("61"));
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      await until(() => browseUrls.filter(browseWithLimit("61")).length >= 2, "second artwork refresh");

      await typeFilter("Filtered");
      await until(() => labels().includes("Filtered result"), "listing after filter change");
      releaseStaleRefresh();
      await flush();
      await flush();

      expect(labels()).toEqual(["Filtered result"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens the favourites path through its own endpoint instead of browsing the library", async () => {
    browseReply = () => json(page([{
      ...folder("Favourites"),
      path: ":favorites",
    }]));
    favoritesReply = () => json(page([folder("Favourite item")]));

    await openLibrary();
    await until(() => host.querySelector('[data-path=":favorites"] .library-open') !== null, "favourites path");
    const libraryRequests = browseUrls.length;

    await act(async () => { host.querySelector<HTMLButtonElement>('[data-path=":favorites"] .library-open')!.click(); });
    await until(() => favoritesUrls.length === 1 && labels().includes("Favourite item"), "favourites listing");

    expect(browseUrls).toHaveLength(libraryRequests);
    expect(favoritesUrls[0]!.pathname).toBe("/api/library/favorites");
  });

  it("finds the file it was sent to once a failed page is asked for again", async () => {
    const jumped = vi.fn();
    vi.stubGlobal("CSS", { ...globalThis.CSS, escape: (value: string) => value });
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: jumped });
    const wanted = {
      kind: "file", path: "Films/Wanted.mkv", name: "Wanted.mkv", label: "Wanted", size: 1, match: "unmatched", favorite: true,
      progress: { position: 1, duration: 4 },
    } as unknown as BrowseItem;
    const items = named("Entry", 60);
    let down = true;
    browseReply = (url) => {
      if (url.searchParams.get("path") !== "Films") return json(page([{ ...folder("Favourites"), path: ":favorites" }]));
      if (url.searchParams.get("skip") !== "60") return json({ ...page(items, 61), path: "Films" });
      return down ? json({ error: "down" }, 500) : json({ ...page([wanted], 61), path: "Films" });
    };
    favoritesReply = () => json(page([wanted]));

    await openLibrary();
    await until(() => host.querySelector('[data-path=":favorites"] .library-open') !== null, "favourites path");
    await act(async () => { host.querySelector<HTMLButtonElement>('[data-path=":favorites"] .library-open')!.click(); });
    await until(() => labels().includes("Wanted"), "favourites listing");
    await act(async () => { host.querySelector<HTMLButtonElement>(".browse-item .browse-menu")!.click(); });
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>(".browse-actions button")].find((button) => button.textContent?.includes("Show in library"))!.click(); });
    const again = () => host.querySelector<HTMLButtonElement>(".browse-panel .load-more button");
    await until(() => again()?.textContent?.includes("Try again") === true, "failed second page");

    down = false;
    await act(async () => { again()!.click(); });
    await until(() => labels().includes("Wanted"), "second page");
    await until(() => jumped.mock.calls.length > 0, "the jump");
  });

  it("offers to read a fully loaded listing again when a re-read failed", async () => {
    browseReply = () => json(page([folder("One")]));
    await openLibrary();
    await until(() => labels().length === 1, "listing");
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Home"]')!.click(); });
    browseReply = () => json({ error: "down" }, 500);
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Library"]')!.click(); });
    const again = () => host.querySelector<HTMLButtonElement>(".browse-panel .load-more button");
    await until(() => again() !== null, "try again");
    expect(labels()).toEqual(["One"]);
    browseReply = () => json(page([folder("One"), folder("Two")]));
    await act(async () => { again()!.click(); });
    await until(() => labels().length === 2 && again() === null, "the listing read again");
  });

  it("shows rename by pattern in selection mode and posts a plan", async () => {
    await openLibrary();
    await until(() => host.querySelector(".browse-item") !== null, "library items");
    const selectMode = host.querySelector<HTMLButtonElement>('button[title="Select items"]');
    expect(selectMode).toBeTruthy();
    await act(async () => { selectMode!.click(); });
    await until(() => host.querySelector(".library-bulk-bar") !== null, "bulk toolbar");
    const rename = [...host.querySelectorAll(".library-bulk-bar button")]
      .find((button) => button.textContent?.includes("Rename by pattern"));
    expect(rename, "rename by pattern in the bulk toolbar").toBeTruthy();
    await until(() => host.querySelector(".browse-select") !== null, "selection checkbox");
    await act(async () => { host.querySelector<HTMLButtonElement>(".browse-select")!.click(); });
    expect((rename as HTMLButtonElement).disabled).toBe(false);
    await act(async () => { (rename as HTMLButtonElement).click(); });
    await until(() => vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/api/library/rename-plan")),
      "rename-plan request");
    expect(host.querySelector(".rename-card")).toBeTruthy();
  });

  it("lets an account with no library edits select files and folders and keep them on this device together", async () => {
    const postMessage = insidePocketApp();
    librariesReply = [{ ...library, readOnly: true, writable: false, defaultMovie: false, defaultSeries: false }];
    browseReply = () => json(page([{ ...folder("One"), fileCount: 3 } as BrowseItem, folder("Two")]));
    await openLibrary();
    await until(() => host.querySelectorAll(".browse-item").length === 2, "library items");
    tellPocket([]);
    await flush();
    const selectMode = host.querySelector<HTMLButtonElement>('button[title="Select items"]');
    expect(selectMode).not.toBeNull();
    await act(async () => { selectMode!.click(); });
    await until(() => host.querySelectorAll(".browse-select").length === 2, "selection boxes");
    for (const box of host.querySelectorAll<HTMLButtonElement>(".browse-select")) await act(async () => { box.click(); });
    const save = [...host.querySelectorAll<HTMLButtonElement>(".library-bulk-bar button")]
      .find((button) => button.textContent?.trim() === "Save to this device")!;
    expect(save).toBeTruthy();
    await act(async () => { save.click(); });
    expect(postMessage).toHaveBeenLastCalledWith({
      type: "keep",
      titles: [{ kind: "library", path: "Films/One" }, { kind: "library", path: "Films/Two" }],
    });
    expect(host.querySelector(".library-bulk-bar")).toBeNull();
    expect(host.textContent).toContain("4 items are being saved to this device");
  });

  it("saves or removes a library folder from its own menu", async () => {
    const postMessage = insidePocketApp();
    await openLibrary();
    await until(() => host.querySelector(".browse-item .browse-menu") !== null, "library items");
    tellPocket([]);
    await flush();
    await act(async () => { host.querySelector<HTMLButtonElement>(".browse-item .browse-menu")!.click(); });
    const save = [...host.querySelectorAll<HTMLButtonElement>(".browse-actions button")]
      .find((button) => button.textContent?.trim() === "Save to this device")!;
    expect(save).toBeTruthy();
    await act(async () => { save.click(); });
    expect(postMessage).toHaveBeenLastCalledWith({ type: "keep", titles: [{ kind: "library", path: "Films/Films" }] });

    tellPocket([{
      id: "folder", path: "Films/Films", name: "Films", state: "ready", received: 0, size: 1_000,
    }]);
    await act(async () => { host.querySelector<HTMLButtonElement>(".browse-item .browse-menu")!.click(); });
    expect([...host.querySelectorAll<HTMLButtonElement>(".browse-actions button")]
      .some((button) => button.textContent?.trim() === "Remove from this device")).toBe(true);
  });

  it("offers removal without a server and drops the removed title from the listing at once", async () => {
    const postMessage = insidePocketApp();
    accountReply = { username: "alice", role: "user", language: "en", pocket: true };
    const kept = (name: string) => ({ id: name, path: `Films/${name}/${name}.mkv`, name, state: "ready", received: 0, size: 1_000 });
    browseReply = () => json(page([folder("One"), folder("Two")]));
    await openLibrary(<><App/><ConfirmHost/></>);
    await until(() => host.querySelectorAll(".browse-item").length === 2, "library items");
    tellPocket([kept("One"), kept("Two")]);
    await flush();
    await act(async () => { host.querySelector<HTMLButtonElement>(".browse-item .browse-menu")!.click(); });
    const remove = [...host.querySelectorAll<HTMLButtonElement>(".browse-actions button")]
      .find((button) => button.textContent?.trim() === "Remove from this device")!;
    expect(remove).toBeTruthy();
    await act(async () => { remove.click(); });
    await until(() => document.querySelector(".confirm-card") !== null, "the question");
    await act(async () => { document.querySelector<HTMLButtonElement>(".confirm-card .primary")!.click(); });
    expect(postMessage).toHaveBeenLastCalledWith({ type: "drop", ids: ["One"] });

    browseReply = () => json(page([folder("Two")]));
    tellPocket([kept("Two")]);
    await until(() => host.querySelectorAll(".browse-item").length === 1, "one title left");
  });

  it("says when a title is saved, but not when an episode came by itself", async () => {
    insidePocketApp();
    await openLibrary();
    const episode = (state: string, more: object) => ({
      id: "e", path: "Show/S01E02.mp4", name: "Two", show: "Show", season: 1, episode: 2, state, received: 0, ...more,
    });
    const said = "Show · S01E02 · Two is in this device";
    for (const state of ["loading", "ready"]) { tellPocket([episode(state, { byItself: true })]); await flush(); }
    expect(host.textContent).not.toContain(said);
    for (const state of ["loading", "ready"]) { tellPocket([episode(state, {})]); await flush(); }
    expect(host.textContent).toContain(said);
  });

  it("names a film in the device by its title and its versions by their files", async () => {
    insidePocketApp();
    accountReply = { username: "alice", role: "user", language: "en", pocket: true };
    const film = (label: string, titleId: string): BrowseItem => ({
      kind: "file", path: `Films/${label}.mkv`, label, season: null, episode: null, size: 1, modified: "2026-01-01", titleType: "movie", titleId, catalogName: `Title ${titleId}`,
    });
    browseReply = () => json(page([film("a.1080p", "tt1"), film("b.720p", "tt2"), film("b.1080p", "tt2")]));
    await openLibrary();
    await until(() => labels().length === 3, "films");
    expect(labels()).toEqual(["Title tt1", "b.720p", "b.1080p"]);
  });

  it("saves a whole show or a season from the usual season buttons", async () => {
    const postMessage = insidePocketApp();
    const show = { ...folder("Show"), match: "matched", titleType: "series" } as BrowseItem;
    const episode = (name: string, number: number): BrowseItem => ({
      kind: "file", path: `Films/Show/Season 1/${name}`, label: name, season: 1, episode: number,
      size: 1, modified: "2026-01-01",
    });
    browseReply = (url) => url.searchParams.get("path") === "Films/Show"
      ? json(page([episode("Show - S01E01.mkv", 1), episode("Show - S01E02.mkv", 2),
        { ...episode("Show - S02E01.mkv", 1), path: "Films/Show/Season 2/Show - S02E01.mkv", season: 2 } as BrowseItem]))
      : json(page([show]));
    await openLibrary();
    await until(() => host.querySelector(".browse-item .library-open") !== null, "library items");
    tellPocket([]);
    await flush();
    await act(async () => { host.querySelector<HTMLButtonElement>(".browse-item .library-open")!.click(); });
    await until(() => host.querySelector(".episode-tools .episode-bulk") !== null, "save buttons");
    const button = (title: string) => host.querySelector<HTMLButtonElement>(`.episode-tools .episode-bulk[title="${title}"]`)!;
    const both = ["S01E01", "S01E02"].map((number) => ({ kind: "library", path: `Films/Show/Season 1/Show - ${number}.mkv` }));
    await act(async () => { button("Download the whole series").click(); });
    expect(postMessage).toHaveBeenLastCalledWith({ type: "keep", titles: [...both, { kind: "library", path: "Films/Show/Season 2/Show - S02E01.mkv" }] });
    await act(async () => { button("Download all of season 1").click(); });
    expect(postMessage).toHaveBeenLastCalledWith({ type: "keep", titles: both });
  });

  it("says how much is being renamed when a later batch cannot be queued", async () => {
    const base = vi.mocked(fetch).getMockImplementation()!;
    let opPosts = 0;
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://test").pathname;
      if (path === "/api/library/rename-plan") {
        return json({ rows: Array.from({ length: 501 }, (_, index) => ({
          key: `lib_1/F${index}.mkv`, from: `F${index}.mkv`, to: `G${index}.mkv`, isFile: true, kind: "movie", status: "rename", sidecars: 0,
        })) });
      }
      if (path === "/api/library/ops" && init?.method === "POST") {
        opPosts += 1;
        return opPosts === 1 ? json({ id: "job_1" }, 202) : json({ error: "queue full" }, 500);
      }
      return base(input, init);
    });
    await openLibrary();
    await until(() => host.querySelector(".browse-item") !== null, "library items");
    await act(async () => { host.querySelector<HTMLButtonElement>('button[title="Select items"]')!.click(); });
    await until(() => host.querySelector(".browse-select") !== null, "selection checkbox");
    await act(async () => { host.querySelector<HTMLButtonElement>(".browse-select")!.click(); });
    const rename = [...host.querySelectorAll<HTMLButtonElement>(".library-bulk-bar button")].find((button) => button.textContent?.includes("Rename by pattern"))!;
    await act(async () => { rename.click(); });
    await until(() => [...host.querySelectorAll<HTMLButtonElement>(".rename-card .dialog-foot button.primary")].some((button) => !button.disabled), "apply enabled");
    await act(async () => { host.querySelector<HTMLButtonElement>(".rename-card .dialog-foot button.primary")!.click(); });
    await until(() => opPosts === 2 && (host.textContent ?? "").includes("500 of 501 items are being renamed"), "partial queue notice");
    expect(host.textContent).toContain("queue full");
  });
  it("offers another try when a series cannot be read", async () => {
    let down = true;
    const show = { ...folder("Show"), match: "matched", titleType: "series" } as BrowseItem;
    browseReply = (url) => url.searchParams.get("path") !== "Films/Show" ? json(page([show]))
      : down ? json({ error: "The disk is away." }, 502)
        : json(page([{ kind: "file", path: "Films/Show/Show - S01E01 - Pilot.mkv", label: "Show - S01E01 - Pilot", season: 1, episode: 1, size: 1, modified: "2026-01-01" } as BrowseItem]));
    await openLibrary();
    await until(() => host.querySelector(".browse-item .library-open") !== null, "library items");
    await act(async () => { host.querySelector<HTMLButtonElement>(".browse-item .library-open")!.click(); });
    await until(() => (host.textContent ?? "").includes("The disk is away."), "the failure");
    down = false;
    const retry = [...host.querySelectorAll<HTMLButtonElement>(".remote-error button")].at(-1);
    expect(retry, "a way to try again").toBeTruthy();
    await act(async () => { retry!.click(); });
    await until(() => (host.textContent ?? "").includes("Pilot"), "the episodes");
  });

  it("draws a saved star even when the watchlist cannot be read again", async () => {
    let starred = false;
    browseReply = () => json(page([{ ...folder("Alpha"), favorite: starred } as BrowseItem]));
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = new URL(String(input), "http://test").pathname;
      if (path === "/api/library/favorite") { starred = true; return json({ path: "Films/Alpha", favorite: true }); }
      if (path === "/api/watchlist" && starred) return json({ error: "offline" }, 502);
      return base(input, init);
    });
    await openLibrary();
    await until(() => host.querySelector(".browse-item .browse-menu") !== null, "library items");
    const star = (label: string) => [...host.querySelectorAll<HTMLButtonElement>(".browse-item button")].find((button) => button.textContent?.trim() === label || button.getAttribute("aria-label") === label);
    await act(async () => { host.querySelector<HTMLButtonElement>(".browse-item .browse-menu")!.click(); });
    await act(async () => { star("Add to favorites")!.click(); });
    await flush();
    await act(async () => { host.querySelector<HTMLButtonElement>(".browse-item .browse-menu")!.click(); });
    await until(() => star("Remove from favorites") !== undefined, "the filled star");
  });

  it("acts only on the picked items a filter still shows", async () => {
    browseReply = (url) => json(page(["Alpha", "Beta"].filter((name) => name.includes(url.searchParams.get("query") ?? url.searchParams.get("q") ?? "")).map(folder)));
    const base = vi.mocked(fetch).getMockImplementation()!;
    const posted: unknown[] = [];
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      if (new URL(String(input), "http://test").pathname === "/api/library/ops") {
        if (init?.method === "POST") { posted.push(JSON.parse(String(init.body))); return json({ id: "one" }, 202); }
        return json({ jobs: [] });
      }
      return base(input, init);
    });
    vi.useFakeTimers();
    await openLibrary();
    await until(() => host.querySelectorAll(".browse-item").length === 2, "library items");
    await act(async () => { host.querySelector<HTMLButtonElement>('button[title="Select items"]')!.click(); });
    for (const box of host.querySelectorAll<HTMLButtonElement>(".browse-select")) await act(async () => { box.click(); });
    const count = () => host.querySelector(".library-bulk-bar strong")!.textContent ?? "";
    expect(count()).toContain("2");
    const filter = host.querySelector<HTMLInputElement>('input[aria-label="Filter library"], .search-input input')!;
    const type = async (value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(filter, value);
      filter.dispatchEvent(new Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(1000);
    });
    await type("Alpha");
    await until(() => host.querySelectorAll(".browse-item").length === 1, "the filtered listing");
    expect(count()).toContain("1");
    await type("");
    await until(() => host.querySelectorAll(".browse-item").length === 2, "the whole listing");
    expect(count(), "the picks come back with the items").toContain("2");
    await type("Alpha");
    await until(() => host.querySelectorAll(".browse-item").length === 1, "the filtered listing");
    const unwatched = [...host.querySelectorAll<HTMLButtonElement>(".library-bulk-bar button")].find((button) => button.textContent?.includes("Mark as unwatched"))!;
    await act(async () => { unwatched.click(); });
    await until(() => posted.length === 1, "the operation");
    expect(posted[0]).toEqual({ op: "forget", items: ["Films/Alpha"] });
  });

  it("offers no change to the files of a read-only library", async () => {
    const actionsOf = async () => {
      await act(async () => { host.querySelector<HTMLButtonElement>(".browse-item .browse-menu")!.click(); });
      const shown = [...host.querySelectorAll(".browse-actions button")].map((button) => button.textContent?.trim() ?? "");
      await act(async () => { host.querySelector<HTMLButtonElement>(".browse-item .browse-menu")!.click(); });
      return shown;
    };
    const bulkOf = async () => {
      await act(async () => { host.querySelector<HTMLButtonElement>('button[title="Select items"]')!.click(); });
      await until(() => host.querySelector(".library-bulk-bar") !== null, "bulk toolbar");
      return [...host.querySelectorAll(".library-bulk-bar button")].map((button) => button.textContent?.trim() ?? "");
    };
    const changes = ["Rename", "Move", "Delete", "Rename by pattern…", "Copy"];

    librariesReply = [{ ...library, readOnly: true, writable: false, defaultMovie: false, defaultSeries: false }];
    await openLibrary();
    await until(() => host.querySelector(".browse-item .browse-menu") !== null, "library items");
    expect((await actionsOf()).filter((label) => changes.includes(label))).toEqual([]);
    expect(host.querySelector('button[title="Create folder"]'), "no folder is created in a read-only library").toBeNull();
    expect((await bulkOf()).filter((label) => changes.includes(label))).toEqual([]);
  });

  it("keeps the file actions of a writable library", async () => {
    await openLibrary();
    await until(() => host.querySelector(".browse-item .browse-menu") !== null, "library items");
    await act(async () => { host.querySelector<HTMLButtonElement>(".browse-item .browse-menu")!.click(); });
    const shown = [...host.querySelectorAll(".browse-actions button")].map((button) => button.textContent?.trim());
    expect(shown).toEqual(expect.arrayContaining(["Rename", "Move", "Delete"]));
    expect(host.querySelector('button[title="Create folder"]')).not.toBeNull();
  });
});

describe("the end of a library operation", () => {
  const job = (id: string, over: Record<string, unknown> = {}) => ({
    id, op: "delete", status: "completed", total: 2, done: 2, failed: 0, bytes: 0, bytesTotal: 0,
    startedAt: "2026-01-01T00:00:00.000Z", results: [{ path: "Films/A", ok: true }, { path: "Films/B", ok: true }], ...over,
  });
  const failed = (id: string) => job(id, { done: 1, failed: 1, results: [{ path: "Films/A", ok: true }, { path: "Films/B", ok: false, error: "The disk is full." }] });
  const answering = (jobs: () => unknown[], broken: () => boolean = () => false) => {
    const base = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = new URL(String(input), "http://test").pathname;
      if (path === "/api/library/ops") return json({ jobs: jobs() });
      if (broken() && (path === "/api/progress" || path === "/api/watchlist")) return json({ error: "offline" }, 502);
      return base(input, init);
    });
  };
  const errorText = () => host.querySelector('.toast.error, .error-toast, [role="alert"]')?.textContent ?? "";
  const watched = async (after: unknown[], broken = false) => {
    let ended = false;
    answering(() => ended ? after : after.map((entry) => ({ ...(entry as object), status: "running" })), () => ended && broken);
    vi.useFakeTimers();
    await openLibrary();
    await flush();
    ended = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    await flush();
  };

  it("names the failed item of several and says why", async () => {
    await watched([failed("one")]);
    expect(errorText()).toContain("1 of 2 items failed.");
    expect(errorText()).toContain("B: The disk is full.");
  });

  it("does not lose a failure behind another job that ended with it", async () => {
    await watched([failed("one"), job("two")]);
    expect(errorText()).toContain("The disk is full.");
  });

  it("does not lose a left original behind another job that ended with it", async () => {
    await watched([job("one", { op: "move", results: [{ path: "Films/A", ok: true, to: "Films/X/A", sourceLeft: true }] }), job("two")]);
    expect(errorText()).toContain("Moved, but the original could not be deleted");
  });

  it("says how far a stopped operation got", async () => {
    await watched([job("one", { status: "cancelled", done: 1, results: [{ path: "Films/A", ok: true }] })]);
    expect(host.textContent).toContain("Library operation stopped: 1 of 2 items done.");
  });

  it("says when a moved item stayed in its old place as well", async () => {
    await watched([job("one", { op: "move", results: [{ path: "Films/A", ok: true, to: "Films/X/A", sourceLeft: true }, { path: "Films/B", ok: true, to: "Films/X/B" }] })]);
    expect(errorText()).toContain("Moved, but the original could not be deleted");
    expect(errorText()).toContain("A (1)");
  });

  it("tells the end even when the lists cannot be read again", async () => {
    await watched([failed("one")], true);
    expect(errorText()).toContain("The disk is full.");
  });

  it("tells the end of a job that finished while the page was closed, once", async () => {
    localStorage.setItem("library-ops-pending", JSON.stringify(["one"]));
    answering(() => [failed("one"), failed("somebody-else")]);
    await openLibrary();
    await until(() => errorText().includes("The disk is full."), "the failure");
    expect(localStorage.getItem("library-ops-pending")).toBeNull();
  });

  it("tells the end of a job its dialog left behind, even one it has seen finished before", async () => {
    localStorage.setItem("library-ops-pending", JSON.stringify(["one"]));
    watchedOps.add("one");
    let asked = 0;
    answering(() => { asked += 1; return [failed("one")]; });
    await openLibrary();
    await until(() => asked > 0, "the operations read");
    await flush();
    expect(errorText()).not.toContain("The disk is full.");
    await act(async () => { leaveWatchedOps(["one"]); });
    await until(() => errorText().includes("The disk is full."), "the failure");
  });

  it("tells it on another page too, and asks no more once it is told", async () => {
    localStorage.setItem("library-ops-pending", JSON.stringify(["one"]));
    let asked = 0;
    answering(() => { asked += 1; return [failed("one")]; });
    vi.useFakeTimers();
    await act(async () => { root.render(<App/>); });
    await until(() => errorText().includes("The disk is full."), "the failure");
    expect(host.querySelector("main.view-library")).toBeNull();
    const told = asked;
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(asked).toBe(told);
  });
});

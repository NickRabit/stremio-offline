import { listenToPocket } from "./pocket";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { RemoteLibraryBrowser } from "./RemoteLibraryBrowser";
import { TitleFollows } from "./title-follow";
import { ChildModeProvider } from "./child-mode";
import { clearRemoteMosaicCache } from "./remote-mosaic";
import { rememberedRootCount, rememberRoots, resetRememberedRoots } from "./remote-roots-memory";
import { setLocale } from "./i18n";
import { clearTitleEnrichment } from "./title-enrichment";
import { clearSeasonRatingsCache } from "./episode-ratings";
import { clearTitleExtras } from "./title-extras";
import { emptyViews } from "./views";
import type { Addon, LibraryView, RemoteCapabilities, RemoteItem, RemoteItemPage, RemoteLibrary, Stream } from "./types";
import { placesEdition, readPlace, showPlace } from "./page-places";

const capabilities: RemoteCapabilities = { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false };
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const folder = (id: string, name: string, parentId?: string): RemoteItem =>
  ({ id, name, type: "folder", providerIds: {}, ...(parentId ? { parentId } : {}) });
const movie = (id: string, name: string): RemoteItem =>
  ({ id, name, type: "movie", providerIds: { imdb: `tt${id}` }, poster: `/poster/${id}.jpg` });
const page = (items: RemoteItem[], over: Partial<RemoteItemPage> = {}): RemoteItemPage =>
  ({ items, total: items.length, asOf: "2026-01-01T00:00:00Z", stale: false, capabilities, ...over });
const library = (over: Partial<RemoteLibrary> = {}): RemoteLibrary => ({
  id: "rlib_a", connectionId: "mconn_1", remoteId: "lib1", name: "Music videos", type: "mixed",
  enabled: true, order: 0, showOnHome: true, showInContinueWatching: true, provider: "jellyfin", capabilities, ...over,
});

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;
let libraries: RemoteLibrary[];
let remoteLibrariesReply: Handler;
let browse: Handler;
let personal: Handler;
let preview: Handler;
let sources: Handler;
let item: Handler;
let state: Handler;
let deletion: Handler;
let placement: (url: URL) => Response = () => json({}, 404);
let deleteReply: Handler;
let downloadReply: Handler | undefined;
let addonProviders: Handler;
let addonStreams: Handler;
let addonSubtitles: Handler;
let addonProgress: Handler;
let extrasReply: Handler;
let metaReply: Handler;
let ratingsReply: Handler;
let localCopies: Handler;
let remoteLibraryStreams: Handler;
let forgetReply: Handler | undefined;
let playback: Handler;
let shuffleStart: Handler;
let shuffleNext: Handler;
const shuffleCalls = { start: [] as URL[], starts: [] as Array<Record<string, unknown>>, next: [] as string[], deleted: [] as string[] };
const calls = { libraries: [] as URL[], browse: [] as URL[], personal: [] as URL[], preview: [] as URL[], sources: [] as URL[], item: [] as URL[], state: [] as Array<{ method: string; body: unknown }>, stateUrls: [] as string[], title: [] as string[], ratings: [] as string[] };
const inspectedSources: string[] = [];
const downloadCalls: Array<Record<string, unknown>> = [];
const deviceCalls: Array<Record<string, unknown>> = [];
const librarySourceCalls: Array<Record<string, unknown>> = [];
const playbackCalls: Array<Record<string, unknown>> = [];
const addonCalls = {
  sources: [] as URL[], streams: [] as URL[], subtitles: [] as URL[],
  local: [] as URL[], remote: [] as URL[],
  progress: [] as Array<{ method: string; path: string; body?: unknown }>, subtitleSignals: [] as Array<AbortSignal | null | undefined>,
};

/** A controllable IntersectionObserver: tiles only ask for a preview once it fires. */
class FakeIntersectionObserver {
  static live: FakeIntersectionObserver[] = [];
  elements = new Set<Element>();
  root: Element | Document | null;
  rootMargin: string;
  thresholds: number[] = [];
  constructor(private callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.root = options?.root ?? null;
    this.rootMargin = options?.rootMargin ?? "";
    FakeIntersectionObserver.live.push(this);
  }
  observe(element: Element) { this.elements.add(element); }
  unobserve(element: Element) { this.elements.delete(element); }
  disconnect() { this.elements.clear(); }
  takeRecords(): IntersectionObserverEntry[] { return []; }
  fire() {
    const entries = [...this.elements].map((target) => ({ target, isIntersecting: true } as IntersectionObserverEntry));
    if (entries.length) this.callback(entries, this as unknown as IntersectionObserver);
  }
}

let match: () => Response;
let titleStatus: (url: URL, init?: RequestInit) => Response;
const statusCalls: Array<{ method: string; path: string; body?: unknown }> = [];
let watchedTitle: Handler;
const watchedCalls: Array<{ method: string; path: string; body?: unknown }> = [];
let root: Root;
let host: HTMLDivElement;

/** The arrow half of the save split: the one that asks where the copy should go, where the button
 *  beside it queues the row through the destination its own source projects. */
const saveElsewhere = () => host.querySelector<HTMLButtonElement>(".library-detail-actions .library-detail-save .split-button-toggle")!;

beforeEach(() => {
  resetRememberedRoots();
  localStorage.clear();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }));
  Object.defineProperty(HTMLMediaElement.prototype, "textTracks", {
    configurable: true,
    get: () => ({ length: 0, addEventListener() {}, removeEventListener() {}, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }),
  });
  Object.defineProperty(HTMLTrackElement.prototype, "track", {
    configurable: true,
    get: () => ({ mode: "disabled", activeCues: null, addEventListener() {}, removeEventListener() {} }),
  });
  HTMLMediaElement.prototype.play = () => Promise.resolve();
  HTMLMediaElement.prototype.pause = () => undefined;
  HTMLMediaElement.prototype.load = () => undefined;
  setLocale("en");
  clearTitleEnrichment();
  clearTitleExtras();
  clearSeasonRatingsCache();
  clearRemoteMosaicCache();
  FakeIntersectionObserver.live = [];
  calls.libraries = []; calls.browse = []; calls.personal = []; calls.preview = []; calls.sources = []; calls.item = []; calls.state = []; calls.stateUrls = []; calls.title = []; calls.ratings = [];
  statusCalls.length = 0;
  watchedCalls.length = 0;
  watchedTitle = () => json({ enabled: false });
  titleStatus = () => json({ enabled: true, status: null, explicit: false });
  downloadCalls.length = 0;
  deviceCalls.length = 0;
  librarySourceCalls.length = 0;
  playbackCalls.length = 0;
  addonCalls.sources = []; addonCalls.streams = []; addonCalls.subtitles = []; addonCalls.local = []; addonCalls.remote = []; addonCalls.progress = []; addonCalls.subtitleSignals = [];
  libraries = [library()];
  remoteLibrariesReply = () => Promise.resolve(json({ libraries }));
  browse = () => json(page([]));
  personal = () => json({ items: [], total: 0 });
  preview = () => json({ posters: [] });
  sources = () => json({ streams: [] });
  item = () => json({ item: movie("m1", "One"), capabilities });
  downloadReply = undefined;
  addonProviders = () => json([]);
  addonStreams = () => json([]);
  addonSubtitles = () => json([]);
  addonProgress = (url) => json(url.pathname === "/api/progress" ? [] : null);
  extrasReply = () => json({ people: [], related: [], source: "addon" });
  metaReply = () => json({ id: "tt5000", type: "movie", name: "One", background: "/catalogue-backdrop.jpg" });
  ratingsReply = () => json({ episodes: [], seasonAirDates: [], episodeNumbers: [] });
  localCopies = () => json([]);
  remoteLibraryStreams = () => json({ streams: [] });
  forgetReply = undefined;
  inspectedSources.length = 0;
  playback = () => json({
    id: "sess1", mode: "direct", url: "/api/stream/sess1", offset: 0, duration: 3600, hardware: false, acceleration: false,
    audioTracks: [], subtitleTracks: [], audioTrack: 0, subtitleTrack: null, quality: null,
  });
  shuffleStart = () => json({
    id: "run1",
    item: { remote: { libraryId: "rlib_a", itemId: "m1" }, title: "One" },
    total: 2,
    hasNext: true,
    hasPrevious: false,
    upcoming: { title: "Two" },
  });
  shuffleNext = () => json({
    item: { remote: { libraryId: "rlib_a", itemId: "m2" }, title: "Two" },
    hasNext: false,
    hasPrevious: true,
  });
  shuffleCalls.start = []; shuffleCalls.starts = []; shuffleCalls.next = []; shuffleCalls.deleted = [];
  deletion = () => json({}, 404);
  deleteReply = () => json({}, 404);
  state = (url, init) => {
    if (init?.method === "PATCH") return json({ key: "k", position: 0, duration: 0, favorite: true, watched: false });
    return json({ key: "k", position: 0, duration: 0, favorite: false, watched: false });
  };
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const path = url.pathname;
    if (path === "/api/remote-libraries") {
      calls.libraries.push(url);
      return Promise.resolve(remoteLibrariesReply(url, init));
    }
    if (path === "/api/remote-libraries/personal") { calls.personal.push(url); return Promise.resolve(personal(url, init)); }
    if (path === "/api/downloads" && init?.method === "POST") {
      downloadCalls.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Promise.resolve(downloadReply ? downloadReply(url, init) : json({ id: "job1", status: "queued" }, 201));
    }
    if (path === "/api/device-download" && init?.method === "POST") {
      deviceCalls.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Promise.resolve(json({ url: "/api/device-download/ticket/1", filename: "film.mp4" }));
    }
    if (path === "/api/library/source" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { path: string };
      librarySourceCalls.push(body);
      return Promise.resolve(json({ sourceId: "exact", kind: "library", playable: true, localPath: body.path, behaviorHints: { filename: body.path.split("/").pop() } }));
    }
    if (path === "/api/playback" && init?.method === "POST") {
      playbackCalls.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Promise.resolve(playback(url, init));
    }
    if (path === "/api/shuffle" && init?.method === "POST") {
      shuffleCalls.start.push(url);
      shuffleCalls.starts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Promise.resolve(shuffleStart(url, init));
    }
    if (/^\/api\/shuffle\/[^/]+\/next$/.test(path) && init?.method === "POST") {
      shuffleCalls.next.push(path);
      return Promise.resolve(shuffleNext(url, init));
    }
    if (/^\/api\/shuffle\/[^/]+$/.test(path) && init?.method === "DELETE") {
      shuffleCalls.deleted.push(path);
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (/^\/api\/playback\/[^/]+$/.test(path)) return Promise.resolve(new Response(null, { status: 204 }));
    if (path.startsWith("/api/stream-sources/")) { addonCalls.sources.push(url); return Promise.resolve(addonProviders(url, init)); }
    if (path.startsWith("/api/streams/")) { addonCalls.streams.push(url); return Promise.resolve(addonStreams(url, init)); }
    if (path === "/api/inspect") { inspectedSources.push((JSON.parse(String(init?.body)) as { sourceId: string }).sourceId); return Promise.resolve(json({ audioTracks: [{ index: 0, codec: "aac", language: "cs" }], subtitleTracks: [] })); }
    if (path.startsWith("/api/subtitles/")) { addonCalls.subtitles.push(url); addonCalls.subtitleSignals.push(init?.signal); return Promise.resolve(addonSubtitles(url, init)); }
    if (/^\/api\/local-streams\/[^/]+\/[^/]+$/.test(path)) { addonCalls.local.push(url); return Promise.resolve(localCopies(url, init)); }
    if (/^\/api\/remote-libraries\/[^/]+\/streams\/[^/]+\/[^/]+$/.test(path)) { addonCalls.remote.push(url); return Promise.resolve(remoteLibraryStreams(url, init)); }
    if (path.startsWith("/api/title-status/")) {
      statusCalls.push({ method: init?.method ?? "GET", path: decodeURIComponent(path), ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as unknown } : {}) });
      return Promise.resolve(titleStatus(url, init));
    }
    if (path.startsWith("/api/watched")) {
      watchedCalls.push({ method: init?.method ?? "GET", path: decodeURIComponent(path), ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as unknown } : {}) });
      return Promise.resolve(watchedTitle(url, init));
    }
    if (path.startsWith("/api/progress")) {
      addonCalls.progress.push({
        method: init?.method ?? "GET", path,
        ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as unknown } : {}),
      });
      if (init?.method === "DELETE") return Promise.resolve(forgetReply ? forgetReply(url, init) : new Response(null, { status: 204 }));
      return Promise.resolve(addonProgress(url, init));
    }
    if (/^\/api\/remote-libraries\/[^/]+\/browse$/.test(path)) { calls.browse.push(url); return browse(url, init); }
    if (/^\/api\/remote-libraries\/[^/]+\/preview$/.test(path)) { calls.preview.push(url); return preview(url, init); }
    if (/^\/api\/remote-libraries\/[^/]+\/items\/[^/]+\/sources$/.test(path)) { calls.sources.push(url); return sources(url, init); }
    if (/^\/api\/remote-libraries\/[^/]+\/items\/[^/]+\/state$/.test(path)) {
      let body: unknown;
      if (typeof init?.body === "string") body = JSON.parse(init.body);
      calls.state.push({ method: init?.method ?? "GET", body });
      calls.stateUrls.push(path);
      return Promise.resolve(state(url, init));
    }
    if (/^\/api\/remote-libraries\/[^/]+\/items\/[^/]+\/deletion$/.test(path)) return Promise.resolve(deletion(url, init));
    if (/^\/api\/remote-libraries\/[^/]+\/items\/[^/]+\/delete$/.test(path)) return Promise.resolve(deleteReply(url, init));
    if (path.endsWith("/placement")) return Promise.resolve(placement(url));
    if (/\/items\/[^/]+\/(move|rename)$/.test(path)) return Promise.resolve(json({ id: "job-1" }, 202));
    if (path.endsWith("/matches")) return Promise.resolve(json({ token: "t", name: "Wrong", type: "movie", server: "Living room", library: "Films", items: [{ id: "0", name: "Right" }] }));
    if (path.endsWith("/match")) return Promise.resolve(match());
    if (/^\/api\/remote-libraries\/[^/]+\/items\/[^/]+$/.test(path)) { calls.item.push(url); return Promise.resolve(item(url, init)); }
    if (path.endsWith("/extras")) return Promise.resolve(extrasReply(url, init));
    if (path.endsWith("/film-series")) return Promise.resolve(json({ series: null }));
    if (path.endsWith("/ratings")) { calls.ratings.push(path); return Promise.resolve(ratingsReply(url, init)); }
    if (path.startsWith("/api/meta/") && url.searchParams.get("gallery") === "1") return Promise.resolve(json({ images: [
      { url: "/catalogue-still-1.jpg", kind: "still", shape: "wide" },
      { url: "/catalogue-still-2.jpg", kind: "still", shape: "wide" },
    ] }));
    if (path.startsWith("/api/meta/") || path.startsWith("/api/links/") || path.startsWith("/api/trailer/")) {
      calls.title.push(path);
      if (path.startsWith("/api/links/")) return Promise.resolve(json({ links: [{ site: "imdb", url: "https://www.imdb.com/title/tt5000" }] }));
      if (path.startsWith("/api/trailer/")) return Promise.resolve(json({ trailer: null }));
      return Promise.resolve(metaReply(url, init));
    }
    return Promise.resolve(json({}, 404));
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

const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const untilBrowser = async (ready: () => unknown) => {
  for (let step = 0; step < 40 && !ready(); step += 1) await flush();
  expect(ready()).toBeTruthy();
};
const tileButtons = () => [...host.querySelectorAll<HTMLButtonElement>(".browse-panel button.library-open")];
const click = async (element: Element) => { await act(async () => { (element as HTMLElement).click(); }); await flush(); };
const byText = (selector: string, text: string) =>
  [...host.querySelectorAll<HTMLElement>(selector)].find((node) => node.textContent?.includes(text));

const render = async (over: Partial<Parameters<typeof RemoteLibraryBrowser>[0]> = {}, child = false) => {
  const onPersistPrefs = vi.fn();
  const onOpenChange = vi.fn();
  const props: Parameters<typeof RemoteLibraryBrowser>[0] = {
    audioLanguage: "en", subtitleLanguage: "en", secondSubtitleLanguage: "en", subtitleMenuPreferredOnly: false, onError: vi.fn(),
    libraryTileShape: "poster", onToggleLibraryShape: vi.fn(),
    views: emptyViews(), onPersistPrefs, onOpenChange,
    compact: false, onCompactChange: vi.fn(), onPersonalChange: vi.fn(),
    uiLanguage: "en", secureMode: true, onTrailer: vi.fn(),
    downloadLibraries: [],
    ...over,
  };
  await act(async () => { root.render(<ChildModeProvider child={child} catalogue={child}><RemoteLibraryBrowser {...props}/></ChildModeProvider>); });
  await flush();
  return { props, onPersistPrefs, onOpenChange };
};

const openRootLibrary = async (which = 0) => {
  const { onOpenChange } = await render({});
  const button = host.querySelectorAll<HTMLButtonElement>(".remote-libraries button.library-open")[which]!;
  await click(button);
  return { onOpenChange };
};

describe("RemoteLibraryBrowser remembered roots", () => {
  it("holds the remote block open while discovery replaces placeholders with the real roots", async () => {
    localStorage.setItem("remote-roots:alice", "2");
    expect(rememberedRootCount("alice")).toBe(2);
    const discovery = deferred<Response>();
    remoteLibrariesReply = () => discovery.promise;
    const onRootPresenceChange = vi.fn();

    await render({ accountScope: "alice", onRootPresenceChange });

    const pendingSection = host.querySelector<HTMLElement>(".remote-libraries")!;
    expect(pendingSection).not.toBeNull();
    expect(pendingSection.getAttribute("aria-busy")).toBe("true");
    const placeholders = [...pendingSection.querySelectorAll<HTMLElement>(".remote-root-placeholder")];
    expect(placeholders).toHaveLength(2);
    expect(placeholders.every((placeholder) => placeholder.getAttribute("aria-hidden") === "true")).toBe(true);
    expect(placeholders.every((placeholder) => placeholder.querySelector<HTMLButtonElement>(".library-open")?.disabled)).toBe(true);
    expect(placeholders.every((placeholder) => placeholder.querySelector(".library-copy strong")?.textContent === "\u00a0")).toBe(true);
    expect(placeholders.every((placeholder) => placeholder.querySelector(".library-copy small")?.textContent === "\u00a0")).toBe(true);
    expect(onRootPresenceChange).toHaveBeenCalledWith(true);

    await act(async () => {
      discovery.resolve(json({ libraries: [
        library({ id: "rlib_one", name: "One" }),
        library({ id: "rlib_two", name: "Two" }),
      ] }));
      await discovery.promise;
    });
    await untilBrowser(() => host.querySelector(".remote-root-placeholder") === null);

    const settledSection = host.querySelector<HTMLElement>(".remote-libraries")!;
    expect(host.firstElementChild).toBe(settledSection);
    expect(settledSection.getAttribute("aria-busy")).toBeNull();
    expect(settledSection.querySelectorAll(".browse-item.library:not(.remote-root-placeholder)")).toHaveLength(2);
    expect(settledSection.textContent).toContain("One");
    expect(settledSection.textContent).toContain("Two");
    expect(onRootPresenceChange.mock.calls.map(([present]) => present)).not.toContain(false);
  });

  it("falls back to the bare discovery error when nothing about the roots is known", async () => {
    localStorage.setItem("remote-roots:alice", "2");
    remoteLibrariesReply = () => Promise.resolve(json({ error: "offline" }, 500));
    const onRootPresenceChange = vi.fn();

    await render({ accountScope: "alice", onRootPresenceChange });
    await untilBrowser(() => host.querySelector(".remote-error") !== null);

    // An empty held block under the error would push the local folders down for nothing.
    expect(host.querySelector(".remote-libraries")).toBeNull();
    expect(host.querySelector(".remote-root-placeholder")).toBeNull();
    expect(onRootPresenceChange).toHaveBeenLastCalledWith(false);

    remoteLibrariesReply = () => Promise.resolve(json([]));
    await click(host.querySelector<HTMLButtonElement>(".remote-error button")!);
    expect(calls.libraries).toHaveLength(2);
  });

  it("finds the connected libraries by itself once the server is back", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      remoteLibrariesReply = () => Promise.reject(new TypeError("Failed to fetch"));
      await render({ accountScope: "alice" });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(host.querySelector(".remote-error")).not.toBeNull();

      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(calls.libraries).toHaveLength(2);
      expect(host.querySelector(".remote-error"), "a further miss keeps the message").not.toBeNull();

      remoteLibrariesReply = () => Promise.resolve(json({ libraries: [] }));
      await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
      expect(calls.libraries).toHaveLength(3);
      await untilBrowser(() => host.querySelector(".remote-error") === null);
      await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
      expect(calls.libraries).toHaveLength(3);
    } finally { vi.useRealTimers(); }
  });

  it("reserves no remote space for an account without remembered roots", async () => {
    const discovery = deferred<Response>();
    remoteLibrariesReply = () => discovery.promise;
    const onRootPresenceChange = vi.fn();

    await render({ accountScope: "alice", onRootPresenceChange });

    expect(host.querySelector(".remote-libraries")).toBeNull();
    expect(onRootPresenceChange.mock.calls.map(([present]) => present)).not.toContain(true);

    await act(async () => {
      discovery.resolve(json({ libraries: [] }));
      await discovery.promise;
    });
    await flush();
    expect(localStorage.getItem("remote-roots:alice")).toBe("0");
    expect(onRootPresenceChange).toHaveBeenLastCalledWith(false);
  });

  it("draws the remembered real roots immediately on a second mount", async () => {
    const firstDiscovery = deferred<Response>();
    remoteLibrariesReply = () => firstDiscovery.promise;
    await render({ accountScope: "alice" });
    await act(async () => {
      firstDiscovery.resolve(json({ libraries: [
        library({ id: "rlib_one", name: "First root" }),
        library({ id: "rlib_two", name: "Second root" }),
      ] }));
      await firstDiscovery.promise;
    });
    await untilBrowser(() => host.textContent?.includes("First root") === true);

    await act(async () => { root.render(null); });
    const secondDiscovery = deferred<Response>();
    remoteLibrariesReply = () => secondDiscovery.promise;
    await render({ accountScope: "alice" });

    expect(host.querySelector(".remote-root-placeholder")).toBeNull();
    expect(host.querySelector(".remote-libraries")?.textContent).toContain("First root");
    expect(host.querySelector(".remote-libraries")?.textContent).toContain("Second root");

    await act(async () => {
      secondDiscovery.resolve(json({ error: "offline" }, 500));
      await secondDiscovery.promise;
    });
    await untilBrowser(() => host.querySelector(".remote-libraries .remote-error") !== null);
    const section = host.querySelector<HTMLElement>(".remote-libraries")!;
    expect(section.textContent).toContain("First root");
    expect(section.textContent).toContain("Second root");
    expect(section.querySelector(".browse-head")!.nextElementSibling).toBe(section.querySelector(".remote-error"));
  });

  it("never draws another account's remembered roots", async () => {
    rememberRoots("alice", [library({ id: "rlib_alice", name: "Alice only" })]);
    localStorage.setItem("remote-roots:bob", "1");
    const discovery = deferred<Response>();
    remoteLibrariesReply = () => discovery.promise;

    await render({ accountScope: "bob" });

    expect(host.querySelectorAll(".remote-root-placeholder")).toHaveLength(1);
    expect(host.textContent).not.toContain("Alice only");

    await act(async () => {
      discovery.resolve(json({ libraries: [library({ id: "rlib_bob", name: "Bob only" })] }));
      await discovery.promise;
    });
    await untilBrowser(() => host.textContent?.includes("Bob only") === true);
    expect(host.textContent).not.toContain("Alice only");
  });
});

describe("RemoteLibraryBrowser listing", () => {
  it("does not offer a child the library shape preference", async () => {
    await render({}, true);
    await click(host.querySelectorAll<HTMLButtonElement>(".remote-libraries button.library-open")[0]!);
    expect(host.querySelector(".shape-toggle")).toBeNull();
  });

  it("shuffles the current remote folder and hands the next random title to the player", async () => {
    const remoteStream = (itemId: string, sourceId: string): Stream => ({
      sourceId, kind: "remote", playable: true, provider: "jellyfin",
      remoteItem: { libraryId: "rlib_a", itemId, mediaSourceId: sourceId, progressKey: `remote:${itemId}` },
    });
    browse = (url) => url.searchParams.get("parentId") === "f1"
      ? json(page([movie("m1", "One")]))
      : json(page([folder("f1", "Folder")]));
    item = (url) => json({ item: movie(url.pathname.endsWith("/m2") ? "m2" : "m1", url.pathname.endsWith("/m2") ? "Two" : "One"), capabilities });
    sources = (url) => json({ streams: [remoteStream(url.pathname.includes("/m2/") ? "m2" : "m1", url.pathname.includes("/m2/") ? "ms2" : "ms1")] });
    await openRootLibrary();
    await untilBrowser(() => host.querySelector<HTMLElement>('[data-remote-id="f1"] .library-open') !== null);
    await click(host.querySelector<HTMLElement>('[data-remote-id="f1"] .library-open')!);

    const random = host.querySelector<HTMLButtonElement>('button[aria-label="Play random"]')!;
    await click(random);
    await untilBrowser(() => playbackCalls.length === 1);
    expect(shuffleCalls.starts[0]).toEqual({ remote: { libraryId: "rlib_a", parentId: "f1" } });
    expect(playbackCalls[0]).toEqual(expect.objectContaining({ sourceId: "ms1", time: 0 }));

    await untilBrowser(() => host.querySelector<HTMLButtonElement>('.player-overlay button[aria-label="Next episode"]'));
    const next = host.querySelector<HTMLButtonElement>('.player-overlay button[aria-label="Next episode"]')!;
    expect(next.title).toBe("Next episode: Two");
    await click(next);
    await untilBrowser(() => playbackCalls.length === 2);
    expect(shuffleCalls.next).toEqual(["/api/shuffle/run1/next"]);
    expect(playbackCalls[1]).toEqual(expect.objectContaining({ sourceId: "ms2", time: 0 }));

    await click(host.querySelector(".player-head button.icon-button")!);
    await click(host.querySelector<HTMLElement>('[data-remote-id="m1"] .library-open')!);
    await flush();
    expect(shuffleCalls.deleted).toContain("/api/shuffle/run1");
  });

  it("filters inside a library and a folder, and offers no field on the list of libraries", async () => {
    browse = (url) => {
      if (url.searchParams.get("parentId") === "f1") return json(page([movie("m1", "One")]));
      return json(page([folder("f1", "Shows")]));
    };
    await render({});

    expect(host.querySelector(".remote-libraries .search-input")).toBeNull();
    const searchButton = () => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === "Search");
    expect(searchButton()).toBeUndefined();

    await click(host.querySelector(".remote-libraries .library-open")!);
    expect(host.querySelector(".browse-panel .search-input input")).not.toBeNull();
    expect(searchButton()).toBeUndefined();

    await click(tileButtons()[0]!);
    const input = host.querySelector<HTMLInputElement>(".browse-panel .search-input input")!;
    expect(input.getAttribute("aria-label")).toBe("Filter the library");
    expect(input.placeholder).toBe("Filter…");
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setValue.call(input, "One");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      await new Promise((done) => setTimeout(done, 350));
    });
    await flush();
    const last = calls.browse.at(-1)!;
    expect(last.searchParams.get("parentId")).toBe("f1");
    expect(last.searchParams.get("search")).toBe("One");
  });

  it("opens a targeted remote folder as that library's current listing", async () => {
    const target = folder("search-folder", "Search results");
    item = () => json({ item: target, capabilities });
    browse = (url) => json(page(url.searchParams.get("parentId") === target.id ? [movie("m1", "One")] : []));

    await render({ initialTarget: { libraryId: "rlib_a", itemId: target.id, nonce: 1 } });

    expect(calls.browse.at(-1)?.searchParams.get("parentId")).toBe(target.id);
    expect(calls.sources).toHaveLength(0);
    expect(host.querySelector(".remote-detail")).toBeNull();
    expect([...host.querySelectorAll(".crumbs button")].map((node) => node.textContent?.trim())).toContain(target.name);
    expect(host.querySelector('[data-remote-id="m1"]')).not.toBeNull();
  });

  it("leaves the device's Back to the search results from what a search opened, and only from there", async () => {
    const target = folder("f1", "Concerts");
    const inner = folder("f2", "2024", "f1");
    item = () => json({ item: target, capabilities });
    browse = (url) => {
      const parent = url.searchParams.get("parentId");
      return json(page(!parent ? [target, folder("f9", "Elsewhere")] : parent === "f1" ? [inner] : [movie("m1", "One")]));
    };
    const back = () => host.querySelector(".library-back")!.getAttribute("data-back");
    const initialTarget = { libraryId: "rlib_a", itemId: target.id, nonce: 1 };
    await render({ initialTarget, fromSearch: true });
    expect(back()).toBeNull();

    await click(host.querySelector('[data-remote-id="f2"] .library-open')!);
    expect(back()).toBe("1");
    await click(host.querySelector(".library-back")!);
    expect(back()).toBeNull();

    // The library's own listing is above it, a folder beside it is a walk of its own.
    await click(host.querySelector(".library-back")!);
    expect(back()).toBeNull();
    await click(host.querySelector('[data-remote-id="f9"] .library-open')!);
    expect(back()).toBe("2");

    await render({ initialTarget });
    expect(back()).toBe("2");
  });

  it("still leads back to the search results after the device's Forward brought the page back", async () => {
    const target = movie("m1", "One");
    item = () => json({ item: target, capabilities });
    browse = () => json(page([target]));
    const back = () => host.querySelector(".library-back")!.getAttribute("data-back");
    await render({ initialTarget: { libraryId: "rlib_a", itemId: target.id, nonce: 1 }, fromSearch: true });
    expect(host.querySelector(".remote-detail")).not.toBeNull();
    expect(back()).toBeNull();

    const place = readPlace();
    await act(async () => { root.render(null); });
    showPlace(place);
    await render({ fromSearch: true });
    expect(host.querySelector(".remote-detail")).not.toBeNull();
    expect(back()).toBeNull();
  });

  it("walks the provider hierarchy one page at a time and keeps breadcrumbs and Back", async () => {
    const f1 = folder("f1", "Concerts");
    const f2 = folder("f2", "2024", "f1");
    browse = (url) => {
      const parent = url.searchParams.get("parentId");
      if (!parent) return json(page([f1], { total: 2, cursor: "c1" }));
      if (parent === "f1") return json(page([f2], { total: 1 }));
      return json(page([]));
    };
    const { onOpenChange } = await openRootLibrary();
    expect(onOpenChange).toHaveBeenCalledWith(true);
    // Root listing: one folder, a cursor, and nothing beyond the first page was requested.
    expect(calls.browse).toHaveLength(1);
    expect(calls.browse[0]!.searchParams.get("mode")).toBe("folders");
    expect(calls.browse[0]!.searchParams.get("limit")).toBe("60");
    expect(calls.browse[0]!.searchParams.get("parentId")).toBeNull();
    expect(tileButtons()).toHaveLength(1);
    expect(host.querySelector(".load-more")).not.toBeNull();
    // Into the folder: the same provider page call, now one level down.
    await click(tileButtons()[0]!);
    expect(calls.browse).toHaveLength(2);
    expect(calls.browse[1]!.searchParams.get("parentId")).toBe("f1");
    expect(calls.browse[1]!.searchParams.get("mode")).toBe("folders");
    expect([...host.querySelectorAll(".crumbs button")].map((node) => node.textContent?.trim())).toEqual(["", "Library", "Music videos", "Concerts"]);
    // Back climbs one level from the listing the folder left behind, without a new provider read.
    await click(host.querySelector(".library-back")!);
    expect(calls.browse).toHaveLength(2);
    expect([...host.querySelectorAll(".crumbs button")].map((node) => node.textContent?.trim())).toEqual(["", "Library", "Music videos"]);
    expect(host.querySelector('.browse-item[data-remote-id="f1"]')).not.toBeNull();
    expect(host.querySelector<HTMLElement>('.browse-item[data-remote-id="f1"] .library-open')).toBe(document.activeElement);
    // From the root, Back leaves the browser entirely.
    await click(host.querySelector(".library-back")!);
    expect(host.querySelector(".remote-libraries")).not.toBeNull();
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });

  it.each([false, true])("restores the paginated listing through its current breadcrumb (folder=%s)", async (nested) => {
    browse = (url) => {
      if (nested && !url.searchParams.get("parentId")) return json(page([folder("f1", "Concerts")]));
      return url.searchParams.get("cursor")
        ? json(page([movie("m2", "Two")]))
        : json(page([movie("m1", "One")], { cursor: "c1", total: 2 }));
    };
    item = () => json({ item: movie("m2", "Two"), capabilities });
    await openRootLibrary();
    if (nested) await click(tileButtons()[0]!);
    await click(host.querySelector(".load-more button")!);
    const reads = calls.browse.length;
    const pane = host.querySelector<HTMLDivElement>(".browse-scroll")!;
    pane.scrollTop = 760;
    await click(tileButtons()[1]!);
    pane.scrollTop = 0;
    await click(byText(".crumbs button", nested ? "Concerts" : "Music videos")!);
    expect(host.querySelector(".remote-detail")).toBeNull();
    expect(tileButtons()).toHaveLength(2);
    expect(calls.browse).toHaveLength(reads);
    expect(host.querySelector<HTMLDivElement>(".browse-scroll")!.scrollTop).toBe(760);
  });

  it("opens a series on its resumed episode with the picker and split Play", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const pilot: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "ser1", providerIds: {} };
    const second: RemoteItem = { id: "e2", name: "Second", type: "episode", season: 1, episode: 2, seriesId: "ser1", providerIds: {} };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [pilot, second] : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/e2") ? second : pilot, capabilities });
    personal = () => json({ items: [{
      kind: "remote", key: "remote:e2", title: "Second", provider: "jellyfin", libraryId: "rlib_a",
      libraryName: "Music videos", itemId: "e2", itemType: "episode", season: 1, episode: 2,
      progress: { position: 60, duration: 600 }, updatedAt: "2026-01-01T00:00:00.000Z",
    }], total: 1 });
    sources = (url) => json({ streams: url.pathname.endsWith("/e2/sources") ? [
      { sourceId: "e2-hd", kind: "remote", playable: true, name: "1080p", provider: "jellyfin" },
      { sourceId: "e2-sd", kind: "remote", playable: true, name: "720p", provider: "jellyfin" },
    ] : [] });
    await openRootLibrary();

    await click(tileButtons()[0]!);
    await flush();

    expect(calls.personal).toHaveLength(1);
    expect(calls.personal[0]!.searchParams.get("filter")).toBe("resume");
    expect(calls.personal[0]!.searchParams.get("limit")).toBe("60");
    expect(host.querySelector(".library-title-detail .hero h2")!.textContent).toBe("Show");
    expect(host.querySelector(".library-title-detail .hero")!.textContent).not.toMatch(/S\d+ E\d+/);
    expect(host.querySelector(".episode-card")!.textContent).toContain("Second");
    expect(host.querySelector(".library-detail-play .split-button .primary")!.textContent).toContain("Play");
    expect(calls.sources.at(-1)!.pathname).toBe("/api/remote-libraries/rlib_a/items/e2/sources");
  });

  it("opens an identified series on a newer catalogue episode than the server's resume card", async () => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7000" } };
    const episodes = [1, 2, 3, 4].map((number): RemoteItem => ({
      id: `e${number}`, name: number === 4 ? "Episode Four" : `Episode ${number}`,
      type: "episode", season: 1, episode: number, seriesId: "show", providerIds: {},
    }));
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? episodes : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/show") ? show : episodes.find((episode) => url.pathname.endsWith(`/${episode.id}`))!, capabilities });
    personal = () => json({ items: [{
      kind: "remote", key: "remote:e1", title: "Episode 1", provider: "jellyfin", libraryId: "rlib_a",
      libraryName: "Music videos", itemId: "e1", itemType: "episode", season: 1, episode: 1,
      progress: { position: 60, duration: 600 }, updatedAt: "2026-01-01T00:00:00.000Z",
    }], total: 1 });
    addonProgress = (url) => url.pathname === "/api/progress"
      ? json([{
        key: "series:tt7000:1:4", position: 600, duration: 1200, title: "Show · S01E04",
        updatedAt: "2026-01-02T00:00:00.000Z",
        series: { id: "tt7000", name: "Show", season: 1, episode: 4 },
      }])
      : json(null);
    await openRootLibrary();

    await click(tileButtons()[0]!);
    await flush();

    expect(host.querySelector(".library-title-detail .hero")!.textContent).not.toMatch(/S\d+ E\d+/);
    expect(host.querySelector(".episode-card")!.textContent).toContain("Episode Four");
    expect(calls.browse.some((url) => url.searchParams.get("parentId") === "show" && url.searchParams.get("type") === "episode")).toBe(true);
  });

  it("offers to follow an identified series, and nothing for one no catalogue knows", async () => {
    const start = vi.fn();
    const open = async (show: RemoteItem) => {
      const episode: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "show", providerIds: {} };
      browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [episode] : [show]));
      item = (url) => json({ item: url.pathname.endsWith("/show") ? show : episode, capabilities });
      const { props } = await render({});
      await act(async () => { root.render(<TitleFollows.Provider value={{ known: {}, learn: () => undefined, start, manage: () => undefined }}>
        <ChildModeProvider child={false} catalogue={false}><RemoteLibraryBrowser {...props}/></ChildModeProvider>
      </TitleFollows.Provider>); });
      await flush();
      await click(host.querySelector(".remote-libraries button.library-open")!);
      await click(tileButtons()[0]!);
      await untilBrowser(() => host.querySelector(".episode-card"));
    };
    await open({ id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7000" } });
    // The open episode stands for its show: that is what is followed.
    await click(host.querySelector(".follow-chip")!);
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ type: "series", id: "tt7000", name: "Show" }));

    act(() => root.unmount());
    root = createRoot(host);
    await open({ id: "show", name: "Home video", type: "series", providerIds: {} });
    expect(host.querySelector(".follow-chip")).toBeNull();
  });

  it("keeps the server resume card order for a series without a catalogue identity", async () => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: {} };
    const episodes = [1, 2, 3, 4].map((number): RemoteItem => ({
      id: `e${number}`, name: `Episode ${number}`, type: "episode", season: 1, episode: number, seriesId: "show", providerIds: {},
    }));
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? episodes : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/show") ? show : episodes.find((episode) => url.pathname.endsWith(`/${episode.id}`))!, capabilities });
    personal = () => json({ items: [{
      kind: "remote", key: "remote:e2", title: "Episode 2", provider: "jellyfin", libraryId: "rlib_a",
      libraryName: "Music videos", itemId: "e2", itemType: "episode", season: 1, episode: 2,
      progress: { position: 60, duration: 600 }, updatedAt: "2026-01-01T00:00:00.000Z",
    }], total: 1 });
    addonProgress = () => json([{
      key: "series:tt7000:1:4", position: 600, duration: 1200, title: "Show · S01E04",
      updatedAt: "2026-01-02T00:00:00.000Z",
      series: { id: "tt7000", name: "Show", season: 1, episode: 4 },
    }]);
    await openRootLibrary();

    await click(tileButtons()[0]!);
    await flush();

    expect(host.querySelector(".library-title-detail .hero")!.textContent).not.toMatch(/S\d+ E\d+/);
    expect(host.querySelector(".episode-card")!.textContent).toContain("Episode 2");
    expect(addonCalls.progress.filter((call) => call.path === "/api/progress")).toHaveLength(0);
  });

  it.each(["", "not-a-time"])("a server card with no usable time (%s) yields to the catalogue episode", async (updatedAt) => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7000" } };
    const episodes = [1, 2, 3, 4].map((number): RemoteItem => ({
      id: `e${number}`, name: number === 4 ? "Episode Four" : `Episode ${number}`,
      type: "episode", season: 1, episode: number, seriesId: "show", providerIds: {},
    }));
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? episodes : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/show") ? show : episodes.find((episode) => url.pathname.endsWith(`/${episode.id}`))!, capabilities });
    personal = () => json({ items: [{
      kind: "remote", key: "remote:e1", title: "Episode 1", provider: "jellyfin", libraryId: "rlib_a",
      libraryName: "Music videos", itemId: "e1", itemType: "episode", season: 1, episode: 1,
      progress: { position: 60, duration: 600 }, updatedAt,
    }], total: 1 });
    addonProgress = (url) => url.pathname === "/api/progress"
      ? json([{
        key: "series:tt7000:1:4", position: 600, duration: 1200, title: "Show · S01E04",
        updatedAt: "2026-01-02T00:00:00.000Z",
        series: { id: "tt7000", name: "Show", season: 1, episode: 4 },
      }])
      : json(null);
    await openRootLibrary();

    await click(tileButtons()[0]!);
    await flush();

    expect(host.querySelector(".library-title-detail .hero")!.textContent).not.toMatch(/S\d+ E\d+/);
    expect(host.querySelector(".episode-card")!.textContent).toContain("Episode Four");
  });

  it.each([
    ["short", { position: 30, duration: 1200 }],
    ["finished", { position: 1200, duration: 1200 }],
    ["pending", { position: 600, duration: 1200, pending: true }],
  ])("a %s catalogue entry does not override the server card episode", async (_label, progress) => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7000" } };
    const episodes = [1, 2, 3, 4].map((number): RemoteItem => ({
      id: `e${number}`, name: `Episode ${number}`, type: "episode", season: 1, episode: number, seriesId: "show", providerIds: {},
    }));
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? episodes : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/show") ? show : episodes.find((episode) => url.pathname.endsWith(`/${episode.id}`))!, capabilities });
    personal = () => json({ items: [{
      kind: "remote", key: "remote:e1", title: "Episode 1", provider: "jellyfin", libraryId: "rlib_a",
      libraryName: "Music videos", itemId: "e1", itemType: "episode", season: 1, episode: 1,
      progress: { position: 60, duration: 600 }, updatedAt: "2026-01-01T00:00:00.000Z",
    }], total: 1 });
    addonProgress = (url) => url.pathname === "/api/progress"
      ? json([{
        key: "series:tt7000:1:4", title: "Show · S01E04", updatedAt: "2026-01-02T00:00:00.000Z",
        series: { id: "tt7000", name: "Show", season: 1, episode: 4 }, ...progress,
      }])
      : json(null);
    await openRootLibrary();

    await click(tileButtons()[0]!);
    await flush();

    expect(host.querySelector(".library-title-detail .hero")!.textContent).not.toMatch(/S\d+ E\d+/);
    expect(host.querySelector(".episode-card")!.textContent).toContain("Episode 1");
  });

  it("keeps a newer server card without paging after the catalogue target", async () => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7000" } };
    const pilot: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "show", providerIds: {} };
    const fourth: RemoteItem = { id: "e4", name: "Fourth", type: "episode", season: 1, episode: 4, seriesId: "show", providerIds: {} };
    browse = (url) => {
      if (url.searchParams.get("type") !== "episode") return json(page([show]));
      return url.searchParams.get("cursor") === "later"
        ? json(page([fourth]))
        : json(page([pilot], { cursor: "later" }));
    };
    item = (url) => json({ item: url.pathname.endsWith("/show") ? show : url.pathname.endsWith("/e1") ? pilot : fourth, capabilities });
    personal = () => json({ items: [{
      kind: "remote", key: "remote:e1", title: "Pilot", provider: "jellyfin", libraryId: "rlib_a",
      libraryName: "Music videos", itemId: "e1", itemType: "episode", season: 1, episode: 1,
      progress: { position: 60, duration: 600 }, updatedAt: "2026-01-02T00:00:00.000Z",
    }], total: 1 });
    addonProgress = (url) => url.pathname === "/api/progress"
      ? json([{
        key: "series:tt7000:1:4", position: 600, duration: 1200, title: "Show · S01E04",
        updatedAt: "2026-01-01T00:00:00.000Z",
        series: { id: "tt7000", name: "Show", season: 1, episode: 4 },
      }])
      : json(null);
    await openRootLibrary();

    await click(tileButtons()[0]!);
    await flush();

    expect(host.querySelector(".library-title-detail .hero")!.textContent).not.toMatch(/S\d+ E\d+/);
    // The resume search read no page past the first; only the always-drawn list then reads the rest.
    const reads = calls.browse.filter((url) => url.searchParams.get("parentId") === "show" && url.searchParams.get("type") === "episode");
    expect(reads.map((url) => url.searchParams.get("cursor"))).toEqual([null, "later"]);
    expect(host.querySelector(".episode-card")!.textContent).toContain("Pilot");
  });

  it("keeps the episodes when a later page fails while the one in progress is looked for", async () => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7000" } };
    const pilot: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "show", providerIds: {} };
    browse = (url) => url.searchParams.get("type") !== "episode" ? json(page([show]))
      : url.searchParams.get("cursor") ? json({ error: "offline" }, 502) : json(page([pilot], { cursor: "later" }));
    item = () => json({ item: pilot, capabilities });
    addonProgress = (url) => url.pathname === "/api/progress"
      ? json([{
        key: "series:tt7000:1:4", position: 600, duration: 1200, title: "Show · S01E04",
        updatedAt: "2026-01-02T00:00:00.000Z",
        series: { id: "tt7000", name: "Show", season: 1, episode: 4 },
      }])
      : json(null);
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    expect(host.querySelector(".episode-card")?.textContent).toContain("Pilot");
  });

  it("draws the episodes without waiting for the saved positions", async () => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: {} };
    const pilot: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "show", providerIds: {} };
    browse = (url) => json(page([url.searchParams.get("type") === "episode" ? pilot : show]));
    item = () => json({ item: pilot, capabilities });
    await openRootLibrary();
    personal = () => new Promise<Response>(() => undefined);
    await click(tileButtons()[0]!);
    await flush();
    expect(host.textContent).toContain("Pilot");
  });

  it("asks for one random title however often the button is pressed", async () => {
    browse = () => json(page([movie("1", "One")]));
    const answer = deferred<Response>();
    shuffleStart = () => answer.promise;
    await openRootLibrary();
    const button = host.querySelector('button[aria-label="Play random"]')!;
    await click(button);
    await click(button);
    expect(shuffleCalls.start.length + shuffleCalls.starts.length).toBeGreaterThan(0);
    expect(shuffleCalls.starts).toHaveLength(1);
    answer.resolve(json({ error: "none" }, 404));
    await flush();
    await click(button);
    expect(shuffleCalls.starts).toHaveLength(2);
  });

  it("lets Play random in another folder take the place of one still being asked for", async () => {
    browse = (url) => url.searchParams.get("parentId") === "box"
      ? json(page([movie("2", "Two")])) : json(page([folder("box", "Box"), movie("1", "One")]));
    const first = deferred<Response>();
    const second = deferred<Response>();
    shuffleStart = () => shuffleCalls.starts.length === 1 ? first.promise : second.promise;
    await openRootLibrary();
    await click(host.querySelector('button[aria-label="Play random"]')!);
    await click(tileButtons()[0]!);
    await click(host.querySelector('button[aria-label="Play random"]')!);
    expect(shuffleCalls.starts).toHaveLength(2);
    first.resolve(json({ error: "gone" }, 500));
    await flush();
    await click(host.querySelector('button[aria-label="Play random"]')!);
    expect(shuffleCalls.starts).toHaveLength(2);
    second.resolve(json({ error: "none" }, 404));
    await flush();
  });

  it.each([
    ["after twenty additional pages", (at: number) => ({ id: `e${at}`, episode: at === 23 ? 4 : 100 + at }), 25],
    ["on a page that brings nothing new", () => ({ id: "e0", episode: 100 }), 2],
  ] as const)("stops looking for the catalogue episode %s", async (_when, part, pages) => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7000" } };
    const at = (number: number): RemoteItem => ({ name: number ? `Part ${number}` : "Pilot", type: "episode", season: 1, seriesId: "show", providerIds: {}, ...part(number) });
    const asked: number[] = [];
    browse = (url) => {
      if (url.searchParams.get("type") !== "episode") return json(page([show]));
      const number = Number(url.searchParams.get("cursor")?.replace("page-", "") ?? 0);
      asked.push(number);
      return json(page([at(number)], number < 24 ? { cursor: `page-${number + 1}` } : {}));
    };
    item = () => json({ item: at(0), capabilities });
    addonProgress = (url) => url.pathname === "/api/progress"
      ? json([{
        key: "series:tt7000:1:4", position: 600, duration: 1200, title: "Show · S01E04",
        updatedAt: "2026-01-02T00:00:00.000Z",
        series: { id: "tt7000", name: "Show", season: 1, episode: 4 },
      }])
      : json(null);
    await openRootLibrary();

    await click(tileButtons()[0]!);
    for (let step = 0; step < 6; step += 1) await flush();

    // The list reads what the search left, so every page is asked for once.
    expect(host.querySelector(".episode-card")!.textContent).toContain("Pilot");
    expect(asked).toEqual(Array.from({ length: pages }, (_, number) => number));
  });

  it("lets the app pick films and whole shows and keeps their own files in the device", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: { imdb: "tt7" } };
    const film: RemoteItem = { id: "m1", name: "Film", type: "movie", year: 2020, providerIds: { imdb: "tt5" } };
    const episode = (number: number): RemoteItem => ({ id: `e${number}`, name: `Part ${number}`, type: "episode", season: 1, episode: number, seriesId: "ser1", providerIds: {} });
    browse = (url) => json(url.searchParams.get("type") !== "episode" ? page([show, film])
      : url.searchParams.get("cursor") ? page([episode(2)]) : { ...page([episode(1)]), cursor: "more" });
    const post = vi.fn();
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage: post } } } });
    const stop = listenToPocket();
    try {
      window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: [] }));
      await render();
      await click(host.querySelector(".remote-libraries button.library-open")!);
      await click(host.querySelector('button[aria-label="Select items"]')!);
      await click(tileButtons()[0]!);
      await click(tileButtons()[1]!);
      expect(host.querySelector(".library-bulk-bar strong")!.textContent).toBe("2 selected");
      await click(byText(".library-bulk-bar button", "Save to this device")!);
      await flush();
      const kept = post.mock.calls.map(([message]) => message).find((message) => message.type === "keep");
      expect(kept.titles).toEqual([
        { kind: "catalogue", type: "series", id: "tt7", videoId: "tt7:1:1", title: "Show", season: 1, episode: 1, episodeTitle: "Part 1", remote: { libraryId: "rlib_a", itemId: "e1", seriesId: "ser1" } },
        { kind: "catalogue", type: "series", id: "tt7", videoId: "tt7:1:2", title: "Show", season: 1, episode: 2, episodeTitle: "Part 2", remote: { libraryId: "rlib_a", itemId: "e2", seriesId: "ser1" } },
        { kind: "catalogue", type: "movie", id: "tt5", videoId: "tt5", title: "Film", year: 2020, remote: { libraryId: "rlib_a", itemId: "m1" } },
      ]);
      expect(host.querySelector(".library-bulk-bar")).toBeNull();
      expect(host.querySelector(".here-mark")).toBeNull();
      await act(async () => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: [
        { id: "1", path: "Show/a.mp4", name: "Part 1", state: "ready", received: 0, remote: "rlib_a/e1", remoteShow: "rlib_a/ser1" },
      ] })); });
      expect([...host.querySelectorAll(".browse-tile, article")].filter((tile) => tile.querySelector(".here-mark"))).toHaveLength(1);
    } finally { stop(); Reflect.deleteProperty(window, "webkit"); }
  });

  it("keeps what was picked when the listing is searched or sorted meanwhile", async () => {
    const film = (number: number): RemoteItem => ({ id: `m${number}`, name: `Film ${number}`, type: "movie", providerIds: {} });
    browse = (url) => json(page([film(url.searchParams.get("order") === "desc" ? 2 : 1)]));
    const post = vi.fn();
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage: post } } } });
    const stop = listenToPocket();
    try {
      window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: [] }));
      await render();
      await click(host.querySelector(".remote-libraries button.library-open")!);
      await click(host.querySelector('button[aria-label="Select items"]')!);
      await click(tileButtons()[0]!);
      await click([...host.querySelectorAll("button")].find((button) => button.querySelector(".lucide-arrow-up"))!);
      await flush();
      expect(tileButtons()[0]!.textContent).toContain("Film 2");
      await click(tileButtons()[0]!);
      await click(byText(".library-bulk-bar button", "Save to this device")!);
      await flush();
      const kept = post.mock.calls.map(([message]) => message).find((message) => message.type === "keep");
      expect(kept.titles.map((title: { title: string }) => title.title)).toEqual(["Film 1", "Film 2"]);
    } finally { stop(); Reflect.deleteProperty(window, "webkit"); }
  });

  it("keeps a film picked while a long show is still being read", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const film: RemoteItem = { id: "m1", name: "Film", type: "movie", providerIds: {} };
    const part: RemoteItem = { id: "e1", name: "Part 1", type: "episode", season: 1, episode: 1, seriesId: "ser1", providerIds: {} };
    const reading = deferred<Response>();
    browse = (url) => url.searchParams.get("type") === "episode" ? reading.promise : json(page([show, film]));
    const post = vi.fn();
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage: post } } } });
    const stop = listenToPocket();
    try {
      window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: [] }));
      await render();
      await click(host.querySelector(".remote-libraries button.library-open")!);
      await click(host.querySelector('button[aria-label="Select items"]')!);
      await click(tileButtons()[0]!);
      await click(byText(".library-bulk-bar button", "Save to this device")!);
      await click(tileButtons()[1]!);
      reading.resolve(json(page([part])));
      await flush();
      const kept = post.mock.calls.map(([message]) => message).find((message) => message.type === "keep");
      expect(kept.titles.map((title: { title: string }) => title.title)).toEqual(["Show"]);
      expect(host.querySelector(".library-bulk-bar strong")!.textContent).toBe("1 selected");
    } finally { stop(); Reflect.deleteProperty(window, "webkit"); }
  });

  it("offers whole-series copying on a series page only when the caller authorizes it", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const episode: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "ser1", providerIds: {} };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [episode] : [show]));
    item = () => json({ item: show, capabilities });
    const onSeriesBulk = vi.fn();
    await render({ onSeriesBulk });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    if (!host.querySelector(".catalogue-episodes .episode-bulk")) await click(host.querySelector(".catalogue-episodes .episode-current button")!);
    const copy = byText(".catalogue-episodes .episode-bulk", "Whole series")!;
    expect(copy).not.toBeUndefined();
    await click(copy);
    expect(onSeriesBulk).toHaveBeenCalledWith({
      scope: "series",
      title: "Show",
      libraryId: "rlib_a",
      libraryName: "Music videos",
      provider: "jellyfin",
      seriesItemId: "ser1",
      series: show,
    });
    act(() => root.unmount());
    root = createRoot(host);
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [episode] : [show]));
    await render();
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    if (host.querySelector(".catalogue-episodes .episode-current button")) await click(host.querySelector(".catalogue-episodes .episode-current button")!);
    expect(host.querySelector(".catalogue-episodes .episode-bulk")).toBeNull();
  });

  it("offers the episode's season in the bulk menu and offers none on a movie", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const episode: RemoteItem = { id: "e2", name: "Second", type: "episode", season: 2, episode: 1, seriesId: "ser1", providerIds: {} };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [episode] : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/ser1") ? show : episode, capabilities });
    const onSeriesBulk = vi.fn();
    await render({ onSeriesBulk });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    if (!host.querySelector(".catalogue-episodes .episode-bulk")) await click(host.querySelector(".catalogue-episodes .episode-current button")!);
    const season = byText(".catalogue-episodes .episode-bulk", "Season 2")!;
    expect(season).not.toBeUndefined();
    await click(season);
    expect(onSeriesBulk).toHaveBeenCalledWith(expect.objectContaining({ scope: "season", season: 2, seriesItemId: "ser1" }));

    act(() => root.unmount());
    root = createRoot(host);
    browse = () => json(page([movie("m1", "One")]));
    item = () => json({ item: movie("m1", "One"), capabilities });
    await render({ onSeriesBulk });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    expect(host.querySelector(".episode-bulk")).toBeNull();
  });

  it("opens a series on the episode in progress even when it is past the first page", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const pilot: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "ser1", providerIds: {} };
    const later: RemoteItem = { id: "e61", name: "Sixty-one", type: "episode", season: 3, episode: 5, seriesId: "ser1", providerIds: {} };
    const elsewhere: RemoteItem = { id: "x9", name: "Other show", type: "episode", season: 1, episode: 1, seriesId: "ser2", providerIds: {} };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [pilot] : [show], url.searchParams.get("type") === "episode" ? { cursor: "next", total: 61 } : {}));
    item = (url) => json({ item: url.pathname.endsWith("/e61") ? later : url.pathname.endsWith("/x9") ? elsewhere : pilot, capabilities });
    personal = () => json({ items: [
      { kind: "remote", key: "remote:x9", title: "Other show", provider: "jellyfin", libraryId: "rlib_a", libraryName: "Music videos", itemId: "x9", itemType: "episode", updatedAt: "2026-01-02T00:00:00.000Z" },
      { kind: "remote", key: "remote:e61", title: "Sixty-one", provider: "jellyfin", libraryId: "rlib_a", libraryName: "Music videos", itemId: "e61", itemType: "episode", updatedAt: "2026-01-01T00:00:00.000Z" },
    ], total: 2 });
    sources = () => json({ streams: [] });
    await openRootLibrary();

    await click(tileButtons()[0]!);
    await flush();
    await flush();

    // Another show's card in the same library is read and passed over; this show's one wins.
    expect(host.querySelector(".library-title-detail .hero")!.textContent).not.toMatch(/S\d+ E\d+/);
    expect(calls.sources.at(-1)!.pathname).toBe("/api/remote-libraries/rlib_a/items/e61/sources");
  });

  it("loads the remaining episode pages for the always-open list and picking another episode loads its versions", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const pilot: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "ser1", providerIds: {} };
    const second: RemoteItem = { id: "e2", name: "Second", type: "episode", season: 1, episode: 2, seriesId: "ser1", providerIds: {} };
    browse = (url) => {
      if (url.searchParams.get("type") !== "episode") return json(page([show]));
      return url.searchParams.get("cursor") === "next"
        ? json(page([pilot, second]))
        : json(page([pilot], { cursor: "next", total: 2 }));
    };
    item = (url) => json({ item: url.pathname.endsWith("/e2") ? second : pilot, capabilities });
    sources = () => json({ streams: [] });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    // The list is always drawn, so its next page is read without being asked.
    expect(calls.browse.filter((url) => url.searchParams.get("type") === "episode").map((url) => url.searchParams.get("cursor"))).toEqual([null, "next"]);
    await click(byText(".episode-list button", "Second")!);
    await flush();
    expect(host.querySelector(".library-title-detail .hero")!.textContent).not.toMatch(/S\d+ E\d+/);
    expect(calls.sources.at(-1)!.pathname).toBe("/api/remote-libraries/rlib_a/items/e2/sources");
  });

  it("reads a show again from its first page when Forward returns to one left half read", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const at = (number: number): RemoteItem => ({ id: `e${number}`, name: `Part ${number}`, type: "episode", season: 1, episode: number, seriesId: "ser1", providerIds: {} });
    let returned = false;
    const waiting: Array<() => void> = [];
    browse = (url) => {
      if (url.searchParams.get("type") !== "episode") return json(page([show]));
      const cursor = url.searchParams.get("cursor");
      const number = cursor ? Number(cursor.slice(1)) : 1;
      const answer = () => json(page([at(number)], number < 4 ? { cursor: `c${number + 1}`, total: 4 } : { total: 4 }));
      // Page three is on its way when the show is left; after the return page one comes late, and four after it.
      if (!returned && number === 3 || returned && (number === 1 || number === 4)) return new Promise<Response>((done) => { waiting.push(() => done(answer())); });
      return answer();
    };
    item = (url) => json({ item: at(Number(url.pathname.split("/").at(-1)!.slice(1)) || 1), capabilities });
    sources = () => json({ streams: [] });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush(); await flush();
    const parts = () => [...host.querySelectorAll(".episode-list button")].flatMap((button) => /Part \d/.exec(button.textContent ?? "") ?? []);
    expect(parts()).toEqual(["Part 1", "Part 2"]);

    const place = readPlace();
    await click(host.querySelector(".library-back")!);
    await flush();
    returned = true;
    waiting.length = 0;
    await act(async () => { showPlace(place); });
    await flush(); await flush();
    for (let round = 0; round < 6; round += 1) {
      await act(async () => { waiting.shift()?.(); });
      await flush();
    }
    expect(parts()).toEqual(["Part 1", "Part 2", "Part 3", "Part 4"]);
  });

  it("skips the first episode when itemStates marks it watched", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const pilot: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "ser1", providerIds: {} };
    const second: RemoteItem = { id: "e2", name: "Second", type: "episode", season: 1, episode: 2, seriesId: "ser1", providerIds: {} };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [pilot, second] : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/e2") ? second : url.pathname.endsWith("/e1") ? pilot : show, capabilities });
    state = (url) => json({
      key: "k", position: 0, duration: 0, favorite: false,
      watched: url.pathname.endsWith("/e1/state"),
    });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    await flush();
    expect(host.querySelector('.library-detail-actions button[aria-label="Mark unwatched"]')).not.toBeNull();
    await click(host.querySelector(".library-back")!);
    await click(tileButtons()[0]!);
    await flush();

    expect(host.querySelector(".library-title-detail .hero")!.textContent).not.toMatch(/S\d+ E\d+/);
    expect(host.querySelector(".episode-card")!.textContent).toContain("Second");
  });

  it("backs out of an episode to the listing the series was opened from", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const pilot: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "ser1", providerIds: {} };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [pilot] : [show]));
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();

    await click(host.querySelector(".library-back")!);

    expect(host.querySelector(".library-title-detail")).toBeNull();
    expect(host.querySelector('.browse-item[data-remote-id="ser1"]')).not.toBeNull();
  });

  it("opens a Continue watching episode with its series picker", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const pilot: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "ser1", providerIds: {} };
    const second: RemoteItem = { id: "e2", name: "Second", type: "episode", season: 1, episode: 2, seriesId: "ser1", providerIds: {} };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [pilot, second] : []));
    item = (url) => json({ item: url.pathname.endsWith("/ser1") ? show : pilot, capabilities });
    await render({ initialTarget: { libraryId: "rlib_a", itemId: "e1", nonce: 1 } });
    await flush();

    expect(host.querySelector(".library-title-detail .hero h2")!.textContent).toBe("Show");
    expect(host.querySelector(".library-title-detail .hero")!.textContent).not.toMatch(/S\d+ E\d+/);
    expect(host.querySelector(".episode-card")!.textContent).toContain("Pilot");
  });

  it("restores every loaded root row, cursor, offset and folder focus after a nested return", async () => {
    const f1 = folder("f1", "Concerts");
    const f2 = folder("f2", "2024");
    const film = movie("m2", "Two");
    browse = (url) => {
      const parent = url.searchParams.get("parentId");
      if (!parent) return url.searchParams.get("cursor") === "c1"
        ? json(page([film], { total: 2, cursor: "c2" }))
        : json(page([f1], { total: 2, cursor: "c1" }));
      return json(page(parent === "f1" ? [f2] : [film]));
    };
    item = () => json({ item: film, capabilities });
    await openRootLibrary();
    await click(host.querySelector(".load-more button")!);
    expect(tileButtons()).toHaveLength(2);
    const pane = host.querySelector<HTMLDivElement>(".browse-scroll")!;
    pane.scrollTop = 760;
    await click(tileButtons()[0]!);   // Concerts
    await click(tileButtons()[0]!);   // 2024
    const reads = calls.browse.length;
    await click(tileButtons()[0]!);   // Two opens its detail
    expect(host.querySelector(".library-title-detail")).not.toBeNull();
    await click(byText(".crumbs button", "Music videos")!);
    expect(host.querySelector(".library-title-detail")).toBeNull();
    expect(tileButtons()).toHaveLength(2);
    expect(host.querySelector(".load-more")).not.toBeNull();
    expect(pane.scrollTop).toBe(760);
    expect(host.querySelector<HTMLElement>('.browse-item[data-remote-id="f1"] .library-open')).toBe(document.activeElement);
    expect(calls.browse).toHaveLength(reads);
  });

  it("restores an intermediate folder listing the same way from its breadcrumb and from Back", async () => {
    const f1 = folder("f1", "Concerts");
    const f2 = folder("f2", "2024");
    const f3 = folder("f3", "Spring");
    browse = (url) => {
      const parent = url.searchParams.get("parentId");
      if (!parent) return json(page([f1]));
      if (parent === "f1") return json(page([f2]));
      if (parent === "f2") return json(page([f3]));
      return json(page([movie("m9", "Nine")]));
    };
    await openRootLibrary();
    await click(tileButtons()[0]!);   // Concerts
    await click(tileButtons()[0]!);   // 2024
    await click(tileButtons()[0]!);   // Spring
    const pane = host.querySelector<HTMLDivElement>(".browse-scroll")!;
    await click(host.querySelector(".library-back")!);
    expect(tileButtons()).toHaveLength(1);
    pane.scrollTop = 420;
    const reads = calls.browse.length;
    // The ancestor breadcrumb restores the listing of 2024 without a new read.
    await click(byText(".crumbs button", "2024")!);
    expect(calls.browse).toHaveLength(reads);
    expect(byText(".browse-panel .browse-item", "Spring")).not.toBeNull();
    expect(host.querySelector<HTMLElement>('.browse-item[data-remote-id="f3"] .library-open')).toBe(document.activeElement);
    expect(pane.scrollTop).toBe(420);
    // Back from the same child lands on that same cached listing.
    await click(tileButtons()[0]!);
    expect(calls.browse).toHaveLength(reads + 1);
    await click(host.querySelector(".library-back")!);
    expect(calls.browse).toHaveLength(reads + 1);
    expect(byText(".browse-panel .browse-item", "Spring")).not.toBeNull();
    expect(host.querySelector<HTMLElement>('.browse-item[data-remote-id="f3"] .library-open')).toBe(document.activeElement);
    expect(pane.scrollTop).toBe(420);
  });

  it("restores the ancestor's search text, sort and order", async () => {
    const f1 = folder("f1", "Concerts");
    browse = (url) => (url.searchParams.get("parentId") === "f1" ? json(page([movie("m9", "Nine")])) : json(page([f1])));
    const setSelect = async (select: HTMLSelectElement, value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(select, value);
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await flush();
    };
    const setInput = async (input: HTMLInputElement, value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await flush();
    };
    await openRootLibrary();
    await setSelect(host.querySelector<HTMLSelectElement>(".browse-panel select")!, "size");
    await setInput(host.querySelector<HTMLInputElement>(".browse-panel .search-input input")!, "jazz");
    await act(async () => { await new Promise((done) => setTimeout(done, 350)); });
    expect(calls.browse.at(-1)!.searchParams.get("search")).toBe("jazz");
    expect(calls.browse.at(-1)!.searchParams.get("sort")).toBe("size");
    await click(tileButtons()[0]!);   // into Concerts
    await setSelect(host.querySelector<HTMLSelectElement>(".browse-panel select")!, "name");
    const reads = calls.browse.length;
    expect(host.querySelector<HTMLInputElement>(".browse-panel .search-input input")!.value).toBe("");
    await click(byText(".crumbs button", "Music videos")!);
    expect(host.querySelector<HTMLInputElement>(".browse-panel .search-input input")!.value).toBe("jazz");
    expect(host.querySelector<HTMLSelectElement>(".browse-panel select")!.value).toBe("size");
    expect(calls.browse).toHaveLength(reads);
  });

  it("drops the ancestor history when the sidebar returns to the libraries", async () => {
    const f1 = folder("f1", "Concerts");
    browse = (url) => (url.searchParams.get("parentId") === "f1" ? json(page([movie("m9", "Nine")])) : json(page([f1])));
    const { props } = await render();
    await click(host.querySelector(".remote-libraries .library-open")!);
    await click(tileButtons()[0]!);
    host.querySelector<HTMLDivElement>(".browse-scroll")!.scrollTop = 500;
    const reads = calls.browse.length;
    await act(async () => { root.render(<RemoteLibraryBrowser {...props} resetSignal={1}/>); });
    await flush();
    expect(host.querySelector(".remote-libraries")).not.toBeNull();
    // A fresh open reads the provider again; the folder it enters starts at the top.
    await click(host.querySelector(".remote-libraries .library-open")!);
    expect(calls.browse).toHaveLength(reads + 1);
    await click(tileButtons()[0]!);
    expect(calls.browse).toHaveLength(reads + 2);
    expect(host.querySelector<HTMLDivElement>(".browse-scroll")!.scrollTop).toBe(0);
  });

  it("keeps the restored ancestor when the child page it replaced lands late", async () => {
    const stale = deferred<Response>();
    browse = (url) => (url.searchParams.get("parentId") ? stale.promise : json(page([folder("f1", "Concerts")])));
    await openRootLibrary();
    await click(tileButtons()[0]!);          // the folder read is held open
    // The library's own crumb, not the section's: the section leaves the browser altogether.
    await click([...host.querySelectorAll<HTMLButtonElement>(".crumbs button")].find((node) => node.textContent?.includes("Music videos"))!);
    expect(calls.browse).toHaveLength(2);
    expect(host.querySelector('.browse-item[data-remote-id="f1"]')).not.toBeNull();
    await act(async () => { stale.resolve(json(page([movie("m9", "Stale")]))); });
    await flush();
    expect(host.textContent).not.toContain("Stale");
    expect(host.querySelector('.browse-item[data-remote-id="f1"]')).not.toBeNull();
    expect(tileButtons()).toHaveLength(1);
  });

  it("restarts a listing when a cursor turns out to be stale", async () => {
    let count = 0;
    browse = (url) => {
      count += 1;
      if (count === 1) return json(page([movie("m1", "One")], { total: 5, cursor: "c1" }));
      if (url.searchParams.get("cursor")) return json({ error: "The cursor is from another snapshot.", messageKey: "err.mediaServerStale" }, 409);
      return json(page([movie("m1", "One")], { total: 1 }));
    };
    await openRootLibrary();
    await click(host.querySelector(".load-more button")!);
    expect(calls.browse[1]!.searchParams.get("cursor")).toBe("c1");
    expect(calls.browse[2]!.searchParams.get("cursor")).toBeNull();
    expect(host.querySelector(".remote-error")).toBeNull();
    expect(host.querySelector(".load-more")).toBeNull();
  });

  it("appends pages without repeating an id", async () => {
    let count = 0;
    browse = (url) => {
      count += 1;
      if (count === 1) return json(page([movie("m1", "One")], { total: 3, cursor: "c1" }));
      if (url.searchParams.get("cursor") === "c1") return json(page([movie("m1", "One"), movie("m2", "Two")], { total: 3, cursor: "c2" }));
      return json(page([movie("m2", "Two"), movie("m3", "Three")], { total: 3 }));
    };
    await openRootLibrary();
    await click(host.querySelector(".load-more button")!);
    await click(host.querySelector(".load-more button")!);
    expect([...host.querySelectorAll(".browse-panel .library-copy strong")].map((node) => node.textContent)).toEqual(["One", "Two", "Three"]);
  });

  it("never plays a folder", async () => {
    browse = () => json(page([folder("f1", "Concerts")]));
    await openRootLibrary();
    const tile = host.querySelector(".browse-panel .browse-item.folder")!;
    expect(tile.querySelector(".library-action")!.textContent).toContain("Open folder");
    await click(tileButtons()[0]!);
    expect(calls.sources).toHaveLength(0);
    expect(calls.browse).toHaveLength(2);
    expect(host.querySelector(".player-overlay")).toBeNull();
  });

  it("observes a listing picture through the browse-scroll provider", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    browse = () => json(page([movie("m1", "One")]));
    await openRootLibrary();
    const pane = host.querySelector<HTMLDivElement>(".remote-browse-panel .browse-scroll")!;
    // Until it comes near, the tile holds a frame in place of its picture, and that is what is watched.
    const picture = pane.querySelector<HTMLElement>(".browse-item .browse-art .tile-art-wait")!;
    expect(pane.querySelector(".browse-item .browse-art img")).toBeNull();
    pane.style.overflowY = "auto";
    act(() => window.dispatchEvent(new Event("resize")));
    expect(FakeIntersectionObserver.live.some((observer) => observer.root === pane && observer.elements.has(picture))).toBe(true);
  });

  it("keeps a failed listing usable with a retry", async () => {
    let count = 0;
    browse = () => { count += 1; return count === 1 ? json({ error: "boom" }, 500) : json(page([movie("m1", "One")])); };
    await openRootLibrary();
    expect(host.querySelector(".remote-error")).not.toBeNull();
    await click(byText(".remote-error button", "Try again")!);
    expect(host.textContent).toContain("One");
    expect(host.querySelector(".remote-error")).toBeNull();
  });

  it("browses a mixed library by folders and a movie library by titles", async () => {
    libraries = [library({ id: "rlib_mix", type: "mixed" }), library({ id: "rlib_mov", type: "movie", name: "Films" })];
    await openRootLibrary(0);
    expect(calls.browse[0]!.searchParams.get("mode")).toBe("folders");
    await click(host.querySelector(".library-back")!);
    await click(host.querySelectorAll(".remote-libraries button.library-open")[1]!);
    expect(calls.browse[1]!.searchParams.get("mode")).toBe("titles");
  });
});

describe("RemoteLibraryBrowser automatic pagination and navigation", () => {
  const sentinels = () => FakeIntersectionObserver.live
    .filter((observer) => [...observer.elements].some((element) => element.classList.contains("load-more")));

  it("requests the next page once as the sentinel comes into view", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    browse = (url) => url.searchParams.get("cursor") === "c1"
      ? json(page([movie("m2", "Two")], { total: 2 }))
      : json(page([movie("m1", "One")], { total: 2, cursor: "c1" }));
    await openRootLibrary();
    expect(calls.browse).toHaveLength(1);
    expect(sentinels()).toHaveLength(1);
    await act(async () => { sentinels().at(-1)!.fire(); });
    await flush();
    expect(calls.browse).toHaveLength(2);
    expect(calls.browse[1]!.searchParams.get("cursor")).toBe("c1");
    expect([...host.querySelectorAll(".browse-panel .library-copy strong")].map((node) => node.textContent)).toEqual(["One", "Two"]);
  });

  it("ignores an intersection entry the page that just landed has made stale", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    browse = (url) => {
      const cursor = url.searchParams.get("cursor");
      if (cursor === "c1") return json(page([movie("m2", "Two")], { total: 3, cursor: "c2" }));
      if (cursor === "c2") return json(page([movie("m3", "Three")], { total: 3 }));
      return json(page([movie("m1", "One")], { total: 3, cursor: "c1" }));
    };
    await openRootLibrary();
    await act(async () => { sentinels().at(-1)!.fire(); });
    await flush();
    expect(calls.browse).toHaveLength(2);
    // The entry was computed while the sentinel sat at the end of the first page; the second page
    // has since pushed it far below the pane.
    const pane = host.querySelector<HTMLElement>(".browse-panel .browse-scroll")!;
    const sentinel = host.querySelector<HTMLElement>(".browse-panel .load-more")!;
    pane.getBoundingClientRect = () => ({ top: 0, bottom: 600, left: 0, right: 800, width: 800, height: 600, x: 0, y: 0, toJSON() {} });
    sentinel.getBoundingClientRect = () => ({ top: 5000, bottom: 5040, left: 0, right: 800, width: 800, height: 40, x: 0, y: 5000, toJSON() {} });
    await act(async () => { sentinels().at(-1)!.fire(); });
    await flush();
    expect(calls.browse).toHaveLength(2);
  });

  it("holds a repeated nudge to one in-flight page and appends it when it lands", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    const held = deferred<Response>();
    browse = (url) => url.searchParams.get("cursor") === "c1"
      ? held.promise
      : json(page([movie("m1", "One")], { total: 2, cursor: "c1" }));
    await openRootLibrary();
    await act(async () => { sentinels().at(-1)!.fire(); sentinels().at(-1)!.fire(); });
    expect(calls.browse).toHaveLength(2);
    await act(async () => { held.resolve(json(page([movie("m2", "Two")], { total: 2 }))); });
    await flush();
    expect(calls.browse).toHaveLength(2);
    expect([...host.querySelectorAll(".browse-panel .library-copy strong")].map((node) => node.textContent)).toEqual(["One", "Two"]);
  });

  it("stops once the provider has no further page", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    browse = (url) => url.searchParams.get("cursor") === "c1"
      ? json(page([movie("m2", "Two")], { total: 2 }))
      : json(page([movie("m1", "One")], { total: 2, cursor: "c1" }));
    await openRootLibrary();
    await act(async () => { sentinels().at(-1)!.fire(); });
    await flush();
    expect(calls.browse).toHaveLength(2);
    expect(host.querySelector(".browse-panel .load-more")).toBeNull();
    expect(sentinels()).toHaveLength(0);
  });

  it("stops automatically after a failed page and leaves the manual retry", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    browse = (url) => url.searchParams.get("cursor") === "c1"
      ? json({ error: "boom" }, 500)
      : json(page([movie("m1", "One")], { total: 2, cursor: "c1" }));
    await openRootLibrary();
    await act(async () => { sentinels().at(-1)!.fire(); });
    await flush();
    expect(calls.browse).toHaveLength(2);
    expect(host.querySelector(".remote-error")).not.toBeNull();
    // A second nudge must not retry the failed cursor on its own.
    await act(async () => { sentinels().at(-1)?.fire(); });
    await flush();
    expect(calls.browse).toHaveLength(2);
    await click(host.querySelector(".load-more button")!);
    expect(calls.browse).toHaveLength(3);
  });

  it("drops a page that lands after the reader left the listing", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    const held = deferred<Response>();
    browse = (url) => {
      if (url.searchParams.get("cursor") === "c1") return held.promise;
      if (url.searchParams.get("parentId") === "f1") return json(page([]));
      return json(page([folder("f1", "Concerts")], { total: 2, cursor: "c1" }));
    };
    await openRootLibrary();
    await act(async () => { sentinels().at(-1)!.fire(); });
    await click(tileButtons()[0]!);
    await act(async () => { held.resolve(json(page([movie("m9", "Stale")], { total: 2 }))); });
    await flush();
    expect(host.textContent).not.toContain("Stale");
    expect(calls.browse.at(-1)!.searchParams.get("parentId")).toBe("f1");
  });

  it("retries a canceled listing page after returning from detail", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    const held = deferred<Response>();
    let nextRequests = 0;
    let canceledSignal: AbortSignal | null | undefined;
    browse = (url, init) => {
      if (url.searchParams.get("cursor") === "c1") {
        nextRequests += 1;
        if (nextRequests === 1) { canceledSignal = init?.signal; return held.promise; }
        return json(page([movie("m2", "Two")], { total: 2 }));
      }
      return json(page([movie("m1", "One")], { total: 2, cursor: "c1" }));
    };
    await openRootLibrary();
    await act(async () => { sentinels().at(-1)!.fire(); });
    expect(nextRequests).toBe(1);
    await click(tileButtons()[0]!);
    expect(canceledSignal?.aborted).toBe(true);
    await click(byText(".crumbs button", "Music videos")!);
    expect(host.querySelector<HTMLButtonElement>(".load-more button")!.disabled).toBe(false);
    await act(async () => { sentinels().at(-1)!.fire(); });
    await flush();
    expect(nextRequests).toBe(2);
    expect(host.textContent).toContain("Two");
    await act(async () => { held.resolve(json(page([movie("stale", "Stale")]))); });
    await flush();
    expect(host.textContent).not.toContain("Stale");
  });

  it("asks for the next page from the scroll handler when no observer fires", async () => {
    browse = (url) => url.searchParams.get("cursor") === "c1"
      ? json(page([movie("m2", "Two")], { total: 2 }))
      : json(page([movie("m1", "One")], { total: 2, cursor: "c1" }));
    await openRootLibrary();
    expect(calls.browse).toHaveLength(1);
    await act(async () => { host.querySelector(".browse-scroll")!.dispatchEvent(new Event("scroll")); });
    await flush();
    expect(calls.browse).toHaveLength(2);
    expect(calls.browse[1]!.searchParams.get("cursor")).toBe("c1");
  });

  it("shows the item and its series in the crumbs and keeps the series crumb on the chosen episode", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const episode: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "ser1", providerIds: {} };
    browse = (url) => url.searchParams.get("type") === "episode"
      ? json(page([episode]))
      : json(page([show]));
    await openRootLibrary();
    await click(tileButtons()[0]!);
    expect([...host.querySelectorAll(".crumbs button")].map((node) => node.textContent?.trim())).toEqual(["", "Library", "Music videos", "Show"]);
    const current = host.querySelector<HTMLButtonElement>('.crumbs button[aria-current="page"]')!;
    expect(current.disabled).toBe(true);
    await click(byText(".crumbs button", "Show")!);
    expect([...host.querySelectorAll(".crumbs button")].map((node) => node.textContent?.trim())).toEqual(["", "Library", "Music videos", "Show"]);
    expect(host.querySelector(".library-title-detail .hero h2")!.textContent).toBe("Show");
  });

  it("hides the root block and reports no roots while a local folder owns the page", async () => {
    const onRootPresenceChange = vi.fn();
    await render({ hideRoots: true, onRootPresenceChange });
    expect(host.querySelector(".remote-libraries")).toBeNull();
    expect(onRootPresenceChange).toHaveBeenLastCalledWith(false);
  });

  it("still opens a targeted library while the roots are hidden", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    item = () => json({ item: show, capabilities });
    browse = (url) => url.searchParams.get("type") === "episode" ? json(page([])) : json(page([]));
    sources = () => json({ streams: [] });
    await render({ hideRoots: true, initialTarget: { libraryId: "rlib_a", itemId: "ser1", nonce: 1 } });
    expect(host.querySelector(".remote-libraries")).toBeNull();
    expect(host.querySelector(".remote-browse-panel")).not.toBeNull();
    expect(host.querySelector(".remote-detail .hero h2")!.textContent).toBe("Show");
  });
});

describe("RemoteLibraryBrowser preferences and detail", () => {
  it("starts from the library's stored sort, order and layout and stores a change", async () => {
    const views = emptyViews();
    views.libraries["rlib_a"] = { sort: "size", order: "desc", favoritesOnly: false, groupSeries: false, view: "list" };
    browse = () => json(page([movie("m1", "One")]));
    const { onPersistPrefs } = await render({ views });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    expect(calls.browse[0]!.searchParams.get("sort")).toBe("size");
    expect(calls.browse[0]!.searchParams.get("order")).toBe("desc");
    expect(host.querySelector(".browse-panel .browse-rows")).not.toBeNull();
    await click(host.querySelector('[title="Show as tiles"]')!);
    expect(onPersistPrefs).toHaveBeenCalledWith("rlib_a", { sort: "size", order: "desc", favoritesOnly: false, groupSeries: false, view: "grid" });
  });

  it("replaces a saved size sort for a plex library before the first request", async () => {
    libraries = [library({ provider: "plex" })];
    const views = emptyViews();
    views.libraries["rlib_a"] = { sort: "size", order: "desc", favoritesOnly: false, groupSeries: false, view: "grid" };
    browse = () => json(page([movie("m1", "One")]));
    await render({ views });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    expect(calls.browse[0]!.searchParams.get("sort")).toBe("name");
    const sorting = host.querySelector<HTMLSelectElement>('select[aria-label="Sorting"]')!;
    expect([...sorting.options].map((option) => option.value)).toEqual(["name", "added"]);
    expect(sorting.textContent).not.toContain("By size");
  });

  it("opens a film's detail with its versions and toggles its favourite", async () => {
    browse = () => json(page([movie("m1", "One")]));
    sources = () => json({ streams: [
      { sourceId: "s1", kind: "remote", playable: true, name: "1080p", provider: "jellyfin", behaviorHints: { videoSize: 2_000_000_000 } },
      { sourceId: "s2", kind: "remote", playable: true, name: "720p", provider: "jellyfin", behaviorHints: { videoSize: 800_000_000 } },
    ] });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    expect(calls.sources).toHaveLength(1);
    await flush();
    // Two versions open a picker behind the arrow, not an always-visible list.
    expect(host.querySelector(".library-title-detail .remote-streams")).toBeNull();
    const favorite = host.querySelector<HTMLButtonElement>('.detail-secondary button[aria-label="Add to favorites"]')!;
    expect(favorite.disabled).toBe(false);
    await click(favorite);
    expect(calls.state.at(-1)).toEqual({ method: "PATCH", body: { favorite: true } });
    await click(host.querySelector(".split-button-toggle")!);
    const rows = document.querySelectorAll(".library-source-card .remote-streams button");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(rows[0]!.textContent).toContain("1080p");
  });

  it("reads a film's own state once as its detail opens and not again once the reader leaves", async () => {
    const unnamed: RemoteItem = { ...movie("m1", "One"), providerIds: {} };
    browse = () => json(page([unnamed]));
    item = () => json({ item: unnamed, capabilities });
    sources = () => json({ streams: [
      { sourceId: "s1", kind: "remote", playable: true, name: "1080p", provider: "jellyfin", remoteItem: { libraryId: "rlib_a", itemId: "m1", mediaSourceId: "v1" } },
    ] });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    expect(calls.stateUrls).toEqual(["/api/remote-libraries/rlib_a/items/m1/state"]);
    await click(host.querySelector(".library-back")!);
    await flush();
    expect(calls.stateUrls).toHaveLength(1);
  });

  it("shares the detail's state read with the selected version's own fallback", async () => {
    const named: RemoteItem = { ...movie("m1", "One"), providerIds: { imdb: "tt5000" } };
    browse = () => json(page([named]));
    item = () => json({ item: named, capabilities });
    sources = () => json({ streams: [
      { sourceId: "s1", kind: "remote", playable: true, name: "1080p", provider: "jellyfin", remoteItem: { libraryId: "rlib_a", itemId: "m1", mediaSourceId: "v1" } },
    ] });
    state = () => json({ key: "k", position: 120, duration: 3600, favorite: false, watched: false, mediaSourceId: "v1" });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    await flush();
    expect(addonCalls.progress.filter((call) => call.path === "/api/progress/movie%3Att5000").length).toBeGreaterThan(0);
    expect(calls.stateUrls).toEqual(["/api/remote-libraries/rlib_a/items/m1/state"]);
  });

  it("asks the catalogue nothing until a title's own detail is opened", async () => {
    const identified: RemoteItem = { ...movie("m1", "One"), providerIds: { imdb: "tt5000" } };
    browse = () => json(page([identified]));
    await openRootLibrary();
    expect(calls.title).toEqual([]);
    await click(tileButtons()[0]!);
    expect(calls.title).toContain("/api/meta/movie/tt5000");
    expect(calls.title).toContain("/api/links/movie/tt5000");
    expect(calls.title).toContain("/api/trailer/movie/tt5000");
  });

  it("uses a matched catalogue identity from a detail when its listing row had none", async () => {
    const unnamed: RemoteItem = { ...movie("m1", "One"), providerIds: {} };
    browse = () => json(page([unnamed]));
    item = () => json({ item: { ...unnamed, providerIds: { imdb: "tt5000" }, providerIdsMatched: true }, capabilities });
    sources = () => json({ streams: [] });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    expect(calls.title).toContain("/api/meta/movie/tt5000");
    expect(calls.title).toContain("/api/links/movie/tt5000");
  });

  it("keeps a listing row's own catalogue identity when the detail answers with another", async () => {
    const listed: RemoteItem = { ...movie("m1", "One"), providerIds: { imdb: "tt4000" } };
    browse = () => json(page([listed]));
    item = () => json({ item: { ...listed, providerIds: { imdb: "tt5000" }, providerIdsMatched: true }, capabilities });
    sources = () => json({ streams: [] });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    expect(calls.title).toContain("/api/meta/movie/tt4000");
    expect(calls.title.some((path) => path.includes("tt5000"))).toBe(false);
  });

  it("asks an episode's links through its series, never the episode's own ids", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: { imdb: "tt7000" } };
    const episode: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, providerIds: { imdb: "tt9999" } };
    browse = (url) => url.searchParams.get("type") === "episode" ? json(page([episode])) : json(page([show]));
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    expect(calls.title).toContain("/api/meta/series/tt7000");
    expect(calls.title.some((path) => path.includes("tt9999"))).toBe(false);
  });

  it("drops a library, folder or title and returns to the roots when the sidebar says so", async () => {
    browse = () => json(page([movie("m1", "One")]));
    const { props } = await render();
    await click(host.querySelector(".remote-libraries .library-open")!);
    await click(host.querySelector(".browse-panel .library-open")!);
    expect(host.querySelector(".library-title-detail")).not.toBeNull();
    await act(async () => { root.render(<RemoteLibraryBrowser {...props} resetSignal={1}/>); });
    await flush();
    expect(host.querySelector(".library-title-detail")).toBeNull();
    expect(host.querySelector(".remote-libraries")).not.toBeNull();
  });

  it("reads a series' episodes as one lazy page and shows wide or primary artwork in the cards", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    browse = (url) => url.searchParams.get("type") === "episode"
      ? json(page([
        { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "ser1", providerIds: {},
          wide: "/episode-frame.jpg", overview: "A first flight." },
        { id: "e2", name: "Second", type: "episode", season: 1, episode: 2, seriesId: "ser1", providerIds: {},
          poster: "/episode-primary.jpg" },
      ]))
      : json(page([show]));
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    const episodes = calls.browse.find((url) => url.searchParams.get("type") === "episode")!;
    expect(episodes.searchParams.get("parentId")).toBe("ser1");
    expect(episodes.searchParams.get("mode")).toBe("titles");
    expect(episodes.searchParams.get("limit")).toBe("60");
    expect(host.querySelector(".episode-card")!.textContent).toContain("Pilot");
    const cards = host.querySelectorAll(".episode-cards .episode-card-row");
    expect(cards).toHaveLength(2);
    expect(cards[0]!.querySelector(".episode-row-still img")!.getAttribute("src")).toBe("/episode-frame.jpg");
    expect(cards[0]!.querySelector(".episode-row-overview")!.textContent).toBe("A first flight.");
    expect(cards[1]!.querySelector(".episode-row-still img")!.getAttribute("src")).toBe("/episode-primary.jpg");
  });

  it("keeps the selected episode's frame and synopsis hidden under spoilers without leaking them into the hero", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const unseen: RemoteItem = {
      id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "ser1", providerIds: {},
      wide: "/unseen-frame.jpg", poster: "/unseen-primary.jpg", overview: "A secret episode synopsis.",
    };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [unseen] : [show]));

    await render({ hideSpoilers: true });
    await click(host.querySelector(".remote-libraries .library-open")!);
    await click(tileButtons()[0]!);
    await untilBrowser(() => host.querySelector(".episode-card-row.selected"));

    const chosen = host.querySelector(".episode-card")!;
    expect(chosen.querySelector("img")).toBeNull();
    expect(chosen.querySelector(".episode-card-overview")!.textContent).toBe("");
    expect(host.querySelector(".library-title-detail .hero")!.textContent).not.toContain("A secret episode synopsis.");
  });

  it("hides remote episode frames and synopses until the stored state is watched or started", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const unseen: RemoteItem = {
      id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "ser1", providerIds: {},
      wide: "/unseen-frame.jpg", overview: "Not seen yet.",
    };
    const started: RemoteItem = {
      id: "e2", name: "Started", type: "episode", season: 1, episode: 2, seriesId: "ser1", providerIds: {},
      wide: "/started-frame.jpg", overview: "Already started.",
    };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [unseen, started] : [show]));
    personal = () => json({ items: [{
      kind: "remote", key: "remote:e2", title: "Started", provider: "jellyfin", libraryId: "rlib_a",
      libraryName: "Music videos", itemId: "e2", itemType: "episode", season: 1, episode: 2,
      progress: { position: 30, duration: 100 }, updatedAt: "2026-01-01T00:00:00.000Z",
    }], total: 1 });
    state = (url) => json({
      key: "k", position: url.pathname.endsWith("/e2/state") ? 30 : 0, duration: 100,
      favorite: false, watched: false,
    });

    await render({ hideSpoilers: true });
    await click(host.querySelector(".remote-libraries .library-open")!);
    await click(tileButtons()[0]!);
    await untilBrowser(() => host.querySelector(".episode-card-row.selected .episode-row-still img") !== null);

    const cards = host.querySelectorAll(".episode-card-row");
    expect(cards[0]!.querySelector(".episode-row-still img")).toBeNull();
    expect(cards[0]!.querySelector(".episode-row-overview")).toBeNull();
    expect(cards[1]!.querySelector(".episode-row-still img")!.getAttribute("src")).toBe("/started-frame.jpg");
    expect(cards[1]!.querySelector(".episode-row-overview")!.textContent).toBe("Already started.");
    expect(host.querySelector(".episode-card-still img")!.getAttribute("src")).toBe("/started-frame.jpg");
    expect(host.querySelector(".episode-card-overview")!.textContent).toBe("Already started.");
  });

  it("draws a series without episodes in the shared detail surface and opens its gallery", async () => {
    const onGallery = vi.fn();
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {}, poster: "/series-poster.jpg", wide: "/series-wide.jpg" };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [] : [show]));
    const { onOpenChange } = await render({ onGallery });
    await click(host.querySelectorAll<HTMLButtonElement>(".remote-libraries button.library-open")[0]!);
    expect(onOpenChange).toHaveBeenCalledWith(true);
    await click(tileButtons()[0]!);
    await flush();
    const surface = host.querySelector<HTMLElement>(".remote-detail .library-title-detail")!;
    expect(surface).not.toBeNull();
    expect(surface.querySelector(".hero.library-detail-hero")).not.toBeNull();
    expect(surface.querySelector<HTMLElement>(".hero.library-detail-hero")!.style.backgroundImage).toBe("");
    expect(surface.textContent).toContain("reported no episodes");
    const corner = surface.querySelector<HTMLButtonElement>(".gallery-open")!;
    await click(corner);
    expect(onGallery).toHaveBeenCalled();
    expect(onGallery.mock.calls[0]![0][0].url).toBe("/series-poster.jpg");
  });

  it("counts the catalogue's stills in the corner before it is clicked", async () => {
    const onGallery = vi.fn();
    const identified: RemoteItem = { ...movie("m1", "One"), providerIds: { imdb: "tt5000" }, poster: "/one-poster.jpg" };
    browse = () => json(page([identified]));
    await render({ onGallery });
    await click(host.querySelectorAll<HTMLButtonElement>(".remote-libraries button.library-open")[0]!);
    await click(tileButtons()[0]!);
    await flush();
    const corner = host.querySelector<HTMLButtonElement>(".remote-detail .gallery-open")!;
    // The item's poster, the catalogue backdrop and the two catalogue stills.
    expect(corner.textContent).toContain("4");
    await click(corner);
    expect(onGallery.mock.calls[0]![0].map((image: { url: string }) => image.url))
      .toEqual(expect.arrayContaining(["/catalogue-still-1.jpg", "/catalogue-still-2.jpg"]));
  });

  it("opens the item a remote card from Home points at", async () => {
    item = () => json({ item: movie("m7", "Target"), capabilities });
    browse = () => json(page([]));
    sources = () => json({ streams: [] });
    await render({ initialTarget: { libraryId: "rlib_a", itemId: "m7", nonce: 1 } });
    expect(calls.sources).toHaveLength(1);
    expect(calls.sources[0]!.pathname).toBe("/api/remote-libraries/rlib_a/items/m7/sources");
    expect(host.querySelector(".remote-detail .hero h2")!.textContent).toBe("Target");
  });

  it("uses the full series overview when the selected episode has none", async () => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: {} };
    const episode: RemoteItem = { id: "episode", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "show", providerIds: {} };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [episode] : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/show") ? { ...show, overview: "A complete series description." } : episode, capabilities });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    expect(host.querySelector(".library-detail-synopsis")!.textContent).toContain("complete series");
    expect(calls.browse.filter(url => url.searchParams.get("type") === "episode")).toHaveLength(1);
  });

  it("keeps the title usable when detail metadata is malformed", async () => {
    browse = () => json(page([movie("m1", "One")]));
    item = () => json({});
    await openRootLibrary();
    await act(async () => { tileButtons()[0]!.click(); });
    await flush();
    expect(host.querySelector(".library-title-detail h2")!.textContent).toBe("One");
    expect(calls.sources).toHaveLength(1);
  });

  it("shows the year, the run time, the kind and the overview it was given", async () => {
    const film: RemoteItem = { ...movie("m1", "One"), year: 2021, durationTicks: 51_000_000_000, overview: "A quiet film.", genres: ["Drama"] };
    browse = () => json(page([film]));
    await openRootLibrary();
    const meta = host.querySelector(".browse-panel .browse-item .library-copy small")!;
    expect(meta.textContent).toBe("2021 · 1 hr 25 mins · Movies");
    expect(host.querySelector(".browse-panel .library-desc")!.textContent).toBe("A quiet film.");
    await click(tileButtons()[0]!);
    expect([...host.querySelectorAll(".remote-detail .meta-line")].map((node) => node.textContent)).toEqual(["2021 · Drama · 1 hr 25 mins"]);
    expect(host.querySelector(".remote-detail .library-detail-synopsis")!.textContent).toBe("A quiet film.");
  });

  it("reads a title's full record once as a grid row opens and keeps it across the merge", async () => {
    browse = () => json(page([movie("m1", "One")]));
    item = () => json({ item: { ...movie("m1", "One"), overview: "A full description.", genres: ["Drama"] }, capabilities });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    // One read, never one per render: folding the facts in must not restart anything.
    expect(calls.item.filter((url) => url.pathname.endsWith("/items/m1"))).toHaveLength(1);
    expect(calls.sources).toHaveLength(1);
    expect(host.querySelector(".remote-detail .library-detail-synopsis")!.textContent).toBe("A full description.");
    expect([...host.querySelectorAll(".remote-detail .meta-line")].map((node) => node.textContent)).toEqual(["Drama"]);
  });

  it("drops a title's late record when the reader has already left it", async () => {
    const held = deferred<Response>();
    browse = () => json(page([movie("m1", "One")]));
    item = () => held.promise;
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await click(host.querySelector(".library-back")!);
    await act(async () => { held.resolve(json({ item: { ...movie("m1", "One"), overview: "Late description." }, capabilities })); });
    await flush();
    expect(host.textContent).not.toContain("Late description.");
  });
});

describe("RemoteLibraryBrowser lazy mosaics", () => {
  const mosaic = (stamp: string) => `/api/remote-libraries/rlib_a/mosaic?v=${stamp}`;

  it("asks for a preview only once a tile is on screen, then draws the fan it named", async () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    preview = () => json({ posters: ["/a.jpg", "/b.jpg"], mosaic: mosaic("one") });
    await render();
    expect(calls.preview).toHaveLength(0);
    await act(async () => { FakeIntersectionObserver.live.at(-1)!.fire(); });
    await flush();
    expect(calls.preview).toHaveLength(1);
    expect(host.querySelector(".remote-libraries .browse-art img")?.getAttribute("src")).toBe(`${mosaic("one")}&shape=poster`);
  });

  it("issues no preview request when the library has mosaics off", async () => {
    libraries = [library({ mosaic: false })];
    await render();
    expect(calls.preview).toHaveLength(0);
    expect(host.querySelector(".remote-libraries .browse-art svg")).not.toBeNull();
  });

  it("keeps the library's own poster in the frame until the fan answers", async () => {
    libraries = [library({ poster: "/own-root.jpg" })];
    const pending = deferred<Response>();
    preview = () => pending.promise;
    await render();
    expect(host.querySelector(".remote-libraries .browse-art img")?.getAttribute("src")).toBe("/own-root.jpg");
    await act(async () => { pending.resolve(json({ posters: ["/a.jpg", "/b.jpg"], mosaic: mosaic("two") })); });
    await flush();
    expect(host.querySelector(".remote-libraries .browse-art img")?.getAttribute("src")).toBe(`${mosaic("two")}&shape=poster`);
  });

  it("paints the remembered fan again while the next answer is still out", async () => {
    preview = () => json({ posters: ["/a.jpg", "/b.jpg"], mosaic: mosaic("three") });
    await render();
    await flush();
    const pending = deferred<Response>();
    preview = () => pending.promise;
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await render();
    expect(host.querySelector(".remote-libraries .browse-art img")?.getAttribute("src")).toBe(`${mosaic("three")}&shape=poster`);
    await act(async () => { pending.resolve(json({ posters: ["/a.jpg", "/b.jpg"], mosaic: mosaic("three") })); });
    await flush();
    expect(host.querySelector(".remote-libraries .browse-art img")?.getAttribute("src")).toBe(`${mosaic("three")}&shape=poster`);
  });

  it("draws the children's fan for a root and leaves the library's own poster aside", async () => {
    libraries = [library({ poster: "/own-root.jpg" })];
    preview = () => json({ posters: ["/a.jpg", "/b.jpg"], mosaic: mosaic("root") });
    await render();
    await flush();
    expect(calls.preview.at(-1)!.searchParams.get("artwork")).toBe("children");
    expect(host.querySelector(".remote-libraries .browse-art img")?.getAttribute("src")).toBe(`${mosaic("root")}&shape=poster`);
  });

  it("keeps a library root's own poster when its mosaic is off and asks for nothing", async () => {
    libraries = [library({ mosaic: false, poster: "/own-root.jpg" })];
    await render();
    expect(calls.preview).toHaveLength(0);
    expect(host.querySelector(".remote-libraries .browse-art img")?.getAttribute("src")).toBe("/own-root.jpg");
  });

  it("draws the single picture a folder carries itself", async () => {
    libraries = [library({ poster: "/own-root.jpg" })];
    preview = () => json({ posters: [] });
    await render();
    await flush();
    expect(host.querySelector(".remote-libraries .browse-art img")?.getAttribute("src")).toBe("/own-root.jpg");
  });

  it("draws a folder's own poster in its own shape and asks for no fan", async () => {
    browse = () => json(page([{ ...folder("f1", "Show"), poster: "/folder.jpg" }]));
    await openRootLibrary();
    expect(calls.preview.filter((url) => url.searchParams.get("parentId") === "f1")).toHaveLength(0);
    expect([...host.querySelectorAll(".browse-panel .browse-art img")].some((img) => img.getAttribute("src") === "/folder.jpg")).toBe(true);
  });

  it("draws one fan address for a folder the server composed one for", async () => {
    browse = () => json(page([folder("f1", "Show")]));
    preview = (url) => url.searchParams.get("parentId") === "f1"
      ? json({ posters: ["/a.jpg", "/b.jpg", "/c.jpg"], mosaic: "/api/remote-libraries/rlib_a/mosaic?v=folder&parent=f1" })
      : json({ posters: [] });
    await openRootLibrary();
    const drawn = [...host.querySelectorAll(".browse-panel .browse-art img")].map((img) => img.getAttribute("src"));
    expect(drawn).toContain("/api/remote-libraries/rlib_a/mosaic?v=folder&parent=f1&shape=poster");
    expect(drawn.some((src) => src === "/a.jpg"), "no picture of the fan is fetched on its own").toBe(false);
  });

  it("asks a folder for its own poster-first preview, never the children mode", async () => {
    browse = () => json(page([folder("f1", "Show")]));
    await openRootLibrary();
    const asked = calls.preview.filter((url) => url.searchParams.get("parentId") === "f1");
    expect(asked.length).toBeGreaterThan(0);
    expect(asked[0]!.searchParams.get("artwork")).toBeNull();
  });

  it("never asks for a preview of a season tile", async () => {
    browse = (url) => url.searchParams.get("parentId") === "f1"
      ? json(page([{ id: "sea1", name: "Season 1", type: "season", providerIds: {} }]))
      : json(page([folder("f1", "Show")]));
    await openRootLibrary();
    await click(tileButtons()[0]!);
    expect(calls.preview.filter((url) => url.searchParams.get("parentId") === "sea1")).toHaveLength(0);
    expect(host.querySelector(".browse-panel .browse-item.folder")?.textContent).toContain("Season 1");
  });

  it("falls back to the ordinary icon when the preview fails and still opens the library", async () => {
    preview = () => json({ error: "no" }, 500);
    await render();
    expect(calls.preview.length).toBeGreaterThan(0);
    expect(host.querySelector(".remote-libraries .browse-art svg")).not.toBeNull();
    await click(host.querySelector(".remote-libraries button.library-open")!);
    expect(calls.browse).toHaveLength(1);
  });

  it("never reads more than two previews at once", async () => {
    libraries = [library({ id: "rlib_1" }), library({ id: "rlib_2" }), library({ id: "rlib_3" }), library({ id: "rlib_4" })];
    const pending = deferred<Response>();
    preview = () => pending.promise.then(() => json({ posters: [] }));
    await render();
    expect(calls.preview).toHaveLength(2);
    await act(async () => { pending.resolve(json({ posters: [] })); });
    await flush();
    expect(calls.preview).toHaveLength(4);
  });

  it("drops queued previews when their tiles are removed", async () => {
    libraries = [library({ id: "rlib_1" }), library({ id: "rlib_2" }), library({ id: "rlib_3" }), library({ id: "rlib_4" })];
    const pending = deferred<Response>();
    preview = () => pending.promise.then(() => json({ posters: [] }));
    await render();
    expect(calls.preview).toHaveLength(2);
    await click(host.querySelector("button.library-open")!);
    await act(async () => { pending.resolve(json({ posters: [] })); });
    await flush();
    expect(calls.preview).toHaveLength(2);
  });
});

describe("RemoteLibraryBrowser item menu", () => {
  const itemMenu = (index = 0) =>
    host.querySelectorAll<HTMLButtonElement>(".browse-panel .browse-item .browse-menu")[index]!;
  const actionLabels = () =>
    [...host.querySelectorAll<HTMLButtonElement>(".browse-actions button")].map((node) => node.textContent ?? "");

  it("opens an item's overflow without touching its sources and reads its state once", async () => {
    browse = () => json(page([movie("m1", "One")]));
    await openRootLibrary();
    expect(calls.state).toHaveLength(0);
    await click(itemMenu());
    expect(calls.sources).toHaveLength(0);
    expect(host.querySelector(".browse-actions")).not.toBeNull();
    expect(calls.state).toEqual([{ method: "GET", body: undefined }]);
    expect(calls.stateUrls).toEqual(["/api/remote-libraries/rlib_a/items/m1/state"]);
  });

  it("favorites the item it was opened on and badges the tile", async () => {
    browse = () => json(page([movie("m1", "One")]));
    const { props } = await render();
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(itemMenu());
    await click(byText(".browse-actions button", "Add to favorites")!);
    expect(calls.state.at(-1)).toEqual({ method: "PATCH", body: { favorite: true } });
    expect(calls.stateUrls.at(-1)).toBe("/api/remote-libraries/rlib_a/items/m1/state");
    expect(props.onPersonalChange).toHaveBeenCalled();
    const tile = host.querySelector(".browse-panel .browse-item")!;
    expect(tile.querySelector(".fav-mark")).not.toBeNull();
  });

  it("updates every held favourite of a show after one of its episodes is starred", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const first: RemoteItem = { id: "e1", name: "First", type: "episode", season: 1, episode: 1, seriesId: "ser1", providerIds: {} };
    const second: RemoteItem = { id: "e2", name: "Second", type: "episode", season: 1, episode: 2, seriesId: "ser1", providerIds: {} };
    browse = () => json(page([show, first, second]));
    state = (_url, init) => json({
      key: "k", position: 0, duration: 0,
      favorite: init?.method === "PATCH" ? true : false,
      watched: false,
    });
    await openRootLibrary();

    for (const index of [0, 1, 2]) {
      await click(itemMenu(index));
      await click(itemMenu(index));
    }
    await click(itemMenu(1));
    await click(byText(".browse-actions button", "Add to favorites")!);

    expect([...host.querySelectorAll(".browse-panel .browse-item")].map((tile) => tile.querySelector(".fav-mark") !== null))
      .toEqual([true, true, true]);
  });

  it("offers favorite and open for a series but no watched toggle", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    browse = (url) => url.searchParams.get("type") === "episode" ? json(page([])) : json(page([show]));
    await openRootLibrary();
    await click(itemMenu());
    const labels = actionLabels();
    expect(labels.some((text) => text.includes("Add to favorites"))).toBe(true);
    expect(labels.some((text) => text.includes("Open folder"))).toBe(true);
    expect(labels.some((text) => /watched/i.test(text))).toBe(false);
    expect(calls.sources).toHaveLength(0);
  });

  it("ignores a state read that lands after the reader moved to another item", async () => {
    const pending = deferred<Response>();
    browse = () => json(page([movie("m1", "One"), movie("m2", "Two")]));
    state = (url) => url.pathname.endsWith("/m1/state")
      ? pending.promise
      : json({ key: "k", position: 0, duration: 0, favorite: false, watched: false });
    await openRootLibrary();
    const tiles = () => [...host.querySelectorAll(".browse-panel .browse-item")];
    await click(itemMenu(0));
    await click(itemMenu(1));
    await act(async () => { pending.resolve(json({ key: "k", position: 0, duration: 0, favorite: true, watched: false })); });
    await flush();
    expect(tiles()[0]!.querySelector(".fav-mark")).toBeNull();
    expect(tiles()[1]!.querySelector(".fav-mark")).toBeNull();
  });

  it("dismisses the menu on Escape and puts focus back on its trigger", async () => {
    browse = () => json(page([movie("m1", "One")]));
    await openRootLibrary();
    const trigger = itemMenu();
    await click(trigger);
    expect(host.querySelector(".browse-actions")).not.toBeNull();
    await act(async () => { trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(host.querySelector(".browse-actions")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("dismisses the menu when something outside it is clicked", async () => {
    browse = () => json(page([movie("m1", "One")]));
    await openRootLibrary();
    await click(itemMenu());
    expect(host.querySelector(".browse-actions")).not.toBeNull();
    await click(host.querySelector(".browse-panel .browse-head")!);
    expect(host.querySelector(".browse-actions")).toBeNull();
  });
});

it("keeps a successful favorite badge when its menu closes while saving", async () => {
  browse = () => json(page([movie("m1", "One")]));
  const pending = deferred<Response>();
  state = (_url, init) => init?.method === "PATCH" ? pending.promise
    : json({ key: "k", position: 0, duration: 0, favorite: false, watched: false });
  const onPersonalChange = vi.fn();
  await render({ onPersonalChange });
  await click(host.querySelector(".remote-libraries .library-open")!);
  await click(host.querySelector(".browse-menu")!);
  await click(byText(".browse-actions button", "Add to favorites")!);
  await click(host.querySelector(".browse-head")!);
  expect(host.querySelector(".browse-actions")).toBeNull();
  await act(async () => { pending.resolve(json({ key: "k", position: 0, duration: 0, favorite: true, watched: false })); });
  await flush();
  expect(host.querySelector(".fav-mark")).not.toBeNull();
  expect(onPersonalChange).toHaveBeenCalledOnce();
});

it("keeps the favorite learned in detail on its tile after Back", async () => {
  browse = () => json(page([movie("m1", "One")]));
  state = () => json({ key: "k", position: 0, duration: 0, favorite: true, watched: false });
  await render();
  await click(host.querySelector(".remote-libraries .library-open")!);
  await click(host.querySelector(".browse-panel .library-open")!);
  expect(host.querySelector('.detail-secondary button[aria-label="Remove from favorites"]')?.getAttribute("aria-pressed")).toBe("true");
  await click(host.querySelector(".library-back")!);
  expect(host.querySelector(".fav-mark")).not.toBeNull();
});

it("uses the high-resolution native preview when a remote item has no backdrop or catalogue identity", async () => {
  const preview = "/api/remote-libraries/rlib_a/items/clip/artwork/Primary?tag=preview-1";
  const clip: RemoteItem = { id: "clip", name: "Preview only", type: "movie", providerIds: {}, poster: preview };
  browse = () => json(page([clip]));
  item = () => json({ item: clip, capabilities });
  const onGallery = vi.fn();
  await render({ onGallery });
  await click(host.querySelector('.remote-libraries button.library-open')!);
  expect(host.querySelector('.browse-item img')?.getAttribute('src')).toBe(preview);
  await click(tileButtons()[0]!);
  await flush();
  const surface = host.querySelector<HTMLElement>('.library-title-detail')!;
  expect(host.querySelector<HTMLElement>('.library-title-detail>.detail-backdrop>i:last-child')!.style.backgroundImage).toContain('size=detail');
  expect(surface.querySelector('.gallery-open img')?.getAttribute('src')).toBe(`${preview}&size=detail`);
  expect(calls.title).toHaveLength(0);
  await click(surface.querySelector('.gallery-open')!);
  expect(onGallery.mock.calls[0]?.[0]?.[0]?.url).toBe(`${preview}&size=detail`);
});

it("draws a remote backdrop at the listing width while the gallery keeps the wide address", async () => {
  const wide = "/api/remote-libraries/rlib_a/items/clip/artwork/Backdrop?tag=b1";
  const clip: RemoteItem = { id: "clip", name: "Wide and tall", type: "movie", providerIds: {}, poster: "/api/remote-libraries/rlib_a/items/clip/artwork/Primary?tag=p1", wide };
  browse = () => json(page([clip]));
  item = () => json({ item: clip, capabilities });
  const onGallery = vi.fn();
  await render({ onGallery, libraryTileShape: "wide" });
  await click(host.querySelector('.remote-libraries button.library-open')!);
  expect(host.querySelector('.browse-item img')?.getAttribute('src')).toBe(`${wide}&size=tile`);
  await click(tileButtons()[0]!);
  await flush();
  const surface = host.querySelector<HTMLElement>('.library-title-detail')!;
  await click(surface.querySelector('.gallery-open')!);
  const gallery = onGallery.mock.calls[0]?.[0] as Array<{ url: string }>;
  expect(gallery.map((image) => image.url)).toContain(wide);
  expect(gallery.some((image) => image.url.includes("size=tile"))).toBe(false);
});

describe("RemoteLibraryBrowser saved position", () => {
  const version = (name: string, mediaSourceId: string, bytes: number, itemId = "m1"): Stream => ({
    sourceId: mediaSourceId, kind: "remote", playable: true, name, provider: "jellyfin",
    remoteItem: { libraryId: "rlib_a", itemId, mediaSourceId, progressKey: "k" },
    behaviorHints: { videoSize: bytes },
  });
  const savedText = () => host.querySelector(".library-detail-progress span")!.textContent;
  const clearButton = () => host.querySelector<HTMLButtonElement>('.library-detail-progress button[aria-label="Forget progress"]');
  const stateGet = () => calls.state.filter((call) => call.method === "GET");

  it("shows the selected version's saved position and clears only it, keeping favorite and watched", async () => {
    browse = () => json(page([movie("m1", "One")]));
    sources = () => json({ streams: [version("1080p", "ms1", 2_000_000_000)] });
    state = (url, init) => init?.method === "PATCH"
      ? json({ key: "k", position: 0, duration: 0, favorite: true, watched: true, mediaSourceId: "ms1" })
      : json({ key: "k", position: 600, duration: 3600, favorite: true, watched: true, mediaSourceId: "ms1" });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    expect(savedText()).toBe("10:00 of 1:00:00");
    // The position comes from the item's one state read; no version asks for a listing or a read of its own.
    expect(calls.sources).toHaveLength(1);
    expect(stateGet()).toHaveLength(1);
    await click(clearButton()!);
    expect(calls.state.at(-1)).toEqual({ method: "PATCH", body: { position: 0, duration: 0, final: true } });
    expect(host.querySelector(".library-detail-progress")).toBeNull();
    expect(host.querySelector('.detail-secondary button[aria-label="Remove from favorites"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector('.library-detail-actions button[aria-label="Mark unwatched"]')?.getAttribute("aria-pressed")).toBe("true");
  });

  it("does not show or clear another version's saved position", async () => {
    browse = () => json(page([movie("m1", "One")]));
    sources = () => json({ streams: [version("1080p", "ms1", 2_000_000_000)] });
    state = () => json({ key: "k", position: 600, duration: 3600, favorite: false, watched: false, mediaSourceId: "ms2" });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    expect(host.querySelector(".library-detail-progress")).toBeNull();
    expect(clearButton()).toBeNull();
    expect(calls.sources).toHaveLength(1);
    expect(stateGet()).toHaveLength(1);
  });

  it("drops a clear that lands after the reader moved to another title", async () => {
    const held = deferred<Response>();
    browse = () => json(page([movie("m1", "One"), movie("m2", "Two")]));
    // Each title's version names the item it belongs to, the way the server hands it over.
    sources = (url) => json({ streams: [version("1080p", "ms1", 2_000_000_000, url.pathname.includes("/items/m2/") ? "m2" : "m1")] });
    state = (url, init) => {
      if (init?.method === "PATCH") return held.promise;
      return url.pathname.includes("/m1/")
        ? json({ key: "k1", position: 600, duration: 3600, favorite: true, watched: false, mediaSourceId: "ms1" })
        : json({ key: "k2", position: 0, duration: 0, favorite: false, watched: false, mediaSourceId: "ms1" });
    };
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    await click(clearButton()!);
    await click(host.querySelector<HTMLButtonElement>(".library-back")!);
    await click(tileButtons()[1]!);
    await flush();
    expect(host.querySelector(".library-title-detail h2")!.textContent).toBe("Two");
    await act(async () => { held.resolve(json({ key: "k1", position: 0, duration: 0, favorite: true, watched: false, mediaSourceId: "ms1" })); });
    await flush();
    expect(host.querySelector(".library-title-detail h2")!.textContent).toBe("Two");
    expect(host.querySelector(".library-detail-progress")).toBeNull();
    expect(host.querySelector('.detail-secondary button[aria-label="Add to favorites"]')?.getAttribute("aria-pressed")).toBe("false");
  });
});

describe("RemoteLibraryBrowser native copy", () => {
  const saveView = (over: Partial<LibraryView> = {}): LibraryView => ({
    id: "lib_1", name: "Films", type: "mixed", enabled: true, order: 0, addedAt: "2026-01-01T00:00:00.000Z",
    writeArtwork: false, autoScanMetadata: false, unreachable: false, readOnly: false, writable: true,
    defaultMovie: true, defaultSeries: true, titles: 0, files: 0, bytes: 0, ...over,
  });
  const copyable = (mediaSourceId: string, name: string, size: number): Stream => ({
    sourceId: `src-${mediaSourceId}`, kind: "remote", playable: true, name, provider: "jellyfin",
    remoteItem: { libraryId: "rlib_a", itemId: "m1", mediaSourceId, progressKey: "k" },
    capabilities: { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: true, downloadToDevice: false },
    downloadTarget: { subfolder: "", layout: "structured", libraryId: "lib_1" },
    behaviorHints: { videoSize: size },
  });
  const actionLabels = () => [...host.querySelectorAll<HTMLButtonElement>(".browse-actions button")].map((node) => node.textContent ?? "");
  const card = () => document.querySelector<HTMLElement>(".save-target-card");
  const primary = () => document.querySelector<HTMLButtonElement>(".save-target-card footer button.primary")!;

  it("offers the copy on a movie's menu and reads the versions only when it is pressed", async () => {
    browse = () => json(page([movie("m1", "One")]));
    sources = () => json({ streams: [copyable("v1", "1080p", 1)] });
    await render({ downloadLibraries: [saveView()], onDownloadQueued: vi.fn() });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(host.querySelector(".browse-menu")!);
    expect(actionLabels().some((text) => text.includes("To library"))).toBe(true);
    expect(calls.sources).toHaveLength(0);
    await click(byText(".browse-actions button", "To library")!);
    expect(calls.sources).toHaveLength(1);
    expect(card()).not.toBeNull();
  });

  it("offers To list on an identified title's menu and opens the list dialog for it", async () => {
    const unknown: RemoteItem = { id: "m2", name: "Home video", type: "movie", providerIds: {} };
    const known: RemoteItem = { ...movie("m1", "One"), providerIds: { imdb: "tt0000001" } };
    browse = () => json(page([known, unknown]));
    await render();
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(host.querySelectorAll<HTMLButtonElement>(".browse-menu")[1]!);
    // A title the catalogue cannot name has nothing a list could hold.
    expect(actionLabels().some((text) => text.includes("To list"))).toBe(false);
    await click(host.querySelectorAll<HTMLButtonElement>(".browse-menu")[1]!);
    await click(host.querySelectorAll<HTMLButtonElement>(".browse-menu")[0]!);
    await click(byText(".browse-actions button", "To list")!);
    expect(document.querySelector('[role="dialog"][aria-label="Add “One” to a list"]')).not.toBeNull();
  });

  it("offers no To list to a child", async () => {
    browse = () => json(page([{ ...movie("m1", "One"), providerIds: { imdb: "tt0000001" } }]));
    await render({}, true);
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(host.querySelector(".browse-menu")!);
    expect(actionLabels().some((text) => text.includes("To list"))).toBe(false);
  });

  it("offers no copy for a series, a season or a folder", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    browse = () => json(page([show]));
    await render({ downloadLibraries: [saveView()] });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(host.querySelector(".browse-menu")!);
    expect(actionLabels().some((text) => text.includes("To library"))).toBe(false);
  });

  it("uses the detail's own versions without another read and queues the exact source", async () => {
    browse = () => json(page([movie("m1", "One")]));
    sources = () => json({ streams: [copyable("v1", "720p", 1), copyable("v2", "1080p", 3_000_000_000)] });
    const onDownloadQueued = vi.fn();
    await render({ downloadLibraries: [saveView()], onDownloadQueued });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    expect(calls.sources).toHaveLength(1);
    // The arrow asks for the native dialog, which is the one that lists the versions to copy.
    await click(saveElsewhere());
    expect(calls.sources).toHaveLength(1);
    await click(primary());
    expect(downloadCalls[0]!.sourceId).toBe("src-v2");
    expect(onDownloadQueued).toHaveBeenCalledTimes(1);
    expect(card()).toBeNull();
  });

  it("keeps the dialog open with the failure when the queue call is refused", async () => {
    browse = () => json(page([movie("m1", "One")]));
    sources = () => json({ streams: [copyable("v2", "1080p", 1)] });
    downloadReply = () => json({ error: "This source is already in the library." }, 409);
    await render({ downloadLibraries: [saveView()] });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(host.querySelector(".browse-menu")!);
    await click(byText(".browse-actions button", "To library")!);
    await click(primary());
    expect(card()).not.toBeNull();
    expect(card()!.textContent).toContain("This source is already in the library.");
  });
});

describe("RemoteLibraryBrowser addon sources", () => {
  /** The player measures its control bar; jsdom does not ship the observer. */
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: false, media: query, onchange: null,
      addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
    }));
    Object.defineProperty(HTMLMediaElement.prototype, "textTracks", {
      configurable: true,
      get: () => ({ length: 0, addEventListener() {}, removeEventListener() {}, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }),
    });
    HTMLMediaElement.prototype.play = () => Promise.resolve();
    HTMLMediaElement.prototype.pause = () => undefined;
    HTMLMediaElement.prototype.load = () => undefined;
  });

  it("plays the version at once when Continue watching asks, and only opens it otherwise", async () => {
    item = () => json({ item: movie("m1", "One"), capabilities });
    browse = () => json(page([]));
    sources = () => json({ streams: [{ sourceId: "ms1", kind: "remote", playable: true, name: "1080p", provider: "jellyfin",
      remoteItem: { libraryId: "rlib_a", itemId: "m1", mediaSourceId: "ms1", progressKey: "k" } }] });
    await render({ initialTarget: { libraryId: "rlib_a", itemId: "m1", nonce: 1 } });
    expect(host.querySelector(".player-overlay")).toBeNull();
    await render({ initialTarget: { libraryId: "rlib_a", itemId: "m1", nonce: 2, play: true } });
    await flush();
    expect(host.querySelector(".player-overlay")).not.toBeNull();
  });

  it("waits for an episode's series before a Continue watching card plays it", async () => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7000" } };
    const pilot: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "show", providerIds: {} };
    let releaseShow: () => void = () => undefined;
    const showAnswer = new Promise<Response>((resolve) => { releaseShow = () => resolve(json({ item: show, capabilities })); });
    item = (url) => url.pathname.endsWith("/show") ? showAnswer : json({ item: pilot, capabilities });
    browse = () => json(page([]));
    sources = () => json({ streams: [{ sourceId: "src-ms1", kind: "remote", playable: true, name: "1080p", provider: "jellyfin",
      remoteItem: { libraryId: "rlib_a", itemId: "e1", mediaSourceId: "ms1", progressKey: "k" } }] });
    await render({ initialTarget: { libraryId: "rlib_a", itemId: "e1", nonce: 1, play: true, mediaSourceId: "ms1" } });
    await flush();
    // The series names the catalogue episode whose position the player reads and writes.
    expect(playbackCalls).toHaveLength(0);

    releaseShow();
    await flush();
    expect(playbackCalls.at(-1)?.sourceId).toBe("src-ms1");
  });

  it("plays the version a Continue watching card names, not the default one", async () => {
    item = () => json({ item: movie("m1", "One"), capabilities });
    browse = () => json(page([]));
    const version = (id: string, name: string) => ({ sourceId: `src-${id}`, kind: "remote", playable: true, name, provider: "jellyfin",
      remoteItem: { libraryId: "rlib_a", itemId: "m1", mediaSourceId: id, progressKey: "k" } });
    sources = () => json({ streams: [version("ms1", "Theatrical"), version("ms2", "Director's cut")] });
    await render({ initialTarget: { libraryId: "rlib_a", itemId: "m1", nonce: 1, play: true, mediaSourceId: "ms2" } });
    await flush();
    expect(host.querySelector(".player-overlay")).not.toBeNull();
    expect(playbackCalls.at(-1)?.sourceId).toBe("src-ms2");
  });


  const saveView = (over: Partial<LibraryView> = {}): LibraryView => ({
    id: "lib_1", name: "Films", type: "mixed", enabled: true, order: 0, addedAt: "2026-01-01T00:00:00.000Z",
    writeArtwork: false, autoScanMetadata: false, unreachable: false, readOnly: false, writable: true,
    defaultMovie: true, defaultSeries: true, titles: 0, files: 0, bytes: 0, ...over,
  });
  /** A supplementary row: a generic addon source with no native identity of any kind. */
  const addonRow = (sourceId: string, name: string): Stream => ({
    sourceId, kind: "remote", playable: true, name, title: "💾 4 GB", addonKey: "torrentio", addonName: "Torrentio",
  });
  const nativeVersion = (mediaSourceId: string, name: string, size: number): Stream => ({
    sourceId: `src-${mediaSourceId}`, kind: "remote", playable: true, name, provider: "jellyfin",
    remoteItem: { libraryId: "rlib_a", itemId: "1", mediaSourceId, progressKey: "k" },
    behaviorHints: { videoSize: size },
  });
  /** A copy the detail did not come from: another library's own item and version. */
  const foreignVersion = (libraryId: string, itemId: string, mediaSourceId: string, name: string, size: number): Stream => ({
    sourceId: `src-${libraryId}-${mediaSourceId}`, kind: "remote", playable: true, name, provider: "jellyfin",
    remoteItem: { libraryId, itemId, mediaSourceId, progressKey: "k" },
    behaviorHints: { videoSize: size },
  });
  const addonWithRule = (): Addon => ({
    key: "torrentio", role: "source", enabled: true, globalSearch: false, manifest: { id: "org.torrentio", name: "Torrentio", version: "1.0.0" },
    downloadSettings: {
      movie: { subfolder: "Films", layout: "structured", libraryId: "lib_1" },
      series: { subfolder: "Shows", layout: "structured", libraryId: "lib_1" },
    },
  });
  const identified = (id: string, name: string): RemoteItem => ({ ...movie(id, name), providerIds: { imdb: "tt5000" } });
  const playButton = () => host.querySelector<HTMLButtonElement>(".library-detail-play button.primary")!;
  const byTextIn = (root: ParentNode, selector: string, text: string) =>
    [...root.querySelectorAll<HTMLElement>(selector)].find((node) => node.textContent?.includes(text)) ?? null;
  const inDialog = (selector: string, text: string) => byTextIn(document, selector, text);

  /** Opens a movie's native detail with one version and the addon panel available. */
  const openDetail = async (over: Partial<Parameters<typeof RemoteLibraryBrowser>[0]> = {}, native: Stream[] = [nativeVersion("ms1", "1080p", 2_000_000_000)]) => {
    const onDownloadQueued = vi.fn();
    const onNotify = vi.fn();
    browse = () => json(page([identified("1", "One")]));
    sources = () => json({ streams: native });
    addonProviders = () => json([{ key: "torrentio", name: "Torrentio" }]);
    addonStreams = () => json([addonRow("addon-1", "Torrentio 4K")]);
    const rendered = await render({ addons: [addonWithRule()], downloadLibraries: [saveView()], onDownloadQueued, onNotify, ...over });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    return { ...rendered, onDownloadQueued, onNotify };
  };
  const openPicker = async () => { await click(host.querySelector(".split-button-toggle")!); };
  const selectAddonRow = async () => {
    await click(inDialog(".library-source-card .remote-streams button", "Torrentio 4K")!);
    await flush();
  };
  const closePicker = async () => { await click(document.querySelector(".library-source-card .dialog-foot button")!); };
  const addonGetPaths = () => addonCalls.progress.filter((call) => call.method === "GET").map((call) => call.path);

  it("reads the tracks of a picked addon source, never of the server's own version", async () => {
    await openDetail();
    await flush();
    expect(inspectedSources).toEqual([]);
    await openPicker();
    await selectAddonRow();
    await flush();
    expect(inspectedSources).toEqual(["addon-1"]);
    const audio = [...host.querySelectorAll(".detail-tech dt")].find((node) => node.textContent === "Audio")!.nextElementSibling!;
    expect(audio.textContent).toContain("Czech");
    expect(audio.querySelector(".tag.verified")).not.toBeNull();
  });

  it("keeps the native version playable while a provider fails", async () => {
    await openDetail();
    addonStreams = () => json({ error: "Alpha is down" }, 502);
    await openPicker();
    expect(document.querySelector(".library-source-card")!.textContent).toContain("Alpha is down");
    await closePicker();
    await click(playButton());
    await flush();
    expect(playbackCalls[0]!.sourceId).toBe("src-ms1");
    expect(addonCalls.subtitles).toHaveLength(1);
  });

  it("offers the addon subtitles of the matched title for the library's own version", async () => {
    addonSubtitles = () => json([{ subtitleId: "sub1", lang: "cs", addonName: "OpenSubtitles v3" }]);
    await openDetail();
    await click(playButton());
    await flush();
    expect(playbackCalls[0]!.sourceId).toBe("src-ms1");
    expect(addonCalls.subtitles.map((url) => url.pathname)).toEqual(["/api/subtitles/movie/tt5000"]);
    // The player offers subtitles only once it has some: the toggle is the sign they arrived.
    expect(host.querySelector('.player-overlay button[aria-label="Show subtitles"]')).not.toBeNull();
  });

  it("reads every group the moment the chooser opens, and clears addon progress without a native patch", async () => {
    addonProgress = () => json({ key: "movie:tt5000", position: 600, duration: 3600, title: "One", updatedAt: "2026-01-01T00:00:00.000Z" });
    await openDetail();
    // A detail that is merely open asks nothing: no addon, no library, no viewer's own copies.
    expect(addonCalls.sources).toHaveLength(0);
    expect(addonCalls.streams).toHaveLength(0);
    expect(addonCalls.local).toHaveLength(0);
    expect(addonCalls.remote).toHaveLength(0);
    expect(addonCalls.subtitles).toHaveLength(0);
    // Opening the chooser is the single intent: every addon that offers the title and the
    // viewer's own copies of it are read at once, with no further press.
    await openPicker();
    expect(addonCalls.sources).toHaveLength(1);
    expect(addonCalls.sources[0]!.pathname).toBe("/api/stream-sources/movie/tt5000");
    expect(addonCalls.streams).toHaveLength(1);
    expect(addonCalls.streams[0]!.searchParams.get("addon")).toBe("torrentio");
    expect(addonCalls.local.map((url) => url.pathname)).toEqual(["/api/local-streams/movie/tt5000"]);
    await selectAddonRow();
    // The detail's own version reads the title's row as the item opens, and the addon row reads the
    // very same key: one position for every version of a title the catalogue can name.
    expect(addonGetPaths()).toEqual(["/api/progress/movie%3Att5000", "/api/progress/movie%3Att5000"]);
    expect(host.querySelector(".library-detail-progress")).not.toBeNull();
    await click(host.querySelector(".library-detail-progress button")!);
    expect(addonCalls.progress.at(-1)).toEqual({ method: "DELETE", path: "/api/progress/movie%3Att5000" });
    expect(host.querySelector(".library-detail-progress")).toBeNull();
    expect(calls.state.filter((call) => call.method === "PATCH")).toHaveLength(0);
  });

  it("asks an episode about its parent series with the season and episode appended", async () => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7000" } };
    const episode: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 2, seriesId: "show", providerIds: { imdb: "tt9999" } };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [episode] : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/show") ? show : episode, capabilities });
    sources = () => json({ streams: [] });
    addonProviders = () => json([{ key: "torrentio", name: "Torrentio" }]);
    addonStreams = () => json([addonRow("addon-1", "Torrentio 4K")]);
    await render({ addons: [addonWithRule()] });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    await openPicker();
    expect(addonCalls.sources[0]!.pathname).toBe("/api/stream-sources/series/tt7000%3A1%3A2");
    expect(addonCalls.streams[0]!.pathname).toBe("/api/streams/series/tt7000%3A1%3A2");
    expect(addonCalls.streams.some((url) => url.pathname.includes("tt9999"))).toBe(false);
    await selectAddonRow();
    // The episode has no version of its own, so the title's record is read as the detail opens,
    // and again for the addon row the viewer then picks. Both use the parent series' key.
    expect(addonGetPaths()).toEqual([
      "/api/progress",
      "/api/progress/series%3Att7000%3A1%3A2",
      "/api/progress/series%3Att7000%3A1%3A2",
    ]);
  });

  it("stores the parent show's poster for a native episode", async () => {
    const show: RemoteItem = {
      id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7000" },
      poster: "/show-poster.jpg",
    };
    const episode: RemoteItem = {
      id: "e1", name: "Pilot", type: "episode", season: 1, episode: 2, seriesId: "show",
      providerIds: { imdb: "tt9999" }, poster: "/episode-still.jpg",
    };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [episode] : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/show") ? show : episode, capabilities });
    sources = () => json({ streams: [{
      sourceId: "episode-source", kind: "remote", playable: true, name: "1080p", provider: "jellyfin",
      remoteItem: { libraryId: "rlib_a", itemId: "e1", mediaSourceId: "ms1", progressKey: "episode" },
    }] });
    await render({ initialTarget: { libraryId: "rlib_a", itemId: "e1", nonce: 1 } });
    await flush();
    await flush();
    await click(playButton());
    await flush();
    await flush();
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.currentTime = 120; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    await click(host.querySelector(".player-head button.icon-button")!);
    await flush();

    const write = addonCalls.progress.filter((call) => call.method === "POST").at(-1);
    expect(write?.body).toMatchObject({
      key: "series:tt7000:1:2",
      poster: "/show-poster.jpg",
      remote: { libraryId: "rlib_a", itemId: "e1", mediaSourceId: "ms1" },
    });
  });

  it("queues the exact addon row into the addon's own rule and keeps a refusal in the dialog", async () => {
    const { onDownloadQueued } = await openDetail();
    await openPicker();
      await selectAddonRow();
    await click(saveElsewhere());
    const card = document.querySelector<HTMLElement>(".save-target-card")!;
    expect(card.textContent).toContain("Films › Films › One");
    downloadReply = () => json({ error: "This source is already in the library." }, 409);
    await click(document.querySelector(".save-target-card footer button.primary")!);
    expect(document.querySelector(".save-target-card")).not.toBeNull();
    expect(document.querySelector(".save-target-card")!.textContent).toContain("This source is already in the library.");
    expect(onDownloadQueued).not.toHaveBeenCalled();
    downloadReply = undefined;
    await click(document.querySelector(".save-target-card footer button.primary")!);
    expect(downloadCalls[0]!.sourceId).toBe("addon-1");
    expect(downloadCalls[0]!.media).toMatchObject({ kind: "movie", title: "One", id: "tt5000", metaType: "movie" });
    expect(onDownloadQueued).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".save-target-card")).toBeNull();
  });

  it("opens the rules route from the save arrow when the film has a catalogue id", async () => {
    const onCatalogueDownload = vi.fn();
    await openDetail({ onCatalogueDownload });
    await openPicker();
    await selectAddonRow();
    await click(saveElsewhere());
    expect(onCatalogueDownload).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: "addon-1" }),
      { type: "movie", id: "tt5000", name: "One", poster: "/poster/1.jpg" },
    );
    expect(document.querySelector(".save-target-card")).toBeNull();
  });

  it("names the selected episode and season for the rules route", async () => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7000" } };
    const episode: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 2, seriesId: "show", providerIds: { imdb: "tt9999" } };
    const onCatalogueDownload = vi.fn();
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [episode] : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/show") ? show : episode, capabilities });
    sources = () => json({ streams: [] });
    addonProviders = () => json([{ key: "torrentio", name: "Torrentio" }]);
    addonStreams = () => json([addonRow("addon-1", "Torrentio 4K")]);
    await render({ addons: [addonWithRule()], onCatalogueDownload });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    await openPicker();
    await selectAddonRow();
    await click(saveElsewhere());
    expect(onCatalogueDownload).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: "addon-1" }),
      expect.objectContaining({
        type: "series", id: "tt7000", season: 1, episode: 2, videoId: "tt7000:1:2",
      }),
    );
  });

  it("keeps Save elsewhere when the detail has no catalogue id", async () => {
    const copyable = { ...nativeVersion("ms1", "1080p", 2_000_000_000), capabilities: { ...capabilities, downloadToLibrary: true } };
    browse = () => json(page([movie("m1", "One")]));
    sources = () => json({ streams: [copyable] });
    const onCatalogueDownload = vi.fn();
    await render({ downloadLibraries: [saveView()], onCatalogueDownload });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    await click(saveElsewhere());
    expect(onCatalogueDownload).not.toHaveBeenCalled();
    expect(document.querySelector(".save-target-card")).not.toBeNull();
  });

  it("plays an addon row generically: real downloads and no native favorite or episode hand-off", async () => {
    const { onDownloadQueued, onNotify } = await openDetail();
    await openPicker();
      await selectAddonRow();
    await click(playButton());
    await flush();
    expect(playbackCalls).toHaveLength(1);
    expect(playbackCalls[0]!.sourceId).toBe("addon-1");
    const overlay = host.querySelector(".player-overlay")!;
    expect(overlay).not.toBeNull();
    expect(overlay.querySelector(".next-episode")).toBeNull();
    expect(overlay.querySelector(".previous-episode")).toBeNull();
    expect(overlay.querySelector(".player-star")).toBeNull();
    // The player's own save actions run the real flows rather than no-op callbacks.
    await click(host.querySelector(".player-settings-toggle")!);
    await click(byText(".player-action", "To library")!);
    // The player has one save button, and it saves: the destination is the row's own, resolved by
    // the server, the same way the main player's does.
    await flush();
    expect(downloadCalls[0]!.sourceId).toBe("addon-1");
    expect(onDownloadQueued).toHaveBeenCalledTimes(1);
    await click(byText(".player-action", "To device")!);
    await flush();
    expect(deviceCalls[0]!.sourceId).toBe("addon-1");
    expect(deviceCalls[0]!.media).toMatchObject({ id: "tt5000", metaType: "movie" });
    // A device save is not a queued library copy: it notifies instead of refreshing downloads.
    expect(onDownloadQueued).toHaveBeenCalledTimes(1);
    expect(onNotify).toHaveBeenCalledWith("film.mp4 is downloading through the server.");
  });

  it("keeps the native player's own episode hand-off for a native version", async () => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7000" } };
    const e1: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, seriesId: "show", providerIds: {} };
    const e2: RemoteItem = { id: "e2", name: "Second", type: "episode", season: 1, episode: 2, seriesId: "show", providerIds: {} };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [e1, e2] : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/show") ? show : url.pathname.endsWith("/e1") ? e1 : e2, capabilities });
    sources = () => json({ streams: [nativeVersion("ms1", "1080p", 2_000_000_000)] });
    await render({ addons: [] });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    await click(playButton());
    await flush();
    const overlay = host.querySelector(".player-overlay")!;
    expect(overlay.querySelector(".next-episode")).not.toBeNull();
    expect(overlay.querySelector(".player-star")).not.toBeNull();
    expect(addonCalls.sources).toHaveLength(0);
  });

  it("reads addon subtitles only when addon playback starts and drops a stale answer", async () => {
    const held = deferred<Response>();
    addonSubtitles = () => held.promise;
    await openDetail();
    await openPicker();
      await selectAddonRow();
    expect(addonCalls.subtitles).toHaveLength(0);
    await click(playButton());
    await flush();
    expect(addonCalls.subtitles).toHaveLength(1);
    expect(addonCalls.subtitles[0]!.pathname).toBe("/api/subtitles/movie/tt5000");
    await click(host.querySelector(".player-head button.icon-button")!);
    expect(addonCalls.subtitleSignals.at(-1)!.aborted).toBe(true);
    await act(async () => { held.resolve(json([{ subtitleId: "sub1", lang: "en" }])); });
    await flush();
    expect(host.querySelector(".player-overlay")).toBeNull();
  });

  it("still offers an explicitly loaded addon when the native source read failed", async () => {
    browse = () => json(page([identified("1", "One")]));
    sources = () => json({ error: "provider down" }, 502);
    addonProviders = () => json([{ key: "torrentio", name: "Torrentio" }]);
    addonStreams = () => json([addonRow("addon-1", "Torrentio 4K")]);
    await render({ addons: [addonWithRule()], downloadLibraries: [saveView()] });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    // The native error is shown and the addon side is still untouched.
    expect(host.textContent).toContain("provider down");
    expect(addonCalls.sources).toHaveLength(0);
    expect(addonCalls.streams).toHaveLength(0);
    await openPicker();
    expect(addonCalls.sources).toHaveLength(1);
    await selectAddonRow();
    expect(addonGetPaths()).toEqual(["/api/progress/movie%3Att5000"]);
    await click(playButton());
    await flush();
    expect(playbackCalls).toHaveLength(1);
    expect(playbackCalls[0]!.sourceId).toBe("addon-1");
    // The failed native read never gave the addon row any native provenance.
    expect(calls.state.filter((call) => call.method === "PATCH")).toHaveLength(0);
  });

  it("saves an episode under its parent series identity while the preview names the show season", async () => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7000" } };
    const episode: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 2, seriesId: "show", providerIds: { imdb: "tt9999" } };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [episode] : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/show") ? show : episode, capabilities });
    sources = () => json({ streams: [nativeVersion("ms1", "1080p", 2_000_000_000)] });
    addonProviders = () => json([{ key: "torrentio", name: "Torrentio" }]);
    addonStreams = () => json([addonRow("addon-1", "Torrentio 4K")]);
    await render({ addons: [addonWithRule()], downloadLibraries: [saveView()] });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    await openPicker();
      await selectAddonRow();
    await click(saveElsewhere());
    const card = document.querySelector(".save-target-card")!;
    // The storage preview resolves the media subject: the show and its season, never the episode label.
    const preview = [...card.querySelectorAll<HTMLElement>("small")].map((node) => node.textContent ?? "").find((text) => text.includes("›")) ?? "";
    const segments = preview.split(" › ");
    expect(segments).toContain("Show");
    expect(segments).toContain("01 serie");
    expect(segments.some((segment) => segment.includes("Pilot"))).toBe(false);
    expect(card.querySelector("h2")!.textContent).toContain("Pilot");
    await click(document.querySelector(".save-target-card footer button.primary")!);
    expect(downloadCalls[0]!.sourceId).toBe("addon-1");
    expect(downloadCalls[0]!.media).toMatchObject({ kind: "episode", title: "Show", season: 1, episode: 2, episodeTitle: "Pilot", id: "tt7000", metaType: "series" });
  });

  for (const position of [20, 3500]) {
    it(`refreshes the detail only after the final generic progress write at ${position}s`, async () => {
      const finalWrite = deferred<Response>();
      let saved: unknown = { key: "movie:tt5000", position: 600, duration: 3600, title: "One", updatedAt: "2026-01-01T00:00:00.000Z" };
      let payload: Record<string, unknown> | null = null;
      addonProgress = (_url, init) => {
        if (init?.method === "POST") {
          payload = JSON.parse(String(init.body));
          return finalWrite.promise.then((response) => { saved = null; return response; });
        }
        return json(saved);
      };
      await openDetail();
      await openPicker();
          await selectAddonRow();
      await click(playButton());
      await flush();
      const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
      await act(async () => { video.currentTime = position; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
      const reads = addonGetPaths().length;
      await click(host.querySelector(".player-head button.icon-button")!);
      await flush();
      expect(payload).toMatchObject({ key: "movie:tt5000", position, duration: 3600 });
      expect(payload).not.toHaveProperty("addonKey");
      expect(addonGetPaths()).toHaveLength(reads);
      await act(async () => { finalWrite.resolve(new Response(null, { status: 204 })); });
      await flush();
      expect(addonGetPaths()).toHaveLength(reads + 1);
      expect(host.querySelector(".library-detail-progress")).toBeNull();
      expect(calls.state.filter(call => call.method === "PATCH")).toHaveLength(0);
    });
  }

  it("drops a late progress refresh once another title is on screen", async () => {
    const held = deferred<Response>();
    let holdRefresh = false;
    addonProgress = (_url, init) => init?.method === "POST" ? new Response(null, { status: 204 }) : holdRefresh ? held.promise : json(null);
    browse = () => json(page([identified("1", "One"), identified("2", "Two")]));
    sources = () => json({ streams: [nativeVersion("ms1", "1080p", 2_000_000_000)] });
    addonProviders = () => json([{ key: "torrentio", name: "Torrentio" }]);
    addonStreams = () => json([addonRow("addon-1", "Torrentio 4K")]);
    await render({ addons: [addonWithRule()] });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    await openPicker();
      await selectAddonRow();
    await click(playButton());
    await flush();
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.currentTime = 120; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    const reads = addonGetPaths().length;
    holdRefresh = true;
    await click(host.querySelector(".player-head button.icon-button")!);
    expect(addonGetPaths()).toHaveLength(reads + 1);
    holdRefresh = false;
    await flush();
    await click(host.querySelector(".library-back")!);
    await flush();
    await click(tileButtons()[1]!);
    await flush();
    await openPicker();
      await selectAddonRow();
    await flush();
    expect(host.querySelector(".library-detail-progress")).toBeNull();
    await act(async () => { held.resolve(json({ key: "movie:tt5000", position: 1200, duration: 3600, title: "One", updatedAt: "2026-01-01T00:00:00.000Z" })); });
    await flush();
    expect(host.querySelector(".library-detail-progress")).toBeNull();
  });

  it("does not let a late clear touch the next title's saved position", async () => {
    const held = deferred<Response>();
    let holdForget = false;
    addonProgress = () => json({ key: "movie:tt5000", position: 600, duration: 3600, title: "One", updatedAt: "2026-01-01T00:00:00.000Z" });
    forgetReply = () => holdForget ? held.promise : new Response(null, { status: 204 });
    browse = () => json(page([identified("1", "One"), identified("2", "Two")]));
    sources = () => json({ streams: [nativeVersion("ms1", "1080p", 2_000_000_000)] });
    addonProviders = () => json([{ key: "torrentio", name: "Torrentio" }]);
    addonStreams = () => json([addonRow("addon-1", "Torrentio 4K")]);
    await render({ addons: [addonWithRule()] });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    await openPicker();
      await selectAddonRow();
    expect(host.querySelector(".library-detail-progress")).not.toBeNull();
    holdForget = true;
    await click(host.querySelector(".library-detail-progress button")!);
    holdForget = false;
    expect(addonCalls.progress.at(-1)).toEqual({ method: "DELETE", path: "/api/progress/movie%3Att5000" });
    await click(host.querySelector(".library-back")!);
    await flush();
    await click(tileButtons()[1]!);
    await flush();
    await openPicker();
      await selectAddonRow();
    await flush();
    expect(host.querySelector(".library-detail-progress")).not.toBeNull();
    // The first title's clear lands late; the second title keeps its own saved position.
    await act(async () => { held.resolve(new Response(null, { status: 204 })); });
    await flush();
    expect(host.querySelector(".library-detail-progress")).not.toBeNull();
  });

  it("asks the library the detail already came from nothing, and reads every other group once", async () => {
    libraries = [library(), library({ id: "rlib_b", name: "Second", order: 1 })];
    await openDetail();
    await openPicker();
    expect(calls.sources.map((url) => url.pathname)).toHaveLength(1);
    expect(addonCalls.remote.map((url) => url.pathname)).toEqual(["/api/remote-libraries/rlib_b/streams/movie/tt5000"]);
    expect(addonCalls.sources).toHaveLength(1);
    expect(addonCalls.streams).toHaveLength(1);
    expect(addonCalls.local.map((url) => url.pathname)).toEqual(["/api/local-streams/movie/tt5000"]);
    // Closing and reopening the chooser reuses every answer instead of asking again.
    await closePicker();
    await openPicker();
    expect(addonCalls.sources).toHaveLength(1);
    expect(addonCalls.streams).toHaveLength(1);
    expect(addonCalls.local).toHaveLength(1);
    expect(addonCalls.remote).toHaveLength(1);
  });

  it("holds at most two addon providers and two other libraries out at once", async () => {
    const held: Array<() => void> = [];
    let addonLive = 0, addonPeak = 0, remoteLive = 0, remotePeak = 0;
    libraries = [library(), library({ id: "rlib_b", name: "B", order: 1 }), library({ id: "rlib_c", name: "C", order: 2 }), library({ id: "rlib_d", name: "D", order: 3 })];
    await openDetail();
    addonProviders = () => json([{ key: "a", name: "Alpha" }, { key: "b", name: "Beta" }, { key: "c", name: "Gamma" }]);
    addonStreams = () => {
      addonLive += 1; addonPeak = Math.max(addonPeak, addonLive);
      return new Promise<Response>((done) => held.push(() => { addonLive -= 1; done(json([addonRow("addon-1", "Torrentio 4K")])); }));
    };
    remoteLibraryStreams = () => {
      remoteLive += 1; remotePeak = Math.max(remotePeak, remoteLive);
      return new Promise<Response>((done) => held.push(() => { remoteLive -= 1; done(json({ streams: [] })); }));
    };
    await openPicker();
    expect(addonPeak).toBeLessThanOrEqual(2);
    expect(remotePeak).toBeLessThanOrEqual(2);
    while (held.length) {
      const release = held.shift()!;
      await act(async () => { release(); });
      await flush();
    }
    expect(addonCalls.streams).toHaveLength(3);
    expect(addonCalls.remote).toHaveLength(3);
  });

  it("plays another library's copy under its own identity and never borrows this item's history", async () => {
    libraries = [library(), library({ id: "rlib_b", name: "Second", order: 1 })];
    remoteLibraryStreams = (url) => url.pathname.includes("rlib_b")
      ? json({ streams: [foreignVersion("rlib_b", "9", "msX", "Other copy", 8_000_000_000)] })
      : json({ streams: [] });
    state = (url, init) => {
      if (url.pathname.includes("/rlib_b/items/9/state")) {
        if (init?.method === "PATCH") return json({ key: "k", position: 0, duration: 0, favorite: false, watched: false });
        // The copy's own store names the copy's own media source.
        return json({ key: "k", position: 300, duration: 3600, favorite: false, watched: false, mediaSourceId: "msX" });
      }
      return init?.method === "PATCH"
        ? json({ key: "k", position: 0, duration: 0, favorite: true, watched: false })
        : json({ key: "k", position: 0, duration: 0, favorite: false, watched: false });
    };
    await openDetail();
    await openPicker();
    await click(inDialog(".library-source-card .remote-streams button", "Other copy")!);
    await flush();
    // The row shows the copy's own saved position, read from the copy's own store.
    expect(host.querySelector(".library-detail-progress")).not.toBeNull();
    expect(calls.stateUrls.at(-1)).toContain("/api/remote-libraries/rlib_b/items/9/state");
    expect(host.querySelector(".library-detail-progress")!.textContent).toContain("5:00");
    await click(playButton());
    await flush();
    expect(playbackCalls[0]!.sourceId).toBe("src-rlib_b-msX");
    const overlay = host.querySelector(".player-overlay")!;
    expect(overlay.querySelector(".player-star")).toBeNull();
    expect(overlay.querySelector(".next-episode")).toBeNull();
    expect(overlay.querySelector(".previous-episode")).toBeNull();
    // Resetting clears the copy's own position and never patches the original item's state.
    await click(host.querySelector(".player-head button.icon-button")!);
    await flush();
    await click(host.querySelector(".library-detail-progress button")!);
    await flush();
    expect(calls.stateUrls.at(-1)).toContain("/api/remote-libraries/rlib_b/items/9/state");
    const patches = calls.state.filter((call) => call.method === "PATCH");
    expect(patches).toHaveLength(1);
    expect(patches[0]!.body).toMatchObject({ position: 0, duration: 0, mediaSourceId: "msX" });
    expect(host.querySelector(".library-detail-progress")).toBeNull();
  });

  it("reads, plays and clears the viewer's own copy under its file key, never the catalogue's", async () => {
    const ownFile: Stream = {
      sourceId: "local-1", kind: "library", playable: true, localPath: "Films/One.mkv", libraryName: "Films",
      behaviorHints: { filename: "One.mkv", videoSize: 3_000_000_000 },
    };
    localCopies = () => json([ownFile]);
    let stored: unknown = { key: "file:Films/One.mkv", position: 600, duration: 3600, title: "One", updatedAt: "2026-01-01T00:00:00.000Z" };
    const writes: Array<Record<string, unknown>> = [];
    const finalWrite = deferred<Response>();
    let holdFinal = false;
    addonProgress = (_url, init) => {
      if (init?.method === "DELETE") { stored = null; return new Response(null, { status: 204 }); }
      if (init?.method === "POST") {
        writes.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        if (!holdFinal) return new Response(null, { status: 204 });
        return finalWrite.promise.then((response) => { stored = { key: "file:Films/One.mkv", position: 120, duration: 3600, title: "One", updatedAt: "2026-01-01T00:00:00.000Z" }; return response; });
      }
      return json(stored);
    };
    await openDetail();
    await openPicker();
    const requested = { sources: addonCalls.sources.length, streams: addonCalls.streams.length };
    await click(inDialog(".library-source-card .remote-streams button", "One.mkv")!);
    await flush();
    // The detail's own version reads the title's row, and the viewer's own copy of it is a file
    // that reads its own key: the file key is the one this selection added.
    expect(addonCalls.progress.filter((call) => call.method === "GET").map((call) => decodeURIComponent(call.path)))
      .toEqual(["/api/progress/movie:tt5000", "/api/progress/file:Films/One.mkv"]);
    expect(host.querySelector(".library-detail-progress")!.textContent).toContain("10:00");
    // A click on the same version's reset clears the file's own key, not the title's.
    await click(host.querySelector(".library-detail-progress button")!);
    await flush();
    expect(addonCalls.progress.filter((call) => call.method === "DELETE").map((call) => decodeURIComponent(call.path)))
      .toEqual(["/api/progress/file:Films/One.mkv"]);
    expect(host.querySelector(".library-detail-progress")).toBeNull();
    await click(playButton());
    await flush();
    expect(playbackCalls[0]!.sourceId).toBe("local-1");
    // Nothing about the file is asked of the catalogue but the subtitles of the title it is a copy of.
    expect(addonCalls.sources).toHaveLength(requested.sources);
    expect(addonCalls.streams).toHaveLength(requested.streams);
    expect(addonCalls.subtitles.map((url) => url.pathname)).toEqual(["/api/subtitles/movie/tt5000"]);
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.currentTime = 120; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    const reads = addonCalls.progress.filter((call) => call.method === "GET").length;
    holdFinal = true;
    await click(host.querySelector(".player-head button.icon-button")!);
    await flush();
    // The final write names the file, and the panel reads its own store only once it landed.
    expect(writes.at(-1)).toMatchObject({ key: "file:Films/One.mkv", position: 120, duration: 3600 });
    expect(addonCalls.progress.filter((call) => call.method === "GET")).toHaveLength(reads);
    await act(async () => { finalWrite.resolve(new Response(null, { status: 204 })); });
    await flush();
    expect(addonCalls.progress.filter((call) => call.method === "GET")).toHaveLength(reads + 1);
    expect(host.querySelector(".library-detail-progress")!.textContent).toContain("2:00");
    expect(calls.state.filter((call) => call.method === "PATCH")).toHaveLength(0);
  });

  it("keeps two remote copies that reuse one media source apart, each under its own store", async () => {
    libraries = [library(), library({ id: "rlib_b", name: "Second", order: 1 }), library({ id: "rlib_c", name: "Third", order: 2 })];
    remoteLibraryStreams = (url) => url.pathname.includes("rlib_b")
      ? json({ streams: [foreignVersion("rlib_b", "9", "msX", "Copy B", 8_000_000_000)] })
      : json({ streams: [foreignVersion("rlib_c", "7", "msX", "Copy C", 4_000_000_000)] });
    state = (url, init) => {
      if (init?.method === "PATCH") return json({ key: "k", position: 0, duration: 0, favorite: false, watched: false });
      // Both copies report the same media source; only the item they belong to tells them apart.
      return url.pathname.includes("/rlib_c/")
        ? json({ key: "k", position: 0, duration: 0, favorite: false, watched: false, mediaSourceId: "msX" })
        : json({ key: "k", position: 600, duration: 3600, favorite: false, watched: false, mediaSourceId: "msX" });
    };
    await openDetail();
    await openPicker();
    await click(inDialog(".library-source-card .remote-streams button", "Copy B")!);
    await flush();
    expect(calls.stateUrls.at(-1)).toContain("/api/remote-libraries/rlib_b/items/9/state");
    expect(host.querySelector(".library-detail-progress")!.textContent).toContain("10:00");
    // The other copy shares the media source but none of the store: its own read answers for it.
    await openPicker();
    await click(inDialog(".library-source-card .remote-streams button", "Copy C")!);
    await flush();
    expect(calls.stateUrls.at(-1)).toContain("/api/remote-libraries/rlib_c/items/7/state");
    expect(host.querySelector(".library-detail-progress")).toBeNull();
  });

  it("never shows another media source's position for a copy of another library", async () => {
    libraries = [library(), library({ id: "rlib_b", name: "Second", order: 1 })];
    remoteLibraryStreams = () => json({ streams: [foreignVersion("rlib_b", "9", "msX", "Other copy", 8_000_000_000)] });
    // The copy's item holds a position that belongs to a different version of it.
    state = () => json({ key: "k", position: 600, duration: 3600, favorite: false, watched: false, mediaSourceId: "msOther" });
    await openDetail();
    await openPicker();
    await click(inDialog(".library-source-card .remote-streams button", "Other copy")!);
    await flush();
    expect(calls.stateUrls.at(-1)).toContain("/api/remote-libraries/rlib_b/items/9/state");
    expect(host.querySelector(".library-detail-progress")).toBeNull();
    // And playback starts it from the top rather than inheriting that position.
    await click(playButton());
    await flush();
    expect(playbackCalls[0]!.sourceId).toBe("src-rlib_b-msX");
    expect(playbackCalls[0]!.time).toBe(0);
  });

  it("shows the title's own position for the item's own version and for another version", async () => {
    libraries = [library(), library({ id: "rlib_b", name: "Second", order: 1 })];
    remoteLibraryStreams = () => json({ streams: [foreignVersion("rlib_b", "9", "msX", "Other copy", 8_000_000_000)] });
    addonProgress = () => json({ key: "movie:tt5000", position: 600, duration: 3600, title: "One", updatedAt: "2026-01-01T00:00:00.000Z" });
    await openDetail();
    // The item's own version reads the title's row, not the state of its own item, and resumes there.
    expect(host.querySelector(".library-detail-progress")!.textContent).toContain("10:00");
    await click(playButton());
    await flush();
    expect(playbackCalls[0]!.time).toBe(600);
    await click(host.querySelector(".player-head button.icon-button")!);
    await flush();
    // Another library's copy of the same film reads the very same row.
    await openPicker();
    await click(inDialog(".library-source-card .remote-streams button", "Other copy")!);
    await flush();
    expect(host.querySelector(".library-detail-progress")!.textContent).toContain("10:00");
    expect(new Set(addonGetPaths())).toEqual(new Set(["/api/progress/movie%3Att5000"]));
  });

  it("marks an identified item watched and forgets the title's position with it", async () => {
    await openDetail();
    await click(host.querySelector('.library-detail-actions button[aria-label="Mark watched"]')!);
    await flush();
    expect(calls.state.at(-1)).toEqual({ method: "PATCH", body: { watched: true } });
    expect(addonCalls.progress.at(-1)).toEqual({ method: "DELETE", path: "/api/progress/movie%3Att5000" });
  });

  it("refreshes the title's row after a copy of another library played, only once its write landed", async () => {
    libraries = [library(), library({ id: "rlib_b", name: "Second", order: 1 })];
    remoteLibraryStreams = () => json({ streams: [foreignVersion("rlib_b", "9", "msX", "Other copy", 8_000_000_000)] });
    const finalWrite = deferred<Response>();
    let hold = false;
    // The copy's own store holds the position kept there before the title did, and the title's row
    // is what its play writes.
    let stored: unknown = { key: "movie:tt5000", position: 600, duration: 3600, title: "One", updatedAt: "2026-01-01T00:00:00.000Z" };
    addonProgress = (_url, init) => {
      if (init?.method !== "POST") return json(stored);
      if (!hold) return new Response(null, { status: 204 });
      return finalWrite.promise.then((response) => {
        stored = { key: "movie:tt5000", position: 120, duration: 3600, title: "One", updatedAt: "2026-01-01T00:01:00.000Z" };
        return response;
      });
    };
    const titleGets = () => addonCalls.progress.filter((call) => call.method === "GET" && call.path === "/api/progress/movie%3Att5000").length;
    await openDetail();
    await openPicker();
    await click(inDialog(".library-source-card .remote-streams button", "Other copy")!);
    await flush();
    await click(playButton());
    await flush();
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.currentTime = 120; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    const reads = titleGets();
    hold = true;
    await click(host.querySelector(".player-head button.icon-button")!);
    await flush();
    // The final write is out: the panel has not read the title's row again behind it.
    expect(addonCalls.progress.filter((call) => call.method === "POST")).toHaveLength(1);
    expect(titleGets()).toBe(reads);
    await act(async () => { finalWrite.resolve(new Response(null, { status: 204 })); });
    await flush();
    // It lands, and only then does the panel read what was really written.
    expect(titleGets()).toBe(reads + 1);
    expect(host.querySelector(".library-detail-progress")!.textContent).toContain("2:00");
  });

  it("refreshes the title's row after the item's own version played, and leaves its remote state alone", async () => {
    const finalWrite = deferred<Response>();
    let hold = false;
    let stored: unknown = { key: "movie:tt5000", position: 600, duration: 3600, title: "One", updatedAt: "2026-01-01T00:00:00.000Z" };
    addonProgress = (_url, init) => {
      if (init?.method !== "POST") return json(stored);
      if (!hold) return new Response(null, { status: 204 });
      // The server forgets the position of a film watched to its end; the panel must follow it there.
      return finalWrite.promise.then((response) => {
        stored = null;
        return response;
      });
    };
    // The item's own state still carries what only the media server has: its favourite and watched.
    state = () => json({ key: "k", position: 600, duration: 3600, favorite: false, watched: false, mediaSourceId: "ms1" });
    const itemGets = () => calls.state.filter((call, index) => call.method === "GET" && calls.stateUrls[index]!.includes("/rlib_a/items/1/")).length;
    const titleGets = () => addonCalls.progress.filter((call) => call.method === "GET" && call.path === "/api/progress/movie%3Att5000").length;
    await openDetail();
    expect(host.querySelector(".library-detail-progress")!.textContent).toContain("10:00");
    await click(playButton());
    await flush();
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.currentTime = 3540; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    const reads = titleGets();
    const stateReads = itemGets();
    hold = true;
    await click(host.querySelector(".player-head button.icon-button")!);
    await flush();
    expect(addonCalls.progress.filter((call) => call.method === "POST")).toHaveLength(1);
    expect(titleGets()).toBe(reads);
    // The item's own state is not what holds the position any more.
    expect(itemGets()).toBe(stateReads);
    await act(async () => { finalWrite.resolve(new Response(null, { status: 204 })); });
    await flush();
    expect(titleGets()).toBe(reads + 1);
    expect(host.querySelector(".library-detail-progress")).toBeNull();
  });


  it("shows a failed source-addon discovery and retries only that lookup", async () => {
    await openDetail();
    addonProviders = () => json({ error: "The addon list is unavailable" }, 502);
    await openPicker();
    const card = document.querySelector<HTMLElement>(".library-source-card")!;
    // The lookup behind the whole class names itself, and nothing of the class was asked.
    expect(card.querySelector(".notice")!.textContent).toContain("Source addons");
    expect(card.querySelector(".notice")!.textContent).toContain("The addon list is unavailable");
    expect(addonCalls.streams).toHaveLength(0);
    expect(addonCalls.local).toHaveLength(1);
    addonProviders = () => json([{ key: "torrentio", name: "Torrentio" }]);
    await click(card.querySelector(".notice button")!);
    await flush();
    expect(addonCalls.sources).toHaveLength(2);
    expect(addonCalls.streams).toHaveLength(1);
    // The viewer's own copies answered before the retry and were not read again.
    expect(addonCalls.local).toHaveLength(1);
    expect(inDialog(".library-source-card .remote-streams button", "Torrentio 4K")).not.toBeNull();
  });

  it("saves another library's copy with the destination its own source projects", async () => {
    libraries = [library(), library({ id: "rlib_b", name: "Second", order: 1 })];
    const projected: Stream = {
      ...foreignVersion("rlib_b", "9", "msX", "Other copy", 8_000_000_000),
      capabilities: { ...capabilities, downloadToLibrary: true },
      downloadTarget: { subfolder: "Keep", layout: "structured", libraryId: "lib_1" },
    };
    remoteLibraryStreams = () => json({ streams: [projected] });
    const { onDownloadQueued } = await openDetail({ downloadLibraries: [saveView()] });
    await openPicker();
    await click(inDialog(".library-source-card .remote-streams button", "Other copy")!);
    await flush();
    await click(saveElsewhere());
    const card = document.querySelector<HTMLElement>(".save-target-card")!;
    // The automatic destination is this copy's own projection: not the addon's rule, not a default.
    const automatic = [...card.querySelectorAll<HTMLElement>("label")].find((label) => label.textContent?.includes("Keep"))!;
    expect(automatic.textContent).toContain("Films › Keep › One");
    await click(document.querySelector(".save-target-card footer button.primary")!);
    expect(downloadCalls[0]!.sourceId).toBe("src-rlib_b-msX");
    expect(downloadCalls[0]!.media).toMatchObject({ kind: "movie", title: "One", id: "tt5000", metaType: "movie" });
    expect(onDownloadQueued).toHaveBeenCalledTimes(1);
  });

  it("offers the copy action only where the server proved the right", async () => {
    libraries = [library(), library({ id: "rlib_b", name: "Second", order: 1 })];
    localCopies = () => json([{ sourceId: "local-1", kind: "library", playable: true, localPath: "Films/One.mkv", libraryName: "Films", behaviorHints: { filename: "One.mkv", videoSize: 3_000_000_000 } }]);
    remoteLibraryStreams = () => json({ streams: [foreignVersion("rlib_b", "9", "msX", "Plain copy", 8_000_000_000)] });
    const proofed: Stream = { ...nativeVersion("ms1", "1080p", 2_000_000_000), capabilities: { ...capabilities, downloadToLibrary: true } };
    await openDetail({ downloadLibraries: [saveView()] }, [proofed]);
    const save = () => byText(".library-detail-actions button", "To library")! as HTMLButtonElement;
    // The detail's own version keeps its native dialog: the server proved that copy may be made.
    expect(save().disabled).toBe(false);
    await openPicker();
    await click(inDialog(".library-source-card .remote-streams button", "Plain copy")!);
    await flush();
    // This copy reports no native download right, so the action is not offered for it.
    expect(save().disabled).toBe(true);
    await openPicker();
    await click(inDialog(".library-source-card .remote-streams button", "One.mkv")!);
    await flush();
    // The viewer's own file is already here: it is never queued as a copy of itself.
    expect(save().disabled).toBe(true);
  });

  const playerSave = async (label: string) => {
    await click(host.querySelector(".player-settings-toggle")!);
    await click(byText(".player-action", label)!);
  };

  it("saves the copy that is playing through the destination that copy projects", async () => {
    libraries = [library(), library({ id: "rlib_b", name: "Second", order: 1 })];
    const projected: Stream = {
      ...foreignVersion("rlib_b", "9", "msX", "Other copy", 8_000_000_000),
      capabilities: { ...capabilities, downloadToLibrary: true },
      downloadTarget: { subfolder: "Keep", layout: "structured", libraryId: "lib_1" },
    };
    remoteLibraryStreams = () => json({ streams: [projected] });
    const { onDownloadQueued } = await openDetail({ downloadLibraries: [saveView()] });
    await openPicker();
    await click(inDialog(".library-source-card .remote-streams button", "Other copy")!);
    await flush();
    await click(playButton());
    await flush();
    // The player offers the round's own right, and the row it saves is the row that is playing.
    await playerSave("To library");
    // The destination is the one the copy itself projected; the player's one button saves through it
    // rather than opening a dialog the round's own right does not need.
    await flush();
    expect(downloadCalls[0]!.sourceId).toBe("src-rlib_b-msX");
    expect(downloadCalls[0]!.media).toMatchObject({ kind: "movie", title: "One", id: "tt5000", metaType: "movie" });
    expect(onDownloadQueued).toHaveBeenCalledTimes(1);
  });

  it("saves this detail's own version from the player through the destination the row projects", async () => {
    const proofed: Stream = {
      ...nativeVersion("ms1", "1080p", 2_000_000_000),
      capabilities: { ...capabilities, downloadToLibrary: true },
      downloadTarget: { subfolder: "", layout: "structured", libraryId: "lib_1" },
    };
    const { onDownloadQueued } = await openDetail({ downloadLibraries: [saveView()] }, [proofed]);
    await click(playButton());
    await flush();
    await playerSave("To library");
    // A version of this library's own carries the destination its library projected: the player's
    // single button queues it there, and reads no further versions to do it.
    await flush();
    expect(calls.sources).toHaveLength(1);
    expect(downloadCalls[0]!.sourceId).toBe("src-ms1");
    expect(downloadCalls[0]!.media).toMatchObject({ kind: "movie", title: "One", id: "tt5000", metaType: "movie" });
    expect(onDownloadQueued).toHaveBeenCalledTimes(1);
  });

  it("pulls a file of the viewer's own library down to the device from the player, by its path", async () => {
    localCopies = () => json([{ sourceId: "local-1", kind: "library", playable: true, localPath: "Films/One.mkv", libraryName: "Films", behaviorHints: { filename: "One.mkv", videoSize: 3_000_000_000 } }]);
    const { onNotify } = await openDetail();
    await openPicker();
    await click(inDialog(".library-source-card .remote-streams button", "One.mkv")!);
    await flush();
    await click(playButton());
    await flush();
    await click(host.querySelector(".player-settings-toggle")!);
    // A file that is already here is never queued as a copy of itself, but it does reach the
    // device: the server resolves the file from its own path again.
    expect(byText(".player-action", "To library")).toBeUndefined();
    await click(byText(".player-action", "To device")!);
    expect(librarySourceCalls).toEqual([{ path: "Films/One.mkv" }]);
    expect(deviceCalls[0]!.sourceId).toBe("exact");
    expect(onNotify).toHaveBeenCalledWith("film.mp4 is downloading through the server.");
  });

  it("tags a copy from another library with its own provider, not the one the detail came from", async () => {
    libraries = [library({ provider: "emby" }), library({ id: "rlib_b", name: "Second", order: 1, provider: "jellyfin" })];
    const mine: Stream = { ...nativeVersion("ms1", "1080p", 2_000_000_000), provider: "emby", libraryName: "My library" };
    const other: Stream = { ...foreignVersion("rlib_b", "9", "msX", "Another copy", 8_000_000_000), libraryName: "Second" };
    remoteLibraryStreams = () => json({ streams: [other] });
    await openDetail({}, [mine]);
    await openPicker();
    const rows = () => [...document.querySelectorAll<HTMLElement>(".library-source-card .remote-streams button")];
    // An Emby detail offering a Jellyfin copy: each row wears the provider it really comes from.
    // The addon answer beside them keeps its own transport tag and its own name as the caption.
    expect(rows().map((row) => row.querySelector("i")!.textContent)).toEqual(["Emby", "Jellyfin", "HTTP"]);
    expect(rows().map((row) => row.querySelector("small")!.textContent)).toEqual(["Emby · My library", "Jellyfin · Second", "Torrentio"]);
  });

  it("leads the chooser with the item's own version, the viewer's copy after it", async () => {
    localCopies = () => json([{ sourceId: "local-1", kind: "library", playable: true, localPath: "Films/One.mkv", libraryName: "Films", behaviorHints: { filename: "One.mkv", videoSize: 40_000_000_000 } }]);
    await openDetail({}, [nativeVersion("ms1", "1080p", 1_000_000_000)]);
    await openPicker();
    // The item's own version is what this place is about, whatever size the copy on disk reports.
    const listed = [...document.querySelectorAll<HTMLElement>(".library-source-card .remote-streams button")];
    expect(listed.slice(0, 2).map((row) => row.textContent)).toEqual([expect.stringContaining("1080p"), expect.stringContaining("One.mkv")]);
  });

  it("hands the detail's own versions to the player's Sources, and switches at the position it holds", async () => {
    await openDetail({}, [nativeVersion("ms1", "1080p", 2_000_000_000), nativeVersion("ms2", "4K", 8_000_000_000)]);
    await openPicker();
    await closePicker();
    await click(playButton());
    await flush();
    const toggle = host.querySelector<HTMLButtonElement>(".player-sources-toggle")!;
    expect(toggle).not.toBeNull();
    await click(toggle);
    await flush();
    const rows = () => [...host.querySelectorAll<HTMLButtonElement>("#player-sources .stream-list button")];
    // The version playing leads, the rest of the detail's rows follow.
    expect(rows().map((row) => row.textContent)).toEqual([expect.stringContaining("4K"), expect.stringContaining("1080p"), expect.stringContaining("Torrentio 4K")]);
    expect(rows()[0]!.getAttribute("aria-pressed")).toBe("true");
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.currentTime = 120; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    await click(rows()[1]!);
    await flush();
    // The chosen row starts through the detail's own play path, at the position it was left at.
    expect(playbackCalls.at(-1)!.sourceId).toBe("src-ms1");
    expect(playbackCalls.at(-1)!.time).toBe(120);
    expect(host.querySelector("#player-sources")).toBeNull();
  });

  it("offers the Sources control on every play and reads the title's sources when it opens", async () => {
    // The detail's own chooser is never opened: the player still offers the title's whole set.
    await openDetail();
    addonStreams = () => json([addonRow("addon-1", "Torrentio 4K")]);
    await click(playButton());
    await flush();
    const toggle = host.querySelector<HTMLButtonElement>(".player-sources-toggle");
    expect(toggle).not.toBeNull();
    // A play that merely runs asks nothing of any group: the panel is the one intent that reads.
    expect(addonCalls.sources).toHaveLength(0);
    expect(addonCalls.streams).toHaveLength(0);
    expect(addonCalls.local).toHaveLength(0);
    expect(addonCalls.remote).toHaveLength(0);
    await click(toggle!);
    await flush();
    await flush();
    const rows = [...host.querySelectorAll("#player-sources .player-source-list button")].map((node) => node.textContent ?? "");
    expect(rows.some((text) => text.includes("Torrentio 4K"))).toBe(true);
    expect(addonCalls.sources).toHaveLength(1);
  });

  it("plays each random item with that item's own player context and starts it at zero", async () => {
    const randomItem = (id: string, title: string, imdb: string): RemoteItem => ({
      ...movie(id, title), providerIds: { imdb },
    });
    const version = (id: string, mediaSourceId: string, label: string): Stream => ({
      sourceId: `src-${mediaSourceId}`, kind: "remote", playable: true, name: label, provider: "jellyfin",
      remoteItem: { libraryId: "rlib_a", itemId: id, mediaSourceId, progressKey: `remote:${id}` },
      capabilities: { ...capabilities, downloadToLibrary: true, downloadToDevice: true },
      downloadTarget: { subfolder: "", layout: "structured", libraryId: "lib_1" },
      behaviorHints: { videoSize: 2_000_000_000 },
      subtitles: [{ subtitleId: `own-${id}`, lang: "en" }],
    });
    const one = randomItem("1", "One", "tt1");
    const two = randomItem("2", "Two", "tt2");
    const three = randomItem("3", "Three", "tt3");

    browse = () => json(page([one, two]));
    item = (url) => json({
      item: url.pathname.endsWith("/2") ? two : url.pathname.endsWith("/3") ? three : one,
      capabilities,
    });
    sources = (url) => json({
      streams: url.pathname.includes("/items/3/")
        ? [version("3", "ms3", "Three 1080p")]
        : url.pathname.includes("/items/2/")
          ? [version("2", "ms2", "Two 1080p")]
          : [version("1", "ms1", "One 1080p")],
    });
    state = (url, init) => {
      if (init?.method === "PATCH") {
        const favorite = (JSON.parse(String(init.body)) as { favorite: boolean }).favorite;
        return json({ key: "k", position: 0, duration: 0, favorite, watched: false });
      }
      return json({
        key: "k", position: url.pathname.includes("/2/") ? 720 : 0,
        duration: 3_600, favorite: url.pathname.includes("/2/"), watched: false,
      });
    };
    addonProviders = () => json([{ key: "alpha", name: "Alpha" }]);
    const randomAnswer = deferred<Response>();
    shuffleStart = () => randomAnswer.promise;
    shuffleNext = () => json({
      item: { remote: { libraryId: "rlib_a", itemId: "3" }, title: "Three" },
      hasNext: false,
      hasPrevious: true,
    });
    addonStreams = (url) => json([addonRow(
      url.pathname.includes("tt2") ? "addon-two" : "addon-three",
      url.pathname.includes("tt2") ? "Two addon" : "Three addon",
    )]);

    await render({ addons: [addonWithRule()], downloadLibraries: [saveView()] });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await untilBrowser(() => tileButtons().length === 2);
    await click(host.querySelector('button[aria-label="Play random"]')!);
    await click(tileButtons()[0]!);
    expect(host.querySelector(".remote-detail h2")!.textContent).toBe("One");
    await act(async () => { randomAnswer.resolve(json({
      id: "run-context",
      item: { remote: { libraryId: "rlib_a", itemId: "2" }, title: "Two" },
      total: 2,
      hasNext: true,
      hasPrevious: false,
      upcoming: { title: "Three" },
    })); });
    await untilBrowser(() => playbackCalls.length === 1);
    expect(playbackCalls[0]).toEqual(expect.objectContaining({ sourceId: "src-ms2", time: 0 }));
    expect(host.querySelector(".player-resumed")).toBeNull();
    await untilBrowser(() => addonCalls.subtitles.some((url) => url.pathname === "/api/subtitles/movie/tt2"));

    await click(host.querySelector(".player-sources-toggle")!);
    await untilBrowser(() => addonCalls.streams.some((url) => url.pathname === "/api/streams/movie/tt2"));
    const sourceRows = () => [...host.querySelectorAll<HTMLElement>("#player-sources .player-source-list button")]
      .map((row) => row.textContent ?? "");
    const openSettings = async () => {
      if (!host.querySelector("#player-settings")) await click(host.querySelector(".player-settings-toggle")!);
    };
    expect(sourceRows().some((row) => row.includes("Two 1080p"))).toBe(true);
    expect(sourceRows().some((row) => row.includes("Two addon"))).toBe(true);
    expect(sourceRows().some((row) => row.includes("One 1080p"))).toBe(false);

    const star = host.querySelector<HTMLButtonElement>(".player-star")!;
    expect(star.getAttribute("aria-pressed")).toBe("true");
    await click(star);
    expect(calls.stateUrls.at(-1)).toBe("/api/remote-libraries/rlib_a/items/2/state");
    expect(calls.state.at(-1)).toEqual({ method: "PATCH", body: { favorite: false } });

    await openSettings();
    expect([...host.querySelectorAll<HTMLOptionElement>("#player-settings select option")]
      .some((option) => option.textContent?.includes("English"))).toBe(true);
    await click(byText(".player-action", "To device")!);
    expect(deviceCalls[0]).toEqual(expect.objectContaining({ sourceId: "src-ms2" }));
    expect(deviceCalls[0]!.media).toMatchObject({ id: "tt2", title: "Two" });
    await click(byText(".player-action", "To library")!);
    await untilBrowser(() => downloadCalls.length === 1);
    expect(downloadCalls[0]).toEqual(expect.objectContaining({ sourceId: "src-ms2" }));
    expect(downloadCalls[0]!.media).toMatchObject({ id: "tt2", title: "Two" });

    await click(host.querySelector(".next-episode")!);
    await untilBrowser(() => playbackCalls.length === 2);
    expect(playbackCalls[1]).toEqual(expect.objectContaining({ sourceId: "src-ms3", time: 0 }));
    expect(host.querySelector(".player-resumed")).toBeNull();
    await untilBrowser(() => addonCalls.subtitles.some((url) => url.pathname === "/api/subtitles/movie/tt3"));
    await click(host.querySelector(".player-sources-toggle")!);
    await untilBrowser(() => addonCalls.streams.some((url) => url.pathname === "/api/streams/movie/tt3"));
    expect(sourceRows().some((row) => row.includes("Three 1080p"))).toBe(true);
    expect(sourceRows().some((row) => row.includes("Three addon"))).toBe(true);
    expect(sourceRows().some((row) => row.includes("Two 1080p"))).toBe(false);

    await click(host.querySelector(".player-star")!);
    expect(calls.stateUrls.at(-1)).toBe("/api/remote-libraries/rlib_a/items/3/state");
    await openSettings();
    expect([...host.querySelectorAll<HTMLOptionElement>("#player-settings select option")]
      .some((option) => option.textContent?.includes("English"))).toBe(true);
    await click(byText(".player-action", "To device")!);
    expect(deviceCalls[1]).toEqual(expect.objectContaining({ sourceId: "src-ms3" }));
    expect(deviceCalls[1]!.media).toMatchObject({ id: "tt3", title: "Three" });
    await click(byText(".player-action", "To library")!);
    await untilBrowser(() => downloadCalls.length === 2);
    expect(downloadCalls[1]).toEqual(expect.objectContaining({ sourceId: "src-ms3" }));
    expect(downloadCalls[1]!.media).toMatchObject({ id: "tt3", title: "Three" });
  });

  it("keeps the random run when its player switches source", async () => {
    const one: RemoteItem = { ...movie("1", "One"), providerIds: { imdb: "tt1" } };
    const two: RemoteItem = { ...movie("2", "Two"), providerIds: { imdb: "tt2" } };
    const three: RemoteItem = { ...movie("3", "Three"), providerIds: { imdb: "tt3" } };
    const version: Stream = {
      sourceId: "src-ms2", kind: "remote", playable: true, name: "1080p", provider: "jellyfin",
      remoteItem: { libraryId: "rlib_a", itemId: "2", mediaSourceId: "ms2", progressKey: "remote:2" },
    };
    browse = () => json(page([one, two]));
    item = (url) => json({
      item: url.pathname.endsWith("/2") ? two : url.pathname.endsWith("/3") ? three : one,
      capabilities,
    });
    sources = () => json({ streams: [version] });
    state = () => json({ key: "k", position: 0, duration: 0, favorite: false, watched: false });
    addonProviders = () => json([{ key: "alpha", name: "Alpha" }]);
    addonStreams = (url) => json([addonRow(
      url.pathname.includes("tt2") ? "addon-two" : "addon-three",
      url.pathname.includes("tt2") ? "Two addon" : "Three addon",
    )]);
    shuffleStart = () => json({
      id: "run-switch",
      item: { remote: { libraryId: "rlib_a", itemId: "2" }, title: "Two" },
      total: 2,
      hasNext: true,
      hasPrevious: false,
      upcoming: { title: "Three" },
    });
    shuffleNext = () => json({
      item: { remote: { libraryId: "rlib_a", itemId: "3" }, title: "Three" },
      hasNext: false,
      hasPrevious: true,
    });

    await render({ addons: [addonWithRule()] });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await untilBrowser(() => tileButtons().length === 2);
    await click(host.querySelector('button[aria-label="Play random"]')!);
    await untilBrowser(() => playbackCalls.length === 1);
    await click(host.querySelector(".player-sources-toggle")!);
    await untilBrowser(() => [...host.querySelectorAll<HTMLElement>("#player-sources .player-source-list button")]
      .some((row) => row.textContent?.includes("Two addon")));
    await click([...host.querySelectorAll<HTMLButtonElement>("#player-sources .player-source-list button")]
      .find((row) => row.textContent?.includes("Two addon"))!);
    await untilBrowser(() => playbackCalls.length === 2);
    expect(playbackCalls[1]).toEqual(expect.objectContaining({ sourceId: "addon-two" }));
    expect(host.querySelector<HTMLButtonElement>(".next-episode")?.title).toBe("Next episode: Three");
    expect(shuffleCalls.deleted).toEqual([]);

    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => {
      Object.defineProperty(video, "duration", { configurable: true, value: 600 });
      Object.defineProperty(video, "currentTime", { configurable: true, writable: true, value: 44 });
      video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
    });
    await click(host.querySelector(".next-episode")!);
    await untilBrowser(() => shuffleCalls.next.includes("/api/shuffle/run-switch/next"));
    await flush();
    expect(addonCalls.progress.filter((call) => call.method === "POST").map((call) => call.body))
      .toContainEqual(expect.objectContaining({ key: "movie:tt2", shuffle: true }));
    expect(shuffleCalls.deleted).toEqual([]);
  });

  it("moves a native series hand-off to the next episode's own player context", async () => {
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7" }, poster: "/show.jpg" };
    const episodeOne: RemoteItem = {
      id: "e1", name: "First", type: "episode", season: 1, episode: 1, seriesId: "show", providerIds: {},
    };
    const episodeTwo: RemoteItem = {
      id: "e2", name: "Second", type: "episode", season: 1, episode: 2, seriesId: "show", providerIds: {},
    };
    const episodeStream = (item: RemoteItem, mediaSourceId: string, label: string): Stream => ({
      sourceId: `src-${mediaSourceId}`, kind: "remote", playable: true, name: label, provider: "jellyfin",
      remoteItem: { libraryId: "rlib_a", itemId: item.id, mediaSourceId, progressKey: `remote:${item.id}` },
      capabilities: { ...capabilities, downloadToLibrary: true, downloadToDevice: true },
      downloadTarget: { subfolder: "", layout: "structured", libraryId: "lib_1" },
      behaviorHints: { videoSize: 2_000_000_000 },
      subtitles: [{ subtitleId: `own-${item.id}`, lang: "en" }],
    });

    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [episodeOne, episodeTwo] : [show]));
    item = (url) => json({
      item: url.pathname.endsWith("/e2") ? episodeTwo : url.pathname.endsWith("/e1") ? episodeOne : show,
      capabilities,
    });
    sources = (url) => json({
      streams: [url.pathname.includes("/e2/")
        ? episodeStream(episodeTwo, "ms2", "1080p")
        : episodeStream(episodeOne, "ms1", "1080p")],
    });
    state = (url, init) => {
      if (init?.method === "PATCH") {
        const favorite = (JSON.parse(String(init.body)) as { favorite: boolean }).favorite;
        return json({ key: "k", position: 0, duration: 0, favorite, watched: false });
      }
      return json({ key: "k", position: 0, duration: 0, favorite: url.pathname.includes("/e1/"), watched: false });
    };
    addonProviders = () => json([{ key: "alpha", name: "Alpha" }]);
    addonStreams = (url) => json([addonRow(
      url.pathname.includes("tt7%3A1%3A2") ? "next-addon" : "first-addon",
      url.pathname.includes("tt7%3A1%3A2") ? "Next addon" : "First addon",
    )]);

    await render({ addons: [addonWithRule()], downloadLibraries: [saveView()] });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await untilBrowser(() => host.querySelector(".episode-card")?.textContent?.includes("First") === true);
    await click(playButton());
    await untilBrowser(() => playbackCalls.length === 1);
    await untilBrowser(() => addonCalls.subtitles.some((url) => url.pathname === "/api/subtitles/series/tt7%3A1%3A1"));
    await untilBrowser(() => host.querySelector(".next-episode") !== null);

    await click(host.querySelector(".next-episode")!);
    await untilBrowser(() => playbackCalls.length === 2);
    expect(playbackCalls[1]).toEqual(expect.objectContaining({ sourceId: "src-ms2" }));
    await untilBrowser(() => addonCalls.subtitles.some((url) => url.pathname === "/api/subtitles/series/tt7%3A1%3A2"));
    await click(host.querySelector(".player-sources-toggle")!);
    await untilBrowser(() => addonCalls.streams.some((url) => url.pathname === "/api/streams/series/tt7%3A1%3A2"));
    const rows = () => [...host.querySelectorAll<HTMLElement>("#player-sources .player-source-list button")]
      .map((row) => row.textContent ?? "");
    expect(rows().some((row) => row.includes("1080p"))).toBe(true);
    expect(rows().some((row) => row.includes("Next addon"))).toBe(true);
    expect(rows().some((row) => row.includes("First addon"))).toBe(false);

    await click(host.querySelector(".player-star")!);
    expect(calls.stateUrls.at(-1)).toBe("/api/remote-libraries/rlib_a/items/e2/state");
    expect(calls.state.at(-1)).toEqual({ method: "PATCH", body: { favorite: true } });
    if (!host.querySelector("#player-settings")) await click(host.querySelector(".player-settings-toggle")!);
    await click(byText(".player-action", "To device")!);
    expect(deviceCalls.at(-1)).toEqual(expect.objectContaining({ sourceId: "src-ms2" }));
    expect(deviceCalls.at(-1)!.media).toMatchObject({ kind: "episode", season: 1, episode: 2 });
    await click(byText(".player-action", "To library")!);
    await untilBrowser(() => downloadCalls.length === 1);
    expect(downloadCalls[0]).toEqual(expect.objectContaining({ sourceId: "src-ms2" }));
    expect(downloadCalls[0]!.media).toMatchObject({ kind: "episode", season: 1, episode: 2 });

    await flush();
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => {
      Object.defineProperty(video, "duration", { configurable: true, value: 600 });
      Object.defineProperty(video, "currentTime", { configurable: true, writable: true, value: 42 });
      video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
    });
    await flush();
    await click(host.querySelector(".player-head button.icon-button")!);
    await flush();
    expect(addonCalls.progress.filter((call) => call.method === "POST").map((call) => call.body))
      .toContainEqual(expect.objectContaining({ key: "series:tt7:1:2" }));
  });

  it("hands off to the next episode's only version even when its name differs", async () => {
    // Plex, Emby and Jellyfin name a single version after the episode or its file, so no two
    // episodes share it: the next one must still play rather than close the player.
    const show: RemoteItem = { id: "show", name: "Show", type: "series", providerIds: { imdb: "tt7" } };
    const e1: RemoteItem = { id: "e1", name: "First", type: "episode", season: 1, episode: 1, seriesId: "show", providerIds: {} };
    const e2: RemoteItem = { id: "e2", name: "Second", type: "episode", season: 1, episode: 2, seriesId: "show", providerIds: {} };
    const only = (episode: RemoteItem, mediaSourceId: string): Stream => ({
      ...nativeVersion(mediaSourceId, episode.name, 100_000_000),
      remoteItem: { libraryId: "rlib_a", itemId: episode.id, mediaSourceId, progressKey: `remote:${episode.id}` },
    });
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [e1, e2] : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/e2") ? e2 : url.pathname.endsWith("/e1") ? e1 : show, capabilities });
    sources = (url) => json({ streams: [url.pathname.includes("/e2/") ? only(e2, "ms2") : only(e1, "ms1")] });
    await render({ addons: [] });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await untilBrowser(() => host.querySelector(".episode-card")?.textContent?.includes("First") === true);
    await click(playButton());
    await untilBrowser(() => playbackCalls.length === 1);
    await untilBrowser(() => host.querySelector(".next-episode") !== null);
    await click(host.querySelector(".next-episode")!);
    await untilBrowser(() => playbackCalls.length === 2);
    expect(playbackCalls[1]).toEqual(expect.objectContaining({ sourceId: "src-ms2" }));
    expect(host.querySelector(".player-overlay")).not.toBeNull();
  });

  it("opens on the source the stored record names, once the group that holds it has answered", async () => {
    const stored = { ...addonRow("addon-1", "Torrentio 4K"), stableKey: `a:${"1".repeat(24)}` };
    // The title's own row names the addon answer it was last played from.
    addonProgress = () => json({ key: "movie:tt5000", position: 600, duration: 3600, title: "One", stableKey: stored.stableKey, updatedAt: "2026-01-01T00:00:00.000Z" });
    await openDetail({}, [nativeVersion("ms1", "1080p", 2_000_000_000)]);
    addonStreams = () => json([stored]);
    await openPicker();
    await closePicker();
    await flush();
    await click(playButton());
    await flush();
    expect(playbackCalls[0]!.sourceId).toBe("addon-1");
    expect(playbackCalls[0]!.time).toBe(600);
  });

  it("shows the cast and similar titles under a series episode's picker", async () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", year: 2011, providerIds: { imdb: "tt7000" }, overview: "A long show." };
    const episode: RemoteItem = { id: "e1", name: "Pilot", type: "episode", season: 1, episode: 1, providerIds: {} };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [episode] : [show]));
    item = () => json({ item: show, capabilities });
    extrasReply = () => json({
      people: [{ name: "The Creator", role: "creator" }, { name: "Lead", role: "cast", character: "Lead", photo: "/lead.jpg" }],
      related: [{ type: "series", id: "tt8", name: "Other Show", year: "2012", poster: "/other.jpg" }],
      ageRating: "TV-MA",
      originalTitle: "Šou",
      ratings: { imdb: "8.6", tmdb: 8.1, tmdbVotes: 4500 },
      source: "tmdb",
    });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    const surface = host.querySelector(".remote-detail .library-title-detail")!;
    const facts = [...surface.querySelectorAll(".meta-line")].find((node) => node.textContent?.includes("2011"))!;
    expect(facts.textContent).toContain("2011");
    expect(facts.querySelector(".age-badge")).toBeNull();
    const ratings = surface.querySelector(".detail-ratings")!;
    // The age rating sits in the top row, right after the kind, not among the scores.
    expect(ratings.querySelector(".age-badge")).toBeNull();
    expect(host.querySelector(".library-detail-chips .title-age .age-badge")!.textContent).toBe("TV-MA");
    expect(ratings.textContent).toContain("8.6");
    expect(ratings.querySelector(".tmdb")!.textContent).toBe("TMDB");
    expect(surface.querySelector(".original-line")!.textContent).toContain("Šou");
    const picker = surface.querySelector(".catalogue-episodes")!;
    const rows = surface.querySelector(".title-extras")!;
    expect(picker.compareDocumentPosition(rows) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect([...rows.querySelectorAll(".person strong")].map((name) => name.textContent)).toEqual(["The Creator", "Lead"]);
    expect(rows.querySelector(".related strong")!.textContent).toBe("Other Show");
    expect(calls.title).toContain("/api/meta/series/tt7000");
    expect(calls.title.some((path) => path.endsWith("/extras"))).toBe(false);
  });
});

describe("RemoteLibraryBrowser moving on the server", () => {
  const may: RemoteCapabilities = { ...capabilities, rename: true, move: true };
  const named = (name: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].filter((node) => (node.getAttribute("aria-label") ?? node.textContent)?.trim() === name);
  const placements: string[] = [];
  const queue = () => { placements.length = 0; placement = (url) => {
    placements.push(url.pathname);
    return json({ name: "One", type: "movie", server: "Living room", library: "Films", paths: ["One"], folder: true, others: 0, rename: true, sees: [""] });
  }; };

  it("offers it in the menu of a title that can move, and hands the job over", async () => {
    queue();
    libraries = [library({ capabilities: may })];
    browse = () => json(page([movie("m1", "One"), movie("m2", "Two")]));
    item = (url) => json({ item: movie("m1", "One"), capabilities: url.pathname.endsWith("/m1") ? may : capabilities });
    const onNotify = vi.fn();
    const onLibraryJob = vi.fn();
    await render({ onNotify, onLibraryJob });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    const menus = () => host.querySelectorAll<HTMLButtonElement>(".browse-menu");
    await click(menus()[1]!);
    await flush();
    expect(named("Move")).toHaveLength(0);
    await click(menus()[1]!);
    await click(menus()[0]!);
    await flush();
    expect(named("Move")).toHaveLength(1);
    await click(named("Rename")[0]!);
    await flush();
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "One (1990)");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(document.querySelector('[role="dialog"] button.primary')!);
    await flush();
    expect(onLibraryJob).toHaveBeenCalledWith("job-1");
    expect(onNotify).toHaveBeenCalledWith("It is in the queue. The title may then be missing on the server for a minute or two.");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("takes the whole show from an open episode", async () => {
    queue();
    libraries = [library({ capabilities: may })];
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    const episode: RemoteItem = { id: "e1", name: "Part 1", type: "episode", season: 1, episode: 1, seriesId: "ser1", seasonId: "sea1", providerIds: {} };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [episode] : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/e1") ? episode : show, capabilities: may });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    for (let step = 0; step < 40 && named("Move")[0]?.disabled !== false; step += 1) await flush();
    await click(named("Move")[0]!);
    await flush();
    expect(placements).toEqual(["/api/remote-libraries/rlib_a/items/ser1/placement"]);
  });

  it("offers nothing in a library that is not linked", async () => {
    browse = () => json(page([movie("m1", "One")]));
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await flush();
    expect([...named("Move"), ...named("Rename")]).toHaveLength(0);
  });
});

describe("RemoteLibraryBrowser deleting on the server", () => {
  const may: RemoteCapabilities = { ...capabilities, delete: true };
  const menuTexts = () => [...document.querySelectorAll<HTMLButtonElement>("button.danger")].map((node) => node.textContent?.trim());
  const dialog = () => document.querySelector<HTMLElement>(".remote-delete-card");
  const deleteIcon = () => host.querySelector<HTMLButtonElement>('button[aria-label="Delete from the media server"]');
  const untilTrue = async (ready: () => boolean) => { for (let step = 0; step < 40 && !ready(); step += 1) await flush(); expect(ready()).toBe(true); };

  it("neither asks nor offers anything in a library that allows no changes", async () => {
    browse = () => json(page([movie("m1", "One")]));
    item = () => json({ item: movie("m1", "One"), capabilities: may });
    await openRootLibrary();
    await click(host.querySelector(".browse-menu")!);
    expect(calls.item).toHaveLength(0);
    expect(menuTexts()).toEqual([]);
    await click(tileButtons()[0]!);
    expect(host.querySelector(".library-detail-actions")).not.toBeNull();
    expect(deleteIcon()).toBeNull();
  });

  it("offers it in the menu only for an item its server would delete, and takes the tile away afterwards", async () => {
    libraries = [library({ capabilities: may })];
    browse = () => json(page([movie("m1", "One"), movie("m2", "Two")]));
    item = (url) => json({ item: movie("m1", "One"), capabilities: url.pathname.endsWith("/m1") ? may : capabilities });
    deletion = () => json({ token: "t", name: "One", type: "movie", server: "Living room", library: "Music videos", episodes: 0, versions: 1 });
    const deletes: string[] = [];
    deleteReply = (url) => { deletes.push(url.pathname); return json({ outcome: "deleted" }); };
    const onNotify = vi.fn();
    await render({ onNotify });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    const menus = () => host.querySelectorAll<HTMLButtonElement>(".browse-menu");
    await click(menus()[1]!);
    await flush();
    expect(menuTexts()).toEqual([]);
    await click(menus()[1]!);
    await click(menus()[0]!);
    await untilTrue(() => menuTexts().includes("Delete"));
    const reads = calls.browse.length;
    await click(document.querySelector("button.danger")!);
    await untilTrue(() => dialog()?.querySelector<HTMLButtonElement>("button.primary.danger")?.disabled === false);
    await click(dialog()!.querySelector("button.primary.danger")!);
    await untilTrue(() => dialog() === null);
    expect(deletes).toEqual(["/api/remote-libraries/rlib_a/items/m1/delete"]);
    expect(tileButtons()).toHaveLength(1);
    expect(host.querySelector(".browse-panel")!.textContent).not.toContain("One");
    expect(onNotify).toHaveBeenCalledWith("“One” was deleted from the server.");
    expect(calls.browse, "the listing on screen is not read again").toHaveLength(reads);
  });

  it("returns from a deleted film to its listing", async () => {
    libraries = [library({ capabilities: may })];
    browse = () => json(page([movie("m1", "One"), movie("m2", "Two")]));
    item = () => json({ item: movie("m1", "One"), capabilities: may });
    deletion = () => json({ token: "t", name: "One", type: "movie", server: "Living room", library: "Music videos", episodes: 0, versions: 1 });
    deleteReply = () => json({ outcome: "gone" });
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await untilTrue(() => deleteIcon()?.disabled === false);
    await click(deleteIcon()!);
    await untilTrue(() => dialog()?.querySelector<HTMLButtonElement>("button.primary.danger")?.disabled === false);
    await click(dialog()!.querySelector("button.primary.danger")!);
    await untilTrue(() => host.querySelector(".remote-detail") === null);
    expect(tileButtons()).toHaveLength(1);
  });

  it("reads a listing with more pages again, because its cursor counts the deleted title", async () => {
    libraries = [library({ capabilities: may })];
    let gone = false;
    browse = () => json(page(gone ? [movie("m2", "Two"), movie("m3", "Three")] : [movie("m1", "One"), movie("m2", "Two")], { cursor: gone ? "new" : "old" }));
    item = () => json({ item: movie("m1", "One"), capabilities: may });
    deletion = () => json({ token: "t", name: "One", type: "movie", server: "Living room", library: "Music videos", episodes: 0, versions: 1 });
    deleteReply = () => { gone = true; return json({ outcome: "deleted" }); };
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await untilTrue(() => deleteIcon()?.disabled === false);
    await click(deleteIcon()!);
    await untilTrue(() => dialog()?.querySelector<HTMLButtonElement>("button.primary.danger")?.disabled === false);
    const reads = calls.browse.length;
    await click(dialog()!.querySelector("button.primary.danger")!);
    await untilTrue(() => host.querySelector(".browse-panel")?.textContent?.includes("Three") === true);
    expect(calls.browse.length).toBe(reads + 1);
    expect(calls.browse.at(-1)!.searchParams.has("cursor")).toBe(false);
  });

  it("lets a show lose one episode, the season or everything, and stays on the show after an episode", async () => {
    libraries = [library({ capabilities: may })];
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: {} };
    let episodes: RemoteItem[] = [1, 2].map((episode) => ({ id: `e${episode}`, name: `Part ${episode}`, type: "episode", season: 1, episode, seriesId: "ser1", seasonId: "sea1", providerIds: {} }));
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? episodes : [show]));
    item = (url) => json({ item: url.pathname.endsWith("/ser1") ? show : episodes.find((entry) => url.pathname.endsWith(`/${entry.id}`)), capabilities: may });
    deletion = () => json({ token: "t", name: "Part 1", seriesName: "Show", type: "episode", server: "Living room", library: "Music videos", episodes: 0, versions: 1 });
    deleteReply = () => { episodes = episodes.slice(1); return json({ outcome: "deleted" }); };
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await untilTrue(() => deleteIcon()?.disabled === false && host.querySelector(".episode-card")?.textContent?.includes("Part 1") === true);
    await flush();
    await click(deleteIcon()!);
    await untilTrue(() => dialog()?.querySelector<HTMLButtonElement>("button.primary.danger")?.disabled === false);
    expect([...dialog()!.querySelectorAll("option")].map((option) => option.value)).toEqual(["e1", "sea1", "ser1"]);
    await click(dialog()!.querySelector("button.primary.danger")!);
    await untilTrue(() => host.querySelector(".episode-card")?.textContent?.includes("Part 2") === true);
    expect(host.querySelector(".library-title-detail .hero h2")!.textContent).toBe("Show");
  });
});

describe("identifying on the media server", () => {
  const can: RemoteCapabilities = { ...capabilities, identify: true, refresh: true };
  const identify = async () => {
    await click(host.querySelector('[aria-label="Identify on the media server"]')!);
    const card = document.querySelector(".remote-identify-card")!;
    await untilBrowser(() => card.querySelector(".identify-results button") !== null);
    await click(card.querySelector(".identify-results button")!);
    await click(card.querySelector("footer .primary")!);
    await untilBrowser(() => document.querySelector(".remote-identify-card") === null);
  };

  it("shows the open episode of the right show afterwards", async () => {
    let right = false;
    libraries = [library({ capabilities: can })];
    const show = (): RemoteItem => ({ id: "s1", name: right ? "Right" : "Wrong", type: "series", providerIds: { imdb: right ? "tt2" : "tt1" } });
    const pilot = (): RemoteItem => ({ id: "e1", name: right ? "Right pilot" : "Wrong pilot", type: "episode", seriesId: "s1", season: 1, episode: 1, providerIds: {} });
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? [pilot()] : [show()], { capabilities: can }));
    item = (url) => json({ item: url.pathname.endsWith("/e1") ? pilot() : show(), capabilities: can });
    match = () => { right = true; return json({ outcome: "changed", itemId: "s1", name: "Right" }); };
    await openRootLibrary();
    await click(tileButtons()[0]!);
    await untilBrowser(() => host.textContent!.includes("Wrong pilot"));
    await identify();
    await untilBrowser(() => host.querySelector(".library-title-detail")?.textContent?.includes("Right pilot") === true);
    await flush();
    expect(host.querySelector(".library-title-detail")!.textContent).not.toContain("Wrong");
  });

  it("does not let Forward bring the wrong title back", async () => {
    let right = false;
    libraries = [library({ capabilities: can })];
    const film = (): RemoteItem => ({ id: "m1", name: right ? "Right" : "Wrong", type: "movie", providerIds: {} });
    browse = () => json(page([film()], { capabilities: can }));
    item = () => json({ item: film(), capabilities: can });
    match = () => { right = true; return json({ outcome: "changed", itemId: "m1", name: "Right" }); };
    await openRootLibrary();
    await click(tileButtons()[0]!);
    const before = placesEdition();
    await identify();
    expect(placesEdition()).toBeGreaterThan(before);
    await untilBrowser(() => host.querySelector(".library-title-detail .hero h2")?.textContent === "Right");
  });
});

describe("the status of a media-server title", () => {
  const statusButton = () => host.querySelector<HTMLButtonElement>('.library-detail-chips button[aria-label="Status of this title"]');
  const choose = async (label: string) => {
    await click(statusButton()!);
    await click([...document.querySelectorAll<HTMLElement>('.title-status-menu [role="menuitemradio"]')].find((node) => node.textContent === label)!);
  };
  const reads = () => statusCalls.filter((call) => call.method === "GET").length;
  const openFirst = async (over: Parameters<typeof render>[0] = {}, child = false) => {
    await render(over, child);
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
  };
  const showFilm = (film: RemoteItem = { ...movie("m1", "One"), providerIds: { imdb: "tt5000" } }) => {
    browse = () => json(page([film]));
    item = () => json({ item: film, capabilities });
  };
  const showSeries = () => {
    const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: { imdb: "tt900" } };
    const episode = (number: number, name: string): RemoteItem =>
      ({ id: `e${number}`, name, type: "episode", season: 1, episode: number, seriesId: "ser1", providerIds: { imdb: `tt90${number}` } });
    const both = [episode(1, "Pilot"), episode(2, "Second")];
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? both : [show]));
    item = (url) => json({ item: both.find((one) => url.pathname.endsWith(`/${one.id}`)) ?? show, capabilities });
  };

  it("shows the status of a known film and keeps a chosen one under the film's name", async () => {
    showFilm();
    titleStatus = (_url, init) => json(init?.method === "PUT"
      ? { enabled: true, status: "finished", explicit: true } : { enabled: true, status: "planned", explicit: false });
    await openFirst();
    expect(statusButton()!.textContent).toBe("Planned");
    await choose("Finished");
    expect(statusCalls).toEqual([
      { method: "GET", path: "/api/title-status/movie/tt5000" },
      { method: "PUT", path: "/api/title-status/movie/tt5000", body: { status: "finished", name: "One" } },
    ]);
    expect(statusButton()!.textContent).toBe("Finished");
  });

  it("keeps one status for a show, whichever of its episodes is open", async () => {
    showSeries();
    titleStatus = () => json({ enabled: true, status: "watching", explicit: false });
    await openFirst();
    await untilBrowser(() => statusButton() && byText(".episode-list button", "Second"));
    await click(byText(".episode-list button", "Second")!);
    await flush();
    expect(statusButton()!.textContent).toBe("Watching");
    await choose("Dropped");
    expect(statusCalls).toEqual([
      { method: "GET", path: "/api/title-status/series/tt900" },
      { method: "PUT", path: "/api/title-status/series/tt900", body: { status: "dropped", name: "Show" } },
    ]);
  });

  it("asks for no status of a film nobody can name", async () => {
    showFilm({ ...movie("m1", "One"), providerIds: {} });
    await openFirst();
    expect(host.querySelector(".library-detail-chips")).not.toBeNull();
    expect(statusCalls).toEqual([]);
    expect(statusButton()).toBeNull();
  });

  it("draws nothing when the server keeps no status", async () => {
    showFilm();
    titleStatus = () => json({ enabled: false, status: null, explicit: false });
    await openFirst();
    expect(statusCalls).toHaveLength(1);
    expect(statusButton()).toBeNull();
  });

  it("offers it to a child too, as the other details do", async () => {
    showFilm();
    await openFirst({}, true);
    expect(statusButton()).not.toBeNull();
    expect(host.querySelector('.library-detail-chips button[aria-label="Add to list"]')).toBeNull();
  });

  it("reads it again after the star and after a watched mark, once each has landed", async () => {
    showFilm();
    let held: { promise: Promise<Response>; resolve: (value: Response) => void } | null = null;
    state = (_url, init) => init?.method === "PATCH" && held ? held.promise
      : json({ key: "k", position: 0, duration: 0, favorite: false, watched: false });
    await openFirst();
    expect(reads()).toBe(1);
    for (const [index, action] of [".library-detail-chips .watch-star", '.library-detail-actions button[aria-label="Mark watched"]'].entries()) {
      held = deferred<Response>();
      await click(host.querySelector(action)!);
      expect(reads()).toBe(1 + index);
      await act(async () => { held!.resolve(json({ key: "k", position: 0, duration: 0, favorite: true, watched: index === 1 })); });
      await flush();
      expect(reads()).toBe(2 + index);
    }
  });

  it("reads it again after a saved position was dropped", async () => {
    showFilm();
    sources = () => json({ streams: [{
      sourceId: "remote:ms1", kind: "remote", name: "1080p", playable: true, provider: "jellyfin", libraryId: "rlib_a", libraryName: "Music videos",
      remoteItem: { libraryId: "rlib_a", itemId: "m1", mediaSourceId: "ms1", progressKey: "jellyfin:ms1" },
    }] });
    state = (_url, init) => json({ key: "k", position: init?.method === "PATCH" ? 0 : 600, duration: 3600, favorite: false, watched: false, mediaSourceId: "ms1" });
    addonProgress = () => json({ key: "movie:tt5000", position: 600, duration: 3600, title: "One", updatedAt: "2026-01-01T00:00:00.000Z" });
    await openFirst();
    await untilBrowser(() => host.querySelector(".library-detail-progress button"));
    const before = reads();
    await click(host.querySelector(".library-detail-progress button")!);
    await flush();
    expect(reads()).toBe(before + 1);
  });

  it("reads it only once the watched mark has dropped the saved position too", async () => {
    showFilm();
    const dropped = deferred<Response>();
    forgetReply = () => dropped.promise;
    await openFirst();
    await click(host.querySelector('.library-detail-actions button[aria-label="Mark watched"]')!);
    await flush();
    expect(addonCalls.progress.at(-1)).toEqual({ method: "DELETE", path: "/api/progress/movie%3Att5000" });
    expect(reads()).toBe(1);
    await act(async () => { dropped.resolve(json({})); });
    await flush();
    expect(reads()).toBe(2);
  });

  it("reads a show's status again when a position was dropped behind the viewer who moved to another episode", async () => {
    showSeries();
    sources = (url) => {
      const itemId = url.pathname.includes("/e2/") ? "e2" : "e1";
      return json({ streams: [{
        sourceId: `remote:${itemId}`, kind: "remote", name: "1080p", playable: true, provider: "jellyfin", libraryId: "rlib_a", libraryName: "Music videos",
        remoteItem: { libraryId: "rlib_a", itemId, mediaSourceId: "ms1", progressKey: `jellyfin:${itemId}` },
      }] });
    };
    titleStatus = () => json({ enabled: true, status: "watching", explicit: false });
    const landed = deferred<Response>();
    forgetReply = () => landed.promise;
    addonProgress = (url) => url.pathname === "/api/progress" ? json([])
      : json(url.pathname.endsWith("%3A1%3A1") ? { key: "series:tt900:1:1", position: 600, duration: 3600, title: "Pilot", updatedAt: "2026-01-01T00:00:00.000Z" } : null);
    state = (_url, init) => init?.method === "PATCH" ? landed.promise.then((answer) => answer.clone())
      : json({ key: "k", position: 0, duration: 0, favorite: false, watched: false });
    await openFirst();
    await untilBrowser(() => host.querySelector(".library-detail-progress button"));
    await click(host.querySelector(".library-detail-progress button")!);
    await click(byText(".episode-list button", "Second")!);
    await flush();
    expect(reads()).toBe(1);
    await act(async () => { landed.resolve(json({ key: "k", position: 0, duration: 0, favorite: false, watched: false })); });
    await flush();
    await flush();
    expect(reads()).toBe(2);
  });

  const playFilm = async () => {
    showFilm();
    sources = () => json({ streams: [{
      sourceId: "remote:ms1", kind: "remote", name: "1080p", playable: true, provider: "jellyfin", libraryId: "rlib_a", libraryName: "Music videos",
      remoteItem: { libraryId: "rlib_a", itemId: "m1", mediaSourceId: "ms1", progressKey: "jellyfin:ms1" },
    }] });
    await openFirst();
    await click(host.querySelector(".library-detail-play button.primary")!);
    await untilBrowser(() => host.querySelector(".player-overlay video"));
    expect(reads()).toBe(1);
  };

  it("reads it again after the title was played", async () => {
    await playFilm();
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.currentTime = 120; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    await click(host.querySelector(".player-head button.icon-button")!);
    await flush();
    await untilBrowser(() => reads() > 1);
  });

  it("reads it again after a star given in the player, even when nothing was played", async () => {
    await playFilm();
    await click(host.querySelector(".player-overlay .player-star")!);
    await flush();
    expect(reads()).toBe(2);
  });
});

describe("the episode ratings of a media-server show", () => {
  const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: { imdb: "tt901" } };
  const episode = (season: number, number: number | undefined, id = `s${season}e${number}`): RemoteItem => ({
    id, name: `Part ${id}`, type: "episode", season, ...(number === undefined ? {} : { episode: number }), seriesId: "ser1", providerIds: {},
  });
  let opened: RemoteItem;
  let list: RemoteItem[];
  let seen: number[];
  beforeEach(() => {
    opened = show;
    list = [episode(1, 1), episode(1, 3), episode(1, undefined, "extra"), episode(2, 1)];
    seen = [];
    watchedTitle = () => json({
      enabled: true, type: "series", id: "tt901", episodes: seen.map((number) => ({ season: 1, episode: number, watched: true, plays: 1, source: "row" })),
    });
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? list : [opened]));
    item = (url) => json({ item: list.find((one) => url.pathname.endsWith(`/${one.id}`)) ?? opened, capabilities });
    metaReply = () => json({
      id: "tt901", type: "series", name: "Show",
      videos: [1, 2, 3].map((number) => ({ id: `tt901:1:${number}`, season: 1, episode: number, title: `Name ${number}`, released: `2026-01-0${number * 3}` })),
    });
    extrasReply = () => json({
      people: [], related: [], source: "tmdb",
      seasons: [{ season: 1, poster: "/season-1.jpg" }, { season: 2, poster: "/season-2.jpg" }],
    });
    ratingsReply = () => json({
      episodes: [1, 2, 3].map((number) => ({ episode: number, airDate: `2026-01-0${number * 3}`, rating: 7 + number / 10, votes: 50 })),
      seasonAirDates: [1, 2, 3].map((number) => ({ episode: number, airDate: `2026-01-0${number * 3}` })),
      episodeNumbers: [1, 2, 3],
    });
  });
  const open = async (over: Parameters<typeof render>[0] = {}, child = false) => {
    await render(over, child);
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await untilBrowser(() => host.querySelector(".episode-list button.selected"));
    for (let step = 0; step < 6; step += 1) await flush();
  };
  const rated = () => [...host.querySelectorAll(".episode-list button")]
    .map((row) => [row.querySelector("strong")?.textContent, row.querySelector(".episode-rating")?.textContent ?? null]);
  const card = () => host.querySelector(".episode-card-meta")?.textContent;

  it("matches the season whole, though the server holds only a part of it, and asks once", async () => {
    await open();
    expect(rated()).toEqual([["Part s1e1", "★ 7.1"], ["Part s1e3", "★ 7.3"], ["Part extra", null]]);
    expect(card()).toBe("★ 7.1");
    await click(host.querySelectorAll(".episode-list button")[1]!);
    await untilBrowser(() => card() === "★ 7.3");
    expect(calls.ratings).toEqual(["/api/meta/series/tt901/seasons/1/ratings"]);
  });

  it("keeps the rating of an episode nobody saw to itself while spoilers are hidden", async () => {
    seen = [1];
    await open({ hideSpoilers: true });
    expect(host.querySelector(".episode-list button.selected")!.textContent).toContain("Part s1e3");
    expect(rated()).toEqual([["Part s1e1", "★ 7.1"], ["Part s1e3", null], ["Part extra", null]]);
    expect(card()).toBe("");
  });

  it("asks for nothing about a show nobody can name, nor for a child", async () => {
    opened = { ...show, providerIds: {} };
    await open();
    expect(calls.ratings).toEqual([]);
    expect(host.querySelector(".season-tiles")).toBeNull();
    act(() => root.unmount());
    root = createRoot(host);
    opened = show;
    await open({}, true);
    expect(calls.ratings).toEqual([]);
    expect(host.querySelector(".season-tiles")).toBeNull();
  });

  it("asks for no ratings where the catalogue lists no episodes", async () => {
    metaReply = () => json({ id: "tt901", type: "series", name: "Show" });
    await open();
    expect(host.querySelectorAll(".season-tile")).toHaveLength(2);
    expect(calls.ratings).toEqual([]);
  });

  it("asks for no ratings of a season the catalogue does not list", async () => {
    list = [episode(2019, 1), episode(2020, 1)];
    await open();
    expect(rated()).toEqual([["Part s2019e1", null]]);
    expect(calls.ratings).toEqual([]);
  });

  it("asks nothing about one show by the seasons of another", async () => {
    const other: RemoteItem = { ...show, id: "ser2", name: "Other", providerIds: { imdb: "tt902" } };
    const later = [{ ...episode(5, 1), seriesId: "ser2" }];
    const seasons = (id: string) => (id === "tt902" ? [5] : [1, 5]).map((season) => ({ id: `${id}:${season}:1`, season, episode: 1, title: "Name" }));
    list = [episode(1, 1)];
    browse = (url) => json(page(url.searchParams.get("type") !== "episode" ? [show, other] : url.searchParams.get("parentId") === "ser2" ? later : list));
    item = (url) => json({ item: [show, other, ...list, ...later].find((one) => url.pathname.endsWith(`/${one.id}`)), capabilities });
    metaReply = (url) => { const id = url.pathname.split("/").at(-1)!; return json({ id, type: "series", name: "Show", videos: seasons(id) }); };
    await open();
    for (const tile of [1, 0]) {
      await click(host.querySelector(".library-back")!);
      await click(tileButtons()[tile]!);
      await untilBrowser(() => host.querySelector(".episode-list button.selected"));
      for (let step = 0; step < 6; step += 1) await flush();
    }
    expect(calls.ratings).toEqual(["/api/meta/series/tt901/seasons/1/ratings", "/api/meta/series/tt902/seasons/5/ratings"]);
  });

  it("draws the season tiles once the whole show is here, not page by page", async () => {
    // Six seasons a page: a part of the show would pass for a short one.
    const whole = Array.from({ length: 13 }, (_, index) => episode(index + 1, 1));
    extrasReply = () => json({ people: [], related: [], source: "tmdb", seasons: whole.map((one) => ({ season: one.season, poster: `/season-${one.season}.jpg` })) });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let total = 13;
    browse = async (url) => {
      if (url.searchParams.get("type") !== "episode") return json(page([opened]));
      if (!url.searchParams.get("cursor")) return json(page(whole.slice(0, 6), { cursor: "more", total }));
      await held;
      return json(page(whole.slice(6, total), { total }));
    };
    await open();
    expect(host.querySelectorAll(".season-select option")).toHaveLength(6);
    expect(host.querySelector(".season-tiles")).toBeNull();
    total = 12;
    release();
    await untilBrowser(() => host.querySelectorAll(".season-tile").length === 12);
  });

  it("gives no rating to an episode the server knows as another one", async () => {
    // The server numbers the season its own way: its first episode is the catalogue's third.
    list = [{ ...episode(1, 1), providerIds: { tmdb: "103" } }, { ...episode(1, 2), providerIds: { tmdb: "102" } }, episode(1, 3)];
    ratingsReply = () => json({
      episodes: [1, 2, 3].map((number) => ({ episode: number, airDate: `2026-01-0${number * 3}`, tmdbEpisodeId: 100 + number, rating: 7 + number / 10, votes: 50 })),
      seasonAirDates: [1, 2, 3].map((number) => ({ episode: number, airDate: `2026-01-0${number * 3}` })),
      episodeNumbers: [1, 2, 3],
    });
    await open();
    expect(rated()).toEqual([["Part s1e1", null], ["Part s1e2", "★ 7.2"], ["Part s1e3", "★ 7.3"]]);
    expect(card()).toBe("");
  });

  it("draws no season tiles for a show whose later pages could not be read", async () => {
    browse = (url) => {
      if (url.searchParams.get("type") !== "episode") return json(page([opened]));
      if (url.searchParams.get("cursor")) return json({ error: "The cursor is from another snapshot.", messageKey: "err.mediaServerStale" }, 409);
      return json(page([episode(1, 1), episode(2, 1)], { cursor: "more", total: 9 }));
    };
    await open();
    await untilBrowser(() => host.querySelector(".remote-error"));
    expect(host.querySelectorAll(".season-select option")).toHaveLength(2);
    expect(host.querySelector(".season-tiles")).toBeNull();
  });

  it("shows the season of the episode the show picks after one was deleted", async () => {
    const may = { ...capabilities, delete: true };
    libraries = [library({ capabilities: may })];
    list = [episode(1, 1), episode(2, 1), episode(2, 2)];
    item = (url) => json({ item: list.find((one) => url.pathname.endsWith(`/${one.id}`)) ?? opened, capabilities: may });
    deletion = () => json({ token: "t", name: "Part", type: "episode", server: "Living room", library: "Shows", episodes: 1, versions: 1 });
    deleteReply = () => { list = list.filter((one) => one.id !== "s2e1"); return json({ outcome: "deleted" }); };
    await open();
    await click(host.querySelectorAll(".season-tile")[1]!);
    const trigger = () => host.querySelector<HTMLButtonElement>('button[aria-label="Delete from the media server"]');
    await untilBrowser(() => trigger()?.disabled === false);
    await click(trigger()!);
    const confirm = () => document.querySelector<HTMLButtonElement>(".remote-delete-card button.primary.danger");
    for (let step = 0; step < 40 && confirm()?.disabled !== false; step += 1) await flush();
    await click(confirm()!);
    await untilBrowser(() => card() !== undefined && !host.textContent!.includes("Part s2e1"));
    for (let step = 0; step < 6; step += 1) await flush();
    expect(card()).toBe("★ 7.1");
    expect(host.querySelector<HTMLSelectElement>(".season-select")!.value).toBe("1");
    expect(host.querySelector(".season-tile.current")!.textContent).toBe("Season 1");
    expect(rated()).toEqual([["Part s1e1", "★ 7.1"]]);
  });

  it("never draws the episodes of one show with the ratings of the show played at random", async () => {
    const other: RemoteItem = { ...show, id: "ser2", name: "Other", providerIds: { imdb: "tt902" } };
    const theirs: RemoteItem = { ...episode(1, 1, "b1"), seriesId: "ser2" };
    list = [episode(1, 1, "a1")];
    browse = (url) => json(page(url.searchParams.get("type") !== "episode" ? [show, other] : url.searchParams.get("parentId") === "ser2" ? [theirs] : list));
    item = (url) => json({ item: [show, other, theirs, ...list].find((one) => url.pathname.endsWith(`/${one.id}`)), capabilities });
    metaReply = (url) => { const id = url.pathname.split("/").at(-1)!; return json({ id, type: "series", name: "Show", videos: [{ id: `${id}:1:1`, season: 1, episode: 1, title: "Name" }] }); };
    ratingsReply = (url) => json({
      episodes: [{ episode: 1, airDate: null, tmdbEpisodeId: 1, rating: url.pathname.includes("tt902") ? 8.2 : 7.1, votes: 50 }], seasonAirDates: [], episodeNumbers: [1],
    });
    watchedTitle = (url) => json({ enabled: true, type: "series", id: "tt901", episodes: url.search.includes("tt902") || url.pathname.includes("tt902") ? [] : [{ season: 1, episode: 1, watched: true, plays: 1, source: "row" }] });
    sources = (url) => {
      const itemId = url.pathname.split("/").at(-2)!;
      return json({ streams: [{
        sourceId: `src-${itemId}`, kind: "remote", playable: true, name: itemId, provider: "jellyfin", libraryId: "rlib_a", libraryName: "Films",
        remoteItem: { libraryId: "rlib_a", itemId, mediaSourceId: itemId, progressKey: `remote:${itemId}` },
      }] });
    };
    state = (url) => json({ key: "k", position: 0, duration: 0, favorite: false, watched: url.pathname.includes("/a1/") });
    const drawn: string[] = [];
    const watch = new MutationObserver((records) => {
      // A row drawn for one frame is only seen as it leaves.
      for (const node of records.flatMap((record) => [...record.removedNodes])) drawn.push(node.textContent ?? "");
    });
    // The other show is read first, so its facts are at hand the moment it is played.
    await render({ hideSpoilers: true });
    await click(host.querySelector(".remote-libraries button.library-open")!);
    const answer = deferred<Response>();
    shuffleStart = () => answer.promise;
    await click(tileButtons()[1]!);
    await untilBrowser(() => calls.ratings.length === 1);
    await click(host.querySelector(".library-back")!);
    await click(host.querySelector('button[aria-label="Play random"]')!);
    await click(tileButtons()[0]!);
    await untilBrowser(() => rated()[0]?.[1] === "★ 7.1");
    watch.observe(host, { childList: true, subtree: true });
    await act(async () => { answer.resolve(json({
      id: "run", item: { remote: { libraryId: "rlib_a", itemId: "b1" }, title: "Other" }, total: 1, hasNext: false, hasPrevious: false,
    })); });
    await untilBrowser(() => rated()[0]?.[0] === "Part b1");
    watch.disconnect();
    expect(rated()).toEqual([["Part b1", null]]);
    expect(drawn.some((row) => row.includes("Part a1"))).toBe(true);
    expect(drawn.filter((row) => row.includes("8.2"))).toEqual([]);
  });

  it("follows the player into the next season after a season was chosen by hand", async () => {
    list = [episode(1, 1), episode(2, 1)];
    metaReply = () => json({ id: "tt901", type: "series", name: "Show", videos: [1, 2].map((season) => ({ id: `tt901:${season}:1`, season, episode: 1, title: "Name" })) });
    ratingsReply = (url) => json({
      episodes: [{ episode: 1, airDate: null, rating: url.pathname.includes("/seasons/2/") ? 8.2 : 7.1, votes: 50 }],
      seasonAirDates: [], episodeNumbers: [1],
    });
    sources = (url) => {
      const itemId = url.pathname.split("/").at(-2)!;
      return json({ streams: [{
        sourceId: `src-${itemId}`, kind: "remote", playable: true, name: itemId, provider: "jellyfin", libraryId: "rlib_a", libraryName: "Films",
        remoteItem: { libraryId: "rlib_a", itemId, mediaSourceId: itemId, progressKey: `remote:${itemId}` },
      }] });
    };
    await open();
    await click(host.querySelectorAll(".season-tile")[1]!);
    await untilBrowser(() => card() === "★ 8.2");
    await click(host.querySelectorAll(".season-tile")[0]!);
    await untilBrowser(() => card() === "★ 7.1");
    const play = () => host.querySelector<HTMLButtonElement>(".library-detail-play button.primary");
    await untilBrowser(() => play()?.disabled === false);
    await click(play()!);
    await untilBrowser(() => host.querySelector(".next-episode"));
    await click(host.querySelector(".next-episode")!);
    await untilBrowser(() => playbackCalls.length === 2);
    await untilBrowser(() => card() === "★ 8.2");
    expect(host.querySelector<HTMLSelectElement>(".season-select")!.value).toBe("2");
    expect(rated()).toEqual([["Part s2e1", "★ 8.2"]]);
  });
});

describe("the watched episodes of a media-server show", () => {
  const show: RemoteItem = { id: "ser1", name: "Show", type: "series", providerIds: { imdb: "tt900" } };
  const episode = (season: number, number: number): RemoteItem => ({
    id: `s${season}e${number}`, name: `Part ${season}-${number}`, type: "episode", season, episode: number, seriesId: "ser1", providerIds: {},
    overview: `What happens in ${season}-${number}`,
  });
  const all = [episode(0, 1), episode(1, 1), episode(1, 2), episode(1, 3), episode(2, 1)];
  let opened: RemoteItem;
  let seen: string[];
  /** A server that keeps the marks: `seen` holds `season:episode`. */
  const answer = () => json({
    enabled: true, type: "series", id: "tt900",
    episodes: seen.map((key) => ({ season: Number(key.split(":")[0]), episode: Number(key.split(":")[1]), watched: true, plays: 1, source: "row" })),
  });
  beforeEach(() => {
    opened = show;
    seen = ["1:1"];
    watchedTitle = (_url, init) => {
      const asked = init?.method === "POST" ? JSON.parse(String(init.body)) as { scope: string; season?: number; watched: boolean } : undefined;
      if (asked?.scope === "season") seen = all.filter((one) => one.season === asked.season).map((one) => `${one.season}:${one.episode}`);
      return answer();
    };
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? all : [opened]));
    item = (url) => json({ item: all.find((one) => url.pathname.endsWith(`/${one.id}`)) ?? opened, capabilities });
    state = (url, init) => {
      const at = /items\/s(\d)e(\d)\//.exec(url.pathname);
      const key = at ? `${at[1]}:${at[2]}` : "";
      const wanted = init?.method === "PATCH" ? (JSON.parse(String(init.body)) as { watched?: boolean }).watched : undefined;
      if (wanted !== undefined) seen = wanted ? [...seen, key] : seen.filter((one) => one !== key);
      return json({ key: "k", position: 0, duration: 0, favorite: false, watched: seen.includes(key) });
    };
  });
  const open = async (over: Parameters<typeof render>[0] = {}, child = false) => {
    await render(over, child);
    await click(host.querySelector(".remote-libraries button.library-open")!);
    await click(tileButtons()[0]!);
    await flush();
    await untilBrowser(() => host.querySelector(".episode-list button.selected"));
  };
  const rows = () => [...host.querySelectorAll<HTMLElement>(".episode-list button")];
  const chosen = () => host.querySelector(".episode-list button.selected")?.textContent ?? "";
  const ticked = () => rows().filter((node) => node.querySelector(".episode-watched")).map((node) => /Part \d-\d/.exec(node.textContent ?? "")?.[0]);
  const menuButton = () => host.querySelector<HTMLButtonElement>(".episode-watched-menu");
  const pick = async (label: string) => {
    await click(menuButton()!);
    await click([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent?.includes(label))!);
    await flush();
  };
  const toggle = () => host.querySelector<HTMLButtonElement>('.library-detail-actions button[aria-label^="Mark"]')!;

  it("ticks what was seen anywhere and opens the first regular episode that was not", async () => {
    await open();
    expect(chosen()).toContain("Part 1-2");
    expect(ticked()).toEqual(["Part 1-1"]);
  });

  it("looks for the first episode nobody saw past the first page", async () => {
    seen = ["1:1", "1:2"];
    browse = (url) => url.searchParams.get("type") !== "episode" ? json(page([opened]))
      : url.searchParams.get("cursor") ? json(page(all.slice(3))) : json(page(all.slice(0, 3), { cursor: "more" }));
    await open();
    await untilBrowser(() => document.body.textContent?.includes("What happens in 1-3"));
    expect(host.textContent).toContain("What happens in 1-3");
  });

  it("marks a season through the shared history and reads back what the open episode says", async () => {
    await open();
    expect(toggle().getAttribute("aria-label")).toBe("Mark watched");
    const before = statusCalls.length;
    await pick("Mark season 1 watched");
    expect(watchedCalls.filter((call) => call.method === "POST")).toEqual([
      { method: "POST", path: "/api/watched", body: { type: "series", id: "tt900", scope: "season", season: 1, watched: true } },
    ]);
    expect(ticked()).toEqual(["Part 1-1", "Part 1-2", "Part 1-3"]);
    expect(toggle().getAttribute("aria-label")).toBe("Mark unwatched");
    expect(statusCalls.length).toBe(before + 1);
  });

  it("marks up to the open episode and the whole show", async () => {
    await open();
    await pick("Mark watched up to");
    await pick("Mark the whole series watched");
    expect(watchedCalls.filter((call) => call.method === "POST").map((call) => call.body)).toEqual([
      { type: "series", id: "tt900", scope: "upTo", season: 1, episode: 2, watched: true },
      { type: "series", id: "tt900", scope: "title", watched: true },
    ]);
  });

  it("keeps one episode's mark with its media-server item, and ticks it", async () => {
    await open();
    await click(toggle());
    await flush();
    expect(calls.state.filter((call) => call.method === "PATCH")).toEqual([{ method: "PATCH", body: { watched: true } }]);
    expect(watchedCalls.some((call) => call.method === "POST")).toBe(false);
    expect(ticked()).toEqual(["Part 1-1", "Part 1-2"]);
  });

  it("says when a mark could not be saved", async () => {
    await open();
    watchedTitle = (_url, init) => init?.method === "POST" ? json({ error: "no" }, 400) : answer();
    await pick("Mark season 1 watched");
    expect([...host.querySelectorAll('[role="alert"]')].map((node) => node.textContent)).toContain("The watched mark could not be saved.");
    expect(ticked()).toEqual(["Part 1-1"]);
  });

  it("shows the picture and the story of an episode seen elsewhere while spoilers are hidden", async () => {
    await open({ hideSpoilers: true });
    expect(rows().find((node) => node.textContent?.includes("Part 1-1"))!.textContent).toContain("What happens in 1-1");
    expect(rows().find((node) => node.textContent?.includes("Part 1-3"))!.textContent).not.toContain("What happens in 1-3");
  });

  it("reads each page of a long show once, and lists what it read on the way", async () => {
    const list = all.filter((one) => one.season);
    seen = list.map((one) => `${one.season}:${one.episode}`);
    const asked: string[] = [];
    browse = (url) => {
      if (url.searchParams.get("type") !== "episode") return json(page([opened]));
      const cursor = url.searchParams.get("cursor") ?? "0";
      asked.push(cursor);
      return json(page([list[Number(cursor)]!], { total: list.length, ...(Number(cursor) < list.length - 1 ? { cursor: String(Number(cursor) + 1) } : {}) }));
    };
    await open();
    await flush();
    expect(asked).toEqual(["0", "1", "2", "3"]);
    expect(ticked()).toEqual(["Part 1-1", "Part 1-2", "Part 1-3"]);
    expect(chosen()).toContain("Part 1-1");
  });

  it("leaves an episode without a number to its own mark", async () => {
    const special = { ...episode(1, 4), id: "s9e9", name: "Part 9-9", episode: undefined };
    const list = [all[1]!, special, all[2]!];
    seen = ["1:1", "9:9"];
    watchedTitle = () => json({ enabled: true, type: "series", id: "tt900", episodes: [{ season: 1, episode: 1, watched: true, plays: 1, source: "row" }] });
    browse = (url) => json(page(url.searchParams.get("type") === "episode" ? list : [opened]));
    item = (url) => json({ item: list.find((one) => url.pathname.endsWith(`/${one.id}`)) ?? opened, capabilities });
    await open({ hideSpoilers: true });
    expect(chosen()).toContain("Part 9-9");
    expect(toggle().getAttribute("aria-label")).toBe("Mark unwatched");
    expect(ticked()).toEqual(["Part 1-1", "Part 9-9"]);
    expect(chosen()).toContain("What happens in 1-4");
  });

  it("drops only the position when an episode is marked, not the place of the show", async () => {
    const forgotten: string[] = [];
    forgetReply = (url) => { forgotten.push(decodeURIComponent(url.pathname + url.search)); return new Response(null, { status: 204 }); };
    await open();
    await click(toggle());
    await flush();
    expect(forgotten).toEqual(["/api/progress/series:tt900:1:2?seen=1"]);
  });

  it("ticks a whole season even when an episode is toggled while it is being saved", async () => {
    await open();
    let save!: () => void;
    const saving = new Promise<void>((resolve) => { save = resolve; });
    watchedTitle = async (_url, init) => {
      if (init?.method === "POST") { await saving; seen = ["1:1", "1:2", "1:3"]; }
      return answer();
    };
    await pick("Mark season 1 watched");
    await click(toggle());
    await flush();
    expect(ticked()).toEqual(["Part 1-1", "Part 1-2"]);
    await act(async () => { save(); });
    await flush();
    expect(ticked()).toEqual(["Part 1-1", "Part 1-2", "Part 1-3"]);
  });

  it("offers it to a child too, as the catalogue does", async () => {
    await open({}, true);
    expect(menuButton()).not.toBeNull();
  });

  it("offers no menu for a show nobody can name or without a history", async () => {
    opened = { ...show, providerIds: {} };
    await open();
    expect(menuButton()).toBeNull();
    expect(watchedCalls).toEqual([]);
    expect(chosen()).toContain("Part 0-1");
    await act(async () => { root.unmount(); });
    host.replaceChildren();
    root = createRoot(host);
    opened = show;
    watchedTitle = () => json({ enabled: false });
    await open();
    expect(menuButton()).toBeNull();
    expect(ticked()).toEqual([]);
  });
});

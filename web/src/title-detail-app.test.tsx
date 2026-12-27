import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { STARTUP_GETS, startStartupGets } from "./api";
import { App } from "./App";
import { setReloadForTests } from "./app-update";
import { setChildSession } from "./child-policy";

const settingsChunk = vi.hoisted(() => {
  let resolveHeld: (() => void) | null = null;
  let held: Promise<void> | null = null;
  return {
    hold() {
      if (held) return;
      held = new Promise<void>((resolve) => { resolveHeld = resolve; });
    },
    release() {
      const resolve = resolveHeld;
      resolveHeld = null;
      held = null;
      resolve?.();
    },
    pending() {
      return held ?? Promise.resolve();
    },
  };
});

vi.mock("./SettingsPage", async () => {
  await settingsChunk.pending();
  return vi.importActual<typeof import("./SettingsPage")>("./SettingsPage");
});
import { openSettingsSection } from "./settings-sections";
import { setLocale } from "./i18n";
import { clearSeasonRatingsCache } from "./episode-ratings";
import { clearTitleEnrichment } from "./title-enrichment";
import { clearTitleExtras } from "./title-extras";
import type { Meta, SearchLocator, SearchSnapshot, Settings, TitleExtras } from "./types";
import { emptyViews } from "./views";

const settings: Settings = {
  concurrentDownloads: 1, parallelPerProvider: 1, downloadSegments: 2,
  uiLanguage: "en", audioLanguage: "en", subtitleLanguage: "en", downloadTitleLanguage: "ui",
  mergeByName: true, streamSort: "rule:balanced", trackProgress: true, showResumeRow: true,
  upNextAt: "end", skipSegmentsAuto: false,
  libraryAutoScan: true, libraryScanPauseOnDownload: false, secureMode: true, addonRefreshHours: 24,
  tileSize: "medium", catalogTileShape: "poster", libraryTileShape: "poster",
  favoritesTileShape: "poster", resumeTileShape: "poster", followingTileShape: "poster", listsTileShape: "poster",
  homeTileShape: "wide", searchTileShape: "poster", startView: "catalog", libraryShelf: "resume",
  realDebridConfigured: false, tmdbConfigured: false,
};

const heat: Meta = {
  id: "tt1", type: "movie", name: "Heat", poster: "/heat.jpg", description: "A quiet film.",
  releaseInfo: "1995", genres: ["Crime"], imdbRating: "8.6",
};
const town: Meta = { id: "tt2", type: "movie", name: "The Town", description: "Another film." };
const show: Meta = {
  id: "tt9", type: "series", name: "The Show", description: "A long show.", releaseInfo: "2011", genres: ["Drama"],
  videos: [
    { id: "tt9:1:1", season: 1, episode: 1, title: "Pilot" },
    { id: "tt9:1:2", season: 1, episode: 2, title: "Second" },
  ],
};
const plain: Meta = { id: "tt4", type: "movie", name: "Plain", description: "Nothing else like it." };
const otherFilm: Meta = { id: "tt6", type: "movie", name: "Other Film", description: "A remote cousin." };
let heatRows: TitleExtras["rows"];
/** Answers one test's own requests before the shared stub does. */
let ownReply: ((url: URL, init?: RequestInit) => Response | undefined) | null = null;
const extrasFor = (id: string) => id === "tt1" ? {
  people: [
    { name: "Michael Mann", role: "director" },
    { name: "Ada Lovelace", role: "cast", character: "Ada", photo: "/ada.jpg" },
    { name: "Brad Pitt", role: "cast", id: 287, character: "Tyler" },
  ],
  related: [{ type: "movie", id: "tt2", name: "The Town", year: "2010", poster: "/town.jpg" }],
  ageRating: "R",
  originalTitle: "Heat",
  source: "tmdb",
  ...(heatRows ? { rows: heatRows } : {}),
} : id === "tt2" ? {
  people: [{ name: "Ben Affleck", role: "cast", id: 880, character: "Doug" }],
  related: [{ type: "movie", id: "tt4", name: "Plain", year: "2012" }],
  source: "tmdb",
} : id === "tt9" ? {
  people: [{ name: "Show Runner", role: "director" }, { name: "Ada Lovelace", role: "cast", character: "Ada" }],
  related: [{ type: "movie", id: "tt4", name: "Plain", year: "2012" }],
  seasons: [{ season: 1, poster: "/season-1.jpg", episodes: 2 }],
  source: "tmdb",
} : id === "tt5000" ? {
  people: [
    { name: "Director One", role: "director" },
    { name: "Brad Pitt", role: "cast", id: 287, character: "Tyler" },
  ],
  related: [{ type: "movie", id: "tt6", name: "Other Film", poster: "/other.jpg" }],
  ageRating: "PG",
  source: "addon",
} : { people: [], related: [], source: "addon" };

const heatFile = {
  kind: "file" as const, path: "Films/Heat.mkv", label: "Heat.mkv", season: null, episode: null,
  size: 2000, modified: "2026-01-01T00:00:00Z", match: "matched" as const, titleType: "movie" as const, catalogName: "Heat",
};
const remoteCapabilities = { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false };
const jellyLibrary = {
  id: "rlib_a", connectionId: "mconn_1", remoteId: "lib1", name: "Films", type: "mixed" as const,
  enabled: true, order: 0, showOnHome: true, showInContinueWatching: true, provider: "jellyfin" as const, capabilities: remoteCapabilities,
};
const jelly = { id: "mov1", name: "Jelly Movie", type: "movie" as const, providerIds: { imdb: "tt5000" }, poster: "/jelly.jpg", year: 1999 };
const downloadJob = (status: "downloading" | "completed") => ({
  id: "job1", title: "Heat", status, target: "library", received: 10, speed: 1,
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z", pending: false, order: 0,
});

const found = (title: string, locator: SearchLocator) => ({
  cluster: {
    key: title, kind: "movie" as const, title, sourceLabels: ["Library"], hasLocal: locator.kind === "local", hasRemote: locator.kind === "remote",
    memberCount: 1, primaryMemberKey: title, memberKeys: [title], rank: 1, score: 1,
  },
  member: { memberKey: title, sourceId: "s1", sourceClass: "local" as const, sourceLabel: "Library", kind: "movie" as const, title, locator },
});
let searchFound: Array<ReturnType<typeof found>>;

const snapshot = (): SearchSnapshot => ({
  revision: 1,
  state: "complete",
  sources: [],
  clusters: searchFound.map((entry) => entry.cluster),
  unidentified: [],
  aliases: [],
  limitReached: false,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let root: Root;
let host: HTMLDivElement;
let searchEverywhere = true;
let followsShow = false;
const showFollow = {
  id: "f9", ownerUserId: "u1", type: "series", metaId: "tt9", name: "The Show", createdAt: "2024-01-01T00:00:00.000Z",
  updatedAt: "2024-01-01T00:00:00.000Z", enabled: true, revision: 1, nextCheckAt: "2024-01-02T00:00:00.000Z", failures: 0, episodeCount: 0,
  downloads: { queued: 0, waiting: 0, completed: 0, attention: 0 },
};
const newShowEpisode = { followId: "f9", type: "series", metaId: "tt9", name: "The Show", videoId: "tt9:1:2", season: 1, episode: 2, title: "Second", released: "2024-02-01T00:00:00.000Z" };
let startBodies: Array<Record<string, unknown>>;
let searchQueries: string[];
let catalogItems: Meta[];
let libraryItems: Array<typeof heatFile>;
let remoteLibraries: Array<typeof jellyLibrary>;
let downloadMode: "idle" | "downloading" | "completed" | "unauthorized";
let loginName = "bob";
let personHits: Array<{ id: number; name: string; photo?: string; knownFor: "acting" | "crew"; knownTitles: string[] }>;
let extrasCalls: string[];
let remoteStreamCalls: string[];
let watchlistItems: Array<Record<string, unknown>>;
let watchlistPosts: Array<Record<string, unknown>>;
let downloadPosts: Array<Record<string, unknown>>;
let devicePosts: Array<Record<string, unknown>>;
let progressPosts: Array<Record<string, unknown>>;
let streamCalls: URL[];
let nextLocalCopy: boolean;
let subtitleCalls: URL[];
let addonStreamReply: (url: URL) => Response | Promise<Response>;
let playbackStarts: Array<Record<string, unknown>>;
let configuredAddons: Array<Record<string, unknown>>;
let requestCounts: Map<string, number>;
let settingsGate: Promise<void> | null;
let statusGate: Promise<void> | null;
let metaGate: Promise<void> | null;
let sourcesGate: Promise<void> | null;
let subtitleGate: Promise<void> | null;
let restrictedBuild: boolean;
let startupCatalogs: Array<{ addonKey: string; addonName: string; type: string; id: string; name: string }>;
let childAccount: boolean;
let catalogsDown = false;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  clearTitleEnrichment();
  clearTitleExtras();
  clearSeasonRatingsCache();
  sessionStorage.clear();
  localStorage.clear();
  catalogsDown = false;
  ownReply = null;
  settings.startView = "catalog";
  settings.tileSize = "medium";
  followsShow = false; searchEverywhere = true;
  startBodies = [];
  searchFound = [];
  searchQueries = [];
  nextLocalCopy = false;
  catalogItems = [heat];
  libraryItems = [];
  remoteLibraries = [];
  downloadMode = "idle";
  personHits = [];
  extrasCalls = [];
  heatRows = undefined;
  remoteStreamCalls = [];
  watchlistItems = [];
  watchlistPosts = [];
  downloadPosts = [];
  devicePosts = [];
  progressPosts = [];
  streamCalls = [];
  subtitleCalls = [];
  addonStreamReply = () => json([]);
  playbackStarts = [];
  configuredAddons = [];
  requestCounts = new Map();
  settingsGate = null;
  statusGate = null;
  metaGate = null;
  sourcesGate = null;
  subtitleGate = null;
  restrictedBuild = false;
  startupCatalogs = [{ addonKey: "cinemeta", addonName: "Cinemeta", type: "movie", id: "top", name: "Top" }];
  childAccount = false;
  vi.stubGlobal("matchMedia", () => ({
    matches: false, media: "", onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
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
  Element.prototype.scrollTo = () => undefined;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://test");
    const path = url.pathname;
    const method = init?.method ?? "GET";
    requestCounts.set(path, (requestCounts.get(path) ?? 0) + 1);
    const own = ownReply?.(url, init);
    if (own) return own;
    if (path === "/api/status") {
      if (statusGate) await statusGate;
      return json({ status: "ok", version: "test", searchEverywhere, restricted: restrictedBuild });
    }
    if (path === "/api/auth/me") return json(childAccount
      ? { username: "child", role: "user", language: "en", child: true, catalogue: false, canSwitch: false }
      : { username: "alice", role: "admin", language: "en" });
    if (path === "/api/auth/login" && method === "POST") return json({ username: loginName, role: "admin", language: "en" });
    if (path === "/api/addons") return json(configuredAddons);
    if (path === "/api/searchable" || path === "/api/languages") return json([]);
    if (path === "/api/catalogs") return catalogsDown ? new Response(JSON.stringify({ error: "down" }), { status: 500, headers: { "Content-Type": "application/json" } }) : json(startupCatalogs);
    if (path === "/api/home") return json({ generatedAt: "", order: [], rows: {} });
    if (path === "/api/catalog") return json(catalogItems);
    if (path === "/api/libraries") return json([]);
    if (path === "/api/media-servers") return json({ connections: [], keyConfigured: false });
    if (path === "/api/media-servers/libraries") return json({ libraries: [] });
    if (path === "/api/views") return json(emptyViews());
    if (path === "/api/settings" && method === "PATCH") {
      Object.assign(settings, JSON.parse(String(init?.body)));
      return json(settings);
    }
    if (path === "/api/settings") {
      if (settingsGate) await settingsGate;
      return json(settings);
    }
    if (path === "/api/downloads" && method === "GET") {
      if (downloadMode === "unauthorized") return json({ error: "signed out" }, 401);
      if (downloadMode === "idle") return json({ jobs: [], halt: null, deviceTransfers: [] });
      return json({ jobs: [downloadJob(downloadMode)], halt: null, deviceTransfers: [] });
    }
    if (path === "/api/downloads" && method === "POST") {
      downloadPosts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return json({ id: "queued", status: "queued" });
    }
    if (path === "/api/device-download" && method === "POST") {
      devicePosts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return json({ url: "/api/device-download/ticket/1", filename: "episode.mkv" });
    }
    if (path === "/api/progress" && method === "POST") {
      progressPosts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(null, { status: 204 });
    }
    if (path === "/api/playback" && method === "POST") {
      playbackStarts.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return json({
        id: `play-${playbackStarts.length}`, mode: "direct", url: `/api/stream/play-${playbackStarts.length}`,
        offset: 0, duration: 600, hardware: false, acceleration: false,
        audioTracks: [], subtitleTracks: [], audioTrack: 0, subtitleTrack: null, quality: null,
      });
    }
    if (path === "/api/inspect" && method === "POST") {
      return json({ audioTracks: [], subtitleTracks: [], container: "mkv" });
    }
    if (/^\/api\/playback\/[^/]+$/.test(path) && method === "DELETE") return new Response(null, { status: 204 });
    if (path === "/api/follows") return json({ follows: followsShow ? [showFollow] : [] });
    if (path === "/api/follows/new-episodes") return json({ items: followsShow ? [newShowEpisode] : [] });
    if (path === "/api/search/state") return json({ saveHistory: false, liveSearch: false, defaultOrder: "source", recent: [] });
    if (path === "/api/search/preferences") return json({ liveSearch: false });
    if (path === "/api/source-profiles") return json({ profiles: [] });
    if (path === "/api/watchlist" && method === "POST") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      watchlistPosts.push(body);
      watchlistItems = body.favorite ? [{ key: `${body.type}:${body.id}`, ...body }] : [];
      return json(body);
    }
    if (path === "/api/watchlist") return json(watchlistItems);
    if (path === "/api/progress") return json([]);
    if (path === "/api/remote-libraries") return json({ libraries: remoteLibraries });
    if (path === "/api/remote-libraries/personal") return json({ items: [], total: 0 });
    if (/^\/api\/remote-libraries\/[^/]+\/browse$/.test(path)) {
      return json({ items: [jelly], total: 1, asOf: "2026-01-01T00:00:00Z", stale: false, capabilities: remoteCapabilities });
    }
    if (/^\/api\/remote-libraries\/[^/]+\/preview$/.test(path)) return json({ posters: [] });
    if (/^\/api\/remote-libraries\/[^/]+\/streams\/[^/]+\/[^/]+$/.test(path)) {
      remoteStreamCalls.push(path);
      return json({ streams: [{
        sourceId: "remote:ms6", kind: "remote", playable: true, name: "Jellyfin copy", provider: "jellyfin",
        libraryId: "rlib_a", libraryName: "Films", behaviorHints: { filename: "Other.Film.Jellyfin.mkv" },
        remoteItem: { libraryId: "rlib_a", itemId: "other-film", mediaSourceId: "ms6", progressKey: "jellyfin:ms6" },
      }] });
    }
    if (/^\/api\/remote-libraries\/[^/]+\/items\/[^/]+\/sources$/.test(path)) return json({ streams: [] });
    if (/^\/api\/remote-libraries\/[^/]+\/items\/[^/]+\/state$/.test(path)) {
      return json({ key: "k", position: 0, duration: 0, favorite: false, watched: false });
    }
    if (/^\/api\/remote-libraries\/[^/]+\/items\/[^/]+$/.test(path)) return json({ item: jelly, capabilities: remoteCapabilities });
    if (path === "/api/library/browse") return json({ path: "", items: libraryItems, total: libraryItems.length, pending: false });
    if (path === "/api/library/identity") return json({
      path: "Films/Heat.mkv", key: "Films/Heat.mkv", kind: "movie", file: true, label: "Heat.mkv",
      parsed: { title: "Heat", query: "Heat" }, match: "matched", bound: { type: "movie", id: "tt1", name: "Heat" },
    });
    if (path === "/api/library/source" && method === "POST") {
      return json({ sourceId: "exact", kind: "library", playable: true, behaviorHints: { filename: "Heat.mkv" } });
    }
    if (path === "/api/library/suggestions") return json({ items: [], total: 0 });
    if (path === "/api/library/ops") return json({ jobs: [] });
    if (path === "/api/library/links") return json({ links: [] });
    if (path === "/api/library/trailer") return json({ trailer: null });
    if (path === "/api/library/gallery") return json({ images: [] });
    if (path === "/api/library/scan") return json({ status: "idle", total: 0, done: 0, matched: 0, skipped: 0, failed: 0 });
    if (path === "/api/person/search") return json({ people: personHits });
    if (path.startsWith("/api/person/title/")) return json({ id: "tt2" });
    if (/^\/api\/person\/\d+$/.test(path)) {
      return json({
        id: Number(path.split("/")[3]),
        name: "Brad Pitt",
        photo: "/brad.jpg",
        knownFor: "acting",
        total: 2,
        sections: [
          { key: "acting", titles: [{ type: "movie", tmdbId: 49047, id: "tt2", name: "The Town", year: "2010", poster: "/town.jpg", role: "Doug" }] },
          { key: "crew", titles: [{ type: "movie", tmdbId: 1, id: "tt4", name: "Plain", year: "2012", role: "Director" }] },
        ],
      });
    }
    if (path.endsWith("/extras")) {
      extrasCalls.push(path);
      const id = decodeURIComponent(path.split("/")[4] ?? "");
      return json(extrasFor(id));
    }
    if (/^\/api\/meta\/series\/[^/]+\/seasons\/\d+\/ratings$/.test(path)) {
      return json({ episodes: [], seasonAirDates: [], episodeNumbers: [] });
    }
    if (path.endsWith("/film-series")) return json({ series: null });
    if (path.startsWith("/api/meta/")) {
      if (metaGate) await metaGate;
      if (path.includes("/tt2")) return json(town);
      if (path.includes("/tt9")) return json(show);
      if (path.includes("/tt4")) return json(plain);
      if (path.includes("/tt6")) return json(otherFilm);
      if (path.includes("/tt77")) return json({ ...heat, id: "tt77", videos: [{ id: "tt77:1", title: "Part one" }, { id: "tt77:2", title: "Part two" }] });
      if (path.includes("/tt5000")) return json({ id: "tt5000", type: "movie", name: "Jelly Movie", description: "On the server." });
      return json(heat);
    }
    if (path.startsWith("/api/links/")) return json({ links: [] });
    if (path.startsWith("/api/trailer/")) return json({ trailer: null });
    if (path === "/api/follows/f9/episodes") return json({ episodes: [], items: [] });
    if (path.startsWith("/api/follows/by-meta/")) return json({ follow: followsShow ? showFollow : null });
    if (path.startsWith("/api/stream-sources/")) {
      if (sourcesGate) await sourcesGate;
      return json([{ key: "alpha", name: "Alpha" }]);
    }
    if (path.startsWith("/api/streams/")) {
      streamCalls.push(url);
      if (!path.startsWith("/api/streams/series/")) return addonStreamReply(url);
      const id = decodeURIComponent(path.slice("/api/streams/series/".length));
      const episode = id.endsWith(":2") ? 2 : 1;
      return json([{
        sourceId: `episode-${episode}`, kind: "remote", playable: true, name: `Episode ${episode}`,
        addonKey: "alpha", addonName: "Alpha",
        capabilities: { ...remoteCapabilities, downloadToLibrary: true, downloadToDevice: true },
        downloadTarget: { subfolder: "", layout: "structured", libraryId: "lib-target" },
        subtitles: [{ subtitleId: `sidecar-${episode}`, lang: "en" }],
      }]);
    }
    if (path.startsWith("/api/subtitles/")) {
      subtitleCalls.push(url);
      if (subtitleGate) await subtitleGate;
      return json([{ subtitleId: `addon-${decodeURIComponent(path.split("/").pop() ?? "subtitle")}`, lang: "en", addonName: "Subtitles" }]);
    }
    if (path.startsWith("/api/local-streams/")) {
      return json(nextLocalCopy && decodeURIComponent(path).endsWith("tt9:1:2") ? [{
        sourceId: "local-two", kind: "library", playable: true, localPath: "Shows/Second.mkv",
        rules: { balanced: { profileId: "balanced", status: "meets", reasons: [], rank: [0] } },
      }] : []);
    }
    if (path === "/api/search" && method === "GET") {
      searchQueries.push(url.searchParams.get("query") ?? "");
      return json({ items: [], cursor: "", hasMore: false, sources: 0 });
    }
    if (path === "/api/search/everywhere" && method === "POST") {
      startBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return json({ id: "search_one", snapshot: snapshot() });
    }
    if (path === "/api/search/everywhere/search_one/poll") return json({ changed: false, revision: 1 });
    const memberKey = /^\/api\/search\/everywhere\/search_one\/members\/(.+)$/.exec(path)?.[1];
    if (memberKey) {
      return json({ clusterKey: "one", truncated: false, members: searchFound.filter((entry) => entry.member.memberKey === decodeURIComponent(memberKey)).map((entry) => entry.member) });
    }
    if (path.startsWith("/api/search/everywhere/")) return json({});
    return json({});
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

/** A gate a test never opens itself. It is opened after the test: `api.ts` shares an identical
 *  GET still in flight, so a request left hanging would be joined by the next test's. */
let heldReleases: Array<() => void> = [];
const held = () => new Promise<void>((resolve) => { heldReleases.push(resolve); });

afterEach(async () => {
  setChildSession(null);
  settingsChunk.release();
  for (const release of heldReleases) release();
  heldReleases = [];
  await flush();

  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((done) => setTimeout(done, 0));
  });
};

const until = async (ready: () => boolean) => {
  for (let step = 0; step < 30 && !ready(); step += 1) await flush();
  expect(ready()).toBe(true);
};

const openCatalog = async () => {
  await act(async () => { root.render(<App/>); });
  await until(() => host.querySelector(".poster-card") !== null);
};

const detailTitle = () => host.querySelector(".view-title-detail .library-title-detail h2")?.textContent ?? "";
const catalogueSection = () => host.querySelector("main > section.browse-panel");
const clickNav = async (label: string) => {
  const button = [...host.querySelectorAll<HTMLButtonElement>("nav button")].find((node) => node.getAttribute("aria-label") === label);
  expect(button).toBeTruthy();
  await act(async () => { button!.click(); });
  await flush();
};
const typeInto = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const clickNamed = async (selector: string, name: string, root: ParentNode = host) => {
  const button = [...root.querySelectorAll<HTMLButtonElement>(selector)].find((node) => node.textContent?.includes(name));
  expect(button).toBeTruthy();
  await act(async () => { button!.click(); });
};
const openHeatDetail = async () => {
  await openCatalog();
  await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });
  await until(() => host.querySelector(".detail-panel .age-badge") !== null);
  await act(async () => { host.querySelector<HTMLButtonElement>(".detail-info")!.click(); });
  await until(() => host.querySelector(".view-title-detail .person") !== null);
};
const personOnScreen = () => host.querySelector(".person-view") !== null
  && host.querySelector("main")?.classList.contains("person-open") === true;

describe("child shell", () => {
  it("starts on Home with the short navigation and none of the catalogue or download loads", async () => {
    childAccount = true;
    localStorage.setItem("start-view", "library");
    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector("aside.sidebar.sidebar-child") !== null);
    await flush();

    expect(host.querySelector("main.view-home")).not.toBeNull();
    expect([...host.querySelectorAll<HTMLButtonElement>("aside.sidebar nav button")].map((button) => button.getAttribute("aria-label")))
      .toEqual(["Home", "Library"]);
    expect(host.querySelector(".nav-more")).toBeNull();
    expect(localStorage.getItem("start-view")).toBe("library");
    for (const path of ["/api/addons", "/api/catalogs", "/api/downloads", "/api/watchlist", "/api/follows", "/api/follows/new-episodes", "/api/source-profiles", "/api/searchable", "/api/catalog", "/api/meta/movie/tt1"]) {
      expect(requestCounts.get(path) ?? 0, path).toBe(0);
    }
  });
});

describe("lazy settings navigation", () => {
  it("keeps the current page on screen until the Settings chunk loads", async () => {
    settingsChunk.hold();
    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector("main.view-catalog") !== null);
    const main = host.querySelector("main");
    await clickNav("Settings");
    expect(host.querySelector("main")).toBe(main);
    expect(main!.classList.contains("view-catalog")).toBe(true);
    expect(host.querySelector("main.view-settings")).toBeNull();
    expect(host.querySelector("#settings-tab-home")).toBeNull();
    // Another way out while the chunk is on its way wins over the navigation still waiting.
    await act(async () => { (host.querySelector("button.brand-home") as HTMLButtonElement).click(); });
    settingsChunk.release();
    for (let step = 0; step < 20; step += 1) await flush();
    expect(host.querySelector("main.view-catalog")).not.toBeNull();
    expect(host.querySelector("#settings-tab-home")).toBeNull();
    await clickNav("Settings");
    // importActual of SettingsPage is the whole settings graph. Under a full run that
    // transform takes longer than the shared 30-flush helper, so this wait has its own budget.
    const deadline = Date.now() + 8_000;
    while (host.querySelector("#settings-tab-home") === null && Date.now() < deadline) await flush();
    await until(() => host.querySelector("#settings-tab-home") !== null);
  });
});

describe("title detail from the catalogue", () => {
  it("starts a film's addon sources without waiting for subtitles", async () => {
    subtitleGate = held();
    addonStreamReply = () => json([{
      sourceId: "movie-a", kind: "remote", playable: true, name: "Movie source",
      addonKey: "alpha", addonName: "Alpha",
    }]);
    await openCatalog();
    await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });

    await until(() => streamCalls.some((url) => url.pathname === "/api/streams/movie/tt1"
      && url.searchParams.get("addon") === "alpha"));
    await until(() => [...host.querySelectorAll<HTMLElement>(".detail-panel .stream-list button")]
      .some((row) => row.textContent?.includes("Movie source") ?? false));
  });

  it("starts a film's sources before its metadata answers and asks once", async () => {
    let releaseMeta!: () => void;
    metaGate = new Promise<void>((resolve) => { releaseMeta = resolve; });
    await openCatalog();
    await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });

    await until(() => (requestCounts.get("/api/stream-sources/movie/tt1") ?? 0) > 0);
    expect(requestCounts.get("/api/stream-sources/movie/tt1")).toBe(1);
    releaseMeta();
    await flush();
    expect(requestCounts.get("/api/stream-sources/movie/tt1")).toBe(1);
  });

  it("drops the early sources of a film that turns out to come in parts and leaves the grid live", async () => {
    catalogItems = [{ ...heat, id: "tt77" }];
    let releaseMeta!: () => void;
    metaGate = new Promise<void>((resolve) => { releaseMeta = resolve; });
    sourcesGate = held();
    await openCatalog();
    await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });
    await until(() => (requestCounts.get("/api/stream-sources/movie/tt77") ?? 0) > 0);
    releaseMeta();
    await flush();
    // The parts are chosen like episodes; the early fetch must not leave the grid busy.
    expect(host.querySelector(".poster-grid")!.classList.contains("stale")).toBe(false);
    expect(host.querySelector(".poster-grid")!.getAttribute("aria-busy")).toBeNull();
    expect(streamCalls.some((url) => url.pathname === "/api/streams/movie/tt77")).toBe(false);
  });

  it("leaves the grid live when a film still loading its sources gives way to a series", async () => {
    catalogItems = [heat, show];
    sourcesGate = held();
    await openCatalog();
    await act(async () => { host.querySelectorAll<HTMLButtonElement>(".poster-card")[0]!.click(); });
    await until(() => (requestCounts.get("/api/stream-sources/movie/tt1") ?? 0) > 0);
    await act(async () => { host.querySelectorAll<HTMLButtonElement>(".poster-card")[1]!.click(); });
    await until(() => host.querySelectorAll(".detail-panel .episode-list button").length > 0);
    expect(host.querySelector(".poster-grid")!.classList.contains("stale")).toBe(false);
    expect(host.querySelector(".poster-grid")!.getAttribute("aria-busy")).toBeNull();
  });

  it("starts a film's play once its addon subtitles are in, so the session carries them", async () => {
    let releaseSubtitles!: () => void;
    subtitleGate = new Promise<void>((resolve) => { releaseSubtitles = resolve; });
    addonStreamReply = () => json([{
      sourceId: "movie-a", kind: "remote", playable: true, name: "Movie source",
      addonKey: "alpha", addonName: "Alpha",
    }]);
    await openCatalog();
    await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });
    const play = () => host.querySelector<HTMLButtonElement>(".detail-panel .actions button.primary");
    await until(() => play() !== null && !play()!.disabled);
    await act(async () => { play()!.click(); });
    await flush();
    expect(playbackStarts).toHaveLength(0);
    releaseSubtitles();
    await until(() => playbackStarts.length === 1);
    expect(playbackStarts[0]).toEqual(expect.objectContaining({ sourceId: "movie-a", subtitleIds: ["addon-tt1"] }));
  });

  it("opens Home first on a fresh visit and asks each start-up endpoint once", async () => {
    settings.startView = "home";
    let releaseSettings!: () => void;
    settingsGate = new Promise<void>((resolve) => { releaseSettings = resolve; });

    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector('nav button[aria-label="Home"].active') !== null);
    expect(host.querySelector("main.view-home")).not.toBeNull();
    expect(host.querySelector("main.view-catalog")).toBeNull();

    releaseSettings();
    await until(() => localStorage.getItem("start-view") === "home"
      && ["/api/follows", "/api/follows/new-episodes", "/api/downloads", "/api/watchlist", "/api/searchable"]
        .every((path) => requestCounts.get(path) === 1));
  });

  it("stays on the chosen start page when the list of catalogues fails to load", async () => {
    settings.startView = "home";
    catalogsDown = true;
    await act(async () => { root.render(<App/>); });
    await until(() => localStorage.getItem("start-view") !== null);
    expect(localStorage.getItem("start-view")).toBe("home");
    expect(host.querySelector("main.view-home")).not.toBeNull();
  });

  it("asks the early start-up endpoints once when main.tsx started them", async () => {
    settings.startView = "home";
    startStartupGets();

    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector('nav button[aria-label="Home"].active') !== null);
    await until(() => STARTUP_GETS.every((path) => requestCounts.get(path) === 1));

    expect(STARTUP_GETS.map((path) => requestCounts.get(path))).toEqual([1, 1, 1]);
  });

  it("draws the first frame with the remembered tile layout and keeps the server's one", async () => {
    settings.startView = "home";
    settings.tileSize = "large";
    localStorage.setItem("tile-layout", JSON.stringify({ tileSize: "small", homeTileShape: "poster", catalogTileShape: "bogus" }));
    let releaseSettings!: () => void;
    settingsGate = new Promise<void>((resolve) => { releaseSettings = resolve; });

    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector('nav button[aria-label="Home"].active') !== null);
    const shell = () => host.querySelector(".app-shell")!.className;
    // Before the settings answer: the remembered values, and the default for an invalid one.
    expect(shell()).toContain("tile-size-small");
    expect(shell()).toContain("home-shape-poster");
    expect(shell()).toContain("catalog-shape-poster");

    releaseSettings();
    await until(() => shell().includes("tile-size-large"));
    expect(shell()).toContain("home-shape-wide");
    expect(JSON.parse(localStorage.getItem("tile-layout")!)).toMatchObject({ tileSize: "large", homeTileShape: "wide" });
  });

  it("keeps Home's rows hidden in a fresh browser until the tile size is known", async () => {
    settings.startView = "home";
    let releaseSettings!: () => void;
    settingsGate = new Promise<void>((resolve) => { releaseSettings = resolve; });

    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector('nav button[aria-label="Home"].active') !== null);
    expect(host.querySelector(".app-shell")!.classList.contains("tiles-pending")).toBe(true);
    releaseSettings();
    await until(() => !host.querySelector(".app-shell")!.classList.contains("tiles-pending"));

    // The next visit knows the size and shows the rows from the first frame.
    act(() => root.unmount());
    root = createRoot(host);
    let releaseAgain!: () => void;
    settingsGate = new Promise<void>((resolve) => { releaseAgain = resolve; });
    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector('nav button[aria-label="Home"].active') !== null);
    expect(host.querySelector(".app-shell")!.classList.contains("tiles-pending")).toBe(false);
    releaseAgain();
    await flush();
  });

  it("remembers a start page chosen in Settings for the next visit", async () => {
    settings.startView = "catalog";
    await act(async () => { root.render(<App/>); });
    await until(() => localStorage.getItem("start-view") === "catalog");
    await clickNav("Settings");
    await until(() => host.querySelector("#settings-tab-general") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>("#settings-tab-general")!.click(); });
    await until(() => host.querySelector('select[aria-label="Start page"]') !== null);
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Start page"]')!;
    await act(async () => {
      select.value = "library";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await until(() => localStorage.getItem("start-view") === "library");
  });

  it("moves to the configured Library start page and remembers it", async () => {
    settings.startView = "library";
    let releaseSettings!: () => void;
    settingsGate = new Promise<void>((resolve) => { releaseSettings = resolve; });

    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector('nav button[aria-label="Home"].active') !== null);
    releaseSettings();
    await until(() => host.querySelector("main.view-library") !== null);
    expect(localStorage.getItem("start-view")).toBe("library");
  });

  it("moves to the configured clean catalogue and remembers it", async () => {
    settings.startView = "catalog";
    let releaseSettings!: () => void;
    settingsGate = new Promise<void>((resolve) => { releaseSettings = resolve; });

    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector('nav button[aria-label="Home"].active') !== null);
    releaseSettings();
    await until(() => host.querySelector(".poster-card") !== null);
    expect(host.querySelector("main.view-catalog")).not.toBeNull();
    expect(localStorage.getItem("start-view")).toBe("catalog");
  });

  it("does not move somebody who navigates before settings arrive", async () => {
    settings.startView = "library";
    let releaseSettings!: () => void;
    settingsGate = new Promise<void>((resolve) => { releaseSettings = resolve; });

    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector('nav button[aria-label="Home"].active') !== null);
    await clickNav("Catalog");
    releaseSettings();
    await flush();
    expect(host.querySelector("main.view-catalog")).not.toBeNull();
    expect(localStorage.getItem("start-view")).toBeNull();
  });

  it("keeps an install with no catalogues on the onboarding page", async () => {
    settings.startView = "home";
    startupCatalogs = [];
    let releaseSettings!: () => void;
    settingsGate = new Promise<void>((resolve) => { releaseSettings = resolve; });

    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector('nav button[aria-label="Home"].active') !== null);
    releaseSettings();
    await until(() => host.querySelector(".onboarding") !== null);
    expect(localStorage.getItem("start-view")).toBe("catalog");
  });

  it("keeps a restricted build off Home", async () => {
    settings.startView = "home";
    restrictedBuild = true;
    // A browser that last saw Home starts on it, before the build has said it is restricted.
    localStorage.setItem("start-view", "home");
    let releaseSettings!: () => void;
    settingsGate = new Promise<void>((resolve) => { releaseSettings = resolve; });
    let releaseStatus!: () => void;
    statusGate = new Promise<void>((resolve) => { releaseStatus = resolve; });

    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector(".app-shell") !== null);
    await flush();
    expect(host.querySelector("main.view-home .home-row")).toBeNull();
    expect(requestCounts.get("/api/home")).toBeUndefined();
    releaseStatus();
    releaseSettings();
    await until(() => host.querySelector("main.view-catalog") !== null);
    expect(localStorage.getItem("start-view")).toBe("catalog");
  });

  it("submits the query openSearch is given and ignores a click passed as the argument", async () => {
    await openCatalog();
    await act(async () => { host.querySelector<HTMLButtonElement>(".topbar-search")!.click(); });
    await flush();
    expect(startBodies).toEqual([]);
    expect(host.querySelector("[data-search-input]")).not.toBeNull();
  });

  it("gives the focus back to the control a title was opened from, unless something else took it", async () => {
    await openCatalog();
    await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });
    await until(() => host.querySelectorAll(".detail-info").length === 2);
    // Two controls carry the same name here, so the name alone would find the first one.
    const openers = () => [...host.querySelectorAll<HTMLButtonElement>(".detail-info")];
    const openAndLeave = async () => {
      await act(async () => { openers()[1]!.focus(); openers()[1]!.click(); });
      await until(() => host.querySelector(".view-title-detail .library-back") !== null);
      await act(async () => { (document.activeElement as HTMLElement).blur(); });
      await act(async () => { host.querySelector<HTMLButtonElement>(".view-title-detail .library-back")!.click(); });
    };
    await openAndLeave();
    await until(() => document.activeElement !== document.body);
    expect(openers().indexOf(document.activeElement as HTMLButtonElement)).toBe(1);

    const elsewhere = host.querySelector<HTMLButtonElement>("aside.sidebar nav button")!;
    await openAndLeave();
    elsewhere.focus();
    await flush();
    await flush();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("returns to the title a similar title was opened from, then searches a person", async () => {
    await openCatalog();
    await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });
    await until(() => host.querySelector(".detail-panel .age-badge")?.textContent === "R");
    const description = host.querySelector(".detail-panel .catalog-description")!;
    expect(description.textContent).toContain("A quiet film.");
    expect(description.className).toBe("catalog-description");
    await act(async () => { host.querySelector<HTMLButtonElement>(".detail-info")!.click(); });
    await until(() => host.querySelector(".view-title-detail .person") !== null);
    expect(detailTitle()).toBe("Heat");

    const scroller = host.querySelector(".view-title-detail .browse-scroll")!;
    let top = 0;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (value: number) => { top = Number(value); },
    });
    top = 320;
    await act(async () => { host.querySelector<HTMLButtonElement>(".view-title-detail .related")!.click(); });
    await until(() => detailTitle() === "The Town");
    expect(top).toBe(0);
    expect(catalogueSection()?.querySelector("[role='alert']")).toBeNull();

    await act(async () => { host.querySelector<HTMLButtonElement>(".view-title-detail .library-back")!.click(); });
    await until(() => detailTitle() === "Heat");
    expect(top).toBe(320);

    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>(".view-title-detail .person")].find((button) => button.textContent?.includes("Ada Lovelace"))!.click(); });
    await until(() => host.querySelector<HTMLInputElement>("[data-search-input]") !== null);
    expect(startBodies.map((body) => body.query)).toEqual(["Ada Lovelace"]);
    expect(host.querySelector<HTMLInputElement>("[data-search-input]")!.value).toBe("Ada Lovelace");
    expect(host.querySelector(".view-title-detail")).toBeNull();
    const notice = host.querySelector(".person-name-search")!;
    expect(notice.getAttribute("role")).toBe("note");
    expect(notice.textContent).toBe("Searched by name. This may not be everything the person made.");
  });

  it("runs the catalogue search when search everywhere is off", async () => {
    searchEverywhere = false;
    await openCatalog();
    expect(host.querySelector(".topbar-search")).toBeNull();
    await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });
    await until(() => host.querySelector(".detail-panel .age-badge") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>(".detail-info")!.click(); });
    await until(() => host.querySelector(".view-title-detail .person") !== null);
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>(".view-title-detail .person")].find((button) => button.textContent?.includes("Ada Lovelace"))!.click(); });
    await until(() => host.querySelector(".panel-head h3")?.textContent === "Search: Ada Lovelace");
    expect(host.querySelector<HTMLInputElement>(".searchbar input")!.value).toBe("Ada Lovelace");
    expect(searchQueries).toContain("Ada Lovelace");
    expect(startBodies).toEqual([]);
    expect(host.querySelector(".view-title-detail")).toBeNull();
    const notice = host.querySelector(".person-name-search")!;
    expect(notice.getAttribute("role")).toBe("note");
    expect(notice.textContent).toBe("Searched by name. This may not be everything the person made.");
  });

  it("opens the person view for a person with an id and returns to it after a title", async () => {
    await openHeatDetail();
    await clickNamed(".view-title-detail .person", "Brad Pitt");
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    expect(host.querySelector(".person-card h2")!.textContent).toBe("Brad Pitt");
    expect(personOnScreen()).toBe(true);
    expect(detailTitle()).toBe("Heat");
    const sections = [...host.querySelectorAll(".person-view section[data-section]")];
    expect(sections.map((section) => section.getAttribute("data-section"))).toEqual(["acting", "crew"]);
    expect(sections[0]!.querySelector("h3")!.textContent).toBe("Acting 1");
    expect(sections[1]!.querySelector("h3")!.textContent).toBe("Directing and writing 1");

    await clickNamed(".person-view .browse-item", "The Town");
    await until(() => detailTitle() === "The Town");
    expect(host.querySelector(".person-view")).toBeNull();

    await act(async () => { host.querySelector<HTMLButtonElement>(".view-title-detail .library-back")!.click(); });
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    expect(personOnScreen()).toBe(true);
    expect(host.querySelector(".person-card h2")!.textContent).toBe("Brad Pitt");
    expect(host.querySelector(".person-view section[data-section='acting']")).not.toBeNull();
  });

  it("restores the chosen episode and the scroll of the title a similar title was opened from", async () => {
    catalogItems = [show];
    await openCatalog();
    await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });
    await until(() => host.querySelectorAll(".detail-panel .episode-list button").length === 2);
    expect(host.querySelector(".detail-panel .episode-list .episode-rating")).toBeNull();
    expect(host.querySelector(".detail-panel .season-tiles")).toBeNull();
    await act(async () => { host.querySelector<HTMLButtonElement>(".detail-info")!.click(); });
    await until(() => host.querySelectorAll(".view-title-detail .catalogue-episodes .episode-list button").length === 2);
    const episodes = [...host.querySelectorAll<HTMLButtonElement>(".view-title-detail .catalogue-episodes .episode-list button")];
    await act(async () => { episodes[1]!.click(); });
    await until(() => host.querySelector(".view-title-detail .episode-card")?.textContent?.includes("Second") ?? false);
    await flush();

    const scroller = host.querySelector(".view-title-detail .browse-scroll")!;
    let top = 0;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (value: number) => { top = Number(value); },
    });
    top = 180;
    await act(async () => { host.querySelector<HTMLButtonElement>(".view-title-detail .related")!.click(); });
    await until(() => detailTitle() === "Plain");
    expect(catalogueSection()?.querySelector(".title-extras")).toBeNull();
    expect(catalogueSection()?.querySelector("[role='alert']")).toBeNull();

    await act(async () => { catalogueSection()!.querySelector<HTMLButtonElement>(".library-back")!.click(); });
    await until(() => detailTitle() === "The Show");
    expect(top).toBe(180);
    expect(host.querySelector(".view-title-detail .episode-card")?.textContent).toContain("Second");
  });

  it("does not let an older read of the addons put back the switch of a later change", async () => {
    const entry = (key: string, enabled: boolean) => ({
      key, role: "source", enabled, globalSearch: false,
      downloadSettings: { movie: { subfolder: "", layout: "structured" }, series: { subfolder: "", layout: "structured" } },
      manifest: { id: key, name: key, version: "1.0.0", resources: ["stream"] },
    });
    configuredAddons = [entry("alpha", true), entry("beta", true)];
    catalogItems = [show];
    await openCatalog();
    openSettingsSection("addons");
    await clickNav("Settings");
    const box = (name: string) => host.querySelector<HTMLInputElement>(`.addon-card input[aria-label*="${name}"]`);
    await until(() => box("beta") !== null);
    const base = vi.mocked(fetch).getMockImplementation()!;
    let releaseSlow: () => void = () => undefined;
    let catalogReads = 0;
    vi.mocked(fetch).mockImplementation(async (input, init) => {
      const path = new URL(String(input), "http://test").pathname;
      if (init?.method === "PATCH" && path.startsWith("/api/addons/")) {
        const key = path.split("/").at(-1);
        configuredAddons = configuredAddons.map((addon) => addon.key === key ? { ...addon, enabled: false } : addon);
        return json({});
      }
      if (path === "/api/catalogs" && (catalogReads += 1) === 1) await new Promise<void>((go) => { releaseSlow = go; });
      return base(input, init);
    });
    await act(async () => { box("alpha")!.click(); });
    await until(() => catalogReads === 1);
    await act(async () => { box("beta")!.click(); });
    await until(() => box("beta")!.checked === false);
    await act(async () => { releaseSlow(); });
    await flush();
    expect([box("alpha")!.checked, box("beta")!.checked]).toEqual([false, false]);
  });

  const advanceDetailEpisode = async () => {
    catalogItems = [show];
    configuredAddons = [{
      key: "alpha", role: "source", enabled: true, globalSearch: false,
      manifest: { id: "alpha", name: "Alpha", version: "1.0.0" },
    }];
    await openCatalog();
    await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });
    await until(() => host.querySelectorAll(".detail-panel .episode-list button").length === 2);
    await act(async () => {
      host.querySelectorAll<HTMLButtonElement>(".detail-panel .episode-list button")[0]!.click();
    });
    await until(() => host.querySelector(".detail-panel .episode-current")?.textContent?.includes("Pilot") === true);
    await act(async () => { host.querySelector<HTMLButtonElement>(".detail-info")!.click(); });
    await flush();
    expect(streamCalls.length).toBeGreaterThan(0);
    await until(() => {
      const button = host.querySelector<HTMLButtonElement>(".view-title-detail .library-detail-play button.primary");
      return button !== null && !button.disabled;
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>(".view-title-detail .library-detail-play button.primary")!.click();
    });
    await until(() => playbackStarts.length === 1);
    expect(playbackStarts[0]).toEqual(expect.objectContaining({ sourceId: "episode-1" }));
    await until(() => subtitleCalls.some((url) => url.pathname === "/api/subtitles/series/tt9%3A1%3A1"));
    await until(() => host.querySelector(".next-episode") !== null);

    await act(async () => { host.querySelector<HTMLButtonElement>(".next-episode")!.click(); });
    await until(() => playbackStarts.length === 2);
  };

  it("plays the next episode's local copy when it wins the active rule", async () => {
    nextLocalCopy = true;
    await advanceDetailEpisode();
    expect(playbackStarts[1]).toMatchObject({ sourceId: "exact" });
  });

  it("moves the shared catalogue player to the next episode's full context", async () => {
    await advanceDetailEpisode();
    expect(playbackStarts[1]).toEqual(expect.objectContaining({ sourceId: "episode-2" }));
    await until(() => subtitleCalls.some((url) => url.pathname === "/api/subtitles/series/tt9%3A1%3A2"));
    await act(async () => { host.querySelector<HTMLButtonElement>(".player-sources-toggle")!.click(); });
    await until(() => host.querySelector("#player-sources") !== null);
    const rows = [...host.querySelectorAll<HTMLElement>("#player-sources .player-source-list button")]
      .map((row) => row.textContent ?? "");
    expect(rows.some((row) => row.includes("Episode 2"))).toBe(true);
    expect(rows.some((row) => row.includes("Episode 1"))).toBe(false);

    await act(async () => { host.querySelector<HTMLButtonElement>(".player-star")!.click(); });
    await until(() => watchlistPosts.length === 1);
    expect(watchlistPosts[0]).toMatchObject({ id: "tt9", type: "series", favorite: true });

    if (!host.querySelector("#player-settings")) {
      await act(async () => { host.querySelector<HTMLButtonElement>(".player-settings-toggle")!.click(); });
    }
    const optionLabels = [...host.querySelectorAll<HTMLOptionElement>("#player-settings select option")]
      .map((option) => option.textContent ?? "");
    expect(optionLabels.some((label) => label.includes("English"))).toBe(true);
    const actions = [...host.querySelectorAll<HTMLButtonElement>(".player-action")];
    await act(async () => { actions.find((button) => button.textContent?.includes("To device"))!.click(); });
    await until(() => devicePosts.length === 1);
    expect(devicePosts[0]).toEqual(expect.objectContaining({ sourceId: "episode-2" }));
    expect(devicePosts[0]!.media).toMatchObject({ kind: "episode", season: 1, episode: 2 });
    await act(async () => {
      [...host.querySelectorAll<HTMLButtonElement>(".player-action")]
        .find((button) => button.textContent?.includes("To library"))!.click();
    });
    await until(() => downloadPosts.length === 1);
    expect(downloadPosts[0]).toEqual(expect.objectContaining({ sourceId: "episode-2" }));
    expect(downloadPosts[0]!.media).toMatchObject({ kind: "episode", season: 1, episode: 2 });
    const downloadsBeforeToggle = downloadPosts.length;
    await act(async () => { host.querySelector<HTMLButtonElement>(".player-save-split .split-button-toggle")!.click(); });
    await until(() => host.querySelector('[role="dialog"][aria-labelledby="bulk-dialog-title"]') !== null);
    expect(host.querySelector(".player-overlay")).not.toBeNull();
    expect(downloadPosts).toHaveLength(downloadsBeforeToggle);

    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => {
      Object.defineProperty(video, "duration", { configurable: true, value: 600 });
      Object.defineProperty(video, "currentTime", { configurable: true, writable: true, value: 30 });
      video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
    });
    await flush();
    await act(async () => { host.querySelector<HTMLButtonElement>(".player-head button.icon-button")!.click(); });
    await until(() => progressPosts.some((body) => body.key === "series:tt9:1:2"));
  });

  it("returns from a similar title to the local file it was opened from", async () => {
    libraryItems = [heatFile];
    await openCatalog();
    await clickNav("Library");
    await until(() => host.querySelector("[data-path='Films/Heat.mkv'] .library-open") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-path='Films/Heat.mkv'] .library-open")!.click(); });
    await until(() => host.querySelector(".library-local-detail .related") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>(".library-local-detail .related")!.click(); });
    await until(() => detailTitle() === "The Town");
    expect(host.querySelector(".library-page")?.hasAttribute("hidden")).toBe(true);
    expect(catalogueSection()?.querySelector("[role='alert']")).toBeNull();
    await act(async () => { catalogueSection()!.querySelector<HTMLButtonElement>(".library-back")!.click(); });
    await until(() => host.querySelector(".library-local-detail h2")?.textContent === "Heat");
    expect(catalogueSection()).toBeNull();
    expect(host.querySelector(".library-page")?.hasAttribute("hidden")).toBe(false);
  });

  it("returns from a similar title to the remote movie it was opened from", async () => {
    remoteLibraries = [jellyLibrary];
    await openCatalog();
    await clickNav("Library");
    await until(() => host.querySelector(".remote-libraries .library-open") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>(".remote-libraries .library-open")!.click(); });
    await until(() => host.querySelector("[data-remote-id='mov1'] .library-open") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-remote-id='mov1'] .library-open")!.click(); });
    await until(() => host.querySelector(".remote-detail .related") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>(".remote-detail .related")!.click(); });
    await until(() => detailTitle() === "Other Film");
    expect(host.querySelector(".library-page")?.hasAttribute("hidden")).toBe(true);
    expect(catalogueSection()?.querySelector(".title-extras")).toBeNull();
    await act(async () => { catalogueSection()!.querySelector<HTMLButtonElement>(".library-back")!.click(); });
    await until(() => catalogueSection() === null && host.querySelector(".remote-detail h2")?.textContent === "Jelly Movie");
    expect(host.querySelector(".library-page")?.hasAttribute("hidden")).toBe(false);
  });

  it("opens a local search result after a media-server one was left with the device's Back", async () => {
    remoteLibraries = [jellyLibrary];
    libraryItems = [heatFile];
    searchFound = [
      found("Jelly Movie", { kind: "remote", libraryId: "rlib_a", itemId: "mov1", itemType: "movie" }),
      found("Heat", { kind: "local", key: "Films/Heat.mkv", libraryId: "lib", itemKind: "file" }),
    ];
    const open = async (title: string) => {
      await until(() => host.querySelector(`[data-search-card][title="${title}"]`) !== null);
      await act(async () => { host.querySelector<HTMLButtonElement>(`[data-search-card][title="${title}"]`)!.click(); });
    };
    await openCatalog();
    await act(async () => { host.querySelector<HTMLButtonElement>(".topbar-search")!.click(); });
    await until(() => host.querySelector("main.view-search input") !== null);
    const box = host.querySelector<HTMLInputElement>("main.view-search input")!;
    await typeInto(box, "e");
    await act(async () => { box.form!.requestSubmit(); });
    await open("Jelly Movie");
    await until(() => host.querySelector(".remote-detail h2")?.textContent === "Jelly Movie");
    await act(async () => { host.querySelector<HTMLButtonElement>(".search-return")!.click(); });
    await open("Heat");
    await until(() => host.querySelector("main.view-library") !== null);
    for (let step = 0; step < 20; step += 1) await flush();
    expect(host.querySelector(".remote-detail")).toBeNull();
    expect(host.querySelector("[data-path='Films/Heat.mkv']")).not.toBeNull();
  });

  it("opens Show all from a local library detail and restores the grid and detail", async () => {
    libraryItems = [heatFile];
    catalogItems = [town, plain];
    heatRows = [{
      kind: "studio",
      name: "Example Studio",
      items: [{ type: "movie", id: "tt2", name: "The Town" }],
      more: { addon: "example-addon", type: "movie", catalog: "studio", extra: { studio: "example" } },
    }];
    await openCatalog();
    await clickNav("Library");
    await until(() => host.querySelector("[data-path='Films/Heat.mkv'] .library-open") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-path='Films/Heat.mkv'] .library-open")!.click(); });
    await until(() => host.querySelector(".library-local-detail .row-show-all") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>(".library-local-detail .row-show-all")!.click(); });
    await until(() => host.querySelector(".addon-row-view .poster-card") !== null);
    expect(host.querySelector(".addon-row-view h3")?.textContent).toBe("Studio: Example Studio");
    expect([...host.querySelectorAll(".addon-row-view .poster-card strong")].map((node) => node.textContent))
      .toEqual(["The Town", "Plain"]);

    await act(async () => { host.querySelector<HTMLButtonElement>(".addon-row-view .poster-card")!.click(); });
    await until(() => detailTitle() === "The Town");
    await act(async () => { host.querySelector<HTMLButtonElement>(".view-title-detail .library-back")!.click(); });
    await until(() => host.querySelector(".addon-row-view .poster-card") !== null);
    expect(host.querySelector("main")!.classList.contains("row-open")).toBe(true);
    await act(async () => { host.querySelector<HTMLButtonElement>(".addon-row-view .library-back")!.click(); });
    await until(() => host.querySelector(".addon-row-view") === null);
    expect(host.querySelector(".library-local-detail h2")?.textContent).toBe("Heat");
    expect(host.querySelector("main")!.classList.contains("view-library")).toBe(true);
  });

  it("lets the media server's copy lead Play for a similar title opened from a remote movie", async () => {
    remoteLibraries = [jellyLibrary];
    await openCatalog();
    await clickNav("Library");
    await until(() => host.querySelector(".remote-libraries .library-open") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>(".remote-libraries .library-open")!.click(); });
    await until(() => host.querySelector("[data-remote-id='mov1'] .library-open") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-remote-id='mov1'] .library-open")!.click(); });
    await until(() => host.querySelector(".remote-detail .related") !== null);
    expect(remoteStreamCalls).toEqual([]);
    await act(async () => { host.querySelector<HTMLButtonElement>(".remote-detail .related")!.click(); });
    await until(() => detailTitle() === "Other Film");
    await until(() => catalogueSection()?.querySelector(".detail-tech")?.textContent?.includes("Other.Film.Jellyfin.mkv") === true);
    expect(remoteStreamCalls).toEqual(["/api/remote-libraries/rlib_a/streams/movie/tt6"]);
  });

  it("leaves the media server unasked for a similar title opened from a local file", async () => {
    libraryItems = [heatFile];
    remoteLibraries = [jellyLibrary];
    await openCatalog();
    await clickNav("Library");
    await until(() => host.querySelector("[data-path='Films/Heat.mkv'] .library-open") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-path='Films/Heat.mkv'] .library-open")!.click(); });
    await until(() => host.querySelector(".library-local-detail .related") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>(".library-local-detail .related")!.click(); });
    await until(() => detailTitle() === "The Town");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
    expect(remoteStreamCalls).toEqual([]);
  });

  it("shows a success that follows an error instead of leaving the error up", async () => {
    await openHeatDetail();
    const answer = globalThis.fetch;
    let refused = false;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (!refused && init?.method === "POST" && String(input).includes("/api/watchlist")) {
        refused = true;
        return Promise.resolve(json({ error: "The disk is busy." }, 500));
      }
      return answer(input, init);
    }));
    const star = () => [...host.querySelectorAll<HTMLButtonElement>(".view-title-detail button")]
      .find((button) => /Add to favorites/.test(`${button.getAttribute("aria-label")} ${button.textContent}`))!;
    await act(async () => { star().click(); });
    await until(() => host.querySelector(".toast.error")?.textContent?.includes("The disk is busy.") ?? false);
    await act(async () => { star().click(); });
    await until(() => host.querySelector(".toast")?.textContent?.includes("Added to favorites.") ?? false);
    expect(host.querySelector(".toast.error")).toBeNull();
  });

  /** An addon whose list and whose title page name different pictures: the list has the cover, the
   *  title page a larger copy of it and a contact sheet as the backdrop. */
  const listedCover = { poster: "https://pictures.test/list-cover.webp" };
  const useListedCover = () => {
    catalogItems = [{ ...heat, ...listedCover }];
    const answer = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
      new URL(String(input), "http://test").pathname === "/api/meta/movie/tt1"
        ? Promise.resolve(json({ ...heat, poster: "https://pictures.test/title-cover.webp", background: "https://pictures.test/contact-sheet.webp" }))
        : answer(input, init)));
    addonStreamReply = () => json([{
      sourceId: "film", kind: "remote", playable: true, name: "Film", addonKey: "alpha", addonName: "Alpha",
      capabilities: { ...remoteCapabilities, downloadToLibrary: true, downloadToDevice: true },
      downloadTarget: { subfolder: "", layout: "structured", libraryId: "lib-target" },
    }]);
  };
  const saveFromDetail = async () => {
    const save = () => host.querySelector<HTMLButtonElement>(".view-title-detail .library-detail-save button");
    await until(() => save() !== null && !save()!.disabled);
    await act(async () => { save()!.click(); });
    await until(() => downloadPosts.length === 1);
    return downloadPosts[0]!.media;
  };

  it("sends the pictures the grid drew when a title opened straight in the full detail is saved", async () => {
    useListedCover();
    settings.catalogOpen = "detail";
    try {
      await openCatalog();
      await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });
      expect(await saveFromDetail()).toMatchObject({ id: "tt1", poster: listedCover.poster, background: listedCover.poster });
    } finally { delete settings.catalogOpen; }
  });

  it("says in the full detail that an addon failed, not only in the side panel", async () => {
    addonStreamReply = () => new Response("[]", { status: 200, headers: { "content-type": "application/json", "x-source-failed": "1" } });
    await openCatalog();
    await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });
    await until(() => host.querySelector(".detail-panel .no-sources button") !== null);
    await openHeatDetail();
    await until(() => host.querySelector(".view-title-detail .remote-error button") !== null);
  });

  it("keeps the grid's pictures when the full detail is opened from the side panel", async () => {
    useListedCover();
    await openHeatDetail();
    expect(await saveFromDetail()).toMatchObject({ id: "tt1", poster: listedCover.poster, background: listedCover.poster });
  });

  it("asks for extras again after a download lands in a library", async () => {
    downloadMode = "downloading";
    await openCatalog();
    await until(() => host.querySelector("button[aria-label='Downloads'] b")?.textContent === "1");
    await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });
    await until(() => host.querySelector(".detail-panel .age-badge")?.textContent === "R");
    await act(async () => { host.querySelector<HTMLButtonElement>(".detail-info")!.click(); });
    await until(() => host.querySelector(".view-title-detail .person") !== null);
    const before = extrasCalls.filter((path) => path.includes("/tt1/")).length;
    expect(before).toBeGreaterThan(0);
    downloadMode = "completed";
    await clickNav("Library");
    await until(() => host.querySelector(".toast")?.textContent?.includes("Heat is in the library.") ?? false);
    await clickNav("Catalog");
    await until(() => host.querySelector(".detail-info") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>(".detail-info")!.click(); });
    await until(() => host.querySelector(".view-title-detail .person") !== null);
    expect(extrasCalls.filter((path) => path.includes("/tt1/")).length).toBe(before + 1);
  });

  it("starts the page over when somebody else signs in after the session ran out", async () => {
    const reload = vi.fn();
    setReloadForTests(reload);
    try {
      await openCatalog();
      const signIn = async (name: string) => {
        downloadMode = "unauthorized";
        await clickNav("Library");
        await until(() => host.querySelector(".login-card") !== null);
        downloadMode = "idle";
        loginName = name;
        await typeInto(host.querySelector<HTMLInputElement>("input[autocomplete='username']")!, name);
        await typeInto(host.querySelector<HTMLInputElement>("input[type='password']")!, "secret");
        await act(async () => { host.querySelector<HTMLFormElement>(".login-card")!.requestSubmit(); });
      };
      const owner = host.querySelector<HTMLElement>(".account-trigger")!.title;
      await signIn(owner);
      await until(() => host.querySelector<HTMLElement>(".account-trigger")?.title === owner);
      expect(reload).not.toHaveBeenCalled();
      await signIn("bob");
      await until(() => reload.mock.calls.length === 1);
      expect(host.querySelector(".account-trigger")).toBeNull();
    } finally { setReloadForTests(null); }
  });
});

describe("the same series from the catalogue, from the library and from a media server", () => {
  const drama: Meta = {
    id: "tt10", type: "series", name: "Harbour", poster: "/harbour.jpg", description: "A harbour town.",
    videos: [...[1, 2, 3].map((episode) => ({
      id: `tt10:1:${episode}`, season: 1, episode, title: `Addon title ${episode}`, released: `2026-01-0${episode * 3}`,
      thumbnail: `/still-${episode}.jpg`, overview: `Addon overview ${episode}.`,
    })), { id: "tt10:2:1", season: 2, episode: 1, title: "Second year", released: "2026-06-01" }],
  };
  // Only two of the season's three episodes are on disk, one with a picture of its own.
  const files = [[1, 1], [1, 3], [2, 1]].map(([season, episode]) => ({
    kind: "file" as const, path: `Harbour/Harbour - S0${season}E0${episode} - 1080p WEB.mkv`, label: `Harbour - S0${season}E0${episode} - 1080p WEB`,
    season: season!, episode: episode!, size: 1_000 + episode!, modified: "2026-01-01T00:00:00Z", match: "matched" as const, titleType: "series" as const,
    poster: `/frame-${episode}.jpg`, ...(episode === 3 ? { wide: "/frame-wide-3.jpg" } : {}),
  }));
  const folder = {
    kind: "folder" as const, path: "Harbour", name: "Harbour", fileCount: 3, size: 3_005, match: "matched" as const, titleType: "series" as const,
  };
  // The media server holds the same episodes and calls them its own names.
  const remoteShow = { ...jelly, id: "harbour", name: "Harbour", type: "series" as const, providerIds: { imdb: "tt10" } };
  const remoteEpisodes = files.map(({ season, episode }) => ({
    id: `s${season}e${episode}`, name: `Server title ${season}-${episode}`, type: "episode" as const, season, episode, seriesId: "harbour", providerIds: {},
  }));
  const replies = (url: URL): Response | undefined => {
    const path = url.pathname;
    if (path === "/api/library/browse") {
      const items = url.searchParams.get("path") === "Harbour" ? files : [folder];
      return json({ path: url.searchParams.get("path") ?? "", items, total: items.length, pending: false });
    }
    if (path === "/api/library/identity") return json({
      path: "Harbour", key: "Harbour", kind: "series", file: false, label: "Harbour", parsed: { title: "Harbour", query: "Harbour" },
      match: "matched", bound: { type: "series", id: "tt10", name: "Harbour" },
    });
    if (path === "/api/meta/series/tt10/extras") return json({
      people: [], related: [], source: "tmdb",
      seasons: [{ season: 1, poster: "/season-1.jpg", episodes: 3 }, { season: 2, poster: "/season-2.jpg", episodes: 1 }],
    });
    if (path === "/api/meta/series/tt10/seasons/2/ratings") return json({
      episodes: [{ episode: 1, airDate: "2026-06-01", rating: 8.5, votes: 50 }],
      seasonAirDates: [{ episode: 1, airDate: "2026-06-01" }], episodeNumbers: [1],
    });
    if (/^\/api\/remote-libraries\/[^/]+\/browse$/.test(path)) {
      const items = url.searchParams.get("type") === "episode" ? remoteEpisodes : [remoteShow];
      return json({ items, total: items.length, asOf: "2026-01-01T00:00:00Z", stale: false, capabilities: remoteCapabilities });
    }
    const itemId = /^\/api\/remote-libraries\/[^/]+\/items\/([^/]+)$/.exec(path)?.[1];
    if (itemId) return json({ item: remoteEpisodes.find((item) => item.id === itemId) ?? remoteShow, capabilities: remoteCapabilities });
    if (path === "/api/meta/series/tt10/seasons/1/ratings") return json({
      episodes: [1, 2, 3].map((episode) => ({ episode, airDate: `2026-01-0${episode * 3}`, tmdbEpisodeId: episode, rating: 7 + episode / 10, votes: 50 })),
      seasonAirDates: [1, 2, 3].map((episode) => ({ episode, airDate: `2026-01-0${episode * 3}` })),
      episodeNumbers: [1, 2, 3],
      texts: [{ episode: 1, airDate: "2026-01-03", tmdbEpisodeId: 1, title: "Translated title 1", overview: "Translated overview 1." }],
    });
    if (path === "/api/meta/series/tt10") return json(drama);
    return undefined;
  };
  const picture = (scope: ParentNode, selector: string) => scope.querySelector(selector)?.getAttribute("src") ?? null;
  const text = (scope: ParentNode, selector: string) => scope.querySelector(selector)?.textContent ?? null;
  /** Everything a detail says about its episodes and its own poster. */
  const said = (detail: ParentNode) => ({
    poster: picture(detail, ".detail-poster img"),
    card: {
      title: text(detail, ".episode-card h3"), still: picture(detail, ".episode-card-still img"),
      overview: text(detail, ".episode-card-overview"), rating: text(detail, ".episode-card-meta"),
    },
    rows: Object.fromEntries([...detail.querySelectorAll(".episode-list button")].map((row) => [text(row, ".episode-row-code") ?? "", {
      title: text(row, "strong"), still: picture(row, ".episode-row-still img"),
      overview: text(row, ".episode-row-overview"), rating: text(row, ".episode-rating"),
    }])),
    seasons: [...detail.querySelectorAll(".season-tile")].map((tile) => [tile.textContent, picture(tile, "img"), tile.getAttribute("aria-selected")]),
  });

  /** The library loads behind a short delay, so this waits for time to pass, not for a count of turns. */
  const settled = (check: () => void) => vi.waitFor(async () => { await flush(); check(); }, { timeout: 5_000 });

  it("says the same about every episode the library holds", async () => {
    ownReply = replies;
    catalogItems = [drama];
    await openCatalog();
    await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });
    await settled(() => expect(host.querySelector(".detail-panel .detail-info")).not.toBeNull());
    await act(async () => { host.querySelector<HTMLButtonElement>(".detail-info")!.click(); });
    await settled(() => expect(host.querySelectorAll(".view-title-detail .episode-rating")).toHaveLength(3));
    const catalogue = said(host.querySelector(".view-title-detail")!);
    expect(catalogue.card).toEqual({
      title: "01×01 Translated title 1", still: "/still-1.jpg", overview: "Translated overview 1.", rating: "★ 7.1",
    });
    expect(catalogue.poster).toBe("/harbour.jpg");
    expect(catalogue.seasons).toEqual([["Season 1", "/season-1.jpg", "true"], ["Season 2", "/season-2.jpg", "false"]]);

    await act(async () => { catalogueSection()!.querySelector<HTMLButtonElement>(".library-back")!.click(); });
    await clickNav("Library");
    await settled(() => expect(host.querySelector("[data-path='Harbour'] .library-open")).not.toBeNull());
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-path='Harbour'] .library-open")!.click(); });
    await settled(() => expect(host.querySelectorAll(".library-local-detail .episode-list button")).toHaveLength(2));
    const { "01×02": _missing, ...held } = catalogue.rows;
    await settled(() => expect(said(host.querySelector(".library-local-detail")!)).toEqual({ ...catalogue, rows: held }));
  });

  it("shows the season tiles of the library though the catalogue's episodes cannot be read", async () => {
    ownReply = (url) => url.pathname === "/api/meta/series/tt10" ? json({ error: "down" }, 503) : replies(url);
    await openCatalog();
    await clickNav("Library");
    await settled(() => expect(host.querySelector("[data-path='Harbour'] .library-open")).not.toBeNull());
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-path='Harbour'] .library-open")!.click(); });
    await settled(() => expect(said(host.querySelector(".library-local-detail")!).seasons)
      .toEqual([["Season 1", "/season-1.jpg", "true"], ["Season 2", "/season-2.jpg", "false"]]));
  });

  it("rates the episodes of a media server and shows its seasons as the catalogue does", async () => {
    ownReply = replies;
    remoteLibraries = [jellyLibrary];
    await openCatalog();
    await clickNav("Library");
    await settled(() => expect(host.querySelector(".remote-libraries .library-open")).not.toBeNull());
    await act(async () => { host.querySelector<HTMLButtonElement>(".remote-libraries .library-open")!.click(); });
    await settled(() => expect(host.querySelector("[data-remote-id] .library-open")).not.toBeNull());
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-remote-id] .library-open")!.click(); });
    const detail = () => said(host.querySelector(".remote-detail")!);
    const ratings = () => Object.fromEntries(Object.entries(detail().rows).map(([code, row]) => [code, row.rating]));
    await settled(() => expect(ratings()).toEqual({ "01×01": "★ 7.1", "01×03": "★ 7.3" }));
    expect(detail().card).toMatchObject({ title: "01×01 Server title 1-1", rating: "★ 7.1" });
    expect(detail().seasons).toEqual([["Season 1", "/season-1.jpg", "true"], ["Season 2", "/season-2.jpg", "false"]]);

    await act(async () => { host.querySelectorAll<HTMLButtonElement>(".remote-detail .season-tile")[1]!.click(); });
    await settled(() => expect(ratings()).toEqual({ "02×01": "★ 8.5" }));
    expect(detail().card).toMatchObject({ title: "02×01 Server title 2-1", rating: "★ 8.5" });
    expect(detail().seasons.map((tile) => tile[2])).toEqual(["false", "true"]);
  });

  it("keeps the season tiles and the focus when a season of the library is chosen", async () => {
    ownReply = replies;
    await openCatalog();
    await clickNav("Library");
    await settled(() => expect(host.querySelector("[data-path='Harbour'] .library-open")).not.toBeNull());
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-path='Harbour'] .library-open")!.click(); });
    const tiles = () => [...host.querySelectorAll<HTMLButtonElement>(".library-local-detail .season-tile")];
    await settled(() => expect(tiles()).toHaveLength(2));
    const strip = () => host.querySelector<HTMLElement>(".library-local-detail .season-tiles")!;
    strip().scrollLeft = 40;
    await act(async () => { tiles()[1]!.focus(); tiles()[1]!.click(); });
    // The detail starts anew on the other episode; the tiles are there from its first frame.
    expect(tiles().map((tile) => tile.getAttribute("aria-selected"))).toEqual(["false", "true"]);
    expect(document.activeElement).toBe(tiles()[1]);
    expect(strip().scrollLeft).toBe(40);
    await settled(() => expect(said(host.querySelector(".library-local-detail")!).rows["02×01"]?.rating).toBe("★ 8.5"));
  });

  it("downloads the missing episodes from an own-library show into its own folder", async () => {
    const showPath = "lib_a/Harbour (2020)";
    const ownFiles = files.map((entry) => ({ ...entry, path: entry.path.replace(/^Harbour\//, `${showPath}/`) }));
    const ownFolder = { ...folder, path: showPath, name: "Harbour (2020)" };
    const library = {
      id: "lib_a", name: "Series", type: "series", enabled: true, order: 0, addedAt: "2026-01-01T00:00:00.000Z",
      writeArtwork: false, autoScanMetadata: true, unreachable: false, readOnly: false, writable: true,
      defaultMovie: false, defaultSeries: true, titles: 1, files: 3, bytes: 3, rights: { editMetadata: false, manageFiles: false },
    };
    const profile = {
      id: "balanced", nameKey: "rules.preset.balanced", template: "rules", revision: 3, operations: ["downloadToLibrary"],
      sizeLimits: { episodeBytes: 4_000_000_000 },
      policy: {
        schemaVersion: 1, scope: { mode: "allAvailable" },
        constraints: {
          sourceKinds: ["localFile", "mediaServerOriginal", "http", "torrent"],
          audio: { mode: "preferred", preferred: { preference: "audio" } },
          subtitles: { mode: "optional", preferred: { preference: "subtitle" } },
          heightPixels: { min: 720, max: 1080 }, bytes: { max: 4_000_000_000 },
        },
        criteria: [{ kind: "audioTier" }, { kind: "providerOrder", from: "viewer" }],
        nextEpisode: "profile", existingLocalCopy: "meetsRequirements",
      },
    };
    const prepared: Array<Record<string, unknown>> = [];
    ownReply = (url, init) => {
      const path = url.pathname;
      if (path === "/api/libraries") return json([library]);
      if (path === "/api/source-profiles") return json({ profiles: [profile] });
      if (path === "/api/library/browse") {
        const asked = url.searchParams.get("path") ?? "";
        const items = asked === showPath ? ownFiles : [ownFolder];
        return json({ path: asked, items, total: items.length, pending: false });
      }
      if (path === "/api/library/folders") return json({ path: url.searchParams.get("path") ?? "", folders: [] });
      if (path === "/api/library/source") {
        return json({ sourceId: `exact:${ownFiles[0]!.path}`, kind: "library", playable: true, behaviorHints: { filename: ownFiles[0]!.label } });
      }
      if (path === "/api/library/identity") {
        const asked = url.searchParams.get("path") ?? showPath;
        return json({
          path: asked, key: showPath, kind: "series", file: ownFiles.some((entry) => entry.path === asked), label: asked.split("/").at(-1),
          parsed: { title: "Harbour", query: "Harbour" }, match: "matched",
          bound: { type: "series", id: "tt10", name: "Harbour" },
        });
      }
      if (path === "/api/downloads/bulk/prepare" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as {
          title: string; origin: { episodes: Array<Record<string, unknown>> };
        };
        prepared.push(body);
        return json({
          origin: "catalogue", series: { title: body.title, catalogueId: "tt10" },
          target: { libraryId: "lib_a", libraryName: "Series" },
          episodes: body.origin.episodes.map((episode) => ({ ...episode, status: "ready" })),
          listing: { complete: true },
        });
      }
      return replies(url);
    };

    await openCatalog();
    await clickNav("Library");
    await settled(() => expect(host.querySelector(`[data-path='${showPath}'] .library-open`)).not.toBeNull());
    await act(async () => { host.querySelector<HTMLButtonElement>(`[data-path='${showPath}'] .library-open`)!.click(); });
    await settled(() => expect(host.querySelectorAll(".library-local-detail .episode-bulk")).toHaveLength(2));
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".library-local-detail .episode-bulk")];
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(["Season 1", "Whole series"]);
    await act(async () => { buttons[1]!.click(); });
    await settled(() => expect(prepared).toHaveLength(1));

    expect(prepared[0]).toMatchObject({
      title: "Harbour (2020)",
      target: { libraryId: "lib_a", subfolder: "Harbour (2020)", layout: "structured" },
      origin: {
        kind: "catalogue",
        media: expect.objectContaining({ id: "tt10", metaType: "series" }),
        episodes: expect.arrayContaining([
          expect.objectContaining({ id: "tt10:1:2", season: 1, episode: 2 }),
        ]),
      },
    });
    await settled(() => expect(host.querySelector(".series-bulk-count")?.textContent)
      .toBe("1 episode ready · 3 already in the library"));
  });
});

describe("the title's own actions, wherever it was opened from", () => {
  /** Every action of the whole title in the detail's top row and above its episodes, by its accessible name. */
  const actions = (detail: ParentNode) => [...detail.querySelectorAll<HTMLElement>(".library-detail-chips .title-action, .library-detail-chips .follow-chip, .episode-watched-menu")]
    .map((node) => node.getAttribute("aria-label")).sort();
  const remoteItems = {
    film: { ...jelly, id: "film", name: "Heat", providerIds: { imdb: "tt1" } },
    show: { ...jelly, id: "show", name: "The Show", type: "series" as const, providerIds: { imdb: "tt9" } },
    pilot: { ...jelly, id: "pilot", name: "Pilot", type: "episode" as const, season: 1, episode: 1, seriesId: "show", providerIds: {} },
  };
  const showFile = {
    kind: "file" as const, path: "Show/Show - S01E01.mkv", label: "Show - S01E01.mkv", season: 1, episode: 1,
    size: 2_000, modified: "2026-01-01T00:00:00Z", match: "matched" as const, titleType: "series" as const, titleId: "tt9",
  };
  const showFolder = {
    kind: "folder" as const, path: "Show", name: "The Show", fileCount: 1, size: 2_000, match: "matched" as const, titleType: "series" as const, titleId: "tt9",
  };
  const replies = (kind: "film" | "show") => (url: URL): Response | undefined => {
    const path = url.pathname;
    if (path.startsWith("/api/title-status/")) return json({ enabled: true, status: "planned", explicit: true });
    if (path.startsWith("/api/watched/title/series/")) return json({ enabled: true, type: "series", id: "tt9", episodes: [] });
    if (path.startsWith("/api/title-rating/")) return json({ enabled: true, rating: null });
    if (path.startsWith("/api/trailer/") || path === "/api/library/trailer") return json({ trailer: { youtubeId: "abcdefghijk", provider: "tmdb" } });
    if (path === "/api/library/browse" && kind === "show") {
      const items = url.searchParams.get("path") === "Show" ? [showFile] : [showFolder];
      return json({ path: url.searchParams.get("path") ?? "", items, total: 1, pending: false });
    }
    if (path === "/api/library/identity" && kind === "show") return json({
      path: "Show", key: "Show", kind: "series", file: false, label: "Show", parsed: { title: "The Show", query: "The Show" },
      match: "matched", bound: { type: "series", id: "tt9", name: "The Show" },
    });
    if (/^\/api\/remote-libraries\/[^/]+\/browse$/.test(path)) {
      const item = kind === "film" ? remoteItems.film : url.searchParams.get("type") === "episode" ? remoteItems.pilot : remoteItems.show;
      return json({ items: [item], total: 1, asOf: "2026-01-01T00:00:00Z", stale: false, capabilities: remoteCapabilities });
    }
    const itemId = /^\/api\/remote-libraries\/[^/]+\/items\/([^/]+)$/.exec(path)?.[1];
    if (itemId) return json({ item: remoteItems[itemId as keyof typeof remoteItems], capabilities: remoteCapabilities });
    return undefined;
  };
  const settled = (check: () => void) => vi.waitFor(async () => { await flush(); check(); }, { timeout: 5_000 });
  /** What a detail offers once the last of its actions has come. */
  const offered = async (selector: string, kind: "film" | "show") => {
    await settled(() => expect(host.querySelector(`${selector} .library-detail-chips [aria-label="Status of this title"]`)).not.toBeNull());
    if (kind === "show") await settled(() => expect(host.querySelector(`${selector} .episode-list button`)).not.toBeNull());
    for (let step = 0; step < 6; step += 1) await flush();
    return actions(host.querySelector(selector)!);
  };
  const openShared = async (kind: "film" | "show", path: string) => {
    await settled(() => expect(host.querySelector(`[data-path='${path}'] .library-open`)).not.toBeNull());
    await act(async () => { host.querySelector<HTMLButtonElement>(`[data-path='${path}'] .library-open`)!.click(); });
    const local = await offered(".library-local-detail", kind);
    await act(async () => { host.querySelector<HTMLButtonElement>(".library-page .library-back")!.click(); });
    if (host.querySelector(".library-local-detail")) await act(async () => { host.querySelector<HTMLButtonElement>(".library-page .library-back")!.click(); });
    await settled(() => expect(host.querySelector(".remote-libraries .library-open")).not.toBeNull());
    await act(async () => { host.querySelector<HTMLButtonElement>(".remote-libraries .library-open")!.click(); });
    await settled(() => expect(host.querySelector("[data-remote-id] .library-open")).not.toBeNull());
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-remote-id] .library-open")!.click(); });
    return { local, remote: await offered(".remote-detail", kind) };
  };

  it.each([["film", heat, "Films/Heat.mkv"], ["show", show, "Show"]] as const)("are the same for a %s of the catalogue, the library and a media server", async (kind, meta, path) => {
    ownReply = replies(kind);
    // A film that can be played is not offered to be followed, and the other two always can.
    addonStreamReply = () => json([{ sourceId: "one", kind: "remote", playable: true, name: "One" }]);
    catalogItems = [meta];
    libraryItems = [heatFile];
    remoteLibraries = [jellyLibrary];
    await openCatalog();
    await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });
    await settled(() => expect(host.querySelector(".detail-panel .detail-info")).not.toBeNull());
    await act(async () => { host.querySelector<HTMLButtonElement>(".detail-info")!.click(); });
    const catalogue = await offered(".view-title-detail", kind);
    expect(catalogue).toEqual([
      "Add to favorites", "Add to list", ...(kind === "show" ? ["Follow"] : []), "My rating", "Status of this title", "TRAILER", ...(kind === "show" ? ["Watched marks"] : []),
    ]);
    await act(async () => { catalogueSection()!.querySelector<HTMLButtonElement>(".library-back")!.click(); });
    await clickNav("Library");
    expect(await openShared(kind, path)).toEqual({ local: catalogue, remote: catalogue });
  });

  it.each([["film", "Films/Heat.mkv"], ["show", "Show"]] as const)("are the same for a child's %s in the library and on a media server", async (kind, path) => {
    ownReply = replies(kind);
    childAccount = true;
    libraryItems = [heatFile];
    remoteLibraries = [jellyLibrary];
    await act(async () => { root.render(<App/>); });
    await settled(() => expect(host.querySelector('nav button[aria-label="Library"]')).not.toBeNull());
    await clickNav("Library");
    const own = ["Add to favorites", "My rating", "Status of this title", ...(kind === "show" ? ["Watched marks"] : [])];
    expect(await openShared(kind, path)).toEqual({ local: own, remote: own });
  });
});

describe("person layer navigation", () => {
  it("returns to the same catalogue detail after Back from a person", async () => {
    await openHeatDetail();
    const scroller = host.querySelector(".view-title-detail .browse-scroll")!;
    let top = 0;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (value: number) => { top = Number(value); },
    });
    top = 240;
    await clickNamed(".view-title-detail .person", "Brad Pitt");
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    expect(personOnScreen()).toBe(true);
    expect(detailTitle()).toBe("Heat");
    await act(async () => { host.querySelector<HTMLButtonElement>(".person-view .search-return")!.click(); });
    await until(() => host.querySelector(".person-view") === null);
    expect(detailTitle()).toBe("Heat");
    expect(host.querySelector("main")!.classList.contains("person-open")).toBe(false);
    expect(top).toBe(240);
  });

  it("returns to the same local library detail after Back from a person", async () => {
    libraryItems = [heatFile];
    await openCatalog();
    await clickNav("Library");
    await until(() => host.querySelector("[data-path='Films/Heat.mkv'] .library-open") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-path='Films/Heat.mkv'] .library-open")!.click(); });
    await until(() => host.querySelector(".library-local-detail .person") !== null);
    expect(host.querySelector(".library-local-detail h2")?.textContent).toBe("Heat");
    await clickNamed(".library-local-detail .person", "Brad Pitt");
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    expect(personOnScreen()).toBe(true);
    expect(host.querySelector(".library-local-detail h2")?.textContent).toBe("Heat");
    await act(async () => { host.querySelector<HTMLButtonElement>(".person-view .search-return")!.click(); });
    await until(() => host.querySelector(".person-view") === null);
    expect(host.querySelector(".library-local-detail h2")?.textContent).toBe("Heat");
    expect(host.querySelector("main")!.classList.contains("view-library")).toBe(true);
  });

  it("returns to the same remote library detail after Back from a person", async () => {
    remoteLibraries = [jellyLibrary];
    await openCatalog();
    await clickNav("Library");
    await until(() => host.querySelector(".remote-libraries .library-open") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>(".remote-libraries .library-open")!.click(); });
    await until(() => host.querySelector("[data-remote-id='mov1'] .library-open") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-remote-id='mov1'] .library-open")!.click(); });
    await until(() => host.querySelector(".remote-detail .person") !== null);
    expect(host.querySelector(".remote-detail h2")?.textContent).toBe("Jelly Movie");
    await clickNamed(".remote-detail .person", "Brad Pitt");
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    expect(personOnScreen()).toBe(true);
    expect(host.querySelector(".remote-detail h2")?.textContent).toBe("Jelly Movie");
    await act(async () => { host.querySelector<HTMLButtonElement>(".person-view .search-return")!.click(); });
    await until(() => host.querySelector(".person-view") === null);
    expect(host.querySelector(".remote-detail h2")?.textContent).toBe("Jelly Movie");
    expect(host.querySelector("main")!.classList.contains("view-library")).toBe(true);
  });

  it("walks A → person → tile B → Back → person → Back → A", async () => {
    await openHeatDetail();
    await clickNamed(".view-title-detail .person", "Brad Pitt");
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    expect(detailTitle()).toBe("Heat");
    await clickNamed(".person-view .browse-item", "The Town");
    await until(() => detailTitle() === "The Town");
    expect(host.querySelector(".person-view")).toBeNull();
    await act(async () => { host.querySelector<HTMLButtonElement>(".view-title-detail .library-back")!.click(); });
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    expect(host.querySelector(".person-card h2")!.textContent).toBe("Brad Pitt");
    await act(async () => { host.querySelector<HTMLButtonElement>(".person-view .search-return")!.click(); });
    await until(() => host.querySelector(".person-view") === null);
    expect(detailTitle()).toBe("Heat");
  });

  it("walks A → person → tile B → related C → Back → B → Back → person", async () => {
    await openHeatDetail();
    await clickNamed(".view-title-detail .person", "Brad Pitt");
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    await clickNamed(".person-view .browse-item", "The Town");
    await until(() => detailTitle() === "The Town");
    await until(() => host.querySelector(".view-title-detail .related") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>(".view-title-detail .related")!.click(); });
    await until(() => detailTitle() === "Plain");
    await act(async () => { host.querySelector<HTMLButtonElement>(".view-title-detail .library-back")!.click(); });
    await until(() => detailTitle() === "The Town");
    expect(host.querySelector(".person-view")).toBeNull();
    await act(async () => { host.querySelector<HTMLButtonElement>(".view-title-detail .library-back")!.click(); });
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    expect(host.querySelector(".person-card h2")!.textContent).toBe("Brad Pitt");
  });

  it("drops the person layer when a sidebar entry is chosen", async () => {
    await openHeatDetail();
    await clickNamed(".view-title-detail .person", "Brad Pitt");
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    await clickNav("Library");
    await until(() => host.querySelector("main.view-library") !== null);
    expect(host.querySelector(".person-view")).toBeNull();
    expect(host.querySelector("main")!.classList.contains("person-open")).toBe(false);
  });

  it("keeps the Following button on a followed film that can be played", async () => {
    followsShow = true;
    addonStreamReply = () => json([{
      sourceId: "movie-a", kind: "remote", playable: true, name: "Movie source",
      addonKey: "alpha", addonName: "Alpha",
    }]);
    await openHeatDetail();
    await until(() => host.querySelector<HTMLButtonElement>(".view-title-detail .library-detail-play button.primary")?.disabled === false);
    await until(() => host.querySelector(".view-title-detail .follow-chip.on") !== null);
    expect(host.querySelector(".view-title-detail .follow-chip.on")).not.toBeNull();
  });

  it("opens a followed title over Following, manages it there and comes back", async () => {
    followsShow = true;
    await openCatalog();
    await clickNav("Following");
    await until(() => host.querySelector(".following-new-episodes .browse-item") !== null);
    await act(async () => { host.querySelector<HTMLButtonElement>(".following-new-episodes .browse-item")!.click(); });
    await until(() => host.querySelector(".view-title-detail .follow-chip.on") !== null);
    expect(host.querySelector("main.view-following")).not.toBeNull();
    await act(async () => { host.querySelector<HTMLButtonElement>(".view-title-detail .follow-chip.on")!.click(); });
    await until(() => document.querySelector("[role=dialog], dialog") !== null);
    expect(document.querySelector("[role=dialog], dialog")!.textContent).toContain("The Show");
  });

  it("searches the text typed on the person layer and drops the layer", async () => {
    await openHeatDetail();
    await clickNamed(".view-title-detail .person", "Brad Pitt");
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    const input = host.querySelector<HTMLInputElement>(".person-view .search-everywhere-form input")!;
    await typeInto(input, "Inception");
    await act(async () => { input.form!.requestSubmit(); });
    await until(() => host.querySelector(".person-view") === null);
    expect(host.querySelector("main.view-search")).not.toBeNull();
    expect(host.querySelector<HTMLInputElement>("[data-search-input]")!.value).toBe("Inception");
    expect(startBodies.map((body) => body.query)).toEqual(["Inception"]);
    expect(host.querySelector(".person-name-search")).toBeNull();
  });

  it("runs a typed person query as a catalogue search without the name notice", async () => {
    searchEverywhere = false;
    await openHeatDetail();
    await clickNamed(".view-title-detail .person", "Brad Pitt");
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    const input = host.querySelector<HTMLInputElement>(".person-view .search-everywhere-form input")!;
    await typeInto(input, "Inception");
    await act(async () => { input.form!.requestSubmit(); });
    await until(() => host.querySelector(".panel-head h3")?.textContent === "Search: Inception");
    expect(host.querySelector(".person-view")).toBeNull();
    expect(searchQueries).toContain("Inception");
    expect(host.querySelector(".person-name-search")).toBeNull();
  });

  it("marks no navigation entry active while the person layer is open", async () => {
    await openHeatDetail();
    expect(host.querySelector("nav button.active")).not.toBeNull();
    await clickNamed(".view-title-detail .person", "Brad Pitt");
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    expect(host.querySelector("nav button.active")).toBeNull();
    expect(host.querySelector(".topbar-search")!.classList.contains("active")).toBe(false);
  });

  it("names the catalogue title on the back link, including after a title opened from the person", async () => {
    await openHeatDetail();
    await clickNamed(".view-title-detail .person", "Brad Pitt");
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    expect(host.querySelector(".person-view .search-return")!.textContent).toContain("Back to Heat");
    await clickNamed(".person-view .browse-item", "The Town");
    await until(() => detailTitle() === "The Town");
    await act(async () => { host.querySelector<HTMLButtonElement>(".view-title-detail .library-back")!.click(); });
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    expect(host.querySelector(".person-card h2")!.textContent).toBe("Brad Pitt");
    expect(host.querySelector(".person-view .search-return")!.textContent).toContain("Back to Heat");
  });

  it("opens a person from Search with Back to search and returns to the results", async () => {
    personHits = [{
      id: 287, name: "Brad Pitt", photo: "/brad.jpg", knownFor: "acting",
      knownTitles: ["Fight Club", "Ocean's Eleven"],
    }];
    await openCatalog();
    await act(async () => { host.querySelector<HTMLButtonElement>(".topbar-search")!.click(); });
    await until(() => host.querySelector("[data-search-input]") !== null);
    const input = host.querySelector<HTMLInputElement>("[data-search-input]")!;
    await typeInto(input, "Brad");
    await act(async () => { input.form!.requestSubmit(); });
    await until(() => host.querySelector("button.search-person") !== null);
    expect(host.querySelector(".search-people h3")!.textContent).toBe("People");
    expect(host.querySelector("button.search-person")!.textContent).toContain("Brad Pitt");
    await act(async () => { host.querySelector<HTMLButtonElement>("button.search-person")!.click(); });
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    expect(host.querySelector(".person-view .search-return")!.textContent).toContain("Back to search");
    expect(host.querySelector("main.view-search")).not.toBeNull();
    await act(async () => { host.querySelector<HTMLButtonElement>(".person-view .search-return")!.click(); });
    await until(() => host.querySelector(".person-view") === null);
    expect(host.querySelector("main.view-search")).not.toBeNull();
    expect(host.querySelector("button.search-person")).not.toBeNull();
  });

  it("treats Escape on the person view as Back", async () => {
    await openHeatDetail();
    await clickNamed(".view-title-detail .person", "Brad Pitt");
    await until(() => host.querySelector(".person-view section[data-section]") !== null);
    await act(async () => {
      host.querySelector(".person-view")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await until(() => host.querySelector(".person-view") === null);
    expect(detailTitle()).toBe("Heat");
    expect(host.querySelector("main")!.classList.contains("person-open")).toBe(false);
  });
});


import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { setLocale } from "./i18n";
import type { Settings } from "./types";
import { emptyViews } from "./views";

const lazy = vi.hoisted(() => ({
  statsGate: null as Promise<void> | null,
  settingsGate: null as Promise<void> | null,
}));

vi.mock("./diagnostics", () => ({ report: vi.fn() }));
vi.mock("./Stats", async () => {
  await lazy.statsGate;
  throw new Error("missing statistics chunk");
});
vi.mock("./SettingsPage", async () => {
  await lazy.settingsGate;
  return { SettingsPage: () => <section data-testid="settings">Settings</section> };
});

import { App } from "./App";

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

let root: Root;
let host: HTMLDivElement;
let originalUserAgent: PropertyDescriptor | undefined;
let postMessage: Mock;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await new Promise((done) => setTimeout(done, 0));
  });
};
const until = async (ready: () => boolean, label: string) => {
  for (let step = 0; step < 100 && !ready(); step += 1) await flush();
  expect(ready(), label).toBe(true);
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  lazy.statsGate = null;
  lazy.settingsGate = null;
  originalUserAgent = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
  Object.defineProperty(window.navigator, "userAgent", { configurable: true, get: () => "StremioOfflinePad/1" });
  Object.defineProperty(window.navigator, "serviceWorker", { configurable: true, value: undefined });
  postMessage = vi.fn();
  Object.defineProperty(window, "webkit", {
    configurable: true,
    value: { messageHandlers: { stremioOffline: { postMessage } } },
  });
  history.replaceState(null, "", "/");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubGlobal("matchMedia", () => ({
    matches: false, media: "", onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("requestIdleCallback", () => 1);
  vi.stubGlobal("cancelIdleCallback", vi.fn());
  Element.prototype.scrollTo = () => undefined;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://test");
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.pathname === "/api/status") return json({ status: "ok", version: "test", searchEverywhere: false });
    if (url.pathname === "/api/auth/me") return json({ username: "alice", role: "admin", language: "en", canSwitch: true });
    if (url.pathname === "/api/auth/login" && method === "POST") return json({ username: "alice", role: "admin", language: "en", canSwitch: true });
    if (url.pathname === "/api/profiles") return json({ profiles: [], canAdd: true, canSignOut: true, canRemove: true });
    if (url.pathname === "/api/addons" || url.pathname === "/api/catalogs" || url.pathname === "/api/searchable" || url.pathname === "/api/catalog") return json([]);
    if (url.pathname === "/api/search/state") return json({ saveHistory: false, liveSearch: false, defaultOrder: "source", recent: [] });
    if (url.pathname === "/api/search/preferences") return json({ liveSearch: false });
    if (url.pathname === "/api/settings") return json(settings);
    if (url.pathname === "/api/libraries" || url.pathname === "/api/languages") return json([]);
    if (url.pathname === "/api/views") return json(emptyViews());
    if (url.pathname === "/api/downloads") return json({ jobs: [], halt: null, deviceTransfers: [] });
    if (url.pathname === "/api/follows") return json({ follows: [] });
    if (url.pathname === "/api/new-episodes") return json({ items: [] });
    if (url.pathname === "/api/source-profiles") return json({ profiles: [] });
    if (url.pathname === "/api/remote-libraries") return json({ libraries: [] });
    if (url.pathname === "/api/home") return json({ generatedAt: "", order: [], rows: {} });
    if (url.pathname === "/api/network") return json({ away: false });
    if (url.pathname === "/api/library/scan") return json({ status: "idle", total: 0, done: 0, matched: 0, skipped: 0, failed: 0 });
    if (url.pathname === "/api/library/suggestions") return json({ items: [], total: 0 });
    if (url.pathname === "/api/library/ops") return json({ jobs: [] });
    if (url.pathname === "/api/progress" || url.pathname === "/api/watchlist") return json([]);
    return json({}, 404);
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (originalUserAgent) Object.defineProperty(window.navigator, "userAgent", originalUserAgent);
  else Reflect.deleteProperty(window.navigator, "userAgent");
  Reflect.deleteProperty(window, "webkit");
  Reflect.deleteProperty(window.navigator, "serviceWorker");
  history.replaceState(null, "", "/");
});

const render = async (url: string) => {
  history.replaceState(null, "", url);
  await act(async () => { root.render(<App/>); });
  await until(() => host.querySelector(".app-shell") !== null, "app shell");
};
const placed = () => postMessage.mock.calls.filter(([message]) => message.type === "placed");

describe("placed after lazy addresses", () => {
  it("waits for a chunk that arrives late", async () => {
    let release!: () => void;
    lazy.settingsGate = new Promise<void>((resolve) => { release = resolve; });
    await render("/?open=settings");
    expect(placed()).toEqual([]);
    await act(async () => { release(); });
    await until(() => host.querySelector("[data-testid=settings]") !== null && placed().length === 1,
      "Settings and placed");
    expect(placed()).toEqual([[{ type: "placed" }]]);
  });

  it("waits for a chunk that fails to load", async () => {
    let release!: () => void;
    lazy.statsGate = new Promise<void>((resolve) => { release = resolve; });
    await render("/?open=stats");
    expect(placed()).toEqual([]);
    await act(async () => { release(); });
    await until(() => placed().length === 1, "placed after the failed chunk");
    expect(placed()).toEqual([[{ type: "placed" }]]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { setLocale } from "./i18n";
import type { Settings } from "./types";
import { emptyViews } from "./views";
import { App } from "./App";

const settings: Settings = {
  concurrentDownloads: 1, parallelPerProvider: 1, downloadSegments: 2,
  uiLanguage: "en", audioLanguage: "en", subtitleLanguage: "en", downloadTitleLanguage: "ui",
  mergeByName: true, streamSort: "rule:balanced", trackProgress: true, showResumeRow: true,
  upNextAt: "end", skipSegmentsAuto: false,
  libraryAutoScan: true, libraryScanPauseOnDownload: false, secureMode: true, addonRefreshHours: 24,
  tileSize: "medium", catalogTileShape: "poster", libraryTileShape: "poster",
  favoritesTileShape: "poster", resumeTileShape: "poster", followingTileShape: "poster", listsTileShape: "poster",
  homeTileShape: "wide", searchTileShape: "poster", startView: "home", libraryShelf: "resume",
  realDebridConfigured: false, tmdbConfigured: false,
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let root: Root;
let host: HTMLDivElement;
let me: Record<string, unknown>;
let librariesFail = 0;
let librariesStatus = 502;
let librariesAsked = 0;
/** How many times a path still refuses, and how often it was asked. */
let failing: Record<string, number>;
let asked: Record<string, number>;
let meStatus: number;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  sessionStorage.clear();
  localStorage.clear();
  me = { username: "ada", role: "admin", twoFactorSetupRequired: true };
  meStatus = 200;
  librariesFail = librariesAsked = 0;
  librariesStatus = 502;
  failing = {}; asked = {};
  vi.stubGlobal("matchMedia", () => ({
    matches: false, media: "", onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = () => undefined;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const path = new URL(String(input), "http://test").pathname;
    if (path === "/api/auth/me") {
      if (!meStatus) throw new TypeError("Failed to fetch");
      return json(meStatus === 401 ? { error: "Not signed in.", messageKey: "err.notSignedIn" } : me, meStatus);
    }
    asked[path] = (asked[path] ?? 0) + 1;
    if (asked[path]! <= (failing[path] ?? 0)) return json({ error: "x" }, 502);
    if (path === "/api/settings") return json(settings);
    if (path === "/api/status" && !meStatus) throw new TypeError("Failed to fetch");
    if (path === "/api/status") return json({ status: "ok", version: "test", searchEverywhere: false });
    if (path === "/api/addons" || path === "/api/catalogs" || path === "/api/searchable" || path === "/api/languages" || path === "/api/progress" || path === "/api/watchlist") return json([]);
    if (path === "/api/downloads") return json({ jobs: [], halt: null, deviceTransfers: [] });
    if (path === "/api/libraries") return ++librariesAsked <= librariesFail ? json({ error: "x" }, librariesStatus) : json([]);
    if (path === "/api/views") return json(emptyViews());
    if (path === "/api/home") return json({ generatedAt: "", order: [], rows: {} });
    if (path === "/api/source-profiles") return json({ profiles: [] });
    if (path === "/api/follows") return json({ follows: [] });
    if (path === "/api/follows/new-episodes") return json({ items: [] });
    if (path === "/api/remote-libraries") return json({ libraries: [] });
    if (path === "/api/library/browse") return json({ path: "", items: [], total: 0, pending: false });
    if (path === "/api/profiles") return json({ profiles: [], canAdd: false, canSignOut: true, canRemove: false });
    return json({});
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

const flush = async () => {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await new Promise((done) => setTimeout(done, 0)); });
};
const until = async (ready: () => boolean) => {
  for (let step = 0; step < 40 && !ready(); step += 1) await flush();
};

describe("App sign-in gates", () => {
  it("shows only the two-factor setup card", async () => {
    await act(async () => { root.render(<App/>); });
    await until(() => host.textContent?.includes("Set up two-factor sign-in") ?? false);

    expect(host.textContent).toContain("Set up two-factor sign-in");
    expect(host.querySelector("aside.sidebar")).toBeNull();
  });

  it("keeps the password change ahead of two-factor setup", async () => {
    me = { username: "ada", role: "admin", mustChangePassword: true, twoFactorSetupRequired: true };
    await act(async () => { root.render(<App/>); });
    await until(() => host.textContent?.includes("just signed in with") ?? false);

    expect(host.textContent).toContain("An administrator set the password ada just signed in with");
    expect(host.textContent).not.toContain("Set up two-factor sign-in");
    expect(host.querySelector("aside.sidebar")).toBeNull();
  });

  it.each([0, 502])("says the server cannot be reached instead of asking to sign in (%i)", async (status) => {
    meStatus = status;
    await act(async () => { root.render(<App/>); });
    await until(() => host.textContent?.includes("Can't reach the server") ?? false);

    expect(host.textContent).toContain("Can't reach the server");
    expect(host.querySelector("input[type=password]")).toBeNull();

    meStatus = 200;
    await act(async () => { [...host.querySelectorAll("button")].find((button) => button.textContent === "Try again")!.click(); });
    await until(() => host.textContent?.includes("Set up two-factor sign-in") ?? false);
    expect(host.textContent).toContain("Set up two-factor sign-in");
  });

  it("keeps one retry however often Try again is pressed", async () => {
    meStatus = 502;
    await act(async () => { root.render(<App/>); });
    await until(() => host.textContent?.includes("Can't reach the server") ?? false);

    const waiting = new Set<unknown>();
    const { setTimeout: set, clearTimeout: clear } = window;
    vi.spyOn(window, "setTimeout").mockImplementation(((run: () => void, delay?: number) => {
      const id = set(run, delay);
      if ((delay ?? 0) >= 2_000) waiting.add(id);
      return id;
    }) as typeof window.setTimeout);
    vi.spyOn(window, "clearTimeout").mockImplementation((id) => { waiting.delete(id); clear(id as number); });
    try {
      const again = [...host.querySelectorAll("button")].find((button) => button.textContent === "Try again")!;
      await act(async () => { again.click(); again.click(); again.click(); });
      await flush();
      expect(waiting.size).toBe(1);
    } finally { vi.restoreAllMocks(); }
  });

  it("asks to sign in when the server says nobody is", async () => {
    meStatus = 401;
    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector("input[type=password]") !== null);
    expect(host.querySelector("input[type=password]")).not.toBeNull();
  });

  it("asks for the libraries again when they did not come, and stops once they did", async () => {
    me = { username: "ada", role: "admin" };
    librariesFail = 2;
    const { setTimeout: set } = window;
    const waits: number[] = [];
    const spy = vi.spyOn(window, "setTimeout").mockImplementation(((run: () => void, delay = 0) => {
      if (delay !== 2_000 && delay !== 4_000) return set(run, delay);
      waits.push(delay);
      return set(run, 0);
    }) as typeof window.setTimeout);
    try {
      await act(async () => { root.render(<App/>); });
      await until(() => librariesAsked >= 3);
      for (let step = 0; step < 10; step += 1) await flush();
      expect(librariesAsked).toBe(3);
      expect(waits).toEqual(expect.arrayContaining([2_000, 4_000]));
    } finally { spy.mockRestore(); }
  });

  it.each(["/api/settings", "/api/languages", "/api/source-profiles", "/api/views"])("asks for %s again when it did not come at the start", async (path) => {
    me = { username: "ada", role: "admin" };
    failing[path] = 2;
    const { setTimeout: set } = window;
    const waits: number[] = [];
    const spy = vi.spyOn(window, "setTimeout").mockImplementation(((run: () => void, delay = 0) => {
      if (delay !== 2_000 && delay !== 4_000) return set(run, delay);
      waits.push(delay);
      return set(run, 0);
    }) as typeof window.setTimeout);
    try {
      await act(async () => { root.render(<App/>); });
      await until(() => asked[path]! >= 3);
      for (let step = 0; step < 10; step += 1) await flush();
      expect(asked[path]).toBe(3);
      expect(waits).toEqual(expect.arrayContaining([2_000, 4_000]));
    } finally { spy.mockRestore(); }
  });

  it("does not keep asking for libraries the account may not see", async () => {
    me = { username: "ada", role: "admin" };
    librariesFail = Infinity;
    librariesStatus = 403;
    const spy = vi.spyOn(window, "setTimeout");
    try {
      await act(async () => { root.render(<App/>); });
      await until(() => librariesAsked >= 1);
      for (let step = 0; step < 10; step += 1) await flush();
      expect(spy.mock.calls.some(([, delay]) => delay === 2_000)).toBe(false);
    } finally { spy.mockRestore(); }
  });
});

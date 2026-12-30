import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { act, StrictMode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { setLocale, t } from "./i18n";
import { en } from "./i18n/en";
import type { Settings } from "./types";
import { emptyViews } from "./views";

const state = vi.hoisted(() => ({
  statsFails: false,
  statsImportGate: null as Promise<void> | null,
  statsImportCalls: 0,
  remoteFails: false,
  statusCalls: 0,
  progressGate: null as Promise<void> | null,
  progressFails: false,
  report: vi.fn(),
}));

vi.mock("./diagnostics", () => ({ report: state.report }));

vi.mock("./Home", async () => {
  const React = await import("react");
  return {
    Home: ({ onPlay, onShowAll }: {
      onPlay: (card: unknown) => void;
      onShowAll: (target: "downloads" | "favorites") => void;
    }) => {
      const [dialog, setDialog] = React.useState(false);
      return <div data-testid="home">
        <button onClick={() => onPlay({
          kind: "completed", key: "played", title: "Played", path: "/media/played.mkv", completedAt: "",
        })}>Play</button>
        <button onClick={() => setDialog(true)}>Dialog</button>
        <button onClick={() => onShowAll("downloads")}>Downloads</button>
        {dialog && <div role="dialog" aria-modal="true">Dialog open</div>}
      </div>;
    },
  };
});

vi.mock("./Player", () => ({
  Player: ({ open, onClose }: { open: boolean; onClose: () => void }) =>
    open ? <section role="dialog" aria-modal="true" data-testid="player"><button onClick={onClose}>Close player</button></section> : null,
}));

vi.mock("./Stats", async () => {
  state.statsImportCalls += 1;
  if (state.statsFails) throw new Error("missing statistics chunk");
  await state.statsImportGate;
  return { StatsPanel: () => <div data-testid="stats">Statistics</div> };
});

vi.mock("./SettingsPage", async () => {
  const { useUnsavedDraft } = await import("./unsaved-drafts");
  return {
    SettingsPage: () => {
      const [key, setKey] = useState("");
      useUnsavedDraft(key.trim() !== "", key);
      return <section data-testid="settings">
        <label>TMDB key<input aria-label="TMDB key" value={key} onChange={(event) => setKey(event.target.value)}/></label>
      </section>;
    },
  };
});

vi.mock("./RemoteLibraryBrowser", () => {
  if (state.remoteFails) throw new Error("missing library chunk");
  return { RemoteLibraryBrowser: () => <div data-testid="library">Library</div> };
});

import { App } from "./App";
import {
  UPDATE_RESUME_KEY,
  VERSION_CHECK_TIMEOUT_MS,
  noteServerVersion,
  resetUpdateStateForTests,
  setDevForTests,
  setReloadForTests,
} from "./app-update";
import { resetProgressWaitsForTests } from "./progress-wait";
import { resetDraftsForTests } from "./unsaved-drafts";
import { api } from "./api";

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

const catalog = {
  addonKey: "alpha", addonName: "Alpha", type: "movie", id: "top", name: "Top",
  extra: [{ name: "genre", options: ["Action"] }],
};

let root: Root;
let host: HTMLDivElement;
let reload: Mock<() => void>;
let apiVersion: string | undefined;
let statusVersion: string | undefined;
let statusGate: Promise<void> | undefined;
let authGate: Promise<void> | undefined;
let account: { username: string; role: "admin" | "user"; language: string; canSwitch: boolean; mustChangePassword?: boolean };
let statusBody: Record<string, unknown>;
let idleCallback: IdleRequestCallback | undefined;
let originalUserAgent: PropertyDescriptor | undefined;

const waitForGate = (gate: Promise<void> | undefined, signal?: AbortSignal | null) =>
  !gate ? Promise.resolve() : new Promise<void>((resolve, reject) => {
    const abort = () => {
      signal?.removeEventListener("abort", abort);
      reject(new DOMException("Aborted", "AbortError"));
    };
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    gate.then(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, reject);
  });

const json = (body: unknown, status = 200, version = apiVersion) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...(version ? { "x-app-version": version } : {}),
    },
  });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetUpdateStateForTests();
  resetProgressWaitsForTests();
  resetDraftsForTests();
  setDevForTests(false);
  setLocale("en");
  sessionStorage.clear();
  localStorage.clear();
  settings.startView = "catalog";
  account = { username: "alice", role: "admin", language: "en", canSwitch: true };
  statusBody = { status: "ok", version: "test", searchEverywhere: false };
  apiVersion = undefined;
  statusVersion = undefined;
  statusGate = undefined;
  authGate = undefined;
  state.statsFails = false;
  state.statsImportGate = null;
  state.statsImportCalls = 0;
  state.remoteFails = false;
  state.statusCalls = 0;
  state.progressGate = null;
  state.progressFails = false;
  state.report.mockClear();
  originalUserAgent = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
  reload = vi.fn();
  setReloadForTests(reload);

  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubGlobal("matchMedia", () => ({
    matches: false, media: "", onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("requestIdleCallback", (callback: IdleRequestCallback) => {
    idleCallback = callback;
    return 1;
  });
  vi.stubGlobal("cancelIdleCallback", vi.fn());
  Element.prototype.scrollTo = () => undefined;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://test");
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.pathname === "/api/status") {
      state.statusCalls += 1;
      await waitForGate(statusGate, init?.signal);
      return json(statusBody, 200, statusVersion);
    }
    if (url.pathname === "/api/auth/me") {
      await waitForGate(authGate);
      return json(account);
    }
    if (url.pathname === "/api/auth/password" && init?.method === "PATCH") {
      return json({ ...account, mustChangePassword: false });
    }
    if (url.pathname === "/api/profiles") return json({ profiles: [account], canAdd: true, canSignOut: true, canRemove: true });
    if (url.pathname === "/api/addons") return json([]);
    if (url.pathname === "/api/catalogs") return json([catalog]);
    if (url.pathname === "/api/searchable") return json([]);
    if (url.pathname === "/api/catalog") return json([]);
    if (url.pathname === "/api/search/state") return json({ saveHistory: false, liveSearch: false, defaultOrder: "source", recent: [] });
    if (url.pathname === "/api/search/preferences") return json({ liveSearch: false });
    if (url.pathname === "/api/settings") return json(settings);
    if (url.pathname === "/api/libraries") return json([]);
    if (url.pathname === "/api/views") return json(emptyViews());
    if (url.pathname === "/api/languages") return json([]);
    if (url.pathname === "/api/downloads") return json({ jobs: [], halt: null, deviceTransfers: [] });
    if (url.pathname === "/api/follows") return json({ follows: [] });
    if (url.pathname === "/api/new-episodes") return json({ items: [] });
    if (url.pathname === "/api/source-profiles") return json({ profiles: [] });
    if (url.pathname === "/api/remote-libraries") return json({ libraries: [] });
    if (url.pathname === "/api/home") return json({ generatedAt: "", order: [], rows: {} });
    if (url.pathname === "/api/library/browse") return json({ path: "", items: [], total: 0, pending: false });
    if (url.pathname === "/api/library/scan") return json({ status: "idle", total: 0, done: 0, matched: 0, skipped: 0, failed: 0 });
    if (url.pathname === "/api/library/suggestions") return json({ items: [], total: 0 });
    if (url.pathname === "/api/library/ops") return json({ jobs: [] });
    if (url.pathname === "/api/library/source") return json({ sourceId: "played", kind: "library", playable: true, localPath: "/media/played.mkv" });
    if (url.pathname === "/api/progress" && method === "POST") {
      await state.progressGate;
      return state.progressFails ? json({ error: "Progress was not saved" }, 500) : new Response(null, { status: 204 });
    }
    if (url.pathname === "/api/progress") return json([]);
    if (url.pathname === "/api/watchlist") return json([]);
    if (url.pathname === "/api/avatar/presets") return json({ presets: [] });
    return json({}, 404);
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetDraftsForTests();
  resetUpdateStateForTests();
  resetProgressWaitsForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  if (originalUserAgent) Object.defineProperty(window.navigator, "userAgent", originalUserAgent);
  else Reflect.deleteProperty(window.navigator, "userAgent");
  Reflect.deleteProperty(window, "webkit");
  Reflect.deleteProperty(window.navigator, "serviceWorker");
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((done) => setTimeout(done, 0));
  });
};

const until = async (ready: () => boolean, label: string) => {
  for (let step = 0; step < 100 && !ready(); step += 1) await flush();
  expect(ready(), label).toBe(true);
};

const untilFake = async (ready: () => boolean, label: string) => {
  for (let step = 0; step < 100 && !ready(); step += 1) {
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  }
  expect(ready(), label).toBe(true);
};

const render = async () => {
  await act(async () => { root.render(<App/>); });
  await until(() => navButton(en["nav.catalog"]) !== null, "app shell");
};

const navButton = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("nav button")].find((button) => button.getAttribute("aria-label") === label) ?? null;

const click = async (element: Element | null, label: string) => {
  expect(element, label).not.toBeNull();
  await act(async () => { (element as HTMLElement).click(); });
  await flush();
};

const setInput = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
};

const heldStatus = () => {
  let release!: () => void;
  statusGate = new Promise<void>((done) => { release = done; });
  return release;
};

const heldStatsImport = () => {
  let release!: () => void;
  state.statsImportGate = new Promise<void>((done) => { release = done; });
  return release;
};

const setInputNow = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const phoneBridge = () => {
  Object.defineProperty(window.navigator, "userAgent", { configurable: true, get: () => "StremioOfflinePad/1" });
  Object.defineProperty(window.navigator, "serviceWorker", { configurable: true, value: undefined });
  const postMessage = vi.fn();
  Object.defineProperty(window, "webkit", {
    configurable: true,
    value: { messageHandlers: { stremioOffline: { postMessage } } },
  });
};

const heldProgress = () => {
  let release!: () => void;
  state.progressGate = new Promise<void>((resolve) => { release = resolve; });
  return release;
};

describe("automatic update reload", () => {
  it("reloads to Statistics and records the account after a newer response", async () => {
    apiVersion = `${__APP_VERSION__}-next`;
    await render();
    await click(navButton(en["nav.stats"]), "statistics");

    expect(reload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem(UPDATE_RESUME_KEY) ?? "null"))
      .toMatchObject({ view: "stats", account: "alice", expected: apiVersion });
  });

  it("probes after a failed Statistics import and reloads without showing Retry", async () => {
    await render();
    state.statsFails = true;
    statusVersion = `${__APP_VERSION__}-next`;
    idleCallback = undefined;
    await click(navButton(en["nav.stats"]), "statistics");
    await until(() => reload.mock.calls.length === 1, "reload after status probe");

    expect(host.textContent).not.toContain(en["common.retry"]);
    expect(JSON.parse(sessionStorage.getItem(UPDATE_RESUME_KEY) ?? "null")).toMatchObject({ view: "stats", account: "alice" });
  });

  it("times out a failed Statistics probe and shows the manual boundary", async () => {
    await render();
    state.statsFails = true;
    heldStatus();
    vi.useFakeTimers();
    await act(async () => { navButton(en["nav.stats"])!.click(); });
    await untilFake(() => state.statusCalls >= 2, "version probe");
    await act(async () => { await vi.advanceTimersByTimeAsync(VERSION_CHECK_TIMEOUT_MS); });
    await untilFake(() => host.textContent?.includes(en["common.retry"]) ?? false, "manual retry boundary");

    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(UPDATE_RESUME_KEY)).toBeNull();
  });

  it("keeps Settings when its draft is edited during a held version probe", async () => {
    await render();
    await click(navButton(en["nav.settings"]), "settings");
    await until(() => host.querySelector("[data-testid=settings]") !== null, "settings screen");
    const key = host.querySelector<HTMLInputElement>("[aria-label='TMDB key']")!;
    await setInput(key, "abc");

    state.statsFails = true;
    statusVersion = `${__APP_VERSION__}-next`;
    const release = heldStatus();
    await click(navButton(en["nav.stats"]), "statistics");
    await until(() => state.statusCalls >= 2, "version probe");
    await setInput(key, "abcd");
    await act(async () => { release(); });
    await flush();

    expect(host.querySelector("[data-testid=settings]")).not.toBeNull();
    expect(host.querySelector<HTMLInputElement>("[aria-label='TMDB key']")?.value).toBe("abcd");
    expect(host.querySelector("[data-testid=stats]")).toBeNull();
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(UPDATE_RESUME_KEY)).toBeNull();
  });

  it("a stale held probe does not reload or record a resume after playback starts", async () => {
    settings.startView = "home";
    await render();
    state.statsFails = true;
    statusVersion = `${__APP_VERSION__}-next`;
    const release = heldStatus();
    await click(navButton(en["nav.stats"]), "statistics");
    await until(() => state.statusCalls >= 2, "version probe");
    await click(host.querySelector("[data-testid=home] button"), "play");
    await until(() => host.querySelector("[data-testid=player]") !== null, "player");
    await act(async () => { release(); });
    await flush();

    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(UPDATE_RESUME_KEY)).toBeNull();
    expect(host.querySelector("[data-testid=home]")).not.toBeNull();
    expect(host.querySelector("[data-testid=stats]")).toBeNull();
  });

  it("a stale held probe does not reload or record a resume after a dialog opens", async () => {
    settings.startView = "home";
    await render();
    state.statsFails = true;
    statusVersion = `${__APP_VERSION__}-next`;
    const release = heldStatus();
    await click(navButton(en["nav.stats"]), "statistics");
    await until(() => state.statusCalls >= 2, "version probe");
    const dialogButton = [...host.querySelectorAll<HTMLButtonElement>("[data-testid=home] button")].find((button) => button.textContent === "Dialog");
    await click(dialogButton ?? null, "dialog");
    await act(async () => { release(); });
    await flush();

    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(UPDATE_RESUME_KEY)).toBeNull();
    expect(host.querySelector("[data-testid=home]")).not.toBeNull();
    expect(host.querySelector("[role=dialog][aria-modal=true]")).not.toBeNull();
    expect(host.querySelector("[data-testid=stats]")).toBeNull();
  });

  it("a stale held probe does not reload or record a resume after a draft is typed", async () => {
    await render();
    state.statsFails = true;
    statusVersion = `${__APP_VERSION__}-next`;
    const release = heldStatus();
    await click(navButton(en["nav.stats"]), "statistics");
    await until(() => state.statusCalls >= 2, "version probe");
    const search = host.querySelector<HTMLInputElement>(".searchbar input");
    await setInput(search!, "heat");
    await act(async () => { release(); });
    await flush();

    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(UPDATE_RESUME_KEY)).toBeNull();
    expect(host.querySelector<HTMLInputElement>(".searchbar input")?.value).toBe("heat");
    expect(host.querySelector("[data-testid=stats]")).toBeNull();
  });

  it("keeps a newer navigation when a held probe resolves", async () => {
    await render();
    state.statsFails = true;
    statusVersion = `${__APP_VERSION__}-next`;
    const release = heldStatus();
    await click(navButton(en["nav.stats"]), "statistics");
    await until(() => state.statusCalls >= 2, "version probe");
    await click(navButton(en["nav.favorites"]), "favorites");
    await act(async () => { release(); });
    await flush();

    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(UPDATE_RESUME_KEY)).toBeNull();
    expect(host.querySelector("main.view-favorites")).not.toBeNull();
  });

  it("reloads when an update arrives while a held Statistics chunk is loading", async () => {
    await render();
    const release = heldStatsImport();
    await click(navButton(en["nav.stats"]), "statistics");
    await until(() => state.statsImportCalls > 0, "statistics import");

    apiVersion = `${__APP_VERSION__}-next`;
    await act(async () => { await api.status(); });
    await act(async () => { release(); });
    await until(() => reload.mock.calls.length === 1, "reload after chunk resolves");

    expect(JSON.parse(sessionStorage.getItem(UPDATE_RESUME_KEY) ?? "null"))
      .toMatchObject({ view: "stats", account: "alice", expected: apiVersion });
  });

  it("waits for an open player, then reloads on the next view change", async () => {
    settings.startView = "home";
    apiVersion = `${__APP_VERSION__}-next`;
    await render();
    await until(() => host.querySelector("[data-testid=home]") !== null, "home");
    await click(host.querySelector("[data-testid=home] button"), "play");
    await until(() => host.querySelector("[data-testid=player]") !== null, "player");

    await click(navButton(en["nav.stats"]), "statistics");
    expect(reload).not.toHaveBeenCalled();

    await click(host.querySelector("[data-testid=player] button"), "close player");
    await click(navButton(en["nav.catalog"]), "catalog");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("routes top-bar Search through update reload", async () => {
    statusBody = { ...statusBody, searchEverywhere: true };
    apiVersion = `${__APP_VERSION__}-next`;
    await render();
    await click(host.querySelector(".topbar-search"), "top-bar search");

    expect(reload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem(UPDATE_RESUME_KEY) ?? "null"))
      .toMatchObject({ view: "search", account: "alice" });
  });

  it("routes the logo through update reload to the configured start view", async () => {
    settings.startView = "library";
    await render();
    await until(() => host.querySelector("main.view-library") !== null, "library start");
    await click(navButton(en["nav.catalog"]), "catalog");
    apiVersion = `${__APP_VERSION__}-next`;
    await act(async () => { await api.status(); });
    await click(host.querySelector(".brand"), "logo");

    expect(reload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem(UPDATE_RESUME_KEY) ?? "null"))
      .toMatchObject({ view: "library", account: "alice" });
  });

  it("reloads to the Catalogue when the logo opens it from Statistics", async () => {
    settings.startView = "catalog";
    await render();
    await click(navButton(en["nav.stats"]), "statistics");
    await until(() => host.querySelector("[data-testid=stats]") !== null, "statistics screen");
    apiVersion = `${__APP_VERSION__}-next`;
    await act(async () => { await api.status(); });

    await click(host.querySelector(".brand"), "logo");
    expect(reload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem(UPDATE_RESUME_KEY) ?? "null"))
      .toMatchObject({ view: "catalog", account: "alice" });
  });

  it("resets an already open Catalogue from the logo without reloading", async () => {
    await render();
    const search = host.querySelector<HTMLInputElement>(".searchbar input")!;
    await setInput(search, "heat");
    await act(async () => { noteServerVersion(`${__APP_VERSION__}-next`); });

    await click(host.querySelector(".brand"), "logo");
    expect(host.querySelector<HTMLInputElement>(".searchbar input")?.value).toBe("");
    expect(reload).not.toHaveBeenCalled();
  });

  it("keeps the same-view Search shortcut local and does not reload", async () => {
    statusBody = { ...statusBody, searchEverywhere: true };
    await render();
    await click(host.querySelector(".topbar-search"), "open search");
    await until(() => host.querySelector("[data-search-input]") !== null, "search screen");
    const input = host.querySelector<HTMLInputElement>("[data-search-input]")!;
    input.blur();
    await act(async () => { noteServerVersion(`${__APP_VERSION__}-next`); });
    await click(host.querySelector(".topbar-search"), "search again");
    await until(() => document.activeElement === input, "search field focused");

    expect(reload).not.toHaveBeenCalled();
  });

  it("keeps the catalogue query across views until it is cleared", async () => {
    await render();
    await act(async () => { noteServerVersion(`${__APP_VERSION__}-next`); });
    const search = host.querySelector<HTMLInputElement>(".searchbar input")!;
    await setInput(search, "heat");
    await act(async () => { search.blur(); });

    await click(navButton(en["nav.stats"]), "statistics");
    expect(reload).not.toHaveBeenCalled();
    await click(navButton(en["nav.catalog"]), "catalog");
    expect(host.querySelector<HTMLInputElement>(".searchbar input")?.value).toBe("heat");
    expect(reload).not.toHaveBeenCalled();

    await setInput(host.querySelector<HTMLInputElement>(".searchbar input")!, "");
    await click(navButton(en["nav.stats"]), "statistics");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("keeps an unsaved TMDB key when the active Settings entry is clicked", async () => {
    await render();
    await click(navButton(en["nav.settings"]), "settings");
    await until(() => host.querySelector("[data-testid=settings]") !== null, "settings screen");
    const key = host.querySelector<HTMLInputElement>("[aria-label='TMDB key']")!;
    await setInput(key, "secret");
    await act(async () => { noteServerVersion(`${__APP_VERSION__}-next`); });

    await click(navButton(en["nav.settings"]), "settings again");
    expect(host.querySelector<HTMLInputElement>("[aria-label='TMDB key']")?.value).toBe("secret");
    expect(reload).not.toHaveBeenCalled();
  });

  it("opens a prefetched screen before a mismatch is known, then reloads on the next change", async () => {
    await render();
    await click(navButton(en["nav.stats"]), "statistics");
    await until(() => host.querySelector("[data-testid=stats]") !== null, "statistics screen");
    expect(reload).not.toHaveBeenCalled();

    apiVersion = `${__APP_VERSION__}-next`;
    await act(async () => { await api.status(); });
    await click(navButton(en["nav.favorites"]), "favorites");
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("never reloads from an idle prefetch failure", async () => {
    await render();
    state.remoteFails = true;
    await act(async () => { noteServerVersion(`${__APP_VERSION__}-next`); });
    await act(async () => { idleCallback?.({ didTimeout: false, timeRemaining: () => 50 } as IdleDeadline); });
    await flush();
    expect(reload).not.toHaveBeenCalled();
  });

  it("ignores a Statistics resume from an ordinary account", async () => {
    account = { ...account, role: "user" };
    sessionStorage.setItem(UPDATE_RESUME_KEY, JSON.stringify({ view: "stats", account: "alice", expected: apiVersion }));
    await render();
    await until(() => host.querySelector("main.view-catalog") !== null, "ordinary start page");
    expect(host.querySelector("[data-testid=stats]")).toBeNull();
  });

  it("ignores a resume entry for another account", async () => {
    sessionStorage.setItem(UPDATE_RESUME_KEY, JSON.stringify({ view: "stats", account: "bob", expected: apiVersion }));
    await render();
    await until(() => host.querySelector("main.view-catalog") !== null, "normal start page");
    expect(host.querySelector("[data-testid=stats]")).toBeNull();
  });

  it("restores Statistics for the same administrator", async () => {
    sessionStorage.setItem(UPDATE_RESUME_KEY, JSON.stringify({ view: "stats", account: "alice", expected: apiVersion }));
    await render();
    await until(() => host.querySelector("[data-testid=stats]") !== null, "resumed statistics");
  });

  it("keeps the resume entry through the StrictMode first render", async () => {
    sessionStorage.setItem(UPDATE_RESUME_KEY, JSON.stringify({ view: "stats", account: "alice", expected: apiVersion }));
    await act(async () => { root.render(<StrictMode><App/></StrictMode>); });
    await until(() => host.querySelector("[data-testid=stats]") !== null, "resumed statistics in StrictMode");
  });

  it("falls back from a resumed Home when delayed status reports restricted mode", async () => {
    const release = heldStatus();
    sessionStorage.setItem(UPDATE_RESUME_KEY, JSON.stringify({ view: "home", account: "alice", expected: apiVersion }));
    await act(async () => { root.render(<App/>); });
    await until(() => navButton(en["nav.catalog"]) !== null, "shell while status waits");
    statusBody = { ...statusBody, restricted: true };
    await act(async () => { release(); });
    await until(() => host.querySelector("main.view-catalog") !== null, "restricted start page");
  });

  it("keeps a navigation made while a resumed Home waits for status", async () => {
    const release = heldStatus();
    sessionStorage.setItem(UPDATE_RESUME_KEY, JSON.stringify({ view: "home", account: "alice", expected: apiVersion }));
    await act(async () => { root.render(<App/>); });
    await until(() => navButton(en["nav.favorites"]) !== null, "shell while status waits");
    await click(navButton(en["nav.favorites"]), "favorites");
    statusBody = { ...statusBody, restricted: true };
    await act(async () => { release(); });
    await flush();

    expect(host.querySelector("main.view-favorites")).not.toBeNull();
  });

  it("does not notice an update when the reload landed on the old build", async () => {
    sessionStorage.setItem(UPDATE_RESUME_KEY, JSON.stringify({ view: "stats", account: "alice", expected: "newer" }));
    await render();
    expect(host.querySelector(".toast")?.textContent ?? "").not.toContain(t("app.updated", { version: __APP_VERSION__ }));
    expect(state.report).toHaveBeenCalledWith("WARN", "Update reload landed on the old build", {
      running: __APP_VERSION__,
      expected: "newer",
    });
  });

  it("shows one update notice when the reload landed on the expected build", async () => {
    sessionStorage.setItem(UPDATE_RESUME_KEY, JSON.stringify({ view: "stats", account: "alice", expected: __APP_VERSION__ }));
    await render();
    expect(host.querySelector(".toast")?.textContent).toContain(t("app.updated", { version: __APP_VERSION__ }));
  });

  it("shows the update notice only after the delayed session renders and times it once", async () => {
    Reflect.deleteProperty(window, "requestIdleCallback");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    let release!: () => void;
    authGate = new Promise<void>((done) => { release = done; });
    sessionStorage.setItem(UPDATE_RESUME_KEY, JSON.stringify({ view: "catalog", account: "alice", expected: __APP_VERSION__ }));
    await act(async () => { root.render(<StrictMode><App/></StrictMode>); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
    expect(host.querySelector(".toast")).toBeNull();

    await act(async () => { release(); });
    await untilFake(() => host.querySelector(".toast") !== null, "update notice after session");
    expect(host.querySelectorAll(".toast")).toHaveLength(1);
    expect(host.querySelector(".toast")?.textContent).toContain(t("app.updated", { version: __APP_VERSION__ }));

    await act(async () => { await vi.advanceTimersByTimeAsync(3200); });
    expect(host.querySelector(".toast")).toBeNull();
  });

  it("waits for a required password change before showing the update notice", async () => {
    Reflect.deleteProperty(window, "requestIdleCallback");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    account = { ...account, mustChangePassword: true };
    sessionStorage.setItem(UPDATE_RESUME_KEY, JSON.stringify({ view: "catalog", account: "alice", expected: __APP_VERSION__ }));
    await act(async () => { root.render(<StrictMode><App/></StrictMode>); });
    await untilFake(() => host.querySelector("form.login-card") !== null, "required password form");
    await act(async () => { await vi.advanceTimersByTimeAsync(3500); });
    expect(host.querySelector(".toast")).toBeNull();

    const inputs = host.querySelectorAll<HTMLInputElement>("form.login-card input");
    await setInputNow(inputs[0]!, "old-password");
    await setInputNow(inputs[1]!, "new-password");
    await setInputNow(inputs[2]!, "new-password");
    await act(async () => {
      host.querySelector<HTMLButtonElement>("form.login-card button.primary")!.click();
      await vi.advanceTimersByTimeAsync(0);
    });
    await untilFake(() => host.querySelector(".app-shell") !== null, "main interface");
    await untilFake(() => host.querySelector(".toast") !== null, "update notice after password change");

    expect(host.querySelectorAll(".toast")).toHaveLength(1);
    expect(host.querySelector(".toast")?.textContent).toContain(t("app.updated", { version: __APP_VERSION__ }));
    await act(async () => { await vi.advanceTimersByTimeAsync(3200); });
    expect(host.querySelector(".toast")).toBeNull();
  });
});

describe("asking the phone app whether the page may be left", () => {
  it("is available for the app shell and reports an empty page as free", async () => {
    phoneBridge();
    await render();
    await until(() => window.stremioOfflineLeave !== undefined, "leave guard");
    await expect(window.stremioOfflineLeave!()).resolves.toEqual({ busy: false });
  });

  it("is busy while the player is open", async () => {
    settings.startView = "home";
    phoneBridge();
    await render();
    await until(() => host.querySelector("[data-testid=home]") !== null, "home");
    await click(host.querySelector("[data-testid=home] button"), "play");
    await until(() => host.querySelector("[data-testid=player]") !== null, "player");
    await expect(window.stremioOfflineLeave!()).resolves.toEqual({ busy: true });
  });

  it("is busy when a form has words typed into it", async () => {
    phoneBridge();
    await render();
    const search = host.querySelector<HTMLInputElement>(".searchbar input")!;
    await setInput(search, "heat");
    await expect(window.stremioOfflineLeave!()).resolves.toEqual({ busy: true });
  });

  it("waits for a save on its way before answering", async () => {
    phoneBridge();
    await render();
    const release = heldProgress();
    const saving = api.saveProgress({ key: "movie:tt1", position: 1, duration: 2 });
    let answered = false;
    const leaving = window.stremioOfflineLeave!().then((answer) => { answered = true; return answer; });
    await Promise.resolve();
    expect(answered).toBe(false);
    release();
    await saving;
    await expect(leaving).resolves.toEqual({ busy: false });
  });

  it("stops waiting when the save fails", async () => {
    phoneBridge();
    await render();
    state.progressFails = true;
    const release = heldProgress();
    const saving = api.saveProgress({ key: "movie:tt1", position: 1, duration: 2 }).catch(() => undefined);
    let answered = false;
    const leaving = window.stremioOfflineLeave!().then((answer) => { answered = true; return answer; });
    await Promise.resolve();
    expect(answered).toBe(false);
    release();
    await saving;
    await expect(leaving).resolves.toEqual({ busy: false });
  });

  it("gives a save that never ends four seconds", async () => {
    phoneBridge();
    await render();
    const release = heldProgress();
    const saving = api.saveProgress({ key: "movie:tt1", position: 1, duration: 2 }).catch(() => undefined);
    vi.useFakeTimers();
    let answer: { busy: boolean } | undefined;
    const leaving = window.stremioOfflineLeave!().then((value) => { answer = value; });
    await vi.advanceTimersByTimeAsync(3_999);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await leaving;
    expect(answer).toEqual({ busy: false });
    release();
    await saving;
  });
});

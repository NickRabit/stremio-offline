import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { setLocale } from "./i18n";
import { en } from "./i18n/en";
import type { Catalog, Meta, Settings } from "./types";
import { emptyViews } from "./views";

const crash = vi.hoisted(() => ({ home: false, filters: false }));

vi.mock("./Home", () => ({
  Home: () => {
    if (crash.home) throw new Error("home crashed");
    return null;
  },
}));

vi.mock("./CatalogFilters", async () => {
  const actual = await vi.importActual<typeof import("./CatalogFilters")>("./CatalogFilters");
  return {
    ...actual,
    CatalogFilters: (props: Parameters<typeof actual.CatalogFilters>[0]) => {
      if (crash.filters) throw new Error("catalogue filters crashed");
      return actual.CatalogFilters(props);
    },
  };
});

vi.mock("./CatalogueTitleDetail", async () => {
  const actual = await vi.importActual<typeof import("./CatalogueTitleDetail")>("./CatalogueTitleDetail");
  return {
    ...actual,
    CatalogueTitleDetail: () => {
      throw new Error("detail crashed");
    },
  };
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

const catalogs: Catalog[] = [{
  addonKey: "alpha", addonName: "Alpha", type: "movie", id: "top", name: "Top",
  extra: [{ name: "genre", options: ["Action"] }],
}];
const film: Meta = { id: "tt1", type: "movie", name: "Heat" };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let root: Root;
let host: HTMLDivElement;
let consoleError: ReturnType<typeof vi.spyOn>;
let downloadReads: string[];
let jobsBody: Array<Record<string, unknown>>;
let statusBody: Record<string, unknown>;
let statusLost: false | "gone" | "silent" = false;
let catalogsLost = false;
let settingsRefused = false;
let authMeReply: () => Response | Promise<Response>;
let profilesReply: () => Response | Promise<Response>;
let deviceCredentialCalls: number;
let requestEvents: string[] | undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  sessionStorage.clear();
  localStorage.clear();
  crash.home = false;
  crash.filters = false;
  settings.startView = "catalog";
  statusBody = { status: "ok", version: "test", searchEverywhere: false };
  statusLost = false;
  catalogsLost = false;
  settingsRefused = false;
  downloadReads = [];
  jobsBody = [];
  authMeReply = () => json({ username: "alice", role: "admin", language: "en", canSwitch: true });
  profilesReply = () => json({
    profiles: [{ id: "alice", username: "alice", unlock: "none", current: true }],
    canAdd: true,
    canSignOut: true,
    canRemove: true,
  });
  deviceCredentialCalls = 0;
  requestEvents = undefined;
  consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubGlobal("matchMedia", () => ({
    matches: false, media: "", onchange: null,
    addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = () => undefined;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://test");
    if (url.pathname === "/api/status") {
      if (statusLost === "silent") throw new DOMException("timed out", "TimeoutError");
      if (statusLost) throw new TypeError("Failed to fetch");
      return json(statusBody);
    }
    if (url.pathname === "/api/auth/me") return authMeReply();
    if (url.pathname === "/api/profiles") return profilesReply();
    if (url.pathname === "/api/auth/logout" && init?.method === "POST") {
      requestEvents?.push("logout");
      return json({ remaining: 1 });
    }
    if (url.pathname === "/api/auth/device" && init?.method === "POST") {
      deviceCredentialCalls += 1;
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/api/addons") return json([]);
    if (url.pathname === "/api/catalogs") return catalogsLost ? json({ error: "away" }, 500) : json(catalogs);
    if (url.pathname === "/api/searchable") return json([]);
    if (url.pathname === "/api/catalog") return json([film]);
    if (url.pathname === "/api/search/state") return json({ saveHistory: false, liveSearch: false, defaultOrder: "source", recent: [] });
    if (url.pathname === "/api/search/preferences") return json({ liveSearch: false });
    if (url.pathname === "/api/settings") return settingsRefused && init?.method && init.method !== "GET" ? json({ error: "disk full" }, 500) : json(settings);
    if (url.pathname === "/api/libraries") return json([]);
    if (url.pathname === "/api/views") return json(emptyViews());
    if (url.pathname === "/api/languages") return json([]);
    if (url.pathname === "/api/downloads") {
      downloadReads.push(url.search);
      return json({ jobs: url.searchParams.get("active") === "1" ? jobsBody.filter((job) => job.status === "downloading") : jobsBody, halt: null, deviceTransfers: [] });
    }
    if (url.pathname === "/api/follows") return json({ follows: [] });
    if (url.pathname === "/api/new-episodes") return json({ items: [] });
    if (url.pathname === "/api/source-profiles") return json({ profiles: [] });
    if (url.pathname === "/api/remote-libraries") return json({ libraries: [] });
    if (url.pathname === "/api/home") return json({ generatedAt: "", order: [], rows: {} });
    if (url.pathname === "/api/library/browse") return json({ path: "", items: [], total: 0, pending: false });
    if (url.pathname === "/api/library/scan") return json({ status: "idle", total: 0, done: 0, matched: 0, skipped: 0, failed: 0 });
    if (url.pathname === "/api/library/suggestions") return json({ items: [], total: 0 });
    if (url.pathname === "/api/library/ops") return json({ jobs: [] });
    if (url.pathname === "/api/progress") return json([]);
    if (url.pathname === "/api/watchlist") return json([]);
    if (url.pathname === "/api/avatar/presets") return json({ presets: [] });
    if (url.pathname.startsWith("/api/meta/")) return json(film);
    if (url.pathname.startsWith("/api/streams/") || url.pathname.startsWith("/api/stream-sources/") || url.pathname.startsWith("/api/subtitles/")) return json([]);
    return json({}, 404);
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  consoleError.mockRestore();
  vi.unstubAllGlobals();
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((done) => setTimeout(done, 0));
  });
};

const until = async (ready: () => boolean, label: string) => {
  for (let step = 0; step < 80 && !ready(); step += 1) await flush();
  expect(ready(), `${label}: ${host.textContent ?? ""}`).toBe(true);
};

const navButton = (label: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("nav button")].find((button) => button.getAttribute("aria-label") === label);

describe("view boundaries in App", () => {
  it("keeps the sidebar when Home crashes and clears the message on another view", async () => {
    crash.home = true;
    settings.startView = "home";
    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector("main [role=alert]") !== null, "home alert");

    expect(host.querySelector("main [role=alert]")?.textContent).toContain(en["viewError.message"]);
    expect(navButton(en["nav.library"])).toBeTruthy();
    expect(host.querySelector("aside.sidebar")).not.toBeNull();

    await act(async () => { navButton(en["nav.library"])!.click(); });
    await until(() => host.querySelector("[role=alert]") === null, "alert cleared by the library view");
    expect(host.querySelector("aside.sidebar")).not.toBeNull();
  });

  // The catalogue is written inline in App, so its elements are built while App renders; the
  // boundary has to build them itself to catch an error thrown there.
  it("keeps the sidebar when an expression inside the inline catalogue throws", async () => {
    crash.filters = true;
    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector("main [role=alert]") !== null, "catalogue alert");

    expect(host.querySelector("main [role=alert]")?.textContent).toContain(en["viewError.message"]);
    expect(host.querySelector("aside.sidebar")).not.toBeNull();
  });

  it("keeps the detail back button when the title detail crashes", async () => {
    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector(".poster-card") !== null, "catalogue card");
    await act(async () => { host.querySelector<HTMLButtonElement>(".poster-card")!.click(); });
    await until(() => host.querySelector("button.detail-info") !== null, "open detail");
    await act(async () => { host.querySelector<HTMLButtonElement>("button.detail-info")!.click(); });
    await until(() => host.querySelector("section.browse-panel [role=alert]") !== null, "detail alert");

    const panel = host.querySelector("section.browse-panel");
    expect(panel?.querySelector("[role=alert]")?.textContent).toContain(en["viewError.message"]);
    expect(panel?.querySelector("button.library-back")?.getAttribute("aria-label")).toBe(en["mediaServer.back"]);
    expect(panel?.querySelector(".browse-scroll [role=alert]")).not.toBeNull();
  });
});

const waitForChip = async () => {
  for (let step = 0; step < 80; step += 1) {
    if (host.querySelector(".topbar .online")) return;
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
      else await new Promise((done) => setTimeout(done, 0));
    });
  }
  expect(host.querySelector(".topbar .online"), "header chip").not.toBeNull();
};

describe("header internet chip", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("shows No internet when status reports offline", async () => {
    statusBody = { status: "ok", version: "test", searchEverywhere: false, internet: "offline" };
    await act(async () => { root.render(<App/>); });
    await waitForChip();
    const chip = host.querySelector(".topbar .online")!;
    expect(chip.classList.contains("offline")).toBe(true);
    expect(chip.textContent).toContain(en["app.serverNoInternet"]);
    expect(chip.getAttribute("title")).toBe(en["app.serverNoInternetHint"]);
    expect(chip.getAttribute("role")).toBe("status");
  });

  it("returns to Server online after a later poll", async () => {
    vi.useFakeTimers();
    statusBody = { status: "ok", version: "test", searchEverywhere: false, internet: "offline" };
    await act(async () => { root.render(<App/>); });
    await waitForChip();
    expect(host.querySelector(".topbar .online")!.textContent).toContain(en["app.serverNoInternet"]);
    statusBody = { status: "ok", version: "test", searchEverywhere: false, internet: "online" };
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(host.querySelector(".topbar .online")!.textContent).toContain(en["app.serverOnline"]);
    expect(host.querySelector(".topbar .online")!.classList.contains("offline")).toBe(false);
  });

  it.each(["gone", "silent"] as const)("says the server is away after two lost polls (%s), and takes it back once it answers", async (way) => {
    vi.useFakeTimers();
    await act(async () => { root.render(<App/>); });
    await waitForChip();
    statusLost = way;
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(host.querySelector(".topbar .online")!.textContent).toContain(en["app.serverOnline"]);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(host.querySelector(".topbar .online")!.textContent).toContain(en["tv.offlineTitle"]);
    statusLost = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(host.querySelector(".topbar .online")!.textContent).toContain(en["app.serverOnline"]);
  });

  it("treats a missing internet field as online", async () => {
    await act(async () => { root.render(<App/>); });
    await waitForChip();
    const chip = host.querySelector(".topbar .online")!;
    expect(chip.classList.contains("offline")).toBe(false);
    expect(chip.textContent).toContain(en["app.serverOnline"]);
  });
});

it("offers another try when the catalogues could not be read, and shows them once they are", async () => {
  catalogsLost = true;
  await act(async () => { root.render(<App/>); });
  await waitForChip();
  await act(async () => { [...host.querySelectorAll<HTMLButtonElement>("nav button")].find((button) => button.textContent?.includes(en["nav.catalog"]))!.click(); });
  await vi.waitFor(() => expect(host.querySelector(".catalog-view .empty h3")!.textContent).toBe(en["detail.row.failed"]));
  catalogsLost = false;
  await act(async () => { host.querySelector<HTMLButtonElement>(".catalog-view .empty button")!.click(); });
  await vi.waitFor(() => expect(host.querySelector(".catalog-view .filterbar")).not.toBeNull());
});

describe("saving a key in Settings", () => {
  it("goes back to the stored language when the server refused another one", async () => {
    settingsRefused = true;
    sessionStorage.setItem("stremio-offline-settings-tab", "general");
    await act(async () => { root.render(<App/>); });
    await until(() => navButton("Settings") !== undefined, "menu");
    await act(async () => { navButton("Settings")!.click(); });
    const select = () => host.querySelector<HTMLSelectElement>(".language-section select");
    await until(() => select() !== null, "language");
    await act(async () => { select()!.value = "sk"; select()!.dispatchEvent(new Event("change", { bubbles: true })); });
    await until(() => host.textContent!.includes("disk full"), "the refusal");
    expect(select()!.value).toBe("en");
    expect(navButton("Settings")).toBeDefined();
  });

  it("keeps the typed key when the server refused it", async () => {
    settingsRefused = true;
    sessionStorage.setItem("stremio-offline-settings-tab", "services");
    await act(async () => { root.render(<App/>); });
    await until(() => navButton("Settings") !== undefined, "menu");
    await act(async () => { navButton("Settings")!.click(); });
    const field = () => host.querySelector<HTMLInputElement>('input[aria-label="TMDB key"], .credentials-section input');
    await until(() => field() !== null, "TMDB field");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), "abc123");
      field()!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { host.querySelector<HTMLButtonElement>(".credentials-section button.primary")!.click(); });
    await until(() => host.textContent!.includes("disk full"), "the refusal");
    expect(field()!.value).toBe("abc123");
  });
});

describe("the downloads poll outside Downloads", () => {
  afterEach(() => { vi.useRealTimers(); });

  const job = (id: string, status: string) => ({ id, title: id, status, received: 0, attempts: 0, createdAt: "2026-01-01T00:00:00.000Z" });

  it("asks for unfinished jobs alone, and for the whole list once one of them is gone", async () => {
    vi.useFakeTimers();
    jobsBody = [job("old", "completed")];
    await act(async () => { root.render(<App/>); });
    await waitForChip();
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    downloadReads.length = 0;

    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(downloadReads).toEqual(["?active=1", "?active=1"]);

    jobsBody = [job("old", "completed"), job("new", "downloading")];
    downloadReads.length = 0;
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(downloadReads).toEqual(["?active=1", "?active=1"]);
    expect(host.querySelector("button[aria-label='Downloads'] b")?.textContent).toBe("1");

    jobsBody = [job("old", "completed"), job("new", "completed")];
    downloadReads.length = 0;
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(downloadReads).toEqual(["?active=1", ""]);
    expect(host.querySelector("button[aria-label='Downloads'] b")).toBeNull();
  });

  it("announces a download that came and finished between two reads", async () => {
    vi.useFakeTimers();
    jobsBody = [job("old", "completed")];
    await act(async () => { root.render(<App/>); });
    await waitForChip();
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    jobsBody = [job("old", "completed"), job("quick", "completed")];
    let told = "";
    for (let second = 0; second < 65; second += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      told += host.textContent;
    }
    expect(told).toContain("quick");
    expect(told).not.toContain("old");
  });

  it("still re-reads the finished history once a minute", async () => {
    vi.useFakeTimers();
    await act(async () => { root.render(<App/>); });
    await waitForChip();
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    downloadReads.length = 0;
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(downloadReads.filter((query) => query === "")).toHaveLength(1);
  });
});

describe("remembered accounts at start-up", () => {
  const profiles = {
    profiles: [{ id: "usr_bob", username: "Bob", unlock: "none", current: false }],
    canAdd: true,
    canSignOut: true,
    canRemove: true,
  };

  it("renders the full-page chooser when an anonymous request still has remembered accounts", async () => {
    authMeReply = () => json({ error: "Not signed in.", messageKey: "err.notSignedIn" }, 401);
    profilesReply = () => json(profiles);
    await act(async () => { root.render(<App/>); });
    await until(() => document.body.querySelector(".profile-switcher-full") !== null, "remembered-account chooser");

    expect(document.body.querySelector(".profile-switcher-full .identify-head h2")?.textContent).toBe(en["profiles.whoIsWatching"]);
    expect(host.querySelector(".login-card")).toBeNull();
    expect(document.body.textContent).toContain("Bob");
  });

  it("renders the ordinary sign-in screen when the remembered-account list is also unauthorized", async () => {
    authMeReply = () => json({ error: "Not signed in.", messageKey: "err.notSignedIn" }, 401);
    profilesReply = () => json({ error: "Not signed in.", messageKey: "err.notSignedIn" }, 401);
    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector(".login-card") !== null, "sign-in screen");

    expect(document.body.querySelector(".profile-switcher")).toBeNull();
    expect(host.textContent).toContain(en["auth.signInLead"]);
  });

  it("requests a missing device credential once after /auth/me succeeds", async () => {
    authMeReply = () => json({ username: "alice", role: "admin", language: "en", canSwitch: true, deviceCredential: false });
    await act(async () => { root.render(<App/>); });
    await until(() => deviceCredentialCalls === 1, "device credential request");
    await flush();

    expect(deviceCredentialCalls).toBe(1);
  });

  it("asks for no device credential as a child, whom the server refuses it", async () => {
    authMeReply = () => json({ username: "kid", role: "user", child: true, language: "en", canSwitch: true, deviceCredential: false });
    await act(async () => { root.render(<App/>); });
    await until(() => Boolean(host.querySelector("aside.sidebar nav")), "the child's menu");
    await flush();

    expect(deviceCredentialCalls).toBe(0);
  });
});

describe("account changes in App", () => {
  it("announces a sign-out before confirming the viewer", async () => {
    requestEvents = [];
    let meCalls = 0;
    let releaseIdentity!: () => void;
    const identityRequested = vi.fn();
    authMeReply = () => {
      meCalls += 1;
      if (meCalls === 1) return json({ username: "alice", role: "admin", language: "en", canSwitch: true });
      return new Promise<Response>((resolve) => {
        requestEvents?.push("me");
        identityRequested();
        releaseIdentity = () => resolve(json({ error: "Not signed in.", messageKey: "err.notSignedIn" }, 401));
      });
    };
    vi.stubGlobal("BroadcastChannel", class {
      addEventListener() {}
      removeEventListener() {}
      postMessage(message: unknown) { requestEvents?.push(`announce:${(message as { type?: string }).type}`); }
      close() {}
    });
    await act(async () => { root.render(<App/>); });
    await until(() => host.querySelector(".account-trigger") !== null, "app shell");

    await act(async () => { host.querySelector<HTMLButtonElement>(".account-trigger")!.click(); });
    await flush();
    const signOut = [...document.querySelectorAll<HTMLButtonElement>(".account-menu [role='menuitem']")]
      .find((entry) => entry.textContent?.trim() === en["app.signOut"])!;
    await act(async () => { signOut.click(); });
    await until(() => identityRequested.mock.calls.length === 1, "viewer confirmation");

    expect(requestEvents).toEqual(["logout", "announce:account-changed", "me"]);
    await act(async () => { releaseIdentity(); });
    await flush();
  });
});

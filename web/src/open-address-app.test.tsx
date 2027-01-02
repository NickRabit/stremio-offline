import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { setLocale } from "./i18n";
import { en } from "./i18n/en";
import type { Settings } from "./types";
import { emptyViews } from "./views";

const state = vi.hoisted(() => ({
  account: null as { username: string; role: "admin" | "user"; language: "en"; canSwitch: boolean; child?: boolean; catalogue?: boolean; pocket?: boolean } | null,
  expired: false,
  restricted: false,
  searchEverywhere: false,
  statusGate: null as Promise<void> | null,
  metaName: "Metadata title",
  browseRows: [] as Array<Record<string, unknown>>,
  requests: [] as Array<{ method: string; path: string }>,
  report: vi.fn(),
}));

vi.mock("./diagnostics", () => ({ report: state.report }));

const homeCards = vi.hoisted(() => ["resume-file", "tonight", "favorite"].map((kind) => ({
  kind, key: "films/Heat/Heat.mkv", path: "films/Heat/Heat.mkv", itemKind: "file", title: kind === "resume-file" ? "Heat" : { type: "movie", id: "tt1" }, label: "Heat",
  identity: { type: "movie", id: "tt1" },
})));

vi.mock("./Home", () => ({
  Home: ({ onPlay, onOpenCatalogue }: { onPlay: (card: unknown) => void; onOpenCatalogue: (card: unknown) => void }) => <div data-testid="home">
    <button onClick={() => onPlay({
      kind: "completed", key: "played", title: "Played", path: "/media/played.mkv", completedAt: "",
    })}>Play</button>
    {homeCards.map((card) => <button key={card.kind} data-testid={card.kind} onClick={() => onOpenCatalogue(card)}/>)}
  </div>,
}));

vi.mock("./Player", () => ({
  Player: ({ open, onClose }: { open: boolean; onClose: () => void }) =>
    open ? <section data-testid="player"><button onClick={onClose}>Close player</button></section> : null,
}));

vi.mock("./Stats", () => ({
  StatsPanel: () => <div data-testid="stats">Statistics</div>,
}));

vi.mock("./FollowingPage", () => ({
  FollowingPage: () => <div data-testid="following">Following</div>,
}));

vi.mock("./DownloadsPage", () => ({
  Downloads: () => <div data-testid="downloads">Downloads</div>,
}));

vi.mock("./SettingsPage", async () => {
  const React = await import("react");
  const sections = await import("./settings-sections");
  return {
    SettingsPage: () => {
      const [section] = React.useState(() => sections.peekPendingSettingsSection());
      React.useEffect(() => { sections.consumePendingSettingsSection(); }, []);
      return <section data-testid="settings" data-section={section ?? ""}/>;
    },
  };
});

vi.mock("./CatalogueTitleDetail", async () => {
  const React = await import("react");
  const { TitleExtrasActions } = await import("./TitleExtras");
  return {
    catalogueStreamId: (target: { id: string; season?: number; episode?: number; videoId?: string }) =>
      target.videoId ?? (target.season != null && target.episode != null ? `${target.id}:${target.season}:${target.episode}` : target.id),
    CatalogueTitleDetail: ({ target, onRead }: {
      target: { type: string; id: string; name: string; season?: number; episode?: number };
      onRead?: (state: unknown) => void;
    }) => {
      const extras = React.useContext(TitleExtrasActions);
      React.useEffect(() => {
        onRead?.({
          meta: { id: target.id, type: target.type, name: state.metaName },
          target,
          pending: false,
          playable: false,
        });
      }, [target.type, target.id, target.name]);
      return <section data-testid="title" data-name={target.name} data-type={target.type} data-id={target.id}
        data-season={target.season ?? ""} data-episode={target.episode ?? ""}>
        <button data-testid="related-title" onClick={() => extras.openTitle({
          type: "movie", id: `${target.id}-related`, name: `${target.name} related`,
        })}>Related</button>
      </section>;
    },
  };
});

vi.mock("./RemoteLibraryBrowser", async () => {
  const React = await import("react");
  return {
    RemoteLibraryBrowser: ({ initialTarget, resetSignal, onOpenChange, onOpenItemChange }: {
      initialTarget?: { libraryId: string; itemId: string; nonce: number; play?: boolean };
      resetSignal?: number;
      onOpenChange?: (open: boolean) => void;
      onOpenItemChange?: (item: { library: string; item: string } | null) => void;
    }) => {
      const [target, setTarget] = React.useState<typeof initialTarget>(initialTarget);
      const seenReset = React.useRef(resetSignal ?? 0);
      React.useEffect(() => {
        if (resetSignal === undefined || resetSignal === seenReset.current) return;
        seenReset.current = resetSignal;
        setTarget(undefined);
        onOpenChange?.(false);
      }, [resetSignal]);
      React.useEffect(() => {
        if (!initialTarget) return;
        setTarget(initialTarget);
        onOpenChange?.(true);
      }, [initialTarget?.libraryId, initialTarget?.itemId, initialTarget?.nonce]);
      React.useEffect(() => {
        onOpenItemChange?.(target ? { library: target.libraryId, item: target.itemId } : null);
      }, [target?.libraryId, target?.itemId, onOpenItemChange]);
      React.useEffect(() => () => { onOpenItemChange?.(null); }, [onOpenItemChange]);
      return <div data-testid="remote" data-target={JSON.stringify(target ?? null)}
        data-play={target?.play === true ? "yes" : "no"}>
        {target && <button data-testid="remote-back" onClick={() => {
          setTarget(undefined);
          onOpenChange?.(false);
        }}>Back</button>}
      </div>;
    },
  };
});

vi.mock("./LocalLibraryDetail", () => ({
  LocalLibraryDetail: ({ item }: { item: { kind: string; path: string; size?: number; match?: string } }) =>
    <div data-testid="local-detail" data-kind={item.kind} data-path={item.path}
      data-size={item.size ?? ""} data-match={item.match ?? ""}/>,
  boundRef: () => null,
  forgetKnownSeries: () => undefined,
}));

vi.mock("./AvatarPicker", () => ({
  AvatarPicker: ({ onPreset }: { onPreset: (preset: string) => void }) => <div data-testid="avatar-picker">
    <button type="button" onClick={() => onPreset("tiger")}>Avatar</button>
  </div>,
}));

import { App } from "./App";
import { api } from "./api";
import { resetDraftsForTests } from "./unsaved-drafts";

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

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const setUserAgent = (value: string) => {
  Object.defineProperty(window.navigator, "userAgent", { configurable: true, get: () => value });
};
type BridgeMessage = { type?: string; account?: unknown; place?: unknown };
const phoneBridge = (implementation?: (message: BridgeMessage) => void) => {
  setUserAgent("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 StremioOfflinePhone/0.9.18");
  Object.defineProperty(window.navigator, "serviceWorker", { configurable: true, value: undefined });
  const postMessage = vi.fn<(message: BridgeMessage) => void>();
  if (implementation) postMessage.mockImplementation(implementation);
  Object.defineProperty(window, "webkit", {
    configurable: true,
    value: { messageHandlers: { stremioOffline: { postMessage } } },
  });
  return postMessage;
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetDraftsForTests();
  setLocale("en");
  sessionStorage.clear();
  localStorage.clear();
  settings.startView = "catalog";
  state.account = { username: "alice", role: "admin", language: "en", canSwitch: true };
  state.expired = false;
  state.restricted = false;
  state.searchEverywhere = false;
  state.statusGate = null;
  state.metaName = "Metadata title";
  state.browseRows = [];
  state.requests.length = 0;
  state.report.mockClear();
  originalUserAgent = Object.getOwnPropertyDescriptor(window.navigator, "userAgent");
  setUserAgent("Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36");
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
    state.requests.push({ method, path: url.pathname });
    if (state.expired) return json({ error: "Session expired", code: "SESSION_EXPIRED" }, 401);
    if (url.pathname === "/api/status") {
      await state.statusGate;
      return json({ status: "ok", version: "test", searchEverywhere: state.searchEverywhere, restricted: state.restricted });
    }
    if (url.pathname === "/api/auth/me") {
      return state.account
        ? json(state.account)
        : json({ error: "Not signed in", code: "NOT_SIGNED_IN" }, 401);
    }
    if (url.pathname === "/api/auth/login" && method === "POST") {
      return state.account ? json(state.account) : json({ error: "Not signed in" }, 401);
    }
    if (url.pathname === "/api/profiles") return json({
      profiles: state.account ? [state.account] : [], canAdd: true, canSignOut: true, canRemove: true,
    });
    if (url.pathname === "/api/addons") return json([]);
    if (url.pathname === "/api/catalogs") return json([]);
    if (url.pathname === "/api/searchable") return json([]);
    if (url.pathname === "/api/catalog") return json([]);
    if (url.pathname === "/api/search/state") return json({ saveHistory: false, liveSearch: false, defaultOrder: "source", recent: [] });
    if (url.pathname === "/api/search/preferences") return json({ liveSearch: false });
    if (url.pathname === "/api/settings") return json(settings);
    if (url.pathname === "/api/auth/avatar") return json({ avatar: { kind: "preset", value: "tiger" } });
    if (url.pathname === "/api/libraries") return json([]);
    if (url.pathname === "/api/views") return json(emptyViews());
    if (url.pathname === "/api/languages") return json([]);
    if (url.pathname === "/api/downloads") return json({ jobs: [], halt: null, deviceTransfers: [] });
    if (url.pathname === "/api/follows") return json({ follows: [] });
    if (url.pathname === "/api/new-episodes") return json({ items: [] });
    if (url.pathname === "/api/source-profiles") return json({ profiles: [] });
    if (url.pathname === "/api/remote-libraries") return json({ libraries: [] });
    if (url.pathname === "/api/home") return json({ generatedAt: "", order: [], rows: {} });
    if (url.pathname === "/api/network") return json({ away: false });
    if (url.pathname === "/api/parties") return json({ parties: [] });
    if (url.pathname === "/api/library/browse") {
      const path = url.searchParams.get("path") ?? "";
      const parentOf = (value: string) => value.includes("/") ? value.slice(0, value.lastIndexOf("/")) : "";
      const items = state.browseRows.filter((row) => parentOf(String(row.path ?? "")) === path);
      return json({ path, items, total: items.length, pending: false });
    }
    if (url.pathname === "/api/library/scan") return json({ status: "idle", total: 0, done: 0, matched: 0, skipped: 0, failed: 0 });
    if (url.pathname === "/api/library/suggestions") return json({ items: [], total: 0 });
    if (url.pathname === "/api/library/ops") return json({ jobs: [] });
    if (url.pathname === "/api/library/source") return json({
      sourceId: "played", kind: "library", playable: true, localPath: "/media/played.mkv",
    });
    if (url.pathname === "/api/progress" || url.pathname === "/api/watchlist" || url.pathname === "/api/favorites/list") return json([]);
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  if (originalUserAgent) Object.defineProperty(window.navigator, "userAgent", originalUserAgent);
  else Reflect.deleteProperty(window.navigator, "userAgent");
  Reflect.deleteProperty(window, "webkit");
  Reflect.deleteProperty(window.navigator, "serviceWorker");
  history.replaceState(null, "", "/");
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((done) => setTimeout(done, 0));
  });
};
const pause = (ms = 200) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });

const until = async (ready: () => boolean, label: string) => {
  for (let step = 0; step < 100 && !ready(); step += 1) await flush();
  expect(ready(), label).toBe(true);
};

const render = async (url = "/", expectShell = true) => {
  history.replaceState({ keep: true }, "", url);
  await act(async () => { root.render(<App/>); });
  if (expectShell) await until(() => host.querySelector(".app-shell") !== null, "app shell");
  await flush();
};

const run = () => {
  expect(state.requests.filter((request) => request.method !== "GET")).toEqual([]);
  expect(state.requests.filter((request) =>
    request.path.startsWith("/api/playback")
    || request.path === "/api/device-download"
    || (request.path.startsWith("/api/downloads") && request.method !== "GET"))).toEqual([]);
};

const sendAddress = async (detail: string) => {
  await act(async () => {
    window.dispatchEvent(new CustomEvent("stremio-offline-open", { detail }));
  });
  await flush();
};

const remoteTarget = () => JSON.parse(host.querySelector("[data-testid=remote]")?.getAttribute("data-target") ?? "null") as
  { libraryId?: string; itemId?: string } | null;

describe("opening web addresses", () => {
  it("opens a view and removes only the address parameters", async () => {
    await render("/?keep=one&open=home&section=backup&id=tt9&plus=a%2Bb#place");
    await until(() => host.querySelector("[data-testid=home]") !== null, "home view");
    expect(location.search).toBe("?keep=one&plus=a%2Bb");
    expect(location.hash).toBe("#place");
    expect(history.state).toEqual({ keep: true });
    run();
  });

  it.each(["following", "downloads"])("keeps the existing direct route to %s", async (view) => {
    await render(`/?open=${view}&keep=1#place`);
    await until(() => host.querySelector(`[data-testid=${view}]`) !== null, `${view} view`);
    expect(location.search).toBe("?keep=1");
    expect(location.hash).toBe("#place");
    run();
  });

  it("opens a visible settings section", async () => {
    await render("/?open=settings&section=backup");
    await until(() => host.querySelector("[data-testid=settings]")?.getAttribute("data-section") === "backup", "settings section");
    expect(host.querySelector("main.view-settings")).not.toBeNull();
    run();
  });

  it("opens the party and avatar dialogs", async () => {
    await render("/?open=party");
    await until(() => document.querySelector(`[role=dialog][aria-label="${en["party.title"]}"]`) !== null, "party dialog");
    run();

    await act(async () => root.unmount());
    root = createRoot(host);
    await render("/?open=avatar");
    await until(() => host.querySelector("[data-testid=avatar-picker]") !== null, "avatar picker");
    run();
  });

  it.each(["party", "avatar"])("does not open %s on a restricted server", async (address) => {
    state.restricted = true;
    await render(`/?open=${address}`);
    await flush();
    expect(document.querySelector(".party-card")).toBeNull();
    expect(host.querySelector("[data-testid=avatar-picker]")).toBeNull();
    expect(location.search).toBe("");
  });

  it("opens settings without a section for a section this account cannot see", async () => {
    state.account = { ...state.account!, role: "user" };
    await render("/?open=settings&section=backup");
    await until(() => host.querySelector("[data-testid=settings]") !== null, "settings without section");
    expect(host.querySelector("[data-testid=settings]")?.getAttribute("data-section")).toBe("");
    run();
  });

  it("opens a title on the requested episode and fills its name from metadata", async () => {
    await render("/?open=title&type=series&id=show%201&season=2&episode=7");
    await until(() => host.querySelector("[data-testid=title]")?.getAttribute("data-name") === "Metadata title", "title name");
    const title = host.querySelector("[data-testid=title]")!;
    expect(title.getAttribute("data-type")).toBe("series");
    expect(title.getAttribute("data-season")).toBe("2");
    expect(title.getAttribute("data-episode")).toBe("7");
    expect(location.search).toBe("");
    run();
  });

  it("also opens a catalogue title on a restricted server", async () => {
    state.restricted = true;
    await render("/?open=title&type=movie&id=tt-restricted");
    await until(() => host.querySelector("[data-testid=title]")?.getAttribute("data-id") === "tt-restricted", "restricted title");
    expect(host.querySelector("main.view-title-detail")).not.toBeNull();
    run();
  });

  it("keeps the title id when metadata has no name", async () => {
    state.metaName = "";
    await render("/?open=title&type=movie&id=tt-without-name");
    await until(() => host.querySelector("[data-testid=title]") !== null, "title");
    await flush();
    expect(host.querySelector("[data-testid=title]")?.getAttribute("data-name")).toBe("tt-without-name");
  });

  it("opens a title over the allowed page when a child may not see its under page", async () => {
    state.account = { ...state.account!, role: "user", child: true, catalogue: true };
    await render("/?open=title&type=movie&id=tt-child&under=lists&list=lst");
    await until(() => host.querySelector("[data-testid=title]")?.getAttribute("data-id") === "tt-child", "child title");
    expect(host.querySelector(".lists-view")).toBeNull();
    await act(async () => { host.querySelector<HTMLButtonElement>(".library-back")!.click(); });
    await flush();
    expect(host.querySelector("main.view-home")).not.toBeNull();
  });

  it("marks the fallback placed when an offline session cannot open the title", async () => {
    const postMessage = phoneBridge();
    state.account = { ...state.account!, role: "user", pocket: true };
    await render("/?open=title&type=movie&id=tt-offline&under=following");
    await until(() => postMessage.mock.calls.some(([message]) => message.type === "placed"), "fallback placed");
    expect(host.querySelector("[data-testid=title]")).toBeNull();
    expect(host.querySelector("main.view-home")).not.toBeNull();
  });

  it.each(["resume", "favorites", "lists"] as const)("opens the %s page in the pocket", async (view) => {
    phoneBridge();
    state.account = { ...state.account!, role: "user", pocket: true };
    if (view === "resume") vi.spyOn(api, "resumeList").mockResolvedValue({ items: [], total: 0, pending: false });
    else if (view === "favorites") vi.spyOn(api, "favoritesList").mockResolvedValue({ items: [], total: 0, pending: false });
    else vi.spyOn(api, "lists").mockResolvedValue({ lists: [], available: false, mdblist: false, tmdb: false });

    await render(`/?open=${view}`);

    expect(host.querySelector(`main.view-${view}`)).not.toBeNull();
    expect(location.search).toBe("");
  });

  it.each(["resume", "favorites", "lists"] as const)("refuses the %s page for a child in the pocket, also by deep link", async (view) => {
    phoneBridge();
    state.account = { ...state.account!, role: "user", child: true, pocket: true };
    await render(`/?open=${view}`);
    expect(host.querySelector("main.view-home")).not.toBeNull();
    expect(host.querySelector(`main.view-${view}`)).toBeNull();
    expect(state.requests.some((request) => request.path.startsWith(
      view === "resume" ? "/api/resume" : view === "favorites" ? "/api/favorites" : "/api/lists",
    ))).toBe(false);
  });

  it("opens a saved favourite film at its file detail in the pocket", async () => {
    phoneBridge();
    state.account = { ...state.account!, role: "user", pocket: true };
    vi.spyOn(api, "favoritesList").mockResolvedValue({
      items: [{
        kind: "library", path: "Films/Heat.mkv", label: "Heat", itemKind: "file",
        here: { path: "Films/Heat.mkv", folder: false },
      }],
      total: 1, pending: false, syncedAt: "2026-12-29T17:40:00.000Z",
    });
    await render("/?open=favorites");
    await until(() => host.querySelector('[data-kind="favorite-library"]') !== null, "saved favourite");
    expect(host.textContent).toContain("As of");
    const card = host.querySelector<HTMLButtonElement>('[data-kind="favorite-library"]')!;
    card.focus();
    expect(document.activeElement).toBe(card);
    await act(async () => { card.click(); });
    await until(() => host.querySelector("[data-testid=local-detail]")?.getAttribute("data-path") === "Films/Heat.mkv",
      "favourite file detail");
    expect(host.querySelector("main.view-library")).not.toBeNull();
  });

  it("opens a saved series list item at its show page in the pocket", async () => {
    phoneBridge();
    state.account = { ...state.account!, role: "user", pocket: true };
    const summary = {
      id: "lst", name: "Weekend", sort: "manual" as const, own: true, owner: { id: "me", name: "Ada" },
      editable: true, pinned: false, count: 1, posters: [], updatedAt: "2026-01-01T00:00:00.000Z", shares: [],
    };
    state.browseRows = [
      { kind: "folder", path: "/Shows/Show", name: "Show", fileCount: 1, size: 1, match: "matched", titleType: "series" },
      {
        kind: "file", path: "/Shows/Show/S01E01.mkv", label: "Pilot", season: 1, episode: 1,
        size: 1, modified: "2026-01-01", match: "matched",
      },
    ];
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: false, tmdb: false, lists: [summary] });
    vi.spyOn(api, "list").mockResolvedValue({
      list: summary,
      items: [{
        type: "series", id: "show", name: "Show", addedAt: "2026-01-01T00:00:00.000Z",
        available: ["local"], here: { path: "/Shows/Show", folder: true, episodes: 1 },
      }],
      total: 1,
    });
    await render("/?open=lists&list=lst");
    await until(() => host.querySelector(".lists-items-grid .browse-open") !== null, "saved list item");
    const card = host.querySelector<HTMLButtonElement>(".lists-items-grid .browse-open")!;
    card.focus();
    expect(document.activeElement).toBe(card);
    await act(async () => { card.click(); });
    await until(() => host.querySelector("[data-testid=local-detail]")?.getAttribute("data-path")
      === "/Shows/Show/S01E01.mkv", "show page");
    expect(host.querySelector("main.view-library")).not.toBeNull();
    expect(host.textContent).toContain("Show");
  });

  it("waits for a late restricted status before deciding that home cannot be opened", async () => {
    const postMessage = phoneBridge();
    state.restricted = true;
    let release!: () => void;
    state.statusGate = new Promise<void>((resolve) => { release = resolve; });
    await render("/?open=title&type=movie&id=tt-restricted-under&under=home");
    await until(() => state.requests.some((request) => request.path === "/api/auth/me"), "sign-in");
    expect(postMessage.mock.calls.some(([message]) => message.type === "placed")).toBe(false);
    await act(async () => { release(); });
    await until(() => host.querySelector("[data-testid=title]")?.getAttribute("data-id") === "tt-restricted-under",
      "fallback title");
    await until(() => postMessage.mock.calls.some(([message]) => message.type === "placed"), "placed after restriction");
    expect(host.querySelector("main.view-catalog")).not.toBeNull();
  });

  it("opens a library file with its real row", async () => {
    state.browseRows = [{
      kind: "file", path: "/films/Červený & modrý + #1.mkv", label: "Červený & modrý + #1",
      season: null, episode: null, size: 123456, modified: "2026-01-01", match: "matched",
    }];
    await render(`/?open=file&path=${encodeURIComponent("/films/Červený & modrý + #1.mkv")}`);
    await until(() => host.querySelector("[data-testid=local-detail]")?.getAttribute("data-path")
      === "/films/Červený & modrý + #1.mkv", "file detail");
    const detail = host.querySelector("[data-testid=local-detail]")!;
    expect(detail.getAttribute("data-size")).toBe("123456");
    expect(detail.getAttribute("data-match")).toBe("matched");
    expect(location.search).toBe("");
    run();
  });

  it("keeps the file asked for last when the answer about the one before comes later", async () => {
    state.browseRows = ["Slow", "Quick"].map((name) => ({
      kind: "file", path: `/films/${name}.mkv`, label: name, season: null, episode: null, size: 1, modified: "2026-01-01", match: "matched",
    }));
    await render("/?open=library");
    await until(() => host.querySelector("main.view-library") !== null, "library");
    const answer = globalThis.fetch;
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).includes("query=Slow")) await held;
      return answer(input, init);
    }) as typeof fetch;
    const shown = () => host.querySelector("[data-testid=local-detail]")?.getAttribute("data-path");
    await sendAddress(`open=file&path=${encodeURIComponent("/films/Slow.mkv")}`);
    await sendAddress(`open=file&path=${encodeURIComponent("/films/Quick.mkv")}`);
    await until(() => shown() === "/films/Quick.mkv", "the file asked for last");
    release();
    await flush();
    await flush();
    expect(shown()).toBe("/films/Quick.mkv");
    run();
  });

  it("opens only the folder when the requested file is not there", async () => {
    await render(`/?open=file&path=${encodeURIComponent("/films/Missing.mkv")}`);
    await until(() => host.querySelector("main.view-library") !== null, "parent folder");
    expect(host.querySelector("[data-testid=local-detail]")).toBeNull();
    expect([...host.querySelectorAll(".crumbs button")].map((button) => button.textContent)).toContain("films");
    run();
  });

  it("opens a plain library folder", async () => {
    state.browseRows = [{
      kind: "folder", path: "/docs/Instructions", name: "Instructions", fileCount: 2,
      size: 20, match: "unmatched",
    }];
    await render(`/?open=folder&path=${encodeURIComponent("/docs/Instructions")}`);
    await until(() => host.querySelector("main.view-library") !== null, "folder");
    await flush();
    const current = host.querySelector('.crumbs button[disabled]:last-of-type');
    expect(current?.textContent).toBe("Instructions");
    expect(current?.hasAttribute("aria-current")).toBe(false);
    run();
  });

  it("opens a library folder that is a series as the series", async () => {
    state.browseRows = [{
      kind: "folder", path: "/shows/Show", name: "Show", fileCount: 3,
      size: 30, match: "matched", titleType: "series",
    }];
    await render("/?open=folder&path=%2Fshows%2FShow");
    await until(() => host.querySelector('.crumbs button[aria-current="page"]')?.textContent === "Show", "series folder");
    run();
  });

  it("opens a media-server item without playing it", async () => {
    await render("/?open=item&library=lib%201&item=item%202");
    await until(() => host.querySelector("[data-testid=remote]") !== null, "remote item");
    const remote = host.querySelector("[data-testid=remote]")!;
    expect(JSON.parse(remote.getAttribute("data-target") ?? "null")).toMatchObject({
      libraryId: "lib 1", itemId: "item 2",
    });
    expect(remote.getAttribute("data-play")).toBe("no");
    run();
  });

  it("ignores under for a file, and Back still returns through the library", async () => {
    state.browseRows = [{
      kind: "file", path: "/films/Heat.mkv", label: "Heat", season: null, episode: null, size: 1, modified: "", match: "matched",
    }];
    await render("/?open=file&path=%2Ffilms%2FHeat.mkv&under=lists&list=lst");
    await until(() => host.querySelector("[data-testid=local-detail]") !== null, "file detail");
    await act(async () => { host.querySelector<HTMLButtonElement>(".library-back")!.click(); });
    await flush();
    expect(host.querySelector("main.view-library")).not.toBeNull();
    expect(host.querySelector("[data-testid=local-detail]")).toBeNull();
  });

  it("ignores under for a folder, and Back still climbs its library folder", async () => {
    state.browseRows = [{
      kind: "folder", path: "/shows/Show", name: "Show", fileCount: 1, size: 1, match: "unmatched",
    }];
    await render("/?open=folder&path=%2Fshows%2FShow&under=lists&list=lst");
    await until(() => host.querySelector("main.view-library") !== null, "folder");
    await act(async () => { host.querySelector<HTMLButtonElement>(".library-back")!.click(); });
    await flush();
    expect(host.querySelector("main.view-library")).not.toBeNull();
    expect(host.querySelector('.crumbs button[disabled]:last-of-type')?.textContent).toBe("shows");
  });

  it("ignores under for a media-server item, and Back still closes it inside the library", async () => {
    await render("/?open=item&library=lib&item=item&under=lists&list=lst");
    await until(() => remoteTarget() !== null, "remote item");
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-testid=remote-back]")!.click(); });
    await flush();
    expect(host.querySelector("main.view-library")).not.toBeNull();
    expect(remoteTarget()).toBeNull();
  });

  it("keeps a favourite filter through Back and Forward from a title over it", async () => {
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    await render("/?open=title&type=movie&id=tt-favourite&under=favorites&filter=movies");
    await until(() => host.querySelector("[data-testid=title]")?.getAttribute("data-id") === "tt-favourite", "title over favourites");
    await act(async () => { host.querySelector<HTMLElement>("[data-testid=title]")!.click(); });
    await pause();
    await act(async () => { history.back(); });
    await pause();
    expect(host.querySelector("[data-testid=title]")).toBeNull();
    expect(host.querySelector("main")?.className).toContain("view-favorites");
    const movies = [...host.querySelectorAll<HTMLButtonElement>("main.view-favorites .filter-tabs button")]
      .find((button) => button.textContent === en["favorites.filterMovies"]);
    expect(movies?.getAttribute("aria-pressed")).toBe("true");
    await act(async () => { history.forward(); });
    await pause();
    expect(host.querySelector("[data-testid=title]")?.getAttribute("data-id")).toBe("tt-favourite");
    expect(host.querySelector("main.view-favorites")).not.toBeNull();
  });

  describe("address transitions with something already open", () => {
    type OpenBefore = "a title stack" | "a local detail" | "a library series" | "a media-server detail" | "settings";
    type OpenTarget = "view" | "settings" | "title" | "file" | "folder" | "item";
    const before = ["a title stack", "a local detail", "a library series", "a media-server detail", "settings"] as const;
    const targets = ["view", "settings", "title", "file", "folder", "item"] as const;
    const libraryRows = [{
      kind: "file", path: "/films/Origin.mkv", label: "Origin", season: null, episode: null,
      size: 1, modified: "2026-01-01", match: "matched",
    }, {
      kind: "file", path: "/films/Target.mkv", label: "Target", season: null, episode: null,
      size: 2, modified: "2026-01-01", match: "matched",
    }, {
      kind: "folder", path: "/shows/OriginShow", name: "OriginShow", fileCount: 1,
      size: 1, match: "matched", titleType: "series",
    }, {
      kind: "folder", path: "/docs/Target", name: "Target", fileCount: 1,
      size: 1, match: "unmatched",
    }];
    const addressOf: Record<OpenTarget, string> = {
      view: "open=home",
      settings: "open=settings",
      title: "open=title&type=movie&id=target-title",
      file: `open=file&path=${encodeURIComponent("/films/Target.mkv")}`,
      folder: `open=folder&path=${encodeURIComponent("/docs/Target")}`,
      item: "open=item&library=target-library&item=target-item",
    };

    const openBefore = async (kind: OpenBefore) => {
      if (kind === "a title stack") {
        await sendAddress("open=title&type=movie&id=origin-title");
        await until(() => host.querySelector("[data-testid=title]")?.getAttribute("data-id") === "origin-title", "first title");
        await act(async () => { host.querySelector<HTMLButtonElement>("[data-testid=related-title]")!.click(); });
        await until(() => host.querySelector("[data-testid=title]")?.getAttribute("data-id") === "origin-title-related", "title stack");
      } else if (kind === "a local detail") {
        await sendAddress(`open=file&path=${encodeURIComponent("/films/Origin.mkv")}`);
        await until(() => host.querySelector("[data-testid=local-detail]")?.getAttribute("data-path") === "/films/Origin.mkv", "local detail");
      } else if (kind === "a library series") {
        await sendAddress(`open=folder&path=${encodeURIComponent("/shows/OriginShow")}`);
        await until(() => host.querySelector('.crumbs button[aria-current="page"]')?.textContent === "OriginShow", "library series");
      } else if (kind === "a media-server detail") {
        await sendAddress("open=item&library=origin-library&item=origin-item");
        await until(() => remoteTarget()?.itemId === "origin-item", "media-server detail");
      } else {
        await sendAddress("open=settings&section=backup");
        await until(() => host.querySelector("[data-testid=settings]")?.getAttribute("data-section") === "backup", "settings");
      }
    };

    const priorIsGone = (kind: OpenBefore, target: OpenTarget) => {
      if (kind === "a title stack") {
        return host.querySelector('[data-testid=title][data-id="origin-title"], [data-testid=title][data-id="origin-title-related"]') === null;
      }
      if (kind === "a local detail") {
        return host.querySelector('[data-testid=local-detail][data-path="/films/Origin.mkv"]') === null;
      }
      if (kind === "a library series") {
        return ![...host.querySelectorAll(".crumbs button")].some((button) => button.textContent === "OriginShow");
      }
      if (kind === "a media-server detail") return remoteTarget()?.itemId !== "origin-item";
      return target === "title" || target === "settings" || host.querySelector("[data-testid=settings]") === null;
    };

    const priorIsStillOpen = (kind: OpenBefore) => {
      if (kind === "a title stack") return host.querySelector('[data-testid=title][data-id="origin-title-related"]') !== null;
      if (kind === "a local detail") return host.querySelector('[data-testid=local-detail][data-path="/films/Origin.mkv"]') !== null;
      if (kind === "a library series") {
        return host.querySelector('.crumbs button[aria-current="page"]')?.textContent === "OriginShow";
      }
      if (kind === "a media-server detail") return remoteTarget()?.itemId === "origin-item";
      return host.querySelector("[data-testid=settings]") !== null;
    };

    const waitForTarget = async (target: OpenTarget) => {
      if (target === "view") await until(() => host.querySelector("[data-testid=home]") !== null, "Home");
      else if (target === "settings") await until(() => host.querySelector("[data-testid=settings]") !== null, "Settings");
      else if (target === "title") {
        await until(() => host.querySelector("[data-testid=title]")?.getAttribute("data-id") === "target-title", "target title");
      } else if (target === "file") {
        await until(() => host.querySelector("[data-testid=local-detail]")?.getAttribute("data-path") === "/films/Target.mkv", "target file");
      } else if (target === "folder") {
        await until(() => [...host.querySelectorAll(".crumbs button")].some((button) => button.textContent === "Target"), "target folder");
      } else {
        await until(() => remoteTarget()?.itemId === "target-item", "target media-server item");
      }
    };

    const pressBack = async (target: OpenTarget, kind: OpenBefore) => {
      if (target === "title") {
        await act(async () => { host.querySelector<HTMLButtonElement>(".view-title-detail .library-back")!.click(); });
        await until(() => host.querySelector("[data-testid=title]") === null, "title Back");
        if (kind === "settings") expect(host.querySelector("[data-testid=settings]")).not.toBeNull();
        else expect(priorIsGone(kind, target)).toBe(true);
      } else if (target === "file") {
        await act(async () => { host.querySelector<HTMLButtonElement>("main.view-library .library-back")!.click(); });
        await until(() => host.querySelector("[data-testid=local-detail]") === null, "file Back");
        expect([...host.querySelectorAll(".crumbs button")].map((button) => button.textContent)).toContain("films");
      } else if (target === "folder") {
        await act(async () => { host.querySelector<HTMLButtonElement>("main.view-library .library-back")!.click(); });
        await until(() => ![...host.querySelectorAll(".crumbs button")].some((button) => button.textContent === "Target"), "folder Back");
        expect(host.querySelector("main.view-library")).not.toBeNull();
      } else if (target === "item") {
        await act(async () => { host.querySelector<HTMLButtonElement>("[data-testid=remote-back]")!.click(); });
        await until(() => remoteTarget() === null, "media-server Back");
        expect(host.querySelector("main.view-library")).not.toBeNull();
      }
    };

    it.each(before.flatMap((kind) => targets.map((target) => [target, kind] as const)))(
      "opens the %s target with %s already open",
      async (target, kind) => {
        state.browseRows = libraryRows;
        await render();
        await openBefore(kind);
        await sendAddress(addressOf[target]);
        await waitForTarget(target);
        expect(priorIsGone(kind, target)).toBe(true);
        await pressBack(target, kind);
        run();
      },
    );

    it.each(["party", "avatar"] as const)("opens the %s dialog without replacing what is underneath", async (dialog) => {
      for (const kind of before) {
        if (root) await act(async () => root.unmount());
        root = createRoot(host);
        state.browseRows = libraryRows;
        await render();
        await openBefore(kind);
        await sendAddress(`open=${dialog}`);
        if (dialog === "party") {
          await until(() => document.querySelector(`[role=dialog][aria-label="${en["party.title"]}"]`) !== null, "party dialog");
        } else {
          await until(() => host.querySelector("[data-testid=avatar-picker]") !== null, "avatar picker");
        }
        expect(priorIsStillOpen(kind)).toBe(true);
        run();
      }
    });
  });

  it.each([
    ["a title", "open=title&type=movie&id=tt1"],
    ["settings", "open=settings&section=backup"],
  ])("lets a child without the catalogue keep the guarded start page for %s", async (_label, address) => {
    state.account = { ...state.account!, username: "kid", role: "user", child: true, catalogue: false };
    await render(`/?${address}`);
    await flush();
    expect(host.querySelector("main.view-home")).not.toBeNull();
    expect(host.querySelector("[data-testid=title]")).toBeNull();
    expect(host.querySelector("[data-testid=settings]")).toBeNull();
    expect(location.search).toBe("");
  });

  it.each(homeCards.map((card) => card.kind))("opens the file of a card without a catalogue: %s", async (kind) => {
    state.account = { ...state.account!, username: "kid", role: "user", child: true, catalogue: false };
    await render("/");
    await until(() => host.querySelector("[data-testid=home]") !== null, "home view");
    await act(async () => { host.querySelector<HTMLElement>(`[data-testid=${kind}]`)!.click(); });
    await until(() => host.querySelector("[data-testid=local-detail]") !== null, "the film in its library");
    expect(host.querySelector("[data-testid=local-detail]")?.getAttribute("data-path")).toBe("films/Heat/Heat.mkv");
    expect(host.querySelector("[data-testid=title]")).toBeNull();
  });

  it("opens the ordinary start page for an unknown address", async () => {
    await render("/?keep=1&open=unknown&type=movie&id=tt1#hash");
    await until(() => host.querySelector("main.view-catalog") !== null, "ordinary start page");
    expect(host.querySelector("[data-testid=title]")).toBeNull();
    expect(location.search).toBe("?keep=1");
    expect(location.hash).toBe("#hash");
  });

  it("runs a string event detail exactly like its address", async () => {
    await render("/?keep=two#kept");
    await act(async () => {
      window.dispatchEvent(new CustomEvent("stremio-offline-open", {
        detail: "open=title&type=series&id=tt-event&season=1&episode=2",
      }));
    });
    await until(() => host.querySelector("[data-testid=title]")?.getAttribute("data-name") === "Metadata title", "event title");
    expect(host.querySelector("[data-testid=title]")?.getAttribute("data-id")).toBe("tt-event");
    expect(location.search).toBe("?keep=two");
    expect(location.hash).toBe("#kept");
    run();
  });

  it("treats a view event while already there like its navigation item", async () => {
    await render("/?open=home");
    await until(() => host.querySelector("[data-testid=home]") !== null, "home view");
    await sendAddress("open=title&type=movie&id=tt-over-home");
    await until(() => host.querySelector("[data-testid=title]") !== null, "title over home");
    await sendAddress("open=home");
    await until(() => host.querySelector("[data-testid=title]") === null && host.querySelector("[data-testid=home]") !== null,
      "same-view Home press");
  });

  it("waits for playback to close before applying an address", async () => {
    await render("/");
    await sendAddress("open=home");
    await until(() => host.querySelector("[data-testid=home] button") !== null, "home play button");
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-testid=home] button")!.click(); });
    await until(() => host.querySelector("[data-testid=player]") !== null, "player");

    await sendAddress("open=title&type=movie&id=tt-after-player");
    expect(host.querySelector("[data-testid=title]")).toBeNull();
    expect(host.querySelector("[data-testid=player]")).not.toBeNull();

    await act(async () => { host.querySelector<HTMLButtonElement>("[data-testid=player] button")!.click(); });
    await until(() => host.querySelector("[data-testid=title]")?.getAttribute("data-id") === "tt-after-player",
      "deferred address after player closes");
  });

  it("ignores an event whose detail is not a string", async () => {
    await render("/");
    await act(async () => {
      window.dispatchEvent(new CustomEvent("stremio-offline-open", { detail: { open: "home" } }));
    });
    await flush();
    expect(host.querySelector("[data-testid=home]")).toBeNull();
    expect(host.querySelector("main.view-catalog")).not.toBeNull();
  });

  it("keeps an address on the sign-in screen and opens it after sign-in", async () => {
    state.account = null;
    await render("/?open=home&keep=1", false);
    await until(() => host.querySelector("form.login-card") !== null, "sign-in screen");
    expect(location.search).toBe("?open=home&keep=1");

    state.account = { username: "alice", role: "admin", language: "en", canSwitch: true };
    const inputs = host.querySelectorAll<HTMLInputElement>("form.login-card input");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(inputs[0]!, "alice");
      inputs[0]!.dispatchEvent(new Event("input", { bubbles: true }));
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(inputs[1]!, "password");
      inputs[1]!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { host.querySelector<HTMLButtonElement>("form.login-card button.primary")!.click(); });
    await until(() => host.querySelector("[data-testid=home]") !== null, "address after sign-in");
    expect(location.search).toBe("?keep=1");
  });

  it.each(["downloads", "following"])("takes the address of %s away once it is opened after sign-in", async (view) => {
    state.account = null;
    await render(`/?open=${view}&keep=1`, false);
    await until(() => host.querySelector("form.login-card") !== null, "sign-in screen");
    state.account = { username: "alice", role: "admin", language: "en", canSwitch: true };
    const inputs = host.querySelectorAll<HTMLInputElement>("form.login-card input");
    await act(async () => {
      for (const [index, words] of ["alice", "password"].entries()) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(inputs[index]!, words);
        inputs[index]!.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    await act(async () => { host.querySelector<HTMLButtonElement>("form.login-card button.primary")!.click(); });
    await until(() => host.querySelector("form.login-card") === null, "signed in");
    await until(() => location.search === "?keep=1", "address taken away");
  });
});

describe("the native app shell", () => {
  it("marks the shell and reports sign-in and sign-out", async () => {
    setUserAgent("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) Mobile/15E148 StremioOfflinePad/0.9.18");
    Object.defineProperty(window.navigator, "serviceWorker", { configurable: true, value: undefined });
    const postMessage = vi.fn();
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: { messageHandlers: { stremioOffline: { postMessage } } },
    });
    await render();
    expect(host.querySelector(".app-shell")?.classList.contains("inside-app")).toBe(true);
    const messages = () => postMessage.mock.calls.map(([message]) => message);
    const views = () => messages().filter((message) => message.type === "frame").map((message) => message.view)
      .filter((view, index, all) => view !== all[index - 1]);
    await until(() => messages().some((message) => message.type === "session")
      && messages().some((message) => message.type === "frame"), "initial session and frame messages");
    expect(messages()[0]).toEqual({ type: "session", account: "alice" });
    expect(views()).toEqual(["home", "catalog"]);
    expect(messages().filter((message) => message.type === "frame").at(-1)).toEqual({
      type: "frame", view: "catalog", downloads: 0, following: 0, addons: expect.any(Number), collapsed: false, scale: 1,
    });
    expect(messages().filter((message) => message.type === "placed")).toEqual([{ type: "placed" }]);
    expect(vi.mocked(console.error)).not.toHaveBeenCalled();
    expect(state.requests.filter((request) => request.path.startsWith("/api/notifications"))).toEqual([]);

    const home = [...host.querySelectorAll<HTMLButtonElement>("nav button")]
      .find((button) => button.getAttribute("aria-label") === en["nav.home"]);
    await act(async () => { home!.click(); });
    await until(() => views().at(-1) === "home", "home as the lit destination");

    expect(messages().filter((message) => message.type === "language")).toEqual([{ type: "language", language: "en" }]);
    act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-open", { detail: "?open=avatar" })); });
    await until(() => host.querySelector("[data-testid=avatar-picker] button") !== null, "avatar picker");
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-testid=avatar-picker] button")!.click(); });
    await until(() => messages().filter((message) => message.type === "session").length === 2, "a word about the new picture");

    act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-sidebar")); });
    expect(messages().filter((message) => message.type === "frame").at(-1)).toMatchObject({ type: "frame", collapsed: true });
    act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-sidebar")); });

    state.expired = true;
    const favorites = [...host.querySelectorAll<HTMLButtonElement>("nav button")]
      .find((button) => button.getAttribute("aria-label") === en["nav.favorites"]);
    await act(async () => { favorites!.click(); });
    await until(() => postMessage.mock.calls.some(([message]) => message.account === null), "sign-out message");
    expect(messages().filter((message) => message.type === "session")).toEqual([
      { type: "session", account: "alice" },
      { type: "session", account: "alice" },
      { type: "session", account: null },
    ]);
    expect(views().slice(0, 3)).toEqual(["home", "catalog", "home"]);
  });

  it("changes neither the shell nor the message bridge in another browser", async () => {
    Object.defineProperty(window.navigator, "serviceWorker", { configurable: true, value: undefined });
    const postMessage = vi.fn();
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: { messageHandlers: { stremioOffline: { postMessage } } },
    });
    await render();
    expect(host.querySelector(".app-shell")?.classList.contains("inside-app")).toBe(false);
    state.expired = true;
    const favorites = [...host.querySelectorAll<HTMLButtonElement>("nav button")]
      .find((button) => button.getAttribute("aria-label") === en["nav.favorites"]);
    await act(async () => { favorites!.click(); });
    await flush();
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("keeps the web bars in the native Mac app", async () => {
    setUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) StremioOfflineMac/0.9.18");
    Object.defineProperty(window.navigator, "serviceWorker", { configurable: true, value: undefined });
    await render();
    expect(host.querySelector(".app-shell")?.classList.contains("inside-app")).toBe(false);
    expect(host.querySelector(".topbar")).not.toBeNull();
    expect(host.querySelector(".sidebar")).not.toBeNull();
  });

  it("reports every kind of place, and reports Back as another place", async () => {
    const postMessage = phoneBridge();
    state.browseRows = [
      { kind: "folder", path: "/shows/Show", name: "Show", fileCount: 1, size: 1, match: "unmatched" },
      { kind: "file", path: "/films/Heat.mkv", label: "Heat", season: null, episode: null, size: 1, modified: "", match: "matched" },
    ];
    const summary = {
      id: "lst", name: "Weekend", sort: "manual" as const, own: true, owner: { id: "me", name: "Ada" },
      editable: true, pinned: false, count: 0, posters: [], updatedAt: "2026-01-01T00:00:00.000Z", shares: [],
    };
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: false, tmdb: false, lists: [summary] });
    vi.spyOn(api, "list").mockResolvedValue({ list: summary, items: [], total: 0 });
    await render();
    const places = () => postMessage.mock.calls
      .map(([message]) => message)
      .filter((message) => message.type === "place")
      .map((message) => message.place as Record<string, unknown>);
    const latest = async (expected: Record<string, unknown>) => until(
      () => JSON.stringify(places().at(-1)) === JSON.stringify(expected), JSON.stringify(expected),
    );

    await latest({ view: "catalog" });
    await sendAddress("open=title&type=series&id=show&season=2&episode=7");
    await latest({ view: "catalog", title: { type: "series", id: "show", season: 2, episode: 7 } });
    await act(async () => { host.querySelector<HTMLButtonElement>(".library-back")!.click(); });
    await latest({ view: "catalog" });

    await sendAddress("open=file&path=%2Ffilms%2FHeat.mkv");
    await latest({ view: "library", file: "/films/Heat.mkv" });
    await sendAddress("open=folder&path=%2Fshows%2FShow");
    await latest({ view: "library", folder: "/shows/Show" });
    await sendAddress("open=item&library=lib%201&item=item%202");
    await latest({ view: "library", item: { library: "lib 1", item: "item 2" } });
    await sendAddress("open=resume&filter=movies");
    await latest({ view: "resume", filter: "movies" });
    await sendAddress("open=favorites&filter=series");
    await latest({ view: "favorites", filter: "series" });
    await sendAddress("open=lists&list=lst");
    await latest({ view: "lists", list: "lst" });
    expect(places().some((place, index) => index > 0 && JSON.stringify(place) === JSON.stringify(places()[index - 1]))).toBe(false);
  });

  it("opens a title over its list, and Back returns to that list", async () => {
    const postMessage = phoneBridge();
    const summary = {
      id: "lst", name: "Weekend", sort: "manual" as const, own: true, owner: { id: "me", name: "Ada" },
      editable: true, pinned: false, count: 1, posters: [], updatedAt: "2026-01-01T00:00:00.000Z", shares: [],
    };
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: false, tmdb: false, lists: [summary] });
    vi.spyOn(api, "list").mockResolvedValue({ list: summary, items: [], total: 0 });
    await render("/?open=title&type=movie&id=tt-over&under=lists&list=lst");
    await until(() => host.querySelector("[data-testid=title]")?.getAttribute("data-id") === "tt-over"
      && host.querySelector(".list-detail-heading h2")?.textContent === "Weekend", "title over list");
    const places = () => postMessage.mock.calls.map(([message]) => message)
      .filter((message) => message.type === "place").map((message) => message.place);
    await until(() => JSON.stringify(places().at(-1)) === JSON.stringify({
      view: "lists", list: "lst", title: { type: "movie", id: "tt-over" },
    }), "title over list place");
    await act(async () => { host.querySelector<HTMLButtonElement>(".library-back")!.click(); });
    await until(() => JSON.stringify(places().at(-1)) === JSON.stringify({ view: "lists", list: "lst" }), "list after Back");
    expect(host.querySelector("[data-testid=title]")).toBeNull();
    expect(host.querySelector(".list-detail-heading h2")?.textContent).toBe("Weekend");
  });

  it.each([
    ["without one", "/"],
    ["with one", "/?open=title&type=movie&id=tt-start"],
    ["with one that leads nowhere", "/?open=title&type=movie"],
  ])("sends placed once %s", async (_label, url) => {
    const postMessage = phoneBridge();
    await render(url);
    await until(() => postMessage.mock.calls.some(([message]) => message.type === "placed"), "placed");
    expect(postMessage.mock.calls.filter(([message]) => message.type === "placed")).toEqual([[{ type: "placed" }]]);
  });

  it("sends placed when nobody is signed in", async () => {
    const postMessage = phoneBridge();
    state.account = null;
    await render("/", false);
    await until(() => postMessage.mock.calls.some(([message]) => message.type === "placed"), "placed on sign-in");
    expect(postMessage.mock.calls.filter(([message]) => message.type === "placed")).toHaveLength(1);
  });

  it("says placed only after a title from the address is on the screen", async () => {
    let shown = false;
    const postMessage = phoneBridge((message) => {
      if (message.type !== "placed") return;
      shown = host.querySelector("[data-testid=title]")?.getAttribute("data-id") === "tt-placed";
    });
    await render("/?open=title&type=movie&id=tt-placed");
    await until(() => postMessage.mock.calls.some(([message]) => message.type === "placed"), "placed");
    expect(shown).toBe(true);
  });

  it.each([
    ["file", "/?open=file&path=%2Ffilms%2FHeat.mkv", {
      kind: "file", path: "/films/Heat.mkv", label: "Heat", season: null, episode: null, size: 1, modified: "", match: "matched",
    }],
    ["folder", "/?open=folder&path=%2Fshows%2FShow", {
      kind: "folder", path: "/shows/Show", name: "Show", fileCount: 1, size: 1, match: "unmatched",
    }],
    ["item", "/?open=item&library=lib&item=item", null],
  ] as const)("says placed after the library is shown for a %s", async (_kind, url, row) => {
    let shown = false;
    const postMessage = phoneBridge((message) => {
      if (message.type !== "placed") return;
      shown = host.querySelector("main.view-library") !== null;
    });
    state.browseRows = row ? [row] : [];
    await render(url);
    await until(() => postMessage.mock.calls.some(([message]) => message.type === "placed"), "placed");
    expect(shown).toBe(true);
  });
});

describe("the sidebar without a server", () => {
  const labels = () => [...host.querySelectorAll<HTMLButtonElement>(".sidebar nav > button")]
    .map((button) => button.getAttribute("aria-label"));

  it("shows the adult Mac pocket destinations in order and leaves server actions out", async () => {
    setUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) StremioOfflineMac/0.9.18");
    Object.defineProperty(window.navigator, "serviceWorker", { configurable: true, value: undefined });
    const postMessage = vi.fn();
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: { messageHandlers: { stremioOffline: { postMessage } } },
    });
    state.searchEverywhere = true;
    state.account = { ...state.account!, role: "user", pocket: true, canSwitch: true };
    await render();

    expect(labels()).toEqual([
      en["nav.home"], en["nav.library"], en["nav.resume"], en["nav.favorites"], en["nav.lists"], en["nav.downloads"],
    ]);
    expect(host.querySelector(".topbar-search")).not.toBeNull();
    expect(host.querySelector(".topbar .online")?.textContent?.trim()).toBe(en["tv.offlineTitle"]);
    await act(async () => { host.querySelector<HTMLButtonElement>(".account-trigger")!.click(); });
    await flush();
    expect([...document.querySelectorAll<HTMLButtonElement>('.account-menu [role="menuitem"]')]
      .map((button) => button.textContent)).toEqual([en["app.signOut"]]);
    await act(async () => { document.querySelector<HTMLButtonElement>('.account-menu [role="menuitem"]')!.click(); });
    expect(postMessage).toHaveBeenLastCalledWith({ type: "session", account: null });
    expect(state.requests.some((request) => request.path === "/api/auth/logout")).toBe(false);
  });

  it("shows only Home, Library and Downloads in the child Mac pocket", async () => {
    setUserAgent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) StremioOfflineMac/0.9.18");
    state.account = { ...state.account!, role: "user", child: true, catalogue: true, pocket: true };
    await render();
    expect(labels()).toEqual([en["nav.home"], en["nav.library"], en["nav.downloads"]]);
  });

  it("keeps the Pad pocket sidebar as it was", async () => {
    setUserAgent("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 StremioOfflinePad/0.9.18");
    state.account = { ...state.account!, role: "user", pocket: true, canSwitch: true };
    await render();
    expect(labels()).toEqual([en["nav.home"], en["nav.library"]]);
  });

  it("keeps an ordinary browser child's sidebar as it was", async () => {
    state.account = { ...state.account!, role: "user", child: true, catalogue: true };
    await render();
    expect(labels()).toEqual([en["nav.home"], en["nav.catalog"], en["nav.library"]]);
  });
});

describe("keeping the search text and scroll when the page changes", () => {
  const leave = async () => {
    await until(() => window.stremioOfflineLeave !== undefined, "leave guard");
    return window.stremioOfflineLeave!();
  };

  const type = async (input: HTMLInputElement, value: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
  };

  it("restores and hands back the library controls for the same folder", async () => {
    phoneBridge();
    state.browseRows = [{ kind: "folder", path: "/docs/Instructions", name: "Instructions", fileCount: 2, size: 20, match: "unmatched" }];
    await render("/?open=folder&path=%2Fdocs%2FInstructions");
    await until(() => host.querySelector(".browse-fold-inner input") !== null, "folder filter");
    await flush();
    const library = { folder: "/docs/Instructions", query: "Heat", sort: "size" as const, desc: true, rows: true };
    await act(async () => window.stremioOfflineStand!({ view: "library", library }));
    await flush();
    expect(host.querySelector<HTMLInputElement>(".browse-fold-inner input")?.value).toBe("Heat");
    expect(host.querySelector<HTMLSelectElement>(".browse-fold-inner select")?.value).toBe("size");
    await expect(leave()).resolves.toEqual({ busy: false, stand: { view: "library", library } });
  });

  it("answers with the typed Search query, trimmed to 1024 characters", async () => {
    state.searchEverywhere = true;
    phoneBridge();
    await render("/?open=search");
    await until(() => host.querySelector("[data-search-input]") !== null, "Search page");
    const input = host.querySelector<HTMLInputElement>("[data-search-input]")!;
    const query = "a".repeat(1024);
    await type(input, `  ${query}tail  `);
    await expect(leave()).resolves.toEqual({ busy: false, stand: { view: "search", query } });
  });

  it("stays on Search while another field holds text nobody sent", async () => {
    state.searchEverywhere = true;
    phoneBridge();
    await render("/?open=search");
    await until(() => host.querySelector("[data-search-input]") !== null, "Search page");
    await type(host.querySelector<HTMLInputElement>("[data-search-input]")!, "heat");
    const other = document.createElement("div");
    const { createRoot } = await import("react-dom/client");
    const { useUnsavedDraft } = await import("./unsaved-drafts");
    const Other = () => { useUnsavedDraft(true, "mine"); return null; };
    const root = createRoot(other);
    await act(async () => { root.render(<Other/>); });
    await expect(leave()).resolves.toMatchObject({ busy: true });
    await act(async () => { root.unmount(); });
    await expect(leave()).resolves.toMatchObject({ busy: false });
  });

  it.each([
    ["Favourites and its filter", "/?open=favorites&filter=series", { view: "favorites", filter: "series" }],
    ["Continue watching and its filter", "/?open=resume&filter=movies", { view: "resume", filter: "movies" }],
    ["Lists", "/?open=lists", { view: "lists" }],
    ["an open list", "/?open=lists&list=lst", { view: "lists", list: "lst" }],
  ] as const)("answers with the scroll for %s in whole pixels", async (_label, url, place) => {
    phoneBridge();
    await render(url);
    vi.spyOn(window, "scrollY", "get").mockReturnValue(173.9);
    await expect(leave()).resolves.toEqual({ busy: false, stand: { ...place, top: 173 } });
  });

  it.each(["home", "catalog", "library", "following", "downloads", "stats", "settings"] as const)(
    "answers without a stand on %s",
    async (view) => {
      phoneBridge();
      await render(`/?open=${view}`);
      vi.spyOn(window, "scrollY", "get").mockReturnValue(173.9);
      await expect(leave()).resolves.toEqual({ busy: false });
    },
  );

  it("answers without a stand while a title detail is open", async () => {
    phoneBridge();
    await render("/?open=title&type=movie&id=tt-over&under=favorites&filter=movies");
    await until(() => host.querySelector("[data-testid=title]") !== null, "title detail");
    vi.spyOn(window, "scrollY", "get").mockReturnValue(173.9);
    await expect(leave()).resolves.toEqual({ busy: false });
  });

  it("answers without a stand when there is nothing to keep", async () => {
    phoneBridge();
    await render("/?open=favorites");
    await expect(leave()).resolves.toEqual({ busy: false });
  });

  it("puts a handed query into Search and runs it", async () => {
    state.searchEverywhere = true;
    phoneBridge();
    await render("/?open=search");
    await until(() => window.stremioOfflineStand !== undefined, "stand receiver");
    const input = host.querySelector<HTMLInputElement>("[data-search-input]")!;
    await act(async () => { window.stremioOfflineStand!({ view: "search", query: "heat" }); });
    await until(() => input.value === "heat", "handed query in the field");
    await until(() => state.requests.some((request) => request.method === "POST"
      && request.path === "/api/search/everywhere"), "handed query started");
  });

  it("leaves Search text alone when the person has already typed", async () => {
    state.searchEverywhere = true;
    phoneBridge();
    await render("/?open=search");
    await until(() => window.stremioOfflineStand !== undefined, "stand receiver");
    const input = host.querySelector<HTMLInputElement>("[data-search-input]")!;
    await type(input, "mine");
    await type(input, "");
    await act(async () => { window.stremioOfflineStand!({ view: "search", query: "theirs" }); });
    await flush();
    expect(input.value).toBe("");
    expect(state.requests.some((request) => request.method === "POST"
      && request.path === "/api/search/everywhere")).toBe(false);
  });
});

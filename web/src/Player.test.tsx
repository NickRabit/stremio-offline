import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Player } from "./Player";
import type { PlayerSources } from "./Player";
import { ChildModeProvider } from "./child-mode";
import { LiveTvProvider } from "./LiveTv";
import { setLocale } from "./i18n";
import { en } from "./i18n/en";
import type { LibrarySourceGroup } from "./library-sources";
import { STILL_WATCHING_TIMEOUT_MS } from "./still-watching";
import { resetProgressWaitsForTests, waitForProgressSaves } from "./progress-wait";
import type { SubtitleStyle } from "./subtitle-style";
import type { RemoteCapabilities, Stream, Subtitle } from "./types";

const soundMock = vi.hoisted(() => ({
  supported: false,
  eligible: false,
  connected: false,
  captured: false,
  waiting: false,
  activate: vi.fn(),
  holds: [] as boolean[],
  reset() {
    this.holds = [];
    this.supported = false;
    this.eligible = false;
    this.connected = false;
    this.captured = false;
    this.waiting = false;
    this.activate.mockReset();
  },
}));

vi.mock("./use-player-sound", () => ({
  elementCaptured: () => soundMock.captured,
  usePlayerSound: (_video: unknown, _session: unknown, _prefs: unknown, hold?: boolean) => (soundMock.holds.push(Boolean(hold)), {
    supported: soundMock.supported,
    eligible: soundMock.eligible,
    connected: soundMock.connected,
    waiting: soundMock.waiting,
    activate: soundMock.activate,
  }),
}));

const hlsMock = vi.hoisted(() => {
  type Listener = (event: string, data: unknown) => void;
  class FakeHls {
    static Events = { MANIFEST_PARSED: "manifestParsed", ERROR: "error", FRAG_BUFFERED: "fragBuffered", DESTROYING: "destroying" };
    static ErrorTypes = { NETWORK_ERROR: "networkError", MEDIA_ERROR: "mediaError" };
    static ErrorDetails = { MEDIA_SOURCE_REQUIRES_RESET: "mediaSourceRequiresReset", INTERNAL_ABORTED: "aborted" };
    static isSupported = () => mock.supported;
    listeners = new Map<string, Listener[]>();
    startLoadCalls = 0;
    startLoadPositions: (number | undefined)[] = [];
    recoverMediaErrorCalls = 0;
    destroyed = false;
    constructor(readonly config: Record<string, unknown> = {}) {}
    on(event: string, listener: Listener) {
      this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener]);
    }
    loadSource() {}
    attachMedia() {}
    startLoad(position?: number) { this.startLoadCalls += 1; this.startLoadPositions.push(position); }
    recoverMediaError() { this.recoverMediaErrorCalls += 1; }
    destroy() { this.destroyed = true; }
    emit(event: string, data: unknown) {
      for (const listener of this.listeners.get(event) ?? []) listener(event, data);
    }
  }
  const instances: FakeHls[] = [];
  const Hls = class extends FakeHls {
    constructor(config?: Record<string, unknown>) {
      super(config);
      instances.push(this);
    }
  };
  const mock = {
    FakeHls: Hls,
    instances,
    enabled: false,
    loaded: true,
    rejected: false,
    supported: true,
    reset() {
      instances.length = 0;
      mock.enabled = false;
      mock.loaded = true;
      mock.rejected = false;
      mock.supported = true;
    },
  };
  return mock;
});

vi.mock("./hls-loader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./hls-loader")>();
  const fake = hlsMock.FakeHls as unknown as typeof import("hls.js").default;
  return {
    ...actual,
    hlsIfLoaded: () => hlsMock.enabled ? (hlsMock.loaded ? fake : undefined) : actual.hlsIfLoaded(),
    loadHls: async () => {
      if (!hlsMock.enabled) return actual.loadHls();
      if (hlsMock.rejected) throw new Error("hls.js could not load");
      return fake;
    },
  };
});

const assMock = vi.hoisted(() => {
  interface Options { host: HTMLElement; track: string; fonts: Uint8Array[]; sourceTime: (time: number) => number; onDrawn: () => void; onFailed: (reason: string) => void }
  class FakeAssCanvas {
    tracks: string[];
    hidden = false;
    destroyed = false;
    retired = 0;
    constructor(readonly options: Options) { this.tracks = [options.track]; mock.layers.push(this); }
    setTrack(track: string) { this.tracks.push(track); }
    setHidden(hidden: boolean) { this.hidden = hidden; }
    redraw() {}
    retire() { this.retired += 1; }
    destroy() { this.destroyed = true; }
  }
  const mock = { FakeAssCanvas, layers: [] as FakeAssCanvas[], supported: false };
  return mock;
});
vi.mock("./ass-canvas", () => ({ AssCanvas: assMock.FakeAssCanvas, styledSubtitlesSupported: () => assMock.supported }));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const rights = (over: Partial<RemoteCapabilities> = {}): RemoteCapabilities => ({
  rename: false, move: false, delete: false, identify: false, writeArtwork: false,
  downloadToLibrary: false, downloadToDevice: false, ...over,
});
/** What the next `/api/playback` start answers beyond the defaults. */
let sessionShape: Record<string, unknown> = {};
let understoodPosts: Array<Record<string, unknown>> = [];
let understoodFails = false;
const session = () => ({
  id: "sess1", mode: "direct", url: "/api/stream/sess1", offset: 0, duration: 3600, hardware: false,
  acceleration: false, audioTracks: [], subtitleTracks: [], audioTrack: 0, subtitleTrack: null, quality: null,
  ...sessionShape,
});

/** A version a media server owns: its own provider, its own incoming context, its own rights. */
const remoteVersion = (over: Partial<Stream> = {}): Stream => ({
  sourceId: "src-ms1", kind: "remote", playable: true, name: "1080p", provider: "jellyfin",
  remoteItem: { libraryId: "rlib_a", itemId: "1", mediaSourceId: "ms1", progressKey: "k" }, ...over,
});
/** An addon answer: no provider, no capabilities, no remote context. */
const addonRow = (over: Partial<Stream> = {}): Stream =>
  ({ sourceId: "addon-1", kind: "remote", playable: true, name: "4K", addonKey: "torrentio", addonName: "Torrentio", ...over });
/** A file of the viewer's own library: already here, so it is never queued as a copy. */
const ownFile = (over: Partial<Stream> = {}): Stream =>
  ({ sourceId: "local-1", kind: "library", playable: true, localPath: "Films/One.mkv", libraryName: "Films", ...over });

let root: Root;
let host: HTMLDivElement;
let progressPosts: Array<Record<string, unknown>>;
let remotePosts: Array<Record<string, unknown>>;
let playbackReports: Array<Record<string, unknown>>;
let playbackReportTimes: number[];
let playbackStatusRequests: string[];
let playbackStatusAnswer: unknown;
/** While set, a playback status answer waits for it. */
let playbackStatusGate: Promise<void> | undefined;
/** Holds `POST /api/playback` until released, for what happens while a start is in flight. */
let playbackStartGate: Promise<void> | undefined;
let seekRequests: Array<{ path: string; time: number; body?: Record<string, unknown> }>;
let seekGone: boolean;
let playbackFails: boolean;
let heldSeek: Promise<void> | null = null;
let sidecarSeekRequests: Array<{ path: string; position: number; seekId: number }>;
let sidecarPolls: string[];
let sidecarCoverage: number;
let sidecarDone = false;
let heldSidecarSeek: Promise<void> | null;
let heldSidecarPoll: Promise<void> | null;
let sidecarSeekFailures: number;
/** HTTP statuses the next sidecar/seek requests answer with, in order, before the normal answer. */
let sidecarSeekStatuses: number[];
let sidecarSeekUrl: string | undefined;
let sidecarPollStatus: number;
let sidecarReplacementUrl: string | undefined;
let trackRequests: Array<Record<string, unknown>>;
let heldTrack: Promise<void> | null;
let trackStatus: number;
let trackShape: ((body: Record<string, unknown>) => Record<string, unknown> | undefined) | null;
let subtitleSyncRequests: Array<{
  path: string;
  body: Record<string, unknown>;
  signal?: AbortSignal;
  reply: (answer: unknown, status?: number) => void;
}>;
let subtitleSyncIgnoresAbort: boolean;
let pingRequests: string[];
let pingBodies: unknown[];
let pingStatus: number;
let pingBody: unknown;
/** Client diagnostics posted to the server (`report()`). */
let clientLogs: Array<{ level?: string; message?: string }>;
/** Every segment lookup sent for the playback on screen. */
let introRequests: string[];
/** What the next segment lookup answers. */
let introAnswer: unknown;
/** Every generic key the player read, and what each one holds. */
let progressReads: string[];
let progressAnswers: Record<string, unknown>;
/** Every media-server state route the player touched, and what its own item holds. */
let remoteReads: string[];
let remoteAnswers: Record<string, unknown>;
/** Every playback session started, so the position it resumed from can be read back. */
let playbackPosts: Array<Record<string, unknown>>;
/** The answer of the next `/api/progress` write, when the test holds it open. */
let heldWrite: Promise<Response> | null;
let restoreNavigatorMediaSession: (() => void) | null = null;

function overrideNavigatorMediaSession(value: MediaSession | undefined) {
  if (!restoreNavigatorMediaSession) {
    const original = Object.getOwnPropertyDescriptor(navigator, "mediaSession");
    restoreNavigatorMediaSession = () => {
      if (original) Object.defineProperty(navigator, "mediaSession", original);
      else Reflect.deleteProperty(navigator, "mediaSession");
    };
  }
  Object.defineProperty(navigator, "mediaSession", { value, configurable: true });
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetProgressWaitsForTests();
  setLocale("en");
  localStorage.removeItem("player-speed");
  localStorage.removeItem("player-sound");
  localStorage.removeItem("player-zoom");
  soundMock.reset();
  // The player measures its control bar and its viewport; jsdom ships neither.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }));
  Object.defineProperty(HTMLMediaElement.prototype, "textTracks", {
    configurable: true,
    get: () => ({ length: 0, addEventListener() {}, removeEventListener() {}, item: () => null, [Symbol.iterator]: [][Symbol.iterator] }),
  });
  // jsdom ships no `HTMLTrackElement.track`, and the player mirrors the element's own track.
  Object.defineProperty(HTMLTrackElement.prototype, "track", {
    configurable: true,
    get: () => ({ mode: "disabled", activeCues: null, addEventListener() {}, removeEventListener() {} }),
  });
  HTMLMediaElement.prototype.play = () => Promise.resolve();
  HTMLMediaElement.prototype.pause = () => undefined;
  HTMLMediaElement.prototype.load = () => undefined;
  progressPosts = [];
  remotePosts = [];
  playbackReports = [];
  playbackReportTimes = [];
  playbackStatusRequests = [];
  playbackStatusAnswer = { generation: 1, conversion: "running" };
  playbackStatusGate = undefined;
  seekRequests = [];
  seekGone = false;
  playbackFails = false;
  heldSeek = null;
  sidecarSeekRequests = [];
  sidecarPolls = [];
  sidecarCoverage = 700;
  sidecarDone = false;
  heldSidecarSeek = null;
  heldSidecarPoll = null;
  sidecarSeekFailures = 0;
  sidecarSeekStatuses = [];
  sidecarSeekUrl = undefined;
  sidecarPollStatus = 200;
  sidecarReplacementUrl = undefined;
  trackRequests = [];
  heldTrack = null;
  trackStatus = 200;
  trackShape = null;
  subtitleSyncRequests = [];
  subtitleSyncIgnoresAbort = false;
  pingRequests = [];
  pingBodies = [];
  pingStatus = 204;
  pingBody = null;
  clientLogs = [];
  introRequests = [];
  introAnswer = {};
  progressReads = [];
  progressAnswers = {};
  remoteReads = [];
  remoteAnswers = {};
  playbackPosts = [];
  heldWrite = null;
  sessionShape = {};
  playbackStartGate = undefined;
  hlsMock.reset();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const path = url.pathname;
    if (path === "/api/playback" && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      playbackPosts.push(body);
      if (playbackFails) return Promise.resolve(json({ error: "broken" }, 500));
      if (playbackStartGate) return playbackStartGate.then(() => json(session()));
      return Promise.resolve(json(session()));
    }
    if (/^\/api\/playback\/[^/]+$/.test(path) && init?.method === "DELETE") return Promise.resolve(new Response(null, { status: 204 }));
    if (/^\/api\/playback\/[^/]+\/understood$/.test(path) && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      understoodPosts.push(body);
      return Promise.resolve(understoodFails ? json({ error: "broken" }, 500) : json({ language: body.understood ? "cs" : null }));
    }
    if (/^\/api\/playback\/[^/]+\/subtitle-sync$/.test(path) && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      const signal = init.signal ?? undefined;
      return new Promise<Response>((resolve, reject) => {
        subtitleSyncRequests.push({
          path,
          body,
          ...(signal ? { signal } : {}),
          reply: (answer, status = 200) => resolve(json(answer, status)),
        });
        if (subtitleSyncIgnoresAbort) return;
        const abort = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
        if (signal?.aborted) abort();
        else signal?.addEventListener("abort", abort, { once: true });
      });
    }
    if (/^\/api\/playback\/[^/]+\/ping$/.test(path)) {
      pingRequests.push(path);
      pingBodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
      return Promise.resolve(pingStatus === 204 ? new Response(null, { status: 204 }) : json(pingBody, pingStatus));
    }
    if (/^\/api\/playback\/[^/]+\/status$/.test(path)) {
      playbackStatusRequests.push(path.slice("/api/playback/".length, -"/status".length));
      if (playbackStatusGate) return playbackStatusGate.then(() => json(playbackStatusAnswer));
      return Promise.resolve(json(playbackStatusAnswer));
    }
    if (/^\/api\/playback\/[^/]+\/seek$/.test(path) && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown> & { time?: number };
      const time = Number(body.time);
      seekRequests.push({ path, time, body });
      if (seekGone) return Promise.resolve(json({ error: "gone", code: "RESOURCE_NOT_FOUND", messageKey: "err.playbackSessionGone" }, 404));
      return (heldSeek ?? Promise.resolve()).then(() => json({ ...session(), offset: time }));
    }
    if (/^\/api\/playback\/[^/]+\/sidecar\/seek$/.test(path) && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as { position: number; seekId: number };
      sidecarSeekRequests.push({ path, ...body });
      const status = sidecarSeekStatuses.shift();
      if (status !== undefined) return Promise.resolve(json({ error: "refused", code: "REFUSED" }, status));
      if (sidecarSeekFailures > 0) {
        sidecarSeekFailures -= 1;
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      return (heldSidecarSeek ?? Promise.resolve()).then(() => json({
        sidecarUrl: sidecarSeekUrl ?? `/api/playback/sess1/sidecar.vtt?revision=new-${body.seekId}&offset=0.000`,
        seekId: body.seekId,
      }));
    }
    if (/^\/api\/playback\/[^/]+\/sidecar\.vtt$/.test(path)) {
      sidecarPolls.push(`${path}${url.search}`);
      if (sidecarPollStatus !== 200) {
        if (sidecarPollStatus === 410) {
          sidecarPollStatus = 200;
          return Promise.resolve(json({ sidecarUrl: sidecarReplacementUrl }, 410));
        }
        return Promise.resolve(new Response(null, { status: sidecarPollStatus }));
      }
      const wait = url.searchParams.get("revision") === "old-held" ? heldSidecarPoll : null;
      return (wait ?? Promise.resolve()).then(() => new Response("WEBVTT\n\n", {
        headers: { "x-sidecar-complete": sidecarDone ? "1" : "0", "x-sidecar-coverage": String(sidecarCoverage) },
      }));
    }
    if (/^\/api\/playback\/[^/]+\/track$/.test(path) && init?.method === "POST") {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      trackRequests.push(body);
      if (trackStatus === -1) { trackStatus = 200; return Promise.reject(new TypeError("The answer was lost")); }
      if (trackStatus === -3) { trackStatus = 200; return Promise.resolve(new Response("<html>Gateway Timeout</html>", { status: 504, headers: { "content-type": "text/html" } })); }
      if (trackStatus === -2) { trackStatus = 500; return Promise.resolve(new Response("{\"id\":", { status: 200, headers: { "content-type": "application/json" } })); }
      if (trackStatus === -4) { trackStatus = 200; return Promise.resolve(json({ error: "upstream", code: "UPSTREAM_ERROR" }, 500)); }
      if (trackStatus === -5) { trackStatus = 200; return Promise.resolve(json(null)); }
      if (trackStatus === -6) { trackStatus = 200; return Promise.resolve(json({ id: "sess1", url: "/api/playback/sess1/3/master.m3u8", audioTracks: [] })); }
      if (trackStatus === -7) { trackStatus = 200; return Promise.resolve(json({ messageKey: "err.conversionFailed" }, 500)); }
      if (trackStatus === 400) return (heldTrack ?? Promise.resolve()).then(() => json({ error: "The video conversion could not be started.", messageKey: "err.conversionFailed", category: "transcode", retry: "manual" }, 400));
      if (trackStatus !== 200) return Promise.resolve(json({ error: "failed", code: "INTERNAL" }, trackStatus));
      return (heldTrack ?? Promise.resolve()).then(() => json({
        ...session(),
        ...(trackShape?.(body) ?? {}),
        ...(body.quality === undefined ? {} : { quality: body.quality }),
        ...(body.subtitle === undefined ? {} : {
          subtitleTrack: body.subtitle,
          sidecarUrl: "/api/playback/sess1/sidecar.vtt?revision=track-new&offset=0.000",
        }),
      }));
    }
    if (/^\/api\/progress\/[^/]+$/.test(path)) {
      const key = decodeURIComponent(path.slice("/api/progress/".length));
      progressReads.push(key);
      return Promise.resolve(json(progressAnswers[key] ?? null));
    }
    if (path === "/api/progress" && init?.method === "POST") {
      progressPosts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return heldWrite ? heldWrite : Promise.resolve(new Response(null, { status: 204 }));
    }
    if (/^\/api\/remote-libraries\/[^/]+\/items\/[^/]+\/state$/.test(path)) {
      remoteReads.push(path);
      if (init?.method === "PATCH") {
        remotePosts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Promise.resolve(new Response(null, { status: 204 }));
      }
      return Promise.resolve(json(remoteAnswers[path] ?? null));
    }
    if (/^\/api\/remote-libraries\/[^/]+\/items\/[^/]+\/playing$/.test(path) && init?.method === "POST") {
      playbackReports.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      playbackReportTimes.push(Date.now());
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (path === "/api/intro-segments") {
      introRequests.push(`${path}${url.search}`);
      return Promise.resolve(json(introAnswer));
    }
    if (path === "/api/client-log" && init?.method === "POST") {
      clientLogs.push(JSON.parse(String(init.body)) as { level?: string; message?: string });
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    if (path.startsWith("/api/progress")) return Promise.resolve(json(null));
    return Promise.resolve(json(null));
  }));
});

afterEach(() => {
  act(() => root.unmount());
  resetProgressWaitsForTests();
  vi.restoreAllMocks();
  restoreNavigatorMediaSession?.();
  restoreNavigatorMediaSession = null;
  host.remove();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const click = async (element: Element) => { await act(async () => { (element as HTMLElement).click(); }); await flush(); };
const answerSubtitleSync = async (index: number, answer: unknown, status = 200) => {
  const request = subtitleSyncRequests[index];
  expect(request, `subtitle sync request ${index} was sent`).toBeDefined();
  await act(async () => { request!.reply(answer, status); await Promise.resolve(); });
  await settle();
};
/** The two save actions sit in the player's settings panel, so every assertion is made with it open. */
const openSettings = async () => {
  if (!host.querySelector("#player-settings")) await click(host.querySelector(".player-settings-toggle")!);
};
const actions = () => [...host.querySelectorAll<HTMLButtonElement>(".player-action")];
const action = (label: string) => actions().find((node) => node.textContent?.includes(label)) ?? null;

const props = (over: Partial<Parameters<typeof Player>[0]> = {}) => ({
  open: true, title: "One", stream: addonRow(), subtitles: [], subtitleLanguage: "en", audioLanguage: "en",
  onDownload: vi.fn(async () => true), onDeviceDownload: vi.fn(async () => true), onClose: vi.fn(), ...over,
});

const render = async (over: Partial<Parameters<typeof Player>[0]> = {}, child = false) => {
  const value = props(over);
  await act(async () => { root.render(<ChildModeProvider child={child} catalogue><Player {...value}/></ChildModeProvider>); });
  await flush();
  return value;
};
const rerender = async (over: Partial<Parameters<typeof Player>[0]>) => {
  const value = props(over);
  await act(async () => { root.render(<ChildModeProvider child={false} catalogue><Player {...value}/></ChildModeProvider>); });
  await flush();
  return value;
};

const settle = async () => { for (let pass = 0; pass < 8; pass += 1) await flush(); };
const waitUntil = async (condition: () => boolean) => {
  for (let pass = 0; pass < 80 && !condition(); pass += 1) await flush();
  expect(condition()).toBe(true);
};
const pressArrow = async (from: number) => {
  const video = host.querySelector<HTMLVideoElement>("video")!;
  await act(async () => {
    video.currentTime = from;
    video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  });
};
const seekByArrow = async (from: number) => {
  await pressArrow(from);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 650)); });
  await settle();
};
const sidecarSession = (over: Record<string, unknown> = {}) => ({
  subtitleTrack: 0,
  subtitleTracks: [{ index: 0, language: "en", codec: "subrip" }],
  sidecarUrl: "/api/playback/sess1/sidecar.vtt?revision=old&offset=0.000",
  ...over,
});

const styledSubtitles = (over: Partial<SubtitleStyle> = {}): SubtitleStyle => ({
  size: 200,
  color: "yellow",
  textOpacity: 75,
  background: "none",
  backgroundOpacity: 75,
  edge: "shadow",
  position: 0,
  ...over,
});

function installMediaSession() {
  const handlers = new Map<MediaSessionAction, MediaSessionActionHandler | null>();
  const positionStates: Array<MediaPositionState | undefined> = [];
  const session = {
    metadata: null as MediaMetadata | null,
    playbackState: "none" as MediaSessionPlaybackState,
    setActionHandler(action: MediaSessionAction, handler: MediaSessionActionHandler | null) {
      handlers.set(action, handler);
    },
    setPositionState(state?: MediaPositionState) {
      positionStates.push(state);
    },
  };
  class FakeMediaMetadata {
    title: string;
    artist: string;
    artwork: MediaImage[];
    constructor(init: MediaMetadataInit = {}) {
      this.title = init.title ?? "";
      this.artist = init.artist ?? "";
      this.artwork = init.artwork ?? [];
    }
  }
  overrideNavigatorMediaSession(session as unknown as MediaSession);
  vi.stubGlobal("MediaMetadata", FakeMediaMetadata);
  return { handlers, positionStates, session };
}

describe("Player subtitle appearance", () => {
  const showCues = async () => {
    const listeners = new Set<() => void>();
    const track = {
      mode: "showing",
      activeCues: [{ text: "First subtitle line\nSecond subtitle line" }],
      addEventListener(event: string, listener: () => void) { if (event === "cuechange") listeners.add(listener); },
      removeEventListener(event: string, listener: () => void) { if (event === "cuechange") listeners.delete(listener); },
    };
    Object.defineProperty(HTMLMediaElement.prototype, "textTracks", {
      configurable: true,
      get: () => Object.assign([track], {
        length: 1,
        addEventListener() {},
        removeEventListener() {},
        item: () => track,
      }),
    });
    await render();
    await act(async () => { for (const listener of listeners) listener(); });
    await flush();
    return host.querySelector(".player-subtitles")!;
  };

  it("keeps the default overlay and subtitle content unchanged", async () => {
    const subtitles = await showCues();
    const overlay = host.querySelector<HTMLElement>(".player-overlay")!;
    expect(overlay.getAttribute("style") ?? "").not.toContain("--sub-");
    expect(overlay.classList.contains("custom-subtitles")).toBe(false);
    expect(subtitles.textContent).toBe("First subtitle line\nSecond subtitle line");
    expect(subtitles.children).toHaveLength(0);
  });

  it("clears the line when its track goes away with the line on screen", async () => {
    const listeners = new Map<string, () => void>();
    const tracks = [{ mode: "showing", activeCues: [{ text: "Last line" }], addEventListener() {}, removeEventListener() {} }];
    Object.defineProperty(HTMLMediaElement.prototype, "textTracks", {
      configurable: true,
      get: () => Object.assign([...tracks], {
        addEventListener(event: string, listener: () => void) { listeners.set(event, listener); }, removeEventListener() {}, item: () => null,
      }),
    });
    await render();
    expect(host.querySelector(".player-subtitles")?.textContent).toBe("Last line");
    tracks.length = 0;
    await act(async () => { listeners.get("removetrack")?.(); });
    expect(host.querySelector(".player-subtitles")).toBeNull();
  });

  it("puts the chosen style variables on the overlay", async () => {
    Object.defineProperty(HTMLMediaElement.prototype, "textTracks", {
      configurable: true,
      get: () => Object.assign([], { length: 0, addEventListener() {}, removeEventListener() {}, item: () => null }),
    });
    await render({ subtitleStyle: styledSubtitles({ size: 150, position: 10 }) });
    const overlay = host.querySelector<HTMLElement>(".player-overlay")!;
    expect(overlay.classList.contains("custom-subtitles")).toBe(true);
    expect(overlay.style.getPropertyValue("--sub-scale")).toBe("1.5");
    expect(overlay.style.getPropertyValue("--sub-color")).toBe("rgba(255, 233, 77, 0.75)");
    expect(overlay.style.getPropertyValue("--sub-lift")).toBe("calc(10 * 1dvh / var(--ui-scale, 1))");
  });

  it("uses the HDR style only while HDR is playing", async () => {
    sessionShape = { playing: { hdr: "hdr10" } };
    Object.defineProperty(HTMLMediaElement.prototype, "textTracks", {
      configurable: true,
      get: () => Object.assign([], { length: 0, addEventListener() {}, removeEventListener() {}, item: () => null }),
    });
    await render({
      subtitleStyle: styledSubtitles({ size: 125 }),
      subtitleStyleHdr: styledSubtitles({ size: 200, color: "grey", textOpacity: 50 }),
    });
    const overlay = host.querySelector<HTMLElement>(".player-overlay")!;
    expect(overlay.style.getPropertyValue("--sub-scale")).toBe("2");
    expect(overlay.style.getPropertyValue("--sub-color")).toBe("rgba(200, 200, 200, 0.5)");

    sessionShape = {};
    await rerender({
      subtitleStyle: styledSubtitles({ size: 125 }),
      subtitleStyleHdr: styledSubtitles({ size: 200, color: "grey", textOpacity: 50 }),
    });
    expect(host.querySelector<HTMLElement>(".player-overlay")!.style.getPropertyValue("--sub-scale")).toBe("1.25");
  });
});

describe("Player subtitles after a skip back", () => {
  const subtitles = [
    { subtitleId: "sub-cs", lang: "cs" },
    { subtitleId: "sub-en", lang: "en" },
  ];
  const subtitleSelect = () => host.querySelector<HTMLSelectElement>('select[aria-label="Subtitles"]');
  const chooseSubtitle = async (value: string) => {
    await act(async () => {
      const select = subtitleSelect()!;
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
  };
  const timeUpdate = async (position: number) => {
    const video = host.querySelector<HTMLVideoElement>("video")!;
    await act(async () => {
      video.currentTime = position;
      video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
    });
    await flush();
  };
  const pressArrowLeft = async () => {
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    });
    await flush();
  };

  it("shows the preferred addon subtitle for the replay, then removes it without changing the choice", async () => {
    await render({ subtitles, subtitleLanguage: "en", skipBackSubtitles: true });
    await openSettings();
    await chooseSubtitle("off");
    await timeUpdate(100);

    await pressArrowLeft();
    expect(host.querySelector("track")?.getAttribute("src")).toContain("/api/subtitle/sub-en");

    await timeUpdate(90);
    expect(host.querySelector("track")?.getAttribute("src")).toContain("/api/subtitle/sub-en");

    await timeUpdate(100);
    expect(host.querySelector("track")).toBeNull();
    expect(subtitleSelect()!.value).toBe("off");
  });

  it("offers a start no more subtitles than the server accepts", async () => {
    const many = Array.from({ length: 120 }, (_, index) => ({ subtitleId: `sub-${index}`, lang: "en", addonName: "Many" }));
    await render({ subtitles: many as never, subtitleLanguage: "en" });
    expect(playbackPosts[0]!.subtitleIds).toEqual(many.slice(0, 100).map((item) => item.subtitleId));
  });

  it("does not mount a replay subtitle when the setting is off", async () => {
    await render({ subtitles, subtitleLanguage: "en", skipBackSubtitles: false });
    await openSettings();
    await chooseSubtitle("off");
    await timeUpdate(100);

    await pressArrowLeft();

    expect(host.querySelector("track")).toBeNull();
  });

  it("temporarily reveals a quick-hidden subtitle and hides it again after the replay", async () => {
    const trackListeners = new Set<() => void>();
    const track = {
      mode: "showing",
      activeCues: [{ text: "A line from before the skip" }],
      addEventListener(event: string, listener: () => void) { if (event === "cuechange") trackListeners.add(listener); },
      removeEventListener(event: string, listener: () => void) { trackListeners.delete(listener); },
    };
    Object.defineProperty(HTMLMediaElement.prototype, "textTracks", {
      configurable: true,
      get: () => Object.assign([track], {
        length: 1,
        addEventListener() {},
        removeEventListener() {},
        item: () => track,
      }),
    });
    sessionShape = sidecarSession();
    await render({ skipBackSubtitles: true });
    await settle();
    await timeUpdate(100);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true }));
    });
    await flush();
    const captions = () => host.querySelector<HTMLButtonElement>('button[aria-label="Show subtitles"]')!;
    expect(captions().getAttribute("aria-pressed")).toBe("false");
    expect(host.querySelector(".player-subtitles")).toBeNull();

    await pressArrowLeft();
    await timeUpdate(90);
    for (const listener of trackListeners) listener();
    await flush();
    expect(host.querySelector(".player-subtitles")?.textContent).toBe("A line from before the skip");
    expect(captions().getAttribute("aria-pressed")).toBe("false");

    await timeUpdate(100);
    expect(host.querySelector(".player-subtitles")).toBeNull();
    expect(captions().getAttribute("aria-pressed")).toBe("false");
  });

  it("ends the replay when the viewer chooses a subtitle", async () => {
    await render({ subtitles, subtitleLanguage: "en", skipBackSubtitles: true });
    await openSettings();
    await chooseSubtitle("off");
    await timeUpdate(100);
    await pressArrowLeft();
    expect(host.querySelector("track")?.getAttribute("src")).toContain("/api/subtitle/sub-en");

    await chooseSubtitle("addon:0");

    expect(subtitleSelect()!.value).toBe("addon:0");
    expect(host.querySelector("track")?.getAttribute("src")).toContain("/api/subtitle/sub-cs");
    expect(host.querySelector("track")?.getAttribute("src")).not.toContain("/api/subtitle/sub-en");
  });
});

describe("Player sound off", () => {
  const subtitles = [{ subtitleId: "sub-cs", lang: "cs" }, { subtitleId: "sub-en", lang: "en" }];
  const video = () => host.querySelector<HTMLVideoElement>("video")!;
  const subtitleSelect = () => host.querySelector<HTMLSelectElement>('select[aria-label="Subtitles"]')!;
  const press = async (key: string) => {
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
    await flush();
  };
  const turnSubtitlesOff = async () => {
    await openSettings();
    await act(async () => { subtitleSelect().value = "off"; subtitleSelect().dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
  };
  const track = () => host.querySelector("track")?.getAttribute("src") ?? null;
  beforeEach(() => localStorage.removeItem("player-volume"));
  afterEach(() => localStorage.removeItem("player-volume"));

  it("mutes with M and with the speaker, and keeps the volume", async () => {
    await render();
    await press("m");
    expect(video().muted).toBe(true);
    expect(host.querySelector<HTMLInputElement>("input.volume")!.value).toBe("0");
    await click(host.querySelector('button[aria-label="Unmute"]')!);
    expect(video().muted).toBe(false);
    expect(host.querySelector<HTMLInputElement>("input.volume")!.value).toBe("100");
  });

  it("gives the sound back from a volume pulled down to nothing", async () => {
    localStorage.setItem("player-volume", "0");
    await render();
    await press("m");
    expect(video().volume).toBe(1);
    expect(video().muted).toBe(false);
  });

  it("shows subtitles while muted without changing the choice", async () => {
    await render({ subtitles, subtitleLanguage: "en" });
    await turnSubtitlesOff();
    expect(track()).toBeNull();
    await press("m");
    expect(track()).toContain("/api/subtitle/sub-en");
    expect(subtitleSelect().value).toBe("off");
    await press("m");
    expect(track()).toBeNull();
  });

  it("turns subtitles on with one tap, in the viewer's language and whole ones before forced", async () => {
    sessionShape = { subtitleTrack: null, subtitleTracks: [
      { index: 0, codec: "subrip", language: "de" }, { index: 1, codec: "subrip", language: "en", forced: true },
    ] };
    await render({ subtitles, subtitleLanguage: "en" });
    await turnSubtitlesOff();
    const button = () => host.querySelector<HTMLButtonElement>('.player-controls button[aria-label="Show subtitles"], .player-controls button[aria-label="Hide subtitles"]')!;
    expect(button().getAttribute("aria-label")).toBe("Show subtitles");
    expect(button().disabled).toBe(false);
    act(() => button().click());
    await settle();
    expect(track()).toContain("/api/subtitle/sub-en");
    expect(button().getAttribute("aria-label")).toBe("Hide subtitles");
    act(() => button().click());
    expect(button().getAttribute("aria-label")).toBe("Show subtitles");
  });

  it("turns on whole subtitles of a kept film before forced ones and the film's own before an addon's", async () => {
    sessionShape = { subtitleTrack: null, subtitleTracks: [] };
    await render({ subtitles: [
      { subtitleId: "forced", lang: "en", embedded: true, forced: true }, { subtitleId: "addon", lang: "en" }, { subtitleId: "own", lang: "en", embedded: true },
    ], subtitleLanguage: "en" });
    await turnSubtitlesOff();
    act(() => host.querySelector<HTMLButtonElement>('.player-controls button[aria-label="Show subtitles"]')!.click());
    await settle();
    expect(track()).toContain("/api/subtitle/own");
  });

  it("lets C hide what muting brought up", async () => {
    await render({ subtitles, subtitleLanguage: "en" });
    await turnSubtitlesOff();
    await press("m");
    await press("c");
    expect(track()).toBeNull();
    expect(video().muted).toBe(true);
    expect(host.querySelector('.player-controls button[aria-label="Show subtitles"]')!.hasAttribute("disabled")).toBe(false);
    await press("c");
    expect(track()).toContain("/api/subtitle/sub-en");
  });

  it("brings hidden subtitles back only while muted", async () => {
    await render({ subtitles, subtitleLanguage: "en" });
    await press("c");
    expect(host.querySelector('.player-controls button[aria-label="Show subtitles"]')).not.toBeNull();
    await press("m");
    expect(host.querySelector('.player-controls button[aria-label="Hide subtitles"]')).not.toBeNull();
    await press("m");
    expect(host.querySelector('.player-controls button[aria-label="Show subtitles"]')).not.toBeNull();
  });

  it("leaves subtitles alone in a film opened with the volume down", async () => {
    localStorage.setItem("player-volume", "0");
    await render({ subtitles, subtitleLanguage: "en" });
    await turnSubtitlesOff();
    expect(track()).toBeNull();
  });
});

describe("Player subtitle languages", () => {
  const subtitleSelect = () => host.querySelector<HTMLSelectElement>('select[aria-label="Subtitles"]');
  const choose = async (value: string) => {
    await act(async () => {
      const select = subtitleSelect()!;
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
  };

  it("sends distinct normalized addon subtitle languages in the start body", async () => {
    const stream = addonRow({
      subtitles: [
        { subtitleId: "cs-1", lang: "cze" },
        { subtitleId: "cs-2", lang: "cs-CZ" },
        { subtitleId: "en-1", lang: "en" },
      ],
    });
    await render({
      stream,
      subtitles: [{ subtitleId: "de-1", lang: "de" }, { subtitleId: "blank", lang: "" }],
      subtitleLanguage: "cs",
      secondSubtitleLanguage: "en",
    });
    await waitUntil(() => playbackPosts.length > 0);

    expect(playbackPosts[0]!.addonSubtitleLanguages).toEqual(["cs", "en", "de"]);
  });

  it("fills a server gap using the first language, then the second, and nothing when it is off", async () => {
    const cases: Array<[string, string, Subtitle[], string]> = [
      ["cs", "en", [{ subtitleId: "en", lang: "en" }, { subtitleId: "cs", lang: "cs" }], "addon:1"],
      ["de", "en", [{ subtitleId: "en", lang: "en" }, { subtitleId: "cs", lang: "cs" }], "addon:0"],
      ["cs", "none", [{ subtitleId: "en", lang: "en" }, { subtitleId: "cs-other", lang: "fr" }], "off"],
    ];
    for (const [index, [subtitleLanguage, secondSubtitleLanguage, subtitles, expected]] of cases.entries()) {
      sessionShape = { subtitleTrack: null };
      const shared = { subtitleLanguage, secondSubtitleLanguage, audioLanguage: "fr" };
      await render({ ...shared, open: false, stream: null, subtitles: [] });
      await render({ ...shared, stream: addonRow({ sourceId: `fill-${index}` }), subtitles });
      await waitUntil(() => playbackPosts.length === index + 1);
      await openSettings();

      expect(subtitleSelect()!.value).toBe(expected);
    }
  });

  it("fills an addon subtitle when the audio track names a language the viewer does not understand", async () => {
    // The session reports French audio; the account understands Czech. The fill must compare the
    // spoken French with Czech, not with the French the session itself now plays.
    sessionShape = { subtitleTrack: null, audioTracks: [{ index: 0, codec: "aac", language: "fr" }], audioTrack: 0 };
    await render({
      stream: addonRow({ sourceId: "tagged-audio" }), subtitleLanguage: "cs", secondSubtitleLanguage: "en",
      audioLanguage: "cs", subtitles: [{ subtitleId: "cs", lang: "cs" }],
    });
    await waitUntil(() => playbackPosts.length === 1);
    await openSettings();

    expect(subtitleSelect()!.value).toBe("addon:0");
  });

  it("switches to a late first-language addon subtitle automatically, but never after a viewer choice", async () => {
    sessionShape = {
      subtitleTrack: 0,
      subtitleTracks: [{ index: 0, codec: "subrip", language: "en" }],
    };
    const stream = addonRow();
    const shared = {
      stream, subtitleLanguage: "cs", secondSubtitleLanguage: "en", audioLanguage: "cs",
    };
    await render({ ...shared, subtitles: [] });
    await waitUntil(() => playbackPosts.length > 0);
    await openSettings();
    expect(subtitleSelect()!.value).toBe("embedded:0");

    await rerender({ ...shared, subtitles: [{ subtitleId: "late-cs", lang: "cs" }] });
    await waitUntil(() => trackRequests.length === 1);
    await settle();

    expect(trackRequests[0]!.subtitle).toBeNull();
    expect(subtitleSelect()!.value).toBe("addon:0");

    const manual = addonRow({ sourceId: "late-manual" });
    const manualShared = {
      stream: manual, subtitleLanguage: "cs", secondSubtitleLanguage: "en", audioLanguage: "cs",
    };
    await render({ ...manualShared, open: false, stream: null, subtitles: [] });
    await render({ ...manualShared, subtitles: [] });
    await waitUntil(() => playbackPosts.length === 2);
    await openSettings();
    await choose("embedded:0");
    expect(trackRequests).toHaveLength(2);

    await rerender({ ...manualShared, subtitles: [{ subtitleId: "late-manual-cs", lang: "cs" }] });
    await settle();

    expect(trackRequests).toHaveLength(2);
    expect(subtitleSelect()!.value).toBe("embedded:0");
  });

  it("takes a first-language addon subtitle that answered while the start was in flight", async () => {
    sessionShape = {
      subtitleTrack: 0,
      subtitleTracks: [{ index: 0, codec: "subrip", language: "en" }],
    };
    let release!: () => void;
    playbackStartGate = new Promise<void>((resolve) => { release = resolve; });
    const shared = {
      stream: addonRow(), subtitleLanguage: "cs", secondSubtitleLanguage: "en", audioLanguage: "cs",
    };
    await render({ ...shared, subtitles: [] });
    await waitUntil(() => playbackPosts.length > 0);
    await rerender({ ...shared, subtitles: [{ subtitleId: "early-cs", lang: "cs" }] });
    await settle();
    expect(trackRequests).toHaveLength(0);

    release();
    await waitUntil(() => trackRequests.length === 1);
    await settle();
    await openSettings();

    expect(trackRequests[0]!.subtitle).toBeNull();
    expect(subtitleSelect()!.value).toBe("addon:0");
  });

  it("upgrades a late second-language addon, unless understood audio chose a forced first-language track", async () => {
    sessionShape = { subtitleTrack: null };
    const stream = addonRow();
    const english = { subtitleId: "second-en", lang: "en" };
    const shared = {
      stream, subtitleLanguage: "cs", secondSubtitleLanguage: "en", audioLanguage: "cs",
    };
    await render({ ...shared, subtitles: [english] });
    await waitUntil(() => playbackPosts.length > 0);
    await openSettings();
    expect(subtitleSelect()!.value).toBe("addon:0");

    await rerender({ ...shared, subtitles: [english, { subtitleId: "first-cs", lang: "cs" }] });
    await settle();

    expect(trackRequests).toEqual([]);
    expect(subtitleSelect()!.value).toBe("addon:1");

    sessionShape = {
      subtitleTrack: 0,
      subtitleTracks: [{ index: 0, codec: "subrip", language: "cs", forced: true }],
      audioTracks: [{ index: 0, codec: "aac", language: "cs" }],
    };
    const understoodStream = addonRow({ sourceId: "understood" });
    const understood = {
      stream: understoodStream, subtitleLanguage: "cs", secondSubtitleLanguage: "en", audioLanguage: "cs",
    };
    await render({ ...understood, open: false, stream: null, subtitles: [] });
    await render({ ...understood, subtitles: [] });
    await waitUntil(() => playbackPosts.length === 2);
    await openSettings();

    await rerender({ ...understood, subtitles: [{ subtitleId: "understood-late-cs", lang: "cs" }] });
    await settle();

    expect(trackRequests).toEqual([]);
    expect(subtitleSelect()!.value).toBe("embedded:0");
  });

  it("names the language of addon subtitles, numbers alike ones and says when a file did not load", async () => {
    sessionShape = { subtitleTrack: null, audioTracks: [{ index: 0, codec: "aac", language: "fr" }], audioTrack: 0 };
    await render({ subtitleLanguage: "cs", audioLanguage: "cs", subtitles: [
      { subtitleId: "one", lang: "cze", addonName: "Subs" }, { subtitleId: "two", lang: "cs", addonName: "Subs" }, { subtitleId: "three", lang: "eng", addonName: "Subs" },
    ] });
    await waitUntil(() => playbackPosts.length === 1);
    await openSettings();
    expect(subtitleSelect()!.value).toBe("addon:0");
    expect([...subtitleSelect()!.options].slice(-3).map((option) => option.text))
      .toEqual(["Addon · Czech · Subs (1)", "Addon · Czech · Subs (2)", "Addon · English · Subs"]);

    act(() => { host.querySelector("video track")!.dispatchEvent(new Event("error")); });
    expect(host.textContent).toContain("These subtitles could not be loaded. Choose others.");
    act(() => { host.querySelector("video track")!.dispatchEvent(new Event("load")); });
    expect(host.textContent).not.toContain("These subtitles could not be loaded.");
  });

  it("says once that an embedded track is forced", async () => {
    sessionShape = { subtitleTrack: null, subtitleTracks: [
      { index: 0, codec: "subrip", language: "cs", title: "Forced", forced: true }, { index: 1, codec: "subrip", language: "cs", title: "Signs", forced: true },
    ] };
    await render({ subtitleLanguage: "cs" });
    await waitUntil(() => playbackPosts.length === 1);
    await openSettings();
    expect([...subtitleSelect()!.options].slice(1).map((option) => option.text))
      .toEqual(["Embedded · Czech · forced (subrip)", "Embedded · Czech · Signs · forced (subrip)"]);
  });

  it("puts subtitles right under the picture only where there is room for them", async () => {
    await render();
    await settle();
    const overlay = host.querySelector<HTMLElement>(".player-overlay")!, video = host.querySelector("video")!;
    const shape = (width: number, height: number) => {
      vi.spyOn(overlay, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ width, height }));
      Object.defineProperty(video, "videoWidth", { configurable: true, value: 1920 });
      Object.defineProperty(video, "videoHeight", { configurable: true, value: 1080 });
      act(() => { video.dispatchEvent(new Event("resize")); });
    };
    shape(400, 865);
    expect(overlay.hasAttribute("data-subtitles-below")).toBe(true);
    expect(overlay.style.getPropertyValue("--picture-gap")).toBe("320px");
    const bottom = host.querySelector<HTMLElement>(".player-bottom")!;
    expect(overlay.hasAttribute("data-subtitles-above-controls")).toBe(true);
    vi.spyOn(bottom, "getBoundingClientRect").mockReturnValue(DOMRect.fromRect({ width: 400, height: 260 }));
    shape(400, 865);
    expect(overlay.hasAttribute("data-subtitles-below"), "with the controls gone they fit").toBe(true);
    expect(overlay.hasAttribute("data-subtitles-above-controls")).toBe(false);
    shape(865, 400);
    expect(overlay.hasAttribute("data-subtitles-below")).toBe(false);
  });

  it("does not report an automatically chosen second language as the subtitle preference", async () => {
    sessionShape = {
      subtitleTrack: 1,
      subtitleTracks: [
        { index: 0, codec: "subrip", language: "cs" },
        { index: 1, codec: "subrip", language: "en" },
      ],
    };
    const onPreferences = vi.fn();
    await render({
      onPreferences, subtitleLanguage: "cs", secondSubtitleLanguage: "en", audioLanguage: "fr",
    });
    await waitUntil(() => onPreferences.mock.calls.length > 0);

    expect(onPreferences.mock.calls.at(-1)?.[0]).toMatchObject({ subtitleLanguage: "cs" });
  });

  it("filters the subtitle menu until asked for more, and lists every subtitle when the setting is off", async () => {
    sessionShape = {
      subtitleTrack: null,
      subtitleTracks: [
        { index: 0, codec: "subrip", language: "de" },
        { index: 1, codec: "subrip", language: "cs" },
        { index: 2, codec: "subrip", language: "en" },
        { index: 3, codec: "subrip", language: "und" },
        { index: 4, codec: "subrip" },
      ],
    };
    const stream = addonRow({
      subtitles: [
        { subtitleId: "fr", lang: "fr" },
        { subtitleId: "untagged-addon" },
      ],
    });
    await render({
      stream, subtitles: [], subtitleLanguage: "cs", secondSubtitleLanguage: "en",
      subtitleMenuPreferredOnly: true, audioLanguage: "cs",
    });
    await waitUntil(() => playbackPosts.length > 0);
    await openSettings();

    expect([...subtitleSelect()!.options].map((option) => option.value))
      .toEqual(["off", "embedded:1", "embedded:2", "embedded:3", "embedded:4", "addon:1", "more"]);

    await choose("more");
    expect([...subtitleSelect()!.options].map((option) => option.value))
      .toEqual(["off", "embedded:0", "embedded:1", "embedded:2", "embedded:3", "embedded:4", "addon:0", "addon:1"]);
    expect(subtitleSelect()!.value).toBe("off");
    expect(trackRequests).toEqual([]);

    const unfiltered = {
      subtitleLanguage: "cs", secondSubtitleLanguage: "en", audioLanguage: "cs", subtitleMenuPreferredOnly: false,
    };
    await render({ ...unfiltered, open: false, stream: null, subtitles: [] });
    await render({
      ...unfiltered, stream: addonRow({ sourceId: "menu-off", subtitles: [{ subtitleId: "off-fr", lang: "fr" }] }),
    });
    await waitUntil(() => playbackPosts.length === 2);
    await openSettings();

    expect([...subtitleSelect()!.options].map((option) => option.value))
      .toEqual(["off", "embedded:0", "embedded:1", "embedded:2", "embedded:3", "embedded:4", "addon:0"]);
  });
});

describe("Player with a sound nothing names", () => {
  const offer = () => host.querySelector(".player-sound-offer");
  const understood = () => [...(offer()?.querySelectorAll("button") ?? [])].find((button) => button.textContent === "I understand it")!;
  const subtitleSelect = () => host.querySelector<HTMLSelectElement>('select[aria-label="Subtitles"]');
  const toggle = () => host.querySelector<HTMLInputElement>('input[aria-label="I understand this sound"]');
  const czech: Subtitle = { subtitleId: "cs", lang: "cs" };
  const shared = { stream: addonRow(), subtitles: [czech], subtitleLanguage: "cs", secondSubtitleLanguage: "en", audioLanguage: "cs", askUnderstood: true };
  const sound = (over: Record<string, unknown> = {}) => [{ index: 0, codec: "aac", ...over }];
  const start = async (shape: Record<string, unknown> = {}, over: Partial<Parameters<typeof Player>[0]> = {}) => {
    sessionShape = { audioTracks: sound(), ...shape };
    await render({ ...shared, ...over });
    await waitUntil(() => playbackPosts.length > 0);
    await settle();
  };
  beforeEach(() => { understoodPosts = []; understoodFails = false; });

  it("asks nothing until somebody turns the question on, and keeps the switch", async () => {
    await start({}, { askUnderstood: undefined });
    expect(offer()).toBeNull();
    await openSettings();
    expect(subtitleSelect()!.value).toBe("addon:0");
    await click(toggle()!);
    await settle();
    expect(understoodPosts).toEqual([{ audioTrack: 0, understood: true }]);
    expect(subtitleSelect()!.value).toBe("off");
  });

  it("asks whether the viewer understands it, and an answer takes the subtitles that came by themselves away", async () => {
    const preferences = vi.fn();
    await start({}, { onPreferences: preferences });
    expect(offer()?.textContent).toContain("We don't know what language this is in");
    await openSettings();
    expect(subtitleSelect()!.value).toBe("addon:0");
    expect(toggle()!.checked).toBe(false);
    preferences.mockClear();

    await click(understood());
    await settle();

    expect(understoodPosts).toEqual([{ audioTrack: 0, understood: true }]);
    expect(offer()).toBeNull();
    expect(subtitleSelect()!.value).toBe("off");
    expect(toggle()!.checked).toBe(true);
    expect(preferences, "the next episode keeps the viewer's subtitles").not.toHaveBeenCalled();
  });

  it("keeps late addon subtitles off once the viewer said they understand", async () => {
    await start({ subtitleTrack: 0, subtitleTracks: [{ index: 0, codec: "subrip", language: "en" }] }, { subtitles: [] });
    trackShape = (body) => ({ subtitleTrack: body.subtitle ?? null, audioTracks: sound({ said: true }) });
    await click(understood());
    await waitUntil(() => trackRequests.length === 1);
    expect(trackRequests[0]!.subtitle).toBeNull();
    await rerender({ ...shared, subtitles: [czech] });
    await settle();
    await openSettings();
    expect(subtitleSelect()!.value).toBe("off");
    expect(trackRequests).toHaveLength(1);
  });

  it("leaves the forced lines, as the start does for an understood film", async () => {
    await start({ subtitleTrack: 1, subtitleTracks: [
      { index: 0, codec: "subrip", language: "cs", forced: true }, { index: 1, codec: "subrip", language: "cs" },
    ] }, { subtitles: [] });
    await click(understood());
    await waitUntil(() => trackRequests.length === 1);
    expect(trackRequests[0]!.subtitle).toBe(0);
  });

  it("takes the answer back in the settings, and the subtitles return", async () => {
    await start({ audioTracks: sound({ said: true }) });
    expect(offer()).toBeNull();
    await openSettings();
    expect(subtitleSelect()!.value).toBe("off");
    expect(toggle()!.checked).toBe(true);
    await click(toggle()!);
    await settle();
    expect(understoodPosts).toEqual([{ audioTrack: 0, understood: false }]);
    expect(toggle()!.checked).toBe(false);
    expect(offer(), "whoever has just answered is not asked again").toBeNull();
    expect(subtitleSelect()!.value).toBe("addon:0");
  });

  it("brings back subtitles in the second language without making it the one for the next episode", async () => {
    const preferences = vi.fn();
    const english = [{ index: 0, codec: "subrip", language: "en" }];
    await start({ audioTracks: sound({ said: true }), subtitleTracks: english }, { subtitles: [], onPreferences: preferences });
    trackShape = (body) => ({ subtitleTrack: body.subtitle ?? null, audioTracks: sound(), subtitleTracks: english });
    await openSettings();
    preferences.mockClear();
    await click(toggle()!);
    await waitUntil(() => trackRequests.length === 1);
    await settle();
    expect(trackRequests[0]!.subtitle).toBe(0);
    expect(preferences).not.toHaveBeenCalled();
  });

  it("knows an understood sound whatever language the viewer's sound is set to", async () => {
    await start({ audioTracks: sound({ said: true }) }, { audioLanguage: "en" });
    expect(offer()).toBeNull();
    await openSettings();
    expect(subtitleSelect()!.value).toBe("off");
  });

  it("does not put a language it does not know into the list of sounds", async () => {
    await start({ audioTracks: [{ index: 0, codec: "aac", said: true }, { index: 1, codec: "aac", language: "en" }] });
    await openSettings();
    const names = [...host.querySelectorAll<HTMLOptionElement>('select[aria-label="Audio track"] option')].map((option) => option.textContent);
    expect(names[0]).not.toContain("Czech");
    expect(names[1]).toContain("English");
  });

  it("does not ask about a named sound, without subtitles, or once the viewer chose theirs", async () => {
    await start({ audioTracks: sound({ language: "en" }) });
    expect(offer()).toBeNull();
    await openSettings();
    expect(toggle()).toBeNull();

    await render({ ...shared, open: false, stream: null });
    sessionShape = { audioTracks: sound() };
    await render({ ...shared, stream: addonRow({ sourceId: "bare" }), subtitles: [] });
    await waitUntil(() => playbackPosts.length === 2);
    await settle();
    expect(offer()).toBeNull();

    await render({ ...shared, open: false, stream: null });
    await render({ ...shared, stream: addonRow({ sourceId: "chosen" }), subtitles: [czech, { subtitleId: "en", lang: "en" }] });
    await waitUntil(() => playbackPosts.length === 3);
    await settle();
    expect(offer()).not.toBeNull();
    await openSettings();
    await act(async () => {
      subtitleSelect()!.value = "addon:1";
      subtitleSelect()!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(offer()).toBeNull();
    await click(toggle()!);
    await settle();
    expect(subtitleSelect()!.value, "chosen subtitles stay").toBe("addon:1");
  });

  it("goes away when closed and stays away for that film", async () => {
    await start();
    await click(offer()!.querySelector('button[aria-label="Dismiss"]')!);
    expect(offer()).toBeNull();
    await rerender({ ...shared, subtitles: [czech, { subtitleId: "en", lang: "en" }] });
    await settle();
    expect(offer()).toBeNull();
    expect(understoodPosts).toEqual([]);
  });

  it("goes away by itself after a while", async () => {
    const set = vi.spyOn(globalThis, "setTimeout");
    await start();
    const leaving = set.mock.calls.filter(([, delay]) => delay === 15_000).map(([run]) => run as () => void);
    expect(offer()).not.toBeNull();
    expect(leaving.length).toBeGreaterThan(0);
    await act(async () => { leaving.at(-1)!(); });
    expect(offer()).toBeNull();
    set.mockRestore();
  });

  it("says so and keeps the subtitles when the answer could not be kept", async () => {
    await start();
    understoodFails = true;
    await click(understood());
    await settle();
    expect(host.querySelector(".player-error")).not.toBeNull();
    await openSettings();
    expect(subtitleSelect()!.value).toBe("addon:0");
    expect(toggle()!.checked).toBe(false);
  });
});

describe("Player automatic subtitle timing", () => {
  const subtitles: Subtitle[] = [
    { subtitleId: "sub-1", lang: "en", addonName: "English" },
    { subtitleId: "sub-2", lang: "en", addonName: "English alternate" },
  ];
  const subtitleSelect = () => host.querySelector<HTMLSelectElement>('select[aria-label="Subtitles"]');
  const chooseSubtitle = async (value: string) => {
    await openSettings();
    await act(async () => {
      const select = subtitleSelect()!;
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
  };
  const renderTiming = async (over: Partial<Parameters<typeof Player>[0]> = {}) => {
    await render({
      stream: ownFile(),
      subtitles,
      subtitleLanguage: "fr",
      audioLanguage: "fr",
      subtitleAutoSync: true,
      ...over,
    });
    await waitUntil(() => playbackPosts.length > 0);
    await settle();
  };
  const trackUrl = () => host.querySelector("video track")?.getAttribute("src") ?? "";
  const restartSession = async () => {
    sessionShape = { id: "sess2", url: "/api/stream/sess2", subtitleIds: { "sub-1": "sess2-sub-1" } };
    await openSettings();
    const quality = host.querySelector<HTMLSelectElement>('select[aria-label="Quality"]')!;
    await act(async () => {
      quality.value = "720";
      quality.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackUrl().includes("/api/subtitle/sess2-sub-1"));
    await settle();
  };

  it("times a chosen library subtitle once with its resolved id and raw listing label", async () => {
    sessionShape = { subtitleIds: { "sub-1": "sess1-sub-1" } };
    await renderTiming();
    await chooseSubtitle("addon:0");
    await waitUntil(() => subtitleSyncRequests.length === 1);

    expect(subtitleSyncRequests[0]!.path).toBe("/api/playback/sess1/subtitle-sync");
    expect(subtitleSyncRequests[0]!.body).toEqual({
      subtitleId: "sess1-sub-1",
      lang: "en",
      audioTrack: 0,
      // The listing's own text, where a "forced" marking survives; the menu translates it away.
      label: "en English",
    });

    await answerSubtitleSync(0, { outcome: "inStep" });
    expect(subtitleSyncRequests).toHaveLength(1);
    expect(host.querySelector(".subtitle-auto-sync")?.textContent).toContain(en["player.subtitleSyncInStep"]);
  });

  it("applies a shifted answer and reuses it after a same-key session restart", async () => {
    sessionShape = { subtitleIds: { "sub-1": "sess1-sub-1" } };
    await renderTiming();
    await chooseSubtitle("addon:0");
    await waitUntil(() => subtitleSyncRequests.length === 1);
    await answerSubtitleSync(0, { outcome: "shifted", shift: 1.24, stretch: 1.001 });

    expect(trackUrl()).toContain("sync=1.24&stretch=1.001000");
    expect(host.querySelector(".subtitle-auto-sync")?.textContent)
      .toContain(en["player.subtitleSyncShifted"].replace("{value}", "+1.24 s"));

    await restartSession();
    expect(subtitleSyncRequests).toHaveLength(1);
    expect(trackUrl()).toContain("/api/subtitle/sess2-sub-1?");
    expect(trackUrl()).toContain("sync=1.24&stretch=1.001000");
    expect(host.querySelector(".subtitle-auto-sync")?.textContent)
      .toContain(en["player.subtitleSyncShifted"].replace("{value}", "+1.24 s"));
  });

  it("does not blame subtitles whose fetch a restarted session only replaced", async () => {
    sessionShape = { subtitleIds: { "sub-1": "sess1-sub-1" } };
    await renderTiming();
    await chooseSubtitle("addon:0");
    const before = host.querySelector("video track")!;
    await restartSession();
    expect(trackUrl()).toContain("/api/subtitle/sess2-sub-1?");
    act(() => { before.dispatchEvent(new Event("error")); });
    expect(host.textContent).not.toContain(en["player.subtitleLoadFailed"]);
  });

  it("removes the correction on Undo and never asks again for that key, including after a restart", async () => {
    sessionShape = { subtitleIds: { "sub-1": "sess1-sub-1" } };
    await renderTiming();
    await chooseSubtitle("addon:0");
    await waitUntil(() => subtitleSyncRequests.length === 1);
    await answerSubtitleSync(0, { outcome: "shifted", shift: 1.24, stretch: 1.001 });
    expect(trackUrl()).toContain("sync=1.24");

    const undo = [...host.querySelectorAll<HTMLButtonElement>(".subtitle-auto-sync button")]
      .find((button) => button.textContent === en["player.subtitleSyncUndo"])!;
    await click(undo);
    expect(trackUrl()).not.toContain("sync=");
    expect(trackUrl()).not.toContain("stretch=");
    expect(host.querySelector(".subtitle-auto-sync")).toBeNull();

    await restartSession();
    expect(subtitleSyncRequests).toHaveLength(1);
    expect(trackUrl()).toContain("/api/subtitle/sess2-sub-1?");
    expect(trackUrl()).not.toContain("sync=");
    expect(trackUrl()).not.toContain("stretch=");
    expect(host.querySelector(".subtitle-auto-sync")).toBeNull();
  });

  it("drops an answer that arrives after another subtitle replaced its key", async () => {
    subtitleSyncIgnoresAbort = true;
    await renderTiming();
    await chooseSubtitle("addon:0");
    await waitUntil(() => subtitleSyncRequests.length === 1);
    await chooseSubtitle("addon:1");
    await waitUntil(() => subtitleSyncRequests.length === 2);
    expect(subtitleSyncRequests[0]!.signal?.aborted).toBe(true);

    await answerSubtitleSync(1, { outcome: "inStep" });
    await answerSubtitleSync(0, { outcome: "shifted", shift: 2, stretch: 1.02 });

    expect(trackUrl()).not.toContain("sync=");
    expect(trackUrl()).not.toContain("stretch=");
    expect(host.querySelector(".subtitle-auto-sync")?.textContent).toContain(en["player.subtitleSyncInStep"]);
  });

  it("aborts a timing request when the subtitle is switched off", async () => {
    await renderTiming();
    await chooseSubtitle("addon:0");
    await waitUntil(() => subtitleSyncRequests.length === 1);
    expect(subtitleSyncRequests[0]!.signal?.aborted).toBe(false);

    await chooseSubtitle("off");
    await settle();
    expect(subtitleSyncRequests[0]!.signal?.aborted).toBe(true);
    expect(host.querySelector(".subtitle-auto-sync")).toBeNull();
  });

  it("does not time a non-library source", async () => {
    await renderTiming({ stream: addonRow() });
    await chooseSubtitle("addon:0");
    expect(subtitleSyncRequests).toEqual([]);
  });

  it("does not time a subtitle when automatic timing is off", async () => {
    await renderTiming({ subtitleAutoSync: false });
    await chooseSubtitle("addon:0");
    expect(subtitleSyncRequests).toEqual([]);
  });

  it("keeps the manual nudge as a separate delay on top of the correction", async () => {
    await renderTiming();
    await chooseSubtitle("addon:0");
    await waitUntil(() => subtitleSyncRequests.length === 1);
    await answerSubtitleSync(0, { outcome: "shifted", shift: 1.24, stretch: 1.001 });

    await click(host.querySelector('button[aria-label="Subtitles later"]')!);
    expect(trackUrl()).toContain("delay=0.25");
    expect(trackUrl()).toContain("sync=1.24&stretch=1.001000");
    expect(host.querySelector(".subtitle-delay output")?.textContent).toBe("+0.25 s");
    expect(host.querySelector(".subtitle-auto-sync")?.textContent)
      .toContain(en["player.subtitleSyncShifted"].replace("{value}", "+1.24 s"));
  });
});

describe("Player sidecar seeks", () => {
  it("polls readiness with probe while the track keeps the full VTT URL", async () => {
    sessionShape = sidecarSession();
    await render();
    await waitUntil(() => sidecarPolls.length > 0 && host.querySelector("track") !== null);

    expect(sidecarPolls.every((poll) => poll.includes("&probe=1"))).toBe(true);
    expect(host.querySelector("track")?.getAttribute("src")).not.toContain("probe=1");
  });

  it("a resumed direct film repositions the reader on a seek back before where it started", async () => {
    progressAnswers["movie:tt5000"] = { key: "movie:tt5000", position: 1800, duration: 3600, title: "One", updatedAt: "2026-01-01T00:00:00.000Z" };
    sidecarCoverage = 2700;
    sessionShape = sidecarSession();
    await render({ progressKey: "movie:tt5000" });
    expect(playbackPosts[0]!.time).toBe(1800);
    await waitUntil(() => host.querySelector("track") !== null);
    sidecarSeekRequests = [];
    await seekByArrow(590);
    expect(sidecarSeekRequests.map(({ position }) => position)).toEqual([600]);
  });

  for (const [runs, at] of [[1200, 0], [3600, 1800]] as const) {
    for (const known of [true, false]) it(`a place kept from a longer version starts a ${runs}s one at ${at}${known ? "" : ", told only by the video"}`, async () => {
      progressAnswers["movie:tt5000"] = { key: "movie:tt5000", position: 1800, duration: 3600, title: "One", updatedAt: "2026-01-01T00:00:00.000Z" };
      sessionShape = { duration: known ? runs : undefined };
      await render({ progressKey: "movie:tt5000" });
      const video = host.querySelector<HTMLVideoElement>("video")!;
      Object.defineProperty(video, "duration", { configurable: true, get: () => runs });
      video.currentTime = 0;
      await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });
      expect(video.currentTime).toBe(at);
      expect(host.querySelector(".player-resumed") !== null).toBe(at > 0);
    });
  }

  it("holds the old track until the replacement URL has arrived", async () => {
    let release!: () => void;
    heldSidecarSeek = new Promise<void>((resolve) => { release = resolve; });
    sessionShape = sidecarSession();
    await render();
    await waitUntil(() => sidecarPolls.length > 0);
    sidecarPolls = [];

    await seekByArrow(989);
    expect(sidecarSeekRequests).toEqual([
      { path: "/api/playback/sess1/sidecar/seek", position: 999, seekId: 1 },
    ]);
    expect(sidecarPolls.some((value) => value.includes("revision=old"))).toBe(false);
    expect(host.querySelector("track")).toBeNull();

    await act(async () => { release(); });
    await waitUntil(() => sidecarPolls.some((value) => value.includes("revision=new-1")));
    expect(sidecarPolls[0]).toContain("revision=new-1");
    await waitUntil(() => host.querySelector("track")?.getAttribute("src")?.includes("revision=new-1") ?? false);
  });

  it("keeps the watcher when the seek target is inside known coverage", async () => {
    sidecarCoverage = 700;
    sessionShape = sidecarSession();
    await render();
    await waitUntil(() => host.querySelector("track") !== null);
    sidecarSeekRequests = [];

    await seekByArrow(620);

    expect(sidecarSeekRequests).toEqual([]);
    expect(host.querySelector("track")?.getAttribute("src")).toContain("revision=old");
  });

  it("keeps polling a current reader that has no cue yet without repositioning it", async () => {
    sidecarPollStatus = 404;
    sessionShape = sidecarSession();
    await render();

    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_200)); });
    await settle();

    expect(sidecarPolls.length).toBeGreaterThan(3);
    expect(sidecarSeekRequests).toEqual([]);
  });

  it("adopts the current URL from a 410 without repositioning the reader", async () => {
    sidecarPollStatus = 410;
    sidecarReplacementUrl = "/api/playback/sess1/sidecar.vtt?revision=server-new&offset=0.000";
    sessionShape = sidecarSession();
    await render();
    await waitUntil(() => host.querySelector("track")?.getAttribute("src")?.includes("revision=server-new") ?? false);

    expect(sidecarSeekRequests).toEqual([]);
    expect(sidecarPolls.some((value) => value.includes("revision=old"))).toBe(true);
  });

  it("does not remount the track when a same-start answer returns the current URL", async () => {
    sidecarSeekUrl = "/api/playback/sess1/sidecar.vtt?revision=old&offset=0.000";
    sessionShape = sidecarSession();
    await render();
    await waitUntil(() => host.querySelector("track") !== null);

    await seekByArrow(989);

    expect(sidecarSeekRequests).toHaveLength(1);
    expect(host.querySelector("track")?.getAttribute("src")).toContain("revision=old");
  });

  it("cannot let a late response from the retired track replace the new one", async () => {
    let release!: () => void;
    heldSidecarPoll = new Promise<void>((resolve) => { release = resolve; });
    sessionShape = sidecarSession({
      sidecarUrl: "/api/playback/sess1/sidecar.vtt?revision=old-held&offset=0.000",
    });
    await render();
    await waitUntil(() => sidecarPolls.length > 0);

    await seekByArrow(989);
    await waitUntil(() => host.querySelector("track")?.getAttribute("src")?.includes("revision=new-1") ?? false);
    await act(async () => { release(); });
    await settle();

    expect(host.querySelector("track")?.getAttribute("src")).toContain("revision=new-1");
    expect(host.querySelector("track")?.getAttribute("src")).not.toContain("revision=old-held");
  });

  it("lets a track change overtake a pending sidecar seek", async () => {
    let release!: () => void;
    heldSidecarSeek = new Promise<void>((resolve) => { release = resolve; });
    sessionShape = sidecarSession({
      subtitleTrack: 1,
      subtitleTracks: [
        { index: 0, language: "en", codec: "subrip" },
        { index: 1, language: "cs", codec: "subrip" },
      ],
    });
    await render();
    await waitUntil(() => sidecarPolls.length > 0);

    await seekByArrow(989);
    expect(sidecarSeekRequests).toHaveLength(1);
    await openSettings();
    const select = [...host.querySelectorAll<HTMLSelectElement>("select")]
      .find((node) => [...node.options].some((option) => option.value === "embedded:0"))!;
    await act(async () => {
      select.value = "embedded:0";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === 1);
    await waitUntil(() => host.querySelector("track")?.getAttribute("src")?.includes("revision=track-new") ?? false);

    await act(async () => { release(); });
    await settle();
    expect(host.querySelector("track")?.getAttribute("src")).toContain("revision=track-new");
  });

  it("applies every field of a subtitle track answer before adopting its sidecar", async () => {
    sessionShape = sidecarSession({
      subtitleTrack: 1,
      subtitleTracks: [
        { index: 0, language: "en", codec: "subrip" },
        { index: 1, language: "cs", codec: "subrip" },
      ],
    });
    await render();
    await waitUntil(() => sidecarPolls.length > 0);
    await openSettings();
    const select = [...host.querySelectorAll<HTMLSelectElement>("select")]
      .find((node) => [...node.options].some((option) => option.value === "embedded:0"))!;
    await act(async () => {
      select.value = "embedded:0";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === 1);
    await settle();
    const after = [...host.querySelectorAll<HTMLSelectElement>("select")]
      .find((node) => [...node.options].some((option) => option.value === "embedded:0"))!;
    expect(after.value).toBe("embedded:0");
  });

  it("turning embedded subtitles on makes the next local seek reposition their reader", async () => {
    sessionShape = {
      subtitleTrack: null,
      subtitleTracks: [{ index: 0, language: "en", codec: "subrip" }],
    };
    await render();
    await settle();
    await openSettings();
    const select = [...host.querySelectorAll<HTMLSelectElement>("select")]
      .find((node) => [...node.options].some((option) => option.value === "embedded:0"))!;
    await act(async () => {
      select.value = "embedded:0";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === 1);
    await waitUntil(() => sidecarPolls.length > 0);

    await seekByArrow(989);

    expect(sidecarSeekRequests).toHaveLength(1);
  });

  it("keeps a track answer while a later direct seek owns the sidecar revision", async () => {
    let release!: () => void;
    heldTrack = new Promise<void>((resolve) => { release = resolve; });
    sessionShape = sidecarSession({
      subtitleTrack: 1,
      subtitleTracks: [
        { index: 0, language: "en", codec: "subrip" },
        { index: 1, language: "cs", codec: "subrip" },
      ],
    });
    await render();
    await waitUntil(() => sidecarPolls.length > 0);
    await openSettings();
    const select = [...host.querySelectorAll<HTMLSelectElement>("select")]
      .find((node) => [...node.options].some((option) => option.value === "embedded:0"))!;
    await act(async () => {
      select.value = "embedded:0";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(trackRequests).toHaveLength(1);

    await seekByArrow(989);
    await waitUntil(() => host.querySelector("track")?.getAttribute("src")?.includes("revision=new-1") ?? false);
    await act(async () => { release(); });
    await settle();

    const after = [...host.querySelectorAll<HTMLSelectElement>("select")]
      .find((node) => [...node.options].some((option) => option.value === "embedded:0"))!;
    expect(after.value).toBe("embedded:0");
    expect(host.querySelector("track")?.getAttribute("src")).toContain("revision=new-1");
  });

  it("retries a failed sidecar seek with the same id instead of polling the retired revision", async () => {
    sidecarSeekFailures = 1;
    sessionShape = sidecarSession();
    await render();
    await waitUntil(() => sidecarPolls.length > 0);
    const before = sidecarPolls.length;

    await seekByArrow(989);
    expect(sidecarSeekRequests).toHaveLength(1);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_050)); });
    await settle();

    expect(sidecarSeekRequests).toEqual([
      { path: "/api/playback/sess1/sidecar/seek", position: 999, seekId: 1 },
      { path: "/api/playback/sess1/sidecar/seek", position: 999, seekId: 1 },
    ]);
    expect(sidecarPolls.slice(before).some((value) => value.includes("revision=old"))).toBe(false);
    await waitUntil(() => host.querySelector("track")?.getAttribute("src")?.includes("revision=new-1") ?? false);
  });

  it("shows the track again when the server refuses to move the reader, as a server without the route does", async () => {
    sidecarSeekStatuses = [404];
    sessionShape = sidecarSession();
    await render();
    await waitUntil(() => host.querySelector("track") !== null);
    const before = sidecarPolls.length;

    await seekByArrow(989);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5_200)); });
    await settle();

    expect(sidecarSeekRequests).toHaveLength(1);
    expect(host.querySelector("track")?.getAttribute("src")).toContain("revision=old");
    expect(sidecarPolls.slice(before).some((poll) => poll.includes("&probe=1"))).toBe(true);
  });

  it("after a refused move, a seek inside what the reader already covers sends nothing", async () => {
    sidecarSeekStatuses = [404];
    sidecarCoverage = 700;
    sessionShape = sidecarSession();
    await render();
    await waitUntil(() => host.querySelector("track") !== null);

    await seekByArrow(989);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
    await settle();
    await seekByArrow(100);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
    await settle();

    expect(sidecarSeekRequests).toHaveLength(1);
  });

  it("asks again after too many requests and takes the answer", async () => {
    sidecarSeekStatuses = [429];
    sessionShape = sidecarSession();
    await render();
    await waitUntil(() => sidecarPolls.length > 0);
    const before = sidecarPolls.length;

    await seekByArrow(989);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1_050)); });
    await settle();

    expect(sidecarSeekRequests).toHaveLength(2);
    expect(sidecarPolls.slice(before).some((poll) => poll.includes("&probe=1"))).toBe(true);
    await waitUntil(() => host.querySelector("track")?.getAttribute("src")?.includes("revision=new-1") ?? false);
  });

  it("keeps a lost replacement hidden while its retries continue", async () => {
    sidecarSeekFailures = 3;
    sessionShape = sidecarSession();
    await render();
    await waitUntil(() => sidecarPolls.length > 0);
    const before = sidecarPolls.length;

    await seekByArrow(989);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 3_100)); });
    await settle();

    expect(sidecarSeekRequests).toHaveLength(3);
    expect(new Set(sidecarSeekRequests.map(({ seekId }) => seekId)).size).toBe(1);
    expect(sidecarPolls.slice(before).some((value) => value.includes("revision=old"))).toBe(false);
    expect(host.querySelector("track")).toBeNull();
  });

  it("debounces rapid local seeks and sends only the last target", async () => {
    sessionShape = sidecarSession();
    await render();
    await waitUntil(() => sidecarPolls.length > 0);

    await pressArrow(989);
    await pressArrow(999);
    await pressArrow(1_009);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 650)); });
    await settle();

    expect(sidecarSeekRequests.map(({ position }) => position)).toEqual([1_019]);
  });
});

describe("Player save actions", () => {
  it("draws neither save action for a child", async () => {
    await render({ stream: addonRow() }, true);
    await openSettings();
    expect(action("To library")).toBeNull();
    expect(action("To device")).toBeNull();
  });

  it("splits the library save into queue and destination halves", async () => {
    const onDownload = vi.fn(async () => true);
    const onSaveElsewhere = vi.fn();
    await render({ stream: addonRow(), onDownload, onSaveElsewhere });
    await openSettings();

    const split = host.querySelector(".player-save-split");
    expect(split).not.toBeNull();
    const main = split!.querySelector<HTMLButtonElement>("button.player-action");
    const toggle = split!.querySelector<HTMLButtonElement>("button.split-button-toggle");
    expect(main?.textContent).toContain("To library");
    expect(toggle?.getAttribute("aria-haspopup")).toBe("dialog");
    expect(toggle?.getAttribute("aria-label")).toBe("Save to another place…");

    await click(toggle!);
    expect(onSaveElsewhere).toHaveBeenCalledTimes(1);
    expect(onDownload).not.toHaveBeenCalled();
    await click(main!);
    expect(onDownload).toHaveBeenCalledTimes(1);
    expect(onSaveElsewhere).toHaveBeenCalledTimes(1);
  });

  it("keeps the single library button without a destination handler", async () => {
    await render({ stream: addonRow() });
    await openSettings();

    expect(host.querySelector(".player-save-split")).toBeNull();
    expect(host.querySelector(".split-button-toggle")).toBeNull();
    expect(action("To library")).not.toBeNull();
  });

  it("keeps the child account's library action unsplit", async () => {
    await render({ stream: addonRow(), onSaveElsewhere: vi.fn() }, true);
    await openSettings();

    expect(host.querySelector(".player-save-split")).toBeNull();
    expect(host.querySelector(".split-button-toggle")).toBeNull();
  });

  it("leaves player fullscreen before opening the destination dialog", async () => {
    const calls: string[] = [];
    const onSaveElsewhere = vi.fn(() => { calls.push("dialog"); });
    await render({ stream: addonRow(), onSaveElsewhere });
    await openSettings();
    const fullscreenDescriptor = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
    const exitDescriptor = Object.getOwnPropertyDescriptor(document, "exitFullscreen");
    try {
      Object.defineProperty(document, "fullscreenElement", {
        configurable: true,
        get: () => host.querySelector(".player-overlay"),
      });
      Object.defineProperty(document, "exitFullscreen", {
        configurable: true,
        value: vi.fn(async () => { calls.push("fullscreen"); }),
      });

      await click(host.querySelector(".split-button-toggle")!);

      expect(calls).toEqual(["fullscreen", "dialog"]);
      expect(onSaveElsewhere).toHaveBeenCalledTimes(1);
    } finally {
      if (fullscreenDescriptor) Object.defineProperty(document, "fullscreenElement", fullscreenDescriptor);
      else Reflect.deleteProperty(document, "fullscreenElement");
      if (exitDescriptor) Object.defineProperty(document, "exitFullscreen", exitDescriptor);
      else Reflect.deleteProperty(document, "exitFullscreen");
    }
  });

  it("leaves playback shortcuts to a modal opened outside the player", async () => {
    const value = await render({ stream: addonRow() });
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockClear();
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockClear();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    const ok = document.createElement("button");
    ok.textContent = "ok";
    dialog.appendChild(ok);
    document.body.appendChild(dialog);
    try {
      await act(async () => {
        ok.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
        ok.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(play).not.toHaveBeenCalled();
      expect(pause).not.toHaveBeenCalled();
      expect(value.onClose).not.toHaveBeenCalled();

      await act(async () => {
        document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(value.onClose).toHaveBeenCalledTimes(1);
    } finally {
      dialog.remove();
      play.mockRestore();
      pause.mockRestore();
    }
  });

  it("offers the library save for a media server's version only where the server proved the right", async () => {
    const proved = await render({ stream: remoteVersion({ capabilities: rights({ downloadToLibrary: true }) }) });
    await openSettings();
    expect(action("To library")).not.toBeNull();
    await click(action("To library")!);
    expect(proved.onDownload).toHaveBeenCalledTimes(1);
    // A refused version and one whose rights the server never sent are both denied, and neither
    // reaches the device: a copy another media server owns is never pulled down from the player.
    await rerender({ stream: remoteVersion({ capabilities: rights({ downloadToLibrary: false }) }) });
    await openSettings();
    expect(action("To library")).toBeNull();
    expect(action("To device")).toBeNull();
    await rerender({ stream: remoteVersion() });
    await openSettings();
    expect(action("To library")).toBeNull();
    expect(action("To device")).toBeNull();
  });

  it("keeps the policy around it: a local file is never queued as a copy, a generic answer is offered both", async () => {
    await render({ stream: ownFile() });
    await openSettings();
    expect(action("To library")).toBeNull();
    const device = action("To device");
    expect(device).not.toBeNull();
    await click(device!);
    await rerender({ stream: addonRow() });
    await openSettings();
    // An addon answer keeps the catalogue's own policy: offered unless it said otherwise.
    expect(action("To library")).not.toBeNull();
    expect(action("To device")).not.toBeNull();
    await rerender({ stream: addonRow({ capabilities: rights({ downloadToLibrary: false, downloadToDevice: false }) }) });
    await openSettings();
    expect(action("To library")).toBeNull();
    expect(action("To device")).toBeNull();
  });
});

describe("Player source switching", () => {
  const sourceButton = () => host.querySelector<HTMLButtonElement>(".player-sources-toggle");
  const sourceRows = () => [...host.querySelectorAll<HTMLButtonElement>("#player-sources button")].filter((node) => node.getAttribute("aria-pressed") !== null);
  /** One group of the title, as `useLibrarySources` hands it to the player: an addon's answer. */
  const addonGroup = (key: string, name: string, streams: Stream[]): LibrarySourceGroup =>
    ({ key: `addon:${key}`, kind: "addon", name, status: "loaded", streams, error: "" });
  /** What a host hands the player: the row it leads with and the actions over the list. */
  const sourcesOf = (lead: Stream, groups: LibrarySourceGroup[] = [], over: Partial<PlayerSources> = {}): PlayerSources =>
    ({ lead: [lead], leadLabel: "Local files", groups, onOpen: vi.fn(), onSwitch: vi.fn(async () => undefined), ...over });

  it("offers no Sources control for a title whose sources were never handed over", async () => {
    await render();
    expect(sourceButton()).toBeNull();
    expect(host.querySelector("#player-sources")).toBeNull();
  });

  it("narrows the list with the detail's own source menu, the playing row still first", async () => {
    const playing = ownFile({ sourceId: "local-1" });
    const torrentio = addonRow({ sourceId: "addon-1", name: "4K" });
    const other = addonRow({ sourceId: "addon-2", name: "1080p", addonKey: "cinema", addonName: "Cinema" });
    await render({ stream: playing, sources: sourcesOf(playing, [addonGroup("torrentio", "Torrentio", [torrentio]), addonGroup("cinema", "Cinema", [other])]) });
    await click(sourceButton()!);
    const selects = host.querySelectorAll<HTMLSelectElement>("#player-sources select");
    expect(selects.length).toBeGreaterThanOrEqual(2);
    expect(sourceRows()).toHaveLength(3);
    expect(sourceRows()[0]!.getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(selects[0], "addon:cinema");
      selects[0]!.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(sourceRows()).toHaveLength(1);
    expect(sourceRows()[0]!.textContent).toContain("1080p");
  });

  it("shows either the settings or the sources, never one over the other", async () => {
    const playing = ownFile({ sourceId: "local-1" });
    await render({ stream: playing, sources: sourcesOf(playing) });
    const settings = () => host.querySelector<HTMLButtonElement>(".player-settings-toggle")!;
    await click(settings());
    await click(sourceButton()!);
    expect(host.querySelector("#player-settings")).toBeNull();
    expect(host.querySelector("#player-sources")).not.toBeNull();
    await click(settings());
    expect(host.querySelector("#player-settings")).not.toBeNull();
    expect(host.querySelector("#player-sources")).toBeNull();
  });

  it("closes the open Sources panel on Escape before it closes the player", async () => {
    const playing = ownFile({ sourceId: "local-1" });
    const onClose = vi.fn();
    await render({ stream: playing, sources: sourcesOf(playing), onClose });
    await click(sourceButton()!);
    expect(host.querySelector("#player-sources")).not.toBeNull();

    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(host.querySelector("#player-sources")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("tries the same source again when play is pressed after a start that failed", async () => {
    const serve = globalThis.fetch;
    let starts = 0;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/playback" && init?.method === "POST" && (starts += 1) === 1) return Promise.resolve(json({ error: "x", messageKey: "err.sourceNotOpened" }, 400));
      return serve(input, init);
    }));
    await render({ stream: addonRow({ sourceId: "addon-1", name: "4K" }) });
    await settle();
    expect(host.querySelector(".player-error")).not.toBeNull();
    await click(host.querySelector<HTMLButtonElement>('button[aria-label="Play"]')!);
    await settle();
    expect(starts).toBe(2);
    expect(host.querySelector(".player-error")).toBeNull();
  });

  it("tries the same source again from the keyboard after a start that failed", async () => {
    const serve = globalThis.fetch;
    let starts = 0;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/playback" && init?.method === "POST" && (starts += 1) === 1) return Promise.resolve(json({ error: "x", messageKey: "err.sourceNotOpened" }, 400));
      return serve(input, init);
    }));
    await render({ stream: addonRow({ sourceId: "addon-1", name: "4K" }) });
    await settle();
    expect(host.querySelector(".player-error")).not.toBeNull();
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true })); });
    await settle();
    expect(starts).toBe(2);
    expect(host.querySelector(".player-error")).toBeNull();
  });

  it("leaves Space and the arrows to a control reached with Tab, and takes them back after a click", async () => {
    await render();
    const button = host.querySelector<HTMLButtonElement>(".player-settings-toggle")!;
    const press = async (key: string, target: Element) => {
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      await act(async () => { target.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    await press("Tab", document.body);
    button.focus();
    expect(await press(" ", button)).toBe(false);
    expect(document.activeElement).toBe(button);
    expect(await press("k", button)).toBe(true);

    await press("Tab", document.body);
    const volume = host.querySelector<HTMLInputElement>('input[type="range"]')!;
    volume.focus();
    expect(await press("ArrowRight", volume)).toBe(false);

    await act(async () => { button.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    button.focus();
    expect(await press(" ", button)).toBe(true);
  });

  it("sends a second track or quality choice only once the first one is answered", async () => {
    sessionShape = { audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "aac", channels: 2 }] };
    await render();
    await openSettings();
    let release!: () => void;
    heldTrack = new Promise<void>((resolve) => { release = resolve; });
    const choose = (label: string, value: string) => act(async () => {
      const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await choose("Audio track", "1");
    await choose("Quality", "720");
    await flush();
    expect(trackRequests).toHaveLength(1);
    heldTrack = null;
    await act(async () => { release(); });
    await settle();
    expect(trackRequests).toHaveLength(2);
    expect(trackRequests[1]).toMatchObject({ quality: 720 });
  });

  it("keeps a paused film paused when its sound track changes", async () => {
    sessionShape = { audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "aac", channels: 2 }] };
    let playing = true;
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(() => !playing);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => { playing = false; });
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => { playing = true; });
    await render();
    await openSettings();
    playing = true;
    await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true })); });
    expect(playing).toBe(false);
    play.mockClear();
    const change = async (value: string) => {
      const select = host.querySelector<HTMLSelectElement>('select[aria-label="Audio track"]')!;
      await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
      await settle();
      await act(async () => { const video = host.querySelector("video")!; for (const name of ["loadedmetadata", "canplay"]) video.dispatchEvent(new Event(name)); });
    };
    await change("1");
    expect(trackRequests).toHaveLength(1);
    expect(play).not.toHaveBeenCalled();
  });

  it("makes the seek asked for while a track change was on its way", async () => {
    sessionShape = { mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "aac", channels: 2 }] };
    await render();
    await openSettings();
    const video = host.querySelector<HTMLVideoElement>("video")!;
    await act(async () => { video.currentTime = 989; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    let release!: () => void;
    heldTrack = new Promise<void>((resolve) => { release = resolve; });
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Audio track"]')!;
    await act(async () => { select.value = "1"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush();
    await seekByArrow(989);
    expect(seekRequests).toHaveLength(0);
    heldTrack = null;
    await act(async () => { release(); });
    await settle();
    expect(seekRequests.map((entry) => entry.time)).toEqual([999]);
  });

  it("hands the asked-for position to the next source when the first never started", async () => {
    const playing = addonRow({ sourceId: "addon-1", name: "4K" });
    const other = addonRow({ sourceId: "addon-2", name: "1080p" });
    const serve = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/playback" && init?.method === "POST") return Promise.resolve(json({ error: "x", messageKey: "err.sourceNotOpened" }, 400));
      return serve(input, init);
    }));
    const onSwitch = vi.fn(async () => undefined);
    await render({ stream: playing, startAtSeconds: 2400, sources: sourcesOf(playing, [addonGroup("cinema", "Cinema", [other])], { onSwitch }) });
    await settle();
    await act(async () => { host.querySelector<HTMLButtonElement>(".player-error button")!.click(); });
    await click(sourceRows()[1]!);
    expect(onSwitch).toHaveBeenCalledWith(other, 2400);
  });

  it("offers another source beside a wait that drags on, and drops the offer once it plays", async () => {
    const playing = addonRow();
    const other = addonRow({ sourceId: "other", name: "Other" });
    const onOpen = vi.fn();
    await render({ stream: playing, sources: sourcesOf(playing, [addonGroup("cinema", "Cinema", [other])], { onOpen }) });
    await flush();
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    const offer = () => [...host.querySelectorAll<HTMLElement>(".player-hint")].find((hint) => hint.textContent?.includes(en["player.slowSource"]));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => { video.dispatchEvent(new Event("waiting")); });
      await act(async () => { vi.advanceTimersByTime(4_000); });
      expect(host.querySelector(".player-buffer")).not.toBeNull();
      expect(offer()).toBeUndefined();
      await act(async () => { vi.advanceTimersByTime(7_000); });
      expect(offer()).toBeDefined();
      // The wait goes on: a slow source may still start.
      expect(host.querySelector(".player-error")).toBeNull();
      await act(async () => { video.dispatchEvent(new Event("playing")); });
      expect(offer()).toBeUndefined();

      await act(async () => { video.dispatchEvent(new Event("waiting")); });
      await act(async () => { vi.advanceTimersByTime(1_000); });
      await act(async () => { vi.advanceTimersByTime(7_000); });
      await act(async () => { offer()!.querySelector("button")!.click(); });
      expect(onOpen).toHaveBeenCalledTimes(1);
      expect(offer()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("names a source that would not open and leads straight to the others", async () => {
    const playing = addonRow({ sourceId: "addon-1", name: "4K" });
    const other = addonRow({ sourceId: "addon-2", name: "1080p" });
    const serve = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/playback" && init?.method === "POST") return Promise.resolve(json({ error: "x", messageKey: "err.sourceNotOpened" }, 400));
      return serve(input, init);
    }));
    const onOpen = vi.fn();
    await render({ stream: playing, sources: sourcesOf(playing, [addonGroup("cinema", "Cinema", [other])], { onOpen }) });
    await settle();
    expect(host.querySelector(".player-error p")?.textContent).toBe("The source could not be opened: it does not answer, or it sends no usable video.");
    expect(host.textContent).not.toContain("PREPARING");
    await act(async () => { host.querySelector<HTMLButtonElement>(".player-error button")!.click(); });
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(host.querySelector("#player-sources")).not.toBeNull();
    expect(host.querySelector(".player-error button")).toBeNull();
  });

  it("leaves the panel open when it was opened again before the switch finished", async () => {
    const playing = addonRow({ sourceId: "addon-1", name: "4K" });
    const other = addonRow({ sourceId: "addon-2", name: "1080p" });
    const groups = [addonGroup("cinema", "Cinema", [other])];
    let finish = () => {};
    const onSwitch = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    await render({ stream: playing, sources: sourcesOf(playing, groups, { onSwitch }) });
    await click(sourceButton()!);
    await click(sourceRows()[1]!);
    // The new source is on screen while the parent still finishes the switch.
    await rerender({ stream: other, sources: sourcesOf(playing, groups, { onSwitch }) });
    expect(host.querySelector("#player-sources")).toBeNull();
    await click(sourceButton()!);
    await act(async () => { finish(); });
    expect(host.querySelector("#player-sources")).not.toBeNull();
  });

  it("reads the list on open, marks the playing row and hands another one over with the time", async () => {
    const playing = addonRow({ sourceId: "addon-1", name: "4K", behaviorHints: { videoSize: 8_000_000_000 } });
    const other = addonRow({ sourceId: "addon-2", name: "1080p" });
    const onOpen = vi.fn();
    const onSwitch = vi.fn(async () => undefined);
    await render({ stream: playing, sources: sourcesOf(playing, [addonGroup("cinema", "Cinema", [other])], { onOpen, onSwitch }) });
    // Nothing is asked for while the title is merely playing: the panel is the one intent.
    expect(onOpen).not.toHaveBeenCalled();
    await click(sourceButton()!);
    expect(onOpen).toHaveBeenCalledTimes(1);
    // The player's list is the detail's own row template: the transport badge, the label and the
    // size the source reported, the playing row first.
    expect(sourceRows()).toHaveLength(2);
    expect(sourceRows()[0]!.querySelector("i")!.textContent).toBe("HTTP");
    expect(sourceRows()[0]!.textContent).toContain("4K");
    expect(sourceRows()[0]!.textContent).toContain("8.0\u00a0GB");
    expect(sourceRows()[1]!.textContent).toContain("1080p");
    expect(sourceRows()[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(sourceRows()[1]!.getAttribute("aria-pressed")).toBe("false");
    // The row already on screen is not a switch, whatever the click says.
    await click(sourceRows()[0]!);
    expect(onSwitch).not.toHaveBeenCalled();
    expect(host.querySelector("#player-sources")).not.toBeNull();
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.currentTime = 620; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    await click(sourceRows()[1]!);
    // The position the row was chosen at travels with it, so the new source starts there.
    expect(onSwitch).toHaveBeenCalledWith(other, 620);
    expect(host.querySelector("#player-sources")).toBeNull();

    // Another source on screen reopens on the row that now plays, and the host reads nothing
    // again for it: the groups arrive as props.
    await click(sourceButton()!);
    await rerender({ stream: other, sources: sourcesOf(other, [addonGroup("cinema", "Cinema", [other])], { onOpen, onSwitch }) });
    await click(sourceButton()!);
    expect(sourceRows()[0]!.textContent).toContain("1080p");
    expect(sourceRows()[0]!.getAttribute("aria-pressed")).toBe("true");
  });

  it("keeps the list open with the failure and leaves the playing row alone when the switch is refused", async () => {
    const playing = addonRow({ sourceId: "addon-1", name: "4K" });
    const other = addonRow({ sourceId: "addon-2", name: "1080p" });
    const onSwitch = vi.fn(async () => { throw new Error("that source is gone"); });
    await render({ stream: playing, sources: sourcesOf(playing, [addonGroup("cinema", "Cinema", [other])], { onSwitch }) });
    await click(sourceButton()!);
    await click(sourceRows()[1]!);
    expect(onSwitch).toHaveBeenCalledTimes(1);
    expect(host.querySelector("#player-sources")).not.toBeNull();
    expect(host.querySelector("#player-sources .notice")!.textContent).toContain("that source is gone");
    expect(sourceRows()[0]!.getAttribute("aria-pressed")).toBe("true");
  });

  /** The server answers an id it dropped the way it does once a listing is 30 minutes old. */
  const expire = (dropped: Set<string>) => {
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/playback" && init?.method === "POST" && dropped.has((JSON.parse(String(init.body)) as { sourceId: string }).sourceId)) {
        playbackPosts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Promise.resolve(json({ error: "Media resource expired or unavailable. Select the source again.", code: "RESOURCE_EXPIRED" }, 410));
      }
      return base(input, init);
    }));
  };

  it("reads an expired row's group again and switches to the same row under its new id, once", async () => {
    const playing = addonRow({ sourceId: "addon-1", name: "4K" });
    const other = addonRow({ sourceId: "addon-2", name: "1080p", stableKey: "cinema-1080p" });
    const fresh = addonRow({ sourceId: "addon-2b", name: "1080p", stableKey: "cinema-1080p" });
    expire(new Set(["addon-2", "addon-2b"]));
    const group = addonGroup("cinema", "Cinema", [other]);
    const refind = vi.fn(async () => fresh);
    const onSwitch = vi.fn(async () => undefined);
    const sources = sourcesOf(playing, [group], { onSwitch, panel: { groups: [group], retry: vi.fn(), refind } });
    await render({ stream: playing, sources });
    await click(sourceButton()!);
    await click(sourceRows()[1]!);
    expect(onSwitch).toHaveBeenLastCalledWith(other, 0);

    // The host hands the chosen row over; the server has already dropped its id.
    await rerender({ stream: other, startAtSeconds: 0, sources });
    await flush();
    expect(refind).toHaveBeenCalledWith(other);
    expect(onSwitch).toHaveBeenLastCalledWith(fresh, 0);
    expect(host.querySelector(".player-error, [role=alert]")).toBeNull();

    // The new id is refused too: nothing is read a second time, and the failure is shown.
    await rerender({ stream: fresh, startAtSeconds: 0, sources });
    await flush();
    expect(refind).toHaveBeenCalledTimes(1);
    expect(onSwitch).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain("Select the source again");
  });

  it("shows the refusal when the expired row's group no longer lists it", async () => {
    const playing = addonRow({ sourceId: "addon-1", name: "4K" });
    const other = addonRow({ sourceId: "addon-2", name: "1080p" });
    expire(new Set(["addon-2"]));
    const group = addonGroup("cinema", "Cinema", [other]);
    const refind = vi.fn(async () => null);
    const onSwitch = vi.fn(async () => undefined);
    const sources = sourcesOf(playing, [group], { onSwitch, panel: { groups: [group], retry: vi.fn(), refind } });
    await render({ stream: playing, sources });
    await click(sourceButton()!);
    await click(sourceRows()[1]!);
    await rerender({ stream: other, startAtSeconds: 0, sources });
    await flush();
    expect(refind).toHaveBeenCalledTimes(1);
    expect(onSwitch).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("Select the source again");
  });

  it("re-reads stale groups each time the Sources panel opens", async () => {
    const playing = addonRow({ sourceId: "addon-1", name: "4K" });
    const renew = vi.fn();
    const group = addonGroup("cinema", "Cinema", [addonRow({ sourceId: "addon-2" })]);
    await render({ stream: playing, sources: sourcesOf(playing, [group], { panel: { groups: [group], retry: vi.fn(), renew } }) });
    await click(sourceButton()!);
    expect(renew).toHaveBeenCalledTimes(1);
    await click(sourceButton()!);
    await click(sourceButton()!);
    expect(renew).toHaveBeenCalledTimes(2);
  });

  it("keeps the lead row alone for a play nothing names, and asks no group for it", async () => {
    const loose = ownFile({ sourceId: "local-9", localPath: "Films/Loose.mkv", behaviorHints: { filename: "Loose.mkv" } });
    const onOpen = vi.fn();
    await render({ stream: loose, sources: sourcesOf(loose, [], { onOpen }) });
    await click(sourceButton()!);
    expect(onOpen).toHaveBeenCalledTimes(1);
    // The control is there, and the only row it holds is the file on screen, already marked.
    expect(sourceRows()).toHaveLength(1);
    expect(sourceRows()[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(sourceRows()[0]!.textContent).toContain("Loose.mkv");
  });

  it("shows a failed group with its own retry, asking that group again", async () => {
    const playing = addonRow({ sourceId: "addon-1", name: "4K" });
    const retry = vi.fn();
    const failed: LibrarySourceGroup = { key: "addon:cinema", kind: "addon", name: "Cinema", status: "error", streams: [], error: "Cinema is down" };
    await render({ stream: playing, sources: sourcesOf(playing, [failed], { panel: { groups: [failed], retry } }) });
    await click(sourceButton()!);
    const notice = host.querySelector<HTMLElement>("#player-sources .notice")!;
    expect(notice.textContent).toContain("Cinema is down");
    await click(notice.querySelector("button")!);
    expect(retry).toHaveBeenCalledWith("addon:cinema");
  });
});

describe("Player track preferences across a switch", () => {
  const subtitleSelect = () => host.querySelector<HTMLSelectElement>('select[aria-label="Subtitles"]');
  const choose = async (value: string) => {
    await act(async () => {
      const select = subtitleSelect()!;
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
  };

  it("keeps subtitles off across a switch whose own list carries the account's language", async () => {
    const playing = addonRow({ sourceId: "addon-1", subtitles: [{ subtitleId: "a1", lang: "en" }] });
    const other = addonRow({ sourceId: "addon-2", subtitles: [] });
    await render({ stream: playing, subtitles: [], subtitleLanguage: "en" });
    await openSettings();
    expect(subtitleSelect()!.value).toBe("addon:0");
    await choose("off");
    // The viewer said no; the other source's own list is not a reason to say yes.
    await rerender({ stream: other, subtitles: [{ subtitleId: "b1", lang: "en" }], subtitleLanguage: "en" });
    await openSettings();
    expect(subtitleSelect()!.value).toBe("off");
    expect(playbackPosts[1]!.subtitleLanguage).toBe(null);
  });

  it("picks the chosen language out of the switched-to source's own list", async () => {
    const playing = addonRow({ sourceId: "addon-1", subtitles: [{ subtitleId: "a1", lang: "cs" }] });
    const other = addonRow({ sourceId: "addon-2", subtitles: [] });
    await render({ stream: playing, subtitles: [], subtitleLanguage: "en" });
    await openSettings();
    await choose("addon:0");
    await rerender({ stream: other, subtitles: [{ subtitleId: "b1", lang: "en" }, { subtitleId: "b2", lang: "cs" }], subtitleLanguage: "en" });
    await openSettings();
    expect(subtitleSelect()!.value).toBe("addon:1");
  });

  it("starts the first film with the account's languages that arrived while the player was closed", async () => {
    // The player is mounted, closed, before the account's settings load: the app's
    // defaults are what it is first handed.
    await render({ open: false, stream: null, audioLanguage: "en", subtitleLanguage: "en" });
    await rerender({ open: false, stream: null, audioLanguage: "cs", subtitleLanguage: "cs" });
    await rerender({ open: true, stream: addonRow(), audioLanguage: "cs", subtitleLanguage: "cs" });
    await waitUntil(() => playbackPosts.length > 0);

    expect(playbackPosts[0]!.audioLanguage).toBe("cs");
    expect(playbackPosts[0]!.subtitleLanguage).toBe("cs");
  });

  it("follows a language changed in the settings while the player is closed", async () => {
    await render({ open: true, stream: addonRow(), audioLanguage: "cs", subtitleLanguage: "cs" });
    await rerender({ open: false, stream: null, audioLanguage: "cs", subtitleLanguage: "cs" });
    await rerender({ open: false, stream: null, audioLanguage: "de", subtitleLanguage: null as unknown as string });
    await rerender({ open: true, stream: addonRow({ sourceId: "addon-2" }), audioLanguage: "de", subtitleLanguage: null as unknown as string });
    await waitUntil(() => playbackPosts.length > 1);

    expect(playbackPosts[1]!.audioLanguage).toBe("de");
    expect(playbackPosts[1]!.subtitleLanguage).toBe(null);
  });
});

describe("Player progress reporting", () => {
  it("starts a session at a position it was handed without waiting for the saved one", async () => {
    // A source switch or a card's resume hands the player the position; the saved row would be
    // ignored anyway, so a slow progress read (or a media server's own) must not hold the start back.
    const base = globalThis.fetch;
    const posts: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path.startsWith("/api/progress/")) return new Promise<Response>(() => undefined);
      if (path === "/api/playback" && init?.method === "POST") posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return base(input, init);
    }));
    await render({ stream: addonRow(), progressKey: "movie:tt5000", startAtSeconds: 120 });
    await flush();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.time).toBe(120);
  });

  it("does not send unchanged periodic progress, while close and pagehide still send", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render({ stream: addonRow(), progressKey: "movie:tt5000" });
      const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
      await act(async () => { video.currentTime = 120; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
      await act(async () => { vi.advanceTimersByTime(10_000); });
      await flush();
      expect(progressPosts).toHaveLength(1);

      await act(async () => { vi.advanceTimersByTime(10_000); });
      await flush();
      expect(progressPosts).toHaveLength(1);

      await act(async () => { video.currentTime = 120.4; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
      await act(async () => { vi.advanceTimersByTime(10_000); });
      await flush();
      expect(progressPosts).toHaveLength(1);

      await act(async () => { video.currentTime = 121.4; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
      await act(async () => { vi.advanceTimersByTime(10_000); });
      await flush();
      expect(progressPosts).toHaveLength(2);

      await act(async () => { window.dispatchEvent(new Event("pagehide")); });
      await flush();
      expect(progressPosts).toHaveLength(3);
      expect(progressPosts.at(-1)?.final).toBe(true);

      await rerender({ stream: addonRow(), progressKey: "movie:tt5000", open: false });
      expect(progressPosts).toHaveLength(4);
      expect(progressPosts.at(-1)?.final).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("applies the same unchanged-position rule to remote-state writes", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render({ stream: remoteVersion() });
      const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
      await act(async () => { video.currentTime = 120; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
      await act(async () => { vi.advanceTimersByTime(10_000); });
      await flush();
      expect(remotePosts).toHaveLength(1);

      await act(async () => { vi.advanceTimersByTime(10_000); });
      await flush();
      expect(remotePosts).toHaveLength(1);

      await act(async () => { video.currentTime = 121.2; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
      await act(async () => { vi.advanceTimersByTime(10_000); });
      await flush();
      expect(remotePosts).toHaveLength(2);

      await rerender({ stream: remoteVersion(), open: false });
      expect(remotePosts).toHaveLength(3);
      expect(remotePosts.at(-1)?.final).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a remote original's start, pause and close to the media server", async () => {
    await render({ stream: remoteVersion() });
    expect(playbackReports).toEqual([expect.objectContaining({ mediaSourceId: "ms1", paused: true, event: "start" })]);
    const playId = playbackReports[0]!.playId;
    expect(playId).toMatch(/^[0-9a-f]{32}$/);
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.dispatchEvent(new Event("play", { bubbles: true })); });
    await flush();
    await act(async () => { video.dispatchEvent(new Event("pause", { bubbles: true })); });
    await flush();
    expect(playbackReports.at(-1)).toEqual(expect.objectContaining({ mediaSourceId: "ms1", paused: true, event: "progress", playId }));
    await rerender({ stream: remoteVersion(), open: false });
    expect(playbackReports.at(-1)).toEqual(expect.objectContaining({ mediaSourceId: "ms1", event: "stop", playId }));
  });

  it("reports an unchanged three-minute pause every twenty seconds", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(0);
    try {
      await render({ stream: remoteVersion() });
      const start = playbackReports[0]!;
      const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
      await act(async () => { video.dispatchEvent(new Event("play", { bubbles: true })); });
      await flush();
      await act(async () => { video.dispatchEvent(new Event("pause", { bubbles: true })); });
      await flush();

      await act(async () => { vi.advanceTimersByTime(180_000); });
      await flush();

      const pausedProgress = playbackReports.flatMap((entry, index) =>
        entry.event === "progress" && entry.paused === true ? [{ entry, at: playbackReportTimes[index]! }] : []);
      expect(pausedProgress.length).toBeLessThanOrEqual(10);
      expect(pausedProgress.length).toBeGreaterThan(1);
      expect(new Set(pausedProgress.map(({ entry }) => entry.playId))).toEqual(new Set([start.playId]));
      const gaps = pausedProgress.slice(1).map(({ at }, index) => at - pausedProgress[index]!.at);
      expect(gaps.every((gap) => gap >= 15_000)).toBe(true);
      expect(gaps.every((gap) => gap <= 30_000)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a seek during a pause at once and waits between fifteen and thirty seconds for the next periodic report", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(0);
    try {
      await render({ stream: remoteVersion() });
      const start = playbackReports[0]!;

      const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
      await act(async () => {
        video.currentTime = 321;
        video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
        video.dispatchEvent(new Event("seeked", { bubbles: true }));
      });
      await flush();
      const afterSeek = playbackReports.length;
      const seekAt = playbackReportTimes.at(-1)!;
      expect(playbackReports.at(-1)).toEqual(expect.objectContaining({
        event: "progress", paused: true, position: 321, playId: start.playId,
      }));

      await act(async () => { vi.advanceTimersByTime(11_001); });
      await flush();
      expect(playbackReports).toHaveLength(afterSeek);

      await act(async () => { vi.advanceTimersByTime(19_001); });
      await flush();
      expect(playbackReports).toHaveLength(afterSeek + 1);
      expect(playbackReportTimes.at(-1)! - seekAt).toBeGreaterThanOrEqual(15_000);
      expect(playbackReportTimes.at(-1)! - seekAt).toBeLessThanOrEqual(30_000);
      expect(playbackReports.at(-1)).toEqual(expect.objectContaining({
        event: "progress", paused: true, position: 321, playId: start.playId,
      }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a resume immediately and returns to the ten-second playing cadence", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(0);
    try {
      await render({ stream: remoteVersion() });
      const start = playbackReports[0]!;
      await act(async () => { vi.advanceTimersByTime(10_001); });
      await flush();
      expect(playbackReports).toHaveLength(1);

      const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
      await act(async () => { video.dispatchEvent(new Event("play", { bubbles: true })); });
      await flush();
      expect(playbackReports.at(-1)).toEqual(expect.objectContaining({
        event: "progress", paused: false, playId: start.playId,
      }));
      const afterResume = playbackReports.length;

      await act(async () => { vi.advanceTimersByTime(30_001); });
      await flush();
      const playingProgress = playbackReports.slice(afterResume);
      expect(playingProgress).toHaveLength(3);
      expect(playingProgress.every((entry) => entry.event === "progress" && entry.paused === false)).toBe(true);
      expect(new Set(playingProgress.map((entry) => entry.playId))).toEqual(new Set([start.playId]));
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an unchanged pause quiet until close stops the same play id", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(0);
    try {
      await render({ stream: remoteVersion() });
      const start = playbackReports[0]!;
      const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
      await act(async () => { video.dispatchEvent(new Event("play", { bubbles: true })); });
      await flush();
      await act(async () => { video.dispatchEvent(new Event("pause", { bubbles: true })); });
      await flush();
      const afterPause = playbackReports.length;
      await act(async () => { vi.advanceTimersByTime(10_001); });
      await flush();
      expect(playbackReports).toHaveLength(afterPause);

      await rerender({ stream: remoteVersion(), open: false });
      expect(playbackReports.at(-1)).toEqual(expect.objectContaining({ event: "stop", playId: start.playId }));
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a paused tick immediately after intensive throttling delays the interval", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(0);
    try {
      await render({ stream: remoteVersion() });
      const start = playbackReports[0]!;
      const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
      await act(async () => { video.dispatchEvent(new Event("play", { bubbles: true })); });
      await flush();
      await act(async () => { video.dispatchEvent(new Event("pause", { bubbles: true })); });
      await flush();
      await act(async () => { vi.advanceTimersByTime(10_000); });
      await flush();

      vi.setSystemTime(50_000);
      await act(async () => { vi.advanceTimersToNextTimer(); });
      await flush();

      expect(playbackReports.at(-1)).toEqual(expect.objectContaining({
        event: "progress", paused: true, playId: start.playId,
      }));
      expect(playbackReportTimes.at(-1)).toBe(60_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a reopened remote play a new id and stops the old play with the old id", async () => {
    await render({ stream: remoteVersion() });
    const oldPlayId = playbackReports[0]!.playId;
    await rerender({ stream: remoteVersion(), open: false });
    const oldStop = playbackReports.at(-1)!;
    expect(oldStop).toEqual(expect.objectContaining({ event: "stop", playId: oldPlayId }));

    await rerender({ stream: remoteVersion(), open: true });
    const reopened = [...playbackReports].reverse().find((entry) => entry.event === "start")!;
    expect(reopened.playId).toMatch(/^[0-9a-f]{32}$/);
    expect(reopened.playId).not.toBe(oldPlayId);
  });

  it("sends no media-server playback reports without a remote item", async () => {
    await render({ stream: addonRow(), progressKey: "movie:tt5000" });
    expect(playbackReports).toEqual([]);
    await rerender({ stream: addonRow(), progressKey: "movie:tt5000", open: false });
    expect(playbackReports).toEqual([]);
  });

  it("names the played row only once its final write landed, never while it is still out", async () => {
    let release!: (response: Response) => void;
    heldWrite = new Promise<Response>((resolve) => { release = resolve; });
    const onProgressSaved = vi.fn();
    await render({ stream: addonRow(), progressKey: "movie:tt5000", onProgressSaved });
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.currentTime = 120; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    // The overlay closes while the write is still out; the store is refreshed only after it lands.
    await rerender({ stream: addonRow(), progressKey: "movie:tt5000", onProgressSaved, open: false });
    expect(progressPosts).toEqual([expect.objectContaining({ key: "movie:tt5000", position: 120, duration: 3600 })]);
    expect(onProgressSaved).not.toHaveBeenCalled();
    await act(async () => { release(new Response(null, { status: 204 })); });
    await flush();
    expect(onProgressSaved).toHaveBeenCalledTimes(1);
    expect(onProgressSaved).toHaveBeenCalledWith("movie:tt5000");
  });

  it("owns its final progress save until the closing effect hands that save on", async () => {
    let leaving: Promise<void> | undefined;
    function Closing() {
      const [open, setOpen] = useState(true);
      return <ChildModeProvider child={false} catalogue>
        <Player {...props({
          stream: addonRow(), progressKey: "movie:tt5000", open,
          onClose: () => {
            leaving = waitForProgressSaves();
            window.setTimeout(() => setOpen(false), 20);
          },
        })}/>
      </ChildModeProvider>;
    }
    await act(async () => { root.render(<Closing/>); });
    await flush();
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.currentTime = 120; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    expect(progressPosts).toEqual([]);
    let release!: (response: Response) => void;
    heldWrite = new Promise<Response>((resolve) => { release = resolve; });
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`.player-overlay button[aria-label="${en["player.close"]}"]`)!.click();
    });
    let waited = false;
    void leaving!.then(() => { waited = true; });
    await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
    expect(waited).toBe(false);
    await act(async () => { await new Promise((done) => setTimeout(done, 25)); });
    expect(progressPosts).toHaveLength(1);
    expect(waited).toBe(false);
    await act(async () => {
      release(new Response(null, { status: 204 }));
      await leaving;
    });
    expect(waited).toBe(true);
    expect(progressPosts.filter(({ final }) => final === true)).toHaveLength(1);
  });

  it("names the media source itself for a remote version, so another version's store is never refreshed", async () => {
    const onProgressSaved = vi.fn();
    await render({ stream: remoteVersion(), onProgressSaved });
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.currentTime = 400; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    await rerender({ stream: remoteVersion(), onProgressSaved, open: false });
    expect(remotePosts).toEqual([expect.objectContaining({ position: 400, duration: 3600, mediaSourceId: "ms1" })]);
    expect(onProgressSaved).toHaveBeenCalledWith("remote:rlib_a\u00001\u0000ms1");
  });

  it("plays and reports a remote version under the title's key it was handed", async () => {
    const onProgressSaved = vi.fn();
    progressAnswers["movie:tt5000"] = { key: "movie:tt5000", position: 300, duration: 3600, title: "One", updatedAt: "2026-01-01T00:00:00.000Z" };
    await render({ stream: remoteVersion(), progressKey: "movie:tt5000", onProgressSaved });
    // The title's own row is what the version resumes from; its own store is not consulted.
    expect(progressReads).toEqual(["movie:tt5000"]);
    expect(remoteReads).toEqual([]);
    expect(playbackPosts[0]!.time).toBe(300);

    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.currentTime = 400; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    await rerender({ stream: remoteVersion(), progressKey: "movie:tt5000", onProgressSaved, open: false });
    expect(progressPosts).toEqual([expect.objectContaining({
      key: "movie:tt5000", position: 400, duration: 3600,
      remote: { libraryId: "rlib_a", itemId: "1", mediaSourceId: "ms1" },
    })]);
    // The position is written to the title, not to the version's own store.
    expect(remotePosts).toEqual([]);
    expect(onProgressSaved).toHaveBeenCalledWith("movie:tt5000");
  });

  it("keeps the media-source guard off a title's row and on the version's own", async () => {
    // The title's row names no media source at all: it is the film's position, so it is resumed.
    progressAnswers["movie:tt5000"] = { key: "movie:tt5000", position: 300, duration: 3600, title: "One", updatedAt: "2026-01-01T00:00:00.000Z" };
    await render({ stream: remoteVersion(), progressKey: "movie:tt5000" });
    expect(playbackPosts[0]!.time).toBe(300);

    // Nothing under the title's key yet: the version's own row stands in, as it did before the title
    // held the position, and only while it names the very media source about to play.
    delete progressAnswers["movie:tt5000"];
    const statePath = "/api/remote-libraries/rlib_a/items/1/state";
    remoteAnswers[statePath] = { key: "k", position: 300, duration: 3600, favorite: false, watched: false, mediaSourceId: "ms1" };
    await render({ stream: remoteVersion({ sourceId: "src-ms1b" }), progressKey: "movie:tt5000" });
    expect(remoteReads).toContain(statePath);
    expect(playbackPosts[1]!.time).toBe(300);

    remoteAnswers[statePath] = { key: "k", position: 900, duration: 3600, favorite: false, watched: false, mediaSourceId: "msOther" };
    await render({ stream: remoteVersion({ sourceId: "src-ms1c" }), progressKey: "movie:tt5000" });
    // Another version's own position is not this one's.
    expect(playbackPosts[2]!.time).toBe(0);
  });

  it("stores the position with the source on screen, the one a switch moved to included", async () => {
    const file = ownFile({ stableKey: `f:${"3".repeat(24)}` });
    const other = addonRow({ sourceId: "addon-2", name: "4K", stableKey: `a:${"2".repeat(24)}` });
    await render({ stream: file, progressKey: "movie:tt5000" });
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.currentTime = 120; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    // The source changes while the key does not: the write that lands next names the row that is
    // really playing, and no longer the file it was switched away from.
    await rerender({ stream: other, progressKey: "movie:tt5000" });
    // The switched-to source runs its own session; what is written next is where it got to.
    await act(async () => { video.currentTime = 120; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    await rerender({ stream: other, progressKey: "movie:tt5000", open: false });
    expect(progressPosts).toEqual([
      expect.objectContaining({ key: "movie:tt5000", position: 120, stableKey: file.stableKey, path: file.localPath }),
      expect.objectContaining({ key: "movie:tt5000", position: 120, duration: 3600, stableKey: other.stableKey }),
    ]);
    expect(progressPosts[1]).not.toHaveProperty("path");
  });

  it("names the file a library row plays from, beside the source's own handle", async () => {
    const file = ownFile({ stableKey: `f:${"3".repeat(24)}` });
    await render({ stream: file, progressKey: "movie:tt5000" });
    const video = host.querySelector<HTMLVideoElement>(".player-overlay video")!;
    await act(async () => { video.currentTime = 120; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    await rerender({ stream: file, progressKey: "movie:tt5000", open: false });
    expect(progressPosts).toEqual([expect.objectContaining({ stableKey: file.stableKey, path: "Films/One.mkv" })]);
  });
});

describe("Player stall advice", () => {
  /** Three `waiting` events at one position of the current stream, as Chrome raises them. */
  const stallAt = async (seconds: number) => {
    const video = host.querySelector("video")!;
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => seconds, set: () => undefined });
    for (let i = 0; i < 3; i += 1) await act(async () => { video.dispatchEvent(new Event("waiting")); });
    await flush();
  };
  const hint = () => [...host.querySelectorAll(".player-hint button")].find((node) => node.textContent?.startsWith("Drop to")) ?? null;
  // jsdom plays no HLS; a browser that plays it natively takes the playlist as the video's source.
  beforeEach(() => {
    const native = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = (type: string) => /mpegurl/i.test(type) ? "maybe" : "";
    return () => { HTMLMediaElement.prototype.canPlayType = native; };
  });

  it("does not offer a lower quality for hiccups inside a conversion's first two segments", async () => {
    sessionShape = { mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", acceleration: true };
    await render();
    await stallAt(1.9);
    expect(hint()).toBeNull();
  });

  /** One stall at `seconds` that either resumes before the grace is over or never does. */
  const earlyStall = async (seconds: number, resumes: boolean) => {
    const video = host.querySelector("video")!;
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => seconds, set: () => undefined });
    await act(async () => { video.dispatchEvent(new Event("waiting")); });
    if (resumes) await act(async () => { vi.advanceTimersByTime(800); video.dispatchEvent(new Event("playing")); });
    await act(async () => { vi.advanceTimersByTime(2_500); });
  };

  it("counts an early stall that does not resume, so a link that cannot deliver is still advised", async () => {
    sessionShape = { mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", acceleration: true };
    await render();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      for (let i = 0; i < 3; i += 1) await earlyStall(1.9, false);
      expect(hint()).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  /** The element's own seek, as Safari runs it: `seeked` arrives before the data at the new spot,
   *  so `waiting` follows it, and `playing` once the data is there. */
  const seekThenWait = async (seconds: number, plays: boolean) => {
    const video = host.querySelector("video")!;
    let seeking = true;
    Object.defineProperty(video, "seeking", { configurable: true, get: () => seeking });
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => seconds, set: () => undefined });
    await act(async () => { video.dispatchEvent(new Event("seeking")); });
    seeking = false;
    await act(async () => { video.dispatchEvent(new Event("seeked")); });
    await act(async () => { video.dispatchEvent(new Event("waiting")); });
    if (plays) await act(async () => { video.dispatchEvent(new Event("playing")); });
  };

  it("does not count a direct stream loading where the viewer jumped as stalling", async () => {
    sessionShape = { acceleration: true };
    await render();
    for (const at of [600, 1420, 1500]) await seekThenWait(at, true);
    await flush();
    expect(hint()).toBeNull();
  });

  it("does not count Safari playing one frame where it landed and waiting again", async () => {
    sessionShape = { acceleration: true };
    await render();
    for (const at of [600, 1420, 1500]) {
      await seekThenWait(at, true);
      const video = host.querySelector("video")!;
      for (let i = 0; i < 3; i += 1) await act(async () => { video.dispatchEvent(new Event("waiting")); });
      await act(async () => { video.dispatchEvent(new Event("playing")); });
    }
    await flush();
    expect(hint()).toBeNull();
  });

  it("still counts stalls once playback has resumed after a seek", async () => {
    sessionShape = { acceleration: true };
    await render();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await seekThenWait(600, true);
      await act(async () => { vi.advanceTimersByTime(1_500); });
      const video = host.querySelector("video")!;
      Object.defineProperty(video, "currentTime", { configurable: true, get: () => 640, set: () => undefined });
      for (let i = 0; i < 3; i += 1) await act(async () => { video.dispatchEvent(new Event("waiting")); });
    } finally { vi.useRealTimers(); }
    await flush();
    expect(hint()).not.toBeNull();
  });

  it("counts seeks that never resume, so a link that cannot deliver after a jump is still advised", async () => {
    sessionShape = { acceleration: true };
    await render();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      for (const at of [600, 1420, 1500]) {
        await seekThenWait(at, false);
        await act(async () => { vi.advanceTimersByTime(4_500); });
      }
      expect(hint()).not.toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("does not count early stalls that resume within the grace", async () => {
    sessionShape = { mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", acceleration: true };
    await render();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      for (let i = 0; i < 3; i += 1) await earlyStall(1.9, true);
      expect(hint()).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("drops an early stall still in its grace when the viewer seeks away", async () => {
    sessionShape = { mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", acceleration: true };
    await render();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      for (let i = 0; i < 3; i += 1) {
        const video = host.querySelector("video")!;
        Object.defineProperty(video, "currentTime", { configurable: true, get: () => 1.9, set: () => undefined });
        // Converted well ahead, so the seek lands inside it and needs no restart.
        Object.defineProperty(video, "seekable", { configurable: true, get: () => ({ length: 1, start: () => 0, end: () => 120 }) });
        await act(async () => { video.dispatchEvent(new Event("waiting")); });
        await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
        await act(async () => { vi.advanceTimersByTime(2_500); });
      }
      expect(host.querySelector(".player-error")).toBeNull();
      expect(hint()).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("still offers it when a conversion keeps stalling later on", async () => {
    sessionShape = { mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", acceleration: true };
    await render();
    await stallAt(12);
    expect(hint()).not.toBeNull();
  });

  it("offers 720p to an uncapped viewer watching the Original", async () => {
    sessionShape = { acceleration: true, quality: null };
    await render();
    await stallAt(12);
    expect(hint()?.textContent).toBe(en["player.lowerQualityTo"].replace("{height}", "720"));
  });

  it("offers the step below the limit to capped Automatic", async () => {
    sessionShape = { acceleration: true, quality: null, limit: 720 };
    await render();
    await stallAt(12);
    expect(hint()?.textContent).toBe(en["player.lowerQualityTo"].replace("{height}", "480"));
  });

  it("starts the stall offer from an explicit choice lower than the limit", async () => {
    sessionShape = { acceleration: true, quality: 720, limit: 1080 };
    await render();
    await stallAt(12);
    expect(hint()?.textContent).toBe(en["player.lowerQualityTo"].replace("{height}", "480"));
  });

  it("does not offer a quality below an explicit 480p choice", async () => {
    sessionShape = { acceleration: true, quality: 480, limit: 720 };
    await render();
    await stallAt(12);
    expect(hint()).toBeNull();
  });
  it("asks the server again when the session was described before its FFmpeg probe finished", async () => {
    sessionShape = { mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", acceleration: false };
    playbackStatusAnswer = { generation: 1, conversion: "running", acceleration: true };
    await render();
    await stallAt(12);
    await flush();
    expect(playbackStatusRequests.length).toBeGreaterThan(0);
    expect(hint()).not.toBeNull();
  });

  it("points at another source when the picture itself is too much for the server", async () => {
    sessionShape = { mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", acceleration: true };
    playbackStatusAnswer = { generation: 1, conversion: "running", acceleration: true, tooHeavy: true };
    await render();
    await stallAt(12);
    await flush();
    const shown = host.querySelector(".player-hint")!;
    expect(shown.textContent).toContain(en["player.serverTooSlow"]);
    expect(shown.textContent).not.toContain("720");
  });

  it("drops a pending advice when the viewer picks a quality by hand meanwhile", async () => {
    sessionShape = { mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", acceleration: false };
    playbackStatusAnswer = { generation: 1, conversion: "running", acceleration: true };
    let release!: () => void;
    playbackStatusGate = new Promise<void>((resolve) => { release = resolve; });
    await render();
    await stallAt(12);
    expect(playbackStatusRequests.length).toBeGreaterThan(0);
    await openSettings();
    const quality = host.querySelector<HTMLSelectElement>('select[aria-label="Quality"]')!;
    await act(async () => {
      quality.value = "480";
      quality.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(host.querySelector(".player-error")).toBeNull();
    await act(async () => { release(); });
    await flush();
    expect(hint()).toBeNull();
  });

  it("still holds the advice back when the server has no acceleration", async () => {
    sessionShape = { mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", acceleration: false };
    playbackStatusAnswer = { generation: 1, conversion: "running", acceleration: false };
    await render();
    await stallAt(12);
    await flush();
    expect(hint()).toBeNull();
  });
});

describe("Player controls that hide", () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("hides them after a film that starts late, with no other change", async () => {
    let still = false;
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(() => still);
    await render();
    await flush();
    const overlay = host.querySelector<HTMLElement>(".player-overlay")!;
    const video = overlay.querySelector("video")!;
    const hidden = () => overlay.classList.contains("controls-hidden");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => { video.dispatchEvent(new Event("play")); });
    still = true;
    await act(async () => { overlay.dispatchEvent(new Event("pointermove", { bubbles: true })); });
    await act(async () => { vi.advanceTimersByTime(4_000); });
    expect(hidden()).toBe(false);
    still = false;
    await act(async () => { video.dispatchEvent(new Event("play")); });
    await act(async () => { vi.advanceTimersByTime(4_000); });
    expect(hidden()).toBe(true);
  });

  it("keeps them hidden when hiding takes the focus off the timeline", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    await render();
    await flush();
    const overlay = host.querySelector<HTMLElement>(".player-overlay")!;
    const timeline = overlay.querySelector<HTMLElement>('[role="slider"]')!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => { overlay.querySelector("video")!.dispatchEvent(new Event("play")); });
    await act(async () => { timeline.focus(); });
    await act(async () => { vi.advanceTimersByTime(4_000); });
    await act(async () => { timeline.blur(); });
    expect(overlay.classList.contains("controls-hidden")).toBe(true);
  });

  it("hides them after a key that left the focus on the player itself", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    await render();
    await flush();
    const overlay = host.querySelector<HTMLElement>(".player-overlay")!;
    const matches = HTMLElement.prototype.matches;
    vi.spyOn(HTMLElement.prototype, "matches").mockImplementation(function (this: HTMLElement, selector: string) {
      return selector === ":focus-visible" ? this === document.activeElement : matches.call(this, selector);
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => { overlay.querySelector("video")!.dispatchEvent(new Event("play")); });
    await act(async () => { overlay.focus(); window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
    await act(async () => { vi.advanceTimersByTime(4_000); });
    expect(overlay.classList.contains("controls-hidden")).toBe(true);
  });

  it("shows them on the first tap after the timeline was used", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    await render();
    await flush();
    const overlay = host.querySelector<HTMLElement>(".player-overlay")!;
    const picture = overlay.querySelector<HTMLElement>(".player-host")!;
    const hidden = () => overlay.classList.contains("controls-hidden");
    const tap = async () => {
      await act(async () => { picture.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
      await act(async () => { overlay.focus(); });
      await act(async () => { picture.click(); });
    };
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => { overlay.querySelector("video")!.dispatchEvent(new Event("play")); });
    await act(async () => { overlay.querySelector<HTMLElement>('[role="slider"]')!.focus(); });
    await act(async () => { vi.advanceTimersByTime(4_000); });
    expect(hidden()).toBe(true);
    await tap();
    expect(hidden()).toBe(false);
    await tap();
    expect(hidden()).toBe(true);
    await act(async () => { picture.click(); });
    expect(hidden()).toBe(false);
  });

  it("hides them after settings that closed without a touch", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    await render();
    await flush();
    const overlay = host.querySelector<HTMLElement>(".player-overlay")!;
    const hidden = () => overlay.classList.contains("controls-hidden");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(async () => { overlay.querySelector("video")!.dispatchEvent(new Event("play")); });
    const panel = document.createElement("div");
    panel.className = "player-settings";
    overlay.append(panel);
    await act(async () => { vi.advanceTimersByTime(4_000); });
    expect(hidden()).toBe(false);
    panel.remove();
    await act(async () => { vi.advanceTimersByTime(4_000); });
    expect(hidden()).toBe(true);
  });
});

describe("Player picture zoom", () => {
  const zoomSelect = () => host.querySelector<HTMLSelectElement>('select[aria-label="Zoom"]');
  const overlay = () => host.querySelector<HTMLElement>(".player-overlay")!;
  const chooseZoom = async (value: string) => {
    await openSettings();
    const select = zoomSelect()!;
    await act(async () => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
  };

  it("offers off and 105 to 150 % in the picture group, after quality", async () => {
    await render();
    await openSettings();
    const picture = host.querySelector("#player-settings-picture")!.closest("section")!;
    const selects = [...picture.querySelectorAll("select")].map((select) => select.getAttribute("aria-label"));
    expect(selects).toEqual(["Speed", "Quality", "Zoom", "Sleep timer"]);
    expect(zoomSelect()!.value).toBe("100");
    expect([...zoomSelect()!.options].map((option) => option.textContent))
      .toEqual(["Zoom: Off", ...[105, 110, 115, 120, 125, 130, 135, 140, 145, 150].map((value) => `Zoom: ${value}%`)]);
    expect(overlay().classList.contains("picture-zoomed")).toBe(false);
    expect(overlay().style.getPropertyValue("--picture-zoom")).toBe("");
  });

  it("enlarges the picture, keeps the choice in this browser, and off clears it", async () => {
    await render();
    await chooseZoom("120");

    expect(overlay().classList.contains("picture-zoomed")).toBe(true);
    expect(overlay().style.getPropertyValue("--picture-zoom")).toBe("1.2");
    expect(localStorage.getItem("player-zoom")).toBe("120");

    await chooseZoom("100");

    expect(overlay().classList.contains("picture-zoomed")).toBe(false);
    expect(localStorage.getItem("player-zoom")).toBeNull();
  });

  it("starts with the zoom this browser kept and ignores a value that is no step", async () => {
    localStorage.setItem("player-zoom", "135");
    await render();
    expect(overlay().style.getPropertyValue("--picture-zoom")).toBe("1.35");

    await act(async () => { root.render(<></>); });
    localStorage.setItem("player-zoom", "300");
    await render();
    expect(overlay().classList.contains("picture-zoomed")).toBe(false);
  });
});

describe("Player playback speed", () => {
  const speedSelect = () => host.querySelector<HTMLSelectElement>('select[aria-label="Speed"]');
  const chooseSpeed = async (value: string) => {
    await openSettings();
    const select = speedSelect()!;
    await act(async () => {
      select.value = value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
  };
  const pressKey = async (key: string) => {
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
    await flush();
  };
  const stallAt = async (seconds: number) => {
    const video = host.querySelector("video")!;
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => seconds, set: () => undefined });
    for (let i = 0; i < 3; i += 1) await act(async () => { video.dispatchEvent(new Event("waiting")); });
    await flush();
  };

  it("shows the speed picker before a session exists", async () => {
    await render({ stream: null });
    await openSettings();
    expect(speedSelect()).not.toBeNull();
    expect(host.querySelector('select[aria-label="Quality"]')).toBeNull();
  });

  it("puts the speed picker first, before quality, and applies and stores the choice", async () => {
    await render();
    await openSettings();
    const panel = host.querySelector("#player-settings")!;
    const selects = [...panel.querySelectorAll("select")];
    const qualityIndex = selects.findIndex((select) => select.getAttribute("aria-label") === "Quality");
    expect(qualityIndex).toBeGreaterThanOrEqual(0);
    expect(selects[0]).toBe(speedSelect());
    expect(selects[1]).toBe(selects[qualityIndex]);
    expect([...speedSelect()!.options].map((option) => option.textContent))
      .toEqual(["0.5×", "0.75×", "Normal", "1.25×", "1.5×", "1.75×", "2×"]);

    await chooseSpeed("1.5");
    const video = host.querySelector<HTMLVideoElement>("video")!;
    expect(video.playbackRate).toBe(1.5);
    expect(video.defaultPlaybackRate).toBe(1.5);
    expect(localStorage.getItem("player-speed")).toBe("1.5");
  });

  it("applies the chosen speed again when metadata loads", async () => {
    await render();
    await chooseSpeed("1.5");
    const video = host.querySelector<HTMLVideoElement>("video")!;
    video.playbackRate = 1;
    await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });
    expect(video.playbackRate).toBe(1.5);
    expect(video.defaultPlaybackRate).toBe(1.5);
  });

  it("steps speed with angle brackets and leaves subtitle timing on commas", async () => {
    sessionShape = sidecarSession();
    await render();
    await pressKey(">");
    expect(host.querySelector<HTMLVideoElement>("video")!.playbackRate).toBe(1.25);
    await pressKey("<");
    expect(host.querySelector<HTMLVideoElement>("video")!.playbackRate).toBe(1);
    await pressKey(",");
    await openSettings();
    expect(host.querySelector(".subtitle-delay output")?.textContent).toBe("-0.25 s");
  });

  it("shows the speed badge even without a finish time", async () => {
    sessionShape = { duration: 0 };
    await render();
    expect(host.querySelector(".player-meta")).toBeNull();
    await chooseSpeed("1.5");
    expect(host.querySelector(".player-speed")?.textContent).toBe("1.5×");
    expect(host.querySelector(".player-ends-at")).toBeNull();
    await chooseSpeed("1");
    expect(host.querySelector(".player-speed")).toBeNull();
    expect(host.querySelector(".player-meta")).toBeNull();
  });

  it("offers normal speed instead of lower quality while fast playback stalls", async () => {
    await render();
    await chooseSpeed("1.5");
    await stallAt(12);
    const hint = host.querySelector(".player-hint")!;
    expect(hint.textContent).toContain("Playback keeps stalling at this speed.");
    expect(hint.textContent).toContain("Normal speed");
    expect(hint.textContent).not.toContain("Drop to");

    const normalize = [...hint.querySelectorAll("button")].find((button) => button.textContent === "Normal speed")!;
    await click(normalize);
    expect(host.querySelector(".player-hint")).toBeNull();
    expect(host.querySelector<HTMLVideoElement>("video")!.playbackRate).toBe(1);
    expect(speedSelect()?.value).toBe("1");
  });

  it("drops the speed hint once the viewer slows to normal speed or below", async () => {
    await render();
    await chooseSpeed("2");
    await stallAt(12);
    expect(host.querySelector(".player-hint")?.textContent).toContain("Playback keeps stalling at this speed.");
    await chooseSpeed("0.75");
    expect(host.querySelector(".player-hint")).toBeNull();
  });

  it("keeps the existing quality advice at normal speed", async () => {
    sessionShape = { acceleration: true, quality: 720 };
    await render();
    await stallAt(12);
    const hint = host.querySelector(".player-hint")!;
    expect(hint.textContent).toContain("Playback keeps stalling.");
    expect(hint.textContent).toContain("Drop to 480p");
    expect(hint.textContent).not.toContain("Normal speed");
  });
});

describe("Player away quality limit", () => {
  const qualitySelect = () => host.querySelector<HTMLSelectElement>('select[aria-label="Quality"]');

  it("labels Original as limited and disables options above the limit", async () => {
    sessionShape = { quality: null, limit: 720 };
    await render();
    await openSettings();
    const select = qualitySelect()!;
    const [original, ...tiers] = [...select.options];

    expect(original!.textContent).toBe(en["player.qualityAutoLimited"].replace("{height}", "720"));
    expect(select.value).toBe("original");
    expect(tiers.map((option) => option.value)).toEqual(["1080", "720", "480"]);
    expect(tiers[0]!.disabled).toBe(true);
    expect(tiers[0]!.title).toBe(en["player.qualityAboveLimit"]);
    expect(tiers[1]!.disabled).toBe(false);
    expect(tiers[1]!.title).toBe("");
    expect(tiers[2]!.disabled).toBe(false);
  });

  it("keeps Original and every quality available without a limit", async () => {
    sessionShape = { quality: null };
    await render();
    await openSettings();
    const select = qualitySelect()!;
    expect(select.options[0]!.textContent).toBe(en["player.qualityOriginal"]);
    expect([...select.options].every((option) => !option.disabled)).toBe(true);
    expect([...select.options].every((option) => option.title === "")).toBe(true);
  });
});

describe("Player sound adjustments", () => {
  const soundGroup = () => host.querySelector<HTMLElement>("#player-settings .player-sound");
  const soundSwitch = (label: string) =>
    soundGroup()?.querySelector<HTMLInputElement>(`input[role="switch"][aria-label="${label}"]`) ?? null;

  beforeEach(() => {
    soundMock.supported = true;
    soundMock.eligible = true;
    sessionShape = {
      audioTracks: [{ index: 0, codec: "aac", channels: 2 }],
    };
  });

  it("closes the settings on Escape from a switch that was just turned", async () => {
    await render();
    await openSettings();
    const boost = soundSwitch("Boost dialogue")!;
    await click(boost);
    boost.focus();
    await act(async () => { boost.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(host.querySelector("#player-settings")).toBeNull();
  });

  it("shows its own group with notes even for one audio track", async () => {
    await render();
    await openSettings();

    const group = soundGroup();
    expect(group?.querySelector("strong")?.textContent).toBe("Sound");
    expect(group?.textContent).toContain("Boost dialogue");
    expect(group?.textContent).toContain("Quiets the sides so speech stands out. Plays in stereo.");
    expect(group?.textContent).toContain("Even out loudness");
    expect(group?.textContent).toContain("Quiets loud scenes and lifts quiet ones. Works less at a low volume.");
    expect([...soundGroup()!.querySelectorAll('input[role="switch"]')].map((one) => one.getAttribute("aria-label")))
      .toEqual(["I understand this sound", "Boost dialogue", "Even out loudness"]);
    expect(host.querySelector('select[aria-label="Audio track"]')).toBeNull();
  });

  it("disables both switches when this browser cannot adjust the player sound", async () => {
    soundMock.supported = false;
    soundMock.eligible = true;
    await render();
    await openSettings();

    for (const name of ["Boost dialogue", "Even out loudness"]) {
      const input = soundSwitch(name)!;
      expect(input.disabled).toBe(true);
      expect(input.closest("label")?.title).toBe("This browser cannot adjust the sound of this player.");
      expect(input.closest("label")?.querySelector("small")?.textContent).toBe("This browser cannot adjust the sound of this player.");
    }
  });

  it("disables both switches for a stream whose channels cannot be mixed", async () => {
    soundMock.eligible = false;
    await render();
    await openSettings();

    for (const name of ["Boost dialogue", "Even out loudness"]) {
      const input = soundSwitch(name)!;
      expect(input.disabled).toBe(true);
      expect(input.closest("label")?.title).toBe("This sound has more channels than the adjustment can mix.");
      expect(input.closest("label")?.querySelector("small")?.textContent).toBe("This sound has more channels than the adjustment can mix.");
    }
  });

  it("writes a switch immediately and activates audio in the same click", async () => {
    await render();
    await openSettings();

    await click(soundSwitch("Boost dialogue")!);

    expect(JSON.parse(localStorage.getItem("player-sound")!)).toEqual({ dialogue: true, level: false });
    expect(soundSwitch("Boost dialogue")?.getAttribute("aria-checked")).toBe("true");
    expect(soundMock.activate).toHaveBeenCalledTimes(1);
  });

  it("activates from the waiting notice button", async () => {
    soundMock.waiting = true;
    await render();

    const notice = host.querySelector(".player-sound-notice")!;
    expect(notice.textContent).toContain("Sound adjustments are waiting for a tap.");
    await click([...notice.querySelectorAll("button")].find((button) => button.textContent === "Turn on")!);

    expect(soundMock.activate).toHaveBeenCalledOnce();
  });

  it("activates stored sound when the player opens and when playback is pressed", async () => {
    localStorage.setItem("player-sound", JSON.stringify({ dialogue: true, level: false }));
    await render();
    expect(soundMock.activate).toHaveBeenCalledTimes(1);

    soundMock.activate.mockClear();
    await click(host.querySelector(".play-toggle")!);
    expect(soundMock.activate).toHaveBeenCalledOnce();
  });

  it("keeps the channel cap for an element Web Audio has captured, with both switches off", async () => {
    // The next episode starts on the same element after the graph was disposed: it is still
    // heard only through Web Audio, so a 7.1 copy would be silent without the cap.
    soundMock.captured = true;
    await render();
    expect(playbackPosts[0]!.capabilities).toMatchObject({ maxAudioChannels: 6 });
  });

  it("sends the audio channel cap on every start while connected", async () => {
    await render();
    expect(playbackPosts[0]!.capabilities).not.toHaveProperty("maxAudioChannels");

    await rerender({ open: false });
    playbackPosts = [];
    soundMock.connected = true;
    await rerender({ open: true });
    await waitUntil(() => playbackPosts.length === 1);

    expect(playbackPosts[0]!.capabilities).toMatchObject({ maxAudioChannels: 6 });
  });

  it("keeps the channel cap on the recovery start when a switch is stored on", async () => {
    localStorage.setItem("player-sound", JSON.stringify({ dialogue: true, level: false }));
    hlsMock.enabled = true;
    sessionShape = { mode: "remux", url: "/api/playback/sess1/master.m3u8", playlist: true, audioTracks: [{ index: 0, codec: "aac", channels: 2 }] };
    pingStatus = 404;
    seekGone = true;
    pingBody = { error: "gone", code: "RESOURCE_NOT_FOUND", messageKey: "err.playbackSessionGone" };
    await render();
    expect(playbackPosts[0]!.capabilities).toMatchObject({ maxAudioChannels: 6 });

    const video = host.querySelector<HTMLVideoElement>("video")!;
    await act(async () => {
      video.currentTime = 42;
      video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
    });
    await act(async () => {
      hlsMock.instances.at(-1)!.emit("error", {
        fatal: true, type: "networkError", details: "manifestLoadError", response: { code: 404 },
      });
    });
    await settle();
    await waitUntil(() => playbackPosts.length === 2);

    expect(playbackPosts[1]!.capabilities).toMatchObject({ maxAudioChannels: 6 });
  });

  it.each(["pocket-one", "--this-device--pocket-one"])("switches the sound inside a copy kept in the phone without asking for a conversion (%s)", async (id) => {
    sessionShape = {
      id, mode: "direct",
      audioTracks: [{ index: 0, codec: "aac", language: "cs" }, { index: 1, codec: "aac", language: "en" }],
    };
    const sounds = [{ enabled: true }, { enabled: false }];
    Object.defineProperty(HTMLMediaElement.prototype, "audioTracks", { configurable: true, get: () => sounds });
    try {
      await render();
      await openSettings();
      const audio = host.querySelector<HTMLSelectElement>('select[aria-label="Audio track"]')!;
      await act(async () => { audio.value = "1"; audio.dispatchEvent(new Event("change", { bubbles: true })); });
      await settle();
      expect(sounds.map((sound) => sound.enabled)).toEqual([false, true]);
      expect(audio.value).toBe("1");
      expect(trackRequests).toHaveLength(0);

      sounds.forEach((sound, index) => { sound.enabled = index === 0; });
      await act(async () => { host.querySelector("video")!.dispatchEvent(new Event("loadedmetadata")); });
      expect(sounds.map((sound) => sound.enabled)).toEqual([false, true]);
    } finally {
      delete (HTMLMediaElement.prototype as { audioTracks?: unknown }).audioTracks;
    }
  });

  it("sends the channel cap on track changes only while switched on or connected, then clears it once", async () => {
    sessionShape = {
      audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "aac", channels: 2 }],
    };
    await render();
    expect(playbackPosts[0]!.capabilities).not.toHaveProperty("maxAudioChannels");

    soundMock.connected = true;
    await openSettings();
    // Connecting is enough to tell the server, before any track change.
    await waitUntil(() => trackRequests.length === 1);
    expect(trackRequests[0]).toEqual({ maxAudioChannels: 6, note: true, time: expect.any(Number) });
    const audio = () => host.querySelector<HTMLSelectElement>('select[aria-label="Audio track"]')!;
    const changeAudio = async () => {
      const before = trackRequests.length;
      await act(async () => {
        audio().value = "1";
        audio().dispatchEvent(new Event("change", { bubbles: true }));
      });
      await waitUntil(() => trackRequests.length === before + 1);
      await settle();
    };

    await changeAudio();
    expect(trackRequests[1]).toMatchObject({ maxAudioChannels: 6 });

    await click(soundSwitch("Boost dialogue")!);
    soundMock.connected = false;
    await changeAudio();
    expect(trackRequests[2]).toMatchObject({ maxAudioChannels: 6 });

    await click(soundSwitch("Boost dialogue")!);
    await changeAudio();
    expect(trackRequests[3]!.maxAudioChannels).toBeNull();

    await changeAudio();
    expect(trackRequests[4]).not.toHaveProperty("maxAudioChannels");
    expect(trackRequests).toHaveLength(5);
  });

  it("tells the server of the cap when a switch is turned on mid-title, without restarting the stream", async () => {
    // A later seek re-plans from the session's own capabilities: without the cap a 7.1 source
    // resumed as stereo could be copied again into the connected element.
    sessionShape = { audioTracks: [{ index: 0, codec: "aac", channels: 2 }] };
    await render();
    expect(playbackPosts[0]!.capabilities).not.toHaveProperty("maxAudioChannels");
    const src = host.querySelector("video")!.getAttribute("src");

    await openSettings();
    await click(soundSwitch("Boost dialogue")!);
    await waitUntil(() => trackRequests.length === 1);
    await settle();

    expect(trackRequests[0]).toEqual({ maxAudioChannels: 6, note: true, time: expect.any(Number) });
    expect(host.querySelector("video")!.getAttribute("src")).toBe(src);

    await click(soundSwitch("Even out loudness")!);
    await settle();
    expect(trackRequests).toHaveLength(1);
  });

  it("never sends the channel cap with a subtitle change, so the server never restarts for one", async () => {
    sessionShape = {
      audioTracks: [{ index: 0, codec: "aac", channels: 2 }],
      subtitleTrack: null,
      subtitleTracks: [{ index: 0, language: "en", codec: "subrip" }],
    };
    await render();
    await openSettings();
    await click(soundSwitch("Boost dialogue")!);
    await waitUntil(() => trackRequests.length === 1);
    const select = [...host.querySelectorAll<HTMLSelectElement>("select")]
      .find((node) => [...node.options].some((option) => option.value === "embedded:0"))!;
    await act(async () => {
      select.value = "embedded:0";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === 2);

    expect(trackRequests[1]).toEqual({ subtitle: 0, time: expect.any(Number) });
  });

  it("carries the channel cap on a seek, whatever became of the request that noted it", async () => {
    // The note may fail or arrive after the seek: the seek itself says what the element takes.
    const media = installMediaSession();
    sessionShape = { mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", acceleration: true };
    await render();
    await openSettings();
    trackStatus = 500;
    await click(soundSwitch("Boost dialogue")!);
    await waitUntil(() => trackRequests.length === 1);
    await settle();
    const video = host.querySelector<HTMLVideoElement>("video")!;
    let position = 42;
    Object.defineProperty(video, "currentTime", {
      configurable: true, get: () => position, set: (value: number) => { position = value; },
    });
    await act(async () => { video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    seekRequests = [];

    await act(async () => { media.handlers.get("seekforward")!({ action: "seekforward" }); });
    await settle();

    expect(seekRequests).toHaveLength(1);
    expect(seekRequests[0]!.body).toMatchObject({ maxAudioChannels: 6 });
  });

  it("still clears the channel cap after a seek that kept the generation planned under it", async () => {
    localStorage.setItem("player-sound", JSON.stringify({ dialogue: true, level: false }));
    const media = installMediaSession();
    sessionShape = {
      mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", acceleration: true,
      audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "aac", channels: 2 }],
    };
    await render();
    expect(playbackPosts[0]!.capabilities).toMatchObject({ maxAudioChannels: 6 });
    await openSettings();
    await click(soundSwitch("Boost dialogue")!);
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/playback/sess1/seek" && init?.method === "POST") {
        seekRequests.push({ path, time: 0, body: JSON.parse(String(init.body)) as Record<string, unknown> });
        return Promise.resolve(json({ ...session(), seekRestored: true }));
      }
      return base(input, init);
    }));
    const video = host.querySelector<HTMLVideoElement>("video")!;
    let position = 42;
    Object.defineProperty(video, "currentTime", {
      configurable: true, get: () => position, set: (value: number) => { position = value; },
    });
    await act(async () => { video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    seekRequests = [];

    await act(async () => { media.handlers.get("seekforward")!({ action: "seekforward" }); });
    await settle();
    expect(seekRequests).toHaveLength(1);
    expect(seekRequests[0]!.body!.maxAudioChannels).toBeNull();

    const audio = host.querySelector<HTMLSelectElement>('select[aria-label="Audio track"]')!;
    const before = trackRequests.length;
    await act(async () => {
      audio.value = "1";
      audio.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === before + 1);

    // The kept generation still runs under the cap, so the change asks again to clear it.
    expect(trackRequests.at(-1)!.maxAudioChannels).toBeNull();
  });

  it("drops a subtitle answer that a seek overtook, keeping the seek's stream", async () => {
    const media = installMediaSession();
    const native = vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation((type: string) => /mpegurl/i.test(type) ? "maybe" : "");
    sessionShape = {
      mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", acceleration: true,
      subtitleTrack: null, subtitleTracks: [{ index: 0, language: "en", codec: "subrip" }],
    };
    await render();
    await openSettings();
    const video = host.querySelector<HTMLVideoElement>("video")!;
    let position = 42;
    Object.defineProperty(video, "currentTime", {
      configurable: true, get: () => position, set: (value: number) => { position = value; },
    });
    await act(async () => { video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });

    let release!: () => void;
    heldTrack = new Promise<void>((resolve) => { release = resolve; });
    const select = [...host.querySelectorAll<HTMLSelectElement>("select")]
      .find((node) => [...node.options].some((option) => option.value === "embedded:0"))!;
    await act(async () => {
      select.value = "embedded:0";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === 1);

    sessionShape = { ...sessionShape, url: "/api/playback/sess1/3/master.m3u8" };
    await act(async () => { media.handlers.get("seekforward")!({ action: "seekforward" }); });
    await settle();
    expect(video.getAttribute("src")).toBe("/api/playback/sess1/3/master.m3u8");

    sessionShape = { ...sessionShape, url: "/api/playback/sess1/2/master.m3u8" };
    heldTrack = null;
    await act(async () => { release(); });
    await settle();

    expect(video.getAttribute("src")).toBe("/api/playback/sess1/3/master.m3u8");
    native.mockRestore();
  });

  it("offers to convert a track change answered after a switch went on, and converts it only when asked", async () => {
    sessionShape = {
      audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "aac", channels: 8 }],
    };
    await render();
    await openSettings();
    let release!: () => void;
    heldTrack = new Promise<void>((resolve) => { release = resolve; });
    const audio = host.querySelector<HTMLSelectElement>('select[aria-label="Audio track"]')!;
    await act(async () => {
      audio.value = "1";
      audio.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === 1);
    expect(trackRequests[0]).not.toHaveProperty("maxAudioChannels");

    await click(soundSwitch("Boost dialogue")!);
    sessionShape = { ...sessionShape, audioTrack: 1, url: "/api/stream/sess1-eight" };
    heldTrack = null;
    await act(async () => { release(); });
    await settle();

    // Attached as on main, and nothing more is asked of the server on the player's own account:
    // a note for a stream that breaks the cap would not be taken.
    expect(host.querySelector("video")!.getAttribute("src")).toBe("/api/stream/sess1-eight");
    expect(trackRequests).toHaveLength(1);
    const convert = [...host.querySelectorAll("button")].find((node) => node.textContent === "Convert the sound to adjust it")!;
    expect(convert).toBeTruthy();

    sessionShape = { ...sessionShape, mode: "transcode", url: "/api/playback/sess1/2/master.m3u8", copy: { video: true, audio: false }, audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "aac", channels: 2 }] };
    await click(convert);
    await waitUntil(() => trackRequests.length === 2);
    await settle();

    expect(trackRequests[1]).toEqual({ maxAudioChannels: 6, time: expect.any(Number) });
    expect([...host.querySelectorAll("button")].some((node) => node.textContent === "Convert the sound to adjust it")).toBe(false);
  });

  it("holds the first capture while a track change is on its way", async () => {
    sessionShape = { audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "aac", channels: 8 }] };
    await render();
    await openSettings();
    let release!: () => void;
    heldTrack = new Promise<void>((resolve) => { release = resolve; });
    const audio = host.querySelector<HTMLSelectElement>('select[aria-label="Audio track"]')!;
    await act(async () => {
      audio.value = "1";
      audio.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === 1);
    await click(soundSwitch("Boost dialogue")!);
    expect(soundMock.holds.at(-1)).toBe(true);

    heldTrack = null;
    await act(async () => { release(); });
    await settle();
    expect(soundMock.holds.at(-1)).toBe(false);
  });

  // A move stands the element still by itself, so its own state says nothing about the viewer.
  for (const [name, wasPlaying] of [["a pause pressed while a seek is on its way holds", true], ["play pressed while a paused film is being moved plays it", false]] as const) {
    for (const by of ["seek", "audio"] as const) {
      if (by === "audio" && !wasPlaying) continue;
      it(`${name} (${by})`, async () => {
        sessionShape = { mode: "transcode", audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "aac", channels: 2 }] };
        let still = true;
        const tell = (type: string) => host.querySelector("video")?.dispatchEvent(new Event(type, { bubbles: true }));
        vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => { if (still) { still = false; tell("play"); } });
        vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => { if (!still) { still = true; tell("pause"); } });
        vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(() => still);
        vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation((type: string) => /mpegurl/i.test(type) ? "maybe" : "");
        const press = async (key: string) => { await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); }); };
        const button = () => host.querySelector(".play-toggle")!.getAttribute("aria-label");
        await render();
        await act(async () => { await host.querySelector("video")!.play(); });
        if (!wasPlaying) await press("k");
        expect(still).toBe(!wasPlaying);

        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        if (by === "seek") { heldSeek = held; await pressArrow(989); await waitUntil(() => seekRequests.length === 1); }
        else {
          await openSettings();
          heldTrack = held;
          const audio = host.querySelector<HTMLSelectElement>('select[aria-label="Audio track"]')!;
          await act(async () => { audio.value = "1"; audio.dispatchEvent(new Event("change", { bubbles: true })); });
          await waitUntil(() => trackRequests.length === 1);
        }
        expect(button()).toBe(wasPlaying ? "Pause" : "Play");
        await press("k");
        expect(button()).toBe(wasPlaying ? "Play" : "Pause");
        expect(still, "the frame of the old place stays").toBe(true);
        heldSeek = null; heldTrack = null;
        await act(async () => { release(); });
        await settle();
        await waitUntil(() => still === wasPlaying);
        expect(button()).toBe(wasPlaying ? "Play" : "Pause");
      });
    }
  }

  for (const mode of ["direct", "transcode"] as const) {
    it(`goes where the viewer moved while the audio was being switched (${mode})`, async () => {
      sessionShape = { mode, audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "aac", channels: 2 }] };
      await render();
      const video = host.querySelector<HTMLVideoElement>("video")!;
      Object.defineProperty(video, "readyState", { configurable: true, get: () => 4 });
      await act(async () => {
        video.currentTime = 100;
        video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
      });
      await openSettings();
      let release!: () => void;
      heldTrack = new Promise<void>((resolve) => { release = resolve; });
      const audio = host.querySelector<HTMLSelectElement>('select[aria-label="Audio track"]')!;
      await act(async () => {
        audio.value = "1";
        audio.dispatchEvent(new Event("change", { bubbles: true }));
      });
      await waitUntil(() => trackRequests.length === 1);
      await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
      await settle();
      expect(seekRequests).toEqual([]);

      heldTrack = null;
      await act(async () => { release(); });
      await settle();
      if (mode === "direct") expect(video.currentTime).toBe(110);
      else expect(seekRequests.map((request) => request.time)).toEqual([110]);
    });
  }

  it("never attaches what answers the channel note", async () => {
    trackShape = (body) => body.note ? { url: "/api/playback/sess1/9/master.m3u8", mode: "transcode" } : undefined;
    await render();
    await openSettings();
    await click(soundSwitch("Boost dialogue")!);
    await waitUntil(() => trackRequests.length === 1);
    await settle();

    expect(trackRequests[0]).toMatchObject({ maxAudioChannels: 6, note: true });
    expect(host.querySelector("video")!.getAttribute("src")).toBe("/api/stream/sess1");
  });

  it("keeps the descriptor of a stream attached while a subtitle answer was on its way", async () => {
    sessionShape = {
      audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "aac", channels: 8 }],
      subtitleTrack: null,
      subtitleTracks: [{ index: 0, language: "en", codec: "subrip" }],
    };
    trackShape = (body) => body.subtitle === 0 ? { url: "/api/stream/sess1", audioTrack: 0, subtitleTrack: 0 }
      : body.audio === 1 ? { url: "/api/stream/sess1-eight", audioTrack: 1 } : undefined;
    await render();
    await openSettings();
    let release!: () => void;
    heldTrack = new Promise<void>((resolve) => { release = resolve; });
    const subtitles = [...host.querySelectorAll<HTMLSelectElement>("select")]
      .find((node) => [...node.options].some((option) => option.value === "embedded:0"))!;
    await act(async () => {
      subtitles.value = "embedded:0";
      subtitles.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === 1);
    heldTrack = null;
    const audio = host.querySelector<HTMLSelectElement>('select[aria-label="Audio track"]')!;
    await act(async () => {
      audio.value = "1";
      audio.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === 2);
    await settle();
    expect(host.querySelector("video")!.getAttribute("src")).toBe("/api/stream/sess1-eight");

    await act(async () => { release(); });
    await settle();
    expect(audio.value).toBe("1");
  });

  it("adopts a subtitle answer about the stream a track change attached just before it", async () => {
    sessionShape = {
      audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "aac", channels: 2 }],
      subtitleTrack: null,
      subtitleTracks: [{ index: 0, language: "en", codec: "subrip" }],
    };
    trackShape = (body) => body.audio === 1 ? { url: "/api/stream/sess1-second", audioTrack: 1, subtitleTrack: null }
      : body.subtitle === 0 ? { url: "/api/stream/sess1-second", audioTrack: 1, subtitleTrack: 0 } : undefined;
    await render();
    await openSettings();
    let releaseAudio!: () => void;
    heldTrack = new Promise<void>((resolve) => { releaseAudio = resolve; });
    const audio = host.querySelector<HTMLSelectElement>('select[aria-label="Audio track"]')!;
    await act(async () => {
      audio.value = "1";
      audio.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === 1);
    let releaseSubtitle!: () => void;
    heldTrack = new Promise<void>((resolve) => { releaseSubtitle = resolve; });
    const subtitles = [...host.querySelectorAll<HTMLSelectElement>("select")]
      .find((node) => [...node.options].some((option) => option.value === "embedded:0"))!;
    await act(async () => {
      subtitles.value = "embedded:0";
      subtitles.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === 2);
    heldTrack = null;

    await act(async () => { releaseAudio(); });
    await settle();
    await act(async () => { releaseSubtitle(); });
    await settle();

    expect(host.querySelector("video")!.getAttribute("src")).toBe("/api/stream/sess1-second");
    expect(subtitles.value).toBe("embedded:0");
  });

  it("adopts it too when both answers arrive before the audio one is rendered", async () => {
    sessionShape = {
      audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "aac", channels: 2 }],
      subtitleTrack: null,
      subtitleTracks: [{ index: 0, language: "en", codec: "subrip" }],
    };
    trackShape = (body) => body.audio === 1 ? { url: "/api/stream/sess1-second", audioTrack: 1, subtitleTrack: null }
      : body.subtitle === 0 ? { url: "/api/stream/sess1-second", audioTrack: 1, subtitleTrack: 0 } : undefined;
    await render();
    await openSettings();
    let releaseAudio!: () => void;
    heldTrack = new Promise<void>((resolve) => { releaseAudio = resolve; });
    const audio = host.querySelector<HTMLSelectElement>('select[aria-label="Audio track"]')!;
    await act(async () => {
      audio.value = "1";
      audio.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === 1);
    let releaseSubtitle!: () => void;
    heldTrack = new Promise<void>((resolve) => { releaseSubtitle = resolve; });
    const subtitles = [...host.querySelectorAll<HTMLSelectElement>("select")]
      .find((node) => [...node.options].some((option) => option.value === "embedded:0"))!;
    await act(async () => {
      subtitles.value = "embedded:0";
      subtitles.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === 2);
    heldTrack = null;

    // The audio answer is handled first, the subtitle one right after it, and React commits
    // neither until both are in.
    const seen: string[] = [];
    await act(async () => {
      releaseAudio();
      for (let pass = 0; pass < 20 && host.querySelector("video")!.getAttribute("src") !== "/api/stream/sess1-second"; pass += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      seen.push(host.querySelector("video")!.getAttribute("src") ?? "");
      releaseSubtitle();
      for (let pass = 0; pass < 20; pass += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
    expect(seen).toEqual(["/api/stream/sess1-second"]);

    expect(host.querySelector("video")!.getAttribute("src")).toBe("/api/stream/sess1-second");
    expect(subtitles.value).toBe("embedded:0");
  });

  it("lets a seek that ends during a track change release the lock, so the next seek is sent", async () => {
    const media = installMediaSession();
    const native = vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation((type: string) => /mpegurl/i.test(type) ? "maybe" : "");
    sessionShape = {
      mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", acceleration: true, quality: null,
      audioTracks: [{ index: 0, codec: "aac", channels: 2 }],
      copy: { video: true, audio: false },
    };
    trackShape = (body) => body.quality === 720 ? { url: "/api/playback/sess1/3/master.m3u8", quality: 720, copy: { video: false, audio: false } } : undefined;
    await render();
    await openSettings();
    let releaseSeek!: () => void;
    heldSeek = new Promise<void>((resolve) => { releaseSeek = resolve; });
    seekRequests = [];
    await act(async () => { media.handlers.get("seekto")!({ action: "seekto", seekTime: 3000 }); });
    await waitUntil(() => seekRequests.length === 1);
    let releaseQuality!: () => void;
    heldTrack = new Promise<void>((resolve) => { releaseQuality = resolve; });
    const quality = host.querySelector<HTMLSelectElement>('select[aria-label="Quality"]')!;
    await act(async () => {
      quality.value = "720";
      quality.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await waitUntil(() => trackRequests.length === 1);
    heldTrack = null;
    heldSeek = null;
    await act(async () => { releaseSeek(); });
    await settle();

    await act(async () => { media.handlers.get("seekto")!({ action: "seekto", seekTime: 2000 }); });
    await waitUntil(() => seekRequests.length === 2);
    expect(seekRequests[1]!.time).toBeCloseTo(2000, 0);
    await act(async () => { releaseQuality(); });
    await settle();
    native.mockRestore();
  });

  it("uses hls.js, not the native HLS branch, whenever Hls.isSupported is true", async () => {
    hlsMock.enabled = true;
    sessionShape = { mode: "remux", url: "/api/playback/sess1/master.m3u8", playlist: true };
    const native = vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("maybe");

    await render();

    expect(hlsMock.instances).toHaveLength(1);
    expect(native.mock.calls.some(([type]) => type === "application/vnd.apple.mpegurl")).toBe(false);
    expect(host.querySelector("video")!.getAttribute("src")).toBeNull();
  });

  it("uses native HLS only after Hls.isSupported answers false", async () => {
    hlsMock.enabled = true;
    hlsMock.supported = false;
    sessionShape = { mode: "remux", url: "/api/playback/sess1/master.m3u8", playlist: true };
    const native = vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("maybe");

    await render();

    expect(hlsMock.instances).toHaveLength(0);
    expect(native).toHaveBeenCalledWith("application/vnd.apple.mpegurl");
    expect(host.querySelector("video")!.getAttribute("src")).toBe("/api/playback/sess1/master.m3u8");
  });

  it("falls back to native HLS only when the hls.js module cannot load at all", async () => {
    hlsMock.enabled = true;
    hlsMock.loaded = false;
    hlsMock.rejected = true;
    sessionShape = { mode: "remux", url: "/api/playback/sess1/master.m3u8", playlist: true };
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("maybe");

    await render();

    expect(hlsMock.instances).toHaveLength(0);
    expect(host.querySelector("video")!.getAttribute("src")).toBe("/api/playback/sess1/master.m3u8");
  });
});

describe("Player copied picture that starts on an earlier keyframe", () => {
  const copied = (over: Record<string, unknown> = {}) => ({
    mode: "remux", url: "/api/playback/sess1/1/master.m3u8", playlist: true, offset: 607, streamStart: 600, ...over,
  });
  const clock = () => Number(host.querySelector('[role="slider"][aria-label="Position"]')!.getAttribute("aria-valuenow"));
  const element = (end = 60) => {
    const video = host.querySelector<HTMLVideoElement>("video")!;
    let position = 0;
    Object.defineProperty(video, "currentTime", { configurable: true, get: () => position, set: (value: number) => { position = value; } });
    Object.defineProperty(video, "seekable", { configurable: true, get: () => ({ length: 1, start: () => 0, end: () => end }) });
    return video;
  };
  const at = async (video: HTMLVideoElement, seconds: number) => {
    video.currentTime = seconds;
    await act(async () => { video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    await flush();
  };
  const press = async (key: string) => {
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
    await flush();
  };

  it("starts at the wanted place inside the stream and keeps the clock with the picture", async () => {
    hlsMock.enabled = true;
    sessionShape = copied();
    await render();
    expect(playbackPosts[0]!.capabilities).toMatchObject({ startsInside: true });
    expect(hlsMock.instances[0]!.config).toMatchObject({ startPosition: 7, startOnSegmentBoundary: false });

    expect(host.querySelector("video")!.currentTime, "the place is named before the element holds anything").toBe(7);
    const video = element();
    await at(video, 0);
    expect(clock(), "the element is still on its way").toBe(607);
    await at(video, 7);
    expect(clock()).toBe(607);
    await at(video, 9);
    expect(clock()).toBe(609);
  });

  it("goes back before the wanted place without a new conversion", async () => {
    hlsMock.enabled = true;
    sessionShape = copied();
    await render();
    const video = element();
    await at(video, 14);
    await press("ArrowLeft");
    expect(video.currentTime).toBe(4);
    await at(video, 4);
    expect(clock()).toBe(604);
    expect(seekRequests).toHaveLength(0);
  });

  it("keeps the wanted place when hls.js has to load again before it got there", async () => {
    hlsMock.enabled = true;
    sessionShape = copied();
    await render();
    const hls = hlsMock.instances[0]!;
    const video = element();
    const broken = () => act(async () => { hls.emit("error", { fatal: true, type: "networkError", details: "fragLoadError" }); });
    await broken();
    await at(video, 9);
    await broken();
    expect(hls.startLoadPositions).toEqual([7, -1]);
  });

  it("moves a native HLS element to the wanted place once it can take it", async () => {
    hlsMock.enabled = true;
    hlsMock.supported = false;
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("maybe");
    sessionShape = copied();
    await render();
    const video = element();
    await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });
    expect(video.currentTime).toBe(7);
  });

  it("times addon subtitles against the first frame", async () => {
    sessionShape = copied();
    await render({ subtitles: [{ subtitleId: "sub-en", lang: "en" }], subtitleLanguage: "en" });
    await settle();
    expect(host.querySelector("track")?.getAttribute("src")).toContain("offset=600.000");
  });

  it("times embedded subtitles against the first frame", async () => {
    sessionShape = copied(sidecarSession({ sidecarUrl: "/api/playback/sess1/sidecar.vtt?revision=old&offset=607.000" }));
    await render();
    await waitUntil(() => host.querySelector("track") !== null);
    expect(host.querySelector("track")!.getAttribute("src")).toContain("revision=old&offset=600.000&pass=0");
  });

  it("starts where the server says when it names no earlier frame", async () => {
    hlsMock.enabled = true;
    sessionShape = copied({ streamStart: undefined });
    await render();
    expect(hlsMock.instances[0]!.config).toMatchObject({ startPosition: 0, startOnSegmentBoundary: true });
    await at(element(), 2);
    expect(clock()).toBe(609);
  });
});

describe("Player keyboard focus", () => {
  it("takes the focus from the page behind it, keeps Tab inside and gives it back", async () => {
    const tile = document.createElement("button");
    document.body.appendChild(tile);
    tile.focus();
    const boxes = vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([new DOMRect(0, 0, 10, 10)] as unknown as DOMRectList);
    try {
      await render();
      const player = host.querySelector<HTMLElement>(".player-overlay")!;
      expect(document.activeElement).toBe(player);
      expect(player.getAttribute("aria-label")).toBeTruthy();
      await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); });
      expect(player.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).not.toBe(player);
      await rerender({ open: false });
      expect(document.activeElement).toBe(tile);
    } finally { boxes.mockRestore(); tile.remove(); }
  });
});

describe("Player start of a growing playlist", () => {
  const converted = { mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", playlist: true, offset: 607 };
  const retry = (hls: (typeof hlsMock.instances)[number]) =>
    act(async () => { hls.emit("error", { fatal: true, type: "networkError", details: "fragLoadError" }); });

  it("starts a conversion at its beginning, not near the end of what is converted", async () => {
    hlsMock.enabled = true;
    sessionShape = converted;
    await render();
    const hls = hlsMock.instances[0]!;
    expect(hls.config).toMatchObject({ startPosition: 0, startOnSegmentBoundary: true });
    await retry(hls);
    host.querySelector("video")!.currentTime = 5;
    await retry(hls);
    expect(hls.startLoadPositions, "a retry before the start keeps it, a later one goes on").toEqual([0, -1]);
  });

  it("moves a native HLS element to the beginning too", async () => {
    hlsMock.enabled = true;
    hlsMock.supported = false;
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("maybe");
    sessionShape = converted;
    await render();
    const video = host.querySelector("video")!;
    await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });
    expect(video.currentTime, "Safari ignores a move to exactly 0").toBe(0.01);
  });

  it("leaves the start of the source's own playlist to hls.js", async () => {
    hlsMock.enabled = true;
    sessionShape = { mode: "direct", url: "/api/media/live.m3u8", playlist: true };
    await render();
    const hls = hlsMock.instances[0]!;
    expect(hls.config).not.toHaveProperty("startPosition");
    await retry(hls);
    expect(hls.startLoadPositions).toEqual([-1]);
  });
});

describe("Player refused direct stream", () => {
  let escalations: string[];
  let escalationBodies: Record<string, unknown>[];
  let escalatedModes: string[];
  /** The server forgot the session, as after a restart. */
  let escalateGone: boolean;
  beforeEach(() => {
    escalations = [];
    escalationBodies = [];
    escalatedModes = [];
    escalateGone = false;
    // Safari plays the escalated HLS natively.
    const native = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = (type: string) => /mpegurl/i.test(type) ? "maybe" : "";
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (/^\/api\/playback\/[^/]+\/escalate$/.test(path)) {
        escalations.push(path);
        escalationBodies.push(JSON.parse(String(init?.body ?? "{}")));
        if (escalateGone) return Promise.resolve(json({ error: "gone", code: "RESOURCE_NOT_FOUND" }, 404));
        const mode = escalatedModes.shift() ?? "transcode";
        return Promise.resolve(json({ ...session(), mode, url: `/api/playback/sess1/${escalations.length + 1}/master.m3u8` }));
      }
      return base(input, init);
    }));
    return () => { HTMLMediaElement.prototype.canPlayType = native; };
  });
  /** Safari's answer to HEVC under hev1: code 4 with no message. */
  const refuse = async (code = 4) => {
    const video = host.querySelector("video")!;
    Object.defineProperty(video, "error", { configurable: true, get: () => ({ code, message: "" }) });
    await act(async () => { video.dispatchEvent(new Event("error")); });
    await flush();
  };

  it("asks for a conversion once instead of giving up, and gives up when that is refused too", async () => {
    await render();
    await refuse();
    expect(escalations).toEqual(["/api/playback/sess1/escalate"]);
    expect(host.querySelector(".player-error")).toBeNull();
    await refuse();
    expect(escalations).toHaveLength(1);
    expect(host.querySelector(".player-error")?.textContent).toBe("The browser could not play this stream.");
  });

  /** Chromium on an MP4 cut into hundreds of media boxes: it asks for byte ranges forever,
   *  never reaches the metadata and never reports an error. */
  /** The element took the play call: what a browser reports while it fetches toward the first frame. */
  const wantsToPlay = () => Object.defineProperty(host.querySelector("video")!, "paused", { configurable: true, get: () => false });
  const neverLoads = async (seconds: number) => {
    for (let waited = 0; waited < seconds; waited += 1) {
      await act(async () => { vi.advanceTimersByTime(1000); });
    }
    await flush();
  };

  it("asks once for a copy when a direct stream never loads and never errors", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render();
      wantsToPlay();
      await neverLoads(19);
      expect(escalations).toEqual([]);
      await neverLoads(2);
      expect(escalations).toEqual(["/api/playback/sess1/escalate"]);
      expect(escalationBodies[0]).toMatchObject({ stalled: true });
      expect(host.querySelector(".player-error")).toBeNull();
      await neverLoads(60);
      expect(escalations).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it("leaves a direct stream alone once it knows its tracks", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render();
      wantsToPlay();
      const video = host.querySelector("video")!;
      Object.defineProperty(video, "readyState", { configurable: true, get: () => 1 });
      await neverLoads(60);
      expect(escalations).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("does not convert a direct stream the viewer paused before it started", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render();
      const video = host.querySelector("video")!;
      Object.defineProperty(video, "paused", { configurable: true, get: () => false });
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true })); });
      await neverLoads(60);
      expect(escalations).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("hides the subtitles with Caps Lock on, and leaves copying alone", async () => {
    await render();
    const press = async (init: KeyboardEventInit) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      await act(async () => { document.dispatchEvent(event); });
      return event.defaultPrevented;
    };
    expect(await press({ key: "C" })).toBe(true);
    expect(await press({ key: "c", metaKey: true })).toBe(false);
    expect(await press({ key: "c", ctrlKey: true })).toBe(false);
    expect(await press({ key: "ArrowLeft", altKey: true })).toBe(false);
  });

  it("a refusal and a stall together ask for one conversion", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render();
      wantsToPlay();
      await neverLoads(19);
      await refuse();
      await neverLoads(60);
      expect(escalations).toHaveLength(1);
      expect(escalationBodies[0]).not.toHaveProperty("stalled");
    } finally { vi.useRealTimers(); }
  });

  it("does not convert a direct stream whose autoplay the browser blocked", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render();
      await neverLoads(60);
      expect(escalations).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("starts the conversion at the resume point and does not move it there a second time", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render({ startAtSeconds: 612 });
      wantsToPlay();
      await neverLoads(21);
      expect(escalationBodies[0]).toMatchObject({ time: 612, stalled: true });
      const video = host.querySelector("video")!;
      video.currentTime = 0;
      await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });
      expect(video.currentTime).toBeLessThan(1);
    } finally { vi.useRealTimers(); }
  });

  it("transcodes when the copy of a stream that never loaded is refused as well", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      escalatedModes = ["remux"];
      await render();
      wantsToPlay();
      await neverLoads(21);
      expect(escalations).toHaveLength(1);
      await refuse();
      expect(escalations).toHaveLength(2);
      expect(escalationBodies[1]).not.toHaveProperty("stalled");
      expect(host.querySelector(".player-error")).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it("gives up at once on a direct stream that already played", async () => {
    await render();
    await act(async () => { host.querySelector("video")!.dispatchEvent(new Event("playing")); });
    await refuse();
    expect(escalations).toEqual([]);
    expect(host.querySelector(".player-error")?.textContent).toBe("The browser could not play this stream.");
  });

  describe("a decoder that refuses the copy through hls.js", () => {
    const at = async (seconds: number) => {
      await act(async () => {
        const video = host.querySelector<HTMLVideoElement>("video")!;
        video.currentTime = seconds;
        video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
      });
    };
    // An iPhone fails like this every few seconds: hls.js resets the element by itself, mostly
    // without calling it fatal, and buffers fine in between.
    const fail = async (fatal: boolean, details = "mediaSourceRequiresReset") => {
      const hls = hlsMock.instances.at(-1)!;
      await act(async () => {
        hls.emit("fragBuffered", {});
        hls.emit("error", { fatal, type: "mediaError", details });
      });
      for (let i = 0; i < 4; i += 1) await flush();
    };
    beforeEach(() => {
      hlsMock.enabled = true;
      sessionShape = { mode: "remux", url: "/api/playback/sess1/master.m3u8", playlist: true };
    });

    for (const [name, fatal, details] of [
      ["resets it quietly", false, "mediaSourceRequiresReset"],
      ["calls the reset fatal", true, "mediaSourceRequiresReset"],
      ["cannot append", true, "bufferAppendError"],
    ] as const) {
      it(`transcodes once it fails twice at one place (hls.js ${name})`, async () => {
        await render();
        await at(12);
        await fail(fatal, details);
        expect(escalations).toEqual([]);
        await fail(fatal, details);
        expect(escalationBodies).toHaveLength(1);
        expect(escalationBodies[0]!.time).toBeCloseTo(12, 1);
      });
    }

    // Safari reports an element whose media source it has closed as paused.
    for (const [name, byViewer] of [["goes on playing", false], ["stays paused for a viewer who paused", true]] as const) {
      it(`${name} once the transcode is there`, async () => {
        await render();
        await at(12);
        const video = host.querySelector<HTMLVideoElement>("video")!;
        Object.defineProperty(video, "paused", { configurable: true, get: () => false });
        if (byViewer) await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true })); });
        Object.defineProperty(video, "paused", { configurable: true, get: () => true });
        await fail(false);
        const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
        await fail(false);
        await act(async () => { hlsMock.instances.at(-1)!.emit("manifestParsed", {}); });
        expect(escalationBodies).toHaveLength(1);
        if (byViewer) expect(play).not.toHaveBeenCalled(); else expect(play).toHaveBeenCalled();
      });
    }

    // Safari can stop for good after a single reset: it buffers on and never shows another frame.
    for (const [name, stands] of [["transcodes when one reset leaves the element standing on its data", true], ["leaves a reset the element plays on after to hls.js", false]] as const) {
      it(name, async () => {
        await render();
        await at(12);
        const video = host.querySelector<HTMLVideoElement>("video")!;
        Object.defineProperty(video, "paused", { configurable: true, get: () => false });
        Object.defineProperty(video, "readyState", { configurable: true, get: () => stands ? 1 : 4 });
        Object.defineProperty(video, "buffered", { configurable: true, get: () => ({ length: 1, start: () => 12.1, end: () => 60 }) });
        vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
        try {
          await fail(false);
          await act(async () => { vi.advanceTimersByTime(4_000); });
          expect(escalations).toEqual([]);
          if (!stands) video.currentTime = 16;
          await act(async () => { vi.advanceTimersByTime(20_000); });
        } finally { vi.useRealTimers(); }
        for (let i = 0; i < 4; i += 1) await flush();
        expect(escalations).toHaveLength(stands ? 1 : 0);
      });
    }

    it("leaves single failures far apart to hls.js", async () => {
      await render();
      for (const place of [12, 90, 300]) {
        await at(place);
        await fail(false);
      }
      expect(escalations).toEqual([]);
    });
  });

  it("gives up instead of starting the refused stream again when the server forgot the session", async () => {
    escalateGone = true;
    await render();
    await refuse();
    expect(escalations).toHaveLength(1);
    expect(playbackPosts).toHaveLength(1);
    expect(host.querySelector(".player-error")?.textContent).toBe("The browser could not play this stream.");
  });
});

describe("Player lost playback session", () => {
  const gone = { error: "The playback session is gone.", code: "RESOURCE_NOT_FOUND", messageKey: "err.playbackSessionGone" };
  const flushAll = async () => { for (let i = 0; i < 4; i += 1) await flush(); };
  const at = async (seconds: number) => {
    const video = host.querySelector<HTMLVideoElement>("video")!;
    await act(async () => {
      video.currentTime = seconds;
      video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
    });
    return video;
  };
  const fatalHlsError = async () => {
    const hls = hlsMock.instances.at(-1)!;
    await act(async () => {
      hls.emit("error", { fatal: true, type: "networkError", details: "manifestLoadError", response: { code: 404 } });
    });
    await flushAll();
  };

  beforeEach(() => {
    hlsMock.enabled = true;
    sessionShape = { mode: "remux", url: "/api/playback/sess1/master.m3u8", playlist: true };
    pingStatus = 404;
    pingBody = gone;
    seekGone = true;
  });

  it("offers the restart no more subtitles than the server accepts", async () => {
    const many = Array.from({ length: 120 }, (_, index) => ({ subtitleId: `sub-${index}`, lang: "en", addonName: "Many" }));
    await render({ subtitles: many as never, subtitleLanguage: "en" });
    await at(42);
    await fatalHlsError();
    expect(playbackPosts).toHaveLength(2);
    expect(playbackPosts[1]!.subtitleIds).toEqual(many.slice(0, 100).map((item) => item.subtitleId));
  });

  it("restarts once when hls.js finds the server closed the session", async () => {
    await render();
    await at(42);

    await fatalHlsError();

    expect(playbackPosts).toHaveLength(2);
    expect(playbackPosts[1]!.time).toBeCloseTo(42, 1);
    expect(host.querySelector(".player-error")).toBeNull();
    expect(hlsMock.instances.at(-1)!.destroyed).toBe(false);

    await fatalHlsError();
    expect(playbackPosts).toHaveLength(2);
    expect(host.querySelector(".player-error")?.textContent).toBe("Playback failed: manifestLoadError (networkError)");
  });

  it("asks at the first segment 404 hls.js is still retrying, without waiting for it to give up", async () => {
    await render();
    await at(42);

    const hls = hlsMock.instances.at(-1)!;
    await act(async () => {
      hls.emit("error", { fatal: false, type: "networkError", details: "fragLoadError", response: { code: 404 } });
    });
    await flushAll();

    expect(playbackPosts).toHaveLength(2);
    expect(playbackPosts[1]!.time).toBeCloseTo(42, 1);
    expect(host.querySelector(".player-error")).toBeNull();
  });

  it("leaves a segment 404 of a live session to hls.js", async () => {
    pingStatus = 204;
    seekGone = false;
    await render();

    const hls = hlsMock.instances.at(-1)!;
    await act(async () => {
      hls.emit("error", { fatal: false, type: "networkError", details: "fragLoadError", response: { code: 404 } });
    });
    await flushAll();

    expect(playbackPosts).toHaveLength(1);
    expect(hls.startLoadCalls).toBe(0);
    expect(host.querySelector(".player-error")).toBeNull();
  });

  it("tells the server which position a short catch-up wait is waiting for", async () => {
    pingStatus = 204;
    seekGone = false;
    await render();
    const video = await at(5);
    Object.defineProperty(video, "seekable", {
      configurable: true,
      get: () => ({ length: 1, start: () => 0, end: () => 10 }),
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
        await Promise.resolve();
      });
      expect(pingRequests).toEqual(["/api/playback/sess1/ping"]);
      expect(pingBodies).toEqual([{ waitingFor: 15 }]);
      await act(async () => { vi.advanceTimersByTime(8_000); await Promise.resolve(); });
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends hls.js for the playlist as soon as the place waited for is listed", async () => {
    pingStatus = 204;
    seekGone = false;
    await render();
    const video = await at(5);
    Object.defineProperty(video, "seekable", { configurable: true, get: () => ({ length: 1, start: () => 0, end: () => 10 }) });
    const hls = hlsMock.instances.at(-1)!;
    const details = { url: "/api/playback/sess1/1/index-0.m3u8", live: true, requestScheduled: 9_999_999 };
    Object.assign(hls, { levels: [{ details }], loadLevel: 0 });
    const answer = globalThis.fetch;
    globalThis.fetch = async (input, init) => String(input) === details.url
      ? new Response("#EXTINF:10,\na\n#EXTINF:10,\nb\n") : answer(input, init);
    try {
      await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
      await flushAll();
      expect(details.requestScheduled).toBe(0);
      expect(hls.startLoadPositions).toEqual([5]);
    } finally { globalThis.fetch = answer; }
  });

  describe("while the server restarts", () => {
    const failThrice = async () => {
      const hls = hlsMock.instances.at(-1)!;
      for (let i = 0; i < 3; i += 1) await act(async () => { hls.emit("error", { fatal: true, type: "networkError", details: "levelLoadError" }); await vi.advanceTimersByTimeAsync(0); });
      return hls;
    };
    const pass = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    let answer: typeof fetch;
    let away: boolean;
    beforeEach(async () => {
      answer = globalThis.fetch;
      away = false;
      globalThis.fetch = (input, init) => away ? Promise.reject(new TypeError("Failed to fetch")) : answer(input, init);
      await render();
      await at(42);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      away = true;
    });
    afterEach(() => { vi.useRealTimers(); globalThis.fetch = answer; });

    it("waits for it, says so, and goes on where the film stopped", async () => {
      await failThrice();
      await pass(10_000);
      expect(host.querySelector(".player-error")?.textContent).toContain("The server cannot be reached.");
      expect(playbackPosts).toHaveLength(1);
      away = false;
      await pass(2_000);
      expect(playbackPosts).toHaveLength(2);
      expect(playbackPosts[1]!.time).toBeCloseTo(42, 1);
      expect(host.querySelector(".player-error")).toBeNull();
    });

    it("waits as well while a proxy answers for the server", async () => {
      away = false;
      pingStatus = 503;
      pingBody = null;
      await failThrice();
      expect(host.querySelector(".player-error")?.textContent).toContain("The server cannot be reached.");
      pingStatus = 404;
      pingBody = gone;
      await pass(2_000);
      expect(playbackPosts).toHaveLength(2);
      expect(host.querySelector(".player-error")).toBeNull();
    });

    it("only loads on when the server still has the session", async () => {
      pingStatus = 204;
      const hls = await failThrice();
      const before = hls.startLoadCalls;
      away = false;
      await pass(2_000);
      expect(hls.startLoadPositions.slice(before)).toEqual([42]);
      expect(playbackPosts).toHaveLength(1);
      expect(host.querySelector(".player-error")).toBeNull();
    });

    it("stops asking once the player is closed or the server stays away", async () => {
      await failThrice();
      await pass(190_000);
      expect(host.querySelector(".player-error")?.textContent).toContain("The server cannot be reached.");
      away = false;
      await pass(10_000);
      expect(playbackPosts).toHaveLength(1);
    });
  });

  it("opens a library file again when the restarted server no longer knows its id", async () => {
    const answer = globalThis.fetch;
    const opened: unknown[] = [];
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === "/api/library/source") { opened.push(JSON.parse(String(init!.body))); return new Response(JSON.stringify({ kind: "library", sourceId: "new-id" })); }
      if (url === "/api/playback" && opened.length === 0 && playbackPosts.length === 1) {
        playbackPosts.push(JSON.parse(String(init!.body)));
        return new Response(JSON.stringify({ error: "Media resource expired.", code: "RESOURCE_NOT_FOUND" }), { status: 404 });
      }
      return answer(input, init);
    };
    try {
      await render({ stream: { ...addonRow({ sourceId: "old-id" }), localPath: "Film (2020)/Film.mkv" } });
      await at(42);
      await fatalHlsError();
      expect(opened).toEqual([{ path: "Film (2020)/Film.mkv" }]);
      expect(playbackPosts.map((post) => post.sourceId)).toEqual(["old-id", "old-id", "new-id"]);
      expect(playbackPosts.at(-1)!.time).toBeCloseTo(42, 1);
      expect(host.querySelector(".player-error")).toBeNull();
    } finally { globalThis.fetch = answer; }
  });

  it("still handles an ordinary fatal network error", async () => {
    pingStatus = 204;
    await render();
    await at(42);
    const hls = hlsMock.instances.at(-1)!;
    for (let i = 0; i < 3; i += 1) {
      await act(async () => { hls.emit("error", { fatal: true, type: "networkError", details: "fragLoadTimeOut" }); });
      await flushAll();
    }
    expect(hls.startLoadCalls).toBe(2);
    expect(playbackPosts).toHaveLength(1);
    expect(host.querySelector(".player-error")?.textContent ?? "").toContain("fragLoadTimeOut");
  });

  it("still recovers a fatal media error", async () => {
    await render();
    await at(42);
    const hls = hlsMock.instances.at(-1)!;
    await act(async () => { hls.emit("error", { fatal: true, type: "mediaError", details: "bufferAppendError" }); });
    await flushAll();
    expect(hls.recoverMediaErrorCalls).toBe(1);
  });

  it("carries the chosen audio track, subtitle track and quality into the new session", async () => {
    sessionShape = { ...sessionShape, audioTracks: [{ index: 0, language: "cze" }, { index: 1, language: "eng" }], audioTrack: 1, quality: 720,
      subtitleTracks: [{ index: 0, language: "cze" }, { index: 1, language: "eng" }], subtitleTrack: 1 };
    await render();
    await at(42);

    await fatalHlsError();

    expect(playbackPosts).toHaveLength(2);
    expect(playbackPosts[1]).toMatchObject({ audioTrack: 1, quality: 720, subtitleTrack: 1 });
  });

  for (const [where, limit] of [["at home", undefined], ["away", 720]] as const) {
    it(`resends the requested quality after losing a session ${where}`, async () => {
      sessionShape = { ...sessionShape, quality: 1080, ...(limit === undefined ? {} : { limit }) };
      await render();
      await at(42);

      await fatalHlsError();

      expect(playbackPosts).toHaveLength(2);
      expect(playbackPosts[1]!.quality).toBe(1080);
      expect(playbackPosts[1]).not.toHaveProperty("limit");
    });

    it(`hands the requested quality to a renewed source ${where}`, async () => {
      hlsMock.enabled = false;
      sessionShape = { ...sessionShape, quality: 1080, ...(limit === undefined ? {} : { limit }) };
      const playing = addonRow({ sourceId: "addon-1", stableKey: "cinema-4k" });
      const fresh = { ...playing, sourceId: "addon-1b" };
      const refind = vi.fn(async () => fresh);
      const onSwitch = vi.fn(async (_row: Stream, _at: number | undefined) => undefined);
      const sources = {
        lead: [playing], leadLabel: "Sources", groups: [], onOpen: vi.fn(), onSwitch,
        panel: { groups: [], retry: vi.fn(), refind },
      };
      await render({ stream: playing, sources });
      const video = await at(42);
      await act(async () => { video.dispatchEvent(new Event("playing")); });

      const base = globalThis.fetch;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), "http://localhost").pathname;
        if (path === "/api/playback" && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as Record<string, unknown>;
          if (body.sourceId === playing.sourceId) {
            playbackPosts.push(body);
            return Promise.resolve(json({ error: "Media resource expired.", code: "RESOURCE_EXPIRED" }, 410));
          }
        }
        return base(input, init);
      }));
      Object.defineProperty(video, "error", { configurable: true, get: () => ({ code: 4, message: "" }) });

      await act(async () => { video.dispatchEvent(new Event("error")); });
      await flushAll();
      expect(refind).toHaveBeenCalledTimes(1);
      expect(onSwitch).toHaveBeenCalledTimes(1);

      await rerender({ stream: fresh, startAtSeconds: 42, sources });
      await flushAll();
      expect(playbackPosts.at(-1)).toMatchObject({ quality: 1080 });
      expect(playbackPosts.at(-1)).not.toHaveProperty("limit");
    });
  }

  it("keeps hls.js retries and then fails when the session is still alive", async () => {
    pingStatus = 204;
    seekGone = false;
    await render();

    for (let i = 0; i < 3; i += 1) await fatalHlsError();

    expect(hlsMock.instances[0]!.startLoadCalls).toBe(2);
    expect(playbackPosts).toHaveLength(1);
    expect(host.querySelector(".player-error")?.textContent).toBe("Playback failed: manifestLoadError (networkError)");
  });

  it("starts the film again from its place when Play is pressed after a failure, and says so when it fails again", async () => {
    await render();
    await fatalHlsError();
    await at(42);
    await fatalHlsError();
    expect(host.querySelector(".player-error")).not.toBeNull();
    const button = () => host.querySelector<HTMLButtonElement>(".play-toggle")!;
    expect(button().getAttribute("aria-label")).toBe("Play");

    playbackFails = true;
    await act(async () => { button().click(); });
    await flushAll();
    expect(playbackPosts).toHaveLength(3);
    expect(host.querySelector(".player-error")).not.toBeNull();

    playbackFails = false;
    await act(async () => { button().click(); });
    await flushAll();
    expect(playbackPosts).toHaveLength(4);
    expect(playbackPosts.slice(2).map((post) => post.time)).toEqual([42, 42]);
    expect(host.querySelector(".player-error")).toBeNull();
    expect(hlsMock.instances.at(-1)!.destroyed).toBe(false);
  });

  it("can be started again after a Play the server did not hear, and never starts by itself meanwhile", async () => {
    await render();
    await fatalHlsError();
    await at(42);
    await fatalHlsError();
    const base = globalThis.fetch;
    let down = true;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => down ? Promise.reject(new TypeError("Failed to fetch")) : base(input, init)));
    const press = async () => { await act(async () => { host.querySelector<HTMLButtonElement>(".play-toggle")!.click(); }); await flushAll(); };
    await press();
    expect(host.querySelector(".player-error")).not.toBeNull();

    down = false;
    const posts = playbackPosts.length;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flushAll();
    expect(playbackPosts).toHaveLength(posts);
    expect(host.querySelector(".player-error")).not.toBeNull();

    await press();
    expect(playbackPosts).toHaveLength(posts + 1);
    expect(host.querySelector(".player-error")).toBeNull();
  });

  it("recovers direct play once at the position, then uses the ordinary refusal", async () => {
    hlsMock.enabled = false;
    sessionShape = {};
    await render();
    const video = await at(42);
    await act(async () => { video.dispatchEvent(new Event("playing")); });
    Object.defineProperty(video, "error", { configurable: true, get: () => ({ code: 4, message: "" }) });

    await act(async () => { video.dispatchEvent(new Event("error")); });
    await flushAll();
    await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });

    expect(playbackPosts).toHaveLength(2);
    expect(playbackPosts[1]!.time).toBeCloseTo(42, 1);
    expect(video.currentTime).toBeCloseTo(42, 1);
    expect(host.querySelector(".player-error")).toBeNull();

    await act(async () => { video.dispatchEvent(new Event("error")); });
    await flushAll();
    expect(playbackPosts).toHaveLength(2);
    expect(host.querySelector(".player-error")?.textContent).toBe("The browser could not play this stream.");
  });

  it("finds the playing source again when the recovery is refused for an expired id", async () => {
    hlsMock.enabled = false;
    sessionShape = {};
    const playing = { sourceId: "addon-1", kind: "remote", playable: true, name: "4K", addonKey: "cinema", addonName: "Cinema", stableKey: "cinema-4k" } as Stream;
    const fresh = { ...playing, sourceId: "addon-1b" };
    const refind = vi.fn(async () => fresh);
    const onSwitch = vi.fn(async (_row: Stream, _at: number | undefined) => undefined);
    const sources = { lead: [playing], leadLabel: "Sources", groups: [], onOpen: vi.fn(), onSwitch, panel: { groups: [], retry: vi.fn(), refind } };
    await render({ stream: playing, sources });
    const video = await at(42);
    await act(async () => { video.dispatchEvent(new Event("playing")); });
    // The session is gone and, this late in the play, so is the id its source was listed under.
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/playback" && init?.method === "POST") {
        playbackPosts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Promise.resolve(json({ error: "Media resource expired or unavailable. Select the source again.", code: "RESOURCE_EXPIRED" }, 410));
      }
      return base(input, init);
    }));
    Object.defineProperty(video, "error", { configurable: true, get: () => ({ code: 4, message: "" }) });

    await act(async () => { video.dispatchEvent(new Event("error")); });
    await flushAll();

    expect(playbackPosts).toHaveLength(2);
    expect(refind).toHaveBeenCalledWith(playing);
    expect(onSwitch).toHaveBeenCalledTimes(1);
    expect(onSwitch.mock.calls[0]![0]).toBe(fresh);
    expect(onSwitch.mock.calls[0]![1]).toBeCloseTo(42, 1);
    expect(host.querySelector(".player-error")).toBeNull();
  });

  it("does not look for a source after a pending recovery was superseded", async () => {
    hlsMock.enabled = false;
    sessionShape = {};
    const playing = { sourceId: "addon-1", kind: "remote", playable: true, name: "4K", addonKey: "cinema", addonName: "Cinema", stableKey: "cinema-4k" } as Stream;
    const replacement = { ...playing, sourceId: "addon-2", stableKey: "cinema-2k" };
    const refind = vi.fn(async () => ({ ...playing, sourceId: "addon-1b" }));
    const onSwitch = vi.fn(async (_row: Stream, _at: number | undefined) => undefined);
    const sources = { lead: [playing], leadLabel: "Sources", groups: [], onOpen: vi.fn(), onSwitch, panel: { groups: [], retry: vi.fn(), refind } };
    await render({ stream: playing, sources });
    const video = await at(42);
    await act(async () => { video.dispatchEvent(new Event("playing")); });

    let release: ((response: Response) => void) | undefined;
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/playback" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (body.sourceId === playing.sourceId) {
          playbackPosts.push(body);
          return new Promise<Response>((resolve) => { release = resolve; });
        }
      }
      return base(input, init);
    }));
    Object.defineProperty(video, "error", { configurable: true, get: () => ({ code: 4, message: "" }) });

    await act(async () => { video.dispatchEvent(new Event("error")); });
    await waitUntil(() => Boolean(release));
    await rerender({ stream: replacement, sources });
    await flushAll();
    await act(async () => { release!(json({ error: "Media resource expired.", code: "RESOURCE_EXPIRED" }, 410)); });
    await flushAll();

    expect(refind).not.toHaveBeenCalled();
    expect(onSwitch).not.toHaveBeenCalled();
  });

  it("the 30 s ping sends the viewer's paused flag", async () => {
    hlsMock.enabled = false;
    sessionShape = {};
    pingStatus = 204;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render();
      await act(async () => { vi.advanceTimersByTime(30_000); });
      await flushAll();
      expect(pingBodies.at(-1)).toEqual({ paused: false });

      const video = host.querySelector<HTMLVideoElement>("video")!;
      Object.defineProperty(video, "paused", { configurable: true, get: () => false });
      await click(host.querySelector(".play-toggle")!);
      await act(async () => { vi.advanceTimersByTime(30_000); });
      await flushAll();
      expect(pingBodies.at(-1)).toEqual({ paused: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not replace a session released while the viewer is paused until they play", async () => {
    hlsMock.enabled = false;
    sessionShape = {
      audioTracks: [{ index: 0, language: "cze" }, { index: 1, language: "eng" }], audioTrack: 1, quality: 720,
      subtitleTracks: [{ index: 0, language: "cze" }, { index: 1, language: "eng" }], subtitleTrack: 1,
    };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render();
      const video = await at(42);
      await act(async () => { video.dispatchEvent(new Event("playing")); });
      Object.defineProperty(video, "paused", { configurable: true, get: () => false });
      await click(host.querySelector(".play-toggle")!);
      const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockClear();

      await act(async () => { vi.advanceTimersByTime(30_000); });
      await flushAll();

      expect(playbackPosts).toHaveLength(1);
      expect(host.querySelector(".player-error")).toBeNull();

      Object.defineProperty(video, "paused", { configurable: true, get: () => true });
      await click(host.querySelector(".play-toggle")!);
      await flushAll();

      expect(playbackPosts).toHaveLength(2);
      expect(playbackPosts[1]!.time).toBeCloseTo(42, 1);
      expect(playbackPosts[1]).toMatchObject({ audioTrack: 1, quality: 720, subtitleTrack: 1 });
      expect(play).toHaveBeenCalled();
      expect(host.querySelector(".player-error")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a release while paused does not use up the lost-session recovery", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render();
      const video = await at(42);
      Object.defineProperty(video, "paused", { configurable: true, get: () => false });
      await click(host.querySelector(".play-toggle")!);

      await act(async () => { vi.advanceTimersByTime(30_000); });
      await flushAll();
      expect(playbackPosts).toHaveLength(1);
      expect(host.querySelector(".player-error")).toBeNull();

      Object.defineProperty(video, "paused", { configurable: true, get: () => true });
      await click(host.querySelector(".play-toggle")!);
      await flushAll();
      expect(playbackPosts).toHaveLength(2);

      await act(async () => { video.dispatchEvent(new Event("playing")); });
      await fatalHlsError();

      expect(playbackPosts).toHaveLength(3);
      expect(host.querySelector(".player-error")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a released-while-paused session once and stops pinging until the viewer plays", async () => {
    hlsMock.enabled = false;
    sessionShape = {};
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      await render();
      const video = await at(42);
      await act(async () => { video.dispatchEvent(new Event("playing")); });
      Object.defineProperty(video, "paused", { configurable: true, get: () => false });
      await click(host.querySelector(".play-toggle")!);

      await act(async () => { vi.advanceTimersByTime(30_000); });
      await flushAll();

      expect(playbackPosts).toHaveLength(1);
      expect(host.querySelector(".player-error")).toBeNull();
      const released = () => clientLogs.filter((entry) => entry.message === "The playback session was released while paused");
      expect(released()).toHaveLength(1);
      expect(pingRequests).toHaveLength(1);

      await act(async () => { vi.advanceTimersByTime(30_000); });
      await flushAll();
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      await flushAll();

      expect(pingRequests).toHaveLength(1);
      expect(released()).toHaveLength(1);

      Object.defineProperty(video, "paused", { configurable: true, get: () => true });
      await click(host.querySelector(".play-toggle")!);
      await flushAll();

      expect(playbackPosts).toHaveLength(2);
      expect(playbackPosts[1]!.time).toBeCloseTo(42, 1);
      expect(host.querySelector(".player-error")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not play leftover buffer when resuming a session released while paused", async () => {
    hlsMock.enabled = false;
    sessionShape = {};
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render();
      const video = await at(42);
      await act(async () => { video.dispatchEvent(new Event("playing")); });
      Object.defineProperty(video, "paused", { configurable: true, get: () => false });
      await click(host.querySelector(".play-toggle")!);

      await act(async () => { vi.advanceTimersByTime(30_000); });
      await flushAll();
      expect(playbackPosts).toHaveLength(1);

      let releaseStart: ((value: Response) => void) | undefined;
      const inner = globalThis.fetch as typeof fetch;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), "http://localhost").pathname;
        if (path === "/api/playback" && init?.method === "POST") {
          playbackPosts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return new Promise<Response>((resolve) => { releaseStart = resolve; });
        }
        return inner(input, init);
      }));

      const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockClear();
      Object.defineProperty(video, "paused", { configurable: true, get: () => true });
      await click(host.querySelector(".play-toggle")!);
      await flushAll();

      expect(playbackPosts).toHaveLength(2);
      expect(playbackPosts[1]!.time).toBeCloseTo(42, 1);
      expect(play).not.toHaveBeenCalled();

      await act(async () => { releaseStart?.(json(session())); });
      await flushAll();
      expect(play).toHaveBeenCalled();
      play.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not begin the paused recovery again from the next session ping", async () => {
    hlsMock.enabled = false;
    sessionShape = {};
    pingStatus = 404;
    pingBody = gone;
    seekGone = true;
    const playing = addonRow({ sourceId: "addon-1", stableKey: "cinema-4k" });
    const refind = vi.fn(async () => null);
    const sources = {
      lead: [playing], leadLabel: "Sources", groups: [], onOpen: vi.fn(),
      onSwitch: vi.fn(async () => undefined),
      panel: { groups: [], retry: vi.fn(), refind },
    };
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render({ stream: playing, sources });
      const video = await at(42);
      Object.defineProperty(video, "paused", { configurable: true, get: () => false });
      await act(async () => { video.dispatchEvent(new Event("playing")); });
      await click(host.querySelector(".play-toggle")!);
      await act(async () => { vi.advanceTimersByTime(30_000); });
      await flushAll();

      const base = globalThis.fetch;
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(input), "http://localhost").pathname;
        if (path === "/api/playback" && init?.method === "POST") {
          playbackPosts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
          return Promise.resolve(json({ error: "Media resource expired.", code: "RESOURCE_EXPIRED" }, 410));
        }
        return base(input, init);
      }));
      Object.defineProperty(video, "paused", { configurable: true, get: () => true });
      await click(host.querySelector(".play-toggle")!);
      await flushAll();
      expect(refind).toHaveBeenCalledTimes(1);
      expect(playbackPosts).toHaveLength(2);
      const shown = host.querySelector(".player-error")?.textContent;
      expect(shown).toContain("Media resource expired.");
      const pings = pingRequests.length;

      await act(async () => { vi.advanceTimersByTime(30_000); });
      await flushAll();
      expect(refind).toHaveBeenCalledTimes(1);
      expect(playbackPosts).toHaveLength(2);
      expect(pingRequests).toHaveLength(pings);
      expect(host.querySelector(".player-error")?.textContent).toBe(shown);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a renewed source single-flight and carries the chosen tracks when it starts", async () => {
    hlsMock.enabled = false;
    sessionShape = {
      audioTracks: [{ index: 0, language: "cze" }, { index: 1, language: "eng" }], audioTrack: 1,
      subtitleTracks: [{ index: 0, language: "cze" }, { index: 1, language: "eng" }], subtitleTrack: 1,
      quality: 720,
    };
    const playing = addonRow({ sourceId: "addon-1", stableKey: "cinema-4k" });
    const fresh = { ...playing, sourceId: "addon-1b" };
    const subtitles = [{ subtitleId: "en-1", lang: "en" }, { subtitleId: "en-2", lang: "en" }];
    const freshSubtitles = [{ subtitleId: "en-1b", lang: "en" }, { subtitleId: "en-2b", lang: "en" }];
    const refind = vi.fn(async () => fresh);
    const onSwitch = vi.fn(async (_row: Stream, _at: number | undefined) => undefined);
    const sources = {
      lead: [playing], leadLabel: "Sources", groups: [], onOpen: vi.fn(), onSwitch,
      panel: { groups: [], retry: vi.fn(), refind },
    };
    await render({ stream: playing, sources, subtitles, subtitleLanguage: "en" });
    const video = await at(42);
    await act(async () => { video.dispatchEvent(new Event("playing")); });
    await openSettings();
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>('select[aria-label="Subtitles"]')!;
      select.value = "addon:1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "." })); });
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "c" })); });
    await flush();

    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/playback" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (body.sourceId === playing.sourceId) {
          playbackPosts.push(body);
          return Promise.resolve(json({ error: "Media resource expired.", code: "RESOURCE_EXPIRED" }, 410));
        }
      }
      return base(input, init);
    }));
    let mediaError = { code: 4, message: "" };
    Object.defineProperty(video, "error", { configurable: true, get: () => mediaError });
    await act(async () => { video.dispatchEvent(new Event("error")); });
    await flushAll();
    expect(refind).toHaveBeenCalledTimes(1);
    expect(onSwitch).toHaveBeenCalledTimes(1);
    expect(onSwitch.mock.calls[0]![0]).toBe(fresh);
    expect(onSwitch.mock.calls[0]![1]).toBeCloseTo(42, 1);
    const handedOver = playbackPosts.length;
    mediaError = { code: 3, message: "" };
    await act(async () => { video.dispatchEvent(new Event("error")); });
    await flushAll();
    expect(refind).toHaveBeenCalledTimes(1);
    expect(onSwitch).toHaveBeenCalledTimes(1);
    expect(playbackPosts).toHaveLength(handedOver);
    const pings = pingRequests.length;
    pingStatus = 204;
    mediaError = { code: 4, message: "" };
    await act(async () => { video.dispatchEvent(new Event("error")); });
    await flushAll();
    expect(pingRequests).toHaveLength(pings);

    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flushAll();
    expect(pingRequests).toHaveLength(pings);

    sessionShape = { ...sessionShape, subtitleTrack: null };
    await rerender({ stream: fresh, startAtSeconds: 42, sources, subtitles: [], subtitleLanguage: "en" });
    expect(playbackPosts.at(-1)).toMatchObject({ audioTrack: 1, subtitleTrack: null, quality: 720 });
    await rerender({ stream: fresh, startAtSeconds: 42, sources, subtitles: freshSubtitles, subtitleLanguage: "en" });
    await openSettings();
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="Subtitles"]')!.value).toBe("addon:1");
    expect(host.querySelector("video track")?.getAttribute("src")).toContain("en-2b");
    expect(host.querySelector(".subtitle-delay output")?.textContent).toBe("+0.25 s");
    expect(host.querySelector('button[aria-label="Show subtitles"]')).not.toBeNull();

    await act(async () => { host.querySelector("video")!.dispatchEvent(new Event("playing")); });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flushAll();
    expect(pingRequests).toHaveLength(pings + 1);
  });

  it("carries the viewer's quick-hide, not a skip-back replay's reveal, into a renewed source", async () => {
    hlsMock.enabled = false;
    sessionShape = {};
    const playing = addonRow({ sourceId: "addon-1", stableKey: "cinema-4k" });
    const fresh = { ...playing, sourceId: "addon-1b" };
    const refind = vi.fn(async () => fresh);
    const onSwitch = vi.fn(async (_row: Stream, _at: number | undefined) => undefined);
    const sources = {
      lead: [playing], leadLabel: "Sources", groups: [], onOpen: vi.fn(), onSwitch,
      panel: { groups: [], retry: vi.fn(), refind },
    };
    const subtitles = [{ subtitleId: "en-1", lang: "en" }];
    await render({ stream: playing, sources, subtitles, subtitleLanguage: "en", skipBackSubtitles: true });
    const video = await at(42);
    await act(async () => { video.dispatchEvent(new Event("playing")); });
    await openSettings();
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>('select[aria-label="Subtitles"]')!;
      select.value = "addon:0";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "c" })); });
    await flush();
    // A skip back reveals the hidden track for the replayed part; the viewer's hide stays.
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft" })); });
    await act(async () => { video.currentTime = 35; video.dispatchEvent(new Event("timeupdate")); });
    await flush();

    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/playback" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (body.sourceId === playing.sourceId) {
          playbackPosts.push(body);
          return Promise.resolve(json({ error: "Media resource expired.", code: "RESOURCE_EXPIRED" }, 410));
        }
      }
      return base(input, init);
    }));
    Object.defineProperty(video, "error", { configurable: true, get: () => ({ code: 4, message: "" }) });
    await act(async () => { video.dispatchEvent(new Event("error")); });
    await flushAll();
    expect(onSwitch).toHaveBeenCalledTimes(1);

    await rerender({ stream: fresh, startAtSeconds: 35, sources, subtitles: [{ subtitleId: "en-1b", lang: "en" }], subtitleLanguage: "en", skipBackSubtitles: true });
    await flushAll();
    expect(host.querySelector('button[aria-label="Show subtitles"]')).not.toBeNull();
  });

  it("does not recover a second time when a renewed session is lost before it plays", async () => {
    const playing = addonRow({ sourceId: "addon-1", stableKey: "cinema-4k" });
    const fresh = { ...playing, sourceId: "addon-1b" };
    const refind = vi.fn(async () => fresh);
    const onSwitch = vi.fn(async (_row: Stream, _at: number | undefined) => undefined);
    const sources = {
      lead: [playing], leadLabel: "Sources", groups: [], onOpen: vi.fn(), onSwitch,
      panel: { groups: [], retry: vi.fn(), refind },
    };
    await render({ stream: playing, sources });
    await at(42);
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/playback" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (body.sourceId === playing.sourceId) {
          playbackPosts.push(body);
          return Promise.resolve(json({ error: "Media resource expired.", code: "RESOURCE_EXPIRED" }, 410));
        }
      }
      return base(input, init);
    }));
    await fatalHlsError();
    expect(onSwitch).toHaveBeenCalledTimes(1);

    await rerender({ stream: fresh, startAtSeconds: 42, sources });
    expect(playbackPosts).toHaveLength(3);
    await fatalHlsError();
    expect(playbackPosts).toHaveLength(3);
    expect(host.querySelector(".player-error")?.textContent).toContain("manifestLoadError");
  });

  it("does not begin another recovery when a recovered session is lost while paused", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await render();
      const video = await at(42);
      Object.defineProperty(video, "paused", { configurable: true, get: () => false });
      await act(async () => { video.dispatchEvent(new Event("playing")); });
      await click(host.querySelector(".play-toggle")!);
      await act(async () => { vi.advanceTimersByTime(30_000); });
      await flushAll();

      Object.defineProperty(video, "paused", { configurable: true, get: () => true });
      await click(host.querySelector(".play-toggle")!);
      await flushAll();
      expect(playbackPosts).toHaveLength(2);

      Object.defineProperty(video, "paused", { configurable: true, get: () => false });
      await click(host.querySelector(".play-toggle")!);
      await fatalHlsError();
      expect(playbackPosts).toHaveLength(2);
      expect(host.querySelector(".player-error")?.textContent).toContain("manifestLoadError");
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses a seek made while the replacement source is still being found", async () => {
    hlsMock.enabled = false;
    sessionShape = {};
    const playing = addonRow({ sourceId: "addon-1", stableKey: "cinema-4k" });
    const fresh = { ...playing, sourceId: "addon-1b" };
    let findFresh: ((row: Stream) => void) | undefined;
    const refind = vi.fn(() => new Promise<Stream | null>((resolve) => { findFresh = resolve; }));
    const onSwitch = vi.fn(async (_row: Stream, _at: number | undefined) => undefined);
    const sources = {
      lead: [playing], leadLabel: "Sources", groups: [], onOpen: vi.fn(), onSwitch,
      panel: { groups: [], retry: vi.fn(), refind },
    };
    await render({ stream: playing, sources });
    const video = await at(42);
    await act(async () => { video.dispatchEvent(new Event("playing")); });
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/playback" && init?.method === "POST") {
        playbackPosts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
        return Promise.resolve(json({ error: "Media resource expired.", code: "RESOURCE_EXPIRED" }, 410));
      }
      return base(input, init);
    }));
    Object.defineProperty(video, "error", { configurable: true, get: () => ({ code: 4, message: "" }) });
    await act(async () => { video.dispatchEvent(new Event("error")); });
    await flushAll();
    expect(refind).toHaveBeenCalledTimes(1);

    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })); });
    await act(async () => { findFresh?.(fresh); });
    await flushAll();
    expect(onSwitch).toHaveBeenCalledTimes(1);
    expect(onSwitch.mock.calls[0]![0]).toBe(fresh);
    expect(onSwitch.mock.calls[0]![1]).toBeCloseTo(52, 1);
  });

  it("restores session monitoring when a seek brings the same session back", async () => {
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/playback/sess1/seek" && init?.method === "POST") {
        return Promise.resolve(json({ ...session(), offset: 42, seekRestored: true }));
      }
      return base(input, init);
    }));
    await render({ stream: addonRow({ sourceId: "addon-1" }) });
    const video = await at(42);

    await fatalHlsError();
    expect(playbackPosts).toHaveLength(1);
    expect(host.querySelector(".player-error")).toBeNull();

    pingStatus = 204;
    await act(async () => { video.dispatchEvent(new Event("playing")); });
    const pings = pingRequests.length;
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flushAll();
    expect(pingRequests).toHaveLength(pings + 1);
  });

  it("pings at once when the player becomes visible", async () => {
    hlsMock.enabled = false;
    sessionShape = {};
    pingStatus = 204;
    await render();

    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();

    expect(pingRequests).toEqual(["/api/playback/sess1/ping"]);
  });
});

describe("Player with a file the app opens", () => {
  const address = "http://127.0.0.1:5000/x/master.m3u8";
  let asked: Array<Record<string, any>>;
  let open: () => Promise<unknown>;
  let escalations: Array<Record<string, unknown>>;
  /** What the app was asked for when the server was asked to take the film over. */
  let before: Array<Record<string, any>>;
  let escalateStatus: number;
  beforeEach(() => {
    asked = [];
    escalations = [];
    before = [];
    escalateStatus = 200;
    open = () => Promise.resolve({ address });
    vi.stubGlobal("webkit", { messageHandlers: { stremioFiles: { postMessage: (message: Record<string, unknown>) => { asked.push(message); return message.open ? open() : Promise.resolve({}); } } } });
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("StremioOfflinePhone/1");
    window.stremioOfflineApp = { files: { h264: true, containers: ["mkv"], audioDecode: ["aac"] } };
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation((type: string) => /mpegurl/i.test(type) ? "maybe" : "");
    sessionShape = { engine: true, url: "/api/media/film" };
    pingStatus = 204;
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (/\/escalate$/.test(String(input))) {
        escalations.push(JSON.parse(String(init!.body)) as Record<string, unknown>);
        before = [...asked];
        if (escalateStatus !== 200) return Promise.resolve(json({ error: "no" }, escalateStatus));
        return Promise.resolve(json({ ...session(), engine: undefined, mode: "remux", url: "/api/playback/sess1/2/master.m3u8" }));
      }
      return base(input, init);
    }));
    return () => { delete window.stremioOfflineApp; localStorage.removeItem("device-files"); vi.restoreAllMocks(); };
  });
  const video = () => host.querySelector<HTMLVideoElement>("video")!;
  const fail = async () => {
    Object.defineProperty(video(), "error", { configurable: true, get: () => ({ code: 4, message: "" }) });
    await act(async () => { video().dispatchEvent(new Event("error")); });
    await settle();
  };

  it("plays the address the app answers with and lets the file go at the end", async () => {
    await render({ startAtSeconds: 42 });
    await settle();
    expect(playbackPosts[0]!.capabilities).toMatchObject({ engine: { containers: ["mkv"] } });
    expect(asked).toEqual([{ open: { url: "/api/media/film", at: 42, sound: 0, sounds: session().audioTracks.length } }]);
    expect(video().getAttribute("src")).toBe(address);
    await act(async () => { root.render(null); });
    expect(asked.at(-1)).toEqual({ close: true });
  });

  it("does not ask for it when it is turned off here or the sound is being adjusted", async () => {
    localStorage.setItem("device-files", "0");
    await render();
    expect(playbackPosts[0]!.capabilities).not.toHaveProperty("engine");
    localStorage.removeItem("device-files");
    await act(async () => { root.render(null); });
    soundMock.captured = true;
    await render();
    expect(playbackPosts[1]!.capabilities).not.toHaveProperty("engine");
  });

  it("leaves the film to the server from the same place when the app cannot open it", async () => {
    open = () => Promise.reject(new Error("HLSVideoEngineError"));
    const play = vi.spyOn(HTMLMediaElement.prototype, "play");
    await render({ startAtSeconds: 42 });
    await settle();
    expect(play).toHaveBeenCalledTimes(1);
    play.mockRestore();
    expect(escalations).toEqual([expect.objectContaining({ time: 42, stalled: true })]);
    expect(video().getAttribute("src")).toBe("/api/playback/sess1/2/master.m3u8");
    expect(host.querySelector(".player-error")).toBeNull();
  });

  it("leaves a film that fails later to the server as well", async () => {
    await render();
    await settle();
    await act(async () => { video().currentTime = 300; video().dispatchEvent(new Event("playing", { bubbles: true })); video().dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    await fail();
    expect(escalations).toEqual([expect.objectContaining({ time: 300, stalled: true })]);
    expect(before.at(-1), "the source is free before the server opens it").toEqual({ close: true });
  });

  it("starts the film again on Play when the server could not take it over", async () => {
    escalateStatus = 500;
    await render();
    await settle();
    await fail();
    expect(host.querySelector(".player-error")).not.toBeNull();
    seekGone = true;
    await click(host.querySelector(".play-toggle")!);
    await settle();
    expect(playbackPosts).toHaveLength(2);
    expect(asked.filter((one) => one.open)).toHaveLength(2);
  });

  it("opens the file again after the app slept, and only once", async () => {
    await render();
    await settle();
    await act(async () => { video().currentTime = 300; video().dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    const seen = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    seen.mockReturnValue("visible");
    await fail();
    expect(escalations).toEqual([]);
    expect(asked.filter((one) => one.open).map((one) => one.open.at)).toEqual([0, 300]);
    await fail();
    expect(escalations).toHaveLength(1);
  });
});

describe("Player handing over to a television", () => {
  const title = { kind: "title", type: "movie", id: "tt1" } as const;
  let sent: Array<Record<string, unknown>>;
  /** Everything that reached the server for the hand-over, in order. */
  let order: string[];
  let result: string;
  const mount = async (over: Partial<Parameters<typeof Player>[0]> = {}, meanwhile?: () => Promise<void>) => {
    sent = [];
    order = [];
    const inner = globalThis.fetch as typeof fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/live/targets") return Promise.resolve(json({ targets: [{ id: "tv-1", name: "Living room", reachable: true, playing: null }] }));
      if (path === "/api/live") return new Promise<Response>(() => undefined);
      if (path === "/api/live/targets/tv-1/play") {
        order.push("play");
        sent.push(JSON.parse(String(init!.body)) as Record<string, unknown>);
        return Promise.resolve(json({ result }));
      }
      if (path === "/api/progress" && init?.method === "POST") order.push("progress");
      if (path === "/api/playback/sess1" && init?.method === "DELETE") order.push("stop");
      return inner(input, init);
    }));
    const onClose = vi.fn();
    const value = props({ stream: addonRow({ stableKey: "cinema-4k" }), progressKey: "movie:tt1", tvTitle: title, onClose, ...over });
    await act(async () => { root.render(<LiveTvProvider account="owner" enabled><Player {...value}/></LiveTvProvider>); });
    await settle();
    const video = host.querySelector<HTMLVideoElement>("video")!;
    await act(async () => {
      video.currentTime = 42;
      video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
    });
    order = [];
    await meanwhile?.();
    await click(host.querySelector(".player-tv-toggle")!);
    await settle();
    if (meanwhile) return { onClose, video };
    await click(document.querySelector(".live-tv-row")!);
    await settle();
    return { onClose, video };
  };
  afterEach(() => localStorage.removeItem("live-remote"));

  it("saves the position and lets go of the source before the television opens it", async () => {
    result = "accepted";
    const { onClose } = await mount();
    expect(order.slice(0, 3)).toEqual(["progress", "stop", "play"]);
    expect(sent[0]).toMatchObject({ title, source: "cinema-4k", position: 42 });
    // This source has no subtitles; nobody turned them off, so the television looks for its own.
    expect(sent[0]).not.toHaveProperty("subtitle");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("does not start here again when a seek lands while a television is being chosen", async () => {
    sessionShape = { mode: "transcode" };
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation((type: string) => /mpegurl/i.test(type) ? "maybe" : "");
    let release!: () => void;
    let play!: ReturnType<typeof vi.spyOn>;
    await mount({}, async () => {
      vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
      heldSeek = new Promise<void>((resolve) => { release = resolve; });
      await pressArrow(989);
      await waitUntil(() => seekRequests.length === 1);
      play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    });
    heldSeek = null;
    await act(async () => { release(); });
    await settle();
    expect(play).not.toHaveBeenCalled();
    expect(host.querySelector(".play-toggle")!.getAttribute("aria-label")).toBe("Play");
  });

  it("tells the television to show no subtitles when the viewer turned them off", async () => {
    result = "accepted";
    await mount({ subtitleLanguage: null as never });
    expect(sent[0]).toMatchObject({ subtitle: null });
  });

  it("stays paused where it was when the television refuses, and Play goes on from there", async () => {
    result = "refused";
    const { onClose, video } = await mount();
    seekGone = true;
    expect(document.querySelector(".login-error")?.textContent).toContain("Living room");
    await click(document.querySelector('.live-tv-card [aria-label="Close"]')!);
    expect(onClose).not.toHaveBeenCalled();
    expect(playbackPosts).toHaveLength(1);
    Object.defineProperty(video, "paused", { configurable: true, get: () => true });
    await click(host.querySelector(".play-toggle")!);
    await settle();
    expect(playbackPosts).toHaveLength(2);
    expect(playbackPosts[1]!.time).toBeCloseTo(42, 1);
  });
});

describe("Player handing a film to AirPlay", () => {
  type Film = {
    saved: string | null;
    source: Record<string, unknown> | null;
    position: number;
    duration: number;
    playing: boolean;
    sound: number;
    subtitle: string | null;
    texts?: { wanted: string | null; delay: number; list: Array<Record<string, unknown>> };
    title: string;
    line: string;
    poster: string | null;
    progress: Record<string, unknown> | null;
  };
  let films: Film[];
  let sent: Array<Record<string, unknown>>;
  let reply: (answer: unknown) => void;
  let refused: boolean;
  const deferred = () => {
    let resolve!: (answer: unknown) => void;
    const promise = new Promise<unknown>((done) => { resolve = done; });
    return { promise, resolve };
  };
  const answer = async (value: unknown) => {
    await act(async () => { reply(value); await Promise.resolve(); });
    await settle();
  };
  const mount = async (over: Partial<Parameters<typeof Player>[0]> = {}, television = false) => {
    const value = props({ progressKey: "movie:tt1", ...over });
    await act(async () => {
      root.render(<LiveTvProvider account="owner" enabled={television}><Player {...value}/></LiveTvProvider>);
    });
    await settle();
    return value;
  };
  const at = async (seconds: number) => {
    const video = host.querySelector<HTMLVideoElement>("video")!;
    await act(async () => {
      video.currentTime = seconds;
      video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
    });
  };
  const airPlayApp = (onFilm?: (film: Film) => Promise<unknown>) => {
    films = [];
    const postMessage = vi.fn((message: Record<string, unknown>) => {
      if ("ask" in message) return Promise.resolve({ on: true });
      if ("allow" in message) return Promise.resolve({ on: message.allow });
      const film = message.film as Film;
      films.push(film);
      if (onFilm) return onFilm(film);
      const next = deferred();
      reply = next.resolve;
      return next.promise;
    });
    vi.stubGlobal("webkit", { messageHandlers: { stremioAirPlay: { postMessage } } });
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue("StremioOfflinePhone/1");
    window.stremioOfflineApp = { airPlay: true };
    return postMessage;
  };
  afterEach(() => { delete window.stremioOfflineApp; });

  it("shows no AirPlay button in a browser without a television", async () => {
    await mount();
    expect(host.querySelector(".player-tv-toggle")).toBeNull();
  });

  it("hands a saved film over in one tap, without deleting its playback", async () => {
    const play = vi.spyOn(HTMLMediaElement.prototype, "play");
    airPlayApp();
    sessionShape = {
      id: "--this-device--pocket-film",
      audioTracks: [{ index: 0, codec: "aac", language: "en" }, { index: 1, codec: "aac", language: "cs" }],
      audioTrack: 0,
    };
    await mount({
      stream: ownFile({ localPath: "--this-device--/Films/One.mkv", sourceId: "--this-device--/Films/One.mkv", addonKey: "local" }),
      progressKey: "file:--this-device--/Films/One.mkv",
      progressPoster: "/one.jpg",
      progressAddonKey: "local",
    });
    await at(42);
    await click(host.querySelector(".player-tv-toggle")!);
    expect(document.querySelector(".live-tv-card")).toBeNull();
    expect(films).toEqual([{
      saved: "--this-device--pocket-film",
      source: null,
      position: 42,
      duration: 3600,
      playing: true,
      sound: 0,
      subtitle: null,
      title: "One",
      line: "",
      poster: "/one.jpg",
      progress: {
        key: "file:--this-device--/Films/One.mkv",
        path: "--this-device--/Films/One.mkv",
        poster: "/one.jpg",
        addonKey: "local",
      },
    }]);
    expect(vi.mocked(fetch).mock.calls.some(([input, init]) =>
      String(input).includes("/api/playback/") && init?.method === "DELETE")).toBe(false);
    play.mockClear();
    await answer({ position: 120, playing: true, sound: 1, ended: false });
    expect(host.querySelector("video")!.currentTime).toBe(120);
    expect(play).toHaveBeenCalled();
    await openSettings();
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="Audio track"]')!.value).toBe("1");
  });

  it("names an embedded add-on subtitle for a saved film and omits shuffled progress", async () => {
    airPlayApp();
    sessionShape = { id: "--this-device--pocket-film" };
    await mount({
      stream: ownFile({ localPath: "--this-device--/Films/One.mkv" }),
      subtitles: [{ subtitleId: "embedded-cs", lang: "cs", embedded: true }],
      subtitleLanguage: "cs",
      shuffle: true,
    });
    await at(42);
    await openSettings();
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>('select[aria-label="Subtitles"]')!;
      select.value = "addon:0";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    await click(host.querySelector(".player-tv-toggle")!);
    expect(films[0]).toMatchObject({ subtitle: "cs", progress: null });
  });

  it("puts the AirPlay row in the television dialog and hands the film over from it", async () => {
    airPlayApp();
    const inner = globalThis.fetch as typeof fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/live/targets") return Promise.resolve(json({ targets: [{ id: "tv-1", name: "Living room", reachable: true, playing: null }] }));
      if (path === "/api/live") return new Promise<Response>(() => undefined);
      return inner(input, init);
    }));
    await mount({ stream: addonRow({ stableKey: "cinema" }), tvTitle: { kind: "title", type: "movie", id: "tt1" } }, true);
    await at(42);
    await click(host.querySelector(".player-tv-toggle")!);
    const row = [...document.querySelectorAll<HTMLButtonElement>(".live-tv-row")]
      .find((button) => button.textContent?.includes("Another television over AirPlay"));
    expect(row).toBeDefined();
    await click(row!);
    expect(films[0]).toMatchObject({ position: 42, playing: true, source: { sourceId: "addon-1", stableKey: "cinema" } });
  });

  it("releases a library film, looks up its fresh id and resumes there through Play", async () => {
    airPlayApp();
    const order: string[] = [];
    const inner = globalThis.fetch as typeof fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/library/source" && init?.method === "POST") {
        order.push("source");
        return Promise.resolve(json(ownFile({ sourceId: "fresh-library-id" })));
      }
      if (path === "/api/playback/sess1" && init?.method === "DELETE") order.push("stop");
      return inner(input, init);
    }));
    await mount({ stream: ownFile() });
    await at(42);
    await click(host.querySelector(".player-tv-toggle")!);
    expect(order).toEqual(["stop", "source"]);
    expect(films[0]).toMatchObject({
      saved: null,
      source: { sourceId: "fresh-library-id", kind: "library", localPath: "Films/One.mkv" },
    });
    await answer({ position: 200, playing: false, sound: 0, ended: false });
    seekGone = true;
    await click(host.querySelector(".play-toggle")!);
    await settle();
    expect(playbackPosts.at(-1)).toMatchObject({ time: 200 });
  });

  it("stays paused and usable after a refusal", async () => {
    airPlayApp(async () => { throw new Error("refused"); });
    const play = vi.spyOn(HTMLMediaElement.prototype, "play");
    sessionShape = { id: "--this-device--pocket-film" };
    await mount({ stream: ownFile({ localPath: "--this-device--/Films/One.mkv" }) });
    await at(42);
    await click(host.querySelector(".player-tv-toggle")!);
    expect(host.querySelector(".player-error")?.textContent).toContain(en["airplay.failed"]);
    expect(host.querySelector(".play-toggle")?.getAttribute("aria-label")).toBe("Play");
    play.mockClear();
    await click(host.querySelector(".play-toggle")!);
    expect(play).toHaveBeenCalled();
  });

  it("closes on a finished film without writing the old place again", async () => {
    airPlayApp();
    const onClose = vi.fn();
    sessionShape = { id: "--this-device--pocket-film" };
    await mount({ stream: ownFile({ localPath: "--this-device--/Films/One.mkv" }), onClose });
    await at(42);
    await click(host.querySelector(".player-tv-toggle")!);
    expect(films).toHaveLength(1);
    progressPosts = [];
    await answer({ position: 3500, playing: false, sound: 0, ended: true });
    expect(onClose).toHaveBeenCalledOnce();
    expect(progressPosts).toEqual([]);
  });

  it("names what the place is kept under even in the first seconds", async () => {
    airPlayApp();
    sessionShape = { id: "--this-device--pocket-film" };
    await mount({ stream: ownFile({ localPath: "--this-device--/Films/One.mkv" }) });
    await at(2);
    await click(host.querySelector(".player-tv-toggle")!);
    expect(films[0]).toMatchObject({ position: 2, progress: { key: "movie:tt1" } });
  });

  it("tells the page behind it that the television saved a place", async () => {
    airPlayApp();
    const onProgressSaved = vi.fn();
    sessionShape = { id: "--this-device--pocket-film" };
    await mount({ stream: ownFile({ localPath: "--this-device--/Films/One.mkv" }), onProgressSaved });
    await at(42);
    await click(host.querySelector(".player-tv-toggle")!);
    onProgressSaved.mockClear();
    await answer({ position: 3500, playing: false, sound: 0, ended: true });
    expect(onProgressSaved).toHaveBeenCalledWith("movie:tt1");
  });

  it("goes on with the sound chosen on the television", async () => {
    airPlayApp();
    sessionShape = {
      audioTracks: [{ index: 0, codec: "aac", language: "en" }, { index: 1, codec: "aac", language: "cs" }],
      audioTrack: 0,
    };
    await mount({ stream: addonRow({ stableKey: "cinema" }) });
    await at(42);
    await click(host.querySelector(".player-tv-toggle")!);
    seekGone = true;
    const starts = playbackPosts.length;
    await answer({ position: 200, playing: true, sound: 1, ended: false });
    await settle();
    expect(playbackPosts.length).toBeGreaterThan(starts);
    expect(playbackPosts.at(-1)).toMatchObject({ time: 200, audioTrack: 1, audioLanguage: "cs" });
  });

  it("offers the subtitles of a server film and goes on with the one chosen on the television", async () => {
    airPlayApp();
    sessionShape = {
      subtitleTracks: [{ index: 0, codec: "subrip", language: "cs" }, { index: 1, codec: "subrip", language: "en" }],
      subtitleTrack: 0,
    };
    await mount({ stream: addonRow({ stableKey: "cinema" }), subtitleMenuPreferredOnly: false });
    await at(42);
    await click(host.querySelector(".player-tv-toggle")!);
    expect(films[0]!.texts).toMatchObject({ wanted: "embedded:0", delay: 0 });
    expect(films[0]!.texts!.list.filter((one) => "embedded" in one)).toMatchObject([
      { id: "embedded:0", embedded: 0, language: "cs" }, { id: "embedded:1", embedded: 1, language: "en" },
    ]);
    seekGone = true;
    await answer({ position: 200, playing: true, sound: 0, ended: false, subtitle: "embedded:1" });
    await settle();
    expect(playbackPosts.at(-1)).toMatchObject({ time: 200, subtitleTrack: 1, subtitleLanguage: "en" });
  });

  it("takes back a subtitle by its number, past the picture ones that are not in the list", async () => {
    airPlayApp();
    sessionShape = {
      subtitleTracks: [{ index: 1, codec: "subrip", language: "cs" }, { index: 2, codec: "subrip", language: "en" }, { index: 4, codec: "subrip" }],
      subtitleTrack: 1,
    };
    await mount({ stream: addonRow({ stableKey: "cinema" }), subtitleMenuPreferredOnly: false });
    await at(42);
    await click(host.querySelector(".player-tv-toggle")!);
    seekGone = true;
    await answer({ position: 200, playing: true, sound: 0, ended: false, subtitle: "embedded:2" });
    await settle();
    expect(playbackPosts.at(-1)).toMatchObject({ time: 200, subtitleTrack: 2, subtitleLanguage: "en" });
  });

  it("does not take a subtitle without a language for none", async () => {
    airPlayApp();
    sessionShape = { subtitleTracks: [{ index: 1, codec: "subrip", language: "cs" }, { index: 4, codec: "subrip" }], subtitleTrack: 1 };
    await mount({ stream: addonRow({ stableKey: "cinema" }), subtitleMenuPreferredOnly: false });
    await at(42);
    await click(host.querySelector(".player-tv-toggle")!);
    seekGone = true;
    await answer({ position: 200, playing: true, sound: 0, ended: false, subtitle: "embedded:4" });
    await settle();
    expect(playbackPosts.at(-1)).toMatchObject({ time: 200, subtitleTrack: 4 });
    expect(playbackPosts.at(-1)!.subtitleLanguage).not.toBeNull();
  });

  it("keeps the subtitles as they were when the app says nothing about them", async () => {
    airPlayApp();
    sessionShape = { subtitleTracks: [{ index: 0, codec: "subrip", language: "cs" }], subtitleTrack: 0 };
    await mount({ stream: addonRow({ stableKey: "cinema" }) });
    await at(42);
    await click(host.querySelector(".player-tv-toggle")!);
    seekGone = true;
    await answer({ position: 200, playing: true, sound: 0, ended: false });
    await settle();
    expect(playbackPosts.at(-1)).toMatchObject({ time: 200, subtitleTrack: 0 });
  });

  it("shows no loading over a film that came back paused", async () => {
    airPlayApp();
    sessionShape = {
      id: "--this-device--pocket-film",
      audioTracks: [{ index: 0, codec: "aac", language: "en" }, { index: 1, codec: "aac", language: "cs" }],
      audioTrack: 0,
    };
    await mount({ stream: ownFile({ localPath: "--this-device--/Films/One.mkv" }) });
    await at(42);
    const video = host.querySelector<HTMLVideoElement>("video")!;
    const stall = async () => {
      await act(async () => { video.dispatchEvent(new Event("waiting")); });
      await act(async () => { await new Promise((done) => setTimeout(done, 450)); });
    };
    await stall();
    expect(host.querySelector(".player-buffer")).not.toBeNull();
    await click(host.querySelector(".player-tv-toggle")!);
    await answer({ position: 200, playing: false, sound: 1, ended: false });
    expect(host.querySelector(".player-buffer")).toBeNull();
    // Another sound makes the phone fill its buffer again, and a paused film never says it plays.
    await stall();
    expect(host.querySelector(".player-buffer")).toBeNull();
  });

  it("does not stop a returned film by a sleep timer that ran out meanwhile", async () => {
    airPlayApp();
    sessionShape = { id: "--this-device--pocket-film" };
    await mount({ stream: ownFile({ localPath: "--this-device--/Films/One.mkv" }) });
    await at(42);
    await openSettings();
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Sleep timer"]')!;
    const timed = [...select.options].find((option) => option.value !== "off" && option.value !== "end" && option.value !== "")!;
    await act(async () => { select.value = timed.value; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await click(host.querySelector(".player-tv-toggle")!);
    const real = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real + 5 * 3_600_000);
    await act(async () => { await new Promise((done) => setTimeout(done, 1_200)); });
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause");
    await answer({ position: 200, playing: true, sound: 0, ended: false });
    pause.mockClear();
    await act(async () => { await new Promise((done) => setTimeout(done, 1_200)); });
    expect(pause).not.toHaveBeenCalled();
    clock.mockRestore();
  });

  it("drops a move still waiting for the server when the film goes to the television", async () => {
    airPlayApp();
    sessionShape = { mode: "remux", url: "/api/playback/sess1/1/master.m3u8" };
    await mount({ stream: addonRow({ stableKey: "cinema" }) });
    await at(500);
    let refuse!: (value: Response) => void;
    const inner = globalThis.fetch as typeof fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("/api/playback/sess1/seek")) return new Promise<Response>((done) => { refuse = done; });
      return inner(input, init);
    }));
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    await settle();
    expect(refuse).toBeDefined();
    await click(host.querySelector(".player-tv-toggle")!);
    expect(films).toHaveLength(1);
    const starts = playbackPosts.length;
    await act(async () => { refuse(json({ error: "gone", code: "RESOURCE_NOT_FOUND", messageKey: "err.playbackSessionGone" }, 404)); });
    await settle();
    expect(playbackPosts).toHaveLength(starts);
  });

  it("starts no next episode while the film is on the television", async () => {
    airPlayApp();
    const onNext = vi.fn(async () => true);
    sessionShape = { id: "--this-device--pocket-film" };
    await mount({ stream: ownFile({ localPath: "--this-device--/Films/One.mkv" }), onNext, autoNext: true, upNextAt: "sec30" });
    await act(async () => { host.querySelector("video")!.dispatchEvent(new Event("play", { bubbles: true })); });
    await at(3575);
    expect(host.querySelector(".player-up-next")).not.toBeNull();
    await click(host.querySelector(".player-tv-toggle")!);
    expect(host.querySelector(".player-up-next")).toBeNull();
    const real = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real + 10_000);
    await act(async () => { await new Promise((done) => setTimeout(done, 500)); });
    clock.mockRestore();
    expect(onNext).not.toHaveBeenCalled();
  });

  it("leaves another film alone when the dialog was opened over the one before it", async () => {
    airPlayApp();
    const inner = globalThis.fetch as typeof fetch;
    const stopped: string[] = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input), "http://localhost").pathname;
      if (path === "/api/live/targets") return Promise.resolve(json({ targets: [{ id: "tv-1", name: "Living room", reachable: true, playing: null }] }));
      if (path === "/api/live") return new Promise<Response>(() => undefined);
      return inner(input, init);
    }));
    const value = await mount({ stream: addonRow({ stableKey: "cinema" }), tvTitle: { kind: "title", type: "movie", id: "tt1" } }, true);
    await at(42);
    await click(host.querySelector(".player-tv-toggle")!);
    await act(async () => {
      root.render(<LiveTvProvider account="owner" enabled><Player {...value} stream={addonRow({ stableKey: "other", sourceId: "addon-2" })}/></LiveTvProvider>);
    });
    await settle();
    const before = vi.mocked(fetch).mock.calls.length;
    await click([...document.querySelectorAll<HTMLButtonElement>(".live-tv-row")]
      .find((button) => button.textContent?.includes("Another television over AirPlay"))!);
    for (const [input, init] of vi.mocked(fetch).mock.calls.slice(before)) if (init?.method === "DELETE") stopped.push(String(input));
    expect(stopped).toEqual([]);
    expect(films).toHaveLength(0);
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockClear();
    await click(host.querySelector(".play-toggle")!);
    expect(play).toHaveBeenCalled();
  });

  it("ends its own report to a media server and begins another after the return", async () => {
    airPlayApp();
    await mount({ stream: addonRow({ remoteItem: { libraryId: "rlib_a", itemId: "1", mediaSourceId: "ms1", progressKey: "k" } } as never) });
    await at(42);
    const first = playbackReports[0]!.playId;
    await click(host.querySelector(".player-tv-toggle")!);
    expect(playbackReports.at(-1)).toMatchObject({ event: "stop", playId: first, position: 42 });
    const told = playbackReports.length;
    await answer({ position: 200, playing: false, sound: 0, ended: false });
    expect(playbackReports).toHaveLength(told + 1);
    expect(playbackReports.at(-1)).toMatchObject({ event: "start", position: 200 });
    expect(playbackReports.at(-1)!.playId).not.toBe(first);
  });

  it("plays a returned film on although its sleep timer comes late", async () => {
    airPlayApp();
    sessionShape = { id: "--this-device--pocket-film" };
    await mount({ stream: ownFile({ localPath: "--this-device--/Films/One.mkv" }) });
    await at(42);
    await openSettings();
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Sleep timer"]')!;
    const timed = [...select.options].find((option) => option.value !== "off" && option.value !== "end" && option.value !== "")!;
    await act(async () => { select.value = timed.value; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await click(host.querySelector(".player-tv-toggle")!);
    const real = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => real + 5 * 3_600_000);
    // The page slept with the phone: the answer is there before the timer's next look.
    await answer({ position: 200, playing: true, sound: 0, ended: false });
    await act(async () => { await new Promise((done) => setTimeout(done, 1_200)); });
    clock.mockRestore();
    expect(host.textContent).not.toContain("The sleep timer paused playback.");
  });

  it("stops the film when the phone's own controls start it meanwhile", async () => {
    airPlayApp();
    await mount({ stream: ownFile() });
    await at(42);
    await click(host.querySelector(".player-tv-toggle")!);
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockClear();
    const starts = playbackPosts.length;
    await act(async () => { host.querySelector("video")!.dispatchEvent(new Event("play", { bubbles: true })); });
    await settle();
    expect(pause).toHaveBeenCalled();
    expect(playbackPosts).toHaveLength(starts);
  });

  it("ignores Play and saves nothing while out, including after unmount", async () => {
    airPlayApp();
    const play = vi.spyOn(HTMLMediaElement.prototype, "play");
    const onClose = vi.fn();
    sessionShape = { id: "--this-device--pocket-film" };
    await mount({ stream: ownFile({ localPath: "--this-device--/Films/One.mkv" }), onClose });
    await at(42);
    await click(host.querySelector(".player-tv-toggle")!);
    progressPosts = [];
    play.mockClear();
    await click(host.querySelector(".play-toggle")!);
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true }));
    });
    expect(play).not.toHaveBeenCalled();
    act(() => root.unmount());
    await settle();
    expect(progressPosts).toEqual([]);
    await answer({ position: 900, playing: true, sound: 0, ended: false });
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("Player chapters, segments and next episode", () => {
  const videoAt = async (seconds: number) => {
    const video = host.querySelector<HTMLVideoElement>("video")!;
    await act(async () => {
      video.currentTime = seconds;
      video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
    });
    await flush();
    return video;
  };

  const startPlaying = async () => {
    await act(async () => { host.querySelector("video")!.dispatchEvent(new Event("play")); });
    await flush();
  };

  it("shows the playing badges", async () => {
    sessionShape = {
      playing: { resolution: 2160, hdr: "dolbyVision", audioCodec: "eac3", audioChannels: 6 },
    };
    await render();
    expect([...host.querySelectorAll(".player-badges i")].map((node) => node.textContent))
      .toEqual(["4K", "Dolby Vision", "E-AC-3 5.1"]);
  });

  it("marks chapters, names the current one and seeks from the chapter list", async () => {
    sessionShape = {
      chapters: [
        { start: 0, end: 600, title: "Opening" },
        { start: 600, end: 1800 },
        { start: 1800, end: 3600, title: "Finale" },
      ],
    };
    await render();
    expect(host.querySelectorAll(".timeline-chapter")).toHaveLength(2);
    const video = await videoAt(700);
    expect(host.querySelector(".player-chapter")?.textContent).toBe("Chapter 2");
    await openSettings();
    // The settings name the current chapter; the list is a page of its own.
    expect(host.querySelector(".player-chapters")).toBeNull();
    const row = host.querySelector<HTMLButtonElement>(".player-settings-row")!;
    expect(row.textContent).toContain("Chapter 2");
    await click(row);
    const chapters = [...host.querySelectorAll<HTMLButtonElement>(".player-chapters button")];
    expect(chapters).toHaveLength(3);
    expect(chapters[1]!.getAttribute("aria-current")).toBe("true");
    expect(host.querySelector('select[aria-label="Speed"]')).toBeNull();
    const finale = chapters.find((button) => button.textContent?.includes("Finale"))!;
    await click(finale);
    expect(video.currentTime).toBe(1800);
  });

  it("goes back from the chapter page to the settings, by its button and by Escape", async () => {
    sessionShape = {
      chapters: [{ start: 0, end: 600, title: "Opening" }, { start: 600, end: 3600, title: "Finale" }],
    };
    await render();
    await openSettings();
    await click(host.querySelector<HTMLButtonElement>(".player-settings-row")!);
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Back to playback settings");
    await click(host.querySelector<HTMLButtonElement>('button[aria-label="Back to playback settings"]')!);
    expect(document.activeElement).toBe(host.querySelector(".player-settings-row"));
    expect(host.querySelector(".player-chapters")).toBeNull();
    expect(host.querySelector('select[aria-label="Speed"]')).not.toBeNull();

    await click(host.querySelector<HTMLButtonElement>(".player-settings-row")!);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(host.querySelector("#player-settings")).not.toBeNull();
    expect(host.querySelector('select[aria-label="Speed"]')).not.toBeNull();

    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(host.querySelector("#player-settings")).toBeNull();

    // Opened again, the panel starts on the settings, not on the page it was left on.
    await click(host.querySelector<HTMLButtonElement>(".player-settings-toggle")!);
    await click(host.querySelector<HTMLButtonElement>(".player-settings-row")!);
    await click(host.querySelector<HTMLButtonElement>(".player-settings-toggle")!);
    await click(host.querySelector<HTMLButtonElement>(".player-settings-toggle")!);
    expect(host.querySelector(".player-chapters")).toBeNull();
  });

  it("shows when the film ends and moves the finish time with the clock while paused", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 10, 19, 21, 0));
    try {
      const value = props();
      await act(async () => {
        root.render(<ChildModeProvider child={false} catalogue><Player {...value}/></ChildModeProvider>);
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      const video = host.querySelector<HTMLVideoElement>("video")!;
      await act(async () => {
        video.currentTime = 600;
        video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
      });
      expect(host.querySelector(".player-ends-at")?.textContent).toBe("Ends at 21:50");

      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(host.querySelector(".player-ends-at")?.textContent).toBe("Ends at 21:51");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the time of day in the head and moves it on the minute while paused", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 10, 19, 21, 0, 30));
    try {
      const value = props();
      await act(async () => {
        root.render(<ChildModeProvider child={false} catalogue><Player {...value}/></ChildModeProvider>);
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      expect(host.querySelector(".player-head .player-clock")?.textContent).toBe("21:00");
      await act(async () => { vi.advanceTimersByTime(30_000); });
      expect(host.querySelector(".player-head .player-clock")?.textContent).toBe("21:01");
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the real minute when a hidden page comes back, before the held-back tick", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 10, 19, 21, 0, 30));
    try {
      const value = props();
      await act(async () => {
        root.render(<ChildModeProvider child={false} catalogue><Player {...value}/></ChildModeProvider>);
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(host.querySelector(".player-head .player-clock")?.textContent).toBe("21:00");

      // The page slept: the clock moved on but no timeout ran.
      vi.setSystemTime(new Date(2026, 10, 19, 21, 7, 10));
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
      expect(host.querySelector(".player-head .player-clock")?.textContent).toBe("21:07");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the finish time steady while playback moves within a minute", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date(2026, 10, 19, 21, 0));
    try {
      const value = props();
      await act(async () => {
        root.render(<ChildModeProvider child={false} catalogue><Player {...value}/></ChildModeProvider>);
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });

      const video = host.querySelector<HTMLVideoElement>("video")!;
      await act(async () => {
        video.currentTime = 600;
        video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
      });
      expect(host.querySelector(".player-ends-at")?.textContent).toBe("Ends at 21:50");

      // 50 s later the film is 50 s further on: the end has not moved.
      vi.setSystemTime(new Date(2026, 10, 19, 21, 0, 50));
      await act(async () => {
        video.currentTime = 650;
        video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
      });
      expect(host.querySelector(".player-ends-at")?.textContent).toBe("Ends at 21:50");
    } finally {
      vi.useRealTimers();
    }
  });

  it("hides chapter UI when the session has fewer than two chapters", async () => {
    sessionShape = { chapters: [{ start: 0, end: 3600, title: "Only" }] };
    await render();
    await videoAt(700);
    expect(host.querySelector(".timeline-chapter")).toBeNull();
    expect(host.querySelector(".player-chapter")).toBeNull();
    await openSettings();
    expect(host.querySelector(".player-chapters")).toBeNull();
  });

  it("asks for segments once for an IMDb stream and never for a file key", async () => {
    introAnswer = { intro: { start: 5, end: 60 } };
    await render({ progressKey: "series:tt0903747:1:2" });
    expect(introRequests).toEqual(["/api/intro-segments?imdb=tt0903747&season=1&episode=2"]);
    await videoAt(10);
    expect(introRequests).toHaveLength(1);
    await rerender({ stream: addonRow(), progressKey: "file:Films/a.mkv" });
    await videoAt(10);
    expect(introRequests).toHaveLength(1);
  });

  it("asks for a library file's segments under the title it is bound to", async () => {
    introAnswer = { intro: { start: 0, end: 30 } };
    await render({ progressKey: "file:Series/South Park/S20E01.mkv", catalogueKey: "series:tt0121955:20:1" });
    expect(introRequests).toEqual(["/api/intro-segments?imdb=tt0121955&season=20&episode=1"]);
    await videoAt(10);
    expect(host.querySelector(".player-skip")?.textContent).toBe("Skip intro");
  });

  it("marks the intro and the credits on the timeline", async () => {
    introAnswer = { intro: { start: 0, end: 360 }, outro: { start: 3240, end: 3600 } };
    await render({ progressKey: "series:tt0096697:1:8" });
    await videoAt(10);
    const marks = [...host.querySelectorAll<HTMLElement>(".timeline-segment")];
    expect(marks.map((mark) => [mark.dataset.kind, mark.style.left, mark.style.width]))
      .toEqual([["intro", "0%", "10%"], ["outro", "90%", "10%"]]);
  });

  it("ignores credits timed on another cut that fall mid-film", async () => {
    introAnswer = { outro: { start: 1800, end: 1900 } };
    await render({ progressKey: "movie:tt0172495" });
    await videoAt(1810);
    expect(host.querySelector(".timeline-segment")).toBeNull();
    expect(host.querySelector(".player-skip")).toBeNull();
  });

  it("offers a skip button that seeks past the intro", async () => {
    introAnswer = { intro: { start: 5, end: 60 } };
    await render({ progressKey: "movie:tt0903747" });
    const video = await videoAt(10);
    const skip = host.querySelector<HTMLButtonElement>(".player-skip");
    expect(skip?.textContent).toBe("Skip intro");
    await click(skip!);
    expect(video.currentTime).toBe(60);
  });

  it("auto-skips an intro once when playback enters it", async () => {
    introAnswer = { intro: { start: 5, end: 60 } };
    await render({ progressKey: "movie:tt0903747", skipSegmentsAuto: true });
    await startPlaying();
    await videoAt(4);
    const video = await videoAt(6);
    expect(video.currentTime).toBe(60);
    await act(async () => {
      video.currentTime = 30;
      video.dispatchEvent(new Event("seeking"));
      video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
    });
    await flush();
    expect(video.currentTime).toBe(30);
  });

  it("offers the next episode at the configured point and respects dismissal", async () => {
    await render({
      onNext: vi.fn(async () => true),
      autoNext: true,
      upNextAt: "sec60",
    });
    await startPlaying();
    await videoAt(3539);
    expect(host.querySelector(".player-up-next")).toBeNull();
    await videoAt(3541);
    let card = host.querySelector<HTMLElement>(".player-up-next");
    expect(card).not.toBeNull();
    await click(card!.querySelectorAll("button")[1]!);
    expect(host.querySelector(".player-up-next")).toBeNull();
    await videoAt(3550);
    expect(host.querySelector(".player-up-next")).toBeNull();
    await videoAt(3500);
    await videoAt(3545);
    card = host.querySelector<HTMLElement>(".player-up-next");
    expect(card).not.toBeNull();
  });

  const endVideo = async () => { await act(async () => {
    host.querySelector("video")!.dispatchEvent(new Event("ended"));
  }); await flush(); };

  it("closes at the end of a film even when another file sits beside it", async () => {
    const value = await render({ onNext: vi.fn(async () => true), autoNext: false });
    await startPlaying();
    await endVideo();
    expect(value.onClose).toHaveBeenCalledTimes(1);
    expect(value.onNext).not.toHaveBeenCalled();
  });

  it("says a file is cut short instead of closing on it as watched", async () => {
    const value = await render({ progressKey: "movie:tt0172495", onNext: vi.fn(async () => true), autoNext: true, upNextAt: "end" });
    await startPlaying();
    const video = await videoAt(120);
    Object.defineProperty(video, "duration", { configurable: true, get: () => 3600 });
    Object.defineProperty(video, "ended", { configurable: true, get: () => true });
    await videoAt(3600);
    await endVideo();
    expect(value.onClose).not.toHaveBeenCalled();
    expect(host.querySelector(".player-up-next")).toBeNull();
    expect(host.querySelector(".player-error")?.textContent).toContain("The source stopped sending the film before its end.");
    await rerender({ open: false, progressKey: "movie:tt0172495" });
    expect(progressPosts.at(-1)).toMatchObject({ position: 120 });
    expect(progressPosts.every((post) => (post as { position: number }).position < 3000)).toBe(true);
  });

  it("closes at the end when nothing follows", async () => {
    const value = await render({});
    await startPlaying();
    await endVideo();
    expect(value.onClose).toHaveBeenCalledTimes(1);
  });

  it("offers the next episode at the end instead of closing", async () => {
    const value = await render({ onNext: vi.fn(async () => true), autoNext: true, upNextAt: "end" });
    await startPlaying();
    await endVideo();
    expect(host.querySelector(".player-up-next")).not.toBeNull();
    expect(value.onClose).not.toHaveBeenCalled();
  });

  it("tells the viewer when the next episode could not be started", async () => {
    const onNext = vi.fn(async () => false);
    await render({ onNext, autoNext: true, upNextAt: "end" });
    await startPlaying();
    await endVideo();

    await click(host.querySelector(".player-up-next button.primary")!);

    expect(onNext).toHaveBeenCalledTimes(1);
    expect(host.querySelector(".player-error")?.textContent).toBe("No other source is available for this title.");
    expect(clientLogs).toContainEqual(expect.objectContaining({
      level: "WARN", message: "The next episode could not be started",
    }));
  });

  it("keeps the end setting for onEnded only", async () => {
    await render({ onNext: vi.fn(async () => true), autoNext: true, upNextAt: "end" });
    await startPlaying();
    await videoAt(3599);
    expect(host.querySelector(".player-up-next")).toBeNull();
  });

  describe("Sleep timer", () => {
    let paused = false;
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      vi.setSystemTime(0);
      paused = false;
      vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(() => paused);
      vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
      vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => { paused = true; });
    });
    afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
    /** Starting a source stops the element first, so it plays only from here on. */
    const playing = async () => { paused = false; await startPlaying(); };
    const setTimer = async (value: string) => {
      await openSettings();
      const select = host.querySelector<HTMLSelectElement>('select[aria-label="Sleep timer"]')!;
      await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
      await flush();
    };
    const pass = async (ms: number) => { await act(async () => { vi.advanceTimersByTime(ms); }); await flush(); };

    it("pauses at its time, says so and is over", async () => {
      await render();
      await playing();
      await setTimer("15");
      expect(host.querySelector(".player-sleep")?.textContent).toContain("Pauses at");
      await pass(15 * 60_000 - 1_000);
      expect(paused).toBe(false);
      await pass(2_000);
      expect(paused).toBe(true);
      expect(host.textContent).toContain("The sleep timer paused playback.");
      expect(host.querySelector(".player-sleep")).toBeNull();
      await playing();
      await pass(60_000);
      expect(paused).toBe(false);
      expect(host.textContent).not.toContain("The sleep timer paused playback.");
    });

    it("does not stop a film resumed long after the time ran out on a pause", async () => {
      await render();
      await playing();
      await setTimer("15");
      expect(paused).toBe(false);
      await click(host.querySelector(".play-toggle")!);
      expect(paused).toBe(true);
      await pass(16 * 60_000);
      expect(host.querySelector(".player-sleep")).toBeNull();
      expect(host.textContent).not.toContain("The sleep timer paused playback.");
    });

    it("stays on for the next episode", async () => {
      const common = { onNext: vi.fn(async () => true), autoNext: true, upNextAt: "end" as const };
      await render(common);
      await playing();
      await setTimer("15");
      await rerender({ ...common, stream: addonRow({ sourceId: "addon-2" }) });
      await playing();
      expect(paused).toBe(false);
      await pass(16 * 60_000);
      expect(paused).toBe(true);
    });

    const converted = () => {
      hlsMock.enabled = true;
      sessionShape = {
        mode: "remux", url: "/api/playback/sess1/index.m3u8", playlist: true,
        audioTracks: [{ index: 0, codec: "aac", channels: 2, language: "cs" }, { index: 1, codec: "aac", channels: 2, language: "en" }],
      };
      return vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async () => { paused = false; });
    };
    const manifestArrives = async () => {
      await act(async () => { hlsMock.instances.at(-1)!.emit("manifestParsed", {}); });
      await flush();
    };

    it("keeps a source that is only starting from playing on", async () => {
      const play = converted();
      await render();
      await setTimer("15");
      await pass(15 * 60_000 + 1_000);
      await manifestArrives();
      expect(play).not.toHaveBeenCalled();
      await click(host.querySelector(".play-toggle")!);
      expect(play).toHaveBeenCalledTimes(1);
    });

    it("lets a new source play once somebody has touched the player", async () => {
      const play = converted();
      await render();
      await setTimer("15");
      await pass(15 * 60_000 + 1_000);
      await act(async () => { host.querySelector(".player-overlay")!.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
      await rerender({ stream: addonRow({ sourceId: "addon-2" }) });
      await manifestArrives();
      expect(play).toHaveBeenCalled();
    });

    it("keeps a track change made on a pause from starting the film", async () => {
      const play = converted();
      await render();
      await manifestArrives();
      await setTimer("15");
      await click(host.querySelector(".play-toggle")!);
      expect(paused).toBe(true);
      play.mockClear();
      const audio = host.querySelector<HTMLSelectElement>('select[aria-label="Audio track"]')!;
      await act(async () => { audio.value = "1"; audio.dispatchEvent(new Event("change", { bubbles: true })); });
      await flush();
      expect(hlsMock.instances.length).toBeGreaterThan(1);
      await pass(15 * 60_000 + 1_000);
      await manifestArrives();
      expect(play).not.toHaveBeenCalled();
    });

    it("stops a countdown to the next episode, also over a paused film", async () => {
      const onNext = vi.fn(async () => true);
      await render({ onNext, autoNext: true, upNextAt: "sec30" });
      await playing();
      await setTimer("15");
      await pass(15 * 60_000 - 2_000);
      await videoAt(3575);
      expect(host.querySelector(".player-up-next")).not.toBeNull();
      await click(host.querySelector(".play-toggle")!);
      await pass(3_000);
      expect(host.querySelector(".player-up-next")).toBeNull();
      await pass(10_000);
      expect(onNext).not.toHaveBeenCalled();
    });

    it("stops a running countdown when the end is chosen", async () => {
      const onNext = vi.fn(async () => true);
      await render({ onNext, autoNext: true, upNextAt: "sec30" });
      await playing();
      await videoAt(3575);
      expect(host.querySelector(".player-up-next")).not.toBeNull();
      await setTimer("end");
      expect(host.querySelector(".player-up-next")).toBeNull();
      await pass(10_000);
      expect(onNext).not.toHaveBeenCalled();
    });

    it("takes a film resumed from the floating window as playing again", async () => {
      await render();
      await playing();
      await setTimer("15");
      await pass(15 * 60_000 + 1_000);
      expect(paused).toBe(true);
      await playing();
      pingBodies = [];
      await pass(60_000);
      expect(pingBodies).toContainEqual({ paused: false });
      expect(pingBodies).not.toContainEqual({ paused: true });
    });

    it("closes at the end instead of offering the next episode", async () => {
      const value = await render({ onNext: vi.fn(async () => true), autoNext: true, upNextAt: "sec30" });
      await playing();
      await setTimer("end");
      await videoAt(3599);
      expect(host.querySelector(".player-up-next")).toBeNull();
      await endVideo();
      expect(value.onNext).not.toHaveBeenCalled();
      expect(value.onClose).toHaveBeenCalledTimes(1);
    });
  });

  describe("Still watching", () => {
    const fakeTimers = () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
      vi.setSystemTime(0);
    };
    const handOver = async () => {
      await act(async () => { vi.advanceTimersByTime(5_000); });
      await flush();
    };
    /** `stream` in `over` is the second episode's; the first always plays the default row. */
    const reachSecondOffer = async (over: Partial<Parameters<typeof Player>[0]> = {}) => {
      const onNext = over.onNext ?? vi.fn(async () => true);
      const { stream: second = addonRow({ sourceId: "addon-2" }), ...rest } = over;
      const common = { onNext, autoNext: true, upNextAt: "end" as const, stillWatching: "2" as const, ...rest };
      await render(common);
      await startPlaying();
      await endVideo();
      expect(host.querySelector(".player-up-next")).not.toBeNull();
      expect(host.querySelector(".player-still-watching")).toBeNull();
      await handOver();
      await rerender({ ...common, stream: second });
      await startPlaying();
      await endVideo();
      return onNext;
    };

    it("asks before the next automatic hand-over and continues when confirmed", async () => {
      fakeTimers();
      const pause = vi.spyOn(HTMLMediaElement.prototype, "pause");
      const onNext = vi.fn(async () => true);
      try {
        await render({ onNext, autoNext: true, upNextAt: "end", stillWatching: "2" });
        await startPlaying();
        await endVideo();
        expect(host.querySelector(".player-up-next")).not.toBeNull();
        await handOver();
        expect(onNext).toHaveBeenCalledTimes(1);

        pause.mockClear();
        await rerender({ stream: addonRow({ sourceId: "addon-2" }), onNext, autoNext: true, upNextAt: "end", stillWatching: "2" });
        await startPlaying();
        await endVideo();

        expect(host.querySelector(".player-up-next")).toBeNull();
        const dialog = host.querySelector<HTMLElement>(".player-still-watching");
        expect(dialog).not.toBeNull();
        expect(pause).toHaveBeenCalled();
        expect(onNext).toHaveBeenCalledTimes(1);
        await click(dialog!.querySelector("button.primary")!);
        expect(onNext).toHaveBeenCalledTimes(2);
      } finally {
        pause.mockRestore();
        vi.useRealTimers();
      }
    });

    it("closes on Continue when the next title went away while the question stood", async () => {
      fakeTimers();
      try {
        const stream = addonRow({ sourceId: "addon-2" });
        const onNext = await reachSecondOffer({ stream });
        expect(host.querySelector(".player-still-watching")).not.toBeNull();
        const video = host.querySelector("video")!;
        Object.defineProperty(video, "ended", { configurable: true, get: () => true });
        const value = await rerender({ stream, autoNext: true, upNextAt: "end", stillWatching: "2" });
        expect(host.querySelector(".player-still-watching")).not.toBeNull();
        await click(host.querySelector(".player-still-watching button.primary")!);
        expect(onNext).toHaveBeenCalledTimes(1);
        expect(value.onClose).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("plays the current title on Continue when there is no next one before its end", async () => {
      fakeTimers();
      const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
      try {
        const stream = addonRow({ sourceId: "addon-2" });
        await reachSecondOffer({ stream });
        const value = await rerender({ stream, autoNext: true, upNextAt: "end", stillWatching: "2" });
        expect(host.querySelector(".player-still-watching")).not.toBeNull();
        play.mockClear();
        await click(host.querySelector(".player-still-watching button.primary")!);
        expect(play).toHaveBeenCalled();
        expect(value.onClose).not.toHaveBeenCalled();
      } finally {
        play.mockRestore();
        vi.useRealTimers();
      }
    });

    it("counts a key press between episodes as viewer input", async () => {
      fakeTimers();
      const onNext = vi.fn(async () => true);
      try {
        await render({ onNext, autoNext: true, upNextAt: "end", stillWatching: "2" });
        await startPlaying();
        await endVideo();
        await handOver();
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
        });
        await rerender({ stream: addonRow({ sourceId: "addon-2" }), onNext, autoNext: true, upNextAt: "end", stillWatching: "2" });
        await startPlaying();
        await endVideo();

        expect(host.querySelector(".player-up-next")).not.toBeNull();
        expect(host.querySelector(".player-still-watching")).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not count pointer movement as viewer input", async () => {
      fakeTimers();
      const onNext = vi.fn(async () => true);
      try {
        await render({ onNext, autoNext: true, upNextAt: "end", stillWatching: "2" });
        await startPlaying();
        await endVideo();
        await handOver();
        await rerender({ stream: addonRow({ sourceId: "addon-2" }), onNext, autoNext: true, upNextAt: "end", stillWatching: "2" });
        await act(async () => {
          host.querySelector(".player-overlay")!.dispatchEvent(new Event("pointermove", { bubbles: true }));
        });
        await startPlaying();
        await endVideo();

        expect(host.querySelector(".player-still-watching")).not.toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });

    it("never asks when the setting is off", async () => {
      fakeTimers();
      const onNext = vi.fn(async () => true);
      try {
        for (let handover = 0; handover < 5; handover += 1) {
          if (handover === 0) {
            await render({ onNext, autoNext: true, upNextAt: "end", stillWatching: "off" });
          } else {
            await rerender({ stream: addonRow({ sourceId: `addon-${handover + 1}` }), onNext, autoNext: true, upNextAt: "end", stillWatching: "off" });
          }
          await startPlaying();
          await endVideo();
          expect(host.querySelector(".player-up-next")).not.toBeNull();
          expect(host.querySelector(".player-still-watching")).toBeNull();
          await handOver();
          expect(onNext).toHaveBeenCalledTimes(handover + 1);
        }
      } finally {
        vi.useRealTimers();
      }
    });

    it("asks at the third offer when the setting is absent", async () => {
      fakeTimers();
      const onNext = vi.fn(async () => true);
      try {
        await render({ onNext, autoNext: true, upNextAt: "end" });
        await startPlaying();
        await endVideo();
        expect(host.querySelector(".player-up-next")).not.toBeNull();
        await handOver();

        await rerender({ stream: addonRow({ sourceId: "addon-2" }), onNext, autoNext: true, upNextAt: "end" });
        await startPlaying();
        await endVideo();
        expect(host.querySelector(".player-up-next")).not.toBeNull();
        await handOver();

        await rerender({ stream: addonRow({ sourceId: "addon-3" }), onNext, autoNext: true, upNextAt: "end" });
        await startPlaying();
        await endVideo();
        expect(host.querySelector(".player-up-next")).toBeNull();
        expect(host.querySelector(".player-still-watching")).not.toBeNull();
        expect(onNext).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it("stops playback when Stop is clicked", async () => {
      fakeTimers();
      const onClose = vi.fn();
      try {
        const onNext = await reachSecondOffer({ onClose });
        await click(host.querySelector(".player-still-watching button:not(.primary)")!);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onNext).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("hides the question on Escape without closing or advancing", async () => {
      fakeTimers();
      const onClose = vi.fn();
      try {
        const onNext = await reachSecondOffer({ onClose });
        await act(async () => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });
        await flush();
        expect(host.querySelector(".player-still-watching")).toBeNull();
        expect(onClose).not.toHaveBeenCalled();
        expect(onNext).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("closes after ten minutes without an answer", async () => {
      fakeTimers();
      const onClose = vi.fn();
      const timeout = vi.spyOn(window, "setTimeout");
      try {
        await reachSecondOffer({ onClose });
        expect(host.querySelector(".player-still-watching")).not.toBeNull();
        const close = timeout.mock.calls.find(([, delay]) => delay === STILL_WATCHING_TIMEOUT_MS)?.[0];
        expect(close).toBeTypeOf("function");
        await act(async () => { (close as () => void)(); });
        await flush();
        expect(onClose).toHaveBeenCalledTimes(1);
      } finally {
        timeout.mockRestore();
        vi.useRealTimers();
      }
    });

    it("asks at the configured threshold instead of showing the countdown card", async () => {
      fakeTimers();
      const onNext = vi.fn(async () => true);
      const pause = vi.spyOn(HTMLMediaElement.prototype, "pause");
      try {
        await render({ onNext, autoNext: true, upNextAt: "end", stillWatching: "2" });
        await startPlaying();
        await endVideo();
        await handOver();
        pause.mockClear();

        await rerender({ stream: addonRow({ sourceId: "addon-2" }), onNext, autoNext: true, upNextAt: "sec60", stillWatching: "2" });
        await startPlaying();
        await videoAt(3539);
        expect(host.querySelector(".player-still-watching")).toBeNull();
        await videoAt(3541);

        expect(host.querySelector(".player-up-next")).toBeNull();
        expect(host.querySelector(".player-still-watching")).not.toBeNull();
        expect(pause).toHaveBeenCalled();
        expect(onNext).toHaveBeenCalledTimes(1);
      } finally {
        pause.mockRestore();
        vi.useRealTimers();
      }
    });

    it("answers the question when the title plays again behind it, and counts nothing down there", async () => {
      fakeTimers();
      try {
        const onNext = await reachSecondOffer();
        expect(host.querySelector(".player-still-watching")).not.toBeNull();
        await startPlaying();
        expect(host.querySelector(".player-still-watching")).toBeNull();
        await act(async () => { vi.advanceTimersByTime(10_000); });
        await flush();
        expect(onNext).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("does not count a hand-over that failed", async () => {
      fakeTimers();
      const onNext = vi.fn(async () => false);
      try {
        await render({ onNext, autoNext: true, upNextAt: "end", stillWatching: "2" });
        await startPlaying();
        await endVideo();
        await handOver();
        expect(onNext).toHaveBeenCalledTimes(1);
        await startPlaying();
        await endVideo();
        expect(host.querySelector(".player-still-watching")).toBeNull();
        expect(host.querySelector(".player-up-next")).not.toBeNull();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("restarts a converted stream that ended short instead of closing or offering the next episode", async () => {
    sessionShape = { mode: "remux", url: "/api/playback/sess1/1/master.m3u8", playlist: true };
    playbackStatusAnswer = { generation: 1, conversion: "short", reached: 1800 };
    const native = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = (type: string) => /mpegurl/i.test(type) ? "maybe" : "";
    try {
      const value = await render({ onNext: vi.fn(async () => true), autoNext: true, upNextAt: "end" });
      await startPlaying();
      await videoAt(1800);
      await endVideo();

      expect(playbackStatusRequests).toEqual(["sess1"]);
      expect(seekRequests).toHaveLength(1);
      expect(seekRequests[0]!.time).toBeCloseTo(1800, 1);
      expect(value.onClose).not.toHaveBeenCalled();
      expect(value.onNext).not.toHaveBeenCalled();
      expect(host.querySelector(".player-up-next")).toBeNull();
      expect(progressPosts.some(({ final }) => final === true)).toBe(false);
    } finally {
      HTMLMediaElement.prototype.canPlayType = native;
    }
  });

  it("keeps the ordinary end behaviour for a complete conversion", async () => {
    sessionShape = { mode: "remux", url: "/api/playback/sess1/1/master.m3u8", playlist: true };
    playbackStatusAnswer = { generation: 1, conversion: "complete" };
    const native = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = (type: string) => /mpegurl/i.test(type) ? "maybe" : "";
    try {
      const value = await render({ onNext: vi.fn(async () => true), autoNext: true, upNextAt: "end" });
      await startPlaying();
      await endVideo();

      expect(playbackStatusRequests).toEqual(["sess1"]);
      expect(host.querySelector(".player-up-next")).not.toBeNull();
      expect(value.onClose).not.toHaveBeenCalled();
    } finally {
      HTMLMediaElement.prototype.canPlayType = native;
    }
  });

  it("gives up after the third short-end restart", async () => {
    sessionShape = { mode: "remux", url: "/api/playback/sess1/1/master.m3u8", playlist: true };
    playbackStatusAnswer = { generation: 1, conversion: "short", reached: 1800 };
    const native = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = (type: string) => /mpegurl/i.test(type) ? "maybe" : "";
    try {
      await render({ onNext: vi.fn(async () => true), autoNext: true, upNextAt: "end" });
      await startPlaying();
      await videoAt(1800);
      for (let attempt = 0; attempt < 4; attempt += 1) await endVideo();

      expect(playbackStatusRequests).toHaveLength(4);
      expect(seekRequests).toHaveLength(3);
      expect(host.querySelector(".player-error")?.textContent).toBe("The source stopped sending the film before its end.");
      expect(host.querySelector(".player-up-next")).toBeNull();
    } finally {
      HTMLMediaElement.prototype.canPlayType = native;
    }
  });

  it("allows another restart after playback made progress following the last short end", async () => {
    sessionShape = { mode: "remux", url: "/api/playback/sess1/1/master.m3u8", playlist: true };
    playbackStatusAnswer = { generation: 1, conversion: "short", reached: 1800 };
    const native = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = (type: string) => /mpegurl/i.test(type) ? "maybe" : "";
    try {
      await render({ onNext: vi.fn(async () => true), autoNext: true, upNextAt: "end" });
      await startPlaying();
      await videoAt(1800);
      for (let attempt = 0; attempt < 3; attempt += 1) await endVideo();
      await videoAt(61);
      await endVideo();

      expect(playbackStatusRequests).toHaveLength(4);
      expect(seekRequests).toHaveLength(4);
      expect(host.querySelector(".player-error")).toBeNull();
    } finally {
      HTMLMediaElement.prototype.canPlayType = native;
    }
  });

  it("restarts a conversion the server reported as failed", async () => {
    sessionShape = { mode: "remux", url: "/api/playback/sess1/1/master.m3u8", playlist: true };
    playbackStatusAnswer = { generation: 1, conversion: "failed", reached: 1800 };
    const native = HTMLMediaElement.prototype.canPlayType;
    HTMLMediaElement.prototype.canPlayType = (type: string) => /mpegurl/i.test(type) ? "maybe" : "";
    try {
      await render({ onNext: vi.fn(async () => true), autoNext: true, upNextAt: "end" });
      await startPlaying();
      await videoAt(1800);
      await endVideo();

      expect(seekRequests).toHaveLength(1);
      expect(seekRequests[0]!.time).toBeCloseTo(1800, 1);
      expect(host.querySelector(".player-error")).toBeNull();
    } finally {
      HTMLMediaElement.prototype.canPlayType = native;
    }
  });

  it("does not ask for a conversion status during direct play", async () => {
    const value = await render({});
    await startPlaying();
    await endVideo();

    expect(playbackStatusRequests).toEqual([]);
    expect(value.onClose).toHaveBeenCalledTimes(1);
  });
});

describe("Player final source identity", () => {
  const videoAt = (position: number) => act(async () => {
    const video = host.querySelector("video")!;
    video.currentTime = position;
    video.dispatchEvent(new Event("timeupdate", { bubbles: true }));
  });
  const original = addonRow({ sourceId: "hd", stableKey: `a:${"a".repeat(24)}` });
  const replacement = addonRow({ sourceId: "4k", stableKey: `a:${"b".repeat(24)}` });

  it.each([original, null])("saves the playing source when closing reveals another stream: %s", async (behind) => {
    await render({ stream: replacement, progressKey: "movie:tt0172495" });
    await videoAt(120);
    await rerender({ stream: behind, open: false, progressKey: "movie:tt0172495" });
    expect(progressPosts).toEqual([expect.objectContaining({
      key: "movie:tt0172495", position: 120, stableKey: replacement.stableKey, final: true,
    })]);
  });

  it("keeps each source's final position paired with its own identity across a switch", async () => {
    await render({ stream: original, progressKey: "movie:tt0172495" });
    await videoAt(120);
    await rerender({ stream: replacement, progressKey: "movie:tt0172495" });
    await videoAt(130);
    await rerender({ stream: null, open: false, progressKey: "movie:tt0172495" });
    expect(progressPosts.map(({ position, stableKey }) => ({ position, stableKey }))).toEqual([
      { position: 120, stableKey: original.stableKey },
      { position: 130, stableKey: replacement.stableKey },
    ]);
  });
});

describe("Player picture in picture", () => {
  let pipElement: Element | null;
  let requestPictureInPicture: ReturnType<typeof vi.fn>;
  let exitPip: ReturnType<typeof vi.fn>;
  let fakeTrack: { mode: string; activeCues: null; addEventListener: () => void; removeEventListener: () => void };

  const originalEnabled = Object.getOwnPropertyDescriptor(document, "pictureInPictureEnabled");
  const originalElement = Object.getOwnPropertyDescriptor(document, "pictureInPictureElement");
  const originalExit = Object.getOwnPropertyDescriptor(document, "exitPictureInPicture");
  const originalRequest = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, "requestPictureInPicture");

  const restorePip = () => {
    if (originalEnabled) Object.defineProperty(document, "pictureInPictureEnabled", originalEnabled);
    else Reflect.deleteProperty(document, "pictureInPictureEnabled");
    if (originalElement) Object.defineProperty(document, "pictureInPictureElement", originalElement);
    else Reflect.deleteProperty(document, "pictureInPictureElement");
    if (originalExit) Object.defineProperty(document, "exitPictureInPicture", originalExit);
    else Reflect.deleteProperty(document, "exitPictureInPicture");
    if (originalRequest) Object.defineProperty(HTMLVideoElement.prototype, "requestPictureInPicture", originalRequest);
    else Reflect.deleteProperty(HTMLVideoElement.prototype, "requestPictureInPicture");
  };

  const stubPip = (options?: { reject?: boolean }) => {
    pipElement = null;
    requestPictureInPicture = vi.fn(function (this: HTMLVideoElement) {
      if (options?.reject) return Promise.reject(Object.assign(new Error("refused"), { name: "NotAllowedError" }));
      pipElement = this;
      this.dispatchEvent(new Event("enterpictureinpicture"));
      return Promise.resolve({});
    });
    exitPip = vi.fn(() => {
      const current = pipElement;
      pipElement = null;
      if (current instanceof HTMLVideoElement) current.dispatchEvent(new Event("leavepictureinpicture"));
      return Promise.resolve();
    });
    Object.defineProperty(document, "pictureInPictureEnabled", { configurable: true, get: () => true });
    Object.defineProperty(document, "pictureInPictureElement", { configurable: true, get: () => pipElement });
    Object.defineProperty(document, "exitPictureInPicture", { configurable: true, value: exitPip });
    Object.defineProperty(HTMLVideoElement.prototype, "requestPictureInPicture", { configurable: true, value: requestPictureInPicture });
  };

  const stubTracks = () => {
    fakeTrack = { mode: "showing", activeCues: null, addEventListener() {}, removeEventListener() {} };
    Object.defineProperty(HTMLTrackElement.prototype, "track", { configurable: true, get: () => fakeTrack });
    Object.defineProperty(HTMLMediaElement.prototype, "textTracks", {
      configurable: true,
      get: () => Object.assign([fakeTrack], {
        length: 1,
        addEventListener() {},
        removeEventListener() {},
        item: (i: number) => (i === 0 ? fakeTrack : null),
      }),
    });
  };

  const loadMetadata = async () => {
    const video = host.querySelector<HTMLVideoElement>("video")!;
    Object.defineProperty(video, "readyState", { configurable: true, get: () => 1 });
    await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });
    await flush();
    return video;
  };

  const pressKey = async (key: string) => {
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
    await flush();
  };

  afterEach(restorePip);

  it("hides the button when unsupported", async () => {
    await render();
    await settle();
    await loadMetadata();
    expect(host.querySelector(".player-pip-toggle")).toBeNull();
  });

  it("shows the button when supported and metadata has loaded", async () => {
    stubPip();
    await render();
    await settle();
    expect(host.querySelector(".player-pip-toggle")).toBeNull();
    await loadMetadata();
    const button = host.querySelector<HTMLButtonElement>(".player-pip-toggle");
    expect(button).not.toBeNull();
    expect(button!.getAttribute("aria-label")).toBe("Picture in picture (P)");
    expect(button!.getAttribute("aria-pressed")).toBe("false");
  });

  it("switches mirrored tracks to the native renderer in picture in picture and back", async () => {
    stubPip();
    stubTracks();
    await render();
    await settle();
    await loadMetadata();
    expect(fakeTrack.mode).toBe("hidden");
    expect(host.querySelector(".player-overlay")!.classList.contains("native-subtitles")).toBe(false);

    await click(host.querySelector(".player-pip-toggle")!);
    expect(requestPictureInPicture).toHaveBeenCalledOnce();
    expect(fakeTrack.mode).toBe("showing");
    expect(host.querySelector(".player-overlay")!.classList.contains("native-subtitles")).toBe(true);
    expect(host.querySelector(".player-pip-toggle")!.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector(".player-pip-toggle")!.getAttribute("aria-label")).toBe("Leave picture in picture (P)");

    await click(host.querySelector(".player-pip-toggle")!);
    expect(exitPip).toHaveBeenCalledOnce();
    expect(fakeTrack.mode).toBe("hidden");
    expect(host.querySelector(".player-overlay")!.classList.contains("native-subtitles")).toBe(false);
  });

  it("keeps tracks hidden when subtitles were switched off before entering", async () => {
    stubPip();
    stubTracks();
    await render();
    await settle();
    await loadMetadata();
    await pressKey("c");
    await click(host.querySelector(".player-pip-toggle")!);
    expect(fakeTrack.mode).toBe("hidden");
    expect(host.querySelector(".player-overlay")!.classList.contains("native-subtitles")).toBe(true);
  });

  it("keeps native mode when the subtitle track changes during picture in picture", async () => {
    stubPip();
    stubTracks();
    await render({
      subtitles: [{ subtitleId: "sub-en", lang: "en" }, { subtitleId: "sub-cs", lang: "cs" }],
      subtitleLanguage: "en",
    });
    await settle();
    await loadMetadata();
    await click(host.querySelector(".player-pip-toggle")!);
    expect(fakeTrack.mode).toBe("showing");
    expect(host.querySelector(".player-overlay")!.classList.contains("native-subtitles")).toBe(true);

    await openSettings();
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Subtitles"]')!;
    await act(async () => {
      select.value = "addon:1";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(fakeTrack.mode).toBe("showing");
    expect(host.querySelector(".player-overlay")!.classList.contains("native-subtitles")).toBe(true);
  });

  it("leaves tracks hidden and the overlay usable when the request is refused", async () => {
    stubPip({ reject: true });
    stubTracks();
    await render();
    await settle();
    await loadMetadata();
    await click(host.querySelector(".player-pip-toggle")!);
    expect(fakeTrack.mode).toBe("hidden");
    expect(host.querySelector(".player-overlay")).not.toBeNull();
    expect(host.querySelector(".player-overlay")!.classList.contains("native-subtitles")).toBe(false);
    expect(host.querySelector(".player-pip-toggle")!.getAttribute("aria-pressed")).toBe("false");
    expect(clientLogs.some((entry) => entry.level === "WARN" && entry.message === "Picture in picture refused")).toBe(true);
  });

  it("exits picture in picture when the player is closed", async () => {
    stubPip();
    await render();
    await settle();
    await loadMetadata();
    await click(host.querySelector(".player-pip-toggle")!);
    expect(pipElement).not.toBeNull();
    await click(host.querySelector('[aria-label="Close player"]')!);
    expect(exitPip).toHaveBeenCalledOnce();
  });

  it("toggles picture in picture with p", async () => {
    stubPip();
    await render();
    await settle();
    await loadMetadata();
    await pressKey("p");
    expect(requestPictureInPicture).toHaveBeenCalledOnce();
    expect(host.querySelector(".player-pip-toggle")!.getAttribute("aria-pressed")).toBe("true");
    await pressKey("p");
    expect(exitPip).toHaveBeenCalledOnce();
  });

  it("leaves Ctrl+P and Cmd+P to the browser", async () => {
    stubPip();
    await render();
    await settle();
    await loadMetadata();
    for (const modifier of [{ ctrlKey: true }, { metaKey: true }]) {
      const event = new KeyboardEvent("keydown", { key: "p", bubbles: true, cancelable: true, ...modifier });
      await act(async () => { document.dispatchEvent(event); });
      expect(event.defaultPrevented).toBe(false);
    }
    expect(requestPictureInPicture).not.toHaveBeenCalled();
  });
});

describe("Player media session", () => {
  const renderPlayers = async (
    firstOver: Partial<Parameters<typeof Player>[0]> = {},
    secondOver: Partial<Parameters<typeof Player>[0]> = {},
  ) => {
    const first = props({ title: "First player", ...firstOver });
    const second = props({ title: "Second player", ...secondOver });
    await act(async () => {
      root.render(<ChildModeProvider child={false} catalogue>
        <Player {...first}/>
        <Player {...second}/>
      </ChildModeProvider>);
    });
    await flush();
    return { first, second };
  };

  it("publishes the title, artist and absolute poster URL", async () => {
    const media = installMediaSession();
    await render({ title: "First title", progressPoster: "/api/image/poster" });

    let metadata = media.session.metadata as unknown as { title: string; artist: string; artwork: MediaImage[] };
    expect(metadata.title).toBe("First title");
    expect(metadata.artist).toBe("Stremio Offline");
    expect(metadata.artwork).toEqual([{ src: new URL("/api/image/poster", window.location.href).href }]);

    await rerender({ title: "Second title", progressPoster: "/api/image/next" });
    metadata = media.session.metadata as unknown as { title: string; artist: string; artwork: MediaImage[] };
    expect(metadata.title).toBe("Second title");
    expect(metadata.artwork).toEqual([{ src: new URL("/api/image/next", window.location.href).href }]);
  });

  it("offers next only while the prop exists and ignores it while busy", async () => {
    const media = installMediaSession();
    const onNext = vi.fn(async () => true);
    await render({ onNext });

    expect(media.handlers.get("previoustrack")).toBeNull();
    await act(async () => { media.handlers.get("nexttrack")!({ action: "nexttrack" }); });
    expect(onNext).toHaveBeenCalledOnce();

    await rerender({ onNext, nextBusy: true });
    await act(async () => { media.handlers.get("nexttrack")!({ action: "nexttrack" }); });
    expect(onNext).toHaveBeenCalledOnce();

    await rerender({});
    expect(media.handlers.get("nexttrack")).toBeNull();
  });

  it("seeks a converted stream through the player's own position", async () => {
    const media = installMediaSession();
    sessionShape = { mode: "transcode", url: "/api/playback/sess1/1/master.m3u8", acceleration: true };
    await render();
    const video = host.querySelector<HTMLVideoElement>("video")!;
    let position = 42;
    const directWrites: number[] = [];
    Object.defineProperty(video, "currentTime", {
      configurable: true,
      get: () => position,
      set: (value: number) => { directWrites.push(value); position = value; },
    });
    await act(async () => { video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    seekRequests = [];

    await act(async () => { media.handlers.get("seekforward")!({ action: "seekforward" }); });
    await settle();

    expect(seekRequests).toHaveLength(1);
    expect(seekRequests[0]!.time).toBeCloseTo(52, 1);
    expect(directWrites).toEqual([]);
  });

  it("plays and pauses only when the video is in the opposite state", async () => {
    const media = installMediaSession();
    await render();
    const video = host.querySelector<HTMLVideoElement>("video")!;
    let paused = false;
    Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
    await act(async () => { video.dispatchEvent(new Event("play", { bubbles: true })); });

    const pause = vi.spyOn(video, "pause");
    await act(async () => { media.handlers.get("pause")!({ action: "pause" }); });
    expect(pause).toHaveBeenCalledOnce();

    paused = true;
    await act(async () => { video.dispatchEvent(new Event("pause", { bubbles: true })); });
    const play = vi.spyOn(video, "play");
    await act(async () => { media.handlers.get("play")!({ action: "play" }); });
    expect(play).toHaveBeenCalledOnce();

    paused = false;
    await act(async () => { media.handlers.get("play")!({ action: "play" }); });
    expect(play).toHaveBeenCalledOnce();
  });

  it("reports the playing state", async () => {
    const media = installMediaSession();
    await render();
    const video = host.querySelector<HTMLVideoElement>("video")!;
    let paused = true;
    Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
    expect(media.session.playbackState).toBe("paused");
    paused = false;
    await act(async () => { video.dispatchEvent(new Event("play", { bubbles: true })); });
    expect(media.session.playbackState).toBe("playing");
    paused = true;
    await act(async () => { video.dispatchEvent(new Event("pause", { bubbles: true })); });
    expect(media.session.playbackState).toBe("paused");
  });

  // The element stands still during a move; a system told "paused" would only offer Play.
  it("keeps offering the media keys what the viewer asked for while a seek is on its way", async () => {
    const media = installMediaSession();
    sessionShape = { mode: "transcode" };
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation((type: string) => /mpegurl/i.test(type) ? "maybe" : "");
    await render();
    const video = host.querySelector<HTMLVideoElement>("video")!;
    let paused = false;
    Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
    vi.spyOn(video, "pause").mockImplementation(() => { if (!paused) { paused = true; video.dispatchEvent(new Event("pause", { bubbles: true })); } });
    await act(async () => { video.dispatchEvent(new Event("play", { bubbles: true })); });
    let release!: () => void;
    heldSeek = new Promise<void>((resolve) => { release = resolve; });
    await pressArrow(989);
    await waitUntil(() => seekRequests.length === 1);
    expect(paused).toBe(true);
    expect(media.session.playbackState).toBe("playing");

    await act(async () => { media.handlers.get("pause")!({ action: "pause" }); });
    expect(media.session.playbackState).toBe("paused");
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    heldSeek = null;
    await act(async () => { release(); });
    await settle();
    expect(play).not.toHaveBeenCalled();
  });

  it("publishes playing on a play event even when the player already thought it was playing", async () => {
    const media = installMediaSession();
    await render();
    const video = host.querySelector<HTMLVideoElement>("video")!;
    let paused = false;
    Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
    await act(async () => { video.dispatchEvent(new Event("play", { bubbles: true })); });
    // A reopened player can start with its paused flag already false; the system still says paused.
    media.session.playbackState = "paused";
    await act(async () => { video.dispatchEvent(new Event("play", { bubbles: true })); });
    expect(media.session.playbackState).toBe("playing");
  });

  it("publishes a known duration and clears a stale position when it becomes unknown", async () => {
    const media = installMediaSession();
    sessionShape = { duration: 0 };
    await render();
    const video = host.querySelector<HTMLVideoElement>("video")!;
    Object.defineProperty(video, "duration", { configurable: true, get: () => 120 });

    await act(async () => { video.dispatchEvent(new Event("durationchange", { bubbles: true })); });
    await waitUntil(() => media.positionStates.some((state) => state?.duration === 120));
    expect(media.positionStates).toContainEqual(expect.objectContaining({ duration: 120, position: 0, playbackRate: 1 }));

    media.positionStates.length = 0;
    await rerender({ stream: addonRow({ sourceId: "addon-2" }) });
    expect(media.positionStates.filter((state) => state === undefined)).toHaveLength(1);
  });

  it("lets the latest player own the shared session", async () => {
    const media = installMediaSession();
    await renderPlayers({ onNext: vi.fn(async () => true) }, { title: "Second player" });
    const [firstVideo, secondVideo] = [...host.querySelectorAll<HTMLVideoElement>("video")];
    let firstPaused = true;
    let secondPaused = true;
    Object.defineProperty(firstVideo!, "paused", { configurable: true, get: () => firstPaused });
    Object.defineProperty(secondVideo!, "paused", { configurable: true, get: () => secondPaused });
    const firstPlay = vi.spyOn(firstVideo!, "play");
    const secondPlay = vi.spyOn(secondVideo!, "play");

    expect(media.handlers.get("nexttrack")).toBeNull();
    await act(async () => { media.handlers.get("play")!({ action: "play" }); });
    expect(firstPlay).not.toHaveBeenCalled();
    expect(secondPlay).toHaveBeenCalledOnce();
    expect((media.session.metadata as unknown as { title: string }).title).toBe("Second player");

    await renderPlayers({ open: false }, { title: "Second player" });
    expect(media.handlers.get("play")).not.toBeNull();
    expect(media.session.metadata).not.toBeNull();
    const playsBeforeAction = secondPlay.mock.calls.length;
    await act(async () => { media.handlers.get("play")!({ action: "play" }); });
    expect(secondPlay).toHaveBeenCalledTimes(playsBeforeAction + 1);

    await renderPlayers({ open: false }, { open: false, title: "Second player" });
    expect([...media.handlers.values()]).toEqual(Array(7).fill(null));
    expect(media.session.metadata).toBeNull();
    expect(media.session.playbackState).toBe("none");
  });

  it("opens with empty artwork when the poster is malformed", async () => {
    const media = installMediaSession();

    await render({ progressPoster: "//[" });

    expect(host.querySelector(".player-error")).toBeNull();
    expect((media.session.metadata as unknown as { artwork: MediaImage[] }).artwork).toEqual([]);
  });

  it("clears handlers, metadata and playback state when the player closes", async () => {
    const media = installMediaSession();
    await render({ onNext: vi.fn(async () => true), onPrevious: vi.fn(async () => true) });
    expect(media.handlers.size).toBe(7);

    await rerender({ open: false });

    expect([...media.handlers.values()]).toEqual(Array(7).fill(null));
    expect(media.session.metadata).toBeNull();
    expect(media.session.playbackState).toBe("none");
  });

  it("opens without the Media Session API", async () => {
    overrideNavigatorMediaSession(undefined);
    vi.stubGlobal("MediaMetadata", undefined);

    await render();

    expect(host.querySelector("video")).not.toBeNull();
    expect(host.querySelector(".player-error")).toBeNull();
  });
});

describe("Player styled subtitles", () => {
  const CUE = "A plain line";
  let asked: string[];
  let original: string | null;
  let broken: boolean;
  let fontsHeld: Promise<void> | undefined;
  let pipElement: Element | null;

  beforeEach(() => {
    assMock.layers.length = 0;
    assMock.supported = true;
    asked = [];
    broken = false;
    fontsHeld = undefined;
    original = "[Script Info]\n[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,Sign\n";
    pipElement = null;
    const plain = fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!/sidecar\.ass|format=ass|\/font\//.test(url)) return plain(input, init);
      asked.push(url);
      if (fontsHeld && url.includes("/font/")) return fontsHeld.then(() => new Response(new Uint8Array([0, 1, 0, 0])));
      if (broken) return Promise.resolve(new Response(null, { status: 500 }));
      if (url.includes("/font/1")) return Promise.resolve(new Response(null, { status: 404 }));
      if (url.includes("/font/")) return Promise.resolve(new Response(new Uint8Array([0, 1, 0, 0])));
      return Promise.resolve(original === null ? new Response(null, { status: 406 }) : new Response(original));
    }));
    const track = { mode: "showing", activeCues: [{ text: CUE }], addEventListener() {}, removeEventListener() {} };
    Object.defineProperty(HTMLTrackElement.prototype, "track", { configurable: true, get: () => track });
    Object.defineProperty(HTMLMediaElement.prototype, "textTracks", {
      configurable: true, get: () => Object.assign([track], { addEventListener() {}, removeEventListener() {} }),
    });
    Object.defineProperty(document, "pictureInPictureElement", { configurable: true, get: () => pipElement });
  });
  afterEach(() => {
    assMock.supported = false;
    Reflect.deleteProperty(document, "pictureInPictureElement");
  });

  const inside = (over: Record<string, unknown> = {}) => sidecarSession({ styled: { fonts: 2 }, ...over });
  const beside: Subtitle = { subtitleId: "sub-1", lang: "en" } as Subtitle;
  const layer = () => assMock.layers.at(-1)!;
  const plainText = () => host.querySelector(".player-subtitles")?.textContent ?? null;
  const drawn = async () => { await act(async () => { layer().options.onDrawn(); }); await flush(); };
  const tellPresentation = async (event: string) => {
    await act(async () => { host.querySelector("video")!.dispatchEvent(new Event(event)); });
    await flush();
  };

  it("asks for nothing new while the setting is off or the browser cannot draw", async () => {
    sessionShape = inside();
    await render();
    await settle();
    expect(playbackPosts[0]!.capabilities).not.toHaveProperty("styledSubtitles");
    assMock.supported = false;
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await render({ styledSubtitles: true });
    await settle();
    expect(playbackPosts[1]!.capabilities).not.toHaveProperty("styledSubtitles");
    expect(asked).toEqual([]);
    expect(assMock.layers).toEqual([]);
    expect(plainText()).toBe(CUE);
  });

  it("keeps the plain text until the styled track is drawn, with the fonts that could be had", async () => {
    sessionShape = inside();
    await render({ styledSubtitles: true });
    await settle();
    expect(playbackPosts[0]!.capabilities).toMatchObject({ styledSubtitles: true });
    expect(asked).toEqual([
      "/api/playback/sess1/sidecar.ass?revision=old&offset=0.000",
      "/api/playback/sess1/font/0", "/api/playback/sess1/font/1",
    ]);
    expect(layer().tracks).toEqual([original]);
    expect(layer().options.fonts).toEqual([new Uint8Array([0, 1, 0, 0])]);
    expect(plainText()).toBe(CUE);
    await drawn();
    expect(plainText()).toBeNull();
    expect(host.querySelector("track")).not.toBeNull();
  });

  it("draws against the clock of the film where a copied picture starts early", async () => {
    sessionShape = inside({
      mode: "remux", url: "/api/playback/sess1/1/master.m3u8", playlist: true, offset: 607, streamStart: 600,
      sidecarUrl: "/api/playback/sess1/sidecar.vtt?revision=old&offset=607.000",
    });
    await render({ styledSubtitles: true });
    await settle();
    expect(layer().options.sourceTime(10)).toBeCloseTo(610, 3);
    await openSettings();
    const later = [...host.querySelectorAll<HTMLButtonElement>(".subtitle-delay button")][1]!;
    await click(later);
    await click(later);
    expect(layer().options.sourceTime(10)).toBeCloseTo(609.5, 3);
    expect(assMock.layers).toHaveLength(1);
  });

  it("gives way to the browser's own text in picture in picture and comes back", async () => {
    sessionShape = inside();
    await render({ styledSubtitles: true });
    await settle();
    await drawn();
    pipElement = host.querySelector("video");
    await tellPresentation("enterpictureinpicture");
    expect(layer().hidden).toBe(true);
    expect(host.querySelector("track")!.track.mode).toBe("showing");
    pipElement = null;
    await tellPresentation("leavepictureinpicture");
    expect(layer().hidden).toBe(false);
    expect(plainText()).toBeNull();
    expect(assMock.layers).toHaveLength(1);
  });

  it("stays with plain text and says so once when the renderer fails", async () => {
    sessionShape = inside();
    await render({ styledSubtitles: true });
    await settle();
    await drawn();
    await act(async () => { layer().options.onFailed("blocked"); });
    await settle();
    expect(plainText()).toBe(CUE);
    expect(clientLogs.filter((entry) => entry.message?.includes("gave way"))).toHaveLength(1);
    expect(assMock.layers).toHaveLength(1);
    expect(layer().destroyed).toBe(true);
  });

  const later = async (condition: () => boolean) => {
    for (let pass = 0; pass < 80 && !condition(); pass += 1) await act(async () => { await new Promise((done) => setTimeout(done, 50)); });
    expect(condition()).toBe(true);
  };
  it("goes back to the plain text while a longer track cannot be had, and to styling once it can", async () => {
    sidecarCoverage = 10;
    sessionShape = inside();
    await render({ styledSubtitles: true });
    await settle();
    await drawn();
    expect(plainText()).toBeNull();
    broken = true;
    sidecarDone = true;
    await later(() => layer().retired === 1);
    expect(plainText()).toBe(CUE);

    broken = false;
    await later(() => layer().tracks.length === 2);
    await drawn();
    expect(plainText()).toBeNull();
    expect(assMock.layers).toHaveLength(1);
    expect(clientLogs.filter((entry) => entry.message?.includes("gave way"))).toEqual([]);
  });

  it("does not start with a track that was outdated while its fonts were loading", async () => {
    sidecarCoverage = 10;
    sessionShape = inside();
    let release!: () => void;
    fontsHeld = new Promise((done) => { release = done; });
    await render({ styledSubtitles: true });
    await settle();
    broken = true;
    sidecarDone = true;
    await later(() => asked.filter((url) => url.includes("sidecar.ass")).length === 2);
    release();
    await settle();
    expect(assMock.layers).toEqual([]);
    expect(plainText()).toBe(CUE);

    broken = false;
    await later(() => assMock.layers.length === 1);
    expect(layer().options.fonts).toHaveLength(2);
  });

  it("asks a subtitle beside the film once whether it is ASS and leaves the rest alone", async () => {
    original = null;
    await render({ styledSubtitles: true, subtitles: [beside] });
    await settle();
    expect(asked).toEqual(["/api/subtitle/sub-1?format=ass&lang=en"]);
    expect(assMock.layers).toEqual([]);
    expect(clientLogs.filter((entry) => entry.message?.includes("gave way"))).toEqual([]);
    expect(plainText()).toBe(CUE);
  });

  it("draws an ASS file beside the film, hides it with the subtitles and lets go on close", async () => {
    await render({ styledSubtitles: true, subtitles: [beside] });
    await settle();
    await drawn();
    expect(plainText()).toBeNull();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true })); });
    expect(layer().hidden).toBe(true);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "c", bubbles: true })); });
    expect(layer().hidden).toBe(false);
    expect(asked).toHaveLength(1);
    await rerender({ open: false, styledSubtitles: true, subtitles: [beside] });
    expect(layer().destroyed).toBe(true);
  });

  it("leaves a script without a font to the system's own", async () => {
    original = "[Script Info]\n[Events]\nDialogue: 0,0:00:01.00,0:00:02.00,Default,,0,0,0,,看板\n";
    await render({ styledSubtitles: true, subtitles: [beside] });
    await settle();
    expect(assMock.layers).toEqual([]);
    expect(plainText()).toBe(CUE);
  });
});

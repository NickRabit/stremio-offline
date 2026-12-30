import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ProtectedFailure, ProtectedTracks } from "./protected-player";
import type { OnlineAccess, Stream, Subtitle, Track } from "./types";

const engines = vi.hoisted(() => {
  interface Options { startAt: number; onTracks: () => void; onFailure: (failure: ProtectedFailure) => void; signal: AbortSignal }
  const state = {
    opened: [] as FakeEngine[], live: 0, most: 0, tracks: undefined as unknown as ProtectedTracks,
    /** Holds the next closing until released. */
    closing: undefined as Promise<void> | undefined,
  };
  class FakeEngine {
    textTrack = { mode: "hidden", activeCues: null, addEventListener() {}, removeEventListener() {} } as unknown as TextTrack;
    selectAudio = vi.fn(); selectSubtitle = vi.fn(); setSubtitleDelay = vi.fn();
    destroyed = 0;
    video: HTMLVideoElement | undefined;
    constructor(readonly access: OnlineAccess, readonly options: Options) { state.opened.push(this); state.live += 1; state.most = Math.max(state.most, state.live); }
    tracks() { return state.tracks; }
    async destroy() { if (this.destroyed++) return; await state.closing; state.live -= 1; }
  }
  return { state, FakeEngine };
});
vi.mock("./protected-player", () => ({
  openProtected: async (video: HTMLVideoElement, access: OnlineAccess, options: ConstructorParameters<typeof engines.FakeEngine>[1]) => { const engine = new engines.FakeEngine(access, options); engine.video = video; return engine; },
}));

const captured = vi.hoisted(() => new WeakSet<HTMLVideoElement>());
vi.mock("./use-player-sound", () => ({
  elementCaptured: (video: HTMLVideoElement | null) => Boolean(video && captured.has(video)),
  usePlayerSound: () => ({ supported: false, eligible: false, connected: false, waiting: false, activate() {} }),
}));

import { Player } from "./Player";
import { ChildModeProvider } from "./child-mode";
import { forgetBrowserDrm } from "./online-playback";
import { setLocale } from "./i18n";
import { en } from "./i18n/en";

const { state } = engines;
const online: Stream = {
  sourceId: "o1", kind: "online", playable: true, name: "Demo", onlineOnly: true, addonKey: "demo", addonName: "Demo",
  online: { version: 1, kind: "online-drm", provider: "demo", assetId: "one", sourceId: "film", drm: ["widevine", "fairplay"] },
  capabilities: { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false },
};
const track = (index: number, language: string, over: Partial<Track> = {}): Track => ({ index, codec: "", language, ...over }) as Track;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let root: Root, host: HTMLDivElement;
let requests: string[], starts: unknown[], pingStatus: number, startAnswer: () => Response;
const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const settle = async () => { for (let pass = 0; pass < 8; pass += 1) await flush(); };
const engine = () => state.opened.at(-1)!;
const select = (label: string) => [...host.querySelectorAll("select")].find((node) => node.getAttribute("aria-label") === label || (node.closest("label") as HTMLElement | null)?.title === label) ?? null;
const pick = async (node: HTMLSelectElement, value: string) => { await act(async () => { node.value = value; node.dispatchEvent(new Event("change", { bubbles: true })); }); await settle(); };
const element = (over: Partial<Parameters<typeof Player>[0]> = {}) => <ChildModeProvider child={false} catalogue><Player {...{
  open: true, title: "One", stream: online, subtitles: [], subtitleLanguage: "cs", audioLanguage: "cs",
  onDownload: vi.fn(async () => true), onDeviceDownload: vi.fn(async () => true), onClose: vi.fn(), ...over,
}}/></ChildModeProvider>;
const render = async (over: Partial<Parameters<typeof Player>[0]> = {}) => {
  await act(async () => { root.render(element(over)); });
  await settle();
  const settings = host.querySelector<HTMLElement>(".player-settings-toggle");
  if (settings && !host.querySelector("#player-settings")) { await act(async () => settings.click()); await flush(); }
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en"); forgetBrowserDrm(); localStorage.clear();
  Object.assign(state, { opened: [], live: 0, most: 0, closing: undefined, tracks: { audio: [track(0, "en"), track(1, "cs")], audioTrack: 0, subtitles: [track(0, "en"), track(1, "cs")] } });
  requests = []; starts = []; pingStatus = 204;
  let made = 0;
  startAnswer = () => json({ id: `s${++made}`, drm: "fairplay", protocol: "hls", manifestUrl: `/api/online/s${made}/manifest.m3u8`, licenseUrl: `/api/online/s${made}/license`, certificateUrl: `/api/online/s${made}/certificate` }, 201);
  Object.defineProperty(navigator, "requestMediaKeySystemAccess", { configurable: true, value: async (system: string) => { if (system !== "com.apple.fps") throw new Error("no"); return {}; } });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  Object.defineProperty(HTMLMediaElement.prototype, "textTracks", { configurable: true, get: () => ({ length: 0, addEventListener() {}, removeEventListener() {}, [Symbol.iterator]: [][Symbol.iterator] }) });
  Object.defineProperty(HTMLTrackElement.prototype, "track", { configurable: true, get: () => ({ mode: "disabled", activeCues: null, addEventListener() {}, removeEventListener() {} }) });
  HTMLMediaElement.prototype.play = () => Promise.resolve();
  HTMLMediaElement.prototype.pause = () => undefined;
  HTMLMediaElement.prototype.load = () => undefined;
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname, method = init?.method ?? "GET";
    if (path.startsWith("/api/online") || path.startsWith("/api/playback")) requests.push(`${method} ${path}`);
    if (path === "/api/online") { starts.push(JSON.parse(String(init?.body))); return startAnswer(); }
    if (path.endsWith("/ping")) { if (pingStatus === 0) throw new TypeError("Failed to fetch"); return pingStatus === 204 ? new Response(null, { status: 204 }) : json({ messageKey: "err.playbackSessionGone" }, pingStatus); }
    if (method === "DELETE") return new Response(null, { status: 204 });
    return json(null);
  }));
});
afterEach(() => {
  act(() => root.unmount());
  host.remove(); vi.unstubAllGlobals(); forgetBrowserDrm();
  Reflect.deleteProperty(navigator, "requestMediaKeySystemAccess");
});

describe("an online film in the player", () => {
  it("starts under the protection of this browser and ends with the player", async () => {
    await render();
    expect(starts).toEqual([{ sourceId: "o1", drm: "fairplay", protocol: "hls", device: { secure: true, hevc: true } }]);
    expect(engine().access).toMatchObject({ drm: "fairplay", manifestUrl: "/api/online/s1/manifest.m3u8", certificateUrl: "/api/online/s1/certificate" });
    expect(host.querySelector("video")!.controls).toBe(false);
    expect(host.textContent).toContain(en["player.mode.online"]);
    await act(async () => { root.render(element({ open: false })); });
    await settle();
    expect(requests).toContain("DELETE /api/online/s1");
    expect(requests.some((request) => request.includes("/api/playback"))).toBe(false);
    expect(state.live).toBe(0);
  });

  it("starts the exact FairPlay DASH variant an addon offered", async () => {
    startAnswer = () => json({
      id: "s1", drm: "fairplay", protocol: "dash", manifestUrl: "/api/online/s1/dash/film/manifest.mpd",
      licenseUrl: "/api/online/s1/license", certificateUrl: "/api/online/s1/certificate",
    }, 201);
    const stream: Stream = {
      ...online,
      online: { ...online.online!, variants: [{ drm: "fairplay", protocol: "dash" }] },
    };
    await render({ stream });
    expect(starts).toEqual([{ sourceId: "o1", drm: "fairplay", protocol: "dash", device: { secure: true, hevc: true } }]);
    expect(engine().access).toMatchObject({ drm: "fairplay", protocol: "dash", certificateUrl: "/api/online/s1/certificate" });
  });

  it("offers no quality, no saving and no download", async () => {
    await render();
    expect(select(en["player.quality"])).toBeNull();
    expect(host.querySelectorAll(".player-action")).toHaveLength(0);
  });

  it("chooses the viewer's sound, and no subtitles for speech they follow", async () => {
    await render();
    expect(engine().selectAudio).toHaveBeenCalledWith(1);
    expect(engine().selectSubtitle).toHaveBeenLastCalledWith(null);
    expect(select(en["player.audioTrack"])!.value).toBe("1");
  });

  it("switches sound and subtitles without a new start", async () => {
    await render();
    await pick(select(en["player.audioTrack"])!, "0");
    expect(engine().selectAudio).toHaveBeenLastCalledWith(0);
    await pick(select(en["player.subtitles"])!, "embedded:1");
    expect(engine().selectSubtitle).toHaveBeenLastCalledWith(1);
    await pick(select(en["player.subtitles"])!, "off");
    expect(engine().selectSubtitle).toHaveBeenLastCalledWith(null);
    expect(starts).toHaveLength(1);
  });

  it("chooses once Safari names the subtitles, over an addon's of the same language", async () => {
    state.tracks = { audio: [track(0, "en")], audioTrack: 0, subtitles: [] };
    const addon: Subtitle = { subtitleId: "a1", lang: "cs", url: "https://example.com/a.srt" } as unknown as Subtitle;
    await render({ subtitles: [addon] });
    expect(select(en["player.subtitles"])!.value).toBe("addon:0");
    state.tracks = { audio: [track(0, "en")], audioTrack: 0, subtitles: [track(0, "cs")] };
    await act(async () => engine().options.onTracks());
    await settle();
    expect(engine().selectSubtitle).toHaveBeenLastCalledWith(0);
    expect(select(en["player.subtitles"])!.value).toBe("embedded:0");
  });

  it("leaves subtitles the viewer switched off alone when more are named", async () => {
    state.tracks = { audio: [track(0, "en")], audioTrack: 0, subtitles: [track(0, "cs")] };
    await render();
    await pick(select(en["player.subtitles"])!, "off");
    state.tracks = { ...state.tracks, subtitles: [track(0, "cs"), track(1, "en")] };
    await act(async () => engine().options.onTracks());
    await settle();
    expect(engine().selectSubtitle).toHaveBeenLastCalledWith(null);
  });

  it("asks once more when the pieces stop arriving, at the same place with the same tracks", async () => {
    await render();
    await pick(select(en["player.subtitles"])!, "embedded:0");
    const video = host.querySelector("video")!;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    await act(async () => { video.dispatchEvent(new Event("playing", { bubbles: true })); video.currentTime = 600; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    await act(async () => engine().options.onFailure({ kind: "network", code: 1002 }));
    await settle();
    expect(starts).toHaveLength(2);
    expect(engine().options.startAt).toBeCloseTo(600, 0);
    expect(engine().selectSubtitle).toHaveBeenLastCalledWith(0);
    expect(requests).toContain("DELETE /api/online/s1");
    expect([state.most, state.live]).toEqual([1, 1]);
  });

  it("asks after a playback that stopped without a word, and starts anew when it is gone", async () => {
    pingStatus = 404;
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      await act(async () => { root.render(element()); });
      await settle();
      const playing = host.querySelector("video")!;
      Object.defineProperty(playing, "paused", { configurable: true, value: false });
      await act(async () => { playing.dispatchEvent(new Event("playing", { bubbles: true })); });
      for (let second = 3; second < 13; second += 3) {
        playing.currentTime = second;
        await act(async () => { vi.advanceTimersByTime(3_000); });
      }
      await settle();
      expect(requests.filter((request) => request.endsWith("/ping"))).toHaveLength(0);
      await act(async () => { vi.advanceTimersByTime(3_000); });
      await settle();
    } finally { vi.useRealTimers(); }
    await settle();
    expect(starts).toHaveLength(2);
  });

  it("plays on a new element after the sound of the last one was adjusted", async () => {
    await render({ stream: { sourceId: "a1", kind: "remote", playable: true, name: "HTTP" } });
    const before = host.querySelector("video")!;
    captured.add(before);
    await render();
    const now = host.querySelector("video")!;
    expect(now).not.toBe(before);
    expect(engine().video).toBe(now);
    expect([starts.length, state.most]).toEqual([1, 1]);
    await act(async () => { now.volume = 0.4; now.dispatchEvent(new Event("volumechange")); });
    expect(localStorage.length).toBeGreaterThan(0);
  });

  it("chooses late subtitles with the addon's of now, not of the start", async () => {
    state.tracks = { audio: [track(0, "de")], audioTrack: 0, subtitles: [] };
    await render({ secondSubtitleLanguage: "en" });
    await render({ secondSubtitleLanguage: "en", subtitles: [{ subtitleId: "a1", lang: "cs", url: "https://example.com/a.srt" } as unknown as Subtitle] });
    expect(select(en["player.subtitles"])!.value).toBe("addon:0");
    state.tracks = { ...state.tracks, subtitles: [track(0, "en")] };
    await act(async () => engine().options.onTracks());
    await settle();
    expect(select(en["player.subtitles"])!.value).toBe("addon:0");
  });

  it("starts again where it was to start when it is lost before it loads", async () => {
    await render({ startAtSeconds: 600 });
    expect(engine().options.startAt).toBe(600);
    await act(async () => engine().options.onFailure({ kind: "network", code: 1002 }));
    await settle();
    expect(starts).toHaveLength(2);
    expect(engine().options.startAt).toBe(600);
  });

  it("counts from the film itself, however long the service plays something else before it", async () => {
    let leadIn = 44.96, made = 0;
    startAnswer = () => json({ id: `s${++made}`, drm: "fairplay", protocol: "dash", manifestUrl: "/m.mpd", licenseUrl: "/l", certificateUrl: "/c", leadIn }, 201);
    const addon = { subtitleId: "a1", lang: "de", url: "https://example.com/a.srt" } as unknown as Subtitle;
    state.tracks = { audio: [track(0, "en")], audioTrack: 0, subtitles: [] };
    await render({ startAtSeconds: 600, subtitles: [addon], subtitleLanguage: "de" });
    expect(engine().options.startAt).toBeCloseTo(644.96, 2);
    const video = host.querySelector("video")!;
    Object.defineProperty(video, "duration", { configurable: true, value: 1044.96 });
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata")); video.dispatchEvent(new Event("durationchange", { bubbles: true }));
      video.dispatchEvent(new Event("playing", { bubbles: true }));
    });
    expect(video.currentTime).toBeCloseTo(644.96, 2);
    expect(host.querySelector(".timeline-bar")!.getAttribute("aria-valuemax")).toBe("1000");
    expect(host.querySelector("track")?.getAttribute("src")).toContain("offset=-44.960");
    await act(async () => { video.currentTime = 744.96; video.dispatchEvent(new Event("timeupdate", { bubbles: true })); });
    expect(host.querySelector(".timeline-bar")!.getAttribute("aria-valuenow")).toBe("700");
    // The next playback comes with another trailer; the place in the film stays.
    leadIn = 29.96;
    await act(async () => engine().options.onFailure({ kind: "network", code: 1002 }));
    await settle();
    expect(starts).toHaveLength(2);
    expect(engine().options.startAt).toBeCloseTo(729.96, 2);
  });

  it("plays what comes before the film when it starts from the beginning", async () => {
    startAnswer = () => json({ id: "s1", drm: "fairplay", protocol: "dash", manifestUrl: "/m.mpd", licenseUrl: "/l", certificateUrl: "/c", leadIn: 44.96 }, 201);
    await render();
    expect(engine().options.startAt).toBe(0);
    expect(host.querySelector("video")!.currentTime).toBe(0);
  });

  it("keeps the tracks picked by hand when a new playback lists them in another order", async () => {
    await render();
    await pick(select(en["player.audioTrack"])!, "0");
    await pick(select(en["player.subtitles"])!, "embedded:1");
    state.tracks = { audio: [track(0, "cs"), track(1, "en")], audioTrack: 0, subtitles: [track(0, "cs"), track(1, "en")] };
    await act(async () => engine().options.onFailure({ kind: "network", code: 1002 }));
    await settle();
    expect(engine().selectAudio).toHaveBeenLastCalledWith(1);
    expect(engine().selectSubtitle).toHaveBeenLastCalledWith(0);
  });

  it("does not ask again after the service refused the licence", async () => {
    await render();
    await act(async () => engine().options.onFailure({ kind: "license", code: 6007, messageKey: "err.onlineLicenseRefused" }));
    await settle();
    expect(starts).toHaveLength(1);
    expect(host.textContent).toContain(en["err.onlineLicenseRefused"]);
    expect(state.live).toBe(0);
  });

  it("says why the server did not start it", async () => {
    startAnswer = () => json({ error: "x", messageKey: "err.onlineUnavailable" }, 502);
    await render();
    expect(state.opened).toHaveLength(0);
    expect(host.textContent).toContain(en["err.onlineUnavailable"]);
  });

  it("never has two players on one video: the next film waits for the last one to let go", async () => {
    await render();
    let release = () => {};
    state.closing = new Promise<void>((resolve) => { release = resolve; });
    await act(async () => { root.render(element({ stream: { ...online, sourceId: "o2" } })); });
    await settle();
    expect(starts).toHaveLength(2);
    expect(state.opened).toHaveLength(1);
    await act(async () => release());
    await settle();
    expect(state.opened).toHaveLength(2);
    expect(state.most).toBe(1);
  });
});

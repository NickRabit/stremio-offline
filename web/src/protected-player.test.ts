import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TimedText } from "./text-track-cues";
import type { OnlineAccess } from "./types";

interface Displayer { append(items: TimedText[]): void; remove(start: number, end: number): boolean; setTextVisibility(on: boolean): void }
const shaka = vi.hoisted(() => {
  const state = { players: [] as FakePlayer[], loadError: undefined as unknown, loading: undefined as Promise<void> | undefined, attaching: undefined as Promise<void> | undefined, leaving: undefined as Promise<void> | undefined, installed: vi.fn(), audio: [] as Record<string, unknown>[], text: [] as Record<string, unknown>[] };
  class FakePlayer {
    config: Record<string, never> = {};
    calls: string[] = [];
    listeners = new Map<string, ((event: unknown) => void)[]>();
    selectAudioTrack = vi.fn();
    selectTextTrack = vi.fn();
    filters: ((type: number, request: Record<string, unknown>) => void)[] = [];
    constructor() { state.players.push(this); }
    getNetworkingEngine() { return { registerRequestFilter: (filter: (type: number, request: Record<string, unknown>) => void) => { this.filters.push(filter); } }; }
    configure(value: Record<string, never>) { this.config = value; }
    addEventListener(name: string, listener: (event: unknown) => void) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]); }
    emit(name: string, detail?: unknown) { for (const listener of this.listeners.get(name) ?? []) listener({ detail }); }
    async attach() { this.calls.push("attach"); await state.attaching; }
    async load(...args: unknown[]) { this.calls.push(`load ${JSON.stringify(args)}`); await state.loading; if (state.loadError) throw state.loadError; }
    async destroy() { this.calls.push("destroy"); await state.leaving; }
    getAudioTracks() { return state.audio; }
    getTextTracks() { return state.text; }
  }
  return { state, FakePlayer };
});
vi.mock("shaka-player/dist/shaka-player.compiled.js", () => ({
  default: { Player: shaka.FakePlayer, polyfill: { installAll: shaka.state.installed }, net: { NetworkingEngine: { RequestType: { MANIFEST: 0, LICENSE: 2 } } }, util: { Error: { Severity: { CRITICAL: 2, RECOVERABLE: 1 } } } },
}));
import { failureOf, keyIdOf, openProtected } from "./protected-player";

class FakeTrack extends EventTarget {
  mode = "disabled"; cues: Array<{ startTime: number; endTime: number; text: string }> = [];
  constructor(readonly language = "", readonly label = "", readonly kind = "subtitles") { super(); }
  addCue(cue: { startTime: number; endTime: number; text: string }) { this.cues.push(cue); }
  removeCue(cue: { startTime: number; endTime: number; text: string }) { this.cues = this.cues.filter((held) => held !== cue); }
}
class FakeTracks extends EventTarget {
  items: FakeTrack[] = [];
  [Symbol.iterator]() { return this.items[Symbol.iterator](); }
  add(track: FakeTrack) { this.items.push(track); this.dispatchEvent(new Event("addtrack")); return track; }
}
const element = (added: FakeTrack[] = []) => {
  const textTracks = new FakeTracks();
  return { textTracks, addTextTrack: () => textTracks.add(new FakeTrack()), addEventListener: vi.fn(), removeEventListener: vi.fn(), querySelectorAll: () => added.map((track) => ({ track })) };
};
const open = async (access: Partial<OnlineAccess> = {}, video = element(), signal = new AbortController().signal) => {
  const onTracks = vi.fn(), onFailure = vi.fn();
  const engine = await openProtected(video as unknown as HTMLVideoElement, { drm: "widevine", protocol: "dash", manifestUrl: "/m.mpd", licenseUrl: "/l", ...access }, { startAt: 90, onTracks, onFailure, signal });
  return { engine, onTracks, onFailure, player: shaka.state.players.at(-1)!, video };
};
const fairplay: Partial<OnlineAccess> = { drm: "fairplay", protocol: "hls", manifestUrl: "/m.m3u8", certificateUrl: "/c" };
const lines = (engine: { textTrack: TextTrack }) => (engine.textTrack as unknown as FakeTrack).cues.map((cue) => [cue.startTime, cue.endTime, cue.text]);

beforeEach(() => {
  shaka.state.players.length = 0; shaka.state.loadError = undefined; shaka.state.loading = undefined; shaka.state.attaching = undefined; shaka.state.leaving = undefined; shaka.state.audio = []; shaka.state.text = [];
  vi.stubGlobal("VTTCue", class { constructor(public startTime: number, public endTime: number, public text: string) {} });
});
afterEach(() => vi.unstubAllGlobals());

describe("opening a protected film", () => {
  it("asks this server for the licence and starts where the viewer left", async () => {
    const { player } = await open();
    expect(player.config).toMatchObject({ drm: { servers: { "com.widevine.alpha": "/l" } } });
    expect(player.calls).toEqual(["attach", 'load ["/m.mpd",90,"application/dash+xml"]']);
  });

  it("says so when the engine itself does not arrive", async () => {
    vi.resetModules();
    shaka.state.installed.mockImplementationOnce(() => { throw new TypeError("Failed to fetch dynamically imported module"); });
    const fresh = await import("./protected-player");
    const onFailure = vi.fn();
    await expect(fresh.openProtected(element() as unknown as HTMLVideoElement, { drm: "widevine", protocol: "dash", manifestUrl: "/m", licenseUrl: "/l" }, { startAt: 0, onTracks: vi.fn(), onFailure, signal: new AbortController().signal })).rejects.toThrow();
    expect(onFailure.mock.calls).toEqual([[{ kind: "network", code: 0 }]]);
    expect(shaka.state.players).toHaveLength(0);
  });

  it("gives Safari the certificate and leaves the lists to it", async () => {
    const { player } = await open(fairplay);
    expect(player.config).toMatchObject({
      drm: { servers: { "com.apple.fps": "/l" }, advanced: { "com.apple.fps": { serverCertificateUri: "/c" } } },
      streaming: { useNativeHlsForFairPlay: true },
    });
  });

  it("plays such a film in Safari itself when the service wants the key named otherwise", async () => {
    vi.stubGlobal("ManagedMediaSource", class {});
    const { player, engine } = await open({ ...fairplay, keyName: "bare" });
    expect(player.config).toMatchObject({ streaming: { useNativeHlsForFairPlay: false } });
    expect(player.calls).toEqual(["attach", 'load ["/m.m3u8",90,"application/x-mpegurl"]']);
    const shown = (player.config as unknown as { textDisplayFactory(): Displayer }).textDisplayFactory();
    shown.append([{ startTime: 1, endTime: 2, payload: "Ahoj" } as TimedText]);
    expect(lines(engine)).toEqual([[1, 2, "Ahoj"]]);
  });

  it("says that the browser cannot when such a film has no buffer to go to", async () => {
    const onFailure = vi.fn();
    await expect(openProtected(element() as unknown as HTMLVideoElement, { drm: "fairplay", protocol: "hls", manifestUrl: "/m.m3u8", licenseUrl: "/l", certificateUrl: "/c", keyName: "bare" }, { startAt: 0, onTracks: vi.fn(), onFailure, signal: new AbortController().signal })).rejects.toThrow(/no buffer/);
    expect(onFailure.mock.calls).toEqual([[{ kind: "media", code: 0 }]]);
    expect(shaka.state.players).toHaveLength(0);
  });

  it("reads HLS lists itself under Widevine and shows their subtitles", async () => {
    const { player, engine } = await open({ protocol: "hls", manifestUrl: "/m.m3u8" });
    expect(player.config).toMatchObject({ drm: { servers: { "com.widevine.alpha": "/l" } } });
    expect(player.calls).toEqual(["attach", 'load ["/m.m3u8",90,"application/x-mpegurl"]']);
    const shown = (player.config as unknown as { textDisplayFactory(): Displayer }).textDisplayFactory();
    shown.append([{ startTime: 1, endTime: 2, payload: "Ahoj" } as TimedText]);
    expect(lines(engine)).toEqual([[1, 2, "Ahoj"]]);
  });

  it("lets Shaka play FairPlay with a DASH manifest through MSE", async () => {
    const { player } = await open({ ...fairplay, protocol: "dash", manifestUrl: "/m.mpd" });
    expect(player.config).toMatchObject({
      drm: {
        servers: { "com.apple.fps": "/l" },
        advanced: { "com.apple.fps": { serverCertificateUri: "/c" } },
        preferredKeySystems: ["com.apple.fps"],
      },
      streaming: { useNativeHlsForFairPlay: false },
    });
    expect(player.calls).toEqual(["attach", 'load ["/m.mpd",90,"application/dash+xml"]']);
  });

  it("names the key a FairPlay licence is asked for", async () => {
    const box = (...bytes: number[]) => String.fromCharCode(0, 0, 0, 32) + "tenc" + String.fromCharCode(1, 0, 0, 0, 0, 0x19, 1, 0, ...bytes);
    const sinf = (text: string) => new TextEncoder().encode(JSON.stringify({ sinf: [btoa(text)] }));
    const key = Array.from({ length: 16 }, (_, index) => index * 16 + 1);
    const hex = "0111213141516171" + "8191a1b1c1d1e1f1";
    expect(keyIdOf("sinf", sinf(box(...key)))).toBe(hex);
    expect(keyIdOf("sinf", sinf(box(1, 2)))).toBeUndefined();
    expect(keyIdOf("sinf", sinf("no box here, only a long text"))).toBeUndefined();
    const several = (...boxes: string[]) => new TextEncoder().encode(JSON.stringify({ sinf: boxes.map((one) => btoa(one)) }));
    expect(keyIdOf("sinf", several(box(...key), box(...key)))).toBe(hex);
    expect(keyIdOf("sinf", several(box(...key), box(...[...key].reverse())))).toBeUndefined();
    expect(keyIdOf("sinf", new TextEncoder().encode("{"))).toBeUndefined();
    expect(keyIdOf("sinf", new Uint8Array())).toBeUndefined();
    expect(keyIdOf("skd", new TextEncoder().encode("skd://key-1"))).toBeUndefined();

    const { player } = await open({ ...fairplay, protocol: "dash", manifestUrl: "/m.mpd" });
    const passed = (type: number, initDataType: string, initData: Uint8Array) => {
      const request = { uris: ["/l"], initDataType, initData };
      for (const filter of player.filters) filter(type, request);
      return request.uris;
    };
    expect(passed(2, "sinf", sinf(box(...key)))).toEqual([`/l?key=${hex}`]);
    expect(passed(2, "skd", new TextEncoder().encode("skd://key-1"))).toEqual(["/l"]);
    expect(passed(0, "sinf", sinf(box(...key)))).toEqual(["/l"]);
  });

  it("closes everything when the film was left while it opened", async () => {
    let attached = () => {};
    shaka.state.attaching = new Promise((resolve) => { attached = resolve; });
    const left = new AbortController();
    const opening = open({}, element(), left.signal);
    await vi.waitFor(() => expect(shaka.state.players[0]?.calls).toEqual(["attach"]));
    left.abort();
    attached();
    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    expect(shaka.state.players.map((player) => player.calls)).toEqual([["attach", "destroy"]]);
  });

  it("does not wait for an element that is never taken once the player is closed", async () => {
    shaka.state.attaching = new Promise(() => {});
    const left = new AbortController();
    const opening = open({}, element(), left.signal);
    await vi.waitFor(() => expect(shaka.state.players[0]?.calls).toEqual(["attach"]));
    left.abort();
    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
  });

  it("does not wait for a film that never loads once the player is closed", async () => {
    shaka.state.loading = new Promise(() => {});
    const left = new AbortController();
    const opening = open(fairplay, element(), left.signal);
    await vi.waitFor(() => expect(shaka.state.players[0]?.calls).toHaveLength(2));
    left.abort();
    await expect(opening).rejects.toMatchObject({ name: "AbortError" });
    expect(shaka.state.players[0]!.calls.at(-1)).toBe("destroy");
  });

  it("holds the element while a film left early lets go of it, and hears nothing more from that film", async () => {
    shaka.state.attaching = new Promise(() => {});
    let gone = () => {};
    shaka.state.leaving = new Promise((resolve) => { gone = resolve; });
    const video = element();
    const left = new AbortController();
    let free = false;
    const opening = open({}, video, left.signal).catch(() => { free = true; });
    await vi.waitFor(() => expect(shaka.state.players[0]?.calls).toEqual(["attach"]));
    vi.useFakeTimers();
    try {
      left.abort();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(free).toBe(false);
      (shaka.state.players[0]!.config as unknown as { textDisplayFactory: () => Displayer }).textDisplayFactory().append([{ startTime: 0, endTime: 1, payload: "late" } as unknown as TimedText]);
      expect(video.textTracks.items.flatMap((track) => track.cues)).toEqual([]);
      gone();
      await opening;
      expect(free).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("leaves forced subtitles to the player's own choice", async () => {
    const { player } = await open();
    expect(player.config).toMatchObject({ accessibility: { handleForcedSubtitlesAutomatically: false } });
  });

  it("reports a film that did not open once, and lets it go", async () => {
    shaka.state.loadError = { severity: 2, category: 6, code: 6007, data: [{ code: 1001, data: ["/l", 502, '{"messageKey":"err.onlineLicenseRefused"}'] }] };
    const onFailure = vi.fn();
    await expect(openProtected(element() as unknown as HTMLVideoElement, { drm: "widevine", protocol: "dash", manifestUrl: "/m", licenseUrl: "/l" }, { startAt: 0, onTracks: vi.fn(), onFailure, signal: new AbortController().signal })).rejects.toBeDefined();
    expect(onFailure.mock.calls).toEqual([[{ kind: "license", code: 6007, messageKey: "err.onlineLicenseRefused" }]]);
    expect(shaka.state.players[0]!.calls.at(-1)).toBe("destroy");
  });

  it("reports only failures that ended the film, and none after it was closed", async () => {
    const { engine, player, onFailure } = await open();
    player.emit("error", { severity: 1, category: 1, code: 1002 });
    expect(onFailure).not.toHaveBeenCalled();
    await engine.destroy();
    player.emit("error", { severity: 2, category: 1, code: 1002 });
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("tells pieces that do not arrive from a browser that cannot play", () => {
    expect(failureOf({ category: 1, code: 1002 })).toEqual({ kind: "network", code: 1002 });
    expect(failureOf({ category: 1, code: 1001, data: ["", 404, "<html>"] })).toEqual({ kind: "network", code: 1001 });
    expect(failureOf({ category: 6, code: 6001 })).toEqual({ kind: "media", code: 6001 });
    expect(failureOf(new Error("x")).kind).toBe("media");
  });

  it("takes what Safari says of a lost server for lost pieces, and a broken picture for what it is", () => {
    expect(failureOf({ category: 3, code: 3016, data: [4] }, true).kind).toBe("network");
    expect(failureOf(undefined, true).kind).toBe("network");
    expect(failureOf({ category: 3, code: 3016, data: [3] }, true).kind).toBe("media");
    expect(failureOf({ category: 6, code: 6001 }, true).kind).toBe("media");
    expect(failureOf({ category: 3, code: 3016, data: [4] }).kind).toBe("media");
  });
});

describe("its tracks", () => {
  const sound = (over: Record<string, unknown>) => ({ active: false, language: "en", label: null, codecs: "mp4a.40.2", primary: false, roles: [], channelsCount: 2, spatialAudio: false, accessibilityPurpose: null, ...over });

  it("lists the same speech in two codecs once and stays in the codec that plays", async () => {
    const opus = sound({ codecs: "opus", language: "de" });
    shaka.state.audio = [sound({}), sound({ codecs: "opus", active: true }), sound({ language: "de" }), opus, sound({ channelsCount: 6 }), sound({ language: "und" })];
    const { engine, player } = await open();
    expect(engine.tracks().audio.map((track) => [track.index, track.language, track.channels, track.codec])).toEqual([[0, "en", 2, "opus"], [1, "de", 2, "aac"], [2, "en", 6, "aac"], [3, undefined, 2, "aac"]]);
    expect(engine.tracks().audioTrack).toBe(0);
    engine.selectAudio(0);
    expect(player.selectAudioTrack).not.toHaveBeenCalled();
    engine.selectAudio(1);
    expect(player.selectAudioTrack).toHaveBeenCalledWith(opus);
  });

  it("puts the chosen subtitles in one track of its own, shifted as asked", async () => {
    shaka.state.text = [{ id: 7, language: "cs", label: null, forced: false }, { id: 8, language: "en", label: null, forced: true }];
    const { engine, player } = await open();
    const displayer = (player.config as unknown as { textDisplayFactory: () => Displayer }).textDisplayFactory();
    expect(engine.tracks().subtitles.map((track) => [track.language, track.forced])).toEqual([["cs", false], ["en", true]]);
    engine.selectSubtitle(0);
    engine.selectSubtitle(0);
    expect(player.selectTextTrack.mock.calls).toEqual([[shaka.state.text[0]]]);
    const line = { startTime: 1, endTime: 2, payload: "a <b> & c" };
    displayer.append([line, line]);
    displayer.append([line, { startTime: 3, endTime: 4, payload: "", nestedCues: [{ startTime: 3, endTime: 4, payload: "one" }, { startTime: 3, endTime: 4, payload: "", lineBreak: true }, { startTime: 3, endTime: 4, payload: "two" }] }]);
    expect(lines(engine)).toEqual([[1, 2, "a &lt;b&gt; &amp; c"], [3, 4, "one\ntwo"]]);
    engine.setSubtitleDelay(0.5);
    displayer.append([line]);
    expect(lines(engine)).toEqual([[1.5, 2.5, "a &lt;b&gt; &amp; c"], [3.5, 4.5, "one\ntwo"]]);
    displayer.remove(0, 2.2);
    expect(lines(engine)).toEqual([[3.5, 4.5, "one\ntwo"]]);
    engine.selectSubtitle(null);
    expect(lines(engine)).toEqual([]);
  });

  it("tells the film's own subtitles in Safari from the player's and an addon's", async () => {
    const addon = new FakeTrack("cs", "Addon");
    const video = element([addon]);
    video.textTracks.items.push(addon);
    const { engine, onTracks, player } = await open(fairplay, video);
    expect(engine.tracks().subtitles).toEqual([]);
    const english = video.textTracks.add(new FakeTrack("en", "English")), french = video.textTracks.add(new FakeTrack("fr", "French", "forced"));
    video.textTracks.add(new FakeTrack("", "", "metadata"));
    expect(onTracks).toHaveBeenCalled();
    expect(engine.tracks().subtitles.map((track) => [track.index, track.language, track.title, track.forced])).toEqual([[0, "en", "English", false], [1, "fr", "French", true]]);
    engine.selectSubtitle(0);
    english.cues = [{ startTime: 1, endTime: 2, text: "Hello" }];
    english.dispatchEvent(new Event("cuechange"));
    english.dispatchEvent(new Event("cuechange"));
    expect([english.mode, addon.mode]).toEqual(["hidden", "disabled"]);
    expect(lines(engine)).toEqual([[1, 2, "Hello"]]);
    english.mode = "disabled";
    video.textTracks.dispatchEvent(new Event("change"));
    expect(english.mode).toBe("hidden");
    engine.selectSubtitle(1);
    video.textTracks.dispatchEvent(new Event("change"));
    expect([english.mode, french.mode, lines(engine)]).toEqual(["disabled", "hidden", []]);
    english.dispatchEvent(new Event("cuechange"));
    expect(lines(engine)).toEqual([]);
    expect(player.selectTextTrack).not.toHaveBeenCalled();
    const before = onTracks.mock.calls.length;
    await engine.destroy();
    video.textTracks.add(new FakeTrack("de"));
    expect([french.mode, onTracks.mock.calls.length]).toEqual(["disabled", before]);
  });

  it("adds one text track to an element however many films it plays", async () => {
    const video = element();
    const first = await open({}, video);
    await first.engine.destroy();
    const second = await open({}, video);
    expect(second.engine.textTrack).toBe(first.engine.textTrack);
    expect(video.textTracks.items).toHaveLength(1);
  });
});

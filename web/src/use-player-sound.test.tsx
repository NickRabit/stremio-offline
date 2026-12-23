import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { usePlayerSound } from "./use-player-sound";
import type { SoundPrefs } from "./player-sound";
import type { PlaybackSession } from "./types";

const hls = vi.hoisted(() => {
  const value = {
    loaded: true,
    supported: true,
    loadGate: null as Promise<void> | null,
    loadFails: false,
    isSupported: vi.fn(() => value.supported),
    reset() {
      value.loaded = true;
      value.supported = true;
      value.loadGate = null;
      value.loadFails = false;
      value.isSupported.mockClear();
    },
  };
  return value;
});

vi.mock("./hls-loader", () => ({
  hlsIfLoaded: () => hls.loaded ? { isSupported: hls.isSupported } : undefined,
  loadHls: async () => {
    if (hls.loadGate) await hls.loadGate;
    if (hls.loadFails) throw new Error("The module could not be fetched");
    return { isSupported: hls.isSupported };
  },
}));

class FakeParam {
  value = 0;
}

class FakeNode {
  connections: FakeNode[] = [];
  gain = new FakeParam();
  threshold = new FakeParam();
  ratio = new FakeParam();
  knee = new FakeParam();
  attack = new FakeParam();
  release = new FakeParam();
  channelCount = 2;
  channelCountMode: ChannelCountMode = "max";
  channelInterpretation: ChannelInterpretation = "speakers";
  curve: Float32Array | null = null;
  oversample: OverSampleType = "none";

  connect(destination: FakeNode) {
    this.connections.push(destination);
    return destination;
  }

  disconnect() {
    this.connections = [];
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static mode: "immediate" | "pending" = "immediate";
  static resolveResume: () => void = () => {};
  static rejectResume: (error: Error) => void = () => {};

  state: AudioContextState = "suspended";
  readonly destination = Object.assign(new FakeNode(), { maxChannelCount: 8 });
  readonly resumeCalls: number[] = [];
  readonly closeCalls: number[] = [];
  readonly sourceCalls: HTMLVideoElement[] = [];
  readonly sources: FakeNode[] = [];
  readonly nodes: FakeNode[] = [];
  readonly listeners = new Set<() => void>();
  private pendingResume: Promise<void> | null = null;

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  resume = vi.fn(() => {
    this.resumeCalls.push(1);
    if (FakeAudioContext.mode === "immediate") {
      this.state = "running";
      this.emit();
      return Promise.resolve();
    }
    this.pendingResume = new Promise<void>((resolve, reject) => {
      FakeAudioContext.resolveResume = () => {
        this.state = "running";
        this.emit();
        resolve();
      };
      FakeAudioContext.rejectResume = reject;
    });
    return this.pendingResume;
  });

  close = vi.fn(() => {
    this.closeCalls.push(1);
    this.state = "closed";
    this.emit();
    return Promise.resolve();
  });

  addEventListener(_type: string, listener: () => void) {
    this.listeners.add(listener);
  }

  removeEventListener(_type: string, listener: () => void) {
    this.listeners.delete(listener);
  }

  emit() {
    for (const listener of this.listeners) listener();
  }

  private node() {
    const node = new FakeNode();
    this.nodes.push(node);
    return node;
  }

  createMediaElementSource(video: HTMLVideoElement) {
    this.sourceCalls.push(video);
    const node = this.node();
    this.sources.push(node);
    return node;
  }
  createGain() { return this.node(); }
  createChannelSplitter() { return this.node(); }
  createChannelMerger() { return this.node(); }
  createDynamicsCompressor() { return this.node(); }
  createWaveShaper() { return this.node(); }
}

const session = (over: Partial<PlaybackSession> = {}): PlaybackSession => ({
  id: "one",
  mode: "direct",
  url: "/stream",
  offset: 0,
  hardware: false,
  acceleration: false,
  audioTracks: [{ index: 0, codec: "aac", channels: 2 }],
  subtitleTracks: [],
  audioTrack: 0,
  subtitleTrack: null,
  quality: null,
  ...over,
});

type HookValue = ReturnType<typeof usePlayerSound>;

let root: Root;
let host: HTMLDivElement;
let value: HookValue;
let video: HTMLVideoElement;
let paused = false;

function Harness({ currentSession, prefs, hold = false }: { currentSession: PlaybackSession; prefs: SoundPrefs; hold?: boolean }) {
  value = usePlayerSound(video, currentSession, prefs, hold);
  return null;
}

const render = async (currentSession: PlaybackSession, prefs: SoundPrefs, hold = false) => {
  await act(async () => {
    root.render(<Harness currentSession={currentSession} prefs={prefs} hold={hold} />);
  });
  await act(async () => { await Promise.resolve(); });
};

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  hls.reset();
  FakeAudioContext.instances = [];
  FakeAudioContext.mode = "immediate";
  vi.stubGlobal("AudioContext", FakeAudioContext);
  paused = false;
  video = document.createElement("video");
  Object.defineProperty(video, "paused", { configurable: true, get: () => paused });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("usePlayerSound", () => {
  it("creates, resumes and connects on the first use", async () => {
    await render(session(), { dialogue: false, level: false });
    expect(FakeAudioContext.instances).toHaveLength(0);
    expect(value.supported).toBe(true);
    expect(value.eligible).toBe(true);
    expect(hls.isSupported).toHaveBeenCalledTimes(1);

    // A switch turned on: the player sets it and activates in the same gesture.
    await render(session(), { dialogue: true, level: false });
    await act(async () => {
      value.activate();
      await Promise.resolve();
    });
    await flush();

    const context = FakeAudioContext.instances[0]!;
    expect(context.resumeCalls).toHaveLength(1);
    expect(context.sourceCalls).toEqual([video]);
    expect(context.sources[0]!.connections.length).toBeGreaterThan(0);
    expect(value.connected).toBe(true);
    expect(value.waiting).toBe(false);
  });

  it("rechecks Hls.isSupported once the lazy module arrives", async () => {
    hls.loaded = false;
    let releaseLoad!: () => void;
    hls.loadGate = new Promise<void>((resolve) => { releaseLoad = resolve; });
    await render(session(), { dialogue: false, level: false });
    expect(value.supported).toBe(false);
    expect(hls.isSupported).not.toHaveBeenCalled();

    hls.loaded = true;
    releaseLoad();
    await flush();

    expect(value.supported).toBe(true);
    expect(hls.isSupported).toHaveBeenCalledTimes(1);
  });

  it("asks again with the next stream when the module failed to load once", async () => {
    hls.loaded = false;
    hls.loadFails = true;
    await render(session(), { dialogue: false, level: false });
    await flush();
    expect(value.supported).toBe(false);

    // The player's own load succeeds later.
    hls.loadFails = false;
    hls.loaded = true;
    await render(session({ id: "two" }), { dialogue: false, level: false });
    await flush();

    expect(value.supported).toBe(true);
  });

  it("captures an element only once no answer is on its way, so an unfit one plays natively", async () => {
    await render(session(), { dialogue: true, level: false }, true);
    await act(async () => { value.activate(); });
    await flush();
    const context = FakeAudioContext.instances[0]!;
    expect(context.sourceCalls).toHaveLength(0);
    expect(value.connected).toBe(false);

    // The answer was sent before the switch went on and breaks the cap: left to the element.
    await render(session({ id: "two", audioTracks: [{ index: 0, codec: "aac", channels: 8 }] }), { dialogue: true, level: false }, false);
    await flush();
    expect(context.sourceCalls).toHaveLength(0);

    await render(session({ id: "three" }), { dialogue: true, level: false }, false);
    await flush();
    expect(context.sourceCalls).toHaveLength(1);
    expect(value.connected).toBe(true);
  });

  it("never captures an element when the switches are turned off before it was", async () => {
    // Stored on, waiting for a gesture; the viewer turns the switches off instead.
    await render(session(), { dialogue: true, level: false });
    await render(session(), { dialogue: false, level: false });
    await act(async () => { value.activate(); });
    await flush();

    const context = FakeAudioContext.instances[0]!;
    expect(context.state).toBe("running");
    expect(context.sourceCalls).toHaveLength(0);
    expect(value.connected).toBe(false);
  });

  it("waits without connecting when a stored switch has had no gesture", async () => {
    await render(session(), { dialogue: true, level: false });

    expect(FakeAudioContext.instances).toHaveLength(0);
    expect(value.connected).toBe(false);
    expect(value.waiting).toBe(true);
  });

  it("shows the notice when a resume is still pending after play", async () => {
    vi.useFakeTimers();
    paused = true;
    FakeAudioContext.mode = "pending";
    await render(session(), { dialogue: true, level: false });
    await act(async () => { value.activate(); });
    expect(value.waiting).toBe(false);

    paused = false;
    await act(async () => { video.dispatchEvent(new Event("play")); });
    await act(async () => { vi.advanceTimersByTime(1_000); });

    expect(value.connected).toBe(false);
    expect(value.waiting).toBe(true);
    const context = FakeAudioContext.instances[0]!;
    await act(async () => { FakeAudioContext.resolveResume(); });
    await flush();
    expect(value.connected).toBe(true);
    expect(value.waiting).toBe(false);
    expect(context.sourceCalls).toHaveLength(1);
  });

  it("keeps the element unconnected when resume is refused", async () => {
    FakeAudioContext.mode = "pending";
    await render(session(), { dialogue: true, level: false });
    await act(async () => { value.activate(); });
    await act(async () => { FakeAudioContext.rejectResume(new Error("blocked")); });
    await flush();

    expect(value.connected).toBe(false);
    expect(value.waiting).toBe(true);
    expect(FakeAudioContext.instances[0]!.sourceCalls).toHaveLength(0);
  });

  it("disconnects an interruption and reconnects the same source when playback resumes", async () => {
    await render(session(), { dialogue: true, level: false });
    await act(async () => { value.activate(); });
    await flush();
    const context = FakeAudioContext.instances[0]!;
    expect(value.connected).toBe(true);

    await act(async () => {
      context.state = "suspended";
      context.emit();
    });
    await flush();
    expect(value.connected).toBe(false);
    expect(value.waiting).toBe(true);

    await act(async () => { video.dispatchEvent(new Event("play")); });
    await flush();
    expect(value.connected).toBe(true);
    expect(value.waiting).toBe(false);
    expect(context.sourceCalls).toHaveLength(1);
  });

  it("re-plans sessions without creating a second source node", async () => {
    await render(session(), { dialogue: true, level: false });
    await act(async () => { value.activate(); });
    await flush();
    const context = FakeAudioContext.instances[0]!;

    await render(session({ id: "two" }), { dialogue: false, level: true });
    await flush();

    expect(context.sourceCalls).toHaveLength(1);
    expect(value.connected).toBe(true);
    expect(context.nodes.some((node) => node.threshold.value === -28)).toBe(true);
  });

  it("closes the context when the player unmounts", async () => {
    await render(session(), { dialogue: true, level: false });
    await act(async () => { value.activate(); });
    await flush();
    const context = FakeAudioContext.instances[0]!;

    await act(async () => { root.unmount(); });

    expect(context.closeCalls).toHaveLength(1);
    root = createRoot(host);
  });

  it("keeps a captured element audible through the plain pass-through when its stream turns unfit", async () => {
    // An answer the server gave before it knew of the cap: the element is heard only through Web
    // Audio, so dropping the graph would leave it silent.
    await render(session(), { dialogue: true, level: false });
    await act(async () => { value.activate(); });
    await flush();
    const context = FakeAudioContext.instances[0]!;
    expect(value.connected).toBe(true);

    await render(session({ id: "two", audioTracks: [{ index: 0, codec: "aac", channels: 8 }] }), { dialogue: true, level: false });
    await flush();

    expect(value.eligible).toBe(false);
    expect(value.connected).toBe(false);
    expect(context.sourceCalls).toHaveLength(1);
    expect(context.sources[0]!.connections).toEqual([context.destination]);
    expect(context.destination.channelCount).toBe(6);
  });

  it("offers the way back when the context stops under a captured element playing an unfit stream", async () => {
    await render(session(), { dialogue: true, level: false });
    await act(async () => { value.activate(); });
    await flush();
    const context = FakeAudioContext.instances[0]!;
    await render(session({ id: "two", audioTracks: [{ index: 0, codec: "aac", channels: 8 }] }), { dialogue: true, level: false });
    await flush();
    expect(value.eligible).toBe(false);

    await act(async () => {
      context.state = "suspended";
      context.emit();
    });
    await flush();

    expect(value.waiting).toBe(true);
    await act(async () => { video.dispatchEvent(new Event("play")); });
    await flush();
    expect(value.waiting).toBe(false);
    expect(context.sources[0]!.connections).toEqual([context.destination]);
  });

  it("keeps the element's own sound and asks again when the browser refuses a context", async () => {
    vi.stubGlobal("AudioContext", class { constructor() { throw new DOMException("Too many contexts", "NotSupportedError"); } });
    await render(session(), { dialogue: true, level: false });

    await act(async () => { value.activate(); });
    await flush();
    expect(value.connected).toBe(false);
    expect(value.waiting).toBe(true);

    vi.stubGlobal("AudioContext", FakeAudioContext);
    await act(async () => { value.activate(); });
    await flush();
    expect(value.connected).toBe(true);
  });

  it("never connects an ineligible stream", async () => {
    await render(session({ audioTracks: [{ index: 0, codec: "aac", channels: 3 }] }), {
      dialogue: true,
      level: false,
    });
    await act(async () => { value.activate(); });
    await flush();

    expect(value.eligible).toBe(false);
    expect(value.connected).toBe(false);
    expect(FakeAudioContext.instances[0]!.sourceCalls).toHaveLength(0);
  });
});

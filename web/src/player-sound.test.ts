import { describe, expect, it } from "vitest";
import {
  buildSoundGraph,
  limit,
  limitCurve,
  LOUDNESS_COMPRESSOR,
  passThroughChannels,
  planSound,
  readSound,
  soundEligible,
  soundSupported,
  SOUND_LIMITER,
  streamChannels,
  writeSound,
} from "./player-sound";
import type { PlaybackSession } from "./types";

const playback = (over: Partial<PlaybackSession> = {}): PlaybackSession => ({
  id: "session",
  mode: "remux",
  url: "/stream",
  offset: 0,
  hardware: false,
  acceleration: false,
  audioTracks: [],
  subtitleTracks: [],
  audioTrack: 0,
  subtitleTrack: null,
  quality: null,
  ...over,
});

class FakeParam {
  value = 0;
}

class FakeNode {
  connections: Array<{ destination: unknown; output?: number; input?: number }> = [];
  disconnected = 0;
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

  constructor(readonly kind: string) {}

  connect(destination: FakeNode, output?: number, input?: number) {
    this.connections.push({ destination, output, input });
    return destination;
  }

  disconnect() {
    this.disconnected += 1;
    this.connections = [];
  }
}

class FakeContext {
  readonly destination = new FakeNode("destination");
  readonly source = new FakeNode("source");
  readonly created: FakeNode[] = [];

  constructor(maxChannelCount = 8) {
    this.destination.channelCount = 0;
    (this.destination as FakeNode & { maxChannelCount: number }).maxChannelCount = maxChannelCount;
  }

  private node(kind: string) {
    const node = new FakeNode(kind);
    this.created.push(node);
    return node;
  }

  createGain() { return this.node("gain"); }
  createChannelSplitter() { return this.node("splitter"); }
  createChannelMerger() { return this.node("merger"); }
  createDynamicsCompressor() { return this.node("compressor"); }
  createWaveShaper() { return this.node("shaper"); }
}

describe("sound preferences and eligibility", () => {
  it("stores each switch independently and defaults malformed storage to off", () => {
    localStorage.clear();
    expect(readSound()).toEqual({ dialogue: false, level: false });
    localStorage.setItem("player-sound", "{bad");
    expect(readSound()).toEqual({ dialogue: false, level: false });
    writeSound({ dialogue: true, level: false });
    expect(JSON.parse(localStorage.getItem("player-sound")!)).toEqual({ dialogue: true, level: false });
  });

  it("requires both a context constructor and hls.js", () => {
    const withContext = { AudioContext: class {} } as unknown as Window;
    const withWebkit = { webkitAudioContext: class {} } as unknown as Window;
    expect(soundSupported(true, withContext)).toBe(true);
    expect(soundSupported(true, withWebkit)).toBe(true);
    expect(soundSupported(false, withContext)).toBe(false);
    expect(soundSupported(true, {} as Window)).toBe(false);
  });

  it("reads every direct track, or the single mapped output", () => {
    expect(streamChannels(playback({
      mode: "direct",
      audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "ac3", channels: 6 }],
    }))).toEqual([2, 6]);
    expect(streamChannels(playback({
      mode: "direct",
      audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "ac3" }],
    }))).toBeNull();
    expect(streamChannels(playback({ mode: "transcode" }))).toEqual([2]);
    expect(streamChannels(playback({
      mode: "remux",
      copy: { video: true, audio: true },
      playing: { audioChannels: 6 },
    }))).toEqual([6]);
    expect(streamChannels(playback({
      mode: "remux",
      copy: { video: true, audio: true },
    }))).toBeNull();
  });

  it("offers processing only for speaker layouts Web Audio mixes by its published matrix", () => {
    for (const channels of [1, 2, 4, 6]) {
      expect(soundEligible(playback({ mode: "direct", audioTracks: [{ index: 0, codec: "aac", channels }] }))).toBe(true);
    }
    for (const channels of [3, 5, 8]) {
      expect(soundEligible(playback({ mode: "direct", audioTracks: [{ index: 0, codec: "aac", channels }] }))).toBe(false);
    }
    expect(soundEligible(playback({
      mode: "direct",
      audioTracks: [{ index: 0, codec: "aac", channels: 2 }, { index: 1, codec: "aac", channels: 3 }],
    }))).toBe(false);
  });
});

describe("pass-through channels", () => {
  it.each([
    [2, 2],
    [3, 2],
    [5, 4],
    [6, 6],
    [8, 6],
  ])("picks a speaker layout for a maximum of %i", (maximum, expected) => {
    expect(passThroughChannels([6], maximum)).toBe(expected);
    expect(passThroughChannels([2, 6], maximum)).toBe(expected);
  });

  it("does not upmix a mono stream and never drops below one channel", () => {
    expect(passThroughChannels([1], 8)).toBe(1);
    expect(passThroughChannels([6], 1)).toBe(1);
    expect(passThroughChannels([], 8)).toBe(2);
  });
});

describe("the limiter", () => {
  it("keeps the identity through the knee and bounds both signs through tanh", () => {
    expect(limit(0.42)).toBe(0.42);
    expect(limit(0.9)).toBe(0.9);
    expect(limit(-0.9)).toBe(-0.9);
    expect(limit(1)).toBeCloseTo(0.9762, 4);
    expect(limit(-1)).toBeCloseTo(-0.9762, 4);
    expect(limit(1.01)).toBeLessThan(1);
    expect(limit(1.01)).toBeGreaterThan(limit(1));
    expect(limit(-1.01)).toBe(-limit(1.01));
  });

  it("samples 4096 points over the full limited range", () => {
    const curve = limitCurve();
    expect(curve).toHaveLength(4096);
    expect(curve[0]).toBeCloseTo(-limit(1), 7);
    expect(curve[2048]).toBeCloseTo(1 / 4095, 7);
    expect(curve[4095]).toBeCloseTo(limit(1), 7);
    expect(limitCurve(1)).toEqual(new Float32Array([0]));
  });
});

describe("sound plans", () => {
  it("describes all four switch combinations", () => {
    expect(planSound({ dialogue: false, level: false }, [2])).toEqual({
      mode: "pass-through",
      counts: [2],
      stages: [],
    });
    expect(planSound({ dialogue: true, level: false }, [6])).toMatchObject({
      mode: "processed",
      stages: ["input", "dialogue", "limiter", "shaper"],
      dialogue: { sideGain: 0.5 },
      limiter: SOUND_LIMITER,
      shaper: { curvePoints: 4096, oversample: "none" },
    });
    expect(planSound({ dialogue: false, level: true }, [2])).toMatchObject({
      stages: ["input", "level", "limiter", "shaper"],
      level: LOUDNESS_COMPRESSOR,
    });
    expect(planSound({ dialogue: true, level: true }, [4])).toMatchObject({
      stages: ["input", "dialogue", "level", "limiter", "shaper"],
      dialogue: { sideGain: 0.5 },
      level: LOUDNESS_COMPRESSOR,
    });
  });
});

describe("sound graph construction", () => {
  it("connects straight through with a speaker layout when both switches are off", () => {
    const context = new FakeContext(3);
    const graph = buildSoundGraph(context as unknown as BaseAudioContext, context.source as unknown as AudioNode, {
      dialogue: false,
      level: false,
    }, [6]);

    expect(context.destination.channelCount).toBe(2);
    expect(context.destination.channelInterpretation).toBe("speakers");
    expect(context.source.connections).toEqual([{ destination: context.destination, output: undefined, input: undefined }]);
    expect(context.created).toEqual([]);
    graph.dispose();
    expect(context.source.disconnected).toBe(1);
  });

  it("wires the stereo input, dialogue matrix, loudness stage and bound in order", () => {
    const context = new FakeContext();
    const graph = buildSoundGraph(context as unknown as BaseAudioContext, context.source as unknown as AudioNode, {
      dialogue: true,
      level: true,
    }, [6]);

    const gains = context.created.filter((node) => node.kind === "gain");
    const splitter = context.created.find((node) => node.kind === "splitter")!;
    const merger = context.created.find((node) => node.kind === "merger")!;
    const compressors = context.created.filter((node) => node.kind === "compressor");
    const shaper = context.created.find((node) => node.kind === "shaper")!;
    const input = gains[0]!;

    expect(input.channelCount).toBe(2);
    expect(input.channelCountMode).toBe("explicit");
    expect(input.channelInterpretation).toBe("speakers");
    expect(input.gain.value).toBe(1);
    expect(context.source.connections[0]?.destination).toBe(input);
    expect(input.connections[0]?.destination).toBe(splitter);
    expect(compressors).toHaveLength(2);
    expect(compressors[0]!.threshold.value).toBe(-28);
    expect(compressors[0]!.ratio.value).toBe(4);
    expect(compressors[0]!.knee.value).toBe(6);
    expect(compressors[0]!.attack.value).toBe(0.01);
    expect(compressors[0]!.release.value).toBe(0.25);
    expect(compressors[1]!.threshold.value).toBe(-3);
    expect(compressors[1]!.ratio.value).toBe(20);
    expect(compressors[1]!.knee.value).toBe(0);
    expect(compressors[1]!.attack.value).toBe(0.001);
    expect(compressors[1]!.release.value).toBe(0.1);
    expect(compressors[0]!.connections[0]?.destination).toBe(compressors[1]!);
    expect(compressors[1]!.connections[0]?.destination).toBe(shaper);
    expect(shaper.curve).toEqual(limitCurve());
    expect(shaper.oversample).toBe("none");
    expect(shaper.connections[0]?.destination).toBe(context.destination);
    expect(context.destination.channelCount).toBe(2);
    expect(merger).toBeDefined();

    graph.dispose();
    expect(context.created.every((node) => node.disconnected === 1)).toBe(true);
  });

  it("omits only the disabled processing stage", () => {
    for (const prefs of [
      { dialogue: true, level: false },
      { dialogue: false, level: true },
    ]) {
      const context = new FakeContext();
      buildSoundGraph(context as unknown as BaseAudioContext, context.source as unknown as AudioNode, prefs, [2]);
      expect(context.created.filter((node) => node.kind === "splitter")).toHaveLength(prefs.dialogue ? 1 : 0);
      expect(context.created.filter((node) => node.kind === "compressor")).toHaveLength(prefs.level ? 2 : 1);
    }
  });
});

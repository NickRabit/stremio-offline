import type { PlaybackSession } from "./types";

const KEY = "player-sound";
const KNEE = 0.9;
const SPEAKER_COUNTS = [1, 2, 4, 6] as const;

export type SoundPrefs = { dialogue: boolean; level: boolean };
export type CompressorSettings = {
  threshold: number;
  ratio: number;
  knee: number;
  attack: number;
  release: number;
};

export interface SoundPlan {
  mode: "pass-through" | "processed";
  counts: number[];
  stages: Array<"input" | "dialogue" | "level" | "limiter" | "shaper">;
  input?: {
    gain: 1;
    channelCount: 2;
    channelCountMode: "explicit";
    channelInterpretation: "speakers";
  };
  dialogue?: { sideGain: 0.5 };
  level?: CompressorSettings;
  limiter?: CompressorSettings;
  shaper?: { curvePoints: 4096; oversample: "none" };
}

export const DIALOGUE_SIDE_GAIN = 0.5;
export const LOUDNESS_COMPRESSOR: CompressorSettings = {
  threshold: -28,
  ratio: 4,
  knee: 6,
  attack: 0.01,
  release: 0.25,
};
export const SOUND_LIMITER: CompressorSettings = {
  threshold: -3,
  ratio: 20,
  knee: 0,
  attack: 0.001,
  release: 0.1,
};

export function readSound(): SoundPrefs {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (typeof stored !== "object" || stored === null) return { dialogue: false, level: false };
    const value = stored as Partial<SoundPrefs>;
    return { dialogue: value.dialogue === true, level: value.level === true };
  } catch {
    return { dialogue: false, level: false };
  }
}

export function writeSound(prefs: SoundPrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({ dialogue: prefs.dialogue === true, level: prefs.level === true }));
  } catch { /* storage may be unavailable */ }
}

export function soundSupported(hlsSupported: boolean, win: Window = window): boolean {
  const audioWindow = win as Window & {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
  };
  return hlsSupported && typeof (audioWindow.AudioContext ?? audioWindow.webkitAudioContext) === "function";
}

export function streamChannels(session: PlaybackSession): number[] | null {
  if (session.mode === "direct") {
    const counts = session.audioTracks.map((track) => track.channels);
    return counts.some((count): count is undefined => count === undefined) ? null : counts as number[];
  }
  if (session.copy?.audio) {
    const count = session.playing?.audioChannels;
    return count === undefined ? null : [count];
  }
  return [session.playing?.audioChannels ?? 2];
}

export function soundEligible(session: PlaybackSession): boolean {
  // Protected sound taken out of the element would come back silent, and so would the app's own playlist.
  if (session.online || session.engine) return false;
  const counts = streamChannels(session);
  return counts !== null && counts.every((count) => (SPEAKER_COUNTS as readonly number[]).includes(count));
}

export function passThroughChannels(counts: number[], maxChannelCount: number): 1 | 2 | 4 | 6 {
  const available = counts.length ? Math.max(...counts) : 0;
  const selected = [...SPEAKER_COUNTS].reverse().find((count) => count <= available && count <= maxChannelCount);
  if (selected !== undefined) return selected;
  return maxChannelCount >= 2 ? 2 : 1;
}

export function limit(x: number): number {
  if (Math.abs(x) <= KNEE) return x;
  const bounded = KNEE + (1 - KNEE) * Math.tanh((Math.abs(x) - KNEE) / (1 - KNEE));
  return x < 0 ? -bounded : bounded;
}

export function limitCurve(points = 4096): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(points);
  for (let index = 0; index < points; index += 1) {
    const x = points === 1 ? 0 : index * 2 / (points - 1) - 1;
    curve[index] = limit(x);
  }
  return curve;
}

export function planSound(prefs: SoundPrefs, counts: number[]): SoundPlan {
  if (!prefs.dialogue && !prefs.level) {
    return { mode: "pass-through", counts: [...counts], stages: [] };
  }
  return {
    mode: "processed",
    counts: [...counts],
    stages: [
      "input",
      ...(prefs.dialogue ? ["dialogue" as const] : []),
      ...(prefs.level ? ["level" as const] : []),
      "limiter",
      "shaper",
    ],
    input: { gain: 1, channelCount: 2, channelCountMode: "explicit", channelInterpretation: "speakers" },
    ...(prefs.dialogue ? { dialogue: { sideGain: DIALOGUE_SIDE_GAIN } } : {}),
    ...(prefs.level ? { level: { ...LOUDNESS_COMPRESSOR } } : {}),
    limiter: { ...SOUND_LIMITER },
    shaper: { curvePoints: 4096, oversample: "none" },
  };
}

function setCompressor(node: DynamicsCompressorNode, settings: CompressorSettings): void {
  node.threshold.value = settings.threshold;
  node.ratio.value = settings.ratio;
  node.knee.value = settings.knee;
  node.attack.value = settings.attack;
  node.release.value = settings.release;
}

export function buildSoundGraph(
  ctx: BaseAudioContext,
  source: AudioNode,
  prefs: SoundPrefs,
  counts: number[],
): { dispose(): void } {
  const plan = planSound(prefs, counts);
  const nodes: AudioNode[] = [];
  const keep = <T extends AudioNode>(node: T): T => {
    nodes.push(node);
    return node;
  };
  const gain = (value: number) => {
    const node = keep(ctx.createGain());
    node.gain.value = value;
    return node;
  };
  const dispose = () => {
    try { source.disconnect(); } catch { /* the context may already be closed */ }
    for (const node of nodes) {
      try { node.disconnect(); } catch { /* the context may already be closed */ }
    }
  };

  if (plan.mode === "pass-through") {
    ctx.destination.channelCount = passThroughChannels(counts, ctx.destination.maxChannelCount);
    ctx.destination.channelInterpretation = "speakers";
    source.connect(ctx.destination);
    return { dispose };
  }

  const input = gain(1);
  input.channelCount = 2;
  input.channelCountMode = "explicit";
  input.channelInterpretation = "speakers";
  source.connect(input);
  let current: AudioNode = input;

  if (prefs.dialogue) {
    const splitter = keep(ctx.createChannelSplitter(2));
    current.connect(splitter);
    const leftToMid = gain(0.5);
    const rightToMid = gain(0.5);
    const leftToSide = gain(0.5);
    const rightToSide = gain(-0.5);
    splitter.connect(leftToMid, 0);
    splitter.connect(leftToSide, 0);
    splitter.connect(rightToMid, 1);
    splitter.connect(rightToSide, 1);

    const mid = gain(1);
    const side = gain(1);
    leftToMid.connect(mid);
    rightToMid.connect(mid);
    leftToSide.connect(side);
    rightToSide.connect(side);
    const halfSide = gain(DIALOGUE_SIDE_GAIN);
    side.connect(halfSide);

    const left = gain(1);
    const right = gain(1);
    mid.connect(left);
    halfSide.connect(left);
    mid.connect(right);
    const invertedSide = gain(-1);
    halfSide.connect(invertedSide);
    invertedSide.connect(right);

    const merger = keep(ctx.createChannelMerger(2));
    left.connect(merger, 0, 0);
    right.connect(merger, 0, 1);
    current = merger;
  }

  if (prefs.level) {
    const level = keep(ctx.createDynamicsCompressor());
    setCompressor(level, LOUDNESS_COMPRESSOR);
    current.connect(level);
    current = level;
  }

  const limiter = keep(ctx.createDynamicsCompressor());
  setCompressor(limiter, SOUND_LIMITER);
  const shaper = keep(ctx.createWaveShaper());
  shaper.curve = limitCurve();
  shaper.oversample = "none";
  current.connect(limiter);
  limiter.connect(shaper);

  ctx.destination.channelCount = 2;
  ctx.destination.channelInterpretation = "speakers";
  shaper.connect(ctx.destination);
  return { dispose };
}

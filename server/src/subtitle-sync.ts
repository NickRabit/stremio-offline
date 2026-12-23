import { servedTimingLine } from "./vtt.js";
export const SYNC = {
  sampleRate: 16_000,
  fftSize: 512,
  hopSamples: 160,
  frameSeconds: 0.01,
  noiseFloorPercentile: 0.1,
  energyMarginDb: 9,
  loudHalfPercentile: 0.5,
  speechMinRunSeconds: 0.15,
  speechHangoverSeconds: 0.2,
  noiseDominatedFraction: 0.7,
  minSpeechFraction: 0.05,
  cueMaxSeconds: 8,
  windowCount: 4,
  windowSeconds: 300,
  windowStartFraction: 0.08,
  windowEndFraction: 0.88,
  shortFilmSeconds: 12 * 60,
  middleStartFraction: 0.1,
  middleEndFraction: 0.9,
  minUsableAudioSeconds: 4 * 60,
  stretches: [1, 25 / 23.976, 23.976 / 25, 25 / 24, 24 / 25],
  searchMinSeconds: -90,
  searchMaxSeconds: 90,
  coarseStepSeconds: 0.1,
  fineStepSeconds: 0.01,
  fineRadiusSeconds: 0.5,
  /** The averaged correlation's peak over the best one more than `peakExclusionSeconds` away. */
  peakMargin: 0.03,
  peakExclusionSeconds: 1.5,
  /** A window supports the answer when its own peak lies this close to it. */
  supportToleranceSeconds: 0.5,
  /** How much better a window's own peak must be than the answer for the window to contradict it. */
  contradictionMargin: 0.1,
  minUsableWindows: 3,
  minSupportingWindows: 2,
  minSupportFraction: 0.5,
  minOverallCoverage: 0.08,
  minWindowCoverage: 0.04,
  minCoveredSupportingWindows: 2,
  inStepSeconds: 0.15,
  /** Another stretch replaces the unit one only with a peak this much higher. */
  unitStretchScoreMargin: 0.02,
} as const;

export const SYNC_ALGORITHM = 2;

export interface CueSpan {
  start: number;
  end: number;
}

export interface SyncWindow {
  start: number;
  frames: Uint8Array;
}

export type SyncOutcome =
  | { outcome: "shifted"; shift: number; stretch: number }
  | { outcome: "inStep" }
  | { outcome: "unsure" };

const TIMESTAMP = String.raw`(?:\d+:)?\d{2}:\d{2}\.\d{3}`;
const TIMING_LINE = new RegExp(`^(${TIMESTAMP})\\s+-->\\s+(${TIMESTAMP})(?:\\s+.*)?$`);
const SPEAKER_LABEL = /^\s*(?:[-–—]\s*)?\p{Lu}[\p{Lu}\p{N} .'_-]{0,39}:\s*/u;
const MUSIC_MARK = /[♪♫#]/u;
const LETTER = /\p{L}/u;

function parseTimestamp(value: string): number {
  const parts = value.split(":");
  const seconds = Number(parts.pop());
  const minutes = Number(parts.pop());
  const hours = parts.length === 0 ? 0 : Number(parts.pop());
  return hours * 3_600 + minutes * 60 + seconds;
}

function decodeEntities(value: string): string {
  return value.replace(/&(#x[\da-f]+|#\d+|amp|lt|gt|nbsp);/gi, (entity, body: string) => {
    const lower = body.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    if (lower === "nbsp") return " ";
    const code = lower.startsWith("#x") ? Number.parseInt(lower.slice(2), 16) : Number.parseInt(lower.slice(1), 10);
    return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}

function isWrapped(value: string, opening: string, closing: string): boolean {
  return value.startsWith(opening) && value.endsWith(closing);
}

function isMusicOnly(value: string): boolean {
  if ([...value].every((character) => MUSIC_MARK.test(character) || /\s/u.test(character))) return true;
  const first = value.at(0);
  const last = value.at(-1);
  return first !== undefined && last !== undefined && MUSIC_MARK.test(first) && MUSIC_MARK.test(last);
}

function isSoundDescription(value: string): boolean {
  return isWrapped(value, "[", "]") || isWrapped(value, "(", ")") || isWrapped(value, "*", "*");
}

function withoutTags(text: string): string {
  let current = text;
  for (let previous = ""; current !== previous;) {
    previous = current;
    current = current.replace(/<[^>]*>/g, "");
  }
  return current;
}

/** A cue line's words without markup, escaped markup included: `&lt;i&gt;♪ la ♪&lt;/i&gt;` is
 *  music, not dialogue. Only read to tell the two apart, never served, and no bracket survives. */
function plainText(line: string): string {
  return withoutTags(decodeEntities(withoutTags(line))).replace(/[<>]/g, "");
}

function cueLines(lines: string[]): string[] {
  return lines.map((line) => plainText(line).replace(SPEAKER_LABEL, "").trim()).filter(Boolean);
}

function isDialogue(text: string): boolean {
  return LETTER.test(text) && !isMusicOnly(text) && !isSoundDescription(text);
}

export function dialogueCues(vtt: string): CueSpan[] {
  const cues: CueSpan[] = [];
  for (const block of vtt.replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const lines = block.split("\n");
    const timingIndex = lines.findIndex((line) => TIMING_LINE.test(line.trim()));
    if (timingIndex < 0) continue;

    const timing = TIMING_LINE.exec(lines[timingIndex].trim());
    // A cue the served subtitle would not move must not decide how far the others move.
    if (!timing || !servedTimingLine(lines[timingIndex])) continue;
    const start = parseTimestamp(timing[1]);
    const end = parseTimestamp(timing[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > SYNC.cueMaxSeconds) continue;

    // Judged whole, for a description wrapped over two lines, and line by line, for a cue of two
    // descriptions such as "[DOOR SLAMS]" over "(THUNDER)".
    const spoken = cueLines(lines.slice(timingIndex + 1));
    if (!spoken.length || !isDialogue(spoken.join(" ")) || !spoken.some(isDialogue)) continue;
    cues.push({ start, end });
  }

  cues.sort((left, right) => left.start - right.start || left.end - right.end);
  const merged: CueSpan[] = [];
  for (const cue of cues) {
    const previous = merged.at(-1);
    if (previous && cue.start < previous.end) {
      previous.end = Math.max(previous.end, cue.end);
    } else {
      merged.push({ ...cue });
    }
  }
  return merged;
}

export function isForcedLabel(label: string | undefined): boolean {
  if (!label) return false;
  if (label.toLowerCase().includes("forced")) return true;
  const name = label.split(/[\\/]/).at(-1) ?? "";
  return /\.forced\./i.test(name);
}

function percentile(values: Float64Array, fraction: number): number {
  const sorted = values.slice().sort();
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * fraction))] ?? 0;
}

function smoothSpeech(candidates: Uint8Array, minRun: number, hangover: number): Uint8Array {
  const speech = new Uint8Array(candidates.length);
  let index = 0;
  while (index < candidates.length) {
    if (!candidates[index]) {
      index++;
      continue;
    }
    let end = index + 1;
    while (end < candidates.length && candidates[end]) end++;
    if (end - index >= minRun) {
      // Padded on both sides: a hangover after the run only would move every detected sentence
      // later than its cue, and the search would report that bias as a shift.
      const pad = Math.floor(hangover / 2);
      speech.fill(1, Math.max(0, index - pad), Math.min(candidates.length, end + hangover - pad));
    }
    index = end;
  }
  return speech;
}

export function speechFrames(pcm: Int16Array, sampleRate: number): Uint8Array {
  if (sampleRate <= 0 || pcm.length === 0) return new Uint8Array();
  const hopSamples = Math.max(1, Math.round(sampleRate * SYNC.frameSeconds));
  const frameCount = Math.floor(pcm.length / hopSamples);
  const energies = new Float64Array(frameCount);
  const scale = 1 / 32_768;

  for (let frame = 0; frame < frameCount; frame++) {
    // Centred on the frame's own time: a window that starts there looks 16 ms ahead, and every
    // sentence would be found that much early.
    const start = frame * hopSamples - SYNC.fftSize / 2;
    let squared = 0;
    for (let index = 0; index < SYNC.fftSize; index++) {
      const sampleIndex = start + index;
      const sample = sampleIndex >= 0 && sampleIndex < pcm.length ? pcm[sampleIndex] * scale : 0;
      squared += sample * sample;
    }
    energies[frame] = squared / SYNC.fftSize;
  }

  // Loudness above the window's own quiet floor. Spectral tests (speech band share, flatness) were
  // tried first and missed real dialogue under music in every title they met, so loudness alone
  // marks speech, and the correlation over minutes of it does the rest.
  // Under a score that never stops, the floor is the music and nearly everything clears it; the
  // window's median then holds the line, so the louder half -- where voices sit over the score --
  // is what counts.
  const floor = Math.max(percentile(energies, SYNC.noiseFloorPercentile), 1e-10);
  const threshold = Math.max(floor * 10 ** (SYNC.energyMarginDb / 10), percentile(energies, SYNC.loudHalfPercentile));
  const candidates = new Uint8Array(frameCount);
  for (let frame = 0; frame < frameCount; frame++) {
    if (energies[frame] > 0 && energies[frame] >= threshold) candidates[frame] = 1;
  }

  const minRun = Math.round(SYNC.speechMinRunSeconds / SYNC.frameSeconds);
  const hangover = Math.round(SYNC.speechHangoverSeconds / SYNC.frameSeconds);
  return smoothSpeech(candidates, minRun, hangover);
}

function speechFraction(frames: Uint8Array): number {
  if (frames.length === 0) return 0;
  let speech = 0;
  for (const frame of frames) speech += frame === 0 ? 0 : 1;
  return speech / frames.length;
}

export function noiseDominated(frames: Uint8Array): boolean {
  return speechFraction(frames) > SYNC.noiseDominatedFraction;
}

/** A window too quiet to say anything: its correlation curve is flat, and a flat curve peaks at
 *  the first shift searched, which would count as support for -90 s. */
export function tooQuiet(frames: Uint8Array): boolean {
  return speechFraction(frames) < SYNC.minSpeechFraction;
}

export function windowPlan(
  duration: number | undefined,
  options: { count?: number; seconds?: number } = {},
): Array<{ start: number; length: number }> | "unsupported" | "unsure" {
  if (duration === undefined || !Number.isFinite(duration) || duration <= 0) return "unsupported";

  const count = options.count ?? SYNC.windowCount;
  const requestedLength = options.seconds ?? SYNC.windowSeconds;
  const short = duration < SYNC.shortFilmSeconds;
  const startFraction = short ? SYNC.middleStartFraction : SYNC.windowStartFraction;
  const endFraction = short ? SYNC.middleEndFraction : SYNC.windowEndFraction;
  const usableStart = duration * startFraction;
  const usableEnd = duration * endFraction;
  const usableLength = usableEnd - usableStart;
  if (count <= 0 || requestedLength <= 0 || usableLength < SYNC.minUsableAudioSeconds) return "unsure";

  const length = Math.min(requestedLength, usableLength / count);
  if (count === 1) return [{ start: usableStart + (usableEnd - usableStart - length) / 2, length }];

  if (length < requestedLength) {
    return Array.from({ length: count }, (_, index) => ({
      start: usableStart + length * index,
      length,
    }));
  }
  const span = usableLength - length;
  return Array.from({ length: count }, (_, index) => ({
    start: usableStart + (span * index) / (count - 1),
    length,
  }));
}

interface PreparedWindow {
  index: number;
  start: number;
  frames: Uint8Array;
  fineMean: number;
  fineNorm: number;
  coarse: Float64Array;
  coarseMean: number;
  coarseNorm: number;
}

interface StretchResult {
  stretch: number;
  shift: number;
  supporting: number[];
  supportCount: number;
  /** The averaged correlation at the peak. */
  score: number;
}

interface ExtendedCue {
  fine: Uint8Array;
  finePrefix: Int32Array;
  coarse: Float64Array;
  coarsePrefix: Float64Array;
  coarseSquarePrefix: Float64Array;
}

function vectorStats(values: Uint8Array | Float64Array): { mean: number; norm: number } {
  let sum = 0;
  for (let index = 0; index < values.length; index++) sum += values[index];
  const mean = values.length === 0 ? 0 : sum / values.length;
  let norm = 0;
  for (let index = 0; index < values.length; index++) {
    const difference = values[index] - mean;
    norm += difference * difference;
  }
  return { mean, norm };
}

function prepareWindow(window: SyncWindow, index: number): PreparedWindow {
  const coarseLength = Math.floor(window.frames.length / 10);
  const coarse = new Float64Array(coarseLength);
  for (let bin = 0; bin < coarseLength; bin++) {
    let total = 0;
    for (let offset = 0; offset < 10; offset++) total += window.frames[bin * 10 + offset];
    coarse[bin] = total / 10;
  }
  const fineStats = vectorStats(window.frames);
  const coarseStats = vectorStats(coarse);
  return {
    index,
    start: window.start,
    frames: window.frames,
    fineMean: fineStats.mean,
    fineNorm: fineStats.norm,
    coarse,
    coarseMean: coarseStats.mean,
    coarseNorm: coarseStats.norm,
  };
}

function buildCueRaster(window: PreparedWindow, cues: CueSpan[], stretch: number): ExtendedCue {
  const fineRadius = Math.round(Math.max(Math.abs(SYNC.searchMinSeconds), Math.abs(SYNC.searchMaxSeconds)) / SYNC.frameSeconds);
  const coarseRadius = Math.round(fineRadius / 10);
  const fine = new Uint8Array(window.frames.length + 2 * fineRadius);
  const coarseLength = Math.floor(window.frames.length / 10) + 2 * coarseRadius;
  const coarse = new Float64Array(coarseLength);

  for (const cue of cues) {
    const start = cue.start * stretch - window.start;
    const end = cue.end * stretch - window.start;
    const first = Math.max(0, Math.ceil((start + fineRadius * SYNC.frameSeconds) / SYNC.frameSeconds - 1e-9));
    const last = Math.min(fine.length, Math.ceil((end + fineRadius * SYNC.frameSeconds) / SYNC.frameSeconds - 1e-9));
    if (last > first) fine.fill(1, first, last);
  }

  for (let bin = 0; bin < coarseLength; bin++) {
    let total = 0;
    for (let offset = 0; offset < 10; offset++) total += fine[bin * 10 + offset] ?? 0;
    coarse[bin] = total / 10;
  }

  const finePrefix = new Int32Array(fine.length + 1);
  for (let index = 0; index < fine.length; index++) finePrefix[index + 1] = finePrefix[index] + fine[index];
  const coarsePrefix = new Float64Array(coarse.length + 1);
  const coarseSquarePrefix = new Float64Array(coarse.length + 1);
  for (let index = 0; index < coarse.length; index++) {
    coarsePrefix[index + 1] = coarsePrefix[index] + coarse[index];
    coarseSquarePrefix[index + 1] = coarseSquarePrefix[index] + coarse[index] * coarse[index];
  }
  return { fine, finePrefix, coarse, coarsePrefix, coarseSquarePrefix };
}

function coarseCorrelation(window: PreparedWindow, cue: ExtendedCue, shiftUnits: number): number {
  const length = window.coarse.length;
  if (length === 0 || window.coarseNorm <= 0) return 0;
  const radius = Math.round(Math.round(Math.max(Math.abs(SYNC.searchMinSeconds), Math.abs(SYNC.searchMaxSeconds)) / SYNC.frameSeconds) / 10);
  const start = radius - shiftUnits;
  const sumCue = cue.coarsePrefix[start + length] - cue.coarsePrefix[start];
  const sumCueSquared = cue.coarseSquarePrefix[start + length] - cue.coarseSquarePrefix[start];
  const cueNorm = sumCueSquared - (sumCue * sumCue) / length;
  if (cueNorm <= 0) return 0;

  let dot = 0;
  for (let index = 0; index < length; index++) dot += window.coarse[index] * cue.coarse[start + index];
  const covariance = dot - window.coarseMean * sumCue;
  return Math.max(-1, Math.min(1, covariance / Math.sqrt(window.coarseNorm * cueNorm)));
}

function fineCorrelation(window: PreparedWindow, cue: ExtendedCue, shiftUnits: number): number {
  const length = window.frames.length;
  if (length === 0 || window.fineNorm <= 0) return 0;
  const radius = Math.round(Math.max(Math.abs(SYNC.searchMinSeconds), Math.abs(SYNC.searchMaxSeconds)) / SYNC.frameSeconds);
  const start = radius - shiftUnits;
  const sumCue = cue.finePrefix[start + length] - cue.finePrefix[start];
  const cueNorm = sumCue - (sumCue * sumCue) / length;
  if (cueNorm <= 0) return 0;

  let dot = 0;
  for (let index = 0; index < length; index++) {
    if (cue.fine[start + index]) dot += window.frames[index];
  }
  const covariance = dot - window.fineMean * sumCue;
  return Math.max(-1, Math.min(1, covariance / Math.sqrt(window.fineNorm * cueNorm)));
}

/** The coarse correlation at every shift of the search, `searchMin..searchMax` in 0.1 s steps. */
function coarseCurve(window: PreparedWindow, cue: ExtendedCue): Float64Array {
  const minCoarse = Math.round(SYNC.searchMinSeconds / SYNC.coarseStepSeconds);
  const maxCoarse = Math.round(SYNC.searchMaxSeconds / SYNC.coarseStepSeconds);
  const curve = new Float64Array(maxCoarse - minCoarse + 1);
  for (let units = minCoarse; units <= maxCoarse; units++) curve[units - minCoarse] = coarseCorrelation(window, cue, units);
  return curve;
}

function peakIndex(curve: Float64Array): number {
  let best = 0;
  for (let index = 1; index < curve.length; index++) if (curve[index] > curve[best]) best = index;
  return best;
}

/**
 * One stretch, judged over every window at once: the windows' correlation curves are averaged, so
 * the true shift, present in each, adds up while each window's chance peaks do not. A single
 * window of film audio is too weak to decide alone -- in real titles a third of them peaked
 * somewhere random -- so a window only has to agree, not to decide.
 */
function scoreStretch(windows: PreparedWindow[], cues: CueSpan[], stretch: number): StretchResult | null {
  const rasters = windows.map((window) => buildCueRaster(window, cues, stretch));
  const curves = windows.map((window, index) => coarseCurve(window, rasters[index]!));
  const average = new Float64Array(curves[0]!.length);
  for (const curve of curves) for (let index = 0; index < curve.length; index++) average[index] += curve[index] / curves.length;

  const minCoarse = Math.round(SYNC.searchMinSeconds / SYNC.coarseStepSeconds);
  const best = peakIndex(average);
  const exclusion = SYNC.peakExclusionSeconds / SYNC.coarseStepSeconds;
  let second = -Infinity;
  for (let index = 0; index < average.length; index++) {
    if (Math.abs(index - best) > exclusion) second = Math.max(second, average[index]);
  }
  if (average[best] - second < SYNC.peakMargin) return null;

  // The fine step, 10 ms within half a second of the coarse peak, on the averaged fine correlation.
  const coarseStepUnits = Math.round(SYNC.coarseStepSeconds / SYNC.frameSeconds);
  const centre = (best + minCoarse) * coarseStepUnits;
  const radius = Math.round(SYNC.fineRadiusSeconds / SYNC.frameSeconds);
  const minFine = Math.round(SYNC.searchMinSeconds / SYNC.frameSeconds);
  const maxFine = Math.round(SYNC.searchMaxSeconds / SYNC.frameSeconds);
  const fineStep = Math.round(SYNC.fineStepSeconds / SYNC.frameSeconds);
  let bestFine = centre;
  let bestFineScore = -Infinity;
  for (let units = Math.max(minFine, centre - radius); units <= Math.min(maxFine, centre + radius); units += fineStep) {
    let score = 0;
    for (let index = 0; index < windows.length; index++) score += fineCorrelation(windows[index]!, rasters[index]!, units);
    if (score > bestFineScore) {
      bestFineScore = score;
      bestFine = units;
    }
  }
  const shift = bestFine * SYNC.frameSeconds;

  const supporting: number[] = [];
  const answer = best;
  for (const [index, curve] of curves.entries()) {
    const own = peakIndex(curve);
    const ownShift = (own + minCoarse) * SYNC.coarseStepSeconds;
    if (Math.abs(ownShift - shift) <= SYNC.supportToleranceSeconds) {
      supporting.push(windows[index]!.index);
    } else if (curve[own]! - curve[answer]! >= SYNC.contradictionMargin) {
      // A window that clearly prefers another timing: part of the film is cut differently, and
      // one shift would put the subtitles wrong there. A window whose peak is merely weak and
      // somewhere else is noise, and does not count against the answer.
      return null;
    }
  }
  if (supporting.length < SYNC.minSupportingWindows || supporting.length / windows.length < SYNC.minSupportFraction) return null;
  return { stretch, shift, supporting, supportCount: supporting.length, score: average[best] };
}

function coverage(windows: PreparedWindow[], supporting: number[], cues: CueSpan[], shift: number, stretch: number): { overall: number; coveredWindows: number } {
  const transformed = cues
    .map((cue) => ({
      start: cue.start * stretch + shift,
      end: cue.end * stretch + shift,
    }))
    .sort((left, right) => left.start - right.start || left.end - right.end);
  let covered = 0;
  let total = 0;
  let coveredWindows = 0;

  for (const index of supporting) {
    const window = windows[index];
    const start = window.start;
    const end = start + window.frames.length * SYNC.frameSeconds;
    let windowCovered = 0;
    for (const cue of transformed) {
      if (cue.end <= start) continue;
      if (cue.start >= end) break;
      windowCovered += Math.max(0, Math.min(end, cue.end) - Math.max(start, cue.start));
    }
    total += end - start;
    covered += windowCovered;
    if (windowCovered / (end - start) >= SYNC.minWindowCoverage) coveredWindows++;
  }
  return { overall: total > 0 ? covered / total : 0, coveredWindows };
}

function coveragePasses(windows: PreparedWindow[], candidate: StretchResult, cues: CueSpan[]): boolean {
  const result = coverage(windows, candidate.supporting, cues, candidate.shift, candidate.stretch);
  return result.overall >= SYNC.minOverallCoverage && result.coveredWindows >= SYNC.minCoveredSupportingWindows;
}

export function measureSync(windows: SyncWindow[], cues: CueSpan[], duration: number): SyncOutcome {
  if (windows.length < SYNC.minUsableWindows || cues.length === 0 || !(duration > 0)) return { outcome: "unsure" };

  const prepared = windows.map(prepareWindow);
  const usable = prepared.filter((window) => window.frames.length > 0 && !noiseDominated(window.frames) && !tooQuiet(window.frames));
  if (usable.length < SYNC.minUsableWindows) return { outcome: "unsure" };

  const eligible = SYNC.stretches
    .map((stretch) => scoreStretch(usable, cues, stretch))
    .filter((candidate): candidate is StretchResult => candidate !== null && coveragePasses(prepared, candidate, cues));
  if (eligible.length === 0) return { outcome: "unsure" };

  // The unit stretch is the common case; another replaces it only with a clearly better peak.
  const unit = eligible.find((candidate) => candidate.stretch === 1);
  let chosen = unit ?? eligible[0]!;
  for (const candidate of eligible) {
    const bar = unit && candidate !== unit ? unit.score + SYNC.unitStretchScoreMargin : chosen.score;
    if (candidate !== chosen && candidate.score > bar && candidate.score > chosen.score) chosen = candidate;
  }

  if (chosen.stretch === 1 && Math.abs(chosen.shift) < SYNC.inStepSeconds) return { outcome: "inStep" };
  return { outcome: "shifted", shift: chosen.shift, stretch: chosen.stretch };
}

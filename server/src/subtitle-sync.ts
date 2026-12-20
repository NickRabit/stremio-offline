export const SYNC = {
  sampleRate: 16_000,
  fftSize: 512,
  hopSamples: 160,
  frameSeconds: 0.01,
  speechBandMinHz: 300,
  speechBandMaxHz: 3_400,
  noiseFloorPercentile: 0.1,
  energyMarginDb: 9,
  speechBandFraction: 0.55,
  spectralFlatnessMin: 0.0001,
  spectralFlatnessMax: 0.35,
  speechMinRunSeconds: 0.15,
  speechHangoverSeconds: 0.2,
  noiseDominatedFraction: 0.7,
  cueMaxSeconds: 8,
  windowCount: 8,
  windowSeconds: 45,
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
  peakMargin: 0.08,
  peakExclusionSeconds: 1.5,
  supportToleranceSeconds: 0.3,
  minNonAbstainingWindows: 5,
  minSupportFraction: 0.7,
  contradictionSeconds: 1,
  minOverallCoverage: 0.08,
  minWindowCoverage: 0.04,
  minCoveredSupportingWindows: 5,
  inStepSeconds: 0.15,
  unitStretchSupportMargin: 2,
} as const;

export const SYNC_ALGORITHM = 1;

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

function cleanCueText(lines: string[]): string {
  return lines
    .map((line) => decodeEntities(line.replace(/<[^>]*>/g, "")).replace(SPEAKER_LABEL, "").trim())
    .filter(Boolean)
    .join(" ");
}

export function dialogueCues(vtt: string): CueSpan[] {
  const cues: CueSpan[] = [];
  for (const block of vtt.replace(/\r\n?/g, "\n").split(/\n{2,}/)) {
    const lines = block.split("\n");
    const timingIndex = lines.findIndex((line) => TIMING_LINE.test(line.trim()));
    if (timingIndex < 0) continue;

    const timing = TIMING_LINE.exec(lines[timingIndex].trim());
    if (!timing) continue;
    const start = parseTimestamp(timing[1]);
    const end = parseTimestamp(timing[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > SYNC.cueMaxSeconds) continue;

    const text = cleanCueText(lines.slice(timingIndex + 1));
    if (!text || !LETTER.test(text) || isMusicOnly(text) || isSoundDescription(text)) continue;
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

function fft(real: Float64Array, imaginary: Float64Array): void {
  const size = real.length;
  for (let index = 1, reversed = 0; index < size; index++) {
    let bit = size >> 1;
    for (; reversed & bit; bit >>= 1) reversed ^= bit;
    reversed ^= bit;
    if (index < reversed) {
      [real[index], real[reversed]] = [real[reversed], real[index]];
      [imaginary[index], imaginary[reversed]] = [imaginary[reversed], imaginary[index]];
    }
  }

  for (let length = 2; length <= size; length <<= 1) {
    const angle = (-2 * Math.PI) / length;
    const stepReal = Math.cos(angle);
    const stepImaginary = Math.sin(angle);
    for (let offset = 0; offset < size; offset += length) {
      let twiddleReal = 1;
      let twiddleImaginary = 0;
      for (let index = 0; index < length / 2; index++) {
        const even = offset + index;
        const odd = even + length / 2;
        const oddReal = real[odd] * twiddleReal - imaginary[odd] * twiddleImaginary;
        const oddImaginary = real[odd] * twiddleImaginary + imaginary[odd] * twiddleReal;
        real[odd] = real[even] - oddReal;
        imaginary[odd] = imaginary[even] - oddImaginary;
        real[even] += oddReal;
        imaginary[even] += oddImaginary;
        const nextReal = twiddleReal * stepReal - twiddleImaginary * stepImaginary;
        twiddleImaginary = twiddleReal * stepImaginary + twiddleImaginary * stepReal;
        twiddleReal = nextReal;
      }
    }
  }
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
  const bandFractions = new Float64Array(frameCount);
  const flatnesses = new Float64Array(frameCount);
  const real = new Float64Array(SYNC.fftSize);
  const imaginary = new Float64Array(SYNC.fftSize);
  const scale = 1 / 32_768;
  const bandStart = Math.ceil((SYNC.speechBandMinHz * SYNC.fftSize) / sampleRate);
  const bandEnd = Math.floor((SYNC.speechBandMaxHz * SYNC.fftSize) / sampleRate);
  const bandBins = Math.max(0, bandEnd - bandStart + 1);

  for (let frame = 0; frame < frameCount; frame++) {
    // Centred on the frame's own time: a window that starts there looks 16 ms ahead, and every
    // sentence would be found that much early.
    const start = frame * hopSamples - SYNC.fftSize / 2;
    let squared = 0;
    real.fill(0);
    imaginary.fill(0);
    for (let index = 0; index < SYNC.fftSize; index++) {
      const sampleIndex = start + index;
      const sample = sampleIndex >= 0 && sampleIndex < pcm.length ? pcm[sampleIndex] * scale : 0;
      real[index] = sample;
      squared += sample * sample;
    }
    const energy = squared / SYNC.fftSize;
    energies[frame] = energy;
    if (energy === 0 || bandBins === 0) continue;

    fft(real, imaginary);
    let bandPower = 0;
    let logPower = 0;
    let flatnessValid = true;
    for (let bin = bandStart; bin <= bandEnd; bin++) {
      const power = real[bin] * real[bin] + imaginary[bin] * imaginary[bin];
      bandPower += power;
      if (power <= 0) {
        flatnessValid = false;
      } else {
        logPower += Math.log(power);
      }
    }
    bandFractions[frame] = (2 * bandPower) / (energy * SYNC.fftSize * SYNC.fftSize);
    if (flatnessValid) {
      const arithmeticMean = bandPower / bandBins;
      flatnesses[frame] = Math.exp(logPower / bandBins) / arithmeticMean;
    }
  }

  const floor = percentile(energies, SYNC.noiseFloorPercentile);
  const energyFactor = 10 ** (SYNC.energyMarginDb / 10);
  const candidates = new Uint8Array(frameCount);
  for (let frame = 0; frame < frameCount; frame++) {
    if (
      energies[frame] > 0 &&
      energies[frame] >= floor * energyFactor &&
      bandFractions[frame] >= SYNC.speechBandFraction &&
      flatnesses[frame] >= SYNC.spectralFlatnessMin &&
      flatnesses[frame] <= SYNC.spectralFlatnessMax
    ) {
      candidates[frame] = 1;
    }
  }

  const minRun = Math.round(SYNC.speechMinRunSeconds / SYNC.frameSeconds);
  const hangover = Math.round(SYNC.speechHangoverSeconds / SYNC.frameSeconds);
  return smoothSpeech(candidates, minRun, hangover);
}

export function noiseDominated(frames: Uint8Array): boolean {
  if (frames.length === 0) return false;
  let speech = 0;
  for (const frame of frames) speech += frame === 0 ? 0 : 1;
  return speech / frames.length > SYNC.noiseDominatedFraction;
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

  const length = short ? Math.min(requestedLength, usableLength / count) : requestedLength;
  if (count === 1) return [{ start: usableStart + (usableEnd - usableStart - length) / 2, length }];

  if (short && length < requestedLength) {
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

interface WindowScore {
  shift: number;
  score: number;
  window: PreparedWindow;
}

interface StretchResult {
  stretch: number;
  shift: number;
  supporting: number[];
  supportCount: number;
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

function scoreWindow(window: PreparedWindow, cue: ExtendedCue): WindowScore | null {
  const coarseStepUnits = Math.round(SYNC.coarseStepSeconds / SYNC.frameSeconds);
  const fineStepUnits = Math.round(SYNC.fineStepSeconds / SYNC.frameSeconds);
  const minFine = Math.round(SYNC.searchMinSeconds / SYNC.fineStepSeconds);
  const maxFine = Math.round(SYNC.searchMaxSeconds / SYNC.fineStepSeconds);
  const minCoarse = Math.round(SYNC.searchMinSeconds / SYNC.coarseStepSeconds);
  const maxCoarse = Math.round(SYNC.searchMaxSeconds / SYNC.coarseStepSeconds);
  const coarseScores = new Float64Array(maxCoarse - minCoarse + 1);
  let bestCoarse = -Infinity;
  let bestCoarseUnits = 0;

  for (let units = minCoarse; units <= maxCoarse; units++) {
    const score = coarseCorrelation(window, cue, units);
    coarseScores[units - minCoarse] = score;
    if (score > bestCoarse) {
      bestCoarse = score;
      bestCoarseUnits = units * coarseStepUnits;
    }
  }

  const radiusUnits = Math.round(SYNC.fineRadiusSeconds / SYNC.frameSeconds);
  const fineStart = Math.max(minFine, bestCoarseUnits - radiusUnits);
  const fineEnd = Math.min(maxFine, bestCoarseUnits + radiusUnits);
  let bestScore = -Infinity;
  let bestUnits = bestCoarseUnits;
  for (let units = fineStart; units <= fineEnd; units += fineStepUnits) {
    const score = fineCorrelation(window, cue, units);
    if (score > bestScore) {
      bestScore = score;
      bestUnits = units;
    }
  }

  const exclusionUnits = SYNC.peakExclusionSeconds / SYNC.frameSeconds;
  let secondScore = -Infinity;
  for (let units = minCoarse; units <= maxCoarse; units++) {
    if (Math.abs(units * coarseStepUnits - bestUnits) > exclusionUnits) {
      secondScore = Math.max(secondScore, coarseScores[units - minCoarse]);
    }
  }
  if (bestScore - secondScore < SYNC.peakMargin) return null;

  return {
    shift: bestUnits * SYNC.frameSeconds,
    score: bestScore,
    window,
  };
}

function median(values: number[]): number {
  const sorted = values.slice().sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function hasAgreement(windows: PreparedWindow[], matches: Map<number, WindowScore>, candidate: StretchResult, duration: number): boolean {
  if (matches.size < SYNC.minNonAbstainingWindows) return false;
  if (candidate.supportCount / matches.size < SYNC.minSupportFraction) return false;
  const firstThird = candidate.supporting.some((index) => {
    const window = windows[index];
    return window.start < duration / 3;
  });
  const lastThird = candidate.supporting.some((index) => {
    const window = windows[index];
    return window.start >= (duration * 2) / 3;
  });
  if (!firstThird || !lastThird) return false;

  const chronological = windows.slice().sort((left, right) => left.start - right.start);
  for (let index = 1; index < chronological.length; index++) {
    const previous = matches.get(chronological[index - 1].index);
    const current = matches.get(chronological[index].index);
    if (
      previous &&
      current &&
      Math.abs(previous.shift - candidate.shift) > SYNC.contradictionSeconds &&
      Math.abs(current.shift - candidate.shift) > SYNC.contradictionSeconds
    ) {
      return false;
    }
  }
  return true;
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
  if (windows.length < SYNC.minNonAbstainingWindows || cues.length === 0) return { outcome: "unsure" };

  const prepared = windows.map(prepareWindow);
  const usable = prepared.filter((window) => window.frames.length > 0 && !noiseDominated(window.frames));
  if (usable.length < SYNC.minNonAbstainingWindows) return { outcome: "unsure" };

  const qualifying: StretchResult[] = [];
  for (const stretch of SYNC.stretches) {
    const matches = new Map<number, WindowScore>();
    for (const window of usable) {
      const cue = buildCueRaster(window, cues, stretch);
      const match = scoreWindow(window, cue);
      if (match) matches.set(window.index, match);
    }
    if (matches.size < SYNC.minNonAbstainingWindows) continue;

    const shift = median([...matches.values()].map((match) => match.shift));
    const supporting = [...matches.values()]
      .filter((match) => Math.abs(match.shift - shift) <= SYNC.supportToleranceSeconds)
      .map((match) => match.window.index);
    const candidate: StretchResult = { stretch, shift, supporting, supportCount: supporting.length };
    if (hasAgreement(prepared, matches, candidate, duration)) qualifying.push(candidate);
  }

  if (qualifying.length === 0) return { outcome: "unsure" };

  const unit = qualifying.find((candidate) => candidate.stretch === 1);
  if (unit && Math.abs(unit.shift) < SYNC.inStepSeconds && coveragePasses(prepared, unit, cues)) {
    return { outcome: "inStep" };
  }

  const eligible = qualifying.filter((candidate) => coveragePasses(prepared, candidate, cues));
  if (eligible.length === 0) return { outcome: "unsure" };

  let chosen: StretchResult | undefined;
  const eligibleUnit = eligible.find((candidate) => candidate.stretch === 1);
  if (eligibleUnit) {
    chosen = eligibleUnit;
    for (const candidate of eligible) {
      if (
        candidate.stretch !== 1 &&
        candidate.supportCount >= eligibleUnit.supportCount + SYNC.unitStretchSupportMargin &&
        candidate.supportCount > chosen.supportCount
      ) {
        chosen = candidate;
      }
    }
  } else {
    for (const candidate of eligible) {
      if (!chosen || candidate.supportCount > chosen.supportCount) chosen = candidate;
    }
  }

  if (!chosen) return { outcome: "unsure" };
  if (chosen.stretch === 1 && Math.abs(chosen.shift) < SYNC.inStepSeconds) return { outcome: "inStep" };
  return { outcome: "shifted", shift: chosen.shift, stretch: chosen.stretch };
}

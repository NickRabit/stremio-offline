import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test, type Page } from "@playwright/test";
import { stripTypeScriptTypes } from "node:module";

const runFfmpeg = promisify(execFile);
let folder: string;
let bundle: string;
let stereo: string;
let surround: string;

test.use({ launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });
test.skip(({ browserName }) => browserName !== "chromium", "Web Audio output is verified in Chromium");

test.beforeAll(async () => {
  folder = await mkdtemp(path.join(tmpdir(), "stremio-player-sound-"));
  // Node strips the types itself, so this works in the Linux e2e image even when
  // node_modules came from another platform, which a native bundler would not.
  const source = stripTypeScriptTypes(await readFile(path.resolve("web/src/player-sound.ts"), "utf8"));
  const names = [...source.matchAll(/^export (?:function|const) (\w+)/gm)].map((match) => match[1]);
  bundle = path.join(folder, "player-sound.js");
  await writeFile(bundle, `(() => {\n${source.replace(/^export /gm, "")}\nwindow.PlayerSound = { ${names.join(", ")} };\n})();`);
  stereo = path.join(folder, "stereo.webm");
  surround = path.join(folder, "surround.webm");
  await runFfmpeg("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=black:s=16x16:r=1:d=20",
    "-f", "lavfi", "-i", "aevalsrc=0.12*sin(2*PI*1000*t)|0.12*sin(2*PI*1000*t):s=48000:d=20:c=stereo",
    "-map", "0:v:0", "-map", "1:a:0",
    "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "20k",
    "-c:a", "libopus", "-b:a", "96k", "-shortest", "-y", stereo,
  ]);
  await runFfmpeg("ffmpeg", [
    "-hide_banner", "-loglevel", "error",
    "-f", "lavfi", "-i", "color=c=black:s=16x16:r=1:d=8",
    "-f", "lavfi", "-i",
    "aevalsrc=0.08*sin(2*PI*300*t)|0.08*sin(2*PI*400*t)|0.08*sin(2*PI*500*t)|0.08*sin(2*PI*600*t)|0.08*sin(2*PI*700*t)|0.08*sin(2*PI*800*t):s=48000:d=8:c=5.1",
    "-map", "0:v:0", "-map", "1:a:0",
    "-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "20k",
    "-c:a", "libopus", "-b:a", "256k", "-shortest", "-y", surround,
  ]);
});

test.afterAll(async () => {
  await rm(folder, { recursive: true, force: true });
});

const addBridge = (page: Page) => page.addScriptTag({ path: bundle });

const mediaPage = async (page: Page) => {
  await page.route("http://player-sound.test/", (route) => route.fulfill({
    contentType: "text/html",
    body: "<!doctype html><video id=\"stereo\" src=\"/stereo.webm\"></video><video id=\"surround\" src=\"/surround.webm\"></video>",
  }));
  await page.route("http://player-sound.test/stereo.webm", (route) =>
    route.fulfill({ path: stereo, contentType: "video/webm" }));
  await page.route("http://player-sound.test/surround.webm", (route) =>
    route.fulfill({ path: surround, contentType: "video/webm" }));
  await page.goto("http://player-sound.test/");
  await addBridge(page);
};

test("the real graph bounds full-scale inputs and preserves Web Audio speaker mixing", async ({ page }) => {
  await page.goto("about:blank");
  await addBridge(page);

  const result = await page.evaluate(async () => {
    type Prefs = { dialogue: boolean; level: boolean };
    type Samples = Float32Array<ArrayBuffer>;
    type Graph = { dispose(): void };
    const api = (window as unknown as {
      PlayerSound: {
        buildSoundGraph(ctx: BaseAudioContext, source: AudioNode, prefs: Prefs, counts: number[]): Graph;
        limit(value: number): number;
      };
    }).PlayerSound;
    const rate = 48_000;
    const length = 8_192;
    const input = (channels: number) => {
      const samples = new Float32Array(length);
      for (let index = 0; index < length; index += 1) {
        samples[index] = 0.999 * Math.sin(2 * Math.PI * 220 * index / rate);
      }
      for (const index of [64, 65, 512, 2_048, 4_096, 6_144]) samples[index] = index % 2 ? -1 : 1;
      return Array.from({ length: channels }, () => samples);
    };
    const render = async (
      channels: number,
      prefs: Prefs,
      destinationChannels: number,
      supplied?: Samples[],
    ) => {
      const ctx = new OfflineAudioContext(destinationChannels, length, rate);
      const buffer = ctx.createBuffer(channels, length, rate);
      const sourceData = supplied ?? input(channels);
      sourceData.forEach((samples, channel) => buffer.copyToChannel(samples, channel));
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      const graph = api.buildSoundGraph(ctx, source, prefs, [channels]);
      source.start();
      const rendered = await ctx.startRendering();
      graph.dispose();
      return rendered;
    };
    const rms = (buffer: AudioBuffer) => {
      let total = 0;
      for (let channel = 0; channel < buffer.numberOfChannels; channel += 1) {
        const samples = buffer.getChannelData(channel);
        for (const sample of samples) total += sample * sample;
      }
      return Math.sqrt(total / (buffer.numberOfChannels * buffer.length));
    };
    const maxDifference = (left: Float32Array, right: Float32Array) => {
      let difference = 0;
      for (let index = 0; index < left.length; index += 1) difference = Math.max(difference, Math.abs(left[index]! - right[index]!));
      return difference;
    };

    let peak = 0;
    const bound = api.limit(1);
    for (const channels of [1, 2, 4, 6]) {
      for (const prefs of [
        { dialogue: true, level: false },
        { dialogue: false, level: true },
        { dialogue: true, level: true },
      ]) {
        const rendered = await render(channels, prefs, 2);
        for (let channel = 0; channel < rendered.numberOfChannels; channel += 1) {
          for (const sample of rendered.getChannelData(channel)) peak = Math.max(peak, Math.abs(sample));
        }
      }
    }

    const sourceStereo = input(2);
    const stereoIn = new OfflineAudioContext(2, length, rate);
    const stereoBuffer = stereoIn.createBuffer(2, length, rate);
    sourceStereo.forEach((samples, channel) => stereoBuffer.copyToChannel(samples, channel));
    const stereoSource = stereoIn.createBufferSource();
    stereoSource.buffer = stereoBuffer;
    const stereoGraph = api.buildSoundGraph(stereoIn, stereoSource, { dialogue: false, level: false }, [2]);
    stereoSource.start();
    const stereoOut = await stereoIn.startRendering();
    stereoGraph.dispose();
    const stereoError = Math.max(
      maxDifference(stereoOut.getChannelData(0), sourceStereo[0]!),
      maxDifference(stereoOut.getChannelData(1), sourceStereo[1]!),
    );

    const sourceSix = input(6);
    const sixIn = new OfflineAudioContext(6, length, rate);
    const sixBuffer = sixIn.createBuffer(6, length, rate);
    sourceSix.forEach((samples, channel) => sixBuffer.copyToChannel(samples, channel));
    const sixSource = sixIn.createBufferSource();
    sixSource.buffer = sixBuffer;
    const sixGraph = api.buildSoundGraph(sixIn, sixSource, { dialogue: false, level: false }, [6]);
    sixSource.start();
    const sixOut = await sixIn.startRendering();
    sixGraph.dispose();
    let sixError = 0;
    for (let channel = 0; channel < 6; channel += 1) {
      sixError = Math.max(sixError, maxDifference(sixOut.getChannelData(channel), sourceSix[channel]!));
    }

    const stereoToSix = await render(2, { dialogue: false, level: false }, 6, sourceStereo);
    const stereoToSixError = Math.max(
      maxDifference(stereoToSix.getChannelData(0), sourceStereo[0]!),
      maxDifference(stereoToSix.getChannelData(1), sourceStereo[1]!),
    );
    let outsideStereo = 0;
    for (let channel = 2; channel < 6; channel += 1) {
      for (const sample of stereoToSix.getChannelData(channel)) outsideStereo = Math.max(outsideStereo, Math.abs(sample));
    }

    const sixMatrixInput = Array.from({ length: 6 }, (_, channel) => {
      const samples = new Float32Array(length);
      for (let index = 0; index < length; index += 1) {
        samples[index] = 0.2 * Math.sin(2 * Math.PI * (110 + channel * 37) * index / rate + channel * 0.31);
      }
      return samples;
    });
    const sixToTwo = await render(6, { dialogue: false, level: false }, 2, sixMatrixInput);
    let matrixError = 0;
    for (let index = 0; index < length; index += 1) {
      const [left, right, centre, , sideLeft, sideRight] = sixMatrixInput.map((samples) => samples[index]!);
      const expectedLeft = left! + Math.SQRT1_2 * (centre! + sideLeft!);
      const expectedRight = right! + Math.SQRT1_2 * (centre! + sideRight!);
      matrixError = Math.max(
        matrixError,
        Math.abs(sixToTwo.getChannelData(0)[index]! - expectedLeft),
        Math.abs(sixToTwo.getChannelData(1)[index]! - expectedRight),
      );
    }

    const tone = async (centre: boolean, dialogue: boolean) => {
      const channels = Array.from({ length: 6 }, () => new Float32Array(length));
      const samples: Samples = channels[centre ? 2 : 0]!;
      for (let index = 0; index < length; index += 1) samples[index] = 0.12 * Math.sin(2 * Math.PI * 440 * index / rate);
      return rms(await render(6, { dialogue, level: false }, 2, channels));
    };
    const centreOff = await tone(true, false);
    const sideOff = await tone(false, false);
    const centreOn = await tone(true, true);
    const sideOn = await tone(false, true);

    return {
      bound,
      peak,
      stereoError,
      sixError,
      stereoToSixError,
      outsideStereo,
      matrixError,
      ratioOff: centreOff / sideOff,
      ratioOn: centreOn / sideOn,
    };
  });

  expect(result.peak).toBeLessThanOrEqual(result.bound + 1e-6);
  expect(result.stereoError).toBeLessThan(1e-6);
  expect(result.sixError).toBeLessThan(1e-6);
  expect(result.stereoToSixError).toBeLessThan(1e-6);
  expect(result.outsideStereo).toBeLessThan(1e-6);
  expect(result.matrixError).toBeLessThan(1e-6);
  expect(result.ratioOn).toBeGreaterThan(result.ratioOff);
});

test("a real stereo element keeps element volume and mute through every graph", async ({ page }) => {
  await mediaPage(page);

  const levels = await page.evaluate(async () => {
    type Prefs = { dialogue: boolean; level: boolean };
    const api = (window as unknown as {
      PlayerSound: { buildSoundGraph(ctx: BaseAudioContext, source: AudioNode, prefs: Prefs, counts: number[]): { dispose(): void } };
    }).PlayerSound;
    const video = document.querySelector<HTMLVideoElement>("#stereo")!;
    await new Promise<void>((resolve, reject) => {
      video.addEventListener("loadedmetadata", () => resolve(), { once: true });
      video.addEventListener("error", () => reject(new Error("the stereo fixture did not load")), { once: true });
      video.load();
    });
    const ctx = new AudioContext();
    await ctx.resume();
    const source = ctx.createMediaElementSource(video);
    const destination = ctx.destination;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2_048;
    const originalConnect = AudioNode.prototype.connect;
    const connectNode = originalConnect as unknown as (this: AudioNode, target: AudioNode, ...rest: number[]) => AudioNode;
    connectNode.call(analyser, destination);
    const connectThroughAnalyser = (prefs: Prefs) => {
      AudioNode.prototype.connect = function (this: AudioNode, target: AudioNode, ...rest: unknown[]) {
        return connectNode.call(this, target === destination ? analyser : target, ...rest as number[]);
      } as typeof AudioNode.prototype.connect;
      try {
        return api.buildSoundGraph(ctx, source, prefs, [2]);
      } finally {
        AudioNode.prototype.connect = originalConnect;
      }
    };
    const sample = async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
      const values = new Float32Array(analyser.fftSize);
      analyser.getFloatTimeDomainData(values);
      return Math.sqrt(values.reduce((sum, value) => sum + value * value, 0) / values.length);
    };
    await video.play();
    const results: Record<string, number[]> = {};
    for (const [name, prefs] of Object.entries({
      off: { dialogue: false, level: false },
      dialogue: { dialogue: true, level: false },
      level: { dialogue: false, level: true },
      both: { dialogue: true, level: true },
    }) as Array<[string, Prefs]>) {
      const graph = connectThroughAnalyser(prefs);
      video.volume = 1;
      video.muted = false;
      const full = await sample();
      video.volume = 0.5;
      const half = await sample();
      video.volume = 0;
      const zero = await sample();
      video.volume = 1;
      video.muted = true;
      const muted = await sample();
      video.muted = false;
      const restored = await sample();
      results[name] = [full, half, zero, muted, restored];
      graph.dispose();
    }
    await ctx.close();
    return results;
  });

  for (const [name, [full, half, zero, muted, restored]] of Object.entries(levels)) {
    expect(full, `${name} is audible`).toBeGreaterThan(0.005);
    expect(half, `${name} follows volume 0.5`).toBeGreaterThan(full * 0.2);
    // Volume acts before the compressor, so levelling narrows the step on purpose (Part A, Volume).
    expect(half, `${name} lowers the level`).toBeLessThan(full * (name === "level" || name === "both" ? 0.95 : 0.8));
    expect(zero, `${name} is silent at volume zero`).toBeLessThan(0.002);
    expect(muted, `${name} is silent when muted`).toBeLessThan(0.002);
    expect(restored, `${name} returns when unmuted`).toBeGreaterThan(full * 0.65);
  }
});

/** The six tones of the 5.1 fixture, in its channel order: L, R, C, LFE, SL, SR. */
const SURROUND_TONES = [300, 400, 500, 600, 700, 800];

/**
 * Plays the real 5.1 element through the pass-through graph on a device that offers `device`
 * channels, and returns each output channel's level at every fixture tone, in dB. The device is
 * a stand-in for the destination: it reports `device` as its maximum, keeps the channel count the
 * graph gives it, and mixes with the speaker rules a real destination applies, into a splitter
 * the test can read. Headless Chromium offers two hardware channels, so a real destination
 * could not be asked for six.
 */
async function surroundLevels(page: Page, device: number) {
  return page.evaluate(async ({ device, tones }) => {
    type Prefs = { dialogue: boolean; level: boolean };
    const api = (window as unknown as {
      PlayerSound: { buildSoundGraph(ctx: BaseAudioContext, source: AudioNode, prefs: Prefs, counts: number[]): { dispose(): void } };
    }).PlayerSound;
    const video = document.querySelector<HTMLVideoElement>("#surround")!;
    await new Promise<void>((resolve, reject) => {
      video.addEventListener("loadedmetadata", () => resolve(), { once: true });
      video.addEventListener("error", () => reject(new Error("the surround fixture did not load")), { once: true });
      video.load();
    });
    const ctx = new AudioContext();
    await ctx.resume();
    const source = ctx.createMediaElementSource(video);
    const destination = ctx.destination;
    let chosen = destination.channelCount;
    Object.defineProperty(destination, "maxChannelCount", { configurable: true, get: () => device });
    Object.defineProperty(destination, "channelCount", {
      configurable: true, get: () => chosen, set: (value: number) => { chosen = value; },
    });
    const mixer = ctx.createGain();
    mixer.channelCountMode = "explicit";
    mixer.channelInterpretation = "speakers";
    const splitter = ctx.createChannelSplitter(6);
    mixer.connect(splitter);
    const analysers = Array.from({ length: 6 }, () => {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 32_768;
      analyser.smoothingTimeConstant = 0;
      analyser.minDecibels = -140;
      analyser.maxDecibels = 0;
      return analyser;
    });
    analysers.forEach((analyser, channel) => splitter.connect(analyser, channel));
    const originalConnect = AudioNode.prototype.connect;
    AudioNode.prototype.connect = function (this: AudioNode, target: AudioNode, ...rest: unknown[]) {
      if (target === destination) return originalConnect.apply(this, [mixer, ...rest] as never);
      return originalConnect.apply(this, [target, ...rest] as never);
    } as typeof AudioNode.prototype.connect;
    const graph = api.buildSoundGraph(ctx, source, { dialogue: false, level: false }, [6]);
    AudioNode.prototype.connect = originalConnect;
    mixer.channelCount = chosen;
    await video.play();
    await new Promise((resolve) => setTimeout(resolve, 700));
    const spectrum = new Float32Array(16_384);
    const levels = analysers.map((analyser) => {
      analyser.getFloatFrequencyData(spectrum);
      return tones.map((tone) => {
        const bin = Math.round(tone * analyser.fftSize / ctx.sampleRate);
        let level = -Infinity;
        for (let near = bin - 3; near <= bin + 3; near += 1) level = Math.max(level, spectrum[near]!);
        return level;
      });
    });
    video.pause();
    graph.dispose();
    await ctx.close();
    return { chosen, levels };
  }, { device, tones: SURROUND_TONES });
}

/** Which tones each output channel carries: a tone counts when it is within 30 dB of the
 *  channel's strongest, so codec leakage between channels never reads as a mix. */
const carried = (levels: number[][]) => levels.map((channel) => {
  const strongest = Math.max(...channel);
  return strongest < -100 ? [] : SURROUND_TONES.filter((_, index) => channel[index]! > strongest - 30);
});

test("a real 5.1 element keeps each tone on its own channel of a six-channel device", async ({ page }) => {
  await mediaPage(page);
  const { chosen, levels } = await surroundLevels(page, 6);
  expect(chosen).toBe(6);
  expect(carried(levels)).toEqual([[300], [400], [500], [600], [700], [800]]);
});

test("a real 5.1 element gets the speaker downmix on a four-channel device", async ({ page }) => {
  await mediaPage(page);
  const { chosen, levels } = await surroundLevels(page, 4);
  expect(chosen).toBe(4);
  // Quad: the centre goes to both fronts, the low-frequency channel is dropped.
  expect(carried(levels)).toEqual([[300, 500], [400, 500], [700], [800], [], []]);
});

test("a real 5.1 element gets the speaker downmix on a stereo device", async ({ page }) => {
  await mediaPage(page);
  const { chosen, levels } = await surroundLevels(page, 2);
  expect(chosen).toBe(2);
  expect(carried(levels)).toEqual([[300, 500, 700], [400, 500, 800], [], [], [], []]);
});

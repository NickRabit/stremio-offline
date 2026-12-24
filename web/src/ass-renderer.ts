/// <reference lib="webworker" />
import { ASSRenderer } from "jassub/dist/worker/worker.js";
import fallbackFont from "jassub/dist/default.woff2?url";
import modernGlue from "jassub/dist/wasm/jassub-worker-modern.js?url";
import modernWasm from "jassub/dist/wasm/jassub-worker-modern.wasm?url";
import glue from "jassub/dist/wasm/jassub-worker.js?url";
import wasm from "jassub/dist/wasm/jassub-worker.wasm?url";
import { wholeWoff2 } from "./ass-script";
import type { RendererAnswer, RendererRequest } from "./ass-canvas";

// A module of one function that uses relaxed SIMD, which the faster build needs.
const RELAXED_SIMD = Uint8Array.of(
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
  0x03, 0x02, 0x01, 0x00, 0x0a, 0x2b, 0x01, 0x29, 0x00,
  0xfd, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0xfd, 0x0c, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0xfd, 0x80, 0x02, 0x0b,
);

const scope = self as unknown as DedicatedWorkerGlobalScope;
const answer = (message: RendererAnswer) => scope.postMessage(message);
let renderer: ASSRenderer | undefined;
let size = "";

/** Loaded here because the renderer only logs a font it did not get, and then draws nothing.
 *  An address that is gone may be answered by the page, and a connection may drop halfway. */
async function ownFont(): Promise<Uint8Array> {
  const response = await fetch(fallbackFont);
  const bytes = response.ok ? new Uint8Array(await response.arrayBuffer()) : new Uint8Array();
  if (!wholeWoff2(bytes)) throw new Error("the renderer's own font did not load");
  return bytes;
}

async function start({ canvas, track, fonts }: Extract<RendererRequest, { type: "start" }>) {
  const memory = (navigator as { deviceMemory?: number }).deviceMemory ?? Infinity;
  // The faster build also takes two to three times the memory.
  const modern = memory > 2 && WebAssembly.validate(RELAXED_SIMD);
  const font = await ownFont();
  renderer = await new ASSRenderer({
    wasmUrl: modern ? modernWasm : wasm,
    wasmWorkerUrl: modern ? modernGlue : glue,
    width: canvas.width,
    height: canvas.height,
    subUrl: undefined,
    subContent: track,
    fonts: [...fonts, font],
    availableFonts: {},
    defaultFont: "liberation sans",
    debug: false,
    libassMemoryLimit: memory <= 2 ? 32 : 128,
    libassGlyphLimit: memory <= 2 ? 1000 : 3000,
    queryFonts: false,
  }, async () => undefined, canvas);
  answer({ type: "ready" });
}

function draw({ time, width, height, videoWidth, videoHeight }: Extract<RendererRequest, { type: "draw" }>) {
  const wanted = [width, height, videoWidth, videoHeight].join();
  const resized = wanted !== size;
  if (resized) {
    size = wanted;
    renderer!._resizeCanvas(width, height, videoWidth, videoHeight);
  }
  renderer!._draw(time, resized);
  answer({ type: "drawn" });
}

scope.onmessage = async ({ data }: MessageEvent<RendererRequest>) => {
  try {
    if (data.type === "start") await start(data);
    else if (data.type === "track") renderer!.setTrack(data.track);
    else if (data.type === "colour") renderer!._setColorSpace(data.matrix as Parameters<ASSRenderer["_setColorSpace"]>[0], data.fullRange);
    else draw(data);
  } catch (error) {
    answer({ type: "failed", reason: error instanceof Error ? error.message : String(error) });
  }
};

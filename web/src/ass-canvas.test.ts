import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AssCanvas, drawingSize, styledSubtitlesSupported, type AssCanvasOptions, type RendererAnswer, type RendererRequest } from "./ass-canvas";

class FakeWorker {
  onmessage: ((event: MessageEvent<RendererAnswer>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  sent: RendererRequest[] = [];
  terminated = false;
  postMessage(message: RendererRequest) { this.sent.push(message); }
  terminate() { this.terminated = true; }
  answer(data: RendererAnswer) { this.onmessage?.({ data } as MessageEvent<RendererAnswer>); }
  draws() { return this.sent.filter((message) => message.type === "draw"); }
}

let worker: FakeWorker;
let video: HTMLVideoElement;
let host: HTMLElement;
let frame: ((now: number, data: { mediaTime: number }) => void) | undefined;
let options: AssCanvasOptions;
let onDrawn: ReturnType<typeof vi.fn<() => void>>;
let onFailed: ReturnType<typeof vi.fn<(reason: string) => void>>;

const canvas = (over: Partial<AssCanvasOptions> = {}) => new AssCanvas({ ...options, ...over }, () => worker as unknown as Worker);
const showFrame = (mediaTime: number) => { const next = frame; frame = undefined; next?.(0, { mediaTime }); };

beforeEach(() => {
  vi.useFakeTimers();
  worker = new FakeWorker();
  host = document.createElement("div");
  video = document.createElement("video");
  Object.defineProperties(video, { videoWidth: { value: 1920 }, videoHeight: { value: 1080 }, currentTime: { value: 10, writable: true } });
  video.getBoundingClientRect = () => ({ width: 960, height: 540 }) as DOMRect;
  video.requestVideoFrameCallback = ((callback: typeof frame) => { frame = callback; return 1; }) as HTMLVideoElement["requestVideoFrameCallback"];
  video.cancelVideoFrameCallback = () => { frame = undefined; };
  HTMLCanvasElement.prototype.transferControlToOffscreen = () => ({}) as OffscreenCanvas;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  onDrawn = vi.fn<() => void>();
  onFailed = vi.fn<(reason: string) => void>();
  options = { video, host, track: "[Script Info]", fonts: [], sourceTime: (time) => time, onDrawn, onFailed };
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(HTMLCanvasElement.prototype, "transferControlToOffscreen");
});

describe("the size of the drawing", () => {
  const film = { width: 1920, height: 800 };
  it("follows the shown picture, its density and Fill screen", () => {
    expect(drawingSize({ width: 960, height: 540 }, film, false, 1)).toEqual({ width: 960, height: 400 });
    expect(drawingSize({ width: 960, height: 540 }, film, false, 2)).toEqual({ width: 1920, height: 800 });
    expect(drawingSize({ width: 960, height: 540 }, film, true, 1)).toEqual({ width: 1296, height: 540 });
  });
  it("stops at 1080 lines and waits for a picture", () => {
    expect(drawingSize({ width: 3840, height: 2160 }, { width: 3840, height: 2160 }, false, 2)).toEqual({ width: 1920, height: 1080 });
    expect(drawingSize({ width: 0, height: 0 }, film, false, 1)).toBeUndefined();
    expect(drawingSize({ width: 960, height: 540 }, { width: 0, height: 0 }, false, 1)).toBeUndefined();
  });
});

describe("AssCanvas", () => {
  it("draws the frame on screen at the source's own time and says when it is there", () => {
    canvas({ sourceTime: (time) => time + 600 });
    showFrame(10.02);
    expect(worker.draws()).toEqual([]);
    worker.answer({ type: "ready" });
    expect(worker.draws()).toEqual([{ type: "draw", time: 610.02, width: 960, height: 540, videoWidth: 1920, videoHeight: 1080 }]);
    expect(options.onDrawn).not.toHaveBeenCalled();
    worker.answer({ type: "drawn" });
    expect(options.onDrawn).toHaveBeenCalledOnce();
  });

  it("believes the element where a frame counts from another zero", () => {
    canvas();
    showFrame(5000);
    worker.answer({ type: "ready" });
    expect(worker.draws()[0]).toMatchObject({ time: 10 });
  });

  it("skips to the newest frame when drawing takes longer than one", () => {
    canvas();
    worker.answer({ type: "ready" });
    for (const time of [10.04, 10.08, 10.12]) showFrame(time);
    expect(worker.draws()).toHaveLength(1);
    worker.answer({ type: "drawn" });
    expect(worker.draws()).toHaveLength(2);
    expect(worker.draws()[1]).toMatchObject({ time: 10.12 });
  });

  it("gives up on a renderer that does not start within five seconds", () => {
    canvas();
    vi.advanceTimersByTime(4000);
    expect(options.onFailed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(options.onFailed).toHaveBeenCalledOnce();
    expect(worker.terminated).toBe(true);
    expect(host.children).toHaveLength(0);
  });

  it("gives up on a frame that never comes, but not on a picture that stands still", () => {
    canvas();
    worker.answer({ type: "ready" });
    worker.answer({ type: "drawn" });
    vi.advanceTimersByTime(60_000);
    expect(options.onFailed).not.toHaveBeenCalled();
    showFrame(11);
    vi.advanceTimersByTime(5000);
    expect(options.onFailed).toHaveBeenCalledWith("a frame was not drawn in time");
  });

  it("reports an error of the worker once and asks it for nothing more", () => {
    const layer = canvas();
    worker.answer({ type: "failed", reason: "blocked" });
    worker.answer({ type: "failed", reason: "again" });
    layer.redraw();
    layer.setTrack("x");
    expect(onFailed.mock.calls).toEqual([["blocked"]]);
    expect(worker.sent.map((message) => message.type)).toEqual(["start"]);
  });

  it("rests while hidden and draws the present moment when shown again", () => {
    const layer = canvas();
    layer.setHidden(true);
    worker.answer({ type: "ready" });
    worker.answer({ type: "drawn" });
    expect(options.onDrawn).toHaveBeenCalledOnce();
    showFrame(20);
    expect(worker.draws()).toHaveLength(1);
    video.currentTime = 20;
    layer.setHidden(false);
    expect(worker.draws()[1]).toMatchObject({ time: 20 });
  });

  it("replaces the text of a track without starting over", () => {
    const layer = canvas();
    worker.answer({ type: "ready" });
    worker.answer({ type: "drawn" });
    layer.setTrack("longer");
    expect(worker.sent.map((message) => message.type)).toEqual(["start", "draw", "track", "draw"]);
    layer.destroy();
    expect(worker.terminated).toBe(true);
    expect(frame).toBeUndefined();
  });
});

it("is out of the way from a track that no longer fits until the next one is drawn", () => {
  const layer = canvas();
  const shown = () => (host.firstElementChild as HTMLElement).style.visibility !== "hidden";
  worker.answer({ type: "ready" });
  expect(shown()).toBe(false);
  worker.answer({ type: "drawn" });
  expect(shown()).toBe(true);
  showFrame(11);
  layer.retire();
  worker.answer({ type: "drawn" });
  showFrame(12);
  expect(shown()).toBe(false);
  expect(onDrawn).toHaveBeenCalledOnce();
  expect(worker.draws()).toHaveLength(2);
  layer.setTrack("next");
  worker.answer({ type: "drawn" });
  expect(shown()).toBe(true);
  expect(onDrawn).toHaveBeenCalledTimes(2);
});

it("does not bring back a track retired before the renderer was ready", () => {
  const layer = canvas();
  layer.setTrack("newer");
  layer.retire();
  worker.answer({ type: "ready" });
  showFrame(11);
  expect(worker.sent.map((message) => message.type)).toEqual(["start"]);
  expect(onDrawn).not.toHaveBeenCalled();
  layer.setTrack("next");
  worker.answer({ type: "drawn" });
  expect(worker.sent[1]).toEqual({ type: "track", track: "next" });
  expect(onDrawn).toHaveBeenCalledOnce();
});

it("leaves no worker behind when the start itself fails", () => {
  HTMLCanvasElement.prototype.transferControlToOffscreen = () => { throw new Error("no context"); };
  expect(() => canvas()).toThrow("no context");
  expect(worker.terminated).toBe(true);
  expect(host.children).toHaveLength(0);
  expect(() => new AssCanvas(options, () => { throw new Error("no worker"); })).toThrow("no worker");
  expect(host.children).toHaveLength(0);
});

it("keeps a text that arrives while the renderer starts", () => {
  const layer = canvas();
  layer.setTrack("longer");
  expect(worker.sent.map((message) => message.type)).toEqual(["start"]);
  worker.answer({ type: "ready" });
  expect(worker.sent.slice(1)).toMatchObject([{ type: "track", track: "longer" }, { type: "draw" }]);
});

it("asks the browser for what the renderer needs", () => {
  vi.stubGlobal("Worker", FakeWorker);
  expect(styledSubtitlesSupported()).toBe(false);
  Object.defineProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback", { configurable: true, value() {} });
  expect(styledSubtitlesSupported()).toBe(true);
  Reflect.deleteProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback");
});

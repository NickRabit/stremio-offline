export type RendererRequest =
  | { type: "start"; canvas: OffscreenCanvas; track: string; fonts: Uint8Array[] }
  | { type: "track"; track: string }
  | { type: "colour"; matrix: string | null; fullRange: boolean | null }
  | { type: "draw"; time: number; width: number; height: number; videoWidth: number; videoHeight: number };
export type RendererAnswer = { type: "ready" } | { type: "drawn" } | { type: "failed"; reason: string };

const MAX_LINES = 1080;
const PATIENCE_S = 5;
/** Some engines count a frame's own time from another zero than the element does. */
const SAME_CLOCK_S = 0.25;

/** Every browser with both of these also runs module workers. */
export const styledSubtitlesSupported = (): boolean =>
  typeof Worker === "function" && typeof WebAssembly === "object"
  && typeof HTMLCanvasElement !== "undefined" && "transferControlToOffscreen" in HTMLCanvasElement.prototype
  && typeof HTMLVideoElement !== "undefined" && "requestVideoFrameCallback" in HTMLVideoElement.prototype;

/** How large the picture is drawn: the shown size in real pixels, limited to 1080 lines. */
export function drawingSize(box: { width: number; height: number }, video: { width: number; height: number }, cover: boolean, density: number) {
  if (!(box.width > 0 && box.height > 0 && video.width > 0 && video.height > 0)) return undefined;
  const scales = [box.width / video.width, box.height / video.height];
  const scale = cover ? Math.max(...scales) : Math.min(...scales);
  const height = Math.max(1, Math.min(MAX_LINES, Math.round(video.height * scale * density)));
  return { width: Math.max(1, Math.round(height * video.width / video.height)), height };
}

export interface AssCanvasOptions {
  video: HTMLVideoElement;
  host: HTMLElement;
  track: string;
  fonts: Uint8Array[];
  /** The source's own time for a time of the video element. */
  sourceTime: (time: number) => number;
  onDrawn: () => void;
  onFailed: (reason: string) => void;
}

const rendererWorker = () => new Worker(new URL("./ass-renderer.ts", import.meta.url), { type: "module" });

/** Draws an ASS track over a video in a worker, one frame at a time. */
export class AssCanvas {
  private readonly canvas = document.createElement("canvas");
  private readonly worker: Worker;
  private readonly resizes = new ResizeObserver(() => this.redraw());
  private frame = 0;
  private frameTime = -Infinity;
  private ready = false;
  /** A longer text that came before the renderer could take it. */
  private nextTrack: string | undefined;
  private drawing = false;
  private again = false;
  private drawn = false;
  private hidden = false;
  /** What it holds no longer fits the picture; the next track ends it. */
  private stale = false;
  private closed = false;
  private colourKnown = false;
  private waited = 0;
  private patience: ReturnType<typeof setInterval> | undefined;

  constructor(private readonly options: AssCanvasOptions, createWorker = rendererWorker) {
    this.canvas.setAttribute("aria-hidden", "true");
    this.canvas.style.visibility = "hidden";
    options.host.append(this.canvas);
    try {
      this.worker = createWorker();
      this.start(options);
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  private start(options: AssCanvasOptions) {
    this.worker.onmessage = ({ data }: MessageEvent<RendererAnswer>) => this.receive(data);
    this.worker.onerror = (event) => { event.preventDefault(); this.fail(event.message || "the worker did not load"); };
    const canvas = this.canvas.transferControlToOffscreen();
    this.send({ type: "start", canvas, track: options.track, fonts: options.fonts }, [canvas, ...options.fonts.map((font) => font.buffer)]);
    this.expectAnswer();
    this.resizes.observe(options.video);
    options.video.addEventListener("loadedmetadata", this.forgetColour);
    this.nextFrame();
  }

  setTrack(track: string) {
    if (this.closed) return;
    this.stale = false;
    if (!this.ready) { this.nextTrack = track; return; }
    this.send({ type: "track", track });
    this.redraw();
  }

  setHidden(hidden: boolean) {
    this.hidden = hidden;
    this.show();
    this.redraw();
  }

  /** Clears the way for the plain text until another track is given and drawn. */
  retire() {
    this.stale = true;
    this.nextTrack = undefined;
    this.drawn = false;
    this.show();
  }

  redraw() {
    // The first frame is drawn even out of sight: the plain text gives way once it is there.
    if (this.closed || !this.ready || this.stale || (this.hidden && this.drawn)) return;
    if (this.drawing) { this.again = true; return; }
    const { video, sourceTime } = this.options;
    const box = video.getBoundingClientRect();
    const size = drawingSize(box, { width: video.videoWidth, height: video.videoHeight }, getComputedStyle(video).objectFit === "cover", window.devicePixelRatio || 1);
    if (!size) return;
    this.learnColour();
    const time = Math.abs(this.frameTime - video.currentTime) < SAME_CLOCK_S ? this.frameTime : video.currentTime;
    this.drawing = true;
    this.send({ type: "draw", time: sourceTime(time), ...size, videoWidth: video.videoWidth, videoHeight: video.videoHeight });
    this.expectAnswer();
  }

  destroy() {
    if (this.closed) return;
    this.closed = true;
    this.answered();
    this.resizes.disconnect();
    this.options.video.removeEventListener("loadedmetadata", this.forgetColour);
    this.options.video.cancelVideoFrameCallback(this.frame);
    this.worker?.terminate();
    this.canvas.remove();
  }

  private show() {
    this.canvas.style.visibility = this.hidden || !this.drawn ? "hidden" : "";
  }

  private send(request: RendererRequest, transfer: Transferable[] = []) {
    this.worker.postMessage(request, transfer);
  }

  private receive(answer: RendererAnswer) {
    if (this.closed) return;
    if (answer.type === "failed") return this.fail(answer.reason);
    this.answered();
    if (answer.type === "ready") {
      this.ready = true;
      if (this.nextTrack === undefined) this.redraw();
      else this.setTrack(this.nextTrack);
      return;
    }
    this.drawing = false;
    if (!this.drawn && !this.stale) { this.drawn = true; this.show(); this.options.onDrawn(); }
    if (this.again) { this.again = false; this.redraw(); }
  }

  private fail(reason: string) {
    if (this.closed) return;
    this.destroy();
    this.options.onFailed(reason);
  }

  /** Counts whole seconds this page was awake for, so a computer that slept is not a renderer that hung. */
  private expectAnswer() {
    this.answered();
    this.patience = setInterval(() => {
      this.waited += 1;
      if (this.waited >= PATIENCE_S) this.fail(this.ready ? "a frame was not drawn in time" : "the renderer did not start in time");
    }, 1000);
  }

  private answered() {
    clearInterval(this.patience);
    this.waited = 0;
  }

  private nextFrame() {
    this.frame = this.options.video.requestVideoFrameCallback((_now, { mediaTime }) => {
      if (this.closed) return;
      this.frameTime = mediaTime;
      this.redraw();
      this.nextFrame();
    });
  }

  private readonly forgetColour = () => { this.colourKnown = false; };

  /** A track may name the colour matrix it was made for; the video's own decides the shift. */
  private learnColour() {
    if (this.colourKnown || typeof VideoFrame === "undefined" || this.options.video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
    this.colourKnown = true;
    try {
      const frame = new VideoFrame(this.options.video);
      const { matrix, fullRange } = frame.colorSpace;
      frame.close();
      this.send({ type: "colour", matrix, fullRange });
    } catch { /* A protected picture keeps its colours to itself. */ }
  }
}

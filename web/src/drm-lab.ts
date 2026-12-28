import { i18nReady, t } from "./i18n";

const DEMO_MANIFEST = "https://storage.googleapis.com/shaka-demo-assets/angel-one-widevine/dash.mpd";
const DEMO_WIDEVINE_LICENSE = "https://cwip-shaka-proxy.appspot.com/no_auth";

type LabState = "loading" | "ready" | "playing" | "error" | "destroyed";

interface LabHandle {
  state: LabState;
  video: HTMLVideoElement;
  play: () => Promise<void>;
  destroy: () => Promise<void>;
  error?: string;
}

declare global {
  interface Window {
    __drmLab?: LabHandle;
  }
}

const video = document.querySelector<HTMLVideoElement>("#video")!;
const button = document.querySelector<HTMLButtonElement>("#play")!;
const status = document.querySelector<HTMLParagraphElement>("#status")!;

function report(state: LabState, message = ""): void {
  document.documentElement.dataset.state = state;
  status.textContent = message;
  if (window.__drmLab) window.__drmLab.state = state;
  if (message && window.__drmLab) window.__drmLab.error = message;
}

async function widevineAvailable(): Promise<boolean> {
  try {
    await navigator.requestMediaKeySystemAccess("com.widevine.alpha", [{
      initDataTypes: ["cenc"],
      videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"', robustness: "" }],
    }]);
    return true;
  } catch {
    return false;
  }
}

async function start(): Promise<void> {
  await i18nReady;
  button.textContent = t("player.playNow");
  try {
    if (!await widevineAvailable()) {
      report("error", t("player.playbackFailed", { details: "widevine-unavailable", type: "drm" }));
      return;
    }
    const { default: shaka } = await import("shaka-player/dist/shaka-player.compiled.js");
    shaka.polyfill.installAll();
    if (!shaka.Player.isBrowserSupported()) throw new Error("unsupported");

    const player = new shaka.Player();
    player.configure({
      drm: { servers: { "com.widevine.alpha": DEMO_WIDEVINE_LICENSE } },
      streaming: { lowLatencyMode: false },
    });
    player.addEventListener("error", (event) => {
      const detail = (event as Event & { detail?: { code?: number; message?: string } }).detail;
      const reason = detail?.code ? `Shaka ${detail.code}` : detail?.message || "drm";
      report("error", t("player.playbackFailed", { details: reason, type: "drm" }));
    });

    await player.attach(video);
    await player.load(DEMO_MANIFEST);
    video.addEventListener("playing", () => report("playing"));
    let destroyed = false;
    const play = async () => {
      try {
        await video.play();
      } catch (error) {
        report("error", t("player.playbackFailed", {
          details: error instanceof Error ? error.message : String(error),
          type: "play",
        }));
        throw error;
      }
    };
    const destroy = async () => {
      if (destroyed) return;
      destroyed = true;
      video.pause();
      await player.destroy();
      report("destroyed");
    };

    window.__drmLab = { state: "ready", video, play, destroy };
    button.disabled = false;
    button.addEventListener("click", () => void play());
    window.addEventListener("pagehide", () => void destroy(), { once: true });
    report("ready");
  } catch (error) {
    report("error", t("player.playbackFailed", {
      details: error instanceof Error ? error.message : String(error),
      type: "drm",
    }));
  }
}

void start();

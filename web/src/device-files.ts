import { insideApp } from "./embedded";
import type { Capabilities } from "./types";

/** What the app's own engine opens as a whole file, in the words the server takes. */
export type FileSkills = Partial<Capabilities> & { containers: string[]; audioDecode: string[] };

export interface DeviceFile { url: string; at: number; sound: number; sounds: number }

type Answer = { address?: unknown };
type FilesWindow = Window & { webkit?: { messageHandlers?: { stremioFiles?: { postMessage(message: { open: DeviceFile } | { close: true }): Promise<Answer> } } } };

const KEY = "device-files";
const handler = () => (window as FilesWindow).webkit?.messageHandlers?.stremioFiles;

/** What this app can open itself, or nothing in a browser and in an older app. */
export const deviceFileSkills = (): FileSkills | null =>
  insideApp() && handler() ? window.stremioOfflineApp?.files ?? null : null;

export function deviceFilesOn(): boolean {
  try { return localStorage.getItem(KEY) !== "0"; } catch { return true; }
}

export function writeDeviceFiles(on: boolean): void {
  try { if (on) localStorage.removeItem(KEY); else localStorage.setItem(KEY, "0"); } catch { /* storage may be unavailable */ }
}

/** The app opens the file and answers with an address of its own that the element can play. */
export async function openDeviceFile(file: DeviceFile): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { address } = await Promise.race([
      handler()!.postMessage({ open: file }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("device file did not open")), 15_000);
      }),
    ]);
    if (typeof address !== "string" || !address.startsWith("http://127.0.0.1:")) throw new Error("no address");
    return address;
  } finally {
    clearTimeout(timer);
  }
}

export function closeDeviceFile(): void {
  void handler()?.postMessage({ close: true }).catch(() => undefined);
}

type StandingVideo = Pick<HTMLVideoElement, "paused" | "ended" | "currentTime"> & { audioTracks?: { length: number } };

/** The engine can stop giving data without the element ever calling it a failure. */
export function watchStanding(video: StandingVideo, onStanding: () => void, patienceMs = 15_000, onSilent?: () => void): () => void {
  const tick = 1_000;
  let stood = 0, silent = 0;
  let last = video.currentTime;
  const timer = setInterval(() => {
    if (onSilent && !video.paused && !video.ended && video.currentTime > last && video.audioTracks?.length === 0) {
      silent += tick;
      if (silent >= 5_000) {
        clearInterval(timer);
        onSilent();
        return;
      }
    } else silent = 0;
    if (video.paused || video.ended || video.currentTime !== last) { stood = 0; last = video.currentTime; return; }
    stood += tick;
    if (stood < patienceMs) return;
    clearInterval(timer);
    onStanding();
  }, tick);
  return () => clearInterval(timer);
}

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
  const { address } = await handler()!.postMessage({ open: file });
  if (typeof address !== "string" || !address.startsWith("http://127.0.0.1:")) throw new Error("no address");
  return address;
}

export function closeDeviceFile(): void {
  void handler()?.postMessage({ close: true }).catch(() => undefined);
}

type StandingVideo = Pick<HTMLVideoElement, "paused" | "ended" | "currentTime">;

/** The engine can stop giving data without the element ever calling it a failure. */
export function watchStanding(video: StandingVideo, onStanding: () => void, patienceMs = 15_000): () => void {
  const tick = 1_000;
  let stood = 0;
  let last = video.currentTime;
  const timer = setInterval(() => {
    if (video.paused || video.ended || video.currentTime !== last) { stood = 0; last = video.currentTime; return; }
    stood += tick;
    if (stood < patienceMs) return;
    clearInterval(timer);
    onStanding();
  }, tick);
  return () => clearInterval(timer);
}

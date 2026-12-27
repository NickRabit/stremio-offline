import { useSyncExternalStore } from "react";
import { insideApp, tellApp } from "./embedded";

/** A film or an episode the phone app keeps in itself, to be played without the server. */
export interface PocketTitle {
  id: string;
  path: string;
  name: string;
  state: "waiting" | "loading" | "checking" | "ready" | "failed";
  /** The key of the text that says why it failed. */
  reason?: string;
  received: number;
  size?: number;
}

const EVENT = "stremio-offline-pocket";
let titles: readonly PocketTitle[] | null = null;
const listeners = new Set<() => void>();

const heard = (event: Event) => {
  const next = (event as CustomEvent<unknown>).detail;
  if (!Array.isArray(next)) return;
  titles = next as PocketTitle[];
  for (const listener of listeners) listener();
};

/** Asks the app what it keeps. A browser, and an account the app keeps nothing for, never gets an answer. */
export function listenToPocket(): () => void {
  if (!insideApp()) return () => undefined;
  window.addEventListener(EVENT, heard);
  tellApp({ type: "pocket" });
  return () => {
    window.removeEventListener(EVENT, heard);
    titles = null;
  };
}

/** What the app keeps, null where films are saved the browser's way. */
export const pocketTitles = (): readonly PocketTitle[] | null => titles;

export function usePocket(): readonly PocketTitle[] | null {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, pocketTitles, pocketTitles);
}

export const keepInPocket = (path: string) => tellApp({ type: "keep", path });
export const dropFromPocket = (id: string) => tellApp({ type: "drop", id });

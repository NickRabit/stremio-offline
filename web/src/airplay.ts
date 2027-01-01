import { useSyncExternalStore } from "react";
import { insideApp } from "./embedded";
import type { Stream } from "./types";

export interface AirPlayFilm {
  saved: string | null;
  source: {
    sourceId: string;
    kind: "library" | "remote";
    stableKey?: string;
    localPath?: string;
    addonKey?: string;
    remoteItem?: Stream["remoteItem"];
  } | null;
  position: number;
  duration: number;
  playing: boolean;
  sound: number;
  /** The language of those shown with a saved film. */
  subtitle: string | null;
  /** The subtitles on offer for a film of the server, under the player's own names. */
  texts?: {
    wanted: string | null;
    delay: number;
    list: Array<{ id: string; label: string; language?: string; embedded?: number; subtitleId?: string; sync?: number; stretch?: number }>;
  };
  title: string;
  line: string;
  poster: string | null;
  progress: {
    key: string;
    stableKey?: string;
    path?: string;
    poster?: string;
    addonKey?: string;
    mediaSourceId?: string;
  } | null;
}

export interface AirPlayReturn { position: number; playing: boolean; sound: number; ended: boolean;
  /** What was chosen on the television; missing in an older app. */
  subtitle?: string | null }

type Answer = { on?: unknown };
type Handler = {
  postMessage(message: { ask: true } | { allow: boolean } | { film: AirPlayFilm }): Promise<unknown>;
};
type AirPlayWindow = Window & { webkit?: { messageHandlers?: { stremioAirPlay?: Handler } } };

type Asked = { handler: Handler; promise: Promise<boolean> };
let enabled = false;
let asked: Asked | null = null;
let answerHandler: Handler | null = null;
let revision = 0;
const listeners = new Set<() => void>();

const handler = () => typeof window === "undefined" ? undefined : (window as AirPlayWindow).webkit?.messageHandlers?.stremioAirPlay;

export function airPlaySkill(): boolean {
  return insideApp() && window.stremioOfflineApp?.airPlay === true && handler() !== undefined;
}

const announce = () => { for (const listener of listeners) listener(); };

const remember = (on: boolean): boolean => {
  if (enabled === on) return on;
  enabled = on;
  announce();
  return on;
};

const question = (current: Handler): Promise<boolean> => {
  if (answerHandler !== current) {
    answerHandler = current;
    revision += 1;
    remember(false);
    asked = null;
  }
  if (!asked || asked.handler !== current) {
    const at = revision;
    const promise = Promise.resolve()
      .then(() => current.postMessage({ ask: true }))
      .then((answer) => handler() === current && at === revision
        ? remember(answer && typeof answer === "object" ? (answer as Answer).on === true : false)
        : enabled, () => {
        if (handler() === current && at === revision) remember(false);
        return false;
      });
    asked = { handler: current, promise };
  }
  return asked.promise;
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  const current = handler();
  if (airPlaySkill() && current) void question(current);
  return () => { listeners.delete(listener); };
};

const snapshot = (): boolean => {
  const current = handler();
  return airPlaySkill() && current === answerHandler ? enabled : false;
};

export function useAirPlay(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}

export async function allowAirPlay(on: boolean): Promise<void> {
  const current = handler();
  if (!airPlaySkill() || !current) return;
  const at = ++revision;
  const answer = await current.postMessage({ allow: on });
  if (handler() !== current || at !== revision) return;
  answerHandler = current;
  const next = answer && typeof answer === "object" ? (answer as Answer).on === true : false;
  remember(next);
}

export async function handOver(film: AirPlayFilm): Promise<AirPlayReturn> {
  const current = handler();
  if (!airPlaySkill() || !current) throw new Error("AirPlay is not available");
  const answer = await current.postMessage({ film });
  if (!answer || typeof answer !== "object") throw new Error("AirPlay returned no answer");
  const value = answer as Partial<AirPlayReturn>;
  if (typeof value.position !== "number" || !Number.isFinite(value.position) || value.position < 0
    || typeof value.sound !== "number" || !Number.isInteger(value.sound) || value.sound < 0
    || typeof value.playing !== "boolean" || typeof value.ended !== "boolean") {
    throw new Error("AirPlay returned an invalid answer");
  }
  return {
    position: value.position,
    playing: value.playing,
    sound: value.sound,
    ended: value.ended,
    ...(value.subtitle === null || typeof value.subtitle === "string" ? { subtitle: value.subtitle } : {}),
  };
}

import { useSyncExternalStore } from "react";
import { askConfirm } from "./confirm-dialog";
import { insideApp, tellApp, type CatalogueKeepRequest, type KeepSource, type KeepRequest, type PocketList, type PocketShow } from "./embedded";
import { deviceAnswers, isDeviceStream, serverPath } from "./device-library";
import type { Trip, TripRequest } from "./trip";
import type { Stream } from "./types";
import { t, type Key } from "./i18n";

/** A film or an episode the phone app keeps in itself, to be played without the server. */
export interface PocketTitle {
  id: string;
  path: string;
  name: string;
  show?: string;
  /** The folder it stands in on the first page of the device's library: its show, or the topmost folder of a home video. */
  folder?: string;
  season?: number;
  episode?: number;
  titleType?: string;
  titleId?: string;
  /** The media server's own item, and the show of an episode, as "library/item". A title no catalogue knows has nothing else. */
  remote?: string;
  remoteShow?: string;
  state: "waiting" | "loading" | "checking" | "ready" | "failed";
  /** The key of the text that says why it failed. */
  reason?: string;
  /** Brought by a show that keeps its next episodes, so nobody waits for word of it. */
  byItself?: boolean;
  /** Here and played to its end. */
  watched?: boolean;
  /** Missing for unavailable files, zero for playable files of unknown length. */
  playableSeconds?: number;
  received: number;
  size?: number;
}

/** A file or a folder of the library, with how many films the folder holds, or a title of the catalogue. */
export type PocketTarget = { path: string; files?: number } | {
  type: string;
  id?: string;
  season?: number;
  episode?: number;
  remote?: string;
};

export type PocketSaveAction =
  | { kind: "save" }
  | { kind: "saving"; titles: PocketTitle[] }
  | { kind: "remove"; titles: PocketTitle[] };

export const SAVE_PLACE_KEY = "stremio-offline-save-place";
export type SavePlace = "device" | "server";

const EVENT = "stremio-offline-pocket";
let titles: readonly PocketTitle[] | null = null;
const listeners = new Set<() => void>();

/** Films come over mobile data only when that was allowed. Null in an app that does not say. */
export interface PocketNetwork {
  mobileAllowed: boolean;
  onMobile: boolean;
  /** Bytes films can still take. An older app does not say. */
  free?: number;
  /** Whether the display stays on while a film comes. An older app does not say and cannot do it. */
  staysLit?: boolean;
  /** The last complete comparison with the server; null before the first, absent in an older app. */
  synced?: string | null;
}
const NETWORK_EVENT = "stremio-offline-pocket-network";
let network: PocketNetwork | null = null;

const heardNetwork = (event: Event) => {
  const next = (event as CustomEvent<PocketNetwork | null>).detail;
  if (typeof next?.mobileAllowed !== "boolean" || typeof next.onMobile !== "boolean") return;
  if (network?.mobileAllowed === next.mobileAllowed && network.onMobile === next.onMobile
    && network.free === next.free && network.staysLit === next.staysLit && network.synced === next.synced) return;
  network = next;
  for (const listener of listeners) listener();
};

const NEXT_EVENT = "stremio-offline-pocket-next";
let shows: readonly PocketShow[] | null = null;

const heardShows = (event: Event) => {
  const next = (event as CustomEvent<unknown>).detail;
  if (!Array.isArray(next) || JSON.stringify(next) === JSON.stringify(shows)) return;
  shows = next as PocketShow[];
  for (const listener of listeners) listener();
};

const LISTS_EVENT = "stremio-offline-pocket-lists";
let lists: readonly PocketList[] | null = null;

const heardLists = (event: Event) => {
  const next = (event as CustomEvent<unknown>).detail;
  if (!Array.isArray(next) || JSON.stringify(next) === JSON.stringify(lists)) return;
  lists = next as PocketList[];
  for (const listener of listeners) listener();
};

const TRIP_EVENT = "stremio-offline-pocket-trip";
let trip: Trip | null | undefined;

const heardTrip = (event: Event) => {
  const next = (event as CustomEvent<unknown>).detail as Trip | null;
  if (next !== null && !Array.isArray(next?.items) || JSON.stringify(next) === JSON.stringify(trip)) return;
  trip = next;
  for (const listener of listeners) listener();
};

/** What can be played here: files and the folders above them, films, episodes, and shows with at least one. */
export type HereIndex = ReadonlySet<string>;
let here: HereIndex = new Set();
let hereWords = "";

const indexHere = () => {
  const ready = (titles ?? []).filter((title) => title.state === "ready");
  const words = ready.map((title) => title.id).join();
  if (words === hereWords) return;
  hereWords = words;
  const found = new Set<string>();
  for (const title of ready) {
    for (let path = title.path; path; path = path.slice(0, Math.max(0, path.lastIndexOf("/")))) found.add(`path:${path}`);
    for (const remote of [title.remote, title.remoteShow]) if (remote) found.add(`remote:${remote}`);
    if (!title.titleType || !title.titleId) continue;
    found.add(`title:${title.titleType}:${title.titleId}`);
    if (title.season !== undefined && title.episode !== undefined) found.add(`title:${title.titleType}:${title.titleId}:${title.season}:${title.episode}`);
  }
  here = found;
};

export const hereNow = (): HereIndex => here;
export const onPocketChange = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

const heard = (event: Event) => {
  const next = (event as CustomEvent<unknown>).detail;
  if (!Array.isArray(next)) return;
  titles = next as PocketTitle[];
  indexHere();
  for (const listener of listeners) listener();
};

/** Asks the app what it keeps. A browser, and an account the app keeps nothing for, never gets an answer. */
export function listenToPocket(): () => void {
  if (!insideApp()) return () => undefined;
  window.addEventListener(EVENT, heard);
  window.addEventListener(NETWORK_EVENT, heardNetwork);
  window.addEventListener(NEXT_EVENT, heardShows);
  window.addEventListener(LISTS_EVENT, heardLists);
  window.addEventListener(TRIP_EVENT, heardTrip);
  tellApp({ type: "pocket" });
  return () => {
    window.removeEventListener(EVENT, heard);
    window.removeEventListener(NETWORK_EVENT, heardNetwork);
    window.removeEventListener(NEXT_EVENT, heardShows);
    window.removeEventListener(LISTS_EVENT, heardLists);
    window.removeEventListener(TRIP_EVENT, heardTrip);
    titles = null;
    indexHere();
    shows = null;
    lists = null;
    trip = undefined;
    network = null;
  };
}

const pad = (value: number) => String(value).padStart(2, "0");
/** A title in a list under its show; `whole` names the show too. */
export const pocketName = (title: PocketTitle, whole = false): string =>
  title.show && title.season !== undefined && title.episode !== undefined
    ? `${whole ? `${title.show} · ` : ""}S${pad(title.season)}E${pad(title.episode)} · ${title.name}` : title.name;

/** What the app keeps, null where films are saved the browser's way. */
export const pocketTitles = (): readonly PocketTitle[] | null => titles;

export function usePocket(): readonly PocketTitle[] | null {
  return useSyncExternalStore(onPocketChange, pocketTitles, pocketTitles);
}

const pocketNetwork = (): PocketNetwork | null => network;

export function usePocketNetwork(): PocketNetwork | null {
  return useSyncExternalStore(onPocketChange, pocketNetwork, pocketNetwork);
}

const pocketShows = (): readonly PocketShow[] | null => shows;

/** The shows whose next episodes come by themselves. Null in an app that cannot keep them. */
export function usePocketShows(): readonly PocketShow[] | null {
  return useSyncExternalStore(onPocketChange, pocketShows, pocketShows);
}

export function keepNextInPocket(show: PocketShow): void {
  tellApp({ type: "next", show });
}

export async function stopNextInPocket(show: Pick<PocketShow, "id" | "title">): Promise<boolean> {
  if (!await askConfirm(t("downloads.pocket.nextOffConfirm", { title: show.title }), t("downloads.pocket.nextOff"), false)) return false;
  tellApp({ type: "nextOff", id: show.id });
  return true;
}

const pocketLists = (): readonly PocketList[] | null => lists;

/** The lists whose titles come by themselves. Null in an app that cannot keep them. */
export function usePocketLists(): readonly PocketList[] | null {
  return useSyncExternalStore(onPocketChange, pocketLists, pocketLists);
}

export function keepListInPocket(list: PocketList): void {
  tellApp({ type: "list", list });
}

/** What the two that are no lists are called, in the language of the page. */
export const pocketListName = (list: Pick<PocketList, "id" | "title">): string =>
  list.id === "favorites" ? t("favorites.title") : list.id === "resume" ? t("resume.title") : list.title;

export async function stopListInPocket(list: Pick<PocketList, "id" | "title">): Promise<boolean> {
  if (!await askConfirm(t("downloads.pocket.listOffConfirm", { title: pocketListName(list) }), t("downloads.pocket.nextOff"), false)) return false;
  tellApp({ type: "listOff", id: list.id });
  return true;
}

const pocketTrip = (): Trip | null | undefined => trip;

/** The trip that is packed, null when there is none, undefined in an app that cannot pack one. */
export function usePocketTrip(): Trip | null | undefined {
  return useSyncExternalStore(onPocketChange, pocketTrip, pocketTrip);
}

/** Packs a trip, or adds to the one there is and replaces its limit and its day. */
export function packTrip(packed: { bytes: number; until?: string; items: TripRequest[] }): void {
  tellApp({ type: "trip", trip: packed });
}

export async function endTrip(keep: boolean): Promise<boolean> {
  if (!await askConfirm(t(keep ? "trip.keepConfirm" : "trip.removeConfirm"), t(keep ? "trip.keep" : "trip.remove"), !keep)) return false;
  tellApp({ type: "tripOff", keep });
  return true;
}

export function allowMobileData(allowed: boolean): void {
  tellApp({ type: "mobile", allowed });
}

export function keepDisplayLit(on: boolean): void {
  tellApp({ type: "lit", on });
}

export function pocketTitleOf(
  titles: readonly PocketTitle[] | null,
  target: PocketTarget,
): PocketTitle | undefined {
  if (!titles) return undefined;
  if ("path" in target) {
    const path = serverPath(target.path);
    return titles.find((title) => title.path === path);
  }
  const own = target.remote && titles.find((title) => title.remote === target.remote);
  if (own) return own;
  if (!target.id) return undefined;
  return titles.find((title) =>
    title.titleType === target.type
    && title.titleId === target.id
    && title.season === target.season
    && title.episode === target.episode);
}

export const isComing = (title: PocketTitle): boolean => title.state !== "ready" && title.state !== "failed";

/** Whether a title is here or on its way; one that failed may be asked for again. */
export const isKept = (titles: readonly PocketTitle[] | null, target: PocketTarget): boolean => {
  const title = pocketTitleOf(titles, target);
  return title !== undefined && title.state !== "failed";
};

/** Whether the server's file has a copy in this device that the open page can play. */
export const isHere = (path: string): boolean => deviceAnswers() && pocketTitleOf(titles, { path })?.state === "ready";

/** Changes when a film comes into the device or leaves it, for the rows an open page has read already. */
export const useHere = (): string => {
  const kept = usePocket();
  return deviceAnswers() ? (kept ?? []).filter((title) => title.state === "ready").map((title) => title.id).join() : "";
};
/** A row of the server, or one of a film that has not been removed from the device since. */
export const stillHere = (stream: Stream): boolean => !titles || !isDeviceStream(stream) || isHere(stream.localPath ?? "");

const titlesOf = (titles: readonly PocketTitle[], target: PocketTarget): PocketTitle[] => {
  if ("path" in target && target.files !== undefined) {
    const path = serverPath(target.path);
    return titles.filter((title) => title.path === path || title.path.startsWith(`${path}/`));
  }
  const title = pocketTitleOf(titles, target);
  return title ? [title] : [];
};

/** The titles that picked files and folders of the device stand for, each once. */
export const pocketTitlesUnder = (titles: readonly PocketTitle[], paths: readonly string[]): PocketTitle[] =>
  [...new Set(paths.flatMap((path) => titlesOf(titles, { path, files: 1 })))];

/** One rule for every save-to-device control: save, wait, or remove. */
export function pocketSaveAction(
  titles: readonly PocketTitle[] | null,
  requested: PocketTarget | readonly PocketTarget[],
): PocketSaveAction {
  const targets = [requested].flat() as readonly PocketTarget[];
  if (!titles || !targets.length) return { kind: "save" };
  const found = targets.map((target) => titlesOf(titles, target));
  const matches = found.flat();
  if (matches.some(isComing)) {
    return { kind: "saving", titles: matches };
  }
  const whole = targets.every((target, at) => found[at]!.length >= ("path" in target && target.files ? target.files : 1));
  if (whole && matches.every((title) => title.state === "ready")) {
    return { kind: "remove", titles: matches };
  }
  return { kind: "save" };
}

export const pocketLabel = (action: PocketSaveAction, fallback: Key): string =>
  t(action.kind === "saving" ? "downloads.pocket.saving" : action.kind === "remove" ? "downloads.pocket.remove" : fallback);

export async function removePocketTitles(
  titles: readonly PocketTitle[],
  confirmation?: { text: string; action?: string },
): Promise<boolean> {
  if (!titles.length) return false;
  const asked = confirmation ?? (titles.length === 1 && titles[0]!.state === "ready"
    ? { text: t("downloads.pocket.removeConfirm", { title: pocketName(titles[0]!, true) }), action: t("common.remove") }
    : titles.length > 1
      ? { text: t("downloads.pocket.removeAllConfirm", { count: titles.length }), action: t("common.remove") }
      : undefined);
  if (asked && !await askConfirm(asked.text, asked.action ?? t("common.remove"))) return false;
  dropFromPocket(titles.map((title) => title.id));
  return true;
}

export async function runPocketAction(
  titles: readonly PocketTitle[] | null,
  requested: PocketTarget | readonly PocketTarget[],
  save: () => Promise<boolean> | boolean,
  confirmation?: { text: string; action?: string },
): Promise<boolean> {
  const action = pocketSaveAction(titles, requested);
  if (action.kind === "saving") return false;
  if (action.kind === "remove") return removePocketTitles(action.titles, confirmation);
  return save();
}

export function keepInPocket(titles: readonly KeepRequest[]): void {
  tellApp({ type: "keep", titles: [...titles] });
}

/** Asks again for titles that failed, each the way it was asked for the first time. */
export function retryInPocket(paths: readonly string[]): void {
  keepInPocket(paths.map((path) => ({ kind: "library", path, again: true })));
}

export function dropFromPocket(ids: string | readonly string[]): void {
  tellApp({ type: "drop", ids: Array.isArray(ids) ? [...ids] : [ids] });
}

/** Takes titles out of the queue. The app leaves alone what got ready meanwhile: that one belongs to the library. */
export async function cancelPocketTitles(titles: readonly PocketTitle[], confirmation?: { text: string; action: string }): Promise<void> {
  if (!titles.length || confirmation && !await askConfirm(confirmation.text, confirmation.action)) return;
  tellApp({ type: "drop", ids: titles.map((title) => title.id), unfinished: true });
}

export async function removeWatchedFromPocket(titles: readonly PocketTitle[], confirmation: { text: string; action: string }): Promise<void> {
  if (await askConfirm(confirmation.text, confirmation.action)) tellApp({ type: "drop", ids: titles.map((title) => title.id), watched: true });
}

export function catalogueKeepRequest(
  title: {
    type: "movie" | "series";
    id?: string;
    videoId?: string;
    title: string;
    year?: number;
    season?: number;
    episode?: number;
    episodeTitle?: string;
    poster?: string;
    background?: string;
  },
  source: KeepSource,
): CatalogueKeepRequest {
  return {
    kind: "catalogue",
    type: title.type,
    ...(title.id ? { id: title.id } : {}),
    ...(title.videoId ? { videoId: title.videoId } : {}),
    title: title.title,
    ...(title.year !== undefined ? { year: title.year } : {}),
    ...(title.season !== undefined ? { season: title.season } : {}),
    ...(title.episode !== undefined ? { episode: title.episode } : {}),
    ...(title.episodeTitle ? { episodeTitle: title.episodeTitle } : {}),
    ...(title.poster ? { poster: title.poster } : {}),
    ...(title.background ? { background: title.background } : {}),
    ...source,
  };
}

export function readSavePlace(deviceAvailable: boolean, serverAvailable: boolean): SavePlace {
  if (!deviceAvailable) return "server";
  if (!serverAvailable) return "device";
  try {
    return window.localStorage.getItem(SAVE_PLACE_KEY) === "server" ? "server" : "device";
  } catch {
    return "device";
  }
}

export function rememberSavePlace(place: SavePlace): void {
  try { window.localStorage.setItem(SAVE_PLACE_KEY, place); }
  catch { /* a convenience only */ }
}

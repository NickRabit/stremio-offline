import { useEffect, useRef } from "react";
import type { LibrarySort } from "./types";
import type { View } from "./App";
import type { FileSkills } from "./device-files";
import type { TripRequest } from "./trip";

export type KeepProfile = { profileId: string; revision: number };
type CatalogueKeep = {
  kind: "catalogue";
  type: "movie" | "series";
  id?: string;
  /** Every id the title is known by. */
  ids?: string[];
  videoId?: string;
  title: string;
  year?: number;
  season?: number;
  episode?: number;
  episodeTitle?: string;
  poster?: string;
  background?: string;
};
export type CatalogueKeepRequest = CatalogueKeep & (KeepSource | { later: true });
export interface KeepRemote { libraryId: string; itemId: string; seriesId?: string }
/** A chosen source, the rules that find one, or a film of a media server, whose version is asked for when its turn comes.
 *  A source chosen on the page of a media server's title says which title it is, so that its tile can be marked. */
export type KeepSource = { sourceId: string; remote?: KeepRemote } | { profile: KeepProfile } | { remote: KeepRemote };
/** `again` repeats what failed, whoever asked for it first. */
export type KeepRequest = { kind: "library"; path: string; again?: true } | CatalogueKeepRequest;

/** A show whose next episodes the app keeps in itself, with the rules that choose what the library does not have. */
export interface PocketShow { id: string; title: string; count: number; profile?: string; poster?: string; background?: string;
  /** The list that brought it, when the show itself was not asked for. */
  list?: string }

/** A list whose films the app keeps in itself, and so many next episodes of each of its shows. */
export interface PocketList { id: string; title: string; count: number; profile?: string }

export type AppMessage = {
  type: "session";
  account: string | null;
  /** The name can change, and another account can take it. */
  id?: string;
} | {
  type: "language";
  language: string;
} | {
  type: "frame";
} & AppFrame | {
  type: "fold";
  folded: boolean;
} | {
  type: "cover";
  by: Cover | null;
} | {
  /** Asks what the app keeps in itself; see pocket.ts. */
  type: "pocket";
} | {
  /** Out of the kept films. The page has no sign-in of its own there, so the app does it. */
  type: "signOut";
} | {
  type: "keep";
  titles: KeepRequest[];
} | {
  type: "drop";
  ids: string[];
  /** Leaves alone what is ready. */
  unfinished?: boolean;
  /** Only what the app itself finds watched, asked again on the server. */
  watched?: boolean;
} | {
  type: "mobile";
  allowed: boolean;
} | {
  /** The display stays on while a film comes. */
  type: "lit";
  on: boolean;
} | {
  /** A request found no server, so the app looks for it now and not at its next round. */
  type: "unreachable";
} | {
  type: "next";
  show: PocketShow;
} | {
  type: "nextOff";
  id: string;
} | {
  type: "list";
  list: PocketList;
} | {
  type: "listOff";
  id: string;
} | {
  type: "trip";
  trip: { bytes: number; until?: string; items: TripRequest[] };
} | {
  /** `keep` leaves here what is ready. */
  type: "tripOff";
  keep: boolean;
} | {
  type: "place";
  place: PagePlace;
} | {
  type: "placed";
} | {
  /** Opens the app's sign-in for another server; the account here stays signed in. */
  type: "changeServer";
};

/** What the app's own bars show, all of it decided here. */
export type AppFrame = {
  /** The destination that is lit, none while a person or a row covers the page. */
  view: View | null;
  downloads: number;
  following: number;
  /** Enabled addons, null until they are known, absent for an account that is not shown them. */
  addons?: number | null;
  collapsed: boolean;
  scale: number;
};

/** What lies over the whole page, the strongest first. */
export type Cover = "player" | "dialog" | "question";

export type PagePlace = {
  view: View;
  list?: string;
  filter?: "all" | "movies" | "series";
  title?: { type: "movie" | "series"; id: string; season?: number; episode?: number };
  file?: string;
  folder?: string;
  item?: { library: string; item: string };
};

type LibraryStand = { folder: string; query: string; sort: LibrarySort; desc: boolean; rows: boolean };

export type PageStand = {
  library?: LibraryStand;
  view: View;
  list?: string;
  filter?: "all" | "movies" | "series";
  top?: number;
  query?: string;
};

export type LeaveAnswer = { busy: boolean; stand?: PageStand };

declare global {
  interface Window {
    stremioOfflineLeave?: () => Promise<LeaveAnswer>;
    stremioOfflineStand?: (stand: PageStand) => void;
    /** Set by the app before the page starts; an older app sets nothing. */
    stremioOfflineApp?: { changesServer?: boolean; files?: FileSkills; airPlay?: boolean };
  }
}

type WebKitWindow = Window & {
  webkit?: {
    messageHandlers?: {
      stremioOffline?: {
        postMessage(message: AppMessage): void;
      };
    };
  };
};

export function insideApp(): boolean {
  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  return userAgent.includes("StremioOfflinePhone/")
    || userAgent.includes("StremioOfflinePad/")
    || userAgent.includes("StremioOfflineMac/");
}

export function appDrawsBars(): boolean {
  const userAgent = typeof navigator === "undefined" ? "" : navigator.userAgent;
  return userAgent.includes("StremioOfflinePhone/") || userAgent.includes("StremioOfflinePad/");
}

export const changesServerInApp = (): boolean => insideApp() && window.stremioOfflineApp?.changesServer === true;

export function tellApp(message: AppMessage): void {
  if (!insideApp()) return;
  (window as WebKitWindow).webkit?.messageHandlers?.stremioOffline?.postMessage(message);
}

const covers: Cover[] = [];
let told: Cover | null = null;

const tellCover = () => {
  const by = (["player", "dialog", "question"] as const).find((kind) => covers.includes(kind)) ?? null;
  if (by === told) return;
  told = by;
  tellApp({ type: "cover", by });
};

/** The app's own bars give way to what covers the page. Returns what ends it. */
export function coverInApp(kind: Cover): () => void {
  covers.push(kind);
  tellCover();
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    covers.splice(covers.indexOf(kind), 1);
    tellCover();
  };
}

/** Keeps the app's bars showing what the web's own, hidden there, would show. */
export function useAppFrame(frame: AppFrame | null): void {
  const said = useRef("");
  const words = frame && appDrawsBars() ? JSON.stringify(frame) : "";
  useEffect(() => {
    if (!words || words === said.current) return;
    said.current = words;
    tellApp({ type: "frame", ...JSON.parse(words) as AppFrame });
  }, [words]);
  const shown = Boolean(words);
  useEffect(() => {
    const bar = shown ? document.querySelector(".topbar") : null;
    if (!bar || typeof IntersectionObserver === "undefined") return;
    let share = 1;
    // The bar slides out of the window as a listing is scrolled, and back; the first step tells which way.
    const watch = new IntersectionObserver((entries) => {
      const now = entries.at(-1)!.intersectionRatio;
      if (now === share) return;
      tellApp({ type: "fold", folded: now < share });
      share = now;
    }, { threshold: [0, 0.02, 0.98, 1] });
    watch.observe(bar);
    return () => watch.disconnect();
  }, [shown]);
}

export function useAppPlace(place: PagePlace | null, session: string): void {
  const said = useRef("");
  const words = place && insideApp() ? JSON.stringify(place) : "";
  useEffect(() => {
    if (!words) {
      said.current = "";
      return;
    }
    const now = `${session}\u0000${words}`;
    if (now === said.current) return;
    said.current = now;
    tellApp({ type: "place", place: JSON.parse(words) as PagePlace });
  }, [session, words]);
}

export type AppStandPlace = Pick<PagePlace, "view" | "list" | "filter" | "folder">;

export type AppStandOptions = {
  /** Null while a detail, player or other layer covers the page. */
  place: AppStandPlace | null;
  takeQuery: (query: string) => void;
  takeLibrary?: (library: LibraryStand) => void;
};

const standView = (value: unknown): value is View =>
  typeof value === "string" && ["search", "favorites", "resume", "lists", "library"].includes(value);

const standFilter = (value: unknown): "all" | "movies" | "series" | undefined =>
  value === "all" || value === "movies" || value === "series" ? value : undefined;

function readStand(value: unknown): PageStand | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const fields = value as Record<string, unknown>;
  if (!standView(fields.view)) return null;
  if (fields.view === "library") {
    const saved = fields.library as Partial<LibraryStand> | undefined;
    if (!saved || typeof saved.folder !== "string" || typeof saved.query !== "string"
      || typeof saved.desc !== "boolean" || typeof saved.rows !== "boolean"
      || !saved.sort || !["name", "added", "size", "random"].includes(saved.sort)) return null;
    return { view: "library", library: { folder: saved.folder, query: saved.query.slice(0, 512), sort: saved.sort, desc: saved.desc, rows: saved.rows } };
  }
  if (fields.list !== undefined && typeof fields.list !== "string") return null;
  if (fields.filter !== undefined && standFilter(fields.filter) === undefined) return null;
  if (fields.query !== undefined && typeof fields.query !== "string") return null;
  if (fields.top !== undefined && (typeof fields.top !== "number" || !Number.isFinite(fields.top) || fields.top < 0)) return null;
  const query = typeof fields.query === "string" ? fields.query.trim().slice(0, 1024) : "";
  const filter = standFilter(fields.filter);
  return {
    view: fields.view,
    ...(typeof fields.list === "string" ? { list: fields.list } : {}),
    ...(filter ? { filter } : {}),
    ...(typeof fields.top === "number" ? { top: Math.trunc(fields.top) } : {}),
    ...(query ? { query } : {}),
  } as PageStand;
}

const normalizedFilter = (value: PagePlace["filter"]): PagePlace["filter"] | null =>
  value === undefined || value === "all" ? null : value;

function sameStandPlace(stand: PageStand, place: AppStandPlace): boolean {
  return stand.view === place.view
    && (stand.list ?? null) === (place.list ?? null)
    && normalizedFilter(stand.filter) === normalizedFilter(place.filter);
}

function followScroll(
  top: number,
  place: AppStandPlace,
  currentPlace: () => AppStandPlace | null,
): () => void {
  let stopped = false;
  let frame: number | null = null;
  let timer = 0;
  let asked = 0;
  const events = ["touchstart", "wheel", "scroll", "keydown"];
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (frame !== null) cancelAnimationFrame(frame);
    window.clearTimeout(timer);
    for (const event of events) window.removeEventListener(event, stop);
  };
  const wait = () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(stop, 3_000);
  };
  const check = () => {
    if (stopped) return;
    const now = currentPlace();
    if (!now || !sameStandPlace({ view: now.view, list: now.list, filter: now.filter }, place)) {
      stop();
      return;
    }
    const height = document.documentElement.scrollHeight;
    if (height - window.innerHeight >= top) {
      stop();
      window.scrollTo(0, top);
      return;
    }
    const more = document.querySelector<HTMLButtonElement>(".load-more button");
    if (more && asked !== height) {
      asked = height;
      wait();
      more.click();
    }
    frame = requestAnimationFrame(check);
  };
  for (const event of events) window.addEventListener(event, stop, { passive: true });
  wait();
  check();
  return stop;
}

/** Takes the arriving page's one stand only when its own place is still the same. */
export function useAppStand(options: AppStandOptions): void {
  const latest = useRef(options);
  latest.current = options;
  const view = options.place?.view;
  const list = options.place?.list;
  const filter = options.place?.filter;
  useEffect(() => {
    if (!insideApp()) return;
    let used = false;
    let typedHere = false;
    let editedLibrary = false;
    let moved = false;
    let release: (() => void) | null = null;
    const onLibraryEdit = (event: Event) => {
      if (event.target instanceof Element && event.target.closest(".browse-fold-inner")) editedLibrary = true;
    };
    const onInput = (event: Event) => {
      onLibraryEdit(event);
      if (event.target instanceof HTMLInputElement && event.target.matches("[data-search-input]")) typedHere = true;
    };
    const onMove = () => { moved = true; };
    const take = (value: unknown) => {
      if (used) return;
      used = true;
      const current = latest.current;
      const arriving = current.place;
      const stand = readStand(value);
      if (!stand || !arriving || !sameStandPlace(stand, arriving)) return;
      if (stand.view === "library") {
        if (!editedLibrary && stand.library && stand.library.folder === arriving.folder) current.takeLibrary?.(stand.library);
        return;
      }
      if (stand.view === "search") {
        if (stand.query && !typedHere) current.takeQuery(stand.query);
        return;
      }
      if (stand.top !== undefined && !moved) {
        release = followScroll(stand.top, arriving, () => {
          const now = latest.current.place;
          return now && now.view === arriving.view ? now : null;
        });
      }
    };
    window.addEventListener("click", onLibraryEdit, true);
    window.addEventListener("input", onInput, true);
    window.addEventListener("touchstart", onMove, { passive: true });
    window.addEventListener("wheel", onMove, { passive: true });
    window.stremioOfflineStand = take;
    return () => {
      release?.();
      window.removeEventListener("click", onLibraryEdit, true);
      window.removeEventListener("input", onInput, true);
      window.removeEventListener("touchstart", onMove);
      window.removeEventListener("wheel", onMove);
      if (window.stremioOfflineStand === take) delete window.stremioOfflineStand;
    };
  }, [view, list, filter]);
}

/** The part of the window that no bar of the app covers. In a browser a menu may lie over the bars. */
export function freeWindow(): { top: number; bottom: number } {
  const free = { top: 0, bottom: window.innerHeight };
  if (!appDrawsBars()) return free;
  const bar = document.querySelector(".topbar")?.getBoundingClientRect();
  const nav = document.querySelector(".sidebar")?.getBoundingClientRect();
  if (bar) free.top = Math.max(0, bar.bottom);
  if (nav && nav.top > window.innerHeight / 2) free.bottom = nav.top;
  return free;
}

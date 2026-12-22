import { api } from "./api";
import type { LiveTarget, LiveTitle, Stream } from "./types";

export interface TvRequest {
  title: LiveTitle;
  /** The stable key of the source chosen here; the television falls back to the account's rules. */
  source?: string;
  position?: number;
  audio?: string;
  subtitle?: string | null;
  /** Lets go of the source this device holds. Some allow one connection, so it is awaited before
   *  the television is asked to open it. */
  release?: () => Promise<void>;
}

/** What the television is asked for when this row is the one on screen: a library file is that file,
 *  anything else is its title with the row as the preferred source. */
export function tvRequest(stream: Stream | null | undefined, named: LiveTitle | null): TvRequest | null {
  if (!stream) return null;
  if (stream.localPath) return { title: { kind: "file", path: stream.localPath } };
  const remote = stream.remoteItem;
  const title = named ?? (remote ? { kind: "remote" as const, libraryId: remote.libraryId, itemId: remote.itemId } : null);
  return title && { title, ...(stream.stableKey ? { source: stream.stableKey } : {}) };
}

/** The title behind an identity the library builds itself: an episode is its show with both numbers.
 *  An id that numbers its episodes without a season is left alone rather than read as one. */
export function namedTitle(ref: { type: string; id: string } | null | undefined): LiveTitle | null {
  if (!ref) return null;
  if (ref.type === "movie") return { kind: "title", type: "movie", id: ref.id };
  const numbered = ref.type === "series" ? /^(.*\d.*):(\d+):(\d+)$/.exec(ref.id) : null;
  return numbered && { kind: "title", type: "series", id: numbered[1]!, season: Number(numbered[2]), episode: Number(numbered[3]) };
}

/** A catalogue detail's title. A series without an episode names nothing that can play. */
export function targetTitle(target: { type: "movie" | "series"; id: string; season?: number; episode?: number }): LiveTitle | null {
  if (target.type === "movie") return { kind: "title", type: "movie", id: target.id };
  return target.season === undefined || target.episode === undefined ? null
    : { kind: "title", type: "series", id: target.id, season: target.season, episode: target.episode };
}

const SILENCE_MS = 45_000;
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000];
const STEADY_MS = 5_000;

/** Reads the events of one `text/event-stream` body. A comment line is a heartbeat: it says only
 *  that the connection is alive. */
export function eventReader(onEvent: (event: string, data: unknown) => void): (chunk: string) => void {
  let text = "";
  return (chunk) => {
    text += chunk;
    for (let end = text.indexOf("\n\n"); end >= 0; end = text.indexOf("\n\n")) {
      const block = text.slice(0, end).split("\n");
      text = text.slice(end + 2);
      const field = (name: string) => block.filter((line) => line.startsWith(`${name}:`)).map((line) => line.slice(name.length + 1).trimStart());
      const event = field("event")[0];
      if (!event) continue;
      try { onEvent(event, JSON.parse(field("data").join("\n"))); } catch { /* not a message of this protocol */ }
    }
  };
}

/** Follows one television until the returned function is called. The stream is read with `fetch`,
 *  because `EventSource` shows neither the heartbeats nor the status of a refusal. */
export function followTelevision(id: string, onTarget: (target: LiveTarget | null) => void): () => void {
  let stopped = false;
  let attempt = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let running: AbortController | undefined;

  const connect = async () => {
    clearTimeout(retry);
    running?.abort();
    const controller = new AbortController();
    running = controller;
    let silence: ReturnType<typeof setTimeout> | undefined;
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(() => controller.abort(), SILENCE_MS);
    };
    let refused = false;
    let openedAt = Infinity;
    try {
      heard();
      const response = await fetch(api.liveStreamUrl(id), { signal: controller.signal, headers: { accept: "text/event-stream" }, cache: "no-store" });
      refused = [400, 401, 403, 404].includes(response.status);
      if (response.ok && response.body) {
        openedAt = Date.now();
        const read = eventReader((event, data) => {
          if (event === "target" && running === controller && !stopped) onTarget(data as LiveTarget);
        });
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
          heard();
          read(decoder.decode(part.value, { stream: true }));
        }
      }
    } catch { /* the connection ended, however it ended */ }
    clearTimeout(silence);
    if (stopped || running !== controller) return;
    // A device that is no longer this account's is not coming back.
    if (refused) { stopped = true; onTarget(null); return; }
    onTarget({ reachable: false, state: null, ageMs: 0 });
    if (Date.now() - openedAt >= STEADY_MS) attempt = 0;
    const wait = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!;
    attempt += 1;
    retry = setTimeout(() => void connect(), wait * (0.8 + Math.random() * 0.4));
  };
  // A page nobody looks at gives its connection up: a browser has only about six for all its tabs,
  // and one that slept would be dead without the page knowing.
  const visible = () => {
    clearTimeout(retry);
    running?.abort();
    running = undefined;
    if (stopped || document.visibilityState !== "visible") return;
    attempt = 0;
    void connect();
  };
  document.addEventListener("visibilitychange", visible);
  visible();
  return () => {
    stopped = true;
    clearTimeout(retry);
    running?.abort();
    document.removeEventListener("visibilitychange", visible);
  };
}

/** Where the television's timeline stands `elapsedMs` after its report arrived here. */
export function livePosition(target: LiveTarget, elapsedMs: number): number {
  const state = target.state;
  if (!state) return 0;
  const moved = state.phase === "playing" ? (target.ageMs + elapsedMs) / 1000 * state.speed : 0;
  return Math.max(0, state.duration > 0 ? Math.min(state.duration, state.position + moved) : state.position + moved);
}

export const commandId = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
};

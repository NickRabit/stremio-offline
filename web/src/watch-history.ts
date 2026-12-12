import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { MarkWatchedRequest, WatchedTitleAnswer } from "./types";

function compareEpisodes(a: { season: number; episode: number }, b: { season: number; episode: number }): number {
  if (a.season === b.season) return a.episode - b.episode;
  if (a.season === 0) return 1;
  if (b.season === 0) return -1;
  return a.season - b.season;
}

function markerCovers(
  marker: { season: number; episode: number } | undefined,
  episode: { season?: number; episode?: number },
): boolean {
  if (!marker || typeof episode.season !== "number" || typeof episode.episode !== "number") return false;
  const target = { season: episode.season, episode: episode.episode };
  if (target.season === 0 || marker.season === 0) {
    return target.season === 0 && marker.season === 0 && compareEpisodes(target, marker) <= 0;
  }
  return compareEpisodes(target, marker) <= 0;
}

/** The reading rule the server applies, for one episode of a series answer: a listed episode decides;
 *  else the floor covers it (season 0 only by a season-0 floor, specials after every season). */
export function episodeWatched(
  answer: WatchedTitleAnswer | null | undefined,
  season: number | undefined,
  episode: number | undefined,
): boolean {
  if (!answer?.enabled || answer.type !== "series") return false;
  if (typeof season === "number" && typeof episode === "number") {
    const listed = answer.episodes.find((row) => row.season === season && row.episode === episode);
    if (listed) return listed.watched;
  }
  return markerCovers(answer.floor, { season, episode });
}

export function filmWatched(answer: WatchedTitleAnswer | null | undefined): boolean {
  return Boolean(answer?.enabled && answer.type === "movie" && answer.watched);
}

/** Loads the answer for one title, keeps it, and lets the caller replace it with a POST answer. */
export function useWatchedTitle(type: string, id: string | undefined, enabled: boolean): {
  answer: WatchedTitleAnswer | null;
  mark: (request: Omit<MarkWatchedRequest, "type" | "id">) => Promise<boolean>;
  reload: () => void;
  /** The last mark was refused or never answered; cleared by the next mark that lands. */
  failed: boolean;
} {
  const [loaded, setLoaded] = useState<{ scope: string; answer: WatchedTitleAnswer } | null>(null);
  const [revision, setRevision] = useState(0);
  // The title a refused mark was for, so the notice never shows on another title.
  const [failedScope, setFailedScope] = useState<string | null>(null);
  const current = useRef({ type, id, enabled });
  // Every load and mark takes a number; an answer older than the newest one already shown is dropped.
  const sequence = useRef(0);
  const shown = useRef(0);
  const accept = useCallback((ticket: number, next: { scope: string; answer: WatchedTitleAnswer }) => {
    if (ticket < shown.current) return;
    shown.current = ticket;
    setLoaded(next);
  }, []);
  current.current = { type, id, enabled };
  const active = enabled && Boolean(id) && (type === "movie" || type === "series");
  const scope = active ? `${type}:${id}` : "";
  const answer = loaded?.scope === scope ? loaded.answer : null;

  useEffect(() => {
    if (!active || !id) return;
    let live = true;
    const ticket = ++sequence.current;
    api.watchedTitle(type as "movie" | "series", id)
      .then((next) => { if (live) accept(ticket, { scope, answer: next }); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [type, id, active, scope, revision, accept]);

  const mark = useCallback(async (request: Omit<MarkWatchedRequest, "type" | "id">): Promise<boolean> => {
    const scope = current.current;
    if (!scope.enabled || !scope.id || (scope.type !== "movie" && scope.type !== "series")) return false;
    const ticket = ++sequence.current;
    try {
      const next = await api.markWatched({ ...request, type: scope.type, id: scope.id });
      const latest = current.current;
      if (latest.enabled && latest.id === scope.id && latest.type === scope.type) {
        accept(ticket, { scope: `${scope.type}:${scope.id}`, answer: next });
      }
      setFailedScope((previous) => previous === `${scope.type}:${scope.id}` ? null : previous);
      return true;
    } catch {
      setFailedScope(`${scope.type}:${scope.id}`);
      return false;
    }
  }, [accept]);

  const reload = useCallback(() => setRevision((value) => value + 1), []);
  return { answer, mark, reload, failed: active && failedScope === scope };
}

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { api } from "./api";
import { useChildMode } from "./child-mode";
import { t, useI18n } from "./i18n";
import type { FilmSeries, FilmSeriesPart } from "./types";

const TTL_MS = 60 * 60 * 1000;

interface CacheEntry { series: FilmSeries | null; at: number }

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<FilmSeries | null>>();
let generation = 0;
let now = () => Date.now();

export const setFilmSeriesClock = (clock: () => number) => { now = clock; };

const readCache = (key: string): CacheEntry | null => {
  const entry = cache.get(key);
  if (!entry) return null;
  if (now() - entry.at < TTL_MS) return entry;
  cache.delete(key);
  return null;
};

export const clearFilmSeriesCache = () => {
  generation += 1;
  cache.clear();
  inflight.clear();
};

let revision = 0;
const watchers = new Set<() => void>();
const watch = (changed: () => void) => {
  watchers.add(changed);
  return () => { watchers.delete(changed); };
};

/** Asks again for the series on screen, which stays drawn until the answer comes. */
export const refreshFilmSeries = () => {
  // An answer already on its way was made before the change.
  generation += 1;
  inflight.clear();
  revision += 1;
  for (const changed of watchers) changed();
};

/** Why a part that is in no library is as it is. */
export function filmSeriesReason(part: FilmSeriesPart): string {
  if (part.download) return t(part.download === "downloading" ? "filmSeries.downloading" : "filmSeries.queued");
  if (!part.released) return t("filmSeries.unreleased");
  if (part.availabilityUnknown) return t("filmSeries.unknown");
  return part.id ? t("filmSeries.missing") : `${t("filmSeries.missing")}. ${t("filmSeries.noId")}`;
}

export function useFilmSeries(type?: string, id?: string): FilmSeries | null {
  const { locale } = useI18n();
  const { child } = useChildMode();
  const key = !child && type === "movie" && id ? `${type}:${id}@${locale}` : "";
  const [state, setState] = useState<{ key: string; series: FilmSeries | null }>(() => ({
    key,
    series: key ? readCache(key)?.series ?? null : null,
  }));
  const epoch = useRef(0);
  const asked = useSyncExternalStore(watch, () => revision);

  useEffect(() => {
    const mine = ++epoch.current;
    if (!key || type !== "movie" || !id || child) {
      setState({ key, series: null });
      return;
    }
    // The cached answer is drawn at once, but every opening asks again: watched and
    // availability belong to the viewer and change while the page stays open (a film
    // finished, history cleared, a copy added), and the server keeps TMDB and media-server
    // lookups cached, so the second request is cheap.
    setState((current) => {
      const known = readCache(key);
      return known || current.key !== key ? { key, series: known?.series ?? null } : current;
    });
    let running = inflight.get(key);
    if (!running) {
      const seen = generation;
      // A signal of its own keeps the read from joining one that left before a refresh.
      const request = api.filmSeries(type, id, locale, new AbortController().signal).then((answer) => {
        if (seen === generation) {
          cache.set(key, { series: answer.series, at: now() });
          if (cache.size > 256) cache.delete(cache.keys().next().value!);
        }
        return answer.series;
      });
      void request.finally(() => { if (inflight.get(key) === request) inflight.delete(key); }).catch(() => undefined);
      running = request;
      inflight.set(key, request);
    }
    void running.then((series) => {
      if (mine === epoch.current) setState({ key, series });
    }).catch(() => {
      // A failed refresh keeps what is on screen rather than dropping the row.
      if (mine === epoch.current) setState((current) => {
        const known = readCache(key);
        return known || current.key !== key ? { key, series: known?.series ?? null } : current;
      });
    });
    return () => { if (epoch.current === mine) epoch.current += 1; };
  }, [key, type, id, locale, child, asked]);

  if (!key) return null;
  if (state.key !== key) return readCache(key)?.series ?? null;
  return state.series;
}

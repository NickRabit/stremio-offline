import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { useChildMode } from "./child-mode";
import { useI18n } from "./i18n";
import type { FilmSeries } from "./types";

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

export function useFilmSeries(type?: string, id?: string): FilmSeries | null {
  const { locale } = useI18n();
  const { child } = useChildMode();
  const key = !child && type === "movie" && id ? `${type}:${id}@${locale}` : "";
  const [state, setState] = useState<{ key: string; series: FilmSeries | null }>(() => ({
    key,
    series: key ? readCache(key)?.series ?? null : null,
  }));
  const epoch = useRef(0);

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
    setState({ key, series: readCache(key)?.series ?? null });
    let running = inflight.get(key);
    if (!running) {
      const seen = generation;
      const request = api.filmSeries(type, id, locale).then((answer) => {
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
      if (mine === epoch.current) setState({ key, series: readCache(key)?.series ?? null });
    });
    return () => { if (epoch.current === mine) epoch.current += 1; };
  }, [key, type, id, locale, child]);

  if (!key) return null;
  if (state.key !== key) return readCache(key)?.series ?? null;
  return state.series;
}

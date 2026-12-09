import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import type { SeasonRatings } from "./types";

export interface RatingCandidate {
  key: string;
  episode: number;
  released?: string;
  tmdbEpisodeId?: number;
}

export interface EpisodeRating { rating: number; votes: number }

const DAY_MS = 24 * 60 * 60 * 1000;
const TOLERANCE_MS = 2 * DAY_MS;
const CACHE_TTL_MS = 60 * 60 * 1000;

const calendarDate = (value: string | null | undefined): number | null => {
  const date = value?.slice(0, 10);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const at = Date.parse(`${date}T00:00:00.000Z`);
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === date ? at : null;
};

const withinTolerance = (left: number, right: number) => Math.abs(left - right) <= TOLERANCE_MS;

export interface EpisodeText { title?: string; overview?: string }

type SeasonRow = { episode: number; airDate: string | null; tmdbEpisodeId?: number };

export function matchSeasonRatings(candidates: RatingCandidate[], answer: SeasonRatings): Map<string, EpisodeRating> {
  const out = new Map<string, EpisodeRating>();
  for (const [key, row] of matchSeasonRows(candidates, answer, answer.episodes)) out.set(key, { rating: row.rating, votes: row.votes });
  return out;
}

/** The episode names and overviews TMDB has in the viewer's language, matched to the addon's
 *  episodes the same careful way as the ratings; an episode without one keeps the addon's text. */
export function matchSeasonTexts(candidates: RatingCandidate[], answer: SeasonRatings): Map<string, EpisodeText> {
  const out = new Map<string, EpisodeText>();
  for (const [key, row] of matchSeasonRows(candidates, answer, answer.texts ?? [])) {
    out.set(key, { ...(row.title ? { title: row.title } : {}), ...(row.overview ? { overview: row.overview } : {}) });
  }
  return out;
}

function matchSeasonRows<Row extends SeasonRow>(candidates: RatingCandidate[], answer: SeasonRatings, rows: Row[]): Map<string, Row> {
  const dated = candidates.map((candidate) => ({ candidate, date: calendarDate(candidate.released) }));
  const airDates = new Map<number, number | null>();
  for (const row of answer.seasonAirDates) airDates.set(row.episode, calendarDate(row.airDate));
  const candidateNumbers = new Set(candidates.map((candidate) => candidate.episode));
  const answerNumbers = new Set(answer.episodeNumbers);
  const wholeShaped = candidateNumbers.size === candidates.length
    && answerNumbers.size === answer.episodeNumbers.length
    && candidateNumbers.size === answerNumbers.size
    && [...candidateNumbers].every((episode) => answerNumbers.has(episode))
    && dated.every(({ candidate, date }) => {
      if (date === null || !airDates.has(candidate.episode)) return true;
      const tmdbDate = airDates.get(candidate.episode);
      return tmdbDate != null && withinTolerance(date, tmdbDate);
    });

  const rated = new Map(rows.map((row) => [row.episode, row]));
  const matched = candidates.flatMap((candidate, index) => {
    const row = rated.get(candidate.episode);
    return row ? [{ candidate, row, index, date: dated[index]!.date }] : [];
  });
  const confirmed = new Map<string, Row>();
  let failed = 0;

  for (const { candidate, row, index, date } of matched) {
    if (candidate.tmdbEpisodeId !== undefined) {
      if (candidate.tmdbEpisodeId === row.tmdbEpisodeId) {
        confirmed.set(candidate.key, row);
      } else {
        failed += 1;
      }
      continue;
    }
    if (wholeShaped) {
      confirmed.set(candidate.key, row);
      continue;
    }

    const rowDate = calendarDate(row.airDate);
    if (date !== null && rowDate !== null && !withinTolerance(date, rowDate)) {
      failed += 1;
      continue;
    }
    if (date === null || rowDate === null) {
      failed += 1;
      continue;
    }
    const anotherCandidate = dated.some((other, otherIndex) => otherIndex !== index
      && other.date !== null && withinTolerance(other.date, rowDate));
    const anotherAirDate = answer.seasonAirDates.some((other) => {
      if (other.episode === candidate.episode) return false;
      const otherDate = calendarDate(other.airDate);
      return otherDate !== null && withinTolerance(otherDate, date);
    });
    if (anotherCandidate || anotherAirDate) {
      failed += 1;
      continue;
    }
    confirmed.set(candidate.key, row);
  }

  return failed * 2 > matched.length ? new Map() : confirmed;
}

interface CacheEntry { answer: SeasonRatings; at: number }

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<SeasonRatings>>();
let generation = 0;
const now = () => Date.now();

const readCache = (key: string): SeasonRatings | null => {
  const entry = cache.get(key);
  if (!entry) return null;
  if (now() - entry.at < CACHE_TTL_MS) return entry.answer;
  cache.delete(key);
  return null;
};

export function clearSeasonRatingsCache(): void {
  generation += 1;
  cache.clear();
  inflight.clear();
}

export function useSeasonRatings(id: string | undefined, season: number | null, enabled: boolean): SeasonRatings | null {
  const key = enabled && id && season !== null ? `${id}:${season}` : "";
  const [state, setState] = useState<{ key: string; answer: SeasonRatings | null }>(() => ({ key, answer: key ? readCache(key) : null }));
  const epoch = useRef(0);

  useEffect(() => {
    const mine = ++epoch.current;
    if (!enabled || !id || season === null) {
      setState({ key: "", answer: null });
      return;
    }
    const nextKey = `${id}:${season}`;
    const cached = readCache(nextKey);
    if (cached) {
      setState({ key: nextKey, answer: cached });
      return;
    }
    setState({ key: nextKey, answer: null });
    let running = inflight.get(nextKey);
    if (!running) {
      const seen = generation;
      const request = api.seasonRatings(id, season).then((answer) => {
        if (seen === generation) {
          cache.set(nextKey, { answer, at: now() });
          if (cache.size > 256) cache.delete(cache.keys().next().value!);
        }
        return answer;
      });
      void request.finally(() => { if (inflight.get(nextKey) === request) inflight.delete(nextKey); }).catch(() => undefined);
      running = request;
      inflight.set(nextKey, running);
    }
    void running.then((answer) => {
      if (mine === epoch.current) setState({ key: nextKey, answer });
    }).catch(() => {
      if (mine === epoch.current) setState({ key: nextKey, answer: null });
    });
    return () => { if (epoch.current === mine) epoch.current += 1; };
  }, [id, season, enabled]);

  if (!key) return null;
  if (state.key !== key) return readCache(key);
  return state.answer;
}

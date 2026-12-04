import type { FilmSeriesMembers } from "./film-series-members.js";
import { log } from "./logger.js";
import type { TitleFactsStore } from "./title-facts.js";
import type { TmdbMovieCollectionResult, TmdbSeriesFactsResult } from "./tmdb.js";

export interface FilmSeriesBackfillDeps {
  members: FilmSeriesMembers;
  facts: TitleFactsStore;
  /** The TMDB ids of every film in every local library, deduplicated. */
  candidates(): number[];
  /** The TMDB ids of every series in every local library, deduplicated. */
  seriesCandidates(): number[];
  apiKey(): string | undefined;
  busy(): boolean;
  lookup(tmdbId: number, apiKey: string, signal: AbortSignal): Promise<TmdbMovieCollectionResult>;
  seriesLookup(tmdbId: number, apiKey: string, signal: AbortSignal): Promise<TmdbSeriesFactsResult>;
  now(): number;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
}

const DEFAULT_PAUSE_MS = 1_000;
const DEFAULT_IDLE_MS = 6 * 60 * 60_000;
/** While playback or a library scan is busy the backfill waits in long steps, not every second. */
const DEFAULT_BUSY_MS = 30_000;

export class FilmSeriesBackfill {
  private readonly pauseMs: number;
  private readonly idleMs: number;
  private readonly busyMs: number;
  private controller?: AbortController;
  private loop?: Promise<void>;
  /** Cuts the idle wait short; set only while the loop waits between passes. */
  private idle?: AbortController;
  /** A wake that came during a pass, which may have listed its titles before the new ones. */
  private wakeRequested = false;

  constructor(
    private readonly deps: FilmSeriesBackfillDeps,
    options: { pauseMs?: number; idleMs?: number; busyMs?: number } = {},
  ) {
    this.pauseMs = options.pauseMs ?? DEFAULT_PAUSE_MS;
    this.busyMs = options.busyMs ?? DEFAULT_BUSY_MS;
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
  }

  start(): void {
    if (this.loop) return;
    const controller = new AbortController();
    this.controller = controller;
    const running = this.run(controller.signal);
    this.loop = running;
    void running.finally(() => {
      if (this.loop === running) this.loop = undefined;
      if (this.controller === controller) this.controller = undefined;
    });
  }

  /** A library scan has finished: titles it matched get their facts and series now, not
   *  after the six-hour wait. A wake during a pass runs one more pass after it. */
  wake(): void {
    if (this.idle) this.idle.abort();
    else this.wakeRequested = true;
  }

  async stop(): Promise<void> {
    const running = this.loop;
    this.controller?.abort();
    if (running) await running;
    if (this.loop === running) this.loop = undefined;
    this.controller = undefined;
  }

  private async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        this.wakeRequested = false;
        await this.pass(signal);
        if (!signal.aborted && !this.wakeRequested) await this.idleWait(signal);
      } catch (error) {
        if (signal.aborted) return;
        log("WARN", "Home title backfill failed", {
          reason: error instanceof Error ? error.message : String(error),
        });
        try {
          await this.deps.sleep(this.idleMs, signal);
        } catch {
          if (signal.aborted) return;
        }
      }
    }
  }

  private async idleWait(signal: AbortSignal): Promise<void> {
    const idle = new AbortController();
    this.idle = idle;
    try {
      await this.deps.sleep(this.idleMs, AbortSignal.any([signal, idle.signal]));
    } catch (error) {
      // Woken: go straight to the next pass. Stopped: the loop ends on its own signal.
      if (!idle.signal.aborted || signal.aborted) throw error;
    } finally {
      if (this.idle === idle) this.idle = undefined;
    }
  }

  private async pass(signal: AbortSignal): Promise<void> {
    if (!this.deps.apiKey()) return;
    const now = this.deps.now();
    const filmIds = [...new Set(this.deps.candidates())]
      .filter((tmdbId) => this.deps.members.due(tmdbId, now) || this.deps.facts.due("movie", tmdbId, now))
      .sort((left, right) => left - right);

    for (const tmdbId of filmIds) {
      const result = await this.request(tmdbId, signal, this.deps.lookup, "Film");
      if (!result) {
        // Stopped or the key went away: end the pass. A failed lookup still waits its pause,
        // so a network outage never turns into a burst of requests.
        if (signal.aborted || !this.deps.apiKey()) return;
        await this.deps.sleep(this.pauseMs, signal);
        if (signal.aborted) return;
        continue;
      }
      const checkedAt = this.deps.now();
      if (result.status === "found") {
        await this.deps.members.record(tmdbId, result.collectionId, checkedAt);
        await this.deps.facts.record("movie", tmdbId, result.facts, checkedAt);
      } else if (result.status === "none") {
        await this.deps.members.record(tmdbId, null, checkedAt);
        await this.deps.facts.record("movie", tmdbId, result.facts, checkedAt);
      }
      if (signal.aborted) return;
      await this.deps.sleep(this.pauseMs, signal);
      if (signal.aborted) return;
    }

    const seriesIds = [...new Set(this.deps.seriesCandidates())]
      .filter((tmdbId) => this.deps.facts.due("series", tmdbId, now))
      .sort((left, right) => left - right);
    for (const tmdbId of seriesIds) {
      const result = await this.request(tmdbId, signal, this.deps.seriesLookup, "Series facts");
      if (!result) {
        if (signal.aborted || !this.deps.apiKey()) return;
        await this.deps.sleep(this.pauseMs, signal);
        if (signal.aborted) return;
        continue;
      }
      if (result.status === "found") {
        await this.deps.facts.record("series", tmdbId, result.facts, this.deps.now());
      } else if (result.status === "none") {
        await this.deps.facts.record("series", tmdbId, { genres: [] }, this.deps.now());
      }
      if (signal.aborted) return;
      await this.deps.sleep(this.pauseMs, signal);
      if (signal.aborted) return;
    }
  }

  private async request<T extends { status: string; retryAfterMs?: number }>(
    tmdbId: number,
    signal: AbortSignal,
    lookup: (tmdbId: number, apiKey: string, signal: AbortSignal) => Promise<T>,
    label: string,
  ): Promise<T | undefined> {
    let result: T | undefined;
    while (!result) {
      // Before every attempt, a retry after a 429 included: playback and a library scan win,
      // and the key is read again so a removed or replaced key takes effect at once.
      while (this.deps.busy()) {
        await this.deps.sleep(this.busyMs, signal);
        if (signal.aborted) return undefined;
      }
      const apiKey = this.deps.apiKey();
      if (!apiKey) return undefined;
      try {
        result = await lookup(tmdbId, apiKey, signal);
      } catch (error) {
        if (signal.aborted) return undefined;
        log("WARN", `${label} lookup failed`, {
          tmdbId,
          reason: error instanceof Error ? error.message : String(error),
        });
        return undefined;
      }
      if (signal.aborted) return undefined;
      if (result.status === "failed" && result.retryAfterMs !== undefined) {
        await this.deps.sleep(result.retryAfterMs, signal);
        if (signal.aborted) return undefined;
        result = undefined;
      }
    }
    return result;
  }
}

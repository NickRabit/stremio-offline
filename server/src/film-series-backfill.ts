import type { FilmSeriesMembers } from "./film-series-members.js";
import { log } from "./logger.js";
import type { TmdbMovieCollectionResult } from "./tmdb.js";

export interface FilmSeriesBackfillDeps {
  members: FilmSeriesMembers;
  /** The TMDB ids of every film in every local library, deduplicated. */
  candidates(): number[];
  apiKey(): string | undefined;
  busy(): boolean;
  lookup(tmdbId: number, apiKey: string, signal: AbortSignal): Promise<TmdbMovieCollectionResult>;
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
        await this.pass(signal);
        if (!signal.aborted) await this.deps.sleep(this.idleMs, signal);
      } catch (error) {
        if (signal.aborted) return;
        log("WARN", "Film series backfill failed", {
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

  private async pass(signal: AbortSignal): Promise<void> {
    if (!this.deps.apiKey()) return;
    const now = this.deps.now();
    const ids = [...new Set(this.deps.candidates())]
      .filter((tmdbId) => this.deps.members.due(tmdbId, now))
      .sort((left, right) => left - right);

    for (const tmdbId of ids) {
      let result: TmdbMovieCollectionResult | undefined;
      while (!result) {
        // Before every attempt, a retry after a 429 included: playback and a library scan win,
        // and the key is read again so a removed or replaced key takes effect at once.
        while (this.deps.busy()) {
          await this.deps.sleep(this.busyMs, signal);
          if (signal.aborted) return;
        }
        const apiKey = this.deps.apiKey();
        if (!apiKey) return;
        try {
          result = await this.deps.lookup(tmdbId, apiKey, signal);
        } catch (error) {
          if (signal.aborted) return;
          log("WARN", "Film series membership lookup failed", {
            tmdbId,
            reason: error instanceof Error ? error.message : String(error),
          });
          break;
        }
        if (signal.aborted) return;
        if (result.status === "failed" && result.retryAfterMs !== undefined) {
          await this.deps.sleep(result.retryAfterMs, signal);
          if (signal.aborted) return;
          result = undefined;
        }
      }
      if (result?.status === "found") await this.deps.members.record(tmdbId, result.collectionId, this.deps.now());
      if (result?.status === "none") await this.deps.members.record(tmdbId, null, this.deps.now());
      if (signal.aborted) return;
      await this.deps.sleep(this.pauseMs, signal);
      if (signal.aborted) return;
    }
  }
}

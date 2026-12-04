import { cachedFilmSeriesName } from "./film-series.js";

const NAME_TTL_MS = 7 * 24 * 60 * 60_000;
const FAILURE_TTL_MS = 10 * 60_000;
const CACHE_LIMIT = 2_000;
const CONCURRENCY = 2;

interface NameEntry {
  name: string;
  at: number;
}

interface LookupJob {
  seriesId: number;
  language: string;
}

export class FilmSeriesNames {
  private readonly names = new Map<string, NameEntry>();
  private readonly failures = new Map<string, number>();
  private readonly pending = new Set<string>();
  private readonly queue: LookupJob[] = [];
  private active = 0;
  private scheduled = false;

  constructor(private readonly deps: {
    lookup(seriesId: number, language: string, signal: AbortSignal): Promise<string | undefined>;
    now(): number;
  }) {}

  get(seriesId: number, language: string): string | undefined {
    const key = this.key(seriesId, language);
    const entry = this.names.get(key);
    if (entry) {
      if (this.deps.now() - entry.at < NAME_TTL_MS) {
        this.names.delete(key);
        this.names.set(key, entry);
        return entry.name;
      }
      this.names.delete(key);
    }
    return cachedFilmSeriesName(seriesId, language, undefined, this.deps.now());
  }

  /** Whether at least one of the names is on its way (queued or being asked). A name that
   *  failed a moment ago, or that cannot be asked at all, is not: a page must not keep asking
   *  again for a name that will not come. */
  want(seriesIds: number[], language: string): boolean {
    let coming = false;
    for (const seriesId of seriesIds) {
      if (!Number.isInteger(seriesId) || seriesId <= 0 || this.get(seriesId, language)) continue;
      const key = this.key(seriesId, language);
      const failure = this.failures.get(key);
      if (failure !== undefined) {
        if (this.deps.now() < failure) continue;
        this.failures.delete(key);
      }
      coming = true;
      if (this.pending.has(key)) continue;
      this.pending.add(key);
      this.queue.push({ seriesId, language });
    }
    this.schedule();
    return coming;
  }

  private key(seriesId: number, language: string): string {
    return `${seriesId}\u0000${language}`;
  }

  private schedule(): void {
    if (this.scheduled || !this.queue.length) return;
    this.scheduled = true;
    setTimeout(() => {
      this.scheduled = false;
      this.pump();
    }, 0);
  }

  private pump(): void {
    while (this.active < CONCURRENCY && this.queue.length) {
      const job = this.queue.shift()!;
      const key = this.key(job.seriesId, job.language);
      this.active += 1;
      void Promise.resolve()
        .then(() => this.deps.lookup(job.seriesId, job.language, new AbortController().signal))
        .then((name) => {
          const clean = typeof name === "string" ? name.trim() : "";
          if (!clean) {
            this.failures.set(key, this.deps.now() + FAILURE_TTL_MS);
            return;
          }
          this.failures.delete(key);
          this.names.delete(key);
          this.names.set(key, { name: clean, at: this.deps.now() });
          while (this.names.size > CACHE_LIMIT) {
            const oldest = this.names.keys().next().value;
            if (oldest === undefined) break;
            this.names.delete(oldest);
          }
        })
        .catch(() => {
          this.failures.set(key, this.deps.now() + FAILURE_TTL_MS);
        })
        .finally(() => {
          this.pending.delete(key);
          this.active -= 1;
          this.pump();
        });
    }
  }
}

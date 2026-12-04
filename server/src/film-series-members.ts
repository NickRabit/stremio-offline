import { log } from "./logger.js";
import type { AppDatabase } from "./storage/app-database.js";

export interface FilmSeriesMember {
  seriesId: number | null;
  checkedAt: number;
}

const MAX_AGE_MS = 90 * 24 * 60 * 60_000;
const UPSERT = "INSERT INTO film_series_members (tmdb_movie_id, series_id, checked_at) VALUES (?, ?, ?) ON CONFLICT (tmdb_movie_id) DO UPDATE SET series_id = excluded.series_id, checked_at = excluded.checked_at";

const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export class FilmSeriesMembers {
  private readonly members = new Map<number, FilmSeriesMember>();
  /** series id -> its films, kept beside the rows so grouping never scans every film. */
  private readonly bySeries = new Map<number, Set<number>>();
  /** Rows held in memory whose last write failed: never skipped as already saved. */
  private readonly unsaved = new Set<number>();
  private database?: AppDatabase;
  private loaded = false;

  attachDatabase(database: AppDatabase): void {
    if (this.loaded) throw new Error("The film series membership database must be attached before load.");
    this.database = database;
  }

  async load(): Promise<void> {
    this.loaded = true;
    this.members.clear();
    this.bySeries.clear();
    this.unsaved.clear();
    if (!this.database) return;
    const rows = await this.database.all<{
      tmdb_movie_id: number;
      series_id: number | null;
      checked_at: number;
    }>("SELECT tmdb_movie_id, series_id, checked_at FROM film_series_members");
    for (const row of rows) this.remember(row.tmdb_movie_id, { seriesId: row.series_id, checkedAt: row.checked_at });
  }

  get(tmdbMovieId: number): FilmSeriesMember | undefined {
    return this.members.get(tmdbMovieId);
  }

  due(tmdbMovieId: number, now: number): boolean {
    const member = this.members.get(tmdbMovieId);
    return !member || now - member.checkedAt > MAX_AGE_MS;
  }

  private remember(tmdbMovieId: number, member: FilmSeriesMember): void {
    const previous = this.members.get(tmdbMovieId)?.seriesId;
    if (previous !== undefined && previous !== null && previous !== member.seriesId) {
      const films = this.bySeries.get(previous);
      films?.delete(tmdbMovieId);
      if (films?.size === 0) this.bySeries.delete(previous);
    }
    this.members.set(tmdbMovieId, member);
    if (member.seriesId === null) return;
    const films = this.bySeries.get(member.seriesId) ?? new Set<number>();
    films.add(tmdbMovieId);
    this.bySeries.set(member.seriesId, films);
  }

  async record(tmdbMovieId: number, seriesId: number | null, now: number): Promise<void> {
    // The title detail asks TMDB again after a restart or a cache eviction; an answer that
    // changes nothing is not written until the row is due, so the NAS disk stays idle.
    if (
      !this.unsaved.has(tmdbMovieId)
      && this.members.get(tmdbMovieId)?.seriesId === seriesId
      && !this.due(tmdbMovieId, now)
    ) return;
    this.remember(tmdbMovieId, { seriesId, checkedAt: now });
    if (!this.database) return;
    try {
      await this.database.run(UPSERT, [tmdbMovieId, seriesId, now]);
      this.unsaved.delete(tmdbMovieId);
    } catch (error) {
      this.unsaved.add(tmdbMovieId);
      log("WARN", "Film series membership could not be saved", {
        tmdbMovieId,
        reason: reasonOf(error),
      });
    }
  }

  membersOf(seriesId: number): number[] {
    return [...this.bySeries.get(seriesId) ?? []].sort((left, right) => left - right);
  }
}

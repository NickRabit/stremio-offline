import { log } from "./logger.js";
import type { AppDatabase } from "./storage/app-database.js";
import { TMDB_GENRE_KEYS } from "./tmdb-genres.js";

export { genreKeys, TMDB_GENRE_KEYS } from "./tmdb-genres.js";

export type TitleKind = "movie" | "series";

export interface TitleFacts {
  genres: string[];
  runtime?: number;
}

interface StoredTitleFacts extends TitleFacts {
  checkedAt: number;
}

const MAX_AGE_MS = 90 * 24 * 60 * 60_000;
const UPSERT = "INSERT INTO title_facts (kind, tmdb_id, genres, runtime, checked_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (kind, tmdb_id) DO UPDATE SET genres = excluded.genres, runtime = excluded.runtime, checked_at = excluded.checked_at";
const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);
const keyOf = (kind: TitleKind, tmdbId: number) => `${kind}:${tmdbId}`;

export class TitleFactsStore {
  private readonly facts = new Map<string, StoredTitleFacts>();
  private readonly unsaved = new Set<string>();
  private database?: AppDatabase;
  private loaded = false;

  attachDatabase(database: AppDatabase): void {
    if (this.loaded) throw new Error("The title facts database must be attached before load.");
    this.database = database;
  }

  async load(): Promise<void> {
    this.loaded = true;
    this.facts.clear();
    this.unsaved.clear();
    if (!this.database) return;
    const rows = await this.database.all<{
      kind: TitleKind;
      tmdb_id: number;
      genres: string;
      runtime: number | null;
      checked_at: number;
    }>("SELECT kind, tmdb_id, genres, runtime, checked_at FROM title_facts");
    for (const row of rows) {
      let genres: string[] = [];
      try {
        const parsed = JSON.parse(row.genres) as unknown;
        if (Array.isArray(parsed)) genres = parsed.filter((genre): genre is string => typeof genre === "string");
      } catch {
        // A damaged row is treated as unknown and becomes due for another lookup.
      }
      this.facts.set(keyOf(row.kind, row.tmdb_id), {
        genres,
        ...(row.runtime !== null ? { runtime: row.runtime } : {}),
        checkedAt: row.checked_at,
      });
    }
  }

  get(kind: TitleKind, tmdbId: number): TitleFacts | undefined {
    const entry = this.facts.get(keyOf(kind, tmdbId));
    if (!entry) return undefined;
    return {
      genres: [...entry.genres],
      ...(entry.runtime !== undefined ? { runtime: entry.runtime } : {}),
    };
  }

  due(kind: TitleKind, tmdbId: number, now: number): boolean {
    const entry = this.facts.get(keyOf(kind, tmdbId));
    return !entry || now - entry.checkedAt > MAX_AGE_MS;
  }

  async record(kind: TitleKind, tmdbId: number, facts: TitleFacts, now: number): Promise<void> {
    const key = keyOf(kind, tmdbId);
    const current = this.facts.get(key);
    if (
      !this.unsaved.has(key)
      && current
      && sameFacts(current, facts)
      && !this.due(kind, tmdbId, now)
    ) return;

    this.facts.set(key, {
      genres: [...facts.genres],
      ...(facts.runtime !== undefined ? { runtime: facts.runtime } : {}),
      checkedAt: now,
    });
    if (!this.database) return;
    try {
      await this.database.run(UPSERT, [
        kind,
        tmdbId,
        JSON.stringify(facts.genres),
        facts.runtime ?? null,
        now,
      ]);
      this.unsaved.delete(key);
    } catch (error) {
      this.unsaved.add(key);
      log("WARN", "Title facts could not be saved", {
        kind,
        tmdbId,
        reason: reasonOf(error),
      });
    }
  }
}

const sameFacts = (left: TitleFacts, right: TitleFacts): boolean =>
  left.runtime === right.runtime
  && left.genres.length === right.genres.length
  && left.genres.every((genre, index) => genre === right.genres[index]);

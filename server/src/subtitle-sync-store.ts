import type { SyncOutcome } from "./subtitle-sync.js";
import { SYNC_ALGORITHM } from "./subtitle-sync.js";
import type { AppDatabase } from "./storage/app-database.js";

export interface SubtitleSyncKey {
  userId: string;
  subtitleHash: string;
  sourceKey: string;
  audioStream: number;
}

interface StoredRow {
  outcome: string;
  shift_ms: number | null;
  stretch: number | null;
}

const day = 24 * 60 * 60 * 1000;

export class SubtitleSyncStore {
  private database: AppDatabase | undefined;
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async attachDatabase(database: AppDatabase): Promise<void> {
    this.database = database;
  }

  async get(key: SubtitleSyncKey): Promise<SyncOutcome | undefined> {
    if (!this.database) return undefined;
    const row = await this.database.get<StoredRow>(
      "SELECT outcome, shift_ms, stretch FROM subtitle_sync WHERE user_id = ? AND algorithm = ? AND subtitle_hash = ? AND source_key = ? AND audio_stream = ?",
      [key.userId, SYNC_ALGORITHM, key.subtitleHash, key.sourceKey, key.audioStream],
    );
    if (!row) return undefined;
    if (row.outcome === "inStep" || row.outcome === "unsure") return { outcome: row.outcome };
    if (row.outcome === "shifted" && row.shift_ms !== null && row.stretch !== null) {
      return { outcome: "shifted", shift: row.shift_ms / 1000, stretch: row.stretch };
    }
    return undefined;
  }

  async put(key: SubtitleSyncKey, outcome: SyncOutcome): Promise<void> {
    if (!this.database) return;
    await this.database.run(
      "INSERT OR IGNORE INTO subtitle_sync (user_id, algorithm, subtitle_hash, source_key, audio_stream, outcome, shift_ms, stretch, measured_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        key.userId,
        SYNC_ALGORITHM,
        key.subtitleHash,
        key.sourceKey,
        key.audioStream,
        outcome.outcome,
        outcome.outcome === "shifted" ? Math.round(outcome.shift * 1000) : null,
        outcome.outcome === "shifted" ? outcome.stretch : null,
        this.now(),
      ],
    );
  }

  async deleteUser(userId: string): Promise<void> {
    if (!this.database) return;
    await this.database.run("DELETE FROM subtitle_sync WHERE user_id = ?", [userId]);
  }

  async pruneOlderThan(ageMs: number): Promise<void> {
    if (!this.database) return;
    await this.database.run("DELETE FROM subtitle_sync WHERE measured_at < ?", [this.now() - ageMs]);
  }
}

export const SUBTITLE_SYNC_CACHE_MS = 365 * day;

import type { MediaInfo } from "./probe.js";
import type { AppDatabase } from "./storage/app-database.js";

/** The sounds of one source a viewer said they understand, by their numbers. */
export type UnderstoodSounds = ReadonlySet<number>;

/** Marks what the viewer said they understand. It names no language, so nothing that chooses or matches a sound
 *  goes by it, only the choice of subtitles. A sound the file or its listing names is left as it is. */
export function withUnderstoodSound<T extends MediaInfo | undefined>(info: T, said: UnderstoodSounds | undefined): T {
  if (!info || !said?.size) return info;
  return {
    ...info,
    audioTracks: info.audioTracks.map((track, index) => !track.language && said.has(index) ? { ...track, said: true as const } : track),
  };
}

/** Sounds without a language that an account said it understands, kept for the source they are in. */
export class UnderstoodSoundStore {
  private database: AppDatabase | undefined;

  attachDatabase(database: AppDatabase): void {
    this.database = database;
  }

  async of(userId: string, sourceKey: string): Promise<UnderstoodSounds> {
    if (!this.database) return new Set();
    const rows = await this.database.all<{ audio_stream: number }>(
      "SELECT audio_stream FROM understood_sound WHERE user_id = ? AND source_key = ?", [userId, sourceKey],
    );
    return new Set(rows.map((row) => row.audio_stream));
  }

  async say(userId: string, sourceKey: string, audioStream: number): Promise<void> {
    await this.database?.run(
      "INSERT INTO understood_sound (user_id, source_key, audio_stream) VALUES (?, ?, ?) ON CONFLICT DO NOTHING",
      [userId, sourceKey, audioStream],
    );
  }

  async forget(userId: string, sourceKey: string, audioStream: number): Promise<void> {
    await this.database?.run(
      "DELETE FROM understood_sound WHERE user_id = ? AND source_key = ? AND audio_stream = ?", [userId, sourceKey, audioStream],
    );
  }

  async deleteUser(userId: string): Promise<void> {
    await this.database?.run("DELETE FROM understood_sound WHERE user_id = ?", [userId]);
  }
}

import type { MediaInfo } from "./probe.js";
import type { AppDatabase } from "./storage/app-database.js";

/** Which language a viewer said the sounds of one source are in, by the number of the sound. */
export type UnderstoodSounds = ReadonlyMap<number, string>;

/** Fills in what the viewer said. A sound the file or its listing names keeps that language. */
export function withUnderstoodSound<T extends MediaInfo | undefined>(info: T, said: UnderstoodSounds | undefined): T {
  if (!info || !said?.size) return info;
  return {
    ...info,
    audioTracks: info.audioTracks.map((track, index) => {
      const language = track.language ? undefined : said.get(index);
      return language ? { ...track, language, said: true as const } : track;
    }),
  };
}

/** Sounds without a language that an account said it understands, kept for the source they are in. */
export class UnderstoodSoundStore {
  private database: AppDatabase | undefined;

  attachDatabase(database: AppDatabase): void {
    this.database = database;
  }

  async of(userId: string, sourceKey: string): Promise<UnderstoodSounds> {
    if (!this.database) return new Map();
    const rows = await this.database.all<{ audio_stream: number; language: string }>(
      "SELECT audio_stream, language FROM understood_sound WHERE user_id = ? AND source_key = ?", [userId, sourceKey],
    );
    return new Map(rows.map((row) => [row.audio_stream, row.language]));
  }

  async say(userId: string, sourceKey: string, audioStream: number, language: string): Promise<void> {
    await this.database?.run(
      "INSERT INTO understood_sound (user_id, source_key, audio_stream, language) VALUES (?, ?, ?, ?) "
        + "ON CONFLICT (user_id, source_key, audio_stream) DO UPDATE SET language = excluded.language WHERE language <> excluded.language",
      [userId, sourceKey, audioStream, language],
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

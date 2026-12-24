import { constants as fsConstants } from "node:fs";
import { lstat, open } from "node:fs/promises";

/** The largest subtitle file that is read, beside a video or from an addon. */
export const SUBTITLE_MAX_BYTES = 2 * 1024 * 1024;

/** The bytes of a subtitle file, or undefined for one that is missing, too large or no regular
 *  file. `target` is a real path, so its last part is never a link. */
export const readSubtitleFile = async (target: string): Promise<Buffer | undefined> => {
  // Windows has no O_NOFOLLOW: the entry is looked at first, and the opened file must be it.
  const entry = await lstat(target).catch(() => undefined);
  if (!entry || entry.isSymbolicLink() || !entry.isFile()) return undefined;
  const handle = await open(target, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0))
    .catch(() => undefined);
  if (!handle) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > SUBTITLE_MAX_BYTES) return undefined;
    if (info.dev !== entry.dev || (info.ino !== 0 && entry.ino !== 0 && info.ino !== entry.ino)) return undefined;
    const bytes = await handle.readFile();
    return bytes.length > SUBTITLE_MAX_BYTES ? undefined : bytes;
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
};

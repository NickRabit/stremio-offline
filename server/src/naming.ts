import { AppError } from "./errors.js";
import path from "node:path";
import type { AddonDownloadSettings, DownloadLayout, DownloadTargetSettings, StreamItem } from "./types.js";
import type { LibraryRecord } from "./libraries.js";

export interface MediaInfo {
  /** The IMDb id from the catalogue, so metadata need not be guessed from the folder name. */
  id?: string;
  metaType?: string;
  /** The two pictures the catalogue grid drew for this title. The client has them at hand, so
   *  they need not be looked up through metadata -- and looking them up gave a different
   *  answer, which is how a library tile ended up showing a picture nobody had seen. */
  poster?: string;
  background?: string;
  /** Every picture the title's page had on offer, in the order the catalogue gallery shows
   *  them. Saved beside the two tile pictures so the library can show the same gallery back
   *  with no addon to ask. */
  gallery?: Array<{ url: string; kind: "poster" | "background" | "logo" | "still" }>;
  kind?: "movie" | "episode";
  /** The film's name, or the series name for an episode. */
  title?: string;
  /** The film's release year, when the catalogue names one. It makes the folder and file
   *  unambiguous ("Heat (1995)"); an episode's file carries no year. */
  year?: number;
  season?: number;
  episode?: number;
  episodeTitle?: string;
}

// The backslash is here for Windows shares, and also so a name cannot be used to
// escape the target directory.
const FORBIDDEN = /[\u0000-\u001f/:*?"<>|\\]/g;
/** Windows refuses these stems whatever follows them, so `CON.mkv` is a file nobody there can
 *  create. An underscore in front keeps the name recognisable and makes it legal again. */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** `/\.+$/` retries from every dot of a long run, which is quadratic. */
function trimTrailingDots(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === ".") end--;
  return value.slice(0, end);
}

export function safeName(value: string): string {
  const cleaned = trimTrailingDots(value.normalize("NFC")
    .replace(FORBIDDEN, " ")
    // Stripping the slashes from "../.." leaves lone dots, which make no sense as part of a name.
    .split(/\s+/).filter((part) => part && !/^\.+$/.test(part)).join(" ")
    .replace(/^\.+/, "")).trim();
  const stem = cleaned.split(".")[0] ?? "";
  const named = RESERVED.test(stem) ? `_${cleaned}` : cleaned;
  return named.slice(0, 150).trim() || "video";
}

/** The tidying nobody would call a rename: the same characters, composed the same way,
 *  with runs of whitespace collapsed. */
const tidyName = (value: string) => value.normalize("NFC").split(/\s+/).filter(Boolean).join(" ");

/** For a name somebody typed. `safeName` quietly rewrites whatever it cannot use, which for
 *  a rename means the item ends up called something else than was asked for; refuse instead,
 *  and let the interface say so. */
export function assertUsableName(value: string): string {
  const tidied = tidyName(value);
  if (!tidied) throw new AppError("The name cannot be empty.", "err.emptyName");
  if (tidied.length > 150) throw new AppError("The name can be at most 150 characters long.", "err.nameTooLong");
  const safe = safeName(tidied);
  if (safe !== tidied) {
    throw new AppError(
      "That name cannot be used. Leave out / \\ : * ? \" < > |, do not begin or end with a dot, and avoid device names such as CON or NUL.",
      "err.unusableName");
  }
  return safe;
}

const pad = (value: number) => String(Math.max(0, Math.trunc(value))).padStart(2, "0");

export const defaultDownloadSettings = (): AddonDownloadSettings => ({
  movie: { subfolder: "", layout: "structured" },
  series: { subfolder: "", layout: "structured" },
});

/** The subfolder is relative to the root of the library the rule names. Several levels are
 *  allowed, but never an absolute path, a drive letter, or . and .. segments. */
const subfolderSegments = (value: unknown): string[] => {
  const raw = String(value ?? "").trim();
  if (!raw) return [];
  if (/^[\\/]/.test(raw) || /^[a-z]:/i.test(raw)) throw new AppError("The subfolder has to be relative to the library's root.", "err.subfolderRelative");
  const segments = raw.split(/[\\/]+/).filter(Boolean);
  if (segments.length > 8) throw new AppError("The subfolder can be at most 8 levels deep.", "err.subfolderDepth");
  if (segments.some((segment) => segment === "." || segment === "..")) throw new AppError("The subfolder cannot contain . or .. segments.", "err.subfolderDots");
  return segments;
};

export function safeSubfolder(value: unknown): string {
  // The stored and wire form is POSIX; `path.join` at the syscall turns it back.
  return subfolderSegments(value).map(safeName).join("/");
}

/** A folder picked from the library as it stands: its names are what is on disk, so they are
 *  checked and kept, never tidied into a folder that does not exist. */
export function exactSubfolder(value: unknown): string {
  return subfolderSegments(value).join("/");
}

/** The library a rule names, or the reason it cannot be used. Called with the libraries a
 *  request is up against (`store.libraries()`), so the editor and the route agree on what a
 *  writable destination is. Without them the id is kept as it stands: the queue resolves it
 *  when the job starts, where a library that went away must not fail the download. */
export const targetLibrary = (id: string, kind: "movie" | "series", libraries?: LibraryRecord[]): string | undefined => {
  if (!id || !libraries) return id || undefined;
  const library = libraries.find((item) => item.id === id);
  if (!library) throw new AppError("That library does not exist.", "err.libraryNotFound");
  if (library.type !== kind && library.type !== "mixed") throw new AppError("That library does not take this kind of title.", "err.libraryTypeMismatch");
  if (!library.enabled || library.readOnly || library.unreachable) {
    throw new AppError("That library is switched off, read-only or not reachable right now.", "err.libraryNotWritable");
  }
  return id;
};

const targetSettings = (value: unknown, kind: "movie" | "series", libraries?: LibraryRecord[]): DownloadTargetSettings => {
  const item = typeof value === "object" && value ? value as Record<string, unknown> : {};
  const layout: DownloadLayout = item.layout === "flat" ? "flat" : "structured";
  const libraryId = targetLibrary(String(item.libraryId ?? "").trim(), kind, libraries);
  return { subfolder: safeSubfolder(item.subfolder), layout, ...(libraryId ? { libraryId } : {}) };
};

export function normalizeDownloadSettings(value: unknown, libraries?: LibraryRecord[]): AddonDownloadSettings {
  const item = typeof value === "object" && value ? value as Record<string, unknown> : {};
  return { movie: targetSettings(item.movie, "movie", libraries), series: targetSettings(item.series, "series", libraries) };
}

const sameFolder = (left: string, right: string) => left.normalize("NFC").toLowerCase() === right.normalize("NFC").toLowerCase();

/** The title folders below a picked subfolder. When the folder picked already is the title's
 *  own -- or its season -- the part of the chain it covers is not made a second time inside it. */
const below = (prefix: string, chain: string[], alias?: string) => {
  // A folder somebody else made may have a name `safeName` would rewrite, such as "S.W.A.T.".
  const covers = (segment: string, name: string) => sameFolder(segment, name) || sameFolder(safeName(segment), name);
  const segments = prefix.split("/").filter(Boolean);
  for (let covered = Math.min(chain.length, segments.length); covered > 0; covered -= 1) {
    const tail = segments.slice(segments.length - covered);
    if (tail.every((segment, index) => covers(segment, chain[index]) || (index === 0 && alias != null && covers(segment, alias)))) {
      return path.join(prefix, ...chain.slice(covered));
    }
  }
  return path.join(prefix, ...chain);
};

/** A film goes into a folder of its own, an episode into the series and season folders. Media libraries expect that. */
export function targetPath(media: MediaInfo | undefined, fallbackTitle: string, extension: string, settings: DownloadTargetSettings = defaultDownloadSettings().movie): { directory: string; base: string } {
  const prefix = settings.explicit ? exactSubfolder(settings.subfolder) : safeSubfolder(settings.subfolder);
  if (media?.kind === "episode" && media.title?.trim()) {
    const series = safeName(media.title);
    const number = media.episode == null ? "" : pad(media.episode);
    const name = media.episodeTitle?.trim() ? safeName(media.episodeTitle) : "";
    if (settings.layout === "flat") {
      const episodeCode = media.season == null ? number : `S${pad(media.season)}E${number || "00"}`;
      const base = [series, episodeCode, name].filter(Boolean).join(" - ") || safeName(fallbackTitle);
      return { directory: prefix, base };
    }
    // The matcher reads a series by its show prefix and its SxxEyy code; the season folder keeps
    // the spelling existing libraries already use.
    const episodeCode = media.season == null ? `E${number || "00"}` : `S${pad(media.season)}E${number || "00"}`;
    const directory = below(prefix, [series, ...(media.season == null ? [] : [`${pad(media.season)} serie`])]);
    const base = [series, episodeCode, name].filter(Boolean).join(" - ") || safeName(fallbackTitle);
    return { directory, base };
  }
  const title = safeName(media?.title?.trim() || fallbackTitle);
  if (settings.layout === "flat") return { directory: prefix, base: title };
  // A film's folder and file carry the year the catalogue named, so a remake of the same
  // name does not land in the folder of the original.
  const named = media?.year == null ? title : `${title} (${media.year})`;
  return { directory: below(prefix, [named], title), base: named };
}

export const joinTarget = (directory: string, base: string, extension: string, copy = 1) =>
  path.join(directory, `${base}${copy > 1 ? ` (${copy})` : ""}${extension}`);

/** Windows APIs, the bundled FFmpeg and Explorer stop around 260 characters, and a library
 *  root plus the folders a rule names eats most of that. A new download keeps well below it. */
const MAX_TARGET_CHARS = 240;

/** Shortens a new download's file name so its absolute path stays usable on win32. Only the
 *  stem gives way -- its own tail, the episode title, first -- never the extension and never
 *  the folder names the user chose. Everywhere else the name comes back as it was, and so does
 *  a target that already fits. `platform` is a parameter so the cap can be read on any runner. */
export function fitTargetName(
  root: string,
  directory: string,
  base: string,
  extension: string,
  copy = 1,
  platform = process.platform,
): string {
  if (platform !== "win32") return base;
  const suffix = copy > 1 ? ` (${copy})` : "";
  const room = MAX_TARGET_CHARS - path.join(root, directory, `${suffix}${extension}`).length;
  if (room < 1) {
    throw new AppError(
      "The path is too long for Windows: not even an empty file name fits in this folder.",
      "err.pathTooLong");
  }
  if (base.length <= room) return base;
  const cut = base.slice(0, room).replace(/[\s.]+$/, "").replace(/\s*-\s*$/, "").trim();
  // Windows drops a trailing dot or space from a name, so a cut never ends in one.
  return cut || base.slice(0, room).replace(/[\s.]+$/, "") || "video".slice(0, room);
}

/** The extensions a video file is expected to carry. A release name has dots of its own
 *  ("Movie.2020.1080p.x264-GROUP"), so only one of these counts as an extension there. */
const MEDIA_EXTENSIONS = new Set([".mkv", ".mp4", ".avi", ".m4v", ".mov", ".wmv", ".ts", ".m2ts", ".webm", ".mpg", ".mpeg", ".flv"]);

/** Derive extensions in one place for both library and device downloads. */
export function streamExtension(stream: StreamItem): string {
  // A torrent has no address to read a name from: it comes from the addon's own file name, or
  // from the title the release is written into, and falls back to Matroska.
  if (!stream.url) {
    const extension = path.extname(stream.behaviorHints?.filename ?? stream.title ?? "").toLowerCase();
    return MEDIA_EXTENSIONS.has(extension) ? extension : ".mkv";
  }
  // A direct source always has a URL and keeps the `.mp4` a nameless path has always been given.
  const source = stream.behaviorHints?.filename ?? new URL(stream.url).pathname;
  const extension = path.extname(source).toLowerCase();
  // A playlist is assembled into one MP4, so that is what lands in the library;
  // naming the file after the list would leave something nothing can open.
  if (extension === ".m3u8") return ".mp4";
  return path.extname(source) || ".mp4";
}

/** The extension one original file's own container names, normalized to the accepted set. A
 *  missing, unknown or unsafe value gives nothing, so a caller keeps its own conservative
 *  fallback instead of trusting a container word as part of a name. */
export function containerExtension(container: unknown): string | undefined {
  if (typeof container !== "string") return undefined;
  const word = container.trim().toLowerCase().replace(/^\./, "");
  if (!/^[a-z0-9]{1,8}$/.test(word)) return undefined;
  const extension = `.${word}`;
  return MEDIA_EXTENSIONS.has(extension) ? extension : undefined;
}

/** The accepted extension a name already ends in, or nothing. Only the media set counts, so a
 *  release name's own dots are left alone. */
export function nameExtension(name: unknown): string | undefined {
  if (typeof name !== "string") return undefined;
  const extension = path.extname(name).toLowerCase();
  return MEDIA_EXTENSIONS.has(extension) ? extension : undefined;
}

/** Browsers cannot preserve server folders, but the basename must match a library download. */
export function deviceFilename(stream: StreamItem, media: MediaInfo | undefined, fallbackTitle: string, settings: DownloadTargetSettings): string {
  const extension = streamExtension(stream);
  const { directory, base } = targetPath(media, fallbackTitle, extension, settings);
  return path.basename(joinTarget(directory, base, extension));
}

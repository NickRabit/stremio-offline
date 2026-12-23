import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import { normalizeLanguage } from "./language.js";
import { isVideo } from "./library.js";
import { SUBTITLE_MAX_BYTES } from "./subtitle-file.js";

const EXTENSION = "(?:srt|vtt|ass|ssa)";
/** What follows a video's own name in a subtitle beside it: an optional two- or three-letter
 *  language, then a subtitle's extension. */
const SUBTITLE_SUFFIX = new RegExp(`^(?:\\.([a-z]{2,3}))?\\.${EXTENSION}$`, "i");
const SUBTITLE_LANGUAGE = new RegExp(`\\.([a-z]{2,3})\\.${EXTENSION}$`, "i");

export interface SubtitleSidecars {
  /** The video's name without its extension, as the subtitles spell it. */
  stem: string;
  /** The subtitle files' names, each the stem followed by its own suffix. */
  names: string[];
}

const suffixOf = (name: string, stem: string): RegExpExecArray | null =>
  name.slice(0, stem.length).toLowerCase() === stem.toLowerCase() ? SUBTITLE_SUFFIX.exec(name.slice(stem.length)) : null;

/** Whether a bare file name reads as a subtitle of the video with that stem. */
export const isSidecarOf = (name: string, stem: string): boolean => suffixOf(name, stem) !== null;

/** The language a subtitle names between its video's stem and its extension. */
export const sidecarLanguageOf = (name: string, stem: string): string | undefined => normalizeLanguage(suffixOf(name, stem)?.[1]);

/** The same where the video's stem is not at hand. */
export const sidecarLanguage = (name: string): string | undefined => normalizeLanguage(SUBTITLE_LANGUAGE.exec(name)?.[1]);

/** SRT and WebVTT ahead of ASS and SSA, each in the order given: of two files in one language
 *  the plain one is what an automatic choice took before the others were offered. */
const plainFirst = (names: readonly string[]): string[] => {
  const styled = (name: string) => /\.(?:ass|ssa)$/i.test(name);
  return [...names.filter((name) => !styled(name)), ...names.filter(styled)];
};

const stemOf = (name: string): string => name.slice(0, name.length - path.extname(name).length);

async function besideVideo(videoPath: string) {
  const own = path.basename(videoPath);
  const stem = stemOf(own);
  const entries = isVideo(own) ? await readdir(path.dirname(videoPath), { withFileTypes: true }).catch(() => []) : [];
  const names = plainFirst(entries.filter((entry) => entry.isFile() && isSidecarOf(entry.name, stem)).map((entry) => entry.name));
  return { own, stem, entries, names };
}

/** The subtitle files that belong to a video alone. None for anything that is not a video, and
 *  none that another video in the folder would be offered too: `Film.en.srt` is as much
 *  `Film.en.mkv`'s as `Film.mkv`'s, so a rename, move or delete of either leaves it be. A link
 *  to a video counts as one. */
export async function subtitleSidecars(videoPath: string): Promise<SubtitleSidecars> {
  const { own, stem, entries, names } = await besideVideo(videoPath);
  const others = names.length
    ? entries.filter((entry) => !entry.isDirectory() && entry.name !== own && isVideo(entry.name)).map((entry) => stemOf(entry.name))
    : [];
  return { stem, names: names.filter((name) => !others.some((other) => isSidecarOf(name, other))) };
}

/** Every subtitle file beside a video, for a caller that looks at the files itself. */
export async function listedSidecars(videoPath: string): Promise<SubtitleSidecars> {
  const { stem, names } = await besideVideo(videoPath);
  return { stem, names };
}

/** The subtitle files a video is offered: also those it shares with another one, but none that is
 *  too large or cannot be looked at. */
export async function offeredSidecars(videoPath: string, inspect: (file: string) => Promise<{ size: number }> = stat): Promise<SubtitleSidecars> {
  const { stem, names } = await besideVideo(videoPath);
  const readable = await Promise.all(names.map((name) => inspect(path.join(path.dirname(videoPath), name))
    .then((info) => info.size > 0 && info.size <= SUBTITLE_MAX_BYTES, () => false)));
  return { stem, names: names.filter((_name, index) => readable[index]) };
}

/** A subtitle's name under the video's new stem, keeping its language and extension. */
export const renamedSidecar = (name: string, from: string, to: string): string => `${to}${name.slice(from.length)}`;

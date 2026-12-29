import type { Track } from "./probe.js";

export interface SubtitleChoiceInput {
  preferred?: string;
  second?: string;
  spoken?: string;
  understood?: string;
  /** The viewer said they understand the sound, whatever its language is. */
  said?: boolean;
  addonLanguages?: readonly string[];
}

/** The embedded subtitle a viewer who has not chosen one is given, or null for none (the client
 *  may then fill an addon one). Someone who understands the dialogue gets only the forced lines in
 *  their first language. Anyone else gets their first language from anywhere -- embedded before an
 *  addon's -- then their second the same way; a forced track subtitles a handful of lines, so it
 *  comes after every full one. */
export function preferredSubtitleTrack(tracks: readonly Track[], input: SubtitleChoiceInput): number | null {
  const preferred = input.preferred;
  const second = input.second && input.second !== "none" && input.second !== preferred ? input.second : undefined;
  const inLanguage = (language?: string) => language ? tracks.filter((track) => track.language === language) : [];
  if (input.said || input.understood && input.spoken === input.understood) {
    return inLanguage(preferred).find((track) => track.forced)?.index ?? null;
  }
  const embeddedFull = (language?: string) => inLanguage(language).find((track) => !track.forced);
  const embeddedFullPreferred = embeddedFull(preferred);
  if (embeddedFullPreferred) return embeddedFullPreferred.index;
  if (preferred && input.addonLanguages?.includes(preferred)) return null;
  const embeddedFullSecond = embeddedFull(second);
  if (embeddedFullSecond) return embeddedFullSecond.index;
  if (second && input.addonLanguages?.includes(second)) return null;
  return inLanguage(preferred).find((track) => track.forced)?.index
    ?? inLanguage(second).find((track) => track.forced)?.index
    ?? null;
}

import { languageCode } from "./languages";

export const REPLAY_MAX_BACK_S = 30;

/** `until`: the absolute position the viewer skipped back from (the first one of a chain of
 *  skips). `reached`: playback has been seen below `until` since the skip. */
export interface SubtitleReplay { until: number; reached: boolean }

/** A skip back from `from` to `to` (absolute seconds). A chain of skips keeps the first
 *  `until`. Returns null when the skip is not backward, or when it lands more than
 *  REPLAY_MAX_BACK_S before `until` -- that is navigation, not "what did they say". */
export function replayAfterSkip(current: SubtitleReplay | null, from: number, to: number): SubtitleReplay | null {
  if (to >= from) return current;
  const base = current?.until ?? from;
  if (to >= base || base - to > REPLAY_MAX_BACK_S) return null;
  return { until: base, reached: false };
}

/** One playback tick. Marks `reached` once position < until; ends the replay (null) once
 *  reached && position >= until. Returns the very same object when nothing changed. */
export function replayAtPosition(current: SubtitleReplay | null, position: number): SubtitleReplay | null {
  if (!current) return null;
  if (position < current.until) return current.reached ? current : { ...current, reached: true };
  return current.reached ? null : current;
}

/** Whether subtitles are shown for the replay at `position`. */
export function replayShowing(current: SubtitleReplay | null, position: number): boolean {
  return current !== null && current.reached && position < current.until;
}

/** Which addon subtitle a replay uses: the preferred language first, then the second
 *  account language, then the language being spoken. Blank languages never match. */
export function pickReplaySubtitle<T extends { lang?: string }>(items: T[], preferred: string, spoken?: string, second?: string): T | null {
  const find = (language: string) => language ? items.find((item) => languageCode(item.lang) === language) : undefined;
  const preferredCode = languageCode(preferred);
  const secondCode = second === "none" ? "" : languageCode(second);
  return find(preferredCode) ?? find(secondCode !== preferredCode ? secondCode : "") ?? find(languageCode(spoken)) ?? null;
}

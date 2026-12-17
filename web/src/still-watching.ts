import type { StillWatching } from "./types";

export const STILL_WATCHING_DEFAULT: StillWatching = "3";
/** How long the question waits for an answer before the player closes by itself. */
export const STILL_WATCHING_TIMEOUT_MS = 10 * 60_000;
/** Whether the next automatic hand-over asks instead. `autoAdvances`: how many times the
 *  player has moved on by itself since the viewer's last input (or since it opened). */
export function shouldAskStillWatching(setting: StillWatching | undefined, autoAdvances: number): boolean {
  const value = setting ?? STILL_WATCHING_DEFAULT;
  return value !== "off" && autoAdvances + 1 >= Number(value);
}

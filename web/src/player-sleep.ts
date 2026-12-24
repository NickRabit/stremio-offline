/** When playback pauses by itself: after some minutes, at a set moment, or once this title ends. */
export type Sleep = { minutes: number; at: number } | "end" | null;

export const SLEEP_MINUTES = [15, 30, 45, 60, 90, 120] as const;

/** What the menu holds: "off", "end" or a number of minutes. Anything else turns the timer off. */
export function parseSleep(value: string, now: number): Sleep {
  if (value === "end") return "end";
  const minutes = SLEEP_MINUTES.find((candidate) => String(candidate) === value);
  return minutes === undefined ? null : { minutes, at: now + minutes * 60_000 };
}

export const sleepValue = (sleep: Sleep): string =>
  sleep === null ? "off" : sleep === "end" ? "end" : String(sleep.minutes);

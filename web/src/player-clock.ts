import { localeTag } from "./i18n";

export function endsAt(nowMs: number, position: number, duration: number, speed = 1): number | null {
  if (!Number.isFinite(duration) || duration <= 0) return null;
  const start = Math.max(0, position);
  if (!(start < duration)) return null;
  return nowMs + (duration - start) * 1000 / speed;
}

/** A time of day in the interface's locale: the clock in the player head and the Ends at time. */
export function formatTimeOfDay(epochMs: number): string {
  return new Intl.DateTimeFormat(localeTag(), { hour: "numeric", minute: "2-digit" }).format(epochMs);
}

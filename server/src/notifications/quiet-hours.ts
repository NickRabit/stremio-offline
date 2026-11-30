import { localMinuteOfDay } from "../download-window.js";
import type { QuietHours } from "./types.js";

const minuteValue = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));

/** When `at` lies inside the quiet window in `timeZone`, the epoch ms at which it
 *  ends; otherwise undefined. A window may wrap midnight ("22:00"–"07:00"). */
export function quietUntil(at: number, quiet: QuietHours | null, timeZone: string): number | undefined {
  if (!quiet || quiet.from === quiet.to) return undefined;
  const current = localMinuteOfDay(at, timeZone);
  const from = minuteValue(quiet.from);
  const to = minuteValue(quiet.to);
  const inside = from < to ? current >= from && current < to : current >= from || current < to;
  if (!inside) return undefined;
  // DST transitions are intentionally ignored; the configured wall-clock minute is enough.
  const minutes = from < to || current < to ? to - current : 24 * 60 - current + to;
  return at - (at % 60_000) + minutes * 60_000;
}

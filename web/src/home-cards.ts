import type { HomeCard, HomeRowId } from "../../server/src/home";
import { DEVICE_ROOT } from "./device-library";

/** What is in this device. The page puts the row in itself; the server knows nothing of it. */
export const DEVICE_ROW: HomeRowId = `list:${DEVICE_ROOT}`;

const pad = (value: number) => String(value).padStart(2, "0");

/** The catalogue key a card's caption leads with. A completed file and a favourite carry no
 *  label of their own, so their caption is just the numbering. */
export type CardLabel = "home.nextEpisode" | "player.play" | "home.newEpisode";

export function cardLabel(card: HomeCard): CardLabel | undefined {
  if (card.kind === "completed") return "player.play";
  if (card.kind === "episode") return "home.newEpisode";
  // A stored position only ever shows under Continue watching, which already says so; a next
  // episode is the one card there that is not a position, so it keeps its word.
  return card.kind === "resume-catalogue" && card.pending ? "home.nextEpisode" : undefined;
}

/** `S02E04`, when the card carries both numbers. A stored position usually does; a pending
 *  next episode always does. */
export function cardNumbering(card: HomeCard): string | undefined {
  const { season, episode } = card as { season?: number; episode?: number };
  return typeof season === "number" && typeof episode === "number" ? `S${pad(season)}E${pad(episode)}` : undefined;
}

/** The progress bar a card draws, as a whole percent. A pending next episode has none: it is
 *  not a position, and an invented 0% bar would be a lie. */
export function cardProgress(card: HomeCard): number | null {
  const progress = card.kind === "resume-file" ? card.progress
    : card.kind === "resume-catalogue" && !card.pending ? card.progress
    : card.kind === "remote" ? card.progress
    : undefined;
  if (!progress) return null;
  if (!(progress.duration > 0)) return 0;
  return Math.min(100, Math.max(0, Math.round((progress.position / progress.duration) * 100)));
}

/** How old a file is, in the newest unit that fits, rounded and read in the caller's
 *  language. `now` is injected so the rounding is testable without a real clock. */
export function relativeAge(iso: string, now: number, locale: string): string {
  const seconds = Math.round((now - Date.parse(iso)) / 1000);
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
  // The unit is chosen after rounding, so 59.5 minutes reads as an hour, never as "60 minutes".
  const minutes = Math.round(seconds / 60);
  if (Math.abs(minutes) < 60) return format.format(-minutes, "minute");
  const hours = Math.round(seconds / 3600);
  if (Math.abs(hours) < 24) return format.format(-hours, "hour");
  return format.format(-Math.round(seconds / 86_400), "day");
}

export type ShowAllTarget = "resume" | "downloads" | "favorites" | "following" | "library" | "confirm" | "device";

/** Where "Show all" goes, or nothing when the row has no more than what it shows. Favourites
 *  and Continue watching always offer their one section; the rest wait for "more". */
export function showAllTarget(row: HomeRowId, hasMore: boolean): ShowAllTarget | undefined {
  if (row === DEVICE_ROW) return "device";
  if (row === "episodes") return "following";
  if (row === "confirm") return "confirm";
  if (row === "tonight") return undefined;
  if (row.startsWith("catalog:")) return undefined;
  if (row === "recent") return hasMore ? "library" : undefined;
  if (row === "favorites") return "favorites";
  if (row === "resume") return "resume";
  if (!hasMore) return undefined;
  if (row === "completed") return "downloads";
  return undefined;
}

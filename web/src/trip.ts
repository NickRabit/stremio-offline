import type { CatalogueKeepRequest, KeepProfile, KeepRequest } from "./embedded";
import { t } from "./i18n";
import type { SourceProfile } from "./types";

type TripFile = { minutes?: number; path?: string; size?: number };
export type TripEpisode = TripFile & { season: number; episode: number; videoId: string; title?: string };
/** What the server says the account could take, the best first. */
export type TripTitle = TripFile & { type: "movie" | "series"; id: string; ids: string[]; title: string; year?: number; poster?: string; episodes?: TripEpisode[] };
export interface TripOffer { titles: TripTitle[]; partial?: boolean; profile?: KeepProfile }

/** One film or episode of the trip, as the app is asked for it. */
export interface TripRequest { type: "movie" | "series"; id: string; ids: string[]; title: string; season?: number; episode?: number; episodeTitle?: string; minutes?: number; request: KeepRequest }
export type TripState = "waiting" | "loading" | "checking" | "ready" | "failed";
/** The same as the app tells it back. `own` is one the trip brought, which goes with it. */
export type TripItem = Omit<TripRequest, "ids" | "request"> & { state: TripState; reason?: string; size?: number; download?: string; file?: string; own?: boolean };
export interface Trip { bytes: number; until?: string; opensUntil?: string; items: TripItem[] }

const GB = 1_000_000_000;
const GUESS = { movie: 100, series: 45 } as const;
/** The first pass takes no more of one show, so that one long show does not fill the trip. */
const AT_ONCE = 3;

const minutesOf = (type: TripTitle["type"], file: TripFile) => file.minutes ?? GUESS[type];

/** Megabits a second that sources of such a picture usually have. */
const rateOf = (height: number | undefined) => height === undefined || height > 1440 ? 16 : height > 720 ? 7 : height > 480 ? 3.5 : 1.5;

/** Bytes of a file of the library, or a guess at what the rules will choose. */
export function sizeOf(type: TripTitle["type"], file: TripFile, profile: SourceProfile | undefined): number {
  if (file.size) return file.size;
  const limits = profile?.sizeLimits, bytes = profile?.policy.constraints.bytes;
  const most = (limits ? type === "movie" ? limits.movieBytes : limits.episodeBytes : bytes?.max) ?? Infinity;
  const least = (limits ? type === "movie" ? limits.movieMinBytes : limits.episodeMinBytes : bytes?.min) ?? 0;
  const guess = minutesOf(type, file) * 60 * rateOf(profile?.policy.constraints.heightPixels?.max ?? undefined) * 1_000_000 / 8;
  return Math.max(least, Math.min(most, guess));
}

export interface TripUnit { key: string; minutes: number; bytes: number; here: boolean; guessed: boolean; vague: boolean; request: TripRequest }
/** A title to choose from: a film is one unit, a show its next episodes in their order. */
export interface TripRow { title: TripTitle; units: TripUnit[] }

/** What can be asked for. A title that is in the trip already is left out, one in the device costs nothing more. */
export function tripRows(offer: TripOffer, profile: SourceProfile | undefined, trip: Trip | null, isHere: (title: TripTitle, episode?: TripEpisode) => boolean): TripRow[] {
  const packed = new Set((trip?.items ?? []).map((item) => `${item.type}:${item.id}:${item.season ?? ""}:${item.episode ?? ""}`));
  const isPacked = (title: TripTitle, episode?: TripEpisode) =>
    title.ids.some((id) => packed.has(`${title.type}:${id}:${episode?.season ?? ""}:${episode?.episode ?? ""}`));
  const unit = (title: TripTitle, episode?: TripEpisode): TripUnit | undefined => {
    const file = episode ?? title, here = isHere(title, episode);
    if (!file.path && !here && !offer.profile) return undefined;
    const named = { type: title.type, id: title.id, title: title.title };
    const place = episode ? { season: episode.season, episode: episode.episode, ...(episode.title ? { episodeTitle: episode.title } : {}) } : {};
    const request: KeepRequest = file.path ? { kind: "library", path: file.path } : {
      kind: "catalogue", ...named, ...place, ids: title.ids, videoId: episode?.videoId ?? title.id,
      ...(title.year ? { year: title.year } : {}), ...(title.poster ? { poster: title.poster } : {}),
      profile: offer.profile ?? { profileId: "", revision: 0 },
    } satisfies CatalogueKeepRequest;
    const minutes = minutesOf(title.type, file);
    return {
      key: `${title.type}:${title.id}:${episode ? `${episode.season}:${episode.episode}` : ""}`, minutes, bytes: here ? 0 : sizeOf(title.type, file, profile), here,
      vague: file.minutes === undefined, guessed: file.minutes === undefined || !here && !file.size, request: { ...named, ids: title.ids, ...place, minutes, request },
    };
  };
  return offer.titles.flatMap((title) => {
    const units: TripUnit[] = [], files = new Set<string>();
    for (const episode of title.episodes ?? [undefined]) {
      const path = (episode ?? title).path, shared = path !== undefined && files.has(path);
      if (path) files.add(path);
      if (isPacked(title, episode)) continue;
      const one = unit(title, episode);
      // Later episodes are no use without this one.
      if (!one) break;
      // Two episodes in one file take its place once.
      units.push(shared ? { ...one, bytes: 0 } : one);
    }
    return units.length ? [{ title, units }] : [];
  });
}

/** How many units of each row the person takes, by the id of the title. */
export type TripChoice = ReadonlyMap<string, number>;

export const rowKey = (row: TripRow): string => `${row.title.type}:${row.title.id}`;
export const chosenUnits = (rows: readonly TripRow[], choice: TripChoice): TripUnit[] =>
  rows.flatMap((row) => row.units.slice(0, choice.get(rowKey(row)) ?? 0));

/** Fills the hours from the top, a show by three episodes at first, and leaves out what would not fit into the bytes. */
export function fillTrip(rows: readonly TripRow[], minutes: number, bytes: number): TripChoice {
  const choice = new Map<string, number>();
  let time = 0, room = bytes;
  for (const most of [AT_ONCE, Infinity]) {
    for (const row of rows) {
      let taken = choice.get(rowKey(row)) ?? 0;
      while (time < minutes && taken < Math.min(most, row.units.length) && row.units[taken]!.bytes <= room) {
        time += row.units[taken]!.minutes;
        room -= row.units[taken]!.bytes;
        taken += 1;
      }
      choice.set(rowKey(row), taken);
    }
  }
  return choice;
}

/** What the trip holds so far. The size of what is on its way is known only once the server prepared it. */
export function tripSum(trip: Trip | null): { minutes: number; bytes: number } {
  const sum = { minutes: 0, bytes: 0 }, counted = new Set<string>();
  for (const item of trip?.items ?? []) {
    sum.minutes += minutesOf(item.type, item);
    if (!item.own || item.state === "failed" || item.download && counted.has(item.download)) continue;
    if (item.download) counted.add(item.download);
    sum.bytes += item.size ?? 0;
  }
  return sum;
}

export const gigabytes = (count: number): number => count * GB;

export function tripTime(minutes: number): string {
  const whole = Math.round(minutes);
  return whole < 60 ? t("trip.minutes", { minutes: whole }) : whole % 60 ? t("trip.hoursMinutes", { hours: Math.floor(whole / 60), minutes: whole % 60 }) : t("trip.hours", { hours: whole / 60 });
}

export const tripTimeOf = (minutes: number, vague: boolean): string => vague ? t("trip.about", { size: tripTime(minutes) }) : tripTime(minutes);

/** The end of a day given as 2027-01-31, where the person is. */
const endOf = (day: string) => new Date(`${day}T23:59:59`).getTime();

/** `over` comes after the day of the return. `safe` only when every title is here and the app opens until that day ends. */
export function tripStanding(trip: Trip, now = Date.now()): { ready: number; failed: number; all: boolean; over: boolean; app: "safe" | "ends" | "unknown" | "none" } {
  const ready = trip.items.filter((item) => item.state === "ready").length;
  const end = trip.until ? endOf(trip.until) : undefined;
  const opens = trip.opensUntil === "always" ? Infinity : trip.opensUntil ? Date.parse(trip.opensUntil) : NaN;
  return {
    ready, failed: trip.items.filter((item) => item.state === "failed").length, all: trip.items.length > 0 && ready === trip.items.length,
    over: end !== undefined && now > end, app: end === undefined ? "none" : Number.isNaN(opens) ? "unknown" : opens > end ? "safe" : "ends",
  };
}

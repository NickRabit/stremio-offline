/** TMDB genre id -> language-free key (the suffix of the web's `genre.*` keys). */
export const TMDB_GENRE_KEYS: Record<number, string> = {
  28: "action",
  12: "adventure",
  16: "animation",
  35: "comedy",
  80: "crime",
  99: "documentary",
  18: "drama",
  10751: "family",
  14: "fantasy",
  36: "history",
  27: "horror",
  10402: "music",
  9648: "mystery",
  10749: "romance",
  878: "scifi",
  10770: "tvMovie",
  53: "thriller",
  10752: "war",
  37: "western",
  10759: "actionAdventure",
  10762: "kids",
  10763: "news",
  10764: "reality",
  10765: "scifiFantasy",
  10766: "soap",
  10767: "talk",
  10768: "warPolitics",
};

export function genreKeys(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  return [...new Set(ids.flatMap((id) =>
    typeof id === "number" && Number.isInteger(id) && TMDB_GENRE_KEYS[id]
      ? [TMDB_GENRE_KEYS[id]!]
      : []))].sort();
}

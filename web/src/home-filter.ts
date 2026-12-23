import type { HomeFilterRow, HomeLayoutResponse } from "../../server/src/home";
import { localeTag, t, type Key } from "./i18n";

export const HOME_FILTER_GENRES = {
  movie: [
    "action", "adventure", "animation", "comedy", "crime", "documentary", "drama", "family", "fantasy",
    "history", "horror", "music", "mystery", "romance", "scifi", "tvMovie", "thriller", "war", "western",
  ],
  series: [
    "actionAdventure", "animation", "comedy", "crime", "documentary", "drama", "family", "kids",
    "mystery", "news", "reality", "scifiFantasy", "soap", "talk", "warPolitics", "western",
  ],
} as const satisfies Record<HomeFilterRow["type"], readonly string[]>;

export interface HomeFilterDraft {
  id?: string;
  name: string;
  type: HomeFilterRow["type"];
  libraries: string[];
  genres: string[];
  watched: HomeFilterRow["watched"];
  maxMinutes: string;
  yearFrom: string;
  yearTo: string;
  sort: HomeFilterRow["sort"];
}

export const homeFilterDraft = (filter?: HomeFilterRow): HomeFilterDraft => ({
  ...(filter ? { id: filter.id } : {}),
  name: filter?.name ?? "",
  type: filter?.type ?? "movie",
  libraries: [...(filter?.libraries ?? [])],
  genres: [...(filter?.genres ?? [])],
  watched: filter?.watched ?? "any",
  maxMinutes: filter?.maxMinutes === undefined ? "" : String(filter.maxMinutes),
  yearFrom: filter?.yearFrom === undefined ? "" : String(filter.yearFrom),
  yearTo: filter?.yearTo === undefined ? "" : String(filter.yearTo),
  sort: filter?.sort ?? "added",
});

export function homeFilterLibraries(
  libraries: HomeLayoutResponse["filterOptions"]["libraries"],
  type: HomeFilterRow["type"],
): HomeLayoutResponse["filterOptions"]["libraries"] {
  return libraries.filter((library) => library.type === undefined || library.type === type || library.type === "mixed");
}

export function homeFilterGenreOptions(
  type: HomeFilterRow["type"],
): Array<{ key: string; label: string }> {
  return HOME_FILTER_GENRES[type]
    .map((key) => ({ key, label: t(`genre.${key}` as Key) }))
    .sort((left, right) => left.label.localeCompare(right.label, localeTag()));
}

/** Switching the type also unticks the libraries the new type is not offered in: the dialog
 *  no longer lists them, so a hidden tick would narrow the row to a library with no titles. */
export function homeFilterWithType(
  draft: HomeFilterDraft,
  type: HomeFilterRow["type"],
  libraries: HomeLayoutResponse["filterOptions"]["libraries"],
): HomeFilterDraft {
  if (draft.type === type) return draft;
  const offered = new Set<string>(HOME_FILTER_GENRES[type]);
  const shown = new Set(homeFilterLibraries(libraries, type).map((library) => library.id));
  return {
    ...draft,
    type,
    libraries: draft.libraries.filter((id) => shown.has(id)),
    genres: draft.genres.filter((genre) => offered.has(genre)),
    ...(type === "series" ? { maxMinutes: "" } : {}),
  };
}

const validInteger = (value: string, minimum: number, maximum: number): boolean => {
  if (!/^\d+$/.test(value)) return false;
  const number = Number(value);
  return Number.isInteger(number) && number >= minimum && number <= maximum;
};

/** The first thing the row still needs, or null when it can be saved. */
export function homeFilterProblem(draft: HomeFilterDraft) {
  if (!draft.name.trim() || draft.name.trim().length > 80) return "rules.needName";
  if (draft.type === "movie" && draft.maxMinutes && !validInteger(draft.maxMinutes, 1, 600)) return "settings.homeFilterBadMinutes";
  if (draft.yearFrom && !validInteger(draft.yearFrom, 1870, 2100)) return "settings.homeFilterBadYear";
  if (draft.yearTo && !validInteger(draft.yearTo, 1870, 2100)) return "settings.homeFilterBadYear";
  if (draft.yearFrom && draft.yearTo && Number(draft.yearFrom) > Number(draft.yearTo)) return "settings.homeFilterYearsReversed";
  return null;
}

export function homeFilterPayload(draft: HomeFilterDraft): HomeFilterRow | Omit<HomeFilterRow, "id"> {
  const common = {
    name: draft.name.trim(),
    type: draft.type,
    libraries: [...draft.libraries],
    genres: [...draft.genres],
    watched: draft.watched,
    sort: draft.sort,
    ...(draft.yearFrom ? { yearFrom: Number(draft.yearFrom) } : {}),
    ...(draft.yearTo ? { yearTo: Number(draft.yearTo) } : {}),
  };
  const filter = {
    ...(draft.id ? { id: draft.id } : {}),
    ...common,
    ...(draft.type === "movie" && draft.maxMinutes ? { maxMinutes: Number(draft.maxMinutes) } : {}),
  };
  return filter;
}

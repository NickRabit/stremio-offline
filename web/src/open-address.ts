import type { View } from "./App";
import type { SettingsSectionId } from "./settings-sections";
import type { FavoriteFilter, ResumeFilter } from "./types";

type AddressFilter = ResumeFilter | FavoriteFilter | "movie";
type AddressOver = { under?: View; list?: string; filter?: AddressFilter };

export type OpenAddress =
  | ({ kind: "view"; view: View } & AddressOver)
  | { kind: "settings"; section?: SettingsSectionId }
  | ({ kind: "title"; type: "movie" | "series"; id: string; season?: number; episode?: number } & AddressOver)
  | ({ kind: "file"; path: string } & AddressOver)
  | ({ kind: "folder"; path: string } & AddressOver)
  | ({ kind: "item"; libraryId: string; itemId: string } & AddressOver)
  | { kind: "party" }
  | { kind: "avatar" };

const VIEWS: readonly View[] = [
  "home", "catalog", "library", "search", "resume", "favorites", "following", "lists", "downloads", "stats", "settings",
];
const SETTINGS_SECTIONS: readonly SettingsSectionId[] = [
  "general", "appearance", "home", "playback", "sources", "privacy", "notify", "account",
  "libraries", "addons", "rules", "downloads", "remote", "users", "security", "services", "backup", "diagnostics",
];
const RESUME_FILTERS: readonly AddressFilter[] = ["all", "movie", "movies", "series"];
const FAVORITE_FILTERS: readonly AddressFilter[] = ["all", "movies", "series"];
const ALL_FILTERS: readonly AddressFilter[] = ["all", "movie", "movies", "series"];
const ADDRESS_PARAMETERS = new Set([
  "open", "section", "type", "id", "season", "episode", "path", "library", "item", "under", "list", "filter",
]);

const MAX_VALUE_LENGTH = 1024;
const nonEmpty = (value: string | null): value is string =>
  value !== null && value.length > 0 && Array.from(value).length <= MAX_VALUE_LENGTH;
const validPath = (value: string | null): value is string =>
  nonEmpty(value) && !value.includes("\0") && !value.split(/[\\/]/).includes("..");
const wholeNumber = (value: string | null): value is string =>
  value !== null && /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
const chosen = <T extends string>(values: readonly T[], value: string | null): T | undefined =>
  values.find((candidate) => candidate === value);

function rawParameterName(part: string): string | undefined {
  const raw = part.split("=", 1)[0]!;
  try {
    return decodeURIComponent(raw.replace(/\+/g, " "));
  } catch {
    return undefined;
  }
}

export function readOpenAddress(search: string): OpenAddress | null {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const open = params.get("open");
  if (!open) return null;
  const under = chosen(VIEWS, params.get("under"));
  const listValue = params.get("list");
  const list = nonEmpty(listValue) ? listValue : undefined;
  const filter = chosen(under === "favorites" ? FAVORITE_FILTERS : under === "resume" ? RESUME_FILTERS : ALL_FILTERS, params.get("filter"));
  const over: AddressOver = {
    ...(under ? { under } : {}),
    ...(list ? { list } : {}),
    ...(filter ? { filter } : {}),
  };

  if (open === "settings") {
    const section = params.get("section");
    return {
      kind: "settings",
      ...(SETTINGS_SECTIONS.includes(section as SettingsSectionId) ? { section: section as SettingsSectionId } : {}),
    };
  }
  if (VIEWS.includes(open as View)) {
    const view = open as View;
    const pageFilter = chosen(view === "resume" ? RESUME_FILTERS : FAVORITE_FILTERS, params.get("filter"));
    return {
      kind: "view",
      view,
      ...(view === "lists" && list ? { list } : {}),
      ...((view === "resume" || view === "favorites") && pageFilter ? { filter: pageFilter } : {}),
    };
  }
  if (open === "title") {
    const type = params.get("type");
    const id = params.get("id");
    if ((type !== "movie" && type !== "series") || !nonEmpty(id)) return null;
    const season = params.get("season");
    const episode = params.get("episode");
    if ((season === null) !== (episode === null)) return null;
    if (season !== null && episode !== null) {
      if (!wholeNumber(season) || !wholeNumber(episode)) return null;
      return { kind: "title", type, id, season: Number(season), episode: Number(episode), ...over };
    }
    return { kind: "title", type, id, ...over };
  }
  if (open === "file" || open === "folder") {
    const path = params.get("path");
    return validPath(path) ? { kind: open, path, ...over } : null;
  }
  if (open === "item") {
    const libraryId = params.get("library");
    const itemId = params.get("item");
    return nonEmpty(libraryId) && nonEmpty(itemId) ? { kind: "item", libraryId, itemId, ...over } : null;
  }
  if (open === "party" || open === "avatar") return { kind: open };
  return null;
}

export function withoutOpenAddress(url: string): string {
  const hashAt = url.indexOf("#");
  const hash = hashAt >= 0 ? url.slice(hashAt) : "";
  const beforeHash = hashAt >= 0 ? url.slice(0, hashAt) : url;
  const queryAt = beforeHash.indexOf("?");
  if (queryAt < 0) return url;

  const path = beforeHash.slice(0, queryAt);
  const params = beforeHash.slice(queryAt + 1).split("&").filter(Boolean);
  if (!params.some((part) => rawParameterName(part) === "open")) return url;
  const kept = params.filter((part) => {
    const name = rawParameterName(part);
    return name === undefined || !ADDRESS_PARAMETERS.has(name);
  });
  return `${path}${kept.length ? `?${kept.join("&")}` : ""}${hash}`;
}

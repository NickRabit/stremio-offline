import type { View } from "./App";
import type { SettingsSectionId } from "./settings-sections";

export type OpenAddress =
  | { kind: "view"; view: View }
  | { kind: "settings"; section?: SettingsSectionId }
  | { kind: "title"; type: "movie" | "series"; id: string; season?: number; episode?: number }
  | { kind: "file"; path: string }
  | { kind: "folder"; path: string }
  | { kind: "item"; libraryId: string; itemId: string }
  | { kind: "party" }
  | { kind: "avatar" };

const VIEWS: readonly View[] = [
  "home", "catalog", "library", "search", "resume", "favorites", "following", "lists", "downloads", "stats", "settings",
];
const SETTINGS_SECTIONS: readonly SettingsSectionId[] = [
  "general", "appearance", "home", "playback", "sources", "privacy", "notify", "account",
  "libraries", "addons", "rules", "downloads", "remote", "users", "security", "services", "backup", "diagnostics",
];
const ADDRESS_PARAMETERS = new Set([
  "open", "section", "type", "id", "season", "episode", "path", "library", "item",
]);

const MAX_VALUE_LENGTH = 1024;
const nonEmpty = (value: string | null): value is string =>
  value !== null && value.length > 0 && Array.from(value).length <= MAX_VALUE_LENGTH;
const validPath = (value: string | null): value is string =>
  nonEmpty(value) && !value.includes("\0") && !value.split(/[\\/]/).includes("..");
const wholeNumber = (value: string | null): value is string =>
  value !== null && /^\d+$/.test(value) && Number.isSafeInteger(Number(value));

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

  if (open === "settings") {
    const section = params.get("section");
    return {
      kind: "settings",
      ...(SETTINGS_SECTIONS.includes(section as SettingsSectionId) ? { section: section as SettingsSectionId } : {}),
    };
  }
  if (VIEWS.includes(open as View)) return { kind: "view", view: open as View };
  if (open === "title") {
    const type = params.get("type");
    const id = params.get("id");
    if ((type !== "movie" && type !== "series") || !nonEmpty(id)) return null;
    const season = params.get("season");
    const episode = params.get("episode");
    if ((season === null) !== (episode === null)) return null;
    if (season !== null && episode !== null) {
      if (!wholeNumber(season) || !wholeNumber(episode)) return null;
      return { kind: "title", type, id, season: Number(season), episode: Number(episode) };
    }
    return { kind: "title", type, id };
  }
  if (open === "file" || open === "folder") {
    const path = params.get("path");
    return validPath(path) ? { kind: open, path } : null;
  }
  if (open === "item") {
    const libraryId = params.get("library");
    const itemId = params.get("item");
    return nonEmpty(libraryId) && nonEmpty(itemId) ? { kind: "item", libraryId, itemId } : null;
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

import type { KeepRequest } from "./embedded";
import { isComing, pocketTitleOf, pocketTitlesUnder, type PocketTarget, type PocketTitle } from "./pocket";
import type { FavoriteItem, ListItemView, PocketHere } from "./types";

const catalogueFilm = (id: string, title: string, year?: string): KeepRequest => {
  const parsed = year && /^\d{4}/.test(year) ? Number(year.slice(0, 4)) : undefined;
  return {
    kind: "catalogue",
    type: "movie",
    id,
    videoId: id,
    title,
    ...(parsed !== undefined && Number.isFinite(parsed) ? { year: parsed } : {}),
    later: true,
  };
};

export function pocketLater(item: FavoriteItem | ListItemView): KeepRequest | undefined {
  if (!("kind" in item)) return item.type === "movie" ? catalogueFilm(item.id, item.name, item.year) : undefined;
  if (item.kind === "library") {
    return item.itemKind === "file" || item.itemKind === "folder" && item.title?.type === "movie"
      ? { kind: "library", path: item.path }
      : undefined;
  }
  if (item.kind === "catalog") {
    return item.type === "movie" ? catalogueFilm(item.id, item.name, item.year) : undefined;
  }
  return item.itemType === "movie"
    ? {
        kind: "catalogue",
        type: "movie",
        title: item.title,
        remote: { libraryId: item.libraryId, itemId: item.itemId },
      }
    : undefined;
}

export function pocketLaterTarget(request: KeepRequest): PocketTarget | undefined {
  if (request.kind === "library") return { path: request.path };
  if (request.type !== "movie") return undefined;
  if ("remote" in request && request.remote) return { type: "movie", remote: `${request.remote.libraryId}/${request.remote.itemId}` };
  return request.id ? { type: "movie", id: request.id } : undefined;
}

export interface PocketLaterState {
  request?: KeepRequest;
  /** What the device brings for it. A folder of a film becomes its files only when the server is asked. */
  titles: PocketTitle[];
  here?: PocketHere;
  waiting: boolean;
}

export function pocketLaterState(titles: readonly PocketTitle[] | null, item: FavoriteItem | ListItemView): PocketLaterState {
  const request = pocketLater(item);
  if (!request) return { titles: [], here: item.here, waiting: false };
  const target = pocketLaterTarget(request);
  const own = target && pocketTitleOf(titles, target);
  const found = own ? [own] : request.kind === "library" ? pocketTitlesUnder(titles ?? [], [request.path]) : [];
  const ready = found.find((title) => title.state === "ready");
  const here = item.here ?? (ready ? { path: ready.path, folder: false } : undefined);
  return { request, titles: found, ...(here ? { here } : {}), waiting: !here && found.some(isComing) };
}

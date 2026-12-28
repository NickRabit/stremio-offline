import { api, mediaKeepRequest } from "./api";
import type { KeepRequest } from "./embedded";
import { addonMediaSubject } from "./native-addon-sources";
import type { RemoteItem } from "./types";

const PAGE_SIZE = 100;
const PAGE_LIMIT = 50;

export async function showEpisodes(libraryId: string, seriesId: string, signal?: AbortSignal): Promise<RemoteItem[]> {
  const read = new Map<string, RemoteItem>();
  let cursor: string | undefined;
  for (let pages = 0; pages < PAGE_LIMIT; pages += 1) {
    const page = await api.remoteBrowse(libraryId, {
      parentId: seriesId, mode: "titles", type: "episode", limit: PAGE_SIZE, ...(cursor ? { cursor } : {}), ...(signal ? { signal } : {}),
    });
    const before = read.size;
    for (const item of page.items) if (item.type === "episode") read.set(item.id, item);
    cursor = page.cursor;
    if (!cursor || read.size === before) break;
  }
  return [...read.values()];
}

/** A film or an episode of a media server for the app to keep; the version is asked for when its turn comes. */
export const remoteKeepRequest = (libraryId: string, item: RemoteItem, series: RemoteItem | null): KeepRequest => {
  const shown = series ?? item;
  return mediaKeepRequest(
    addonMediaSubject(item, series, { ...(shown.poster ? { poster: shown.poster } : {}), ...(shown.fanart ? { background: shown.fanart } : {}) }),
    { remote: { libraryId, itemId: item.id, ...(series ? { seriesId: series.id } : {}) } }, { title: item.name },
  );
};

/** Everything the picked tiles of a listing stand for: films, episodes and every episode of a show. */
export async function remoteKeepRequests(libraryId: string, items: readonly RemoteItem[], parent: RemoteItem | null): Promise<KeepRequest[]> {
  const requests: KeepRequest[] = [];
  for (const item of items) {
    if (item.type === "movie") requests.push(remoteKeepRequest(libraryId, item, null));
    else if (item.type === "episode") requests.push(remoteKeepRequest(libraryId, item, parent));
    else if (item.type === "series") {
      for (const episode of await showEpisodes(libraryId, item.id)) requests.push(remoteKeepRequest(libraryId, episode, item));
    }
  }
  return requests;
}

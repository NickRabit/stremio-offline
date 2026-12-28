import { api, mediaKeepRequest } from "./api";
import type { KeepRemote, KeepRequest } from "./embedded";
import { t } from "./i18n";
import { addonMediaSubject } from "./native-addon-sources";
import type { RemoteItem } from "./types";

const PAGE_SIZE = 100;

export async function showEpisodes(libraryId: string, seriesId: string, signal?: AbortSignal): Promise<RemoteItem[]> {
  const read = new Map<string, RemoteItem>();
  let cursor: string | undefined;
  const asked = new Set<string>();
  do {
    const page = await api.remoteBrowse(libraryId, {
      parentId: seriesId, mode: "titles", type: "episode", limit: PAGE_SIZE, ...(cursor ? { cursor } : {}), ...(signal ? { signal } : {}),
    });
    for (const item of page.items) if (item.type === "episode") read.set(item.id, item);
    cursor = page.cursor;
    // A server that turns in a circle never gets to the end, and a part of a show must not pass for all of it.
    if (cursor && asked.has(cursor)) throw new Error(t("seriesBulk.incomplete"));
    if (cursor) asked.add(cursor);
  } while (cursor);
  return [...read.values()];
}

export const remoteIdentity = (libraryId: string, item: RemoteItem, series: RemoteItem | null): KeepRemote =>
  ({ libraryId, itemId: item.id, ...(series ? { seriesId: series.id } : {}) });

/** A film or an episode of a media server for the app to keep; the version is asked for when its turn comes. */
export const remoteKeepRequest = (libraryId: string, item: RemoteItem, series: RemoteItem | null): KeepRequest => {
  const shown = series ?? item;
  return mediaKeepRequest(
    addonMediaSubject(item, series, { ...(shown.poster ? { poster: shown.poster } : {}), ...(shown.fanart ? { background: shown.fanart } : {}) }),
    { remote: remoteIdentity(libraryId, item, series) }, { title: item.name },
  );
};

/** Everything the picked tiles of a listing stand for: films, episodes and every numbered episode of a show. */
export async function remoteKeepRequests(libraryId: string, items: readonly RemoteItem[], parent: RemoteItem | null): Promise<{ requests: KeepRequest[]; unnumbered: number }> {
  const requests: KeepRequest[] = [];
  let unnumbered = 0;
  for (const item of items) {
    if (item.type === "movie") requests.push(remoteKeepRequest(libraryId, item, null));
    else if (item.type === "episode") requests.push(remoteKeepRequest(libraryId, item, parent));
    else if (item.type === "series") {
      for (const episode of await showEpisodes(libraryId, item.id)) {
        if (episode.season == null || episode.episode == null) unnumbered += 1;
        else requests.push(remoteKeepRequest(libraryId, episode, item));
      }
    }
  }
  return { requests, unnumbered };
}

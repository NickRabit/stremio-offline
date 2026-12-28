import { markerCovers } from "./local-series.js";
import { orderedEpisodes, type EpisodeRef, type ShowVideo } from "./next-episode.js";

export interface DeviceNextEpisode extends EpisodeRef { videoId: string; title?: string }
export interface DeviceNext {
  /** The episodes to have in the device, in watching order. */
  next: DeviceNextEpisode[];
  /** Everything seen, so that the device knows which of its episodes may go. */
  watched: EpisodeRef[];
}

/** What a phone keeps of one show: the next `count` released episodes after the place the account has
 *  got to, without those it has seen. An episode that was only opened moves the place; what lies before
 *  it is watched only once it was finished or marked. Specials are never kept by themselves. Undefined when the listing
 *  holds no episodes, which says only that a provider was away. */
export function deviceNext(
  videos: ShowVideo[] | undefined,
  upTo: EpisodeRef | undefined,
  state: { finished?: EpisodeRef; floor?: EpisodeRef; episodes: ReadonlyArray<EpisodeRef & { watched: boolean }> },
  count: number,
  now: number,
): DeviceNext | undefined {
  const regular = orderedEpisodes(videos).filter((entry) => entry.season > 0);
  if (!regular.length) return undefined;
  const marked = new Map(state.episodes.map((mark) => [`${mark.season}:${mark.episode}`, mark.watched]));
  const next: DeviceNextEpisode[] = [];
  const watched: EpisodeRef[] = [];
  const seen = new Set<string>();
  for (const { season, episode, video } of regular) {
    const key = `${season}:${episode}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const passed = markerCovers(upTo, { season, episode });
    if (marked.get(key) ?? (markerCovers(state.finished, { season, episode }) || markerCovers(state.floor, { season, episode }))) watched.push({ season, episode });
    else if (!passed && next.length < count && !(Date.parse(String(video.released ?? "")) > now)) {
      const videoId = typeof video.id === "string" ? video.id.trim() : "";
      const title = String(video.name ?? video.title ?? "").trim();
      if (videoId) next.push({ season, episode, videoId, ...(title ? { title } : {}) });
    }
  }
  return { next, watched };
}

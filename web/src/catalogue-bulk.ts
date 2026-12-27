import type { CatalogueBulkRequest, Video } from "./types";

export function catalogueBulkRequest(input: {
  scope: "season" | "series";
  season?: number;
  title: string;
  media: Record<string, unknown>;
  videos: readonly Video[];
}): CatalogueBulkRequest {
  return {
    scope: input.scope,
    ...(input.scope === "season" && input.season !== undefined ? { season: input.season } : {}),
    title: input.title,
    media: input.media,
    episodes: input.videos.flatMap((video) => {
      const id = video.id == null ? "" : String(video.id).trim();
      return id ? [{
        id,
        ...(video.season != null ? { season: video.season } : {}),
        ...(video.episode != null ? { episode: video.episode } : {}),
        ...(video.title || video.name ? { title: video.title || video.name } : {}),
        ...(video.released ? { released: String(video.released) } : {}),
      }] : [];
    }),
  };
}

/** The episodes a show's files hold, a file with several ("S01E01E02", "S01E01-E03") included. */
export function heldEpisodes(files: ReadonlyArray<{ path: string; season?: number | null; episode?: number | null }>): Array<{ season: number; episode: number }> {
  return files.flatMap((file) => {
    const joined = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]*e(\d{1,3})(?:[ ._-]*e\d{1,3})*[ ._-]*e(\d{1,3})(?!\d)/i.exec(file.path.split("/").at(-1)!);
    const [season, first, last] = joined ? [Number(joined[1]), Number(joined[2]), Number(joined[3])] : [0, 0, 0];
    return [
      ...(Number.isInteger(file.season) && Number.isInteger(file.episode) ? [{ season: file.season!, episode: file.episode! }] : []),
      ...(last > first && last - first < 20 ? Array.from({ length: last - first + 1 }, (_, index) => ({ season, episode: first + index })) : []),
    ];
  });
}

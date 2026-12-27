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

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

/** The episodes of a file that holds several, as the server's `joinedEpisodes` reads them. */
function joinedEpisodes(name: string): Array<{ season: number; episode: number }> {
  const found = /(?:^|[^a-z0-9])s(\d{1,2})[ ._-]*e(\d{1,3})((?:[ ._]*-[ ._]*(?:s\1[ ._]*)?e\d{1,3}|-\d{2}(?=[ ._)\]]|$)|[ ._]*e\d{1,3})+)(?!\d)/i.exec(name.replace(/\.[^.]+$/, ""));
  if (!found) return [];
  const season = Number(found[1]);
  const numbers = [Number(found[2])];
  for (const [part, digits] of found[3].matchAll(/[ ._]*-?[ ._]*(?:s\d{1,2}[ ._]*)?e?(\d{1,3})/gi)) {
    const [last, next] = [numbers.at(-1)!, Number(digits)];
    if (part.includes("-") && next > last) for (let between = last + 1; between < next; between += 1) numbers.push(between);
    numbers.push(next);
  }
  return numbers.map((episode) => ({ season, episode }));
}

/** The episodes a show's files hold, each of a file with several included. */
export function heldEpisodes(files: ReadonlyArray<{ path: string; season?: number | null; episode?: number | null }>): Array<{ season: number; episode: number; path: string }> {
  return files.flatMap((file) => [
    ...(Number.isInteger(file.season) && Number.isInteger(file.episode) ? [{ season: file.season!, episode: file.episode!, path: file.path }] : []),
    ...joinedEpisodes(file.path.split("/").at(-1)!).map((episode) => ({ ...episode, path: file.path })),
  ]);
}

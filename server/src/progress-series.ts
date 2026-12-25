export interface ProgressSeries { id: string; name: string; season: number; episode: number }

/** `series:<stremio series id>:<season>:<episode>`, the key the player reports episodes
 *  under. The id is greedy so a namespaced one (`kitsu:12345`) survives. */
const EPISODE_KEY = /^series:(.+):(\d+):(\d+)$/;

/** What the client puts between a show and an episode in a title. */
const TITLE_SEPARATOR = " · ";

function nameFromTitle(title: string): string {
  const at = title.indexOf(TITLE_SEPARATOR);
  return at < 0 ? title : title.slice(0, at);
}

/** The series an entry belongs to, from the stored field first and from a Stremio
 *  video id second. Anything else — a movie, a local file — answers undefined. */
export function seriesOf(
  key: string,
  record: { title: string; series?: ProgressSeries },
): ProgressSeries | undefined {
  if (record.series && typeof record.series.id === "string" && record.series.id) return record.series;
  const match = EPISODE_KEY.exec(key);
  if (!match) return undefined;
  return { id: match[1]!, name: nameFromTitle(record.title), season: Number(match[2]), episode: Number(match[3]) };
}

/** Newest first, one row per series. Entries with no series pass through untouched,
 *  and the input order is not relied on. */
export function groupSeriesProgress<T extends { key: string; title: string; updatedAt: string; series?: ProgressSeries }>(
  entries: T[],
): Array<T & { series?: ProgressSeries }> {
  const resolved = entries.map((entry) => ({ entry, series: seriesOf(entry.key, entry) }));
  resolved.sort((a, b) => b.entry.updatedAt.localeCompare(a.entry.updatedAt));
  const seen = new Set<string>();
  const rows: Array<T & { series?: ProgressSeries }> = [];
  for (const { entry, series } of resolved) {
    if (!series) { rows.push(entry); continue; }
    if (seen.has(series.id)) continue;
    seen.add(series.id);
    rows.push({ ...entry, series });
  }
  return rows;
}

/** How far into a show the account has got. The marker of the last finished episode gives way to the
 *  episode being watched now, so while one is open everything before it counts; read as "never
 *  watched", the show would be followed from its first episode again. */
export function watchedUpTo(
  data: { watchedSeries?: unknown; progress?: unknown },
  id: string,
): { season: number; episode: number; updatedAt?: string } | undefined {
  const marker = (data.watchedSeries as Record<string, { season: number; episode: number; updatedAt?: string }> | undefined)?.[id];
  let open: { season: number; episode: number; at: string } | undefined;
  for (const [key, row] of Object.entries((data.progress ?? {}) as Record<string, { title: string; updatedAt: string; series?: ProgressSeries }>)) {
    const series = seriesOf(key, row);
    if (series?.id !== id || series.season < 1 || (open && open.at >= row.updatedAt)) continue;
    open = { season: series.season, episode: series.episode - 1, at: row.updatedAt };
  }
  // A tracker or a mark made by hand may leave a marker behind the episode being watched.
  const further = open && (!marker || open.season > marker.season || (open.season === marker.season && open.episode > marker.episode));
  if (open && further) return { season: open.season, episode: open.episode };
  return marker && { season: marker.season, episode: marker.episode, updatedAt: marker.updatedAt };
}

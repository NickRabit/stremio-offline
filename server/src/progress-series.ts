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

/** The last finished episode of a show. */
export const finishedUpTo = (data: { watchedSeries?: unknown }, id: string): { season: number; episode: number; updatedAt?: string } | undefined =>
  (data.watchedSeries as Record<string, { season: number; episode: number; updatedAt?: string }> | undefined)?.[id];

/** How far into a show the account has got. The marker of the last finished episode gives way to the
 *  episode being watched now, so while one is open everything before it counts; read as "never
 *  watched", the show would be followed from its first episode again. */
export function watchedUpTo(
  data: { watchedSeries?: unknown; progress?: unknown },
  id: string,
): { season: number; episode: number; updatedAt?: string } | undefined {
  const marker = finishedUpTo(data, id);
  let open: { season: number; episode: number; at: string } | undefined;
  for (const [key, row] of Object.entries((data.progress ?? {}) as Record<string, { title: string; updatedAt: string; series?: ProgressSeries }>)) {
    const series = seriesOf(key, row);
    if (series?.id !== id || series.season < 1 || (open && open.at >= row.updatedAt)) continue;
    open = { season: series.season, episode: series.episode - 1, at: row.updatedAt };
  }
  // A tracker or a mark made by hand may leave a marker behind the episode being watched.
  const further = open && (!marker || open.season > marker.season || (open.season === marker.season && open.episode > marker.episode));
  // The time says from when watched episodes may be deleted; a show with nothing finished has none.
  if (open && further) return { season: open.season, episode: open.episode, ...(marker && { updatedAt: open.at }) };
  return marker && { season: marker.season, episode: marker.episode, updatedAt: marker.updatedAt };
}

/** The same over every id one title goes by: a show followed under one of them may have been watched
 *  under another. The furthest place answers with the latest time any of them was watched, because
 *  watched episodes are deleted a while after that time and a rewatch has to put it off. */
export function furthestWatched<T extends { season: number; episode: number; updatedAt?: string }>(
  ids: readonly string[],
  watched: (id: string) => T | undefined,
): T | undefined {
  let furthest: T | undefined;
  let latest = "";
  for (const id of ids) {
    const at = watched(id);
    if (at?.updatedAt && at.updatedAt > latest) latest = at.updatedAt;
    if (at && (!furthest || at.season > furthest.season || (at.season === furthest.season && at.episode > furthest.episode))) furthest = at;
  }
  return furthest?.updatedAt ? { ...furthest, updatedAt: latest } : furthest;
}

/** The marker moved to an episode that has another one after it, so it is no longer the end. */
export function movedBack<T extends { season: number; episode: number; ended?: true }>(
  marker: T,
  season: number,
  episode: number,
): Omit<T, "ended"> {
  const { ended: _ended, ...rest } = marker;
  return { ...rest, season, episode };
}

const ENDED_LOOKUPS = 4;

/** The shows whose next episode is looked up when only `limit` may be: the newest ones that still
 *  have one, and a few of those that had run out, others every hour, so a new season is noticed. */
export function markersToAsk<T extends { updatedAt: string; ended?: true }>(
  owing: ReadonlyArray<[string, T]>,
  limit: number,
  now: number,
): Array<[string, T]> {
  const sorted = [...owing].sort((a, b) => b[1].updatedAt.localeCompare(a[1].updatedAt) || a[0].localeCompare(b[0]));
  if (sorted.length <= limit) return sorted;
  const ended = sorted.filter(([, marker]) => marker.ended);
  const running = sorted.filter(([, marker]) => !marker.ended).slice(0, limit - Math.min(ENDED_LOOKUPS, ended.length));
  const room = limit - running.length;
  const from = ended.length > room ? (Math.floor(now / 3_600_000) * room) % ended.length : 0;
  return [...running, ...[...ended.slice(from), ...ended.slice(0, from)].slice(0, room)];
}

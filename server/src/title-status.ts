export const TITLE_STATUSES = ["watching", "planned", "finished", "dropped"] as const;
export type TitleStatus = typeof TITLE_STATUSES[number];

export interface StoredTitleStatus {
  status: TitleStatus;
  updatedAt: string;
  ids: string[];
  name?: string;
}

export interface TitleStatusAnswer {
  enabled: boolean;
  status: TitleStatus | null;
  explicit: boolean;
}

export function isTitleStatus(value: unknown): value is TitleStatus {
  return typeof value === "string" && (TITLE_STATUSES as readonly string[]).includes(value);
}

export function titleStatusKey(type: "movie" | "series", id: string): string {
  return `${type}:${id}`;
}

/** The stored entry for any of the ids, newest first if two keys hold the same title. */
export function storedStatusOf(
  all: Record<string, StoredTitleStatus>,
  type: "movie" | "series",
  ids: string[],
): StoredTitleStatus | undefined {
  let newest: StoredTitleStatus | undefined;
  for (const id of ids) {
    const entry = all[titleStatusKey(type, id)];
    if (!entry) continue;
    if (!newest || Date.parse(entry.updatedAt) > Date.parse(newest.updatedAt)) newest = entry;
  }
  return newest;
}

/** The statuses left once those of one title chosen before `at` are taken out, or nothing when it
 *  has none: a manual watched mark takes over from them, and an unmark after it must not bring an
 *  older choice back. */
export function withoutStatusesBefore(
  all: Record<string, StoredTitleStatus>,
  type: "movie" | "series",
  ids: readonly string[],
  at: Date,
): Record<string, StoredTitleStatus> | undefined {
  const older = Object.entries(all).filter(([key, entry]) => key.startsWith(`${type}:`)
    && Date.parse(entry.updatedAt) < at.getTime()
    && (ids.some((id) => key === titleStatusKey(type, id)) || entry.ids.some((id) => ids.includes(id))));
  if (!older.length) return undefined;
  const next = { ...all };
  for (const [key] of older) delete next[key];
  return next;
}

export function effectiveTitleStatus(input: {
  stored?: StoredTitleStatus;
  lastActivity?: string;
  filmWatched: boolean;
  started: boolean;
  starred: boolean;
}): { status: TitleStatus | null; explicit: boolean } {
  if (input.stored && isTitleStatus(input.stored.status)
    && (input.lastActivity === undefined
      || Date.parse(input.stored.updatedAt) >= Date.parse(input.lastActivity))) {
    return { status: input.stored.status, explicit: true };
  }
  const derived = input.filmWatched ? "finished"
    : input.started ? "watching"
    : input.starred ? "planned"
    : null;
  return { status: derived, explicit: false };
}

/** `${type}:${id}` for every id of every effectively dropped title → its status updatedAt. */
export function droppedIndex(all: Record<string, StoredTitleStatus>): Map<string, string> {
  const index = new Map<string, string>();
  for (const [key, entry] of Object.entries(all)) {
    if (entry.status !== "dropped") continue;
    const type = key.startsWith("movie:") ? "movie" : key.startsWith("series:") ? "series" : undefined;
    if (!type) continue;
    for (const id of entry.ids) {
      const alias = titleStatusKey(type, id);
      const current = index.get(alias);
      if (!current || Date.parse(entry.updatedAt) > Date.parse(current)) index.set(alias, entry.updatedAt);
    }
  }
  return index;
}

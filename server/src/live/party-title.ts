import path from "node:path";
import type { MetaItem } from "../types.js";
import type { LiveTitle } from "./messages.js";
import type { OwnTitle } from "./party.js";

export interface PartyViewer { id: string; role: "admin" | "user"; catalogue: boolean; language: string }

export interface PartyTitleDeps {
  meta(type: string, id: string, viewer: PartyViewer): Promise<MetaItem | null>;
  /** Refuses a file the viewer may not see. */
  file(value: string, viewer: PartyViewer): Promise<string>;
  /** The name the library keeps for a file, when it knows one. */
  fileName(value: string): string | undefined;
  /** The file after this one, among those the viewer may see. */
  nextFile(value: string, viewer: PartyViewer): Promise<string | undefined>;
  copies(type: string, id: string, viewer: PartyViewer): Promise<Array<{ path: string }>>;
  /** Refuses an item the viewer has no grant for. */
  remote(libraryId: string, itemId: string, viewer: PartyViewer): Promise<{ name: string; episode?: string; poster?: string }>;
}

const ASK_ROUNDS = 6;
const SERIES_LAST = Number.MAX_SAFE_INTEGER;
interface Episode { season: number; episode: number; name?: string }

const episodesOf = (meta: MetaItem): Episode[] => (meta.videos ?? []).flatMap((video) => {
  const season = Number(video.season);
  const episode = Number(video.episode ?? video.number);
  if (!Number.isInteger(season) || !Number.isInteger(episode)) return [];
  const name = [video.title, video.name].find((value): value is string => typeof value === "string" && value.trim() !== "");
  return [{ season, episode, ...(name ? { name } : {}) }];
}).sort((a, b) => (a.season || SERIES_LAST) - (b.season || SERIES_LAST) || a.episode - b.episode);

const episodeLabel = (episode: Episode) => `S${episode.season} · E${episode.episode}${episode.name ? ` · ${episode.name}` : ""}`;
const stem = (value: string) => path.posix.basename(value).replace(/\.[^.]+$/, "");

/** How one account opens a title, or nothing when it may not. The words come from what that account
 *  may read, never from the device that started the party. */
export async function ownTitle(deps: PartyTitleDeps, viewer: PartyViewer, title: LiveTitle): Promise<OwnTitle | undefined> {
  if (title.kind === "file") {
    const seen = await deps.file(title.path, viewer).then(() => true, () => false);
    return seen ? { title, name: deps.fileName(title.path) ?? stem(title.path) } : undefined;
  }
  if (title.kind === "remote") {
    const item = await deps.remote(title.libraryId, title.itemId, viewer).catch(() => undefined);
    return item && { title, ...item };
  }
  if (viewer.catalogue) {
    const meta = await deps.meta(title.type, title.id, viewer).catch(() => null);
    if (meta) {
      const listed = title.season === undefined ? [] : episodesOf(meta);
      const episode = listed.find((entry) => entry.season === title.season && entry.episode === title.episode);
      if (title.season === undefined || !listed.length || episode) {
        return {
          title, name: meta.name,
          ...(title.season === undefined ? {} : { episode: episodeLabel(episode ?? { season: title.season, episode: title.episode! }) }),
          ...(typeof meta.poster === "string" ? { poster: meta.poster } : {}),
        };
      }
    }
  }
  const id = title.season === undefined ? title.id : `${title.id}:${title.season}:${title.episode}`;
  const copy = (await deps.copies(title.type, id, viewer).catch(() => []))[0];
  return copy && { title: { kind: "file", path: copy.path }, name: deps.fileName(copy.path) ?? stem(copy.path) };
}

/** What follows, as the account that asks sees it. */
export async function nextTitle(deps: PartyTitleDeps, viewer: PartyViewer, title: LiveTitle): Promise<LiveTitle | undefined> {
  if (title.kind === "file") {
    const next = await deps.nextFile(title.path, viewer).catch(() => undefined);
    return next === undefined ? undefined : { kind: "file", path: next };
  }
  if (title.kind !== "title" || title.season === undefined || !viewer.catalogue) return undefined;
  const meta = await deps.meta(title.type, title.id, viewer).catch(() => null);
  const listed = meta ? episodesOf(meta) : [];
  const at = listed.findIndex((entry) => entry.season === title.season && entry.episode === title.episode);
  const next = at < 0 ? undefined : listed[at + 1];
  if (!next || (next.season === 0) !== (title.season === 0)) return undefined;
  return { ...title, season: next.season, episode: next.episode };
}

const same = (a: LiveTitle | undefined, b: LiveTitle) => a?.kind === "file" && b.kind === "file" && a.path === b.path;

/** Whether `wanted` belongs beside what plays: an episode of the same show, or the file before or
 *  after. Anything else is another title, which only the host puts on. */
export async function besides(deps: PartyTitleDeps, viewer: PartyViewer, current: LiveTitle, wanted: LiveTitle): Promise<boolean> {
  if (current.kind === "title" && wanted.kind === "title") return current.type === "series" && wanted.type === "series" && current.id === wanted.id;
  if (current.kind !== "file" || wanted.kind !== "file") return false;
  return same(wanted, current) || same(await nextTitle(deps, viewer, current), wanted) || same(await nextTitle(deps, viewer, wanted), current);
}

/** How each account opens a title, those included that joined while the others were asked. An answer
 *  counts only under the rights its account has once all of them are in. */
export async function ownForAll(
  people: () => string[], version: (userId: string) => number | undefined, open: (userId: string) => Promise<OwnTitle | undefined>,
): Promise<Map<string, OwnTitle>> {
  const asked = new Map<string, number | undefined>();
  const own = new Map<string, OwnTitle>();
  const missing = () => people().filter((userId) => !asked.has(userId) || asked.get(userId) !== version(userId));
  for (let round = 0; round < ASK_ROUNDS && missing().length; round += 1) {
    await Promise.all(missing().map(async (userId) => {
      asked.set(userId, version(userId));
      own.delete(userId);
      const theirs = await open(userId).catch(() => undefined);
      if (theirs) own.set(userId, theirs);
    }));
  }
  for (const userId of missing()) own.delete(userId);
  return own;
}

/** Asks again when the account's rights changed while the answer was looked for. */
export async function underOneSetOfRights<T>(version: () => number | undefined, ask: () => Promise<T>): Promise<T | undefined> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const before = version();
    if (before === undefined) return undefined;
    const answer = await ask();
    if (version() === before) return answer;
  }
  return undefined;
}

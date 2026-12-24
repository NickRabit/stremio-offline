import type { HomeCard, HomeOrderEntry, HomeRowId } from "../../server/src/home";
import type { HomeRows } from "./home-state";

export interface CachedHome { order: HomeOrderEntry[]; rows: HomeRows }

export const HOME_CACHE_PREFIX = "home-cache:";
export const HOME_CACHE_MAX_BYTES = 600_000;
// `remoteArtworkPath`, `remoteLibraryArtworkPath` and the library mosaic all start here.
const REMOTE_ARTWORK_PREFIX = "/api/remote-libraries/";
// `stableKeyOfRemote` is the only builder of an `m:` key. `f:`, `t:`, `a:` and `u:` name another source.
const namesRemoteWriter = (stableKey: string): boolean => stableKey.startsWith("m:");
// Raise it by hand whenever the stored shape (the JSON written by `writeHomeCache` or the `HomeCard` fields the page reads) changes.
export const HOME_CACHE_FORMAT = 2;

const keyFor = (account: string) => `${HOME_CACHE_PREFIX}${account}`;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type FieldType = "str" | "num" | "arr" | "progress" | "candidate";
const CARD_FIELDS: Record<HomeCard["kind"], Record<string, FieldType>> = {
  remote: { key: "str", title: "str", provider: "str", libraryId: "str", libraryName: "str", itemId: "str", itemType: "str", updatedAt: "str" },
  "resume-file": { key: "str", title: "str", path: "str", updatedAt: "str", progress: "progress", forgetKeys: "arr" },
  "resume-catalogue": { key: "str", title: "str", type: "str", id: "str", name: "str", updatedAt: "str", forgetKeys: "arr" },
  completed: { key: "str", title: "str", path: "str", completedAt: "str" },
  favorite: { key: "str", path: "str", itemKind: "str", label: "str" },
  "favorite-catalogue": { key: "str", type: "str", id: "str", name: "str" },
  recent: { key: "str", path: "str", label: "str", addedAt: "str", libraryId: "str" },
  episode: { key: "str", followId: "str", type: "str", metaId: "str", name: "str", released: "str", season: "num", episode: "num" },
  discovery: { key: "str", type: "str", id: "str", name: "str", title: "str" },
  "list-title": { key: "str", type: "str", id: "str", name: "str", title: "str", available: "arr" },
  tonight: { key: "str", path: "str", itemKind: "str", label: "str", libraryId: "str" },
  confirm: { key: "str", libraryId: "str", library: "str", label: "str", path: "str", candidate: "candidate" },
};

const OPTIONAL_STRINGS = ["poster", "wide", "subtitle", "seriesPath", "seriesName", "series", "episodeName", "addonKey", "mediaSourceId"];
const OPTIONAL_NUMBERS = ["season", "episode"];

const validProgress = (value: unknown): boolean =>
  isRecord(value) && typeof value.position === "number" && typeof value.duration === "number";

const validField = (type: FieldType, value: unknown): boolean => {
  if (type === "str") return typeof value === "string";
  if (type === "num") return typeof value === "number";
  if (type === "arr") return Array.isArray(value) && value.every((entry) => typeof entry === "string");
  if (type === "progress") return validProgress(value);
  return isRecord(value) && typeof value.name === "string";
};

function validCard(item: unknown): boolean {
  if (!isRecord(item) || typeof item.kind !== "string") return false;
  if (!Object.prototype.hasOwnProperty.call(CARD_FIELDS, item.kind)) return false;
  const fields = CARD_FIELDS[item.kind as HomeCard["kind"]];
  for (const [name, type] of Object.entries(fields)) {
    if (!validField(type, item[name])) return false;
  }
  if (item.progress !== undefined && !validProgress(item.progress)) return false;
  if (OPTIONAL_STRINGS.some((name) => item[name] !== undefined && typeof item[name] !== "string")) return false;
  // An addon may send its year as a number; the caption prints either, so it must not cost the stored Home.
  if (item.year !== undefined && typeof item.year !== "string" && typeof item.year !== "number") return false;
  return OPTIONAL_NUMBERS.every((name) => item[name] === undefined || typeof item[name] === "number");
}

const isRemoteArtwork = (value: string): boolean => {
  try {
    return new URL(value, "https://cache.invalid").pathname.startsWith(REMOTE_ARTWORK_PREFIX);
  } catch {
    return false;
  }
};

function withoutRemoteArtwork(card: HomeCard): HomeCard {
  let next = card;
  if ("poster" in next && typeof next.poster === "string" && isRemoteArtwork(next.poster)) {
    const { poster: _poster, ...rest } = next;
    next = rest;
  }
  if (typeof next.wide === "string" && isRemoteArtwork(next.wide)) {
    const { wide: _wide, ...rest } = next;
    next = rest;
  }
  return next;
}

function redactResumeCatalogue(card: Extract<HomeCard, { kind: "resume-catalogue" }>): HomeCard {
  const dropKey = card.stableKey !== undefined && namesRemoteWriter(card.stableKey);
  if (card.remote === undefined && !dropKey) return card;
  const { remote: _remote, stableKey, ...rest } = card;
  return !dropKey && stableKey !== undefined ? { ...rest, stableKey } : rest;
}

function redactListTitle(card: Extract<HomeCard, { kind: "list-title" }>): HomeCard | undefined {
  // These libraries alone make the title visible. Until the row answers, it stays hidden.
  if (card.remoteOrigins !== undefined && card.remoteOrigins.length > 0) return undefined;
  // A child's card opens straight in its library; with no local copy that library is all it has.
  if (card.remote !== undefined && card.local === undefined) return undefined;
  const available = card.available.filter((entry) => entry === "local");
  if (card.remote === undefined && available.length === card.available.length) return withoutRemoteArtwork(card);
  const { remote: _remote, ...rest } = card;
  return withoutRemoteArtwork({ ...rest, available });
}

function redactCard(card: HomeCard): HomeCard | undefined {
  if (card.kind === "remote") return undefined;
  if (card.kind === "list-title") return redactListTitle(card);
  if (card.kind === "resume-catalogue") return withoutRemoteArtwork(redactResumeCatalogue(card));
  if (card.kind === "confirm" && typeof card.candidate.poster === "string" && isRemoteArtwork(card.candidate.poster)) {
    const { poster: _poster, ...candidate } = card.candidate;
    return withoutRemoteArtwork({ ...card, candidate });
  }
  return withoutRemoteArtwork(card);
}

/** One row's cards without what only a media server's own answer may show; the same array when
 *  nothing had to go. */
export function redactCards(cards: HomeCard[]): HomeCard[] {
  const items = cards.flatMap((item) => {
    const redacted = redactCard(item);
    return redacted === undefined ? [] : [redacted];
  });
  return items.length === cards.length && items.every((item, index) => item === cards[index]) ? cards : items;
}

/** The cached Home with every grant-dependent part removed. A media-server card, target or
 *  picture is drawn again only when that row's own answer brings it back. */
export function redactCachedHome(home: CachedHome): CachedHome {
  const rows: HomeRows = {};
  let changed = false;
  for (const [id, row] of Object.entries(home.rows)) {
    if (!row) continue;
    const items = redactCards(row.items);
    const same = items === row.items;
    if (!same) changed = true;
    // A row the redaction emptied is left out, so it waits for its answer instead of reading as empty.
    if (items.length === 0 && row.items.length > 0) continue;
    rows[id as HomeRowId] = same ? row : { ...row, items };
  }
  return changed ? { order: home.order, rows } : home;
}

/** The account's last Home, or null when there is none, it is from another format, or
 *  storage is unavailable or holds something unreadable. Every returned row is "ok", settled and
 *  request 0. Grant-dependent parts are omitted from the result; the stored payload is left as written. */
export function readHomeCache(account: string): CachedHome | null {
  try {
    const stored = localStorage.getItem(keyFor(account));
    if (stored === null) return null;
    const value: unknown = JSON.parse(stored);
    if (!isRecord(value) || value.format !== HOME_CACHE_FORMAT) return null;
    if (!Array.isArray(value.order) || !value.order.every((entry) => isRecord(entry) && typeof entry.id === "string")) return null;
    if (!isRecord(value.rows)) return null;

    const order = value.order.map((entry) => ({
      id: (entry as Record<string, unknown>).id as HomeRowId,
      ...(typeof (entry as Record<string, unknown>).title === "string" ? { title: (entry as Record<string, string>).title } : {}),
      ...((entry as Record<string, unknown>).shuffle === true ? { shuffle: true as const } : {}),
      ...((entry as Record<string, unknown>).spotlight === true ? { spotlight: true as const } : {}),
    }));
    const rows: HomeRows = {};
    for (const [id, row] of Object.entries(value.rows)) {
      if (!isRecord(row) || !Array.isArray(row.items)) return null;
      if (!row.items.every(validCard)) return null;
      rows[id as HomeRowId] = {
        status: "ok",
        items: row.items as HomeCard[],
        hasMore: row.hasMore === true,
        ...(typeof row.title === "string" ? { title: row.title } : {}),
        ...(typeof row.total === "number" ? { total: row.total } : {}),
        partial: row.partial === true,
        request: 0,
        settled: true,
      };
    }
    return redactCachedHome({ order, rows });
  } catch { return null; }
}

/** Stores the order and every row that has cards or was answered. An answered empty row is
 *  kept so the next start knows not to draw a skeleton for it. Skips silently when the JSON is over HOME_CACHE_MAX_BYTES or
 *  storage throws. */
export function writeHomeCache(account: string, order: HomeOrderEntry[], rows: HomeRows): void {
  try {
    const storedRows = Object.fromEntries(Object.entries(rows).flatMap(([id, row]) =>
      row && (row.items.length > 0 || row.status === "ok" || row.settled)
        ? [[id, {
            items: row.items,
            hasMore: row.hasMore,
            ...(row.title ? { title: row.title } : {}),
            ...(row.total !== undefined ? { total: row.total } : {}),
            partial: row.partial,
          }]]
        : []));
    const json = JSON.stringify({ format: HOME_CACHE_FORMAT, order, rows: storedRows });
    if (new TextEncoder().encode(json).length > HOME_CACHE_MAX_BYTES) return;
    localStorage.setItem(keyFor(account), json);
  } catch { /* storage may be unavailable or full */ }
}

/** Removes every key that starts with HOME_CACHE_PREFIX. */
export function clearHomeCache(): void {
  try {
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(HOME_CACHE_PREFIX)) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch { /* storage may be unavailable */ }
}

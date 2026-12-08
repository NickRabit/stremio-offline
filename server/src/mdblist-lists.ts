import type { FetchLike } from "./debrid.js";
import { AppError } from "./errors.js";
import {
  mdblistPaused,
  noteMdblistQuota,
  pauseMdblist,
} from "./mdblist.js";
import { guardedBody, guardedFetch, OutboundError } from "./outbound.js";
import { cancelResponseBody, readLimitedBody } from "./response-body.js";
import { IMDB_ID } from "./tmdb.js";

const API = "https://api.mdblist.com";
const INFO_TIMEOUT_MS = 5_000;
const INFO_MAX_BYTES = 1024 * 1024;
const ITEMS_TIMEOUT_MS = 20_000;
const ITEMS_MAX_BYTES = 4 * 1024 * 1024;
const PATH_PART = /^[A-Za-z0-9_.-]{1,100}$/;

export interface MdblistListInfo {
  id: number;
  name: string;
  user: string;
  slug: string;
  items: number;
  mediatype?: "movie" | "show";
  url: string;
  description?: string;
}

export interface MdblistListItem {
  type: "movie" | "series";
  titleId: string;
  name: string;
  year?: string;
  poster?: string;
}

export type MdblistRef = { user: string; slug: string } | { id: number };

export class MdblistError extends AppError {
  constructor(readonly kind: "unavailable" | "notFound" | "quota" | "noKey") {
    const details = {
      unavailable: ["MDBList could not be reached. Try again later.", "err.mdblistUnavailable", 502],
      notFound: ["No public MDBList list was found.", "err.mdblistListNotFound", 404],
      quota: ["MDBList's limit is used up for now. Try again later.", "err.mdblistQuota", 429],
      noKey: ["MDBList needs a key in Settings → Services.", "err.mdblistNoKey", 409],
    } as const;
    const [message, messageKey, status] = details[kind];
    super(message, messageKey, status);
    this.name = "MdblistError";
  }
}

const refKey = (ref: MdblistRef): string =>
  "id" in ref ? `id:${ref.id}` : `name:${ref.user}/${ref.slug}`;

export function parseMdblistListUrl(value: string): MdblistRef | undefined {
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const id = Number(trimmed);
    return Number.isSafeInteger(id) && id > 0 ? { id } : undefined;
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:")
    || (url.hostname !== "mdblist.com" && url.hostname !== "www.mdblist.com")) {
    return undefined;
  }
  const match = /^\/lists\/([^/]+)\/([^/]+)\/?$/.exec(url.pathname);
  if (!match || !PATH_PART.test(match[1]!) || !PATH_PART.test(match[2]!)) return undefined;
  return { user: match[1]!, slug: match[2]! };
}

interface RawInfo {
  id?: unknown;
  user_name?: unknown;
  name?: unknown;
  slug?: unknown;
  description?: unknown;
  mediatype?: unknown;
  items?: unknown;
  private?: unknown;
}

const mapInfo = (raw: unknown): MdblistListInfo | undefined => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const row = raw as RawInfo;
  if (row.private === true || !Number.isSafeInteger(row.id) || Number(row.id) <= 0) return undefined;
  if (typeof row.user_name !== "string" || !PATH_PART.test(row.user_name)) return undefined;
  if (typeof row.slug !== "string" || !PATH_PART.test(row.slug)) return undefined;
  if (typeof row.name !== "string" || !row.name.trim()) return undefined;
  const items = typeof row.items === "number" && Number.isSafeInteger(row.items) && row.items >= 0 ? row.items : 0;
  return {
    id: Number(row.id),
    name: row.name,
    user: row.user_name,
    slug: row.slug,
    items,
    ...(row.mediatype === "movie" || row.mediatype === "show" ? { mediatype: row.mediatype } : {}),
    url: `https://mdblist.com/lists/${encodeURIComponent(row.user_name)}/${encodeURIComponent(row.slug)}`,
    ...(typeof row.description === "string" && row.description.trim() ? { description: row.description } : {}),
  };
};

async function request(
  path: string,
  apiKey: string,
  opts: { fetchImpl?: FetchLike; signal?: AbortSignal },
  limits: { timeout: number; maxBytes: number },
): Promise<unknown> {
  const key = apiKey.trim();
  if (!key) throw new MdblistError("noKey");
  if (mdblistPaused()) throw new MdblistError("quota");
  const url = new URL(`${API}${path}`);
  url.searchParams.set("apikey", key);
  const read = async (response: Response, signal: AbortSignal): Promise<unknown> => {
    noteMdblistQuota(response.headers);
    if (response.status === 429) {
      pauseMdblist(response.headers.get("retry-after"));
      cancelResponseBody(response);
      throw new MdblistError("quota");
    }
    if (response.status === 404) {
      cancelResponseBody(response);
      throw new MdblistError("notFound");
    }
    if (!response.ok) {
      cancelResponseBody(response);
      throw new MdblistError("unavailable");
    }
    try {
      return JSON.parse(new TextDecoder().decode(await readLimitedBody(response, limits.maxBytes, signal))) as unknown;
    } catch (error) {
      if (error instanceof MdblistError) throw error;
      throw new MdblistError("unavailable");
    }
  };
  try {
    // guardedFetch already takes a host slot; passing it into guardedBody would take a second
    // one for the same request, as the ratings client in mdblist.ts also avoids.
    const options = { signal: opts.signal, deadlineMs: limits.timeout };
    return opts.fetchImpl === undefined || opts.fetchImpl === guardedFetch
      ? await guardedBody(url.toString(), {}, read, options)
      : await guardedBody(url.toString(), {}, read, options, opts.fetchImpl);
  } catch (error) {
    if (error instanceof MdblistError) throw error;
    if (error instanceof OutboundError && error.code === "http-404") throw new MdblistError("notFound");
    if (error instanceof OutboundError && error.code === "http-429") throw new MdblistError("quota");
    throw new MdblistError("unavailable");
  }
}

export async function mdblistListInfo(
  ref: MdblistRef,
  apiKey: string,
  opts: { fetchImpl?: FetchLike; signal?: AbortSignal } = {},
): Promise<MdblistListInfo[]> {
  const path = "id" in ref
    ? `/lists/${encodeURIComponent(String(ref.id))}`
    : `/lists/${encodeURIComponent(ref.user)}/${encodeURIComponent(ref.slug)}`;
  const body = await request(path, apiKey, opts, { timeout: INFO_TIMEOUT_MS, maxBytes: INFO_MAX_BYTES });
  if (!Array.isArray(body)) throw new MdblistError("unavailable");
  const lists = body.flatMap((entry) => {
    const mapped = mapInfo(entry);
    return mapped ? [mapped] : [];
  });
  if (!lists.length) throw new MdblistError("notFound");
  return lists;
}

export async function mdblistSearchLists(
  query: string,
  apiKey: string,
  opts: { fetchImpl?: FetchLike; signal?: AbortSignal } = {},
): Promise<MdblistListInfo[]> {
  const path = `/lists/search?${new URLSearchParams({ query }).toString()}`;
  const body = await request(path, apiKey, opts, { timeout: INFO_TIMEOUT_MS, maxBytes: INFO_MAX_BYTES });
  if (!Array.isArray(body)) throw new MdblistError("unavailable");
  return body.flatMap((entry) => {
    const mapped = mapInfo(entry);
    return mapped ? [mapped] : [];
  }).slice(0, 30);
}

interface RawItem {
  mediatype?: unknown;
  imdb_id?: unknown;
  ids?: { imdb?: unknown } | null;
  title?: unknown;
  release_year?: unknown;
  poster?: unknown;
  rank?: unknown;
}

const httpsPoster = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  try {
    return new URL(value).protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
};

export async function mdblistListItems(
  id: number,
  apiKey: string,
  opts: { fetchImpl?: FetchLike; signal?: AbortSignal } = {},
): Promise<{ items: MdblistListItem[]; skipped: number; truncated: boolean }> {
  const path = `/lists/${encodeURIComponent(String(id))}/items?${new URLSearchParams({
    limit: "1000",
    offset: "0",
    append_to_response: "poster",
  }).toString()}`;
  const body = await request(path, apiKey, opts, { timeout: ITEMS_TIMEOUT_MS, maxBytes: ITEMS_MAX_BYTES });
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new MdblistError("unavailable");
  const envelope = body as { movies?: unknown; shows?: unknown; pagination?: { total?: unknown } };
  if (!Array.isArray(envelope.movies) || !Array.isArray(envelope.shows)) throw new MdblistError("unavailable");

  type Candidate = { item: MdblistListItem; rank: number; movie: boolean; order: number };
  const candidates: Candidate[] = [];
  let skipped = 0;
  let valid = 0;
  let order = 0;
  for (const [movie, rows] of [[true, envelope.movies], [false, envelope.shows]] as const) {
    for (const raw of rows) {
      const currentOrder = order++;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        skipped += 1;
        continue;
      }
      const entry = raw as RawItem;
      const imdb = typeof entry.imdb_id === "string"
        ? entry.imdb_id
        : entry.ids && typeof entry.ids === "object" && typeof entry.ids.imdb === "string"
          ? entry.ids.imdb
          : undefined;
      if (!imdb || !IMDB_ID.test(imdb)) {
        skipped += 1;
        continue;
      }
      valid += 1;
      const title = typeof entry.title === "string" ? entry.title : "";
      const yearValue = entry.release_year;
      const year = typeof yearValue === "string" || typeof yearValue === "number" ? String(yearValue) : undefined;
      const poster = httpsPoster(entry.poster);
      candidates.push({
        item: {
          type: movie ? "movie" : "series",
          titleId: imdb,
          name: Array.from(title).slice(0, 300).join(""),
          ...(year === undefined || !year ? {} : { year }),
          ...(poster === undefined ? {} : { poster }),
        },
        rank: typeof entry.rank === "number" && Number.isFinite(entry.rank) ? entry.rank : Number.POSITIVE_INFINITY,
        movie,
        order: currentOrder,
      });
    }
  }
  candidates.sort((left, right) =>
    left.rank - right.rank
    || Number(right.movie) - Number(left.movie)
    || left.order - right.order);
  const seen = new Set<string>();
  const items: MdblistListItem[] = [];
  for (const candidate of candidates) {
    const key = `${candidate.item.type}:${candidate.item.titleId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(candidate.item);
    if (items.length >= 1000) break;
  }
  const total = typeof envelope.pagination?.total === "number" && Number.isFinite(envelope.pagination.total)
    ? envelope.pagination.total
    : 0;
  return { items, skipped, truncated: total > 1000 || valid > 1000 };
}

export const mdblistListCacheKey = refKey;

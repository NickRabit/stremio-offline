import type { MetaItem } from "./types.js";
import { normalizeNamedExtra } from "./addons.js";

export type RelatedShape = "landscape" | "square";

export interface AddonRelatedEntry {
  type: "movie" | "series";
  id: string;
  key?: string;
  videoId?: string;
  name: string;
  year?: string;
  poster?: string;
  posterShape: "poster" | "square" | "landscape";
}

export interface AddonRow {
  kind: "studio" | "cast" | "collection";
  name: string;
  items: AddonRelatedEntry[];
  more?: {
    type: "movie" | "series";
    catalog: string;
    extra: Record<string, string>;
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
/** The exact form the image proxy rewrites; anything looser would reach a client unproxied. */
const PLAIN_HTTP_URL = /^https?:\/\/[^\s\u0000-\u001f\u007f-\u009f]+$/i;
const URL_PREFIX = /^(?:https?|javascript|data|file|stremio):/i;
const POSTER_SHAPES = new Set(["poster", "square", "landscape"]);

const validId = (value: unknown): value is string =>
  typeof value === "string"
  && value.length > 0
  && value.length <= 512
  && !CONTROL_CHARACTER.test(value)
  && !value.includes("://")
  && !URL_PREFIX.test(value);

const validPoster = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length > 2048 || !PLAIN_HTTP_URL.test(value)) return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
};

const sourceOf = (meta: MetaItem | null) => {
  const source = meta?.offlineRelated;
  if (!isRecord(source) || typeof source.addon !== "string" || source.addon.length === 0) return undefined;
  return { addon: source.addon, extension: source.extension };
};

function checkedEntry(
  value: unknown,
  current: { type: string; id: string },
  addon: string,
  seen: Set<string>,
): AddonRelatedEntry | undefined {
  if (!isRecord(value)) return undefined;
  const { type, id } = value;
  if (type !== "movie" && type !== "series") return undefined;
  if (!validId(id)) return undefined;
  if (value.videoId !== undefined && (type !== "series" || !validId(value.videoId))) return undefined;
  if (value.key !== undefined && (typeof value.key !== "string" || value.key.length === 0 || value.key.length > 256)) return undefined;
  if (typeof value.name !== "string") return undefined;
  const name = value.name.trim();
  if (name.length === 0 || name.length > 200) return undefined;
  if (value.year !== undefined && (typeof value.year !== "string" || !/^\d{4}$/.test(value.year))) return undefined;
  if (value.poster !== undefined && !validPoster(value.poster)) return undefined;
  if (value.posterShape !== undefined
    && (typeof value.posterShape !== "string" || !POSTER_SHAPES.has(value.posterShape))) return undefined;
  if (type === current.type && id === current.id) return undefined;

  const key = value.key as string | undefined;
  const identity = key === undefined ? `${type}\u0000${id}` : `${addon}\u0000${key}`;
  if (seen.has(identity)) return undefined;
  seen.add(identity);
  return {
    type,
    id,
    ...(key === undefined ? {} : { key: identity }),
    ...(value.videoId === undefined ? {} : { videoId: value.videoId as string }),
    name,
    ...(value.year === undefined ? {} : { year: value.year as string }),
    ...(value.poster === undefined ? {} : { poster: value.poster }),
    posterShape: (value.posterShape as AddonRelatedEntry["posterShape"] | undefined) ?? "poster",
  };
}

function checkedEntries(values: unknown[], current: { type: string; id: string }, addon: string): AddonRelatedEntry[] {
  const entries: AddonRelatedEntry[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const entry = checkedEntry(value, current, addon, seen);
    if (!entry) continue;
    entries.push(entry);
    if (entries.length === 20) break;
  }
  return entries;
}

/** The source and its checked entries, or undefined when the meta carries no
 *  usable `offlineRelated` (absent, wrong shape, unsupported version, `related` not an
 *  array, or no entry left). */
export function addonRelated(
  meta: MetaItem | null,
  current: { type: string; id: string },
): { addon: string; entries: AddonRelatedEntry[] } | undefined {
  const source = sourceOf(meta);
  if (!source || !isRecord(source.extension)) return undefined;
  const { extension } = source;
  if ((extension.v !== 1 && extension.v !== 2) || !Array.isArray(extension.related)) return undefined;

  const entries = checkedEntries(extension.related, current, source.addon);
  return entries.length ? { addon: source.addon, entries } : undefined;
}

function checkedMore(
  value: unknown,
  addon: string,
  isPinned: (addon: string, type: "movie" | "series", catalog: string, names: string[]) => boolean,
): AddonRow["more"] {
  if (!isRecord(value)
    || (value.type !== "movie" && value.type !== "series")
    || !validId(value.catalog)
    || !isRecord(value.extra)) return undefined;
  const raw = Object.entries(value.extra);
  if (raw.length < 1 || raw.length > 2) return undefined;
  const extraEntries: Array<[string, string]> = [];
  for (const [extraName, extraValue] of raw) {
    const normalized = normalizeNamedExtra(extraName, extraValue);
    if (!normalized) return undefined;
    extraEntries.push([normalized.name, normalized.value]);
  }
  extraEntries.sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
  const extra = Object.fromEntries(extraEntries);
  if (!isPinned(addon, value.type, value.catalog, Object.keys(extra))) return undefined;
  return { type: value.type, catalog: value.catalog, extra };
}

export function addonRelatedMore(
  meta: MetaItem | null,
  isPinned: (addon: string, type: "movie" | "series", catalog: string, names: string[]) => boolean,
): { addon: string; type: "movie" | "series"; catalog: string; extra: Record<string, string> } | undefined {
  const source = sourceOf(meta);
  if (!source || !isRecord(source.extension)) return undefined;
  const { extension } = source;
  if (extension.v !== 1 && extension.v !== 2) return undefined;
  const more = checkedMore(extension.relatedMore, source.addon, isPinned);
  return more ? { addon: source.addon, ...more } : undefined;
}

/** Validated v2 detail rows from the addon that supplied this meta. */
export function addonRows(
  meta: MetaItem | null,
  current: { type: string; id: string },
  isPinned: (addon: string, type: "movie" | "series", catalog: string, names: string[]) => boolean,
): { addon: string; rows: AddonRow[] } | undefined {
  const source = sourceOf(meta);
  if (!source || !isRecord(source.extension)) return undefined;
  const { extension } = source;
  if (extension.v !== 2 || !Array.isArray(extension.rows)) return undefined;

  const rows: AddonRow[] = [];
  for (const value of extension.rows) {
    if (!isRecord(value)) continue;
    if (value.kind !== "studio" && value.kind !== "cast" && value.kind !== "collection") continue;
    if (typeof value.name !== "string" || CONTROL_CHARACTER.test(value.name)) continue;
    const name = value.name.trim();
    if (name.length === 0 || name.length > 200) continue;

    const items = Array.isArray(value.items) ? checkedEntries(value.items, current, source.addon) : [];
    const more = checkedMore(value.more, source.addon, isPinned);

    if (!items.length && !more) continue;
    rows.push({ kind: value.kind, name, items, ...(more ? { more } : {}) });
    if (rows.length === 3) break;
  }
  return rows.length ? { addon: source.addon, rows } : undefined;
}

/** `landscape` or `square` when every entry has that shape, else undefined. */
export function relatedShapeOf(entries: AddonRelatedEntry[]): RelatedShape | undefined {
  const shape = entries[0]?.posterShape;
  if ((shape !== "landscape" && shape !== "square")
    || entries.some((entry) => entry.posterShape !== shape)) return undefined;
  return shape;
}

import type { MetaItem } from "./types.js";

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

/** The source and its checked entries, or undefined when the meta carries no
 *  usable `offlineRelated` (absent, wrong shape, `v !== 1`, `related` not an
 *  array, or no entry left). */
export function addonRelated(
  meta: MetaItem | null,
  current: { type: string; id: string },
): { addon: string; entries: AddonRelatedEntry[] } | undefined {
  const source = meta?.offlineRelated;
  if (!isRecord(source) || typeof source.addon !== "string" || source.addon.length === 0) return undefined;
  const extension = source.extension;
  if (!isRecord(extension) || extension.v !== 1 || !Array.isArray(extension.related)) return undefined;

  const entries: AddonRelatedEntry[] = [];
  const seen = new Set<string>();
  for (const value of extension.related) {
    if (!isRecord(value)) continue;
    const { type, id } = value;
    if (type !== "movie" && type !== "series") continue;
    if (!validId(id)) continue;
    if (value.videoId !== undefined && (type !== "series" || !validId(value.videoId))) continue;
    if (value.key !== undefined && (typeof value.key !== "string" || value.key.length === 0 || value.key.length > 256)) continue;
    if (typeof value.name !== "string") continue;
    const name = value.name.trim();
    if (name.length === 0 || name.length > 200) continue;
    if (value.year !== undefined && (typeof value.year !== "string" || !/^\d{4}$/.test(value.year))) continue;
    if (value.poster !== undefined && !validPoster(value.poster)) continue;
    if (value.posterShape !== undefined
      && (typeof value.posterShape !== "string" || !POSTER_SHAPES.has(value.posterShape))) continue;
    if (type === current.type && id === current.id) continue;

    const key = value.key as string | undefined;
    const identity = key === undefined ? `${type}\u0000${id}` : `${source.addon}\u0000${key}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    entries.push({
      type,
      id,
      ...(key === undefined ? {} : { key: identity }),
      ...(value.videoId === undefined ? {} : { videoId: value.videoId as string }),
      name,
      ...(value.year === undefined ? {} : { year: value.year as string }),
      ...(value.poster === undefined ? {} : { poster: value.poster }),
      posterShape: (value.posterShape as AddonRelatedEntry["posterShape"] | undefined) ?? "poster",
    });
    if (entries.length === 20) break;
  }

  return entries.length ? { addon: source.addon, entries } : undefined;
}

/** `landscape` or `square` when every entry has that shape, else undefined. */
export function relatedShapeOf(entries: AddonRelatedEntry[]): RelatedShape | undefined {
  const shape = entries[0]?.posterShape;
  if ((shape !== "landscape" && shape !== "square")
    || entries.some((entry) => entry.posterShape !== shape)) return undefined;
  return shape;
}

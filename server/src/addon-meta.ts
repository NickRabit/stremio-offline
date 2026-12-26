import { OutboundError } from "./outbound.js";
import type { MetaItem } from "./types.js";

/** Fields every client draws or stores as text. */
const TEXT = [
  "name", "originalTitle", "description", "releaseInfo", "released", "nameLanguage", "language", "country",
  "website", "status", "awards", "certification", "tagline", "slug", "posterShape", "addonName",
];
const TEXT_OR_NUMBER = ["year", "imdbRating"];
const PICTURES = ["poster", "background", "logo"];
const TEXT_LISTS = ["genres", "sources"];
const VIDEO_TEXT = ["id", "title", "name", "overview", "description", "released", "firstAired"];
const VIDEO_NUMBERS = ["season", "episode", "number"];
const VIDEO_PICTURES = ["thumbnail", "poster"];

type Fields = Record<string, unknown>;

const isObject = (value: unknown): value is Fields =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | undefined => {
  if (typeof value === "string") return value;
  return typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
};

const textOrNumber = (value: unknown): string | number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : text(value);

/** Bare minutes get their unit, since the television reads a run time as text; none is no run time. */
const runtime = (value: unknown): string | undefined => {
  if (typeof value !== "number") return text(value);
  const minutes = Math.round(value);
  return Number.isFinite(minutes) && minutes > 0 ? `${minutes} min` : undefined;
};

/** The television reads a season and an episode as a 32-bit number. */
const MAX_NUMBER = 2 ** 31 - 1;

const wholeNumber = (value: unknown): number | undefined => {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const number = Number(value);
  return Number.isInteger(number) && Math.abs(number) <= MAX_NUMBER ? number : undefined;
};

/** An address a client can load, or nothing: some of them parse it before they ask for it. */
const picture = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  const address = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed;
  if (/^data:image\//i.test(address)) return address;
  return /^https?:\/\//i.test(address) && URL.canParse(address) ? address : undefined;
};

const textList = (value: unknown): string[] | undefined => {
  if (typeof value === "string") return value ? [value] : undefined;
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : undefined;
};

const correct = (target: Fields, keys: string[], read: (value: unknown) => unknown): void => {
  for (const key of keys) {
    if (!(key in target)) continue;
    const value = read(target[key]);
    if (value === undefined) delete target[key];
    else target[key] = value;
  }
};

const video = (value: Fields): Fields => {
  const next = { ...value };
  correct(next, VIDEO_TEXT, text);
  correct(next, VIDEO_NUMBERS, wholeNumber);
  correct(next, VIDEO_PICTURES, picture);
  return next;
};

/** One title out of an addon's answer, with every field either of the type the clients expect or
 *  left out. The answer is somebody else's JSON: a name or a poster of another type used to stop
 *  the page that drew it, together with every other title on it. */
export function addonMeta(value: unknown): MetaItem | undefined {
  if (!isObject(value)) return undefined;
  const meta: Fields = { ...value };
  correct(meta, ["id", "type", ...TEXT], text);
  correct(meta, TEXT_OR_NUMBER, textOrNumber);
  correct(meta, ["runtime"], runtime);
  correct(meta, PICTURES, picture);
  correct(meta, TEXT_LISTS, textList);
  correct(meta, ["videos"], (videos) => Array.isArray(videos) ? videos.filter(isObject).map(video) : undefined);
  return meta as MetaItem;
}

/** The titles of a catalogue answer. Every client counts them to ask for the next page, so an entry
 *  that cannot be read, or has no id to open it by, still counts: as a repeat of the first title at
 *  the end of the page, where lists that show a title once leave it out. An answer in which no
 *  title is readable is a failed one, not the end of the catalogue. */
export function addonMetas(value: unknown, type: string): MetaItem[] {
  if (!Array.isArray(value)) return [];
  const metas = value.flatMap((entry) => {
    const meta = addonMeta(entry);
    return meta?.id ? [{ ...meta, type: meta.type || type, name: meta.name ?? "" }] : [];
  });
  const [first] = metas;
  if (value.length && !first) throw new OutboundError("invalid-json");
  return [...metas, ...value.slice(metas.length).map(() => first!)];
}

/** Each title once, for a list that is not paged by its length. */
export function distinctMetas(metas: MetaItem[]): MetaItem[] {
  const seen = new Set<string>();
  return metas.filter((meta) => {
    const key = JSON.stringify([meta.type, meta.id]);
    return !seen.has(key) && Boolean(seen.add(key));
  });
}

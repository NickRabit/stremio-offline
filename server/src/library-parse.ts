import { episodeTag, EXTRA_TOKENS, isVideo, parseSeason } from "./library.js";
import { LIBRARY_ID } from "./libraries.js";

export const QUALITY_TOKENS = [
  "2160p", "1080p", "720p", "576p", "480p", "4k", "uhd",
  "hdr", "hdr10", "hdr10+", "hdrplus", "dv",
  "web-dl", "webrip", "hdtv", "bdrip", "bluray", "blu-ray", "remux",
  "hdrip", "brrip", "dvdrip", "dvdscr",
  "proper", "repack", "unrated", "extended", "theatrical", "remastered",
  "czdab", "dabing", "cztit", "titulky", "tit", "cz", "eng", "sk",
  "ac3", "eac3", "ddp", "dts", "dtshd", "truehd", "atmos", "aac", "mp3", "flac", "opus",
  "x264", "x265", "h264", "h265", "hevc", "avc", "xvid", "divx",
  "10bit", "8bit", "hires",
] as const;

/** Longest first. Never split into `cut`, `vision`, `audio`. */
export const QUALITY_PHRASES = [
  "dolby vision",
  "directors cut",
  "dual audio",
  "cz dabing",
] as const;

/** End-of-string only, after the year has been removed. */
export const CZECH_GENRE_TOKENS = [
  "akční", "akcni", "animovaný", "animovany",
  "dobrodružný", "dobrodruzny", "dokumentární", "dokumentarni",
  "drama", "fantasy", "horor", "komedie", "krimi",
  "muzikál", "muzikal", "rodinný", "rodinny",
  "sci-fi", "scifi", "thriller",
  "válečný", "valecny", "western",
  "životopisný", "zivotopisny",
] as const;

export interface ParsedMedia {
  title: string;
  query: string;
  year?: number;
  /** A title that is also known with the year written as a word of its name. */
  yearTitle?: string;
  /** A trailing country tag such as "(US)" or "(UK)". */
  country?: string;
  season?: number;
  episode?: number;
  /** The name of the unit's single film when it differs from the folder it sits in. */
  fileTitle?: string;
  providerHints?: { imdb?: string; tmdb?: string; tvdb?: string };
}

/** The reading of a two-way name ("Wonder Woman 1984") that a year known from elsewhere leaves. */
export function withYear(parsed: ParsedMedia, year?: number): ParsedMedia {
  if (year == null) return parsed;
  const { yearTitle, ...withoutYearTitle } = parsed;
  if (parsed.year === year) return withoutYearTitle;
  if (yearTitle) return { ...withoutYearTitle, title: yearTitle, query: yearTitle, year };
  return { ...parsed, year };
}

const QUALITY = new Set(QUALITY_TOKENS.map((token) => token.toLowerCase()));
const GENRES = new Set(CZECH_GENRE_TOKENS.map((token) => token.toLowerCase()));
const PHRASES = [...QUALITY_PHRASES].sort((a, b) => b.length - a.length);
/** "cesky dabing", "ČESKÉ ZNĚNÍ", "CZ-titulky": the language a release is dubbed or subtitled in,
 *  never part of its title. Whole words on both sides, so "Český sen" stays a film's name. */
const LANGUAGE_PHRASE = new RegExp(
  "(?<![\\p{L}\\p{N}])(?:cz|sk|česky|cesky|český|české|ceske|česká|ceska|slovensky|slovenský|slovenské|slovenske|slovenská|slovenska)"
    + "[\\s._-]+(?:dabing|dab|znění|zneni|titulky|tit)(?![\\p{L}\\p{N}])",
  "giu",
);
const YEAR_TOKEN = /^(19|20)\d{2}$/;
const PAREN_YEAR = /\((19|20)\d{2}\)/g;
const COUNTRY_TAG = /\s*\(([A-Z]{2})\)\s*$/;
// A file can hold several episodes (S02E01E02, S02E01-E02, S02E01-02); it is read as the first.
const TAGGED_EPISODE = /\bS(\d{1,3})E(\d{1,4})(?:-E?\d{1,4}|E\d{1,4})*\b/i;
const X_EPISODE = /\b(\d{1,2})x(\d{1,4})\b/i;
const CHANNEL = /\b(?:[57]\.1|2\.0)\b/gi;
const RELEASE_GROUP = /-[A-Za-z0-9]{2,15}$/;

/** Physical segments of one film: "CD1", "Disc 2". Two of them are still one film. */
const SEGMENT_WORDS = ["cd", "disc", "disk"];
/** Installments of a series: "Part 2", "Vol 1", the Czech `část`/`díl` in both spellings.
 *  Two of them are two films. */
const INSTALLMENT_WORDS = ["part", "pt", "vol", "volume", "chap", "chapter", "ch", "část", "části", "cast", "díl", "dílu", "dil"];
const MARKERS = [...SEGMENT_WORDS, ...INSTALLMENT_WORDS].sort((a, b) => b.length - a.length);
/** One token, e.g. "cd1", "part2". Group one is the word, group two its number. */
const MARKER_FUSED = new RegExp(`^(${MARKERS.join("|")})([0-9]{1,2}|[ivx]{1,4})$`, "i");
/** A fused token split apart by punctuation, e.g. "cd" then "1". */
const MARKER_WORD_ONLY = new RegExp(`^(?:${MARKERS.join("|")})$`, "i");
const ROMAN_VALUE: Record<string, number> = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10 };
const BARE_NUMBER = /^([0-9]{1,2})$/;
/** "Obsession (2)" is a second encode of one film, not a part. */
const PAREN_TAIL = /\s*\(\s*[0-9]{1,3}\s*\)\s*$/;

type MarkerKind = "segment" | "installment";

interface PartMarker {
  kind: MarkerKind;
  number: number;
  /** The token span the marker covers, so a filter can drop exactly its words. */
  from: number;
  to: number;
}

/** Release and edition words may trail a title without changing which film it is, so a part
 *  number in front of them is still the final marker of the title. Longest phrase first. */
const EDITION_PHRASES = [
  "directors s cut", "director s cut", "directors cut", "director cut", "final cut",
  "imax", "dc", "edition", "extended", "remastered", "remaster", "unrated", "theatrical",
  "proper", "repack", "redux", "special",
].sort((a, b) => b.length - a.length);
const TRAILING_EDITION = new RegExp(`\\s+(?:${EDITION_PHRASES.join("|")})\\s*$`, "i");

/** A title with the release/edition words at its end removed. They say how a copy was made,
 *  not which film it is, so "Saw III IMAX" and "Saw III" have to compare as the same film. */
function dropTrailingEditions(value: string): string {
  let next = value;
  for (;;) {
    const stripped = next.replace(TRAILING_EDITION, "");
    if (stripped === next) return next;
    next = stripped;
  }
}

const phrasePattern = (phrase: string) =>
  new RegExp(phrase.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "[\\s._]+"), "gi");
// Built once: every name a scan parses runs through all of them.
const PHRASE_PATTERNS = PHRASES.map(phrasePattern);

/** Folder name or root filename; a trailing video file uses its parent folder.
 *  The library id of a qualified key is not a folder anybody named, so a file
 *  sitting in the library root falls back to its own name. */
function subjectName(relative: string): string {
  const parts = relative.split(/[/\\]/).filter(Boolean);
  const last = parts.at(-1) ?? relative;
  if (!isVideo(last)) return last;
  if (parts.length > 2 || (parts.length === 2 && !LIBRARY_ID.test(parts[0]!))) return parts[parts.length - 2]!;
  return last.replace(/\.[^.]+$/, "");
}

function imdbId(digits: string): string {
  return `tt${digits.replace(/^tt/i, "")}`;
}

function extractHints(input: string): { rest: string; hints: NonNullable<ParsedMedia["providerHints"]> } {
  const hints: NonNullable<ParsedMedia["providerHints"]> = {};
  let rest = input;
  rest = rest.replace(/\{imdb-(tt)?(\d+)\}/gi, (_all, _tt, digits: string) => {
    hints.imdb = imdbId(digits);
    return " ";
  });
  rest = rest.replace(/\{tmdb-(\d+)\}/gi, (_all, id: string) => {
    hints.tmdb = id;
    return " ";
  });
  rest = rest.replace(/\{tvdb-(\d+)\}/gi, (_all, id: string) => {
    hints.tvdb = id;
    return " ";
  });
  rest = rest.replace(/\[imdbid-(tt)?(\d+)\]/gi, (_all, _tt, digits: string) => {
    hints.imdb = imdbId(digits);
    return " ";
  });
  rest = rest.replace(/\[tmdbid-(\d+)\]/gi, (_all, id: string) => {
    hints.tmdb = id;
    return " ";
  });
  rest = rest.replace(/\[tvdbid-(\d+)\]/gi, (_all, id: string) => {
    hints.tvdb = id;
    return " ";
  });
  rest = rest.replace(/\bimdb-(tt)?(\d+)\b/gi, (_all, _tt, digits: string) => {
    hints.imdb = imdbId(digits);
    return " ";
  });
  return { rest, hints };
}

const STRONG = /^(?:(?:2160|1440|1080|720|576|480)[pi]|uhd|fhd|fullhd|web-?dl|web-?rip|blu-?ray|bdrip|brrip|dvdrip|hdrip|hdtv|remux|[xh]\.?26[45]|hevc|xvid|divx|dvdscr|amzn|dsnp|hmax|atvp|(?:ddp?|aac|e?ac3|dts)\d?)(?:-.*)?$/i;
const WEAK = /^(?:4k|multi|hybrid)(?:-.*)?$/i;
/** Picture words a bare number may follow; behind a sound format it is a channel count. */
const PICTURE = /^(?:(?:2160|1440|1080|720|576|480)[pi]|[xh]\.?26[45]|hevc|xvid|divx)$/i;
const BARE_PART = /^(?:\d{1,2}|II|III|IV|VI{0,3}|IX)$/;
const RELEASE_TOKEN = /[^\s._[\](),]+/g;

const plausibleYear = (value: string | number) => YEAR_TOKEN.test(String(value)) && Number(value) <= new Date().getFullYear() + 1;

function explicitMarker(tail: string): boolean {
  const tokens = markerTokens(tail);
  if (partMarkers(tokens, false).length) return true;
  return tokens.some((token, index) =>
    index > 0 && MARKER_WORD_ONLY.test(token) && markerNumber(tokens[index - 1]!) != null);
}

/** The name without the release words behind it. A tail that states a part or a disc is kept, and
 *  so is everything up to the last year before those words. */
function cutReleaseTail(source: string): string {
  const tokens = [...source.matchAll(RELEASE_TOKEN)].map((match) => ({
    text: match[0], start: match.index, end: match.index + match[0].length,
  }));
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const strong = STRONG.test(token.text);
    const weak = WEAK.test(token.text)
      && ((tokens[index + 1] && (STRONG.test(tokens[index + 1]!.text) || WEAK.test(tokens[index + 1]!.text)))
        || tokens.slice(1, index).some((earlier) => plausibleYear(earlier.text)));
    if (!strong && !weak) continue;
    const year = tokens.slice(1, index).filter((earlier) => plausibleYear(earlier.text)).at(-1);
    if (!year && tokens.slice(index + 1).some((later) => plausibleYear(later.text))) return source;
    const last = tokens.at(-1)!;
    if (PICTURE.test(tokens.at(-2)!.text) && /^\d{1,2}$/.test(last.text)) return source;
    const saysWhatItIs = (from: number) => {
      const dropped = source.slice(from);
      return (from === year?.end && BARE_PART.test(tokens[tokens.indexOf(year) + 1]!.text))
        || explicitMarker(dropped) || episodeTag(dropped)?.season != null
        || tokens.some((other) => other.start >= from && EXTRA_TOKENS.has(other.text.toLowerCase()));
    };
    // What stands between the year and the release words is dropped with them, unless it says
    // which part, episode or extra this is.
    let end = [year?.end, token.start].find((from) => from != null && !saysWhatItIs(from));
    if (end == null) return source;
    if (year && end === year.end) {
      const closing = /^\s*[)\]]/.exec(source.slice(end));
      if (closing) end += closing[0].length;
    }
    let head = source.slice(0, end);
    // The words were cut off inside a bracket: "(2015, cz, 1080p)" keeps its year, "(1080p)" goes.
    const open = Math.max(head.lastIndexOf("("), head.lastIndexOf("["));
    if (open > Math.max(head.lastIndexOf(")"), head.lastIndexOf("]"))) {
      head = year && open < year.start ? `${head.slice(0, open)} (${year.text})` : head.slice(0, open);
    }
    // By index: an unanchored expression starts over at every dot of a long run.
    let length = head.length;
    while (length > 0 && /[\s._\-[(/|]/u.test(head[length - 1]!)) length -= 1;
    return head.slice(0, length) || source;
  }
  return source;
}

function isYearPart(part: string): boolean {
  if (!YEAR_TOKEN.test(part)) return false;
  if (QUALITY.has(part.toLowerCase())) return false;
  if (/^s\d/i.test(part) || /e\d+$/i.test(part)) return false;
  return true;
}

/** A run glued with hyphens is a scene name ("REZISTENCE-2015-HDRip") when it carries at
 *  least two of them, or one of its pieces is a year or a quality; a single hyphen with
 *  neither is the word's own ("Spider-Man", "WALL-E", "K-pop"). */
const HYPHEN_RUN = /\S*-\S*/g;

function splitHyphenRuns(source: string): string {
  return source.replace(HYPHEN_RUN, (run) => {
    const pieces = run.split("-");
    if (pieces.length - 1 < 2 && !pieces.some((piece) => isYearPart(piece) || QUALITY.has(piece.toLowerCase()))) return run;
    return pieces.join(" ");
  });
}

function takeYear(source: string): { year?: number; rest: string; bare?: boolean; start?: number; end?: number; count: number } {
  let last: { year: number; start: number; end: number } | undefined;
  let bare: boolean | undefined;
  let count = 0;
  for (const match of source.matchAll(PAREN_YEAR)) {
    count += 1;
    const year = Number(match[0].slice(1, -1));
    if (plausibleYear(year)) last = { year, start: match.index, end: match.index + match[0].length };
  }
  for (const match of source.matchAll(/(^|[.\s_])((?:19|20)\d{2})(?=$|[.\s_])/g)) {
    count += 1;
    const start = match.index + match[1].length;
    const year = Number(match[2]);
    if (!plausibleYear(year)) continue;
    if (last && start < last.start) continue;
    last = { year, start, end: start + match[2].length };
    bare = true;
  }
  return last
    ? { year: last.year, rest: `${source.slice(0, last.start)} ${source.slice(last.end)}`, bare: Boolean(bare), start: last.start, end: last.end, count }
    : { rest: source, count };
}

function stripPhrases(source: string): string {
  let next = source;
  for (const pattern of PHRASE_PATTERNS) next = next.replace(pattern, " ");
  return next;
}

function stripDottedQuality(source: string): string {
  let next = stripPhrases(source.replace(CHANNEL, " "));
  const kept: string[] = [];
  for (const part of next.split(/[.\s_]+/).filter(Boolean)) {
    const lower = part.toLowerCase();
    if (QUALITY.has(lower)) continue;
    const hyphen = part.lastIndexOf("-");
    if (hyphen > 0 && QUALITY.has(part.slice(0, hyphen).toLowerCase())) continue;
    kept.push(part);
  }
  return kept.join(" ");
}

function dropQualityTokens(tokens: string[]): string[] {
  return tokens.filter((token) => !QUALITY.has(token.toLowerCase()));
}

function dropTrailingGenres(tokens: string[]): string[] {
  const next = [...tokens];
  while (next.length && GENRES.has(next[next.length - 1]!.toLowerCase())) next.pop();
  return next;
}

function collapse(value: string): string {
  return value.replace(/[._]/g, " ").replace(/\s+/g, " ").trim().normalize("NFC");
}

function hasDiacritics(value: string): boolean {
  return /\p{M}/u.test(value.normalize("NFD"));
}

function mostlyLatin(value: string): boolean {
  const compact = value.replace(/\s+/g, "");
  if (!compact) return false;
  const latin = compact.replace(/[^A-Za-z0-9]/g, "").length;
  return latin / compact.length >= 0.7 && !hasDiacritics(value);
}

function pickLatinSide(sides: string[]): string | undefined {
  const trimmed = sides.map((side) => side.trim()).filter(Boolean);
  if (trimmed.length < 2) return undefined;
  const latin = trimmed.filter(mostlyLatin);
  const marked = trimmed.filter(hasDiacritics);
  if (latin.length === 1 && marked.length >= 1) return latin[0];
  return undefined;
}

function bilingualQuery(title: string): string {
  for (const separator of [" / ", " | ", " - "]) {
    if (!title.includes(separator)) continue;
    const picked = pickLatinSide(title.split(separator));
    if (picked) return picked;
  }
  if (title.includes("-")) {
    const picked = pickLatinSide(title.split("-"));
    if (picked) return picked;
  }
  return title;
}

const romanPart = (token: string): number | undefined => ROMAN_VALUE[token.toLowerCase()];

const markerKind = (word: string): MarkerKind => (SEGMENT_WORDS.includes(word.toLowerCase()) ? "segment" : "installment");
const markerNumber = (token: string): number | undefined =>
  /^\d{1,2}$/.test(token) ? Number(token) : romanPart(token);

/** The words of one title, lowercased, with the trailing edition wording removed. */
function markerTokens(value: string): string[] {
  const collapsed = collapse(value.replace(PAREN_TAIL, " ").replace(/['’]/g, " ")).toLowerCase();
  return dropTrailingEditions(collapsed).split(" ").filter(Boolean);
}

/** The markers of one title. An explicit one ("Part 2", "CD1") counts anywhere; the last
 *  word that is not one of them ends the title-as-number, so a physical segment behind it
 *  ("Saw III CD1") does not hide the installment it names. A Roman numeral ends an
 *  installment either way; a plain number ("Toy Story 2") only when the caller asked for
 *  it, because "Obsession (2)" is a second encode of one film while "Toy Story 2" is
 *  another film. */
function partMarkers(tokens: string[], bare: boolean): PartMarker[] {
  const found: PartMarker[] = [];
  const taken = new Set<number>();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    const fused = MARKER_FUSED.exec(token);
    if (fused) {
      const number = markerNumber(fused[2]!);
      if (number != null) {
        found.push({ kind: markerKind(fused[1]!), number, from: index, to: index });
        taken.add(index);
        continue;
      }
    }
    if (MARKER_WORD_ONLY.test(token)) {
      const next = tokens[index + 1];
      const number = next == null ? undefined : markerNumber(next);
      if (number != null) {
        found.push({ kind: markerKind(token), number, from: index, to: index + 1 });
        taken.add(index); taken.add(index + 1);
        index += 1;
        continue;
      }
    }
  }
  // An installment already spelled out ("Vol 1", "část 2") is the title's own; whatever
  // trails it belongs to that same marker and is no second one.
  if (found.some((marker) => marker.kind === "installment")) return found;
  const last = lastFreeIndex(tokens, taken);
  if (last != null) {
    const roman = romanPart(tokens[last]!);
    if (roman != null) found.push({ kind: "installment", number: roman, from: last, to: last });
    else if (bare && tokens.length > 1) {
      const bareMatch = BARE_NUMBER.exec(tokens[last]!);
      const number = bareMatch ? Number(bareMatch[1]) : NaN;
      if (number >= 1 && number <= 29) found.push({ kind: "installment", number, from: last, to: last });
    }
  }
  return found;
}

/** The last token that is not part of a marker already found, or nothing when every token is. */
function lastFreeIndex(tokens: string[], taken: Set<number>): number | undefined {
  for (let index = tokens.length - 1; index >= 0; index -= 1) if (!taken.has(index)) return index;
  return undefined;
}

/** The installment marker of one title, as a canonical string, or "". Arabic and Roman
 *  spellings of one number produce the same string, and a physical segment ("CD2") is no
 *  installment at all. */
export function partSignature(value: string | undefined, bare = false): string {
  const signature = (source: string) => partMarkers(markerTokens(source), bare)
    .filter((marker) => marker.kind === "installment")
    .map((marker) => `part:${marker.number}`)
    .join("+");
  const raw = String(value ?? "");
  const whole = signature(raw);
  if (whole || !bare) return whole;
  // A subtitle behind the number ("Doba ledová 4: Země v pohybu") still names the part, but
  // only the head in front of it may be read that way: a bare number needs the caller's leave.
  const head = raw.split(SUBTITLE_SEPARATOR)[0]!;
  if (!head || head === raw) return "";
  return signature(head);
}

/** The first separator between a title and its subtitle. */
const SUBTITLE_SEPARATOR = /\s*:\s*|\s+[-–—]\s+/;

/** Every form of the file's name worth comparing and searching, most trusted first.
 *  `side` marks a half of a spaced bilingual/subtitle split, which is weaker evidence. */
export interface TitleVariant { text: string; side: boolean; yearTitle?: true }

const VARIANT_SEPARATOR = new RegExp(
  [" - ", " / ", " | "].map((separator) => separator.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"),
);

/** The sides of a spaced bilingual or subtitle split: " - ", " / " and " | " only, so a
 *  hyphen inside a word ("Spider-Man") is never one. */
export function titleSides(value: string): string[] {
  return value.split(VARIANT_SEPARATOR);
}

/** Lowercased, accent-free and punctuation-free, for asking whether two names are the same. */
function variantKey(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    // " & " is the word "and", so the two spellings of one name dedupe to one variant.
    .replace(/ & /g, " and ")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function titleVariants(parsed: ParsedMedia): TitleVariant[] {
  const out: TitleVariant[] = [];
  const seen = new Set<string>();
  const add = (text: string, side: boolean, yearTitle = false) => {
    const value = text.trim();
    if (!value || out.length >= 5) return;
    const key = variantKey(value);
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push({ text: value, side, ...(yearTitle ? { yearTitle: true as const } : {}) });
  };
  add(
    parsed.query,
    parsed.query !== parsed.title && bilingualQuery(parsed.title) === parsed.query,
  );
  add(parsed.title, false);
  add(parsed.yearTitle ?? "", false, true);
  for (const side of titleSides(parsed.title)) {
    const normalized = variantKey(side);
    if (normalized.length < 3) continue;
    if (!stripPartMarkers(normalized)) continue;
    if (/^\d+$/.test(normalized)) continue;
    add(side, true);
  }
  // A name the single film inside a folder carries is weaker evidence than the folder a
  // person named: it may be proposed, never bound on its own.
  add(parsed.fileTitle ?? "", true);
  return out;
}

const PACKAGING_FOLDER = /^[A-Z0-9]{2,12}$/;

/** A folder name that says who packed a release, not what it is: "REFF", "SPARKS". */
export function isPackagingFolderName(name: string): boolean {
  const trimmed = name.trim();
  if (!PACKAGING_FOLDER.test(trimmed) || !/[A-Z]/.test(trimmed)) return false;
  if (parseSeason(trimmed) != null) return false;
  const parsed = parseMediaName(trimmed);
  return parsed.year == null && parsed.season == null && parsed.episode == null && !parsed.providerHints;
}

/** The words of one title with the markers a filter accepts left out. */
function stripMarkers(normalized: string, accept: (kind: MarkerKind) => boolean, bareNumeral: boolean): string {
  const tokens = markerTokens(normalized);
  const dropped = new Set<number>();
  for (const marker of partMarkers(tokens, bareNumeral)) {
    if (!accept(marker.kind)) continue;
    for (let index = marker.from; index <= marker.to; index += 1) dropped.add(index);
  }
  return tokens.filter((_token, index) => !dropped.has(index)).join(" ");
}

/** Drops the part, volume and segment tokens from a normalized title, so the halves of a
 *  multipart film and the installments of one name compare on the film's own words. */
export function stripPartMarkers(normalized: string): string {
  return stripMarkers(normalized, () => true, true);
}

/** Drops only the physical-segment tokens, so the halves of one film compare equal while
 *  two installments ("Part 1" and "Part 2") keep their own names. */
export function stripSegmentMarkers(normalized: string): string {
  return stripMarkers(normalized, (kind) => kind === "segment", false);
}

/** One file or folder name, parsed on its own. Unlike `parseMediaPath` it does not reach for
 *  a parent folder: a name that a caller already knows is the subject is read as it stands. */
export function parseMediaName(name: string): ParsedMedia {
  // Composed, so a name written either way reads the same and the phrases below match it.
  const original = name.normalize("NFC");
  const releaseGroup = original.match(RELEASE_GROUP)?.[0].slice(1);
  const { rest: withoutHints, hints } = extractHints(original);
  const withoutRelease = cutReleaseTail(withoutHints);
  // A bracket is punctuation between fields, not part of the title: "[2007]" is a year and
  // "[Eng]" is a language tag that the quality list drops.
  const separated = withoutRelease.replace(/[\[\]]/g, " ");
  const countryTag = COUNTRY_TAG.exec(separated);
  const country = countryTag?.[1];
  const withoutCountry = (countryTag ? separated.slice(0, countryTag.index) : separated).replace(LANGUAGE_PHRASE, " ");

  let year: number | undefined;
  const firstPass = splitHyphenRuns(withoutCountry);
  const firstYear = takeYear(firstPass);
  year = firstYear.year;
  let working = firstYear.rest;
  let yearTitleFirst: boolean | undefined;
  const bracketYear = firstYear.year == null
    ? false
    : new RegExp(`\\[\\s*${firstYear.year}\\s*\\]`).test(withoutRelease);
  if (firstYear.year != null && firstYear.bare && !bracketYear && firstYear.count === 1
    && firstYear.start != null && firstYear.end != null) {
    const before = firstPass.slice(0, firstYear.start);
    const after = firstPass.slice(firstYear.end);
    if (!/[\p{L}\p{N}]/u.test(before)) yearTitleFirst = true;
    else if (!/[\p{L}\p{N}]/u.test(after)) yearTitleFirst = false;
  }

  working = stripDottedQuality(working);
  if (year == null) {
    const again = takeYear(working);
    year = again.year;
    working = again.rest;
  }

  working = collapse(working);
  if (year == null) {
    const again = takeYear(working);
    year = again.year;
    working = collapse(again.rest);
  }

  let tokens = working.split(" ").filter(Boolean);
  for (let round = 0; round < 8; round += 1) {
    const before = tokens.join(" ");
    let joined = stripPhrases(before);
    tokens = dropQualityTokens(joined.split(" ").filter(Boolean));
    const trailing = tokens[tokens.length - 1]?.replace(/^[.\s_-]+/, "").toLowerCase();
    if (releaseGroup && tokens.length > 1 && trailing === releaseGroup.toLowerCase()) {
      tokens = tokens.slice(0, -1);
    }
    if (tokens.join(" ") === before) break;
  }

  tokens = dropTrailingGenres(tokens);

  let title = tokens.join(" ").trim();
  let season: number | undefined;
  let episode: number | undefined;
  title = title.replace(TAGGED_EPISODE, (_all, s: string, e: string) => {
    season = Number(s);
    episode = Number(e);
    return " ";
  });
  if (season == null) {
    title = title.replace(X_EPISODE, (_all, s: string, e: string) => {
      season = Number(s);
      episode = Number(e);
      return " ";
    });
  }
  // "Show - S01E06 - Name" loses its tag between two dashes; one of them is enough.
  title = collapse(title).replace(/\s[-–](?:\s+[-–])+\s/g, " - ").replace(/^[-–]\s+|\s*[-–]$/g, "");
  if (season == null) {
    title = title.replace(/^(.+?\S)\s+s(\d{1,2})$/i, (_all, name: string, number: string) => {
      season = Number(number);
      return name;
    }).replace(/\s+[-–]$/u, "");
  }
  title = title.replace(/^(.+),\s+(the|a|an)$/i, "$2 $1");
  if (!title && year != null) {
    title = String(year);
    year = undefined;
    yearTitleFirst = undefined;
  }
  const query = bilingualQuery(title);
  const result: ParsedMedia = { title, query };
  if (year != null) result.year = year;
  if (yearTitleFirst != null && year != null && firstYear.year === year) {
    result.yearTitle = yearTitleFirst ? `${year} ${title}` : `${title} ${year}`;
  }
  if (country) result.country = country;
  if (season != null) result.season = season;
  if (episode != null) result.episode = episode;
  if (hints.imdb || hints.tmdb || hints.tvdb) result.providerHints = hints;
  return result;
}

export function parseMediaPath(relative: string): ParsedMedia {
  return parseMediaName(subjectName(relative));
}

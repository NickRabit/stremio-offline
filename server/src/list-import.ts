import { parseCsv } from "./csv.js";
import type { FetchLike } from "./debrid.js";
import type { NewListItem } from "./lists.js";
import { IMDB_ID, tmdbExternalIdResult, tmdbSearch, type TmdbConfig } from "./tmdb.js";

export interface DetectedListFile {
  format: "imdb" | "letterboxd";
  name?: string;
  header: string[];
  data: string[][];
}

const trimmed = (row: string[]): string[] => row.map((cell) => cell.trim());
const firstFive = (row: string[], wanted: readonly string[]): boolean =>
  wanted.every((name, index) => row[index]?.trim() === name);

/** Reads an export whichever way it was saved: a spreadsheet writes a semicolon or a tab where its
 *  language keeps the comma for decimals. The separator that yields a known header is the one. */
export function readListFile(text: string): DetectedListFile | undefined {
  for (const separator of [",", ";", "\t"]) {
    const detected = detectListFile(parseCsv(text, { separator }));
    if (detected) return detected;
  }
  return undefined;
}

export function detectListFile(rows: string[][]): DetectedListFile | undefined {
  const imdb = rows.findIndex((row) => {
    const cells = trimmed(row);
    return cells.includes("Const") && cells.includes("Title");
  });
  if (imdb >= 0) {
    return { format: "imdb", header: trimmed(rows[imdb]!), data: rows.slice(imdb + 1) };
  }

  if (rows[0]?.[0]?.trim().startsWith("Letterboxd list export")) {
    const listHeader = rows.findIndex((row) => firstFive(row, ["Date", "Name", "Tags", "URL", "Description"]));
    if (listHeader >= 0) {
      const listRow = rows[listHeader + 1];
      const listName = listRow?.[1]?.trim() || undefined;
      const blank = rows.findIndex((row, index) => index > listHeader + 1 && row.every((value) => !value.trim()));
      const itemHeader = rows.findIndex((row, index) =>
        index > blank && firstFive(row, ["Position", "Name", "Year", "URL", "Description"]));
      if (blank >= 0 && itemHeader >= 0) {
        return {
          format: "letterboxd",
          ...(listName ? { name: listName } : {}),
          header: trimmed(rows[itemHeader]!),
          data: rows.slice(itemHeader + 1),
        };
      }
    }
  }

  const watchlist = rows.findIndex((row) => firstFive(row, ["Date", "Name", "Year", "Letterboxd URI"]));
  if (watchlist >= 0) {
    return { format: "letterboxd", header: trimmed(rows[watchlist]!), data: rows.slice(watchlist + 1) };
  }
  return undefined;
}

const cell = (row: string[], header: string[], name: string): string => {
  const index = header.indexOf(name);
  return index < 0 ? "" : row[index]?.trim() ?? "";
};

const cut = (value: string): string => Array.from(value).slice(0, 300).join("");
const fourDigitYear = (value: string): string | undefined => /^\d{4}$/.test(value) ? value : undefined;
const catalogItem = (item: Omit<NewListItem, "origins">): NewListItem => ({
  ...item,
  origins: { catalog: true, remote: [] },
});
/** Neither export carries a picture for every row; Cinemeta's own poster address is keyed by the IMDb id. */
const imdbPoster = (titleId: string): string => `https://images.metahub.space/poster/small/${titleId}/img`;
const httpsPoster = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  try {
    return new URL(value).protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
};

function imdbItems(file: DetectedListFile): { items: NewListItem[]; skipped: number } {
  const rows = file.data.slice(0, 1000);
  let skipped = file.data.length - rows.length;
  const positioned = rows.map((row, index) => {
    const position = Number(cell(row, file.header, "Position"));
    return { row, index, position: Number.isFinite(position) ? position : Number.POSITIVE_INFINITY };
  }).sort((left, right) => left.position - right.position || left.index - right.index);
  const items: NewListItem[] = [];
  for (const { row } of positioned) {
    const titleId = cell(row, file.header, "Const");
    const type = cell(row, file.header, "Title Type");
    const name = cell(row, file.header, "Title");
    const mappedType = type === "TV Series" || type === "TV Mini Series"
      ? "series"
      : type === "Movie" || type === "TV Movie" || type === "TV Special" || type === "Short" || type === "Video" || type === "TV Short"
        ? "movie"
        : undefined;
    if (!IMDB_ID.test(titleId) || !mappedType || !name) {
      skipped += 1;
      continue;
    }
    const year = fourDigitYear(cell(row, file.header, "Year"));
    items.push(catalogItem({
      type: mappedType,
      titleId,
      name: cut(name),
      ...(year === undefined ? {} : { year }),
      poster: imdbPoster(titleId),
    }));
  }
  return { items, skipped };
}

interface MatchedRow {
  item?: NewListItem;
  unmatched?: { name: string; year?: string };
}

async function matchLetterboxdRow(
  row: string[],
  header: string[],
  tmdb: TmdbConfig | undefined,
  fetchImpl: FetchLike | undefined,
  signal: AbortSignal,
): Promise<MatchedRow> {
  const name = cell(row, header, "Name");
  if (!name) return {};
  const year = fourDigitYear(cell(row, header, "Year"));
  const unmatched = { name: cut(name), ...(year === undefined ? {} : { year }) };
  if (!tmdb || signal.aborted) return { unmatched };
  const found = await tmdbSearch(
    "movie",
    name,
    tmdb,
    fetchImpl,
    year === undefined ? {} : { year: Number(year) },
  );
  const picked = year === undefined
    ? found.length === 1 ? found[0] : undefined
    : found.find((candidate) => {
      const candidateYear = candidate.year ?? candidate.releaseInfo;
      return String(candidateYear ?? "") === year;
    });
  if (!picked || signal.aborted) return { unmatched };
  const tmdbMatch = /^tmdb:(\d+)$/.exec(picked.id);
  const tmdbId = tmdbMatch ? Number(tmdbMatch[1]) : undefined;
  if (tmdbId === undefined || !Number.isSafeInteger(tmdbId) || tmdbId <= 0) return { unmatched };
  const external = await tmdbExternalIdResult("movie", tmdbId, tmdb, fetchImpl, signal);
  if (external.status !== "found" || signal.aborted) return { unmatched };
  const poster = httpsPoster(picked.poster) ?? imdbPoster(external.imdb);
  return {
    item: catalogItem({
      type: "movie",
      titleId: external.imdb,
      name: cut(name),
      ...(year === undefined ? {} : { year }),
      poster,
    }),
  };
}

async function letterboxdItems(
  file: DetectedListFile,
  deps: { tmdb?: TmdbConfig; fetchImpl?: FetchLike; signal: AbortSignal },
): Promise<{ items: NewListItem[]; skipped: number; unmatched: Array<{ name: string; year?: string }> }> {
  const rows = file.data.slice(0, 1000);
  let skipped = file.data.length - rows.length;
  const results = new Array<MatchedRow>(rows.length);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  if (deps.signal.aborted) controller.abort();
  else deps.signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), 90_000);
  timer.unref?.();
  let next = 0;
  const worker = async () => {
    for (;;) {
      if (controller.signal.aborted) return;
      const index = next++;
      if (index >= rows.length) return;
      const row = rows[index]!;
      if (!cell(row, file.header, "Name")) {
        skipped += 1;
        results[index] = {};
        continue;
      }
      try {
        results[index] = await matchLetterboxdRow(row, file.header, deps.tmdb, deps.fetchImpl, controller.signal);
      } catch {
        const name = cell(row, file.header, "Name");
        const year = fourDigitYear(cell(row, file.header, "Year"));
        results[index] = { unmatched: { name: cut(name), ...(year === undefined ? {} : { year }) } };
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(4, rows.length) }, worker));
  } finally {
    clearTimeout(timer);
    deps.signal.removeEventListener("abort", onAbort);
  }
  const items: NewListItem[] = [];
  const unmatched: Array<{ name: string; year?: string }> = [];
  rows.forEach((row, index) => {
    const result = results[index];
    if (result?.item) {
      items.push(result.item);
      return;
    }
    if (!cell(row, file.header, "Name")) return;
    const name = cell(row, file.header, "Name");
    const year = fourDigitYear(cell(row, file.header, "Year"));
    unmatched.push(result?.unmatched ?? { name: cut(name), ...(year === undefined ? {} : { year }) });
  });
  return { items, skipped, unmatched };
}

export async function matchListFile(
  file: DetectedListFile,
  deps: { tmdb?: TmdbConfig; fetchImpl?: FetchLike; signal: AbortSignal },
): Promise<{ items: NewListItem[]; skipped: number; unmatched: Array<{ name: string; year?: string }> }> {
  if (file.format === "imdb") {
    const { items, skipped } = imdbItems(file);
    return { items, skipped, unmatched: [] };
  }
  return letterboxdItems(file, deps);
}

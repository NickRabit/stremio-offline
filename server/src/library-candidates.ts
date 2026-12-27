import { searchAll } from "./addons.js";
import { parseMediaName, titleVariants, withYear, type ParsedMedia } from "./library-parse.js";
import { AUTO_ACCEPT_MIN_SCORE, NAMESAKE_DOMINANCE, NAMESAKE_MIN_VOTES, normalizeTitle, scoreHit, SUGGESTION_MIN_SCORE, votesOf, type TitleKind } from "./library-match.js";
import { normalizeLanguage } from "./language.js";
import { log as serverLog } from "./logger.js";
import type { MediaInfo } from "./naming.js";
import { tmdbExternalIdResult, tmdbGallery, tmdbSearch, type TmdbConfig, type TmdbExternalIdResult } from "./tmdb.js";
import type { AddonRecord, MetaItem } from "./types.js";

/** One candidate a trusted provider offered for a library title. */
export interface LibraryCandidate {
  item: MetaItem;
  provider: "tmdb" | "cinemeta";
}

export interface CandidateSearchOptions {
  /** A name already parsed from the file or remote item. */
  parsed?: ParsedMedia;
  /** Set when a provider failed rather than answered. */
  outcome?: { failed: boolean; refused?: boolean };
  /** The query comes from a file's contents, which are kept out of the log. */
  quiet?: boolean;
}

/** The seam the scan and the manual search both need: a title search, the identity
 *  resolution of the chosen candidate, and its alternate artwork. */
export interface LibraryCandidateSource {
  searchLibraryCandidates(
    query: string, kind: TitleKind, year: number | undefined, language: string, extraQueries?: string[], options?: CandidateSearchOptions,
  ): Promise<LibraryCandidate[]>;
  /** `outcome` is told when the identity did not come, and the answer is only the provider's own id. */
  resolveSelected(candidate: LibraryCandidate, kind: TitleKind, language: string, outcome?: { failed: boolean }): Promise<MetaItem>;
  galleryOf(candidate: LibraryCandidate, kind: TitleKind, language: string): Promise<NonNullable<MediaInfo["gallery"]>>;
}

/** The installed addon whose metadata may create a binding on its own. */
export const CINEMETA_ID = "com.linvo.cinemeta";

type Logger = (level: "DEBUG" | "INFO" | "WARN", message: string, fields?: Record<string, unknown>) => void;

export interface LibraryCandidatesDeps {
  /** The key and language TMDB is asked with, or undefined when the install has none. */
  tmdb: () => TmdbConfig | undefined;
  /** Every configured addon; only the Cinemeta one is ever searched. */
  addons: () => AddonRecord[];
  searchTmdb?: (kind: TitleKind, query: string, config: TmdbConfig, year?: number, outcome?: { failed: boolean; refused?: boolean }) => Promise<MetaItem[]>;
  searchCinemeta?: (addons: AddonRecord[], query: string, kind: TitleKind, outcome?: { failed: boolean }) => Promise<MetaItem[]>;
  externalId?: (kind: TitleKind, tmdbId: number, config: TmdbConfig) => Promise<TmdbExternalIdResult>;
  gallery?: (kind: TitleKind, id: string, config: TmdbConfig) => Promise<NonNullable<MediaInfo["gallery"]>>;
  log?: Logger;
}

const tmdbIdOf = (id: string): number | undefined => {
  const match = /^tmdb:(\d+)$/.exec(id);
  return match ? Number(match[1]) : undefined;
};

const isCinemeta = (addon: AddonRecord) => addon.manifest.id === CINEMETA_ID;

/** Keeps one entry per identity, in the order the provider ranked them. */
function dedupe(candidates: LibraryCandidate[]): LibraryCandidate[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = `${candidate.item.type}:${candidate.item.id}`;
    if (!candidate.item.id || !candidate.item.name || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The one search and resolution service behind both the scan and the manual library
 *  search: TMDB first when it is configured, Cinemeta as the fallback, and nothing else. */
export class LibraryCandidates implements LibraryCandidateSource {
  private readonly log: Logger;

  constructor(private readonly deps: LibraryCandidatesDeps) {
    this.log = deps.log ?? ((level, message, fields) => serverLog(level, message, fields ?? {}));
  }

  private tmdbConfig(language: string): TmdbConfig | undefined {
    const configured = this.deps.tmdb();
    return configured?.apiKey ? { ...configured, language } : undefined;
  }

  private searchTmdbOf(kind: TitleKind, query: string, config: TmdbConfig, year?: number, outcome?: { failed: boolean; refused?: boolean }): Promise<MetaItem[]> {
    const search = this.deps.searchTmdb ?? ((type, text, cfg, when, result) =>
      tmdbSearch(type, text, cfg, undefined, { ...(when != null ? { year: when } : {}), ...(result ? { outcome: result } : {}) }));
    return search(kind, query, config, year, outcome);
  }

  private async searchCinemetaOf(query: string, kind: TitleKind, { outcome, quiet }: CandidateSearchOptions): Promise<LibraryCandidate[]> {
    const addon = this.deps.addons().find((item) => item.enabled && item.role !== "source" && isCinemeta(item));
    if (!addon) {
      this.log("DEBUG", "No Cinemeta addon to search for a library title", { ...(quiet ? {} : { query }), kind });
      return [];
    }
    const search = this.deps.searchCinemeta
      ?? (async (addons, text, type, result) => (await searchAll(addons, text, type, undefined, { respectGlobalSearch: false }, false,
        { ...(result ? { outcome: Object.assign(result, { notFoundIsAbsent: true }) } : {}) })).items);
    try {
      const items = await search([addon], query, kind, outcome);
      return items.map((item) => ({ item: { ...item, type: item.type || kind }, provider: "cinemeta" as const }));
    } catch (error) {
      if (outcome) outcome.failed = true;
      this.log("WARN", "The Cinemeta search failed", { provider: "cinemeta", kind, reason: quiet ? "error" : error instanceof Error ? error.message : String(error) });
      return [];
    }
  }

  /** TMDB first, Cinemeta when TMDB has nothing plausible or is not configured. A title is
   *  asked about in every form worth searching, but a provider that already named it well
   *  enough is not asked again. A year the file states narrows the first question, and one
   *  that comes back with nothing plausible is asked again without it. Names the caller kept
   *  beside the title, such as the one file of a folder, are searched after the title's own. */
  async searchLibraryCandidates(
    query: string, kind: TitleKind, year: number | undefined, language: string, extraQueries: string[] = [], options: CandidateSearchOptions = {},
  ): Promise<LibraryCandidate[]> {
    const trimmed = query.trim();
    if (!trimmed && !options.parsed) return [];
    const extras = extraQueries.map((extra) => extra.trim()).filter(Boolean);
    // The query is a typed title, not a path: a " / " in it is a separator, not a folder.
    const parsed: ParsedMedia = {
      ...(options.parsed ? options.parsed : withYear(parseMediaName(trimmed), year)),
      // One name kept beside the title is the file the folder holds; scoring reads it as a
      // half of the name, so it may propose a candidate but never bind one on its own.
      ...(extras.length === 1 ? { fileTitle: extras[0]! } : {}),
    };
    const variants = titleVariants(parsed);
    const searchQueries = variants.length
      ? variants.map((variant) => ({ text: variant.text, yearTitle: variant.yearTitle === true }))
      : [{ text: parsed.title || parsed.query || trimmed, yearTitle: false }];
    if (!searchQueries[0]!.text) return [];
    const searchYear = parsed.year;
    const seen = new Set(searchQueries.map((query) => normalizeTitle(query.text)));
    for (const extra of extras) {
      const key = normalizeTitle(extra);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      searchQueries.push({ text: extra, yearTitle: false });
    }

    const scoreOf = (candidates: LibraryCandidate[]) =>
      candidates.reduce((top, candidate) => Math.max(top, scoreHit(parsed, candidate.item, kind).score), 0);
    const ranked = (candidates: LibraryCandidate[]) =>
      [...candidates].sort((a, b) => scoreHit(parsed, b.item, kind).score - scoreHit(parsed, a.item, kind).score);

    const config = this.tmdbConfig(language);
    if (config) {
      // The question that first brought each candidate, for asking the same one in English.
      const sources = new Map<string, { text: string; year?: number }>();
      const ask = async (
        text: string,
        when?: number,
        searchConfig: TmdbConfig = config,
      ): Promise<LibraryCandidate[]> => {
        const result: { failed: boolean; refused?: boolean } = { failed: false };
        try {
          const items = await this.searchTmdbOf(kind, text, searchConfig, when, result);
          if (result.refused) {
            if (options.outcome) options.outcome.refused = true;
          } else if (result.failed) {
            if (options.outcome) options.outcome.failed = true;
          }
          return items.map((item) => ({ item, provider: "tmdb" as const }));
        } catch (error) {
          if (options.outcome) options.outcome.failed = true;
          this.log("WARN", "The TMDB search failed", { provider: "tmdb", kind, reason: options.quiet ? "error" : error instanceof Error ? error.message : String(error) });
          return [];
        }
      };
      let merged: LibraryCandidate[] = [];
      let best = 0;
      for (const query of searchQueries) {
        const text = query.text;
        const when = query.yearTitle ? undefined : searchYear;
        let found = when != null ? await ask(text, when) : await ask(text);
        for (const candidate of found) {
          if (!sources.has(candidate.item.id)) sources.set(candidate.item.id, { text, ...(when == null ? {} : { year: when }) });
        }
        if (searchYear != null && !query.yearTitle
          && !found.some((candidate) => scoreHit(parsed, candidate.item, kind).score >= SUGGESTION_MIN_SCORE)) {
          // The year may be wrong, or belong to a different release of the same name.
          const withoutYear = await ask(text);
          for (const candidate of withoutYear) {
            if (!sources.has(candidate.item.id)) sources.set(candidate.item.id, { text });
          }
          found = dedupe([...found, ...withoutYear]);
        }
        merged = dedupe([...merged, ...found]);
        best = scoreOf(merged);
        if (best >= AUTO_ACCEPT_MIN_SCORE) break;
      }
      // TMDB finds a film by its English name and answers with the localized one, which then does
      // not look like the file's. One more request, only where it can change the answer.
      if (merged.length && normalizeLanguage(config.language) !== "en") {
        let question: { text: string; year?: number } | undefined;
        if (best < AUTO_ACCEPT_MIN_SCORE) {
          question = sources.values().next().value;
        } else if (parsed.year == null) {
          const scored = merged.map((candidate) => ({ candidate, hit: scoreHit(parsed, candidate.item, kind) }));
          const top = scored.reduce((known, entry) => entry.hit.score > known.hit.score ? entry : known);
          const bestVotes = votesOf(top.candidate.item);
          const betterKnown = scored
            .filter((entry) => {
              const votes = votesOf(entry.candidate.item);
              return entry.candidate.item.id !== top.candidate.item.id
                && entry.hit.score < AUTO_ACCEPT_MIN_SCORE
                && votes >= NAMESAKE_MIN_VOTES && votes >= NAMESAKE_DOMINANCE * bestVotes;
            })
            .sort((left, right) => votesOf(right.candidate.item) - votesOf(left.candidate.item))[0];
          question = betterKnown ? sources.get(betterKnown.candidate.item.id) : undefined;
        }
        if (question) {
          const english = await ask(question.text, question.year, { ...config, language: "en-US" });
          const names = new Map(english.map((candidate) => [candidate.item.id, candidate.item.name]));
          merged = merged.map((candidate) => {
            const name = names.get(candidate.item.id);
            if (!name || name === candidate.item.name || name === candidate.item.originalTitle) return candidate;
            return { ...candidate, item: { ...candidate.item, englishTitle: name } };
          });
          best = scoreOf(merged);
        }
      }
      if (best >= SUGGESTION_MIN_SCORE) return ranked(merged);
      this.log("DEBUG", "TMDB offered no plausible candidate, trying Cinemeta", { provider: "tmdb", kind, ...(options.quiet ? {} : { query: trimmed }), best });
    }

    let merged: LibraryCandidate[] = [];
    let best = 0;
    for (const query of searchQueries) {
      const text = query.text;
      merged = dedupe([...merged, ...await this.searchCinemetaOf(text, kind, options)]);
      best = scoreOf(merged);
      if (best >= AUTO_ACCEPT_MIN_SCORE) break;
    }
    return ranked(merged);
  }

  /** The identity to bind for the chosen candidate: an IMDb id when TMDB has one, the
   *  TMDB id itself otherwise. A Cinemeta candidate is already bindable. */
  async resolveSelected(candidate: LibraryCandidate, kind: TitleKind, language: string, outcome?: { failed: boolean }): Promise<MetaItem> {
    if (candidate.provider !== "tmdb") return candidate.item;
    const tmdbId = tmdbIdOf(candidate.item.id);
    const config = this.tmdbConfig(language);
    if (tmdbId == null || !config) return candidate.item;
    const external = this.deps.externalId ?? ((type, id, cfg) => tmdbExternalIdResult(type, id, cfg));
    let answer: TmdbExternalIdResult = { status: "failed" };
    try { answer = await external(kind, tmdbId, config); }
    catch (error) {
      this.log("WARN", "The TMDB identity lookup failed", { provider: "tmdb", kind, reason: error instanceof Error ? error.message : String(error) });
    }
    if (answer.status === "failed" && outcome) outcome.failed = true;
    if (answer.status !== "found") return candidate.item;
    return { ...candidate.item, id: answer.imdb, tmdbId: candidate.item.id };
  }

  /** Alternate artwork of a chosen title, through the same provider that named it. */
  async galleryOf(candidate: LibraryCandidate, kind: TitleKind, language: string): Promise<NonNullable<MediaInfo["gallery"]>> {
    if (candidate.provider !== "tmdb") return [];
    const config = this.tmdbConfig(language);
    if (!config) return [];
    const gallery = this.deps.gallery ?? ((type, id, cfg) => tmdbGallery(type, id, cfg));
    // A gallery nobody could fetch is a title without a gallery, never a failed match.
    let pictures: NonNullable<MediaInfo["gallery"]> = [];
    try { pictures = await gallery(kind, candidate.item.id, config); }
    catch (error) {
      this.log("WARN", "The TMDB gallery lookup failed", { provider: "tmdb", kind, reason: error instanceof Error ? error.message : String(error) });
    }
    return pictures.filter((picture) => Boolean(picture.url)).map((picture) => ({ url: picture.url, kind: picture.kind }));
  }
}

export const createLibraryCandidates = (deps: LibraryCandidatesDeps): LibraryCandidates => new LibraryCandidates(deps);

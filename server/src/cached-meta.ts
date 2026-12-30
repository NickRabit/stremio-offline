import { addonIdentity } from "./addon-identity.js";
import { allowedAddons, metadata, type MetaOutcome, type MetaProvider } from "./addons.js";
import type { Viewer } from "./libraries.js";
import type { MetaCache } from "./meta-cache.js";
import type { AddonRecord, MetaItem } from "./types.js";

export interface CachedMetaOptions {
  fresh?: boolean;
  interactive?: boolean;
  artwork?: boolean;
  signal?: AbortSignal;
}

export interface CachedMetaDeps {
  cache: MetaCache<MetaItem>;
  addons(): AddonRecord[];
  /** The language of the one account, for a lookup with no request in hand. */
  defaultLanguage(): string;
  provider(language: string, outcome: { failed: boolean }, artwork: boolean): MetaProvider | undefined;
  prune(meta: MetaItem, signal?: AbortSignal): Promise<MetaItem>;
  stale: { keep(key: string, value: MetaItem, partial: boolean): Promise<MetaItem>; get(key: string): Promise<MetaItem | null> };
  offline(): boolean;
}

export type CachedMeta = (type: string, id: string, language?: string, viewer?: Viewer, opts?: CachedMetaOptions) => Promise<MetaItem | null>;

/** The least an answer is kept, however short a time its addon gives it: one screen asks for a
 *  title several times and must not send each of them on to the addon. */
const SHORTEST_TTL_MS = 60_000;
/** Most titles remembered as still being read by their addon. */
const MOST_UNSETTLED = 500;

/** A lookup with no request in hand -- the artwork queue, a backfill, a job that has just
 *  finished -- reads the language of the one account. A caller that knows which person is
 *  asking passes that person's language. */
export function createCachedMeta(deps: CachedMetaDeps): CachedMeta {
  const { cache } = deps;
  /** Titles whose last full answer held only for a while. When an addon then fails and another one
   *  answers, what that one gives must not stand for hours in place of the rest that was coming. */
  const unsettled = new Set<string>();
  /** How long this answer holds, when an addon said so or was about to say more. */
  const shortTime = (key: string, outcome: MetaOutcome): number | undefined => {
    if (outcome.failed && unsettled.has(key)) return SHORTEST_TTL_MS;
    if (outcome.maxAgeSeconds !== undefined) {
      unsettled.delete(key);
      unsettled.add(key);
      for (const oldest of unsettled) {
        if (unsettled.size <= MOST_UNSETTLED) break;
        unsettled.delete(oldest);
      }
      return Math.max(SHORTEST_TTL_MS, outcome.maxAgeSeconds * 1000);
    }
    if (!outcome.failed) unsettled.delete(key);
    return undefined;
  };

  /** One metadata lookup and what it leaves in the cache. */
  const lookupMeta = async (
    sources: AddonRecord[],
    key: string,
    type: string,
    id: string,
    language: string,
    opts: { interactive?: boolean; artwork?: boolean; signal?: AbortSignal; viewerKnown: boolean },
  ) => {
    const outcome: MetaOutcome = { failed: false };
    const since = cache.generation;
    const found = await metadata(
      sources, type, id, language,
      deps.provider(language, outcome, opts.artwork === true),
      opts.interactive ?? opts.viewerKnown === true,
      opts.artwork === true,
      opts.signal,
      outcome,
    ).catch(() => { outcome.failed = true; return null; });
    if (opts.signal?.aborted) return null;
    const value = found ? await deps.prune(found, opts.signal) : found;
    // Only a clean "nothing" is remembered, for half an hour: an addon that is down or slow
    // says nothing about the title, and the next reader asks again.
    if (value && Object.keys(value).length > 0) {
      // Only the detail reading is kept: Home's enrichment would rewrite hundreds of rows on the NAS.
      const full = opts.artwork ? await deps.stale.keep(key, value, outcome.failed) : value;
      // A partial answer is asked again once the internet is back.
      cache.set(key, full, outcome.failed, since, shortTime(key, outcome));
      return full;
    }
    if (opts.artwork && !opts.signal?.aborted && (outcome.failed || deps.offline())) {
      const stale = await deps.stale.get(key).catch(() => null);
      if (stale) return stale;
    }
    if (!opts.signal?.aborted && !outcome.failed) cache.fail(key, shortTime(key, outcome));
    return value;
  };

  return async (type, id, language = deps.defaultLanguage(), viewer, opts = {}) => {
    if (opts.signal?.aborted) return null;
    // The answer is merged from every candidate addon, so it cannot be filtered after the
    // fact: the allowance is part of the key, or one person's grants would decide what
    // another sees. A caller with no viewer reads every addon, as the background work needs.
    const sources = viewer ? allowedAddons(deps.addons(), viewer) : deps.addons();
    // The detail reading asks for the pictures as well, and its answer differs, so the two
    // never share a cache entry.
    // Each provider by what it is now, not only its key: one switched off, given another role or
    // refreshed must not keep answering from an entry it filled before.
    const key = `${type}:${id}:${language}:${opts.artwork ? "artwork:" : ""}${viewer ? sources.map((addon) => `${addon.key}@${addon.enabled ? "" : "off:"}${addonIdentity(addon)}`).join(",") : "*"}`;
    // `fresh` reads past the cache but still records its answer, so a scheduled check sees
    // what the providers say now without leaving the next reader to ask again.
    const hit = opts.fresh ? undefined : cache.get(key);
    if (hit?.hit) return hit.value;
    const lookup = { ...opts, viewerKnown: viewer !== undefined };
    if (opts.fresh) return lookupMeta(sources, key, type, id, language, lookup);
    // Concurrent readers of one key share one lookup, so a detail's parallel requests ask each
    // addon once. A reader whose request goes away stops waiting; the lookup is cancelled only
    // once all have gone. One that will not abort leaves it to finish: Home gives up waiting
    // after its deadline, and the answer still lands here for the next reader.
    return cache.join(key, (signal) => lookupMeta(sources, key, type, id, language, { ...lookup, signal }), opts.signal);
  };
}

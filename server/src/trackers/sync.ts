import type { FollowStore } from "../follows.js";
import { LIST_LIMITS, type ListStore, type NewListItem } from "../lists.js";
import { log } from "../logger.js";
import { compareEpisodes } from "../local-series.js";
import type { Store } from "../store.js";
import type { UserData } from "../users.js";
import {
  contiguousWatchedEnd,
  watchedItemKey,
  watchedItemsOf,
  type WatchedItem,
} from "../watch-history.js";
import type { LifecycleGate } from "./lifecycle-gate.js";
import type { TrackerLinkStore } from "./link-store.js";
import { outboxOf, pendingWatchlistChanges, sharesId, trackerIds } from "./outbox.js";
import {
  TraktError,
  type Page,
  type TraktActivities,
  type TraktClient,
  type TraktHistoryEvent,
  type TraktIds,
  type TraktWatchlistItem,
  type TraktWatchedMovie,
  type TraktWatchedShow,
} from "./trakt-client.js";
import type { OutboxEntry, TrackerProvider, TrackerSyncState } from "./types.js";
import { ensureFreshTokens } from "./worker.js";

export interface ImportedWatch {
  kind: "movie" | "episode";
  ids: TraktIds;
  season: number;
  episode: number;
  plays: number;
  lastWatchedAt?: string;
}

interface WatchlistCandidate {
  item: NewListItem;
  ids: OutboxEntry["ids"];
  listedAt: string;
  order: number;
}

interface RunState {
  userId: string;
  kind: "full" | "incremental";
  imported: number;
  skipped: number;
  rateRetries: number;
  generation: number;
  touched: Map<string, TouchedShow>;
  /** Before Trakt was first asked: a view during the run is never older than the next start. */
  startedAt: string;
}

interface TouchedShow {
  aliases: string[];
  newest: string;
}

const DEFAULT_RATE_WAIT_MS = 60_000;
const MIN_CALL_GAP_MS = 1000;
const TICK_FIRST_MS = 5 * 60_000;
const TICK_EVERY_MS = 3 * 60 * 60_000;
const RECENT_IMPORT_MS = 30 * 24 * 60 * 60_000;

const titleIds = (ids: TraktIds): { canonical: string; aliases: string[] } | undefined => {
  const imdb = typeof ids.imdb === "string" && /^tt\d+$/.test(ids.imdb) ? ids.imdb : undefined;
  const tmdb = Number.isInteger(ids.tmdb) && Number(ids.tmdb) > 0 ? `tmdb:${ids.tmdb}` : undefined;
  const canonical = imdb ?? tmdb;
  return canonical ? { canonical, aliases: [canonical, ...(tmdb && tmdb !== canonical ? [tmdb] : [])] } : undefined;
};

const latest = (current: string | undefined, incoming: string): string => {
  if (!current) return incoming;
  const a = Date.parse(current);
  const b = Date.parse(incoming);
  return Number.isFinite(a) && Number.isFinite(b) && a >= b ? current : incoming;
};

export function applyImported(
  data: UserData,
  items: readonly ImportedWatch[],
  provider: TrackerProvider,
  now: Date,
  touched?: Map<string, TouchedShow>,
): { written: number; skipped: number } {
  const current = watchedItemsOf(data);
  const next = { ...current };
  const clearedAt = typeof data.watchHistoryClearedAt === "string"
    ? Date.parse(data.watchHistoryClearedAt)
    : undefined;
  const at = now.toISOString();
  const changed = new Set<string>();
  const revived: Array<{ kind: ImportedWatch["kind"]; ids: OutboxEntry["ids"]; season: number; episode: number }> = [];
  const removals = Object.values(outboxOf(data)).filter((entry) =>
    entry.provider === provider && entry.action === "remove");
  let skipped = 0;
  const remember = (ids: ReturnType<typeof titleIds>, item: ImportedWatch) => {
    if (!ids || item.kind !== "episode" || !touched || item.lastWatchedAt === undefined) return;
    const current = touched.get(ids.canonical);
    touched.set(ids.canonical, {
      aliases: ids.aliases,
      newest: latest(current?.newest, item.lastWatchedAt),
    });
  };

  for (const item of items) {
    const ids = titleIds(item.ids);
    const lastPlayedAt = item.lastWatchedAt === undefined ? Number.NaN : Date.parse(item.lastWatchedAt);
    if (!ids || !Number.isFinite(lastPlayedAt) || !Number.isInteger(item.plays) || item.plays < 1) {
      skipped += 1;
      continue;
    }
    if (clearedAt !== undefined && Number.isFinite(clearedAt) && lastPlayedAt <= clearedAt) continue;

    const aliases = new Set(ids.aliases);
    for (const removal of removals) {
      if (removal.kind !== item.kind || removal.season !== item.season || removal.episode !== item.episode
        || !sharesId(removal.ids, item.ids)) continue;
      if (removal.ids.imdb !== undefined) aliases.add(removal.ids.imdb);
      if (removal.ids.tmdb !== undefined) aliases.add(`tmdb:${removal.ids.tmdb}`);
    }
    const key = [...aliases]
      .map((id) => watchedItemKey(item.kind, id, item.season, item.episode))
      .find((candidate) => Object.prototype.hasOwnProperty.call(next, candidate));
    // Read the rows this page already changed: one page may hold several views of one title.
    const previous = key ? next[key] as WatchedItem : undefined;
    const updatedAt = previous ? Date.parse(previous.updatedAt) : Number.NaN;
    if (previous?.played === 0 && Number.isFinite(updatedAt) && updatedAt > lastPlayedAt) continue;

    if (previous?.played === 1) {
      const plays = Math.max(Number.isInteger(previous.plays) ? previous.plays : 0, item.plays);
      const lastPlayed = latest(previous.lastPlayed, item.lastWatchedAt!);
      if (plays === previous.plays && lastPlayed === previous.lastPlayed) {
        // Still a watched episode Trakt reports: a run cut short before its pointer step
        // must find the show again when the same rows are read once more.
        remember(ids, item);
        continue;
      }
      next[key!] = { ...previous, plays, lastPlayed, updatedAt: at };
      changed.add(key!);
      remember(ids, item);
      continue;
    }

    if (previous?.played === 0) revived.push({ kind: item.kind, ids: item.ids, season: item.season, episode: item.episode });
    const target = key ?? watchedItemKey(item.kind, ids.canonical, item.season, item.episode);
    next[target] = {
      played: 1,
      plays: item.plays,
      lastPlayed: item.lastWatchedAt,
      origin: `import:${provider}`,
      updatedAt: at,
    } satisfies WatchedItem;
    changed.add(target);
    remember(ids, item);
  }

  if (changed.size) data.watched = next;
  // A view on the service newer than an unwatch here wins, so the removal still queued for it must
  // not delete that view.
  if (revived.length) {
    const outbox = outboxOf(data);
    const kept = Object.fromEntries(Object.entries(outbox).filter(([, entry]) => !(
      entry.action === "remove" && entry.provider === provider && revived.some((watch) =>
        watch.kind === entry.kind && watch.season === entry.season && watch.episode === entry.episode
        && sharesId(watch.ids, entry.ids)))));
    if (Object.keys(kept).length !== Object.keys(outbox).length) data.trackerOutbox = kept;
  }
  return { written: changed.size, skipped };
}

function importedMovie(movie: TraktWatchedMovie): ImportedWatch {
  return {
    kind: "movie",
    ids: movie.movie.ids,
    season: 0,
    episode: 0,
    plays: movie.plays,
    lastWatchedAt: movie.lastWatchedAt,
  };
}

function importedShow(show: TraktWatchedShow): ImportedWatch[] {
  return show.seasons.flatMap((season) => season.episodes.map((episode) => ({
    kind: "episode" as const,
    ids: show.show.ids,
    season: season.number,
    episode: episode.number,
    plays: episode.plays,
    lastWatchedAt: episode.lastWatchedAt,
  })));
}

function importedHistory(event: TraktHistoryEvent, kind: "movies" | "episodes"): ImportedWatch | undefined {
  if (kind === "movies" && event.movie) {
    return {
      kind: "movie",
      ids: event.movie.ids,
      season: 0,
      episode: 0,
      plays: 1,
      lastWatchedAt: event.watchedAt,
    };
  }
  if (kind === "episodes" && event.show && event.episode) {
    return {
      kind: "episode",
      ids: event.show.ids,
      season: event.episode.season,
      episode: event.episode.number,
      plays: 1,
      lastWatchedAt: event.watchedAt,
    };
  }
  return undefined;
}

export class TrackerSync {
  private readonly clock: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly runningRuns = new Map<string, Promise<void>>();
  private readonly queued = new Set<string>();
  private readonly again = new Set<string>();
  private readonly completedAt = new Map<string, string>();
  private readonly lastCallAt = new Map<string, number>();
  private readonly pointerStops = new Set<AbortController>();
  private readonly waiters = new Set<() => void>();
  private readonly seenUsers = new Set<string>();
  private started = false;
  private stopping = false;
  private tickToken = 0;

  constructor(private readonly deps: {
    store: Store;
    links: TrackerLinkStore;
    client: TraktClient;
    gate: LifecycleGate;
    accountActive(userId: string): boolean;
    follows: Pick<FollowStore, "findByMeta">;
    episodes(
      userId: string,
      seriesId: string,
      signal: AbortSignal,
    ): Promise<{ name?: string; poster?: string; list: { season: number; episode: number }[] } | undefined>;
    lists: ListStore;
    newListId: () => string;
    clock?: () => number;
    setTimer?: (fn: () => void, ms: number) => unknown;
  }) {
    this.clock = deps.clock ?? Date.now;
    this.setTimer = deps.setTimer ?? ((fn, ms) => {
      const timer = setTimeout(fn, ms);
      timer.unref?.();
      return timer;
    });
  }

  start(): void {
    if (this.started || this.stopping) return;
    this.started = true;
    this.scheduleTick(TICK_FIRST_MS);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.started = false;
    this.tickToken += 1;
    for (const controller of this.pointerStops) controller.abort();
    for (const wake of [...this.waiters]) wake();
    await Promise.all([...this.seenUsers].map((userId) => this.deps.gate.cancel(userId)));
    await Promise.allSettled(this.runningRuns.values());
  }

  request(userId: string): void {
    if (this.stopping || this.queued.has(userId)
      || !this.deps.accountActive(userId) || !this.deps.links.link(userId, "trakt")) return;
    // A run still finishing (a disconnect cut it short, or it waits out a limit) must not
    // swallow this request: it runs again once that one ends.
    if (this.runningRuns.has(userId)) {
      this.again.add(userId);
      return;
    }
    this.seenUsers.add(userId);
    this.queued.add(userId);
    this.setTimer(() => {
      if (this.stopping || !this.queued.delete(userId)) return;
      this.launch(userId);
    }, 0);
  }

  running(userId: string): boolean {
    return this.queued.has(userId) || this.runningRuns.has(userId);
  }

  private scheduleTick(ms: number): void {
    if (!this.started || this.stopping) return;
    const token = ++this.tickToken;
    this.setTimer(() => {
      if (token !== this.tickToken || !this.started || this.stopping) return;
      for (const userId of this.deps.links.userIds()) this.request(userId);
      this.scheduleTick(TICK_EVERY_MS);
    }, ms);
  }

  private launch(userId: string): void {
    if (this.stopping || this.runningRuns.has(userId)) return;
    const run = this.run(userId).finally(() => {
      this.runningRuns.delete(userId);
      if (this.again.delete(userId)) this.request(userId);
    });
    this.runningRuns.set(userId, run);
  }

  private activeLink(userId: string, provider: TrackerProvider, signal: AbortSignal) {
    if (this.stopping || signal.aborted || !this.deps.accountActive(userId)) return undefined;
    const link = this.deps.links.link(userId, provider);
    return link?.state === "needs-sign-in" ? undefined : link;
  }

  private canContinue(run: RunState, signal: AbortSignal): boolean {
    return this.deps.gate.generation(run.userId) === run.generation
      && this.activeLink(run.userId, "trakt", signal) !== undefined;
  }

  private async wait(ms: number): Promise<void> {
    if (this.stopping) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        this.waiters.delete(done);
        resolve();
      };
      this.waiters.add(done);
      this.setTimer(done, Math.max(0, ms));
    });
  }

  private async pace(userId: string): Promise<void> {
    const previous = this.lastCallAt.get(userId);
    if (previous !== undefined) {
      const remaining = MIN_CALL_GAP_MS - (this.clock() - previous);
      if (remaining > 0) await this.wait(remaining);
    }
    this.lastCallAt.set(userId, this.clock());
  }

  private async attempt<T>(
    run: RunState,
    work: (tokens: string, signal: AbortSignal) => Promise<T>,
  ): Promise<T | undefined> {
    while (!this.stopping) {
      if (this.deps.gate.generation(run.userId) !== run.generation) return undefined;
      try {
        return await this.deps.gate.run(run.userId, async (signal) => {
          if (!this.canContinue(run, signal)) return undefined;
          try {
            const tokens = await ensureFreshTokens({
              links: this.deps.links,
              client: this.deps.client,
              clock: this.clock,
              activeLink: (userId, provider, activeSignal) =>
                this.deps.gate.generation(run.userId) === run.generation
                  ? this.activeLink(userId, provider, activeSignal)
                  : undefined,
              beforeRequest: () => this.pace(run.userId),
            }, run.userId, "trakt", signal);
            if (!tokens) return undefined;
            await this.pace(run.userId);
            if (!this.canContinue(run, signal)) return undefined;
            return await work(tokens.accessToken, signal);
          } catch (error) {
            if (error instanceof TraktError && (error.code === "unauthorized" || error.code === "limit")
              && this.canContinue(run, signal)) {
              await this.deps.links.setState(
                run.userId,
                "trakt",
                error.code === "unauthorized" ? "needs-sign-in" : "limit",
              );
            }
            throw error;
          }
        });
      } catch (error) {
        if (this.stopping) return undefined;
        if (error instanceof TraktError && error.code === "rate" && run.rateRetries < 3) {
          run.rateRetries += 1;
          await this.wait(error.retryAfterMs ?? DEFAULT_RATE_WAIT_MS);
          continue;
        }
        return undefined;
      }
    }
    return undefined;
  }

  private async applyPage(
    run: RunState,
    load: (token: string, signal: AbortSignal) => Promise<Page<ImportedWatch>>,
  ): Promise<Page<ImportedWatch> | undefined> {
    let blocked = false;
    const page = await this.attempt(run, async (token, signal) => {
      const loaded = await load(token, signal);
      if (!this.canContinue(run, signal)) return undefined;
      await this.deps.store.update((state) => {
        if (!this.canContinue(run, signal)) {
          blocked = true;
          return false;
        }
        const data = state.userData?.[run.userId];
        if (!data) {
          blocked = true;
          return false;
        }
        const result = applyImported(data, loaded.items, "trakt", new Date(this.clock()), run.touched);
        run.imported += result.written;
        run.skipped += result.skipped + loaded.dropped;
        return result.written === 0 ? false : undefined;
      });
      return loaded;
    });
    return blocked ? undefined : page;
  }

  private async readAllPages(
    run: RunState,
    load: (token: string, page: number, signal: AbortSignal) => Promise<Page<ImportedWatch>>,
  ): Promise<boolean> {
    for (let page = 1; ; page += 1) {
      const loaded = await this.applyPage(run, (token, signal) => load(token, page, signal));
      if (!loaded) return false;
      if (page >= loaded.pageCount) return true;
    }
  }

  /** When the last successful run ended, also when it changed nothing and wrote nothing. */
  lastCompletedAt(userId: string): string | undefined {
    return this.completedAt.get(userId);
  }

  private async storedSync(run: RunState, sync: TrackerSyncState): Promise<boolean> {
    return this.deps.gate.run(run.userId, async (signal) => {
      if (!this.canContinue(run, signal)) return false;
      const stored = this.deps.links.link(run.userId, "trakt")?.sync;
      // Nothing read and the cursor unchanged: keep the time in memory, no disk write.
      const unchanged = stored !== undefined && run.imported === 0
        && stored.moviesWatchedAt === sync.moviesWatchedAt
        && stored.episodesWatchedAt === sync.episodesWatchedAt
        && stored.watchlistAt === sync.watchlistAt;
      if (!unchanged) await this.deps.links.setSync(run.userId, "trakt", sync);
      this.completedAt.set(run.userId, sync.at);
      return true;
    });
  }

  private async movePointers(run: RunState): Promise<boolean> {
    if (run.touched.size === 0) return true;
    const data = this.deps.store.userData(run.userId);
    const markers = (data.watchedSeries ?? {}) as Record<string, {
      name: string;
      poster?: string;
      addonKey?: string;
      season: number;
      episode: number;
      updatedAt: string;
    }>;
    const cutoff = this.clock() - RECENT_IMPORT_MS;
    const candidates = [...run.touched.entries()]
      .filter(([, show]) => show.aliases.some((id) => Object.prototype.hasOwnProperty.call(markers, id))
        || show.aliases.some((id) => this.deps.follows.findByMeta(run.userId, "series", id) !== undefined)
        || Date.parse(show.newest) >= cutoff)
      // Bounded by eligibility itself (pointers, follows, the last 30 days); a cap would lose
      // the rest for good, because a later incremental run never sees those rows again.
      .sort((left, right) => Date.parse(right[1].newest) - Date.parse(left[1].newest));
    if (candidates.length === 0) return true;

    const loaded: Array<{
      ids: string[];
      newest: string;
      meta: { name?: string; poster?: string; list: { season: number; episode: number }[] };
    }> = [];
    const controller = new AbortController();
    this.pointerStops.add(controller);
    try {
      for (const [canonical, show] of candidates) {
        if (!this.canContinue(run, controller.signal)) return false;
        try {
          const meta = await this.deps.episodes(run.userId, canonical, controller.signal);
          if (!this.canContinue(run, controller.signal)) return false;
          if (!meta || meta.list.length === 0) continue;
          loaded.push({ ids: show.aliases, newest: show.newest, meta });
        } catch {
          if (!this.canContinue(run, controller.signal)) return false;
        }
      }
    } finally {
      this.pointerStops.delete(controller);
    }
    if (loaded.length === 0) return this.canContinue(run, controller.signal);

    let blocked = false;
    await this.deps.gate.run(run.userId, async (signal) => {
      if (!this.canContinue(run, signal)) return;
      await this.deps.store.update((state) => {
        if (!this.canContinue(run, signal)) {
          blocked = true;
          return false;
        }
        const account = state.userData?.[run.userId];
        if (!account) {
          blocked = true;
          return false;
        }
        const current = (account.watchedSeries ?? {}) as typeof markers;
        let changed = false;
        const now = new Date(this.clock()).toISOString();

        for (const show of loaded) {
          const markerId = show.ids.find((id) => Object.prototype.hasOwnProperty.call(current, id));
          const marker = markerId ? current[markerId] : undefined;
          const follow = show.ids
            .map((id) => this.deps.follows.findByMeta(run.userId, "series", id))
            .find((value) => value !== undefined);
          if (!marker && !follow && Date.parse(show.newest) < this.clock() - RECENT_IMPORT_MS) continue;

          const end = contiguousWatchedEnd(account, show.ids, show.meta.list, marker);
          // A pointer on a special sorts after every regular episode, so it is never moved:
          // a regular pointer would newly expose that run to following's retention.
          if (!end || (marker && compareEpisodes(end, marker) <= 0)) continue;
          if (!marker && Object.keys(current).length >= 60) continue;

          const name = marker ? marker.name : follow ? follow.name : show.meta.name;
          if (!name?.trim()) continue;
          const poster = marker ? marker.poster : follow ? follow.poster : show.meta.poster;
          const addonKey = marker ? marker.addonKey : follow?.addonKey;
          // Following reads the pointer under the id the show was followed by.
          current[markerId ?? follow?.metaId ?? show.ids[0]!] = {
            name,
            ...(poster !== undefined ? { poster } : {}),
            ...(addonKey !== undefined ? { addonKey } : {}),
            season: end.season,
            episode: end.episode,
            updatedAt: now,
          };
          changed = true;
        }

        if (!changed) return false;
        const markerIds = Object.keys(current)
          .sort((left, right) => current[right]!.updatedAt.localeCompare(current[left]!.updatedAt));
        account.watchedSeries = Object.fromEntries(markerIds.slice(0, 60).map((id) => [id, current[id]!]));
      });
    });
    return !blocked && this.canContinue(run, controller.signal);
  }

  private async syncWatchlist(
    run: RunState,
    activities: TraktActivities,
    sync: TrackerSyncState | undefined,
  ): Promise<boolean> {
    if (!this.deps.lists.persistent) return true;
    const link = this.deps.links.link(run.userId, "trakt");
    if (!link) return false;
    const existingId = link.watchlistListId;
    if (existingId !== undefined) {
      const existing = this.deps.lists.get(existingId);
      if (!existing || existing.source?.kind !== "trakt") return true;
      if (activities.watchlistAt === sync?.watchlistAt) return true;
    }

    const candidates: WatchlistCandidate[] = [];
    let skipped = 0;
    for (const kind of ["movies", "shows"] as const) {
      for (let pageNumber = 1; ; pageNumber += 1) {
        const loaded = await this.attempt(run, async (token, signal) => {
          const result = await this.deps.client.watchlist(token, kind, pageNumber, signal);
          return this.canContinue(run, signal) ? result : undefined;
        });
        if (!loaded) return false;
        skipped += loaded.dropped;
        for (const item of loaded.items) {
          const mapped = this.watchlistCandidate(item, kind, candidates.length);
          if (!mapped) {
            skipped += 1;
            continue;
          }
          candidates.push(mapped);
        }
        if (pageNumber >= loaded.pageCount) break;
      }
    }

    candidates.sort((left, right) => {
      const leftTime = Date.parse(left.listedAt);
      const rightTime = Date.parse(right.listedAt);
      if (Number.isFinite(leftTime) && Number.isFinite(rightTime) && leftTime !== rightTime) {
        return rightTime - leftTime;
      }
      if (left.listedAt !== right.listedAt) return right.listedAt.localeCompare(left.listedAt);
      return left.order - right.order;
    });
    const seen = new Set<string>();
    const selected: WatchlistCandidate[] = [];
    let truncated = false;
    for (const candidate of candidates) {
      const key = `${candidate.item.type}:${candidate.item.titleId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (selected.length >= LIST_LIMITS.items) {
        truncated = true;
        break;
      }
      selected.push(candidate);
    }

    return this.deps.gate.run(run.userId, async (signal) => {
      if (!this.canContinue(run, signal)) return false;
      const currentLink = this.deps.links.link(run.userId, "trakt");
      if (!currentLink) return false;
      const pending = pendingWatchlistChanges(this.deps.store.userData(run.userId), "trakt");
      const kindOf = (item: NewListItem) => item.type === "series" ? "show" : "movie";
      const synced = selected
        .filter((candidate) => !pending.some((change) =>
          change.action === "watchlist-remove"
          && change.kind === kindOf(candidate.item)
          && sharesId(change.ids, candidate.ids)))
        .map((candidate) => candidate.item);
      if (pending.length) {
        const localList = existingId === undefined
          ? this.deps.lists.ownedBy(run.userId).find((list) => list.source?.kind === "trakt")
          : this.deps.lists.get(existingId);
        const localItems = localList ? this.deps.lists.items(localList.id) : [];
        for (const change of pending) {
          if (change.action !== "watchlist-add" || synced.length >= LIST_LIMITS.items) continue;
          if (selected.some((candidate) => kindOf(candidate.item) === change.kind
            && sharesId(candidate.ids, change.ids))) continue;
          const local = localItems.find((item) => {
            if (kindOf(item) !== change.kind) return false;
            const localIds = trackerIds(item.titleId);
            return localIds !== undefined && sharesId(localIds, change.ids);
          });
          if (!local) continue;
          if (synced.some((item) => item.type === local.type && item.titleId === local.titleId)) continue;
          synced.push({
            type: local.type,
            titleId: local.titleId,
            name: local.name,
            ...(local.year === undefined ? {} : { year: local.year }),
            ...(local.poster === undefined ? {} : { poster: local.poster }),
            origins: local.origins,
          });
        }
      }
      const now = new Date(this.clock()).toISOString();
      if (existingId === undefined) {
        // A list this account already follows Trakt with (a crash after creating it, before its
        // id reached the link) is taken over rather than created a second time.
        const adopted = this.deps.lists.ownedBy(run.userId).find((list) => list.source?.kind === "trakt");
        if (adopted) {
          await this.deps.lists.commitSync(adopted.id, 1, { ok: true, items: synced, skipped, truncated }, now);
          // Its creation may have stopped before the pin.
          if (!adopted.pinned) await this.deps.lists.setPinned(adopted.id, run.userId, true);
          await this.deps.links.setWatchlistListId(run.userId, "trakt", adopted.id);
          return true;
        }
        // An account at the list limit gets no list; the next change on Trakt tries again.
        if (this.deps.lists.ownedBy(run.userId).length >= LIST_LIMITS.lists) return true;
        const created = await this.deps.lists.create(
          run.userId,
          { name: "Trakt watchlist", sort: "manual" },
          now,
          this.deps.newListId(),
          {
            source: {
              kind: "trakt",
              id: 1,
              url: `https://trakt.tv/users/${encodeURIComponent(currentLink.serviceUserName)}/watchlist`,
              syncedAt: now,
              skipped,
              truncated,
            },
            items: synced,
          },
        );
        await this.deps.lists.setPinned(created.id, run.userId, true);
        await this.deps.links.setWatchlistListId(run.userId, "trakt", created.id);
        return true;
      }

      const current = this.deps.lists.get(existingId);
      if (!current || current.source?.kind !== "trakt") return true;
      await this.deps.lists.commitSync(
        existingId,
        1,
        { ok: true, items: synced, skipped, truncated },
        now,
      );
      return true;
    });
  }

  private watchlistCandidate(
    item: TraktWatchlistItem,
    kind: "movies" | "shows",
    order: number,
  ): WatchlistCandidate | undefined {
    const media = "movie" in item ? item.movie : item.show;
    const ids = titleIds(media.ids);
    if (!ids) return undefined;
    return {
      item: {
        type: kind === "movies" ? "movie" : "series",
        titleId: ids.canonical,
        name: media.title,
        ...(media.year === undefined ? {} : { year: String(media.year) }),
        // Trakt sends no pictures; Cinemeta's poster address is keyed by the IMDb id, as for an
        // imported file.
        ...(ids.canonical.startsWith("tt") ? { poster: `https://images.metahub.space/poster/small/${ids.canonical}/img` } : {}),
        origins: { catalog: true, remote: [] },
      },
      ids: { ...media.ids },
      listedAt: item.listedAt,
      order,
    };
  }

  private async full(run: RunState): Promise<boolean> {
    const activities = await this.attempt(run, async (token, signal) =>
      this.deps.client.lastActivities(token, signal));
    if (!activities) return false;

    const movies = await this.readAllPages(run, async (token, page, signal) => {
      const result = await this.deps.client.watchedMovies(token, page, signal);
      return { ...result, items: result.items.map(importedMovie) };
    });
    if (!movies) return false;
    const shows = await this.readAllPages(run, async (token, page, signal) => {
      const result = await this.deps.client.watchedShows(token, page, signal);
      return { ...result, items: result.items.flatMap(importedShow) };
    });
    if (!shows) return false;
    if (!await this.movePointers(run)) return false;
    if (!await this.syncWatchlist(run, activities, undefined)) return false;

    return this.storedSync(run, {
      at: run.startedAt,
      ...activities,
      imported: run.imported,
      skipped: run.skipped,
    });
  }

  private historyStart(stored: string | undefined, fallbackAt: string): string {
    const fallback = Date.parse(fallbackAt);
    const cursor = Date.parse(stored ?? "");
    return new Date((Number.isFinite(cursor) ? cursor : Number.isFinite(fallback) ? fallback : this.clock()) - 60_000).toISOString();
  }

  private async incremental(run: RunState, sync: TrackerSyncState): Promise<boolean> {
    const activities = await this.attempt(run, async (token, signal) =>
      this.deps.client.lastActivities(token, signal));
    if (!activities) return false;

    for (const [kind, current] of [
      ["movies", activities.moviesWatchedAt],
      ["episodes", activities.episodesWatchedAt],
    ] as const) {
      const previous = kind === "movies" ? sync.moviesWatchedAt : sync.episodesWatchedAt;
      if (current === previous) continue;
      const startAt = this.historyStart(previous, sync.at);
      const read = await this.readAllPages(run, async (token, page, signal) => {
        const result = await this.deps.client.history(token, kind, startAt, page, signal);
        return {
          ...result,
          items: result.items.flatMap((event) => {
            const imported = importedHistory(event, kind);
            return imported ? [imported] : [];
          }),
        };
      });
      if (!read) return false;
    }
    if (!await this.movePointers(run)) return false;
    if (!await this.syncWatchlist(run, activities, sync)) return false;

    return this.storedSync(run, {
      at: run.startedAt,
      ...activities,
      imported: run.imported,
      skipped: run.skipped,
    });
  }

  private async run(userId: string): Promise<void> {
    if (this.stopping || !this.deps.accountActive(userId)) return;
    const link = this.deps.links.link(userId, "trakt");
    if (!link || link.state === "needs-sign-in") return;
    const kind = link.sync ? "incremental" : "full";
    const run: RunState = {
      userId,
      kind,
      imported: 0,
      skipped: 0,
      rateRetries: 0,
      generation: this.deps.gate.generation(userId),
      touched: new Map(),
      startedAt: new Date(this.clock()).toISOString(),
    };
    try {
      if (link.sync) await this.incremental(run, link.sync);
      else await this.full(run);
    } catch {
      // A failed run keeps the previous cursor and runs again on the next tick.
    } finally {
      log("INFO", "Tracker sync finished", {
        userId,
        kind,
        imported: run.imported,
        skipped: run.skipped,
      });
    }
  }
}

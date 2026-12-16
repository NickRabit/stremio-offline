import type { Store } from "../store.js";
import type { UserData } from "../users.js";
import type { TrackerLinkStore } from "./link-store.js";
import type { LifecycleGate } from "./lifecycle-gate.js";
import { outboxOf } from "./outbox.js";
import { TraktError, type TraktClient } from "./trakt-client.js";
import type { OutboxEntry, TrackerLink, TrackerProvider, TrackerTokens } from "./types.js";

export interface TrackerWorkerDeps {
  store: Store;
  links: TrackerLinkStore;
  client: TraktClient;
  gate: LifecycleGate;
  accountActive(userId: string): boolean;
  watchlistDropped?(userId: string, entries: readonly OutboxEntry[]): Promise<void>;
  watchlistDelivered?(userId: string): void;
  clock?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
}

interface AccountState {
  attempts: number;
  nextAt: number;
  lastCallAt: number;
  couldNotSend: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_AGE_MS = 7 * DAY_MS;
const MIN_CALL_GAP_MS = 1000;
const DEFAULT_RATE_WAIT_MS = 60_000;
const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000;
const BATCH_LIMIT = 100;

export async function ensureFreshTokens(
  deps: {
    links: TrackerLinkStore;
    client: Pick<TraktClient, "refresh">;
    clock: () => number;
    activeLink(userId: string, provider: TrackerProvider, signal: AbortSignal): TrackerLink | undefined;
    beforeRequest?: () => Promise<void>;
  },
  userId: string,
  provider: TrackerProvider,
  signal: AbortSignal,
): Promise<TrackerTokens | undefined> {
  const currentLink = deps.activeLink(userId, provider, signal);
  if (!currentLink) return undefined;
  let tokens = await deps.links.tokens(userId, provider);
  if (!deps.activeLink(userId, provider, signal)) return undefined;
  const expiresAt = Date.parse(currentLink.expiresAt);
  if (!Number.isFinite(expiresAt) || expiresAt - deps.clock() < DAY_MS) {
    await deps.beforeRequest?.();
    if (!deps.activeLink(userId, provider, signal)) return undefined;
    tokens = await deps.client.refresh(tokens.refreshToken, signal);
    if (!deps.activeLink(userId, provider, signal)) return undefined;
    await deps.links.replaceTokens(userId, provider, tokens);
    if (!deps.activeLink(userId, provider, signal)) return undefined;
  }
  return tokens;
}

export class TrackerWorker {
  private readonly clock: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly accounts = new Map<string, AccountState>();
  private readonly seenUsers = new Set<string>();
  private started = false;
  private stopping = false;
  private timerToken = 0;
  private timerDueAt = Number.POSITIVE_INFINITY;

  constructor(private readonly deps: TrackerWorkerDeps) {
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
    this.schedule(0);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    this.started = false;
    this.timerToken += 1;
    this.timerDueAt = Number.POSITIVE_INFINITY;
    await Promise.all([...this.seenUsers].map((userId) => this.deps.gate.cancel(userId)));
  }

  kick(_userId?: string): void {
    if (this.stopping) return;
    this.schedule(0);
  }

  async deliverOnce(userId: string): Promise<void> {
    if (this.stopping) return;
    this.seenUsers.add(userId);
    await this.deps.gate.run(userId, (signal) => this.deliver(userId, signal));
  }

  couldNotSend(userId: string): number {
    return this.account(userId).couldNotSend;
  }

  private account(userId: string): AccountState {
    let state = this.accounts.get(userId);
    if (!state) {
      state = { attempts: 0, nextAt: 0, lastCallAt: 0, couldNotSend: 0 };
      this.accounts.set(userId, state);
    }
    return state;
  }

  private schedule(ms: number): void {
    if (this.stopping) return;
    const now = this.clock();
    const dueAt = now + Math.max(0, ms);
    if (dueAt >= this.timerDueAt) return;
    const token = ++this.timerToken;
    this.timerDueAt = dueAt;
    this.setTimer(() => {
      if (token !== this.timerToken || this.stopping) return;
      this.timerDueAt = Number.POSITIVE_INFINITY;
      void this.drain();
    }, Math.max(0, dueAt - now));
  }

  private async drain(): Promise<void> {
    if (this.stopping) return;
    const users = this.deps.store.users().map((user) => user.id);
    await Promise.allSettled(users.map((userId) => this.deliverOnce(userId)));
    if (!this.started || this.stopping) return;
    const now = this.clock();
    const next = [...this.accounts.values()]
      .map((state) => state.nextAt)
      .filter((at) => at > now)
      .sort((left, right) => left - right)[0];
    this.schedule(next === undefined ? 60_000 : next - now);
  }

  private activeLink(userId: string, provider: TrackerProvider, signal: AbortSignal): TrackerLink | undefined {
    if (this.stopping || signal.aborted || !this.deps.accountActive(userId)) return undefined;
    const link = this.deps.links.link(userId, provider);
    return link?.state === "needs-sign-in" ? undefined : link;
  }

  /** A 420 holds this account like a 429 does, so a new watch cannot send again early. */
  private holdForLimit(userId: string): void {
    this.account(userId).nextAt = this.clock() + DEFAULT_RATE_WAIT_MS;
    this.schedule(DEFAULT_RATE_WAIT_MS);
  }

  private retry(userId: string, error: TraktError): void {
    const state = this.account(userId);
    const now = this.clock();
    if (error.code === "rate") {
      state.nextAt = now + (error.retryAfterMs ?? DEFAULT_RATE_WAIT_MS);
    } else {
      state.attempts += 1;
      const delay = Math.min(60_000 * 2 ** (state.attempts - 1), MAX_BACKOFF_MS);
      state.nextAt = now + delay;
    }
    this.schedule(state.nextAt - now);
  }

  private async remove(userId: string, provider: TrackerProvider, ids: readonly string[]): Promise<void> {
    if (!ids.length) return;
    await this.deps.store.update((state) => {
      const data = state.userData?.[userId];
      if (!data) return false;
      const current = outboxOf(data);
      const next = { ...current };
      let changed = false;
      for (const id of ids) {
        if (next[id]?.provider === provider) {
          delete next[id];
          changed = true;
        }
      }
      if (!changed) return false;
      data.trackerOutbox = next;
    });
  }

  private async markState(
    userId: string,
    provider: TrackerProvider,
    state: "needs-sign-in" | "limit",
    signal: AbortSignal,
  ): Promise<void> {
    if (!this.activeLink(userId, provider, signal)) return;
    await this.deps.links.setState(userId, provider, state);
  }

  private async deliver(userId: string, signal: AbortSignal): Promise<void> {
    if (this.stopping || signal.aborted || !this.deps.accountActive(userId)) return;
    const state = this.account(userId);
    const now = this.clock();
    if (state.nextAt > now) {
      this.schedule(state.nextAt - now);
      return;
    }

    const data = this.deps.store.userData(userId);
    const entries = Object.entries(outboxOf(data));
    const link = entries.length
      ? this.deps.links.link(userId, entries[0]![1].provider)
      : undefined;
    if (!entries.length || !link || link.state === "needs-sign-in") return;
    const provider = link.provider;

    const expiredAt = now - MAX_AGE_MS;
    const expired = entries
      .filter(([, entry]) => entry.provider === provider && Date.parse(entry.queuedAt) < expiredAt)
      .map(([id]) => id);
    if (expired.length) {
      await this.remove(userId, provider, expired);
      state.couldNotSend += expired.length;
      if (!this.activeLink(userId, provider, signal)) return;
    }

    let currentLink = this.activeLink(userId, provider, signal);
    if (!currentLink) return;
    try {
      if (!await ensureFreshTokens({
        links: this.deps.links,
        client: this.deps.client,
        clock: this.clock,
        activeLink: (account, tracker, activeSignal) => this.activeLink(account, tracker, activeSignal),
      }, userId, provider, signal)) return;
      currentLink = this.activeLink(userId, provider, signal);
      if (!currentLink) return;
    } catch (error) {
      if (this.stopping || signal.aborted) return;
      if (error instanceof TraktError) {
        if (error.code === "unauthorized") {
          await this.markState(userId, provider, "needs-sign-in", signal);
          return;
        }
        if (error.code === "limit") {
          await this.markState(userId, provider, "limit", signal);
          this.holdForLimit(userId);
          return;
        }
        this.retry(userId, error);
        return;
      }
      this.retry(userId, new TraktError(0, "network"));
      return;
    }

    const sorted = Object.entries(outboxOf(this.deps.store.userData(userId)))
      .filter(([, entry]) => entry.provider === provider)
      .sort(([leftId, left], [rightId, right]) =>
        Date.parse(left.queuedAt) - Date.parse(right.queuedAt) || leftId.localeCompare(rightId));
    if (!sorted.length) return;
    const action = sorted[0]![1].action ?? "add";
    const current: Array<[string, OutboxEntry]> = [];
    for (const candidate of sorted) {
      if (current.length >= BATCH_LIMIT || (candidate[1].action ?? "add") !== action) break;
      current.push(candidate);
    }
    const callNow = this.clock();
    if (callNow - state.lastCallAt < MIN_CALL_GAP_MS) {
      this.schedule(MIN_CALL_GAP_MS - (callNow - state.lastCallAt));
      return;
    }

    let tokens;
    try {
      tokens = await this.deps.links.tokens(userId, provider);
    } catch {
      this.retry(userId, new TraktError(0, "network"));
      return;
    }
    currentLink = this.activeLink(userId, provider, signal);
    if (!currentLink) return;
    // A mark changed while the tokens were read replaces its queued row: send only what is still queued.
    const live = outboxOf(this.deps.store.userData(userId));
    const still = current.filter(([id]) => (live[id]?.action ?? "add") === action && live[id] !== undefined);
    if (!still.length) {
      this.schedule(0);
      return;
    }
    const batch = still.map(([, entry]) => entry) as OutboxEntry[];
    const ids = still.map(([id]) => id);
    state.lastCallAt = this.clock();
    let sent: { notFound: number; notFoundEntries?: readonly OutboxEntry[] };
    try {
      if (action === "remove") {
        sent = await this.deps.client.removeHistory(tokens.accessToken, batch, signal);
      } else if (action === "watchlist-add") {
        sent = await this.deps.client.addWatchlist(tokens.accessToken, batch, signal);
      } else if (action === "watchlist-remove") {
        sent = await this.deps.client.removeWatchlist(tokens.accessToken, batch, signal);
      } else {
        sent = await this.deps.client.addHistory(tokens.accessToken, batch, signal);
      }
    } catch (error) {
      if (this.stopping || signal.aborted) return;
      if (error instanceof TraktError) {
        if (error.code === "unauthorized") {
          await this.markState(userId, provider, "needs-sign-in", signal);
        } else if (error.code === "limit" && action !== "watchlist-add") {
          await this.markState(userId, provider, "limit", signal);
          this.holdForLimit(userId);
        } else if (error.code === "rejected" || error.code === "limit") {
          // A full Trakt watchlist answers 420 too; that is about the list, not the app link.
          if (!this.activeLink(userId, provider, signal)) return;
          await this.remove(userId, provider, ids);
          state.couldNotSend += ids.length;
          if (action === "watchlist-add") await this.deps.watchlistDropped?.(userId, batch);
        } else {
          this.retry(userId, error);
        }
        return;
      }
      this.retry(userId, new TraktError(0, "network"));
      return;
    }

    if (!this.activeLink(userId, provider, signal)) return;
    await this.remove(userId, provider, ids);
    state.couldNotSend += Math.min(sent.notFound, ids.length);
    state.attempts = 0;
    state.nextAt = 0;
    if (currentLink.state === "limit") await this.deps.links.setState(userId, provider, "ok");
    if (action === "watchlist-add" && sent.notFoundEntries?.length) {
      await this.deps.watchlistDropped?.(userId, sent.notFoundEntries);
    }
    if (action === "watchlist-add" || action === "watchlist-remove") {
      this.deps.watchlistDelivered?.(userId);
    }
    const left = Object.values(outboxOf(this.deps.store.userData(userId))).some((entry) => entry.provider === provider);
    if (left) this.schedule(MIN_CALL_GAP_MS);
  }
}

import { log } from "../logger.js";
import type { LifecycleGate } from "./lifecycle-gate.js";
import type { TrackerLinkStore } from "./link-store.js";
import { idsFor } from "./outbox.js";
import { TraktError, type TraktClient } from "./trakt-client.js";
import type { OutboxEntry, TrackerLink, TrackerProvider, TrackerTokens } from "./types.js";
import { ensureFreshTokens } from "./worker.js";

export interface ScrobbleReport {
  key: string;
  kind: "movie" | "episode";
  titleId: string;
  aliases: readonly string[];
  season: number;
  episode: number;
  title?: string;
  position: number;
  duration: number;
  final: boolean;
  finished: boolean;
}

interface ScrobbleItem {
  kind: "movie" | "episode";
  ids: OutboxEntry["ids"];
  season: number;
  episode: number;
  title?: string;
}

type ScrobbleState = "playing" | "paused";
type Timer = { cancel(): void };

interface Session {
  userId: string;
  wanted: ScrobbleState;
  sent?: ScrobbleState;
  lastPosition: number;
  lastReportAt: number;
  startedPosition: number;
  startedAt: number;
  item: ScrobbleItem;
  progress: number;
  sendableProgress?: number;
  idle?: Timer;
  restart: boolean;
  forgetAfterCall: boolean;
}

interface AccountState {
  inFlight?: {
    session: Session;
    action: ScrobbleState;
    posted: boolean;
  };
  lastCallAt: number;
  holdUntil: number;
  wake?: Timer;
}

const MAX_SESSIONS = 200;
const IDLE_MS = 45_000;
const MIN_CALL_GAP_MS = 1_000;
const DEFAULT_RATE_WAIT_MS = 60_000;
const SEEK_DRIFT_SECONDS = 60;
const RESUME_MIN_GAP_SECONDS = 5;
const RESUME_MAX_GAP_SECONDS = 20;

const defaultSetTimer = (fn: () => void, ms: number): Timer => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return { cancel: () => clearTimeout(timer) };
};

export class TrackerScrobbler {
  private readonly clock: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => Timer;
  private readonly sessions = new Map<string, Session>();
  private readonly accounts = new Map<string, AccountState>();
  private stopping = false;

  constructor(private readonly deps: {
    links: TrackerLinkStore;
    client: Pick<TraktClient, "scrobble" | "refresh">;
    gate: LifecycleGate;
    accountActive(userId: string): boolean;
    clock?: () => number;
    setTimer?: (fn: () => void, ms: number) => Timer;
  }) {
    this.clock = deps.clock ?? Date.now;
    this.setTimer = deps.setTimer ?? defaultSetTimer;
  }

  report(userId: string, report: ScrobbleReport): void {
    if (this.stopping) return;
    try {
      if (!(report.duration > 0)) return;
      const ids = idsFor(report.titleId, report.aliases);
      if (!ids || !this.deps.accountActive(userId)) return;
      const link = this.deps.links.link(userId, "trakt");
      if (!link || link.state === "needs-sign-in") return;

      const now = this.clock();
      const sessionKey = JSON.stringify([userId, report.key]);
      const existing = this.sessions.get(sessionKey);
      const item: ScrobbleItem = {
        kind: report.kind,
        ids,
        season: report.kind === "movie" ? 0 : report.season,
        episode: report.kind === "movie" ? 0 : report.episode,
        ...(report.title === undefined ? {} : { title: report.title }),
      };
      const progress = report.position / report.duration * 100;

      if (report.final) {
        if (!existing) return;
        this.cancelIdle(existing);
        const flight = this.accounts.get(userId)?.inFlight;
        const startPosted = flight?.session === existing && flight.action === "playing" && flight.posted;
        if (report.finished || (existing.sent !== "playing" && !startPosted)) {
          this.deleteSession(sessionKey, existing);
          return;
        }
        existing.wanted = "paused";
        existing.restart = false;
        existing.forgetAfterCall = true;
        existing.lastPosition = report.position;
        existing.lastReportAt = now;
        existing.item = item;
        this.updateProgress(existing, progress);
        if (existing.sendableProgress === undefined) {
          this.deleteSession(sessionKey, existing);
          return;
        }
        this.schedule(userId);
        return;
      }

      if (!existing) {
        const session: Session = {
          userId,
          wanted: "playing",
          lastPosition: report.position,
          lastReportAt: now,
          startedPosition: report.position,
          startedAt: now,
          item,
          progress,
          restart: false,
          forgetAfterCall: false,
          ...(progress >= 1 ? { sendableProgress: progress } : {}),
        };
        this.sessions.set(sessionKey, session);
        this.armIdle(sessionKey, session);
        this.evict();
        this.schedule(userId);
        return;
      }

      if (existing.forgetAfterCall) return;

      const moved = report.position - existing.lastPosition;
      const backwards = moved < -1;
      const elapsedSeconds = (now - existing.lastReportAt) / 1_000;
      existing.lastPosition = report.position;
      existing.lastReportAt = now;
      existing.item = item;
      this.updateProgress(existing, progress);
      const flight = this.accounts.get(userId)?.inFlight;
      const startPosted = flight?.session === existing && flight.action === "playing" && flight.posted;

      if (!(progress >= 1) && (existing.sent === "playing" || startPosted)) {
        existing.wanted = "paused";
        existing.restart = false;
        this.cancelIdle(existing);
        this.sessions.delete(sessionKey);
        this.sessions.set(sessionKey, existing);
        this.evict();
        this.schedule(userId);
        return;
      }

      if (backwards || moved > 1) {
        const paused = existing.sent === "paused" || existing.wanted === "paused";
        // A paused session resumes only on a report that looks like one report interval of
        // playback: a short gap and a step that matches it. A seek (or a burst of D-pad steps)
        // while paused, or the first report after a long pause, keeps it paused; the next
        // regular report then starts it.
        const resumed = moved > 0 && elapsedSeconds >= RESUME_MIN_GAP_SECONDS
          && elapsedSeconds <= RESUME_MAX_GAP_SECONDS
          && Math.abs(moved - elapsedSeconds) <= Math.max(3, elapsedSeconds * 0.2);
        if (paused && !resumed) {
          existing.wanted = "paused";
          existing.restart = false;
          this.cancelIdle(existing);
          this.sessions.delete(sessionKey);
          this.sessions.set(sessionKey, existing);
          this.evict();
          this.schedule(userId);
          return;
        }
        existing.wanted = "playing";
        if (existing.sent === "playing") {
          const expected = existing.startedPosition + (now - existing.startedAt) / 1_000;
          existing.restart = existing.restart
            || backwards
            || Math.abs(report.position - expected) > SEEK_DRIFT_SECONDS;
        }
        this.sessions.delete(sessionKey);
        this.sessions.set(sessionKey, existing);
        this.armIdle(sessionKey, existing);
        this.schedule(userId);
        return;
      }

      existing.wanted = "paused";
      existing.restart = false;
      this.cancelIdle(existing);
      this.sessions.delete(sessionKey);
      this.sessions.set(sessionKey, existing);
      this.evict();
      this.schedule(userId);
    } catch {
      // Reporting must never affect playback.
    }
  }

  forget(userId: string): void {
    for (const [key, session] of this.sessions) {
      if (session.userId !== userId) continue;
      this.cancelIdle(session);
      this.sessions.delete(key);
    }
    const account = this.accounts.get(userId);
    if (account) {
      account.wake?.cancel();
      account.wake = undefined;
      this.accounts.delete(userId);
    }
  }

  stop(): void {
    this.stopping = true;
    for (const session of this.sessions.values()) this.cancelIdle(session);
    this.sessions.clear();
    for (const account of this.accounts.values()) account.wake?.cancel();
    this.accounts.clear();
  }

  private armIdle(key: string, session: Session): void {
    this.cancelIdle(session);
    const timer = this.setTimer(() => {
      if (this.stopping || this.sessions.get(key) !== session || session.wanted !== "playing") return;
      session.idle = undefined;
      session.wanted = "paused";
      session.restart = false;
      this.schedule(session.userId);
    }, IDLE_MS);
    session.idle = timer;
  }

  private cancelIdle(session: Session): void {
    session.idle?.cancel();
    session.idle = undefined;
  }

  private deleteSession(key: string, session: Session): void {
    if (this.sessions.get(key) !== session) return;
    this.cancelIdle(session);
    this.sessions.delete(key);
  }

  private evict(): void {
    while (this.sessions.size > MAX_SESSIONS) {
      const [key, session] = this.sessions.entries().next().value!;
      this.deleteSession(key, session);
    }
  }

  private account(userId: string): AccountState {
    let account = this.accounts.get(userId);
    if (!account) {
      account = {
        lastCallAt: Number.NEGATIVE_INFINITY,
        holdUntil: 0,
      };
      this.accounts.set(userId, account);
    }
    return account;
  }

  private schedule(userId: string): void {
    if (this.stopping) return;
    if (!this.deps.accountActive(userId)) return;
    const link = this.deps.links.link(userId, "trakt");
    if (!link || link.state === "needs-sign-in") return;
    const account = this.account(userId);
    if (account.inFlight || account.wake || !this.pending(userId)) return;
    const now = this.clock();
    const dueAt = Math.max(now, account.lastCallAt + MIN_CALL_GAP_MS, account.holdUntil);
    const timer = this.setTimer(() => {
      if (account.wake !== timer) return;
      account.wake = undefined;
      void this.sendNext(userId, account);
    }, dueAt - now);
    account.wake = timer;
  }

  private pending(userId: string): boolean {
    for (const session of this.sessions.values()) {
      if (session.userId !== userId) continue;
      if (this.sendProgress(userId, session) === undefined) continue;
      if (session.wanted === "paused") {
        if (session.sent !== "paused") return true;
        continue;
      }
      if (session.sent !== "playing" || session.restart) return true;
    }
    return false;
  }

  private next(userId: string): {
    key: string;
    session: Session;
    action: ScrobbleState;
    progress: number;
  } | undefined {
    for (const [key, session] of this.sessions) {
      if (session.userId !== userId) continue;
      const progress = this.sendProgress(userId, session);
      if (progress === undefined) continue;
      if (session.wanted === "paused") {
        if (session.sent !== "paused") return { key, session, action: "paused", progress };
        continue;
      }
      if (session.sent !== "playing" || session.restart) {
        return { key, session, action: "playing", progress };
      }
    }
    return undefined;
  }

  private updateProgress(session: Session, progress: number): void {
    session.progress = progress;
    if (progress >= 1) session.sendableProgress = progress;
  }

  private sendProgress(userId: string, session: Session): number | undefined {
    if (session.progress >= 1) return session.progress;
    const flight = this.accounts.get(userId)?.inFlight;
    const startPosted = flight?.session === session && flight.action === "playing" && flight.posted;
    return session.sent === "playing" || startPosted ? session.sendableProgress : undefined;
  }

  private wants(userId: string, session: Session, action: ScrobbleState): boolean {
    if (this.sendProgress(userId, session) === undefined || session.wanted !== action) return false;
    if (action === "paused") return session.sent !== "paused";
    return session.sent !== "playing" || session.restart;
  }

  private activeLink(
    userId: string,
    provider: TrackerProvider,
    signal: AbortSignal,
  ): TrackerLink | undefined {
    if (this.stopping || signal.aborted || !this.deps.accountActive(userId)) return undefined;
    const link = this.deps.links.link(userId, provider);
    return !link || link.state === "needs-sign-in" ? undefined : link;
  }

  private async tokens(userId: string, signal: AbortSignal): Promise<TrackerTokens | undefined> {
    return ensureFreshTokens({
      links: this.deps.links,
      client: this.deps.client,
      clock: this.clock,
      activeLink: (account, provider, activeSignal) => this.activeLink(account, provider, activeSignal),
    }, userId, "trakt", signal);
  }

  private async sendNext(userId: string, account: AccountState): Promise<void> {
    if (this.stopping || this.accounts.get(userId) !== account || account.inFlight) return;
    const next = this.next(userId);
    if (!next) return;

    const { key, session, action, progress } = next;
    const flight = { session, action, posted: false };
    account.inFlight = flight;
    const item = session.item;
    const position = session.lastPosition;
    let sent = false;
    let attempted = false;
    let callAt = this.clock();
    let reschedule = true;
    try {
      await this.deps.gate.run(userId, async (signal) => {
        try {
          attempted = true;
          const tokens = await this.tokens(userId, signal);
          if (this.accounts.get(userId) !== account || !tokens || !this.activeLink(userId, "trakt", signal)
            || this.sessions.get(key) !== session || !this.wants(userId, session, action)) return;
          callAt = this.clock();
          account.lastCallAt = callAt;
          flight.posted = true;
          sent = true;
          await this.deps.client.scrobble(
            tokens.accessToken,
            action === "playing" ? "start" : "pause",
            item,
            progress,
            signal,
          );
        } catch (error) {
          if (signal.aborted) return;
          throw error;
        }
      });
      if (sent && this.sessions.get(key) === session) {
        session.sent = action;
        session.restart = false;
        if (action === "playing") {
          session.startedPosition = position;
          session.startedAt = callAt;
        }
        if (action === "paused" && session.forgetAfterCall) this.deleteSession(key, session);
      }
    } catch (error) {
      if (error instanceof TraktError && error.code === "unauthorized") {
        reschedule = false;
        if (!this.stopping && this.accounts.get(userId) === account && this.deps.links.link(userId, "trakt")) {
          await this.deps.links.setState(userId, "trakt", "needs-sign-in").catch(() => undefined);
        }
        if (attempted && action === "paused" && this.sessions.get(key) === session && session.forgetAfterCall) {
          this.deleteSession(key, session);
        }
      } else if (error instanceof TraktError && error.code === "rate") {
        if (!this.stopping && this.accounts.get(userId) === account) {
          account.holdUntil = this.clock() + (error.retryAfterMs ?? DEFAULT_RATE_WAIT_MS);
        }
      } else if (attempted) {
        if (this.sessions.get(key) === session) {
          session.sent = action;
          session.restart = false;
          if (action === "playing") {
            session.startedPosition = position;
            session.startedAt = callAt;
          }
          if (action === "paused" && session.forgetAfterCall) this.deleteSession(key, session);
        }
        log("DEBUG", "Trakt scrobble failed", {
          status: error instanceof TraktError ? error.status : 0,
        });
      }
    } finally {
      if (this.accounts.get(userId) === account) {
        account.inFlight = undefined;
        if (reschedule) this.schedule(userId);
      }
    }
  }
}

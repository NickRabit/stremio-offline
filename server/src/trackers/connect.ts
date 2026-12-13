import { AppError } from "../errors.js";
import type { TraktClient } from "./trakt-client.js";
import type { TrackerTokens } from "./types.js";

export type ConnectStatus =
  | { status: "none" }
  | { status: "pending"; userCode: string; verificationUrl: string; expiresAt: string }
  | { status: "linked"; serviceUserName: string }
  | { status: "denied" | "expired" | "failed"; code?: string };

interface PendingCode {
  userCode: string;
  verificationUrl: string;
  deviceCode: string;
  intervalMs: number;
  expiresAt: number;
  generation: number;
  controller: AbortController;
}

interface FinalStatus {
  status: ConnectStatus;
  until: number;
}

const FINAL_STATUS_MS = 5 * 60_000;
const MAX_PENDING = 20;
const BUSY_MESSAGE = "Too many Trakt sign-ins are waiting for approval.";
const replaced = () => new AppError("A newer Trakt sign-in replaced this one.", "err.trackerReplaced", 409);

function errorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

export class TrackerConnect {
  private readonly clock: () => number;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly pending = new Map<string, PendingCode>();
  private readonly final = new Map<string, FinalStatus>();
  private readonly starting = new Map<string, number>();
  private readonly generations = new Map<string, number>();
  private readonly startingControllers = new Map<string, AbortController>();
  private stopped = false;

  constructor(private readonly deps: {
    client: TraktClient;
    complete(userId: string, tokens: TrackerTokens, signal: AbortSignal): Promise<string>;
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

  async start(userId: string): Promise<ConnectStatus> {
    if (this.stopped) throw new AppError("Tracker sign-in is stopping.", "err.trackerUnreachable", 502);
    this.cancel(userId);
    if (this.pending.size + this.starting.size >= MAX_PENDING
      && !this.starting.has(userId)) {
      throw new AppError(BUSY_MESSAGE, "err.trackerBusy", 429);
    }
    this.starting.set(userId, (this.starting.get(userId) ?? 0) + 1);

    const generation = (this.generations.get(userId) ?? 0) + 1;
    this.generations.set(userId, generation);
    const controller = new AbortController();
    this.startingControllers.set(userId, controller);
    try {
      const code = await this.deps.client.deviceCode(controller.signal);
      if (this.stopped || generation !== this.generations.get(userId)) throw replaced();
      const now = this.clock();
      const pending: PendingCode = {
        userCode: code.userCode,
        verificationUrl: code.verificationUrl,
        deviceCode: code.deviceCode,
        intervalMs: Math.max(1, code.interval) * 1000,
        expiresAt: now + Math.max(0, code.expiresIn) * 1000,
        generation,
        controller,
      };
      this.pending.set(userId, pending);
      this.final.delete(userId);
      const answer: ConnectStatus = {
        status: "pending",
        userCode: pending.userCode,
        verificationUrl: pending.verificationUrl,
        expiresAt: new Date(pending.expiresAt).toISOString(),
      };
      this.schedule(userId, pending);
      return answer;
    } catch (error) {
      if (this.stopped || generation !== this.generations.get(userId)) throw replaced();
      this.finish(userId, "failed", error);
      throw error;
    } finally {
      if (this.startingControllers.get(userId) === controller) this.startingControllers.delete(userId);
      const count = this.starting.get(userId) ?? 0;
      if (count <= 1) this.starting.delete(userId);
      else this.starting.set(userId, count - 1);
    }
  }

  status(userId: string): ConnectStatus {
    const final = this.final.get(userId);
    if (final) {
      if (this.clock() < final.until) return final.status;
      this.final.delete(userId);
    }
    const pending = this.pending.get(userId);
    if (!pending) return { status: "none" };
    if (this.clock() >= pending.expiresAt) {
      this.end(userId, pending);
      this.final.set(userId, { status: { status: "expired" }, until: this.clock() + FINAL_STATUS_MS });
      return { status: "expired" };
    }
    return {
      status: "pending",
      userCode: pending.userCode,
      verificationUrl: pending.verificationUrl,
      expiresAt: new Date(pending.expiresAt).toISOString(),
    };
  }

  cancel(userId: string): void {
    this.generations.set(userId, (this.generations.get(userId) ?? 0) + 1);
    this.startingControllers.get(userId)?.abort();
    const pending = this.pending.get(userId);
    if (pending) this.end(userId, pending);
    this.final.delete(userId);
  }

  stop(): void {
    this.stopped = true;
    for (const pending of this.pending.values()) pending.controller.abort();
    for (const controller of this.startingControllers.values()) controller.abort();
    this.startingControllers.clear();
    this.pending.clear();
    this.starting.clear();
    this.generations.clear();
    this.final.clear();
  }

  private end(userId: string, pending: PendingCode): void {
    pending.controller.abort();
    if (this.pending.get(userId)?.generation === pending.generation) this.pending.delete(userId);
  }

  private finish(userId: string, status: ConnectStatus["status"], error?: unknown): void {
    const code = errorCode(error);
    this.final.set(userId, {
      status: { status, ...(code ? { code } : {}) } as ConnectStatus,
      until: this.clock() + FINAL_STATUS_MS,
    });
  }

  private schedule(userId: string, pending: PendingCode): void {
    this.setTimer(() => {
      if (this.stopped || pending.generation !== this.generations.get(userId) || this.pending.get(userId) !== pending) return;
      if (this.clock() >= pending.expiresAt) {
        this.end(userId, pending);
        this.finish(userId, "expired");
        return;
      }
      void this.poll(userId, pending);
    }, pending.intervalMs);
  }

  private async poll(userId: string, pending: PendingCode): Promise<void> {
    try {
      const answer = await this.deps.client.deviceToken(pending.deviceCode, pending.controller.signal);
      if (this.stopped || pending.generation !== this.generations.get(userId) || this.pending.get(userId) !== pending) return;
      if (answer.status === "pending") {
        this.schedule(userId, pending);
        return;
      }
      if (answer.status === "slow-down") {
        pending.intervalMs += 5_000;
        this.schedule(userId, pending);
        return;
      }
      if (answer.status === "denied" || answer.status === "expired") {
        this.end(userId, pending);
        this.finish(userId, answer.status);
        return;
      }
      if (answer.status !== "ok") return;
      const serviceUserName = await this.deps.complete(userId, answer.tokens, pending.controller.signal);
      if (this.stopped || pending.generation !== this.generations.get(userId) || this.pending.get(userId) !== pending) return;
      this.end(userId, pending);
      this.final.set(userId, {
        status: { status: "linked", serviceUserName },
        until: this.clock() + FINAL_STATUS_MS,
      });
    } catch (error) {
      if (this.stopped || pending.generation !== this.generations.get(userId) || this.pending.get(userId) !== pending) return;
      this.end(userId, pending);
      this.finish(userId, "failed", error);
    }
  }
}

import { log } from "./logger.js";
import { failedPastRedirect, safeFetch } from "./security.js";
import { AppError } from "./errors.js";
import { connectivity, isOfflineError } from "./connectivity.js";

/**
 * Guards outgoing calls to third-party addons. The circuit breaker is the point of
 * this module: a dead addon fails instantly instead of costing a full timeout on
 * every search. What counts against whom follows from what failed: a host nobody can
 * connect to is out for everyone, while a late or broken answer pauses only the addon
 * installation that gave it -- one server often carries several of them, and one with a
 * slow provider behind it says nothing about its neighbours. The concurrency cap only stops requests from piling up without
 * bound; it sits high enough not to slow down a normal fan-out, because one addon
 * routinely serves a dozen catalogs from a single host. The queue behind it holds a
 * whole search fan-out -- a waiting entry is a closure, so refusing one costs the
 * user a missing catalogue while keeping it costs nothing. Spacing requests apart is
 * off unless a provider actually asks for it.
 *
 * Media transfers deliberately do not go through here -- they are long-lived by
 * design and would both hold a slot and trip the breaker when the user simply
 * stops playback.
 */

export interface GuardConfig {
  enabled: boolean;
  maxConcurrent: number;
  minIntervalMs: number;
  maxQueue: number;
  failureThreshold: number;
  cooldownMs: number;
  maxCooldownMs: number;
  countTimeoutsAsFailure: boolean;
}

const number = (value: string | undefined, fallback: number, min = 0) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= min ? parsed : fallback;
};

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): GuardConfig {
  return {
    enabled: env.ADDON_GUARD !== "0",
    maxConcurrent: Math.max(1, number(env.ADDON_MAX_CONCURRENT, 8, 1)),
    minIntervalMs: number(env.ADDON_MIN_INTERVAL_MS, 0),
    maxQueue: Math.max(1, number(env.ADDON_MAX_QUEUE, 256, 1)),
    failureThreshold: Math.max(1, number(env.ADDON_BREAKER_FAILURES, 5, 1)),
    cooldownMs: Math.max(1000, number(env.ADDON_BREAKER_COOLDOWN_MS, 30_000, 1000)),
    maxCooldownMs: Math.max(1000, number(env.ADDON_BREAKER_MAX_COOLDOWN_MS, 300_000, 1000)),
    countTimeoutsAsFailure: true,
  };
}

export function metadataConfigFromEnv(env: NodeJS.ProcessEnv = process.env): GuardConfig {
  return {
    enabled: env.WIKIDATA_GUARD !== "0",
    maxConcurrent: Math.max(1, number(env.WIKIDATA_MAX_CONCURRENT, 2, 1)),
    minIntervalMs: number(env.WIKIDATA_MIN_INTERVAL_MS, 1500),
    maxQueue: Math.max(1, number(env.WIKIDATA_MAX_QUEUE, 4, 1)),
    failureThreshold: Math.max(1, number(env.WIKIDATA_BREAKER_FAILURES, 3, 1)),
    cooldownMs: Math.max(1000, number(env.WIKIDATA_BREAKER_COOLDOWN_MS, 30_000, 1000)),
    maxCooldownMs: Math.max(1000, number(env.WIKIDATA_BREAKER_MAX_COOLDOWN_MS, 300_000, 1000)),
    countTimeoutsAsFailure: false,
  };
}

export type BreakerState = "closed" | "open" | "half-open";

export type OutboundCode = "timeout" | "abort" | "network" | "invalid-json" | "too-large"
  | "cancelled" | "queue-full" | "offline" | `http-${number}`;

export class OutboundError extends Error {
  constructor(readonly code: OutboundCode) {
    super(`Outbound request failed: ${code}`);
    this.name = "OutboundError";
  }
}

export function reasonCategory(error: unknown): OutboundCode {
  if (isOfflineError(error)) return "offline";
  if (error instanceof OutboundError) return error.code;
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  if (error instanceof Error && error.name === "AbortError") return "abort";
  return "network";
}

const httpCode = (status: number): OutboundCode => `http-${status}`;

interface QueueWaiter {
  resolve(): void;
  reject(error: unknown): void;
  key: string;
}

interface HostState {
  active: number;
  queue: QueueWaiter[];
  lastKey: string;
  lastStartedAt: number;
  touchedAt: number;
  /** Whether the host can be connected to at all, shared by everything on it. */
  reach: Breaker;
  /** How it answers, for each installation by its key and under "" for everything else. */
  lines: Map<string, Breaker>;
}

/** An installed addon, named by what is safe to log: its address may carry a password. */
export interface GuardedAddon {
  key: string;
  name: string;
}

const seconds = (ms: number) => Math.max(1, Math.round(ms / 1000));

/** The refusal belongs to the interface, so it carries the same key and variables an
 *  `AppError` does: the host and the wait reach the body translated and the header raw. */
export class GuardRejection extends AppError {
  constructor(message: string, readonly host: string, readonly retryAfterMs: number) {
    super(message, "err.hostUnavailable", 503, { host, seconds: seconds(retryAfterMs) });
    this.name = "GuardRejection";
  }
}

/** Providers ask for a pause in seconds or as an HTTP date; both forms appear in the wild. */
export function retryAfterMs(header: string | null, now: number): number | undefined {
  if (!header) return undefined;
  const asSeconds = Number(header.trim());
  if (Number.isFinite(asSeconds)) return asSeconds > 0 ? asSeconds * 1000 : undefined;
  const asDate = Date.parse(header);
  return Number.isFinite(asDate) && asDate > now ? asDate - now : undefined;
}

/** Codes of a connection that was never made. One that broke later belongs to whoever was answering. */
const UNREACHABLE = new Set(["ECONNREFUSED", "ENOTFOUND", "ENODATA", "EAI_AGAIN", "EAI_FAIL", "ETIMEDOUT", "EHOSTUNREACH", "EHOSTDOWN",
  "ENETUNREACH", "ENETDOWN", "UND_ERR_CONNECT_TIMEOUT"]);

function neverConnected(error: unknown): boolean {
  if (failedPastRedirect(error)) return false;
  let current = error as { code?: unknown; cause?: unknown } | null | undefined;
  for (let depth = 0; current && depth < 8; depth += 1) {
    if (typeof current.code === "string" && UNREACHABLE.has(current.code)) return true;
    current = current.cause as typeof current;
  }
  return false;
}

class Breaker {
  state: BreakerState = "closed";
  failures = 0;
  rejected = 0;
  opened = 0;
  private openUntil = 0;
  private openedAt = 0;
  private cooldownMs: number;
  /** Who has a trial under way. Each installation has its own, so that a slow one does not keep the others waiting. */
  private trials = new Set<string>();

  constructor(private config: GuardConfig, private now: () => number, private host: string, readonly addon?: GuardedAddon) {
    this.cooldownMs = config.cooldownMs;
  }

  private get subject() { return this.addon ? { host: this.host, addon: this.addon.name } : { host: this.host }; }
  private get name() { return this.addon?.name ?? this.host; }

  /** Also while half-open: a person's early trial does not let the background in before its time. */
  remainingMs(): number {
    return this.state === "closed" ? 0 : Math.max(0, this.openUntil - this.now());
  }

  /** Lets a request through or refuses it; true when the request is a trial. */
  admit(by: string, interactive: boolean): boolean {
    if (this.state === "closed") return false;
    const wait = this.openUntil - this.now();
    // A person waiting at the screen takes the single trial slot even before the cooldown
    // ends. The sweep that opened the breaker keeps failing fast and leaves the slot alone.
    if (wait > 0 && !interactive) {
      this.rejected += 1;
      throw new GuardRejection(`${this.name} keeps not answering, the next attempt is in ${seconds(wait)} s.`, this.name, wait);
    }
    if (this.state === "open") {
      this.state = "half-open";
      this.trials.clear();
      log("INFO", this.addon ? "Circuit breaker is testing the addon again" : "Circuit breaker is testing the host again", this.subject);
    }
    // Half-open lets one request of each through; everything else keeps failing fast
    // so a burst of searches cannot hammer a host that has not proven itself yet.
    if (this.trials.has(by)) {
      this.rejected += 1;
      throw new GuardRejection(`${this.name} is being retried after an outage, try again in a moment.`, this.name, this.cooldownMs);
    }
    this.trials.add(by);
    return true;
  }

  /** The trial ended without saying anything about the outage. */
  release(by: string): void { this.trials.delete(by); }

  succeed(): void {
    if (this.state !== "closed") {
      log("INFO", this.addon ? "The addon answers again, circuit breaker closed" : "The host answers again, circuit breaker closed", this.subject);
    }
    this.close();
  }

  fail(trial: boolean, reason: OutboundCode, pauseMs?: number): void {
    this.failures += 1;
    const failedTrial = trial && this.state === "half-open";
    if (!failedTrial && this.failures < this.config.failureThreshold && pauseMs === undefined) return;
    this.trials.clear();
    // A failed trial means the previous cooldown was too short; each further outage waits longer.
    if (failedTrial) this.cooldownMs = Math.min(this.config.maxCooldownMs, this.cooldownMs * 2);
    const pause = Math.min(this.config.maxCooldownMs, Math.max(pauseMs ?? 0, this.cooldownMs));
    this.state = "open";
    this.openUntil = this.now() + pause;
    this.opened += 1;
    this.openedAt = this.now();
    log("WARN", this.addon ? "Circuit breaker opened for the addon" : "Circuit breaker opened for the host",
      { ...this.subject, failures: this.failures, pauseSeconds: seconds(pause), reason });
  }

  closeAfterOutage(since: number): void {
    if (this.state !== "closed" && this.openedAt >= since) this.close();
  }

  private close(): void {
    this.state = "closed";
    this.failures = 0;
    this.openUntil = 0;
    this.cooldownMs = this.config.cooldownMs;
    this.trials.clear();
  }

  diagnostics() {
    const wait = this.remainingMs();
    return {
      // Once the cooldown is over the next request is the trial, whoever sends it.
      state: this.state === "open" && !wait ? "half-open" as const : this.state,
      failures: this.failures, rejected: this.rejected, opened: this.opened,
      opensInSeconds: wait ? seconds(wait) : undefined,
    };
  }
}

/** One admitted request and what its outcome says: about the host, or about whoever answers there. */
class Admission {
  private readonly by: string;
  private readonly line: Breaker;
  private readonly lineTrial: boolean;
  private readonly hostTrial: boolean;

  constructor(private reach: Breaker, line: Breaker, by: string, interactive: boolean) {
    this.by = by;
    this.line = line;
    this.lineTrial = line.admit(by, interactive);
    try {
      this.hostTrial = reach.admit(by, interactive);
    } catch (error) {
      if (this.lineTrial) line.release(by);
      throw error;
    }
  }

  release(): void {
    if (this.lineTrial) this.line.release(this.by);
    if (this.hostTrial) this.reach.release(this.by);
  }

  /** Any answer, an error page too, shows that the host is there. */
  answered(): void { this.reach.succeed(); }

  succeed(): void { this.line.succeed(); }

  fail(reason: OutboundCode, pauseMs?: number): void {
    if (this.hostTrial) this.reach.release(this.by);
    this.line.fail(this.lineTrial, reason, pauseMs);
  }

  broke(error: unknown): void {
    if (!neverConnected(error)) return this.fail(reasonCategory(error));
    if (this.lineTrial) this.line.release(this.by);
    this.reach.fail(this.hostTrial, reasonCategory(error));
  }
}

const IDLE_MS = 60 * 60_000;
const QUEUE_FULL = "The request queue for this addon is full.";

/** `AbortSignal.timeout` rejects with TimeoutError; an explicit abort with AbortError. */
const isOwnTimeout = (error: unknown) =>
  error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

const abortReason = (signal: AbortSignal): unknown =>
  signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" });

export const raceAbort = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> => {
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => { cleanup(); reject(abortReason(signal)); };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { cleanup(); resolve(value); },
      (error) => { cleanup(); reject(error); },
    );
  });
};

export type GuardedBodyReader<T> = (response: Response, signal: AbortSignal) => Promise<T>;

export interface GuardedBodyOptions {
  signal?: AbortSignal;
  deadlineMs: number;
  interactive?: boolean;
  key?: string;
}

export interface GuardedJsonOptions extends GuardedBodyOptions {
  maxBytes: number;
  /** The installation asked, whose late and broken answers are its own. */
  addon?: GuardedAddon;
}

const STATE_ORDER: Record<BreakerState, number> = { closed: 0, "half-open": 1, open: 2 };

export class OutboundGuard {
  private hosts = new Map<string, HostState>();

  constructor(
    private config: GuardConfig = configFromEnv(),
    private now: () => number = Date.now,
    private delay: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.()),
  ) {}

  private stateOf(host: string): HostState {
    let entry = this.hosts.get(host);
    if (!entry) {
      entry = {
        active: 0, queue: [], lastKey: "", lastStartedAt: 0, touchedAt: this.now(),
        reach: new Breaker(this.config, this.now, host), lines: new Map(),
      };
      this.hosts.set(host, entry);
    }
    entry.touchedAt = this.now();
    return entry;
  }

  /** Hosts nobody has talked to for an hour only keep the map growing. */
  private prune() {
    if (this.hosts.size < 64) return;
    const cutoff = this.now() - IDLE_MS;
    for (const [host, entry] of this.hosts) {
      if (entry.touchedAt < cutoff && !entry.active && !entry.queue.length && this.breakersOf(entry).every((breaker) => breaker.state === "closed")) this.hosts.delete(host);
    }
  }

  private breakersOf(entry: HostState): Breaker[] { return [entry.reach, ...entry.lines.values()]; }

  private admit(host: string, entry: HostState, interactive: boolean, addon?: GuardedAddon): Admission {
    const key = addon?.key ?? "";
    let line = entry.lines.get(key);
    if (!line) entry.lines.set(key, line = new Breaker(this.config, this.now, host, addon));
    return new Admission(entry.reach, line, key, interactive);
  }

  private nextWaiter(entry: HostState): QueueWaiter | undefined {
    if (!entry.queue.length) return undefined;
    const keys: string[] = [];
    for (const waiter of entry.queue) if (!keys.includes(waiter.key)) keys.push(waiter.key);
    const previous = keys.indexOf(entry.lastKey);
    const key = keys[previous === -1 ? 0 : (previous + 1) % keys.length];
    const index = entry.queue.findIndex((waiter) => waiter.key === key);
    const [waiter] = entry.queue.splice(index, 1);
    entry.lastKey = key;
    return waiter;
  }

  private waitForDelay(ms: number, signal?: AbortSignal): Promise<void> {
    if (!signal) return this.delay(ms);
    if (signal.aborted) return Promise.reject(new OutboundError("cancelled"));
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => { cleanup(); reject(new OutboundError("cancelled")); };
      const cleanup = () => signal.removeEventListener("abort", onAbort);
      signal.addEventListener("abort", onAbort, { once: true });
      this.delay(ms).then(
        () => { cleanup(); resolve(); },
        (error) => { cleanup(); reject(error); },
      );
    });
  }

  private waitForTurn(entry: HostState, signal: AbortSignal | undefined, key: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      const waiter: QueueWaiter = {
        key,
        resolve: () => { if (settled) return; settled = true; cleanup(); resolve(); },
        reject: (error) => { if (settled) return; settled = true; cleanup(); reject(error); },
      };
      const onAbort = () => {
        const index = entry.queue.indexOf(waiter);
        if (index === -1) return;
        entry.queue.splice(index, 1);
        waiter.reject(new OutboundError("cancelled"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      entry.queue.push(waiter);
    });
  }

  private async acquire(entry: HostState, signal?: AbortSignal, key = "") {
    if (signal?.aborted) throw new OutboundError("cancelled");
    if (entry.active >= this.config.maxConcurrent) {
      if (entry.queue.length >= this.config.maxQueue) throw new Error(QUEUE_FULL);
      await this.waitForTurn(entry, signal, key);
    }
    entry.active += 1;
    if (!this.config.minIntervalMs) {
      entry.lastKey = key;
      return;
    }
    // The slot in time is claimed before the wait, otherwise everything released
    // together would compute the same delay and start as one burst anyway.
    const start = Math.max(this.now(), entry.lastStartedAt + this.config.minIntervalMs);
    entry.lastStartedAt = start;
    const wait = start - this.now();
    if (wait > 0) {
      try { await this.waitForDelay(wait, signal); }
      catch (error) { this.release(entry); throw error; }
    }
    entry.lastKey = key;
  }

  private release(entry: HostState) {
    entry.active -= 1;
    this.nextWaiter(entry)?.resolve();
  }

  /** Leaves the slot at response headers; use runJson when reading the body is part of the call. */
  async run(host: string, task: () => Promise<Response>, interactive = false): Promise<Response> {
    if (!this.config.enabled) return task();
    this.prune();
    const entry = this.stateOf(host);
    const call = this.admit(host, entry, interactive);
    try {
      await this.acquire(entry);
    } catch (error) {
      call.release();
      throw error;
    }
    try {
      const response = await task();
      call.answered();
      // Only the provider's own trouble counts. A 404 on metadata is a plain answer,
      // not an outage, and must never take the addon out of service.
      if (response.status === 429 || response.status >= 500) {
        call.fail(httpCode(response.status), retryAfterMs(response.headers.get("retry-after"), this.now()));
      } else {
        call.succeed();
      }
      return response;
    } catch (error) {
      if (isOfflineError(error)) {
        call.release();
        throw error;
      }
      // A deadline we set ourselves says nothing about the provider. The call still fails
      // and the caller still copes; it just must not count towards opening the breaker.
      if (this.config.countTimeoutsAsFailure || !isOwnTimeout(error)) {
        call.broke(error);
      } else {
        call.release();
      }
      throw error;
    } finally {
      this.release(entry);
    }
  }

  async runJson<T>(host: string, task: (signal: AbortSignal) => Promise<Response>, options: GuardedJsonOptions): Promise<T> {
    const entry = this.config.enabled ? (this.prune(), this.stateOf(host)) : undefined;
    const call = entry && this.admit(host, entry, options.interactive ?? false, options.addon);
    if (entry) {
      try {
        await this.acquire(entry, options.signal, options.key ?? "");
      } catch (error) {
        call?.release();
        if (error instanceof Error && error.message === QUEUE_FULL) throw new OutboundError("queue-full");
        throw error;
      }
    }

    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(options.deadlineMs)])
      : AbortSignal.timeout(options.deadlineMs);

    const failed = (error: unknown): never => {
      if (isOfflineError(error)) {
        call?.release();
        throw error;
      }
      if (options.signal?.aborted) {
        call?.release();
        throw new OutboundError("cancelled");
      }
      if (signal.aborted) {
        if (this.config.countTimeoutsAsFailure) call?.fail("timeout");
        else call?.release();
        throw new OutboundError("timeout");
      }
      const reason = reasonCategory(error);
      call?.broke(error);
      if (error instanceof AppError) throw error;
      throw new OutboundError(reason);
    };
    const readBody = async (response: Response): Promise<Uint8Array> => {
      const reader = response.body?.getReader();
      if (!reader) return new Uint8Array(0);
      const chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const { done, value } = await raceAbort(reader.read(), signal);
          if (done) break;
          length += value.byteLength;
          if (length > options.maxBytes) {
            void reader.cancel().catch(() => undefined);
            throw new OutboundError("too-large");
          }
          chunks.push(value);
        }
      } catch (error) {
        if (!(error instanceof OutboundError)) void reader.cancel().catch(() => undefined);
        throw error;
      }
      const body = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        body.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return body;
    };

    try {
      let response: Response;
      try {
        response = await raceAbort(task(signal), signal);
      } catch (error) {
        return failed(error);
      }
      call?.answered();

      if (response.status === 429 || response.status >= 500) {
        const code = httpCode(response.status);
        call?.fail(code, retryAfterMs(response.headers.get("retry-after"), this.now()));
        throw new OutboundError(code);
      }
      if (response.status < 200 || response.status >= 300) {
        call?.succeed();
        throw new OutboundError(httpCode(response.status));
      }

      const contentType = response.headers.get("content-type") ?? "";
      if (!contentType.includes("json")) {
        call?.fail("invalid-json");
        throw new OutboundError("invalid-json");
      }

      const contentLength = Number(response.headers.get("content-length"));
      if (Number.isFinite(contentLength) && contentLength > options.maxBytes) {
        void response.body?.cancel().catch(() => undefined);
        call?.fail("too-large");
        throw new OutboundError("too-large");
      }

      let body: Uint8Array;
      try {
        body = await readBody(response);
      } catch (error) {
        if (error instanceof OutboundError && error.code === "too-large") {
          call?.fail("too-large");
          throw error;
        }
        return failed(error);
      }

      let parsed: T;
      try {
        parsed = JSON.parse(new TextDecoder().decode(body)) as T;
      } catch {
        call?.fail("invalid-json");
        throw new OutboundError("invalid-json");
      }
      call?.succeed();
      return parsed;
    } finally {
      if (entry) this.release(entry);
    }
  }

  /** Unlike `runJson`, the caller owns status and body policy. Any value the reader resolves is
   *  an answer from the host; a throw is treated as a transport failure. */
  async runBody<T>(
    host: string,
    task: (signal: AbortSignal) => Promise<Response>,
    read: GuardedBodyReader<T>,
    options: GuardedBodyOptions,
  ): Promise<T> {
    const entry = this.config.enabled ? (this.prune(), this.stateOf(host)) : undefined;
    const call = entry && this.admit(host, entry, options.interactive ?? false);
    if (entry) {
      try {
        await this.acquire(entry, options.signal, options.key ?? "");
      } catch (error) {
        call?.release();
        if (error instanceof Error && error.message === QUEUE_FULL) throw new OutboundError("queue-full");
        throw error;
      }
    }

    const signal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(options.deadlineMs)])
      : AbortSignal.timeout(options.deadlineMs);
    let statusFailure = false;
    const failed = (error: unknown): never => {
      if (isOfflineError(error)) {
        call?.release();
        throw error;
      }
      if (options.signal?.aborted) {
        call?.release();
        throw new OutboundError("cancelled");
      }
      if (signal.aborted) {
        if (this.config.countTimeoutsAsFailure) {
          call?.fail("timeout");
        } else {
          call?.release();
        }
        throw new OutboundError("timeout");
      }
      const reason = reasonCategory(error);
      call?.broke(error);
      if (error instanceof AppError) throw error;
      throw new OutboundError(reason);
    };

    try {
      let response: Response;
      try {
        response = await raceAbort(task(signal), signal);
      } catch (error) {
        return failed(error);
      }
      call?.answered();

      if (response.status === 429 || response.status >= 500) {
        statusFailure = true;
        call?.fail(httpCode(response.status), retryAfterMs(response.headers.get("retry-after"), this.now()));
      }

      try {
        const value = await raceAbort(read(response, signal), signal);
        if (!statusFailure) call?.succeed();
        return value;
      } catch (error) {
        if (statusFailure) throw error;
        return failed(error);
      }
    } finally {
      if (entry) this.release(entry);
    }
  }

  diagnostics() {
    return [...this.hosts.entries()].flatMap(([host, entry]) => {
      const rows = [...entry.lines.entries()]
        .filter(([key]) => key)
        .map(([key, line]) => ({ host, addon: line.addon?.name, addonKey: key, active: 0, queued: 0, ...line.diagnostics() }));
      // The host itself and what no addon asked of it read as one: to a person both are the host.
      const [worst, other] = [entry.reach, entry.lines.get("")]
        .flatMap((breaker) => breaker ? [breaker.diagnostics()] : [])
        .sort((left, right) => STATE_ORDER[right.state] - STATE_ORDER[left.state] || (right.opensInSeconds ?? 0) - (left.opensInSeconds ?? 0));
      const own = {
        host, active: entry.active, queued: entry.queue.length, ...worst!,
        failures: worst!.failures + (other?.failures ?? 0),
        rejected: worst!.rejected + (other?.rejected ?? 0),
        opened: worst!.opened + (other?.opened ?? 0),
      };
      return [own, ...rows].filter((row) => row.state !== "closed" || row.failures || row.rejected || row.active);
    });
  }

  /** Time this host still refuses what the addon asks, or without one what nobody's addon does. */
  closedFor(host: string, addonKey = ""): number {
    const entry = this.hosts.get(host);
    return entry ? Math.max(entry.reach.remainingMs(), entry.lines.get(addonKey)?.remainingMs() ?? 0) : 0;
  }

  /** Closes the breakers the outage opened; a host that was dead before it stays out. */
  closeAfterOutage(since: number): void {
    for (const entry of this.hosts.values()) for (const breaker of this.breakersOf(entry)) breaker.closeAfterOutage(since);
  }
}

export const outbound = new OutboundGuard();

export const metadataOutbound = new OutboundGuard(metadataConfigFromEnv());

connectivity.onOnline((since) => {
  outbound.closeAfterOutage(since);
  metadataOutbound.closeAfterOutage(since);
});

const hostOf = (raw: string): string | undefined => {
  try { return new URL(raw.replace(/^stremio:\/\//i, "https://")).hostname.toLowerCase(); }
  catch { return undefined; }
};

/** Time an installed addon is still left alone, for its own failures or for those of its host. */
export function addonPauseMs(addon: { key: string; manifestUrl: string }): number {
  const host = hostOf(addon.manifestUrl);
  return host ? outbound.closedFor(host, addon.key) : 0;
}

/**
 * safeFetch plus the guard above. Only for short third-party calls -- addon JSON,
 * subtitles, artwork. Media transfers keep using safeFetch directly.
 */
export async function guardedFetch(raw: string, init: RequestInit = {}, interactive = false): Promise<Response> {
  const host = hostOf(raw);
  if (!host) return safeFetch(raw, init);
  return outbound.run(host, () => safeFetch(raw, init), interactive);
}

export async function guardedJson<T>(raw: string, init: { headers?: HeadersInit }, options: GuardedJsonOptions): Promise<T> {
  const host = hostOf(raw);
  if (!host) throw new OutboundError("network");
  return outbound.runJson(host, (signal) => safeFetch(raw, { ...init, signal }), options);
}

export async function guardedBody<T>(
  raw: string,
  init: Omit<RequestInit, "signal">,
  read: GuardedBodyReader<T>,
  options: GuardedBodyOptions,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = safeFetch,
): Promise<T> {
  // Redirects followed inside safeFetch stay accounted to the original host.
  const host = hostOf(raw);
  const request = (signal: AbortSignal) => fetchImpl(raw, { ...init, signal });
  if (host) return outbound.runBody(host, request, read, options);

  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(options.deadlineMs)])
    : AbortSignal.timeout(options.deadlineMs);
  const response = await raceAbort(request(signal), signal);
  return raceAbort(read(response, signal), signal);
}

/** Metadata providers that are legitimately slow. A cold Wikidata SPARQL query runs
 *  longer than any deadline worth setting, so our own abort says nothing about the host. */
export async function guardedMetadataFetch(raw: string, init: RequestInit = {}): Promise<Response> {
  const host = hostOf(raw);
  if (!host) return safeFetch(raw, init);
  return metadataOutbound.run(host, () => safeFetch(raw, init));
}

/** Keeps a metadata host slot through body parsing. The supplied signal may be cancelled by
 *  the shared caller; runBody classifies that as a cancellation, not a host failure. */
export async function guardedMetadataBody<T>(
  raw: string,
  init: Omit<RequestInit, "signal">,
  read: GuardedBodyReader<T>,
  options: GuardedBodyOptions,
  fetchImpl: (url: string, init: RequestInit) => Promise<Response> = safeFetch,
): Promise<T> {
  const host = hostOf(raw);
  const request = (signal: AbortSignal) => fetchImpl(raw, { ...init, signal });
  if (host) return metadataOutbound.runBody(host, request, read, options);

  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(options.deadlineMs)])
    : AbortSignal.timeout(options.deadlineMs);
  const response = await raceAbort(request(signal), signal);
  return raceAbort(read(response, signal), signal);
}

import type { FollowService } from "./follows.js";
import type { InFlight } from "./in-flight.js";
import type { LogLevel } from "./logger.js";
import type { Maintenance } from "./maintenance.js";

const SHUTDOWN_QUIET_MS = 250;
/** The drain, together with the one-second wait for the follow service, has to fit the
 *  desktop shell's five seconds before it kills the process, and Docker's ten. */
const SHUTDOWN_DRAIN_MS = 3_000;
/** How long a step that can hang is given before the sequence moves on without it. */
const SHUTDOWN_STEP_MS = 1_000;

/** A signal, or the server ending itself to start again on other data. */
export type ShutdownReason = NodeJS.Signals | "restart";
/** Not zero, so a supervisor that restarts only after a failure brings the server back too. */
export const RESTART_EXIT_CODE = 75;
/** Nobody kills a server that ends itself, so a step that hangs must not keep it here. */
const RESTART_LIMIT_MS = 20_000;

/** Everything the shutdown sequence touches, so the sequence can run against fakes in a test. */
export interface ShutdownDeps {
  inFlight: Pick<InFlight, "active" | "drained">;
  maintenance: Pick<Maintenance, "stop">;
  followService: Pick<FollowService, "stop">;
  killRunningMedia(): number;
  /** Keeps what the running players listed for the next start; called while their sessions
   *  still stand. A failure is logged and does not hold back the rest. */
  handOverPlayback(): Promise<void>;
  /** The stores written back before the process goes, bar `store`, which is flushed again once
   *  the late requests have queued their saves. A rejection is contained so one store cannot
   *  hold back the rest. */
  flushes: ReadonlyArray<() => Promise<unknown>>;
  /** Database-backed stores that can be changed by requests accepted after the first flush. */
  lateFlushes: ReadonlyArray<() => Promise<unknown>>;
  store: { flush(): Promise<void> };
  closeStorage(): Promise<void>;
  flushLog(): Promise<void>;
  log(level: LogLevel, message: string, context?: Record<string, unknown>): void;
  /** The clock the drain budget is measured on, injected so a test can hold it still. */
  now(): number;
  /** Schedules the bounded waits, injected so a test can fire them instead of waiting. */
  setTimer(callback: () => void, ms: number): { unref?(): void };
}

/** A step that hangs must not eat the drain, so it is raced against a timer. */
const bounded = (deps: ShutdownDeps, ms: number): Promise<void> =>
  new Promise((resolve) => deps.setTimer(resolve, ms).unref?.());

/**
 * The whole shutdown, from the first signal to the last line written: the requests already on
 * their way are answered, the background work stops, the media is killed, the stores and the
 * log are written, and only then does the caller exit.
 */
export function createShutdown(deps: ShutdownDeps): (signal: ShutdownReason) => Promise<void> {
  return async (signal) => {
    deps.log("INFO", "Shutting down", { signal });
    const deadline = deps.now() + SHUTDOWN_DRAIN_MS;
    // A request already on its way, such as the position a closing player sends, is answered
    // and its state written before the process goes. A stream that never ends is cut at the limit.
    await deps.inFlight.drained(SHUTDOWN_QUIET_MS, SHUTDOWN_DRAIN_MS);
    await deps.maintenance.stop(SHUTDOWN_STEP_MS);
    // A check already asking the addons is given a moment to write what it found; one stuck
    // on a slow provider is not allowed to eat the whole drain.
    // The running players' sources are kept meanwhile, while their sessions still stand: the
    // same second covers both, so the whole sequence still fits the desktop shell's five seconds.
    const follow = Promise.race([deps.followService.stop(), bounded(deps, SHUTDOWN_STEP_MS)]);
    const handOver = Promise.race([deps.handOverPlayback(), bounded(deps, SHUTDOWN_STEP_MS)]).catch((error) => {
      deps.log("WARN", "Running playback could not be kept for the restart", {
        reason: error instanceof Error ? error.message : String(error),
      });
    });
    await Promise.all([follow, handOver]);
    // The download queue is not stopped: an aborted transfer reads as a dropped connection and
    // would spend a retry, or move a lazy job off its source and drop its `.part`. Left running,
    // it ends with the process and resumes from the `.part` on the next start.
    // A conversion or an assembly nobody is reading any more would run on without its parent.
    const killed = deps.killRunningMedia();
    if (killed) deps.log("INFO", "Stopped FFmpeg processes still running at shutdown", { count: killed });
    await Promise.allSettled([deps.store.flush(), ...deps.flushes.map((flush) => flush())]);
    // The listener stays open, so a request accepted while those were written queues its save
    // after the flush above.
    const flushLate = () =>
      Promise.allSettled([deps.store.flush(), ...deps.lateFlushes.map((flush) => flush())]);
    while (deps.inFlight.active() > 0 && deps.now() < deadline) {
      await deps.inFlight.drained(0, deadline - deps.now());
      await flushLate();
    }
    await flushLate();
    try {
      await deps.closeStorage();
    } catch (error) {
      deps.log("ERROR", "Database storage could not be closed", {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    await deps.flushLog();
  };
}

/**
 * Binds `SIGTERM` and `SIGINT` to the shutdown. The first signal runs it and exits 0; a second
 * signal is ignored rather than falling back to the default action and killing the process in
 * the middle of the drain. Returns the same way out for a restart the server asks for itself.
 */
export function installSignalHandlers(
  shutdown: (signal: ShutdownReason) => Promise<void>,
  exit: (code?: number) => void = (code) => process.exit(code),
  on: (signal: NodeJS.Signals, handler: () => void) => unknown = (signal, handler) => process.on(signal, handler),
): { restart(): void } {
  let shuttingDown = false;
  const end = (reason: ShutdownReason, code: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    void shutdown(reason).finally(() => exit(code));
  };
  for (const signal of ["SIGTERM", "SIGINT"] as const) on(signal, () => end(signal, 0));
  return {
    restart: () => {
      setTimeout(() => exit(RESTART_EXIT_CODE), RESTART_LIMIT_MS).unref();
      end("restart", RESTART_EXIT_CODE);
    },
  };
}

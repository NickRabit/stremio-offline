import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { renameWithRetry } from "./fs-retry.js";
import { MEDIA_SERVER_KEY_FILE_ENV, mediaServerKeyPath, prepareDesktopMediaKey, type PrepareMediaServerKey } from "./local-media-key.js";
import { defaultLocalSettings, readLocalSettings, type LocalSettings } from "./local-settings.js";
import { parseServerOrigin, type ServerOrigin } from "./origin.js";
import { pathFor } from "./platform.js";
import type { ProbeResult } from "./status.js";

/** One persistent partition for the local server, so its cookies survive a changed port. */
export const LOCAL_PARTITION = "persist:stremio-local";
/** The local backend is reachable from this machine only. */
export const LOCAL_HOST = "127.0.0.1";
/** The address the child reports when it is shared with the home network. */
export const PUBLISHED_HOST = "0.0.0.0";
export const INSTANCE_DIRECTORY = "instance";
export const DOWNLOADS_DIRECTORY = "downloads";
export const PORT_FILE = "local-backend.json";
export const STOP_TIMEOUT_MS = 5_000;
/** How long a starting child may stay silent. The server reports progress between its load steps,
 *  and each report starts this again, so a slow first start after an upgrade is waited for however
 *  long it takes. Only a child that lives on without saying anything ends on the failure screen. */
export const START_LIMIT_MS = 3 * 60_000;
/** Where the tools a desktop install needs are installed on macOS. A Finder launch inherits
 *  `/usr/bin:/bin:/usr/sbin:/sbin`, so neither is on the child's `PATH` by itself. */
export const MACOS_TOOL_DIRECTORIES = ["/opt/homebrew/bin", "/usr/local/bin"] as const;
const MACOS_FALLBACK_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
/** The render node a desktop Linux install usually has, offered to the server for VAAPI. */
const VAAPI_DEVICE_PATH = "/dev/dri/renderD128";

const sameSettings = (a: LocalSettings, b: LocalSettings) =>
  a.allowPrivateAddons === b.allowPrivateAddons && a.publish === b.publish && a.publishPort === b.publishPort
  && a.downloadDir === b.downloadDir && a.useSystemFfmpeg === b.useSystemFfmpeg;

const SERVICE_NAME = "Stremio Offline backend";

export interface BoundAddress {
  port: number;
  address: string;
}

export interface LocalBackendStatus {
  version: string;
  restricted: boolean;
  secure: boolean;
}

export interface LocalBackendConnection {
  server: ServerOrigin;
  status: LocalBackendStatus;
  published: boolean;
  addresses: string[];
}

/** The slice of Electron's `UtilityProcess` the lifecycle needs, so tests can stand one in. */
export interface LocalBackendChild {
  readonly pid: number | undefined;
  postMessage?(message: unknown): void;
  on(event: "message", listener: (message: unknown) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  once(event: "exit", listener: (code: number) => void): unknown;
  removeListener(event: "message", listener: (message: unknown) => void): unknown;
  removeListener(event: "exit", listener: (code: number) => void): unknown;
  kill(): boolean;
}

export interface LocalBackendForkOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
  stdio: "inherit";
  serviceName: string;
}

export type LocalBackendFork = (entry: string, options: LocalBackendForkOptions) => LocalBackendChild;

/** The FFmpeg a packaged app carries in its resources. */
export interface MediaTools {
  ffmpeg: string;
  ffprobe: string;
}

/** The FFmpeg in `<resources>/ffmpeg`, or null where the app has none (a development run). */
export function bundledMediaTools(
  resourcesDir: string | null,
  fileExists: (file: string) => boolean = isFile,
  platform: NodeJS.Platform = process.platform,
): MediaTools | null {
  if (!resourcesDir) return null;
  const pathImpl = pathFor(platform);
  const suffix = platform === "win32" ? ".exe" : "";
  const tools = {
    ffmpeg: pathImpl.join(resourcesDir, "ffmpeg", `ffmpeg${suffix}`),
    ffprobe: pathImpl.join(resourcesDir, "ffmpeg", `ffprobe${suffix}`),
  };
  return fileExists(tools.ffmpeg) && fileExists(tools.ffprobe) ? tools : null;
}

export interface LocalBackendOptions {
  /** The compiled server entry point. */
  entry: string;
  /** `<userData>/instance` and `<userData>/downloads` are derived from this. */
  userDataDir: string;
  fork: LocalBackendFork;
  /** The shell's own status probe, so the local server passes the same check as a remote one.
   *  The signal ends it when the start is abandoned or the child exits. */
  probeStatus: (origin: string, signal: AbortSignal) => Promise<ProbeResult>;
  readPort?: (dir: string) => Promise<number | null>;
  writePort?: (dir: string, port: number) => Promise<void>;
  /** Read on every launch, so a switch thrown in the shell applies to the next start. */
  readSettings?: (dir: string) => Promise<LocalSettings>;
  /** Whether something already answers on 127.0.0.1 at the port, checked before a published start. */
  loopbackTaken?: (port: number) => Promise<boolean>;
  /** The FFmpeg the app carries, handed to the backend unless its environment names one. */
  tools?: MediaTools | null;
  /** The FFmpeg found on the system, used in place of the bundled one when the settings say so. */
  systemTools?: MediaTools | null;
  /** Locates or creates the persistent media-server key before the child is forked. The default
   *  never replaces an existing key and never mints one when encrypted credentials already exist. */
  prepareMediaServerKey?: PrepareMediaServerKey;
  /** What the running child reports about its traffic, published or not. */
  onActivity?: (activity: { streaming: boolean; downloading: boolean }) => void;
  onAccountRecovery?: (result: AccountRecoveryResult) => void;
  stopTimeoutMs?: number;
  startLimitMs?: number;
  /** How a child that ignores the graceful signal is finished off. */
  forceKill?: (pid: number) => void;
  onUnexpectedExit?: () => void;
  /** The server ended because it asked to be started again, as it does to restore a backup. */
  onPlannedRestart?: () => void;
  log?: (line: string) => void;
}

class PortBusyError extends Error {}

/** A published start has a fixed port, so an occupied one is a failure the page can name. */
export class LocalPortBusyError extends Error {
  constructor(readonly port: number) {
    super(`Port ${port} is in use by another program.`);
    this.name = "LocalPortBusyError";
  }
}

const isUsablePort = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 65535;

/** The ready message the server posts once `app.listen` has bound successfully. */
export function readReadyMessage(message: unknown): BoundAddress | null {
  if (typeof message !== "object" || message === null) return null;
  const record = message as Record<string, unknown>;
  if (record.type !== "ready") return null;
  if (!isUsablePort(record.port)) return null;
  const address = record.address;
  if (typeof address !== "string" || address.length === 0 || address.length > 128) return null;
  return { port: record.port, address };
}

/** The server is still loading: a starting child that reports this is not silent. */
export const isProgressMessage = (message: unknown): boolean =>
  typeof message === "object" && message !== null && (message as Record<string, unknown>).type === "progress";

/** The server is about to end on purpose and wants to be started again. */
export const isRestartingMessage = (message: unknown): boolean =>
  typeof message === "object" && message !== null && (message as Record<string, unknown>).type === "restarting";

export function readErrorMessage(message: unknown): { code: string | null } | null {
  if (typeof message !== "object" || message === null) return null;
  const record = message as Record<string, unknown>;
  if (record.type !== "error") return null;
  return { code: typeof record.code === "string" && record.code.length > 0 ? record.code : null };
}

/** The child reports what is streaming and downloading, so the shell can hold the Mac awake.
 *  A report without a `downloading` flag comes from a child too old to send one. */
export function readActivityMessage(message: unknown): { streaming: boolean; downloading: boolean } | null {
  if (typeof message !== "object" || message === null) return null;
  const record = message as Record<string, unknown>;
  if (record.type !== "activity") return null;
  if (typeof record.streaming !== "boolean") return null;
  return { streaming: record.streaming, downloading: record.downloading === true };
}

export interface AccountRecoveryResult {
  /** `restart-required`: the password is changed and the key spent, but the sign-in policy
   *  cleanup did not finish; the next start completes it. */
  outcome: "recovered" | "restart-required" | "unknown-account" | "recovery-failed";
  username: string | null;
}

export type AccountRecoveryCheckOutcome = "match" | "unknown-account" | "recovery-failed" | "weak-password" | "unavailable";

/** `reason` is the catalogue key of the password rule a weak password broke. */
export interface AccountRecoveryCheckResult {
  outcome: AccountRecoveryCheckOutcome;
  reason?: string;
}

interface AccountRecoveryCheckReply extends AccountRecoveryCheckResult {
  requestId: string;
  outcome: Exclude<AccountRecoveryCheckOutcome, "unavailable">;
}

export function readAccountRecoveryCheckMessage(message: unknown): AccountRecoveryCheckReply | null {
  if (typeof message !== "object" || message === null) return null;
  const record = message as Record<string, unknown>;
  if (record.type !== "desktop-recovery-key-check-result"
    || typeof record.requestId !== "string" || !/^[0-9a-f-]{36}$/i.test(record.requestId)
    || (record.outcome !== "match" && record.outcome !== "unknown-account" && record.outcome !== "recovery-failed"
      && record.outcome !== "weak-password")) return null;
  const reason = typeof record.reason === "string" && /^auth\.[A-Za-z]+$/.test(record.reason) ? record.reason : undefined;
  return { requestId: record.requestId, outcome: record.outcome, ...(reason ? { reason } : {}) };
}

export function readAccountRecoveryMessage(message: unknown): AccountRecoveryResult | null {
  if (typeof message !== "object" || message === null) return null;
  const record = message as Record<string, unknown>;
  if (record.type !== "account-recovery") return null;
  if (record.outcome !== "recovered" && record.outcome !== "restart-required"
    && record.outcome !== "unknown-account" && record.outcome !== "recovery-failed") return null;
  const username = record.username;
  if (username !== undefined && (typeof username !== "string" || username.length === 0 || username.length > 200)) return null;
  return { outcome: record.outcome, username: username ?? null };
}

/** The name macOS announces over Bonjour. `os.hostname()` answers with HostName instead when one
 *  is set -- by DHCP or by hand -- and that name is not what another device can look up. */
const bonjourName = (): string | null => {
  if (process.platform !== "darwin") return null;
  try {
    return execFileSync("/usr/sbin/scutil", ["--get", "LocalHostName"], { encoding: "utf8", timeout: 2_000 }).trim() || null;
  } catch {
    return null;
  }
};

/** Whether a connection to 127.0.0.1 at the port is accepted within a second. */
export const loopbackAnswers = (port: number, timeoutMs = 1_000): Promise<boolean> =>
  new Promise((resolve) => {
    const socket = net.connect({ host: LOCAL_HOST, port });
    const finish = (taken: boolean) => { socket.destroy(); resolve(taken); };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });

/** The machine's own `.local` names, which is how another device reaches it over Bonjour.
 *  Windows answers those names unreliably, and an address that does not answer is worse than
 *  none, so it offers its addresses only. */
export function localHostNames(
  hostname = os.hostname(),
  announced: string | null = bonjourName(),
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform === "win32") return [];
  const names = new Set<string>();
  for (const candidate of [announced, hostname]) {
    const name = candidate?.trim().toLowerCase() ?? "";
    if (name.length === 0) continue;
    names.add(name.endsWith(".local") ? name : `${name}.local`);
  }
  return [...names];
}

/** The URLs to type on another device: every IPv4 the machine holds, then its `.local` names. */
export function lanAddresses(
  interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces(),
  port: number,
  names: string[],
): string[] {
  const addresses: string[] = [];
  const seen = new Set<string>();
  const add = (address: string) => {
    if (seen.has(address)) return;
    seen.add(address);
    addresses.push(address);
  };
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      add(`http://${entry.address}:${port}`);
    }
  }
  for (const name of names) add(`http://${name}:${port}`);
  return addresses;
}

const isDirectory = (dir: string) => {
  try { return statSync(dir).isDirectory(); } catch { return false; }
};

const isFile = (file: string) => {
  try { return statSync(file).isFile(); } catch { return false; }
};

/** A render node is a character device, not a file: `isFile` would never find one. */
export const isCharacterDevice = (entry: string) => {
  try { return statSync(entry).isCharacterDevice(); } catch { return false; }
};

/** An entry as it is compared, without the one trailing slash it may carry. */
const withoutTrailingSlash = (entry: string) => entry.length > 1 && entry.endsWith("/") ? entry.slice(0, -1) : entry;

/** macOS tools live outside the `PATH` a launch from the Finder inherits. The inherited
 *  entries stay first, so a Homebrew the user put on `PATH` themselves still wins. */
const macosPath = (inherited: string | undefined, directoryExists: (dir: string) => boolean) => {
  const base = inherited ? inherited : MACOS_FALLBACK_PATH;
  const present = new Set(base.split(":").map(withoutTrailingSlash));
  const added = MACOS_TOOL_DIRECTORIES.filter((dir) => directoryExists(dir) && !present.has(withoutTrailingSlash(dir)));
  return added.length ? `${base}:${added.join(":")}` : base;
};

/** The child's environment, on top of the parent's so `PATH` still finds ffmpeg. */
export function localBackendEnv(
  parent: NodeJS.ProcessEnv,
  userDataDir: string,
  port: number,
  platform: NodeJS.Platform = process.platform,
  directoryExists: (dir: string) => boolean = isDirectory,
  settings: LocalSettings = defaultLocalSettings(),
  tools: MediaTools | null = null,
  deviceExists: (entry: string) => boolean = isCharacterDevice,
  toolsOverride: MediaTools | null = null,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(parent)) if (value !== undefined) env[key] = value;
  env.HOST = settings.publish ? PUBLISHED_HOST : LOCAL_HOST;
  env.HOST_CHECK = settings.publish ? "published" : "loopback";
  if (settings.publish) env.HOST_NAMES = localHostNames().join(",");
  else delete env.HOST_NAMES;
  env.DESKTOP_LOCAL_BACKEND = "1";
  env.PORT = String(port);
  env.DATA_DIR = path.join(userDataDir, INSTANCE_DIRECTORY);
  env.DOWNLOAD_DIR = settings.downloadDir ?? path.join(userDataDir, DOWNLOADS_DIRECTORY);
  // A deployment override is kept exact; otherwise the child gets the default path, so the web UI
  // can store credentials without the user setting anything up. Reading the file is the child's job.
  if ((env[MEDIA_SERVER_KEY_FILE_ENV] ?? "").trim().length === 0) {
    env[MEDIA_SERVER_KEY_FILE_ENV] = mediaServerKeyPath(userDataDir, platform);
  }
  // Off leaves an inherited value alone: a developer running from a terminal keeps their own.
  if (settings.allowPrivateAddons) env.ALLOW_PRIVATE_ADDONS = "1";
  if (platform === "darwin") env.PATH = macosPath(env.PATH, directoryExists);
  // The server probes the device and logs why transcoding is off, so an unreadable one is fine.
  if (platform === "linux" && !env.VAAPI_DEVICE?.trim() && deviceExists(VAAPI_DEVICE_PATH)) {
    env.VAAPI_DEVICE = VAAPI_DEVICE_PATH;
  }
  // The app's own FFmpeg, unless someone named another one on purpose.
  const media = toolsOverride ?? tools;
  if (media && !env.FFMPEG_PATH?.trim()) env.FFMPEG_PATH = media.ffmpeg;
  if (media && !env.FFPROBE_PATH?.trim()) env.FFPROBE_PATH = media.ffprobe;
  return env;
}

/** The port of the last successful local start. It is not a saved remote profile. */
export async function readRememberedPort(dir: string): Promise<number | null> {
  let text: string;
  try {
    text = await readFile(path.join(dir, PORT_FILE), "utf8");
  } catch {
    return null;
  }
  try {
    const port = (JSON.parse(text) as { port?: unknown }).port;
    return isUsablePort(port) ? port : null;
  } catch {
    return null;
  }
}

export async function writeRememberedPort(dir: string, port: number): Promise<void> {
  await mkdir(dir, { recursive: true });
  const temporary = path.join(dir, `${PORT_FILE}.${randomUUID()}`);
  try {
    await writeFile(temporary, JSON.stringify({ port }) + "\n", { encoding: "utf8", flag: "wx" });
    await renameWithRetry(temporary, path.join(dir, PORT_FILE));
  } catch (error) {
    await rm(temporary).catch(() => {});
    throw error;
  }
}

interface TrackedChild {
  child: LocalBackendChild;
  exited: boolean;
  waitExit: Promise<void>;
}

const track = (child: LocalBackendChild): TrackedChild => {
  let resolveExit!: () => void;
  const tracked: TrackedChild = { child, exited: false, waitExit: new Promise<void>((resolve) => { resolveExit = resolve; }) };
  child.once("exit", () => { tracked.exited = true; resolveExit(); });
  return tracked;
};

const timedOut = (promise: Promise<void>, ms: number): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(true), ms);
    void promise.then(() => { clearTimeout(timer); resolve(false); });
  });

const forceKillProcess = (pid: number) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // The child is gone already, which is what the kill was for.
  }
};

const CANCELLED = "The local server start was cancelled.";

class StartLimitError extends Error {
  constructor(limitMs: number) {
    super(`The local server said nothing for ${Math.round(limitMs / 1000)} seconds while starting.`);
  }
}

/** Why an aborted start ended: the outer limit names itself, anything else is a cancel. */
const abandoned = (signal: AbortSignal): Error =>
  signal.reason instanceof StartLimitError ? signal.reason : new Error(CANCELLED);

/** A start ends on what the child says or does: a cold machine can take far longer than usual, and
 *  whoever no longer wants to wait aborts the start. Only the generous outer limit is a clock. */
const awaitReady = (child: LocalBackendChild, signal: AbortSignal): Promise<BoundAddress> =>
  new Promise<BoundAddress>((resolve, reject) => {
    const finish = (error: Error | null, address?: BoundAddress) => {
      signal.removeEventListener("abort", onAbort);
      child.removeListener("message", onMessage);
      child.removeListener("exit", onExit);
      if (error) reject(error);
      else resolve(address as BoundAddress);
    };
    const onAbort = () => finish(abandoned(signal));
    const onMessage = (message: unknown) => {
      const address = readReadyMessage(message);
      if (address) return finish(null, address);
      const failure = readErrorMessage(message);
      if (!failure) return;
      finish(failure.code === "EADDRINUSE"
        ? new PortBusyError("The remembered port is in use.")
        : new Error("The local server could not start."));
    };
    const onExit = (code: number) => finish(new Error(`The local server exited before it was ready (code ${code}).`));
    child.on("message", onMessage);
    child.once("exit", onExit);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });

/**
 * Runs the compiled server as a managed utility process. The port the child reports is the
 * only port this class ever uses: port 0 is a request, and the answer arrives over IPC.
 */
export class LocalBackend {
  private readonly options: LocalBackendOptions;
  private tracked: TrackedChild | null = null;
  private connection: LocalBackendConnection | null = null;
  private startPromise: Promise<LocalBackendConnection> | null = null;
  private startAbort: AbortController | null = null;
  /** Starts the silence limit of the start in flight again. */
  private startHeard: (() => void) | null = null;
  private launchedWith: LocalSettings | null = null;
  private stopPromise: Promise<void> | null = null;
  private oneShotEnv: Record<string, string> | null = null;
  private readonly recoveryChecks = new Map<string, {
    resolve(result: AccountRecoveryCheckResult): void;
    timer: NodeJS.Timeout;
  }>();

  constructor(options: LocalBackendOptions) {
    this.options = options;
  }

  current(): LocalBackendConnection | null {
    return this.connection;
  }

  /** The settings the running child was started with, or null when none runs. */
  launchedSettings(): LocalSettings | null {
    return this.launchedWith;
  }

  setOneShotEnv(extra: Record<string, string>): void {
    this.oneShotEnv = { ...extra };
  }

  clearOneShotEnv(): void {
    this.oneShotEnv = null;
  }

  checkAccountRecovery(username: string, recoveryKey: string, password?: string): Promise<AccountRecoveryCheckResult> {
    const child = this.tracked?.child;
    if (!this.connection || !child?.postMessage) return Promise.resolve({ outcome: "unavailable" });
    const postMessage = child.postMessage.bind(child);
    const requestId = randomUUID();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.recoveryChecks.delete(requestId);
        resolve({ outcome: "unavailable" });
      }, 5_000);
      timer.unref?.();
      this.recoveryChecks.set(requestId, { resolve, timer });
      try {
        postMessage({
          type: "desktop-recovery-key-check", requestId, username, key: recoveryKey,
          ...(password === undefined ? {} : { password }),
        });
      } catch {
        clearTimeout(timer);
        this.recoveryChecks.delete(requestId);
        resolve({ outcome: "unavailable" });
      }
    });
  }

  start(): Promise<LocalBackendConnection> {
    if (this.startPromise) return this.startPromise;
    const abort = new AbortController();
    this.startAbort = abort;
    const limitMs = this.options.startLimitMs ?? START_LIMIT_MS;
    const giveUp = () => abort.abort(new StartLimitError(limitMs));
    let limit = setTimeout(giveUp, limitMs);
    this.startHeard = () => {
      clearTimeout(limit);
      limit = setTimeout(giveUp, limitMs);
    };
    this.startPromise = this.ensureStarted(abort.signal).finally(() => {
      clearTimeout(limit);
      this.startPromise = null;
      this.startAbort = null;
      this.startHeard = null;
    });
    return this.startPromise;
  }

  /** Ends a start still waiting for its child: the child is stopped and the start rejects. */
  abortStart(): void {
    this.startAbort?.abort();
  }

  /** A backend still running from before keeps its environment, so one started with other
   *  settings than those now stored is replaced: the connection form can come back after a failed
   *  page load while the child lives on, and a switch turned off there must not stay on. */
  private async ensureStarted(signal: AbortSignal): Promise<LocalBackendConnection> {
    if (this.connection) {
      const wanted = await (this.options.readSettings ?? readLocalSettings)(this.options.userDataDir);
      if (this.launchedWith && sameSettings(wanted, this.launchedWith)) return this.connection;
      this.options.log?.("The local settings changed, restarting the local server.");
      await this.stopTracked();
    }
    return this.startBackend(signal);
  }

  private async startBackend(signal: AbortSignal): Promise<LocalBackendConnection> {
    const settings = await (this.options.readSettings ?? readLocalSettings)(this.options.userDataDir);
    // Publishing has one fixed port: no remembered port, no port-0 fallback.
    if (settings.publish) {
      // A listener on 0.0.0.0 binds even where another program holds 127.0.0.1 at the same port,
      // and the kernel then hands this shell's loopback connections to that program: the window
      // would show it while the network reached the child. So such a port counts as taken.
      if (await (this.options.loopbackTaken ?? loopbackAnswers)(settings.publishPort)) throw new LocalPortBusyError(settings.publishPort);
      return this.launch(settings.publishPort, settings, signal);
    }
    const remembered = await (this.options.readPort ?? readRememberedPort)(this.options.userDataDir);
    const attempts = remembered === null ? [0] : [remembered, 0];
    let failure: unknown = null;
    for (const port of attempts) {
      try {
        return await this.launch(port, settings, signal);
      } catch (error) {
        failure = error;
        // Only an occupied remembered port is worth a second try, and only with port 0.
        if (port === 0 || !(error instanceof PortBusyError)) break;
      }
    }
    throw failure instanceof Error ? failure : new Error("The local server did not start.");
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    const starting = this.startPromise;
    this.abortStart();
    // The chain stops the child itself: `stopTracked` would hand it back to itself once a failed
    // start has already let go of its child, and the stop would wait for itself forever.
    this.stopPromise = (starting ? starting.catch(() => {}).then(() => this.stopChild()) : this.stopChild())
      .finally(() => { this.stopPromise = null; });
    return this.stopPromise;
  }

  private stopTracked(): Promise<void> {
    if (this.stopPromise && this.tracked === null) return this.stopPromise;
    return this.stopChild();
  }

  private stopChild(): Promise<void> {
    const tracked = this.tracked;
    this.tracked = null;
    this.connection = null;
    this.launchedWith = null;
    for (const pending of this.recoveryChecks.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ outcome: "unavailable" });
    }
    this.recoveryChecks.clear();
    if (!tracked || tracked.exited) return Promise.resolve();
    return (async () => {
      tracked.child.kill();
      if (await timedOut(tracked.waitExit, this.options.stopTimeoutMs ?? STOP_TIMEOUT_MS)) {
        const pid = tracked.child.pid;
        if (typeof pid === "number") (this.options.forceKill ?? forceKillProcess)(pid);
        await tracked.waitExit;
      }
    })();
  }

  private async launch(port: number, settings: LocalSettings, signal: AbortSignal): Promise<LocalBackendConnection> {
    const { options } = this;
    const oneShotEnv = this.oneShotEnv;
    this.oneShotEnv = null;
    if (signal.aborted) throw abandoned(signal);
    this.launchedWith = settings;
    const toolsOverride = settings.useSystemFfmpeg ? options.systemTools ?? null : null;
    const platform = process.platform;
    // The key is prepared before the child exists, so a first-run key is in place for the very
    // first credential write. A declined preparation still returns the intended path: the child
    // reads the file itself and fails that one operation closed.
    const prepareKey: PrepareMediaServerKey = options.prepareMediaServerKey
      ?? ((dir, parent, target) => prepareDesktopMediaKey(dir, parent, target, options.log));
    let keyFile: string;
    try {
      const prepared = await prepareKey(options.userDataDir, process.env, platform);
      keyFile = typeof prepared === "string" && prepared.trim().length > 0 ? prepared : mediaServerKeyPath(options.userDataDir, platform);
    } catch {
      keyFile = mediaServerKeyPath(options.userDataDir, platform);
    }
    const env = localBackendEnv(process.env, options.userDataDir, port, platform, isDirectory, settings, options.tools ?? null, isCharacterDevice, toolsOverride);
    env[MEDIA_SERVER_KEY_FILE_ENV] = keyFile;
    if (oneShotEnv) Object.assign(env, oneShotEnv);
    if (signal.aborted) {
      this.launchedWith = null;
      throw abandoned(signal);
    }
    const child = options.fork(options.entry, {
      env,
      cwd: options.userDataDir,
      stdio: "inherit",
      serviceName: SERVICE_NAME,
    });
    const tracked = track(child);
    this.tracked = tracked;
    const onAccountRecovery = options.onAccountRecovery;
    if (onAccountRecovery) {
      child.on("message", (message) => {
        const recovery = readAccountRecoveryMessage(message);
        if (recovery !== null) onAccountRecovery(recovery);
      });
    }
    child.on("message", (message) => {
      const reply = readAccountRecoveryCheckMessage(message);
      const pending = reply ? this.recoveryChecks.get(reply.requestId) : undefined;
      if (!reply || !pending) return;
      clearTimeout(pending.timer);
      this.recoveryChecks.delete(reply.requestId);
      pending.resolve(reply.reason ? { outcome: reply.outcome, reason: reply.reason } : { outcome: reply.outcome });
    });
    let restarting = false;
    child.on("message", (message) => { if (isRestartingMessage(message)) restarting = true; });
    child.on("exit", (code) => this.onExit(tracked, code, restarting));
    // A fresh child gets the whole limit, and every progress report starts it again.
    const heard = this.startHeard ?? (() => {});
    heard();
    const onProgress = (message: unknown) => { if (isProgressMessage(message)) heard(); };
    child.on("message", onProgress);
    try {
      return await this.connect(child, port, settings, signal, heard);
    } finally {
      child.removeListener("message", onProgress);
    }
  }

  private async connect(child: LocalBackendChild, port: number, settings: LocalSettings, signal: AbortSignal, heard: () => void): Promise<LocalBackendConnection> {
    const { options } = this;
    const expectedAddress = settings.publish ? PUBLISHED_HOST : LOCAL_HOST;
    let ready: BoundAddress;
    try {
      ready = await awaitReady(child, signal);
      if (ready.address !== expectedAddress) throw new Error("The local server did not bind to the expected address.");
    } catch (error) {
      await this.stopTracked();
      if (settings.publish && error instanceof PortBusyError) throw new LocalPortBusyError(port);
      throw error;
    }
    heard();
    const server = parseServerOrigin(`http://${LOCAL_HOST}:${ready.port}`);
    // The check ends with the start, and also when the child exits under it.
    const checking = new AbortController();
    const endCheck = () => checking.abort();
    signal.addEventListener("abort", endCheck, { once: true });
    child.on("exit", endCheck);
    let probe: ProbeResult | null;
    try {
      probe = server && !signal.aborted ? await options.probeStatus(server.origin, checking.signal) : null;
    } finally {
      signal.removeEventListener("abort", endCheck);
      child.removeListener("exit", endCheck);
    }
    if (signal.aborted || !server || !probe?.ok) {
      await this.stopTracked();
      throw signal.aborted ? abandoned(signal) : new Error("The local server did not answer its own status check.");
    }
    const onActivity = options.onActivity;
    if (onActivity) {
      child.on("message", (message) => {
        const activity = readActivityMessage(message);
        if (activity !== null) onActivity(activity);
      });
    }
    this.connection = {
      server,
      status: { version: probe.version, restricted: probe.restricted, secure: probe.secure },
      published: settings.publish,
      addresses: settings.publish ? lanAddresses(undefined, ready.port, localHostNames()) : [],
    };
    // A published port is fixed and configurable, so there is nothing to remember for next time.
    if (!settings.publish) await this.remember(ready.port);
    return this.connection;
  }

  private onExit(tracked: TrackedChild, code: number, restarting: boolean): void {
    if (this.tracked !== tracked) return;
    const wasConnected = this.connection !== null;
    this.tracked = null;
    this.connection = null;
    this.launchedWith = null;
    for (const pending of this.recoveryChecks.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ outcome: "unavailable" });
    }
    this.recoveryChecks.clear();
    if (!wasConnected) return;
    if (restarting) { this.options.onPlannedRestart?.(); return; }
    this.options.log?.(`The local server exited (code ${code}).`);
    this.options.onUnexpectedExit?.();
  }

  private async remember(port: number): Promise<void> {
    try {
      await (this.options.writePort ?? writeRememberedPort)(this.options.userDataDir, port);
    } catch (error) {
      this.options.log?.(`The local port could not be remembered: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

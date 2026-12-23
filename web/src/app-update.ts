import { report } from "./diagnostics";

export const UPDATE_RELOAD_KEY = "app-update-reload";
export const UPDATE_RESUME_KEY = "app-update-resume";
export const VERSION_CHECK_TIMEOUT_MS = 5_000;

const RELOAD_GUARD_MS = 5 * 60_000;

let pending: string | undefined;
let reloadOverride: (() => void) | null = null;
let devOverride: boolean | null = null;
let versionCheck: Promise<boolean> | undefined;

export function noteServerVersion(header: string | null): void {
  const server = header?.trim();
  if (!server || server === __APP_VERSION__) return;
  pending = server;
}

export function updatePending(): boolean {
  return pending !== undefined;
}

export function pendingVersion(): string | undefined {
  return pending;
}

export function checkServerVersion(): Promise<boolean> {
  if (!versionCheck) {
    versionCheck = (async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), VERSION_CHECK_TIMEOUT_MS);
      try {
        const response = await fetch("/api/status", { cache: "no-store", signal: controller.signal });
        noteServerVersion(response.headers.get("x-app-version"));
      } catch {
        // An unreachable server does not identify an update.
      } finally {
        clearTimeout(timeout);
      }
      return updatePending();
    })().finally(() => {
      versionCheck = undefined;
    });
  }
  return versionCheck;
}

export function reloadForUpdate(resume?: { view: string; account: string }): boolean {
  if (!pending || (devOverride ?? import.meta.env.DEV)) return false;

  let previous: unknown;
  try {
    const raw = sessionStorage.getItem(UPDATE_RELOAD_KEY);
    if (raw) {
      try { previous = JSON.parse(raw); } catch { /* A malformed guard cannot prove a reload loop. */ }
    }
    if (
      typeof previous === "object" && previous !== null
      && (previous as { version?: unknown }).version === pending
      && typeof (previous as { at?: unknown }).at === "number"
      && Date.now() - (previous as { at: number }).at < RELOAD_GUARD_MS
    ) {
      report("WARN", "Update reload skipped: still on the old build", { running: __APP_VERSION__, server: pending });
      return false;
    }
    sessionStorage.setItem(UPDATE_RELOAD_KEY, JSON.stringify({ version: pending, at: Date.now() }));
    sessionStorage.setItem(
      UPDATE_RESUME_KEY,
      JSON.stringify(resume ? { view: resume.view, account: resume.account, expected: pending } : { expected: pending }),
    );
  } catch {
    return false;
  }

  reloadPage();
  return true;
}

export function takeUpdateResume(): { view?: string; account?: string; expected?: string } {
  let raw: string | null;
  try {
    raw = sessionStorage.getItem(UPDATE_RESUME_KEY);
    if (raw === null) return {};
    sessionStorage.removeItem(UPDATE_RESUME_KEY);
  } catch {
    return {};
  }

  let value: unknown;
  try { value = JSON.parse(raw); } catch { return {}; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};

  const entry = value as Record<string, unknown>;
  return {
    ...(typeof entry.view === "string" ? { view: entry.view } : {}),
    ...(typeof entry.account === "string" ? { account: entry.account } : {}),
    ...(typeof entry.expected === "string" ? { expected: entry.expected } : {}),
  };
}

export function reloadPage(): void {
  (reloadOverride ?? (() => window.location.reload()))();
}

export function setReloadForTests(reload: (() => void) | null): void {
  reloadOverride = reload;
}

export function setDevForTests(dev: boolean | null): void {
  devOverride = dev;
}

export function resetUpdateStateForTests(): void {
  pending = undefined;
  reloadOverride = null;
  devOverride = null;
  versionCheck = undefined;
}

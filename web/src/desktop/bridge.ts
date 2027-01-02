// Page side of the desktop shell contract. Keep identical in shape to desktop/src/shell-api.ts.
export const SHELL_API_VERSION = 1;

/** What the app connects to: the backend it runs itself, or a saved server profile. */
export type Target = { kind: "local" } | { kind: "profile"; id: string };

export interface ServerProfile { id: string; name: string; origin: string }

export interface LocalSettings {
  allowPrivateAddons: boolean;
  publish: boolean;
  publishPort: number;
  /** Where the local backend downloads to (its first library). null = the pre-setup default,
   *  `<userData>/downloads`, which installs from before this setting keep. */
  downloadDir: string | null;
  /** Linux only: run the `ffmpeg` found on `PATH` in place of the bundled one. Ignored while
   *  `systemFfmpeg` is null. */
  useSystemFfmpeg: boolean;
}

export type ShellView = "main" | "settings" | "toast";

export type ProbeFailure = "invalid" | "insecure-transport" | "unreachable" | "not-status" | "access-required";
export type FailureReason = ProbeFailure | "local-startup" | "port-busy";

/** What the main window shows. "connected" means the server page is on screen and the shell's
 *  own page is hidden. `name` is the profile name, or "" for the local backend (the page shows
 *  its own "This Mac" label). */
export type MainScreen =
  | { kind: "welcome" }
  /** The download folder is asked for before the first start of the local backend, however the
   *  window got there; `cancelSetup` goes back to what it showed before. */
  | { kind: "setup" }
  | { kind: "connecting"; target: Target; name: string; origin: string | null }
  /** The server sits behind Cloudflare Access: its sign-in page is on screen in the server's
   *  own view, which fills the window. */
  | { kind: "sign-in"; target: Target; name: string; origin: string }
  | { kind: "connected" }
  | { kind: "error"; target: Target; name: string; origin: string | null; reason: FailureReason; port: number | null };

export interface Connection {
  target: Target;
  name: string;
  origin: string;
  version: string;
  restricted: boolean;
  secure: boolean;
  /** The profile name the local backend is standing in for after a fallback, else null. */
  fallbackFrom: string | null;
}

/** Texts are rendered by the page from these kinds; `server`/`file` are plain data. */
export type Toast =
  | { id: number; kind: "fallback"; server: string }
  | { id: number; kind: "server-back"; server: string }
  | { id: number; kind: "download-done"; file: string }
  | { id: number; kind: "download-failed"; file: string }
  | { id: number; kind: "local-restarted" }
  /** A newer release is out; the action opens its page in the browser. */
  | { id: number; kind: "update"; version: string };

export interface LocalState {
  settings: LocalSettings;
  running: boolean;
  /** URLs to type on other devices while published, else []. */
  addresses: string[];
  /** First line of the bundled FFmpeg's BUILDINFO.txt, or null in a development run. */
  ffmpeg: string | null;
  /** The system `ffmpeg` this Linux desktop may run instead of the bundled one, else null. */
  systemFfmpeg: string | null;
  /** Something is playing, saving to this device or downloading on the local backend; quitting
   *  asks first while it is true. */
  busy: boolean;
  /** The folder downloads go to, as the backend uses it (never null). */
  downloadDir: string;
  /** What the setup step proposes: ~/Movies/Stremio Offline. */
  suggestedDownloadDir: string;
  /** The local backend has an instance directory already; its download folder is then fixed. */
  initialized: boolean;
  /** The app created the download folder (or found it empty) and it is no system folder, so a
   *  reset may move it to the Trash. Otherwise it is the user's and never goes. */
  downloadDirOwned: boolean;
  /** The running backend was started with other settings than the stored ones, so they apply
   *  only after a restart. Derived here, so a closed and reopened settings window still says so. */
  restartNeeded: boolean;
}

export type ShellLocale = "cs" | "en" | "sk" | "de" | "es" | "fr" | "it" | "pl" | "pt-BR" | "ru";

/** The operating system the shell runs on; pages and texts follow it ("This Mac" / "This PC"). */
export type ShellPlatform = "darwin" | "win32" | "linux";

/** macOS's answer for the login item: "requires-approval" means the user has to allow it in
 *  System Settings → General → Login Items; "unsupported" where the system cannot tell. */
export type LoginItemStatus = "enabled" | "not-registered" | "requires-approval" | "not-found" | "unsupported";

/** App-wide choices that are not the local backend's. */
export interface AppPrefs {
  openAtLogin: boolean;
  /** Look for a newer release on GitHub at launch and once a day. */
  checkUpdates: boolean;
}

export interface AppState {
  prefs: AppPrefs;
  loginItem: LoginItemStatus;
  /** False in an app that does not look for its own new versions. */
  updates?: boolean;
  /** The newest release when it is newer than this app, else null. */
  update: { version: string; url: string } | null;
}

export interface ShellState {
  /** The language the shell speaks now. */
  platform: ShellPlatform;
  locale: ShellLocale;
  /** The user's explicit choice, or null to follow the closest supported system language. */
  localeChoice: ShellLocale | null;
  appVersion: string;
  screen: MainScreen;
  connection: Connection | null;
  /** The remembered choice (what the app opens next launch). */
  chosen: Target | null;
  profiles: ServerProfile[];
  local: LocalState;
  app: AppState;
  toast: Toast | null;
}

export type ProfileResult =
  | { ok: true; profile: ServerProfile }
  | { ok: false; reason: "invalid-name" | "invalid-data" | "save-failed" | "not-found" };

export type ProbeResult =
  | { ok: true; version: string; restricted: boolean; secure: boolean }
  | { ok: false; reason: ProbeFailure };

export interface ShellBridge {
  version: 1;
  /** Which page this is; fixed per window/view. */
  view: ShellView;
  getState(): Promise<ShellState>;
  /** Pushed on every change; returns an unsubscribe function. */
  onState(listener: (state: ShellState) => void): () => void;
  /** Connect the main window (last request wins); remembers the target once connected. */
  connect(target: Target): Promise<void>;
  /** Stores the app-wide choices; openAtLogin registers or removes the login item at once. */
  setAppPrefs(prefs: AppPrefs): Promise<{ ok: boolean }>;
  /** Opens the newer release's page (state.app.update) in the default browser. */
  openUpdate(): void;
  /** Leaves the download-folder step for what the window showed before it. */
  cancelSetup(): Promise<void>;
  saveProfile(input: { id: string | null; name: string; origin: string }): Promise<ProfileResult>;
  deleteProfile(id: string): Promise<{ ok: boolean }>;
  /** Reachability check for a typed or saved origin, 4 s budget. */
  probe(origin: string): Promise<ProbeResult>;
  /** Stores the settings; `restartNeeded` when the running local backend was started with others. */
  setLocalSettings(settings: LocalSettings): Promise<{ ok: boolean; restartNeeded: boolean }>;
  /** Restarts the local backend with the stored settings (and reconnects the main window if it
   *  showed it). The page asks for confirmation first when `local.busy`. */
  restartLocal(): Promise<{ ok: boolean }>;
  recoverAccount(input: { username: string; password: string; recoveryKey: string }): Promise<{
    outcome: "recovered" | "restart-required" | "unknown-account" | "recovery-failed" | "invalid" | "invalid-key" | "weak-password" | "unavailable";
    username?: string | null;
    /** For "weak-password": the catalogue key of the password rule it broke. */
    reason?: string;
  }>;
  /** Stores the language choice (null = follow the system); menus and pages switch at once. */
  setLocale(locale: ShellLocale | null): Promise<void>;
  openSettings(): void;
  /** The toast's own action: "fallback" retries the chosen server, "server-back" switches to it. */
  toastAction(id: number): void;
  dismissToast(id: number): void;
  copyText(text: string): void;
  /** The system folder dialog, opened on the calling window; null when cancelled. */
  pickFolder(defaultPath: string | null): Promise<string | null>;
  /** Creates the folder when missing and checks it can be written to. */
  prepareDownloadDir(dir: string): Promise<{ ok: true; dir: string } | { ok: false; reason: "not-absolute" | "not-folder" | "not-writable" | "reserved" }>;
  /** Asks in a native dialog, then stops the local backend, moves its data (and, when asked, the
   *  download folder) to the Trash, forgets the app's settings (and, when asked, the saved servers)
   *  and shows the welcome screen. `cancelled` when the user said no in the dialog. */
  resetLocal(options: { deleteDownloads: boolean; forgetServers: boolean }): Promise<{ ok: boolean; cancelled: boolean; downloadsKept: boolean }>;
}

declare global {
  interface Window { stremioShell?: ShellBridge }
}

/** The bridge the desktop app gives its own pages, or null anywhere else. */
export function shellBridge(host: { stremioShell?: unknown } = window): ShellBridge | null {
  const bridge = host.stremioShell as Partial<ShellBridge> | undefined;
  return bridge && bridge.version === SHELL_API_VERSION && typeof bridge.getState === "function" ? bridge as ShellBridge : null;
}

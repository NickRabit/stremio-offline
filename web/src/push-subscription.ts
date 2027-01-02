import { api } from "./api";
import { insideApp } from "./embedded";
import type { ViewerIdentity } from "./push-viewer";
import type { AuthStatus, NotificationSettingsView, PushSaveBody } from "./types";

export type PushSupport = "supported" | "unsupported" | "homeScreen" | "desktopApp";

const bytes = (value: string): Uint8Array<ArrayBuffer> => {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const result = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) result[index] = binary.charCodeAt(index);
  return result;
};

const applicationKey = (subscription: PushSubscription): Uint8Array<ArrayBuffer> | null => {
  const value = subscription.options.applicationServerKey;
  return value ? new Uint8Array(value) : null;
};

const sameBytes = (left: Uint8Array | null, right: Uint8Array | null): boolean =>
  left !== null
  && right !== null
  && left.length === right.length
  && left.every((value, index) => value === right[index]);

const standalone = (): boolean => {
  const ios = navigator as Navigator & { standalone?: boolean };
  return ios.standalone === true
    || (typeof window.matchMedia === "function" && window.matchMedia("(display-mode: standalone)").matches);
};

export function pushSupport(): PushSupport {
  // Native apps and this Mac server page do not use browser push; the desktop value hides its controls.
  if (insideApp() || navigator.userAgent.includes("StremioOfflineMacServer/")) return "desktopApp";
  if (navigator.userAgent.includes("Electron")) return "desktopApp";
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent)
    || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  if (
    !window.isSecureContext
    || !navigator.serviceWorker
    || !("PushManager" in window)
    || typeof Notification === "undefined"
  ) {
    return ios && !standalone() ? "homeScreen" : "unsupported";
  }
  return "supported";
}

export async function endpointId(endpoint: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(endpoint));
  return [...new Uint8Array(digest)].map((value) => value.toString(16).padStart(2, "0")).join("").slice(0, 32);
}

export async function currentSubscription(): Promise<PushSubscription | null> {
  if (insideApp() || !navigator.serviceWorker) return null;
  const registration = await navigator.serviceWorker.getRegistration();
  return await registration?.pushManager.getSubscription() ?? null;
}

export async function subscribeThisBrowser(vapidKey: string): Promise<PushSubscription> {
  const permission = await Notification.requestPermission();
  if (permission !== "granted") throw new Error();
  const registration = await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  const ready = await navigator.serviceWorker.ready;
  const expected = bytes(vapidKey);
  const existing = await ready.pushManager.getSubscription();
  if (existing && sameBytes(applicationKey(existing), expected)) return existing;
  if (existing) await existing.unsubscribe();
  return await ready.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: expected,
  });
}

export async function unsubscribeThisBrowser(): Promise<string | null> {
  const subscription = await currentSubscription();
  if (!subscription) return null;
  const endpoint = subscription.endpoint;
  await subscription.unsubscribe();
  return endpoint;
}

/** The endpoint a key refresh unsubscribed from, kept until the server has the replacement: a
 *  refresh cut short between the two (a closed tab, a failed request) is finished on the next
 *  start rather than leaving this browser with no subscription the server knows. */
const REFRESH_KEY = "stremio-offline-push-refresh";

const storedRefresh = (): string | null => {
  try { return localStorage.getItem(REFRESH_KEY); } catch { return null; }
};
const rememberRefresh = (endpoint: string | null) => {
  try {
    if (endpoint === null) localStorage.removeItem(REFRESH_KEY);
    else localStorage.setItem(REFRESH_KEY, endpoint);
  } catch { /* without storage an interrupted refresh waits for the next manual switch */ }
};

/** Whether an earlier key refresh is still unfinished in this browser. */
export const pushRefreshPending = (): boolean => storedRefresh() !== null;

const knownEndpoint = async (view: NotificationSettingsView, endpoint: string) => {
  const id = await endpointId(endpoint);
  return view.destinations.some((destination) => destination.kind === "push" && destination.endpointId === id);
};

async function resubscribe(
  vapidKey: string,
  previousEndpoint: string,
  save: (body: PushSaveBody) => Promise<unknown>,
): Promise<void> {
  const replacement = await subscribeThisBrowser(vapidKey);
  const json = replacement.toJSON();
  if (!json.keys?.p256dh || !json.keys.auth) throw new Error();
  await save({
    endpoint: replacement.endpoint,
    keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
    previousEndpoint,
  });
  rememberRefresh(null);
}

export async function refreshSubscription(
  view: NotificationSettingsView,
  save: (body: PushSaveBody) => Promise<unknown>,
): Promise<void> {
  if (pushSupport() !== "supported" || Notification.permission !== "granted") return;
  if (!view.vapidPublicKey) return;
  const interrupted = storedRefresh();
  if (interrupted !== null) {
    // Still on the server under its old endpoint: finish. Gone (saved after all, removed by a
    // sign-out, or another account's): nothing is left to finish.
    if (await knownEndpoint(view, interrupted)) {
      await resubscribe(view.vapidPublicKey, interrupted, save);
      return;
    }
    rememberRefresh(null);
  }
  const subscription = await currentSubscription();
  if (!subscription) return;
  if (!await knownEndpoint(view, subscription.endpoint)) return;
  const expected = bytes(view.vapidPublicKey);
  if (sameBytes(applicationKey(subscription), expected)) return;

  const previousEndpoint = subscription.endpoint;
  rememberRefresh(previousEndpoint);
  await subscription.unsubscribe();
  await resubscribe(view.vapidPublicKey, previousEndpoint, save);
}

export function viewerIdentity(answer: AuthStatus | null | undefined): ViewerIdentity | null {
  if (!answer || "setup" in answer) return null;
  return { id: answer.id ?? answer.username, role: answer.role, child: Boolean(answer.child) };
}

export async function meIdentity(): Promise<ViewerIdentity | null> {
  return viewerIdentity(await api.me().catch(() => null));
}

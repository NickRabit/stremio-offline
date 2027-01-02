import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  currentSubscription,
  endpointId,
  pushRefreshPending,
  pushSupport,
  refreshSubscription,
} from "./push-subscription";
import type { NotificationSettingsView, PushSaveBody } from "./types";

const ENDPOINT = "https://fcm.googleapis.com/send/fixed-endpoint";

const subscription = (key: number[], over: Partial<PushSubscription> = {}): PushSubscription => ({
  endpoint: ENDPOINT,
  options: { applicationServerKey: new Uint8Array(key).buffer, userVisibleOnly: true },
  unsubscribe: vi.fn(async () => true),
  toJSON: () => ({
    endpoint: ENDPOINT,
    expirationTime: null,
    keys: { p256dh: "p256dh", auth: "auth" },
  }),
  ...over,
} as unknown as PushSubscription);

const view = (key = "AQID", endpoint = ""): NotificationSettingsView => ({
  available: true,
  prefs: {
    events: {} as NotificationSettingsView["prefs"]["events"],
    allAccounts: false,
    quiet: null,
  },
  destinations: endpoint ? [{
    id: "push-1",
    kind: "push",
    detail: "titles",
    disabledReason: null,
    createdAt: "2026-12-03T00:00:00.000Z",
    topic: null,
    endpointId: endpoint,
  }] : [],
  channels: { ntfy: false, push: true },
  vapidPublicKey: key,
  admin: false,
});

const ready = (current: PushSubscription | null, replacement?: PushSubscription) => ({
  pushManager: {
    getSubscription: vi.fn(async () => current),
    subscribe: vi.fn(async () => replacement!),
  },
});

const browser = (options: {
  ua?: string;
  secure?: boolean;
  pushManager?: boolean;
  serviceWorker?: unknown;
  standalone?: boolean;
  maxTouchPoints?: number;
  permission?: NotificationPermission;
}) => {
  Object.defineProperty(navigator, "userAgent", {
    configurable: true,
    get: () => options.ua ?? "Mozilla/5.0 (X11; Linux x86_64) Chrome/130",
  });
  Object.defineProperty(navigator, "maxTouchPoints", {
    configurable: true,
    get: () => options.maxTouchPoints ?? 0,
  });
  Object.defineProperty(window, "isSecureContext", { configurable: true, value: options.secure ?? true });
  vi.stubGlobal("Notification", {
    permission: options.permission ?? "granted",
    requestPermission: vi.fn(async () => options.permission ?? "granted"),
  });
  if (options.pushManager ?? true) vi.stubGlobal("PushManager", class {});
  else delete (window as unknown as { PushManager?: unknown }).PushManager;
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: options.serviceWorker,
  });
  if (options.standalone !== undefined) {
    Object.defineProperty(navigator, "standalone", { configurable: true, value: options.standalone });
  }
};

beforeEach(() => {
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", { permission: "granted", requestPermission: vi.fn(async () => "granted") });
});

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete (navigator as Navigator & { standalone?: boolean }).standalone;
  delete (navigator as unknown as { serviceWorker?: unknown }).serviceWorker;
});

describe("pushSupport", () => {
  it("does not offer web push inside the native app", () => {
    browser({
      ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 StremioOfflinePhone/0.9.18",
      standalone: true,
      serviceWorker: {},
    });
    expect(pushSupport()).toBe("desktopApp");
  });

  it("hides the option in Electron", () => {
    browser({ ua: "Mozilla/5.0 Electron/39.0" });
    expect(pushSupport()).toBe("desktopApp");
  });

  it("treats this Mac's own server page as a desktop app", () => {
    browser({
      ua: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) StremioOfflineMacServer/0.9.18",
      serviceWorker: {},
    });
    expect(pushSupport()).toBe("desktopApp");
  });

  it("asks an iPhone Safari user to use the home-screen app", () => {
    browser({
      ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Version/18.0 Mobile/15E148 Safari/604.1",
      pushManager: false,
      standalone: false,
    });
    expect(pushSupport()).toBe("homeScreen");
  });

  it("supports the same iPhone once it is standalone", () => {
    browser({
      ua: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Version/18.0 Mobile/15E148 Safari/604.1",
      standalone: true,
      serviceWorker: {},
    });
    expect(pushSupport()).toBe("supported");
  });

  it("reports unsupported when PushManager is missing outside iOS", () => {
    browser({ pushManager: false, serviceWorker: {} });
    expect(pushSupport()).toBe("unsupported");
  });
});

describe("web push subscriptions", () => {
  it("reads no subscription when the browser exposes no service worker", async () => {
    browser({ serviceWorker: undefined });
    await expect(currentSubscription()).resolves.toBeNull();
  });

  it("computes the same endpoint id as the server", async () => {
    expect(await endpointId(ENDPOINT)).toBe("5218e6319250807519e88d0d038257ef");
  });

  it("does nothing when the server does not know this endpoint", async () => {
    const current = subscription([1, 2, 3]);
    const registration = ready(current);
    Object.defineProperty(registration, "getNotifications", { value: vi.fn(async () => []) });
    browser({
      serviceWorker: {
        getRegistration: vi.fn(async () => registration),
      },
    });
    const save = vi.fn(async (_body: PushSaveBody) => undefined);
    await refreshSubscription(view("AQID", "another-endpoint"), save);
    expect(current.unsubscribe).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("does nothing when this endpoint already uses the server key", async () => {
    const current = subscription([1, 2, 3]);
    const registration = ready(current);
    browser({
      serviceWorker: {
        getRegistration: vi.fn(async () => registration),
      },
    });
    const save = vi.fn(async (_body: PushSaveBody) => undefined);
    await refreshSubscription(view("AQID", await endpointId(ENDPOINT)), save);
    expect(current.unsubscribe).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("resubscribes and replaces the stored endpoint only when a known key changed", async () => {
    const current = subscription([9, 9, 9]);
    const replacement = subscription([1, 2, 3]);
    const registration = ready(null, replacement);
    const root = ready(current);
    browser({
      serviceWorker: {
        getRegistration: vi.fn(async () => root),
        register: vi.fn(async () => registration),
        ready: Promise.resolve(registration),
      },
    });
    const save = vi.fn(async (_body: PushSaveBody) => undefined);
    await refreshSubscription(view("AQID", await endpointId(ENDPOINT)), save);
    expect(current.unsubscribe).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({
      endpoint: ENDPOINT,
      keys: { p256dh: "p256dh", auth: "auth" },
      previousEndpoint: ENDPOINT,
    });
  });

  it("finishes a refresh that stopped after unsubscribing, on the next start", async () => {
    const replacement = subscription([1, 2, 3], { endpoint: "https://fcm.googleapis.com/send/new" });
    const registration = ready(null, replacement);
    browser({
      serviceWorker: {
        getRegistration: vi.fn(async () => ready(null)),
        register: vi.fn(async () => registration),
        ready: Promise.resolve(registration),
      },
    });
    const failing = vi.fn(async (_body: PushSaveBody) => { throw new Error("offline"); });
    const current = subscription([9, 9, 9]);
    const root = ready(current);
    (navigator.serviceWorker as unknown as { getRegistration: () => Promise<unknown> }).getRegistration = vi.fn(async () => root);
    await expect(refreshSubscription(view("AQID", await endpointId(ENDPOINT)), failing)).rejects.toThrow("offline");
    expect(pushRefreshPending()).toBe(true);

    // Next start: no subscription in the browser, the server still knows the old endpoint.
    (navigator.serviceWorker as unknown as { getRegistration: () => Promise<unknown> }).getRegistration = vi.fn(async () => ready(null));
    const save = vi.fn(async (_body: PushSaveBody) => undefined);
    await refreshSubscription(view("AQID", await endpointId(ENDPOINT)), save);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ previousEndpoint: ENDPOINT }));
    expect(pushRefreshPending()).toBe(false);
  });

  it("forgets an unfinished refresh whose old endpoint the server no longer has", async () => {
    localStorage.setItem("stremio-offline-push-refresh", ENDPOINT);
    const registration = ready(null);
    browser({
      serviceWorker: {
        getRegistration: vi.fn(async () => registration),
        register: vi.fn(async () => registration),
        ready: Promise.resolve(registration),
      },
    });
    const save = vi.fn(async (_body: PushSaveBody) => undefined);
    await refreshSubscription(view("AQID"), save);
    expect(save).not.toHaveBeenCalled();
    expect(registration.pushManager.subscribe).not.toHaveBeenCalled();
    expect(pushRefreshPending()).toBe(false);
  });
});

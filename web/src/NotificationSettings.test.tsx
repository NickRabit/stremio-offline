import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { NotificationChannelSettings, NotificationSettings } from "./NotificationSettings";
import { en } from "./i18n/en";
import { setLocale } from "./i18n";
import type {
  NotificationAdminView,
  NotificationDestination,
  NotificationKind,
  NotificationSettingsView,
} from "./types";

const clipboard = vi.hoisted(() => ({
  copyText: vi.fn((_text: string) => Promise.resolve()),
}));

vi.mock("./clipboard", () => ({ copyText: clipboard.copyText }));
const push = vi.hoisted(() => ({
  pushSupport: vi.fn((): "supported" | "unsupported" | "homeScreen" | "desktopApp" => "supported"),
  currentSubscription: vi.fn(async () => null as PushSubscription | null),
  endpointId: vi.fn(async (endpoint: string) => `id:${endpoint}`),
  subscribeThisBrowser: vi.fn(),
  unsubscribeThisBrowser: vi.fn(async () => null as string | null),
}));
vi.mock("./push-subscription", () => ({
  pushSupport: push.pushSupport,
  currentSubscription: push.currentSubscription,
  endpointId: push.endpointId,
  subscribeThisBrowser: push.subscribeThisBrowser,
  unsubscribeThisBrowser: push.unsubscribeThisBrowser,
}));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const defaultEvents = (): Record<NotificationKind, boolean> => ({
  "episode.released": false,
  "episode.downloaded": false,
  "download.completed": false,
  "download.failed": false,
  "follow.attention": false,
  "queue.finished": false,
  "queue.halted": false,
  "backup.failed": false,
  "queue.resumed": false,
  "security.admins": false,
  "security.twoFactorWeakened": false,
  "security.adminSignIn": false,
  "security.passwordEnvReset": false,
  "security.signInBan": false,
  "security.signInBurst": false,
  "security.newAdminAddress": false,
});

const accountView = (over: Partial<NotificationSettingsView> = {}): NotificationSettingsView => ({
  available: true,
  prefs: { events: defaultEvents(), allAccounts: false, quiet: null },
  destinations: [],
  channels: { ntfy: true, push: false },
  vapidPublicKey: null,
  admin: false,
  ...over,
});

const destination = (over: Partial<NotificationDestination> = {}): NotificationDestination => ({
  id: "ntfy/1",
  kind: "ntfy",
  detail: "titles",
  disabledReason: null,
  createdAt: "2026-11-30T10:00:00.000Z",
  topic: "private-topic",
  subscribeUrl: "https://ntfy.sh/private-topic",
  ...over,
});

const pushDestination = (over: Partial<NotificationDestination> = {}): NotificationDestination => ({
  id: "push/1",
  kind: "push",
  detail: "titles",
  disabledReason: null,
  createdAt: "2026-11-30T10:00:00.000Z",
  topic: null,
  endpointId: `id:browser-endpoint`,
  ...over,
});

const adminView = (over: Partial<NotificationAdminView> = {}): NotificationAdminView => ({
  available: true,
  ntfy: { enabled: false, server: "https://ntfy.sh", allowLan: false, tokenSet: false },
  push: { enabled: true },
  ...over,
});

type Call = { url: string; method: string; body?: string };

const installFetch = (initialAccount = accountView(), initialAdmin = adminView()) => {
  const state = {
    account: initialAccount,
    admin: initialAdmin,
    testOk: true,
    failSettingsPatch: false,
    disableOnFailedTest: false,
  };
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    const method = init.method ?? "GET";
    const body = typeof init.body === "string" ? init.body : undefined;
    calls.push({ url, method, body });

    if (url === "/api/notifications/settings") {
      if (method === "PATCH" && state.failSettingsPatch) {
        state.failSettingsPatch = false;
        return json({ error: "The settings could not be saved.", messageKey: "err.invalidRequest" }, 500);
      }
      if (method === "PATCH") {
        const patch = JSON.parse(body ?? "{}") as {
          events?: Partial<Record<NotificationKind, boolean>>;
          allAccounts?: boolean;
          quiet?: { from: string; to: string } | null;
        };
        state.account = {
          ...state.account,
          prefs: {
            ...state.account.prefs,
            events: patch.events ? { ...state.account.prefs.events, ...patch.events } : state.account.prefs.events,
            allAccounts: patch.allAccounts ?? state.account.prefs.allAccounts,
            quiet: patch.quiet === undefined ? state.account.prefs.quiet : patch.quiet,
          },
        };
      }
      return json(state.account);
    }
    if (url === "/api/notifications/ntfy") {
      const next = destination();
      state.account = { ...state.account, destinations: [next] };
      return json(state.account);
    }
    if (url === "/api/notifications/push") {
      state.account = {
        ...state.account,
        destinations: method === "DELETE" ? [] : [pushDestination()],
      };
      return json(state.account);
    }
    if (url === "/api/notifications/destinations/ntfy%2F1") {
      if (method === "DELETE") {
        state.account = { ...state.account, destinations: [] };
      } else {
        const patch = JSON.parse(body ?? "{}") as { detail: NotificationDestination["detail"] };
        state.account = {
          ...state.account,
          destinations: state.account.destinations.map((item) => item.id === "ntfy/1" ? { ...item, detail: patch.detail } : item),
        };
      }
      return json(state.account);
    }
    if (url === "/api/notifications/destinations/ntfy%2F1/test") {
      if (!state.testOk && state.disableOnFailedTest) {
        state.account = {
          ...state.account,
          destinations: state.account.destinations.map((item) => ({ ...item, disabledReason: "unauthorized" })),
        };
      }
      return json({ ok: state.testOk });
    }
    if (url === "/api/notifications/admin") {
      if (method === "PATCH") {
        const patch = JSON.parse(body ?? "{}") as {
          ntfy?: Partial<NotificationAdminView["ntfy"]> & { token?: string; expectedOrigin?: string };
          push?: NotificationAdminView["push"];
        };
        if (patch.ntfy?.expectedOrigin !== undefined && patch.ntfy.expectedOrigin !== new URL(state.admin.ntfy.server).origin) {
          return json({ error: "The ntfy server was changed in the meantime.", messageKey: "err.ntfyServerChanged" }, 409);
        }
        if (patch.ntfy) delete patch.ntfy.expectedOrigin;
        const tokenSet = patch.ntfy?.token === undefined ? state.admin.ntfy.tokenSet : patch.ntfy.token !== "";
        state.admin = {
          ...state.admin,
          ntfy: {
            ...state.admin.ntfy,
            ...patch.ntfy,
            tokenSet,
          },
          push: patch.push ?? state.admin.push,
        };
      }
      return json(state.admin);
    }
    return json({});
  });
  vi.stubGlobal("fetch", fetchMock);
  return { calls, state, fetchMock };
};

let root: Root;
let host: HTMLDivElement;
const onNotify = vi.fn();
const onError = vi.fn();

const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

const renderAccount = async (view = accountView()) => {
  installFetch(view);
  await act(async () => {
    root.render(<NotificationSettings onNotify={onNotify} onError={onError}/>);
    await flush();
  });
};

const renderAdmin = async (view = adminView()) => {
  installFetch(accountView(), view);
  await act(async () => {
    root.render(<NotificationChannelSettings onNotify={onNotify} onError={onError}/>);
    await flush();
  });
};

const byAria = <T extends HTMLElement>(label: string) =>
  host.querySelector<T>(`[aria-label="${label}"]`)!;

const writes = () => {
  const mock = vi.mocked(fetch);
  return mock.mock.calls
    .map(([input, init]) => ({
      url: String(input),
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? init.body : undefined,
    }))
    .filter((call) => call.method !== "GET");
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  clipboard.copyText.mockClear();
  onNotify.mockReset();
  onError.mockReset();
  push.pushSupport.mockReturnValue("supported");
  push.currentSubscription.mockResolvedValue(null);
  push.endpointId.mockImplementation(async (endpoint: string) => `id:${endpoint}`);
  push.subscribeThisBrowser.mockReset();
  push.unsubscribeThisBrowser.mockReset();
  push.unsubscribeThisBrowser.mockResolvedValue("browser-endpoint");
  vi.stubGlobal("Notification", { permission: "default" });
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("NotificationSettings", () => {
  it("shows only the unavailable notice", async () => {
    await renderAccount({ ...accountView(), available: false });
    expect(host.querySelector(".notice")?.textContent).toBe(en["err.notificationsUnavailable"]);
    expect(host.querySelector("fieldset")).toBeNull();
    expect(host.querySelector(".credentials-status")).toBeNull();
    expect(host.querySelector("h3")).toBeNull();
  });

  it("keeps events and quiet hours when no channel is available", async () => {
    await renderAccount(accountView({ channels: { ntfy: false, push: false } }));
    expect(host.textContent).toContain(en["notifySettings.noChannel"]);
    expect(host.querySelector(".notification-events")).not.toBeNull();
    expect(byAria<HTMLSelectElement>(en["notifySettings.quiet"])).not.toBeNull();
    expect(host.querySelector("h3")).toBeNull();
  });

  it("saves only a changed event", async () => {
    await renderAccount();
    const checkbox = byAria<HTMLInputElement>(en["notifySettings.event.episodeReleased"]);
    await act(async () => {
      checkbox.click();
      await flush();
    });
    expect(writes()).toEqual([{
      url: "/api/notifications/settings",
      method: "PATCH",
      body: JSON.stringify({ events: { "episode.released": true } }),
    }]);
  });

  it("saves both queue states from the administrator checkbox", async () => {
    await renderAccount(accountView({ admin: true }));
    const checkbox = byAria<HTMLInputElement>(en["notifySettings.event.queueHalted"]);
    expect(checkbox).not.toBeNull();
    expect(byAria<HTMLInputElement>(en["notifySettings.allAccounts"])).not.toBeNull();
    await act(async () => {
      checkbox.click();
      await flush();
    });
    expect(JSON.parse(writes()[0].body!)).toEqual({
      events: { "queue.halted": true, "queue.resumed": true },
    });
  });

  it("saves each administrator sign-in alert independently", async () => {
    const events = defaultEvents();
    events["security.signInBan"] = true;
    events["security.signInBurst"] = true;
    events["security.newAdminAddress"] = true;
    await renderAccount(accountView({
      admin: true,
      prefs: { events, allAccounts: false, quiet: null },
    }));
    const kinds = [
      ["security.signInBan", "signInBan"],
      ["security.signInBurst", "signInBurst"],
      ["security.newAdminAddress", "newAdminAddress"],
    ] as const;
    for (const [kind, key] of kinds) {
      const checkbox = byAria<HTMLInputElement>(en[`notifySettings.event.${key}`]);
      expect(checkbox.checked).toBe(true);
      await act(async () => {
        checkbox.click();
        await flush();
      });
      expect(JSON.parse(writes().at(-1)!.body!)).toEqual({ events: { [kind]: false } });
    }
  });

  it("shows administrator security alerts as always on, with nothing to save", async () => {
    await renderAccount(accountView({ admin: true }));
    const checkbox = byAria<HTMLInputElement>(en["notifySettings.event.security"]);
    expect(checkbox).not.toBeNull();
    expect(checkbox.checked).toBe(true);
    expect(checkbox.disabled).toBe(true);
    expect(document.body.textContent).toContain(en["notifySettings.securityHint"]);
    await act(async () => {
      checkbox.click();
      await flush();
    });
    expect(writes()).toEqual([]);
  });

  it("hides administrator-only preferences from an ordinary account", async () => {
    await renderAccount();
    expect(byAria(en["notifySettings.event.security"])).toBeNull();
    expect(byAria(en["notifySettings.event.queueHalted"])).toBeNull();
    expect(byAria(en["notifySettings.event.signInBan"])).toBeNull();
    expect(byAria(en["notifySettings.event.signInBurst"])).toBeNull();
    expect(byAria(en["notifySettings.event.newAdminAddress"])).toBeNull();
    expect(byAria(en["notifySettings.allAccounts"])).toBeNull();
  });

  it("turns quiet hours on with defaults and off with null", async () => {
    await renderAccount();
    const select = byAria<HTMLSelectElement>(en["notifySettings.quiet"]);
    await act(async () => {
      select.value = "on";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await flush();
    });
    expect(JSON.parse(writes()[0].body!)).toEqual({ quiet: { from: "22:00", to: "07:00" } });
    expect(byAria<HTMLInputElement>(en["notifySettings.quietFrom"]).value).toBe("22:00");
    expect(byAria<HTMLInputElement>(en["notifySettings.quietTo"]).value).toBe("07:00");

    await act(async () => {
      select.value = "off";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await flush();
    });
    expect(JSON.parse(writes()[1].body!)).toEqual({ quiet: null });
  });

  it("sets up ntfy, shows the address, and copies it", async () => {
    await renderAccount();
    const setup = [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === en["notifySettings.ntfySetUp"])!;
    await act(async () => {
      setup.click();
      await flush();
    });
    expect(writes()).toEqual([{
      url: "/api/notifications/ntfy",
      method: "POST",
      body: "{}",
    }]);
    expect(host.textContent).toContain("https://ntfy.sh/private-topic");
    const copy = [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === en["common.copy"])!;
    await act(async () => {
      copy.click();
      await flush();
    });
    expect(clipboard.copyText).toHaveBeenCalledWith("https://ntfy.sh/private-topic");
    expect(onNotify).toHaveBeenCalledWith(en["notifySettings.copied"]);
  });

  it("changes destination detail", async () => {
    await renderAccount(accountView({ destinations: [destination()] }));
    const select = byAria<HTMLSelectElement>(en["notifySettings.detail"]);
    await act(async () => {
      select.value = "plain";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      await flush();
    });
    expect(writes()).toEqual([{
      url: "/api/notifications/destinations/ntfy%2F1",
      method: "PATCH",
      body: JSON.stringify({ detail: "plain" }),
    }]);
  });

  it("reports both test outcomes", async () => {
    const installed = installFetch(accountView({ destinations: [destination()] }));
    await act(async () => {
      root.render(<NotificationSettings onNotify={onNotify} onError={onError}/>);
      await flush();
    });
    const test = () => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === en["notifySettings.test"])!;

    await act(async () => {
      test().click();
      await flush();
    });
    expect(onNotify).toHaveBeenLastCalledWith(en["notifySettings.testSent"]);

    installed.state.testOk = false;
    await act(async () => {
      test().click();
      await flush();
    });
    expect(onNotify).toHaveBeenLastCalledWith(en["notifySettings.testFailed"]);
  });

  it("restores the confirmed quiet time after a failed save and builds the next save from it", async () => {
    const installed = installFetch(accountView({
      prefs: { events: defaultEvents(), allAccounts: false, quiet: { from: "22:00", to: "07:00" } },
    }));
    await act(async () => {
      root.render(<NotificationSettings onNotify={onNotify} onError={onError}/>);
      await flush();
    });
    const from = () => byAria<HTMLInputElement>(en["notifySettings.quietFrom"]);
    const to = () => byAria<HTMLInputElement>(en["notifySettings.quietTo"]);
    const type = async (input: HTMLInputElement, value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        await flush();
        await flush();
      });
    };

    installed.state.failSettingsPatch = true;
    await type(from(), "23:00");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(from().value).toBe("22:00");

    await type(from(), "");
    expect(from().value).toBe("22:00");
    expect(writes()).toHaveLength(1);

    await type(to(), "06:00");
    expect(JSON.parse(writes()[1]!.body!)).toEqual({ quiet: { from: "22:00", to: "06:00" } });
    expect(from().value).toBe("22:00");
    expect(to().value).toBe("06:00");
  });

  it("shows the destination as switched off right after a refused test, and active after a passing failure", async () => {
    const installed = installFetch(accountView({ destinations: [destination()] }));
    await act(async () => {
      root.render(<NotificationSettings onNotify={onNotify} onError={onError}/>);
      await flush();
    });
    const test = () => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === en["notifySettings.test"])!;

    installed.state.testOk = false;
    await act(async () => {
      test().click();
      await flush();
      await flush();
    });
    expect(onNotify).toHaveBeenLastCalledWith(en["notifySettings.testFailed"]);
    expect(host.textContent).not.toContain(en["notifySettings.disabled"]);

    installed.state.disableOnFailedTest = true;
    await act(async () => {
      test().click();
      await flush();
      await flush();
    });
    expect(host.textContent).toContain(en["notifySettings.disabled"]);
  });

  it("asks before regenerating or removing and does nothing when declined", async () => {
    await renderAccount(accountView({ destinations: [destination()] }));
    const confirmMock = vi.fn(() => false);
    vi.stubGlobal("confirm", confirmMock);
    const button = (label: string) => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((candidate) => candidate.textContent?.trim() === label)!;

    await act(async () => {
      button(en["notifySettings.regenerate"]).click();
      button(en["common.remove"]).click();
      await flush();
    });
    expect(confirmMock).toHaveBeenNthCalledWith(1, en["notifySettings.regenerateConfirm"]);
    expect(confirmMock).toHaveBeenNthCalledWith(2, en["notifySettings.removeConfirm"]);
    expect(writes()).toEqual([]);
  });

  it("shows a disabled destination notice", async () => {
    await renderAccount(accountView({ destinations: [destination({ disabledReason: "gone" })] }));
    expect(host.querySelector(".notice")?.textContent).toBe(en["notifySettings.disabled"]);
  });

  it("hides the browser block in the desktop app", async () => {
    push.pushSupport.mockReturnValue("desktopApp");
    await renderAccount(accountView({
      channels: { ntfy: false, push: true },
      vapidPublicKey: "vapid-public",
    }));
    expect(host.textContent).not.toContain(en["notifySettings.browserTitle"]);
  });

  it("turns browser notifications on and saves the subscription", async () => {
    const subscription = {
      endpoint: "browser-endpoint",
      toJSON: () => ({ keys: { p256dh: "browser-key", auth: "browser-auth" } }),
    } as unknown as PushSubscription;
    push.subscribeThisBrowser.mockResolvedValue(subscription);
    await renderAccount(accountView({
      channels: { ntfy: false, push: true },
      vapidPublicKey: "vapid-public",
    }));
    const turnOn = [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === en["notifySettings.browserOn"])!;
    await act(async () => {
      turnOn.click();
      await flush();
      await flush();
    });
    expect(push.subscribeThisBrowser).toHaveBeenCalledWith("vapid-public");
    expect(writes()).toContainEqual({
      url: "/api/notifications/push",
      method: "POST",
      body: JSON.stringify({
        endpoint: "browser-endpoint",
        keys: { p256dh: "browser-key", auth: "browser-auth" },
      }),
    });
  });

  it("turns browser notifications off on the server and in the browser", async () => {
    push.currentSubscription.mockResolvedValue({
      endpoint: "browser-endpoint",
      options: { applicationServerKey: new Uint8Array([1]) },
    } as unknown as PushSubscription);
    await renderAccount(accountView({
      channels: { ntfy: false, push: true },
      vapidPublicKey: "vapid-public",
      destinations: [pushDestination()],
    }));
    const turnOff = [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === en["notifySettings.browserOff"])!;
    await act(async () => {
      turnOff.click();
      await flush();
      await flush();
    });
    expect(writes()).toContainEqual({
      url: "/api/notifications/push",
      method: "DELETE",
      body: JSON.stringify({ endpoint: "browser-endpoint" }),
    });
    expect(push.unsubscribeThisBrowser).toHaveBeenCalledTimes(1);
  });

  it("keeps the browser's row when neither the server nor the browser let go of it", async () => {
    push.currentSubscription.mockResolvedValue({
      endpoint: "browser-endpoint",
      options: { applicationServerKey: new Uint8Array([1]) },
    } as unknown as PushSubscription);
    push.unsubscribeThisBrowser.mockRejectedValue(new Error("no"));
    await renderAccount(accountView({
      channels: { ntfy: false, push: true },
      vapidPublicKey: "vapid-public",
      destinations: [pushDestination()],
    }));
    const answering = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation(async (input, init) => init?.method === "DELETE"
      ? new Response(JSON.stringify({ error: "offline" }), { status: 502, headers: { "content-type": "application/json" } })
      : answering(input, init));
    const turnOff = () => [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === en["notifySettings.browserOff"]);
    await act(async () => { turnOff()!.click(); await flush(); await flush(); });
    expect(turnOff()).toBeDefined();
    expect(turnOff()!.disabled).toBe(false);
  });

  it("explains a blocked browser permission", async () => {
    vi.stubGlobal("Notification", { permission: "denied" });
    await renderAccount(accountView({
      channels: { ntfy: false, push: true },
      vapidPublicKey: "vapid-public",
    }));
    expect(host.textContent).toContain(en["notifySettings.browserBlocked"]);
    expect(host.textContent).not.toContain(en["notifySettings.browserOn"]);
  });
});

describe("NotificationChannelSettings", () => {
  it("switches browser push independently and places it before ntfy", async () => {
    await renderAdmin();
    const pushSelect = byAria<HTMLSelectElement>(en["notifyAdmin.push"]);
    const ntfySelect = byAria<HTMLSelectElement>(en["notifyAdmin.enabled"]);
    expect(pushSelect.compareDocumentPosition(ntfySelect) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await act(async () => {
      pushSelect.value = "off";
      pushSelect.dispatchEvent(new Event("change", { bubbles: true }));
      await flush();
    });
    expect(JSON.parse(writes()[0]!.body!)).toEqual({ push: { enabled: false } });
    expect(byAria<HTMLSelectElement>(en["notifyAdmin.push"]).value).toBe("off");
  });

  it("binds a token to the server this tab showed and reloads when another tab moved it", async () => {
    const installed = installFetch(accountView(), adminView({
      ntfy: { enabled: true, server: "https://a.example/ntfy", allowLan: false, tokenSet: false },
    }));
    await act(async () => {
      root.render(<NotificationChannelSettings onNotify={onNotify} onError={onError}/>);
      await flush();
    });
    // Another tab moves the channel to B and stores B's own token.
    installed.state.admin = adminView({ ntfy: { enabled: true, server: "https://b.example", allowLan: false, tokenSet: true } });

    const token = byAria<HTMLInputElement>(en["notifyAdmin.token"]);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(token, "token-for-a");
      token.dispatchEvent(new Event("input", { bubbles: true }));
      token.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const save = token.closest(".credentials-row")!.querySelector<HTMLButtonElement>("button.primary")!;
    await act(async () => {
      save.click();
      await flush();
      await flush();
      await flush();
    });

    expect(JSON.parse(writes()[0]!.body!)).toEqual({ ntfy: { token: "token-for-a", expectedOrigin: "https://a.example" } });
    expect(onError).toHaveBeenCalledTimes(1);
    expect((onError.mock.calls[0]![0] as { messageKey?: string }).messageKey).toBe("err.ntfyServerChanged");
    expect(installed.state.admin.ntfy).toEqual({ enabled: true, server: "https://b.example", allowLan: false, tokenSet: true });
    expect(byAria<HTMLInputElement>(en["notifyAdmin.server"]).value).toBe("https://b.example");
    expect(host.textContent).toContain(en["notifyAdmin.tokenStored"]);
    expect(token.value).toBe("");
    expect(save.disabled).toBe(true);
    await act(async () => { save.click(); await flush(); });
    expect(writes()).toHaveLength(1);
  });

  it("discards a token typed before a move to another server in the same tab", async () => {
    await renderAdmin();
    const token = byAria<HTMLInputElement>(en["notifyAdmin.token"]);
    const server = byAria<HTMLInputElement>(en["notifyAdmin.server"]);
    await act(async () => {
      for (const [input, value] of [[token, "token-for-original-server"], [server, "https://new.example"]] as const) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
    expect(token.value).toBe("token-for-original-server");
    await act(async () => {
      server.closest(".credentials-row")!.querySelector<HTMLButtonElement>("button.primary")!.click();
      await flush();
    });
    expect(token.value).toBe("");
    const saveToken = token.closest(".credentials-row")!.querySelector<HTMLButtonElement>("button.primary")!;
    expect(saveToken.disabled).toBe(true);
    await act(async () => { saveToken.click(); await flush(); });
    expect(writes().map((call) => JSON.parse(call.body!))).toEqual([{ ntfy: { server: "https://new.example" } }]);
  });

  it("keeps a typed server address through a parent render and a LAN save until its own save", async () => {
    await renderAdmin();
    const server = () => byAria<HTMLInputElement>(en["notifyAdmin.server"]);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(server(), "https://typed.example");
      server().dispatchEvent(new Event("input", { bubbles: true }));
      server().dispatchEvent(new Event("change", { bubbles: true }));
    });

    const reads = () => vi.mocked(fetch).mock.calls.filter(([input, init]) =>
      String(input) === "/api/notifications/admin" && (init?.method ?? "GET") === "GET").length;
    const readsBefore = reads();
    await act(async () => {
      root.render(<NotificationChannelSettings onNotify={onNotify} onError={() => onError()}/>);
      await flush();
    });
    expect(reads()).toBe(readsBefore);
    expect(server().value).toBe("https://typed.example");

    await act(async () => {
      byAria<HTMLInputElement>(en["notifyAdmin.lan"]).click();
      await flush();
    });
    expect(server().value).toBe("https://typed.example");
    expect(writes().map((call) => JSON.parse(call.body!))).toEqual([{ ntfy: { allowLan: true } }]);

    const save = server().closest(".credentials-row")!.querySelector<HTMLButtonElement>("button")!;
    await act(async () => {
      save.click();
      await flush();
    });
    expect(writes().map((call) => JSON.parse(call.body!))).toEqual([
      { ntfy: { allowLan: true } },
      { ntfy: { server: "https://typed.example" } },
    ]);
    expect(server().value).toBe("https://typed.example");
    expect(onNotify).toHaveBeenCalledWith(en["settings.saved"]);
  });
  it("saves enabled, server, and LAN changes", async () => {
    await renderAdmin();
    const enabled = byAria<HTMLSelectElement>(en["notifyAdmin.enabled"]);
    await act(async () => {
      enabled.value = "on";
      enabled.dispatchEvent(new Event("change", { bubbles: true }));
      await flush();
    });

    const server = byAria<HTMLInputElement>(en["notifyAdmin.server"]);
    const serverRow = server.closest(".credentials-row")!;
    const save = serverRow.querySelector<HTMLButtonElement>("button")!;
    expect(save.disabled).toBe(true);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(server, "https://notify.example");
      server.dispatchEvent(new Event("input", { bubbles: true }));
      server.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(save.disabled).toBe(false);
    await act(async () => {
      save.click();
      await flush();
    });

    await act(async () => {
      byAria<HTMLInputElement>(en["notifyAdmin.lan"]).click();
      await flush();
    });
    expect(writes().map((call) => JSON.parse(call.body!))).toEqual([
      { ntfy: { enabled: true } },
      { ntfy: { server: "https://notify.example" } },
      { ntfy: { allowLan: true } },
    ]);
  });

  it("clears a saved token and removes it only after confirmation", async () => {
    await renderAdmin();
    const token = byAria<HTMLInputElement>(en["notifyAdmin.token"]);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(token, "very-secret-token");
      token.dispatchEvent(new Event("input", { bubbles: true }));
      token.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const tokenRow = token.closest(".credentials-row")!;
    const save = tokenRow.querySelector<HTMLButtonElement>(".primary")!;
    await act(async () => {
      save.click();
      await flush();
    });
    expect((byAria<HTMLInputElement>(en["notifyAdmin.token"])).value).toBe("");
    expect(host.innerHTML).not.toContain("very-secret-token");
    expect(host.textContent).toContain(en["notifyAdmin.tokenStored"]);

    const confirmMock = vi.fn(() => true);
    vi.stubGlobal("confirm", confirmMock);
    const remove = tokenRow.querySelector<HTMLButtonElement>(".danger")!;
    await act(async () => {
      remove.click();
      await flush();
    });
    expect(confirmMock).toHaveBeenCalledWith(en["notifyAdmin.tokenRemoveConfirm"]);
    expect(JSON.parse(writes()[0].body!)).toEqual({ ntfy: { token: "very-secret-token", expectedOrigin: "https://ntfy.sh" } });
    expect(JSON.parse(writes()[1].body!)).toEqual({ ntfy: { token: "", expectedOrigin: "https://ntfy.sh" } });
    expect(host.textContent).toContain(en["notifyAdmin.tokenMissing"]);
  });

  it("renders nothing in restricted mode", async () => {
    installFetch();
    await act(async () => {
      root.render(<>
        <NotificationSettings restricted onNotify={onNotify} onError={onError}/>
        <NotificationChannelSettings restricted onNotify={onNotify} onError={onError}/>
      </>);
      await flush();
    });
    expect(host.innerHTML).toBe("");
    expect(fetch).not.toHaveBeenCalled();
  });
});

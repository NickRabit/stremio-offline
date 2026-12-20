import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api } from "./api";
import { AccountDevices, linkPushAfterSignIn, UserDevicesDialog } from "./DeviceList";
import * as push from "./push-subscription";
import { setLocale } from "./i18n";
import { markSignedIn, markSignedOut, takeLostSession } from "./signed-out-notice";
import type { Session, SignedInDevice } from "./types";

const NOW = Date.now();
const device = (over: Partial<SignedInDevice>): SignedInDevice => ({
  id: "d1", name: null, customName: null, reportedName: null, description: "Safari · macOS", kind: "browser",
  address: "192.168.1.5", home: true, firstSeenAt: NOW - 86_400_000, lastSeenAt: NOW, active: true, playing: false,
  current: false, expiresAt: NOW + 30 * 86_400_000, ...over,
});

const mine = [
  device({ id: "this", current: true }),
  device({ id: "tv", name: "Obývák", reportedName: "Obývák", description: "Android TV app", kind: "tv", playing: true }),
  device({ id: "old", description: "Chrome · Windows", address: "203.0.113.9", home: false, active: false, lastSeenAt: NOW - 3 * 86_400_000 }),
];

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  // jsdom lays nothing out and has no scrollIntoView; the section asks for it after a sign-out.
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const flush = async () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const rows = () => [...host.querySelectorAll<HTMLLIElement>(".device-row")];
const row = (id: string) => host.querySelector<HTMLLIElement>(`.device-row[data-device="${id}"]`)!;
const button = (scope: ParentNode, text: string) =>
  [...scope.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === text);
const click = async (element: Element | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => { (element as HTMLElement).click(); });
  await flush();
};
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const session = (over: Partial<Session> = {}): Session => ({ id: "usr_1", username: "owner", role: "user", ...over });

describe("AccountDevices", () => {
  it("lists this device first, names the app in the reader's language and offers no sign-out for itself", async () => {
    vi.spyOn(api, "devices").mockResolvedValue({ devices: mine, persistent: true });
    await act(async () => { root.render(<AccountDevices session={session()} onNotify={() => undefined} onError={() => undefined}/>); });
    await flush();
    expect(rows().map((element) => element.dataset.device)).toEqual(["this", "tv", "old"]);
    expect(row("this").textContent).toContain("This device");
    expect(button(row("this"), "Sign out")).toBeUndefined();
    expect(row("tv").querySelector("strong")!.textContent).toBe("Obývák");
    expect(row("tv").textContent).toContain("Android TV app");
    expect(row("tv").textContent).toContain("Playing");
    expect(row("old").textContent).toContain("away from home 203.0.113.9");
    expect(row("old").textContent).toContain("3 days ago");
  });

  it("shows a remembered account as inactive and offers Remove instead of Sign out", async () => {
    vi.spyOn(api, "devices").mockResolvedValue({
      devices: [
        device({ id: "this", current: true }),
        device({ id: "remembered", description: "Android TV app", kind: "tv", active: false, remembered: true }),
      ],
      persistent: true,
    });
    await act(async () => { root.render(<AccountDevices session={session()} onNotify={() => undefined} onError={() => undefined}/>); });
    await flush();

    expect(row("remembered").textContent).toContain("Remembered, not active");
    expect(button(row("remembered"), "Remove")).toBeTruthy();
    expect(button(row("remembered"), "Sign out")).toBeUndefined();
  });

  it("tells two devices of one name apart by when each first came, in the list and the confirmation", async () => {
    const twins = [
      device({ id: "this", current: true, description: "Chrome · Windows", firstSeenAt: Date.UTC(2026, 8, 3, 10) }),
      device({ id: "twin", description: "Chrome · Windows", firstSeenAt: Date.UTC(2026, 11, 12, 18) }),
      device({ id: "tv", description: "Android TV app", kind: "tv" }),
    ];
    vi.spyOn(api, "devices").mockResolvedValue({ devices: twins, persistent: true });
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    await act(async () => { root.render(<AccountDevices session={session()} onNotify={() => undefined} onError={() => undefined}/>); });
    await flush();
    expect(row("this").textContent).toContain("first seen");
    expect(row("twin").textContent).toContain("first seen");
    expect(row("tv").textContent).not.toContain("first seen");
    await click(button(row("twin"), "Sign out"));
    expect(String((confirm.mock.calls[0] as unknown[])[0])).toContain("first seen");
  });

  it("shows a list that could not be loaded as a failure with a retry, not as loading", async () => {
    const load = vi.spyOn(api, "devices")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ devices: mine, persistent: false });
    const onError = vi.fn();
    await act(async () => { root.render(<AccountDevices session={session()} onNotify={() => undefined} onError={onError}/>); });
    await flush();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain("The device list could not be loaded.");
    expect(host.textContent).not.toContain("Loading");
    await click(button(host, "Try again"));
    expect(load).toHaveBeenCalledTimes(2);
    expect(rows()).toHaveLength(3);
    expect(host.textContent).toContain("only until it restarts");
  });

  it("ignores a list read that answers after a newer one, so a signed-out device stays gone", async () => {
    let answerStale!: (list: { devices: SignedInDevice[]; persistent: boolean }) => void;
    vi.spyOn(api, "devices")
      .mockResolvedValueOnce({ devices: mine, persistent: true })
      .mockImplementationOnce(() => new Promise((done) => { answerStale = done; }))
      .mockResolvedValueOnce({ devices: mine.filter((entry) => entry.id !== "tv"), persistent: true });
    vi.spyOn(api, "signOutDevice").mockResolvedValue();
    vi.stubGlobal("confirm", () => true);
    await act(async () => { root.render(<AccountDevices session={session()} onNotify={() => undefined} onError={() => undefined}/>); });
    await flush();
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await click(button(row("tv"), "Sign out"));
    expect(rows().map((element) => element.dataset.device)).toEqual(["this", "old"]);
    await act(async () => { answerStale({ devices: mine, persistent: true }); });
    await flush();
    expect(rows().map((element) => element.dataset.device)).toEqual(["this", "old"]);
  });

  it("reads the list again when the page comes back to the foreground", async () => {
    const load = vi.spyOn(api, "devices").mockResolvedValue({ devices: mine, persistent: true });
    await act(async () => { root.render(<AccountDevices session={session()} onNotify={() => undefined} onError={() => undefined}/>); });
    await flush();
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("signs one device out after a confirmation and reads the list again", async () => {
    const load = vi.spyOn(api, "devices")
      .mockResolvedValueOnce({ devices: mine, persistent: true })
      .mockResolvedValueOnce({ devices: mine.filter((entry) => entry.id !== "tv"), persistent: true });
    const signOut = vi.spyOn(api, "signOutDevice").mockResolvedValue();
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const notices: string[] = [];
    await act(async () => { root.render(<AccountDevices session={session()} onNotify={(message) => notices.push(message)} onError={() => undefined}/>); });
    await flush();
    await click(button(row("tv"), "Sign out"));
    expect(confirm).toHaveBeenCalledWith("Sign out “Obývák”? It will have to sign in again.");
    expect(signOut).toHaveBeenCalledWith("tv");
    expect(load).toHaveBeenCalledTimes(2);
    expect(rows().map((element) => element.dataset.device)).toEqual(["this", "old"]);
    expect(notices).toEqual(["“Obývák” was signed out."]);
  });

  it("asks for the password and the code before signing the other devices out", async () => {
    vi.spyOn(api, "devices").mockResolvedValue({ devices: mine, persistent: true });
    const others = vi.spyOn(api, "signOutOtherDevices").mockResolvedValue();
    await act(async () => { root.render(<AccountDevices session={session({ twoFactor: true })} onNotify={() => undefined} onError={() => undefined}/>); });
    await flush();
    await click(button(host, "Sign out other devices"));
    const dialog = host.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(dialog.textContent).toContain("This device stays signed in");
    expect(dialog.textContent).toContain("Stremio addon link stops working");
    await type(dialog.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, "secret");
    const code = [...dialog.querySelectorAll<HTMLInputElement>("input")].find((input) => input.autocomplete === "one-time-code")!;
    await type(code, "123 456");
    await act(async () => { dialog.querySelector("form")!.requestSubmit(); });
    await flush();
    expect(others).toHaveBeenCalledWith({ currentPassword: "secret", code: "123456" });
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    // The list shrinks to this device; the section comes back into view once it has.
    await act(async () => { await new Promise((done) => requestAnimationFrame(() => done(undefined))); });
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("renames a device without pinning its own name, and an empty name gives that name back", async () => {
    vi.spyOn(api, "devices").mockResolvedValue({ devices: mine, persistent: true });
    const rename = vi.spyOn(api, "renameDevice").mockResolvedValue();
    await act(async () => { root.render(<AccountDevices session={session()} onNotify={() => undefined} onError={() => undefined}/>); });
    await flush();
    await click(button(row("tv"), "Rename"));
    const input = host.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("Obývák");
    await type(input, "  ");
    await act(async () => { host.querySelector<HTMLFormElement>('[role="dialog"] form')!.requestSubmit(); });
    await flush();
    expect(rename).toHaveBeenCalledWith("tv", "");
  });
});

describe("UserDevicesDialog", () => {
  it("lets an administrator rename a child's devices and sign the account out everywhere", async () => {
    vi.spyOn(api, "userDevices").mockResolvedValue({ devices: [device({ id: "kid-tv", kind: "tv", description: "Android TV app" })], persistent: true });
    const everywhere = vi.spyOn(api, "signOutUser").mockResolvedValue();
    vi.stubGlobal("confirm", vi.fn(() => true));
    const changed = vi.fn();
    await act(async () => { root.render(<UserDevicesDialog account={{ id: "usr_3", username: "kid", child: true }}
      onClose={() => undefined} onNotify={() => undefined} onError={() => undefined} onChanged={changed}/>); });
    await flush();
    expect(button(row("kid-tv"), "Rename")).toBeTruthy();
    expect(button(row("kid-tv"), "Sign out")).toBeTruthy();
    await click(button(host, "Sign out everywhere"));
    expect(everywhere).toHaveBeenCalledWith("usr_3");
    expect(changed).toHaveBeenCalled();
  });

  it("closes only the rename on Escape, leaving the device list open under it", async () => {
    vi.spyOn(api, "userDevices").mockResolvedValue({ devices: [device({ id: "kid-tv", kind: "tv", description: "Android TV app" })], persistent: true });
    const closed = vi.fn();
    await act(async () => { root.render(<UserDevicesDialog account={{ id: "usr_3", username: "kid", child: true }}
      onClose={closed} onNotify={() => undefined} onError={() => undefined} onChanged={() => undefined}/>); });
    await flush();
    await click(button(row("kid-tv"), "Rename"));
    expect(host.querySelectorAll('[role="dialog"]')).toHaveLength(2);
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(host.querySelectorAll('[role="dialog"]')).toHaveLength(1);
    expect(closed).not.toHaveBeenCalled();
    await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(closed).toHaveBeenCalledTimes(1);
  });

  it("lists the TV addon link with when and where it was last used, with nothing to sign out or rename", async () => {
    vi.spyOn(api, "userDevices").mockResolvedValue({
      devices: [
        device({ id: "phone", description: "Chrome · Android", kind: "phone", active: false, lastSeenAt: NOW - 21 * 3_600_000 }),
        device({ id: "addon", description: "Stremio addon", kind: "addon", address: "203.0.113.9", home: false,
          active: false, playing: true, lastSeenAt: NOW - 2 * 3_600_000, expiresAt: 0 }),
      ],
      persistent: true,
    });
    await act(async () => { root.render(<UserDevicesDialog account={{ id: "usr_3", username: "kid", child: true }}
      onClose={() => undefined} onNotify={() => undefined} onError={() => undefined} onChanged={() => undefined}/>); });
    await flush();
    expect(row("addon").querySelector("strong")!.textContent).toBe("TV add-on link");
    expect(row("addon").textContent).toContain("away from home 203.0.113.9");
    expect(row("addon").textContent).toContain("2 hours ago");
    expect(row("addon").textContent).toContain("Playing");
    expect(row("addon").querySelectorAll("button")).toHaveLength(0);
    expect(button(row("phone"), "Sign out")).toBeTruthy();
  });

  it("offers an adult's devices to sign out only", async () => {
    vi.spyOn(api, "userDevices").mockResolvedValue({ devices: [device({ id: "phone" })], persistent: true });
    await act(async () => { root.render(<UserDevicesDialog account={{ id: "usr_4", username: "adult" }}
      onClose={() => undefined} onNotify={() => undefined} onError={() => undefined} onChanged={() => undefined}/>); });
    await flush();
    expect(button(row("phone"), "Rename")).toBeUndefined();
    expect(button(row("phone"), "Sign out")).toBeTruthy();
    expect(row("phone").textContent).toContain("192.168.1.5");
  });
});

describe("signed-out notice", () => {
  it("tells a session lost from elsewhere apart from one ended here", () => {
    markSignedIn();
    expect(takeLostSession()).toBe(true);
    expect(takeLostSession()).toBe(false);
    markSignedIn();
    markSignedOut();
    expect(takeLostSession()).toBe(false);
  });

  it("is cleared by every sign-out through the API", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))));
    markSignedIn();
    await api.logout(false);
    expect(takeLostSession()).toBe(false);
  });
});

describe("device name header", () => {
  it("rides only on /api/auth/me, percent-encoded, and empty once the name is cleared", async () => {
    localStorage.setItem("device-name", "Televize v obýváku");
    const fetch = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(new Response(JSON.stringify({ id: "usr_1", username: "owner", role: "user" }), { status: 200 })));
    vi.stubGlobal("fetch", fetch);
    await api.me();
    await api.devices().catch(() => undefined);
    const headers = (call: number) => new Headers(fetch.mock.calls[call]![1]!.headers as HeadersInit);
    expect(headers(0).get("x-device-name")).toBe(encodeURIComponent("Televize v obýváku"));
    expect(headers(1).get("x-device-name")).toBeNull();
    localStorage.removeItem("device-name");
    await api.me();
    expect(headers(2).get("x-device-name"), "a cleared name is said, not left out").toBe("");
  });
});

describe("notification link", () => {
  it("names this browser's subscription when the settings are read for it, and only then", async () => {
    const fetch = vi.fn((_input: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(new Response(JSON.stringify({ available: false }), { status: 200 })));
    vi.stubGlobal("fetch", fetch);
    await api.notificationSettings("https://push.example/abc");
    await api.notificationSettings();
    const headers = (call: number) => new Headers(fetch.mock.calls[call]![1]!.headers as HeadersInit);
    expect(headers(0).get("x-push-endpoint")).toBe("https://push.example/abc");
    expect(headers(1).get("x-push-endpoint")).toBeNull();
  });
});

describe("linkPushAfterSignIn", () => {
  it("ties this browser's subscription to the device after a sign-in without a reload", async () => {
    vi.spyOn(push, "pushSupport").mockReturnValue("supported");
    vi.spyOn(push, "currentSubscription").mockResolvedValue({ endpoint: "https://push.example/me" } as PushSubscription);
    const settings = vi.spyOn(api, "notificationSettings").mockResolvedValue({} as never);
    await linkPushAfterSignIn(session());
    expect(settings).toHaveBeenCalledWith("https://push.example/me");
  });

  it("asks nothing for a browser without a subscription or for a child", async () => {
    vi.spyOn(push, "pushSupport").mockReturnValue("supported");
    const subscription = vi.spyOn(push, "currentSubscription").mockResolvedValue(null);
    const settings = vi.spyOn(api, "notificationSettings").mockResolvedValue({} as never);
    await linkPushAfterSignIn(session());
    await linkPushAfterSignIn(session({ child: true }));
    expect(settings).not.toHaveBeenCalled();
    expect(subscription).toHaveBeenCalledTimes(1);
  });
});

it("shows a dated TV report with separate installation and check outcomes", async () => {
  const tvUpdate = {
    installed: "0.7.282", target: "0.7.283", sdk: 31, model: "TPM191E", phase: "confirmation",
    failure: null, check: "unavailable", reportedAt: NOW, attemptedAt: NOW, checkedAt: NOW - 10000,
    installPermission: "blocked",
  } as const;
  vi.spyOn(api, "devices").mockResolvedValue({
    devices: [device({ id: "tv", kind: "tv", tvUpdate }), device({ id: "old", remembered: true, tvUpdate })],
    persistent: true,
  });
  await act(async () => { root.render(<AccountDevices session={session()} onNotify={() => undefined} onError={() => undefined}/>); });
  await flush();
  expect(row("tv").querySelector("summary")?.textContent).toContain("0.7.282 → 0.7.283");
  expect(row("tv").textContent).toContain("Confirm on the TV");
  expect(row("tv").textContent).toContain("Could not reach the server");
  expect(row("tv").textContent).toContain("TPM191E");
  expect(row("old").querySelector("details")).toBeNull();
});

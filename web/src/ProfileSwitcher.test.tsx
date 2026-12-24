import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api, ApiError } from "./api";
import { setLocale } from "./i18n";
import { ProfileSwitcher } from "./ProfileSwitcher";
import type { ProfileEntry, Session } from "./types";

const viewerHooks = vi.hoisted(() => ({
  order: [] as string[],
  changeViewer: vi.fn(async <T,>(change: () => Promise<T>) => {
    const result = await change();
    return result;
  }),
  meIdentity: vi.fn(async () => null),
  currentSubscription: vi.fn(async () => null),
  messages: [] as unknown[],
}));
vi.mock("./push-viewer", () => ({ changeViewer: viewerHooks.changeViewer }));
vi.mock("./push-subscription", () => ({
  meIdentity: viewerHooks.meIdentity,
  currentSubscription: viewerHooks.currentSubscription,
}));

const profiles = (over: Partial<ProfileEntry> = {}): ProfileEntry[] => [
  { id: "usr_a", username: "Alice", unlock: "pin", current: false, ...over },
  { id: "usr_b", username: "Bob", unlock: "password", current: true },
];

let root: Root;
let host: HTMLDivElement;
let profilesMock: ReturnType<typeof vi.spyOn>;
let switchMock: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  profilesMock = vi.spyOn(api, "profiles").mockResolvedValue({ profiles: profiles(), canAdd: false, canSignOut: true, canRemove: true });
  switchMock = vi.spyOn(api, "switchProfile").mockResolvedValue({ username: "Alice", role: "user" });
  viewerHooks.messages.length = 0;
  vi.stubGlobal("BroadcastChannel", class {
    onmessage: ((event: MessageEvent) => void) | null = null;
    constructor(readonly name: string) {}
    postMessage(message: unknown) {
      viewerHooks.order.push("announce");
      viewerHooks.messages.push({ name: this.name, message });
    }
    close() {}
  });
  viewerHooks.order.length = 0;
  viewerHooks.changeViewer.mockReset();
  viewerHooks.changeViewer.mockImplementation(async <T,>(change: () => Promise<T>) => {
    viewerHooks.order.push("changeViewer");
    try {
      return await change();
    } finally {
      await viewerHooks.meIdentity();
    }
  });
  switchMock.mockImplementation(async () => {
    viewerHooks.order.push("switchProfile");
    return { username: "Alice", role: "user" };
  });
  viewerHooks.meIdentity.mockReset();
  viewerHooks.meIdentity.mockImplementation(async () => {
    viewerHooks.order.push("meIdentity");
    return null;
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const flush = async () => {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
};
const mount = async (confirmStop = false, onSignOut?: () => void, preselectId?: string) => {
  const onClose = vi.fn();
  const onSwitched = vi.fn();
  await act(async () => {
    root.render(<ProfileSwitcher onClose={onClose} confirmStop={confirmStop} onSignOut={onSignOut} preselectId={preselectId} onSwitched={onSwitched}/>);
  });
  await flush();
  return { onClose, onSwitched };
};
const button = (text: string) =>
  [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent?.includes(text));
const choose = async (name: string) => {
  const row = [...document.body.querySelectorAll<HTMLButtonElement>(".profile-row")].find((entry) => entry.textContent?.includes(name));
  expect(row, `${name}'s row is selectable`).toBeTruthy();
  await act(async () => { row!.click(); await Promise.resolve(); });
};
const fill = async (value: string, selector = ".profile-pin") => {
  const input = document.body.querySelector<HTMLInputElement>(selector)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("ProfileSwitcher", () => {
  it("offers another try when the accounts could not be read", async () => {
    profilesMock.mockRejectedValueOnce(new Error("offline"));
    await mount();
    const again = [...document.body.querySelectorAll("button")].find((button) => button.textContent === "Try again")!;
    await act(async () => { again.click(); });
    expect(document.body.querySelector("[role=dialog]")!.contains(document.activeElement)).toBe(true);
    expect(document.body.querySelector(".profile-row.current")).not.toBeNull();
    expect(document.body.querySelector(".login-error")).toBeNull();
    expect([...document.body.querySelectorAll("button")].some((button) => button.textContent === "Try again")).toBe(false);
  });

  it("marks the current profile without making it selectable", async () => {
    await mount();

    expect(profilesMock).toHaveBeenCalledTimes(1);
    const current = document.body.querySelector(".profile-row.current");
    expect(current?.getAttribute("aria-current")).toBe("true");
    expect(current?.textContent).toContain("Current");
    expect(current?.tagName).not.toBe("BUTTON");
    expect(document.body.querySelectorAll("button.profile-row")).toHaveLength(1);
  });

  it("says so when there is nobody to switch to, instead of an empty dialog", async () => {
    profilesMock.mockResolvedValue({ profiles: [], canAdd: false, canSignOut: true, canRemove: true });
    await mount();
    expect(document.body.textContent).toContain("No other account is remembered on this device. Add one to switch to it.");

    act(() => root.unmount());
    root = createRoot(host);
    profilesMock.mockResolvedValue({ profiles: [{ id: "usr_b", username: "Bob", unlock: "password", current: true }], canAdd: false, canSignOut: true, canRemove: true });
    await mount();
    expect(document.body.querySelector(".profile-row.current")?.textContent).toContain("Bob");
    expect(document.body.textContent).toContain("No other account is remembered on this device. Add one to switch to it.");
  });

  it("puts Sign out after the profile list and calls it", async () => {
    const onSignOut = vi.fn();
    await mount(false, onSignOut);
    const action = document.body.querySelector<HTMLButtonElement>(".profile-signout")!;
    expect(action.textContent).toBe("Sign out");
    expect(action.classList.contains("profile-signout")).toBe(true);
    await act(async () => { action.click(); });
    expect(onSignOut).toHaveBeenCalledTimes(1);
  });

  it("offers no Sign out when the server says this account may not leave the device", async () => {
    profilesMock.mockResolvedValue({ profiles: profiles(), canAdd: false, canSignOut: false, canRemove: false });
    await mount(false, vi.fn());
    expect(document.body.querySelector(".profile-signout")).toBeNull();

    act(() => root.unmount());
    root = createRoot(host);
    profilesMock.mockResolvedValue({ profiles: [], canAdd: false, canSignOut: false, canRemove: false });
    await mount(false, vi.fn());
    expect(document.body.querySelector(".profile-signout-main")).toBeNull();
  });

  it("renders no new action without onSignOut", async () => {
    await mount();
    expect(document.body.querySelector(".profile-signout")).toBeNull();
  });

  it("uses Sign out as the main action when there is no switch target", async () => {
    profilesMock.mockResolvedValue({ profiles: [], canAdd: false, canSignOut: true, canRemove: true });
    const onSignOut = vi.fn();
    await mount(false, onSignOut);
    const action = document.body.querySelector<HTMLButtonElement>(".profile-signout-main")!;
    expect(action.textContent).toBe("Sign out");
    expect(document.body.textContent).toContain("No other account is remembered on this device. Add one to switch to it.");
    await act(async () => { action.click(); });
    expect(onSignOut).toHaveBeenCalledTimes(1);
  });

  it("switches immediately to a profile that needs nothing", async () => {
    profilesMock.mockResolvedValue({ profiles: profiles({ unlock: "none" }), canAdd: false, canSignOut: true, canRemove: true });
    const { onSwitched } = await mount();
    await choose("Alice");
    await flush();

    expect(switchMock).toHaveBeenCalledWith({ id: "usr_a" });
    expect(viewerHooks.order).toEqual(["changeViewer", "switchProfile", "announce", "meIdentity"]);
    expect(viewerHooks.changeViewer).toHaveBeenCalledWith(expect.any(Function), viewerHooks.meIdentity);
    expect(onSwitched).toHaveBeenCalledTimes(1);
    expect(viewerHooks.messages).toContainEqual({ name: "stremio-offline-account", message: { type: "account-changed" } });
  });

  it("opens the PIN field with the required attributes and no auto-submit", async () => {
    await mount();
    await choose("Alice");

    const input = document.body.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(input).toBe(document.activeElement);
    expect(input.inputMode).toBe("numeric");
    expect(input.pattern).toBe("[0-9]*");
    expect(input.autocomplete).toBe("off");
    expect(input.maxLength).toBe(8);
    await fill("2468");
    expect(switchMock).not.toHaveBeenCalled();

    await act(async () => { button("Switch")!.click(); await Promise.resolve(); });
    expect(switchMock).toHaveBeenCalledWith({ id: "usr_a", pin: "2468" });
  });

  it("shows a wrong PIN in the footer, clears the field and refocuses it", async () => {
    switchMock.mockImplementation(async () => {
      viewerHooks.order.push("switchProfile");
      throw new ApiError("Wrong PIN.", 401, undefined, "err.badPin");
    });
    await mount();
    await choose("Alice");
    const input = document.body.querySelector<HTMLInputElement>(".profile-pin")!;
    await fill("1111");
    await act(async () => { button("Switch")!.click(); await flush(); });

    expect(document.body.querySelector(".dialog-foot .login-error")?.textContent).toBe("Wrong PIN.");
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(viewerHooks.messages).toEqual([]);
    expect(viewerHooks.order).toEqual(["changeViewer", "switchProfile", "meIdentity"]);
  });

  it("gives a wrong password its field back after the browser dropped the focus of the disabled one", async () => {
    profilesMock.mockResolvedValue({ profiles: [{ id: "usr_b", username: "Bob", unlock: "password", current: false }], canAdd: false, canSignOut: true, canRemove: true });
    await mount();
    await choose("Bob");
    const input = document.body.querySelector<HTMLInputElement>(".profile-password")!;
    switchMock.mockImplementation(async () => {
      input.blur();
      throw new ApiError("Wrong username or password.", 401, undefined, "err.badCredentials");
    });
    await fill("nope", ".profile-password");
    await act(async () => { button("Switch")!.click(); await flush(); });
    expect(document.body.querySelector(".dialog-foot .login-error")?.textContent).toBe("Wrong password.");
    expect(document.activeElement).toBe(input);
  });

  it("counts a 429 down before enabling the primary button", async () => {
    switchMock.mockRejectedValue(new ApiError("Too many", 429, undefined, "err.tooManyAttempts", { seconds: 2 }));
    await mount();
    await choose("Alice");
    await fill("2468");
    await act(async () => { button("Switch")!.click(); await flush(); });

    expect(document.body.textContent).toContain("Try again in 2 s");
    expect(button("Switch")?.disabled).toBe(true);
    await act(async () => { await new Promise((done) => setTimeout(done, 1100)); });
    expect(document.body.textContent).toContain("Try again in 1 s");
    await act(async () => { await new Promise((done) => setTimeout(done, 1100)); });
    expect(document.body.textContent).not.toContain("Too many failed attempts");
    await fill("2468");
    expect(button("Switch")?.disabled).toBe(false);
  });

  it("forgets a wait when going back, since it belongs to the profile that was refused", async () => {
    switchMock.mockRejectedValue(new ApiError("Too many", 429, undefined, "err.tooManyAttempts", { seconds: 5 }));
    await mount();
    await choose("Alice");
    await fill("2468");
    await act(async () => { button("Switch")!.click(); await flush(); });
    expect(document.body.textContent).toContain("Try again in 5 s");

    await act(async () => { document.body.querySelector<HTMLButtonElement>('[aria-label="Back to profiles"]')!.click(); await flush(); });
    await act(async () => { await new Promise((done) => setTimeout(done, 1100)); });
    expect(document.body.textContent).not.toContain("Try again");

    await choose("Alice");
    await fill("2468");
    expect(button("Switch")?.disabled).toBe(false);
  });

  it("opens a locked PIN directly with the password field and an explanation", async () => {
    profilesMock.mockResolvedValue({ profiles: profiles({ pinLocked: true }), canAdd: false, canSignOut: true, canRemove: true });
    await mount();
    await choose("Alice");

    expect(document.body.querySelector(".profile-pin")).toBeNull();
    expect(document.body.querySelector<HTMLInputElement>(".profile-password")?.autocomplete).toBe("current-password");
    expect(document.body.textContent).toContain("The PIN is locked");
    expect(document.body.textContent).not.toContain("Set a PIN in Settings → Account");
  });

  it("suggests setting a PIN under the password field when switching to a password-only account", async () => {
    profilesMock.mockResolvedValue({ profiles: [
      { id: "usr_a", username: "Alice", unlock: "password", current: false },
      { id: "usr_b", username: "Bob", unlock: "none", current: true },
    ], canAdd: false, canSignOut: true, canRemove: true });
    await mount();
    await choose("Alice");

    const field = document.body.querySelector<HTMLInputElement>(".profile-password")!;
    const hint = field.closest(".profile-field")?.nextElementSibling;
    expect(hint?.classList.contains("profile-hint")).toBe(true);
    expect(hint?.classList.contains("profile-pin-hint")).toBe(true);
    expect(hint?.textContent).toBe("Set a PIN in Settings → Account and switching will ask only for the PIN.");
  });

  it("does not suggest setting a PIN after falling back from PIN to password", async () => {
    await mount();
    await choose("Alice");
    await act(async () => { button("Use password instead")!.click(); await Promise.resolve(); });

    expect(document.body.querySelector(".profile-password")).not.toBeNull();
    expect(document.body.textContent).not.toContain("Set a PIN in Settings → Account");
  });

  it("does not suggest setting a PIN for an expired or removed account", async () => {
    profilesMock.mockResolvedValue({ profiles: [
      { id: "usr_a", username: "Alice", unlock: "password", current: false, expired: true },
      { id: "usr_b", username: "Bob", unlock: "none", current: true },
    ], canAdd: false, canSignOut: true, canRemove: true });
    await mount();
    await choose("Alice");
    expect(document.body.querySelector(".profile-password")).not.toBeNull();
    expect(document.body.textContent).not.toContain("Set a PIN in Settings → Account");

    await act(async () => root.unmount());
    root = createRoot(host);
    profilesMock.mockResolvedValue({ profiles: [
      { id: "usr_a", username: "Alice", unlock: "password", current: false },
      { id: "usr_b", username: "Bob", unlock: "none", current: true },
    ], canAdd: false, canSignOut: true, canRemove: true });
    await mount();
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[aria-label="Remove Alice from this device"]')!.click();
      await Promise.resolve();
    });
    expect(document.body.querySelector(".profile-password")).not.toBeNull();
    expect(document.body.textContent).not.toContain("Set a PIN in Settings → Account");
  });

  it("preselects a named profile straight to its PIN step", async () => {
    await mount(false, undefined, "usr_a");
    expect(document.body.querySelector(".profile-pin")).not.toBeNull();
    expect(document.body.querySelector<HTMLInputElement>(".profile-pin")?.closest("form")?.textContent).toContain("Alice");
    expect(switchMock).not.toHaveBeenCalled();
  });

  it("shows the list for an unknown preselected id", async () => {
    await mount(false, undefined, "usr_missing");
    expect(document.body.querySelector(".profile-pin")).toBeNull();
    expect(document.body.querySelectorAll(".profile-row")).toHaveLength(2);
  });

  it("switches from the PIN field to password and sends the password", async () => {
    await mount();
    await choose("Alice");
    await act(async () => { button("Use password instead")!.click(); await Promise.resolve(); });
    expect(document.body.querySelector(".profile-pin")).toBeNull();
    await fill("secret", ".profile-password");
    await act(async () => { button("Switch")!.click(); await Promise.resolve(); });

    expect(switchMock).toHaveBeenCalledWith({ id: "usr_a", password: "secret" });
  });

  it("confirms before showing the profiles when media is running", async () => {
    const { onClose } = await mount(true);
    expect(document.body.textContent).toContain("Switching profile stops the playback");
    expect(document.body.querySelector(".profile-row")).toBeNull();

    await act(async () => { button("Cancel")!.click(); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("asks for a second factor and resends the password with the code", async () => {
    profilesMock.mockResolvedValue({ profiles: [
      { id: "usr_a", username: "Alice", unlock: "password", current: false },
      { id: "usr_b", username: "Bob", unlock: "none", current: true },
    ], canAdd: false, canSignOut: true, canRemove: true });
    switchMock.mockRejectedValueOnce(new ApiError(
      "Enter the code", 401, undefined, "err.secondFactorRequired", undefined, undefined, undefined, undefined, { challenge: "ch_1" },
    ));
    await mount();
    await choose("Alice");
    await fill("secret", ".profile-password");
    await act(async () => { button("Switch")!.click(); await flush(); });

    expect(document.body.textContent).toContain("This profile uses two-factor sign-in. Enter its code.");
    expect(document.body.querySelector<HTMLInputElement>(".profile-password")?.value).toBe("secret");
    await fill("123456", 'input[autocomplete="one-time-code"]');
    await act(async () => { button("Switch")!.click(); await flush(); });

    expect(switchMock).toHaveBeenNthCalledWith(1, { id: "usr_a", password: "secret" });
    expect(switchMock).toHaveBeenNthCalledWith(2, { id: "usr_a", password: "secret", code: "123456" });
  });

  it("returns the cursor to a refused recovery code, not to the password", async () => {
    profilesMock.mockResolvedValue({ profiles: [{ id: "usr_a", username: "Alice", unlock: "password", current: false }], canAdd: false, canSignOut: true, canRemove: true });
    switchMock.mockRejectedValueOnce(new ApiError("Enter the code", 401, undefined, "err.secondFactorRequired"));
    await mount();
    await choose("Alice");
    await fill("secret", ".profile-password");
    await act(async () => { button("Switch")!.click(); await flush(); });
    await act(async () => { button("Use a recovery code")!.click(); });
    await fill("ABCD-EFGH", ".two-factor-code input");
    switchMock.mockImplementationOnce(async () => {
      (document.activeElement as HTMLElement).blur();
      throw new ApiError("Wrong code.", 401, undefined, "err.badCode");
    });
    await act(async () => { button("Switch")!.click(); await flush(); });

    expect(document.body.querySelector(".dialog-foot .login-error")).not.toBeNull();
    expect(document.activeElement).toBe(document.body.querySelector(".two-factor-code input"));
  });

  it("renders the full-page chooser without close and offers Add account and device sign-out", async () => {
    profilesMock.mockResolvedValue({ profiles: profiles(), canAdd: true, canSignOut: true, canRemove: true });
    const onClose = vi.fn();
    const onAddAccount = vi.fn();
    await act(async () => {
      root.render(<ProfileSwitcher fullPage confirmStop={false} onClose={onClose} onAddAccount={onAddAccount}/>);
    });
    await flush();

    expect(document.body.querySelector(".identify-head h2")?.textContent).toBe("Who is watching?");
    expect(document.body.querySelector('[aria-label="Close"]')).toBeNull();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(onClose).not.toHaveBeenCalled();
    const add = button("Add account")!;
    expect(add).toBeTruthy();
    await act(async () => { add.click(); });
    expect(onAddAccount).toHaveBeenCalledTimes(1);
    expect(button("Sign out of all accounts on this device")).toBeTruthy();
  });

  it("announces a full-page chooser switch before confirming the viewer", async () => {
    profilesMock.mockResolvedValue({ profiles: profiles({ unlock: "none" }), canAdd: true, canSignOut: true, canRemove: true });
    const onSwitched = vi.fn();
    await act(async () => {
      root.render(<ProfileSwitcher fullPage confirmStop={false} onSwitched={onSwitched}/>);
    });
    await flush();
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>("button.profile-row")!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();

    expect(switchMock).toHaveBeenCalledWith({ id: "usr_a" });
    expect(viewerHooks.order).toEqual(["changeViewer", "switchProfile", "announce", "meIdentity"]);
    expect(onSwitched).toHaveBeenCalledTimes(1);
  });

  it("announces Sign out of all accounts before confirming the viewer", async () => {
    profilesMock.mockResolvedValue({ profiles: profiles(), canAdd: true, canSignOut: true, canRemove: true });
    const logout = vi.spyOn(api, "logout").mockImplementation(async () => {
      viewerHooks.order.push("logout");
      return {};
    });
    await act(async () => {
      root.render(<ProfileSwitcher fullPage confirmStop={false}/>);
    });
    await flush();
    await act(async () => {
      button("Sign out of all accounts on this device")!.click();
      await Promise.resolve();
    });
    await flush();

    expect(logout).toHaveBeenCalledWith(false, undefined, true);
    expect(viewerHooks.order).toEqual(["changeViewer", "logout", "announce", "meIdentity"]);
    expect(viewerHooks.messages).toContainEqual({
      name: "stremio-offline-account",
      message: { type: "account-changed" },
    });
  });

  it("drops a removed account from the list and offers another read when the list did not come back", async () => {
    profilesMock
      .mockResolvedValueOnce({ profiles: profiles(), canAdd: false, canSignOut: true, canRemove: true })
      .mockRejectedValueOnce(new Error("offline"));
    vi.spyOn(api, "forgetProfile").mockResolvedValue();
    await mount();
    await act(async () => { document.body.querySelector<HTMLButtonElement>('[aria-label="Remove Alice from this device"]')!.click(); });
    await fill("2468");
    await act(async () => { button("Remove")!.click(); await flush(); });
    expect(document.body.querySelector(".profile-list")!.textContent).not.toContain("Alice");
    expect(button("Try again")).toBeTruthy();
  });

  it("removes an account after its PIN and refreshes the listed accounts", async () => {
    profilesMock
      .mockResolvedValueOnce({ profiles: profiles(), canAdd: false, canSignOut: true, canRemove: true })
      .mockResolvedValueOnce({
        profiles: [{ id: "usr_b", username: "Bob", unlock: "password", current: true }],
        canAdd: true,
        canSignOut: true,
        canRemove: true,
      });
    const forget = vi.spyOn(api, "forgetProfile").mockResolvedValue();
    await mount();

    const remove = document.body.querySelector<HTMLButtonElement>('[aria-label="Remove Alice from this device"]')!;
    expect(remove).toBeTruthy();
    await act(async () => { remove.click(); });
    expect(document.body.querySelector(".identify-head h2")?.textContent).toBe("Remove Alice");
    await fill("2468");
    await act(async () => { button("Remove")!.click(); await flush(); });

    expect(forget).toHaveBeenCalledWith({ id: "usr_a", pin: "2468" });
    expect(profilesMock).toHaveBeenCalledTimes(2);
    expect(document.body.querySelector(".profile-row.current strong")?.textContent).toBe("Bob");
    expect(document.body.textContent).not.toContain("Alice");
    expect(viewerHooks.messages).toContainEqual({ name: "stremio-offline-account", message: { type: "account-changed" } });
  });

  it("confirms before removing an account that opens with nothing", async () => {
    profilesMock.mockResolvedValue({ profiles: profiles({ unlock: "none" }), canAdd: false, canSignOut: true, canRemove: true });
    const forget = vi.spyOn(api, "forgetProfile").mockResolvedValue();
    await mount();

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[aria-label="Remove Alice from this device"]')!.click();
    });
    expect(document.body.querySelector(".profile-pin, .profile-password")).toBeNull();
    expect(document.body.textContent).toContain("Remove Alice from this device? They can sign in here again later.");
    await act(async () => { button("Remove")!.click(); await flush(); });
    expect(forget).toHaveBeenCalledWith({ id: "usr_a" });
  });

  it("hides removal and Add account from a child session", async () => {
    profilesMock.mockResolvedValue({ profiles: profiles(), canAdd: true, canSignOut: true, canRemove: true });
    const child: Session = { username: "kid", role: "user", child: true };
    await act(async () => {
      root.render(<ProfileSwitcher fullPage session={child} confirmStop={false} onAddAccount={vi.fn()}/>);
    });
    await flush();
    expect(document.body.querySelector('[aria-label^="Remove "]')).toBeNull();
    expect(button("Add account")).toBeUndefined();
  });

  it("hides removal in the full-page chooser when the server does not allow it", async () => {
    profilesMock.mockResolvedValue({
      profiles: [{ id: "usr_kid", username: "Kid", unlock: "password", current: false }],
      canAdd: false,
      canSignOut: true,
      canRemove: false,
    });
    await act(async () => {
      root.render(<ProfileSwitcher fullPage confirmStop={false} onAddAccount={vi.fn()}/>);
    });
    await flush();

    expect(document.body.textContent).toContain("Kid");
    expect(document.body.querySelector(".profile-remove")).toBeNull();
    expect(button("Add account")).toBeUndefined();
    expect(button("Sign out of all accounts on this device")).toBeTruthy();
  });
});

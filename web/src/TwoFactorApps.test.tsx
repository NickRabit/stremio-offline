import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api, ApiError } from "./api";
import { localeTag, setLocale, t } from "./i18n";
import { AccountSettings } from "./Login";
import { TwoFactorAddAppDialog, TwoFactorRemoveAppDialog } from "./TwoFactorSetup";
import type { Session, TwoFactorApp, TwoFactorStatus } from "./types";

const session: Session = { username: "ada", role: "admin", twoFactor: true };
const setup = {
  setupId: "tfs_new",
  secret: "ABCDEFGHIJKLMNOP",
  otpauthUri: "otpauth://totp/Stremio%20Offline:ada?secret=ABCDEFGHIJKLMNOP&issuer=Stremio%20Offline",
};
const apps: TwoFactorApp[] = [
  { id: "app-a", name: "Phone", addedAt: "2026-06-15T12:00:00.000Z", lastUsedAt: "2026-07-01T12:00:00.000Z" },
  { id: "app-b", name: "", addedAt: "2026-07-02T12:00:00.000Z" },
];

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  vi.spyOn(api, "desktopRecoveryKey").mockResolvedValue({ available: false, enabled: false });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const fill = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const flush = async () => {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
};
const button = (text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent?.trim() === text);
const status = (items: TwoFactorApp[]): TwoFactorStatus => ({
  enabled: true,
  required: false,
  enabledAt: "2026-06-15T12:00:00.000Z",
  recoveryCodesLeft: 8,
  apps: items,
});
const account = async (items: TwoFactorApp[]) => {
  vi.spyOn(api, "twoFactor").mockResolvedValue(status(items));
  await act(async () => {
    root.render(<AccountSettings session={session} onSession={vi.fn()} onNotify={vi.fn()} onError={vi.fn()}/>);
  });
  await flush();
};

describe("two-factor apps in AccountSettings", () => {
  it("lists names, names an empty name, and shows added and last-used lines", async () => {
    await account(apps);
    const rows = host.querySelectorAll(".two-factor-apps li");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("Phone");
    expect(rows[0]?.textContent).toContain(t("twoFactor.appAddedOn", {
      date: new Date(apps[0]!.addedAt).toLocaleDateString(localeTag(), { dateStyle: "medium" }),
    }));
    expect(rows[0]?.textContent).toContain(t("twoFactor.appLastUsed", {
      date: new Date(apps[0]!.lastUsedAt!).toLocaleDateString(localeTag(), { dateStyle: "medium" }),
    }));
    expect(rows[1]?.textContent).toContain(t("twoFactor.appUnnamed"));
    expect(rows[1]?.textContent).toContain(t("twoFactor.appNeverUsed"));
  });

  it("disables Remove for the only app and enables it for two", async () => {
    await account([apps[0]!]);
    expect(button("Remove")?.disabled).toBe(true);
    expect(button("Remove")?.title).toBe(t("twoFactor.removeOnlyApp"));
    expect(host.querySelector(".two-factor-apps li")?.textContent).toContain(t("twoFactor.removeOnlyApp"));

    await act(async () => root.unmount());
    root = createRoot(host);
    await account(apps);
    expect(button("Remove")?.disabled).toBe(false);
    expect(host.querySelector(".two-factor-apps li")?.textContent).not.toContain(t("twoFactor.removeOnlyApp"));
  });

  it("shows Add another app at four apps and hides it at five", async () => {
    const four = Array.from({ length: 4 }, (_, index) => ({
      id: `app-${index}`, name: `App ${index + 1}`, addedAt: "2026-06-15T12:00:00.000Z",
    }));
    await account(four);
    expect(button("Add another app")).toBeDefined();

    await act(async () => root.unmount());
    root = createRoot(host);
    await account([...four, { id: "app-4", name: "App 5", addedAt: "2026-06-15T12:00:00.000Z" }]);
    expect(button("Add another app")).toBeUndefined();
  });
});

describe("TwoFactorAddAppDialog", () => {
  it("sets up and adds an app with the prefilled next name", async () => {
    const appSetup = vi.spyOn(api, "twoFactorAppSetup").mockResolvedValue(setup);
    const add = vi.spyOn(api, "addTwoFactorApp").mockResolvedValue(status([...apps, {
      id: "app-c", name: "Tablet", addedAt: "2026-07-03T12:00:00.000Z",
    }]));
    const onDone = vi.fn();
    await act(async () => {
      root.render(<TwoFactorAddAppDialog session={session} nextNumber={3} onClose={vi.fn()} onDone={onDone}/>);
    });

    await fill(host.querySelector<HTMLInputElement>('input[type="password"]')!, "current-secret");
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "123456");
    await act(async () => { button("Next")!.click(); await Promise.resolve(); });
    await flush();

    expect(appSetup).toHaveBeenCalledWith({ currentPassword: "current-secret", code: "123456" });
    expect(host.querySelector("img.two-factor-qr")).not.toBeNull();
    const name = host.querySelector<HTMLInputElement>('input[maxlength="40"]')!;
    expect(name.value).toBe("App 3");
    await fill(name, "  Tablet  ");
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "654321");
    await act(async () => { button("Next")!.click(); await Promise.resolve(); });
    await flush();

    expect(add).toHaveBeenCalledWith({ setupId: "tfs_new", code: "654321", name: "Tablet" });
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("clears a bad second-step code and stays on the QR step", async () => {
    vi.spyOn(api, "twoFactorAppSetup").mockResolvedValue(setup);
    const add = vi.spyOn(api, "addTwoFactorApp")
      .mockRejectedValue(new ApiError("wrong", 400, undefined, "err.badCode"));
    await act(async () => {
      root.render(<TwoFactorAddAppDialog session={session} nextNumber={2} onClose={vi.fn()} onDone={vi.fn()}/>);
    });
    await fill(host.querySelector<HTMLInputElement>('input[type="password"]')!, "current-secret");
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "123456");
    await act(async () => { button("Next")!.click(); await Promise.resolve(); });
    await flush();
    const code = host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!;
    await fill(code, "654321");
    await act(async () => { button("Next")!.click(); await Promise.resolve(); });
    await flush();

    expect(add).toHaveBeenCalledOnce();
    expect(host.querySelector("img.two-factor-qr")).not.toBeNull();
    expect(host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')?.value).toBe("");
  });

  it("shows the recovery-code warning before the first submission", async () => {
    const appSetup = vi.spyOn(api, "twoFactorAppSetup");
    await act(async () => {
      root.render(<TwoFactorAddAppDialog session={session} nextNumber={2} onClose={vi.fn()} onDone={vi.fn()}/>);
    });
    await act(async () => { button("Use a recovery code")!.click(); });

    expect(host.textContent).toContain(t("twoFactor.appRecoverySpendHint"));
    expect(appSetup).not.toHaveBeenCalled();
  });

  it("cannot be closed while setup is pending", async () => {
    let resolveSetup!: (value: typeof setup) => void;
    vi.spyOn(api, "twoFactorAppSetup").mockReturnValue(new Promise((resolve) => { resolveSetup = resolve; }));
    const onClose = vi.fn();
    await act(async () => {
      root.render(<TwoFactorAddAppDialog session={session} nextNumber={2} onClose={onClose} onDone={vi.fn()}/>);
    });
    await fill(host.querySelector<HTMLInputElement>('input[type="password"]')!, "current-secret");
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "123456");
    await act(async () => { button("Next")!.click(); await Promise.resolve(); });

    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(button("Cancel")?.disabled).toBe(true);
    await act(async () => { button("Cancel")!.click(); });
    await act(async () => { host.querySelector<HTMLElement>(".identify-overlay")!.click(); });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => { resolveSetup(setup); await Promise.resolve(); });
    await flush();
  });
});

describe("TwoFactorRemoveAppDialog", () => {
  it("sends the app id and factor, then reports success", async () => {
    const remove = vi.spyOn(api, "removeTwoFactorApp").mockResolvedValue(status([apps[1]!]));
    const onDone = vi.fn();
    await act(async () => {
      root.render(<TwoFactorRemoveAppDialog app={apps[0]!} onClose={vi.fn()} onDone={onDone}/>);
    });
    await fill(host.querySelector<HTMLInputElement>('input[type="password"]')!, "current-secret");
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "123456");
    await act(async () => { button("Remove")!.click(); await Promise.resolve(); });
    await flush();

    expect(remove).toHaveBeenCalledWith("app-a", { currentPassword: "current-secret", code: "123456" });
    expect(onDone).toHaveBeenCalledOnce();
  });

  it("cannot be closed while removal is pending", async () => {
    let resolveRemove!: (value: TwoFactorStatus) => void;
    vi.spyOn(api, "removeTwoFactorApp").mockReturnValue(new Promise((resolve) => { resolveRemove = resolve; }));
    const onClose = vi.fn();
    await act(async () => {
      root.render(<TwoFactorRemoveAppDialog app={apps[0]!} onClose={onClose} onDone={vi.fn()}/>);
    });
    await fill(host.querySelector<HTMLInputElement>('input[type="password"]')!, "current-secret");
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "123456");
    await act(async () => { button("Remove")!.click(); await Promise.resolve(); });

    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(button("Cancel")?.disabled).toBe(true);
    await act(async () => { button("Cancel")!.click(); });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => { resolveRemove(status([apps[1]!])); await Promise.resolve(); });
    await flush();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api, ApiError } from "./api";
import { localeTag, setLocale } from "./i18n";
import { AccountSettings, LoginScreen, PasswordChangeRequired } from "./Login";
import type { Session } from "./types";

let root: Root;
let host: HTMLDivElement;
let broadcasts: unknown[];

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  sessionStorage.clear();
  broadcasts = [];
  vi.stubGlobal("BroadcastChannel", class {
    addEventListener() {}
    removeEventListener() {}
    postMessage(message: unknown) { broadcasts.push(message); }
    close() {}
  });
  vi.spyOn(api, "twoFactor").mockResolvedValue({ enabled: false, required: false, apps: [] });
  vi.spyOn(api, "desktopRecoveryKey").mockResolvedValue({ available: false, enabled: false });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const render = async (session: Session, restricted = false) => {
  const onSession = vi.fn();
  const onNotify = vi.fn();
  const onError = vi.fn();
  await act(async () => {
    root.render(<AccountSettings session={session} onSession={onSession} onNotify={onNotify} onError={onError} restricted={restricted}/>);
  });
  return { onSession, onNotify, onError };
};
const fill = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const button = (text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent?.trim() === text);

describe("AccountSettings profile PIN", () => {
  it("is available to an ordinary adult account even when no other account is listed", async () => {
    await render({ username: "bob", role: "user" });
    expect(host.textContent).toContain("Profile PIN");
  });

  it("sets a PIN with the current password and updates the session", async () => {
    const setPin = vi.spyOn(api, "setOwnPin").mockResolvedValue({ hasPin: true });
    const { onSession, onNotify } = await render({
      username: "bob", role: "user", canSwitch: true, unlock: "password", hasPin: false,
    });
    const [password, pin] = host.querySelectorAll<HTMLInputElement>(".profile-own-pin input");
    await fill(password, "account-password");
    await fill(pin, "2468");
    await act(async () => { button("Set PIN")!.click(); await Promise.resolve(); });

    expect(setPin).toHaveBeenCalledWith({ currentPassword: "account-password", pin: "2468" });
    expect(onSession).toHaveBeenCalledWith({
      username: "bob", role: "user", canSwitch: true, unlock: "pin", hasPin: true,
    });
    expect(onNotify).toHaveBeenCalledWith("PIN saved.");
  });

  it("removes an existing PIN and reports the new state", async () => {
    const setPin = vi.spyOn(api, "setOwnPin").mockResolvedValue({ hasPin: false });
    const { onSession, onNotify } = await render({ username: "bob", role: "user", unlock: "pin", hasPin: true });
    const [password] = host.querySelectorAll<HTMLInputElement>(".profile-own-pin input");
    await fill(password, "account-password");
    await act(async () => { button("Remove PIN")!.click(); await Promise.resolve(); });

    expect(setPin).toHaveBeenCalledWith({ currentPassword: "account-password", pin: null });
    expect(onSession).toHaveBeenCalledWith({ username: "bob", role: "user", unlock: "password", hasPin: false });
    expect(onNotify).toHaveBeenCalledWith("PIN removed.");
  });

  it("validates a PIN before sending it and stays hidden in restricted mode", async () => {
    const setPin = vi.spyOn(api, "setOwnPin");
    const { onError } = await render({ username: "bob", role: "user", hasPin: true });
    const [password, pin] = host.querySelectorAll<HTMLInputElement>(".profile-own-pin input");
    await fill(password, "account-password");
    await fill(pin, "12x4");
    await act(async () => { button("Change PIN")!.click(); await Promise.resolve(); });
    expect(setPin).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: "A PIN is 4 to 8 digits." }));

    await act(async () => root.unmount());
    root = createRoot(host);
    await render({ username: "bob", role: "user", hasPin: true }, true);
    expect(host.textContent).not.toContain("Profile PIN");
  });
});

describe("AccountSettings opening method", () => {
  it("treats an omitted unlock state on an ordinary account as Nothing", async () => {
    await render({ username: "bob", role: "user" });
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Opening this account"]')!;
    expect(select.value).toBe("none");
  });

  it("saves the account's opening method with the current password and says so", async () => {
    const setUnlock = vi.spyOn(api, "setOwnUnlock").mockResolvedValue();
    const session: Session = { username: "bob", role: "user", unlock: "none", hasPin: true };
    const { onSession } = await render(session);
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Opening this account"]')!;
    expect([...select.options].map((option) => option.textContent)).toEqual(["Nothing", "PIN"]);
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(select, "pin");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const password = host.querySelector<HTMLInputElement>(".profile-own-pin input[autocomplete='current-password']")!;
    await fill(password, "account-password");
    await act(async () => { button("Save")!.click(); await Promise.resolve(); });

    expect(setUnlock).toHaveBeenCalledWith({ currentPassword: "account-password", unlock: "pin" });
    expect(onSession).toHaveBeenCalledWith({ ...session, unlock: "pin" });
    expect(host.textContent).toContain("Saved.");
  });

  it("saves PIN without a PIN and keeps the password effective until one is set", async () => {
    const setUnlock = vi.spyOn(api, "setOwnUnlock").mockResolvedValue();
    const session: Session = { username: "bob", role: "user", unlock: "none", hasPin: false };
    const { onSession } = await render(session);
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Opening this account"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(select, "pin");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const password = host.querySelector<HTMLInputElement>(".profile-own-pin input[autocomplete='current-password']")!;
    await fill(password, "account-password");
    await act(async () => { button("Save")!.click(); await Promise.resolve(); });

    expect(setUnlock).toHaveBeenCalledWith({ currentPassword: "account-password", unlock: "pin" });
    expect(onSession).toHaveBeenCalledWith({ ...session, unlock: "password" });
  });

  it("shows the always-PIN and no-PIN lines instead of a select for an administrator", async () => {
    await render({ username: "ada", role: "admin", unlock: "password", hasPin: false });
    expect(host.querySelector('select[aria-label="Opening this account"]')).toBeNull();
    expect(host.textContent).toContain("This account always opens with its PIN.");
    expect(host.textContent).toContain("Until a PIN is set, switching to this account asks for its password.");
    expect(host.textContent).not.toContain("and the code from the authenticator app");
  });

  it("shows the two-factor no-PIN line instead of a select", async () => {
    await render({ username: "ada", role: "user", twoFactor: true, unlock: "password", hasPin: false });
    expect(host.querySelector('select[aria-label="Opening this account"]')).toBeNull();
    expect(host.textContent).toContain("This account always opens with its PIN.");
    expect(host.textContent).toContain("Until a PIN is set, switching to this account asks for its password and the code from the authenticator app.");
  });

  it("shows the no-PIN line under the select while the chosen PIN is pending", async () => {
    await render({ username: "bob", role: "user", unlock: "password", hasPin: false });
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Opening this account"]')!;
    expect(select.value).toBe("pin");
    expect([...select.options].map((option) => option.textContent)).toEqual(["Nothing", "PIN"]);
    expect(host.textContent).toContain("Until a PIN is set, switching to this account asks for its password.");
  });
});

const flush = async () => {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
};
const challenge = () => new ApiError("Enter the code", 401, undefined, "err.secondFactorRequired", undefined, undefined, undefined, undefined, { challenge: "ch_1" });

describe("LoginScreen two-factor step", () => {
  const signIn = async () => {
    const onSession = vi.fn();
    await act(async () => { root.render(<LoginScreen setup={false} onSession={onSession}/>); });
    const username = host.querySelector<HTMLInputElement>('input[autocomplete="username"]')!;
    const password = host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!;
    await fill(username, "ada");
    await fill(password, "secret");
    await act(async () => { button("Sign in")!.click(); await Promise.resolve(); });
    await flush();
    return { onSession };
  };

  it("asks for a code after the password and submits six digits with the challenge", async () => {
    vi.spyOn(api, "login").mockRejectedValue(challenge());
    const loginCode = vi.spyOn(api, "loginCode").mockResolvedValue({ username: "ada", role: "admin" });
    vi.spyOn(api, "me").mockResolvedValue({ username: "ada", role: "admin" });
    const { onSession } = await signIn();

    expect(host.textContent).toContain("Two-factor sign-in");
    expect(host.textContent).toContain("Enter the six-digit code from your authenticator app.");
    const code = host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!;
    await fill(code, "123456");
    await flush();

    expect(loginCode).toHaveBeenCalledWith({ challenge: "ch_1", code: "123456" });
    expect(onSession).toHaveBeenCalledWith({ username: "ada", role: "admin" });
    expect(broadcasts).toEqual([{ type: "account-changed" }]);
  });

  it("sends a recovery code when that field is chosen", async () => {
    vi.spyOn(api, "login").mockRejectedValue(challenge());
    const loginCode = vi.spyOn(api, "loginCode").mockResolvedValue({ username: "ada", role: "admin" });
    vi.spyOn(api, "me").mockResolvedValue({ username: "ada", role: "admin" });
    await signIn();
    await act(async () => { button("Use a recovery code")!.click(); });
    const recovery = host.querySelector<HTMLInputElement>('input[autocomplete="off"]')!;
    await fill(recovery, "ABCD-EFGH");
    await act(async () => { button("Sign in")!.click(); await Promise.resolve(); });
    await flush();

    expect(loginCode).toHaveBeenCalledWith({ challenge: "ch_1", recoveryCode: "ABCD-EFGH" });
  });

  it("returns to the password when the challenge expires, and when Back is pressed", async () => {
    vi.spyOn(api, "login").mockRejectedValue(challenge());
    vi.spyOn(api, "loginCode").mockRejectedValue(new ApiError("expired", 401, undefined, "err.challengeExpired"));
    await signIn();
    const code = host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!;
    await fill(code, "123456");
    await flush();

    expect(host.textContent).toContain("The sign-in took too long. Enter your password again.");
    expect(host.querySelector('input[autocomplete="current-password"]')).not.toBeNull();
    expect(host.querySelector('input[autocomplete="username"]')).toHaveProperty("value", "ada");

    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, "secret");
    await act(async () => { button("Sign in")!.click(); await Promise.resolve(); });
    await flush();
    expect(host.textContent).toContain("Two-factor sign-in");
    await act(async () => { button("Back")!.click(); });
    expect(host.textContent).not.toContain("Two-factor sign-in");
    expect(host.querySelector('input[autocomplete="current-password"]')).not.toBeNull();
  });

  it("keeps a low recovery-code count for the notice after sign-in", async () => {
    vi.spyOn(api, "login").mockRejectedValue(challenge());
    vi.spyOn(api, "loginCode").mockResolvedValue({ username: "ada", role: "admin", recoveryCodesLeft: 2 });
    vi.spyOn(api, "me").mockResolvedValue({ username: "ada", role: "admin" });
    await signIn();
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "123456");
    await flush();

    expect(sessionStorage.getItem("two-factor-notice")).toBe("2 recovery codes left. Make new ones in Settings → Account.");
  });

  it("stays on the code step and clears a rejected code", async () => {
    vi.spyOn(api, "login").mockRejectedValue(challenge());
    vi.spyOn(api, "loginCode").mockRejectedValue(new ApiError("nope", 401, undefined, "err.badCode"));
    await signIn();
    const code = host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!;
    await fill(code, "123456");
    await flush();

    expect(host.textContent).toContain("That code is not right.");
    expect(host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')?.value).toBe("");
    expect(host.querySelector('input[autocomplete="current-password"]')).toBeNull();
  });

  const signInFailures = [
    ["timed ban", () => new ApiError("banned", 429, undefined, "err.signInBanned", { seconds: 42 }),
      "Sign-in from this address is blocked. Try again in 42 s."],
    ["permanent ban", () => new ApiError("banned", 429, undefined, "err.signInBannedPermanent"),
      "Sign-in from this address is blocked."],
    ["unavailable sign-in", () => new ApiError("unavailable", 503, undefined, "err.signInUnavailable"),
      "Sign-in is temporarily unavailable. Try again later."],
  ] as const;

  it.each(signInFailures)("shows a %s on the password form", async (_name, failure, expected) => {
    vi.spyOn(api, "login").mockRejectedValue(failure());
    await signIn();

    expect(host.querySelector(".login-error")?.textContent).toBe(expected);
  });

  it.each(signInFailures)("shows a %s on the code form", async (_name, failure, expected) => {
    vi.spyOn(api, "login").mockRejectedValue(challenge());
    vi.spyOn(api, "loginCode").mockRejectedValue(failure());
    await signIn();
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "123456");
    await flush();

    expect(host.querySelector(".login-error")?.textContent).toBe(expected);
  });

  it("announces a successful password sign-in before confirming the viewer", async () => {
    vi.spyOn(api, "login").mockResolvedValue({ username: "ada", role: "admin" });
    let release!: (value: Awaited<ReturnType<typeof api.me>>) => void;
    const identity = new Promise<Awaited<ReturnType<typeof api.me>>>((resolve) => { release = resolve; });
    const me = vi.spyOn(api, "me")
      .mockImplementationOnce(() => identity)
      .mockResolvedValue({ username: "ada", role: "admin" });
    const onSession = vi.fn();
    await act(async () => { root.render(<LoginScreen setup={false} onSession={onSession}/>); });
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="username"]')!, "ada");
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, "secret");
    await act(async () => {
      button("Sign in")!.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flush();

    expect(broadcasts).toEqual([{ type: "account-changed" }]);
    expect(me).toHaveBeenCalledTimes(1);
    expect(onSession).not.toHaveBeenCalled();

    await act(async () => { release({ username: "ada", role: "admin" }); });
    await flush();
    expect(onSession).toHaveBeenCalledWith({ username: "ada", role: "admin" });
  });

  it("announces a successful code sign-in before confirming the viewer", async () => {
    vi.spyOn(api, "login").mockRejectedValue(challenge());
    vi.spyOn(api, "loginCode").mockResolvedValue({ username: "ada", role: "admin" });
    let release!: (value: Awaited<ReturnType<typeof api.me>>) => void;
    const identity = new Promise<Awaited<ReturnType<typeof api.me>>>((resolve) => { release = resolve; });
    let meCalls = 0;
    const me = vi.spyOn(api, "me").mockImplementation(() => {
      meCalls += 1;
      return meCalls === 1 ? Promise.resolve({ username: "ada", role: "admin" }) : identity;
    });
    const onSession = vi.fn();
    await act(async () => { root.render(<LoginScreen setup={false} onSession={onSession}/>); });
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="username"]')!, "ada");
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, "secret");
    await act(async () => { button("Sign in")!.click(); await Promise.resolve(); });
    await flush();
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "123456");
    await flush();

    expect(broadcasts).toEqual([{ type: "account-changed" }]);
    expect(me).toHaveBeenCalledTimes(2);
    expect(onSession).not.toHaveBeenCalled();

    await act(async () => { release({ username: "ada", role: "admin" }); });
    await flush();
    expect(onSession).toHaveBeenCalledWith({ username: "ada", role: "admin" });
  });
});

describe("PasswordChangeRequired two-factor code", () => {
  const mount = async (session: Session) => {
    const onSession = vi.fn();
    await act(async () => { root.render(<PasswordChangeRequired session={session} onSession={onSession}/>); });
    return { onSession };
  };

  it("sends the code with the new password when the account keeps its factor", async () => {
    const change = vi.spyOn(api, "changeCredentials").mockResolvedValue({ username: "ada", role: "admin", mustChangePassword: false });
    await mount({ username: "ada", role: "admin", mustChangePassword: true, twoFactor: true });
    const [current, next, repeat] = host.querySelectorAll<HTMLInputElement>('input[type="password"]');
    await fill(current, "old-password");
    await fill(next, "new-password");
    await fill(repeat, "new-password");
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "654321");
    await act(async () => { button("Change credentials")!.click(); await Promise.resolve(); });

    expect(change).toHaveBeenCalledWith({ currentPassword: "old-password", newPassword: "new-password", code: "654321" });
  });

  it("shows no code field when the account has no factor", async () => {
    await mount({ username: "ada", role: "admin", mustChangePassword: true });
    expect(host.querySelector('input[autocomplete="one-time-code"]')).toBeNull();
  });
});

describe("AccountSettings two-factor section", () => {
  it("is hidden for a child and in restricted mode", async () => {
    await render({ username: "kid", role: "user", child: true });
    expect(host.textContent).not.toContain("Two-factor sign-in");
    expect(api.twoFactor).not.toHaveBeenCalled();

    await act(async () => root.unmount());
    root = createRoot(host);
    await render({ username: "ada", role: "admin" }, true);
    expect(host.textContent).not.toContain("Two-factor sign-in");
  });

  it("hides Turn off when the server requires the factor and shows when it was turned on", async () => {
    const enabledAt = "2026-06-15T12:00:00.000Z";
    vi.mocked(api.twoFactor).mockResolvedValue({ enabled: true, required: true, enabledAt, recoveryCodesLeft: 4, apps: [] });
    await render({ username: "ada", role: "admin", twoFactor: true });
    await flush();

    const date = new Date(enabledAt).toLocaleDateString(localeTag(), { dateStyle: "medium" });
    expect(host.textContent).toContain(`On since ${date}`);
    expect(button("Turn off")).toBeUndefined();
    expect(host.textContent).toContain("Administrators on this server must keep it on.");
  });
});

describe("AccountSettings desktop recovery key", () => {
  it("is hidden when unavailable and issues a key only after password confirmation", async () => {
    await render({ username: "ada", role: "admin" });
    expect(host.textContent).not.toContain("Desktop recovery key");

    vi.mocked(api.desktopRecoveryKey).mockResolvedValue({ available: true, enabled: false });
    const issue = vi.spyOn(api, "issueDesktopRecoveryKey").mockResolvedValue({
      key: "ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789",
      createdAt: "2026-11-30T00:00:00.000Z",
    });
    await act(async () => root.unmount());
    root = createRoot(host);
    await render({ username: "ada", role: "admin" });
    await flush();
    expect(host.textContent).toContain("Desktop recovery key");
    expect(host.textContent).toContain("No recovery key is ready");

    await act(async () => { button("Create recovery key")!.click(); });
    await fill(host.querySelector<HTMLInputElement>('.desktop-recovery-card input[type="password"]')!, "current-secret");
    await act(async () => { button("Create key")!.click(); await Promise.resolve(); });
    await flush();

    expect(issue).toHaveBeenCalledWith({ currentPassword: "current-secret" });
    expect(host.textContent).toContain("ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789");
    expect(button("Done")).toHaveProperty("disabled", true);
  });
});

describe("LoginScreen setup TMDB step", () => {
  const admin: Session = { username: "ada", role: "admin" };
  // The account is finished through /me, as a sign-in is: it lists this device and gives the id.
  const signedIn: Session = { ...admin, id: "usr_1" };
  const createAccount = async () => {
    vi.spyOn(api, "setup").mockResolvedValue(admin);
    vi.spyOn(api, "me").mockResolvedValue(signedIn);
    const onSession = vi.fn();
    await act(async () => { root.render(<LoginScreen setup onSession={onSession}/>); });
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="username"]')!, "ada");
    const [password, repeat] = host.querySelectorAll<HTMLInputElement>('input[autocomplete="new-password"]');
    await fill(password, "a-long-password");
    await fill(repeat, "a-long-password");
    await act(async () => { button("Create account")!.click(); await Promise.resolve(); });
    await flush();
    return { onSession };
  };
  const keyField = () => host.querySelector<HTMLInputElement>('input[aria-label="TMDB API key"]');

  it("offers the optional TMDB key once the account exists", async () => {
    const { onSession } = await createAccount();
    expect(onSession).not.toHaveBeenCalled();
    expect(keyField()).not.toBeNull();
    expect(host.textContent).toContain("Without a key only the catalogue addons answer");
    expect(button("Skip for now")).toBeDefined();
  });

  it("finishes without a request when the step is skipped", async () => {
    const updateSettings = vi.spyOn(api, "updateSettings");
    const { onSession } = await createAccount();
    await act(async () => { button("Skip for now")!.click(); });
    await flush();
    expect(updateSettings).not.toHaveBeenCalled();
    expect(onSession).toHaveBeenCalledWith(signedIn);
  });

  it("saves the key through the instance settings and finishes", async () => {
    const updateSettings = vi.spyOn(api, "updateSettings").mockResolvedValue({} as never);
    const { onSession } = await createAccount();
    await fill(keyField()!, "  tmdb-key  ");
    await act(async () => { button("Save key")!.click(); await Promise.resolve(); });
    await flush();
    expect(updateSettings).toHaveBeenCalledWith({ tmdbApiKey: "tmdb-key" });
    expect(onSession).toHaveBeenCalledWith(signedIn);
  });

  it("keeps the step open on a rejected key so it can be retried or skipped", async () => {
    vi.spyOn(api, "updateSettings").mockRejectedValue(new ApiError("TMDB refused the API key.", 400, undefined, "err.tmdbKeyRejected"));
    const { onSession } = await createAccount();
    await fill(keyField()!, "wrong");
    await act(async () => { button("Save key")!.click(); await Promise.resolve(); });
    await flush();
    expect(host.textContent).toContain("TMDB refused the API key.");
    expect(onSession).not.toHaveBeenCalled();
    expect(keyField()).not.toBeNull();
    await act(async () => { button("Skip for now")!.click(); });
    await flush();
    expect(onSession).toHaveBeenCalledWith(signedIn);
  });

  it("is left out when the build has no TMDB settings", async () => {
    vi.spyOn(api, "setup").mockResolvedValue(admin);
    vi.spyOn(api, "me").mockResolvedValue(signedIn);
    const onSession = vi.fn();
    await act(async () => { root.render(<LoginScreen setup tmdbStep={false} onSession={onSession}/>); });
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="username"]')!, "ada");
    const [password, repeat] = host.querySelectorAll<HTMLInputElement>('input[autocomplete="new-password"]');
    await fill(password, "a-long-password");
    await fill(repeat, "a-long-password");
    await act(async () => { button("Create account")!.click(); await Promise.resolve(); });
    await flush();
    expect(onSession).toHaveBeenCalledWith(signedIn);
  });
});

describe("LoginScreen add account", () => {
  it("shows its heading and back control, locks a supplied name and skips first-run setup", async () => {
    const onBack = vi.fn();
    const onSession = vi.fn();
    await act(async () => {
      root.render(<LoginScreen
        setup
        signedOut
        add={{ username: "carol", onBack }}
        onSession={onSession}
      />);
    });

    expect(host.querySelector(".login-add-head h2")?.textContent).toBe("Add account");
    const back = host.querySelector<HTMLButtonElement>('[aria-label="Back to profiles"]')!;
    await act(async () => { back.click(); });
    expect(onBack).toHaveBeenCalledTimes(1);
    const username = host.querySelector<HTMLInputElement>('input[autocomplete="username"]')!;
    expect(username.value).toBe("carol");
    expect(username.readOnly).toBe(true);
    expect(button("Create account")).toBeUndefined();
    expect(host.textContent).not.toContain("No account exists yet");
    expect(host.textContent).not.toContain("This device was signed out");
    expect(button("Sign in with phone")).toBeTruthy();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api, ApiError } from "./api";
import { setLocale, t } from "./i18n";
import { TwoFactorSetup } from "./TwoFactorSetup";
import type { Session } from "./types";

const session: Session = { username: "ada", role: "admin" };
const secret = "ABCDEFGHIJKLMNOP";
const codes = Array.from({ length: 10 }, (_, index) => `CODE-${String(index).padStart(4, "0")}`);

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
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
const button = (text: string) =>
  [...host.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent?.trim() === text);
const flush = async () => {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
};

describe("TwoFactorSetup", () => {
  it("shows the QR and the grouped key, then the codes, and will not close until they are saved", async () => {
    vi.spyOn(api, "twoFactorSetup").mockResolvedValue({
      secret, otpauthUri: "otpauth://totp/Stremio%20Offline:ada?secret=ABCDEFGHIJKLMNOP&issuer=Stremio%20Offline",
    });
    vi.spyOn(api, "twoFactorEnable").mockResolvedValue({ recoveryCodes: codes });
    const blobs: Blob[] = [];
    vi.spyOn(URL, "createObjectURL").mockImplementation((blob) => { blobs.push(blob as Blob); return "blob:codes"; });
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    const onClose = vi.fn();
    const onFinished = vi.fn();
    await act(async () => { root.render(<TwoFactorSetup session={session} onClose={onClose} onFinished={onFinished}/>); });

    await fill(host.querySelector<HTMLInputElement>('input[type="password"]')!, "secret");
    await act(async () => { button("Next")!.click(); await Promise.resolve(); });
    for (let step = 0; step < 20 && !host.querySelector("img.two-factor-qr"); step += 1) await flush();

    const image = host.querySelector<HTMLImageElement>("img.two-factor-qr");
    expect(image?.getAttribute("src")).toMatch(/^data:image\/svg\+xml;utf8,/);
    expect(host.textContent).toContain("ABCD EFGH IJKL MNOP");
    expect(host.textContent).not.toContain("Use a recovery code");
    expect(host.querySelector<HTMLInputElement>('input[maxlength="40"]')?.value).toBe("App 1");

    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "123456");
    await act(async () => { button("Next")!.click(); await Promise.resolve(); });
    await flush();

    expect(api.twoFactorEnable).toHaveBeenCalledWith("123456", "App 1");
    expect(host.querySelectorAll(".two-factor-codes li")).toHaveLength(10);
    expect(button("Done")!.disabled).toBe(true);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(onClose).not.toHaveBeenCalled();
    expect(onFinished).not.toHaveBeenCalled();
    expect(host.querySelectorAll(".two-factor-codes li")).toHaveLength(10);

    await act(async () => { button("Download .txt")!.click(); });
    expect(await blobs[0].text()).toBe(`${t("twoFactor.codesFileHeader", { name: "ada" })}\n\n${codes.join("\n")}\n`);

    await act(async () => { host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    expect(button("Done")!.disabled).toBe(false);
  });

  it("puts the cursor back in the code field when the code is refused", async () => {
    vi.spyOn(api, "twoFactorSetup").mockResolvedValue({ secret, otpauthUri: "otpauth://totp/x?secret=ABCDEFGHIJKLMNOP" });
    const enable = vi.spyOn(api, "twoFactorEnable").mockRejectedValue(new ApiError("That code is not right.", 400, undefined, "err.badCode"));
    await act(async () => { root.render(<TwoFactorSetup session={session} onClose={vi.fn()} onFinished={vi.fn()}/>); });
    await fill(host.querySelector<HTMLInputElement>('input[type="password"]')!, "secret");
    await act(async () => { button("Next")!.click(); await Promise.resolve(); });
    await vi.waitFor(() => expect(host.querySelector("input[autocomplete='one-time-code']")).not.toBeNull());
    const code = host.querySelector<HTMLInputElement>("input[autocomplete='one-time-code']")!;
    await fill(code, "000000");
    await act(async () => { button("Next")!.focus(); button("Next")!.click(); });
    await flush();
    expect(enable).toHaveBeenCalledTimes(1);
    expect(code.value).toBe("");
    expect(document.activeElement).toBe(code);
  });

  it("cannot be closed while the enable request is out, because its answer holds the only copy of the codes", async () => {
    vi.spyOn(api, "twoFactorSetup").mockResolvedValue({ secret, otpauthUri: "otpauth://totp/x?secret=ABCDEFGHIJKLMNOP" });
    let answer!: (value: { recoveryCodes: string[] }) => void;
    vi.spyOn(api, "twoFactorEnable").mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    const onClose = vi.fn();
    const onFinished = vi.fn();
    await act(async () => { root.render(<TwoFactorSetup session={session} onClose={onClose} onFinished={onFinished}/>); });
    await fill(host.querySelector<HTMLInputElement>('input[type="password"]')!, "secret");
    await act(async () => { button("Next")!.click(); await Promise.resolve(); });
    for (let step = 0; step < 20 && !host.querySelector("img.two-factor-qr"); step += 1) await flush();
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="one-time-code"]')!, "123456");
    await act(async () => { button("Next")!.click(); await Promise.resolve(); });

    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(button("Cancel")!.disabled).toBe(true);
    expect(host.querySelector<HTMLButtonElement>(`button[aria-label="${t("common.close")}"]`)!.disabled).toBe(true);
    await act(async () => { host.querySelector<HTMLElement>(".identify-overlay")!.click(); });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => { answer({ recoveryCodes: codes }); });
    await flush();
    expect(host.querySelectorAll(".two-factor-codes li")).toHaveLength(10);
  });
});

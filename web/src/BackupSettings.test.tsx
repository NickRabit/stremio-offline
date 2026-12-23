// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api";
import { ServerBackupSettings, SettingsBackupSection } from "./BackupSettings";
import { en } from "./i18n/en";
import type { InstanceBackupStatus } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const status = (over: Partial<InstanceBackupStatus> = {}): InstanceBackupStatus => ({ schedule: "weekly", kept: 4, folder: "/data/backups", running: false, backups: [], ...over });
const button = (name: string) => [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === name)!;
const type = async (input: HTMLInputElement | HTMLSelectElement, value: string) => {
  const prototype = input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
};

describe("the server backup card", () => {
  it("follows a backup from the click to its result", async () => {
    vi.useFakeTimers();
    const done = status({ backups: [{ name: "b", createdAt: "2026-12-23T12:00:00Z", bytes: 42_000_000, version: "1" }] });
    const answers = [status(), status({ running: true }), done];
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => json(answers.shift() ?? done));
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => { root.render(<ServerBackupSettings onError={vi.fn()}/>); });
    expect(host.textContent).toContain(en["serverBackup.none"]);
    expect(host.textContent).toContain("/data/backups");
    await act(async () => { button(en["serverBackup.now"]).click(); });
    expect(fetchMock.mock.lastCall?.[1]?.method).toBe("POST");
    expect(host.textContent).toContain(en["serverBackup.running"]);
    expect(button(en["serverBackup.now"]).disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(host.textContent).toContain("42.0\u00a0MB");
    expect(button(en["serverBackup.now"]).disabled).toBe(false);
  });

  it("keeps asking after an answer that got lost", async () => {
    vi.useFakeTimers();
    let call = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      call += 1;
      if (call === 2) throw new TypeError("offline");
      return json(status({ running: call === 1 }));
    }));
    await act(async () => { root.render(<ServerBackupSettings onError={vi.fn()}/>); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(host.textContent).toContain(en["serverBackup.running"]);
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(host.textContent).toContain(en["serverBackup.none"]);
  });

  it("offers another try when the first answer never came", async () => {
    let call = 0;
    vi.stubGlobal("fetch", vi.fn(async () => { call += 1; if (call === 1) throw new TypeError("offline"); return json(status()); }));
    const onError = vi.fn();
    await act(async () => { root.render(<ServerBackupSettings onError={onError}/>); });
    expect(onError).toHaveBeenCalledTimes(1);
    await act(async () => { button(en["common.retry"]).click(); });
    expect(button(en["serverBackup.now"]).disabled).toBe(false);
  });

  it("says that the last backup failed and saves another schedule", async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) =>
      json(status({ failedAt: "2026-12-23T12:00:00Z", schedule: init?.method === "PATCH" ? "daily" : "weekly" })));
    vi.stubGlobal("fetch", fetchMock);
    await act(async () => { root.render(<ServerBackupSettings onError={vi.fn()}/>); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("2026");
    const select = host.querySelector("select")!;
    await type(select, "daily");
    expect(JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body))).toEqual({ schedule: "daily" });
    expect(select.value).toBe("daily");
  });
});

describe("the settings file", () => {
  const render = async (onImported = vi.fn(async (_backup: unknown, _skip?: boolean): Promise<string | undefined> => undefined)) => {
    const onNotify = vi.fn();
    const onError = vi.fn();
    vi.stubGlobal("confirm", vi.fn(() => true));
    await act(async () => { root.render(<SettingsBackupSection onImported={onImported} onNotify={onNotify} onError={onError}/>); });
    return { onImported, onNotify, onError };
  };
  const pick = async (content: unknown) => {
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [new File([JSON.stringify(content)], "b.json")] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); await new Promise((next) => setTimeout(next, 20)); });
  };
  const answerPassword = async (value: string) => {
    await type(document.querySelector<HTMLInputElement>('[role="dialog"] input')!, value);
    await act(async () => { button(en["settings.importPasswordSubmit"]).click(); await new Promise((next) => setTimeout(next, 20)); });
  };
  const locked = { format: "stremio-offline-settings-encrypted", version: 1 };

  it("exports what was chosen and names the file after it", async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => json({
      format: `stremio-offline-settings${init?.method === "POST" ? "-encrypted" : String(url).includes("redacted") ? "-redacted" : ""}`,
    }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => undefined }));
    const names: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { names.push(this.download); });
    const { onError } = await render();
    const kind = host.querySelector("select")!;
    const run = () => act(async () => { button(en["settings.export"]).click(); await new Promise((next) => setTimeout(next, 5)); });

    expect(host.textContent).toContain(en["settings.backupWarning"]);
    await run();
    await type(kind, "redacted");
    expect(host.textContent).toContain(en["settings.exportRedactedHint"]);
    await run();
    await type(kind, "encrypted");
    expect(button(en["settings.export"]).disabled).toBe(true);
    const password = host.querySelector<HTMLInputElement>('input[type="password"]')!;
    await type(password, "1234567");
    expect(button(en["settings.export"]).disabled).toBe(true);
    await type(password, "correct horse");
    await run();

    expect(onError).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.map(([url, init]) => `${init?.method ?? "GET"} ${String(url)}`)).toEqual([
      "GET /api/settings/export", "GET /api/settings/export?redacted=1", "POST /api/settings/export"]);
    expect(JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body))).toEqual({ password: "correct horse" });
    expect(names.map((name) => name.replace(/-\d{4}.*/, ""))).toEqual(["stremio-offline-settings", "stremio-offline-settings-redacted", "stremio-offline-settings-encrypted"]);
    expect(password.value, "the password does not stay on the page").toBe("");
  });

  it("never saves a readable export under the name of a safe one", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => json({ format: "stremio-offline-settings", settings: { realDebridToken: "secret" } })));
    const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    const { onError, onNotify } = await render();
    await type(host.querySelector("select")!, "redacted");
    await act(async () => { button(en["settings.export"]).click(); await new Promise((next) => setTimeout(next, 5)); });
    expect(click).not.toHaveBeenCalled();
    expect(onNotify).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("asks for the password of a locked file again until it fits", async () => {
    const wrong = new ApiError("no", 400, undefined, "err.backupPasswordWrong");
    const onImported = vi.fn(async (backup: unknown) => {
      if ((backup as { password?: string }).password !== "right one") throw wrong;
      return undefined;
    });
    const { onNotify, onError } = await render(onImported);
    await pick(locked);
    expect(onImported).not.toHaveBeenCalled();
    await answerPassword("wrong one");
    expect(document.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe(en["err.backupPasswordWrong"]);
    await answerPassword("right one");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onImported).toHaveBeenLastCalledWith({ backup: locked, password: "right one" });
    expect(onNotify).toHaveBeenCalledWith(en["settings.imported"]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("changes and says nothing when the password dialog is closed", async () => {
    const { onImported, onNotify, onError } = await render();
    await pick(locked);
    await act(async () => { button(en["common.cancel"]).click(); await new Promise((next) => setTimeout(next, 5)); });
    expect(onImported).not.toHaveBeenCalled();
    expect(onNotify).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(button(en["settings.import"]).disabled).toBe(false);
  });

  it("imports a readable file without asking for a password", async () => {
    const { onImported } = await render();
    await pick({ format: "stremio-offline-settings" });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(onImported).toHaveBeenCalledTimes(1);
  });
});

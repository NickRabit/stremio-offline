// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ServerBackupSettings } from "./BackupSettings";
import { en } from "./i18n/en";
import type { InstanceBackup, InstanceBackupStatus, LastRestore, RestorePreview, Session } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
const reload = vi.fn();
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2026-12-26T12:00:00Z") });
  reload.mockReset();
  vi.stubGlobal("location", { ...window.location, reload });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.useRealTimers(); });

const backup: InstanceBackup = { name: "2026-12-20_030000", createdAt: "2026-12-20T03:00:00Z", bytes: 42_000_000, version: "0.9.0" };
const safety: InstanceBackup = { ...backup, name: "2026-12-26_110000", createdAt: "2026-12-26T11:00:00Z", beforeRestore: true };
const status = (over: Partial<InstanceBackupStatus> = {}): InstanceBackupStatus => ({ schedule: "weekly", kept: 4, folder: "/data/backups", running: false, backups: [safety, backup], ...over });
const preview = (over: Partial<RestorePreview> = {}): RestorePreview => ({ ...backup, sameServer: true, returning: [], newer: [], administrators: [], signInsLost: false, ...over });
const last = (over: Partial<LastRestore> = {}): LastRestore => ({ backup, safetyCopy: safety.name, at: "2026-12-26T12:01:00Z", outcome: "restored", ...over });
const session = (over: object = {}) => ({ username: "ada", role: "admin", ...over }) as Session;

type Answer = { body?: unknown; status?: number } | "down";
/** Answers in order; the last one of a route repeats. */
async function show(answers: { get?: Answer[]; check?: Answer | Answer[]; restore?: Answer[] }, who = session()) {
  const sent: Array<Record<string, unknown>> = [];
  const next = (list: Answer[]) => (list.length > 1 ? list.shift()! : list[0]!);
  const get = answers.get ?? [{ body: status() }];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    let answer: Answer;
    if (url.endsWith("/check")) answer = Array.isArray(answers.check) ? next(answers.check) : answers.check ?? { body: preview() };
    else if (url.endsWith("/restore")) { sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>); answer = next(answers.restore!); }
    else answer = next(get);
    if (answer === "down") throw new TypeError("no server");
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200, headers: { "content-type": "application/json" } });
  }));
  await act(async () => { root.render(<ServerBackupSettings session={who} onError={vi.fn()}/>); });
  return { sent };
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const text = () => dialog()?.textContent ?? "";
const press = (name: string) => act(async () => { [...document.querySelectorAll("button")].find((item) => item.textContent?.trim() === name)!.click(); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const openLast = () => act(async () => { [...host.querySelectorAll<HTMLButtonElement>(".server-backup-list button")].at(-1)!.click(); });
const restoring = (step: "checking" | "restarting" = "checking") => status({ restore: { name: backup.name, step } });
const start = async () => {
  await openLast();
  await type(dialog()!.querySelector("input")!, "secret");
  await press(en["serverRestore.go"]);
};
const starts = (key: "serverRestore.done" | "serverRestore.rolledBack") => en[key].split("{when}")[0]!;

it("lists the backups and marks the copy taken before a restore, which is not the last backup", async () => {
  await show({});
  const rows = [...host.querySelectorAll(".server-backup-list li")].map((row) => row.textContent);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toContain(en["serverBackup.beforeRestore"]);
  expect(rows[1]).not.toContain(en["serverBackup.beforeRestore"]);
  expect(host.querySelector('p[role="status"]')?.textContent).toContain("Dec 20");
});

it("says what a restore does before it asks for the password", async () => {
  const { sent } = await show({ check: { body: preview({ returning: ["leaver"], newer: ["newcomer"], signInsLost: true }) } });
  await openLast();
  expect(text()).toContain(en["serverRestore.accounts"]);
  for (const part of ["leaver", "newcomer", en["serverRestore.signInsLost"], en["serverRestore.safety"]]) expect(text()).toContain(part);
  expect(dialog()!.querySelector<HTMLButtonElement>("footer .primary")!.disabled).toBe(true);
  await press(en["common.cancel"]);
  expect(dialog()).toBeNull();
  expect(sent).toEqual([]);
});

it("names who can sign in when the backup is from another server", async () => {
  await show({ check: { body: preview({ sameServer: false, administrators: ["eve"] }) } });
  await openLast();
  expect(text()).toContain("eve");
  expect(text()).not.toContain(en["serverRestore.accounts"]);
});

it("offers no restore of a backup that did not pass the check", async () => {
  await show({ check: { status: 422, body: { error: "x", messageKey: "err.backupDamaged" } } });
  await openLast();
  expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(en["err.backupDamaged"]);
  expect(dialog()!.querySelector("input")).toBeNull();
  expect(dialog()!.querySelector("footer .primary")).toBeNull();
});

it("keeps the dialog after a wrong password and sends the code when the account has one", async () => {
  const { sent } = await show({ restore: [{ status: 400, body: { error: "x", messageKey: "err.wrongCurrentPassword" } }, { status: 202, body: restoring() }] }, session({ twoFactor: true }));
  await openLast();
  const [password, code] = dialog()!.querySelectorAll("input");
  await type(password!, "wrong");
  await type(code!, "123 456");
  await press(en["serverRestore.go"]);
  expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(en["err.wrongCurrentPassword"]);
  await type(password!, "right");
  await type(code!, "654321");
  await press(en["serverRestore.go"]);
  expect(sent).toEqual([{ currentPassword: "wrong", code: "123456" }, { currentPassword: "right", code: "654321" }]);
  expect(text()).toContain(en["serverRestore.checking"]);
});

it("waits over the restart, says when the server is late, and starts the page anew at the end", async () => {
  await show({
    get: [{ body: status() }, { body: restoring("restarting") }, ...Array.from({ length: 50 }, (): Answer => "down"), { body: status({ lastRestore: last() }) }],
    restore: [{ status: 202, body: restoring() }],
  });
  await start();
  await wait(2_000);
  expect(text()).toContain(en["serverRestore.restarting"]);
  await wait(60_000);
  expect(text()).not.toContain(en["serverRestore.notBack"]);
  await wait(36_000);
  expect(text()).toContain(en["serverRestore.notBack"]);
  await wait(10_000);
  expect(text()).toContain(starts("serverRestore.done"));
  expect(reload).not.toHaveBeenCalled();
  await press(en["serverRestore.continue"]);
  expect(reload).toHaveBeenCalledTimes(1);
});

it("tells a backup that would not start from one that was never tried", async () => {
  await show({ get: [{ body: status({ lastRestore: last({ at: "2026-12-25T00:00:00Z" }) }) }, "down", { body: status({ lastRestore: last({ outcome: "rolledBack" }) }) }],
    restore: [{ status: 202, body: { ...restoring(), lastRestore: last({ at: "2026-12-25T00:00:00Z" }) } }] });
  await start();
  await wait(4_000);
  expect(dialog()!.querySelector('[role="alert"]')?.textContent).toContain(starts("serverRestore.rolledBack"));
  await press(en["common.close"]);
  expect(reload).not.toHaveBeenCalled();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(starts("serverRestore.rolledBack"));
});

it("shows why a restore ended before anything changed", async () => {
  await show({ get: [{ body: status() }, { body: status({ restoreFailed: { name: backup.name, error: "x", messageKey: "err.restoreLayout", vars: { name: "library" } } }) }], restore: [{ status: 202, body: restoring() }] });
  await start();
  await wait(2_000);
  expect(text()).toContain("“library”");
  expect(text()).toContain(en["serverRestore.failed"]);
});

it("goes to the sign-in when the restored server does not know this session", async () => {
  await show({ get: [{ body: status() }, { status: 401, body: { error: "x", messageKey: "err.notSignedIn" } }], restore: [{ status: 202, body: restoring() }] });
  await start();
  await wait(2_000);
  expect(reload).toHaveBeenCalledTimes(1);
});

it("does not repeat the news of an old restore", async () => {
  await show({ get: [{ body: status({ lastRestore: last({ at: "2026-12-01T00:00:00Z" }) }) }] });
  expect(host.textContent).not.toContain(en["serverRestore.last"].split("{at}")[0]!.trim() + " Dec 1");
});

it("asks again while a long check still runs", async () => {
  await show({ check: [{ status: 202, body: { pending: true } }, { status: 202, body: { pending: true } }, { body: preview() }] });
  await openLast();
  expect(text()).toContain(en["serverRestore.accounts"]);
});

it("says on the page why a restore ended when the dialog was closed before", async () => {
  await show({ get: [{ body: status() }, { body: status({ restoreFailed: { name: backup.name, error: "x", messageKey: "err.restoreSpace" } }) }], restore: [{ status: 202, body: restoring() }] });
  await start();
  await act(async () => { dialog()!.querySelector<HTMLButtonElement>(".icon-button")!.click(); });
  expect(dialog()).toBeNull();
  await wait(2_000);
  expect(host.querySelector('[role="alert"]')?.textContent).toContain(en["err.restoreSpace"]);
});

it("starts the page anew after the restart also when the dialog was closed before", async () => {
  for (const back of [{ body: status({ lastRestore: last() }) }, { status: 401, body: { error: "x", messageKey: "err.notSignedIn" } }]) {
    reload.mockReset();
    await show({ get: [{ body: status() }, "down", back], restore: [{ status: 202, body: restoring() }] });
    await start();
    await act(async () => { dialog()!.querySelector<HTMLButtonElement>(".icon-button")!.click(); });
    await wait(2_000);
    await wait(2_000);
    expect(reload).toHaveBeenCalled();
    await act(async () => root.unmount());
    root = createRoot(host);
  }
});

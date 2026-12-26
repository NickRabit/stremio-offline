// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ServerBackupSettings } from "./BackupSettings";
import { en } from "./i18n/en";
import type { InstanceBackup, InstanceBackupStatus, Session } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
const clicked: Array<{ href: string; name: string }> = [];
beforeEach(() => {
  clicked.length = 0;
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) { clicked.push({ href: this.getAttribute("href")!, name: this.download }); });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const backup: InstanceBackup = { name: "2026-12-20_030000", createdAt: "2026-12-20T03:00:00Z", bytes: 42_000_000, version: "0.9.0" };
const status = (backups = [backup]): InstanceBackupStatus => ({ schedule: "weekly", kept: 4, folder: "/data/backups", running: false, backups });
type Sent = { url: string; body: BodyInit };

async function show(answers: Array<{ status: number; body: unknown }>, session: object = {}) {
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    let answer = { status: 200, body: status() as unknown };
    if (init?.method === "POST") { sent.push({ url: String(input), body: init.body! }); answer = answers.shift()!; }
    return new Response(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
  }));
  await act(async () => { root.render(<ServerBackupSettings session={{ username: "ada", role: "admin", ...session } as Session} onError={vi.fn()}/>); });
  return sent;
}
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const submit = () => dialog()!.querySelector<HTMLButtonElement>("footer .primary")!;
const press = (button: HTMLButtonElement) => act(async () => { button.click(); });
const type = (input: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const pick = (file: File) => act(async () => {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [file], configurable: true });
  input.dispatchEvent(new Event("change", { bubbles: true }));
});

it("asks for both passwords and hands the link to the browser", async () => {
  const sent = await show([{ status: 400, body: { error: "x", messageKey: "err.wrongCurrentPassword" } }, { status: 201, body: { url: "/api/backups/files/t1", filename: "one.sobackup" } }], { twoFactor: true });
  await press(host.querySelector<HTMLButtonElement>(".server-backup-download")!);
  const [password, code, filePassword] = dialog()!.querySelectorAll("input");
  await type(password!, "secret");
  await type(code!, "123 456");
  await type(filePassword!, "short");
  expect(submit().disabled).toBe(true);
  await type(filePassword!, "long enough");
  await press(submit());
  expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(en["err.wrongCurrentPassword"]);
  expect(clicked).toEqual([]);
  expect(code!.value, "a code works once").toBe("");
  await type(code!, "654 321");
  await press(submit());
  expect(dialog()).toBeNull();
  expect(clicked).toEqual([{ href: "/api/backups/files/t1", name: "one.sobackup" }]);
  expect(JSON.parse(String(sent[1]!.body))).toEqual({ currentPassword: "secret", code: "654321", filePassword: "long enough" });
});

it("sends a file back with its password in front and shows it in the list", async () => {
  const uploaded: InstanceBackup = { ...backup, name: "2026-12-10_030000", createdAt: "2026-12-10T03:00:00Z", uploaded: true };
  const sent = await show([{ status: 400, body: { error: "x", messageKey: "err.backupPasswordWrong" } }, { status: 201, body: status([backup, uploaded]) }]);
  await pick(new File(["content"], "one.sobackup"));
  expect(dialog()!.textContent).toContain("one.sobackup");
  await type(dialog()!.querySelector("input")!, "heslíčko");
  await press(submit());
  expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(en["err.backupPasswordWrong"]);
  await press(submit());
  expect(dialog()).toBeNull();
  expect(sent[1]!.url).toBe("/api/backups/upload");
  const secret = new TextEncoder().encode("heslíčko").length;
  expect((sent[1]!.body as Blob).size).toBe(2 + secret + "content".length);
  expect(host.textContent).toContain(en["backupFile.uploaded"]);
  expect([...host.querySelectorAll(".server-backup-list li")].at(-1)!.textContent).toContain(en["serverBackup.uploaded"]);
});

it("explains a proxy that refuses a file of this size", async () => {
  await show([{ status: 413, body: "<html>413</html>" }]);
  await pick(new File(["content"], "one.sobackup"));
  await type(dialog()!.querySelector("input")!, "secret");
  await press(submit());
  expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(en["backupFile.tooBig"]);
});

it("ends an upload under way when it is cancelled, and says nothing about it", async () => {
  await show([]);
  let signal: AbortSignal | undefined;
  vi.stubGlobal("fetch", vi.fn((_input: RequestInfo | URL, init?: RequestInit) => new Promise((_resolve, reject) => {
    signal = init!.signal!;
    signal.addEventListener("abort", () => reject(signal!.reason));
  })));
  await pick(new File(["content"], "one.sobackup"));
  await type(dialog()!.querySelector("input")!, "secret");
  await press(submit());
  expect(dialog()!.textContent).toContain(en["backupFile.uploading"]);
  await press(dialog()!.querySelector<HTMLButtonElement>("footer button:not(.primary)")!);
  expect(signal!.aborted).toBe(true);
  expect(dialog()).toBeNull();
  expect(host.textContent).not.toContain(en["backupFile.uploaded"]);
});

it("does not say there is no backup above one added from a file", async () => {
  await show([]);
  expect(host.textContent).not.toContain(en["serverBackup.none"]);
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(status([{ ...backup, uploaded: true }])), { status: 200 })));
  await act(async () => { root.render(<ServerBackupSettings key="again" session={{ username: "ada", role: "admin" } as Session} onError={vi.fn()}/>); });
  expect(host.querySelectorAll(".server-backup-list li")).toHaveLength(1);
  expect(host.textContent).not.toContain(en["serverBackup.none"]);
});

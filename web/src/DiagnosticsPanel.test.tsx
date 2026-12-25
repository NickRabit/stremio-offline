import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { DiagnosticsSection } from "./DiagnosticsPanel";
import { api } from "./api";
import { setLocale, t } from "./i18n";

let root: Root;
let host: HTMLDivElement;
const info = { version: "1", uptimeSeconds: 1, storage: [], outbound: [], playback: { capabilities: "ready", ffmpeg: {}, sessions: [] }, downloads: { byStatus: {}, failed: [], halt: null } };
const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  vi.spyOn(api, "diagnostics").mockResolvedValue(info as never);
  vi.spyOn(api, "settings").mockResolvedValue({ logLevel: "INFO" } as never);
  vi.spyOn(api, "clientLogs").mockResolvedValue([]);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});
const open = async () => {
  await act(async () => { root.render(<DiagnosticsSection build={null} onNotify={() => undefined} onError={() => undefined}/>); });
  await act(async () => { host.querySelector<HTMLButtonElement>(".diagnostics-toggle")!.click(); });
  await flush();
};
const line = (text: string) => `2026-12-25T00:00:00.000Z WARN ${text}`;
const period = (hours: string) => act(async () => {
  const select = host.querySelector<HTMLSelectElement>(".diagnostics-filters select")!;
  select.value = hours;
  select.dispatchEvent(new Event("change", { bubbles: true }));
});

it("does not claim there is nothing wrong when the log could not be read", async () => {
  const logs = vi.spyOn(api, "logs").mockRejectedValue(new Error("offline"));
  await open();
  expect(host.textContent).not.toContain(t("diag.noIssues"));
  logs.mockResolvedValue("");
  await act(async () => { [...host.querySelectorAll("button")].find((entry) => entry.textContent === "Try again")!.click(); });
  await flush();
  expect(host.textContent).toContain(t("diag.noIssues"));
});

it("keeps the answer for the period asked for last", async () => {
  let slow: (text: string) => void = () => undefined;
  const logs = vi.spyOn(api, "logs").mockResolvedValue("");
  await open();
  const choices = [...host.querySelector<HTMLSelectElement>(".diagnostics-filters select")!.options].map((option) => option.value).filter((value) => value !== "24");
  logs.mockImplementationOnce(() => new Promise((done) => { slow = done; })).mockResolvedValue(line("newest question"));
  await period(choices[0]!);
  await period(choices[1]!);
  await flush();
  expect(host.textContent).toContain("newest question");
  await act(async () => { slow(line("older question")); });
  await flush();
  expect(host.textContent).toContain("newest question");
  expect(host.textContent).not.toContain("older question");
});

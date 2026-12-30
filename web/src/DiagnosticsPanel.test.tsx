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

it("names the addon that is paused and the one whose files do not come", async () => {
  const paused = { state: "open", active: 0, queued: 0, failures: 5, rejected: 0, opened: 1, opensInSeconds: 30, host: "nas.example" };
  vi.spyOn(api, "logs").mockResolvedValue("");
  vi.spyOn(api, "diagnostics").mockResolvedValue({
    ...info, outbound: [paused, { ...paused, addon: "Films", addonKey: "a" }, { ...paused, addon: "Films", addonKey: "b" }],
    pausedSources: [{ host: "files.example", addon: "Shows", addonKey: "c", lost: 3, opensInSeconds: 90 }],
  } as never);
  await open();
  const rows = [...host.querySelectorAll(".diagnostics-list li")].map((row) => row.querySelector("strong")!.textContent);
  expect(rows).toEqual(["nas.example", "Films · nas.example", "Films · nas.example", "Shows · files.example"]);
  expect(host.textContent).toContain(t("diag.sourcesPaused", { seconds: 90 }));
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

it("shows the client report opened last", async () => {
  const bundle = (id: string) => ({ id, device: id, client: "tv", app: "1", at: "2026-12-25T00:00:00.000Z", createdAt: "2026-12-25T00:00:00.000Z", lines: [] });
  vi.spyOn(api, "logs").mockResolvedValue("");
  vi.spyOn(api, "clientLogs").mockResolvedValue([bundle("Bedroom"), bundle("Kitchen")] as never);
  let slow: (value: never) => void = () => undefined;
  vi.spyOn(api, "clientLog").mockImplementation((id) => id === "Bedroom" ? new Promise((done) => { slow = done; }) : Promise.resolve(bundle(id) as never));
  await open();
  const views = [...host.querySelectorAll("button")].filter((entry) => entry.textContent === t("diag.clientLogsView"));
  await act(async () => { views[0]!.click(); });
  await act(async () => { views[1]!.click(); });
  await act(async () => { slow(bundle("Bedroom") as never); });
  await flush();
  expect(host.querySelector(".client-log-view")?.textContent).toContain("Kitchen");
});

it("says that the trouble shown is from an earlier read", async () => {
  const logs = vi.spyOn(api, "logs").mockResolvedValue(line("earlier trouble"));
  await open();
  logs.mockRejectedValue(new Error("offline"));
  await period("1");
  await flush();
  expect(host.querySelector(".settings-load")).not.toBeNull();
});

it("does not bring a deleted client report back when its read ends late", async () => {
  const bundle = { id: "Bedroom", device: "Bedroom", client: "tv", app: "1", at: "2026-12-25T00:00:00.000Z", createdAt: "2026-12-25T00:00:00.000Z", lines: [] };
  vi.spyOn(api, "logs").mockResolvedValue("");
  vi.spyOn(api, "clientLogs").mockResolvedValue([bundle] as never);
  vi.spyOn(api, "deleteClientLog").mockResolvedValue(undefined as never);
  vi.stubGlobal("confirm", () => true);
  let slow: (value: never) => void = () => undefined;
  vi.spyOn(api, "clientLog").mockImplementation(() => new Promise((done) => { slow = done; }));
  await open();
  const row = [...host.querySelectorAll("button")].find((entry) => entry.textContent === t("diag.clientLogsView"))!;
  await act(async () => { row.click(); });
  await act(async () => { row.parentElement!.querySelector<HTMLButtonElement>("button.danger")!.click(); });
  await flush();
  await act(async () => { slow(bundle as never); });
  await flush();
  expect(host.querySelector(".client-log-view")).toBeNull();
});

it("refreshes the log for the filters on screen, not those of the press", async () => {
  const logs = vi.spyOn(api, "logs").mockResolvedValue("");
  await open();
  await act(async () => { host.querySelector<HTMLButtonElement>(".log-toggle button")!.click(); });
  await flush();
  let slow: (text: string) => void = () => undefined;
  logs.mockClear();
  logs.mockImplementation((query) => query?.level === "WARN" && query.hours === 24 ? new Promise((done) => { slow = done; }) : Promise.resolve(line(`hours ${query?.hours}`)));
  await act(async () => { host.querySelector<HTMLButtonElement>(".diagnostics-filters > button")!.click(); });
  await period("1");
  await act(async () => { slow(""); });
  await flush();
  expect(host.querySelector(".log-panel")?.textContent).toContain("hours 1");
});

it("still opens the client report asked for when another one is deleted meanwhile", async () => {
  const bundle = (id: string) => ({ id, device: id, client: "tv", app: "1", at: "2026-12-25T00:00:00.000Z", createdAt: "2026-12-25T00:00:00.000Z", lines: [] });
  vi.spyOn(api, "logs").mockResolvedValue("");
  vi.spyOn(api, "clientLogs").mockResolvedValue([bundle("Bedroom"), bundle("Kitchen")] as never);
  vi.spyOn(api, "deleteClientLog").mockResolvedValue(undefined as never);
  vi.stubGlobal("confirm", () => true);
  let slow: (value: never) => void = () => undefined;
  vi.spyOn(api, "clientLog").mockImplementation(() => new Promise((done) => { slow = done; }));
  await open();
  const views = [...host.querySelectorAll("button")].filter((entry) => entry.textContent === t("diag.clientLogsView"));
  await act(async () => { views[1]!.click(); });
  await act(async () => { views[0]!.parentElement!.querySelector<HTMLButtonElement>("button.danger")!.click(); });
  await flush();
  await act(async () => { slow(bundle("Kitchen") as never); });
  await flush();
  expect(host.querySelector(".client-log-view")?.textContent).toContain("Kitchen");
});

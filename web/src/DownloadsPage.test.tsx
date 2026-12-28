import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api } from "./api";
import { Downloads } from "./DownloadsPage";
import { setLocale, t } from "./i18n";
import { listenToPocket } from "./pocket";
import type { DeviceTransfer, Download, DownloadBulkResponse, DownloadWindowState, DownloadsViewPrefs } from "./types";

const prefs: DownloadsViewPrefs = {
  sort: "order",
  direction: "asc",
  status: "",
  dateField: "createdAt",
  pageSize: 20,
};

const job = (over: Partial<Download> = {}): Download => ({
  id: "job-1",
  title: "Film",
  status: "queued",
  target: "Film/Film.mkv",
  received: 0,
  speed: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  pending: false,
  order: 0,
  ...over,
});

const closed: DownloadWindowState = {
  start: "01:00",
  end: "07:00",
  open: false,
  timeZone: "Europe/Prague",
};

const bulkResponse = (over: Partial<DownloadBulkResponse> = {}): DownloadBulkResponse => ({
  applied: 0,
  skipped: 0,
  failed: 0,
  notFound: 0,
  results: [],
  ...over,
});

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

type RenderOptions = {
  known?: boolean;
  failed?: boolean;
  window?: DownloadWindowState | null;
  refresh?: () => Promise<void>;
  speedLimitMbps?: number | null;
  admin?: boolean;
  onOpenSettings?: () => void;
  onPrefs?: (next: DownloadsViewPrefs) => void;
  prefs?: DownloadsViewPrefs;
  transfers?: DeviceTransfer[];
};

const renderDownloads = async (jobs: Download[], options: RenderOptions = {}) => {
  const refresh = options.refresh ?? vi.fn(() => Promise.resolve());
  await act(async () => {
    root.render(<Downloads
      jobs={jobs}
      known={options.known}
      failed={options.failed}
      deviceTransfers={options.transfers ?? []}
      userId="me"
      libraries={[]}
      halt={null}
      queueWindow={options.window ?? null}
      speedLimitMbps={options.speedLimitMbps ?? null}
      admin={options.admin ?? false}
      refresh={refresh}
      onError={vi.fn()}
      onReveal={vi.fn()}
      prefs={options.prefs ?? prefs}
      onPrefs={options.onPrefs ?? vi.fn()}
      onOpenSettings={options.onOpenSettings}
    />);
  });
  return refresh;
};

const row = (id: string) => host.querySelector<HTMLElement>(`.dl-row[data-id="${id}"]`)!;
const click = async (element: Element | null) => {
  expect(element).not.toBeNull();
  await act(async () => { (element as HTMLElement).click(); });
};
const changeInput = async (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("Downloads in the phone app", () => {
  it("leaves out what the server says about this account's films in the app", async () => {
    const transfer = (id: string, more: Partial<DeviceTransfer> = {}): DeviceTransfer => ({
      id, userId: "me", filename: `${id}.mp4`, source: "library", state: "completed", sent: 1, speed: 0, startedAt: "2026-12-28T00:00:00.000Z", ...more,
    });
    const transfers = [transfer("mine", { app: true }), transfer("browser"), transfer("theirs", { app: true, userId: "you" })];
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
    const stop = listenToPocket();
    await renderDownloads([], { transfers });
    expect(host.querySelectorAll("#dl-device .dl-row")).toHaveLength(3);
    act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: [] })); });
    expect([...host.querySelectorAll("#dl-device .dl-row")].map((item) => item.textContent)).toEqual([
      expect.stringContaining("browser"), expect.stringContaining("theirs"),
    ]);
    stop();
    vi.unstubAllGlobals();
  });
});

describe("Downloads before the queue is known", () => {
  it("offers another try once the read failed instead of loading for ever", async () => {
    await renderDownloads([], { known: false });
    expect(host.querySelector(".loading")).not.toBeNull();
    const refresh = await renderDownloads([], { known: false, failed: true });
    expect(host.querySelector(".loading")).toBeNull();
    expect(host.querySelector(".empty h3")?.textContent).toBe("The downloads could not be loaded.");
    await click(host.querySelector(".empty button"));
    expect(refresh).toHaveBeenCalledOnce();
  });
});

describe("Downloads origin", () => {
  it("says that the queue on screen is no longer fresh once a read fails", async () => {
    await renderDownloads([job()], { known: true });
    expect(host.querySelector(".dl-banner")).toBeNull();
    const refresh = await renderDownloads([job()], { known: true, failed: true });
    expect(row("job-1")).not.toBeNull();
    await click(host.querySelector(".dl-banner.stop button"));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("labels an unknown remote origin as a media server", async () => {
    await renderDownloads([job({ origin: { remote: "kodi" as "jellyfin" } })]);
    expect(row("job-1").textContent).toContain(t("downloads.source", { source: t("mediaServer.provider.unknown") }));
  });
});

describe("Downloads download window", () => {
  it("shows the closed window and marks waiting rows", async () => {
    await renderDownloads([
      job(),
      job({ id: "job-2", title: "Paused", status: "paused", pauseReason: "schedule", order: 1 }),
      job({ id: "job-3", title: "Exempt", windowExempt: true, order: 2 }),
    ], { window: closed });

    expect(host.textContent).toContain("Downloads run only between 01:00 and 07:00 (Europe/Prague).");
    expect(row("job-1").textContent).toContain("Waits for window");
    expect(row("job-2").textContent).toContain("Outside window");
    expect(row("job-3").textContent).not.toContain("Waits for window");
    expect(row("job-1").querySelector('button[aria-label="Download now: Film"]')).not.toBeNull();
    expect(row("job-2").querySelector('button[aria-label="Download now: Paused"]')).not.toBeNull();
    expect(row("job-3").querySelector('button[aria-label="Download now: Exempt"]')).toBeNull();
  });

  it("offers Download now for a schedule pause even after the window opens", async () => {
    await renderDownloads([job({ status: "paused", pauseReason: "schedule" })], { window: { ...closed, open: true } });
    expect(row("job-1").textContent).toContain("Outside window");
    expect(host.querySelector('button[aria-label="Download now: Film"]')).not.toBeNull();
    expect(host.querySelector(".dl-banner.info")).toBeNull();
  });

  it("calls the now action and refreshes the queue", async () => {
    const now = vi.spyOn(api, "downloadAction").mockResolvedValue(undefined);
    const refresh = await renderDownloads([job()], { window: closed });
    await click(host.querySelector('button[aria-label="Download now: Film"]'));
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(now).toHaveBeenCalledWith("job-1", "now");
  });

  it("lets an administrator open Settings from the closed-window notice", async () => {
    const onOpenSettings = vi.fn();
    await renderDownloads([], { window: closed, admin: true, onOpenSettings });
    const button = [...host.querySelectorAll<HTMLButtonElement>(".dl-banner.info button")]
      .find((candidate) => candidate.textContent?.trim() === "Change");
    await click(button ?? null);
    expect(onOpenSettings).toHaveBeenCalledOnce();
  });

  it("keeps the Settings shortcut away from an ordinary account", async () => {
    await renderDownloads([], { window: closed, speedLimitMbps: 20 });
    expect(host.textContent).not.toContain("Change");
  });
});

describe("Downloads speed limit", () => {
  it("shows the shared cap while one is set", async () => {
    await renderDownloads([], { speedLimitMbps: 20 });
    expect(host.querySelector(".dl-limit")?.textContent).toContain("Download speed is limited to 20 Mbit/s.");
  });

  it("says nothing while downloads are not limited", async () => {
    await renderDownloads([]);
    expect(host.textContent).not.toContain("Download speed is limited");
  });

  it("lets an administrator open Settings from the speed-limit chip", async () => {
    const onOpenSettings = vi.fn();
    await renderDownloads([], { speedLimitMbps: 20, admin: true, onOpenSettings });
    const button = host.querySelector<HTMLButtonElement>("button.dl-limit");
    expect(button?.textContent).toContain("Change");
    await click(button);
    expect(onOpenSettings).toHaveBeenCalledOnce();
  });
});

describe("Downloads page", () => {
  it("places jobs into the five state sections", async () => {
    await renderDownloads([
      job({ id: "failed", title: "Failed", status: "failed", order: 1 }),
      job({ id: "permission", title: "Permission", status: "paused", pauseReason: "permission", order: 2 }),
      job({ id: "checking", title: "Checking", status: "checking", order: 3 }),
      job({ id: "downloading", title: "Downloading", status: "downloading", order: 4 }),
      job({ id: "queued", title: "Queued", status: "queued", order: 5 }),
      job({ id: "waiting", title: "Waiting", status: "waiting", order: 6 }),
      job({ id: "paused", title: "Paused", status: "paused", pauseReason: "user", order: 7 }),
      job({ id: "library", title: "Library", status: "paused", pauseReason: "library", order: 8 }),
      job({ id: "storage", title: "Storage", status: "paused", pauseReason: "storage", order: 9 }),
      job({ id: "schedule", title: "Schedule", status: "paused", pauseReason: "schedule", order: 10 }),
      job({ id: "completed", title: "Completed", status: "completed", order: 11 }),
    ]);

    expect([...host.querySelectorAll("#dl-attention .dl-row")].map((item) => item.getAttribute("data-id"))).toEqual(["failed", "permission"]);
    expect([...host.querySelectorAll("#dl-active .dl-row")].map((item) => item.getAttribute("data-id"))).toEqual(["checking", "downloading"]);
    expect([...host.querySelectorAll("#dl-queued .dl-row")].map((item) => item.getAttribute("data-id"))).toEqual(["queued", "waiting"]);
    expect([...host.querySelectorAll("#dl-paused .dl-row")].map((item) => item.getAttribute("data-id"))).toEqual(["paused", "library", "storage", "schedule"]);
    expect(host.querySelectorAll("#dl-completed .dl-row")).toHaveLength(0);
    await click(host.querySelector("#dl-completed .dl-sec-toggle"));
    expect([...host.querySelectorAll("#dl-completed .dl-row")].map((item) => item.getAttribute("data-id"))).toEqual(["completed"]);
  });

  it("selects rows and sends only the ids eligible for the bulk action", async () => {
    const refresh = vi.fn(() => Promise.resolve());
    const bulk = vi.spyOn(api, "downloadsBulkAction").mockResolvedValue(bulkResponse({
      applied: 1,
      results: [{ id: "queued", outcome: "applied" }],
    }));
    await renderDownloads([
      job({ id: "queued", title: "Queued", status: "queued" }),
      job({ id: "paused", title: "Paused", status: "paused", pauseReason: "user", order: 1 }),
    ], { refresh });

    await click(row("queued").querySelector('button[aria-label="Select Queued"]'));
    await click(row("paused").querySelector('button[aria-label="Select Paused"]'));
    expect(host.querySelector('[role="region"][aria-label="Bulk actions"]')?.textContent).toContain("2 selected");
    const pause = [...host.querySelectorAll<HTMLButtonElement>(".dl-selbar button")]
      .find((button) => button.textContent?.startsWith("Pause"));
    await click(pause ?? null);
    await vi.waitFor(() => expect(bulk).toHaveBeenCalledOnce());
    expect(bulk).toHaveBeenCalledWith("pause", ["queued"], expect.any(String));
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("chunks 1201 selected ids into 500, 500 and 201", async () => {
    const jobs = Array.from({ length: 1201 }, (_, index) => job({
      id: `job-${index}`,
      title: `Queue ${index}`,
      status: "queued",
      order: index,
    }));
    const bulk = vi.spyOn(api, "downloadsBulkAction").mockImplementation(async (_action, ids) => bulkResponse({
      applied: ids.length,
      results: ids.map((id) => ({ id, outcome: "applied" })),
    }));
    await renderDownloads(jobs);

    await click(host.querySelector('button[role="checkbox"][aria-label="Select the items on this page: Queued"]'));
    const selectAll = [...host.querySelectorAll<HTMLButtonElement>(".dl-select-banner button")]
      .find((button) => button.textContent?.includes("Select all 1201"));
    await click(selectAll ?? null);
    const pause = [...host.querySelectorAll<HTMLButtonElement>(".dl-selbar button")]
      .find((button) => button.textContent?.startsWith("Pause"));
    await click(pause ?? null);
    await vi.waitFor(() => expect(bulk).toHaveBeenCalledTimes(3));
    expect(bulk.mock.calls.map((call) => call[1].length)).toEqual([500, 500, 201]);
  });

  it("keeps failed ids selected and reports every non-zero result", async () => {
    const refresh = vi.fn(() => Promise.resolve());
    vi.spyOn(api, "downloadsBulkAction").mockResolvedValue(bulkResponse({
      applied: 1,
      failed: 1,
      results: [
        { id: "applied", outcome: "applied" },
        { id: "failed", outcome: "failed", error: "State changed" },
      ],
    }));
    await renderDownloads([
      job({ id: "applied", title: "Applied", status: "queued" }),
      job({ id: "failed", title: "Failed", status: "queued", order: 1 }),
    ], { refresh });
    await click(row("applied").querySelector('button[aria-label="Select Applied"]'));
    await click(row("failed").querySelector('button[aria-label="Select Failed"]'));
    const pause = [...host.querySelectorAll<HTMLButtonElement>(".dl-selbar button")]
      .find((button) => button.textContent?.startsWith("Pause"));
    await click(pause ?? null);
    await vi.waitFor(() => expect(host.querySelector(".dl-result")?.textContent).toContain("1 done · 1 failed · State changed"));
    expect(row("applied").getAttribute("data-selected")).toBeNull();
    expect(row("failed").getAttribute("data-selected")).toBe("true");
  });

  it("portals the row menu and closes it on Escape and once its trigger scrolls away", async () => {
    await renderDownloads([job()]);
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Actions: Film"]')!;
    await click(trigger);
    const menu = document.body.querySelector<HTMLElement>(".dl-menu");
    expect(menu).not.toBeNull();
    expect(host.contains(menu)).toBe(false);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.body.querySelector(".dl-menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    await click(trigger);
    const reopened = document.body.querySelector<HTMLElement>(".dl-menu")!;
    await act(async () => { reopened.dispatchEvent(new Event("scroll")); });
    expect(document.body.querySelector(".dl-menu"), "scrolling inside a tall menu keeps it open").not.toBeNull();
    const onScreen = vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(300, 200, 40, 40));
    await act(async () => { window.dispatchEvent(new Event("scroll")); });
    expect(document.body.querySelector(".dl-menu"), "the page moving under the menu keeps it open").not.toBeNull();
    onScreen.mockReturnValue(new DOMRect(300, -80, 40, 40));
    await act(async () => { window.dispatchEvent(new Event("scroll")); });
    expect(document.body.querySelector(".dl-menu"), "the trigger scrolled away closes the menu").toBeNull();
    onScreen.mockRestore();
  });

  it("offers reorder only to administrators and sends ids in queue order", async () => {
    const ordinary = vi.spyOn(api, "reorderDownloads");
    await renderDownloads([
      job({ id: "later", title: "Later", order: 10 }),
      job({ id: "earlier", title: "Earlier", order: 2 }),
    ]);
    await click(row("later").querySelector('button[aria-label="Select Later"]'));
    await click(host.querySelector('button[aria-label="Actions: Later"]'));
    expect(document.body.querySelector(".dl-menu")?.textContent).not.toContain("Move to top of queue");
    expect(host.querySelector(".dl-selbar")?.textContent).not.toContain("To top");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });

    await renderDownloads([
      job({ id: "later", title: "Later", order: 10 }),
      job({ id: "earlier", title: "Earlier", order: 2 }),
    ], { admin: true });
    ordinary.mockResolvedValue({ moved: 2 });
    await click(row("later").querySelector('button[aria-label="Select Later"]'));
    await click(row("earlier").querySelector('button[aria-label="Select Earlier"]'));
    const top = [...host.querySelectorAll<HTMLButtonElement>(".dl-selbar button")]
      .find((button) => button.textContent?.startsWith("To top"));
    await click(top ?? null);
    await vi.waitFor(() => expect(ordinary).toHaveBeenCalledOnce());
    expect(ordinary).toHaveBeenCalledWith(["earlier", "later"], "top");
  });

  it("keeps the removal targets stable across polling refreshes", async () => {
    const bulk = vi.spyOn(api, "downloadsBulkAction").mockResolvedValue(bulkResponse({ applied: 2 }));
    const originalJobs = [
      job({ id: "unfinished", title: "Unfinished", status: "queued", received: 1024, follow: { followId: "f", episodeKey: "1:1", intent: "next" } }),
      job({ id: "finished", title: "Finished", status: "completed", order: 1 }),
    ];
    await renderDownloads(originalJobs);
    await click(row("unfinished").querySelector('button[aria-label="Select Unfinished"]'));
    await click(host.querySelector("#dl-completed .dl-sec-toggle"));
    await click(row("finished").querySelector('button[aria-label="Select Finished"]'));
    const remove = [...host.querySelectorAll<HTMLButtonElement>(".dl-selbar button")]
      .find((button) => button.textContent?.startsWith("Remove…"));
    await click(remove ?? null);
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(host.contains(dialog)).toBe(false);
    expect(dialog?.textContent).toContain("1 unfinished download");
    expect(dialog?.textContent).toContain("1 completed download");
    expect(dialog?.textContent).toContain("Partial data to delete: 1\u00a0kB.");
    expect(dialog?.textContent).toContain("1 episode of a followed series");

    await renderDownloads([
      job({ id: "unfinished", title: "Unfinished", status: "downloading", received: 2048, follow: { followId: "f", episodeKey: "1:1", intent: "next" } }),
      job({ id: "finished", title: "Finished", status: "queued", order: 1 }),
    ]);
    await click(dialog?.querySelector("button.primary") ?? null);
    await vi.waitFor(() => expect(bulk).toHaveBeenCalledOnce());
    expect(bulk).toHaveBeenCalledWith("remove", ["unfinished", "finished"], expect.any(String));
  });

  it("clears the selection when the search query changes", async () => {
    await renderDownloads([job()]);
    await click(row("job-1").querySelector('button[aria-label="Select Film"]'));
    expect(host.querySelector(".dl-selbar")).not.toBeNull();
    await changeInput(host.querySelector<HTMLInputElement>('input[aria-label="Search title or path"]')!, "other");
    expect(host.querySelector(".dl-selbar")).toBeNull();
    expect(host.textContent).toContain("No matching downloads");
  });

  it("draws one page of failed downloads, not hundreds of them above the queue", async () => {
    await renderDownloads(Array.from({ length: 60 }, (_, index) => job({ id: `f${index}`, status: "failed", order: index })));
    expect(host.querySelectorAll("#dl-attention .dl-row")).toHaveLength(prefs.pageSize);
    Element.prototype.scrollIntoView ??= () => undefined;
    await click([...host.querySelectorAll("#dl-attention .dl-pager button")].at(-1)!);
    expect(row(`f${prefs.pageSize}`)).not.toBeNull();
  });

  it("selects every queued job when selecting all matching rows", async () => {
    await renderDownloads(Array.from({ length: 25 }, (_, index) => job({
      id: `queued-${index}`,
      title: `Queued ${index}`,
      order: index,
    })));
    await click(host.querySelector('button[role="checkbox"][aria-label="Select the items on this page: Queued"]'));
    const all = [...host.querySelectorAll<HTMLButtonElement>(".dl-select-banner button")]
      .find((button) => button.textContent?.includes("Select all 25"));
    await click(all ?? null);
    expect(host.querySelector(".dl-selbar")?.textContent).toContain("25 selected");
    expect(host.querySelector(".dl-selbar")?.textContent).toContain("5 outside this page");
  });
  it("sends bulk actions without a request id where the browser has no randomUUID", async () => {
    vi.stubGlobal("crypto", {});
    const bulk = vi.spyOn(api, "downloadsBulkAction").mockResolvedValue(bulkResponse({ applied: 1, results: [{ id: "job-1", outcome: "applied" }] }));
    await renderDownloads([job()]);
    await click(row("job-1").querySelector('button[aria-label="Select Film"]'));
    const pause = [...host.querySelectorAll<HTMLButtonElement>(".dl-selbar button")].find((button) => button.textContent?.startsWith("Pause"));
    await click(pause ?? null);
    await vi.waitFor(() => expect(bulk).toHaveBeenCalledWith("pause", ["job-1"], undefined));
    vi.unstubAllGlobals();
  });

  it("keeps the chunks the server acknowledged when a later chunk fails", async () => {
    const jobs = Array.from({ length: 501 }, (_, index) => job({ id: `job-${index}`, title: `Queue ${index}`, order: index }));
    vi.spyOn(api, "downloadsBulkAction")
      .mockImplementationOnce(async (_action, ids) => bulkResponse({ applied: ids.length, results: ids.map((id) => ({ id, outcome: "applied" })) }))
      .mockRejectedValueOnce(new Error("offline"));
    await renderDownloads(jobs);
    await click(host.querySelector('button[role="checkbox"][aria-label="Select the items on this page: Queued"]'));
    const selectAll = [...host.querySelectorAll<HTMLButtonElement>(".dl-select-banner button")].find((button) => button.textContent?.includes("Select all 501"));
    await click(selectAll ?? null);
    const pause = [...host.querySelectorAll<HTMLButtonElement>(".dl-selbar button")].find((button) => button.textContent?.startsWith("Pause"));
    await click(pause ?? null);
    await vi.waitFor(() => expect(host.querySelector(".dl-result")?.textContent).toContain("500 done"));
    expect(host.querySelector(".dl-selbar")?.textContent).toContain("1 selected");
  });

  it("clears only the matching finished downloads while a search narrows them", async () => {
    const clear = vi.spyOn(api, "clearCompleted").mockResolvedValue(undefined);
    await renderDownloads([
      job({ id: "alpha", title: "Alpha", status: "completed", completedAt: "2026-01-02T00:00:00.000Z" }),
      job({ id: "beta", title: "Beta", status: "completed", order: 1, completedAt: "2026-01-02T00:00:00.000Z" }),
    ], { admin: true });
    await changeInput(host.querySelector<HTMLInputElement>('input[aria-label="Search title or path"]')!, "Alpha");
    const clearButton = [...host.querySelectorAll<HTMLButtonElement>(".dl-sec-action")].find((button) => button.textContent === "Clear completed");
    await click(clearButton ?? null);
    expect(clear).not.toHaveBeenCalled();
    const bulk = vi.spyOn(api, "downloadsBulkAction").mockResolvedValue(bulkResponse({ applied: 1, results: [{ id: "alpha", outcome: "applied" }] }));
    expect(document.body.querySelector(".dl-remove-card")?.textContent).toContain("Remove 1 item?");
    await click(document.body.querySelector(".dl-remove-card .primary.danger"));
    await vi.waitFor(() => expect(bulk).toHaveBeenCalledWith("remove", ["alpha"], expect.any(String)));
  });

  it("asks before it clears the whole finished history", async () => {
    const clear = vi.spyOn(api, "clearCompleted").mockResolvedValue(undefined);
    await renderDownloads([
      job({ id: "alpha", title: "Alpha", status: "completed", completedAt: "2026-01-02T00:00:00.000Z" }),
      job({ id: "beta", title: "Beta", status: "completed", order: 1, completedAt: "2026-01-02T00:00:00.000Z" }),
    ], { admin: true });
    await click([...host.querySelectorAll<HTMLButtonElement>(".dl-sec-action")].find((button) => button.textContent === "Clear completed") ?? null);
    expect(clear).not.toHaveBeenCalled();
    expect(document.body.querySelector(".dl-remove-card")?.textContent).toContain("Remove 2 items?");
    await click(document.body.querySelector(".dl-remove-card .primary.danger"));
    await vi.waitFor(() => expect(clear).toHaveBeenCalledOnce());
  });

  it("closes a row menu once a refresh moves its row out of the page", async () => {
    await renderDownloads([job()]);
    await click(host.querySelector('button[aria-label="Actions: Film"]'));
    expect(document.body.querySelector(".dl-menu")).not.toBeNull();
    await renderDownloads([job({ status: "completed", completedAt: "2026-01-02T00:00:00.000Z" })]);
    expect(document.body.querySelector(".dl-menu")).toBeNull();
  });

  it("closes a row menu whose row moves to another section and keeps focus on the new trigger", async () => {
    await renderDownloads([job({ status: "downloading" })]);
    await click(host.querySelector('button[aria-label="Actions: Film"]'));
    const menu = document.body.querySelector<HTMLElement>(".dl-menu")!;
    await vi.waitFor(() => expect(menu.contains(document.activeElement)).toBe(true));
    await renderDownloads([job({ status: "failed", error: "Source unavailable" })]);
    expect(document.body.querySelector(".dl-menu")).toBeNull();
    expect(document.activeElement).toBe(host.querySelector('button[aria-label="Actions: Film"]'));
  });

  it("clears only the matching finished downloads even when the search matches all of them", async () => {
    const clear = vi.spyOn(api, "clearCompleted").mockResolvedValue(undefined);
    await renderDownloads([
      job({ id: "alpha", title: "Alpha", status: "completed", completedAt: "2026-01-02T00:00:00.000Z" }),
      job({ id: "beta", title: "Beta", status: "downloading", order: 1 }),
    ], { admin: true });
    await changeInput(host.querySelector<HTMLInputElement>('input[aria-label="Search title or path"]')!, "Alpha");
    const clearButton = [...host.querySelectorAll<HTMLButtonElement>(".dl-sec-action")].find((button) => button.textContent === "Clear completed");
    await click(clearButton ?? null);
    expect(clear).not.toHaveBeenCalled();
    expect(document.body.querySelector(".dl-remove-card")).not.toBeNull();
  });

  it("moves through the row menu with the arrow keys and leaves it on Tab", async () => {
    await renderDownloads([job({ status: "paused", pauseReason: "user" })]);
    const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Actions: Film"]')!;
    await click(trigger);
    const menu = document.body.querySelector<HTMLElement>(".dl-menu")!;
    const items = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
    expect(items.length).toBeGreaterThan(1);
    await vi.waitFor(() => expect(document.activeElement).toBe(items[0]));
    const press = (key: string) => act(async () => { (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
    await press("ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    await press("End");
    expect(document.activeElement).toBe(items[items.length - 1]);
    await press("ArrowDown");
    expect(document.activeElement).toBe(items[0]);
    await press("Tab");
    expect(document.body.querySelector(".dl-menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { useLibraryBrowse, type LibraryBrowse } from "./use-library-browse";
import type { BrowseResult } from "./types";

const emptyPage = { path: "Films", items: [], total: 0, pending: false };
const noFail = () => undefined;

let root: Root;
let host: HTMLDivElement;
let latest: LibraryBrowse;

interface HarnessProps { ready?: boolean; active?: boolean; path?: string; groupSeries?: boolean; series?: number; status?: "dropped"; query?: string }
function Harness({ ready = true, active = true, path = "Films", groupSeries = false, series, status, query = "heat" }: HarnessProps) {
  latest = useLibraryBrowse({
    ready,
    active,
    applied: true,
    path,
    query,
    sort: "size",
    desc: true,
    unconfirmed: false,
    groupSeries,
    ...(status ? { status } : {}),
    ...(series === undefined ? {} : { series }),
    scanEpoch: 0,
    fail: noFail,
  });
  return null;
}

const render = async (props: HarnessProps = {}) => {
  await act(async () => { root.render(createElement(Harness, props)); });
};

const waitForCalls = async (count: number) => {
  for (let attempt = 0; attempt < 20 && vi.mocked(api.browse).mock.calls.length < count; attempt += 1) {
    await act(async () => { await Promise.resolve(); });
  }
  expect(api.browse).toHaveBeenCalledTimes(count);
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.spyOn(api, "browse").mockResolvedValue(emptyPage);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  vi.restoreAllMocks();
});

describe("libraries read ahead", () => {
  const library = (name: string) => ({ kind: "library", path: name, name }) as unknown as BrowseResult["items"][number];
  const page = (...items: BrowseResult["items"]): BrowseResult => ({ path: "", items, total: items.length, pending: false });
  const shown = () => latest.browse?.items.map((item) => item.path);
  const away = { active: false, path: "", query: "" }, there = { path: "", query: "" };

  it("stand in until the first listing answers", async () => {
    let answer!: (page: BrowseResult) => void;
    vi.mocked(api.browse).mockReturnValue(new Promise((resolve) => { answer = resolve; }));
    await render(away);
    await act(async () => { latest.prime(page(library("Old"))); });
    await render(there);
    expect(shown()).toEqual(["Old"]);
    await act(async () => { answer(page(library("New"))); });
    expect(shown()).toEqual(["New"]);
  });

  it("are not drawn for another place, a filter, another account or after a failure", async () => {
    vi.mocked(api.browse).mockReturnValue(new Promise(() => undefined));
    await render(away);
    await act(async () => { latest.prime(page(library("Films"))); });
    await render({ path: "Films", query: "" });
    expect(shown()).toBeUndefined();
    await render({ path: "", query: "heat" });
    expect(shown()).toBeUndefined();
    vi.mocked(api.browse).mockRejectedValue(new Error("away"));
    await render(there);
    expect(latest.failed).toBe(true);
    expect(shown()).toBeUndefined();
    vi.mocked(api.browse).mockReturnValue(new Promise(() => undefined));
    await render({ ...there, ready: false });
    await render(there);
    expect(shown()).toBeUndefined();
  });

  it("are left out when the listing could come in another order or length", async () => {
    await render(away);
    await act(async () => { latest.prime(page({ ...library("A"), kind: "folder" } as BrowseResult["items"][number])); });
    expect(shown()).toBeUndefined();
    await act(async () => { latest.prime({ ...page(library("A")), total: 30 }); });
    expect(shown()).toBeUndefined();
  });
});

describe("useLibraryBrowse grouping", () => {
  it("sends grouping only when it is on and sends an open series id", async () => {
    await render();
    await waitForCalls(1);
    expect(vi.mocked(api.browse).mock.calls[0]![0]).not.toHaveProperty("groupSeries");
    expect(vi.mocked(api.browse).mock.calls[0]![0]).not.toHaveProperty("series");

    await render({ groupSeries: true });
    await waitForCalls(2);
    expect(vi.mocked(api.browse).mock.calls[1]![0]).toMatchObject({ groupSeries: true });

    await render({ series: 42 });
    await waitForCalls(3);
    expect(vi.mocked(api.browse).mock.calls[2]![0]).toMatchObject({ series: 42 });
    expect(vi.mocked(api.browse).mock.calls[2]![0]).not.toHaveProperty("groupSeries");
  });

  it("sends a title status only while a filter is chosen", async () => {
    await render();
    await waitForCalls(1);
    expect(vi.mocked(api.browse).mock.calls[0]![0]).not.toHaveProperty("status");
    await render({ status: "dropped" });
    await waitForCalls(2);
    expect(vi.mocked(api.browse).mock.calls[1]![0]).toMatchObject({ status: "dropped" });
  });

  it("reloads page one when grouping or the open series changes", async () => {
    await render();
    await waitForCalls(1);
    await act(async () => { await latest.load(undefined, 60); });
    expect(vi.mocked(api.browse).mock.calls[1]![0]).toMatchObject({ skip: 60 });

    await render({ groupSeries: true });
    await waitForCalls(3);
    expect(vi.mocked(api.browse).mock.calls[2]![0]).toMatchObject({ skip: 0 });

    await act(async () => { await latest.load(undefined, 60); });
    expect(vi.mocked(api.browse).mock.calls[3]![0]).toMatchObject({ skip: 60 });

    await render({ series: 42 });
    await waitForCalls(5);
    expect(vi.mocked(api.browse).mock.calls[4]![0]).toMatchObject({ skip: 0 });
    expect(vi.mocked(api.browse).mock.calls[4]![0]).toMatchObject({ series: 42 });
  });

  it("refreshes every loaded row although one answer carries at most 120", async () => {
    const rows = Array.from({ length: 200 }, (_, index) => ({ kind: "folder", name: `Row ${index}`, path: `Row ${index}` }) as unknown as BrowseResult["items"][number]);
    vi.mocked(api.browse).mockImplementation(async ({ skip = 0, limit = 60 }) => ({ ...emptyPage, items: rows.slice(skip, skip + Math.min(limit, 120)), total: rows.length }));
    await render();
    await waitForCalls(1);
    await act(async () => { await latest.load(undefined, 60); });
    await act(async () => { await latest.load(undefined, 120); });
    expect(latest.browse!.items).toHaveLength(180);

    await act(async () => { await latest.refresh(180); });

    expect(latest.browse!.items).toEqual(rows.slice(0, 180));
  });

  it("tells a listing it could not read from an empty one, until a read lands", async () => {
    vi.mocked(api.browse).mockRejectedValueOnce(new Error("unreachable"));
    await render();
    await waitForCalls(1);
    expect([latest.browse, latest.busy, latest.failed]).toEqual([null, false, true]);

    await act(async () => { await latest.load(); });
    expect([latest.browse?.items.length, latest.failed]).toEqual([0, false]);
  });
});

describe("useLibraryBrowse keeps what is on screen", () => {
  const row = (index: number) => ({ kind: "folder", name: `Row ${index}`, path: `Row ${index}` }) as unknown as BrowseResult["items"][number];
  let rows: BrowseResult["items"];
  beforeEach(() => {
    rows = Array.from({ length: 400 }, (_, index) => row(index));
    vi.mocked(api.browse).mockImplementation(async ({ skip = 0, limit = 60 }) => ({ ...emptyPage, items: rows.slice(skip, skip + Math.min(limit, 120)), total: rows.length }));
  });
  const names = () => latest.browse!.items.map((item) => item.path);
  const three = async () => {
    await render();
    await act(async () => { await latest.load(undefined, 60); });
    await act(async () => { await latest.load(undefined, 120); });
  };

  it("reads as many rows as were loaded when the same listing is read again", async () => {
    await three();
    rows = rows.filter((item) => item.path !== "Row 100");
    await act(async () => { await latest.load(); });
    expect(names()).toHaveLength(180);
    expect(names()).toEqual(rows.slice(0, 180).map((item) => item.path));
  });

  it("starts another listing at its first page", async () => {
    await three();
    await render({ status: "dropped" });
    expect(names()).toHaveLength(60);
  });

  it("never lists a row twice when the folder grew between two pages", async () => {
    await render();
    rows = [row(-1), ...rows];
    await act(async () => { await latest.load(undefined, 60); });
    expect(new Set(names()).size).toBe(names().length);
  });

  it("does not leave one listing under another's settings when that one fails", async () => {
    await render();
    vi.mocked(api.browse).mockRejectedValueOnce(new Error("down"));
    await render({ status: "dropped" });
    expect([latest.browse, latest.failed]).toEqual([null, true]);
  });

  it("keeps the rows when reading the same listing again fails", async () => {
    await render();
    vi.mocked(api.browse).mockRejectedValueOnce(new Error("down"));
    await act(async () => { await latest.load(); });
    expect([names().length, latest.failed]).toEqual([60, true]);
  });

  it("keeps a page's failure through an artwork re-read, and asks for that page on a retry", async () => {
    await render();
    vi.mocked(api.browse).mockRejectedValueOnce(new Error("down"));
    await act(async () => { await latest.load(undefined, 60); });
    await act(async () => { await latest.refresh(60); });
    expect([names().length, latest.failed]).toEqual([60, true]);
    await act(async () => { await latest.retry(); });
    expect([names().length, latest.failed]).toEqual([120, false]);
  });

  it("reads the listing itself again on a retry when that was what failed", async () => {
    await three();
    rows = [row(-1), ...rows];
    vi.mocked(api.browse).mockRejectedValueOnce(new Error("down"));
    await act(async () => { await latest.load(); });
    await act(async () => { await latest.retry(); });
    expect(names()).toEqual(rows.slice(0, 180).map((item) => item.path));
    expect(latest.failed).toBe(false);
  });

  it("reads a folder that shifted between two pages again, so that every row is reached", async () => {
    rows = rows.slice(0, 61);
    await render();
    rows = [row(-1), ...rows];
    await act(async () => { await latest.load(undefined, 60); });
    expect(names()).toEqual(rows.map((item) => item.path));
  });

  it("reads a folder that lost a row between two pages again, so that none is skipped", async () => {
    rows = rows.slice(0, 100);
    await render();
    rows = rows.filter((item) => item.path !== "Row 10");
    await act(async () => { await latest.load(undefined, 60); });
    expect(names()).toEqual(rows.map((item) => item.path));
  });

  it("ends a listing whose further pages bring nothing new", async () => {
    vi.mocked(api.browse).mockImplementation(async ({ skip = 0 }) => ({ ...emptyPage, items: skip ? [] : rows.slice(0, 60), total: 90 }));
    await render();
    await act(async () => { await latest.load(undefined, 60); });
    expect([names().length, latest.browse!.total]).toEqual([60, 60]);
  });

  it("ignores a read asked for by a listing that is no longer open", async () => {
    await render();
    const late = latest.load;
    vi.mocked(api.browse).mockRejectedValueOnce(new Error("down"));
    await render({ status: "dropped" });
    vi.mocked(api.browse).mockClear();
    await act(async () => { await late(); });
    expect(api.browse).not.toHaveBeenCalled();
    expect([latest.browse, latest.failed]).toEqual([null, true]);
  });

  it("asks once for a filter typed in one go, and at once when it is cleared", async () => {
    vi.useFakeTimers();
    try {
      await render({ query: "" });
      vi.mocked(api.browse).mockClear();
      for (const query of ["h", "he", "hea", "heat"]) await render({ query });
      await act(async () => { await latest.load(undefined, 60); });
      expect(api.browse).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      expect(vi.mocked(api.browse).mock.calls.map(([options]) => options!.query)).toEqual(["heat"]);
      await render({ query: "" });
      expect(api.browse).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });
});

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

function Harness({ groupSeries = false, series, status }: { groupSeries?: boolean; series?: number; status?: "dropped" }) {
  latest = useLibraryBrowse({
    ready: true,
    active: true,
    applied: true,
    path: "Films",
    query: "heat",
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

const render = async (props: { groupSeries?: boolean; series?: number; status?: "dropped" } = {}) => {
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

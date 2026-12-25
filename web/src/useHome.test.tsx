import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { api } from "./api";
import { readHomeCache, writeHomeCache } from "./home-cache";
import { HOME_STALE_MS, useHome } from "./useHome";
import { SCROLLING_MS } from "./home-omit";
import { homeCatalogRowId, type HomeResponse, type HomeRowId } from "../../server/src/home";
import type { HomeCard, HomeOrderEntry } from "../../server/src/home";
import type { HomeRows, HomeRowState } from "./home-state";

const movie = homeCatalogRowId("cinemeta", "movie", "top");
const series = homeCatalogRowId("cinemeta", "series", "top");

let root: Root;
let hook: ReturnType<typeof useHome>;
let account: string | null;
let serverAway = false;
let renders: Array<{ account: string | null; rows: HomeRows; order: HomeOrderEntry[] }>;
const Probe = () => {
  hook = useHome({ active: true, account, admin: false, playerOpen: false, serverAway });
  renders.push({ account, rows: hook.rows, order: hook.order });
  return null;
};

const answer = (rows: readonly HomeRowId[], partial: ReadonlySet<HomeRowId> = new Set(), items: Partial<Record<HomeRowId, HomeCard[]>> = {}): HomeResponse => ({
  generatedAt: "", order: [], rows: Object.fromEntries(rows.map((row) => [row, { status: "ok", items: items[row] ?? [], hasMore: false, ...(partial.has(row) ? { partial: true } : {}) }])),
});
const at = "2026-01-01T00:00:00.000Z";
const card: HomeCard = {
  kind: "resume-file", key: "file:a", title: "A", path: "Films/A.mkv",
  progress: { position: 1, duration: 4 }, updatedAt: at, forgetKeys: ["file:a"],
};
const remoteCard: HomeCard = {
  kind: "remote", key: "remote:1", title: "Remote", provider: "plex", libraryId: "rlib", libraryName: "Plex",
  itemId: "i1", itemType: "movie", updatedAt: at,
  poster: "/api/remote-libraries/rlib/items/i1/artwork/Primary",
  wide: "/api/remote-libraries/rlib/items/i1/artwork/Thumb",
};
const merged: HomeCard = {
  kind: "resume-catalogue", key: "movie:tt1", title: "Merged", type: "movie", id: "tt1", name: "Merged",
  updatedAt: at, forgetKeys: ["movie:tt1"], progress: { position: 12, duration: 100 },
  poster: "https://images.example/merged.jpg",
  wide: "/api/remote-libraries/rlib/items/i1/artwork/Backdrop",
  remote: { libraryId: "rlib", itemId: "i1", mediaSourceId: "src" },
  stableKey: `m:${"ab".repeat(12)}`,
};
const mergedDrawn: HomeCard = {
  kind: "resume-catalogue", key: "movie:tt1", title: "Merged", type: "movie", id: "tt1", name: "Merged",
  updatedAt: at, forgetKeys: ["movie:tt1"], progress: { position: 12, duration: 100 },
  poster: "https://images.example/merged.jpg",
};
const ok = (items: HomeCard[]): HomeRowState => ({ status: "ok", items, hasMore: false, partial: false, request: 0 });
const cachedRows = (): HomeRows => ({
  resume: ok([card]),
  [movie]: ok([card]),
});

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  localStorage.clear();
  vi.useFakeTimers();
  account = "alice";
  serverAway = false;
  renders = [];
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
  localStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useHome", () => {
  it("draws a cached Home on its first render", async () => {
    const cachedOrder = [{ id: "resume" as const }, { id: movie }];
    writeHomeCache("alice", cachedOrder, cachedRows());
    vi.spyOn(api, "home").mockImplementation(() => new Promise(() => {}));

    await act(async () => { root.render(<Probe/>); });

    expect(renders[0]?.rows.resume?.items).toEqual([card]);
    expect(renders[0]?.order).toEqual(cachedOrder);
  });

  it("draws a cached Home on the first render after the account becomes known", async () => {
    const cachedOrder = [{ id: "resume" as const }, { id: movie }];
    writeHomeCache("alice", cachedOrder, cachedRows());
    vi.spyOn(api, "home").mockImplementation(() => new Promise(() => {}));
    account = null;
    await act(async () => { root.render(<Probe/>); });

    account = "alice";
    await act(async () => { root.render(<Probe/>); });

    const firstAlice = renders.find((render) => render.account === "alice");
    expect(firstAlice?.rows.resume?.items).toEqual([card]);
    expect(firstAlice?.order).toEqual(cachedOrder);
  });

  it("draws the cached rows and refreshes their catalogue shelves", async () => {
    const cachedOrder = [{ id: "resume" as const }, { id: movie }];
    writeHomeCache("alice", cachedOrder, cachedRows());
    const home = vi.spyOn(api, "home").mockImplementation(() => new Promise(() => {}));

    await act(async () => { root.render(<Probe/>); });

    expect(hook.rows.resume?.items).toHaveLength(1);
    expect(hook.order).toEqual(cachedOrder);
    expect(home.mock.calls.some(([rows]) => rows?.includes(movie))).toBe(true);
  });

  it("stores the first answered Home after the debounce", async () => {
    vi.spyOn(api, "home").mockImplementation(async (rows) => answer(rows ?? [], new Set(), { resume: [card] }));
    await act(async () => { root.render(<Probe/>); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(readHomeCache("alice")).toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(readHomeCache("alice")?.rows.resume?.items).toEqual([card]);
  });

  it("waits for scrolling to stop before storing the answered Home", async () => {
    vi.spyOn(api, "home").mockImplementation(async (rows) => answer(rows ?? [], new Set(), { resume: [card] }));
    await act(async () => { root.render(<Probe/>); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    for (let elapsed = 0; elapsed < 2000; elapsed += 200) {
      document.dispatchEvent(new Event("scroll"));
      await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    }
    expect(readHomeCache("alice")).toBeNull();

    await act(async () => { await vi.advanceTimersByTimeAsync(SCROLLING_MS + 500); });
    expect(readHomeCache("alice")?.rows.resume?.items).toEqual([card]);
  });

  it("loads the built-in rows first and an addon shelf only once it is revealed, in one request per moment", async () => {
    const home = vi.spyOn(api, "home").mockImplementation(async (rows) => answer(rows ?? []));
    await act(async () => { root.render(<Probe/>); });
    expect(home).toHaveBeenCalledTimes(3);
    expect(home.mock.calls[0]![0]).toEqual(["resume"]);
    expect(home.mock.calls[1]![0]!.some((row) => row.startsWith("catalog:") || row === "resume" || row === "because")).toBe(false);
    expect(home.mock.calls[2]![0]).toEqual(["because"]);

    await act(async () => { hook.reveal(movie); hook.reveal(series); hook.reveal(movie); await vi.runAllTimersAsync(); });
    expect(home).toHaveBeenCalledTimes(4);
    expect(home.mock.calls[3]![0]).toEqual([movie, series]);
    expect(hook.rows[movie]?.status).toBe("ok");
  });

  it("asks for the pinned list rows the server's order names, once per Home visit", async () => {
    const list = "list:lst_aaaaaaaaaaaa" as HomeRowId;
    const home = vi.spyOn(api, "home").mockImplementation(async (rows) => ({
      ...answer(rows ?? [], new Set(), { [list]: [card] }),
      order: [{ id: "resume" }, { id: list, title: "Friday films" }],
    }));
    // A fresh browser: no cached order, so only the server's answer names the list.
    await act(async () => { root.render(<Probe/>); await vi.runAllTimersAsync(); });
    const asked = () => home.mock.calls.filter(([rows]) => rows?.includes(list));
    expect(asked()).toHaveLength(1);
    expect(asked()[0]![0]).toEqual([list]);
    expect(hook.rows[list]?.status).toBe("ok");
    expect(hook.rows[list]?.items).toEqual([card]);
  });

  it("asks an ordinary account for the titles to confirm once the server's order names them", async () => {
    const home = vi.spyOn(api, "home").mockImplementation(async (rows) => ({
      ...answer(rows ?? []), order: [{ id: "resume" }, { id: "confirm" }],
    }));
    await act(async () => { root.render(<Probe/>); await vi.runAllTimersAsync(); });
    expect(home.mock.calls.filter(([rows]) => rows?.includes("confirm")).map(([rows]) => rows)).toEqual([["confirm"]]);
    expect(hook.rows.confirm?.status).toBe("ok");
  });

  it("asks for a cached pinned list row with the rest of Home", async () => {
    const list = "list:lst_bbbbbbbbbbbb" as HomeRowId;
    writeHomeCache("alice", [{ id: "resume" }, { id: list, title: "Friday films" }], { resume: ok([card]), [list]: ok([card]) });
    const home = vi.spyOn(api, "home").mockImplementation(() => new Promise(() => {}));
    await act(async () => { root.render(<Probe/>); });
    expect(home.mock.calls.some(([rows]) => rows?.length === 1 && rows[0] === list)).toBe(true);
  });

  it("asks for a filter row the server's order names, once per Home visit", async () => {
    const filter = "filter:aaaaaaaaaaaa" as HomeRowId;
    const home = vi.spyOn(api, "home").mockImplementation(async (rows) => ({
      ...answer(rows ?? [], new Set(), { [filter]: [card] }),
      order: [{ id: "resume" }, { id: filter, title: "Short comedies", shuffle: true }],
    }));
    await act(async () => { root.render(<Probe/>); await vi.runAllTimersAsync(); });
    const asked = () => home.mock.calls.filter(([rows]) => rows?.includes(filter));
    expect(asked()).toHaveLength(1);
    expect(asked()[0]![0]).toEqual([filter]);
    expect(hook.rows[filter]?.items).toEqual([card]);
  });

  it("waits for an account and splits its first Home load around resume", async () => {
    account = null;
    const home = vi.spyOn(api, "home").mockImplementation(() => new Promise(() => {}));
    await act(async () => { root.render(<Probe/>); });
    expect(home).not.toHaveBeenCalled();

    account = "alice";
    await act(async () => { root.render(<Probe/>); });
    expect(home).toHaveBeenCalledTimes(3);
    expect(home.mock.calls[0]![0]).toEqual(["resume"]);
    expect(home.mock.calls[1]![0]).not.toContain("resume");
    expect(home.mock.calls[2]![0]).toEqual(["because"]);
  });

  it("hides a cached remote card and remote artwork until that row answers", async () => {
    writeHomeCache("alice", [{ id: "resume" }], { resume: ok([remoteCard, merged]) });
    const calls: Array<{ rows: readonly HomeRowId[] | undefined; resolve: (value: HomeResponse) => void }> = [];
    vi.spyOn(api, "home").mockImplementation((rows) => new Promise((resolve) => { calls.push({ rows, resolve }); }));

    await act(async () => { root.render(<Probe/>); });

    expect(renders[0]?.rows.resume?.items).toEqual([mergedDrawn]);
    expect(JSON.stringify(renders[0]?.rows)).not.toContain("/api/remote-libraries/");

    const resume = calls.find((call) => call.rows?.includes("resume"));
    await act(async () => {
      resume?.resolve(answer(["resume"], new Set(), { resume: [remoteCard, merged] }));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(hook.rows.resume?.items).toEqual([remoteCard, merged]);
  });

  it("never draws a cached remote card whose row answers without it", async () => {
    writeHomeCache("alice", [{ id: "resume" }], { resume: ok([remoteCard, merged]) });
    const calls: Array<{ rows: readonly HomeRowId[] | undefined; resolve: (value: HomeResponse) => void }> = [];
    vi.spyOn(api, "home").mockImplementation((rows) => new Promise((resolve) => { calls.push({ rows, resolve }); }));

    await act(async () => { root.render(<Probe/>); });
    const resume = calls.find((call) => call.rows?.includes("resume"));
    await act(async () => {
      resume?.resolve(answer(["resume"], new Set(), { resume: [card] }));
      await vi.advanceTimersByTimeAsync(0);
    });

    expect(renders.every((render) =>
      !(render.rows.resume?.items ?? []).some((item) => item.kind === "remote")
      && !JSON.stringify(render.rows).includes("/api/remote-libraries/"))).toBe(true);
    expect(hook.rows.resume?.items).toEqual([card]);
  });

  it("asks again for a shelf the server could not fill in time, and gives up after a few tries", async () => {
    const home = vi.spyOn(api, "home").mockImplementation(async (rows) => answer(rows ?? [], new Set([movie])));
    await act(async () => { root.render(<Probe/>); });
    await act(async () => { hook.reveal(movie); await vi.advanceTimersByTimeAsync(0); });
    const catalogCalls = () => home.mock.calls.filter(([rows]) => rows?.includes(movie)).length;
    expect(catalogCalls()).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(catalogCalls()).toBe(4);
  });
});

describe("useHome left open", () => {
  const wake = () => act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  const mount = async () => {
    const home = vi.spyOn(api, "home").mockImplementation(async (rows) => answer(rows ?? []));
    await act(async () => { root.render(<Probe/>); });
    home.mockClear();
    return home;
  };

  it("asks again when the page is looked at after a while, not after a glance away", async () => {
    const home = await mount();
    await wake();
    expect(home).not.toHaveBeenCalled();
    vi.setSystemTime(Date.now() + HOME_STALE_MS + 1);
    await wake();
    expect(home.mock.calls.flatMap(([rows]) => rows)).toEqual(expect.arrayContaining(["resume", "favorites"]));
    home.mockClear();
    await wake();
    expect(home).not.toHaveBeenCalled();
  });

  it("asks again at once when the last refresh failed", async () => {
    const home = await mount();
    home.mockRejectedValueOnce(new Error("down"));
    await act(async () => { hook.refresh(["resume"]); });
    home.mockClear();
    await wake();
    expect(home).toHaveBeenCalled();
  });

  it("asks again when the server is back", async () => {
    const home = await mount();
    serverAway = true;
    await act(async () => { root.render(<Probe/>); });
    expect(home).not.toHaveBeenCalled();
    serverAway = false;
    await act(async () => { root.render(<Probe/>); });
    expect(home.mock.calls.flatMap(([rows]) => rows)).toContain("resume");
  });

  it("does not ask twice when looking at the page already brought Home back", async () => {
    const home = await mount();
    serverAway = true;
    await act(async () => { root.render(<Probe/>); });
    vi.setSystemTime(Date.now() + HOME_STALE_MS + 1);
    await wake();
    expect(home).toHaveBeenCalled();
    home.mockClear();
    serverAway = false;
    await act(async () => { root.render(<Probe/>); });
    expect(home).not.toHaveBeenCalled();
  });
});

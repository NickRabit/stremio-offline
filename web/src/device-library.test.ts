import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { DEVICE_ROOT, devicePath, deviceShelf, inDevice, keptSubtitle, serverPath, withDeviceCopies } from "./device-library";
import { deviceMembers, searchDevice, searchService, withDevice } from "./device-search";
import { folderLevels, foldersBelow, foldersTo, parentFolder } from "./library-levels";
import { libraryOfPath, libraryRightsOf } from "./library-rights";
import { tvRequest } from "./live-tv";
import { listenToPocket, pocketSaveAction, pocketTitles, stillHere } from "./pocket";
import { pickDefaultStream } from "./streams";
import type { LibraryView, SearchClusterView, SearchSnapshot, Stream } from "./types";
import { scopeOf } from "./views";

type Asked = { method: string; address: string; body?: string };
const asked: Asked[] = [];
let answers: Record<string, unknown> = {};
const fetching = vi.fn();
let stop = () => undefined as void;
const say = (titles: unknown) => window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: titles }));
const film = `${DEVICE_ROOT}/Films/A/Arrival.mp4`;

beforeEach(() => {
  asked.length = 0;
  answers = {};
  fetching.mockReset().mockImplementation(async () => new Response("[]", { status: 200 }));
  vi.stubGlobal("fetch", fetching);
  vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
  Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: {
    stremioOffline: { postMessage: () => undefined },
    stremioPocket: { postMessage: async (message: Asked) => {
      asked.push(message);
      const found = Object.keys(answers).find((start) => message.address.startsWith(start));
      if (!found) return { status: 404, body: "{}" };
      return answers[found] === null ? { status: 204 } : { status: 200, body: typeof answers[found] === "string" ? answers[found] : JSON.stringify(answers[found]) };
    } },
  } } });
  stop = listenToPocket();
});
afterEach(() => { stop(); Reflect.deleteProperty(window, "webkit"); vi.unstubAllGlobals(); });

describe("who is asked", () => {
  it("asks the app for what is in the device and the server for the rest", async () => {
    answers = { "/api/library/browse": { path: DEVICE_ROOT, items: [], total: 0 }, "/api/progress": null };
    await api.browse({ path: DEVICE_ROOT });
    await api.saveProgress({ key: "movie:tt1", path: film, title: "Arrival", position: 1, duration: 2 } as never);
    api.saveProgressOnUnload({ key: "movie:tt1", path: film, title: "Arrival", position: 1, duration: 2 } as never);
    api.stopPlaybackOnUnload(`${DEVICE_ROOT}pocket-1`);
    expect(asked.map(({ method, address }) => `${method} ${address.split("?")[0]}`)).toEqual([
      "GET /api/library/browse", "POST /api/progress", "POST /api/progress", `DELETE /api/playback/${DEVICE_ROOT}pocket-1`,
    ]);
    expect(fetching).not.toHaveBeenCalled();
    await api.browse({ path: "Films" });
    expect(fetching).toHaveBeenCalledTimes(1);
  });

  it("leaves everything to the server in a browser", async () => {
    Reflect.deleteProperty(window, "webkit");
    await api.localStreams("movie", "tt1");
    await api.browse({ path: DEVICE_ROOT });
    expect(fetching).toHaveBeenCalledTimes(2);
    expect(await deviceShelf()).toBeUndefined();
  });

  it("names the copies of this device first, and has them also when the server fails", async () => {
    answers = { "/api/local-streams/movie/tt1": [{ sourceId: `${DEVICE_ROOT}/1`, localPath: film, playable: true, kind: "library" }] };
    fetching.mockImplementation(async () => new Response(JSON.stringify([{ sourceId: "s", localPath: "Films/A/Arrival.mp4", playable: true, kind: "library", libraryName: "Films" }])));
    expect((await api.localStreams("movie", "tt1")).map((copy) => copy.libraryName)).toEqual(["In this device", "Films"]);
    fetching.mockImplementation(async () => { throw new TypeError("Load failed"); });
    expect((await api.localStreams("movie", "tt1")).map((copy) => copy.localPath)).toEqual([film]);
    await expect(api.localStreams("movie", "tt2")).rejects.toThrow();
  });

  it("moves a kept subtitle the way the server would", async () => {
    answers = { "/api/subtitle/": "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n" };
    expect(await keptSubtitle(`/api/subtitle/${DEVICE_ROOT}/1-0?delay=1.50`)).toContain("00:00:02.500 --> 00:00:03.500");
    expect(await keptSubtitle(`/api/subtitle/${DEVICE_ROOT}/1-0?sync=1.00&stretch=2.000000`)).toContain("00:00:03.000 --> 00:00:05.000");
  });
});

describe("the device as a library", () => {
  const libraries = [{ id: "lib_1", rights: { manageFiles: true, editMetadata: true } }] as unknown as LibraryView[];

  it("starts with films and shows, whatever folders they had on the server", () => {
    say([{ id: "1", path: "Films/A/Arrival.mp4", state: "ready", name: "Arrival", received: 0 },
      { id: "2", path: "Shows/Show/Season 1/S01E01.mkv", folder: "Shows/Show", state: "ready", name: "Pilot", received: 0 }]);
    expect(pocketTitles()).toHaveLength(2);
    expect(parentFolder(film)).toBe(DEVICE_ROOT);
    const season = `${DEVICE_ROOT}/Shows/Show/Season 1`;
    expect(parentFolder(`${season}/S01E01.mkv`)).toBe(season);
    expect(foldersTo(season)).toEqual([DEVICE_ROOT, `${DEVICE_ROOT}/Shows/Show`, season]);
    expect(folderLevels(season, false)).toBe(3);
    expect(foldersBelow(season, DEVICE_ROOT)).toBe(2);
    expect(foldersTo("lib_1/Show/Season 1")).toEqual(["lib_1", "lib_1/Show", "lib_1/Show/Season 1"]);
  });

  it("has the same levels without a server, where its paths carry no mark", () => {
    vi.stubGlobal("location", { protocol: "pocket:", href: "pocket://phone/", origin: "pocket://phone" });
    say([{ id: "1", path: "lib_1/A/Arrival.mp4", state: "ready", name: "Arrival", received: 0 },
      { id: "2", path: "lib_2/Show/Season 1/S01E01.mkv", folder: "lib_2/Show", state: "ready", name: "Pilot", received: 0 }]);
    expect(parentFolder("lib_1/A/Arrival.mp4")).toBe("");
    expect(foldersTo("lib_2/Show/Season 1")).toEqual(["lib_2/Show", "lib_2/Show/Season 1"]);
    vi.unstubAllGlobals();
  });

  it("keeps the folders of home videos", () => {
    say([{ id: "1", path: "lib_1/Trips/2019/Sea/Beach.mp4", folder: "lib_1/Trips", state: "ready", name: "Beach", received: 0 }]);
    const sea = `${DEVICE_ROOT}/lib_1/Trips/2019/Sea`;
    expect(parentFolder(`${sea}/Beach.mp4`)).toBe(sea);
    expect(foldersTo(sea)).toEqual([DEVICE_ROOT, `${DEVICE_ROOT}/lib_1/Trips`, `${DEVICE_ROOT}/lib_1/Trips/2019`, sea]);
  });

  it("is nobody's to change, not even an administrator's, and has no order on the server", () => {
    const rights = libraryRightsOf(libraries, true);
    expect(rights.at("manageFiles", film)).toBe(false);
    expect(rights.atAll("editMetadata", [film, "Films/x"])).toBe(false);
    expect(rights.inLibrary("manageFiles", libraryOfPath(libraries, DEVICE_ROOT))).toBe(false);
    expect(rights.at("manageFiles", "Films/x")).toBe(true);
    expect(scopeOf(film, ["lib_1"])).toEqual({ kind: "none" });
  });

  it("offers to remove a title found by its path in the device", () => {
    const titles = [{ id: "1", path: "Films/A/Arrival.mp4", state: "ready" as const, name: "Arrival", received: 0 }];
    expect(pocketSaveAction(titles, { path: film }).kind).toBe("remove");
    expect(pocketSaveAction(titles, { path: `${DEVICE_ROOT}/Films/A`, files: 1 }).kind).toBe("remove");
    expect(serverPath(film)).toBe("Films/A/Arrival.mp4");
  });

  it("lets go of a copy that was removed, and never of the server's own", () => {
    const here = { sourceId: `${DEVICE_ROOT}/1`, localPath: film, playable: true, kind: "library" } as Stream;
    expect(stillHere(here)).toBe(true);
    say([{ id: "1", path: "Films/A/Arrival.mp4", state: "ready", name: "Arrival", received: 0 }]);
    expect(stillHere(here)).toBe(true);
    say([]);
    expect(stillHere(here)).toBe(false);
    expect(stillHere({ ...here, sourceId: "s", localPath: "Films/A/Arrival.mp4" })).toBe(true);
  });

  it("puts what the device holds now before the server's rows", () => {
    const mine = { sourceId: `${DEVICE_ROOT}/1`, localPath: film } as Stream, served = { sourceId: "s" } as Stream, rows = [served];
    expect(withDeviceCopies(rows, [])).toBe(rows);
    expect(withDeviceCopies(rows, [mine])).toEqual([mine, served]);
    expect(withDeviceCopies([mine, served], [])).toEqual([served]);
  });

  it("marks a path once, however often it is asked to", () => {
    expect(devicePath(devicePath("Films/Heat.mkv"))).toBe(`${DEVICE_ROOT}/Films/Heat.mkv`);
    expect(devicePath(devicePath(""))).toBe(DEVICE_ROOT);
  });

  it("knows its own paths by their beginning", () => {
    expect(inDevice(`file:${film}`)).toBe(true);
    expect(inDevice(`Films/${DEVICE_ROOT}/Arrival.mkv`)).toBe(false);
  });

  it("plays the copy of this device by itself, and names the title to a television", () => {
    const here = { sourceId: `${DEVICE_ROOT}/1`, localPath: film, playable: true, kind: "library", stableKey: "f:1" } as Stream;
    const addon = { sourceId: "a", playable: true, kind: "direct", stableKey: "a:1", rules: { r: { status: "meets" } } } as unknown as Stream;
    expect(pickDefaultStream([addon, here], "r", "a:1")).toBe(here);
    expect(tvRequest(here, { kind: "title", type: "movie", id: "tt1" })).toEqual({ title: { kind: "title", type: "movie", id: "tt1" }, source: "f:1" });
    expect(tvRequest(here, null)).toBeNull();
  });
});

describe("search", () => {
  const cluster = (over: Partial<SearchClusterView>): SearchClusterView => ({
    key: "k", kind: "movie", title: "Arrival", sourceLabels: [], hasLocal: false, hasRemote: false, memberCount: 1, primaryMemberKey: "m", memberKeys: ["m"], rank: 0, score: 1, ...over,
  });
  const snapshot = (clusters: SearchClusterView[]): SearchSnapshot => ({ revision: 1, state: "complete", sources: [], clusters, unidentified: [], aliases: [], limitReached: false });
  const item = { kind: "file", path: film, label: "Arrival.2016", catalogName: "Příchozí", year: "2016", size: 1, season: null, episode: null, modified: "", match: "matched", titleType: "movie", titleId: "tt1" };

  it("puts a title the server does not know first and marks one it knows", async () => {
    answers = { "/api/library/browse": { path: DEVICE_ROOT, items: [item], total: 1 } };
    const found = await searchDevice("prich", "all");
    expect(found).toHaveLength(1);
    expect(await searchDevice("prich", "series")).toHaveLength(0);
    const known = withDevice(snapshot([cluster({ title: "Prichozi", year: 2016 })]), ["k"], found);
    expect(known.order).toEqual(["k"]);
    expect(known.snapshot.clusters[0]!.hasLocal).toBe(true);
    const alone = withDevice(snapshot([cluster({ title: "Příchozí", year: 1996 })]), ["k"], found);
    expect(alone.order).toEqual([`device:${film}`, "k"]);
    expect(deviceMembers(found, `device:${film}`)?.canonical).toMatchObject({ type: "movie", id: "tt1" });
    expect(deviceMembers(found, "m")).toBeUndefined();
  });

  it("is answered from the device alone when no server is there, and opens the library", async () => {
    vi.stubGlobal("location", { protocol: "pocket:", href: "pocket://phone/", origin: "pocket://phone" });
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage: () => undefined } } } });
    fetching.mockImplementation(async () => new Response(JSON.stringify({ path: "", items: [{ ...item, path: "Films/A/Arrival.mp4" }], total: 1 })));
    say([{ id: "1", path: "Films/A/Arrival.mp4", state: "ready", name: "Arrival", received: 0 }]);
    const started = await searchService().searchEverywhereStart({ query: "prich", kind: "all", sources: [], slotId: "s", generation: 1 });
    expect(String(fetching.mock.calls[0]![0])).toBe("/api/library/browse?query=prich&limit=10000");
    expect(started.snapshot).toMatchObject({ state: "complete", clusters: [{ title: "Příchozí", hasLocal: true }] });
    const page = await searchService().searchEverywhereMembers(started.id, started.snapshot.clusters[0]!.primaryMemberKey);
    expect(page.canonical).toBeUndefined();
    expect(page.members[0]!.locator).toMatchObject({ kind: "local", key: "Films/A/Arrival.mp4" });
    expect(await searchService().searchEverywherePoll(started.id, 1)).toEqual({ changed: false, revision: 1 });
    // A search typed over answers late: what is shown still opens.
    const over = new AbortController();
    fetching.mockImplementation(async () => new Response(JSON.stringify({ path: "", items: [], total: 0 })));
    const late = searchService().searchEverywhereStart({ query: "pri", kind: "all", sources: [], slotId: "s", generation: 2 }, over.signal);
    over.abort();
    await expect(late).rejects.toMatchObject({ name: "AbortError" });
    expect((await searchService().searchEverywhereMembers(started.id, started.snapshot.clusters[0]!.primaryMemberKey)).members).toHaveLength(1);
    say([]);
    expect(await searchService().searchEverywherePoll(started.id, 1)).toMatchObject({ changed: true, snapshot: { revision: 2, clusters: [] } });
  });

  it("opens an unknown file where it lies", async () => {
    answers = { "/api/library/browse": { path: DEVICE_ROOT, items: [{ ...item, titleType: undefined, titleId: undefined }], total: 1 } };
    const page = deviceMembers(await searchDevice("prich", "all"), `device:${film}`)!;
    expect(page.canonical).toBeUndefined();
    expect(page.members[0]!.locator).toEqual({ kind: "local", key: film, libraryId: DEVICE_ROOT, itemKind: "file" });
    expect(inDevice(film)).toBe(true);
  });
});

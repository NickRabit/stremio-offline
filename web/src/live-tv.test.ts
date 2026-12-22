import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eventReader, followTelevision, livePosition, namedTitle, targetTitle, tvRequest } from "./live-tv";
import type { LiveState, LiveTarget, Stream } from "./types";

const row = (over: Partial<Stream> = {}): Stream => ({ sourceId: "s1", kind: "remote", playable: true, name: "4K", ...over });
const state: LiveState = { playId: "play-0001", phase: "playing", title: "Heat", position: 100, duration: 200, speed: 1, audio: [], subtitles: [] };

describe("what a television is asked for", () => {
  it("is the file itself for a library copy, whatever title it belongs to", () => {
    expect(tvRequest(row({ localPath: "Films/Heat.mkv", stableKey: "k" }), { kind: "title", type: "movie", id: "tt1" }))
      .toEqual({ title: { kind: "file", path: "Films/Heat.mkv" } });
  });
  it("is the title with the chosen row as its source, and never the row's own id", () => {
    expect(tvRequest(row({ stableKey: "k" }), { kind: "title", type: "movie", id: "tt1" }))
      .toEqual({ title: { kind: "title", type: "movie", id: "tt1" }, source: "k" });
  });
  it("is the media-server item when no title is known, and nothing when that is missing too", () => {
    expect(tvRequest(row({ remoteItem: { libraryId: "rlib_a", itemId: "7", mediaSourceId: "m", progressKey: "p" } }), null))
      .toEqual({ title: { kind: "remote", libraryId: "rlib_a", itemId: "7" } });
    expect(tvRequest(row(), null)).toBeNull();
  });
  it("names an episode by its show and both numbers, and a show alone by nothing", () => {
    expect(namedTitle({ type: "series", id: "tt9:2:11" })).toEqual({ kind: "title", type: "series", id: "tt9", season: 2, episode: 11 });
    expect(namedTitle({ type: "series", id: "kitsu:9:2:11" })).toEqual({ kind: "title", type: "series", id: "kitsu:9", season: 2, episode: 11 });
    expect(namedTitle({ type: "series", id: "tt9" })).toBeNull();
    expect(namedTitle({ type: "series", id: "kitsu:9:11" })).toBeNull();
    expect(targetTitle({ type: "series", id: "tt9" })).toBeNull();
    expect(targetTitle({ type: "series", id: "tt9", season: 0, episode: 1 })).toEqual({ kind: "title", type: "series", id: "tt9", season: 0, episode: 1 });
  });
});

describe("the timeline between two reports", () => {
  const target = (over: Partial<LiveState> = {}, ageMs = 0): LiveTarget => ({ reachable: true, ageMs, state: { ...state, ...over } });
  it("moves at the speed of the television and counts the report's own age", () => {
    expect(livePosition(target({}, 1_000), 2_000)).toBe(103);
    expect(livePosition(target({ speed: 1.5 }), 2_000)).toBe(103);
  });
  it("stands while paused and never passes the end", () => {
    expect(livePosition(target({ phase: "paused" }), 9_000)).toBe(100);
    expect(livePosition(target(), 900_000)).toBe(200);
  });
});

it("reads events split anywhere and passes over heartbeats", () => {
  const seen: unknown[] = [];
  const read = eventReader((event, data) => seen.push([event, data]));
  read(": alive\n\nevent: tar");
  read("get\ndata: {\"a\":");
  read("1}\n\nevent: broken\ndata: {\n\n: alive\n\n");
  expect(seen).toEqual([["target", { a: 1 }]]);
});

describe("following a television", () => {
  let streams: Array<{ send(text: string): void; end(): void; signal: AbortSignal }>;
  let status: number;
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    streams = [];
    status = 200;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      let control!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start: (value) => { control = value; } });
      init.signal!.addEventListener("abort", () => { try { control.error(new Error("aborted")); } catch { /* ended */ } });
      streams.push({ send: (text) => control.enqueue(new TextEncoder().encode(text)), end: () => control.close(), signal: init.signal! });
      return new Response(status === 200 ? body : "{}", { status });
    }));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
  const settle = () => vi.advanceTimersByTimeAsync(0);
  const event = (target: LiveTarget) => `event: target\ndata: ${JSON.stringify(target)}\n\n`;

  it("reconnects after the stream ends and says meanwhile that the television is gone", async () => {
    const seen = vi.fn();
    const stop = followTelevision("tv 1", seen);
    await settle();
    expect(vi.mocked(fetch).mock.calls[0]![0]).toBe("/api/live?watch=tv%201");
    streams[0]!.send(event({ reachable: true, state, ageMs: 0 }));
    await settle();
    expect(seen).toHaveBeenLastCalledWith({ reachable: true, state, ageMs: 0 });
    streams[0]!.end();
    await settle();
    expect(seen).toHaveBeenLastCalledWith({ reachable: false, state: null, ageMs: 0 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(streams).toHaveLength(2);
    stop();
    expect(streams[1]!.signal.aborted).toBe(true);
  });

  it("gives up a silent connection after 45 seconds, and a heartbeat keeps it", async () => {
    const stop = followTelevision("tv", vi.fn());
    await settle();
    await vi.advanceTimersByTimeAsync(40_000);
    streams[0]!.send(": alive\n\n");
    await vi.advanceTimersByTimeAsync(40_000);
    expect(streams[0]!.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(streams[0]!.signal.aborted).toBe(true);
    stop();
  });

  it("stops at a refusal and tries a busy server again", async () => {
    status = 503;
    const seen = vi.fn();
    const stop = followTelevision("tv", seen);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(streams).toHaveLength(2);
    status = 404;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(seen).toHaveBeenLastCalledWith(null);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(streams).toHaveLength(3);
    stop();
  });

  it("holds no connection while the page is hidden, and connects anew when it is back", async () => {
    const seen = vi.fn();
    const stop = followTelevision("tv", seen);
    await settle();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(streams[0]!.signal.aborted).toBe(true);
    expect(streams).toHaveLength(1);
    // Nobody lost the television; nobody was looking.
    expect(seen).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(streams).toHaveLength(2);
    stop();
  });

  it("waits longer each time a connection is taken from it at once", async () => {
    const stop = followTelevision("tv", vi.fn());
    for (const wait of [1_000, 2_000, 5_000]) {
      await settle();
      const before = streams.length;
      streams.at(-1)!.send(event({ reachable: true, state, ageMs: 0 }));
      await settle();
      streams.at(-1)!.end();
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(streams).toHaveLength(before);
      await vi.advanceTimersByTimeAsync(1);
      expect(streams).toHaveLength(before + 1);
    }
    stop();
  });
});

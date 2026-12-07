import { afterEach, describe, expect, it, vi } from "vitest";
import { bindMediaSession, mediaArtwork, mediaPositionState, mediaSession, type MediaAction } from "./player-media-session";

afterEach(() => vi.unstubAllGlobals());

function fakeSession(unsupported: MediaAction[] = []) {
  const handlers = new Map<MediaSessionAction, MediaSessionActionHandler | null>();
  const setActionHandler = vi.fn((action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
    if (unsupported.includes(action as MediaAction)) throw new TypeError("unsupported action");
    handlers.set(action, handler);
  });
  const session = { setActionHandler } as unknown as MediaSession;
  return { session, setActionHandler, handlers };
}

describe("mediaArtwork", () => {
  it("resolves a poster path against the page", () => {
    expect(mediaArtwork("/api/image/x", "https://h.example/app/")).toEqual([
      { src: "https://h.example/api/image/x" },
    ]);
  });

  it("has no artwork without a poster", () => {
    expect(mediaArtwork(undefined, "https://h.example/app/")).toEqual([]);
  });
});

describe("mediaPositionState", () => {
  it("rejects an unusable duration", () => {
    expect(mediaPositionState(1, 0, 1)).toBeNull();
    expect(mediaPositionState(1, Number.NaN, 1)).toBeNull();
    expect(mediaPositionState(1, Number.POSITIVE_INFINITY, 1)).toBeNull();
  });

  it("clamps the position to the duration", () => {
    expect(mediaPositionState(130, 120, 1)).toMatchObject({ position: 120 });
  });

  it("clamps a negative position to zero", () => {
    expect(mediaPositionState(-5, 120, 1)).toMatchObject({ position: 0 });
  });

  it("omits an unusable playback rate", () => {
    expect(mediaPositionState(10, 120, 0)).not.toHaveProperty("playbackRate");
  });
});

describe("bindMediaSession", () => {
  it("registers playback, seeking and episode actions", () => {
    const { session, setActionHandler, handlers } = fakeSession();
    const cleanup = bindMediaSession(session, {
      play: vi.fn(),
      pause: vi.fn(),
      seekBy: vi.fn(),
      seekTo: vi.fn(),
      previous: vi.fn(),
      next: vi.fn(),
    });

    expect(setActionHandler.mock.calls.map(([action]) => action)).toEqual([
      "play", "pause", "seekbackward", "seekforward", "seekto", "previoustrack", "nexttrack",
    ]);
    expect(handlers.size).toBe(7);
    cleanup();
  });

  it("does not register missing episode actions", () => {
    const { session, setActionHandler, handlers } = fakeSession();
    const cleanup = bindMediaSession(session, {
      play: vi.fn(),
      pause: vi.fn(),
      seekBy: vi.fn(),
      seekTo: vi.fn(),
    });

    expect(setActionHandler.mock.calls.map(([action]) => action)).toEqual([
      "play", "pause", "seekbackward", "seekforward", "seekto",
    ]);
    expect(handlers.has("previoustrack")).toBe(false);
    expect(handlers.has("nexttrack")).toBe(false);
    cleanup();
  });

  it("uses the browser's seek offsets", () => {
    const { session, handlers } = fakeSession();
    const seekBy = vi.fn();
    const cleanup = bindMediaSession(session, {
      play: vi.fn(),
      pause: vi.fn(),
      seekBy,
      seekTo: vi.fn(),
    });

    handlers.get("seekbackward")!({ action: "seekbackward" });
    handlers.get("seekbackward")!({ action: "seekbackward", seekOffset: 30 });
    handlers.get("seekforward")!({ action: "seekforward" });
    handlers.get("seekforward")!({ action: "seekforward", seekOffset: 30 });

    expect(seekBy.mock.calls).toEqual([[-10], [-30], [10], [30]]);
    cleanup();
  });

  it("ignores a seek without a finite time", () => {
    const { session, handlers } = fakeSession();
    const seekTo = vi.fn();
    const cleanup = bindMediaSession(session, {
      play: vi.fn(),
      pause: vi.fn(),
      seekBy: vi.fn(),
      seekTo,
    });

    handlers.get("seekto")!({ action: "seekto" });
    expect(seekTo).not.toHaveBeenCalled();
    cleanup();
  });

  it("skips an unsupported action without dropping the others", () => {
    const { session, setActionHandler, handlers } = fakeSession(["seekforward"]);
    const cleanup = bindMediaSession(session, {
      play: vi.fn(),
      pause: vi.fn(),
      seekBy: vi.fn(),
      seekTo: vi.fn(),
      next: vi.fn(),
    });

    expect(handlers.has("seekforward")).toBe(false);
    expect(handlers.has("play")).toBe(true);
    expect(handlers.has("nexttrack")).toBe(true);
    expect(() => cleanup()).not.toThrow();
    expect(setActionHandler.mock.calls.some(([action, handler]) => action === "seekforward" && handler === null)).toBe(false);
  });

  it("clears every registered action", () => {
    const { session, handlers } = fakeSession();
    const cleanup = bindMediaSession(session, {
      play: vi.fn(),
      pause: vi.fn(),
      seekBy: vi.fn(),
      seekTo: vi.fn(),
      previous: vi.fn(),
    });
    cleanup();

    expect([...handlers.values()]).toEqual(Array(6).fill(null));
  });
});

describe("mediaSession", () => {
  it("returns null without navigator.mediaSession", () => {
    vi.stubGlobal("MediaMetadata", class {});
    vi.stubGlobal("navigator", Object.create(navigator));
    expect(mediaSession()).toBeNull();
  });

  it("returns null without MediaMetadata", () => {
    const isolatedNavigator = Object.create(navigator);
    Object.defineProperty(isolatedNavigator, "mediaSession", { value: {}, configurable: true });
    vi.stubGlobal("navigator", isolatedNavigator);
    vi.stubGlobal("MediaMetadata", undefined);
    expect(mediaSession()).toBeNull();
  });
});

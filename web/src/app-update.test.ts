import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  UPDATE_RELOAD_KEY,
  UPDATE_RESUME_KEY,
  checkServerVersion,
  noteServerVersion,
  pendingVersion,
  reloadForUpdate,
  resetUpdateStateForTests,
  setDevForTests,
  setReloadForTests,
  takeUpdateResume,
  updatePending,
} from "./app-update";

const differentVersion = `${__APP_VERSION__}-server`;

describe("app update state", () => {
  let reload: Mock<() => void>;

  beforeEach(() => {
    resetUpdateStateForTests();
    sessionStorage.clear();
    setDevForTests(false);
    reload = vi.fn();
    setReloadForTests(reload);
  });

  afterEach(() => {
    resetUpdateStateForTests();
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it("ignores an absent or empty server version", () => {
    noteServerVersion(null);
    noteServerVersion("");
    noteServerVersion("   ");
    expect(updatePending()).toBe(false);
    expect(pendingVersion()).toBeUndefined();
  });

  it("marks a different server version as pending", () => {
    noteServerVersion(` ${differentVersion} `);
    expect(updatePending()).toBe(true);
    expect(pendingVersion()).toBe(differentVersion);
  });

  it("does not mark an equal version or clear an existing pending version", () => {
    noteServerVersion(__APP_VERSION__);
    expect(updatePending()).toBe(false);

    noteServerVersion(differentVersion);
    noteServerVersion(__APP_VERSION__);
    expect(pendingVersion()).toBe(differentVersion);
  });

  it("does not reload or write storage when no update is pending", () => {
    expect(reloadForUpdate({ view: "stats", account: "alice" })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(UPDATE_RELOAD_KEY)).toBeNull();
    expect(sessionStorage.getItem(UPDATE_RESUME_KEY)).toBeNull();
  });

  it("writes both guard and resume entries before reloading once", () => {
    noteServerVersion(differentVersion);
    expect(reloadForUpdate({ view: "stats", account: "alice" })).toBe(true);
    expect(reload).toHaveBeenCalledTimes(1);
    expect(JSON.parse(sessionStorage.getItem(UPDATE_RELOAD_KEY) ?? "null"))
      .toEqual({ version: differentVersion, at: expect.any(Number) });
    expect(JSON.parse(sessionStorage.getItem(UPDATE_RESUME_KEY) ?? "null"))
      .toEqual({ view: "stats", account: "alice", expected: differentVersion });
  });

  it("does not reload twice for the same version within five minutes", () => {
    noteServerVersion(differentVersion);
    expect(reloadForUpdate()).toBe(true);
    expect(reloadForUpdate()).toBe(false);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it.each(["getItem", "setItem"] as const)("does not reload when sessionStorage.%s throws", (method) => {
    noteServerVersion(differentVersion);
    const fail = () => {
      throw new DOMException("Storage is unavailable", "SecurityError");
    };
    vi.stubGlobal("sessionStorage", {
      getItem: method === "getItem" ? vi.fn(fail) : vi.fn(() => null),
      setItem: method === "setItem" ? vi.fn(fail) : vi.fn(),
      removeItem: vi.fn(),
      clear: vi.fn(),
      key: vi.fn(),
      length: 0,
    } satisfies Storage);
    expect(reloadForUpdate()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it("does not reload in development", () => {
    noteServerVersion(differentVersion);
    setDevForTests(true);
    expect(reloadForUpdate()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it("takes the resume entry once and then removes it", () => {
    sessionStorage.setItem(UPDATE_RESUME_KEY, JSON.stringify({ view: "stats", account: "alice", expected: differentVersion }));
    expect(takeUpdateResume()).toEqual({ view: "stats", account: "alice", expected: differentVersion });
    expect(takeUpdateResume()).toEqual({});
  });

  it("marks pending from the status endpoint header", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", {
      status: 200,
      headers: { "x-app-version": differentVersion },
    }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(checkServerVersion()).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledWith("/api/status", { cache: "no-store" });
    expect(pendingVersion()).toBe(differentVersion);
  });

  it("resolves false when the status request rejects", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    await expect(checkServerVersion()).resolves.toBe(false);
  });

  it("shares one status request between concurrent checks", async () => {
    let answer!: (response: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; }));
    vi.stubGlobal("fetch", fetchMock);

    const first = checkServerVersion();
    const second = checkServerVersion();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    answer(new Response("{}", { status: 200, headers: { "x-app-version": differentVersion } }));
    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
  });
});

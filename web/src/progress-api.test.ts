import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { DEVICE_ROOT } from "./device-library";
import { resetProgressWaitsForTests, waitForProgressSaves } from "./progress-wait";

beforeEach(resetProgressWaitsForTests);

afterEach(() => {
  resetProgressWaitsForTests();
  Reflect.deleteProperty(window, "webkit");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("progress saves and leaving", () => {
  it("tracks the final server save from an unload", async () => {
    let answer!: (response: Response) => void;
    const fetching = vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; }));
    vi.stubGlobal("fetch", fetching);
    api.saveProgressOnUnload({ key: "movie:tt1", position: 1, duration: 2, final: true });
    let waited = false;
    const waiting = waitForProgressSaves().then(() => { waited = true; });
    await Promise.resolve();
    expect(waited).toBe(false);
    answer(new Response(null, { status: 204 }));
    await waiting;
    expect(fetching).toHaveBeenCalledOnce();
  });

  it.each(["saveRemoteState", "saveRemoteStateOnUnload"] as const)("tracks the final place on a media server from %s", async (save) => {
    let answer!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { answer = resolve; })));
    void api[save]("lib", "item", { position: 60, duration: 120, final: true });
    let waited = false;
    const waiting = waitForProgressSaves().then(() => { waited = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(waited).toBe(false);
    answer(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));
    await waiting;
  });

  it("tracks a device save made through the app bridge", async () => {
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
    let answer!: (response: { status: number }) => void;
    const postMessage = vi.fn(() => new Promise<{ status: number }>((resolve) => { answer = resolve; }));
    Object.defineProperty(window, "webkit", {
      configurable: true,
      value: { messageHandlers: { stremioPocket: { postMessage } } },
    });
    const fetching = vi.fn();
    vi.stubGlobal("fetch", fetching);
    api.saveProgressOnUnload({
      key: "movie:tt1", path: `${DEVICE_ROOT}/Films/Heat.mkv`, title: "Heat", position: 1, duration: 2, final: true,
    });
    let waited = false;
    const waiting = waitForProgressSaves().then(() => { waited = true; });
    await Promise.resolve();
    expect(waited).toBe(false);
    expect(postMessage).toHaveBeenCalledOnce();
    answer({ status: 204 });
    await waiting;
    expect(fetching).not.toHaveBeenCalled();
  });
});

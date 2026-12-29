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

  describe("inside the app, when the server does not take the last place", () => {
    const last = { key: "movie:tt1", title: "Heat", position: 600, duration: 1200, final: true as const };
    const app = () => {
      const postMessage = vi.fn(async (_asked: { method: string; address: string; body?: string }) => ({ status: 204 }));
      Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioPocket: { postMessage } } } });
      return postMessage;
    };

    it.each([
      ["no connection", () => Promise.reject(new TypeError("Load failed"))],
      ["a proxy without the server", () => Promise.resolve(new Response("", { status: 502 }))],
    ])("leaves it with the app after %s", async (_name, answer) => {
      const postMessage = app();
      vi.stubGlobal("fetch", vi.fn(answer));
      void api.saveProgress(last).catch(() => undefined);
      await waitForProgressSaves();
      api.saveProgressOnUnload(last);
      await waitForProgressSaves();
      expect(postMessage.mock.calls.map(([asked]) => [asked.method, asked.address, JSON.parse(asked.body!)]))
        .toEqual(Array(2).fill(["POST", "/api/progress", { ...last, at: expect.stringMatching(/^\d{4}-.*Z$/) }]));
    });

    it("leaves it with the app once when the answer does not come in time", async () => {
      const postMessage = app();
      let fail!: (error: Error) => void;
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((_resolve, reject) => { fail = reject; })));
      api.saveProgressOnUnload(last);
      await waitForProgressSaves(20);
      expect(postMessage).toHaveBeenCalledOnce();
      fail(new TypeError("Load failed"));
      await waitForProgressSaves();
      expect(postMessage).toHaveBeenCalledOnce();
    });

    it("keeps to itself what the server took or refused, and a place in the middle", async () => {
      const postMessage = app();
      const fetching = vi.fn(async () => new Response(null, { status: 204 }));
      vi.stubGlobal("fetch", fetching);
      await api.saveProgress(last);
      fetching.mockResolvedValue(new Response(JSON.stringify({ error: "No" }), { status: 403 }));
      await api.saveProgress(last).catch(() => undefined);
      fetching.mockRejectedValue(new TypeError("Load failed"));
      await api.saveProgress({ ...last, final: undefined }).catch(() => undefined);
      await waitForProgressSaves();
      expect(postMessage).not.toHaveBeenCalled();
    });
  });
});

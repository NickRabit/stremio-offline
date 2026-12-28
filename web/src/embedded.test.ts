import { afterEach, describe, expect, it, vi } from "vitest";
import { insideApp, coverInApp, tellApp, type AppMessage } from "./embedded";

const message: AppMessage = { type: "session", account: "alice" };
const viewMessage: AppMessage = { type: "frame", view: "library", downloads: 1, following: 0, collapsed: false, scale: 1 };

afterEach(() => {
  Reflect.deleteProperty(window, "webkit");
  vi.unstubAllGlobals();
});

describe("embedded app bridge", () => {
  it.each([
    "StremioOfflinePhone/0.9.18",
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 StremioOfflinePhone/0.9.18",
    "StremioOfflinePad/0.9.18",
    "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 StremioOfflinePad/0.9.18",
  ])("recognises the native app in %s", (userAgent) => {
    vi.stubGlobal("navigator", { userAgent });
    expect(insideApp()).toBe(true);
  });

  it("does not treat a normal browser as the app", () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36" });
    const postMessage = vi.fn();
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage } } } });
    expect(insideApp()).toBe(false);
    tellApp(message);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("posts a message inside the app and tolerates a missing handler", () => {
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePad/0.9.18" });
    expect(() => tellApp(message)).not.toThrow();
    const postMessage = vi.fn();
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage } } } });
    tellApp(message);
    tellApp(viewMessage);
    expect(postMessage).toHaveBeenCalledWith(message);
    expect(postMessage).toHaveBeenCalledWith(viewMessage);
  });

  it("sends a pocket keep as a list and a drop as ids", () => {
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/0.9.18" });
    const postMessage = vi.fn();
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage } } } });
    tellApp({ type: "keep", titles: [{ kind: "library", path: "Films/Sintel.mp4" }] });
    tellApp({ type: "drop", ids: ["one", "two"] });
    expect(postMessage.mock.calls.map(([message]) => message)).toEqual([
      { type: "keep", titles: [{ kind: "library", path: "Films/Sintel.mp4" }] },
      { type: "drop", ids: ["one", "two"] },
    ]);
  });

  it("names the strongest thing over the page, and says it only when it changes", () => {
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/0.9.18" });
    const postMessage = vi.fn();
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage } } } });
    const said = () => postMessage.mock.calls.map(([{ by }]) => by);
    const question = coverInApp("question"), player = coverInApp("player"), dialog = coverInApp("dialog"), second = coverInApp("player");
    expect(said()).toEqual(["question", "player"]);
    player();
    player();
    expect(said()).toEqual(["question", "player"]);
    second();
    dialog();
    question();
    expect(said()).toEqual(["question", "player", "dialog", "question", null]);
  });
});

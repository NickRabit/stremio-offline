import { afterEach, describe, expect, it, vi } from "vitest";
import { insideApp, tellApp, type AppMessage } from "./embedded";

const message: AppMessage = { type: "session", account: "alice" };
const viewMessage: AppMessage = { type: "view", view: "library" };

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
});

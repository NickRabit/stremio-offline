import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appDrawsBars, insideApp, coverInApp, tellApp, useAppPlace, type AppMessage, type PagePlace } from "./embedded";

const message: AppMessage = { type: "session", account: "alice" };
const viewMessage: AppMessage = { type: "frame", view: "library", downloads: 1, following: 0, collapsed: false, scale: 1 };
let host: HTMLDivElement | undefined;
let root: Root | undefined;

afterEach(() => {
  if (root) act(() => root!.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
  Reflect.deleteProperty(window, "webkit");
  vi.unstubAllGlobals();
});

function Place({ place, session }: { place: PagePlace | null; session: string }) {
  useAppPlace(place, session);
  return null;
}

describe("embedded app bridge", () => {
  it.each([
    ["StremioOfflinePhone/0.9.18", true, true],
    ["Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 StremioOfflinePhone/0.9.18", true, true],
    ["StremioOfflinePad/0.9.18", true, true],
    ["Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 StremioOfflinePad/0.9.18", true, true],
    ["StremioOfflineMac/0.9.18", true, false],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) StremioOfflineMac/0.9.18", true, false],
    ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) StremioOfflineMacServer/0.9.18", false, false],
    ["Mozilla/5.0 Chrome/140.0.0.0 Safari/537.36", false, false],
  ])("recognises the native app in %s", (userAgent, app, bars) => {
    vi.stubGlobal("navigator", { userAgent });
    expect(insideApp()).toBe(app);
    expect(appDrawsBars()).toBe(bars);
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

  it("sends a place only when it changes, and starts again for another session", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
    const postMessage = vi.fn();
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage } } } });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    const place: PagePlace = { view: "resume", filter: "movies" };
    await act(async () => { root!.render(createElement(Place, { place, session: "alice" })); });
    await act(async () => { root!.render(createElement(Place, { place: { ...place }, session: "alice" })); });
    expect(postMessage.mock.calls.map(([message]) => message)).toEqual([{ type: "place", place }]);
    await act(async () => { root!.render(createElement(Place, { place: { view: "favorites", filter: "series" }, session: "alice" })); });
    await act(async () => { root!.render(createElement(Place, { place: { view: "favorites", filter: "series" }, session: "alice:new" })); });
    expect(postMessage.mock.calls.map(([message]) => message)).toEqual([
      { type: "place", place },
      { type: "place", place: { view: "favorites", filter: "series" } },
      { type: "place", place: { view: "favorites", filter: "series" } },
    ]);
  });

  it("sends no place in a browser", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 Safari/605.1.15" });
    const postMessage = vi.fn();
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage } } } });
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root!.render(createElement(Place, { place: { view: "home" }, session: "alice" })); });
    expect(postMessage).not.toHaveBeenCalled();
  });
});

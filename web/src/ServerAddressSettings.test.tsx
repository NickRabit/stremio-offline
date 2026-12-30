import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "./i18n";
import { en } from "./i18n/en";
import { ServerAddressSettings } from "./ServerAddressSettings";
import type { Session } from "./types";

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  delete window.stremioOfflineApp;
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

const render = (over: Partial<Session> = {}) =>
  act(async () => { root.render(<ServerAddressSettings session={{ username: "alice", role: "user", ...over } as Session}/>); });
const change = () => [...host.querySelectorAll("button")].find((one) => one.textContent === en["tv.changeServer"]);
const insideTheApp = () => {
  const postMessage = vi.fn();
  vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
  vi.stubGlobal("webkit", { messageHandlers: { stremioOffline: { postMessage } } });
  return postMessage;
};

describe("ServerAddressSettings", () => {
  it("shows where the page came from, without what follows the address", async () => {
    window.history.replaceState(null, "", "/media/?view=settings#x");
    await render();
    expect(host.querySelector("small")!.textContent).toBe(`${window.location.origin}/media`);
    expect(change()).toBeUndefined();
  });

  it("offers the change only in an app that can do it", async () => {
    const postMessage = insideTheApp();
    await render();
    expect(change()).toBeUndefined();
    window.stremioOfflineApp = { changesServer: true };
    await render({ username: "bob" });
    await act(async () => { change()!.click(); });
    expect(postMessage).toHaveBeenCalledWith({ type: "changeServer" });
  });

  it("has no address to show on the pages a phone keeps for itself", async () => {
    vi.stubGlobal("location", { protocol: "pocket:", href: "pocket://phone/" });
    await render();
    expect(host.textContent).toBe("");
  });

  it("shows a child the address and not the way out", async () => {
    insideTheApp();
    window.stremioOfflineApp = { changesServer: true };
    await render({ child: true });
    expect(host.textContent).toContain(window.location.origin);
    expect(change()).toBeUndefined();
  });
});

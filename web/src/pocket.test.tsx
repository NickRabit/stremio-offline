import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { savedText, saveToDevice } from "./api";
import { PocketSection } from "./PocketSection";
import { listenToPocket, pocketTitles, type PocketTitle } from "./pocket";
import { viewAllowed } from "./view-allowed";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
const render = (element: ReactElement) => act(async () => { root.render(element); });
const press = (label: string) => act(async () => { host.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click(); });
const postMessage = vi.fn();
let stop = () => undefined as void;
const say = (titles: unknown) => act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: titles })); });
const film = (over: Partial<PocketTitle> = {}): PocketTitle => ({ id: "1", path: "Films/Sintel.mp4", name: "Sintel", state: "ready", received: 0, size: 2_000_000, ...over });

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
  Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage } } } });
});
afterEach(() => { stop(); act(() => root.unmount()); host.remove(); postMessage.mockReset(); Reflect.deleteProperty(window, "webkit"); vi.unstubAllGlobals(); });

it("hands a library file to the app and says where it will be found", async () => {
  const fetching = vi.fn();
  vi.stubGlobal("fetch", fetching);
  stop = listenToPocket();
  say([]);
  expect(await saveToDevice({ path: "Films/Sintel.mp4" })).toBe("Sintel.mp4");
  expect(postMessage).toHaveBeenLastCalledWith({ type: "keep", path: "Films/Sintel.mp4" });
  expect(fetching).not.toHaveBeenCalled();
  expect(savedText("Sintel.mp4")).toContain("In this device");
});

it("leaves a browser its own way of saving", () => {
  vi.stubGlobal("navigator", { userAgent: "Safari" });
  stop = listenToPocket();
  say([film()]);
  expect(pocketTitles()).toBeNull();
  expect(savedText("Sintel.mp4")).toBe("Sintel.mp4 is downloading.");
});

it("shows how much of a film has come and why another one failed", async () => {
  const onReveal = vi.fn();
  await render(<PocketSection onReveal={onReveal} titles={[film({ state: "loading", received: 1_000_000 }), film({ id: "2", name: "Tears", state: "failed", reason: "err.pocketUnplayable" })]}/>);
  expect(host.textContent).toContain("Downloading");
  expect(host.textContent).toContain("This device cannot play this file.");
  await press("Try again");
  expect(postMessage).toHaveBeenLastCalledWith({ type: "keep", path: "Films/Sintel.mp4" });
  await act(async () => { [...host.querySelectorAll("button")].find((button) => button.textContent === "Tears")!.click(); });
  expect(onReveal).toHaveBeenCalledWith("Films/Sintel.mp4");
});

it("asks before a ready film leaves the device, and drops an unfinished one at once", async () => {
  const sure = vi.spyOn(window, "confirm").mockReturnValue(false);
  await render(<PocketSection onReveal={() => undefined} titles={[film()]}/>);
  const remove = () => press("Remove from this device");
  await remove();
  expect(postMessage).not.toHaveBeenCalled();
  sure.mockReturnValue(true);
  await remove();
  expect(postMessage).toHaveBeenLastCalledWith({ type: "drop", id: "1" });
  sure.mockClear();
  await render(<PocketSection onReveal={() => undefined} titles={[film({ id: "3", state: "loading" })]}/>);
  await remove();
  expect(sure).not.toHaveBeenCalled();
  expect(postMessage).toHaveBeenLastCalledWith({ type: "drop", id: "3" });
});

it("opens Downloads without a server, and nothing else that needs one", () => {
  const pocket = { role: "user" as const, child: true, childCatalogue: false, restricted: false, pocket: true };
  expect(viewAllowed("downloads", pocket)).toBe(true);
  expect(viewAllowed("home", pocket)).toBe(true);
  expect(viewAllowed("settings", pocket)).toBe(false);
  expect(viewAllowed("downloads", { ...pocket, pocket: false })).toBe(false);
});

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { KodiSettings } from "./KodiSettings";
import { setLocale } from "./i18n";

const clipboard = vi.hoisted(() => ({ copyText: vi.fn(() => Promise.resolve()) }));
vi.mock("./clipboard", () => clipboard);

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
  vi.unstubAllGlobals();
});

const show = async (answer: Response) => {
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(answer)));
  await act(async () => root.render(<KodiSettings onNotify={() => undefined} onError={() => undefined}/>));
};

it("offers the address of this server and copies it", async () => {
  await show(new Response("<addons/>", { headers: { "content-type": "application/xml" } }));
  expect(host.querySelector("input")?.value).toBe(`${window.location.origin}/kodi/`);
  await act(async () => host.querySelector("button")?.click());
  expect(clipboard.copyText).toHaveBeenCalledWith(`${window.location.origin}/kodi/`);
});

it("stays away when the server carries no add-on", async () => {
  await show(new Response("Not found", { status: 404 }));
  expect(host.textContent).toBe("");
  await show(new Response("<html></html>", { headers: { "content-type": "text/html" } }));
  expect(host.textContent).toBe("");
});

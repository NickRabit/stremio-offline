import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { RemoteMoveDialog, type RemoteMoveKind } from "./RemoteMoveDialog";
import { setLocale } from "./i18n";
import type { LibraryView, RemotePlacement } from "./types";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const library = (id: string, name: string): LibraryView => ({ id, name, type: "movie", root: `/${name}`, enabled: true, readOnly: false, unreachable: false, writable: true, order: 0 }) as unknown as LibraryView;
const film = (over: Partial<RemotePlacement> = {}): RemotePlacement => ({
  name: "Heavy Trip", type: "movie", server: "Living room", library: "Films", paths: ["lib_a/Heavy Trip (2018)"], folder: true, others: 0, rename: true, sees: ["lib_a/Seen"], ...over,
});

let root: Root;
let host: HTMLDivElement;
let placement: () => Response;
let reply: () => Response;
let orders: Array<{ path: string; body: unknown }>;
const onClose = vi.fn();
const onQueued = vi.fn();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  orders = [];
  onClose.mockReset();
  onQueued.mockReset();
  placement = () => json(film());
  reply = () => json({ id: "job-1" }, 202);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://app");
    if (url.pathname === "/api/library/folders") {
      const at = url.searchParams.get("path");
      return json({ path: at, folders: at === "lib_a" ? [{ path: "lib_a/Seen", name: "Seen" }, { path: "lib_a/Other", name: "Other" }] : [] });
    }
    expect(init?.method).toBe("POST");
    if (url.pathname === "/api/remote-libraries/rlib_a/items/m1/placement") return placement();
    orders.push({ path: url.pathname, body: JSON.parse(String(init?.body)) });
    return reply();
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await new Promise((done) => setTimeout(done, 0)); });
const open = async (kind: RemoteMoveKind) => {
  await act(async () => root.render(<RemoteMoveDialog kind={kind} libraryId="rlib_a" itemId="m1" label="Heavy Trip" libraries={[library("lib_a", "Films"), library("lib_b", "Other films")]}
    mayWrite={() => true} onClose={onClose} onQueued={onQueued}/>));
  await settle();
};
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]')!;
const button = (name: string) => [...dialog().querySelectorAll("button")].find((node) => node.textContent?.trim().endsWith(name))!;
const press = async (name: string) => { await act(async () => button(name).click()); await settle(); };
const outside = "Living room probably does not look into this folder, so the title may disappear from it.";

it("moves the title's folder through the linked library and says when the server would lose it", async () => {
  await open("move");
  expect(dialog().getAttribute("aria-label")).toBeTruthy();
  expect(dialog().textContent).toContain("Films on Living room");
  expect(dialog().textContent).toContain("missing on the server for a minute");
  expect(button("Move here").disabled, "it already is there").toBe(true);
  await press("Other");
  expect(dialog().textContent).toContain(outside);
  await press("Films");
  await press("Seen");
  expect(dialog().textContent).not.toContain(outside);
  await press("Move here");
  expect(orders).toEqual([{ path: "/api/remote-libraries/rlib_a/items/m1/move", body: { paths: ["lib_a/Heavy Trip (2018)"], target: "lib_a/Seen" } }]);
  expect(onQueued).toHaveBeenCalledWith("job-1");
  expect(onClose).toHaveBeenCalled();
});

it("counts the other videos of the folder and keeps a refusal in the dialog", async () => {
  placement = () => json(film({ others: 3 }));
  reply = () => json({ error: "changed", messageKey: "err.remoteMoveChanged" }, 409);
  await open("move");
  expect(dialog().textContent).toContain("3 more videos");
  await press("Seen");
  await press("Move here");
  expect(dialog().querySelector('[role="alert"]')!.textContent).toBe("The title or its files have changed. Try again.");
  expect(onQueued).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

it("renames the folder, offered with the name it has", async () => {
  await open("rename");
  const input = dialog().querySelector("input")!;
  expect(input.value).toBe("Heavy Trip (2018)");
  expect(dialog().textContent).toContain("not the title on the server");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Heavy Trip 2");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press("Rename");
  expect(orders).toEqual([{ path: "/api/remote-libraries/rlib_a/items/m1/rename", body: { paths: ["lib_a/Heavy Trip (2018)"], name: "Heavy Trip 2" } }]);
  expect(onQueued).toHaveBeenCalledWith("job-1");
});

it("does not rename loose files at once, and shows why the server's title cannot be moved", async () => {
  placement = () => json(film({ paths: ["lib_a/a.mkv", "lib_a/b.mkv"], folder: false, rename: false }));
  await open("rename");
  expect(dialog().querySelector("input")).toBeNull();
  expect(dialog().querySelector('[role="alert"]')!.textContent).toContain("several files without a folder");
  placement = () => json({ error: "x", messageKey: "err.remoteMoveUnclear" }, 409);
  await act(async () => root.render(null));
  await open("move");
  expect(dialog().querySelector('[role="alert"]')!.textContent).toContain("do not make one title");
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { RemoteDeleteDialog, type RemoteDeleteTarget } from "./RemoteDeleteDialog";
import { setLocale } from "./i18n";
import type { RemoteDeletion } from "./types";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const film = (over: Partial<RemoteDeletion> = {}): RemoteDeletion => ({
  token: "t1", name: "Heavy Trip", type: "movie", server: "Living room", library: "Films", episodes: 0, versions: 1, ...over,
});

let root: Root;
let host: HTMLDivElement;
let preview: (id: string) => Response;
let remove: (body: Record<string, unknown>) => Response | Promise<Response>;
let previews: string[];
let removals: Array<{ id: string; body: Record<string, unknown> }>;
const onClose = vi.fn();
const onDeleted = vi.fn();

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  previews = [];
  removals = [];
  onClose.mockReset();
  onDeleted.mockReset();
  preview = () => json(film({ token: `t${previews.length}` }));
  remove = () => json({ outcome: "deleted" });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const [, id, step] = /\/api\/remote-libraries\/rlib_a\/items\/([^/]+)\/(deletion|delete)$/.exec(String(input))!;
    expect(init?.method).toBe("POST");
    if (step === "deletion") { previews.push(id!); return preview(id!); }
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    removals.push({ id: id!, body });
    return remove(body);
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
const open = async (targets: RemoteDeleteTarget[] = [{ id: "m1", label: "Heavy Trip" }]) => {
  await act(async () => root.render(<RemoteDeleteDialog libraryId="rlib_a" targets={targets} onClose={onClose} onDeleted={onDeleted}/>));
  await settle();
};
const card = () => document.querySelector<HTMLElement>(".remote-delete-card")!;
const confirm = () => card().querySelector<HTMLButtonElement>("button.primary.danger");
const press = async () => { await act(async () => confirm()!.click()); await settle(); };
const write = async (text: string) => {
  const input = card().querySelector<HTMLInputElement>("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("deleting on the media server", () => {
  it("says it does not know when the answer got lost, and offers no second try", async () => {
    remove = () => { throw new TypeError("network"); };
    await open();
    await press();
    expect(card().querySelector("[role=alert]")!.textContent).toContain("did not say");
    expect(confirm()).toBeNull();
    expect(removals).toHaveLength(1);
    expect(previews).toHaveLength(1);
  });

  it("names the title, its library and server, and deletes with the confirmation it was given", async () => {
    await open();
    expect(card().textContent).toContain("Heavy Trip");
    expect(card().textContent).toContain("Films on Living room");
    expect(card().textContent).toContain("cannot be undone");
    expect(card().querySelector("input"), "a single file asks for no typing").toBeNull();
    await press();
    expect(removals).toEqual([{ id: "m1", body: { token: "t1" } }]);
    expect(onDeleted).toHaveBeenCalledWith("m1", "“Heavy Trip” was deleted from the server.");
  });

  it("names the whole folder and waits for the title to be typed", async () => {
    preview = () => json(film({ folder: "Heavy Trip (2018)", versions: 2, confirmTitle: "Heavy Trip" }));
    await open();
    expect(card().querySelector(".notice")!.textContent).toContain("the whole folder “Heavy Trip (2018)”");
    expect(card().textContent).toContain("All 2 versions");
    expect(confirm()!.disabled).toBe(true);
    await write("Heavy");
    expect(confirm()!.disabled).toBe(true);
    await write("  heavy   TRIP ");
    expect(confirm()!.disabled).toBe(false);
    await press();
    expect(removals[0]!.body).toEqual({ token: "t1", title: "  heavy   TRIP " });
  });

  it("reads again what a show loses when another part of it is picked", async () => {
    preview = (id) => json(id === "e1"
      ? film({ type: "episode", name: "Pilot", seriesName: "Skyline" })
      : film({ token: "show", type: "series", name: "Skyline", folder: "Skyline", episodes: 12, versions: 12, confirmTitle: "Skyline" }));
    await open([{ id: "e1", label: "Only the episode" }, { id: "s1", label: "The whole series" }]);
    expect(card().textContent).toContain("Skyline · Pilot");
    const select = card().querySelector("select")!;
    await act(async () => { select.value = "s1"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await settle();
    expect(previews).toEqual(["e1", "s1"]);
    expect(card().textContent).toContain("12 episodes go with it.");
    expect(card().textContent, "twelve files of twelve episodes are no extra versions").not.toContain("versions");
    await write("Skyline");
    await press();
    expect(removals).toEqual([{ id: "s1", body: { token: "show", title: "Skyline" } }]);
  });

  it("says why a title cannot be deleted and offers nothing to press", async () => {
    preview = () => json({ error: "no", messageKey: "err.remoteDeleteSharedFolder" }, 409);
    await open();
    expect(card().querySelector("[role=alert]")!.textContent).toContain("other titles too");
    expect(confirm()!.disabled).toBe(true);
  });

  it("looks again after a refused delete and never repeats it by itself", async () => {
    remove = () => json({ error: "changed", messageKey: "err.remoteDeleteChanged" }, 409);
    await open();
    await press();
    expect(removals).toHaveLength(1);
    expect(previews).toEqual(["m1", "m1"]);
    expect(card().querySelector("[role=alert]")!.textContent).toContain("have changed");
    expect(onDeleted).not.toHaveBeenCalled();
    remove = () => json({ outcome: "deleted" });
    await press();
    expect(removals.map((entry) => entry.body.token)).toEqual(["t1", "t2"]);
  });

  it("offers no second try when the server did not say what it did", async () => {
    remove = () => json({ outcome: "unknown" });
    await open();
    await press();
    expect(card().querySelector("[role=alert]")!.textContent).toContain("did not say");
    expect(confirm()).toBeNull();
    expect(previews).toHaveLength(1);
    expect(onDeleted).not.toHaveBeenCalled();
  });

  it("does not close while the server is deleting", async () => {
    let finish!: (value: Response) => void;
    remove = () => new Promise<Response>((done) => { finish = done; });
    await open();
    await act(async () => confirm()!.click());
    expect(confirm()!.disabled).toBe(true);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(onClose).not.toHaveBeenCalled();
    finish(json({ outcome: "not-deleted" }));
    await settle();
    expect(card().querySelector("[role=alert]")!.textContent).toContain("still on the server");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

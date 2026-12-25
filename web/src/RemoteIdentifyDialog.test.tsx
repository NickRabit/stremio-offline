import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { RemoteIdentifyDialog } from "./RemoteIdentifyDialog";
import { setLocale } from "./i18n";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let root: Root;
let host: HTMLDivElement;
let search: (body: Record<string, unknown>) => Response;
let apply: (body: Record<string, unknown>) => Response | Promise<Response>;
let searches: Array<Record<string, unknown>>;
let applied: Array<Record<string, unknown>>;
const onClose = vi.fn();
const onDone = vi.fn();

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  searches = [];
  applied = [];
  onClose.mockReset();
  onDone.mockReset();
  search = () => json({ token: `t${searches.length}`, name: "Metropolis", type: "movie", server: "Living room", library: "Films", items: [
    { id: "0", name: "Metropolis", year: 1927, source: "TheMovieDb", overview: "A city of two halves.", poster: "/api/images/p" },
    { id: "1", name: "Metropolis", year: 2001 },
  ] });
  apply = () => json({ outcome: "changed", itemId: "m1", name: "Metropolis" });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const [, step] = /\/api\/remote-libraries\/rlib_a\/items\/m1\/(matches|match)$/.exec(String(input))!;
    expect(init?.method).toBe("POST");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (step === "matches") { searches.push(body); return search(body); }
    applied.push(body);
    return apply(body);
  }));
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(<RemoteIdentifyDialog libraryId="rlib_a" item={{ id: "m1", name: "Metropolis", year: 1927 }} onClose={onClose} onDone={onDone}/>));
  await settle();
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { for (let i = 0; i < 6; i += 1) await new Promise((done) => setTimeout(done, 0)); });
const card = () => document.querySelector<HTMLElement>(".remote-identify-card")!;
const rows = () => [...card().querySelectorAll<HTMLButtonElement>(".identify-results button")];
const main = () => card().querySelector<HTMLButtonElement>("footer .primary");
const click = async (node: HTMLElement) => { await act(async () => node.click()); await settle(); };
const write = async (index: number, text: string) => act(async () => {
  const input = card().querySelectorAll<HTMLInputElement>("input")[index]!;
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
});
const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });

describe("identifying on the media server", () => {
  it("searches for the name it has and sends only the row that was picked", async () => {
    expect(searches).toEqual([{ title: "Metropolis", year: 1927 }]);
    expect(card().textContent).toContain("Films on Living room");
    expect(main()!.disabled, "nothing is picked for the viewer").toBe(true);
    await click(rows()[0]!);
    expect(card().textContent).toContain("A city of two halves.");
    expect(card().textContent).toContain("for everybody who uses the server");
    await click(main()!);
    expect(applied).toEqual([{ token: "t1", id: "0" }]);
    expect(onDone).toHaveBeenCalledWith({ outcome: "changed", itemId: "m1", name: "Metropolis" });
  });

  it("searches again by another name and drops the pick", async () => {
    await click(rows()[1]!);
    await write(0, " tt0017136 ");
    await write(1, "");
    await click(card().querySelector<HTMLButtonElement>("button[type=submit]")!);
    expect(searches[1]).toEqual({ title: "tt0017136" });
    expect(main()!.disabled).toBe(true);
  });

  it("says that nothing was found, and why a search failed", async () => {
    search = () => json({ token: "t", name: "Metropolis", type: "movie", server: "Living room", library: "Films", items: [] });
    await click(card().querySelector<HTMLButtonElement>("button[type=submit]")!);
    expect(card().textContent).toContain("The server found nothing");
    search = () => json({ error: "no", messageKey: "err.remoteChangeNotAllowed" }, 403);
    await click(card().querySelector<HTMLButtonElement>("button[type=submit]")!);
    expect(card().querySelector("[role=alert]")!.textContent).toContain("may not change this title");
    expect(rows()).toHaveLength(0);
  });

  it("joins two titles only after saying what that means", async () => {
    apply = (body) => body.join ? json({ outcome: "joined", itemId: "m9", name: "Metropolis" }) : json({ error: "joins", messageKey: "err.remoteMatchJoins" }, 409);
    await click(rows()[0]!);
    await click(main()!);
    expect(onDone).not.toHaveBeenCalled();
    expect(card().querySelector("footer .notice")!.textContent).toContain("If you delete it later, all of them go");
    await click(rows()[1]!);
    expect(main()!.textContent, "another pick asks again").toBe("Use this title");
    await click(main()!);
    await click(main()!);
    expect(applied.map(({ id, join }) => [id, join])).toEqual([["0", undefined], ["1", undefined], ["1", true]]);
    expect(onDone).toHaveBeenCalledWith({ outcome: "joined", itemId: "m9", name: "Metropolis" });
  });

  it("searches again when the title changed meanwhile, and never applies by itself", async () => {
    apply = () => json({ error: "changed", messageKey: "err.remoteMatchChanged" }, 409);
    await click(rows()[0]!);
    await click(main()!);
    expect(searches).toHaveLength(2);
    expect(applied).toHaveLength(1);
    expect(card().querySelector("[role=alert]")!.textContent).toContain("Pick again");
    expect(main()!.disabled).toBe(true);
  });

  it("offers no second try when the server did not say what it did", async () => {
    apply = () => json({ outcome: "unknown" });
    await click(rows()[0]!);
    await click(main()!);
    expect(card().querySelector("[role=alert]")!.textContent).toContain("did not say");
    expect(main()).toBeNull();
    await escape();
    expect(onDone, "the listing behind is read again").toHaveBeenCalledWith({ outcome: "unknown" });
  });

  it("says it does not know when the answer got lost, and has the listing read again", async () => {
    apply = () => { throw new TypeError("network"); };
    await click(rows()[0]!);
    await click(main()!);
    expect(card().querySelector("[role=alert]")!.textContent).toContain("did not say");
    expect(main()).toBeNull();
    await escape();
    expect(onDone).toHaveBeenCalledWith({ outcome: "unknown" });
  });

  it("does not close while the server is changing the title", async () => {
    let finish!: (value: Response) => void;
    apply = () => new Promise<Response>((done) => { finish = done; });
    await click(rows()[0]!);
    await act(async () => main()!.click());
    await escape();
    expect(onClose).not.toHaveBeenCalled();
    finish(json({ outcome: "not-changed" }));
    await settle();
    expect(card().querySelector("[role=alert]")!.textContent).toContain("did not change");
    await escape();
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

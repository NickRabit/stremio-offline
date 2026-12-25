import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ListImportDialog, MdblistListDialog } from "./ListDialogs";
import { api } from "./api";
import { setLocale } from "./i18n";
import type { ListSummary } from "./types";

const list = (over: Partial<ListSummary> = {}): ListSummary => ({
  id: "lst_new",
  name: "Weekend",
  sort: "manual",
  own: true,
  editable: true,
  owner: { id: "me", name: "Ada" },
  pinned: false,
  count: 2,
  posters: [],
  updatedAt: "2026-01-01T00:00:00.000Z",
  shares: [],
  ...over,
});

const found = [
  { id: 12, name: "Weekend films", user: "ada", slug: "weekend", items: 2, mediatype: "movie" as const, url: "https://mdblist.com/lists/ada/weekend" },
  { id: 13, name: "Weekend series", user: "ada", slug: "weekend-series", items: 4, mediatype: "show" as const, url: "https://mdblist.com/lists/ada/weekend-series" },
];

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const flush = async () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const setInput = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("MDBList dialog", () => {
  it("waits for Find, shows both list kinds and can link or copy", async () => {
    const onCreated = vi.fn();
    vi.spyOn(api, "resolveMdblist").mockResolvedValue({ lists: found });
    vi.spyOn(api, "createList").mockImplementation(async (body) => ({
      ...list({ source: body.source?.mode === "link" ? { kind: "mdblist", url: found[0]!.url } : undefined }),
      fetched: { skipped: 1, truncated: false },
    }));
    await act(async () => { root.render(<MdblistListDialog onClose={() => undefined} onCreated={onCreated}/>); });
    const address = host.querySelector<HTMLInputElement>('input[aria-label="MDBList list address"]')!;
    await setInput(address, found[0]!.url);
    expect(api.resolveMdblist).not.toHaveBeenCalled();
    const find = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Find")!;
    await act(async () => { find.click(); await Promise.resolve(); });
    expect(api.resolveMdblist).toHaveBeenCalledWith(found[0]!.url);
    const rows = host.querySelectorAll(".list-mdblist-result");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("Weekend films");
    expect(rows[1]?.textContent).toContain("Series");

    const link = [...rows[0]!.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Link")!;
    await act(async () => { link.click(); await Promise.resolve(); });
    expect(api.createList).toHaveBeenCalledWith({ source: { kind: "mdblist", id: 12, mode: "link" } });
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "lst_new" }), { skipped: 1, truncated: false });

    const copy = [...rows[1]!.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Copy once")!;
    await act(async () => { copy.click(); await Promise.resolve(); });
    expect(api.createList).toHaveBeenCalledWith({ source: { kind: "mdblist", id: 13, mode: "copy" } });
  });
});

describe("list import dialog", () => {
  it("posts file text with the default name and shows every result count", async () => {
    const onCreated = vi.fn();
    vi.spyOn(api, "importList").mockResolvedValue({
      list: list({ id: "lst_imported", name: "Imported list" }),
      added: 3,
      duplicates: 2,
      skipped: 1,
      overLimit: 4,
      unmatchedCount: 52,
      unmatched: [{ name: "Missing", year: "1999" }],
    });
    await act(async () => {
      root.render(<ListImportDialog lists={[]} onClose={() => undefined} onCreated={onCreated}/>);
    });
    const text = "Position,Const,Title,Year,Title Type\n1,tt0000001,One,2020,Movie";
    const file = new File([text], "import.csv", { type: "text/csv" });
    Object.defineProperty(file, "text", { value: async () => text });
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); await Promise.resolve(); });
    const run = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Import"))!;
    await act(async () => { run.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(api.importList).toHaveBeenCalledWith({ text, name: "Imported list" });
    expect(onCreated).toHaveBeenCalledWith(expect.objectContaining({ id: "lst_imported" }));
    expect(host.textContent).toContain("Added 3, already there 2, skipped 1, not found 52");
    expect(host.textContent).toContain("4 did not fit");
    expect(host.textContent).toContain("Missing (1999)");
  });

  it("says why an empty file cannot be imported", async () => {
    await act(async () => {
      root.render(<ListImportDialog lists={[]} onClose={() => undefined} onCreated={() => undefined}/>);
    });
    const file = new File([""], "empty.csv", { type: "text/csv" });
    Object.defineProperty(file, "text", { value: async () => "" });
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); await Promise.resolve(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("not an IMDb or Letterboxd export");
  });

  it("sends the name the user typed and warns when Letterboxd cannot be matched", async () => {
    vi.spyOn(api, "importList").mockResolvedValue({
      list: list({ id: "lst_watch", name: "My watchlist" }),
      added: 1, duplicates: 0, skipped: 0, overLimit: 0, unmatchedCount: 0, unmatched: [],
    });
    await act(async () => {
      root.render(<ListImportDialog lists={[]} tmdb={false} onClose={() => undefined} onCreated={() => undefined}/>);
    });
    expect(host.textContent).toContain("A Letterboxd file needs a TMDB key");
    const text = "Date,Name,Year,Letterboxd URI\n2026-01-01,Heat,1995,https://letterboxd.com/film/heat/";
    const file = new File([text], "watchlist.csv", { type: "text/csv" });
    Object.defineProperty(file, "text", { value: async () => text });
    const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); await Promise.resolve(); });
    const name = host.querySelector<HTMLInputElement>('input[maxlength="100"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(name, "  My watchlist ");
      name.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const run = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Import"))!;
    await act(async () => { run.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(api.importList).toHaveBeenCalledWith({ text, name: "My watchlist" });
  });
});

it("imports the file chosen last, also when the one before reads slower", async () => {
  let slow = (_text: string) => {};
  const send = vi.spyOn(api, "importList").mockRejectedValue(new Error("stop"));
  await act(async () => { root.render(<ListImportDialog lists={[]} onClose={() => undefined} onCreated={() => undefined}/>); });
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  const choose = async (name: string, text: () => Promise<string>) => {
    const file = new File(["x"], name, { type: "text/csv" });
    Object.defineProperty(file, "text", { value: text });
    Object.defineProperty(input, "files", { configurable: true, value: [file] });
    await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  };
  await choose("first.csv", () => new Promise((done) => { slow = done; }));
  await choose("second.csv", async () => "second");
  await act(async () => { slow("first"); });
  await act(async () => { host.querySelector<HTMLButtonElement>(".dialog-foot .primary")!.click(); });
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ text: "second" }));
});

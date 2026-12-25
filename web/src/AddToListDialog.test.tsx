import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { AddToListDialog, type AddToListTitle } from "./AddToListDialog";
import { ApiError, api } from "./api";
import { setLocale } from "./i18n";
import type { ListSummary } from "./types";

const list = (id: string, name: string, own = true): ListSummary => ({
  id, name, sort: "manual", own, owner: { id: own ? "me" : "other", name: own ? "Me" : "Other" },
  editable: true, pinned: false, count: 0, posters: [], updatedAt: "2026-01-01T00:00:00.000Z",
  ...(own ? { shares: [] } : {}),
});

const title: AddToListTitle = {
  type: "movie", id: "tt1", name: "Heat", year: "1995", poster: "/heat.jpg",
  origin: { kind: "remote", libraryId: "rlib_a" },
};

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  vi.spyOn(api, "lists").mockResolvedValue({ lists: [list("a", "Favourites"), list("b", "Weekend"), list("c", "Shared", false)], available: true, mdblist: true, tmdb: true });
  vi.spyOn(api, "listsContaining").mockResolvedValue(["a"]);
  vi.spyOn(api, "addToList").mockResolvedValue({
    type: "movie", id: "tt1", name: "Heat", year: "1995", addedAt: "2026-01-01T00:00:00.000Z", available: [],
  });
  vi.spyOn(api, "removeFromList").mockResolvedValue();
  vi.spyOn(api, "createList").mockResolvedValue(list("new", "New list"));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
});

const flush = async () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const render = async () => {
  await act(async () => { root.render(<AddToListDialog title={title} onClose={() => undefined}/>); });
  await flush();
};
const checkbox = (name: string) => {
  const label = [...host.querySelectorAll("label")].find((element) => element.textContent?.trim() === name);
  return label?.querySelector<HTMLInputElement>('input[type="checkbox"]');
};

describe("AddToListDialog", () => {
  it("checks the own lists that already contain the title", async () => {
    await render();
    expect(api.listsContaining).toHaveBeenCalledWith("movie", "tt1");
    expect(checkbox("Favourites")?.checked).toBe(true);
    expect(checkbox("Weekend")?.checked).toBe(false);
    expect(checkbox("Shared")).toBeUndefined();
  });

  it("offers an editable Trakt list and leaves a read-only MDBList out", async () => {
    const trakt = list("trakt", "Trakt watchlist");
    trakt.source = { kind: "trakt", url: "https://trakt.tv/users/ada/watchlist" };
    const linked = list("linked", "MDBList");
    linked.editable = false;
    linked.source = { kind: "mdblist", url: "https://mdblist.com/lists/ada/weekend" };
    vi.mocked(api.lists).mockResolvedValueOnce({
      lists: [linked, trakt, list("own", "Own")],
      available: true,
      mdblist: true,
      tmdb: true,
    });
    await render();
    expect(checkbox("MDBList")).toBeUndefined();
    expect(checkbox("Trakt watchlist")).toBeDefined();
    expect(checkbox("Own")).toBeDefined();
  });

  it("adds and removes immediately with the title's origin", async () => {
    await render();
    await act(async () => { checkbox("Weekend")!.click(); await Promise.resolve(); });
    expect(api.addToList).toHaveBeenCalledWith("b", expect.objectContaining({ id: "tt1", origin: { kind: "remote", libraryId: "rlib_a" } }));
    expect(checkbox("Weekend")?.checked).toBe(true);

    await act(async () => { checkbox("Favourites")!.click(); await Promise.resolve(); });
    expect(api.removeFromList).toHaveBeenCalledWith("a", "movie", "tt1");
    expect(checkbox("Favourites")?.checked).toBe(false);
  });

  it("reverts a failed change and shows the translated server message", async () => {
    vi.mocked(api.removeFromList).mockRejectedValueOnce(new ApiError("gone", 404, undefined, "err.listNotFound"));
    await render();
    await act(async () => { checkbox("Favourites")!.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(checkbox("Favourites")?.checked).toBe(true);
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("This list does not exist.");
  });

  it("creates a list and adds the title in one go", async () => {
    await render();
    const input = host.querySelector<HTMLInputElement>('input[aria-label="New list"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, "New list");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const create = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Create")!;
    await act(async () => { create.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(api.createList).toHaveBeenCalledWith({ name: "New list" });
    expect(api.addToList).toHaveBeenCalledWith("new", title);
    expect(checkbox("New list")?.checked).toBe(true);
  });

  it("stays open while a change or a new list is still saving, so a failure is still shown", async () => {
    const onClose = vi.fn();
    let finishAdd!: () => void;
    vi.mocked(api.addToList).mockImplementationOnce(() => new Promise((resolve, reject) => {
      finishAdd = () => reject(new ApiError("gone", 404, undefined, "err.listNotFound"));
    }));
    await act(async () => { root.render(<AddToListDialog title={title} onClose={onClose}/>); });
    await flush();
    await act(async () => { checkbox("Weekend")!.click(); await Promise.resolve(); });

    const overlay = host.querySelector<HTMLElement>('[role="dialog"]')!;
    const tryToClose = () => act(() => {
      overlay.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      overlay.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      host.querySelectorAll<HTMLButtonElement>('button[aria-label="Close"], .dialog-foot button').forEach((button) => button.click());
    });
    tryToClose();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => { finishAdd(); await Promise.resolve(); await Promise.resolve(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("This list does not exist.");

    let finishCreate!: () => void;
    vi.mocked(api.createList).mockImplementationOnce(() => new Promise((resolve) => { finishCreate = () => resolve(list("new", "New list")); }));
    const input = host.querySelector<HTMLInputElement>('input[aria-label="New list"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Late night");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { host.querySelector<HTMLFormElement>(".add-to-list-new")!.requestSubmit(); await Promise.resolve(); });
    tryToClose();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => { finishCreate(); });
    await flush();
    act(() => { overlay.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the unavailable state without list controls", async () => {
    vi.mocked(api.lists).mockResolvedValueOnce({ lists: [], available: false, mdblist: false, tmdb: false });
    await render();
    expect(host.textContent).toContain("Lists cannot be stored on this server right now.");
    expect(host.querySelector('.add-to-list-new')).toBeNull();
  });

  it("says the lists could not be read and reads them again", async () => {
    vi.mocked(api.lists).mockRejectedValueOnce(new Error("The server is not answering."));
    await render();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("The server is not answering.");
    expect(host.textContent).not.toContain("cannot be saved");
    await act(async () => { [...host.querySelectorAll("button")].find((item) => item.textContent === "Try again")!.click(); });
    await flush();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(checkbox("Favourites")?.checked).toBe(true);
  });
});

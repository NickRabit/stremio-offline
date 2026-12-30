import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ChildModeProvider } from "./child-mode";
import { ListsPage, TRAKT_POLL_MS } from "./ListsPage";
import { readPlace, showPlace } from "./page-places";
import { api } from "./api";
import { localeTag, setLocale } from "./i18n";
import { KeepListButton } from "./KeepListDialog";
import { listenToPocket } from "./pocket";
import type { ListItemView, ListSummary, SourceProfile } from "./types";

const list = (over: Partial<ListSummary> = {}): ListSummary => ({
  id: "lst_own", name: "Weekend", sort: "manual", own: true, owner: { id: "me", name: "Ada" },
  editable: true, pinned: false, count: 3, posters: [], updatedAt: "2026-01-01T00:00:00.000Z",
  shares: [], ...over,
});

const item = (type: "movie" | "series", id: string, name: string, over: Partial<ListItemView> = {}): ListItemView => ({
  type, id, name, addedAt: "2026-01-01T00:00:00.000Z", available: ["local"], ...over,
});

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  vi.spyOn(api, "pinList").mockResolvedValue({ pinned: true });
  vi.spyOn(api, "updateList").mockImplementation(async (id, patch) => list({
    id,
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(typeof patch.description === "string" ? { description: patch.description } : {}),
    ...(patch.sort !== undefined ? { sort: patch.sort } : {}),
    ...(patch.shares !== undefined ? { shares: patch.shares.map((shareId) => ({ id: shareId, name: shareId })) } : {}),
  }));
  vi.spyOn(api, "reorderList").mockResolvedValue();
  vi.spyOn(api, "removeFromList").mockResolvedValue();
  vi.spyOn(api, "deleteList").mockResolvedValue();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const flush = async () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const render = async (
  onPinned = () => undefined,
  covered = false,
  sourceProfiles?: SourceProfile[],
  pocket = false,
  onOpenTitle = () => undefined,
) => {
  const page = <ListsPage covered={covered} sourceProfiles={sourceProfiles} shape="poster" onToggleShape={() => undefined} onOpenTitle={onOpenTitle} onPinned={onPinned}/>;
  await act(async () => {
    root.render(pocket ? <ChildModeProvider child catalogue pocket>{page}</ChildModeProvider> : page);
  });
  await flush();
};
const tile = (name: string) => [...host.querySelectorAll<HTMLButtonElement>(".list-tile .browse-open")]
  .find((button) => button.querySelector("strong")?.textContent === name);
const open = async (name: string) => {
  await act(async () => { tile(name)!.click(); });
  await flush();
};
const titleTile = (name: string) => [...host.querySelectorAll<HTMLElement>(".list-title-tile")]
  .find((element) => element.querySelector("strong")?.textContent === name)!;
const press = async (button: HTMLButtonElement, key: string) => {
  button.focus();
  await act(async () => {
    button.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    button.click();
    button.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }));
  });
};
const menuAction = async (name: string, action: string) => {
  const article = titleTile(name);
  await act(async () => { article.querySelector<HTMLButtonElement>(".browse-menu")!.click(); });
  const button = [...article.querySelectorAll<HTMLButtonElement>(".browse-actions button")]
    .find((candidate) => candidate.textContent?.includes(action))!;
  await act(async () => { button.click(); await Promise.resolve(); await Promise.resolve(); });
};

describe("ListsPage", () => {
  function RequestedList({ onOpenList }: { onOpenList?: (id: string | null) => void }) {
    const [openList, setOpenList] = useState<string | null>("a");
    return <ListsPage openList={openList} onOpenList={(id) => { onOpenList?.(id); setOpenList(id); }}
      shape="poster" onToggleShape={() => undefined} onOpenTitle={() => undefined}/>;
  }

  it("opens a list asked for by its parent and reports what is open", async () => {
    vi.spyOn(api, "lists").mockResolvedValue({
      available: true, mdblist: false, tmdb: false, lists: [list({ id: "a", name: "Mine" })],
    });
    vi.spyOn(api, "list").mockResolvedValue({ list: list({ id: "a", name: "Mine" }), items: [], total: 0 });
    const onOpenList = vi.fn();
    await act(async () => {
      root.render(<ListsPage openList="a" onOpenList={onOpenList} shape="poster" onToggleShape={() => undefined} onOpenTitle={() => undefined}/>);
    });
    await flush();
    expect(host.querySelector(".list-detail-heading h2")?.textContent).toBe("Mine");
    expect(onOpenList).toHaveBeenLastCalledWith("a");
  });

  it("stays on the overview when the list asked for is gone", async () => {
    vi.spyOn(api, "lists").mockResolvedValue({
      available: true, mdblist: false, tmdb: false, lists: [list({ id: "a", name: "Mine" })],
    });
    const get = vi.spyOn(api, "list");
    const onOpenList = vi.fn();
    await act(async () => {
      root.render(<ListsPage openList="missing" onOpenList={onOpenList} shape="poster" onToggleShape={() => undefined} onOpenTitle={() => undefined}/>);
    });
    await flush();
    expect(host.querySelector(".list-detail-view")).toBeNull();
    expect(host.querySelector(".lists-view")).not.toBeNull();
    expect(get).not.toHaveBeenCalled();
    expect(onOpenList).toHaveBeenLastCalledWith(null);
  });

  it("keeps a requested list through a failed overview and opens it after Try again", async () => {
    const onOpenList = vi.fn();
    vi.spyOn(api, "lists").mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ available: true, mdblist: false, tmdb: false, lists: [list({ id: "a", name: "Mine" })] });
    vi.spyOn(api, "list").mockResolvedValue({ list: list({ id: "a", name: "Mine" }), items: [], total: 0 });
    await act(async () => { root.render(<RequestedList onOpenList={onOpenList}/>); });
    await flush();
    expect(host.querySelector(".list-detail-view")).toBeNull();
    expect(host.textContent).toContain("offline");
    expect(onOpenList).not.toHaveBeenCalledWith(null);
    await act(async () => { host.querySelector<HTMLButtonElement>(".empty button")!.click(); });
    await flush();
    expect(host.querySelector(".list-detail-heading h2")?.textContent).toBe("Mine");
    expect(onOpenList).toHaveBeenLastCalledWith("a");
  });

  it("groups own and shared lists with counts and owner names", async () => {
    vi.spyOn(api, "lists").mockResolvedValue({
      available: true,
      mdblist: true,
      tmdb: true,
      lists: [
        list({ id: "a", name: "Mine", count: 2 }),
        list({ id: "b", name: "Friends", own: false, count: 4, owner: { id: "other", name: "Bob" }, shares: undefined }),
      ],
    });
    await render();
    const sections = host.querySelectorAll(".lists-section");
    expect(sections[0]!.querySelector("h3")!.textContent).toBe("My lists");
    expect(sections[0]!.textContent).toContain("2 titles");
    expect(sections[1]!.querySelector("h3")!.textContent).toBe("Shared with me");
    expect(sections[1]!.textContent).toContain("4 titles");
    expect(sections[1]!.textContent).toContain("From Bob");
  });

  it("shows empty and unavailable states", async () => {
    vi.spyOn(api, "lists").mockResolvedValueOnce({ available: true, mdblist: true, tmdb: true, lists: [] });
    await render();
    expect(host.textContent).toContain("No lists yet");
    act(() => root.unmount());
    root = createRoot(host);
    vi.mocked(api.lists).mockResolvedValueOnce({ available: false, mdblist: false, tmdb: false, lists: [] });
    await render();
    expect(host.textContent).toContain("Lists cannot be stored on this server right now.");
    expect([...host.querySelectorAll("button")].some((button) => button.textContent?.includes("New list"))).toBe(false);
  });

  it("offers another try when the lists could not be read, without blaming the storage", async () => {
    vi.spyOn(api, "lists").mockRejectedValueOnce(new Error("The server is away"))
      .mockResolvedValueOnce({ available: true, mdblist: true, tmdb: true, lists: [] });
    await render();
    expect(host.querySelector(".empty h3")!.textContent).toBe("The server is away");
    expect(host.textContent).not.toContain("Lists cannot be stored on this server right now.");
    await act(async () => { host.querySelector<HTMLButtonElement>(".empty button")!.click(); });
    expect(host.textContent).toContain("No lists yet");
  });

  it("offers another try when one list could not be read", async () => {
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: false, tmdb: true, lists: [list({ id: "a", name: "Mine", count: 1 })] });
    vi.spyOn(api, "list").mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({ list: list({ id: "a", name: "Mine", count: 0 }), items: [], total: 0 });
    await render();
    await open("Mine");
    const again = [...host.querySelectorAll<HTMLButtonElement>("[role=alert] button")].find((button) => button.textContent === "Try again")!;
    await act(async () => { again.click(); });
    await flush();
    expect(host.querySelector(".list-detail-heading h2")?.textContent).toBe("Mine");
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("keeps owner controls off a shared list", async () => {
    const onPinned = vi.fn();
    const shared = list({ id: "shared", name: "Friends", own: false, owner: { id: "other", name: "Bob" }, shares: undefined });
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [shared] });
    vi.spyOn(api, "list").mockResolvedValue({ list: shared, items: [item("movie", "tt1", "Heat")], total: 1 });
    await render(onPinned);
    await open("Friends");
    expect(host.querySelector(".list-detail-actions")!.textContent).toContain("Pin to Home");
    expect(host.querySelector(".list-detail-actions")!.textContent).not.toContain("Edit");
    expect(host.querySelector(".list-detail-actions")!.textContent).not.toContain("Share");
    expect(host.querySelector(".list-detail-actions")!.textContent).not.toContain("Delete list");
    expect(host.querySelector(".list-title-tile .browse-menu")).toBeNull();
    await act(async () => { host.querySelector<HTMLButtonElement>(".list-detail-actions button")!.click(); await Promise.resolve(); });
    expect(api.pinList).toHaveBeenCalledWith("shared", true);
    expect(onPinned).toHaveBeenCalledWith("shared");
    expect(host.querySelector(".list-detail-actions")!.textContent).toContain("Unpin from Home");
  });

  it("shows linked status and only owner refresh and unlink controls", async () => {
    const linked = list({
      id: "linked",
      name: "MDBList weekend",
      editable: false,
      source: {
        kind: "mdblist",
        url: "https://mdblist.com/lists/ada/weekend",
        syncedAt: new Date().toISOString(),
        truncated: true,
      },
    });
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [linked] });
    vi.spyOn(api, "list").mockResolvedValue({ list: linked, items: [item("movie", "tt1", "Heat")], total: 1 });
    await render();
    await open("MDBList weekend");
    expect(host.querySelector(".list-linked-status")?.textContent).toContain("MDBList");
    expect(host.querySelector(".list-linked-status")?.textContent).toContain("Only the first 1,000 titles are shown");
    expect(host.querySelector(".list-detail-actions")?.textContent).toContain("Refresh");
    expect(host.querySelector(".list-detail-actions")?.textContent).toContain("Unlink");
    expect(host.querySelector(".list-title-tile .browse-menu")).toBeNull();
    expect(host.querySelector(".list-title-tile .browse-actions")).toBeNull();
  });

  it("shows the Trakt badge, error text and Trakt unlink confirmation", async () => {
    const confirm = vi.fn(() => false);
    vi.stubGlobal("confirm", confirm);
    const linked = list({
      id: "linked-trakt",
      name: "Trakt watchlist",
      source: {
        kind: "trakt",
        url: "https://trakt.tv/users/ada/watchlist",
        error: "unavailable",
      },
    });
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: false, tmdb: false, lists: [linked] });
    vi.spyOn(api, "list").mockResolvedValue({ list: linked, items: [item("movie", "tt1", "Heat")], total: 1 });
    await render();
    expect(tile("Trakt watchlist")?.querySelector(".browse-badge")?.textContent).toBe("Trakt");
    await open("Trakt watchlist");
    expect(host.querySelector(".scope-badge")?.textContent).toContain("Trakt");
    expect(host.querySelector(".list-linked-status")?.textContent)
      .toContain("Trakt could not be reached; showing the last titles");
    const unlinkButton = [...host.querySelectorAll<HTMLButtonElement>(".list-detail-actions button")]
      .find((button) => button.textContent?.includes("Unlink"))!;
    await act(async () => { unlinkButton.click(); });
    expect(confirm).toHaveBeenCalledWith(
      "The list keeps its titles and stops following your Trakt watchlist. You can then edit it. It will not be created again.",
    );
    expect(api.updateList).not.toHaveBeenCalledWith("linked-trakt", { source: null });
  });

  it("shows Remove but no move actions on an editable Trakt list", async () => {
    const linked = list({
      id: "linked-trakt",
      name: "Trakt watchlist",
      source: { kind: "trakt", url: "https://trakt.tv/users/ada/watchlist" },
    });
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: false, tmdb: false, lists: [linked] });
    vi.spyOn(api, "list").mockResolvedValue({ list: linked, items: [item("movie", "tt1", "Heat")], total: 1 });
    await render();
    await open("Trakt watchlist");
    const article = titleTile("Heat");
    await act(async () => { article.querySelector<HTMLButtonElement>(".browse-menu")!.click(); });
    const labels = [...article.querySelectorAll<HTMLButtonElement>(".browse-actions button")]
      .map((button) => button.textContent?.trim() ?? "");
    expect(labels.some((label) => label.includes("Remove"))).toBe(true);
    expect(labels.some((label) => label.includes("Move up") || label.includes("Move down"))).toBe(false);
    expect(labels).toHaveLength(1);
  });

  it("refreshing a Trakt list waits for the Trakt sync before it reloads the titles", async () => {
    const linked = list({
      id: "linked-trakt",
      name: "Trakt watchlist",
      source: { kind: "trakt", url: "https://trakt.tv/users/ada/watchlist" },
    });
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: false, tmdb: false, lists: [linked] });
    const listSpy = vi.spyOn(api, "list").mockResolvedValue({ list: linked, items: [item("movie", "tt1", "Heat")], total: 1 });
    vi.spyOn(api, "syncList").mockResolvedValue(linked);
    const traktLink = (syncing: boolean) => ({
      enabled: true, clientIdConfigured: true, keyAvailable: true,
      links: [{ provider: "trakt" as const, serviceUserName: "ada", state: "ok" as const, linkedAt: "2026-01-01T00:00:00.000Z", pending: 0, couldNotSend: 0, syncing }],
    });
    const trackers = vi.spyOn(api, "trackers")
      .mockResolvedValueOnce(traktLink(true))
      .mockResolvedValue(traktLink(false));
    await render();
    await open("Trakt watchlist");
    listSpy.mockResolvedValue({ list: linked, items: [item("movie", "tt1", "Heat"), item("movie", "tt2", "Ronin")], total: 2 });
    vi.useFakeTimers();
    try {
      const refreshButton = [...host.querySelectorAll<HTMLButtonElement>(".list-detail-actions button")]
        .find((button) => button.textContent?.includes("Refresh"))!;
      await act(async () => { refreshButton.click(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(TRAKT_POLL_MS); });
      expect(trackers).toHaveBeenCalledTimes(1);
      expect(host.textContent).not.toContain("Ronin");
      await act(async () => { await vi.advanceTimersByTimeAsync(TRAKT_POLL_MS); });
      expect(trackers).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
    await flush();
    expect(host.textContent).toContain("Ronin");
  });

  it("closes the Add from outside menu on Escape, with the focus back on its button, and on a click beside it", async () => {
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: false, lists: [] });
    await render();
    const trigger = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Add from outside"))!;
    await act(async () => { trigger.click(); });
    const menu = host.querySelector<HTMLElement>('[role="menu"]')!;
    await act(async () => { menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(host.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    await act(async () => { trigger.click(); });
    expect(host.querySelector('[role="menu"]')).not.toBeNull();
    await act(async () => { document.body.click(); });
    expect(host.querySelector('[role="menu"]')).toBeNull();
  });

  it("hides the MDBList entry point when no key is configured", async () => {
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: false, tmdb: false, lists: [] });
    await render();
    const outside = [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.includes("Add from outside"))!;
    await act(async () => { outside.click(); });
    expect(host.textContent).toContain("From a file (IMDb, Letterboxd)…");
    expect(host.textContent).not.toContain("From MDBList…");
  });

  it("shows the note about a list brought in from MDBList on that list, and drops it on the way back", async () => {
    const copied = list({ id: "lst_copied", name: "Big copy", count: 999 });
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [] });
    vi.spyOn(api, "list").mockResolvedValue({ list: copied, items: [], total: 0 });
    vi.spyOn(api, "resolveMdblist").mockResolvedValue({ lists: [{
      id: 7, name: "Big copy", user: "ada", slug: "big", items: 1544, mediatype: "movie", url: "https://mdblist.com/lists/ada/big",
    }] });
    vi.spyOn(api, "createList").mockResolvedValue({ ...copied, fetched: { skipped: 1, truncated: true } });
    await render();
    const click = async (label: string) => {
      const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find((candidate) => candidate.textContent?.includes(label))!;
      await act(async () => { button.click(); await Promise.resolve(); });
    };
    await click("Add from outside");
    await click("From MDBList…");
    const address = host.querySelector<HTMLInputElement>('input[aria-label="MDBList list address"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(address, "https://mdblist.com/lists/ada/big");
      address.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click("Find");
    await flush();
    const copy = [...host.querySelectorAll<HTMLButtonElement>(".list-mdblist-result button")].find((button) => button.textContent === "Copy once")!;
    await act(async () => { copy.click(); await Promise.resolve(); });
    await flush();
    expect(host.querySelector(".list-detail-view")).not.toBeNull();
    const note = host.querySelector(".list-detail-view .notice")?.textContent ?? "";
    expect(note).toContain("1 titles without an IMDb id were left out");
    expect(note).toContain("Only the first 1,000 titles are shown");
    await click("All lists");
    await flush();
    expect(host.querySelector(".notice")).toBeNull();
  });

  it("opens a list again where it was left, once its titles are back", async () => {
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [list()] });
    vi.spyOn(api, "list").mockResolvedValue({ list: list({ count: 1 }), items: [item("movie", "tt1", "One")], total: 1 });
    const scrolled = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
    await render();
    await open("Weekend");
    vi.stubGlobal("scrollY", 640);
    const left = readPlace();
    await act(async () => { host.querySelector<HTMLButtonElement>(".lists-back")!.click(); });
    await flush();
    expect(titleTile("One")).toBeUndefined();
    scrolled.mockClear();
    await act(async () => { showPlace(left); });
    await flush();
    expect(titleTile("One")).toBeDefined();
    expect(scrolled).toHaveBeenLastCalledWith(0, 640);
  });

  it("keeps the list open under a title and reads it again on the way back", async () => {
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [list()] });
    const read = vi.spyOn(api, "list").mockResolvedValue({ list: list({ count: 2 }), items: [item("movie", "tt1", "One"), item("movie", "tt2", "Two")], total: 2 });
    vi.stubGlobal("scrollY", 640);
    await render();
    await open("Weekend");
    await render(undefined, true);
    expect(readPlace().get("lists")?.value, "the title's own scroll is not the list's").toEqual({ id: "lst_own", top: null, count: 2 });
    expect(read).toHaveBeenCalledTimes(1);
    read.mockResolvedValue({ list: list({ count: 1 }), items: [item("movie", "tt2", "Two")], total: 1 });
    await render();
    expect(read).toHaveBeenCalledTimes(2);
    expect(titleTile("One")).toBeUndefined();
    expect(titleTile("Two")).toBeDefined();
  });

  const many = (count: number) => Array.from({ length: count }, (_, at) => item("movie", `tt${at}`, `Film ${at}`));
  const pages = (held: () => ListItemView[]) => async (_id: string, offset = 0, limit = 60) =>
    ({ list: list({ count: held().length }), items: held().slice(offset, offset + limit), total: held().length });

  it("opens a long list again as far as it was read", async () => {
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [list()] });
    const all = many(260);
    vi.spyOn(api, "list").mockImplementation(pages(() => all));
    const scrolled = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
    await render();
    await act(async () => { showPlace(new Map([["lists", { key: "lst_own", value: { id: "lst_own", top: 9000, count: 240 } }]])); });
    await flush();
    await flush();
    expect(host.querySelectorAll(".list-title-tile").length).toBeGreaterThanOrEqual(240);
    expect(scrolled).toHaveBeenLastCalledWith(0, 9000);
  });

  it("keeps a removal made while the list is read again after a title", async () => {
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [list()] });
    let held = many(3);
    const read = vi.spyOn(api, "list").mockImplementation(pages(() => held));
    await render();
    await open("Weekend");
    await render(undefined, true);
    let answerLate = () => undefined as void;
    const before = { list: list(), items: held, total: 3 };
    read.mockImplementationOnce(() => new Promise((done) => { answerLate = () => done(before); }));
    await render();
    vi.mocked(api.removeFromList).mockImplementation(async (_id, _type, id) => { held = held.filter((entry) => entry.id !== id); });
    await menuAction("Film 1", "Remove");
    await act(async () => { answerLate(); });
    await flush();
    expect(titleTile("Film 1")).toBeUndefined();
    expect(titleTile("Film 2")).toBeDefined();
  });

  it("shows a list opened again while a removal from it is still under way", async () => {
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [list()] });
    let held = many(3);
    const read = vi.spyOn(api, "list").mockImplementation(pages(() => held));
    await render();
    await open("Weekend");
    let removed = () => undefined as void;
    vi.mocked(api.removeFromList).mockImplementation(() => new Promise((done) => { removed = () => { held = held.slice(1); done(); }; }));
    await menuAction("Film 0", "Remove");
    await act(async () => { host.querySelector<HTMLButtonElement>(".lists-back")!.click(); });
    let answerLate = () => undefined as void;
    const before = { list: list(), items: held, total: 3 };
    read.mockImplementationOnce(() => new Promise((done) => { answerLate = () => done(before); }));
    await open("Weekend");
    await act(async () => { removed(); });
    await act(async () => { answerLate(); });
    await flush();
    expect(titleTile("Film 0")).toBeUndefined();
    expect(titleTile("Film 1")).toBeDefined();
    await act(async () => { host.querySelector<HTMLButtonElement>(".lists-back")!.click(); });
    expect(tile("Weekend")!.textContent).toContain("2 titles");
  });

  it("does not put an older failure over a list read again since", async () => {
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [list()] });
    const read = vi.spyOn(api, "list").mockImplementation(pages(() => many(2)));
    let sorted = () => undefined as void;
    vi.mocked(api.updateList).mockImplementation(() => new Promise((resolve) => { sorted = () => resolve(list({ sort: "name" })); }));
    await render();
    await open("Weekend");
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>(".list-detail-view select")!;
      select.value = "name";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => { host.querySelector<HTMLButtonElement>(".lists-back")!.click(); });
    let failLate = () => undefined as void;
    read.mockImplementationOnce(() => new Promise((_done, fail) => { failLate = () => fail(new Error("gone")); }));
    await open("Weekend");
    await act(async () => { sorted(); });
    await flush();
    await act(async () => { failLate(); });
    await flush();
    expect(titleTile("Film 1")).toBeDefined();
  });

  it("offers another try when the titles cannot be read in the new order", async () => {
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [list()] });
    const read = vi.spyOn(api, "list").mockImplementation(pages(() => many(2)));
    vi.mocked(api.updateList).mockResolvedValue(list({ sort: "name" }));
    await render();
    await open("Weekend");
    read.mockRejectedValueOnce(new Error("The server is away."));
    await act(async () => {
      const select = host.querySelector<HTMLSelectElement>(".list-detail-view select")!;
      select.value = "name";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(host.textContent).toContain("The server is away.");
    await act(async () => { [...host.querySelectorAll("button")].find((entry) => entry.textContent === "Try again")!.click(); });
    await flush();
    expect(titleTile("Film 1")).toBeDefined();
    expect(host.textContent).not.toContain("The server is away.");
  });

  it("counts two removals made at once", async () => {
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [list()] });
    let held = many(3);
    vi.spyOn(api, "list").mockImplementation(pages(() => held));
    const done: Array<() => void> = [];
    vi.mocked(api.removeFromList).mockImplementation(() => new Promise((resolve) => { done.push(resolve); }));
    await render();
    await open("Weekend");
    await menuAction("Film 0", "Remove");
    await menuAction("Film 1", "Remove");
    await act(async () => { held = [...held.slice(2), item("movie", "tt77", "Added elsewhere")]; for (const resolve of done) resolve(); });
    await flush();
    expect(titleTile("Added elsewhere"), "the server is asked again").toBeDefined();
    expect(host.querySelector(".list-detail-view")!.textContent).toContain("2 titles");
    await act(async () => { host.querySelector<HTMLButtonElement>(".lists-back")!.click(); });
    expect(tile("Weekend")!.textContent).toContain("2 titles");
  });

  it("gets the overview although a list was pinned before it arrived", async () => {
    let answerLate = () => undefined as void;
    const overview = { available: true, mdblist: true, tmdb: true, lists: [list({ pinned: true })] };
    vi.spyOn(api, "lists").mockResolvedValue(overview).mockImplementationOnce(() => new Promise((resolve) => { answerLate = () => resolve(overview); }));
    vi.spyOn(api, "list").mockImplementation(pages(() => many(1)));
    vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
    await render();
    await act(async () => { showPlace(new Map([["lists", { key: "lst_own", value: { id: "lst_own", top: 0, count: 1 } }]])); });
    await flush();
    await act(async () => { [...host.querySelectorAll("button")].find((button) => /pin/i.test(`${button.textContent}${button.title}`))!.click(); });
    await act(async () => { answerLate(); });
    await flush();
    await act(async () => { host.querySelector<HTMLButtonElement>(".lists-back")!.click(); });
    expect(tile("Weekend")).toBeDefined();
  });

  it("neither repeats nor skips a title when a further page meets the reading after a removal", async () => {
    let seen = () => undefined as void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(run: (entries: Array<{ isIntersecting: boolean }>) => void) { seen = () => run([{ isIntersecting: true }]); }
      observe() { return undefined; }
      disconnect() { return undefined; }
    });
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [list()] });
    let held = many(80);
    const read = vi.spyOn(api, "list").mockImplementation(pages(() => held));
    await render();
    await open("Weekend");
    vi.mocked(api.removeFromList).mockImplementation(async (_id, _type, id) => { held = held.filter((entry) => entry.id !== id); });
    let rereadDone = () => undefined as void;
    let pageDone = () => undefined as void;
    read.mockImplementation((id, offset = 0, limit = 60) => new Promise((resolve) => {
      const done = () => { void pages(() => held)(id, offset, limit).then(resolve); };
      if (offset === 0) rereadDone = done; else pageDone = done;
    }));
    await menuAction("Film 5", "Remove");
    await act(async () => { seen(); });
    await act(async () => { rereadDone(); });
    await flush();
    read.mockImplementation(pages(() => held));
    await act(async () => { pageDone(); });
    await flush();
    await act(async () => { seen(); });
    await flush();
    const names = [...host.querySelectorAll(".list-title-tile strong")].map((node) => node.textContent);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(held.map((entry) => entry.name));
  });

  it("reads a list again when another device changed it between two pages", async () => {
    let seen = () => undefined as void;
    vi.stubGlobal("IntersectionObserver", class {
      constructor(run: (entries: Array<{ isIntersecting: boolean }>) => void) { seen = () => run([{ isIntersecting: true }]); }
      observe() { return undefined; }
      disconnect() { return undefined; }
    });
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [list()] });
    let held = many(80);
    vi.spyOn(api, "list").mockImplementation(pages(() => held));
    await render();
    await open("Weekend");
    held = held.slice(1);
    await act(async () => { seen(); });
    await flush();
    const names = [...host.querySelectorAll(".list-title-tile strong")].map((node) => node.textContent);
    expect(names).toEqual(held.map((entry) => entry.name));
  });

  it("does not put a refreshed Trakt list over another one opened meanwhile", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const trakt = list({ id: "lst_trakt", name: "Trakt", source: { kind: "trakt" } as ListSummary["source"] });
      vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [trakt, list()] });
      vi.spyOn(api, "list").mockImplementation(async (id) => id === "lst_trakt"
        ? { list: trakt, items: [item("movie", "tt9", "Synced")], total: 1 }
        : { list: list(), items: [item("movie", "tt1", "One")], total: 1 });
      vi.spyOn(api, "syncList").mockResolvedValue(trakt);
      vi.spyOn(api, "trackers").mockResolvedValue({ links: [] } as unknown as Awaited<ReturnType<typeof api.trackers>>);
      await render();
      await open("Trakt");
      await act(async () => { [...host.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Refresh")!.click(); });
      await act(async () => { host.querySelector<HTMLButtonElement>(".lists-back")!.click(); });
      await open("Weekend");
      await act(async () => { await vi.advanceTimersByTimeAsync(TRAKT_POLL_MS * 2); });
      expect(titleTile("One")).toBeDefined();
      expect(titleTile("Synced")).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("moves a title down with the full reordered key list and updates the grid", async () => {
    const own = list({ count: 3 });
    const items = [item("movie", "a", "Alpha"), item("series", "b", "Beta"), item("series", "c", "Gamma")];
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [own] });
    vi.spyOn(api, "list").mockImplementation(async (_id, offset = 0) => ({ list: own, items: offset ? [] : items, total: items.length }));
    await render();
    await open("Weekend");
    await menuAction("Alpha", "Move down");
    expect(api.reorderList).toHaveBeenCalledWith("lst_own", ["series:b", "movie:a", "series:c"]);
    expect([...host.querySelectorAll(".list-title-tile strong")].map((node) => node.textContent)).toEqual(["Beta", "Alpha", "Gamma"]);
  });

  it("removes a title and takes its tile away", async () => {
    const own = list({ count: 1 });
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [own] });
    let held = [item("movie", "tt1", "Heat")];
    vi.spyOn(api, "list").mockImplementation(pages(() => held));
    vi.mocked(api.removeFromList).mockImplementation(async () => { held = []; });
    await render();
    await open("Weekend");
    await menuAction("Heat", "Remove from list");
    expect(api.removeFromList).toHaveBeenCalledWith("lst_own", "movie", "tt1");
    expect(titleTile("Heat")).toBeUndefined();
    expect(host.textContent).toContain("This list is empty.");
  });

  it("confirms deletion and returns to the overview", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    const own = list({ count: 0 });
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [own] });
    vi.spyOn(api, "list").mockResolvedValue({ list: own, items: [], total: 0 });
    await render();
    await open("Weekend");
    const remove = [...host.querySelectorAll<HTMLButtonElement>(".list-detail-actions button")]
      .find((button) => button.textContent?.includes("Delete list"))!;
    await act(async () => { remove.click(); await Promise.resolve(); });
    expect(confirm).toHaveBeenCalledWith("Delete the list “Weekend”? The titles themselves stay where they are.");
    expect(api.deleteList).toHaveBeenCalledWith("lst_own");
    expect(host.querySelector(".lists-view:not(.list-detail-view)")).not.toBeNull();
    expect(host.querySelector(".list-detail-view")).toBeNull();
  });

  it("is read only in the pocket, on the overview and inside a list", async () => {
    const own = list({ count: 1, source: { kind: "trakt", syncedAt: "2026-12-29T17:40:00.000Z" } as ListSummary["source"] });
    vi.spyOn(api, "lists").mockResolvedValue({
      available: true, mdblist: true, tmdb: true, syncedAt: "2026-12-29T17:40:00.000Z", lists: [own],
    });
    vi.spyOn(api, "list").mockResolvedValue({
      list: own, items: [item("movie", "tt1", "Heat", { here: { path: "Films/Heat.mkv", folder: false } })],
      total: 1, syncedAt: "2026-12-29T17:40:00.000Z",
    });
    await render(undefined, false, undefined, true);

    expect(host.textContent).not.toContain("New list");
    expect(host.textContent).not.toContain("Add from outside");
    expect(host.querySelector(".browse-menu")).toBeNull();
    await open("Weekend");

    expect(host.querySelector(".list-linked-status")).not.toBeNull();
    expect(host.querySelector(".list-linked-status a")).toBeNull();
    expect(host.querySelector(".list-sort")).toBeNull();
    expect(host.querySelector(".list-detail-actions button")).toBeNull();
    expect(host.querySelector(".browse-menu")).toBeNull();
    expect(host.textContent).not.toContain("Keep in this device");
    expect(host.textContent).not.toContain("Pin to Home");
    expect(host.textContent).not.toContain("Share");
    expect(host.textContent).not.toContain("Edit");
    expect(host.textContent).not.toContain("Delete list");
  });

  it("opens only saved list items, keeps their server order and names the local episodes", async () => {
    const own = list({ count: 3 });
    const unsaved = item("movie", "tt1", "Missing");
    const saved = item("movie", "tt2", "Heat", { here: { path: "Films/Heat.mkv", folder: false } });
    const show = item("series", "tt3", "Show", { here: { path: "Shows/Show", folder: true, episodes: 4 } });
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: false, tmdb: false, lists: [own] });
    vi.spyOn(api, "list").mockResolvedValue({ list: own, items: [unsaved, saved, show], total: 3 });
    const onOpenTitle = vi.fn();
    await render(undefined, false, undefined, true, onOpenTitle);
    await open("Weekend");
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".list-title-tile .browse-open")];

    expect(buttons.map((button) => button.querySelector("strong")?.textContent)).toEqual(["Missing", "Heat", "Show"]);
    expect(buttons[0]!.hasAttribute("disabled")).toBe(false);
    expect(buttons[0]!.getAttribute("aria-disabled")).toBe("true");
    expect(buttons[0]!.closest(".list-title-tile")?.classList.contains("pocket-unsaved")).toBe(true);
    expect(buttons[0]!.textContent).toContain("Not saved in this device");
    buttons[0]!.focus();
    expect(document.activeElement).toBe(buttons[0]);
    await act(async () => { buttons[0]!.click(); });
    await press(buttons[0]!, " ");
    expect(onOpenTitle).not.toHaveBeenCalled();

    await press(buttons[1]!, "Enter");
    expect(document.activeElement).toBe(buttons[1]);
    expect(onOpenTitle).toHaveBeenCalledWith(saved);
    expect(buttons[2]!.textContent).toContain("4 episodes here");
    await act(async () => { buttons[2]!.click(); });
    expect(onOpenTitle).toHaveBeenLastCalledWith(show);
  });

  it("shows the copy time, and does not call a missing copy empty", async () => {
    const syncedAt = "2026-12-29T17:40:00.000Z";
    const when = new Intl.DateTimeFormat(localeTag(), {
      day: "numeric", month: "long", hour: "2-digit", minute: "2-digit",
    }).format(new Date(syncedAt));
    vi.spyOn(api, "lists").mockResolvedValue({
      available: true, mdblist: false, tmdb: false, syncedAt, lists: [list({ count: 0 })],
    });
    await render(undefined, false, undefined, true);
    expect(host.textContent).toContain(`As of ${when}`);

    act(() => root.unmount());
    root = createRoot(host);
    vi.mocked(api.lists).mockResolvedValue({
      available: false, mdblist: false, tmdb: false, lists: [],
    });
    await render(undefined, false, undefined, true);
    expect(host.textContent).toContain("This page is copied from the server the next time the app is connected.");
    expect(host.textContent).not.toContain("Lists cannot be stored on this server right now.");

    act(() => root.unmount());
    root = createRoot(host);
    vi.mocked(api.lists).mockResolvedValue({
      available: true, mdblist: false, tmdb: false, syncedAt, lists: [],
    });
    await render(undefined, false, undefined, true);
    expect(host.textContent).toContain("No lists yet");
    expect(host.textContent).not.toContain("This page is copied from the server the next time the app is connected.");
  });

  it("uses the open list's copy time and keeps its ordinary empty state", async () => {
    const own = list({ count: 0 });
    vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: false, tmdb: false, lists: [own] });
    const syncedAt = "2026-12-29T17:40:00.000Z";
    const when = new Intl.DateTimeFormat(localeTag(), {
      day: "numeric", month: "long", hour: "2-digit", minute: "2-digit",
    }).format(new Date(syncedAt));
    vi.spyOn(api, "list").mockResolvedValue({ list: own, items: [], total: 0, syncedAt });
    await render(undefined, false, undefined, true);
    await open("Weekend");

    expect(host.textContent).toContain(`As of ${when}`);
    expect(host.textContent).toContain("This list is empty.");
    expect(host.textContent).not.toContain("This page is copied from the server the next time the app is connected.");
  });

  it("renders the ordinary lists page as before outside the pocket", async () => {
    const own = list({ count: 1 });
    const saved = item("movie", "tt1", "Heat", { here: { path: "Films/Heat.mkv", folder: false } });
    vi.spyOn(api, "lists").mockResolvedValue({
      available: true, mdblist: true, tmdb: true, syncedAt: "2026-12-29T17:40:00.000Z", lists: [own],
    });
    vi.spyOn(api, "list").mockResolvedValue({ list: own, items: [saved], total: 1, syncedAt: "2026-12-29T17:40:00.000Z" });
    await render();

    expect(host.querySelector(".pocket-copy")).toBeNull();
    expect(host.textContent).toContain("New list");
    await open("Weekend");
    expect(host.querySelector(".list-sort")).not.toBeNull();
    expect(host.querySelector(".list-detail-actions")?.textContent).toContain("Pin to Home");
    expect(host.querySelector(".browse-menu")).not.toBeNull();
    expect(host.querySelector(".pocket-unsaved")).toBeNull();
    expect(host.textContent).not.toContain("As of");
  });

  describe("wishes for a film while the server is away", () => {
    const postMessage = vi.fn();
    let stop = () => undefined as void;
    const sayTitles = (titles: unknown) => act(() => {
      window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: titles }));
    });
    const tileMenu = async (name: string, action: string) => {
      const card = titleTile(name);
      await act(async () => { card.querySelector<HTMLButtonElement>(".browse-menu")!.click(); });
      const button = [...card.querySelectorAll<HTMLButtonElement>(".browse-actions button")]
        .find((candidate) => candidate.textContent?.trim() === action)!;
      await act(async () => { button.click(); });
    };

    beforeEach(() => {
      vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
      Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage } } } });
      stop = listenToPocket();
      postMessage.mockClear();
    });
    afterEach(() => {
      stop();
      postMessage.mockReset();
      Reflect.deleteProperty(window, "webkit");
    });

    it("asks once for a film, waits for the server and offers to cancel it", async () => {
      const own = list({ count: 1 });
      const film = item("movie", "tt0113277", "Heat", { year: "1995" });
      vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: false, tmdb: false, lists: [own] });
      vi.spyOn(api, "list").mockResolvedValue({ list: own, items: [film], total: 1 });
      await render(undefined, false, undefined, true);
      await open("Weekend");

      const card = titleTile("Heat");
      expect(card.textContent).toContain("Not saved in this device");
      await tileMenu("Heat", "Download when the server is back");
      expect(postMessage).toHaveBeenLastCalledWith({
        type: "keep",
        titles: [{
          kind: "catalogue", type: "movie", id: "tt0113277", videoId: "tt0113277",
          title: "Heat", year: 1995, later: true,
        }],
      });

      sayTitles([{
        id: "wish-1", path: "", name: "Heat", titleType: "movie", titleId: "tt0113277",
        state: "waiting", received: 0,
      }]);
      expect(titleTile("Heat").textContent).toContain("Waits for the server");
      await tileMenu("Heat", "Cancel");
      expect(postMessage).toHaveBeenLastCalledWith({ type: "drop", ids: ["wish-1"], unfinished: true });

      sayTitles([]);
      expect(titleTile("Heat").textContent).toContain("Not saved in this device");
    });

    it("asks again after a failure and recognizes a film saved meanwhile", async () => {
      const own = list({ count: 1 });
      const film = item("movie", "tt0113277", "Heat", { year: "1995" });
      const onOpenTitle = vi.fn();
      vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: false, tmdb: false, lists: [own] });
      vi.spyOn(api, "list").mockResolvedValue({ list: own, items: [film], total: 1 });
      await render(undefined, false, undefined, true, onOpenTitle);
      await open("Weekend");
      const waiting = {
        id: "wish-1", path: "", name: "Heat", titleType: "movie", titleId: "tt0113277",
        state: "failed" as const, received: 0,
      };
      sayTitles([{ ...waiting, reason: "err.noMatchingSource" }]);
      expect(titleTile("Heat").textContent).toContain("No matching source");

      await tileMenu("Heat", "Download when the server is back");
      expect(postMessage).toHaveBeenLastCalledWith({
        type: "keep",
        titles: [{
          kind: "catalogue", type: "movie", id: "tt0113277", videoId: "tt0113277",
          title: "Heat", year: 1995, later: true,
        }],
      });

      sayTitles([{ ...waiting, path: "Heat/Heat.mkv", state: "ready" }]);
      expect(titleTile("Heat").classList.contains("pocket-unsaved")).toBe(false);
      expect(titleTile("Heat").querySelector(".browse-menu")).toBeNull();
      await act(async () => { titleTile("Heat").querySelector<HTMLButtonElement>(".browse-open")!.click(); });
      expect(onOpenTitle).toHaveBeenCalledWith({
        ...film,
        here: { path: "Heat/Heat.mkv", folder: false },
      });
    });
  });

  describe("inside the phone app", () => {
    const postMessage = vi.fn();
    let stop = () => undefined as void;
    const rules = (id: string, operations: SourceProfile["operations"] = ["downloadToDevice"]): SourceProfile =>
      ({ id, name: id, template: "rules", revision: 1, operations, policy: {
        schemaVersion: 1, scope: { mode: "allAvailable" }, criteria: [{ kind: "providerOrder", from: "viewer" }], nextEpisode: "profile", existingLocalCopy: "meetsRequirements",
        constraints: { sourceKinds: ["http", "torrent"], audio: { mode: "preferred", preferred: { preference: "audio" } }, subtitles: { mode: "optional", preferred: { preference: "subtitle" } } },
      } });
    const sayLists = (lists: unknown) => act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket-lists", { detail: lists })); });
    const button = (name: string) => [...document.querySelectorAll("button")].find((candidate) => candidate.textContent?.trim() === name);
    const click = (name: string) => act(async () => { button(name)!.click(); });

    beforeEach(() => {
      vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
      Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage } } } });
      vi.spyOn(api, "lists").mockResolvedValue({ available: true, mdblist: true, tmdb: true, lists: [list()] });
      vi.spyOn(api, "list").mockResolvedValue({ list: list(), items: [item("movie", "tt1", "Film")], total: 1 });
      vi.spyOn(api, "deviceList").mockResolvedValue({});
      stop = listenToPocket();
    });
    afterEach(() => { stop(); postMessage.mockReset(); Reflect.deleteProperty(window, "webkit"); });

    it("offers to keep a list only when the app can", async () => {
      await render();
      await open("Weekend");
      expect(button("Keep in this device")).toBeUndefined();
      sayLists([]);
      expect(button("Keep in this device")).toBeDefined();
    });

    it("keeps a list by the chosen rules and count", async () => {
      sayLists([]);
      await render(undefined, false, [rules("server only", ["downloadToLibrary"]), rules("small"), rules("big")]);
      await open("Weekend");
      await click("Keep in this device");
      expect([...document.querySelectorAll('input[name="keep-list-rules"]')].map((input) => (input as HTMLInputElement).value)).toEqual(["small", "big"]);
      await act(async () => { document.querySelector<HTMLInputElement>('input[value="big"]')!.click(); });
      const count = document.querySelector<HTMLSelectElement>('select[aria-label="Next episodes of each show"]')!;
      await act(async () => { count.value = "5"; count.dispatchEvent(new Event("change", { bubbles: true })); });
      await click("Save");
      expect(postMessage).toHaveBeenCalledWith({ type: "list", list: { id: "lst_own", title: "Weekend", count: 5, profile: "big" } });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    });

    it("says why when the account may not save to a device, and keeps nothing", async () => {
      vi.spyOn(api, "deviceList").mockRejectedValue(new Error("This account may not save to the device."));
      sayLists([]);
      await render(undefined, false, []);
      await open("Weekend");
      await click("Keep in this device");
      await click("Save");
      expect(document.querySelector('[role="alert"]')!.textContent).toBe("This account may not save to the device.");
      expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: "list" }));
      expect(button("Save")!.disabled).toBe(false);
    });

    it("waits for the rules, and does without them when there are none", async () => {
      sayLists([]);
      await render();
      await open("Weekend");
      await click("Keep in this device");
      expect(button("Save")!.disabled).toBe(true);
      await render(undefined, false, []);
      expect(document.body.textContent).toContain("Only what your library has will come.");
      await click("Save");
      expect(postMessage).toHaveBeenCalledWith({ type: "list", list: { id: "lst_own", title: "Weekend", count: 3 } });
    });

    it("offers Favourites and Continue watching by an icon that says whether they are kept", async () => {
      sayLists([{ id: "resume", title: "Pokračovat", count: 2 }]);
      const show = (id: string, name: string) => act(async () => { root.render(<KeepListButton list={{ id, name }} icon profiles={[]}/>); });
      await show("favorites", "Favorites");
      expect(host.querySelector("button")!.getAttribute("aria-label")).toBe("Keep in this device");
      await show("resume", "Continue watching");
      const kept = host.querySelector("button")!;
      expect([kept.getAttribute("aria-label"), kept.getAttribute("aria-pressed"), kept.textContent]).toEqual(["Kept in this device", "true", ""]);
      await act(async () => { kept.click(); });
      expect(document.querySelector('[role="dialog"]')!.textContent).toContain("The five titles you started last");
    });

    it("shows a list that is kept and stops it", async () => {
      vi.spyOn(window, "confirm").mockReturnValue(true);
      sayLists([{ id: "lst_own", title: "Weekend", count: 5, profile: "big" }]);
      await render(undefined, false, [rules("small"), rules("big")]);
      await open("Weekend");
      await click("Kept in this device");
      expect(document.querySelector<HTMLInputElement>('input[value="big"]')!.checked).toBe(true);
      expect(document.querySelector<HTMLSelectElement>('[role="dialog"] select')!.value).toBe("5");
      await click("Stop keeping");
      expect(postMessage).toHaveBeenCalledWith({ type: "listOff", id: "lst_own" });
    });
  });
});

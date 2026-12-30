import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ChildModeProvider } from "./child-mode";
import { FavoritesView } from "./FavoritesView";
import { localeTag, setLocale } from "./i18n";
import { listenToPocket } from "./pocket";
import type { FavoriteCatalogItem, FavoriteFilter, FavoriteItem, FavoriteLibraryItem, FavoriteRemoteItem } from "./types";

const film = (over: Partial<FavoriteLibraryItem> = {}): FavoriteLibraryItem =>
  ({ kind: "library", path: "lib_00000001/Films/Heat.mkv", label: "Heat", itemKind: "file", ...over });
const boundShow = (over: Partial<FavoriteLibraryItem> = {}): FavoriteLibraryItem =>
  ({ kind: "library", path: "lib_00000001/Shows/Show", label: "Show", itemKind: "folder", title: { type: "series", id: "tt5" }, ...over });
const show = (): FavoriteLibraryItem => ({ kind: "library", path: "lib_00000001/Shows", label: "Shows", itemKind: "folder" });
const catalog = (): FavoriteCatalogItem => ({ kind: "catalog", type: "movie", id: "tt9", name: "Starred" });
const remoteStar = (over: Partial<FavoriteRemoteItem> = {}): FavoriteRemoteItem => ({
  kind: "remote", libraryId: "rlib_00000000000000000000000000000001", itemId: "m1", title: "Alien",
  provider: "jellyfin", libraryName: "Server", itemType: "movie", ...over,
});

let root: Root;
let host: HTMLDivElement;
let stopPocket: () => void = () => undefined;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  stopPocket();
  stopPocket = () => undefined;
  act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(window, "webkit");
  vi.unstubAllGlobals();
});

type Overrides = Partial<Parameters<typeof FavoritesView>[0]>;

const render = async (over: Overrides = {}, pocket = false) => {
  const props: Parameters<typeof FavoritesView>[0] = {
    filter: "all", onFilter: vi.fn(), items: [], busy: false, shape: "poster",
    onToggleShape: vi.fn(), onPlay: vi.fn(), onOpenFolder: vi.fn(), onOpenTitle: vi.fn(), onOpenCatalog: vi.fn(), onOpenRemote: vi.fn(), onRemove: vi.fn(),
    hasMore: false, loadingMore: false, onLoadMore: vi.fn(), ...over,
  };
  await act(async () => {
    root.render(pocket
      ? <ChildModeProvider child catalogue pocket><FavoritesView {...props}/></ChildModeProvider>
      : <FavoritesView {...props}/>);
  });
  return props;
};

const chips = () => [...host.querySelectorAll<HTMLButtonElement>('.filter-tabs button')];
const cards = () => [...host.querySelectorAll<HTMLButtonElement>(".favorites-grid .browse-open")];
const menus = () => [...host.querySelectorAll<HTMLButtonElement>(".favorites-grid .browse-menu")];
const click = async (element: HTMLElement) => { await act(async () => { element.click(); await Promise.resolve(); }); };
const press = async (button: HTMLButtonElement, key: string) => {
  button.focus();
  await act(async () => {
    button.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    button.click();
    button.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true, cancelable: true }));
  });
};
const listenForPocket = () => {
  const postMessage = vi.fn();
  vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
  Object.defineProperty(window, "webkit", {
    configurable: true,
    value: { messageHandlers: { stremioOffline: { postMessage } } },
  });
  stopPocket = listenToPocket();
  postMessage.mockClear();
  return {
    postMessage,
    say: (titles: unknown) => act(() => {
      window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: titles }));
    }),
  };
};

describe("FavoritesView", () => {
  it("offers another try instead of claiming there are no favourites when they could not be read", async () => {
    const { onRetry } = await render({ failed: true, onRetry: vi.fn() });
    expect(host.textContent).not.toContain("No favourites yet");
    expect(host.querySelector(".empty h3")!.textContent).toBe("These titles could not be loaded.");
    await click(host.querySelector<HTMLButtonElement>(".empty button")!);
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("offers the three title filters and reports the chosen one", async () => {
    const { onFilter } = await render({ filter: "all", items: [film()] });
    expect(chips().map((button) => button.textContent)).toEqual(["All", "Films", "Series"]);
    expect(chips()[0]!.getAttribute("aria-pressed")).toBe("true");
    await click(chips()[1]!);
    expect(onFilter).toHaveBeenCalledWith("movies");
    await click(chips()[2]!);
    expect(onFilter).toHaveBeenCalledWith("series");
  });

  it("names the chips in the reader's language", async () => {
    setLocale("cs");
    await render({ filter: "all", items: [film()] });
    expect(chips().map((button) => button.textContent)).toEqual(["Vše", "Filmy", "Seriály"]);
  });

  it("reports the shared shape setting from its toggle", async () => {
    const { onToggleShape } = await render({ items: [film()], shape: "wide" });
    expect(host.querySelector(".favorites-grid")!.classList.contains("tile-shape-wide")).toBe(true);
    const toggle = host.querySelector<HTMLButtonElement>(".shape-toggle")!;
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    await click(toggle);
    expect(onToggleShape).toHaveBeenCalledTimes(1);
  });

  it("opens a library folder, plays a library file and opens a catalogue detail", async () => {
    const folder = show();
    const file = film();
    const star = catalog();
    const remote = remoteStar();
    const { onPlay, onOpenFolder, onOpenCatalog, onOpenRemote } = await render({ items: [folder, file, star, remote] as FavoriteItem[] });
    expect(cards().map((card) => card.dataset.kind)).toEqual(["favorite-library", "favorite-library", "favorite-catalog", "favorite-remote"]);
    await click(cards()[0]!);
    expect(onOpenFolder).toHaveBeenCalledWith(folder);
    await click(cards()[1]!);
    expect(onPlay).toHaveBeenCalledWith(file);
    await click(cards()[2]!);
    expect(onOpenCatalog).toHaveBeenCalledWith(star);
    await click(cards()[3]!);
    expect(onOpenRemote).toHaveBeenCalledWith(remote);
  });

  it("opens the one title detail for a copy bound to a catalogue title", async () => {
    const { onOpenTitle, onOpenFolder, onPlay } = await render({ items: [boundShow(), film()] });

    await click(cards()[0]!);

    expect(onOpenTitle).toHaveBeenCalledWith(boundShow());
    expect(onOpenFolder).not.toHaveBeenCalled();
    expect(onPlay).not.toHaveBeenCalled();
  });

  it("takes a star off from the card's own menu, whatever kind of star it is", async () => {
    const items = [film(), catalog(), remoteStar()] as FavoriteItem[];
    const { onRemove, onPlay } = await render({ items });

    expect(menus()).toHaveLength(3);
    expect(host.querySelector(".browse-actions")).toBeNull();
    for (const [index, item] of items.entries()) {
      await click(menus()[index]!);
      const remove = [...host.querySelectorAll<HTMLButtonElement>(".browse-actions button")];
      expect(remove.map((button) => button.textContent)).toEqual([" Remove from favorites"]);
      await click(remove[0]!);
      expect(onRemove).toHaveBeenLastCalledWith(item);
      expect(host.querySelector(".browse-actions")).toBeNull();
    }
    // The menu is its own button: opening it never opens or plays the card.
    expect(onPlay).not.toHaveBeenCalled();
  });

  it("never names the media server or its library on a card", async () => {
    await render({ items: [remoteStar()] });

    expect(cards()[0]!.textContent).toContain("Alien");
    expect(cards()[0]!.textContent).not.toContain("Jellyfin");
    expect(cards()[0]!.textContent).not.toContain("Server");
  });

  it("shows a media-server star in the one grid and nowhere else", async () => {
    await render({ items: [film(), remoteStar()] as FavoriteItem[] });
    expect(host.querySelectorAll(".favorites-grid .browse-item")).toHaveLength(2);
    // One list: no second shelf and no separate section for another source.
    expect(host.querySelector(".remote-personal-shelf")).toBeNull();
    expect(host.querySelectorAll(".favorites-grid")).toHaveLength(1);
  });

  it("names an empty state per filter", async () => {
    const titles = new Map<FavoriteFilter, string>();
    for (const filter of ["all", "movies", "series"] as FavoriteFilter[]) {
      await render({ filter });
      titles.set(filter, host.querySelector(".empty h3")!.textContent!);
    }
    expect(new Set(titles.values()).size).toBe(3);
  });

  it("offers more only when the server has more", async () => {
    const { onLoadMore } = await render({ items: [film()], hasMore: true });
    expect(host.querySelector(".load-more")).not.toBeNull();
    await click(host.querySelector<HTMLButtonElement>(".load-more button")!);
    expect(onLoadMore).toHaveBeenCalled();
    await render({ items: [film()], hasMore: false });
    expect(host.querySelector(".load-more")).toBeNull();
  });

  it("is read only in the pocket", async () => {
    await render({
      items: [film({ here: { path: "Films/Heat.mkv", folder: false } })],
      keep: <button type="button">Keep in this device</button>,
    }, true);

    expect(host.querySelector(".browse-menu")).toBeNull();
    expect(host.querySelector(".browse-actions")).toBeNull();
    expect(host.textContent).not.toContain("Keep in this device");
  });

  it("opens a saved item and leaves an unsaved one visible and focusable without opening it", async () => {
    const unsaved = film({ path: "Films/Missing.mkv", label: "Missing" });
    const saved = film({ here: { path: "Films/Heat.mkv", folder: false } });
    const show = {
      ...catalog(),
      type: "series",
      id: "tt5",
      name: "Show",
      here: { path: "Shows/Show", folder: true, episodes: 3 },
    } satisfies FavoriteCatalogItem;
    const { onPlay, onOpenCatalog, onOpenFolder, onOpenTitle, onRemove } = await render({ items: [unsaved, saved, show] }, true);
    const buttons = cards();

    expect(buttons.map((button) => button.querySelector("strong")?.textContent)).toEqual(["Missing", "Heat", "Show"]);
    expect(buttons[0]!.hasAttribute("disabled")).toBe(false);
    expect(buttons[0]!.getAttribute("aria-disabled")).toBe("true");
    expect(buttons[0]!.closest(".favorite-card")?.classList.contains("pocket-unsaved")).toBe(true);
    expect(buttons[0]!.textContent).toContain("Not saved in this device");
    buttons[0]!.focus();
    expect(document.activeElement).toBe(buttons[0]);
    await click(buttons[0]!);
    await press(buttons[0]!, "Enter");
    expect(onPlay).not.toHaveBeenCalled();
    expect(onOpenCatalog).not.toHaveBeenCalled();
    expect(onOpenFolder).not.toHaveBeenCalled();
    expect(onOpenTitle).not.toHaveBeenCalled();
    expect(onRemove).not.toHaveBeenCalled();

    await press(buttons[1]!, " ");
    expect(document.activeElement).toBe(buttons[1]);
    expect(onPlay).toHaveBeenCalledWith(saved);

    expect(buttons[2]!.textContent).toContain("3 episodes here");
    await click(buttons[2]!);
    expect(onOpenCatalog).toHaveBeenCalledWith(show);
  });

  it("asks once for a film while the server is away, then offers to cancel it", async () => {
    const { postMessage, say } = listenForPocket();
    const item = film();
    await render({ items: [item] }, true);

    await click(menus()[0]!);
    const ask = [...host.querySelectorAll<HTMLButtonElement>(".browse-actions button")]
      .find((button) => button.textContent?.trim() === "Download when the server is back")!;
    await click(ask);
    expect(postMessage).toHaveBeenLastCalledWith({
      type: "keep",
      titles: [{ kind: "library", path: item.path }],
    });

    say([{
      id: "wish-1", path: item.path, name: "Heat", titleType: "movie", titleId: "tt0113277",
      state: "loading", received: 1,
    }]);
    expect(cards()[0]!.textContent).toContain("Downloading");
    say([{
      id: "wish-1", path: item.path, name: "Heat", titleType: "movie", titleId: "tt0113277",
      state: "waiting", received: 0,
    }]);
    expect(cards()[0]!.textContent).toContain("Waits for the server");
    await click(menus()[0]!);
    const cancel = [...host.querySelectorAll<HTMLButtonElement>(".browse-actions button")]
      .find((button) => button.textContent?.trim() === "Cancel")!;
    await click(cancel);
    expect(postMessage).toHaveBeenLastCalledWith({ type: "drop", ids: ["wish-1"], unfinished: true });

    say([]);
    expect(cards()[0]!.textContent).toContain("Not saved in this device");
  });

  it("offers another ask after a failed wish and opens a film saved meanwhile", async () => {
    const { postMessage, say } = listenForPocket();
    const item = film();
    const { onPlay } = await render({ items: [item] }, true);
    const waiting = {
      id: "wish-1", path: item.path, name: "Heat", titleType: "movie", titleId: "tt0113277",
      state: "failed" as const, received: 0,
    };
    say([{ ...waiting, reason: "err.noMatchingSource" }]);
    expect(cards()[0]!.textContent).toContain("No matching source");

    await click(menus()[0]!);
    await click([...host.querySelectorAll<HTMLButtonElement>(".browse-actions button")]
      .find((button) => button.textContent?.trim() === "Download when the server is back")!);
    expect(postMessage).toHaveBeenLastCalledWith({
      type: "keep",
      titles: [{ kind: "library", path: item.path }],
    });

    say([{ ...waiting, state: "ready" }]);
    expect(cards()[0]!.closest(".favorite-card")!.classList.contains("pocket-unsaved")).toBe(false);
    expect(menus()).toHaveLength(0);
    expect(cards()[0]!.textContent).not.toContain("Not saved in this device");
    await click(cards()[0]!);
    expect(onPlay).toHaveBeenCalledWith({
      ...item,
      here: { path: item.path, folder: false },
    });
  });

  it("shows the same waiting wish on a catalogue film and a list item", async () => {
    const { say } = listenForPocket();
    const star = catalog();
    say([{
      id: "wish-1", path: "", name: "Starred", titleType: "movie", titleId: star.id,
      state: "waiting", received: 0,
    }]);
    await render({ items: [star] }, true);
    expect(cards()[0]!.textContent).toContain("Waits for the server");
  });

  it("shows when the copy was taken and never mistakes a missing copy for an empty one", async () => {
    const syncedAt = "2026-12-29T17:40:00.000Z";
    const when = new Intl.DateTimeFormat(localeTag(), {
      day: "numeric", month: "long", hour: "2-digit", minute: "2-digit",
    }).format(new Date(syncedAt));

    await render({ items: [film({ here: { path: "Films/Heat.mkv", folder: false } })], syncedAt }, true);
    expect(host.textContent).toContain(`As of ${when}`);

    await render({ items: [] }, true);
    expect(host.textContent).toContain("This page is copied from the server the next time the app is connected.");
    expect(host.textContent).not.toContain("No favourites yet");

    await render({ items: [], syncedAt }, true);
    expect(host.textContent).toContain("No favourites yet");
    expect(host.textContent).not.toContain("This page is copied from the server the next time the app is connected.");
  });

  it("renders the ordinary page exactly as before outside the pocket", async () => {
    const item = film({ here: { path: "Films/Heat.mkv", folder: false } });
    const { onPlay } = await render({ items: [item], syncedAt: "2026-12-29T17:40:00.000Z" });

    expect(host.querySelector(".pocket-copy")).toBeNull();
    expect(host.querySelector(".pocket-unsaved")).toBeNull();
    expect(host.querySelector(".favorites-view.favorites-view")?.className).toBe("favorites-view");
    expect(host.textContent).not.toContain("Not saved in this device");
    expect(menus()).toHaveLength(1);
    await click(cards()[0]!);
    expect(onPlay).toHaveBeenCalledWith(item);
  });
});

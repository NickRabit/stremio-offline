import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAppStand, type AppStandOptions, type PageStand } from "./embedded";

let host: HTMLDivElement;
let root: Root;
let scrollTo: ReturnType<typeof vi.fn>;

function Stand(options: AppStandOptions) {
  useAppStand(options);
  return null;
}

const mount = async (place: AppStandOptions["place"]) => {
  const takeQuery = vi.fn();
  await act(async () => {
    root.render(createElement(Stand, { place, takeQuery }));
  });
  return takeQuery;
};

const take = (stand: unknown) => {
  act(() => { window.stremioOfflineStand!(stand as PageStand); });
};

const viewport = (scrollHeight: () => number) => {
  vi.spyOn(window, "innerHeight", "get").mockReturnValue(500);
  vi.spyOn(document.documentElement, "scrollHeight", "get").mockImplementation(scrollHeight);
  scrollTo = vi.fn();
  vi.stubGlobal("scrollTo", scrollTo);
};

const advance = async (milliseconds: number) => {
  await act(async () => { vi.advanceTimersByTime(milliseconds); });
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("StremioOfflinePhone/0.9.53");
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
    setTimeout(() => callback(performance.now()), 16));
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => clearTimeout(handle));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("taking the page stand", () => {
  const library = { folder: "Movies/Weekend", sort: "size", desc: true, rows: true, query: "Heat" };
  const showFolder = async (folder: string) => {
    const takeLibrary = vi.fn();
    await act(async () => root.render(createElement(Stand, { place: { view: "library", folder }, takeQuery: vi.fn(), takeLibrary })));
    return takeLibrary;
  };

  it("restores sorting, layout and search in the same folder only once", async () => {
    const apply = await showFolder(library.folder);
    take({ view: "library", library });
    take({ view: "library", library });
    expect(apply).toHaveBeenCalledExactlyOnceWith(library);
  });

  it("leaves the fallback folder unfiltered when the requested folder is missing", async () => {
    const apply = await showFolder("");
    take({ view: "library", library });
    expect(apply).not.toHaveBeenCalled();
  });

  it("preserves a newer filter edit", async () => {
    const apply = await showFolder(library.folder);
    const input = document.createElement("input");
    input.className = "browse-fold-inner";
    host.append(input);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    take({ view: "library", library });
    expect(apply).not.toHaveBeenCalled();
  });

  it("ignores invalid sorting from another app version", async () => {
    const apply = await showFolder(library.folder);
    take({ view: "library", library: { ...library, sort: "bogus" } });
    expect(apply).not.toHaveBeenCalled();
  });

  it("runs a query when the Search place matches", async () => {
    const takeQuery = await mount({ view: "search" });
    take({ view: "search", query: "  heat  " });
    expect(takeQuery).toHaveBeenCalledWith("heat");
  });

  it("does not overwrite text the person has already typed", async () => {
    const takeQuery = await mount({ view: "search" });
    const field = document.createElement("input");
    field.dataset.searchInput = "";
    host.after(field);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.remove();
    take({ view: "search", query: "heat" });
    expect(takeQuery).not.toHaveBeenCalled();
  });

  it("ignores a stand for another view", async () => {
    let height = 900;
    viewport(() => height);
    await mount({ view: "favorites" });
    take({ view: "resume", top: 300 });
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("ignores a stand for another list", async () => {
    let height = 900;
    viewport(() => height);
    await mount({ view: "lists", list: "one" });
    take({ view: "lists", list: "two", top: 300 });
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("ignores a stand while a detail is open", async () => {
    let height = 900;
    viewport(() => height);
    await mount(null);
    take({ view: "favorites", top: 300 });
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("scrolls at once when the page is tall enough", async () => {
    let height = 900;
    viewport(() => height);
    await mount({ view: "favorites", filter: "series" });
    take({ view: "favorites", filter: "series", top: 300.9 });
    expect(scrollTo).toHaveBeenCalledWith(0, 300);
  });

  it("waits for the page to grow and then scrolls without smooth movement", async () => {
    let height = 500;
    viewport(() => height);
    await mount({ view: "resume", filter: "movies" });
    take({ view: "resume", filter: "movies", top: 300 });
    expect(scrollTo).not.toHaveBeenCalled();
    height = 900;
    await advance(16);
    expect(scrollTo).toHaveBeenCalledWith(0, 300);
  });

  it.each(["touchstart", "wheel", "scroll", "keydown"])(
    "gives up as soon as the person acts (%s)",
    async (event) => {
      let height = 500;
      viewport(() => height);
      await mount({ view: "lists" });
      take({ view: "lists", top: 300 });
      act(() => { window.dispatchEvent(new Event(event)); });
      height = 900;
      await advance(100);
      expect(scrollTo).not.toHaveBeenCalled();
    },
  );

  it("leaves the page alone under a finger that came first", async () => {
    viewport(() => 900);
    await mount({ view: "lists" });
    act(() => { window.dispatchEvent(new Event("touchstart")); });
    take({ view: "lists", top: 300 });
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("gives up when the view changes before the page is tall enough", async () => {
    let height = 500;
    viewport(() => height);
    const takeQuery = await mount({ view: "favorites" });
    take({ view: "favorites", top: 300 });
    await act(async () => {
      root.render(createElement(Stand, { place: { view: "home" }, takeQuery }));
    });
    height = 900;
    await advance(100);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("asks for more of the list until the place is there, once for every length", async () => {
    let height = 600;
    viewport(() => height);
    await mount({ view: "favorites" });
    const more = document.createElement("div");
    more.className = "load-more";
    const button = more.appendChild(document.createElement("button"));
    const load = vi.fn();
    button.onclick = load;
    host.after(more);
    take({ view: "favorites", top: 1_000 });
    await advance(2_000);
    expect(load).toHaveBeenCalledTimes(1);
    height = 1_200;
    await advance(100);
    expect(load).toHaveBeenCalledTimes(2);
    await advance(1_500);
    height = 1_800;
    await advance(100);
    more.remove();
    expect(load).toHaveBeenCalledTimes(2);
    expect(scrollTo.mock.calls).toEqual([[0, 1_000]]);
  });

  it("gives up after three seconds", async () => {
    let height = 500;
    viewport(() => height);
    await mount({ view: "lists", list: "one" });
    take({ view: "lists", list: "one", top: 300 });
    await advance(3_000);
    height = 900;
    await advance(100);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("uses the stand only once", async () => {
    let height = 900;
    viewport(() => height);
    await mount({ view: "favorites" });
    take({ view: "favorites", top: 100 });
    take({ view: "favorites", top: 200 });
    expect(scrollTo.mock.calls).toEqual([[0, 100]]);
  });
});

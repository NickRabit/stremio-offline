import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { HomeCard, HomeRowId } from "../../server/src/home";
import { HomeSpotlight, SPOTLIGHT_INTERVAL_MS } from "./HomeSpotlight";
import type { HomeCardActions } from "./HomeCard";
import type { HomeRows } from "./home-state";
import { setLocale } from "./i18n";

const card = (name: string, wide?: string): HomeCard => ({
  kind: "discovery", key: `movie:${name}`, type: "movie", id: name, name, title: name, year: "2026",
  ...(wide ? { wide } : {}),
});

const row = (items: HomeCard[], status: "ok" | "loading" | "error" = "ok") => ({
  status, items, hasMore: false, partial: false, request: 1,
});

const actions = (): HomeCardActions => ({
  play: vi.fn(), open: vi.fn(), reveal: vi.fn(), forget: vi.fn(),
});

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  setLocale("en");
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const render = async (rows: HomeRowId[], states: HomeRows, cardActions = actions(), onVisible?: (visibleRow: HomeRowId) => void) => {
  await act(async () => {
    root.render(<HomeSpotlight rows={rows} states={states} actions={cardActions} resumePlays={false} onVisible={onVisible}/>);
  });
  return cardActions;
};

const activeTitle = () => host.querySelector(".home-spotlight-slide.active")?.getAttribute("aria-label");

describe("HomeSpotlight", () => {
  const rows: HomeRowId[] = ["resume", "catalog:addon:movie:top"];
  const states: HomeRows = {
    resume: row([card("First", "first.jpg")]),
    "catalog:addon:movie:top": row([card("Second", "second.jpg"), card("Third", "third.jpg")]),
  };

  it("renders the first slide active and advances every eight seconds", async () => {
    await render(rows, states);
    expect(activeTitle()).toBe("First");
    expect(host.querySelectorAll(".home-spotlight-slide img")[0]?.getAttribute("loading")).toBe("eager");
    expect(host.querySelectorAll(".home-spotlight-slide img")[1]?.getAttribute("loading")).toBe("eager");

    await act(async () => { await vi.advanceTimersByTimeAsync(SPOTLIGHT_INTERVAL_MS); });
    expect(activeTitle()).toBe("Second");
  });

  it("does not advance after Pause", async () => {
    await render(rows, states);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('button[aria-label="Pause the slideshow"]')!.click();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(SPOTLIGHT_INTERVAL_MS * 2); });
    expect(activeTitle()).toBe("First");
  });

  it("starts paused when reduced motion is requested", async () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: true })));
    await render(rows, states);
    await act(async () => { await vi.advanceTimersByTimeAsync(SPOTLIGHT_INTERVAL_MS * 2); });
    expect(activeTitle()).toBe("First");
    expect(host.querySelector<HTMLButtonElement>(".home-spotlight-toggle")?.getAttribute("aria-label")).toBe("Play the slideshow");
  });

  it("moves with Next, Previous and dot buttons", async () => {
    await render(rows, states);
    await act(async () => { host.querySelector<HTMLButtonElement>(".home-spotlight-next")!.click(); });
    expect(activeTitle()).toBe("Second");
    await act(async () => { host.querySelector<HTMLButtonElement>(".home-spotlight-previous")!.click(); });
    expect(activeTitle()).toBe("First");
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Show 3 of 3"]')!.click(); });
    expect(activeTitle()).toBe("Third");
  });

  it("opens a discovery slide through the shared card action", async () => {
    const clickActions = await render(["resume"], { resume: row([card("First", "first.jpg")]) });
    await act(async () => { host.querySelector<HTMLButtonElement>(".home-spotlight-slide")!.click(); });
    expect(clickActions.open).toHaveBeenCalledWith(expect.objectContaining({ kind: "discovery", key: "movie:First" }));
  });

  it("asks a catalog row to load on mount", async () => {
    const onVisible = vi.fn();
    await render(["catalog:addon:movie:top"], { "catalog:addon:movie:top": row([], "loading") }, actions(), onVisible);
    expect(onVisible).toHaveBeenCalledWith("catalog:addon:movie:top");
  });

  it("keeps the current slide when another row finishes loading", async () => {
    await render(rows, {
      resume: row([], "loading"),
      "catalog:addon:movie:top": row([card("Second", "second.jpg")]),
    });
    expect(activeTitle()).toBe("Second");
    await render(rows, states);
    expect(activeTitle()).toBe("Second");
  });

  it("renders nothing after every row settles without a wide picture", async () => {
    await render(["resume"], { resume: row([card("Poster only")]) });
    expect(host.querySelector(".home-spotlight")).toBeNull();
  });

  it("holds the place while a row is loading", async () => {
    await render(["resume"], { resume: row([], "loading") });
    expect(host.querySelector(".home-spotlight-pending")).not.toBeNull();
  });
});

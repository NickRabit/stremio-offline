import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { HomeCard, HomeRowId } from "../../server/src/home";
import { HomeSpotlight, SPOTLIGHT_INTERVAL_MS, SPOTLIGHT_WAIT_MS } from "./HomeSpotlight";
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

  it("comes back on the slide a title was opened from, once", async () => {
    await render(rows, states);
    await act(async () => { host.querySelector<HTMLButtonElement>(".home-spotlight-next")!.click(); });
    await act(async () => { host.querySelector<HTMLButtonElement>(".home-spotlight-slide.active")!.click(); });
    await act(async () => { root.render(null); });
    await render(rows, states);
    expect(activeTitle()).toBe("Second");
    await act(async () => { root.render(null); });
    await render(rows, states);
    expect(activeTitle()).toBe("First");
  });

  it("stops waiting for a slide an addon never sends", async () => {
    await render(rows, states);
    await act(async () => { host.querySelector<HTMLButtonElement>(".home-spotlight-next")!.click(); });
    await act(async () => { host.querySelector<HTMLButtonElement>(".home-spotlight-slide.active")!.click(); });
    await act(async () => { root.render(null); });
    await render([...rows, "recent"], { ...states, recent: row([card("Fourth", "fourth.jpg")]), "catalog:addon:movie:top": { ...row([]), partial: true } });
    expect(activeTitle()).toBe("First");
    await act(async () => { await vi.advanceTimersByTimeAsync(SPOTLIGHT_WAIT_MS - 100); });
    expect(activeTitle()).toBe("First");
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    await act(async () => { await vi.advanceTimersByTimeAsync(SPOTLIGHT_INTERVAL_MS); });
    expect(activeTitle()).not.toBe("First");
  });

  it("waits for the slide it came back for while that row is still loading", async () => {
    await render(rows, states);
    await act(async () => { host.querySelector<HTMLButtonElement>(".home-spotlight-next")!.click(); });
    await act(async () => { host.querySelector<HTMLButtonElement>(".home-spotlight-slide.active")!.click(); });
    await act(async () => { root.render(null); });
    const slow: HomeRowId[] = ["favorites", ...rows, "recent"];
    const rest: HomeRows = { ...states, recent: row([card("Fourth", "fourth.jpg")]), "catalog:addon:movie:top": row([], "loading") };
    await render(slow, { ...rest, favorites: row([], "loading") });
    expect(activeTitle()).toBe("First");
    await render(slow, { ...rest, favorites: row([card("Zero", "zero.jpg")]) });
    expect(activeTitle(), "a slide that arrives before it must not replace the one shown").toBe("First");
    await act(async () => { await vi.advanceTimersByTimeAsync(SPOTLIGHT_INTERVAL_MS); });
    expect(activeTitle()).toBe("First");
    const unfinished = { ...row([]), partial: true };
    await render(slow, { ...rest, "catalog:addon:movie:top": unfinished, favorites: row([card("Zero", "zero.jpg")]) });
    await act(async () => { await vi.advanceTimersByTimeAsync(SPOTLIGHT_INTERVAL_MS / 4); });
    expect(activeTitle(), "a catalogue that is asked again is still to come").toBe("First");
    await render(slow, { ...rest, ...states, favorites: row([card("Zero", "zero.jpg")]) });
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

  it("plays a resume slide when the account chose so, but opens a remote favourite like its shelf does", async () => {
    const remote = (key: string): HomeCard => ({ kind: "remote", key, title: key, provider: "jellyfin", libraryId: "l", itemId: key, wide: `${key}.jpg` } as unknown as HomeCard);
    const cardActions = actions();
    await act(async () => {
      root.render(<HomeSpotlight rows={["resume", "favorites"]} states={{ resume: row([remote("Resumed")]), favorites: row([remote("Liked")]) }}
        actions={cardActions} resumePlays onVisible={undefined}/>);
    });
    act(() => (host.querySelector(".home-spotlight-slide.active") as HTMLButtonElement).click());
    expect(cardActions.play).toHaveBeenCalledTimes(1);
    act(() => (host.querySelector(".home-spotlight-next") as HTMLButtonElement).click());
    act(() => (host.querySelector(".home-spotlight-slide.active") as HTMLButtonElement).click());
    expect(cardActions.open).toHaveBeenCalledTimes(1);
    expect(cardActions.play).toHaveBeenCalledTimes(1);
  });

  it("stays on the shown slide when the rows are replaced and then grow", async () => {
    const one: HomeRowId[] = ["resume"];
    await render(one, { resume: row([card("A", "a.jpg"), card("B", "b.jpg"), card("C", "c.jpg")]) });
    await render(one, { resume: row([card("X", "x.jpg"), card("Y", "y.jpg"), card("Z", "z.jpg")]) });
    await act(async () => { vi.advanceTimersByTime(SPOTLIGHT_INTERVAL_MS); });
    expect(activeTitle()).toBe("Y");
    await render(one, { resume: row([card("B", "b.jpg"), card("Y", "y.jpg"), card("Z", "z.jpg"), card("W", "w.jpg")]) });
    expect(activeTitle()).toBe("Y");
  });
});

describe("HomeSpotlight pictures", () => {
  const many: HomeRowId[] = ["resume"];
  const names = ["A", "B", "C", "D", "E", "F"];
  const states: HomeRows = { resume: row(names.map((name) => card(name, `${name}.jpg`))) };
  const drawn = () => [...host.querySelectorAll<HTMLImageElement>(".home-spotlight-slide img")].map((image) => image.getAttribute("src"));

  it("asks only for the shown slide and its neighbours, and keeps the ones already seen", async () => {
    await render(many, states);
    expect(drawn()).toEqual(["A.jpg", "B.jpg", "F.jpg"]);
    await act(async () => { vi.advanceTimersByTime(SPOTLIGHT_INTERVAL_MS); });
    expect(drawn()).toEqual(["A.jpg", "B.jpg", "C.jpg", "F.jpg"]);
  });

  it("leaves out a slide whose picture did not load, and tries again when the row is answered anew", async () => {
    await render(many, states);
    await act(async () => { host.querySelector(".home-spotlight-slide.active img")!.dispatchEvent(new Event("error")); });
    expect(activeTitle()).toBe("B");
    expect(host.querySelectorAll(".home-spotlight-slide")).toHaveLength(5);
    await render(many, { resume: { ...states.resume!, status: "loading", request: 2 } });
    expect(host.querySelectorAll(".home-spotlight-slide")).toHaveLength(5);
    await render(many, { resume: { ...states.resume!, status: "error", request: 2 } });
    expect(host.querySelectorAll(".home-spotlight-slide")).toHaveLength(5);
    await render(many, { resume: { ...states.resume!, request: 3 } });
    expect(host.querySelectorAll(".home-spotlight-slide")).toHaveLength(6);
  });

  it("goes on after a tap on its controls, and waits only for the keyboard's focus", async () => {
    await render(many, states);
    const next = host.querySelector<HTMLButtonElement>(".home-spotlight-next")!;
    let keyboard = false;
    next.matches = ((selector: string) => selector === ":focus-visible" ? keyboard : Element.prototype.matches.call(next, selector)) as typeof next.matches;
    await act(async () => { next.focus(); next.click(); });
    expect(activeTitle()).toBe("B");
    await act(async () => { vi.advanceTimersByTime(SPOTLIGHT_INTERVAL_MS); });
    expect(activeTitle()).toBe("C");
    keyboard = true;
    // The first key press turns the focus a tap left behind into the keyboard's, with no focus event.
    await act(async () => { vi.advanceTimersByTime(SPOTLIGHT_INTERVAL_MS); });
    expect(activeTitle()).toBe("C");
  });

  it("turns the slide on a sideways swipe without opening the title, and leaves edge and downward swipes alone", async () => {
    const cardActions = await render(many, states);
    const swipe = async (from: [number, number], to: [number, number]) => {
      const slide = host.querySelector<HTMLButtonElement>(".home-spotlight-slide.active")!;
      const send = (type: string, [clientX, clientY]: [number, number]) => {
        const event = new MouseEvent(type, { bubbles: true, clientX, clientY });
        Object.assign(event, { pointerType: "touch", isPrimary: true });
        slide.dispatchEvent(event);
      };
      await act(async () => { send("pointerdown", from); send("pointerup", to); slide.click(); });
    };
    await swipe([300, 100], [200, 110]);
    expect(activeTitle()).toBe("B");
    host.querySelector<HTMLButtonElement>(".home-spotlight-slide.active")!.focus();
    await swipe([200, 100], [300, 110]);
    expect(activeTitle()).toBe("A");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("A");
    expect(cardActions.open).not.toHaveBeenCalled();
    // Chrome sends no click after a longer swipe, so the next one may be the keyboard's.
    const key = new MouseEvent("click", { bubbles: true, detail: 0 });
    await act(async () => {
      const slide = host.querySelector<HTMLButtonElement>(".home-spotlight-slide.active")!;
      for (const [type, clientX] of [["pointerdown", 300], ["pointerup", 200]] as const) {
        slide.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, clientX, clientY: 100 }), { pointerType: "touch", isPrimary: true }));
      }
    });
    await act(async () => { vi.advanceTimersByTime(1000); host.querySelector(".home-spotlight-slide.active")!.dispatchEvent(key); });
    expect(cardActions.open).toHaveBeenCalledTimes(1);
    await swipe([200, 100], [300, 110]);
    expect(activeTitle()).toBe("A");
    await swipe([5, 100], [200, 100]);
    await swipe([200, 100], [250, 300]);
    expect(activeTitle()).toBe("A");
    await swipe([200, 100], [201, 100]);
    expect(cardActions.open).toHaveBeenCalledTimes(4);
  });
});

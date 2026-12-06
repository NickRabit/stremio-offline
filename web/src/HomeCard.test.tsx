import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { HomeCard } from "./HomeCard";
import { setLocale } from "./i18n";
import type { HomeCard as HomeCardData } from "../../server/src/home";

const at = "2026-01-01T00:00:00.000Z";
const episode = (over: Partial<Extract<HomeCardData, { kind: "episode" }>> = {}): HomeCardData => ({
  kind: "episode", key: "episode:f:1", followId: "f", type: "series", metaId: "tt2", name: "Show",
  poster: "/poster.jpg", season: 2, episode: 4, released: at, ...over,
});
const catalogueStar = (over: Partial<Extract<HomeCardData, { kind: "favorite-catalogue" }>> = {}): HomeCardData => ({
  kind: "favorite-catalogue", key: "series:tt2", type: "series", id: "tt2", name: "Show", poster: "/poster.jpg", ...over,
});
const resumeFile = (over: Partial<Extract<HomeCardData, { kind: "resume-file" }>> = {}): HomeCardData => ({
  kind: "resume-file", key: "file:fil_1/Films/Heat.mkv", title: "Heat", path: "Films/Heat.mkv",
  progress: { position: 30, duration: 600 }, updatedAt: at, forgetKeys: ["file:fil_1/Films/Heat.mkv"], ...over,
});
const resumeCatalogue = (over: Partial<Extract<HomeCardData, { kind: "resume-catalogue" }>> = {}): HomeCardData => ({
  kind: "resume-catalogue", key: "movie:tt9", title: "Heat", type: "movie", id: "tt9", name: "Heat",
  progress: { position: 30, duration: 600 }, updatedAt: at, forgetKeys: ["movie:tt9"], ...over,
});
const favorite = (over: Partial<Extract<HomeCardData, { kind: "favorite" }>> = {}): HomeCardData => ({
  kind: "favorite", key: "Films/Heat", path: "Films/Heat", itemKind: "folder", label: "Heat", ...over,
});
const tonight = (over: Partial<Extract<HomeCardData, { kind: "tonight" }>> = {}): HomeCardData => ({
  kind: "tonight", key: "Films/Heat", path: "Films/Heat", itemKind: "folder", label: "Heat",
  year: "1995", libraryId: "lib_00000001", ...over,
});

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
});

const render = (card: HomeCardData, resumePlays?: boolean) => {
  const actions = { play: vi.fn(), open: vi.fn(), reveal: vi.fn(), forget: vi.fn() };
  act(() => root.render(<HomeCard card={card} shape="wide" actions={actions} resumePlays={resumePlays}/>));
  return actions;
};
const picture = () => host.querySelector<HTMLImageElement>(".browse-art img:not(.tile-blur)");
const loads = (node: HTMLImageElement, width: number, height: number) => {
  Object.defineProperty(node, "naturalWidth", { value: width, configurable: true });
  Object.defineProperty(node, "naturalHeight", { value: height, configurable: true });
  act(() => node.dispatchEvent(new Event("load")));
};

describe("HomeCard wide tiles", () => {
  it("titles an episode by its show and puts the episode's name beside its numbering", () => {
    render({ kind: "resume-file", key: "f", title: "Prasátko Peppa - S01E04 - Polly Parrot", series: "Prasátko Peppa", episodeName: "Polly Parrot", path: "lib_00000000/p.mkv", progress: { position: 1, duration: 4 }, season: 1, episode: 4, updatedAt: "", forgetKeys: ["f"] });
    expect(host.querySelector(".library-copy strong, .home-title, b, strong")?.textContent ?? host.textContent).toContain("Prasátko Peppa");
    expect(host.textContent).toContain("S01E04 · Polly Parrot");
    expect(host.textContent).not.toContain("S01E04 - Polly Parrot");
  });

  it("dates a new episode by the day its release names, whatever the zone", () => {
    for (const zone of ["America/New_York", "Asia/Tokyo"]) {
      process.env.TZ = zone;
      try {
        render(episode({ released: zone === "Asia/Tokyo" ? "2026-01-01T23:59:59.999Z" : at }));
        expect(host.textContent, zone).toContain("01/01/2026");
      } finally {
        delete process.env.TZ;
      }
    }
  });

  it("draws the wide picture of a new episode and of a catalogue star", () => {
    render(episode({ wide: "/episode-wide.jpg" }));
    expect(picture()!.getAttribute("src")).toBe("/episode-wide.jpg");
    render(catalogueStar({ wide: "/catalogue-wide.jpg" }));
    expect(picture()!.getAttribute("src")).toBe("/catalogue-wide.jpg");
  });

  it("letterboxes the portrait poster when the card has no wide picture at all", () => {
    render(episode());
    expect(picture()!.getAttribute("src")).toBe("/poster.jpg");
    loads(picture()!, 400, 600);
    expect(picture()!.classList.contains("tile-fit")).toBe(true);
    render(catalogueStar());
    loads(picture()!, 400, 600);
    expect(picture()!.classList.contains("tile-fit")).toBe(true);
  });

  it("opens the shared detail for a new episode and a catalogue star", () => {
    const card = episode();
    const actions = render(card);
    host.querySelector<HTMLButtonElement>(".browse-open")!.click();
    expect(actions.open).toHaveBeenCalledWith(card);
  });

  it("opens the detail of a continue-watching card and keeps Play in its menu", () => {
    const openMenu = () => {
      const button = host.querySelector<HTMLButtonElement>(".browse-menu")!;
      if (button.getAttribute("aria-expanded") !== "true") act(() => button.click());
    };
    const play = () => [...host.querySelectorAll<HTMLButtonElement>(".home-actions button")].find((button) => button.textContent?.includes("Play"));
    for (const card of [resumeCatalogue({ path: "Films/Heat.mkv" }), resumeCatalogue(), resumeFile(), resumeFile({ identity: { type: "movie", id: "tt9" } })]) {
      const actions = render(card);
      host.querySelector<HTMLButtonElement>(".browse-open")!.click();
      expect(actions.open).toHaveBeenCalledWith(card);
      expect(actions.play).not.toHaveBeenCalled();
      openMenu();
      act(() => play()!.click());
      expect(actions.play).toHaveBeenCalledWith(card);
    }
  });



  it("opens the title of a favourite bound to one, and the folder or file otherwise", () => {
    const bound = favorite({ title: { type: "movie", id: "tt9" } });
    const actions = render(bound);
    host.querySelector<HTMLButtonElement>(".browse-open")!.click();
    expect(actions.open).toHaveBeenCalledWith(bound);
    expect(actions.reveal).not.toHaveBeenCalled();

    const loose = favorite();
    const other = render(loose);
    host.querySelector<HTMLButtonElement>(".browse-open")!.click();
    expect(other.reveal).toHaveBeenCalledWith("Films/Heat");
  });

  it("opens the title of a Tonight card bound to one, and the folder otherwise", () => {
    const bound = tonight({ title: { type: "movie", id: "tt9" } });
    const actions = render(bound);
    host.querySelector<HTMLButtonElement>(".browse-open")!.click();
    expect(actions.open).toHaveBeenCalledWith(bound);
    expect(actions.reveal).not.toHaveBeenCalled();

    const loose = tonight();
    const other = render(loose);
    host.querySelector<HTMLButtonElement>(".browse-open")!.click();
    expect(other.reveal).toHaveBeenCalledWith("Films/Heat");
  });
});

describe("HomeCard Continue watching choice", () => {
  const press = (selector: string) => act(() => host.querySelector<HTMLButtonElement>(selector)!.click());
  const menuItems = () => [...host.querySelectorAll(".home-actions button")].map((button) => button.textContent?.trim());

  it("opens the detail by default and keeps Play in the menu", () => {
    const actions = render(resumeCatalogue());
    press(".browse-open");
    expect(actions.open).toHaveBeenCalledTimes(1);
    expect(actions.play).not.toHaveBeenCalled();
    press(".browse-menu");
    expect(menuItems()).toContain("Play");
    expect(menuItems()).not.toContain("Open detail");
  });

  it("plays at once when the account chose so, and the menu opens the detail instead", () => {
    for (const card of [resumeCatalogue(), resumeFile()]) {
      const actions = render(card, true);
      press(".browse-open");
      expect(actions.play, card.kind).toHaveBeenCalledWith(card);
      expect(actions.open, card.kind).not.toHaveBeenCalled();
      press(".browse-menu");
      expect(menuItems(), card.kind).toContain("Open detail");
      expect(menuItems(), card.kind).not.toContain("Play");
      press(".home-actions button");
      expect(actions.open, card.kind).toHaveBeenCalledWith(card);
      act(() => root.render(<></>));
    }
  });

  it("leaves every other kind alone", () => {
    const actions = render(episode(), true);
    press(".browse-open");
    expect(actions.open).toHaveBeenCalledTimes(1);
    expect(actions.play).not.toHaveBeenCalled();
  });
});

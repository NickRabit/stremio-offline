import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { OMIT_IDLE_MS, SCROLLING_MS } from "./home-omit";
import { Home } from "./Home";
import { EAGER_CARDS } from "./HomeShelf";
import { setLocale } from "./i18n";
import { ChildModeProvider } from "./child-mode";
import type { HomeRowState, HomeRows } from "./home-state";
import type { HomeCard, HomeOrderEntry, HomeRowId } from "../../server/src/home";
import { homeCatalogRowId } from "../../server/src/home";
import type { Download, TileShape } from "./types";

const at = "2026-01-01T00:00:00.000Z";
const job = (over: Partial<Download> & Pick<Download, "id">): Download => ({
  title: over.id, status: "queued", target: `${over.id}.mkv`, received: 0, speed: 0,
  createdAt: at, updatedAt: at, pending: false, order: 0, mine: true, ...over,
});
const rowState = (over: Partial<HomeRowState> = {}): HomeRowState => ({ status: "ok", items: [], hasMore: false, partial: false, request: 1, ...over });
const allEmpty = (over: Partial<HomeRows> = {}): HomeRows => ({
  resume: rowState(), episodes: rowState(), completed: rowState(), recent: rowState(), tonight: rowState(), because: rowState(), favorites: rowState(), confirm: rowState(), ...over,
});
type ResumeFile = Extract<HomeCard, { kind: "resume-file" }>;
type Completed = Extract<HomeCard, { kind: "completed" }>;
type Favorite = Extract<HomeCard, { kind: "favorite" }>;
type Episode = Extract<HomeCard, { kind: "episode" }>;
type Recent = Extract<HomeCard, { kind: "recent" }>;
type Tonight = Extract<HomeCard, { kind: "tonight" }>;
type Confirm = Extract<HomeCard, { kind: "confirm" }>;
type Discovery = Extract<HomeCard, { kind: "discovery" }>;
type ListTitle = Extract<HomeCard, { kind: "list-title" }>;
const resumeFile = (key = "file:a"): ResumeFile => ({
  kind: "resume-file", key, title: `Title ${key}`, path: `lib_00000000/${key}.mkv`,
  progress: { position: 1, duration: 4 }, updatedAt: at, forgetKeys: [key, `${key}:extra`],
});
const catalogue = (over: Partial<Extract<HomeCard, { kind: "resume-catalogue" }>> = {}): HomeCard => ({
  kind: "resume-catalogue", key: "series:tt2:2:4", title: "Show", type: "series", id: "tt2", name: "Show",
  season: 2, episode: 4, progress: { position: 1, duration: 4 }, updatedAt: at, forgetKeys: ["series:tt2:2:4"], ...over,
});
const completedCard = (): Completed => ({ kind: "completed", key: "lib_00000000/c.mkv", title: "Film", path: "lib_00000000/c.mkv", completedAt: at });
const favoriteCard = (itemKind: "file" | "folder", key = "lib_00000000/d"): Favorite => ({ kind: "favorite", key, path: key, itemKind, label: "Fav" });
const episodeCard = (): Episode => ({ kind: "episode", key: "episode:f:1", followId: "f", type: "series", metaId: "tt2", name: "Show", poster: "art", season: 2, episode: 4, released: "2026-10-03T00:00:00Z" });
const recentCard = (): Recent => ({ kind: "recent", key: "lib_00000000/r.mkv", path: "lib_00000000/r.mkv", label: "Recent", addedAt: at, libraryId: "lib_00000000", season: 2, episode: 4 });
const tonightFile = (): Tonight => ({ kind: "tonight", key: "lib_00000000/t.mkv", path: "lib_00000000/t.mkv", itemKind: "file", label: "Tonight", year: "2024", libraryId: "lib_00000000" });
const tonightFolder = (): Tonight => ({ kind: "tonight", key: "lib_00000000/tf", path: "lib_00000000/tf", itemKind: "folder", label: "Folder", libraryId: "lib_00000000" });
const confirmCard = (): Confirm => ({ kind: "confirm", key: "s1", libraryId: "lib_00000000", library: "Films", label: "guess.mkv", path: "lib_00000000/guess.mkv", candidate: { name: "Real Title", year: "2023", poster: "art" } });
const discoveryCard = (): Discovery => ({ kind: "discovery", key: "movie:tt1", type: "movie", id: "tt1", name: "Film", title: "Film", year: "2025" });
const becauseCard = (): ListTitle => ({
  kind: "list-title", key: "because:movie:tt2", type: "movie", id: "tt2", name: "Arrival",
  title: "Arrival", available: [],
});
const catalogAddon = { key: "cinemeta", role: "catalog" as const, enabled: true, globalSearch: true, showOnHome: true,
  manifest: { id: "com.linvo.cinemeta", name: "Cinemeta", version: "1", catalogs: [{ type: "movie", id: "top", name: "Popular" }] } };
const catalogRow = homeCatalogRowId("cinemeta", "movie", "top");
const catalogOrder: HomeOrderEntry[] = [
  { id: "resume" }, { id: "favorites" }, { id: "tonight" }, { id: "because" }, { id: catalogRow },
  { id: "episodes" }, { id: "completed" }, { id: "recent" }, { id: "confirm" },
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
  vi.unstubAllGlobals();
});

type Overrides = Partial<Parameters<typeof Home>[0]>;

const render = async (over: Overrides = {}, child = false, pocket = false) => {
  const props: Parameters<typeof Home>[0] = {
    jobs: [], libraries: [], addons: [], admin: false, rows: allEmpty(), shape: "wide" as TileShape,
    onShowDownloads: vi.fn(), onAction: vi.fn(async () => undefined),
    onToggleShape: vi.fn(), onRetry: vi.fn(), onShowAll: vi.fn(), onShuffle: vi.fn(),
    onPlay: vi.fn(), onOpenCatalogue: vi.fn(), onReveal: vi.fn(), onForgotten: vi.fn(), onError: vi.fn(),
    ...over,
  };
  await act(async () => { root.render(<ChildModeProvider child={child} catalogue pocket={pocket}><Home {...props}/></ChildModeProvider>); });
  return props;
};

const cardButtons = (row = ".hq-card") => [...host.querySelectorAll<HTMLDivElement>(row)].map((card) => [...card.querySelectorAll<HTMLButtonElement>("button")]);
const row = (id: string) => host.querySelector<HTMLElement>(`[data-row="${id}"]`);
const primary = (id: string) => row(id)!.querySelector<HTMLButtonElement>(".browse-open")!;
const menuButton = (id: string) => row(id)!.querySelector<HTMLButtonElement>(".browse-menu")!;
const menuItem = (text: string) => [...host.querySelectorAll<HTMLButtonElement>(".home-actions button")].find((button) => button.textContent?.includes(text));
const click = async (element: HTMLElement) => { await act(async () => { element.click(); await Promise.resolve(); await Promise.resolve(); }); };
const openMenu = async (id: string) => { await act(async () => { menuButton(id).click(); }); };

describe("Home", () => {
  it("draws no queue or customisation for a child", async () => {
    await render({
      jobs: [job({ id: "failed", status: "failed" })],
      rows: allEmpty({ resume: rowState({ items: [resumeFile()], hasMore: true }), favorites: rowState({ items: [favoriteCard("file")] }) }),
    }, true);
    expect(host.querySelector(".hq-card")).toBeNull();
    expect(host.querySelector(".shape-toggle")).toBeNull();
    expect(host.querySelector(".resume-show-all")).toBeNull();
  });

  it("draws no row and shows the empty state when the queue is empty and every server row answered empty", async () => {
    await render({
      jobs: [job({ id: "done", status: "completed" }), job({ id: "theirs", mine: false })],
      rows: allEmpty(),
    });
    expect(host.querySelector(".home-row")).toBeNull();
    expect(host.querySelector(".empty")).not.toBeNull();
    expect(host.textContent).toContain("Nothing here yet");
  });

  it("withholds the empty state while a row is still loading or has failed", async () => {
    await render({ rows: allEmpty({ resume: rowState({ status: "loading" }) }) });
    expect(host.querySelector(".empty")).toBeNull();
    await render({ rows: allEmpty({ resume: rowState({ status: "error" }) }) });
    expect(host.querySelector(".empty")).toBeNull();
  });

  it("draws a quiet Downloads strip for healthy jobs, with no cards", async () => {
    await render({ jobs: [job({ id: "running", status: "downloading", total: 100, received: 50, speed: 1024 })] });
    expect(host.querySelector(".home-row")).not.toBeNull();
    expect(host.querySelector(".empty")).toBeNull();
    expect(host.textContent).toContain("Downloads");
    expect(host.querySelectorAll(".hq-card")).toHaveLength(0);
    expect(host.querySelector(".home-row .resume-show-all")!.textContent).toContain("Show all");
  });

  it("draws a card only for a job that needs attention", async () => {
    await render({ jobs: [
      job({ id: "running", status: "downloading" }),
      job({ id: "queued", status: "queued", order: 1 }),
      job({ id: "failed", status: "failed", order: 2 }),
      job({ id: "blocked", status: "paused", pauseReason: "storage", order: 3 }),
    ] });
    expect(cardButtons().map((buttons) => buttons[0]!.textContent)).toEqual(["failed", "blocked"]);
  });

  it("draws the shelves in the page order with Downloads last", async () => {
    await render({
      admin: true,
      addons: [catalogAddon],
      order: catalogOrder,
      jobs: [job({ id: "failed", status: "failed" })],
      rows: allEmpty({
        resume: rowState({ items: [resumeFile()] }),
        favorites: rowState({ items: [favoriteCard("file")] }),
        tonight: rowState({ items: [tonightFile()] }),
        [catalogRow]: rowState({ items: [discoveryCard()] }),
        episodes: rowState({ items: [episodeCard()] }),
        completed: rowState({ items: [completedCard()] }),
        recent: rowState({ items: [recentCard()] }),
        confirm: rowState({ items: [confirmCard()], total: 1 }),
      }),
    });
    expect([...host.querySelectorAll<HTMLElement>(".home-row")].map((element) => element.dataset.row ?? "downloads"))
      .toEqual(["resume", "favorites", "tonight", catalogRow, "episodes", "completed", "recent", "downloads"]);
    expect(row("confirm")).toBeNull();
  });

  it("sends a child with an empty Home to the library, and offers the way to nobody else", async () => {
    const props = await render({ onOpenLibrary: vi.fn() }, true);
    const button = host.querySelector<HTMLButtonElement>(".empty button")!;
    expect(button.textContent).toBe("Library");
    await click(button);
    expect(props.onOpenLibrary).toHaveBeenCalledOnce();
    await render({ onOpenLibrary: vi.fn() });
    expect(host.querySelector(".empty button")).toBeNull();
  });

  it("draws the spotlight only for a flagged order entry and never for a child", async () => {
    const wide = { ...discoveryCard(), wide: "wide.jpg" };
    const rows = allEmpty({ [catalogRow]: rowState({ items: [wide] }) });
    const props = { admin: true, addons: [catalogAddon], order: catalogOrder, rows };
    await render(props);
    expect(host.querySelector(".home-spotlight")).toBeNull();

    await render({ ...props, order: catalogOrder.map((entry) => entry.id === catalogRow ? { ...entry, spotlight: true as const } : entry) });
    expect(host.querySelector(".home-spotlight")).not.toBeNull();
    expect(host.querySelector(".home-spotlight-slide.active")?.getAttribute("aria-label")).toBe("Film");

    await render({ ...props, order: catalogOrder.map((entry) => entry.id === catalogRow ? { ...entry, spotlight: true as const } : entry) }, true);
    expect(host.querySelector(".home-spotlight")).toBeNull();
    // The phone without its server is as narrow, and says itself whether it has one.
    await render({ ...props, order: catalogOrder.map((entry) => entry.id === catalogRow ? { ...entry, spotlight: true as const } : entry) }, true, true);
    expect(host.querySelector(".home-spotlight")).not.toBeNull();
  });

  it("keeps the title and the action as sibling buttons", async () => {
    const { onShowDownloads } = await render({ jobs: [job({ id: "Duna", status: "failed" })] });
    const [title, action] = cardButtons()[0]!;
    expect(title!.classList.contains("hq-title")).toBe(true);
    expect(title!.contains(action!)).toBe(false);
    expect(action!.contains(title!)).toBe(false);
    await click(title!);
    expect(onShowDownloads).toHaveBeenCalled();
  });

  it("calls onAction with the action the state names", async () => {
    const failed = job({ id: "failed", status: "failed" });
    const paused = job({ id: "paused", status: "paused", pauseReason: "user", order: 1 });
    const { onAction } = await render({ jobs: [failed, paused] });
    expect(cardButtons()).toHaveLength(1);
    await click(cardButtons()[0]![1]!);
    expect(onAction).toHaveBeenCalledWith(failed, "retry");
    expect(cardButtons().some((buttons) => buttons[0]!.textContent?.includes("paused"))).toBe(false);
  });

  it("opens the Downloads view for a job Home cannot repair", async () => {
    const blocked = job({ id: "blocked", status: "paused", pauseReason: "storage" });
    const { onAction, onShowDownloads } = await render({ jobs: [blocked] });
    await click(cardButtons()[0]![1]!);
    expect(onShowDownloads).toHaveBeenCalled();
    expect(onAction).not.toHaveBeenCalled();
    expect(cardButtons()[0]![1]!.textContent).toContain("Downloads");
  });

  it("disables only the card whose mutation is pending and restores it on failure", async () => {
    let rejectAction: (error: unknown) => void = () => undefined;
    const onAction = vi.fn(() => new Promise<void>((_resolve, reject) => { rejectAction = reject; }));
    await render({ jobs: [job({ id: "a", status: "failed" }), job({ id: "b", status: "failed", order: 1 })], onAction });

    await click(cardButtons()[0]![1]!);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(cardButtons()[0]![1]!.disabled).toBe(true);
    expect(cardButtons()[1]![1]!.disabled).toBe(false);

    await act(async () => { rejectAction(new Error("the queue refused it")); });
    expect(cardButtons()[0]![1]!.disabled).toBe(false);
    expect(cardButtons()[1]![1]!.disabled).toBe(false);
  });

  it("does not draw a shelf with no items", async () => {
    await render({ rows: allEmpty({ completed: rowState({ items: [completedCard()] }) }) });
    expect(row("resume")).toBeNull();
    expect(row("favorites")).toBeNull();
    expect(row("completed")).not.toBeNull();
  });

  it("draws a fixed-height skeleton on a row's first load", async () => {
    await render({ rows: allEmpty({ resume: rowState({ status: "loading", items: [] }) }) });
    expect(row("resume")).not.toBeNull();
    expect(row("resume")!.querySelector(".resume-strip.skeleton")).not.toBeNull();
  });

  it("draws every built-in heading and skeleton without waiting for row state or addon order", async () => {
    await render({ addons: [catalogAddon], rows: {} });
    const rows = [...host.querySelectorAll<HTMLElement>(".home-row")];
    expect(rows.map((element) => element.dataset.row)).toEqual(["resume", "favorites", "tonight", "episodes", "completed", "recent"]);
    expect(rows.every((element) => element.querySelector(".resume-strip.skeleton") !== null)).toBe(true);
    expect(host.textContent).toContain("Continue watching");
    expect(row(catalogRow)).toBeNull();
  });

  it("draws nothing, not a skeleton, while a row that answered empty before refreshes", async () => {
    await render({ rows: allEmpty({ resume: rowState({ status: "loading", items: [], settled: true }), completed: rowState({ items: [completedCard()] }) }) });
    expect(row("resume")).toBeNull();
  });

  it("keeps its cards on refresh and marks the row as loading", async () => {
    await render({ rows: allEmpty({ resume: rowState({ status: "loading", items: [resumeFile()] }) }) });
    expect(row("resume")!.querySelectorAll(".home-card")).toHaveLength(1);
    expect(row("resume")!.querySelector(".resume-strip.refreshing")).not.toBeNull();
  });

  it("creates pictures only for the cards a near shelf shows, and the rest once it is moved", async () => {
    const items = Array.from({ length: 8 }, (_, index) => ({ ...episodeCard(), key: `episode:f:${index}` }));
    await render({ rows: allEmpty({ episodes: rowState({ items }) }) });
    const loading = () => [...row("episodes")!.querySelectorAll(".home-card")].map((card) => card.querySelector(".browse-art img:not(.tile-blur)")?.getAttribute("loading") ?? null);
    // jsdom measures nothing, so the shelf keeps its default of six shown cards.
    expect(loading()).toEqual(["eager", "eager", "eager", "eager", "eager", "eager", null, null]);
    expect(row("episodes")!.querySelectorAll(".home-card")).toHaveLength(8);
    await act(async () => { row("episodes")!.querySelector(".resume-strip")!.dispatchEvent(new Event("scroll", { bubbles: true })); });
    expect(loading()).toEqual(["eager", "eager", "eager", "eager", "eager", "eager", "lazy", "lazy"]);
  });

  it("gives a shelf far below the screen no pictures until it comes near", async () => {
    const strips = new Map<Element, (entries: Array<{ isIntersecting: boolean }>) => void>();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
      observe = (element: Element) => { if (element.classList.contains("resume-strip")) strips.set(element, this.callback); };
      disconnect = vi.fn();
    });
    const items = Array.from({ length: 8 }, (_, index) => ({ ...episodeCard(), key: `episode:f:${index}` }));
    await render({ rows: allEmpty({ episodes: rowState({ items }) }) });
    const pictures = () => row("episodes")!.querySelectorAll(".home-card .browse-art img:not(.tile-blur)");
    expect(pictures()).toHaveLength(0);
    await act(async () => { strips.get(row("episodes")!.querySelector(".resume-strip")!)!([{ isIntersecting: true }]); });
    expect([...pictures()].map((picture) => picture.getAttribute("loading"))).toEqual(Array(6).fill("eager"));
  });

  it("mounts only the first cards of a far shelf and keeps them when the rest arrive", async () => {
    const strips = new Map<Element, (entries: Array<{ isIntersecting: boolean }>) => void>();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
      observe = (element: Element) => { if (element.classList.contains("resume-strip")) strips.set(element, this.callback); };
      disconnect = vi.fn();
    });
    const items = Array.from({ length: 20 }, (_, index) => ({ ...episodeCard(), key: `episode:f:${index}` }));
    await render({ rows: allEmpty({ episodes: rowState({ items }) }) });
    const strip = row("episodes")!.querySelector(".resume-strip")!;
    const mounted = () => [...row("episodes")!.querySelectorAll<HTMLElement>(".home-card")];
    const first = mounted();
    expect(first).toHaveLength(EAGER_CARDS);
    const showAll = row("episodes")!.querySelector<HTMLButtonElement>(".resume-show-all");
    expect(showAll).not.toBeNull();
    expect(showAll!.tabIndex).toBe(0);

    await act(async () => { strips.get(strip)!([{ isIntersecting: true }]); });
    const all = mounted();
    expect(all).toHaveLength(20);
    first.forEach((card, index) => { expect(all[index]).toBe(card); });
  });

  it("mounts all of a near shelf's cards at once", async () => {
    const strips = new Map<Element, (entries: Array<{ isIntersecting: boolean }>) => void>();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
      observe = (element: Element) => { if (element.classList.contains("resume-strip")) strips.set(element, this.callback); };
      disconnect = vi.fn();
    });
    const items = Array.from({ length: 20 }, (_, index) => ({ ...episodeCard(), key: `episode:f:${index}` }));
    await render({ rows: allEmpty({ episodes: rowState({ items }) }) });
    const strip = row("episodes")!.querySelector(".resume-strip")!;
    await act(async () => { strips.get(strip)!([{ isIntersecting: true }]); });
    expect(row("episodes")!.querySelectorAll(".home-card")).toHaveLength(20);
  });

  it("measures how many cards a far shelf mounts from its strip width", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      observe() {}
      disconnect() {}
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("resume-strip") ? 450 : 0; });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return { width: this.classList.contains("home-card") ? 100 : 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const items = Array.from({ length: 20 }, (_, index) => ({ ...episodeCard(), key: `episode:f:${index}` }));
    await render({ rows: allEmpty({ episodes: rowState({ items }) }) });
    expect(row("episodes")!.querySelectorAll(".home-card")).toHaveLength(7);
  });

  it("fits the shown cards to the strip's width, plus two", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("resume-strip") ? 300 : 0; });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      return { width: this.classList.contains("home-card") ? 150 : 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });
    const items = Array.from({ length: 8 }, (_, index) => ({ ...episodeCard(), key: `episode:f:${index}` }));
    await render({ rows: allEmpty({ episodes: rowState({ items }) }) });
    expect(row("episodes")!.querySelectorAll(".home-card .browse-art img:not(.tile-blur)")).toHaveLength(4);
  });

  it("shows a row's own error line and retries only that row", async () => {
    const { onRetry } = await render({ rows: allEmpty({ resume: rowState({ status: "error" }), favorites: rowState({ items: [favoriteCard("file")] }) }) });
    const retry = row("resume")!.querySelector<HTMLButtonElement>(".home-retry")!;
    expect(retry.textContent).toContain("Try again");
    await click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith("resume");
  });

  it("explains a partial row's mark on a click and retries from the explanation", async () => {
    const { onRetry } = await render({ rows: allEmpty({ resume: rowState({ items: [resumeFile()], partial: true }) }) });
    // Nothing pushes the cards down until somebody asks.
    expect(row("resume")!.querySelector(".home-note")).toBeNull();
    const mark = row("resume")!.querySelector<HTMLButtonElement>(".home-head .home-partial")!;
    expect(mark.getAttribute("title")).toBe("Some titles could not be checked.");
    expect(mark.getAttribute("aria-label")).toBe("Some titles could not be checked.");
    expect(mark.getAttribute("aria-expanded")).toBe("false");
    expect(mark.querySelector("svg")).not.toBeNull();

    await click(mark);
    expect(onRetry).not.toHaveBeenCalled();
    expect(mark.getAttribute("aria-expanded")).toBe("true");
    const note = row("resume")!.querySelector(".home-note")!;
    expect(note.id).toBe(mark.getAttribute("aria-controls"));
    expect(note.textContent).toContain("a remote library is not answering");

    await click(mark);
    expect(row("resume")!.querySelector(".home-note")).toBeNull();

    await click(mark);
    await click(row("resume")!.querySelector<HTMLButtonElement>(".home-note .home-retry")!);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith("resume");
    expect(row("resume")!.querySelector(".home-note")).toBeNull();
  });

  it("opens a resume-file's detail, plays it from the menu and offers Show in library", async () => {
    const card = resumeFile();
    const { onPlay, onOpenCatalogue, onReveal } = await render({ rows: allEmpty({ resume: rowState({ items: [card] }) }) });
    expect(cardButtons(".home-card").length).toBe(1);
    await click(primary("resume"));
    expect(onOpenCatalogue).toHaveBeenCalledWith(card);
    expect(onPlay).not.toHaveBeenCalled();
    await openMenu("resume");
    await click(menuItem("Play")!);
    expect(onPlay).toHaveBeenCalledWith(card);
    await openMenu("resume");
    await click(menuItem("Show in library")!);
    expect(onReveal).toHaveBeenCalledWith(card.path);
  });

  it("opens a catalogue card's detail on the remembered episode, whatever source wrote it", async () => {
    const card = catalogue();
    const { onPlay, onOpenCatalogue } = await render({ rows: allEmpty({ resume: rowState({ items: [card] }) }) });
    expect(row("resume")!.textContent).not.toContain("Resume");
    expect(row("resume")!.textContent).toContain("S02E04");
    await click(primary("resume"));
    expect(onOpenCatalogue).toHaveBeenCalledWith(card);
    expect(onPlay).not.toHaveBeenCalled();
  });

  it("leaves a started film unlabelled and labels a pending next episode without a progress bar", async () => {
    await render({ rows: allEmpty({ resume: rowState({ items: [catalogue({ type: "movie", id: "tt9", key: "movie:tt9", name: "Film" })] }) }) });
    expect(row("resume")!.textContent).not.toContain("Resume");
    await render({ rows: allEmpty({ resume: rowState({ items: [catalogue({ pending: true, progress: undefined, episode: 5, key: "series:tt2:2:5" })] }) }) });
    expect(row("resume")!.textContent).toContain("Next episode");
    expect(row("resume")!.textContent).toContain("S02E05");
    expect(row("resume")!.querySelector(".resume-bar")).toBeNull();
  });

  it("opens a completed card's detail, plays it from the menu, and keeps a favourite file and folder", async () => {
    const play = completedCard();
    const file = favoriteCard("file");
    const folder = favoriteCard("folder", "lib_00000000/e");
    const { onPlay, onOpenCatalogue, onReveal } = await render({ rows: allEmpty({ completed: rowState({ items: [play] }), favorites: rowState({ items: [file, folder] }) }) });
    await click(primary("completed"));
    expect(onOpenCatalogue).toHaveBeenCalledWith(play);
    expect(onPlay).not.toHaveBeenCalled();
    await openMenu("completed");
    await click(menuItem("Play")!);
    expect(onPlay).toHaveBeenCalledWith(play);
    const opens = [...row("favorites")!.querySelectorAll<HTMLButtonElement>(".browse-open")];
    await click(opens[0]!);
    expect(onPlay).toHaveBeenCalledWith(file);
    await click(opens[1]!);
    expect(onReveal).toHaveBeenCalledWith(folder.path);
  });

  it("keeps the title and the card menu as sibling buttons", async () => {
    await render({ rows: allEmpty({ resume: rowState({ items: [resumeFile()] }) }) });
    const title = primary("resume");
    const menu = menuButton("resume");
    expect(title.contains(menu)).toBe(false);
    expect(menu.contains(title)).toBe(false);
    expect(title.parentElement).toBe(menu.parentElement);
  });

  it("asks before forgetting, then sends every forgetKey in one call", async () => {
    const confirm = vi.fn(() => true);
    vi.stubGlobal("confirm", confirm);
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const { onForgotten } = await render({ rows: allEmpty({ resume: rowState({ items: [resumeFile()] }) }) });
    await openMenu("resume");
    await click(menuItem("Forget progress")!);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(String(url)).toContain("/api/progress/forget");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body)).keys).toEqual(["file:a", "file:a:extra"]);
    expect(onForgotten).toHaveBeenCalledTimes(1);
  });

  it("does nothing when the confirmation is dismissed", async () => {
    vi.stubGlobal("confirm", vi.fn(() => false));
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    const { onForgotten } = await render({ rows: allEmpty({ resume: rowState({ items: [resumeFile()] }) }) });
    await openMenu("resume");
    await click(menuItem("Forget progress")!);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(onForgotten).not.toHaveBeenCalled();
  });

  it("always offers the Continue watching and Favourites sections, and Show all only for a row with more", async () => {
    const { onShowAll } = await render({
      rows: allEmpty({ resume: rowState({ items: [resumeFile()], hasMore: true }), completed: rowState({ items: [completedCard()] }), favorites: rowState({ items: [favoriteCard("file")] }) }),
    });
    const showAll = (id: string) => row(id)!.querySelector<HTMLButtonElement>(".resume-show-all");
    expect(showAll("resume")!.textContent).toContain("Show all");
    expect(showAll("completed")).toBeNull();
    expect(showAll("favorites")!.textContent).toContain("Show all");
    await click(showAll("resume")!);
    expect(onShowAll).toHaveBeenCalledWith("resume");
    await click(showAll("favorites")!);
    expect(onShowAll).toHaveBeenCalledWith("favorites");
  });

  it("flips the tile shape from the heading", async () => {
    const { onToggleShape } = await render({ jobs: [job({ id: "a", status: "downloading" })] });
    await click(host.querySelector<HTMLButtonElement>(".shape-toggle")!);
    expect(onToggleShape).toHaveBeenCalledTimes(1);
  });

  it("draws the New episodes, Recently added and Tonight shelves, and no confirm shelf", async () => {
    await render({ admin: true, rows: allEmpty({
      episodes: rowState({ items: [episodeCard()] }),
      recent: rowState({ items: [recentCard()] }),
      tonight: rowState({ items: [tonightFile()] }),
      confirm: rowState({ items: [confirmCard()], total: 1 }),
    }) });
    expect(row("episodes")).not.toBeNull();
    expect(row("recent")).not.toBeNull();
    expect(row("tonight")).not.toBeNull();
    expect(row("confirm")).toBeNull();
  });

  it("opens a Cinemeta title and displays its year without a card menu", async () => {
    const card = discoveryCard();
    const { onOpenCatalogue } = await render({ addons: [catalogAddon], order: catalogOrder, rows: allEmpty({ [catalogRow]: rowState({ items: [card] }) }) });
    expect(row(catalogRow)!.textContent).toContain("2025");
    await click(primary(catalogRow));
    expect(onOpenCatalogue).toHaveBeenCalledWith(card);
    expect(row(catalogRow)!.querySelector(".browse-menu")).toBeNull();
  });

  it("titles because with its source and opens a recommendation as a catalogue title", async () => {
    const card = becauseCard();
    const { onOpenCatalogue } = await render({
      order: [{ id: "because" }],
      rows: allEmpty({ because: rowState({ title: "Dune", items: [card] }) }),
    });
    expect(row("because")!.textContent).toContain("Because you watched Dune");
    await click(primary("because"));
    expect(onOpenCatalogue).toHaveBeenCalledWith(card);
  });

  it("draws no because heading or skeleton while loading and nothing when it is empty", async () => {
    await render({
      order: [{ id: "because" }],
      rows: allEmpty({ because: rowState({ status: "loading" }) }),
    });
    expect(row("because")).toBeNull();
    expect(host.querySelector('[data-row="because"] .skeleton')).toBeNull();

    await render({
      order: [{ id: "because" }],
      rows: allEmpty({ because: rowState({ settled: true }) }),
    });
    expect(row("because")).toBeNull();

    await render({
      order: [{ id: "because" }],
      rows: allEmpty({ because: rowState({ partial: true }) }),
    });
    expect(row("because")).toBeNull();
  });

  it("holds an addon shelf as a titled placeholder until it nears the screen, then asks for it once", async () => {
    // Empty built-in rows watch the screen too (see home-omit); only the addon shelf's own
    // observer matters here.
    const watchers = new Map<Element, (entries: Array<{ isIntersecting: boolean }>) => void>();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(private callback: (entries: Array<{ isIntersecting: boolean }>) => void) {}
      observe = (element: Element) => { watchers.set(element, this.callback); };
      disconnect = vi.fn();
    });
    const onVisible = vi.fn();
    await render({ addons: [catalogAddon], order: catalogOrder, onVisible });
    expect(row(catalogRow)!.textContent).toContain("Cinemeta · Popular (movie)");
    expect(row(catalogRow)!.querySelector(".skeleton")).not.toBeNull();
    expect(watchers.has(row(catalogRow)!)).toBe(true);
    expect(onVisible).not.toHaveBeenCalled();
    await act(async () => { watchers.get(row(catalogRow)!)!([{ isIntersecting: true }]); });
    expect(onVisible).toHaveBeenCalledTimes(1);
    expect(onVisible).toHaveBeenCalledWith(catalogRow);
  });

  describe("a shelf that comes back empty while on screen", () => {
    type Entry = { isIntersecting: boolean; boundingClientRect: { bottom: number }; rootBounds: { top: number } };
    let watchers: Map<Element, (entries: Entry[]) => void>;
    const loading = () => allEmpty({ [catalogRow]: rowState({ status: "loading" }), episodes: rowState({ items: [episodeCard()] }) });
    const empty = () => allEmpty({ [catalogRow]: rowState({ settled: true }), episodes: rowState({ items: [episodeCard()] }) });
    const report = async (entry: Partial<Entry>) => {
      await act(async () => { watchers.get(row(catalogRow)!)!([{ isIntersecting: false, boundingClientRect: { bottom: 900 }, rootBounds: { top: 0 }, ...entry }]); });
    };
    beforeEach(() => {
      watchers = new Map();
      vi.stubGlobal("IntersectionObserver", class {
        constructor(private callback: (entries: Entry[]) => void) {}
        observe = (element: Element) => { watchers.set(element, this.callback); };
        disconnect = vi.fn();
      });
      vi.stubGlobal("scrollBy", vi.fn());
    });
    afterEach(() => { vi.useRealTimers(); });
    /** The viewer is in the middle of a scroll. */
    const scroll = () => document.dispatchEvent(new Event("scroll"));

    it("is never drawn when it is already empty as Home is drawn again", async () => {
      await render({ addons: [catalogAddon], order: catalogOrder, rows: empty() });
      expect(row(catalogRow)).toBeNull();
      expect(watchers.has(row("episodes")!)).toBe(false);
      expect(window.scrollBy).not.toHaveBeenCalled();
    });

    it("goes at once when it turns empty while nobody is scrolling, as on a first load", async () => {
      vi.useFakeTimers();
      await render({ addons: [catalogAddon], order: catalogOrder, rows: loading() });
      // The last scroll was long ago.
      scroll();
      await act(async () => { vi.advanceTimersByTime(SCROLLING_MS + 50); });
      await render({ addons: [catalogAddon], order: catalogOrder, rows: empty() });
      expect(row(catalogRow)).toBeNull();
      expect(window.scrollBy).not.toHaveBeenCalled();
    });

    it("keeps its place while it is in view mid-scroll, so nothing under the thumb moves", async () => {
      await render({ addons: [catalogAddon], order: catalogOrder, rows: loading() });
      scroll();
      await render({ addons: [catalogAddon], order: catalogOrder, rows: empty() });
      await report({ isIntersecting: true });
      expect(row(catalogRow)).not.toBeNull();
      expect(row(catalogRow)!.querySelector(".skeleton")).not.toBeNull();
      expect(row(catalogRow)!.getAttribute("aria-hidden")).toBe("true");
    });

    it("leaves once scrolled out over the top and keeps what follows where it was", async () => {
      await render({ addons: [catalogAddon], order: catalogOrder, rows: loading() });
      scroll();
      await render({ addons: [catalogAddon], order: catalogOrder, rows: empty() });
      await report({ isIntersecting: true });
      // The next shelf sits at 500 while the empty one is there, and at 285 once it is gone.
      const next = row("episodes")!;
      vi.spyOn(next, "getBoundingClientRect").mockImplementation(() => ({ top: row(catalogRow) ? 500 : 285 } as DOMRect));
      await report({ isIntersecting: false, boundingClientRect: { bottom: -20 } });
      expect(row(catalogRow)).toBeNull();
      expect(window.scrollBy).toHaveBeenCalledWith(0, -215);
    });

    it("leaves at once below the screen without touching the scroll", async () => {
      await render({ addons: [catalogAddon], order: catalogOrder, rows: loading() });
      scroll();
      await render({ addons: [catalogAddon], order: catalogOrder, rows: empty() });
      await report({ isIntersecting: false, boundingClientRect: { bottom: 1400 } });
      expect(row(catalogRow)).toBeNull();
      expect(window.scrollBy).not.toHaveBeenCalled();
    });

    it("leaves on screen once the page has been still for a moment", async () => {
      vi.useFakeTimers();
      await render({ addons: [catalogAddon], order: catalogOrder, rows: loading() });
      scroll();
      await render({ addons: [catalogAddon], order: catalogOrder, rows: empty() });
      await report({ isIntersecting: true });
      await act(async () => { vi.advanceTimersByTime(OMIT_IDLE_MS - 100); });
      // A scroll in the meantime starts the wait again.
      await act(async () => { window.dispatchEvent(new Event("scroll")); vi.advanceTimersByTime(OMIT_IDLE_MS - 100); });
      expect(row(catalogRow)).not.toBeNull();
      await act(async () => { vi.advanceTimersByTime(200); });
      expect(row(catalogRow)).toBeNull();
      expect(window.scrollBy).not.toHaveBeenCalled();
    });
  });

  it("asks for an addon shelf at once where the browser cannot observe it", async () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    const onVisible = vi.fn();
    await render({ addons: [catalogAddon], order: catalogOrder, onVisible });
    expect(onVisible).toHaveBeenCalledWith(catalogRow);
  });

  it("opens an addon shelf's whole catalogue from its Show all, loaded or not, under a plain heading", async () => {
    const onOpenCatalog = vi.fn();
    await render({ addons: [catalogAddon], order: catalogOrder, rows: allEmpty({ [catalogRow]: rowState({ items: [discoveryCard()] }) }), onOpenCatalog });
    const head = row(catalogRow)!.querySelector(".subhead")!;
    // One control per header: the heading is text, the way in is the Show all every row uses.
    expect(head.querySelector("h3")!.textContent).toBe("Cinemeta · Popular (movie)");
    expect(head.querySelector("h3 button")).toBeNull();
    const showAll = head.querySelectorAll<HTMLButtonElement>(".resume-show-all");
    expect(showAll).toHaveLength(1);
    expect(showAll[0]!.textContent).toBe("Show all");
    expect(showAll[0]!.title).toBe("Open in catalogue");
    // Shuffle comes first, Show all closes the header, as on every other row.
    expect(head.lastElementChild).toBe(showAll[0]);
    await click(showAll[0]!);
    expect(onOpenCatalog).toHaveBeenCalledWith(catalogRow);

    vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
    await render({ addons: [catalogAddon], order: catalogOrder, rows: allEmpty(), onOpenCatalog, onVisible: vi.fn() });
    const waiting = row(catalogRow)!.querySelector<HTMLButtonElement>(".subhead .resume-show-all")!;
    await click(waiting);
    expect(onOpenCatalog).toHaveBeenCalledTimes(2);
  });

  it("gives no row header a clickable heading", async () => {
    await render({ addons: [catalogAddon], order: catalogOrder, rows: allEmpty({ [catalogRow]: rowState({ items: [discoveryCard()] }), resume: rowState({ items: [resumeFile()] }) }), onOpenCatalog: vi.fn() });
    expect(host.querySelectorAll(".home-row h3")).not.toHaveLength(0);
    expect(host.querySelectorAll(".home-row h3 button")).toHaveLength(0);
    for (const head of host.querySelectorAll(".home-row .subhead")) expect(head.querySelectorAll(".resume-show-all").length).toBeLessThanOrEqual(1);
  });

  it("omits a new shelf with no items", async () => {
    await render({ admin: true, rows: allEmpty({ episodes: rowState({ items: [episodeCard()] }) }) });
    expect(row("episodes")).not.toBeNull();
    expect(row("recent")).toBeNull();
    expect(row("tonight")).toBeNull();
    expect(row("confirm")).toBeNull();
  });

  it("opens a new episode's show and captions it with its numbering and release date", async () => {
    const card = episodeCard();
    const { onOpenCatalogue } = await render({ rows: allEmpty({ episodes: rowState({ items: [card] }) }) });
    expect(row("episodes")!.textContent).toContain("S02E04");
    expect(row("episodes")!.textContent).toContain("03/10/2026");
    await click(primary("episodes"));
    expect(onOpenCatalogue).toHaveBeenCalledWith(card);
    expect(row("episodes")!.querySelector(".browse-menu")).toBeNull();
  });

  it("opens a recently added card's detail, plays it from the menu and reveals it", async () => {
    const card = recentCard();
    const { onPlay, onOpenCatalogue, onReveal } = await render({ rows: allEmpty({ recent: rowState({ items: [card] }) }) });
    await click(primary("recent"));
    expect(onOpenCatalogue).toHaveBeenCalledWith(card);
    expect(onPlay).not.toHaveBeenCalled();
    await openMenu("recent");
    expect(menuItem("Play")).toBeDefined();
    await click(menuItem("Show in library")!);
    expect(onReveal).toHaveBeenCalledWith(card.path);
    await openMenu("recent");
    await click(menuItem("Play")!);
    expect(onPlay).toHaveBeenCalledWith(card);
  });

  it("plays a Tonight file, opens a Tonight folder in the library, and captions the year", async () => {
    const file = tonightFile();
    const folder = tonightFolder();
    const { onPlay, onReveal } = await render({ rows: allEmpty({ tonight: rowState({ items: [file, folder] }) }) });
    expect(row("tonight")!.textContent).toContain("2024");
    const opens = [...row("tonight")!.querySelectorAll<HTMLButtonElement>(".browse-open")];
    await click(opens[0]!);
    expect(onPlay).toHaveBeenCalledWith(file);
    await click(opens[1]!);
    expect(onReveal).toHaveBeenCalledWith(folder.path);
  });

  it("shuffles the Tonight row with an incrementing counter", async () => {
    const onShuffle = vi.fn();
    await render({ rows: allEmpty({ tonight: rowState({ items: [tonightFile()] }) }), onShuffle });
    const shuffle = row("tonight")!.querySelector<HTMLButtonElement>(".home-shuffle")!;
    expect(shuffle.getAttribute("aria-label")).toBe("Shuffle");
    await click(shuffle);
    await click(shuffle);
    expect(onShuffle.mock.calls).toEqual([["tonight", 1], ["tonight", 2]]);
  });

  it("shuffles the Cinemeta row with an incrementing counter", async () => {
    const onShuffle = vi.fn();
    await render({ addons: [catalogAddon], order: catalogOrder, rows: allEmpty({ [catalogRow]: rowState({ items: [discoveryCard()] }) }), onShuffle });
    const shuffle = row(catalogRow)!.querySelector<HTMLButtonElement>(".home-shuffle")!;
    expect(shuffle.getAttribute("aria-label")).toBe("Shuffle");
    await click(shuffle);
    await click(shuffle);
    expect(onShuffle.mock.calls).toEqual([[catalogRow, 1], [catalogRow, 2]]);
  });

  it("uses a filter row's order title and only shuffles the row marked random", async () => {
    const random = "filter:aaaaaaaaaaaa" as HomeRowId;
    const ordered = "filter:bbbbbbbbbbbb" as HomeRowId;
    const onShuffle = vi.fn();
    await render({
      order: [
        { id: random, title: "Short comedies", shuffle: true },
        { id: ordered, title: "Unseen dramas" },
      ],
      rows: allEmpty({
        [random]: rowState({ items: [tonightFile()] }),
        [ordered]: rowState({ items: [{ ...tonightFile(), key: "lib_00000000/o.mkv", path: "lib_00000000/o.mkv", label: "Ordered" }] }),
      }),
      onShuffle,
    });
    expect(row(random)!.querySelector("h3")?.textContent).toBe("Short comedies");
    expect(row(ordered)!.querySelector("h3")?.textContent).toBe("Unseen dramas");
    const shuffle = row(random)!.querySelector<HTMLButtonElement>(".home-shuffle")!;
    expect(row(ordered)!.querySelector(".home-shuffle")).toBeNull();
    await click(shuffle);
    expect(onShuffle).toHaveBeenCalledWith(random, 1);
  });

  it("opens a Tonight-style filter card's title detail when the card carries one", async () => {
    const linked = { ...tonightFile(), title: { type: "movie" as const, id: "tt1" } };
    const { onOpenCatalogue, onPlay } = await render({ rows: allEmpty({ tonight: rowState({ items: [linked] }) }) });
    await click(primary("tonight"));
    expect(onOpenCatalogue).toHaveBeenCalledWith(linked);
    expect(onPlay).not.toHaveBeenCalled();
  });

  it("shows the To confirm count as a heading chip that opens the suggestions dialog", async () => {
    const { onShowAll } = await render({ admin: true, rows: allEmpty({ confirm: rowState({ items: [confirmCard()], total: 4 }) }) });
    expect(row("confirm")).toBeNull();
    const chip = host.querySelector<HTMLButtonElement>(".home-confirm-chip")!;
    expect(chip.textContent).toBe("4 to confirm");
    await click(chip);
    expect(onShowAll).toHaveBeenCalledWith("confirm");
  });

  it("draws no confirm chip for an empty, loading or ordinary confirm row", async () => {
    await render({ admin: true, rows: allEmpty() });
    expect(host.querySelector(".home-confirm-chip")).toBeNull();
    await render({ admin: true, rows: allEmpty({ confirm: rowState({ status: "loading" }) }) });
    expect(host.querySelector(".home-confirm-chip")).toBeNull();
    // An ordinary account never asks for `confirm`, so its rows carry none and no chip.
    const withoutConfirm = Object.fromEntries(Object.entries(allEmpty()).filter(([row]) => row !== "confirm")) as HomeRows;
    await render({ admin: false, rows: withoutConfirm });
    expect(host.querySelector(".home-confirm-chip")).toBeNull();
  });

  it("shows the confirm row's failure and retry under the heading, not a shelf", async () => {
    const { onRetry } = await render({ admin: true, rows: allEmpty({ confirm: rowState({ status: "error" }) }) });
    expect(row("confirm")).toBeNull();
    const note = host.querySelector(".home-note.bad")!;
    expect(note.textContent).toContain("This row could not load.");
    await click(note.querySelector<HTMLButtonElement>(".home-retry")!);
    expect(onRetry).toHaveBeenCalledWith("confirm");
  });

  it("never draws the To confirm shelf for an ordinary account", async () => {
    await render({ admin: false, rows: allEmpty({ confirm: rowState({ items: [confirmCard()], total: 3 }) }) });
    expect(row("confirm")).toBeNull();
  });

  it("leaves the other shelves alone when one new row fails", async () => {
    await render({ admin: true, rows: allEmpty({ recent: rowState({ status: "error" }), tonight: rowState({ items: [tonightFile()] }) }) });
    expect(row("recent")!.querySelector(".home-note.bad")).not.toBeNull();
    expect(row("tonight")).not.toBeNull();
  });

  it("points New episodes at Following and Recently added at the library", async () => {
    const { onShowAll } = await render({ rows: allEmpty({ episodes: rowState({ items: [episodeCard()] }), recent: rowState({ items: [recentCard()], hasMore: true }) }) });
    await click(row("episodes")!.querySelector<HTMLButtonElement>(".resume-show-all")!);
    expect(onShowAll).toHaveBeenCalledWith("following");
    await click(row("recent")!.querySelector<HTMLButtonElement>(".resume-show-all")!);
    expect(onShowAll).toHaveBeenCalledWith("library");
  });
});

describe("Home after a refresh that failed", () => {
  it("keeps the cards, marks the row and retries it from the mark", async () => {
    const { onRetry } = await render({ rows: allEmpty({ resume: rowState({ status: "error", settled: true, items: [resumeFile()] }) }) });
    expect(row("resume")!.querySelectorAll(".home-card")).toHaveLength(1);
    expect(row("resume")!.querySelector(".home-note")).toBeNull();
    await click(row("resume")!.querySelector<HTMLButtonElement>(".home-partial")!);
    expect(row("resume")!.querySelector(".home-note")!.textContent).toContain("This row could not load.");
    await click(row("resume")!.querySelector<HTMLButtonElement>(".home-retry")!);
    expect(onRetry).toHaveBeenCalledWith("resume");
  });

  it("adds no error line for a row that was empty before, unless Home has nothing else", async () => {
    const lost = rowState({ status: "error", settled: true });
    await render({ admin: true, rows: allEmpty({ resume: rowState({ items: [resumeFile()] }), completed: lost, recent: lost, confirm: lost }) });
    expect(host.querySelectorAll(".home-note.bad")).toHaveLength(0);
    await render({ admin: true, rows: { confirm: lost }, order: [{ id: "confirm" }] });
    expect(host.querySelectorAll(".home-note.bad")).toHaveLength(1);
    await render({ rows: allEmpty({ completed: lost }) });
    expect(row("completed")!.querySelector(".home-note.bad")).not.toBeNull();
  });

  it("never draws an error for Because you watched", async () => {
    await render({ rows: allEmpty({ because: rowState({ status: "error" }), resume: rowState({ items: [resumeFile()] }) }) });
    expect(row("because")).toBeNull();
    await render({ rows: allEmpty({ because: rowState({ status: "error", settled: true, items: [becauseCard()] }) }) });
    expect(row("because")!.querySelectorAll(".home-card")).toHaveLength(1);
    expect(row("because")!.querySelector(".home-partial")).toBeNull();
  });

  it("keeps the confirm chip on its last known count", async () => {
    await render({ admin: true, rows: allEmpty({ confirm: rowState({ status: "error", settled: true, items: [confirmCard()], total: 3 }) }) });
    expect(host.querySelector(".home-confirm-chip")!.textContent).toContain("3");
    expect(host.querySelector(".home-note.bad")).toBeNull();
  });
});

describe("Home forgetting a media-server card", () => {
  it("forgets the library and catalogue rows merged behind it as well", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
      calls.push(`${String(input)} ${String(init?.body ?? "")}`);
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }));
    const card: HomeCard = {
      kind: "remote", key: "remote:1", title: "Remote", provider: "plex", libraryId: "rlib", libraryName: "Plex",
      itemId: "i1", itemType: "movie", updatedAt: at, forgetKeys: ["file:a", "movie:tt1"],
    };
    const { onForgotten } = await render({ rows: allEmpty({ resume: rowState({ items: [card] }) }) });
    await openMenu("resume");
    await click(menuItem("Forget progress")!);
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const forgotten = calls.find((call) => call.includes("/api/progress/forget"));
    expect(forgotten).toContain("file:a");
    expect(forgotten).toContain("movie:tt1");
    expect(onForgotten).toHaveBeenCalledTimes(1);
  });
});

describe("Home Continue watching choice", () => {
  const remote = (key: string) => ({ kind: "remote" as const, key, title: "Heat", provider: "jellyfin" as const, libraryId: "rl", libraryName: "Films",
    itemId: key, itemType: "movie" as const, updatedAt: "2026-01-01T00:00:00.000Z", progress: { position: 30, duration: 600 } });

  it("plays at once only on the Continue watching row, never a starred remote title", async () => {
    const props = await render({
      resumePlays: true,
      rows: allEmpty({ resume: rowState({ items: [remote("r1")] }), favorites: rowState({ items: [remote("f1")] }) }),
    });
    await click(primary("favorites"));
    expect(props.onOpenCatalogue).toHaveBeenCalledTimes(1);
    expect(props.onPlay).not.toHaveBeenCalled();
    await click(primary("resume"));
    expect(props.onPlay).toHaveBeenCalledTimes(1);
  });
});

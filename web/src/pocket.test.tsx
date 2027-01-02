import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TripDialog, TripNavigation } from "./TripDialog";
import { api, savedText, saveToDevice } from "./api";
import { HereMark, hereOf, type HereSubject } from "./HereMark";
import { PocketSection } from "./PocketSection";
import { dropFromPocket, isKept, keepInPocket, listenToPocket, pocketSaveAction, pocketTitleOf, pocketTitles, pocketTitlesUnder, runPocketAction, type PocketTitle } from "./pocket";
import { localeTag } from "./i18n";
import { viewAllowed } from "./view-allowed";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
const render = (element: ReactElement) => act(async () => { root.render(element); });
const press = (label: string) => act(async () => { host.querySelector<HTMLElement>(`[aria-label="${label}"]`)!.click(); });
const postMessage = vi.fn();
let stop = () => undefined as void;
const say = (titles: unknown) => act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: titles })); });
const film = (over: Partial<PocketTitle> = {}): PocketTitle => ({ id: "1", path: "Films/Sintel.mp4", name: "Sintel", state: "ready", received: 0, size: 2_000_000, ...over });
const episode = (over: Partial<PocketTitle> = {}): PocketTitle => ({
  id: "e1", path: "Show/S01E01.mkv", name: "Pilot", show: "Show", season: 1, episode: 1,
  titleType: "series", titleId: "tt-show", state: "ready", received: 0, size: 1_000_000, ...over,
});

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
  Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage } } } });
});
afterEach(() => { stop(); act(() => root.unmount()); host.remove(); postMessage.mockReset(); Reflect.deleteProperty(window, "webkit"); vi.unstubAllGlobals(); });

it("hands a library file to the app and says where it will be found", async () => {
  const fetching = vi.fn();
  vi.stubGlobal("fetch", fetching);
  stop = listenToPocket();
  say([]);
  expect(await saveToDevice({ path: "Films/Sintel.mp4" })).toBe("Sintel.mp4");
  expect(postMessage).toHaveBeenLastCalledWith({ type: "keep", titles: [{ kind: "library", path: "Films/Sintel.mp4" }] });
  expect(fetching).not.toHaveBeenCalled();
  expect(savedText("Sintel.mp4")).toContain("In this device");
});

it("hands a library file to the Mac app and says where it will be found", async () => {
  const fetching = vi.fn();
  vi.stubGlobal("fetch", fetching);
  vi.stubGlobal("navigator", {
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 StremioOfflineMac/1",
  });
  stop = listenToPocket();
  say([]);
  expect(await saveToDevice({ path: "Films/Sintel.mp4" })).toBe("Sintel.mp4");
  expect(postMessage).toHaveBeenLastCalledWith({ type: "keep", titles: [{ kind: "library", path: "Films/Sintel.mp4" }] });
  expect(fetching).not.toHaveBeenCalled();
  expect(savedText("Sintel.mp4")).toContain("In this device");
});

it("hands a stream without its catalogue identity to the app as the title it knows", async () => {
  stop = listenToPocket();
  say([]);
  const stream = { sourceId: "chosen-source", kind: "remote" as const, playable: true, name: "1080p" };
  expect(await saveToDevice({ title: "Loose film", stream })).toBe("Loose film");
  expect(postMessage).toHaveBeenLastCalledWith({
    type: "keep",
    titles: [{ kind: "catalogue", type: "movie", title: "Loose film", sourceId: "chosen-source" }],
  });
});

it("maps a catalogue film and one episode into the same keep request the dialogs send", async () => {
  stop = listenToPocket();
  say([]);
  const stream = { sourceId: "chosen-source", kind: "remote" as const, playable: true, name: "1080p" };
  await saveToDevice({
    title: "Fallback",
    stream,
    media: { kind: "movie", title: "Film", year: "1999", id: "tt-film", poster: "/film.jpg", background: "/wide.jpg" },
  });
  expect(postMessage).toHaveBeenLastCalledWith({
    type: "keep",
    titles: [{
      kind: "catalogue", type: "movie", id: "tt-film", videoId: "tt-film", title: "Film", year: 1999,
      poster: "/film.jpg", background: "/wide.jpg", sourceId: "chosen-source",
    }],
  });
  await saveToDevice({
    title: "Fallback",
    stream,
    media: {
      kind: "episode", title: "Show", id: "tt-show", season: 2, episode: 3, episodeTitle: "Return",
      poster: "/show.jpg", background: "/show-wide.jpg",
    },
  });
  expect(postMessage).toHaveBeenLastCalledWith({
    type: "keep",
    titles: [{
      kind: "catalogue", type: "series", id: "tt-show", videoId: "tt-show:2:3", title: "Show",
      season: 2, episode: 3, episodeTitle: "Return", poster: "/show.jpg", background: "/show-wide.jpg",
      sourceId: "chosen-source",
    }],
  });
});

it("says which title of a media server a chosen source belongs to", async () => {
  stop = listenToPocket();
  say([]);
  const remote = { libraryId: "lib", itemId: "item" };
  await saveToDevice({ title: "Clip", stream: { sourceId: "chosen", kind: "remote", playable: true }, media: { kind: "movie", title: "Clip" }, remote });
  expect(postMessage).toHaveBeenLastCalledWith({ type: "keep", titles: [{ kind: "catalogue", type: "movie", title: "Clip", sourceId: "chosen", remote }] });
});

it("saves a stream that already names a library path by that path", async () => {
  stop = listenToPocket();
  say([]);
  await saveToDevice({
    title: "Heat",
    stream: { sourceId: "lib:Films/Heat.mkv", kind: "library", playable: true, localPath: "Films/Heat.mkv" },
  });
  expect(postMessage).toHaveBeenLastCalledWith({ type: "keep", titles: [{ kind: "library", path: "Films/Heat.mkv" }] });
});

it("leaves a browser its own way of saving", () => {
  vi.stubGlobal("navigator", { userAgent: "Safari" });
  stop = listenToPocket();
  say([film()]);
  expect(pocketTitles()).toBeNull();
  expect(savedText("Sintel.mp4")).toBe("Sintel.mp4 is downloading.");
  expect(savedText("Sintel.mp4", true)).toBe("Sintel.mp4 is downloading through the server.");
});

it("finds a kept title by its library path or its catalogue identity", () => {
  const titles = [
    film(),
    episode(),
    episode({ id: "e2", path: "Show/S01E02.mkv", name: "Second", season: 1, episode: 2, state: "loading" }),
  ];
  expect(pocketTitleOf(titles, { path: "Films/Sintel.mp4" })?.id).toBe("1");
  expect(pocketTitleOf(titles, { type: "series", id: "tt-show", season: 1, episode: 2 })?.id).toBe("e2");
  expect(pocketTitleOf(titles, { type: "series", id: "tt-other", season: 1, episode: 2 })).toBeUndefined();
});

it("reads the state of a folder from the films that lie in it", () => {
  const first = episode(), second = episode({ id: "e2", path: "Show/S01E02.mkv", episode: 2 });
  const other = episode({ id: "o", path: "Show 2/S01E01.mkv" });
  const target = { path: "Show", files: 2 };
  expect(pocketSaveAction([first, other], target).kind).toBe("save");
  expect(pocketSaveAction([first, second, other], target)).toEqual({ kind: "remove", titles: [first, second] });
  expect(pocketSaveAction([first, { ...second, state: "waiting" }], target).kind).toBe("saving");
  expect(pocketSaveAction([film({ path: "Show", state: "waiting" })], target).kind).toBe("saving");
});

it("lets a failed title be asked for again", () => {
  expect(isKept([film()], { path: "Films/Sintel.mp4" })).toBe(true);
  expect(isKept([film({ state: "failed" })], { path: "Films/Sintel.mp4" })).toBe(false);
});

it("turns one shared decision into save, disabled saving, or confirmed removal", async () => {
  const loading = [episode({ state: "loading" })];
  const ready = [episode()];
  const target = { type: "series", id: "tt-show", season: 1, episode: 1 };
  expect(pocketSaveAction(null, target).kind).toBe("save");
  expect(pocketSaveAction(loading, target)).toEqual({ kind: "saving", titles: loading });
  expect(pocketSaveAction(ready, target)).toEqual({ kind: "remove", titles: ready });
  expect(pocketSaveAction([episode({ state: "failed" })], target).kind).toBe("save");
  const save = vi.fn().mockResolvedValue(true);
  const sure = vi.spyOn(window, "confirm").mockReturnValue(false);
  expect(await runPocketAction(ready, target, save)).toBe(false);
  expect(postMessage).not.toHaveBeenCalledWith({ type: "drop", ids: ["e1"] });
  sure.mockReturnValue(true);
  expect(await runPocketAction(ready, target, save)).toBe(true);
  expect(postMessage).toHaveBeenLastCalledWith({ type: "drop", ids: ["e1"] });
  expect(save).not.toHaveBeenCalled();
});

it("sends more than one title in one keep message", () => {
  keepInPocket([{ kind: "library", path: "Films/One.mkv" }, { kind: "library", path: "Shows" }]);
  expect(postMessage).toHaveBeenLastCalledWith({
    type: "keep",
    titles: [{ kind: "library", path: "Films/One.mkv" }, { kind: "library", path: "Shows" }],
  });
  dropFromPocket(["1", "2"]);
  expect(postMessage).toHaveBeenLastCalledWith({ type: "drop", ids: ["1", "2"] });
});

it("shows how much of a film has come and why another one failed", async () => {
  await render(<PocketSection onOpen={() => undefined} titles={[film({ state: "loading", received: 1_000_000 }), film({ id: "2", name: "Tears", state: "failed", reason: "err.pocketUnplayable" })]}/>);
  expect(host.textContent).toContain("Downloading");
  expect(host.textContent).toContain("This device cannot play this file.");
  await press("Try again");
  expect(postMessage).toHaveBeenLastCalledWith({ type: "keep", titles: [{ kind: "library", path: "Films/Sintel.mp4", again: true }] });
});

it("keeps only the queue: a finished film is in the library, and one that is coming is dropped at once", async () => {
  const onOpen = vi.fn();
  await render(<PocketSection onOpen={onOpen} titles={[film(), film({ id: "3", name: "Tears", state: "loading" })]}/>);
  expect([...host.querySelectorAll(".dl-row")].map((row) => row.getAttribute("data-id"))).toEqual(["3"]);
  expect(host.querySelector(".dl-pocket-stored")!.textContent).toContain("Saved titles: 1 (2.0\u00a0MB)");
  await act(async () => { host.querySelector<HTMLElement>(".dl-pocket-stored")!.click(); });
  expect(onOpen).toHaveBeenCalledTimes(1);
  const sure = vi.spyOn(window, "confirm");
  await press("Remove from this device");
  expect(sure).not.toHaveBeenCalled();
  expect(postMessage).toHaveBeenLastCalledWith({ type: "drop", ids: ["3"], unfinished: true });
});

it("groups one show's coming episodes, opens them, and calls off only those that are not here yet", async () => {
  const sure = vi.spyOn(window, "confirm").mockReturnValue(true);
  const titles = [
    episode({ state: "ready", size: 2_000_000 }),
    episode({ id: "e2", path: "Show/S01E02.mkv", name: "Second", season: 1, episode: 2, state: "loading", received: 500_000, size: 2_000_000 }),
    film({ id: "film", path: "Films/Other.mkv", name: "Other" }),
  ];
  await render(<PocketSection onOpen={() => undefined} titles={titles}/>);
  const group = host.querySelector<HTMLElement>(".dl-pocket-group")!;
  expect(group.textContent).toContain("Show");
  expect(group.textContent).toContain("1 of 2 ready");
  expect(group.textContent).toContain("4.0\u00a0MB");
  expect(group.querySelector<HTMLElement>(".dl-bar i")!.style.width).toBe("62.5%");
  expect([...host.querySelectorAll(".dl-section-body > *")].map((node) => node.getAttribute("data-id") ?? node.querySelector(".dl-row")?.getAttribute("data-id")))
    .toEqual(["show:series:tt-show"]);
  const disclose = group.querySelector<HTMLButtonElement>(".dl-disclose")!;
  expect(disclose.getAttribute("aria-expanded")).toBe("false");
  expect(host.textContent).not.toContain("Second");
  await act(async () => { disclose.click(); });
  expect(group.querySelector(".dl-disclose")!.getAttribute("aria-expanded")).toBe("true");
  expect(host.textContent).toContain("Second");
  expect(host.textContent).not.toContain("Pilot");
  await act(async () => { group.querySelector<HTMLButtonElement>(".dl-stop")!.click(); });
  await act(async () => { await Promise.resolve(); });
  expect(sure).toHaveBeenCalledTimes(1);
  expect(postMessage).toHaveBeenLastCalledWith({ type: "drop", ids: ["e2"], unfinished: true });
});

it("calls off everything unfinished after one confirmation and leaves what is here", async () => {
  const sure = vi.spyOn(window, "confirm").mockReturnValue(true);
  const cancel = () => [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Remove unfinished");
  await render(<PocketSection onOpen={() => undefined} titles={[film(), episode(), film({ id: "3", state: "loading" })]}/>);
  expect(cancel(), "one has its own button").toBeUndefined();
  await render(<PocketSection onOpen={() => undefined} titles={[film(), episode(), film({ id: "3", state: "loading" }), film({ id: "4", state: "failed" })]}/>);
  await act(async () => { cancel()!.click(); });
  await act(async () => { await Promise.resolve(); });
  expect(sure).toHaveBeenCalledTimes(1);
  expect(sure.mock.calls[0]![0]).toContain("Remove 2 downloads");
  expect(postMessage).toHaveBeenLastCalledWith({ type: "drop", ids: ["3", "4"], unfinished: true });
});

it("keeps the trip limits for a visit to the catalog and disables empty packing", async () => {
  const offer = vi.spyOn(api, "deviceTrip").mockResolvedValue({ titles: [] });
  const browse = vi.fn(), clear = vi.fn(), close = vi.fn();
  const limits = { hours: "13", limit: "23", until: "2030-01-03" };
  const dialog = <TripNavigation.Provider value={{ limits, browse, clear }}>
    <TripDialog profiles={[]} trip={null} onClose={close}/>
  </TripNavigation.Provider>;
  try {
    await render(dialog);
    expect([...host.querySelectorAll<HTMLInputElement>(".trip-fields input")].map((input) => input.value)).toEqual(["13", "23", "2030-01-03"]);
    expect(host.querySelector<HTMLButtonElement>("footer .primary")?.disabled).toBe(true);
    await act(async () => host.querySelector<HTMLButtonElement>(".identify-hint .link-button")!.click());
    expect(browse).toHaveBeenCalledWith(limits);
    expect(close).toHaveBeenCalledOnce();
    expect(clear).not.toHaveBeenCalled();
    await render(<></>);
    offer.mockResolvedValue({ titles: [], partial: true });
    await render(dialog);
    expect(host.querySelector(".identify-hint .link-button")).toBeNull();
  } finally { offer.mockRestore(); }
});

it("adds playable time once per ready file and separates unknown lengths", async () => {
  await render(<PocketSection onOpen={() => undefined} titles={[
    film({ playableSeconds: 3600 }), episode({ playableSeconds: 1800 }),
    film({ id: "missing" }), film({ id: "unknown", playableSeconds: 0 }),
    film({ id: "failed", state: "failed", playableSeconds: 800 }),
  ]}/>);
  const saved = host.querySelector(".dl-pocket-stored")!;
  expect(saved.textContent).toContain("Offline viewing: 1 h 30 min · Unknown duration: 1");
});

it("frees the place of what was watched after one question", async () => {
  const sure = vi.spyOn(window, "confirm").mockReturnValue(false);
  const button = () => host.querySelector<HTMLButtonElement>(".dl-pocket-seen");
  await render(<PocketSection onOpen={() => undefined} titles={[film()]}/>);
  expect(button()).toBeNull();
  await render(<PocketSection onOpen={() => undefined} titles={[film({ watched: true, size: 2_000_000 }), film({ id: "2" }), episode({ watched: true, size: 1_000_000 })]}/>);
  expect(button()!.textContent).toBe("Remove watched: 2 (3.0\u00a0MB)");
  postMessage.mockClear();
  await act(async () => { button()!.click(); });
  expect(postMessage).not.toHaveBeenCalled();
  sure.mockReturnValue(true);
  await act(async () => { button()!.click(); });
  expect(postMessage).toHaveBeenLastCalledWith({ type: "drop", ids: ["1", "e1"], watched: true });
  const report = (detail: number) => act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket-kept", { detail })); });
  report(1);
  expect(host.textContent).toContain("watched status could not be confirmed: 1");
  report(0);
  expect(host.textContent).not.toContain("watched status could not be confirmed");
});

it("waits for Wi-Fi in words and lets mobile data be allowed", async () => {
  stop = listenToPocket();
  const network = (detail: unknown) => act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket-network", { detail })); });
  const coming = film({ state: "loading" });
  await render(<PocketSection titles={[coming]} onOpen={() => undefined}/>);
  expect(host.querySelector(".dl-pocket-mobile"), "an app that does not say").toBeNull();
  network({ mobileAllowed: false, onMobile: true });
  expect(host.querySelector(".dl-pill")!.textContent).toBe("Waiting for Wi‑Fi");
  expect(host.querySelector(".dl-pill")!.className).toContain("st-queued");
  await act(async () => { host.querySelector<HTMLInputElement>(".dl-pocket-mobile input")!.click(); });
  expect(postMessage).toHaveBeenLastCalledWith({ type: "mobile", allowed: true });
  network({ mobileAllowed: true, onMobile: true });
  expect(host.querySelector(".dl-pill")!.textContent).not.toBe("Waiting for Wi‑Fi");
  expect(host.querySelector<HTMLInputElement>(".dl-pocket-mobile input")!.checked).toBe(true);
});

it("tells what is coming from what only waits", async () => {
  vi.useFakeTimers();
  try {
    const pills = () => [...host.querySelectorAll(".dl-row")].map((row) => row.querySelector(".dl-pill")!.textContent);
    const show = (received: number) => render(<PocketSection onOpen={() => undefined} titles={[film({ id: "a", state: "loading", received }), film({ id: "b", state: "loading" }), film({ id: "c", state: "waiting" })]}/>);
    await show(0);
    expect(pills()).toEqual(["Waiting for the server", "Waiting for the server", "Waiting for the server"]);
    await show(5000);
    expect(pills()).toEqual(["Downloading", "Queued", "Queued"]);
    await act(async () => { vi.advanceTimersByTime(20_000); });
    expect(pills()).toEqual(["Waiting for the server", "Waiting for the server", "Waiting for the server"]);
  } finally { vi.useRealTimers(); }
});

it("says how much room is left, where the queue is and where a place is chosen", async () => {
  stop = listenToPocket();
  act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket-network", { detail: { mobileAllowed: true, onMobile: false, free: 12_300_000_000 } })); });
  await render(<PocketSection titles={[film({ state: "loading" })]} onOpen={() => undefined}/>);
  expect(host.querySelector(".dl-pocket-free")!.textContent).toContain("Free for films: 12.3");
});

it("shows the last complete comparison beside the free space and updates when it changes", async () => {
  stop = listenToPocket();
  const network = (detail: unknown) => act(() => {
    window.dispatchEvent(new CustomEvent("stremio-offline-pocket-network", { detail }));
  });
  const when = (at: string) => new Intl.DateTimeFormat(localeTag(), {
    day: "numeric", month: "long", hour: "2-digit", minute: "2-digit",
  }).format(new Date(at));
  const first = "2026-12-29T17:40:00.000Z";
  const second = "2026-12-30T09:15:00.000Z";

  network({ mobileAllowed: true, onMobile: false, free: 12_300_000_000, synced: first });
  await render(<PocketSection titles={[film({ state: "loading" })]} onOpen={() => undefined}/>);
  expect(host.querySelector(".dl-pocket-free")!.textContent).toContain(`Last matched with the server on ${when(first)}.`);
  expect(host.querySelector(".dl-pocket-free")!.textContent).toContain("Free for films:");

  network({ mobileAllowed: true, onMobile: false, free: 12_300_000_000, synced: second });
  expect(host.querySelector(".dl-pocket-free")!.textContent).toContain(`Last matched with the server on ${when(second)}.`);

  network({ mobileAllowed: true, onMobile: false, free: 12_300_000_000, synced: null });
  expect(host.querySelector(".dl-pocket-free")!.textContent).toContain("Not matched with the server yet.");
});

it("says nothing about a comparison an older app leaves out or a damaged one", async () => {
  stop = listenToPocket();
  const network = (detail: unknown) => act(() => {
    window.dispatchEvent(new CustomEvent("stremio-offline-pocket-network", { detail }));
  });
  await render(<PocketSection titles={[film({ state: "loading" })]} onOpen={() => undefined}/>);
  network({ mobileAllowed: true, onMobile: false, free: 12_300_000_000 });
  expect(host.querySelector(".dl-pocket-free")!.textContent).not.toContain("matched");
  network({ mobileAllowed: true, onMobile: false, free: 12_300_000_000, synced: "not a time" });
  expect(host.querySelector(".dl-pocket-free")!.textContent).not.toContain("matched");
});

it("marks what is in the device: the file, the folders above it, the title and its episode", async () => {
  stop = listenToPocket();
  const marked = async (subject: HereSubject) => { await render(<HereMark {...subject}/>); return host.querySelector(".here-mark") !== null; };
  say([episode(), film({ state: "loading" })]);
  expect(await marked({ path: "Show/S01E01.mkv" })).toBe(true);
  expect(await marked({ path: "Show" })).toBe(true);
  expect(await marked({ type: "series", id: "tt-show" })).toBe(true);
  expect(await marked({ type: "series", id: "tt-show", season: 1, episode: 1 })).toBe(true);
  expect(await marked({ type: "series", id: "tt-show", season: 1, episode: 2 })).toBe(false);
  expect(await marked({ path: "Films/Sintel.mp4" }), "still coming").toBe(false);
  expect(await marked({ path: "--this-device--/Show" }), "the device's own library").toBe(false);
  say([film({ remote: "lib/item" })]);
  const card = { kind: "remote", key: "k", title: "Clip", provider: "jellyfin", libraryId: "lib", libraryName: "Films", itemId: "item", itemType: "movie", updatedAt: "2026-12-28T10:00:00Z" } as const;
  expect(await marked(hereOf(card)), "a media server's film no catalogue knows").toBe(true);
  expect(await marked(hereOf({ ...card, itemId: "other" }))).toBe(false);
  say([]);
  expect(host.querySelector(".here-mark")).toBeNull();
  expect(await marked({ path: "Show" })).toBe(false);
});

it("opens Downloads without a server, and nothing else that needs one", () => {
  const pocket = { role: "user" as const, child: true, childCatalogue: false, restricted: false, pocket: true };
  expect(viewAllowed("downloads", pocket)).toBe(true);
  expect(viewAllowed("home", pocket)).toBe(true);
  expect(viewAllowed("settings", pocket)).toBe(false);
  expect(viewAllowed("downloads", { ...pocket, pocket: false })).toBe(false);
});

it("lists the shows kept by themselves, also with nothing saved, and stops one", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  stop = listenToPocket();
  await act(async () => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket-next", { detail: [{ id: "tt-show", title: "Show", count: 3 }] })); });
  await render(<PocketSection titles={[]} onOpen={() => undefined}/>);
  expect(host.querySelector(".dl-pocket-shows")?.textContent).toBe("ShowNext episodes: 3");
  await press("Stop keeping Show");
  expect(postMessage).toHaveBeenLastCalledWith({ type: "nextOff", id: "tt-show" });
});

it("lists the lists kept by themselves, leaves their shows out, and stops one", async () => {
  vi.spyOn(window, "confirm").mockReturnValue(true);
  stop = listenToPocket();
  await act(async () => {
    window.dispatchEvent(new CustomEvent("stremio-offline-pocket-next", { detail: [{ id: "tt-show", title: "Show", count: 2, list: "lst_1" }] }));
    window.dispatchEvent(new CustomEvent("stremio-offline-pocket-lists", { detail: [{ id: "lst_1", title: "Weekend", count: 2 }, { id: "favorites", title: "Oblíbené", count: 1 }] }));
  });
  await render(<PocketSection titles={[]} onOpen={() => undefined}/>);
  expect([...host.querySelectorAll(".dl-pocket-shows li")].map((row) => row.textContent)).toEqual(["WeekendFilms, and next episodes of each show: 2", "FavouritesFilms, and next episodes of each show: 1"]);
  await press("Stop keeping Weekend");
  expect(postMessage).toHaveBeenLastCalledWith({ type: "listOff", id: "lst_1" });
});

it("removes picked shows and films of the device, each title once", () => {
  const titles = [film(), episode({ id: "2", path: "Show/Season 01/a.mp4" }), episode({ id: "3", path: "Show/Season 01/b.mp4" }), film({ id: "4", path: "Show 2/a.mp4" })];
  expect(pocketTitlesUnder(titles, ["--this-device--/Show", "--this-device--/Show/Season 01/a.mp4", "Films/Sintel.mp4"]).map(({ id }) => id)).toEqual(["2", "3", "1"]);
});

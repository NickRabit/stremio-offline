import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { CatalogueTitleDetail, catalogueStreamId, type CatalogueDetailTarget, type CatalogueTitleDetailProps } from "./CatalogueTitleDetail";
import { ChildModeProvider } from "./child-mode";
import { DEVICE_ROOT } from "./device-library";
import { listenToPocket } from "./pocket";
import { setLocale, t } from "./i18n";
import { clearSeasonRatingsCache } from "./episode-ratings";
import { clearTitleExtras } from "./title-extras";
import { clearTitleEnrichment } from "./title-enrichment";
import type { MarkWatchedRequest, Meta, RemoteLibrary, SeasonRatings, SourceProfile, SourceRuleVerdict, Stream, Video } from "./types";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const addon = (id: string, name: string, size?: number): Stream => ({
  sourceId: id, kind: "remote", playable: true, name, addonKey: "torrentio", addonName: "Torrentio",
  ...(size === undefined ? {} : { behaviorHints: { videoSize: size } }),
});

const local = (path: string, name: string, size?: number): Stream => ({
  sourceId: `lib:${path}`, kind: "library", playable: true, localPath: path, libraryName: "Films", name,
  behaviorHints: { filename: name, ...(size === undefined ? {} : { videoSize: size }) },
});

const ruleVerdict = (rank: number[], status: SourceRuleVerdict["status"]): SourceRuleVerdict =>
  ({ profileId: "balanced", status, reasons: [], rank });

const remote = (id: string, name: string, size?: number): Stream => ({
  sourceId: `remote:${id}`, kind: "remote", playable: true, name, provider: "emby", libraryId: "rlib_a", libraryName: "Emby",
  remoteItem: { libraryId: "rlib_a", itemId: "emby-film", mediaSourceId: id, progressKey: `emby:${id}` },
  ...(size === undefined ? {} : { behaviorHints: { videoSize: size } }),
});

const remoteLibrary: RemoteLibrary = {
  id: "rlib_a", connectionId: "conn", remoteId: "remote", name: "Emby", type: "movie",
  enabled: true, order: 0, showOnHome: true, showInContinueWatching: true, provider: "emby",
  capabilities: { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false },
};

const episode = (id: string, season: number, number: number, title?: string): Video =>
  ({ id, season, episode: number, ...(title ? { title } : {}) });

const film = (over: Partial<Meta> = {}): Meta =>
  ({ id: "tt-film", type: "movie", name: "A film", description: "A quiet film.", poster: "/poster.jpg", background: "/wide.jpg", releaseInfo: "1995", genres: ["Crime", "Drama"], ...over });

const series = (videos: Video[]): Meta =>
  ({ id: "tt-series", type: "series", name: "A show", description: "A long show.", poster: "/show.jpg", videos });

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

type Handler = (url: URL) => Response | Promise<Response>;
let metaReply: Handler;
let extrasReply: Handler;
let providerReply: Handler;
let streamReply: Handler;
let localReply: Handler;
let remoteReply: Handler;
let galleryReply: Handler;
let inspectReply: Handler;
let ratingsReply: Handler;
let watchedReply: Handler;
let watchedPostReply: Handler;
let titleStatusReply: Handler;
let inspectCalls: Array<{ url: URL; init?: RequestInit }>;
const calls = {
  meta: [] as URL[], extras: [] as URL[], providers: [] as URL[], streams: [] as URL[],
  libraries: [] as URL[], remoteStreams: [] as URL[], gallery: [] as URL[], ratings: [] as URL[], watched: [] as URL[],
  titleStatus: [] as URL[],
};
let watchedPosts: MarkWatchedRequest[];

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  clearTitleExtras();
  clearSeasonRatingsCache();
  clearTitleEnrichment();
  calls.gallery = [];
  calls.ratings = [];
  calls.watched = [];
  calls.titleStatus = [];
  watchedPosts = [];
  inspectCalls = [];
  galleryReply = () => json({ images: [] });
  inspectReply = () => json({ audioTracks: [], subtitleTracks: [] });
  ratingsReply = () => json({ episodes: [], seasonAirDates: [], episodeNumbers: [] });
  watchedReply = () => json({ enabled: false });
  watchedPostReply = () => json({ enabled: false });
  titleStatusReply = () => json({ enabled: false, status: null, explicit: false });
  calls.meta = []; calls.extras = []; calls.providers = []; calls.streams = []; calls.libraries = []; calls.remoteStreams = []; calls.ratings = [];
  metaReply = () => json(film());
  extrasReply = () => json({ people: [], related: [], source: "addon" });
  providerReply = () => json([{ key: "torrentio", name: "Torrentio" }]);
  streamReply = () => json([addon("a1", "1080p", 1_000)]);
  localReply = () => json([]);
  remoteReply = () => json({ streams: [] });
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const path = url.pathname;
    if (path.endsWith("/extras")) { calls.extras.push(url); return Promise.resolve(extrasReply(url)); }
    if (path === "/api/watched" && init?.method === "POST") {
      watchedPosts.push(JSON.parse(String(init.body)) as MarkWatchedRequest);
      return Promise.resolve(watchedPostReply(url));
    }
    if (path.startsWith("/api/watched/title/")) { calls.watched.push(url); return Promise.resolve(watchedReply(url)); }
    if (path.startsWith("/api/title-status/")) { calls.titleStatus.push(url); return Promise.resolve(titleStatusReply(url)); }
    if (/^\/api\/meta\/series\/[^/]+\/seasons\/\d+\/ratings$/.test(path)) {
      calls.ratings.push(url);
      return Promise.resolve(ratingsReply(url));
    }
    if (path.endsWith("/film-series")) return Promise.resolve(json({ series: null }));
    if (path.startsWith("/api/meta/") && url.searchParams.get("gallery") === "1") { calls.gallery.push(url); return Promise.resolve(galleryReply(url)); }
    if (path.startsWith("/api/meta/")) { calls.meta.push(url); return Promise.resolve(metaReply(url)); }
    if (path.startsWith("/api/stream-sources/")) { calls.providers.push(url); return Promise.resolve(providerReply(url)); }
    if (path.startsWith("/api/streams/")) { calls.streams.push(url); return Promise.resolve(streamReply(url)); }
    if (path.startsWith("/api/local-streams/")) return Promise.resolve(localReply(url));
    if (path === "/api/inspect") { inspectCalls.push({ url, init }); return Promise.resolve(inspectReply(url)); }
    if (path === "/api/remote-libraries") { calls.libraries.push(url); return Promise.resolve(json({ libraries: [remoteLibrary] })); }
    if (/^\/api\/remote-libraries\/[^/]+\/streams\/[^/]+\/[^/]+$/.test(path)) {
      calls.remoteStreams.push(url);
      return Promise.resolve(remoteReply(url));
    }
    return Promise.resolve(new Response(null, { status: 404 }));
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const until = async (ready: () => boolean) => {
  for (let step = 0; step < 30 && !ready(); step += 1) await flush();
  expect(ready()).toBe(true);
};
const click = async (element: Element | null) => { await act(async () => { (element as HTMLElement).click(); }); await flush(); };
const playButton = () => host.querySelector<HTMLButtonElement>(".library-detail-play button.primary")!;
const episodeRows = () => [...host.querySelectorAll<HTMLButtonElement>(".catalogue-episodes .episode-list button")];
const pickerRows = () => [...document.querySelectorAll<HTMLButtonElement>(".library-source-card .remote-streams button")];
const chosenRow = () => pickerRows().find((row) => row.getAttribute("aria-pressed") === "true");
const pickerArrow = () => host.querySelector<HTMLButtonElement>(".split-button-toggle");

const render = async (over: Partial<CatalogueTitleDetailProps> = {}, child = false) => {
  const onPlay = vi.fn();
  const onSaveToLibrary = vi.fn();
  const onSaveElsewhere = vi.fn();
  const onDownloadToDevice = vi.fn();
  const props: CatalogueTitleDetailProps = {
    target: { type: "movie", id: "tt-film", name: "A film" },
    onPlay, onSaveToLibrary, onSaveElsewhere, saveSupported: () => true, onDownloadToDevice,
    ...over,
  };
  await act(async () => { root.render(<ChildModeProvider child={child} catalogue={child}><CatalogueTitleDetail {...props}/></ChildModeProvider>); });
  await flush();
  return { props, onPlay, onSaveToLibrary, onSaveElsewhere, onDownloadToDevice };
};

const rerender = async (over: Partial<CatalogueTitleDetailProps>) => {
  await act(async () => { root.render(<ChildModeProvider child={false} catalogue={false}><CatalogueTitleDetail
    target={{ type: "movie", id: "tt-film", name: "A film" }}
    onPlay={vi.fn()} onSaveToLibrary={vi.fn()} onSaveElsewhere={vi.fn()} saveSupported={() => true} onDownloadToDevice={vi.fn()}
    {...over}/></ChildModeProvider>); });
  await flush();
};

describe("catalogueStreamId", () => {
  it("names an episode by the exact video the catalogue listed, and falls back to its numbering", () => {
    expect(catalogueStreamId({ id: "tt1", videoId: "tt1:5:2", season: 5, episode: 2 })).toBe("tt1:5:2");
    expect(catalogueStreamId({ id: "tt1", season: 5, episode: 2 })).toBe("tt1:5:2");
    expect(catalogueStreamId({ id: "tt1" })).toBe("tt1");
  });
});

describe("CatalogueTitleDetail metadata", () => {
  it("passes Add to list to the shared detail only when supplied", async () => {
    const onAddToList = vi.fn();
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() }, onAddToList });
    const add = host.querySelector<HTMLButtonElement>('button[aria-label="Add to list"]')!;
    expect(add.textContent).toContain("To list");
    await click(add);
    expect(onAddToList).toHaveBeenCalledTimes(1);
    await rerender({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() } });
    expect(host.querySelector('button[aria-label="Add to list"]')).toBeNull();
  });

  it("keeps play and the catalogue rows for a child, without extras, downloads or bulk copy", async () => {
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() }, onGallery: vi.fn() }, true);
    expect(host.querySelector(".library-title-detail h2")!.textContent).toBe("A film");
    expect(host.querySelector(".title-extras")).toBeNull();
    expect(host.querySelector(".trailer-action")).toBeNull();
    expect(host.querySelector(".library-detail-save")).toBeNull();
    expect(host.querySelector('button[aria-label="Download to device"]')).toBeNull();
    expect(calls.extras).toEqual([]);
    expect(calls.gallery).toEqual([]);
  });

  it("takes the catalogue's own snapshot and never reads metadata again", async () => {
    await render({ target: { type: "movie", id: "tt-film", name: "The catalogue's title", initialMeta: film({ name: "The catalogue's title" }) }, onGallery: vi.fn() });
    expect(calls.meta).toHaveLength(0);
    expect(host.querySelector("h2")!.textContent).toBe("The catalogue's title");
    expect(host.querySelector(".library-detail-synopsis")!.textContent).toBe("A quiet film.");
    expect(host.querySelector(".hero")!.textContent).toContain("1995 · Crime · Drama");
    expect(host.querySelector(".gallery-open img")!.getAttribute("src")).toBe("/poster.jpg");
  });

  it("reads the metadata of a title only Home or a favourite knows", async () => {
    await render();
    expect(calls.meta).toHaveLength(1);
    expect(calls.meta[0]!.pathname).toBe("/api/meta/movie/tt-film");
    expect(host.querySelector(".library-detail-synopsis")!.textContent).toBe("A quiet film.");
  });

  it("shows the translated offline text when metadata fails with err.offline", async () => {
    metaReply = () => json({ error: "The server has no internet connection right now. Only local files can be played.", messageKey: "err.offline" }, 503);
    await render();
    const error = host.querySelector(".remote-error")!;
    expect(error.textContent).toContain(t("err.offline"));
    expect(error.textContent).not.toContain(t("err.metaNotFound"));
  });

  it("says so and offers the retry when the metadata read fails", async () => {
    metaReply = () => json({ error: "boom" }, 500);
    await render();
    const error = host.querySelector(".remote-error")!;
    expect(error).not.toBeNull();
    expect(error.textContent).toContain("boom");
    // The title the caller named still stands in, so the page is never blank.
    expect(host.querySelector("h2")!.textContent).toBe("A film");
    metaReply = () => json(film({ description: "Read the second time." }));
    await click(error.querySelector("button"));
    expect(host.querySelector(".library-detail-synopsis")!.textContent).toBe("Read the second time.");
    expect(host.querySelector(".remote-error")).toBeNull();
  });

  it("refuses a slow answer for a title that is no longer on screen", async () => {
    const slow = deferred<Response>();
    metaReply = (url) => url.pathname.includes("tt-film") ? slow.promise : json(series([]));
    await render();
    expect(host.querySelector("h2")!.textContent).toBe("A film");
    await rerender({ target: { type: "series", id: "tt-series", name: "A show" } });
    expect(host.querySelector("h2")!.textContent).toBe("A show");
    await act(async () => { slow.resolve(json(film({ name: "A late film" }))); });
    await flush();
    expect(host.querySelector("h2")!.textContent).toBe("A show");
    expect(host.querySelector(".library-detail-synopsis")!.textContent).toBe("A long show.");
  });

  it("never keeps the last title's backdrop, not even when the browser has it at hand", async () => {
    // A cached picture is there before anything else happens.
    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_url: string) { this.onload?.(); }
    });
    const slow = deferred<Response>();
    metaReply = (url) => url.pathname.includes("tt-film") ? json(film()) : slow.promise;
    const backdrop = () => host.querySelector<HTMLElement>(".detail-backdrop>i:last-child")?.style.backgroundImage ?? "";
    await render();
    expect(backdrop()).toContain("/wide.jpg");
    await rerender({ target: { type: "movie", id: "tt-next", name: "Another film", poster: "/next-poster.jpg" } });
    expect(backdrop()).toContain("/next-poster.jpg");
    await act(async () => { slow.resolve(json(film({ id: "tt-next", name: "Another film", background: "/next-wide.jpg" }))); });
    await flush();
    expect(backdrop()).toContain("/next-wide.jpg");
  });
});

describe("CatalogueTitleDetail title status", () => {
  it("reloads a derived status after the favourite changes", async () => {
    let reads = 0;
    titleStatusReply = () => json(reads++ === 0
      ? { enabled: true, status: "planned", explicit: false }
      : { enabled: true, status: null, explicit: false });
    const onToggleFavorite = vi.fn(async () => undefined);
    await render({ onToggleFavorite, favorite: false });
    await until(() => host.querySelector('button[aria-label="Status of this title"]') !== null);
    const status = () => host.querySelector<HTMLButtonElement>('button[aria-label="Status of this title"]');
    expect(status()!.textContent).toContain("Planned");
    expect(status()!.title).toBe("Planned · From watching");

    await click(host.querySelector('button[title="Add to favorites"]'));
    await until(() => calls.titleStatus.length === 2);
    expect(onToggleFavorite).toHaveBeenCalledWith(true);
    expect(status()!.textContent).toContain("Status");
    expect(status()!.title).toBe("Status");
  });
});

describe("CatalogueTitleDetail sources", () => {
  it("shows the away-order note in the source picker only on the default order", async () => {
    const profiles: SourceProfile[] = [
      { id: "balanced", nameKey: "rules.preset.balanced", template: "rules", revision: 1, operations: ["play"], policy: {} as SourceProfile["policy"] },
      { id: "away", nameKey: "rules.preset.smaller", template: "rules", revision: 1, operations: ["play"], policy: {} as SourceProfile["policy"] },
    ];
    streamReply = () => json([addon("a1", "One", 1_000), addon("a2", "Two", 2_000)]);
    await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() },
      sourceProfiles: profiles, defaultSort: "rule:away", homeSort: "size-desc",
    });
    await until(() => pickerArrow() !== null);
    await click(pickerArrow());
    const note = () => document.querySelector(".library-source-card .away-order-note");
    expect(note()?.textContent).toBe(t("sources.awayOrder", { name: "Smaller files" }));

    const sorts = [...document.querySelectorAll<HTMLSelectElement>(".library-source-card select")];
    await act(async () => {
      const select = sorts.at(-1)!;
      select.value = "size-asc";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(note()).toBeNull();
  });

  it("plays the home order's pick when every row breaks the away rule and home keeps addon order", async () => {
    const profiles: SourceProfile[] = [
      { id: "away", nameKey: "rules.preset.smaller", template: "rules", revision: 1, operations: ["play"], policy: {} as SourceProfile["policy"] },
    ];
    const breaks = (rank: number) => ({ away: { profileId: "away", status: "breaks" as const, reasons: ["size"], rank: [rank] } });
    // The addon lists "first" first, which home's addon order keeps; the away rule ranks "second" first.
    streamReply = () => json([
      { ...addon("first", "First", 2_000), rules: breaks(1) },
      { ...addon("second", "Second", 1_000), rules: breaks(0) },
    ]);
    const { onPlay } = await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() },
      sourceProfiles: profiles, defaultSort: "rule:away", homeSort: "addon",
    });
    await until(() => !playButton().disabled);
    await click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "first" }), expect.anything(), false);
  });

  it("enables Play from a local copy while an addon never settles", async () => {
    const hung = new Promise<Response>(() => undefined);
    localReply = () => json([local("Films/Film.mkv", "Film.mkv")]);
    streamReply = () => hung;
    const { onPlay } = await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() } });
    expect(playButton().disabled).toBe(false);
    expect(host.querySelector(".detail-tech")?.textContent).toContain("Film.mkv");
    await click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Films/Film.mkv" }), expect.anything(), false);
  });

  it("updates the automatic choice when a better addon row answers late under a rule", async () => {
    const late = deferred<Response>();
    const meetingLocal = { ...local("Films/Film.mkv", "Film.mkv", 500), rules: { balanced: ruleVerdict([0, 1], "meets") } };
    const betterAddon = { ...addon("a1", "1080p", 1_000), rules: { balanced: ruleVerdict([0, 0], "meets") } };
    localReply = () => json([meetingLocal]);
    streamReply = () => late.promise;
    const { onPlay } = await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() },
      defaultSort: "rule:balanced",
    });
    expect(host.querySelector(".detail-tech")?.textContent).toContain("Film.mkv");
    await act(async () => { late.resolve(json([betterAddon])); });
    await flush();
    await click(playButton());
    expect(onPlay).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId: betterAddon.sourceId }), expect.anything(), false);
  });

  it("resumes a local copy while an addon never settles", async () => {
    const hung = new Promise<Response>(() => undefined);
    localReply = () => json([{ ...local("Films/Film.mkv", "Film.mkv"), stableKey: "own:film" }]);
    streamReply = () => hung;
    const { onPlay } = await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film(), resume: { stableKey: "own:film" } } });
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Films/Film.mkv" }), expect.anything(), false);
  });

  it("offline, offers the local copy at the saved position instead of waiting for the addon row", async () => {
    const hung = new Promise<Response>(() => undefined);
    localReply = () => json([local("Films/Film.mkv", "Film.mkv")]);
    streamReply = () => hung;
    const { onPlay } = await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film(), resume: { stableKey: "addon:row" } },
      offline: true, resumePosition: 1930,
    });
    expect(onPlay).not.toHaveBeenCalled();
    const offer = host.querySelector<HTMLButtonElement>(".offline-resume button")!;
    expect(offer.textContent).toContain("32:10");
    await click(offer);
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Films/Film.mkv" }), expect.anything(), false, 1930);
    expect(host.querySelector(".offline-resume")).toBeNull();
  });

  it("offline, never swaps the watched addon row for the local copy on its own", async () => {
    localReply = () => json([local("Films/Film.mkv", "Film.mkv")]);
    streamReply = () => json({ error: "offline" }, 503);
    const { onPlay } = await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film(), resume: { stableKey: "addon:row" } },
      offline: true, resumePosition: 60,
    });
    await flush();
    expect(onPlay).not.toHaveBeenCalled();
    expect(host.querySelector(".offline-resume button")).not.toBeNull();
  });

  it("offline, takes the position from the card when the progress list does not hold it", async () => {
    const hung = new Promise<Response>(() => undefined);
    localReply = () => json([local("Films/Film.mkv", "Film.mkv")]);
    streamReply = () => hung;
    const { onPlay } = await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film(), resume: { stableKey: "addon:row", position: 1930 } },
      offline: true,
    });
    const offer = host.querySelector<HTMLButtonElement>(".offline-resume button")!;
    expect(offer.textContent).toContain("32:10");
    await click(offer);
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Films/Film.mkv" }), expect.anything(), false, 1930);
  });

  it("online, shows no offline offer", async () => {
    const hung = new Promise<Response>(() => undefined);
    localReply = () => json([local("Films/Film.mkv", "Film.mkv")]);
    streamReply = () => hung;
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film(), resume: { stableKey: "addon:row" } }, resumePosition: 60 });
    expect(host.querySelector(".offline-resume")).toBeNull();
  });

  it("does not resume an addon row before the addons answer", async () => {
    const hung = new Promise<Response>(() => undefined);
    localReply = () => json([local("Films/Film.mkv", "Film.mkv")]);
    streamReply = () => hung;
    const { onPlay } = await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film(), resume: { stableKey: "addon:row" } } });
    expect(onPlay).not.toHaveBeenCalled();
  });

  it("stays busy when there is no local copy and an addon has not answered", async () => {
    const hung = new Promise<Response>(() => undefined);
    streamReply = () => hung;
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() } });
    expect(playButton().disabled).toBe(true);
    expect(host.querySelector(".detail-tech")).toBeNull();
  });

  it("stays pending until the library was asked too", async () => {
    const library = deferred<Response>();
    localReply = () => library.promise;
    streamReply = () => json([]);
    const onRead = vi.fn();
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() }, onRead });
    await flush();
    expect(onRead.mock.calls.at(-1)?.[0]).toMatchObject({ pending: true, playable: false });
    await act(async () => { library.resolve(json([])); });
    await flush();
    expect(onRead.mock.calls.at(-1)?.[0]).toMatchObject({ pending: false, playable: false });
  });

  it("shows rows as providers answer and waits for all before the detail stops being pending", async () => {
    providerReply = () => json([{ key: "fast", name: "Fast" }, { key: "slow", name: "Slow" }]);
    const slow = deferred<Response>();
    streamReply = (url) => url.searchParams.get("addon") === "slow"
      ? slow.promise
      : json([{ ...addon("fast-row", "Fast row"), stableKey: "fast" }]);
    const onRead = vi.fn();
    const { onPlay } = await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film(), resume: { stableKey: "slow" } },
      onRead,
    });

    await until(() => {
      const read = onRead.mock.calls.at(-1)?.[0];
      return read?.pending === true && read?.playable === true;
    });
    await until(() => pickerArrow() !== null);
    await click(pickerArrow());
    expect(pickerRows().some((row) => row.textContent?.includes("Fast row"))).toBe(true);
    expect(onRead.mock.calls.at(-1)?.[0]).toMatchObject({ pending: true });
    expect(onPlay).not.toHaveBeenCalled();

    await act(async () => {
      slow.resolve(json([{ ...addon("slow-row", "Slow row"), stableKey: "slow" }]));
    });
    await flush();
    expect(onRead.mock.calls.at(-1)?.[0]).toMatchObject({ pending: false });
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "slow-row" }), expect.anything(), false);
  });

  it("shows a provider error only after every provider has failed", async () => {
    providerReply = () => json([{ key: "fast", name: "Fast" }, { key: "slow", name: "Slow" }]);
    const slow = deferred<Response>();
    streamReply = (url) => url.searchParams.get("addon") === "slow"
      ? slow.promise
      : json({ error: "fast failed" }, 500);
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() } });

    expect(host.querySelector(".remote-error")).toBeNull();
    await act(async () => { slow.resolve(json({ error: "slow failed" }, 500)); });
    await flush();
    expect(host.querySelector(".remote-error")?.textContent).toContain("fast failed");
  });

  it("asks the server to inspect the preselected addon HTTP source", async () => {
    await render();
    await flush();
    expect(inspectCalls).toHaveLength(1);
    expect(inspectCalls[0]!.url.pathname).toBe("/api/inspect");
    expect(JSON.parse(String(inspectCalls[0]!.init?.body))).toEqual({ sourceId: "a1" });
  });

  it("ranks a better meeting addon before a worse meeting library row for libraryFirst", async () => {
    const worseLibrary = { ...remote("ms1", "Emby copy", 500), rules: { balanced: ruleVerdict([0, 1], "meets") } };
    const betterAddon = { ...addon("a1", "1080p", 1_000), rules: { balanced: ruleVerdict([0, 0], "meets") } };
    remoteReply = () => json({ streams: [worseLibrary] });
    streamReply = () => json([betterAddon]);
    const { onPlay } = await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film(), resume: {} },
      libraryFirst: true,
      defaultSort: "rule:balanced",
    });
    await flush();
    expect(onPlay).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId: "a1" }), expect.anything(), false);
  });

  it("#676 guard: a meeting addon stays ahead of a breaking local copy with libraryFirst", async () => {
    const breakingLocal = { ...local("lib/film.mkv", "local", 500), rules: { balanced: ruleVerdict([2, 0], "breaks") } };
    const meetingAddon = { ...addon("a1", "1080p", 1_000), rules: { balanced: ruleVerdict([0, 1], "meets") } };
    localReply = () => json([breakingLocal]);
    streamReply = () => json([meetingAddon]);
    const { onPlay } = await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() },
      libraryFirst: true,
      defaultSort: "rule:balanced",
    });
    await click(playButton());
    expect(onPlay).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId: "a1" }), expect.anything(), false);
  });

  it("#674 tie check: keeps a meeting local copy ahead when preferences tie", async () => {
    const meetingLocal = { ...local("lib/film.mkv", "local", 500), rules: { balanced: ruleVerdict([0, 0], "meets") } };
    const meetingAddon = { ...addon("a1", "1080p", 1_000), rules: { balanced: ruleVerdict([0, 1], "meets") } };
    localReply = () => json([meetingLocal]);
    streamReply = () => json([meetingAddon]);
    const { onPlay } = await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() },
      libraryFirst: true,
      defaultSort: "rule:balanced",
    });
    await click(playButton());
    expect(onPlay).toHaveBeenLastCalledWith(expect.objectContaining({ localPath: "lib/film.mkv" }), expect.anything(), false);
  });

  it("loads other libraries with a library-first title and lets their row lead Play", async () => {
    const remoteRows = deferred<Response>();
    remoteReply = () => remoteRows.promise;
    const { onPlay } = await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() },
      libraryFirst: true,
    });
    expect(calls.remoteStreams).toHaveLength(1);
    await click(playButton());
    expect(onPlay).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId: "a1" }), expect.anything(), false);

    await act(async () => { remoteRows.resolve(json({ streams: [remote("ms1", "Emby copy", 500)] })); });
    await flush();
    await click(playButton());
    expect(onPlay).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId: "remote:ms1" }), expect.anything(), false);
    await click(pickerArrow());
    expect(pickerRows().filter((row) => row.textContent?.includes("Emby copy"))).toHaveLength(1);
  });

  it("lets the media server's copy lead Play for a title opened from a Jellyfin/Emby detail", async () => {
    remoteReply = () => json({ streams: [remote("ms1", "Emby copy", 500)] });
    const { onPlay } = await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() },
      remoteFirst: true,
    });
    await flush();
    expect(calls.remoteStreams).toHaveLength(1);
    await click(playButton());
    expect(onPlay).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId: "remote:ms1" }), expect.anything(), false);
  });

  it("keeps other libraries behind the chooser without libraryFirst", async () => {
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() } });
    expect(calls.remoteStreams).toHaveLength(0);
    await click(pickerArrow());
    expect(calls.remoteStreams).toHaveLength(1);
  });

  it("keeps a row the viewer picked by hand when a library row arrives later", async () => {
    const remoteRows = deferred<Response>();
    remoteReply = () => remoteRows.promise;
    streamReply = () => json([addon("a1", "1080p", 1_000), addon("a2", "720p", 500)]);
    const { onPlay } = await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() },
      libraryFirst: true,
    });
    await click(pickerArrow());
    const picked = pickerRows().find((row) => row.textContent?.includes("720p"))!;
    await click(picked);
    await act(async () => { remoteRows.resolve(json({ streams: [remote("ms1", "Emby copy", 500)] })); });
    await flush();
    await click(playButton());
    expect(onPlay).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId: "a2" }), expect.anything(), false);
  });

  it("reuses the rows the catalogue read and plays the row it was opened on", async () => {
    const picked = addon("picked-row", "Torrent 4K", 4_000_000_000);
    const { onPlay, onSaveToLibrary, onDownloadToDevice } = await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film(), initialSource: picked },
      initialSources: [picked, addon("a2", "1080p", 1_000)],
      onDownloadToDevice: vi.fn(),
    });
    expect(calls.providers).toHaveLength(0);
    expect(calls.streams).toHaveLength(0);
    await click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "picked-row" }), expect.objectContaining({ type: "movie", id: "tt-film" }), false);
    await click(host.querySelector<HTMLButtonElement>(".library-detail-actions button[aria-label='To library']"));
    expect(onSaveToLibrary).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "picked-row" }), expect.objectContaining({ id: "tt-film" }));
    expect(onDownloadToDevice).not.toHaveBeenCalled();
    // A catalogue title's rows are not a local file, so the device action is not offered.
    expect(host.querySelector(".library-detail-actions button[aria-label='Download to device']")).toBeNull();
  });

  it("takes an empty handed-over answer as the answer and asks nothing again", async () => {
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() }, initialSources: [] });
    expect(calls.providers).toHaveLength(0);
    expect(host.querySelector(".library-title-detail")!.textContent).toContain("No playable version");
  });

  it("asks the providers itself when the catalogue handed nothing over", async () => {
    const { onPlay } = await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() } });
    expect(calls.providers).toHaveLength(1);
    expect(calls.streams).toHaveLength(1);
    expect(calls.streams[0]!.searchParams.get("addon")).toBe("torrentio");
    await click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "a1" }), expect.anything(), false);
  });

  it("shows a retryable failure when every provider failed, never an empty title", async () => {
    streamReply = () => json({ error: "every provider is down" }, 500);
    const { onPlay } = await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() } });
    const error = host.querySelector(".remote-error")!;
    expect(error.textContent).toContain("every provider is down");
    expect(playButton().disabled).toBe(true);
    streamReply = () => json([addon("a1", "1080p", 1_000)]);
    await click(error.querySelector("button"));
    expect(host.querySelector(".remote-error")).toBeNull();
    await click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "a1" }), expect.anything(), false);
  });

  it("shows no error for addons that failed while the viewer's own copy can be played", async () => {
    streamReply = () => json({ error: "down" }, 500);
    const own = deferred<Response>();
    localReply = () => own.promise;
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() } });
    expect(host.querySelector(".remote-error")).toBeNull();
    expect(host.textContent).not.toContain(t("mediaServer.noSources"));
    await act(async () => { own.resolve(json([local("Films/A.mkv", "A.mkv", 500)])); });
    await flush();
    expect(host.querySelector(".remote-error")).toBeNull();
    expect(playButton().disabled).toBe(false);
  });

  it("waits for the media server's copy before saying that an addon failed", async () => {
    streamReply = () => json({ error: "down" }, 500);
    const server = deferred<Response>();
    remoteReply = () => server.promise;
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() }, remoteFirst: true });
    await until(() => calls.remoteStreams.length > 0);
    expect(host.querySelector(".remote-error")).toBeNull();
    await act(async () => { server.resolve(json({ streams: [] })); });
    await until(() => host.querySelector(".remote-error") !== null);
  });

  it("says a provider did not answer when the others found nothing, and asks again on retry", async () => {
    providerReply = () => json([{ key: "torrentio", name: "Torrentio" }, { key: "other", name: "Other" }]);
    streamReply = (url) => url.searchParams.get("addon") === "other" ? json({ error: "down" }, 500) : json([]);
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() } });
    const error = host.querySelector(".remote-error")!;
    expect(error.textContent).toContain("down");
    expect(host.textContent).not.toContain(t("mediaServer.noSources"));
    streamReply = () => json([addon("a1", "1080p", 1_000)]);
    await click(error.querySelector("button"));
    expect(host.querySelector(".remote-error")).toBeNull();
    expect(playButton().disabled).toBe(false);
  });

  it("keeps the rows that answered when another provider failed", async () => {
    providerReply = () => json([{ key: "torrentio", name: "Torrentio" }, { key: "other", name: "Other" }]);
    streamReply = (url) => url.searchParams.get("addon") === "other" ? json({ error: "down" }, 500) : json([addon("a1", "1080p", 1_000)]);
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() } });
    expect(host.querySelector(".remote-error")).toBeNull();
    expect(pickerArrow()).not.toBeNull();
    await click(pickerArrow());
    expect(pickerRows().some((row) => row.textContent?.includes("1080p"))).toBe(true);
  });
});

describe("CatalogueTitleDetail order", () => {
  const named = (id: string, name: string, addonName: string, size: number, description = ""): Stream =>
    ({ ...addon(id, name, size), addonName, addonKey: addonName, description });

  it("orders its rows the catalogue's way and offers the catalogue's first row to Play", async () => {
    // Largest first would pick the huge English row; the catalogue leads with the viewer's own
    // copy, then the viewer's language, then the addon order, then the size.
    streamReply = () => json([
      named("big", "4K UHD", "Elf", 100_000_000_000),
      named("cz-small", "HD", "Cine", 5_000_000_000, "CZ audio"),
      named("cz-large", "4K", "Cine", 19_000_000_000, "CZ audio"),
      named("cz-elf", "4K", "Elf", 50_000_000_000, "CZ audio"),
    ]);
    localReply = () => json([local("Films/Film.mkv", "Film.mkv", 19_000_000_000)]);
    const priority = new Map([["Cine", 0], ["Elf", 1]]);
    const { onPlay } = await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() }, preferredLanguage: "cs", addonPriority: priority });
    await click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Films/Film.mkv" }), expect.anything(), false);
    await click(pickerArrow());
    expect(pickerRows().map((row) => row.querySelector("strong")!.textContent)).toEqual(["Film.mkv", "4K", "HD", "4K", "4K UHD"]);
  });

  it("hides torrent rows where no debrid service plays them, like the catalogue", async () => {
    streamReply = () => json([addon("h1", "HTTP", 1_000), { ...addon("t1", "Torrent", 9_000), kind: "torrent", playable: false }]);
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() }, showTorrents: false });
    await click(pickerArrow());
    expect(pickerRows().map((row) => row.querySelector("strong")!.textContent)).toEqual(["HTTP"]);
  });
});

describe("CatalogueTitleDetail resume", () => {
  it("plays the source Continue watching stored, once, as soon as the rows list it", async () => {
    const stored = { ...addon("a2", "4K", 4_000), stableKey: "u:stored" };
    streamReply = () => json([addon("a1", "1080p", 1_000), stored]);
    const target: CatalogueDetailTarget = { type: "movie", id: "tt-film", name: "A film", initialMeta: film(), resume: { stableKey: "u:stored" } };
    const { onPlay } = await render({ target });
    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "a2" }), expect.objectContaining({ id: "tt-film" }), false);
    await rerender({ target, onPlay });
    expect(onPlay).toHaveBeenCalledTimes(1);
  });

  it("plays the row Play offers when the addon no longer answers with the stored one", async () => {
    // An addon that renamed or resized its row mints another key: the card still plays.
    streamReply = () => json([{ ...addon("a1", "1080p", 1_000), stableKey: "a:renamed" }]);
    const { onPlay } = await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film(), resume: { stableKey: "a:gone" } } });
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "a1" }), expect.anything(), false);
  });

  it("never plays a detail that was only opened", async () => {
    const { onPlay } = await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() }, resumeStableKey: "u:x" });
    expect(onPlay).not.toHaveBeenCalled();
  });
});

describe("CatalogueTitleDetail series", () => {
  const videos = [episode("tt-series:1:1", 1, 1, "The first one"), episode("tt-series:1:2", 1, 2, "The second one")];

  it("holds the chosen episode's card while the series is still loading, so nothing below drops when it lands", async () => {
    const meta = deferred<Response>();
    metaReply = () => meta.promise;
    await render({ target: { type: "series", id: "tt-series", name: "A show" } });
    const held = host.querySelector(".library-title-detail .episode-card")!;
    expect(held).not.toBeNull();
    expect(held.classList.contains("episode-card-loading")).toBe(true);
    expect(held.getAttribute("aria-busy")).toBe("true");
    // The same boxes as the real card: the frame, the title line and the two synopsis lines.
    expect(held.querySelector(".episode-card-still")).not.toBeNull();
    expect(held.querySelector("h3")).not.toBeNull();
    expect(held.querySelector(".episode-card-overview")).not.toBeNull();

    await act(async () => { meta.resolve(json(series(videos))); });
    await until(() => host.querySelector(".episode-card:not(.episode-card-loading)") !== null);
    expect(host.querySelectorAll(".episode-card")).toHaveLength(1);
    expect(host.querySelector(".episode-card")!.textContent).toContain("The first one");
  });

  it("draws no card for a series that turns out to have no episodes", async () => {
    await render({ target: { type: "series", id: "tt-series", name: "A show", initialMeta: series([]) } });
    await until(() => host.querySelector(".episode-card-loading") === null);
    expect(host.querySelector(".episode-card")).toBeNull();
  });

  it("opens a series nobody has started on its first episode and reads that episode's sources at once", async () => {
    const { onPlay } = await render({ target: { type: "series", id: "tt-series", name: "A show", initialMeta: series(videos) } });
    await until(() => calls.streams.length > 0);
    expect(calls.streams.map((url) => url.pathname)).toEqual(["/api/streams/series/tt-series%3A1%3A1"]);
    expect(host.querySelector(".episode-card")!.textContent).toContain("The first one");
    expect(episodeRows()[0]!.classList.contains("selected")).toBe(true);
    await until(() => !playButton().disabled);
    expect(onPlay).not.toHaveBeenCalled();
    await click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "a1" }),
      expect.objectContaining({ season: 1, episode: 1, videoId: "tt-series:1:1" }), false);
  });

  it("marks episode rows from the watched answer", async () => {
    watchedReply = () => json({
      enabled: true,
      type: "series",
      id: "tt-series",
      episodes: [
        { season: 1, episode: 1, watched: false, plays: 0, source: "row" },
        { season: 1, episode: 2, watched: true, plays: 1, source: "row" },
      ],
    });
    await render({ target: { type: "series", id: "tt-series", name: "A show", initialMeta: series(videos) }, watchHistory: true });
    await until(() => calls.watched.length === 1);

    expect(episodeRows()[0]!.querySelector(".episode-watched")).toBeNull();
    expect(episodeRows()[1]!.querySelector(".episode-watched")?.getAttribute("aria-label")).toBe(t("detail.action.watched"));
  });

  it("marks the episode on screen watched from the title action", async () => {
    watchedReply = () => json({ enabled: true, type: "series", id: "tt-series", episodes: [] });
    watchedPostReply = () => json({
      enabled: true,
      type: "series",
      id: "tt-series",
      episodes: [{ season: 1, episode: 1, watched: true, plays: 1, source: "row" }],
    });
    const onClearProgress = vi.fn(async () => true);
    await render({
      target: { type: "series", id: "tt-series", name: "A show", season: 1, episode: 1, videoId: "tt-series:1:1", initialMeta: series(videos) },
      initialSources: [addon("a1", "1080p")],
      progress: { position: 60, duration: 600, sourceKey: "a1" },
      onClearProgress,
      watchHistory: true,
    });
    await until(() => calls.watched.length === 1);

    await click(host.querySelector('.detail-secondary button[aria-label="Mark watched"]'));
    expect(watchedPosts).toEqual([{ type: "series", id: "tt-series", scope: "episode", season: 1, episode: 1, watched: true }]);
    expect(onClearProgress).toHaveBeenCalledTimes(1);
    expect(host.querySelector('.detail-secondary button[aria-label="Mark unwatched"]')).not.toBeNull();
  });

  it("says so when a watched mark is refused, and clears it once a mark lands", async () => {
    watchedReply = () => json({ enabled: true, type: "movie", id: "tt-film", watched: false, plays: 0 });
    watchedPostReply = () => json({ error: "nope" }, 500);
    await render({
      target: { type: "movie", id: "tt-film", name: "A film" },
      initialSources: [addon("a1", "1080p")],
      watchHistory: true,
    });
    await until(() => calls.watched.length === 1);
    expect(host.querySelector('[role="alert"]')).toBeNull();

    await click(host.querySelector('.detail-secondary button[aria-label="Mark watched"]'));
    await until(() => host.querySelector('[role="alert"]') !== null);
    expect(host.querySelector('[role="alert"]')!.textContent).toBe(t("episodes.markFailed"));

    watchedPostReply = () => json({ enabled: true, type: "movie", id: "tt-film", watched: true, plays: 1 });
    await click(host.querySelector('.detail-secondary button[aria-label="Mark watched"]'));
    await until(() => host.querySelector('[role="alert"]') === null);
  });

  it("does not hide a watched episode's spoilers", async () => {
    const spoilered = [{ ...videos[0]!, thumbnail: "/still.jpg", overview: "A spoiler." }, videos[1]!];
    watchedReply = () => json({
      enabled: true,
      type: "series",
      id: "tt-series",
      episodes: [{ season: 1, episode: 1, watched: true, plays: 1, source: "row" }],
    });
    await render({
      target: { type: "series", id: "tt-series", name: "A show", initialMeta: series(spoilered) },
      hideSpoilers: true,
      startedEpisodeIds: new Set(),
      watchHistory: true,
    });
    await until(() => calls.watched.length === 1);

    expect(host.querySelector(".episode-card img")?.getAttribute("src")).toBe("/still.jpg");
    expect(host.querySelector(".episode-card")!.textContent).toContain("A spoiler.");
  });

  it("asks for no watched answer when watch history is not enabled", async () => {
    await render({ target: { type: "series", id: "tt-series", name: "A show", initialMeta: series(videos) } });
    expect(calls.watched).toEqual([]);
  });

  it("neither waits for a source nor claims there are no episodes when the metadata failed", async () => {
    metaReply = () => json({ error: "metadata is down" }, 500);
    await render({ target: { type: "series", id: "tt-series", name: "A show" } });
    await until(() => host.querySelector(".remote-error") !== null);
    expect(host.querySelector(".detail-tech-skeleton")).toBeNull();
    expect(host.textContent).not.toContain(t("mediaServer.noEpisodes"));
    metaReply = () => json(series(videos));
    await click(host.querySelector(".remote-error button"));
    await until(() => !playButton().disabled);
    expect(episodeRows()).toHaveLength(2);
  });

  it("does not keep waiting for a source of a series without episodes", async () => {
    await render({ target: { type: "series", id: "tt-series", name: "A show", initialMeta: series([]) } });
    expect(host.querySelector(".detail-tech-skeleton")).toBeNull();
    expect(host.textContent).toContain(t("mediaServer.noEpisodes"));
  });

  it("opens the very episode clicked when the one on screen is missing from the list", async () => {
    await render({ target: { type: "series", id: "tt-series", name: "A show", initialMeta: series(videos) }, continueEpisode: { season: 1, episode: 9 } });
    const row = () => episodeRows().find((candidate) => candidate.textContent?.includes("The second one"))!;
    await until(() => Boolean(row()));
    await click(row());
    expect(host.querySelector(".episode-card")!.textContent).toContain("The second one");
    expect(row().classList.contains("selected")).toBe(true);
  });

  it("opens a started series on the episode the viewer is on, and reads only that one", async () => {
    const { onPlay } = await render({ target: { type: "series", id: "tt-series", name: "A show", initialMeta: series(videos) }, continueEpisode: { season: 1, episode: 2 } });
    await until(() => calls.streams.length > 0);
    expect(calls.streams.map((url) => url.pathname)).toEqual(["/api/streams/series/tt-series%3A1%3A2"]);
    expect(host.querySelector(".episode-card")!.textContent).toContain("The second one");
    expect(episodeRows()[1]!.classList.contains("selected")).toBe(true);
    await until(() => !playButton().disabled);
    await click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "a1" }),
      expect.objectContaining({ season: 1, episode: 2, videoId: "tt-series:1:2" }), false);
  });

  it("offers no copy of the episode just left when the device answers late", async () => {
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
    const copy = { status: 200, body: JSON.stringify([{ sourceId: `${DEVICE_ROOT}/one`, kind: "library", playable: true, localPath: `${DEVICE_ROOT}/One.mp4` }]) };
    let late = false;
    const answers: Array<(value: unknown) => void> = [];
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: {
      stremioOffline: { postMessage: () => undefined },
      stremioPocket: { postMessage: (message: { address: string }) => late && message.address.includes("%3A1%3A1")
        ? new Promise((resolve) => { answers.push(resolve); }) : Promise.resolve({ status: 200, body: "[]" }) },
    } } });
    const stop = listenToPocket();
    try {
      const { onPlay } = await render({ target: { type: "series", id: "tt-series", name: "A show", initialMeta: series(videos) }, continueEpisode: { season: 1, episode: 1 } });
      await until(() => !playButton().disabled);
      late = true;
      await act(async () => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: [{ id: "one", path: "One.mp4", name: "One", state: "ready", received: 1 }] })); });
      await until(() => answers.length > 0);
      await click(episodeRows()[1]!);
      for (const answer of answers) answer(copy);
      await flush();
      await until(() => !playButton().disabled);
      await click(playButton());
      expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "a1" }), expect.objectContaining({ season: 1, episode: 2 }), false);
    } finally {
      stop();
      Reflect.deleteProperty(window, "webkit");
    }
  });

  it("keeps the episode it opened on when the progress list changes underneath", async () => {
    const target = { type: "series", id: "tt-series", name: "A show", initialMeta: series(videos) } as const;
    await render({ target, continueEpisode: { season: 1, episode: 2 } });
    await until(() => calls.streams.length > 0);
    // Marking the episode watched or finishing it in the player reloads the list without it.
    await render({ target });
    for (let step = 0; step < 3; step += 1) await flush();
    expect(calls.streams.map((url) => url.pathname)).toEqual(["/api/streams/series/tt-series%3A1%3A2"]);
    expect(host.querySelector(".episode-card")!.textContent).toContain("The second one");
  });

  it("waits for the progress list before choosing the episode", async () => {
    const target = { type: "series", id: "tt-series", name: "A show", initialMeta: series(videos) } as const;
    await render({ target, continueKnown: false });
    for (let step = 0; step < 3; step += 1) await flush();
    expect(calls.providers).toHaveLength(0);
    await render({ target, continueEpisode: { season: 1, episode: 2 }, continueKnown: true });
    await until(() => calls.streams.length > 0);
    expect(calls.streams.map((url) => url.pathname)).toEqual(["/api/streams/series/tt-series%3A1%3A2"]);
  });

  it("opens on a special the viewer is watching", async () => {
    const withSpecial = [episode("tt-series:0:1", 0, 1, "A special"), ...videos];
    await render({ target: { type: "series", id: "tt-series", name: "A show", initialMeta: series(withSpecial) }, continueEpisode: { season: 0, episode: 1 } });
    await until(() => calls.streams.length > 0);
    expect(calls.streams.map((url) => url.pathname)).toEqual(["/api/streams/series/tt-series%3A0%3A1"]);
  });

  it("waits for the episode list before asking for any sources", async () => {
    const meta = deferred<Response>();
    metaReply = () => meta.promise;
    await render({ target: { type: "series", id: "tt-series", name: "A show" }, continueEpisode: { season: 1, episode: 2 } });
    for (let step = 0; step < 3; step += 1) await flush();
    expect(calls.providers).toHaveLength(0);
    meta.resolve(json(series(videos)));
    await until(() => calls.streams.length > 0);
    expect(calls.streams.map((url) => url.pathname)).toEqual(["/api/streams/series/tt-series%3A1%3A2"]);
  });

  it("asks for the exact video of the chosen episode and hands its own target on", async () => {
    const { onPlay } = await render({ target: { type: "series", id: "tt-series", name: "A show", initialMeta: series(videos) } });
    await click(episodeRows()[1]!);
    expect(calls.streams.at(-1)!.pathname).toBe("/api/streams/series/tt-series%3A1%3A2");
    await click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "a1" }),
      expect.objectContaining({ type: "series", id: "tt-series", season: 1, episode: 2, videoId: "tt-series:1:2" }), false);
  });

  it("never treats a series id as a film, even with no episodes to choose", async () => {
    const { onPlay } = await render({ target: { type: "series", id: "tt-series", name: "A show", initialMeta: series([]) } });
    expect(calls.providers).toHaveLength(0);
    expect(host.querySelector(".catalogue-episodes")!.textContent).toContain("no episodes");
    expect(playButton().disabled).toBe(true);
    await click(playButton());
    expect(onPlay).not.toHaveBeenCalled();
  });

  it("opens on the episode the catalogue had selected and resets the source choice per episode", async () => {
    streamReply = () => json([addon("small", "720p", 10), addon("large", "1080p", 2_000_000_000)]);
    const { onPlay } = await render({
      target: { type: "series", id: "tt-series", name: "A show", season: 1, episode: 2, videoId: "tt-series:1:2", initialMeta: series(videos) },
      initialSources: [addon("small", "720p", 10), addon("large", "1080p", 2_000_000_000)],
    });
    expect(calls.streams).toHaveLength(0);
    expect(host.querySelector(".episode-card")!.textContent).toContain("The second one");
    // The viewer takes the smaller row of this episode.
    await click(pickerArrow());
    await click(pickerRows()[1]!);
    await click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "small" }), expect.objectContaining({ videoId: "tt-series:1:2" }), false);
    // Another episode is asked for itself, and its own default stands: the pick did not travel.
    await click(episodeRows()[0]!);
    expect(calls.streams.at(-1)!.pathname).toBe("/api/streams/series/tt-series%3A1%3A1");
    await click(playButton());
    expect(onPlay).toHaveBeenLastCalledWith(expect.objectContaining({ sourceId: "large" }), expect.objectContaining({ season: 1, episode: 1, videoId: "tt-series:1:1" }), false);
  });

  it("keeps the last source box standing, dimmed, while another season's episode is still read", async () => {
    const allVideos = [episode("tt-series:1:1", 1, 1, "The first one"), episode("tt-series:2:1", 2, 1, "The next season")];
    providerReply = () => json([{ key: "fast", name: "Fast" }, { key: "slow", name: "Slow" }]);
    const slow = deferred<Response>();
    // The quick addon has nothing for the new episode; the other one has not answered yet.
    streamReply = (url) => url.searchParams.get("addon") === "slow" ? slow.promise : json([]);
    await render({
      target: { type: "series", id: "tt-series", name: "A show", season: 1, episode: 1, videoId: "tt-series:1:1", initialMeta: series(allVideos) },
      initialSources: [addon("old", "Old episode row", 1_000)],
    });
    await until(() => host.querySelector(".detail-tech")?.textContent?.includes("Old episode row") === true);
    const box = () => host.querySelector<HTMLElement>(".library-title-detail .detail-top > dl");
    const picker = host.querySelector<HTMLSelectElement>(".catalogue-episodes .season-select")!;
    await act(async () => {
      picker.value = "2";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await until(() => calls.streams.some((url) => url.searchParams.get("addon") === "fast"));
    for (let step = 0; step < 3; step += 1) await flush();
    expect(host.querySelector(".detail-tech-skeleton")).toBeNull();
    expect(box()?.classList.contains("detail-tech-stale")).toBe(true);
    expect(box()?.textContent).toContain("Old episode row");
    expect(box()?.querySelector(".detail-tech-stale-rows")?.hasAttribute("inert")).toBe(true);
    expect(box()?.getAttribute("role")).toBe("status");
    expect(box()?.getAttribute("aria-busy")).toBe("true");

    await act(async () => { slow.resolve(json([addon("new", "New episode row", 2_000)])); });
    await until(() => box()?.textContent?.includes("New episode row") === true);
    expect(box()?.classList.contains("detail-tech-stale")).toBe(false);
    expect(host.querySelectorAll(".library-title-detail .detail-top > dl")).toHaveLength(1);
  });

  it("offline, offers the local copy for an episode the addon names by its own id", async () => {
    const hung = new Promise<Response>(() => undefined);
    localReply = () => json([local("Show/S01E02.mkv", "S01E02.mkv")]);
    streamReply = () => hung;
    const own = videos.map((video) => ({ ...video, id: `kitsu:42:${video.episode}` }));
    const { onPlay } = await render({
      target: { type: "series", id: "tt-series", name: "A show", season: 1, episode: 2, initialMeta: series(own), resume: { stableKey: "addon:row", position: 600 } },
      offline: true,
    });
    const offer = host.querySelector<HTMLButtonElement>(".offline-resume button")!;
    expect(offer.textContent).toContain("10:00");
    await click(offer);
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Show/S01E02.mkv" }), expect.objectContaining({ season: 1, episode: 2 }), false, 600);
  });

  it("offline, drops the local resume offer once another episode is picked", async () => {
    const hung = new Promise<Response>(() => undefined);
    localReply = () => json([local("Show/S01E02.mkv", "S01E02.mkv")]);
    streamReply = () => hung;
    await render({
      target: { type: "series", id: "tt-series", name: "A show", season: 1, episode: 2, videoId: "tt-series:1:2", initialMeta: series(videos), resume: { stableKey: "addon:row", position: 600 } },
      offline: true,
    });
    expect(host.querySelector(".offline-resume button")?.textContent).toContain("10:00");
    await click(episodeRows()[0]!);
    expect(host.querySelector(".offline-resume")).toBeNull();
  });

  it("follows the episode that is playing without overriding a later manual choice", async () => {
    const meta = series(videos);
    const target = { type: "series" as const, id: "tt-series", name: "A show", season: 1, episode: 1, videoId: "tt-series:1:1", initialMeta: meta };
    const { onPlay } = await render({ target, playingEpisode: { season: 1, episode: 1, videoId: "tt-series:1:1" } });
    expect(host.querySelector(".episode-card")!.textContent).toContain("01×01");

    await rerender({ target, playingEpisode: { season: 1, episode: 2, videoId: "tt-series:1:2" } });
    expect(host.querySelector(".episode-card")!.textContent).toContain("01×02");
    expect(host.querySelector(".episode-card")!.textContent).toContain("The second one");
    expect(calls.streams.at(-1)!.pathname).toBe("/api/streams/series/tt-series%3A1%3A2");
    expect(onPlay).not.toHaveBeenCalled();

    await click(episodeRows()[0]!);
    expect(host.querySelector(".episode-card")!.textContent).toContain("01×01");
    await rerender({ target, playingEpisode: { season: 1, episode: 2, videoId: "tt-series:1:2" } });
    expect(host.querySelector(".episode-card")!.textContent).toContain("01×01");
  });

  it("plays and queues a local copy of the chosen episode through its effective target", async () => {
    const picked = local("Films/Show S01E02.mkv", "Show S01E02.mkv", 500);
    const { onPlay, onSaveToLibrary } = await render({
      target: { type: "series", id: "tt-series", name: "A show", season: 1, episode: 2, videoId: "tt-series:1:2", initialMeta: series(videos), initialSource: picked },
      initialSources: [picked, addon("a1", "1080p", 1_000)],
    });
    await click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Films/Show S01E02.mkv" }),
      expect.objectContaining({ season: 1, episode: 2, videoId: "tt-series:1:2" }), false);
    await click(host.querySelector<HTMLButtonElement>(".library-detail-actions button[aria-label='To library']"));
    expect(onSaveToLibrary).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Films/Show S01E02.mkv" }), expect.objectContaining({ episode: 2 }));
  });

  it("counts the catalogue's stills in the corner before the gallery is opened", async () => {
    galleryReply = () => json({ images: [
      { url: "/poster.jpg", kind: "poster", shape: "poster" },
      { url: "/still-1.jpg", kind: "still", shape: "wide" },
      { url: "/still-2.jpg", kind: "still", shape: "wide" },
    ] });
    const onGallery = vi.fn();
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() }, onGallery });
    expect(calls.gallery).toHaveLength(1);
    expect(calls.gallery[0]!.pathname).toBe("/api/meta/movie/tt-film");
    // The poster and the backdrop from the metadata, plus the two stills; the repeated poster once.
    expect(host.querySelector(".gallery-open span")!.textContent).toContain("4");
    expect(host.querySelector(".gallery-open img")!.getAttribute("src")).toBe("/poster.jpg");
    await click(host.querySelector(".gallery-open"));
    expect(onGallery.mock.calls[0]![0].map((image: { url: string }) => image.url)).toEqual(["/poster.jpg", "/wide.jpg", "/still-1.jpg", "/still-2.jpg"]);
  });

  it("keeps the metadata's pictures in the corner when the catalogue gallery fails", async () => {
    galleryReply = () => new Response(null, { status: 500 });
    await render({ target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() }, onGallery: vi.fn() });
    expect(host.querySelector(".gallery-open span")!.textContent).toContain("2");
  });

  it("opens the gallery over the episode's own pictures and target", async () => {
    const onGallery = vi.fn();
    await render({
      target: { type: "series", id: "tt-series", name: "A show", season: 1, episode: 1, videoId: "tt-series:1:1", initialMeta: series(videos) },
      initialSources: [addon("a1", "1080p", 1_000)],
      onGallery,
    });
    await click(host.querySelector(".gallery-open"));
    expect(onGallery).toHaveBeenCalledWith(expect.any(Array), expect.objectContaining({ type: "series", id: "tt-series", videoId: "tt-series:1:1" }));
  });

  it("keeps the row it was opened on out of another episode's own sources", async () => {
    const picked = local("Films/Show S01E02.mkv", "Show S01E02.mkv", 500);
    const { onPlay } = await render({
      target: { type: "series", id: "tt-series", name: "A show", season: 1, episode: 2, videoId: "tt-series:1:2", initialMeta: series(videos), initialSource: picked },
      initialSources: [picked, addon("a1", "1080p", 1_000)],
    });
    expect(host.querySelector(".episode-card")!.textContent).toContain("The second one");
    await click(episodeRows()[0]!);
    await click(playButton());
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ sourceId: "a1" }), expect.objectContaining({ videoId: "tt-series:1:1" }), false);
    await click(pickerArrow());
    expect(pickerRows().some((row) => row.textContent?.includes("Show S01E02.mkv"))).toBe(false);
  });

  it("offers bulk download beside the season choice, the way the catalogue panel does", async () => {
    const onBulkDownload = vi.fn();
    const allVideos = [
      { ...episode("tt-series:1:1", 1, 1, "The first one"), released: "2020-01-01" },
      { id: "tt-series:2:1", season: 2, episode: 1, name: "The next season" },
      { season: 1, episode: 3, title: "No catalogue id" },
    ];
    await render({
      target: { type: "series", id: "tt-series", name: "A show", initialMeta: series(allVideos) },
      onBulkDownload,
    });
    const bulkButtons = () => [...host.querySelectorAll<HTMLButtonElement>(".catalogue-episodes .episode-tools button.episode-bulk")];
    expect(bulkButtons().map((button) => button.textContent?.trim())).toEqual(["Season 1", "Whole series"]);
    // The To library arrow stays the plain Save elsewhere action.
    expect(host.querySelector(".library-detail-save button[aria-haspopup='menu']")).toBeNull();
    const picker = host.querySelector<HTMLSelectElement>(".catalogue-episodes .season-select")!;
    await act(async () => {
      picker.value = "2";
      picker.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await flush();
    expect(bulkButtons()[0]!.textContent?.trim()).toBe("Season 2");
    await click(bulkButtons()[0]!);
    expect(onBulkDownload).toHaveBeenLastCalledWith(expect.objectContaining({ scope: "season", season: 2 }));
    await click(bulkButtons()[1]!);
    expect(onBulkDownload).toHaveBeenLastCalledWith({
      scope: "series",
      title: "A show",
      media: expect.objectContaining({ id: "tt-series", metaType: "series" }),
      episodes: [
        { id: "tt-series:1:1", season: 1, episode: 1, title: "The first one", released: "2020-01-01" },
        { id: "tt-series:2:1", season: 2, episode: 1, title: "The next season" },
      ],
    });
  });

  it("sends the listing's pictures with a bulk download, not the ones of the title's own page", async () => {
    const onBulkDownload = vi.fn();
    await render({
      target: {
        type: "series", id: "tt-series", name: "A show", poster: "/listed.jpg", background: "/listed-wide.jpg",
        initialMeta: { ...series([episode("tt-series:1:1", 1, 1, "The first one")]), background: "/sheet.jpg" },
      },
      onBulkDownload,
    });
    await click(host.querySelector<HTMLButtonElement>(".catalogue-episodes .episode-tools button.episode-bulk")!);
    expect(onBulkDownload.mock.calls[0]![0].media).toMatchObject({ poster: "/listed.jpg", background: "/listed-wide.jpg" });
  });

  it("offers no bulk download without the app's handler", async () => {
    await render({
      target: { type: "series", id: "tt-series", name: "A show", initialMeta: series([episode("tt-series:1:1", 1, 1, "One")]) },
    });
    expect(host.querySelector(".catalogue-episodes .episode-bulk")).toBeNull();
  });

  it("offers no bulk action for a film", async () => {
    await render({
      target: { type: "movie", id: "tt-film", name: "A film", initialMeta: film() },
      onBulkDownload: vi.fn(),
    });
    expect(host.querySelector(".episode-bulk")).toBeNull();
  });
});

describe("CatalogueTitleDetail extras", () => {
  it("shows the cast, similar titles and the hero facts of an identified title", async () => {
    metaReply = () => json(film({ imdbRating: "8.2" }));
    extrasReply = () => json({
      people: [
        { name: "Rob Reiner", role: "director" },
        { name: "Meg Ryan", role: "cast", character: "Sally", photo: "/meg.jpg" },
      ],
      related: [{ type: "movie", id: "tt-next", name: "Sleepless", year: "1993", poster: "/sleepless.jpg" }],
      ageRating: "PG-13",
      originalTitle: "When Harry Met Sally",
      ratings: { imdb: "9.1", tmdb: 8.7, tmdbVotes: 32000 },
      source: "tmdb",
    });
    await render();
    expect(calls.meta.map((url) => url.pathname)).toEqual(["/api/meta/movie/tt-film"]);
    expect(calls.extras.map((url) => `${url.pathname}${url.search}`)).toEqual(["/api/meta/movie/tt-film/extras?language=en"]);
    const line = host.querySelector(".library-detail-hero .meta-line")!;
    expect(line.querySelector(".imdb-rating")).toBeNull();
    expect(line.querySelector(".age-badge")).toBeNull();
    expect(line.textContent).toContain("1995 · Crime · Drama");
    const ratings = host.querySelector(".detail-ratings")!;
    // The age rating sits in the top row, right after the kind, not among the scores.
    expect(ratings.querySelector(".age-badge")).toBeNull();
    expect(host.querySelector(".library-detail-chips .title-age .age-badge")!.textContent).toBe("PG-13");
    expect(ratings.textContent).toContain("9.1");
    expect(ratings.querySelector(".tmdb")!.textContent).toBe("TMDB");
    expect(ratings.textContent).toContain(new Intl.NumberFormat("en-GB", { notation: "compact" }).format(32000));
    expect(host.querySelector(".original-line")!.textContent).toContain("When Harry Met Sally");
    const people = [...host.querySelectorAll(".person strong")].map((name) => name.textContent);
    expect(people).toContain("Rob Reiner");
    expect(people).toContain("Meg Ryan");
    expect(host.querySelector(".related strong")!.textContent).toBe("Sleepless");
    const actions = host.querySelector(".library-detail-actions")!;
    expect(actions.compareDocumentPosition(host.querySelector(".title-extras")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

describe("CatalogueTitleDetail episode ratings", () => {
  const videos: Video[] = [
    { id: "tt-rated:1:1", season: 1, episode: 1, title: "First", released: "2026-01-01" },
    { id: "tt-rated:1:2", season: 1, episode: 2, title: "Second", released: "2026-01-08" },
    { id: "tt-rated:1:3", season: 1, episode: 3, title: "Third", released: "2026-01-15" },
    { id: "tt-rated:2:1", season: 2, episode: 1, title: "Next season", released: "2026-03-01" },
  ];
  const target = { type: "series" as const, id: "tt-rated", name: "A rated show", initialMeta: { ...series(videos), id: "tt-rated" } };
  const seasonOne: SeasonRatings = {
    episodes: [
      { episode: 1, airDate: "2026-01-01", tmdbEpisodeId: 101, rating: 8.1, votes: 100 },
      { episode: 2, airDate: "2026-01-08", tmdbEpisodeId: 102, rating: 8.4, votes: 200 },
      { episode: 3, airDate: "2026-01-15", tmdbEpisodeId: 103, rating: 8.7, votes: 300 },
    ],
    seasonAirDates: [
      { episode: 1, airDate: "2026-01-01" },
      { episode: 2, airDate: "2026-01-08" },
      { episode: 3, airDate: "2026-01-15" },
    ],
    episodeNumbers: [1, 2, 3],
  };

  beforeEach(() => {
    extrasReply = () => json({
      people: [],
      related: [],
      seasons: [
        { season: 1, poster: "/season-1.jpg", episodes: 3 },
        { season: 2, poster: "/season-2.jpg", episodes: 1 },
      ],
      source: "tmdb",
    });
    ratingsReply = (url) => {
      const season = Number(url.pathname.split("/").at(-2));
      return json(season === 1
        ? seasonOne
        : { episodes: [], seasonAirDates: [], episodeNumbers: [1] });
    };
  });

  it("shows season tiles and ratings for the active catalogue season", async () => {
    await render({ target });

    await until(() => host.querySelectorAll(".season-tile").length === 2 && host.querySelectorAll(".episode-rating").length === 3);
    // The season list is always there; the tiles join it for a show this short.
    expect(host.querySelector(".season-select")).not.toBeNull();
    expect(host.querySelectorAll(".season-tile")[0]!.getAttribute("aria-selected")).toBe("true");
    expect(episodeRows().map((row) => row.querySelector(".episode-rating")?.textContent)).toEqual(["★ 8.1", "★ 8.4", "★ 8.7"]);
    expect(calls.ratings.map((url) => url.pathname)).toEqual(["/api/meta/series/tt-rated/seasons/1/ratings"]);
  });

  it("asks for the ratings of the opened episode's season without waiting for the metadata", async () => {
    const meta = deferred<Response>();
    metaReply = () => meta.promise;
    await render({ target: { type: "series", id: "tt-rated", name: "A rated show", season: 1, episode: 2, videoId: "tt-rated:1:2" } });
    await until(() => calls.ratings.length === 1);
    ratingsReply = () => json({ error: "gone" }, 503);
    await act(async () => { meta.resolve(json({ ...series(videos), id: "tt-rated" })); });
    await until(() => host.querySelectorAll(".episode-rating").length === 3);
    expect(calls.ratings).toHaveLength(1);
  });

  it("shows the episode's name and overview in the viewer's language, and the addon's where TMDB has none", async () => {
    const czechVideos: Video[] = videos.map((video) => ({ ...video, overview: `English ${String(video.title)}` }));
    ratingsReply = () => json({ ...seasonOne, texts: [
      { episode: 1, airDate: "2026-01-01", tmdbEpisodeId: 101, title: "První", overview: "Česky první" },
      { episode: 2, airDate: "2026-01-08", tmdbEpisodeId: 102, title: "Druhá" },
    ] });
    await render({ target: { ...target, initialMeta: { ...series(czechVideos), id: "tt-rated" } } });
    await until(() => host.querySelector(".episode-card")?.textContent?.includes("Česky první") === true);
    expect(host.querySelector(".episode-card")!.textContent).toContain("První");
    expect(episodeRows().map((row) => row.textContent)).toEqual([
      expect.stringContaining("První"), expect.stringContaining("Druhá"), expect.stringContaining("Third"),
    ]);
    await click(episodeRows()[1]!);
    // A name without an overview: the overview falls back to the addon's own text.
    await until(() => host.querySelector(".episode-card")?.textContent?.includes("Druhá") === true);
    expect(host.querySelector(".episode-card")!.textContent).toContain("English Second");
  });

  it("does not request ratings for a child", async () => {
    await render({ target }, true);
    await flush();

    expect(calls.ratings).toEqual([]);
  });

  it("drops spoiler ratings unless the episode was started", async () => {
    await render({ target, hideSpoilers: true, startedEpisodeIds: new Set() });
    await until(() => calls.ratings.length === 1);
    await flush();
    expect(host.querySelector(".episode-rating")).toBeNull();

    await rerender({ target, hideSpoilers: true, startedEpisodeIds: new Set(["tt-rated:1:2"]) });
    await until(() => host.querySelectorAll(".episode-rating").length === 1);
    const second = episodeRows().find((row) => row.textContent?.includes("Second"))!;
    expect(second.querySelector(".episode-rating")?.textContent).toBe("★ 8.4");
  });
});

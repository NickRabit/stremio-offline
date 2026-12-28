import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { LocalLibraryDetail, type LocalDetailItem } from "./LocalLibraryDetail";
import { ChildModeProvider } from "./child-mode";
import { DEVICE_ROOT } from "./device-library";
import { listenToPocket } from "./pocket";
import { EpisodePicker } from "./EpisodePicker";
import { LocalEpisodePicker } from "./LocalEpisodePicker";
import { clearSeasonRatingsCache } from "./episode-ratings";
import { setLocale, t } from "./i18n";
import { clearTitleEnrichment } from "./title-enrichment";
import { clearTitleExtras } from "./title-extras";
import { episodeWatched, useWatchedTitle } from "./watch-history";
import type { BrowseFile, IdentityPreview, MarkWatchedRequest, Stream } from "./types";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const file = (over: Partial<Extract<LocalDetailItem, { kind: "file" }>> = {}): LocalDetailItem =>
  ({ kind: "file", path: "Films/Heat.mkv", label: "Heat.mkv", season: null, episode: null, size: 2_000_000_000, modified: "2026-09-01", match: "unmatched", ...over });
const folder = (over: Partial<Extract<LocalDetailItem, { kind: "folder" }>> = {}): LocalDetailItem =>
  ({ kind: "folder", path: "Heat", name: "Heat", fileCount: 2, size: 4_000_000_000, match: "matched", titleType: "movie", ...over });
const identity = (over: Partial<IdentityPreview> = {}): IdentityPreview => ({
  path: "Films/Heat.mkv", key: "Films/Heat.mkv", kind: "movie", file: true, label: "Heat.mkv",
  // A row the server reports a binding for is one the matcher confirmed: it never sends `bound`
  // with another verdict, and the player refuses an identity a proposal only suggested.
  parsed: { title: "Heat", query: "Heat" }, match: over.bound ? "matched" : "unmatched", ...over,
});
const copy = (localPath: string, filename: string, bytes: number, libraryName = "Films"): Stream =>
  ({ sourceId: `lib:${localPath}`, kind: "library", playable: true, localPath, libraryName, behaviorHints: { filename, videoSize: bytes } });

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;
let source: Handler;
let identityHandler: Handler;
let copies: Handler;
let links: Handler;
let trailer: Handler;
let gallery: Handler;
let catalogueGallery: Handler;
let meta: Handler;
let extras: Handler;
let ratings: Handler;
let progressOf: Handler;
let providers: Handler;
let addonStreams: Handler;
let remoteLibraries: Handler;
let remoteMatches: Handler;
let remoteState: Handler;
let watchedReply: Handler;
let watchedPostReply: Handler;
let titleStatusReply: Handler;
const calls = { source: [] as URL[], identity: [] as URL[], localStreams: [] as URL[], meta: [] as URL[], extras: [] as URL[], links: [] as URL[], trailer: [] as URL[], gallery: [] as URL[], catalogueGallery: [] as URL[], progress: [] as URL[], providers: [] as URL[], addon: [] as URL[], libraries: [] as URL[], remote: [] as URL[], remoteState: [] as URL[], remoteWrites: [] as Record<string, unknown>[], inspect: [] as string[], titleStatus: [] as URL[] };
let watchedPosts: MarkWatchedRequest[];

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
};

const progressKey = (url: URL) => decodeURIComponent(url.pathname.replace("/api/progress/", ""));
const savedEntry = (key: string, position: number, duration: number) => ({ key, position, duration, title: "Heat", updatedAt: "2026-09-01T00:00:00Z" });

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  clearTitleEnrichment();
  clearTitleExtras();
  clearSeasonRatingsCache();
  calls.source = []; calls.identity = []; calls.localStreams = []; calls.meta = []; calls.extras = []; calls.links = []; calls.trailer = []; calls.gallery = []; calls.catalogueGallery = []; calls.progress = [];
  calls.inspect = [];
  calls.providers = []; calls.addon = []; calls.libraries = []; calls.remote = []; calls.remoteState = []; calls.remoteWrites = [];
  calls.titleStatus = [];
  watchedPosts = [];
  source = () => json({ sourceId: "exact", kind: "library", playable: true, behaviorHints: { filename: "Heat.mkv" } });
  identityHandler = () => json(identity());
  copies = () => json([]);
  links = () => json({ links: [] });
  trailer = () => json({ trailer: null });
  gallery = () => json({ images: [] });
  catalogueGallery = () => json({ images: [] });
  meta = () => json({ id: "x", type: "movie", name: "X", background: "/catalogue-backdrop.jpg" });
  extras = () => json({ people: [], related: [], source: "addon" });
  ratings = () => json({ episodes: [], seasonAirDates: [], episodeNumbers: [] });
  progressOf = () => json(null);
  providers = () => json([]);
  addonStreams = () => json([]);
  remoteLibraries = () => json({ libraries: [] });
  remoteMatches = () => json({ streams: [] });
  remoteState = () => json({ key: "k", position: 0, duration: 0, favorite: false, watched: false });
  watchedReply = () => json({ enabled: false });
  watchedPostReply = () => json({ enabled: false });
  titleStatusReply = () => json({ enabled: false, status: null, explicit: false });
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const path = url.pathname;
    if (path === "/api/watched" && init?.method === "POST") {
      watchedPosts.push(JSON.parse(String(init.body)) as MarkWatchedRequest);
      return Promise.resolve(watchedPostReply(url, init));
    }
    if (path.startsWith("/api/watched/title/")) return Promise.resolve(watchedReply(url, init));
    if (path.startsWith("/api/title-status/")) { calls.titleStatus.push(url); return Promise.resolve(titleStatusReply(url, init)); }
    if (path.startsWith("/api/progress/")) { calls.progress.push(url); return Promise.resolve(progressOf(url, init)); }
    if (path === "/api/library/source") { calls.source.push(url); return Promise.resolve(source(url, init)); }
    if (path === "/api/library/identity") { calls.identity.push(url); return Promise.resolve(identityHandler(url, init)); }
    if (path === "/api/library/links") { calls.links.push(url); return Promise.resolve(links(url, init)); }
    if (path === "/api/library/trailer") { calls.trailer.push(url); return Promise.resolve(trailer(url, init)); }
    if (path === "/api/library/gallery") { calls.gallery.push(url); return Promise.resolve(gallery(url, init)); }
    if (path.endsWith("/extras")) { calls.extras.push(url); return Promise.resolve(extras(url, init)); }
    if (path.endsWith("/ratings")) return Promise.resolve(ratings(url, init));
    if (path.endsWith("/film-series")) return Promise.resolve(json({ series: null }));
    if (path.startsWith("/api/meta/") && url.searchParams.get("gallery") === "1") { calls.catalogueGallery.push(url); return Promise.resolve(catalogueGallery(url, init)); }
    if (path.startsWith("/api/meta/")) { calls.meta.push(url); return Promise.resolve(meta(url, init)); }
    if (/^\/api\/local-streams\/[^/]+\/[^/]+$/.test(path)) { calls.localStreams.push(url); return Promise.resolve(copies(url, init)); }
    if (path.startsWith("/api/stream-sources/")) { calls.providers.push(url); return Promise.resolve(providers(url, init)); }
    if (path.startsWith("/api/streams/")) { calls.addon.push(url); return Promise.resolve(addonStreams(url, init)); }
    if (path === "/api/inspect") { calls.inspect.push((JSON.parse(String(init?.body)) as { sourceId: string }).sourceId); return Promise.resolve(json({ audioTracks: [{ index: 0, codec: "aac", language: "cs" }], subtitleTracks: [] })); }
    if (path === "/api/remote-libraries") { calls.libraries.push(url); return Promise.resolve(remoteLibraries(url, init)); }
    if (/^\/api\/remote-libraries\/[^/]+\/items\/[^/]+\/state$/.test(path)) {
      calls.remoteState.push(url);
      if (init?.method === "PATCH" && typeof init.body === "string") calls.remoteWrites.push(JSON.parse(init.body) as Record<string, unknown>);
      return Promise.resolve(remoteState(url, init));
    }
    if (/^\/api\/remote-libraries\/[^/]+\/streams\/[^/]+\/[^/]+$/.test(path)) { calls.remote.push(url); return Promise.resolve(remoteMatches(url, init)); }
    return Promise.resolve(json({}, 404));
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
const render = async (item: LocalDetailItem, over: Partial<Parameters<typeof LocalLibraryDetail>[0]> = {}, child = false, pocket = false) => {
  const onPlay = vi.fn();
  const onToggleFavorite = vi.fn();
  const props = { item, favorite: false, onPlay, onToggleFavorite, onResetProgress: vi.fn(), uiLanguage: "en", secureMode: true, onTrailer: vi.fn(), ...over };
  await act(async () => { root.render(<ChildModeProvider child={child} catalogue={false} pocket={pocket}><LocalLibraryDetail {...props}/></ChildModeProvider>); });
  await flush();
  return { onPlay, onToggleFavorite, props };
};
const click = async (element: Element | null) => { await act(async () => { (element as HTMLElement).click(); }); await flush(); };
const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".library-source-card .remote-streams button")];
const openPicker = async () => click(host.querySelector(".split-button-toggle"));
const bulkFiles: BrowseFile[] = [
  { path: "lib_a/Show/S01E01.mkv", label: "S01E01.mkv", season: 1, episode: 1, size: 1, modified: "2026-01-01" },
  { path: "lib_a/Show/S01E02.mkv", label: "S01E02.mkv", season: 1, episode: 2, size: 1, modified: "2026-01-01" },
];
const bulkItem = file({ path: bulkFiles[0]!.path, label: bulkFiles[0]!.label, season: 1, episode: 1 });
const bulkEpisodes = (catalogue: Parameters<typeof LocalEpisodePicker>[0]["catalogue"]) => <LocalEpisodePicker
  files={bulkFiles} catalogue={catalogue} selectedPath={bulkFiles[0]!.path} season={null} onSeason={vi.fn()} onPick={vi.fn()}
  isWatched={() => false} hideSpoilers={false}/>;

function LocalSeriesWatchedHarness() {
  const watched = useWatchedTitle("series", "local:Films/Show", true);
  const episodes = [
    { key: "Films/Show/S01E01.mkv", season: 1, episode: 1, title: "First" },
    { key: "Films/Show/S01E02.mkv", season: 1, episode: 2, title: "Second" },
  ];
  const points = episodes.map(({ season, episode }) => ({ season, episode }));
  const mark = (request: Omit<MarkWatchedRequest, "type" | "id">) =>
    watched.mark({ ...request, episodes: points });
  const selected = episodes[0]!;
  const item = {
    kind: "file" as const,
    path: selected.key,
    label: "S01E01.mkv",
    season: selected.season,
    episode: selected.episode,
    size: 1,
    modified: "2026-01-01",
    match: "matched" as const,
  };
  return <LocalLibraryDetail item={item} favorite={false} onPlay={vi.fn()} onToggleFavorite={vi.fn()}
    onResetProgress={vi.fn()} uiLanguage="en" secureMode onTrailer={vi.fn()}
    watchState={{
      watched: episodeWatched(watched.answer, selected.season, selected.episode),
      onToggle: async () => {
        await mark({
          scope: "episode",
          season: selected.season,
          episode: selected.episode,
          watched: !episodeWatched(watched.answer, selected.season, selected.episode),
        });
      },
    }}
    episodes={<EpisodePicker episodes={episodes.map((episode) => ({
      ...episode,
      watched: episodeWatched(watched.answer, episode.season, episode.episode),
    }))} selectedKey={selected.key} onPick={() => undefined} loading={false} season={1}
    onSeason={() => undefined} watchedMenu={{
      onSeason: (season, watched) => void mark({ scope: "season", season, watched }),
      onUpTo: (key) => {
        const episode = episodes.find((entry) => entry.key === key);
        if (episode) void mark({ scope: "upTo", season: episode.season, episode: episode.episode, watched: true });
      },
      onShow: (watched) => void mark({ scope: "title", watched }),
    }}/>}
  />;
}

describe("LocalLibraryDetail discovery", () => {
  it("draws a bound library title from its own records for a child", async () => {
    identityHandler = () => json(identity({ bound: { type: "movie", id: "tt1", name: "Heat" } }));
    await render(file(), { onSaveAlternative: vi.fn(), onDownloadToDevice: vi.fn() }, true);
    expect(host.querySelector(".library-title-detail h2")!.textContent).toBe("Heat.mkv");
    expect(host.querySelector(".detail-copy-skeleton")).toBeNull();
    expect(host.querySelector(".title-extras")).toBeNull();
    expect(host.querySelector(".trailer-action")).toBeNull();
    expect(host.querySelector(".library-detail-save")).toBeNull();
    expect(host.querySelector('button[aria-label="Download to device"]')).toBeNull();
    expect(calls.meta).toEqual([]);
    expect(calls.extras).toEqual([]);
    expect(calls.links).toEqual([]);
    expect(calls.trailer).toEqual([]);
    expect(calls.catalogueGallery).toEqual([]);
    expect(calls.providers).toEqual([]);
    expect(calls.addon).toEqual([]);
    expect(calls.remote).toEqual([]);
  });

  it("plays the clicked file directly when nothing binds it, decorating it with its own path", async () => {
    const { onPlay } = await render(file());
    expect(calls.source).toHaveLength(1);
    expect(calls.identity).toHaveLength(1);
    expect(calls.localStreams).toHaveLength(0);
    expect(host.querySelector(".library-title-detail h2")!.textContent).toBe("Heat.mkv");
    // The size is the version's: the source box names it, the facts line never does.
    expect([...host.querySelectorAll(".library-detail-hero .meta-line")].map((node) => node.textContent).join(" ")).not.toContain("GB");
    expect(calls.extras).toEqual([]);
    await click(host.querySelector(".library-detail-play button.primary"));
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Films/Heat.mkv" }), undefined, null);
  });

  it("keeps the playable file when the identity lookup fails", async () => {
    identityHandler = () => json({ error: "boom" }, 500);
    await render(file());
    expect(host.querySelector(".remote-error")).toBeNull();
    expect(host.querySelector(".library-detail-play button.primary")!.hasAttribute("disabled")).toBe(false);
    expect(host.querySelector(".library-title-detail h2")!.textContent).toBe("Heat.mkv");
  });

  it("adds the catalogue's run time to the facts line in hours and minutes", async () => {
    identityHandler = () => json(identity({ bound: { type: "movie", id: "tt1", name: "Heat" } }));
    meta = () => json({ id: "tt1", type: "movie", name: "Heat", runtime: "170 min" });
    await render(file());
    await flush();
    const lines = [...host.querySelectorAll(".library-detail-hero .meta-line")].map((node) => node.textContent ?? "");
    expect(lines).toContain("2 hrs 50 mins");
  });

  it("merges the copies of one title, drops the duplicate of the clicked file and defaults to the largest", async () => {
    identityHandler = () => json(identity({ bound: { type: "movie", id: "tt1", name: "Heat" } }));
    copies = () => json([
      copy("Films/Heat.mkv", "Heat.mkv", 2_000_000_000),
      copy("Other/Heat.1080p.mkv", "Heat.1080p.mkv", 6_000_000_000),
    ]);
    await render(file());
    expect(calls.localStreams[0]!.pathname).toBe("/api/local-streams/movie/tt1");
    await openPicker();
    expect(rows()).toHaveLength(2);
    expect(rows()[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(rows()[0]!.textContent).toContain("Heat.1080p.mkv");
  });

  it("asks for exactly one episode's copies, never the whole show", async () => {
    identityHandler = () => json(identity({ kind: "series", bound: { type: "series", id: "tt9", name: "Show" } }));
    copies = () => json([copy("Show/S01E02.mkv", "S01E02.mkv", 1_000_000_000, "Shows")]);
    await render(file({ path: "Show/S01E02.mkv", label: "S01E02.mkv", season: 1, episode: 2, catalogName: "The Second Episode" }));
    expect(calls.localStreams[0]!.pathname).toBe("/api/local-streams/series/tt9%3A1%3A2");
    expect(host.querySelector(".library-title-detail h2")!.textContent).toBe("Show");
    // The hero is the show's: no episode numbering under its name.
    expect([...host.querySelectorAll(".library-detail-hero .meta-line")].map((node) => node.textContent)).not.toContain("S1 E2");
  });

  it("reads a matched movie folder's versions without ever guessing a single file", async () => {
    identityHandler = () => json(identity({ file: false, kind: "movie", bound: { type: "movie", id: "tt1", name: "Heat" } }));
    copies = () => json([copy("Heat/Heat.mkv", "Heat.mkv", 2_000_000_000), copy("Heat/Heat.1080p.mkv", "Heat.1080p.mkv", 6_000_000_000)]);
    await render(folder());
    expect(calls.source).toHaveLength(0);
    expect(calls.localStreams).toHaveLength(1);
    await openPicker();
    expect(rows()).toHaveLength(2);
    expect(rows()[0]!.textContent).toContain("Heat.1080p.mkv");
  });

  it("starts a matched folder with its own copy instead of another copy of the title", async () => {
    identityHandler = () => json(identity({ file: false, kind: "movie", bound: { type: "movie", id: "tt1", name: "Heat" } }));
    copies = () => json([
      copy("Other/Heat.1080p.mkv", "Heat.1080p.mkv", 6_000_000_000),
      copy("Heat/Heat.mkv", "Heat.mkv", 2_000_000_000),
    ]);
    const { onPlay } = await render(folder());
    await click(host.querySelector(".library-detail-play button.primary"));
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Heat/Heat.mkv" }), undefined, expect.anything());
  });

  it("shows no versions for a folder whose binding is not one movie", async () => {
    identityHandler = () => json(identity({ file: false, kind: "series", bound: { type: "series", id: "tt9", name: "Show" } }));
    await render(folder({ name: "Assorted" }));
    expect(calls.localStreams).toHaveLength(0);
    expect(host.querySelector(".library-title-detail")!.textContent).toContain("No playable version");
  });

  it("offers the clicked file when the lookup of its other copies hangs, and adds them once they come", async () => {
    const held = deferred<Response>();
    identityHandler = () => held.promise;
    copies = () => json([copy("B/Larger.mkv", "Larger.mkv", 90_000_000_000)]);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      const { props } = await render(file());
      const play = () => host.querySelector<HTMLButtonElement>(".library-detail-play button.primary");
      expect(play()?.disabled ?? true).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(play()?.disabled).toBe(false);
      held.resolve(json(identity({ path: props.item.path, bound: { type: "movie", id: "tt1", name: "Heat" } })));
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(calls.localStreams).toHaveLength(1);
      // The larger copy that came late must not take the place of the file already offered.
      expect(host.querySelector(".detail-tech")!.textContent).toContain(props.item.path.split("/").at(-1)!);
      expect(host.querySelector(".detail-tech")!.textContent).not.toContain("Larger.mkv");
    } finally { vi.useRealTimers(); }
  });

  it("drops a late answer for a title the viewer has already left", async () => {
    const held = deferred<Response>();
    identityHandler = (url) => url.searchParams.get("path") === "A.mkv" ? held.promise : json(identity({ path: "B.mkv", bound: { type: "movie", id: "tt2", name: "B" } }));
    copies = () => json([copy("B/B.mkv", "B.mkv", 3_000_000_000)]);
    const { props } = await render(file({ path: "A.mkv", label: "A.mkv" }));
    await act(async () => { root.render(<LocalLibraryDetail {...props} item={file({ path: "B.mkv", label: "B.mkv" })}/>); });
    await flush();
    await act(async () => { held.resolve(json(identity({ path: "A.mkv", bound: { type: "movie", id: "tt1", name: "A" } }))); });
    await flush();
    expect(host.querySelector(".library-title-detail h2")!.textContent).toBe("B.mkv");
    expect(calls.localStreams.every((url) => !url.pathname.endsWith("tt1"))).toBe(true);
  });
});

describe("LocalLibraryDetail file facts", () => {
  const facts: Partial<Stream> = {
    videoFacts: { heightPixels: 2160, codec: "hevc", range: "hdr" },
    audioFacts: { codec: "eac3", channels: 6 },
    audioLanguages: ["cs", "en"],
    subtitleLanguages: ["cs"],
    rules: { balanced: { profileId: "balanced", status: "meets", reasons: [], rank: [0] } },
  };

  it("keeps everything the server read out of the clicked file, for a film as for an episode", async () => {
    for (const [item, bound] of [
      [file(), { type: "movie", id: "tt1", name: "Heat" }],
      [file({ path: "Show/S01E02.mkv", label: "S01E02.mkv", season: 1, episode: 2 }), { type: "series", id: "tt9", name: "The Show" }],
    ] as const) {
      identityHandler = () => json(identity({ path: item.path, bound } as Partial<IdentityPreview>));
      copies = () => json([{ ...copy(item.path, "Listed.mkv", 2_000_000_000), sourceId: "listed", ...facts }]);
      const { onPlay } = await render(item);
      expect([...host.querySelectorAll(".detail-tech dd")].map((cell) => cell.textContent), item.path).not.toContain("—");
      await click(host.querySelector(".library-detail-play button.primary"));
      // The file itself still plays through the handle it was opened by.
      expect(onPlay.mock.calls[0]![0]).toMatchObject({ sourceId: "exact", behaviorHints: { filename: "Heat.mkv" }, libraryName: "Films", ...facts });
    }
  });
});

describe("LocalLibraryDetail version under a rule", () => {
  it("ranks the opened file by the rule like any other copy", async () => {
    identityHandler = () => json(identity({ bound: { type: "movie", id: "tt1", name: "Heat" } } as Partial<IdentityPreview>));
    const ranked = (path: string, rank: number) => ({ ...copy(path, path, 1_000), rules: { balanced: { profileId: "balanced", status: "meets" as const, reasons: [], rank: [rank] } } });
    for (const [opened, other, wanted] of [[0, 1, "Films/Heat.mkv"], [1, 0, "Films/Other.mkv"]] as const) {
      copies = () => json([ranked("Films/Heat.mkv", opened), ranked("Films/Other.mkv", other)]);
      act(() => root.unmount());
      root = createRoot(host);
      const { onPlay } = await render(file(), { defaultSort: "rule:balanced" });
      await click(host.querySelector(".library-detail-play button.primary"));
      expect(onPlay.mock.calls[0]![0].localPath).toBe(wanted);
    }
  });
});

describe("LocalLibraryDetail poster", () => {
  const poster = () => host.querySelector(".detail-poster img")?.getAttribute("src");
  const show = file({ path: "Show/S01E02.mkv", label: "S01E02.mkv", season: 1, episode: 2, poster: "/frame.jpg" });
  const episodes = <div/>;

  it("shows the show's poster, not a frame of the chosen episode", async () => {
    identityHandler = () => json(identity({ bound: { type: "series", id: "tt9", name: "The Show" } } as Partial<IdentityPreview>));
    meta = () => json({ id: "tt9", type: "series", name: "The Show", poster: "/show.jpg" });
    await render(show, { episodes, onGallery: vi.fn(), seriesPoster: "/folder.jpg" });
    expect(poster()).toBe("/show.jpg");
  });

  it("falls back to the folder's poster, then to the file's own picture", async () => {
    await render(show, { episodes, onGallery: vi.fn(), seriesPoster: "/folder.jpg" });
    expect(poster()).toBe("/folder.jpg");
    await render(show, { episodes, onGallery: vi.fn() });
    expect(poster()).toBe("/frame.jpg");
  });

  it("tries the folder's poster when the catalogue's does not load, and stops there", async () => {
    identityHandler = () => json(identity({ bound: { type: "series", id: "tt9", name: "The Show" } } as Partial<IdentityPreview>));
    meta = () => json({ id: "tt9", type: "series", name: "The Show", poster: "/show.jpg" });
    await render(show, { episodes, onGallery: vi.fn(), seriesPoster: "/folder.jpg" });
    const fail = () => act(async () => { host.querySelector(".detail-poster img")!.dispatchEvent(new Event("error")); });
    await fail();
    expect(poster()).toBe("/folder.jpg");
    await fail();
    expect(poster()).toBe("/folder.jpg");
  });

  it("draws no frame of an unseen episode anywhere under spoilers", async () => {
    const unseen = { ...show, wide: "/wide.jpg" } as LocalDetailItem;
    await render(unseen, { episodes, onGallery: vi.fn(), hideSpoilers: true });
    expect(host.innerHTML).not.toContain("/frame.jpg");
    expect(host.innerHTML).not.toContain("/wide.jpg");
    await render(unseen, { episodes, onGallery: vi.fn(), hideSpoilers: true, seriesPoster: "/folder.jpg" });
    expect(poster()).toBe("/folder.jpg");
    await render(unseen, { episodes, onGallery: vi.fn(), hideSpoilers: true, watchState: { watched: true, onToggle: vi.fn() } });
    expect(poster()).toBe("/frame.jpg");
  });

  it("leads with no still of an unseen episode when the show has no picture of its own", async () => {
    identityHandler = () => json(identity({ bound: { type: "series", id: "tt9", name: "The Show" } } as Partial<IdentityPreview>));
    meta = () => json({ id: "tt9", type: "series", name: "The Show", videos: [{ id: "tt9:1:1", season: 1, episode: 1, title: "First", thumbnail: "/still-1.jpg" }] });
    await render(show, { episodes, onGallery: vi.fn(), hideSpoilers: true });
    expect(host.innerHTML).not.toContain("/still-1.jpg");
    await render(show, { episodes, onGallery: vi.fn() });
    expect(poster()).toBe("/frame.jpg");
  });

  it("keeps a film's wide picture in its gallery under spoilers", async () => {
    const onGallery = vi.fn();
    await render(file({ poster: "/own.jpg", wide: "/own-wide.jpg" }), { onGallery, hideSpoilers: true });
    await click(host.querySelector(".detail-poster"));
    expect((onGallery.mock.calls[0]![0] as Array<{ url: string }>).map((image) => image.url)).toContain("/own-wide.jpg");
  });

  it("keeps a film's own poster", async () => {
    identityHandler = () => json(identity({ bound: { type: "movie", id: "tt1", name: "Heat" } } as Partial<IdentityPreview>));
    meta = () => json({ id: "tt1", type: "movie", name: "Heat", poster: "/catalogue.jpg" });
    await render(file({ poster: "/own.jpg" }), { onGallery: vi.fn() });
    expect(poster()).toBe("/own.jpg");
  });
});

describe("LocalLibraryDetail episode cards", () => {
  const chosenEpisode = (over: Partial<Extract<LocalDetailItem, { kind: "file" }>> = {}) => file({
    path: "Show/S01E02.mkv",
    label: "S01E02.mkv",
    season: 1,
    episode: 2,
    wide: "/episode-wide.jpg",
    description: "A secret episode synopsis.",
    progress: { position: 0, duration: 100 },
    ...over,
  });
  const episodes = <div className="episodes-placeholder"/>;

  it("hides the chosen episode's frame and synopsis under spoilers until it is watched or started", async () => {
    await render(chosenEpisode(), {
      episodes,
      hideSpoilers: true,
      watchState: { watched: false, onToggle: vi.fn() },
    });

    const card = host.querySelector(".episode-card")!;
    expect(card.querySelector("img")).toBeNull();
    expect(card.querySelector(".episode-card-overview")!.textContent).toBe("");
    expect(host.querySelector(".library-detail-synopsis")?.textContent ?? "").not.toContain("A secret episode synopsis.");
  });

  it("keeps the chosen episode's frame and synopsis visible under spoilers once watched or started", async () => {
    await render(chosenEpisode(), {
      episodes,
      hideSpoilers: true,
      watchState: { watched: true, onToggle: vi.fn() },
    });
    let card = host.querySelector(".episode-card")!;
    expect(card.querySelector("img")!.getAttribute("src")).toBe("/episode-wide.jpg");
    expect(card.querySelector(".episode-card-overview")!.textContent).toBe("A secret episode synopsis.");

    await render(chosenEpisode({ progress: { position: 30, duration: 100 } }), {
      episodes,
      hideSpoilers: true,
      watchState: { watched: false, onToggle: vi.fn() },
    });
    card = host.querySelector(".episode-card")!;
    expect(card.querySelector("img")!.getAttribute("src")).toBe("/episode-wide.jpg");
    expect(card.querySelector(".episode-card-overview")!.textContent).toBe("A secret episode synopsis.");
  });
});

describe("LocalLibraryDetail chosen episode of a known show", () => {
  const chosen = file({ path: "Show/S01E02.mkv", label: "Show - S01E02 - 1080p", season: 1, episode: 2 });
  const card = () => ({
    title: host.querySelector(".episode-card h3")!.textContent,
    still: host.querySelector(".episode-card img")?.getAttribute("src"),
    overview: host.querySelector(".episode-card-overview")!.textContent,
    facts: host.querySelector(".episode-card-meta")!.textContent,
  });
  beforeEach(() => {
    identityHandler = () => json(identity({ bound: { type: "series", id: "tt9", name: "The Show" } } as Partial<IdentityPreview>));
    meta = () => json({ id: "tt9", type: "series", name: "The Show", description: "About the show.", videos: [
      { id: "tt9:1:2", season: 1, episode: 2, title: "Second", overview: "What happens.", thumbnail: "/still.jpg" },
    ] });
    ratings = () => json({ episodes: [{ episode: 2, airDate: null, tmdbEpisodeId: 2, rating: 8.44, votes: 9 }], seasonAirDates: [], episodeNumbers: [2] });
  });

  it("tells it the way the catalogue does and hands the list the same show", async () => {
    const episodes = vi.fn(() => <div/>);
    await render(chosen, { episodes });
    await flush();
    expect(card()).toEqual({ title: "01×02 Second", still: "/still.jpg", overview: "What happens.", facts: "★ 8.4" });
    expect(episodes).toHaveBeenLastCalledWith(expect.objectContaining({ id: "tt9", facts: true }));
  });

  it("tells it from what the phone app keeps, and not to a child", async () => {
    await render(chosen, { episodes: <div/> }, true, true);
    await flush();
    expect(card().facts).toBe("★ 8.4");
    await render({ ...chosen, path: "Other.mkv" }, { episodes: <div/> }, true);
    await flush();
    expect(card().facts).toBe("");
  });

  it("keeps the name but hides the rest under spoilers", async () => {
    await render(chosen, { episodes: <div/>, hideSpoilers: true });
    await flush();
    expect(card()).toEqual({ title: "01×02 Second", still: undefined, overview: "", facts: "" });
  });

  it("drops the show remembered for the folder once the file belongs to another one", async () => {
    await render({ ...chosen, titleId: "tt9" } as LocalDetailItem, { episodes: <div/>, seriesKey: "Show" });
    await flush();
    expect(card().title).toBe("01×02 Second");
    act(() => root.unmount());
    root = createRoot(host);
    identityHandler = () => json({ error: "boom" }, 500);
    await render({ ...chosen, titleId: "tt10" } as LocalDetailItem, { episodes: <div/>, seriesKey: "Show" });
    await flush();
    expect(card().title).toBe("01×02 1080p");
    // The same show stays in hand while its lookup fails.
    act(() => root.unmount());
    root = createRoot(host);
    await render({ ...chosen, titleId: "tt9" } as LocalDetailItem, { episodes: <div/>, seriesKey: "Show" });
    await flush();
    expect(card().title).toBe("01×02 Second");
  });

  it("rates the card and the list from one answer, even when the first request fails", async () => {
    let asked = 0;
    ratings = () => { asked += 1; return asked === 1 ? json({ error: "busy" }, 503)
      : json({ episodes: [{ episode: 2, airDate: null, tmdbEpisodeId: 2, rating: 8.44, votes: 9 }], seasonAirDates: [], episodeNumbers: [2] }); };
    const answer = meta;
    let release = () => {};
    const held = new Promise<void>((done) => { release = done; });
    meta = ((url: URL, init?: RequestInit) => held.then(() => answer(url, init))) as unknown as typeof meta;
    await render(chosen, { episodes: (catalogue) => <LocalEpisodePicker files={[{ ...chosen, match: "matched" } as BrowseFile]} catalogue={catalogue} selectedPath={chosen.path}
      season={null} onSeason={vi.fn()} onPick={vi.fn()} isWatched={() => false} hideSpoilers={false}/> });
    await flush();
    await act(async () => { release(); await held; });
    await vi.waitFor(() => expect(card().title).toBe("01×02 Second"));
    await flush();
    expect(Boolean(host.querySelector(".episode-list .episode-rating"))).toBe(card().facts !== "");
  });

  it("uses what the file carries when the catalogue cannot be read, and for a child", async () => {
    meta = () => json({ error: "offline" }, 503);
    const stored = { ...chosen, catalogName: "Stored name", description: "Stored synopsis.", wide: "/frame.jpg" } as LocalDetailItem;
    const own = { title: "01×02 Stored name", still: "/frame.jpg", overview: "Stored synopsis.", facts: "" };
    await render(stored, { episodes: <div/> });
    expect(card()).toEqual(own);
    await render(stored, { episodes: <div/> }, true);
    expect(card()).toEqual(own);
  });
});

describe("LocalLibraryDetail actions", () => {
  it("shows title status independently of whether watch history is enabled", async () => {
    titleStatusReply = () => json({ enabled: true, status: "planned", explicit: true });
    await render(file());
    expect(host.querySelector('button[aria-label="Status of this title"]')?.textContent).toContain("Planned");
  });

  it("reloads a derived title status after toggling its favourite", async () => {
    let reads = 0;
    titleStatusReply = () => json(reads++ === 0
      ? { enabled: true, status: "planned", explicit: false }
      : { enabled: true, status: null, explicit: false });
    const onToggleFavorite = vi.fn(async () => undefined);
    await render(file(), { onToggleFavorite });
    expect(host.querySelector('button[aria-label="Status of this title"]')?.textContent).toContain("Planned");
    await click(host.querySelector('button[title="Add to favorites"]'));
    expect(onToggleFavorite).toHaveBeenCalledWith(true);
    expect(calls.titleStatus).toHaveLength(2);
    expect(host.querySelector('button[aria-label="Status of this title"]')?.textContent).toContain("Status");
  });

  it("keeps a show's status under the show's name, also from a file of it with no number", async () => {
    const set = vi.fn(async () => true);
    const status = { answer: { enabled: true, status: null, explicit: false }, set, reload: vi.fn() };
    const loose = file({ path: "Show/Bonus.mkv", label: "Bonus.mkv", series: { name: "The Show" } });
    await render(loose, { ratedSeries: "Show", titleStatus: status, watchState: { watched: false, onToggle: async () => undefined } });
    await click(host.querySelector('button[aria-label="Status of this title"]'));
    await click([...document.querySelectorAll('.title-status-menu [role="menuitemradio"]')].find((node) => node.textContent === "Dropped") ?? null);
    expect(set).toHaveBeenCalledWith("dropped", "The Show");
    expect(calls.titleStatus).toHaveLength(0);
  });

  it("offers the show's bulk downloads and hands over their catalogue request", async () => {
    const onBulkDownload = vi.fn();
    identityHandler = () => json(identity({
      path: bulkItem.path, key: "lib_a/Show", file: true, kind: "series", label: bulkFiles[0]!.label,
      bound: { type: "series", id: "tt9", name: "The Show" },
    }));
    meta = () => json({
      id: "tt9", type: "series", name: "Catalogue Show", poster: "/poster.jpg", background: "/wide.jpg",
      videos: [
        { id: "tt9:1:1", season: 1, episode: 1, title: "First", thumbnail: "/one.jpg" },
        { id: "tt9:1:2", season: 1, episode: 2, name: "Second", released: "2026-01-02" },
      ],
    });
    await render(bulkItem, { episodes: bulkEpisodes, onBulkDownload });
    await flush();

    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".episode-bulk")];
    expect(buttons.map((button) => button.textContent?.trim())).toEqual(["Season 1", "Whole series"]);
    await click(buttons[0]!);
    await click(buttons[1]!);

    const media = {
      id: "tt9", metaType: "series", poster: "/poster.jpg", background: "/wide.jpg",
      gallery: [
        { url: "/poster.jpg", kind: "poster" },
        { url: "/wide.jpg", kind: "background" },
        { url: "/one.jpg", kind: "still" },
      ],
    };
    expect(onBulkDownload).toHaveBeenNthCalledWith(1, {
      scope: "season", season: 1, title: "The Show", media,
      episodes: [
        { id: "tt9:1:1", season: 1, episode: 1, title: "First" },
        { id: "tt9:1:2", season: 1, episode: 2, title: "Second", released: "2026-01-02" },
      ],
    });
    expect(onBulkDownload).toHaveBeenNthCalledWith(2, expect.objectContaining({ scope: "series", title: "The Show", media }));
  });

  it("offers no bulk download without the app's handler", async () => {
    identityHandler = () => json(identity({ kind: "series", bound: { type: "series", id: "tt9", name: "The Show" } }));
    meta = () => json({ id: "tt9", type: "series", name: "Catalogue Show", videos: [{ id: "tt9:1:1", season: 1, episode: 1 }] });
    await render(bulkItem, { episodes: bulkEpisodes });
    expect(document.querySelector(".episode-bulk")).toBeNull();
  });

  it("offers no bulk download when the catalogue has no numbered video with an id", async () => {
    identityHandler = () => json(identity({ kind: "series", bound: { type: "series", id: "tt99", name: "The Show" } }));
    meta = () => json({
      id: "tt99", type: "series", name: "Catalogue Show",
      videos: [{ season: 1, episode: 1 }, { id: "tt99:1:2", season: 1 }],
    });
    await render(bulkItem, { episodes: bulkEpisodes, onBulkDownload: vi.fn() });
    await flush();
    expect(document.querySelector(".episode-bulk")).toBeNull();
  });

  it("offers no bulk download for a child, an unknown show or a film", async () => {
    const videos = [{ id: "tt9:1:1", season: 1, episode: 1 }];
    const remount = () => {
      act(() => root.unmount());
      root = createRoot(host);
    };
    identityHandler = () => json(identity({ kind: "series", bound: { type: "series", id: "tt9", name: "The Show" } }));
    meta = () => json({ id: "tt9", type: "series", name: "The Show", videos });
    await render(bulkItem, { episodes: bulkEpisodes, onBulkDownload: vi.fn() }, true);
    expect(document.querySelector(".episode-bulk")).toBeNull();

    remount();
    identityHandler = () => json(identity());
    meta = () => json({ id: "tt9", type: "series", name: "The Show", videos });
    await render(bulkItem, { episodes: bulkEpisodes, onBulkDownload: vi.fn() });
    expect(document.querySelector(".episode-bulk")).toBeNull();

    remount();
    identityHandler = () => json(identity({ bound: { type: "movie", id: "tt1", name: "Heat" } }));
    meta = () => json({ id: "tt1", type: "movie", name: "Heat" });
    await render(bulkItem, { episodes: bulkEpisodes, onBulkDownload: vi.fn() });
    expect(document.querySelector(".episode-bulk")).toBeNull();
  });

  it("keeps file management reachable from a movie folder detail", async () => {
    const onOpenFolder = vi.fn();
    await render({ kind: "folder", path: "Movie", name: "Movie", fileCount: 2, size: 100 }, { onOpenFolder });
    const open = host.querySelector<HTMLButtonElement>('button[aria-label="Open folder"]');
    expect(open).toBeDefined();
    await click(open!);
    expect(onOpenFolder).toHaveBeenCalledOnce();
  });

  it("offers the device action for a movie folder's own copy, not only for a detail that is one file", async () => {
    // The folder stands for the title, and the row on screen is the file: that is the row the
    // device action takes, exactly as it does in a detail opened on the file itself.
    copies = () => json([copy("Films/Heat.mkv", "Heat.mkv", 2_000_000_000)]);
    identityHandler = () => json(identity({ file: false, kind: "movie", bound: { type: "movie", id: "tt1", name: "Heat" } }));
    const onDownloadToDevice = vi.fn();
    await render({ kind: "folder", path: "Films/Heat", name: "Heat", fileCount: 1, size: 2_000_000_000 }, { onDownloadToDevice });
    const device = [...host.querySelectorAll<HTMLButtonElement>(".library-detail-actions button")]
      .find((button) => button.getAttribute("aria-label") === "Save to this device");
    expect(device).toBeDefined();
    await click(device!);
    expect(onDownloadToDevice).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Films/Heat.mkv" }));
  });

  it("toggles the clicked file's favorite and clears its saved position", async () => {
    progressOf = (url) => json(savedEntry(progressKey(url), 10, 100));
    const { onToggleFavorite, props } = await render(file(), { favorite: true, progress: { position: 10, duration: 100 } });
    await click(host.querySelector('.detail-secondary button[aria-label="Remove from favorites"]'));
    expect(onToggleFavorite).toHaveBeenCalledWith(false);
    expect(props.onResetProgress).not.toHaveBeenCalled();
    await click(host.querySelector('.library-detail-progress button[aria-label="Forget progress"]'));
    expect(props.onResetProgress).toHaveBeenCalledWith("Films/Heat.mkv");
  });

  it("keeps the favorite control pressed and shows no position controls when nothing is saved", async () => {
    await render(file(), { favorite: true });
    const favorite = host.querySelector('.detail-secondary button[aria-label="Remove from favorites"]');
    expect(favorite?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector(".library-detail-progress")).toBeNull();
  });

  it("uses the existing preview for an unmatched file without requesting catalogue metadata", async () => {
    identityHandler = () => json(identity());
    await render(file({ poster: "/existing-preview.jpg" }));
    await flush();
    expect(host.querySelector<HTMLElement>(".library-title-detail>.detail-backdrop>i:last-child")!.style.backgroundImage).toContain("/existing-preview.jpg");
    expect(calls.meta).toHaveLength(0);
  });

  it("asks the catalogue with the identity the source lookup already found, and never stretches the poster", async () => {
    identityHandler = () => json(identity({ bound: { type: "movie", id: "tt1", name: "Heat" } }));
    copies = () => json([copy("Films/Heat.mkv", "Heat.mkv", 2_000_000_000)]);
    // A browser swaps the backdrop only once the better picture has loaded; this one loads at once.
    vi.stubGlobal("Image", class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_url: string) { setTimeout(() => this.onload?.(), 0); }
    });
    const onGallery = vi.fn();
    await render(file({ poster: "/poster.jpg" }), { onGallery });
    expect(calls.identity).toHaveLength(1);
    await flush();
    expect(calls.meta.map((url) => url.pathname)).toEqual(["/api/meta/movie/tt1"]);
    await flush();
    // The file has no wide artwork, so the catalogue backdrop stands in; the poster stays in the
    // corner and is never stretched across the surface.
    const surface = host.querySelector<HTMLElement>(".library-title-detail>.detail-backdrop>i:last-child")!;
    expect(surface.style.backgroundImage).toContain("/catalogue-backdrop.jpg");
    expect(surface.style.backgroundImage).not.toContain("/poster.jpg");
    expect(host.querySelector<HTMLElement>(".hero.library-detail-hero")!.style.backgroundImage).toBe("");
    expect(host.querySelector(".gallery-open img")?.getAttribute("src")).toBe("/poster.jpg");
  });
});

describe("LocalLibraryDetail gallery", () => {
  it("hands the file's own pictures and the catalogue's to the app, poster first", async () => {
    const onGallery = vi.fn();
    const stills = Array.from({ length: 20 }, (_, index) => `/still-${index}.jpg`);
    meta = () => json({ id: "x", type: "movie", name: "Heat", background: "/catalogue-backdrop.jpg", screenshots: stills });
    identityHandler = () => json(identity({ bound: { type: "movie", id: "tt1", name: "Heat" } }));
    await render(file({ poster: "/poster.jpg", wide: "/wide.jpg" }), { onGallery });
    const corner = host.querySelector(".gallery-open")!;
    expect(corner.querySelector("img")?.getAttribute("src")).toBe("/poster.jpg");
    // The file's poster and wide artwork lead, then the catalogue's pictures.
    await click(corner);
    const [images] = onGallery.mock.calls[0]!;
    expect(images[0].url).toBe("/poster.jpg");
    expect(images[1].url).toBe("/wide.jpg");
    expect(images[2].url).toBe("/catalogue-backdrop.jpg");
    expect(images).toHaveLength(18);
    expect(new Set(images.map((image: { url: string }) => image.url)).size).toBe(18);
  });

  it("counts the saved pictures and the catalogue's stills in the corner before it is clicked", async () => {
    const onGallery = vi.fn();
    identityHandler = () => json(identity({ bound: { type: "movie", id: "tt1", name: "Heat" } }));
    gallery = () => json({ images: [{ url: "/saved-fanart.jpg", kind: "background", shape: "wide" }] });
    catalogueGallery = () => json({ images: [
      { url: "/poster.jpg", kind: "poster", shape: "poster" },
      { url: "/still-1.jpg", kind: "still", shape: "wide" },
    ] });
    await render(file({ poster: "/poster.jpg" }), { onGallery });
    await flush();
    expect(calls.gallery.map((url) => url.searchParams.get("path"))).toEqual(["Films/Heat.mkv"]);
    expect(calls.catalogueGallery.map((url) => url.pathname)).toEqual(["/api/meta/movie/tt1"]);
    // The poster, the catalogue backdrop, the saved fanart and one still; the repeated poster once.
    expect(host.querySelector(".gallery-open span")!.textContent).toContain("4");
    await click(host.querySelector(".gallery-open"));
    expect(onGallery.mock.calls[0]![0].map((image: { url: string }) => image.url))
      .toEqual(["/poster.jpg", "/catalogue-backdrop.jpg", "/saved-fanart.jpg", "/still-1.jpg"]);
  });

  it("falls back to the catalogue's backdrop when the file has no wide artwork", async () => {
    const onGallery = vi.fn();
    identityHandler = () => json(identity({ bound: { type: "movie", id: "tt1", name: "Heat" } }));
    await render(file({ wide: "/wide.jpg" }), { onGallery });
    await click(host.querySelector(".gallery-open"));
    const [images] = onGallery.mock.calls[0]!;
    expect(images.map((image: { url: string }) => image.url)).toContain("/wide.jpg");
    expect(images.map((image: { url: string }) => image.url)).toContain("/catalogue-backdrop.jpg");
  });
});

describe("LocalLibraryDetail watch state", () => {
  it("shows a supplied watched toggle without a saved position", async () => {
    const onToggle = vi.fn().mockResolvedValue(undefined);
    await render(file(), {
      onToggleWatched: vi.fn(),
      watchState: { watched: true, onToggle },
    });

    const toggle = host.querySelector<HTMLButtonElement>(".library-detail-actions button[aria-label=\"Mark unwatched\"]");
    expect(toggle).not.toBeNull();
    expect(toggle!.getAttribute("aria-pressed")).toBe("true");
    await click(toggle);
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("keeps the position-only action when no watch state is supplied", async () => {
    identityHandler = () => json(identity({ file: false, kind: "movie", bound: { type: "movie", id: "tt1", name: "Heat" } }));
    copies = () => json([copy("Heat/Heat.mkv", "Heat.mkv", 2_000_000_000)]);
    progressOf = (url) => json(savedEntry(progressKey(url), 120, 3600));
    const onToggleWatched = vi.fn();
    await render(folder(), {
      onToggleWatched,
      watchState: undefined,
    });
    await flush();

    const toggle = host.querySelector<HTMLButtonElement>(".library-detail-actions button[aria-label=\"Mark watched\"]");
    expect(toggle).not.toBeNull();
    expect(toggle!.disabled).toBe(false);
    await click(toggle);
    expect(onToggleWatched).toHaveBeenCalledWith("Heat/Heat.mkv");
  });

  it("lets LocalLibraryDetail mark a standalone bound film watched itself", async () => {
    watchedReply = () => json({ enabled: true, type: "movie", id: "local:Films/Heat.mkv", watched: false, plays: 0 });
    watchedPostReply = () => json({ enabled: true, type: "movie", id: "local:Films/Heat.mkv", watched: true, plays: 1 });
    await render(file());

    const toggle = host.querySelector<HTMLButtonElement>(".library-detail-actions button[aria-label=\"Mark watched\"]");
    expect(toggle).not.toBeNull();
    await click(toggle);
    expect(watchedPosts).toContainEqual({
      type: "movie",
      id: "local:Films/Heat.mkv",
      scope: "title",
      watched: true,
    });
    expect(host.querySelector(".library-detail-actions button[aria-label=\"Mark unwatched\"]")).not.toBeNull();
  });

  it("marks an episode file opened on its own under its folder's series", async () => {
    const asked: string[] = [];
    watchedReply = (url) => {
      asked.push(new URL(String(url), "http://x").pathname);
      return json({ enabled: true, type: "series", id: "local:Show/Show S01E02.mkv", episodes: [] });
    };
    watchedPostReply = () => json({
      enabled: true, type: "series", id: "local:Show/Show S01E02.mkv",
      episodes: [{ season: 1, episode: 2, watched: true, plays: 1, source: "row" }],
    });
    await render(file({ path: "Show/Show S01E02.mkv", label: "Show S01E02.mkv", season: 1, episode: 2 }));

    expect(asked).toContain(`/api/watched/title/series/${encodeURIComponent("local:Show/Show S01E02.mkv")}`);
    const toggle = host.querySelector<HTMLButtonElement>(".library-detail-actions button[aria-label=\"Mark watched\"]");
    expect(toggle).not.toBeNull();
    await click(toggle);
    expect(watchedPosts).toContainEqual({
      type: "series",
      id: "local:Show/Show S01E02.mkv",
      scope: "episode",
      season: 1,
      episode: 2,
      watched: true,
      episodes: [{ season: 1, episode: 2 }],
    });
    expect(host.querySelector(".library-detail-actions button[aria-label=\"Mark unwatched\"]")).not.toBeNull();
  });

  it("keeps the watched toggle disabled until the history answers, never the position-only action", async () => {
    let answer!: (response: Response) => void;
    watchedReply = () => new Promise<Response>((done) => { answer = done; });
    const onToggleWatched = vi.fn();
    progressOf = () => json({ key: "file:Films/Heat.mkv", position: 40, duration: 100, updatedAt: "2026-01-01" });
    await render(file(), { onToggleWatched, progress: { position: 40, duration: 100 } });

    const pending = host.querySelector<HTMLButtonElement>(".library-detail-actions button[aria-label=\"Mark watched\"]");
    expect(pending?.disabled).toBe(true);
    await click(pending);
    expect(onToggleWatched).not.toHaveBeenCalled();

    await act(async () => { answer(json({ enabled: true, type: "movie", id: "local:Films/Heat.mkv", watched: false, plays: 0 })); });
    await flush();
    expect(host.querySelector<HTMLButtonElement>(".library-detail-actions button[aria-label=\"Mark watched\"]")?.disabled).toBe(false);
  });

  it("reads the watched state again when a play hands the detail back", async () => {
    let reads = 0;
    watchedReply = () => { reads += 1; return json({ enabled: true, type: "movie", id: "local:Films/Heat.mkv", watched: reads > 1, plays: reads > 1 ? 1 : 0 }); };
    const { props } = await render(file(), { progressRevision: 0 });
    expect(host.querySelector(".library-detail-actions button[aria-label=\"Mark watched\"]")).not.toBeNull();

    await act(async () => { root.render(<ChildModeProvider child={false} catalogue={false}><LocalLibraryDetail {...props} progressRevision={1}/></ChildModeProvider>); });
    await flush();
    expect(reads).toBe(2);
    expect(host.querySelector(".library-detail-actions button[aria-label=\"Mark unwatched\"]")).not.toBeNull();
  });

  it("shows a refused mark's notice only on the title it was for", async () => {
    let refuse!: () => void;
    watchedReply = (url) => json({ enabled: true, type: "movie", id: decodeURIComponent(url.pathname.split("/").pop()!), watched: false, plays: 0 });
    watchedPostReply = () => new Promise<Response>((done) => { refuse = () => done(json({ error: "no", messageKey: "err.invalidRequest" }, 400)); });
    const { props } = await render(file());
    await click(host.querySelector(".library-detail-actions button[aria-label=\"Mark watched\"]"));

    const other = file({ path: "Films/Ronin.mkv", label: "Ronin.mkv" });
    await act(async () => { root.render(<ChildModeProvider child={false} catalogue={false}><LocalLibraryDetail {...props} item={other}/></ChildModeProvider>); });
    await flush();
    await act(async () => { refuse(); });
    await flush();
    expect(host.querySelector("[role=alert]")).toBeNull();
  });

  it("draws series checks and sends numbered episodes from the menu and the hero", async () => {
    watchedReply = () => json({
      enabled: true,
      type: "series",
      id: "local:Films/Show",
      episodes: [
        { season: 1, episode: 1, watched: true, plays: 1, source: "row" },
        { season: 1, episode: 2, watched: false, plays: 0, source: "row" },
      ],
    });
    watchedPostReply = watchedReply;
    await act(async () => {
      root.render(<ChildModeProvider child={false} catalogue={false}><LocalSeriesWatchedHarness/></ChildModeProvider>);
    });
    await flush();

    const episodeRows = [...host.querySelectorAll<HTMLButtonElement>(".episode-list button")];
    expect(episodeRows[0]!.querySelector(".episode-watched")).not.toBeNull();
    expect(episodeRows[1]!.querySelector(".episode-watched")).toBeNull();

    await click(host.querySelector(".episode-watched-menu"));
    const season = [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
      .find((button) => button.textContent === t("episodes.markSeasonWatched", { season: 1 }));
    await click(season ?? null);
    expect(watchedPosts.at(-1)).toEqual({
      type: "series",
      id: "local:Films/Show",
      scope: "season",
      season: 1,
      watched: true,
      episodes: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }],
    });

    await click(host.querySelector('.library-detail-actions button[aria-label="Mark unwatched"]'));
    expect(watchedPosts.at(-1)).toEqual({
      type: "series",
      id: "local:Films/Show",
      scope: "episode",
      season: 1,
      episode: 1,
      watched: false,
      episodes: [{ season: 1, episode: 1 }, { season: 1, episode: 2 }],
    });
  });
});

describe("LocalLibraryDetail saved position", () => {
  const twoVersions = () => [copy("Heat/Heat.mkv", "Heat.mkv", 2_000_000_000), copy("Heat/Heat.1080p.mkv", "Heat.1080p.mkv", 6_000_000_000)];
  const boundMovie = () => json(identity({ file: false, kind: "movie", bound: { type: "movie", id: "tt1", name: "Heat" } }));
  const savedText = () => host.querySelector(".library-detail-progress span")!.textContent;

  it("reads the selected version's own key and shows it without sweeping the versions", async () => {
    identityHandler = boundMovie;
    copies = () => json(twoVersions());
    progressOf = (url) => {
      const key = progressKey(url);
      return json(key.endsWith("Heat.1080p.mkv") ? savedEntry(key, 300, 3600) : savedEntry(key, 60, 3600));
    };
    await render(folder());
    await flush();
    expect(calls.progress.map(progressKey)).toEqual(["file:Heat/Heat.1080p.mkv"]);
    expect(savedText()).toBe("5:00 of 1:00:00");
    await openPicker();
    await click(rows()[1]!);
    await flush();
    expect(calls.progress.map(progressKey)).toEqual(["file:Heat/Heat.1080p.mkv", "file:Heat/Heat.mkv"]);
    expect(savedText()).toBe("1:00 of 1:00:00");
  });

  it("shows the clicked file's passed position until the authoritative read answers", async () => {
    const held = deferred<Response>();
    progressOf = () => held.promise;
    const props = { item: file(), favorite: false, onPlay: vi.fn(), onToggleFavorite: vi.fn(), onResetProgress: vi.fn(), uiLanguage: "en", secureMode: true, onTrailer: vi.fn(), progress: { position: 42, duration: 600 } };
    await act(async () => { root.render(<LocalLibraryDetail {...props}/>); });
    await flush();
    expect(savedText()).toBe("0:42 of 10:00");
    await act(async () => { held.resolve(json(savedEntry("file:Films/Heat.mkv", 90, 600))); });
    await flush();
    expect(savedText()).toBe("1:30 of 10:00");
  });

  it("opens on the source the stored record names rather than on the largest version", async () => {
    identityHandler = boundMovie;
    const smaller = { ...copy("Heat/Heat.mkv", "Heat.mkv", 2_000_000_000), stableKey: `f:${"a".repeat(24)}` };
    const largest = { ...copy("Heat/Heat.1080p.mkv", "Heat.1080p.mkv", 6_000_000_000), stableKey: `f:${"b".repeat(24)}` };
    copies = () => json([smaller, largest]);
    // The record the selected row is read through names the smaller copy: that is the source the
    // title was last played from, so the detail opens on it instead of on its own default.
    progressOf = (url) => json({ ...savedEntry(progressKey(url), 600, 3600), stableKey: smaller.stableKey });
    const { onPlay } = await render(folder());
    await click(host.querySelector(".library-detail-play button.primary"));
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Heat/Heat.mkv" }), undefined, expect.anything());
  });

  it("drops a saved position that lands after the viewer left the file", async () => {
    const held = deferred<Response>();
    progressOf = (url) => progressKey(url).includes("A.mkv") ? held.promise : json(savedEntry(progressKey(url), 60, 600));
    const { props } = await render(file({ path: "A.mkv", label: "A.mkv" }));
    await act(async () => { root.render(<LocalLibraryDetail {...props} item={file({ path: "B.mkv", label: "B.mkv" })}/>); });
    await flush();
    expect(savedText()).toBe("1:00 of 10:00");
    await act(async () => { held.resolve(json(savedEntry("file:A.mkv", 9999, 600))); });
    await flush();
    expect(savedText()).toBe("1:00 of 10:00");
  });

  it("clears the selected file's key, never the clicked folder's path", async () => {
    identityHandler = boundMovie;
    copies = () => json(twoVersions());
    progressOf = (url) => json(savedEntry(progressKey(url), 120, 3600));
    const onResetProgress = vi.fn().mockResolvedValue(true);
    await render(folder(), { onResetProgress });
    await flush();
    await click(host.querySelector('.library-detail-progress button[aria-label="Forget progress"]'));
    expect(onResetProgress).toHaveBeenCalledWith("Heat/Heat.1080p.mkv");
    expect(onResetProgress).not.toHaveBeenCalledWith("Heat");
    expect(host.querySelector(".library-detail-progress")).toBeNull();
  });

  it("keeps the position when the clear fails and leaves the favorite alone", async () => {
    progressOf = (url) => json(savedEntry(progressKey(url), 120, 3600));
    const onResetProgress = vi.fn().mockResolvedValue(false);
    const { onToggleFavorite } = await render(file(), { progress: { position: 120, duration: 3600 }, onResetProgress });
    await flush();
    await click(host.querySelector('.library-detail-progress button[aria-label="Forget progress"]'));
    expect(host.querySelector(".library-detail-progress")).not.toBeNull();
    expect(onToggleFavorite).not.toHaveBeenCalled();
  });

  it("refreshes the same source after returning from playback", async () => {
    let position = 120;
    progressOf = (url) => json(savedEntry(progressKey(url), position, 3600));
    const { props } = await render(file());
    await flush();
    expect(savedText()).toBe("2:00 of 1:00:00");
    position = 240;
    await act(async () => root.render(<LocalLibraryDetail {...props} progressRevision={1}/>));
    await flush();
    expect(savedText()).toBe("4:00 of 1:00:00");
  });

  it("does not overwrite another selected version after a slow clear", async () => {
    identityHandler = boundMovie;
    copies = () => json(twoVersions());
    progressOf = (url) => json(savedEntry(progressKey(url), 120, 3600));
    const held = deferred<boolean>();
    await render(folder(), { onResetProgress: () => held.promise });
    await flush();
    await click(host.querySelector('.library-detail-progress button[aria-label="Forget progress"]'));
    await openPicker();
    await click(rows()[1]!);
    await flush();
    await act(async () => { held.resolve(true); });
    expect(savedText()).toBe("2:00 of 1:00:00");
  });

  it("starts over from the beginning without clearing the saved position", async () => {
    progressOf = (url) => json(savedEntry(progressKey(url), 120, 3600));
    const { onPlay, props } = await render(file(), { progress: { position: 120, duration: 3600 } });
    await flush();
    const startOver = host.querySelector<HTMLButtonElement>('.library-detail-actions button[aria-label="Play from the start"]');
    await click(startOver!);
    expect(onPlay.mock.calls.at(-1)![1]).toBe(true);
    expect(props.onResetProgress).not.toHaveBeenCalled();
  });
});

describe("LocalLibraryDetail with a film that comes or goes while it opens", () => {
  let kept: boolean;
  let asked: string[];
  let stop = () => undefined as void;
  const say = (here: boolean) => act(async () => {
    kept = here;
    window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: here ? [{ id: "a", path: "Films/Heat.mkv", name: "Heat", state: "ready", received: 1 }] : [] }));
  });
  beforeEach(() => {
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
    asked = [];
    Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: {
      stremioOffline: { postMessage: () => undefined },
      stremioPocket: { postMessage: async (message: unknown) => (asked.push(decodeURIComponent(JSON.stringify(message))), /identity/.test(asked.at(-1)!))
        ? { status: 200, body: JSON.stringify(identity({ bound: { type: "movie", id: "tt1", name: "Heat" } })) } : kept
        ? { status: 200, body: JSON.stringify({ sourceId: `${DEVICE_ROOT}/a`, kind: "library", playable: true, behaviorHints: { filename: "Heat.mkv" } }) } : { status: 404 } },
    } } });
    stop = listenToPocket();
    source = () => json({ error: "away" }, 503);
  });
  afterEach(() => { stop(); Reflect.deleteProperty(window, "webkit"); });
  const play = () => host.querySelector<HTMLButtonElement>(".library-detail-actions button")!;

  it("offers the film that came while the server was still being asked", async () => {
    await say(false);
    const answer = deferred<Response>();
    identityHandler = () => answer.promise;
    await render(file());
    await say(true);
    await act(async () => { answer.resolve(json(identity())); });
    await flush();
    expect(play().disabled).toBe(false);
  });

  it("asks which title a file of the device's own library is, by a path marked once", async () => {
    await say(true);
    await render(file({ path: `${DEVICE_ROOT}/Films/Heat.mkv` }));
    await flush();
    expect(asked.some((message) => message.includes("identity"))).toBe(true);
    expect(asked.filter((message) => message.split(DEVICE_ROOT).length > 2)).toEqual([]);
  });

  it("puts a star, a status and a rating of a title in the device where the server keeps them", async () => {
    await say(true);
    const toggle = vi.fn();
    const deviceFavorite = vi.fn(() => ({ on: false, toggle }));
    const requests: string[] = [];
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => { requests.push(decodeURIComponent(String(input))); return inner(input, init); }));
    await render(file({ path: `${DEVICE_ROOT}/Films/Heat.mkv` }), { deviceFavorite });
    await flush();
    expect(deviceFavorite).toHaveBeenLastCalledWith(expect.objectContaining({ type: "movie", id: "tt1", name: "Heat" }));
    await act(async () => { [...host.querySelectorAll("button")].find((button) => /favorite/i.test(button.getAttribute("aria-label") ?? ""))!.click(); });
    expect(toggle).toHaveBeenCalledTimes(1);
    const kept = requests.filter((url) => /title-(status|rating)/.test(url));
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.filter((url) => !/\/tt1$/.test(url))).toEqual([]);
  });

  it("offers neither a star nor a rating while no server could keep them", async () => {
    await say(true);
    const offered = () => [...host.querySelectorAll("button")].map((button) => button.getAttribute("aria-label") ?? "")
      .filter((label) => /favorite|rating/i.test(label));
    await render(file());
    await flush();
    expect(offered().length).toBeGreaterThan(0);
    await act(async () => { root.render(null); });
    vi.stubGlobal("location", { protocol: "pocket:", origin: "pocket://phone", href: "pocket://phone/", pathname: "/", search: "", hash: "" });
    await render(file());
    await flush();
    expect(offered()).toEqual([]);
  });

  it("does not offer the film that went meanwhile", async () => {
    await say(true);
    const answer = deferred<Response>();
    identityHandler = () => answer.promise;
    await render(file());
    await say(false);
    await act(async () => { answer.resolve(json(identity())); });
    await flush();
    expect(play().disabled).toBe(true);
  });
});

describe("LocalLibraryDetail extra sources", () => {
  const boundMovie = () => json(identity({ file: false, kind: "movie", bound: { type: "movie", id: "tt1", name: "Heat" } }));
  const addonRow = (sourceId: string, name: string): Stream =>
    ({ sourceId, kind: "remote", playable: true, name, addonKey: "torrentio", addonName: "Torrentio" });
  const otherCopy = (libraryId: string, itemId: string): Stream => ({
    sourceId: `src-${libraryId}`, kind: "remote", playable: true, name: "Other copy", provider: "jellyfin",
    remoteItem: { libraryId, itemId, mediaSourceId: "msX", progressKey: "k" },
    capabilities: { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: true, downloadToDevice: false },
  });
  const remoteLibrary = (id: string, name: string) => ({
    id, connectionId: "c", remoteId: id, name, type: "mixed" as const, enabled: true, order: 0,
    showOnHome: false, showInContinueWatching: false, provider: "jellyfin" as const,
    capabilities: { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false },
  });
  const oneNative = () => json([copy("Heat/Heat.mkv", "Heat.mkv", 2_000_000_000)]);

  it("reads the tracks of a picked addon source, never of the library's own copy", async () => {
    identityHandler = boundMovie;
    copies = oneNative;
    providers = () => json([{ key: "torrentio", name: "Torrentio" }]);
    addonStreams = () => json([addonRow("addon-1", "Torrentio 4K")]);
    await render(folder());
    await flush();
    expect(calls.inspect).toEqual([]);
    await openPicker();
    await click(rows().find((row) => row.textContent?.includes("Torrentio 4K")) ?? null);
    await flush();
    expect(calls.inspect).toEqual(["addon-1"]);
  });

  it("asks nothing until the chooser opens, then reads the addons and the other libraries at once", async () => {
    identityHandler = boundMovie;
    copies = oneNative;
    providers = () => json([{ key: "torrentio", name: "Torrentio" }]);
    addonStreams = () => json([addonRow("addon-1", "Torrentio 4K")]);
    remoteLibraries = () => json({ libraries: [remoteLibrary("rlib_b", "Second")] });
    remoteMatches = () => json({ streams: [otherCopy("rlib_b", "9")] });
    await render(folder());
    expect(calls.providers).toHaveLength(0);
    expect(calls.addon).toHaveLength(0);
    expect(calls.libraries).toHaveLength(0);
    expect(calls.remote).toHaveLength(0);
    await openPicker();
    expect(calls.providers.map((url) => url.pathname)).toEqual(["/api/stream-sources/movie/tt1"]);
    expect(calls.addon.map((url) => url.searchParams.get("addon"))).toEqual(["torrentio"]);
    expect(calls.libraries).toHaveLength(1);
    expect(calls.remote.map((url) => url.pathname)).toEqual(["/api/remote-libraries/rlib_b/streams/movie/tt1"]);
    expect(rows()).toHaveLength(3);
    // The library's own copies lead, then the other libraries, then the addon answers.
    expect(rows()[1]!.textContent).toContain("Other copy");
    expect(rows()[2]!.textContent).toContain("Torrentio 4K");
    // The viewer's own copies are the detail's own rows already: no second read of them.
    expect(calls.localStreams).toHaveLength(1);
  });

  it("keeps an unbound file's own source, with no chooser and no catalogue request", async () => {
    const { onPlay } = await render(file());
    expect(host.querySelector(".split-button-toggle")).toBeNull();
    await click(host.querySelector(".library-detail-play button.primary"));
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Films/Heat.mkv" }), undefined, null);
    expect(calls.providers).toHaveLength(0);
    expect(calls.addon).toHaveLength(0);
    expect(calls.remote).toHaveLength(0);
  });

  it("asks an episode about its parent series with its own numbering", async () => {
    identityHandler = () => json(identity({ path: "Show/S01E02.mkv", kind: "series", bound: { type: "series", id: "tt9", name: "Show" }, parsed: { title: "Show", query: "Show", season: 1, episode: 2 } }));
    copies = () => json([]);
    const { onPlay } = await render(file({ path: "Show/S01E02.mkv", label: "S01E02.mkv", season: 1, episode: 2 }));
    await openPicker();
    expect(calls.providers.map((url) => url.pathname)).toEqual(["/api/stream-sources/series/tt9%3A1%3A2"]);
    expect(calls.localStreams.map((url) => url.pathname)).toEqual(["/api/local-streams/series/tt9%3A1%3A2"]);
    // The detail already knows which episode the file holds, so the player is handed the identity
    // rather than resolving the file a second time.
    await click(host.querySelector(".library-detail-play button.primary"));
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ localPath: "Show/S01E02.mkv" }), undefined, { type: "series", id: "tt9:1:2" });
  });

  it("hands an addon row to the alternative playback with the title's own catalogue key", async () => {
    identityHandler = boundMovie;
    copies = oneNative;
    providers = () => json([{ key: "torrentio", name: "Torrentio" }]);
    addonStreams = () => json([addonRow("addon-1", "Torrentio 4K")]);
    const onPlayAlternative = vi.fn();
    const { onPlay } = await render(folder(), { onPlayAlternative });
    await openPicker();
    await click(rows().find((row) => row.textContent?.includes("Torrentio"))!);
    await flush();
    await click(host.querySelector(".library-detail-play button.primary"));
    expect(onPlay).not.toHaveBeenCalled();
    expect(onPlayAlternative).toHaveBeenCalledWith(expect.objectContaining({
      stream: expect.objectContaining({ sourceId: "addon-1" }),
      catalogue: { type: "movie", id: "tt1" },
      media: expect.objectContaining({ kind: "movie", id: "tt1", metaType: "movie" }),
      kind: "movie",
    }));
  });

  it("hands another library's copy on as that copy, with the title's own subject", async () => {
    identityHandler = boundMovie;
    copies = oneNative;
    remoteLibraries = () => json({ libraries: [remoteLibrary("rlib_b", "Second")] });
    remoteMatches = () => json({ streams: [otherCopy("rlib_b", "9")] });
    const onPlayAlternative = vi.fn();
    const onSaveAlternative = vi.fn();
    const { onPlay } = await render(folder(), { onPlayAlternative, onSaveAlternative });
    await openPicker();
    await click(rows().find((row) => row.textContent?.includes("Other copy"))!);
    await flush();
    await click(host.querySelector(".library-detail-play button.primary"));
    expect(onPlay).not.toHaveBeenCalled();
    expect(onPlayAlternative).toHaveBeenCalledWith(expect.objectContaining({
      stream: expect.objectContaining({ sourceId: "src-rlib_b", remoteItem: expect.objectContaining({ libraryId: "rlib_b", itemId: "9", mediaSourceId: "msX" }) }),
      media: expect.objectContaining({ kind: "movie", id: "tt1", metaType: "movie" }),
      kind: "movie",
    }));
    // The copy the viewer proved may be copied is offered the action, and it queues that exact copy.
    const save = () => [...host.querySelectorAll<HTMLButtonElement>(".library-detail-actions button")].find((button) => button.textContent?.includes("To library"))!;
    expect(save().disabled).toBe(false);
    await click(save());
    expect(onSaveAlternative).toHaveBeenCalledWith(expect.objectContaining({
      stream: expect.objectContaining({ sourceId: "src-rlib_b" }),
      media: expect.objectContaining({ kind: "movie", id: "tt1", metaType: "movie" }),
      kind: "movie",
    }));
  });

  it("offers nothing to queue for a copy the server never proved, and never for its own file", async () => {
    identityHandler = boundMovie;
    copies = oneNative;
    remoteLibraries = () => json({ libraries: [remoteLibrary("rlib_b", "Second")] });
    remoteMatches = () => json({ streams: [otherCopy("rlib_b", "9")] });
    // The server reports no native download right for this source: the action is not offered.
    const refused: Stream = { ...otherCopy("rlib_b", "9"), capabilities: { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false } };
    remoteMatches = () => json({ streams: [refused] });
    const onSaveAlternative = vi.fn();
    await render(folder(), { onSaveAlternative });
    const save = () => [...host.querySelectorAll<HTMLButtonElement>(".library-detail-actions button")].find((button) => button.textContent?.includes("To library"))!;
    expect(save().disabled).toBe(true);
    await openPicker();
    await click(rows().find((row) => row.textContent?.includes("Other copy"))!);
    await flush();
    expect(save().disabled).toBe(true);
    await click(save());
    expect(onSaveAlternative).not.toHaveBeenCalled();
  });

  it("offers a copy of an addon row, and never one of the library's own file", async () => {
    identityHandler = boundMovie;
    copies = oneNative;
    providers = () => json([{ key: "torrentio", name: "Torrentio" }]);
    addonStreams = () => json([addonRow("addon-1", "Torrentio 4K")]);
    const onSaveAlternative = vi.fn();
    await render(folder(), { onSaveAlternative });
    const save = () => [...host.querySelectorAll<HTMLButtonElement>(".library-detail-actions button")].find((button) => button.textContent?.includes("To library"))!;
    // The library's own file is never offered a copy of itself.
    expect(save().disabled).toBe(true);
    await openPicker();
    await click(rows().find((row) => row.textContent?.includes("Torrentio"))!);
    await flush();
    expect(save().disabled).toBe(false);
    await click(save());
    expect(onSaveAlternative).toHaveBeenCalledWith(expect.objectContaining({
      stream: expect.objectContaining({ sourceId: "addon-1" }),
      media: expect.objectContaining({ kind: "movie", id: "tt1" }),
    }));
  });

  it("opens the rules route from the save arrow when the title has a catalogue id", async () => {
    identityHandler = boundMovie;
    copies = oneNative;
    providers = () => json([{ key: "torrentio", name: "Torrentio" }]);
    addonStreams = () => json([addonRow("addon-1", "Torrentio 4K")]);
    const onSaveAlternative = vi.fn();
    await render(folder(), { onSaveAlternative });
    await openPicker();
    await click(rows().find((row) => row.textContent?.includes("Torrentio"))!);
    await click(host.querySelector(".library-detail-save .split-button-toggle"));
    expect(onSaveAlternative).toHaveBeenCalledWith(expect.objectContaining({
      stream: expect.objectContaining({ sourceId: "addon-1" }),
      catalogueDetail: { type: "movie", id: "tt1", name: "Heat" },
    }));
  });

  it("names the selected episode's exact video for the rules route", async () => {
    identityHandler = () => json(identity({
      path: "Show/S01E02.mkv", kind: "series", bound: { type: "series", id: "tt9", name: "Show" },
      parsed: { title: "Show", query: "Show", season: 1, episode: 2 },
    }));
    providers = () => json([{ key: "torrentio", name: "Torrentio" }]);
    addonStreams = () => json([addonRow("addon-1", "Torrentio 4K")]);
    const onSaveAlternative = vi.fn();
    await render(file({ path: "Show/S01E02.mkv", label: "S01E02.mkv", season: 1, episode: 2 }), { onSaveAlternative });
    await openPicker();
    await click(rows().find((row) => row.textContent?.includes("Torrentio"))!);
    await click(host.querySelector(".library-detail-save .split-button-toggle"));
    expect(onSaveAlternative).toHaveBeenCalledWith(expect.objectContaining({
      catalogueDetail: expect.objectContaining({
        type: "series", id: "tt9", season: 1, episode: 2, videoId: "tt9:1:2",
      }),
    }));
  });

  it("reads the title's row for another library's copy, falling back to that copy's own store", async () => {
    identityHandler = boundMovie;
    copies = oneNative;
    remoteLibraries = () => json({ libraries: [remoteLibrary("rlib_b", "Second")] });
    remoteMatches = () => json({ streams: [otherCopy("rlib_b", "9")] });
    // The copy's own store names the version its position belongs to; it is what the read falls
    // back to while the title itself holds no position yet.
    remoteState = (_url, init) => init?.method === "PATCH"
      ? json({ key: "k", position: 0, duration: 0, favorite: false, watched: false })
      : json({ key: "k", position: 600, duration: 3600, favorite: false, watched: false, mediaSourceId: "msX" });
    const onPlayAlternative = vi.fn();
    await render(folder(), { onPlayAlternative });
    // The detail's own row was read from the file store; selecting the copy reads the title's key.
    const ownReads = calls.progress.length;
    await openPicker();
    await click(rows().find((row) => row.textContent?.includes("Other copy"))!);
    await flush();
    expect(calls.remoteState.map((url) => url.pathname)).toEqual(["/api/remote-libraries/rlib_b/items/9/state"]);
    expect(host.querySelector(".library-detail-progress span")!.textContent).toBe("10:00 of 1:00:00");
    expect(calls.progress.slice(ownReads).map(progressKey)).toEqual(["movie:tt1"]);
    await click(host.querySelector(".library-detail-play button.primary"));
    expect(onPlayAlternative).toHaveBeenCalledWith(expect.objectContaining({ stream: expect.objectContaining({ sourceId: "src-rlib_b" }) }));
    await click(host.querySelector(".library-detail-progress button")!);
    await flush();
    // The clear forgets the title's row, and the copy's own row with it, or the fallback would
    // hand the dropped position straight back.
    expect(calls.progress.map(progressKey).at(-1)).toBe("movie:tt1");
    expect(calls.remoteWrites).toEqual([{ position: 0, duration: 0, mediaSourceId: "msX", final: true }]);
    expect(host.querySelector(".library-detail-progress")).toBeNull();
  });

  it("shows the cast and similar titles of a bound title and nothing for an unbound file", async () => {
    identityHandler = () => json(identity({ bound: { type: "movie", id: "tt1", name: "Heat" } }));
    extras = () => json({
      people: [{ name: "Michael Mann", role: "director" }, { name: "Al Pacino", role: "cast", character: "Vincent" }],
      related: [{ type: "movie", id: "tt2", name: "Collateral", year: "2004", poster: "/collateral.jpg", inLibrary: true }],
      ageRating: "R",
      originalTitle: "Heat",
      ratings: { imdb: "8.3", tmdb: 7.9, tmdbVotes: 21000 },
      source: "tmdb",
    });
    await render(file());
    await flush();
    expect(calls.extras.map((url) => url.pathname)).toEqual(["/api/meta/movie/tt1/extras"]);
    expect(calls.meta.map((url) => url.pathname)).toEqual(["/api/meta/movie/tt1"]);
    expect(host.querySelector(".library-detail-hero .meta-line .age-badge")).toBeNull();
    const ratings = host.querySelector(".detail-ratings")!;
    // The age rating sits in the top row, right after the kind, not among the scores.
    expect(ratings.querySelector(".age-badge")).toBeNull();
    expect(host.querySelector(".library-detail-chips .title-age .age-badge")!.textContent).toBe("R");
    expect(ratings.textContent).toContain("8.3");
    expect(ratings.querySelector(".tmdb")!.textContent).toBe("TMDB");
    expect(host.querySelector(".original-line")!.textContent).toContain("Heat");
    expect([...host.querySelectorAll(".person strong")].map((name) => name.textContent)).toEqual(["Michael Mann", "Al Pacino"]);
    expect(host.querySelector(".related .in-library")!.textContent).toBe("In a library");
  });

  const refusedFile = () => json({
    sourceId: "exact", kind: "library", playable: true, libraryName: "Films",
    behaviorHints: { filename: "Heat.mkv", videoSize: 2_000_000_000 },
    stableKey: `f:${"a".repeat(24)}`,
    rules: { balanced: { profileId: "balanced", status: "breaks" as const, reasons: ["size" as const], rank: [1, 2] } },
  });
  const until = async (ready: () => boolean) => {
    for (let attempt = 0; attempt < 12 && !ready(); attempt += 1) await flush();
  };

  it("opens on its own file even when the rule refuses it, and asks no other group", async () => {
    identityHandler = () => json(identity({ bound: { type: "movie", id: "tt1", name: "Heat" } }));
    source = refusedFile;
    copies = () => json([]);
    progressOf = () => json(null);
    await render(file(), { defaultSort: "rule:balanced" });
    await until(() => host.querySelector(".detail-tech")?.textContent?.includes("Heat.mkv") ?? false);
    expect(host.querySelector(".source-file")!.textContent).toBe("Heat.mkv");
    expect(host.querySelector(".detail-tech")!.textContent).not.toContain("you choose when you press Play");
    expect(calls.providers).toHaveLength(0);
    expect(calls.addon).toHaveLength(0);
    expect(calls.remote).toHaveLength(0);
    expect(document.querySelector(".library-source-card")).toBeNull();
  });
});

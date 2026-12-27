import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { App } from "./App";
import { ConfirmHost } from "./confirm-dialog";
import { setChildSession } from "./child-policy";
import { clearSeasonRatingsCache } from "./episode-ratings";
import { setLocale } from "./i18n";
import { clearTitleEnrichment } from "./title-enrichment";
import { clearTitleExtras } from "./title-extras";
import type { LibraryRight, Settings, SourceProfile } from "./types";
import { emptyViews } from "./views";

// Identifying and deleting from the detail of a title in the viewer's own library, against a small
// library that really changes: a binding is written, a queued job ends later and its files go.

const settings: Settings = {
  concurrentDownloads: 1, parallelPerProvider: 1, downloadSegments: 2,
  uiLanguage: "en", audioLanguage: "en", subtitleLanguage: "en", downloadTitleLanguage: "ui",
  mergeByName: true, streamSort: "rule:balanced", trackProgress: true, showResumeRow: true,
  upNextAt: "end", skipSegmentsAuto: false,
  libraryAutoScan: true, libraryScanPauseOnDownload: false, secureMode: true, addonRefreshHours: 24,
  tileSize: "medium", catalogTileShape: "poster", libraryTileShape: "poster",
  favoritesTileShape: "poster", resumeTileShape: "poster", followingTileShape: "poster", listsTileShape: "poster",
  homeTileShape: "wide", searchTileShape: "poster", startView: "library", libraryShelf: "resume",
  realDebridConfigured: false, tmdbConfigured: false,
};

interface Title { id: string; type: "movie" | "series"; name: string }
const heat: Title = { id: "tt1", type: "movie", name: "Heat" };
const thief: Title = { id: "tt2", type: "movie", name: "Thief" };
const harbour: Title = { id: "tt10", type: "series", name: "Harbour" };
const lighthouse: Title = { id: "tt11", type: "series", name: "Lighthouse" };
const titles = [heat, thief, harbour, lighthouse];
const bulkProfile: SourceProfile = {
  id: "balanced", nameKey: "rules.preset.balanced", template: "rules", revision: 3,
  operations: ["downloadToLibrary"],
  sizeLimits: { episodeBytes: 4_000_000_000 },
  policy: {
    schemaVersion: 1,
    scope: { mode: "allAvailable" },
    constraints: {
      sourceKinds: ["localFile", "mediaServerOriginal", "http", "torrent"],
      audio: { mode: "preferred", preferred: { preference: "audio" } },
      subtitles: { mode: "optional", preferred: { preference: "subtitle" } },
      heightPixels: { min: 720, max: 1080 },
      bytes: { max: 4_000_000_000 },
    },
    criteria: [{ kind: "audioTier" }, { kind: "providerOrder", from: "viewer" }],
    nextEpisode: "profile",
    existingLocalCopy: "meetsRequirements",
  },
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let root: Root;
let host: HTMLDivElement;
let files: string[];
let bound: Record<string, Title>;
let role: "admin" | "user" | "child";
let rights: Record<LibraryRight, boolean>;
let readOnly: boolean;
let writable: boolean;
let bulkProfiles: SourceProfile[];
let preparedBulk: Array<Record<string, unknown>>;
let catalogueVideos: Array<{ id: string; season: number; episode: number; title?: string }>;
let matchPosts: Array<Record<string, unknown>>;
let jobs: Array<{ id: string; op: string; status: string; items: string[]; results: Array<{ path: string; ok: boolean; error?: string }> }>;
let offered: Title[];
/** The films of one film series, drawn as one tile once grouping is on. */
let grouped: string[];
/** How long a listing takes to come. */
let browseDelay: number;

const under = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);
const base = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const numbersOf = (path: string) => {
  const match = /S(\d\d)E(\d\d)/.exec(path);
  return match ? { season: Number(match[1]), episode: Number(match[2]) } : { season: null, episode: null };
};
const titleOf = (path: string): Title | undefined => {
  for (let at = path; at; at = at.includes("/") ? at.slice(0, at.lastIndexOf("/")) : "") if (bound[at]) return bound[at];
  return undefined;
};
const meta = (path: string) => {
  const title = titleOf(path);
  return title ? { match: "matched", titleType: title.type, titleId: title.id, ...(title.type === "movie" ? { catalogName: title.name } : {}) } : { match: "unmatched" };
};
const row = (path: string) => files.includes(path)
  ? { kind: "file", path, label: base(path).replace(/\.mkv$/, ""), ...numbersOf(path), size: 100 + files.indexOf(path), modified: "2026-01-01T00:00:00Z", ...meta(path) }
  : { kind: "folder", path, name: base(path), fileCount: files.filter((file) => under(file, path)).length, size: 1, ...meta(path), ...(titleOf(path) ? { catalogName: titleOf(path)!.name } : {}) };
const listing = (path: string, params: URLSearchParams) => {
  const query = params.get("query") ?? "";
  const inside = files.filter((file) => !path || file.startsWith(`${path}/`));
  const children = [...new Set(inside.map((file) => {
    const rest = path ? file.slice(path.length + 1) : file;
    return `${path ? `${path}/` : ""}${rest.split("/")[0]}`;
  }))].filter((child) => base(child).toLowerCase().includes(query.toLowerCase()));
  // A search comes in the order of names and, like any listing, in pages.
  if (query) children.sort((a, b) => a.localeCompare(b));
  const members = grouped.filter((file) => files.includes(file));
  const rows = params.get("series") ? members.map(row)
    : params.get("groupSeries") && !path && members.length ? [
      { kind: "series", seriesId: 7, path: "series:7", name: "Heist films", filmCount: members.length, size: 1, modified: "", parts: members, posters: [] },
      ...children.filter((child) => !members.includes(child)).map(row),
    ] : children.map(row);
  const skip = Number(params.get("skip") ?? 0);
  return {
    path, items: rows.slice(skip, skip + Math.min(120, Number(params.get("limit") ?? 60))), total: rows.length, pending: false,
    ...(params.get("series") ? { series: Number(params.get("series")) } : {}),
  };
};
const copiesOf = (id: string) => {
  const [title, season, episode] = id.split(":");
  return files.filter((file) => titleOf(file)?.id === title
    && (season === undefined || (numbersOf(file).season === Number(season) && numbersOf(file).episode === Number(episode))))
    .map((file) => ({ sourceId: `lib:${file}`, kind: "library", playable: true, localPath: file, libraryName: "Films", behaviorHints: { filename: base(file), videoSize: 100 + files.indexOf(file) } }));
};
/** Ends every waiting job: its files go, unless the disk refuses. */
const finishJobs = (error?: string) => {
  for (const job of jobs.filter((entry) => entry.status === "paused")) {
    job.status = error ? "failed" : "completed";
    job.results = job.items.map((path) => ({ path, ok: !error, ...(error ? { error } : {}) }));
    if (!error) files = files.filter((file) => !job.items.some((path) => under(file, path)));
  }
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  clearTitleEnrichment(); clearTitleExtras(); clearSeasonRatingsCache();
  sessionStorage.clear(); localStorage.clear();
  files = [
    "Heat.mkv", "Unknown clip.mkv", "Thief (1981)/Thief.mkv",
    "Harbour/Harbour S01E01.mkv", "Harbour/Harbour S01E02.mkv", "Harbour/Harbour S01E03.mkv", "Harbour/Harbour S02E01.mkv",
  ];
  bound = { "Heat.mkv": heat, "Thief (1981)": thief, Harbour: harbour };
  role = "admin";
  rights = { editMetadata: false, manageFiles: false };
  readOnly = false;
  writable = true;
  bulkProfiles = [];
  preparedBulk = [];
  catalogueVideos = [];
  matchPosts = [];
  jobs = [];
  offered = titles;
  grouped = [];
  browseDelay = 0;
  vi.stubGlobal("matchMedia", () => ({
    matches: false, media: "", onchange: null, addEventListener: vi.fn(), removeEventListener: vi.fn(),
    addListener: vi.fn(), removeListener: vi.fn(), dispatchEvent: vi.fn(),
  }));
  vi.stubGlobal("scrollTo", vi.fn());
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo = () => undefined;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://test");
    const path = url.pathname;
    const asked = url.searchParams.get("path") ?? "";
    const body = () => JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (path === "/api/status") return json({ status: "ok", version: "test", searchEverywhere: false });
    if (path === "/api/auth/me") return json(role === "child"
      ? { username: "kid", role: "user", language: "en", child: true, catalogue: false, canSwitch: false }
      : { username: "alice", role, language: "en" });
    if (path === "/api/libraries") return json([{
      id: "lib_a", name: "Films", type: "mixed", enabled: true, order: 0, addedAt: "2026-01-01T00:00:00Z", writeArtwork: false, autoScanMetadata: true,
      unreachable: false, readOnly, writable, defaultMovie: true, defaultSeries: true, titles: 1, files: 1, bytes: 1, rights,
    }]);
    if (path === "/api/views") return json(emptyViews());
    if (path === "/api/settings") return json(settings);
    if (path === "/api/downloads") return json({ jobs: [], halt: null, deviceTransfers: [] });
    if (path === "/api/follows") return json({ follows: [] });
    if (path === "/api/follows/new-episodes") return json({ items: [] });
    if (path.startsWith("/api/follows/by-meta/")) return json({ follow: null });
    if (path === "/api/search/state") return json({ saveHistory: false, liveSearch: false, defaultOrder: "source", recent: [] });
    if (path === "/api/search/preferences") return json({ liveSearch: false });
    if (path === "/api/source-profiles") return json({ profiles: bulkProfiles });
    if (path === "/api/downloads/bulk/prepare" && init?.method === "POST") {
      const post = JSON.parse(String(init?.body)) as {
        title: string;
        origin: { episodes: Array<Record<string, unknown>> };
      };
      preparedBulk.push(post);
      return json({
        origin: "catalogue",
        series: { title: post.title, catalogueId: "tt10" },
        target: { libraryId: "lib_a", libraryName: "Films" },
        episodes: post.origin.episodes.map((episode) => ({ ...episode, status: "ready" })),
        listing: { complete: true },
      });
    }
    if (path === "/api/remote-libraries") return json({ libraries: [] });
    if (path === "/api/library/scan") return json({ status: "idle", total: 0, done: 0, matched: 0, skipped: 0, failed: 0 });
    if (path === "/api/library/suggestions") return json({ items: [], total: 0 });
    if (path === "/api/library/browse") {
      if (browseDelay) await new Promise((done) => setTimeout(done, browseDelay));
      return json(listing(asked, url.searchParams));
    }
    if (path === "/api/library/identity") {
      if (!files.some((file) => under(file, asked))) return json({ error: "Invalid path." }, 400);
      const title = titleOf(asked);
      return json({
        path: asked, key: files.includes(asked) && asked.includes("/") ? asked.slice(0, asked.lastIndexOf("/")) : asked, kind: title?.type ?? "movie",
        file: files.includes(asked), label: base(asked), parsed: { title: base(asked), query: base(asked) },
        match: title ? "matched" : "unmatched", ...(title ? { bound: title } : {}),
      });
    }
    if (path === "/api/library/search") return json({ items: offered.map((title) => ({ ...title, source: "tmdb" })), total: offered.length });
    if (path === "/api/library/match") {
      const post = body();
      matchPosts.push(post);
      // The whole title of a file is the folder it lies in, as the server takes it.
      const target = String(post.path);
      const unit = post.scope === "unit" && files.includes(target) && target.includes("/") ? target.slice(0, target.lastIndexOf("/")) : target;
      bound = { ...bound, [unit]: titles.find((title) => title.id === post.id)! };
      return json({ key: post.path, type: post.type, id: post.id });
    }
    if (path === "/api/library/ops" && init?.method === "POST") {
      const post = body() as { op: string; items: string[] };
      const id = `job${jobs.length + 1}`;
      jobs.push({ id, op: post.op, status: "paused", items: post.items, results: [] });
      return json({ id }, 202);
    }
    if (path === "/api/library/ops") return json({ jobs: jobs.map(({ items, ...job }) => ({
      ...job, total: items.length, done: job.results.filter((result) => result.ok).length, failed: job.results.filter((result) => !result.ok).length,
      bytes: 0, bytesTotal: 0, startedAt: "2026-01-01T00:00:00Z",
    })) });
    if (path === "/api/library/source") return json({ sourceId: `exact:${body().path}`, kind: "library", playable: true, behaviorHints: { filename: base(String(body().path)) } });
    if (path === "/api/library/links") return json({ links: [] });
    if (path === "/api/library/trailer") return json({ trailer: null });
    if (path === "/api/library/gallery") return json({ images: [] });
    if (path.startsWith("/api/local-streams/")) return json(copiesOf(decodeURIComponent(path.split("/").at(-1)!)));
    if (path.startsWith("/api/watched/title/")) return json({ enabled: false });
    if (path.startsWith("/api/title-status/")) return json({ enabled: false, status: null, explicit: false });
    if (path.startsWith("/api/title-rating/")) return json({ enabled: false, rating: null });
    if (path.endsWith("/extras")) return json({ people: [], related: [], source: "addon" });
    if (path.endsWith("/film-series")) return json({ series: null });
    if (path.endsWith("/ratings")) return json({ episodes: [], seasonAirDates: [], episodeNumbers: [] });
    if (path.startsWith("/api/meta/")) return json({ ...titles.find((title) => path.endsWith(`/${title.id}`)), videos: catalogueVideos });
    if (path === "/api/inspect") return json({ audioTracks: [], subtitleTracks: [] });
    if (path.startsWith("/api/progress/")) return json(null);
    if (["/api/addons", "/api/catalogs", "/api/searchable", "/api/languages", "/api/watchlist", "/api/progress"].includes(path)) return json([]);
    return json({}, 404);
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  setChildSession(null);
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const settled = (check: () => void) => vi.waitFor(async () => { await flush(); check(); }, { timeout: 5_000 });
const detail = () => host.querySelector<HTMLElement>(".library-local-detail");
const heading = () => detail()?.querySelector("h2")?.textContent;
const card = () => detail()?.querySelector(".episode-card h3 b")?.textContent;
const codes = () => [...detail()!.querySelectorAll(".episode-row-code")].map((node) => node.textContent);
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const tile = (path: string) => host.querySelector<HTMLButtonElement>(`[data-path="${path}"] .library-open`);
const press = async (button: HTMLElement | null | undefined) => {
  expect(button).toBeTruthy();
  await act(async () => { button!.click(); });
  await flush();
};
const action = (name: RegExp) => [...(detail()?.querySelectorAll<HTMLButtonElement>(".detail-secondary button") ?? [])]
  .find((button) => name.test(button.getAttribute("aria-label") ?? ""));
const identify = () => action(/^Identify/);
const remove = () => action(/^Delet/);
const inDialog = (name: RegExp) => [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])]
  .filter((button) => name.test((button.textContent || button.getAttribute("aria-label")) ?? "")).at(-1);
const open = async (path: string) => {
  await act(async () => { root.render(<><App/><ConfirmHost/></>); });
  await settled(() => expect(host.querySelector('nav button[title="Library"]')).not.toBeNull());
  await press(host.querySelector<HTMLButtonElement>('nav button[title="Library"]'));
  for (const at of path.split("/").map((_, index, all) => all.slice(0, index + 1).join("/"))) {
    if (detail()) break;
    await settled(() => expect(tile(at)).not.toBeNull());
    await press(tile(at));
  }
  await settled(() => expect(detail()?.querySelector(".detail-tech .source-file, .detail-tech dd")).toBeTruthy());
};
/** The queue is asked once a second, so the end of a job takes a moment to be told. */
const ended = async (error?: string) => { finishJobs(error); await settled(() => expect(jobs.every((job) => job.status !== "paused")).toBe(true)); };

describe("what the account may do with a title of its own library", () => {
  const cases: Array<[string, () => void, string[]]> = [
    ["an administrator", () => undefined, ["Identify as another title", "Delete from the library"]],
    ["an account without rights", () => { role = "user"; }, []],
    ["one that edits titles", () => { role = "user"; rights = { ...rights, editMetadata: true }; }, ["Identify as another title"]],
    ["one that manages files", () => { role = "user"; rights = { ...rights, manageFiles: true }; }, ["Delete from the library"]],
    ["anybody in a read-only library", () => { readOnly = true; }, ["Identify as another title"]],
    ["a child without rights", () => { role = "child"; }, []],
    ["a child that edits titles", () => { role = "child"; rights = { ...rights, editMetadata: true }; }, ["Identify as another title"]],
  ];
  it.each(cases.flatMap(([who, set, names]) => ["Heat.mkv", "Harbour"].map((path) => [who, path, set, names] as const)))(
    "offers %s of %s only that", async (_who, path, set, names) => {
      set();
      await open(path);
      await settled(() => expect([identify(), remove()].flatMap((button) => button ? [button.getAttribute("aria-label")] : [])).toEqual(names));
      expect(detail()!.innerHTML).not.toContain("media server");
    });
});

describe("bulk downloads from an own-library show", () => {
  it.each([
    ["a read-only library", true, true],
    ["a library this account cannot write to", false, false],
  ])("keeps the downloads on the show when it is %s", async (_label, nextReadOnly, nextWritable) => {
    readOnly = nextReadOnly;
    writable = nextWritable;
    bulkProfiles = [bulkProfile];
    catalogueVideos = [
      { id: "tt10:1:1", season: 1, episode: 1, title: "First" },
      { id: "tt10:1:2", season: 1, episode: 2, title: "Second" },
      { id: "tt10:1:3", season: 1, episode: 3, title: "Third" },
      { id: "tt10:2:1", season: 2, episode: 1, title: "First of season two" },
      { id: "tt10:2:2", season: 2, episode: 2, title: "Missing" },
    ];
    await open("Harbour");
    await settled(() => expect([...detail()!.querySelectorAll(".episode-bulk")]).toHaveLength(2));
    await press([...detail()!.querySelectorAll<HTMLButtonElement>(".episode-bulk")][1]);
    await settled(() => expect(preparedBulk).toHaveLength(1));

    expect(preparedBulk[0]).toMatchObject({ title: "Harbour" });
    expect(preparedBulk[0]).not.toHaveProperty("target");
    await settled(() => expect(host.querySelector(".series-bulk-count")?.textContent)
      .toBe("1 episode ready · 4 already in the library"));
  });
});

describe("identifying a title in its detail", () => {
  it("names an unknown film and shows it as the new title by itself", async () => {
    await open("Unknown clip.mkv");
    expect(heading()).toBe("Unknown clip");
    expect(identify()!.getAttribute("aria-label")).toBe("Identify this title");
    await press(identify());
    await settled(() => expect(inDialog(/Thief/)).toBeTruthy());
    await press(inDialog(/Thief/));
    await press(inDialog(/^Use this title$/));
    expect(matchPosts).toEqual([expect.objectContaining({ path: "Unknown clip.mkv", id: "tt2", type: "movie" })]);
    await settled(() => expect(heading()).toBe("Thief"));
    expect(dialog()).toBeNull();
    expect(identify()!.getAttribute("aria-label")).toBe("Identify as another title");
    expect(document.activeElement).toBe(identify());
  });

  it("opens a film's folder as a show once it is identified as one", async () => {
    files = ["Harbour film/Harbour S01E01.mkv", "Harbour film/Harbour S01E02.mkv"];
    bound = { "Harbour film": heat };
    await open("Harbour film");
    await press(identify());
    await settled(() => expect(inDialog(/Lighthouse/)).toBeTruthy());
    await press(inDialog(/Lighthouse/));
    await press(inDialog(/^Use this title$/));
    await settled(() => expect(heading()).toBe("Lighthouse"));
    await settled(() => expect(codes()).toEqual(["01×01", "01×02"]));
  });

  it("says whether the whole show or one file is identified and keeps the episode open", async () => {
    await open("Harbour");
    await press([...detail()!.querySelectorAll<HTMLButtonElement>(".episode-list button")][1]);
    await settled(() => expect(card()).toBe("01×02"));
    await press(identify());
    await settled(() => expect(inDialog(/Lighthouse/)).toBeTruthy());
    expect(inDialog(/^Whole title/)!.textContent).toBe("Whole title · Harbour");
    expect(inDialog(/^This file only/)!.textContent).toContain("Harbour S01E02");
    expect(inDialog(/^Whole title/)!.classList.contains("primary")).toBe(true);
    await press(inDialog(/Lighthouse/));
    await press(inDialog(/^Use this title$/));
    expect(matchPosts).toEqual([expect.objectContaining({ path: "Harbour", id: "tt11", scope: "unit" })]);
    await settled(() => expect(heading()).toBe("Lighthouse"));
    expect(card()).toBe("01×02");
  });

  it("identifies only the open episode when that is what was chosen", async () => {
    await open("Harbour");
    await press(identify());
    await settled(() => expect(inDialog(/Lighthouse/)).toBeTruthy());
    await press(inDialog(/^This file only/));
    await press(inDialog(/Lighthouse/));
    await press(inDialog(/^Use this title$/));
    expect(matchPosts).toEqual([expect.objectContaining({ path: "Harbour/Harbour S01E01.mkv", id: "tt11", scope: "file", season: 1, episode: 1 })]);
  });

  it("gives the focus back once a film's folder has been read as a show", async () => {
    files = ["Harbour film/Harbour S01E01.mkv", "Harbour film/Harbour S01E02.mkv"];
    bound = { "Harbour film": heat };
    await open("Harbour film");
    await press(identify());
    await settled(() => expect(inDialog(/Lighthouse/)).toBeTruthy());
    await press(inDialog(/Lighthouse/));
    browseDelay = 60;
    await press(inDialog(/^Use this title$/));
    await settled(() => expect(codes()).toEqual(["01×01", "01×02"]));
    await settled(() => expect(document.activeElement).toBe(identify()));
  });

  it("finds a title of a very short name among many that hold it", async () => {
    files = ["It/It.mkv", ...Array.from({ length: 130 }, (_, index) => `Fit ${String(index).padStart(3, "0")}.mkv`)];
    bound = { It: heat };
    await open("It");
    await press(identify());
    await settled(() => expect(inDialog(/Thief/)).toBeTruthy());
    await press(inDialog(/Thief/));
    await press(inDialog(/^Use this title$/));
    await settled(() => expect(heading()).toBe("Thief"));
  });

  it("shows the new show also when it was identified from a file in its folder", async () => {
    await open("Harbour");
    await press(action(/^Open folder$/));
    await settled(() => expect(tile("Harbour/Harbour S01E01.mkv")).not.toBeNull());
    await press(tile("Harbour/Harbour S01E01.mkv"));
    await settled(() => expect(identify()).toBeTruthy());
    await press(identify());
    await settled(() => expect(inDialog(/Lighthouse/)).toBeTruthy());
    await press(inDialog(/^Whole title/));
    await press(inDialog(/Lighthouse/));
    await press(inDialog(/^Use this title$/));
    await press(host.querySelector<HTMLButtonElement>(".library-back"));
    await settled(() => expect(host.querySelector(".title-detail-toggle")).not.toBeNull());
    await press(host.querySelector<HTMLButtonElement>(".title-detail-toggle"));
    await settled(() => expect(codes()).toEqual(["01×01", "01×02", "01×03"]));
    expect(heading()).toBe("Lighthouse");
  });

  it("opens the film once the folder of a show is identified as one", async () => {
    await open("Harbour");
    await press(identify());
    await settled(() => expect(inDialog(/Thief/)).toBeTruthy());
    await press(inDialog(/Thief/));
    await press(inDialog(/^Use this title$/));
    await settled(() => expect(heading()).toBe("Thief"));
    expect(detail()!.querySelector(".episode-list")).toBeNull();
  });
});

describe("deleting a title in its detail", () => {
  it("asks first, waits for the queue and returns to the listing", async () => {
    await open("Heat.mkv");
    await press(remove());
    expect(dialog()!.textContent).toContain("Delete the file “Heat.mkv”?");
    await press(inDialog(/^Cancel$/));
    expect(jobs).toEqual([]);
    await press(remove());
    await press(inDialog(/^Delete$/));
    expect(jobs.map(({ op, items }) => ({ op, items }))).toEqual([{ op: "delete", items: ["Heat.mkv"] }]);
    // The file is still there until the queue gets to it.
    expect(heading()).toBe("Heat");
    expect(remove()!.disabled).toBe(true);
    await ended();
    await settled(() => expect(detail()).toBeNull());
    await settled(() => { expect(tile("Heat.mkv")).toBeNull(); expect(tile("Unknown clip.mkv")).not.toBeNull(); });
  });

  it("keeps the detail and offers the action again when the file could not be deleted", async () => {
    await open("Heat.mkv");
    await press(remove());
    await press(inDialog(/^Delete$/));
    await ended("The disk is full.");
    await settled(() => expect(remove()?.disabled).toBe(false));
    expect(heading()).toBe("Heat");
  });

  it("offers the action again when the delete is stopped", async () => {
    await open("Heat.mkv");
    await press(remove());
    await press(inDialog(/^Delete$/));
    expect(remove()!.disabled).toBe(true);
    jobs[0]!.status = "cancelled";
    await settled(() => expect(remove()?.disabled).toBe(false));
    expect(heading()).toBe("Heat");
  });

  it("names the folder of a film and everything in it", async () => {
    await open("Thief (1981)");
    await press(remove());
    expect(dialog()!.textContent).toContain("Delete the folder “Thief (1981)” and everything in it?");
    await press(inDialog(/^Delete$/));
    expect(jobs[0]!.items).toEqual(["Thief (1981)"]);
    await ended();
    await settled(() => { expect(detail()).toBeNull(); expect(tile("Heat.mkv")).not.toBeNull(); });
  });

  it("leaves a folder that went with its last file", async () => {
    bound = {};
    await open("Thief (1981)/Thief.mkv");
    await press(remove());
    await press(inDialog(/^Delete$/));
    await ended();
    await settled(() => { expect(detail()).toBeNull(); expect(tile("Heat.mkv")).not.toBeNull(); });
    expect(tile("Thief (1981)")).toBeNull();
  });

  it("offers the version on the screen when it is not the opened file", async () => {
    files.push("Heat 4K.mkv");
    bound["Heat 4K.mkv"] = heat;
    await open("Heat.mkv");
    await settled(() => expect(detail()!.querySelector(".source-file")?.textContent).toBe("Heat 4K.mkv"));
    await press(remove());
    const choice = dialog()!.querySelector("select")!;
    expect([...choice.options].map((option) => option.textContent)).toEqual(["This file only · Heat 4K.mkv", "This file only · Heat.mkv"]);
    await press(inDialog(/^Delete$/));
    expect(jobs[0]!.items).toEqual(["Heat 4K.mkv"]);
    await ended();
    await settled(() => expect(detail()!.querySelector(".source-file")?.textContent).toBe("Heat.mkv"));
  });

  it("returns to the listing once every version in a film's folder is deleted", async () => {
    files = ["Heat.mkv", "Thief (1981)/Thief.mkv", "Thief (1981)/Thief 4K.mkv"];
    await open("Thief (1981)");
    const shown = () => detail()!.querySelector(".source-file")?.textContent;
    const first = shown();
    await press(remove());
    await press(inDialog(/^Delete$/));
    await press(detail()!.querySelector<HTMLButtonElement>(".detail-versions"));
    await press([...document.querySelectorAll<HTMLElement>(".source-picker button, [role=dialog] button")]
      .find((button) => button.textContent?.includes(first === "Thief.mkv" ? "Thief 4K" : "Thief.mkv") || button.closest("li, article, .stream-row")?.textContent?.includes(first === "Thief.mkv" ? "Thief 4K" : "Thief.mkv")));
    await settled(() => expect(shown()).not.toBe(first));
    await press(remove());
    await press(inDialog(/^Delete$/));
    expect(jobs.flatMap((job) => job.items).sort()).toEqual(["Thief (1981)/Thief 4K.mkv", "Thief (1981)/Thief.mkv"]);
    await ended();
    await settled(() => { expect(detail()).toBeNull(); expect(tile("Heat.mkv")).not.toBeNull(); });
  });

  it("leaves another title alone that was opened before the queue got to the delete", async () => {
    await open("Heat.mkv");
    await press(remove());
    await press(inDialog(/^Delete$/));
    await press(host.querySelector<HTMLButtonElement>(".library-back"));
    await settled(() => expect(tile("Unknown clip.mkv")).not.toBeNull());
    await press(tile("Unknown clip.mkv"));
    await settled(() => expect(heading()).toBe("Unknown clip"));
    const drawn = detail()!.firstElementChild;
    await ended();
    await settled(() => expect(host.textContent).toContain("Deleted."));
    await flush();
    expect(detail()!.firstElementChild).toBe(drawn);
  });

  it("closes a film series with its last film", async () => {
    grouped = ["Heat.mkv"];
    await act(async () => { root.render(<><App/><ConfirmHost/></>); });
    await settled(() => expect(host.querySelector('nav button[title="Library"]')).not.toBeNull());
    await press(host.querySelector<HTMLButtonElement>('nav button[title="Library"]'));
    await settled(() => expect(tile("Heat.mkv")).not.toBeNull());
    await press(host.querySelector<HTMLButtonElement>('button[aria-label^="Group"]'));
    await settled(() => expect(tile("series:7")).not.toBeNull());
    await press(tile("series:7"));
    await settled(() => expect(tile("Heat.mkv")).not.toBeNull());
    await press(tile("Heat.mkv"));
    await settled(() => expect(remove()).toBeTruthy());
    await press(remove());
    await press(inDialog(/^Delete$/));
    await ended();
    await settled(() => { expect(detail()).toBeNull(); expect(tile("Unknown clip.mkv")).not.toBeNull(); });
  });

  it("deletes one episode, stays on the show and opens the next one", async () => {
    await open("Harbour");
    await press([...detail()!.querySelectorAll<HTMLButtonElement>(".episode-list button")][1]);
    await settled(() => expect(card()).toBe("01×02"));
    await press(remove());
    const choice = dialog()!.querySelector("select")!;
    expect([...choice.options].map((option) => option.textContent)).toEqual(["This file only · Harbour S01E02.mkv", "Whole title · Harbour"]);
    expect(dialog()!.textContent).toContain("Delete the file “Harbour S01E02.mkv”?");
    await press(inDialog(/^Delete$/));
    expect(jobs[0]!.items).toEqual(["Harbour/Harbour S01E02.mkv"]);
    expect(card()).toBe("01×02");
    await ended();
    await settled(() => expect(codes()).toEqual(["01×01", "01×03"]));
    expect(card()).toBe("01×03");
    expect(heading()).toBe("Harbour");
    expect(remove()!.disabled).toBe(false);
  });

  it("stays in the season when its last episode is deleted", async () => {
    await open("Harbour");
    await press([...detail()!.querySelectorAll<HTMLButtonElement>(".episode-list button")][2]);
    await press(remove());
    await press(inDialog(/^Delete$/));
    await ended();
    await settled(() => expect(codes()).toEqual(["01×01", "01×02"]));
    expect(card()).toBe("01×02");
  });

  it("does not move a viewer who has chosen another episode meanwhile", async () => {
    await open("Harbour");
    await press(remove());
    await press(inDialog(/^Delete$/));
    await press([...detail()!.querySelectorAll<HTMLButtonElement>(".episode-list button")][2]);
    await settled(() => expect(card()).toBe("01×03"));
    const drawn = detail()!.firstElementChild;
    await ended();
    await settled(() => { expect(codes()).toEqual(["01×02", "01×03"]); expect(host.textContent).toContain("Deleted."); });
    expect(detail()!.firstElementChild).toBe(drawn);
    expect(card()).toBe("01×03");
  });

  it("deletes the whole show and returns to the listing", async () => {
    await open("Harbour");
    await press(remove());
    const choice = dialog()!.querySelector("select")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(choice, "Harbour");
      choice.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(dialog()!.textContent).toContain("Delete the folder “Harbour” and everything in it?");
    await press(inDialog(/^Delete$/));
    expect(jobs[0]!.items).toEqual(["Harbour"]);
    await ended();
    await settled(() => { expect(detail()).toBeNull(); expect(tile("Heat.mkv")).not.toBeNull(); });
    expect(tile("Harbour")).toBeNull();
  });

  it("returns to the listing with the last episode of a show", async () => {
    files = ["Heat.mkv", "Harbour/Harbour S01E01.mkv"];
    await open("Harbour");
    await press(remove());
    await press(inDialog(/^Delete$/));
    await ended();
    await settled(() => { expect(detail()).toBeNull(); expect(tile("Heat.mkv")).not.toBeNull(); });
  });
});

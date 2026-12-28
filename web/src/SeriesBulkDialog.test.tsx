import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ApiError, api } from "./api";
import { setLocale } from "./i18n";
import { listenToPocket } from "./pocket";
import { SeriesBulkDialog } from "./SeriesBulkDialog";
import type {
  BulkPrepareResponse,
  CatalogueBulkRequest,
  LibraryView,
  PreparedBulkEpisode,
  RemoteBulkRequest, RemoteItem,
  SourceProfile,
} from "./types";

const profile: SourceProfile = {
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
const deviceProfile: SourceProfile = {
  ...profile,
  id: "device",
  operations: ["downloadToDevice"],
};
const catalogueRequest = (scope: "season" | "series" = "series", season?: number): CatalogueBulkRequest => ({
  scope,
  ...(season !== undefined ? { season } : {}),
  title: "Show",
  media: { id: "tt-show", metaType: "series", poster: "/show.jpg" },
  episodes: [
    { id: "tt-show:1:1", season: 1, episode: 1, title: "Pilot" },
    { id: "tt-show:2:1", season: 2, episode: 1, title: "Return" },
  ],
});
const remoteRequest = (scope: "season" | "series" = "series", season?: number): RemoteBulkRequest => ({
  scope,
  ...(season !== undefined ? { season } : {}),
  title: "Show",
  libraryId: "rlib_a",
  libraryName: "Shows",
  provider: "jellyfin",
  seriesItemId: "ser1",
});
const preparedEpisode = (id: string, season: number | undefined, episode: number | undefined, status: PreparedBulkEpisode["status"], title?: string): PreparedBulkEpisode =>
  ({ id, ...(season !== undefined ? { season } : {}), ...(episode !== undefined ? { episode } : {}), status, ...(title ? { title } : {}) });
const response = (episodes: PreparedBulkEpisode[], over: Partial<BulkPrepareResponse> = {}): BulkPrepareResponse => ({
  origin: "catalogue",
  series: { title: "Show", catalogueId: "tt-show" },
  target: { libraryId: "lib_show", libraryName: "Series" },
  episodes,
  listing: { complete: true },
  ...over,
});
const library = (id: string, name: string): LibraryView => ({
  id, name, type: "mixed", enabled: true, order: 0, addedAt: "2026-01-01T00:00:00.000Z",
  writeArtwork: false, autoScanMetadata: false, unreachable: false, readOnly: false, writable: true,
  defaultMovie: false, defaultSeries: false, titles: 0, files: 0, bytes: 0,
});

let root: Root;
let host: HTMLDivElement;
let pocketPost: ReturnType<typeof vi.fn>;
let stopPocket = () => undefined as void;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  vi.spyOn(api, "sourceProfiles").mockResolvedValue([profile]);
  vi.spyOn(api, "prepareBulk").mockResolvedValue(response([
    preparedEpisode("tt-show:1:1", 1, 1, "ready", "Pilot"),
    preparedEpisode("tt-show:2:1", 2, 1, "ready", "Return"),
  ]));
  vi.spyOn(api, "meta").mockResolvedValue({
    id: "tt-show", type: "series", name: "Show",
    videos: [
      { id: "tt-show:1:1", season: 1, episode: 1, title: "Pilot" },
      { id: "tt-show:2:1", season: 2, episode: 1, title: "Return" },
    ],
  });
  vi.spyOn(api, "downloadBulk").mockResolvedValue({ added: 0, skipped: 0, results: [] });
  window.localStorage.clear();
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  pocketPost = vi.fn();
});

afterEach(() => {
  stopPocket(); stopPocket = () => undefined;
  act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(window, "webkit");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const flush = () => act(async () => {
  await Promise.resolve();
  await new Promise((done) => setTimeout(done, 0));
});
const settlePrepare = async () => {
  await flush();
  await act(async () => { await new Promise((done) => setTimeout(done, 650)); });
  await flush();
};
const renderDialog = async (request: CatalogueBulkRequest | RemoteBulkRequest = catalogueRequest(), libraries: LibraryView[] = []) => {
  const onQueued = vi.fn();
  const onKept = vi.fn();
  const onNext = vi.fn();
  const onClose = vi.fn();
  await act(async () => {
    root.render(<SeriesBulkDialog request={request} libraries={libraries} onQueued={onQueued} onNext={onNext} onKept={onKept} onClose={onClose}/>);
  });
  await settlePrepare();
  return { onQueued, onNext, onKept, onClose };
};
const usePocket = (titles: unknown[] = []) => {
  vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
  Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage: pocketPost } } } });
  stopPocket = listenToPocket();
  act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: titles })); });
};
const click = async (element: Element | null) => {
  await act(async () => { (element as HTMLElement).click(); });
  await flush();
};
const primary = () => document.querySelector<HTMLButtonElement>(".series-bulk-card .dialog-foot button.primary")!;
const summary = () => host.querySelector(".series-bulk-summary")!;
const setChecked = async (element: HTMLInputElement, checked: boolean) => {
  if (element.checked !== checked) await act(async () => { element.click(); });
};
const selectValue = async (element: HTMLSelectElement, value: string) => {
  await act(async () => {
    element.value = value;
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

describe("SeriesBulkDialog", () => {
  it("prepares the full series once, whatever scope is displayed", async () => {
    await renderDialog(catalogueRequest("season", 2));
    expect(api.prepareBulk).toHaveBeenCalledOnce();
    expect(api.prepareBulk).toHaveBeenCalledWith(expect.objectContaining({
      scope: "series",
      specials: true,
      title: "Show",
      selection: { profile: { profileId: "balanced", revision: 3 } },
    }), expect.any(AbortSignal));
    await selectValue(host.querySelector<HTMLSelectElement>('select[aria-label="Season"]')!, "1");
    await click(document.querySelector('input[name="series-bulk-scope"][value="series"]'));
    expect(api.prepareBulk).toHaveBeenCalledOnce();
  });

  it("falls back to the first regular season when the entry season is absent", async () => {
    vi.mocked(api.prepareBulk).mockResolvedValue(response([
      preparedEpisode("e0", 0, 1, "ready", "Special"),
      preparedEpisode("e2", 2, 1, "ready", "Second"),
      preparedEpisode("e3", 3, 1, "ready", "Third"),
    ]));
    await renderDialog(catalogueRequest("season", 99));
    expect(document.querySelector<HTMLInputElement>('input[name="series-bulk-scope"][value="season"]')?.checked).toBe(true);
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="Season"]')?.value).toBe("2");
  });

  it("summarises statuses and lists skipped episodes with their reasons", async () => {
    vi.mocked(api.prepareBulk).mockResolvedValue(response([
      preparedEpisode("e1", 1, 1, "ready", "Pilot"),
      preparedEpisode("e2", 1, 2, "inTarget", "Already here"),
      preparedEpisode("e3", 1, 3, "queued", "Waiting"),
      preparedEpisode("e4", 1, 4, "unreleased", "Later"),
      preparedEpisode("e5", 1, undefined, "unnumbered", "Extra"),
    ]));
    await renderDialog();
    expect(summary().textContent).toContain("1 episode ready · 1 already in the library · 1 already in the queue · 1 not released yet · 1 without numbering");
    await click(host.querySelector(".series-bulk-summary .link-button"));
    expect([...host.querySelectorAll(".series-bulk-skipped li")].map((item) => item.textContent)).toEqual([
      "S01E02 · Already here · already in the library",
      "S01E03 · Waiting · already in the queue",
      "S01E04 · Later · not released yet",
      "Extra · no season or episode number",
    ]);
  });

  it("adds specials only when whole-series specials are selected", async () => {
    vi.mocked(api.prepareBulk).mockResolvedValue(response([
      preparedEpisode("e1", 1, 1, "ready", "Pilot"),
      preparedEpisode("e0", 0, 1, "ready", "Special"),
    ]));
    await renderDialog();
    expect(primary().textContent).toContain("Add 1 episode");
    const specials = host.querySelector<HTMLInputElement>(".bulk-remember-profile input")!;
    await setChecked(specials, true);
    expect(primary().textContent).toContain("Add 2 episodes");
    expect(api.prepareBulk).toHaveBeenCalledOnce();
  });

  it("disables the primary on an incomplete list and retries the prepare", async () => {
    vi.mocked(api.prepareBulk)
      .mockResolvedValueOnce(response([preparedEpisode("e1", 1, 1, "ready", "Pilot")], { listing: { complete: false } }))
      .mockResolvedValueOnce(response([preparedEpisode("e1", 1, 1, "ready", "Pilot")]));
    await renderDialog();
    expect(summary().textContent).toContain("The episode list could not be read completely.");
    expect(primary().disabled).toBe(true);
    await click(byText(".series-bulk-incomplete button", "Try again")!);
    await settlePrepare();
    expect(api.prepareBulk).toHaveBeenCalledTimes(2);
    expect(primary().disabled).toBe(false);
  });

  it("aborts a running prepare when the dialog closes", async () => {
    let signal: AbortSignal | undefined;
    vi.mocked(api.prepareBulk).mockImplementation((_body, nextSignal) => {
      signal = nextSignal;
      return new Promise(() => undefined);
    });
    const { onClose } = await renderDialog();
    expect(summary().textContent).toContain("Preparing the episode list…");
    await click(byText(".dialog-foot button", "Cancel")!);
    expect(signal?.aborted).toBe(true);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("commits 1234 ready episodes sequentially in batches of 500, 500 and 234", async () => {
    const episodes = Array.from({ length: 1234 }, (_value, index) => preparedEpisode(`e${index + 1}`, 1, index + 1, "ready"));
    vi.mocked(api.prepareBulk).mockResolvedValue(response(episodes));
    let active = 0;
    let maximum = 0;
    vi.mocked(api.downloadBulk).mockImplementation(async (_title, _type, batch) => {
      active += 1;
      maximum = Math.max(maximum, active);
      await Promise.resolve();
      active -= 1;
      return { added: batch.length, skipped: 0, results: [] };
    });
    const { onQueued, onClose } = await renderDialog();
    await click(primary());
    await flush();
    const calls = vi.mocked(api.downloadBulk).mock.calls;
    expect(calls.map((call) => call[2].length)).toEqual([500, 500, 234]);
    expect(calls.map((call) => call[2][0]?.id)).toEqual(["e1", "e501", "e1001"]);
    expect(calls[2]![2].at(-1)?.id).toBe("e1234");
    expect(maximum).toBe(1);
    expect(onQueued).toHaveBeenCalledWith(1234, 0);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("opens on the remembered series destination and writes a newly queued choice", async () => {
    const films = library("lib_films", "Films");
    const archive = library("lib_archive", "Archive");
    window.localStorage.setItem("stremio-offline-save-target-series", JSON.stringify({
      libraryId: "lib_films", subfolder: "Shows", layout: "flat",
    }));
    await renderDialog(catalogueRequest(), [films, archive]);
    expect([...document.querySelectorAll(".move-libraries button")]
      .find((button) => button.textContent?.includes("Films"))!.getAttribute("aria-pressed")).toBe("true");

    await click([...document.querySelectorAll(".move-libraries button")]
      .find((button) => button.textContent?.includes("Archive"))!);
    await settlePrepare();
    await click(primary());
    await flush();

    expect(JSON.parse(window.localStorage.getItem("stremio-offline-save-target-series")!)).toEqual({
      libraryId: "lib_archive", subfolder: "", layout: "flat",
    });
  });

  it("opens on the show's own folder, uses its name there and leaves the general destination alone", async () => {
    const shows = library("lib_show", "Series");
    const archive = library("lib_archive", "Archive");
    const remembered = { libraryId: "lib_archive", subfolder: "Other shows", layout: "flat" };
    window.localStorage.setItem("stremio-offline-save-target-series", JSON.stringify(remembered));
    const target = { libraryId: "lib_show", subfolder: "Shows/Show (2020)", layout: "structured" as const };
    const request: CatalogueBulkRequest = { ...catalogueRequest(), title: "Catalogue name", own: { target, title: "Show (2020)" } };

    const { onQueued, onClose } = await renderDialog(request, []);
    expect(api.prepareBulk).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Show (2020)", target }), expect.any(AbortSignal));
    await act(async () => {
      root.render(<SeriesBulkDialog request={request} libraries={[shows, archive]} onQueued={onQueued} onClose={onClose}/>);
    });
    await settlePrepare();
    expect(document.querySelector(".bulk-eyebrow")?.textContent).toBe("Catalogue name");
    expect([...document.querySelectorAll(".move-libraries button")]
      .find((button) => button.textContent?.includes("Series"))!.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector(".save-target-preview")?.textContent).toContain("Series › Shows › Show (2020)");
    expect(host.querySelector(".save-target-preview")?.textContent).not.toContain("Show (2020) › Show (2020)");
    expect(api.prepareBulk).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Show (2020)", target }), expect.any(AbortSignal));

    await click(primary());
    await flush();
    expect(api.downloadBulk).toHaveBeenCalledWith(
      "Show (2020)", "series", expect.any(Array), expect.anything(), expect.anything(), target, undefined,
    );
    expect(JSON.parse(window.localStorage.getItem("stremio-offline-save-target-series")!)).toEqual(remembered);
  });

  it("uses the show's name after choosing another destination and never commits a stale prepare", async () => {
    const shows = library("lib_show", "Series");
    const archive = library("lib_archive", "Archive");
    const target = { libraryId: "lib_show", subfolder: "Shows/Show (2020)", layout: "structured" as const };
    const request: CatalogueBulkRequest = { ...catalogueRequest(), title: "Catalogue name", own: { target, title: "Show (2020)" } };
    await renderDialog(request, [shows, archive]);
    expect(api.prepareBulk).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Show (2020)", target }), expect.any(AbortSignal));

    await click([...document.querySelectorAll(".move-libraries button")]
      .find((button) => button.textContent?.includes("Archive"))!);
    expect(primary().disabled).toBe(true);
    await settlePrepare();
    const chosen = { libraryId: "lib_archive", subfolder: "", layout: "structured" };
    expect(api.prepareBulk).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Catalogue name", target: chosen }), expect.any(AbortSignal));
    await click(primary());
    await flush();
    expect(api.downloadBulk).toHaveBeenCalledWith(
      "Catalogue name", "series", expect.any(Array), expect.anything(), expect.anything(), chosen, undefined,
    );
    expect(JSON.parse(window.localStorage.getItem("stremio-offline-save-target-series")!)).toEqual(chosen);
  });

  it("saves a catalogue series to this device with device rules and skips episodes already in the pocket", async () => {
    usePocket([{
      id: "pocket-one", path: "Show/S01E01.mkv", name: "Pilot", show: "Show", season: 1, episode: 1,
      titleType: "series", titleId: "tt-show", state: "ready", received: 0, size: 1_000_000,
    }]);
    vi.mocked(api.sourceProfiles).mockResolvedValue([profile, deviceProfile]);
    const { onKept, onClose } = await renderDialog(catalogueRequest());
    expect(host.querySelector<HTMLInputElement>('input[name="save-place"][value="device"]')?.checked).toBe(true);
    expect(host.querySelector<HTMLInputElement>('input[name="series-bulk-rules"]:checked')?.value).toBe("device");
    expect(host.querySelector(".save-target-preview")).toBeNull();
    expect(api.prepareBulk).not.toHaveBeenCalled();
    await click(primary());
    expect(pocketPost).toHaveBeenLastCalledWith({
      type: "keep",
      titles: [{
        kind: "catalogue", type: "series", id: "tt-show", videoId: "tt-show:2:1", title: "Show",
        season: 2, episode: 1, episodeTitle: "Return", poster: "/show.jpg",
        profile: { profileId: "device", revision: 3 },
      }],
    });
    expect(onKept).toHaveBeenCalledWith(1);
    expect(window.localStorage.getItem("stremio-offline-save-place")).toBe("device");
    expect(onClose).toHaveBeenCalledOnce();
    expect(primary().textContent).toBe("Save");
  });

  const sayShows = (shows: unknown) => act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket-next", { detail: shows })); });
  const scopeOf = (value: string) => host.querySelector<HTMLInputElement>(`input[name="series-bulk-scope"][value="${value}"]`);

  it("lets the app keep the next episodes by itself, whatever place was chosen last", async () => {
    usePocket([]);
    sayShows([]);
    window.localStorage.setItem("stremio-offline-save-place", "server");
    vi.mocked(api.sourceProfiles).mockResolvedValue([profile, deviceProfile]);
    const { onNext, onClose } = await renderDialog();
    await click(scopeOf("next")!);
    expect(host.querySelector('input[name="save-place"]')).toBeNull();
    expect(host.querySelector<HTMLInputElement>('input[name="series-bulk-rules"]:checked')?.value).toBe("device");
    await click(primary());
    expect(pocketPost).toHaveBeenLastCalledWith({ type: "next", show: { id: "tt-show", title: "Show", count: 3, profile: "device", poster: "/show.jpg" } });
    expect(onNext).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("opens on what is kept already and can stop it", async () => {
    usePocket([]);
    sayShows([{ id: "tt-show", title: "Show", count: 5, profile: "device" }]);
    vi.mocked(api.sourceProfiles).mockResolvedValue([profile, deviceProfile]);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { onClose } = await renderDialog();
    expect(scopeOf("next")?.checked).toBe(true);
    expect(host.querySelector<HTMLSelectElement>('select[aria-label="How many ahead"]')?.value).toBe("5");
    await click([...host.querySelectorAll("button")].find((button) => button.textContent === "Stop keeping")!);
    expect(pocketPost).toHaveBeenLastCalledWith({ type: "nextOff", id: "tt-show" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("does not offer it in an app that cannot do it", async () => {
    usePocket([]);
    vi.mocked(api.sourceProfiles).mockResolvedValue([profile, deviceProfile]);
    await renderDialog();
    expect(scopeOf("series")).not.toBeNull();
    expect(scopeOf("next")).toBeNull();
  });

  it("saves a media server's own episodes to this device, without rules", async () => {
    usePocket();
    vi.mocked(api.sourceProfiles).mockResolvedValue([profile]);
    const episode = (number: number): RemoteItem => ({ id: `item-${number}`, name: `Part ${number}`, type: "episode", season: 1, episode: number, providerIds: {} });
    vi.spyOn(api, "remoteBrowse").mockResolvedValue({ items: [episode(1), episode(2)], total: 2, asOf: "", stale: false, capabilities: {} } as never);
    await renderDialog({ ...remoteRequest(), series: { id: "ser1", name: "Show", type: "series", providerIds: { imdb: "tt123" } } });
    await click(host.querySelector('input[name="save-place"][value="device"]')!);
    await settlePrepare();
    expect(host.querySelector('input[name="series-bulk-rules"]')).toBeNull();
    expect(summary().textContent).toContain("2 episodes ready");
    await click(primary());
    expect(pocketPost).toHaveBeenLastCalledWith({ type: "keep", titles: [1, 2].map((number) => ({
      kind: "catalogue", type: "series", id: "tt123", videoId: `tt123:1:${number}`, title: "Show", season: 1, episode: number, episodeTitle: `Part ${number}`,
      remote: { libraryId: "rlib_a", itemId: `item-${number}`, seriesId: "ser1" },
    })) });
  });

  it("skips a media server's episode that is in the device, also one no catalogue knows", async () => {
    usePocket([{ id: "1", path: "Show/a.mp4", name: "Part 1", state: "ready", received: 0, remote: "rlib_a/item-1" }]);
    vi.mocked(api.sourceProfiles).mockResolvedValue([profile]);
    const episode = (number: number): RemoteItem => ({ id: `item-${number}`, name: `Part ${number}`, type: "episode", season: 1, episode: number, providerIds: {} });
    vi.spyOn(api, "remoteBrowse").mockResolvedValue({ items: [episode(1), episode(2)], total: 2, asOf: "", stale: false, capabilities: {} } as never);
    await renderDialog({ ...remoteRequest(), series: { id: "ser1", name: "Show", type: "series", providerIds: {} } });
    await settlePrepare();
    await click(primary());
    expect(pocketPost.mock.lastCall![0].titles.map((title: { remote: { itemId: string } }) => title.remote.itemId)).toEqual(["item-2"]);
  });

  it("takes only the ticked episodes, from more seasons too", async () => {
    vi.mocked(api.downloadBulk).mockResolvedValue({ added: 2, skipped: 0, results: [] });
    await renderDialog();
    await click(scopeOf("pick")!);
    expect(primary().disabled).toBe(true);
    const boxes = () => [...host.querySelectorAll<HTMLInputElement>(".series-bulk-picks input")];
    expect(boxes()).toHaveLength(2);
    await click(boxes()[1]!);
    expect(boxes()[0]!.checked, "the season has one episode").toBe(true);
    const season = host.querySelector<HTMLSelectElement>('select[aria-label="Season"]')!;
    await act(async () => { season.value = "2"; season.dispatchEvent(new Event("change", { bubbles: true })); });
    await click(boxes()[0]!);
    await click(primary());
    expect(vi.mocked(api.downloadBulk).mock.calls[0]![2].map((episode) => episode.id)).toEqual(["tt-show:1:1", "tt-show:2:1"]);
  });

  it("saves to this device the show's own files and finds a source only for the missing episodes", async () => {
    usePocket([]);
    vi.mocked(api.sourceProfiles).mockResolvedValue([profile, deviceProfile]);
    const base = catalogueRequest();
    const { onKept } = await renderDialog({
      ...base,
      episodes: [...base.episodes, { id: "tt-show:2:9", season: 2, episode: 9, title: "Later", released: "2999-01-01" }],
      held: [{ season: 1, episode: 1, path: "Shows/Show/S01E01.mkv" }],
    });
    expect(summary().textContent).toContain("2 episodes ready · 1 of them from the library · 1 not released yet");
    await click(primary());
    expect(pocketPost).toHaveBeenLastCalledWith({
      type: "keep",
      titles: [
        { kind: "library", path: "Shows/Show/S01E01.mkv" },
        expect.objectContaining({ kind: "catalogue", videoId: "tt-show:2:1" }),
      ],
    });
    expect(onKept).toHaveBeenCalledWith(2);
  });

  it("treats an episode already held as in the target without committing it", async () => {
    vi.mocked(api.prepareBulk).mockResolvedValue(response([
      preparedEpisode("tt-show:1:1", 1, 1, "ready", "Pilot"),
      preparedEpisode("tt-show:2:1", 2, 1, "ready", "Return"),
      preparedEpisode("tt-show:2:2", 2, 2, "unreleased", "Later"),
    ]));
    vi.mocked(api.downloadBulk).mockResolvedValue({ added: 1, skipped: 0, results: [] });
    const request: CatalogueBulkRequest = {
      ...catalogueRequest(),
      held: [{ season: 1, episode: 1, path: "Show/S1E1.mkv" }, { season: 2, episode: 2, path: "Show/S2E2.mkv" }],
    };
    const { onQueued } = await renderDialog(request);

    expect(summary().textContent).toContain("1 episode ready · 1 already in the library · 1 not released yet");
    await click(host.querySelector(".series-bulk-summary .link-button"));
    expect([...host.querySelectorAll(".series-bulk-skipped li")].map((item) => item.textContent)).toEqual([
      "S01E01 · Pilot · already in the library",
      "S02E02 · Later · not released yet",
    ]);
    await click(primary());
    await flush();
    expect(vi.mocked(api.downloadBulk).mock.calls[0]![2].map((episode) => episode.id)).toEqual(["tt-show:2:1"]);
    expect(onQueued).toHaveBeenCalledWith(1, 0);
  });

  it("keeps the dialog open with the partly-added count when a later batch fails", async () => {
    const episodes = Array.from({ length: 700 }, (_value, index) => preparedEpisode(`e${index + 1}`, 1, index + 1, "ready"));
    vi.mocked(api.prepareBulk).mockResolvedValue(response(episodes));
    vi.mocked(api.downloadBulk)
      .mockResolvedValueOnce({ added: 500, skipped: 0, results: [] })
      .mockRejectedValueOnce(new ApiError("Batch failed", 500));
    const { onQueued, onClose } = await renderDialog();
    await click(primary());
    await flush();
    expect(document.querySelector(".series-bulk-card")).not.toBeNull();
    expect(document.querySelector(".dialog-foot .login-error")!.textContent).toContain("Batch failed 500 episodes were already added.");
    expect(onQueued).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("offers catalogue sourcing only when the remote answer names a catalogue series", async () => {
    vi.mocked(api.prepareBulk).mockResolvedValue(response([
      preparedEpisode("remote:1", 1, 1, "ready", "Pilot"),
    ], { origin: "remote", series: { title: "Show" } }));
    await renderDialog(remoteRequest());
    expect(document.querySelectorAll('input[name="series-bulk-source"]')).toHaveLength(1);

    vi.mocked(api.prepareBulk).mockClear();
    vi.mocked(api.prepareBulk).mockResolvedValue(response([
      preparedEpisode("remote:1", 1, 1, "ready", "Pilot"),
    ], { origin: "remote", series: { title: "Show", catalogueId: "tt-show" } }));
    act(() => root.unmount());
    root = createRoot(host);
    await renderDialog(remoteRequest());
    expect(document.querySelectorAll('input[name="series-bulk-source"]')).toHaveLength(2);
    await click(document.querySelector('input[name="series-bulk-source"][value="catalogue"]'));
    await settlePrepare();
    expect(api.meta).toHaveBeenCalledOnce();
    expect(api.meta).toHaveBeenCalledWith("series", "tt-show");
    expect(api.prepareBulk).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.prepareBulk).mock.calls[1]![0].origin).toEqual({
      kind: "catalogue",
      media: expect.objectContaining({ id: "tt-show", metaType: "series" }),
      episodes: [
        { id: "tt-show:1:1", season: 1, episode: 1, title: "Pilot" },
        { id: "tt-show:2:1", season: 2, episode: 1, title: "Return" },
      ],
    });
    await click(primary());
    const commit = vi.mocked(api.downloadBulk).mock.calls[0]!;
    expect(commit[4]).toEqual(expect.objectContaining({ id: "tt-show", metaType: "series" }));
    expect(commit[6]).toBeUndefined();
    expect(commit[2][0]).not.toHaveProperty("remoteItemId");
  });

  it("shows the remote-rules refusal and keeps the primary disabled", async () => {
    vi.mocked(api.prepareBulk).mockRejectedValue(new ApiError(
      "Your download rules do not allow copying from this library.",
      400,
      "BULK_REMOTE_NOT_IN_RULES",
      "err.bulkRemoteNotInRules",
    ));
    await renderDialog(remoteRequest());
    expect(summary().textContent).toContain("Your download rules do not allow copying from this library.");
    expect(primary().disabled).toBe(true);
  });

  it("commits a remote-library origin with the provider item ids", async () => {
    vi.mocked(api.prepareBulk).mockResolvedValue(response([
      {
        id: "remote-item:rlib_a:item-1", season: 1, episode: 1, title: "Pilot",
        remoteItemId: "item-1", status: "ready",
      },
    ], { origin: "remote", series: { title: "Show", catalogueId: "tt-show" } }));
    vi.mocked(api.downloadBulk).mockResolvedValue({ added: 1, skipped: 0, results: [] });
    await renderDialog(remoteRequest());
    await click(primary());
    expect(api.downloadBulk).toHaveBeenCalledWith(
      "Show",
      "series",
      [{ id: "remote-item:rlib_a:item-1", season: 1, episode: 1, title: "Pilot", remoteItemId: "item-1" }],
      { profile: { profileId: "balanced", revision: 3 } },
      undefined,
      undefined,
      { kind: "remote", libraryId: "rlib_a", seriesItemId: "ser1" },
    );
  });

  it("reads the download rules again after a failure", async () => {
    vi.mocked(api.sourceProfiles).mockRejectedValueOnce(new Error("The server is not answering."));
    await renderDialog();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("The server is not answering.");
    expect(api.prepareBulk).not.toHaveBeenCalled();
    await act(async () => { [...host.querySelectorAll("button")].find((item) => item.textContent === "Try again")!.click(); });
    await settlePrepare();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(api.prepareBulk).toHaveBeenCalledOnce();
  });

  it("goes on after a failed batch instead of sending the queued episodes again", async () => {
    const episodes = Array.from({ length: 700 }, (_value, index) => preparedEpisode(`e${index + 1}`, 1, index + 1, "ready"));
    vi.mocked(api.prepareBulk).mockResolvedValue(response(episodes));
    vi.mocked(api.downloadBulk)
      .mockResolvedValueOnce({ added: 500, skipped: 0, results: [] })
      .mockRejectedValueOnce(new ApiError("Batch failed", 500))
      .mockResolvedValueOnce({ added: 199, skipped: 1, results: [] });
    const { onQueued } = await renderDialog();
    await click(primary());
    await flush();
    expect(primary().textContent).toContain("200");
    expect(summary().textContent).toContain("500");
    await click(primary());
    await flush();
    const batches = vi.mocked(api.downloadBulk).mock.calls.map((call) => call[2]);
    expect(batches.map((batch) => [batch.length, batch[0]!.id])).toEqual([[500, "e1"], [200, "e501"], [200, "e501"]]);
    expect(onQueued).toHaveBeenCalledWith(699, 1);
  });

  it("takes no change while the episodes are being added", async () => {
    let finish = (_value: Awaited<ReturnType<typeof api.downloadBulk>>) => {};
    vi.mocked(api.prepareBulk).mockResolvedValue(response([preparedEpisode("e1", 1, 1, "ready")]));
    vi.mocked(api.downloadBulk).mockReturnValueOnce(new Promise((done) => { finish = done; }));
    await renderDialog();
    expect(host.querySelector(".dialog-body")!.hasAttribute("inert")).toBe(false);
    await click(primary());
    expect(host.querySelector(".dialog-body")!.hasAttribute("inert")).toBe(true);
    await act(async () => { finish({ added: 1, skipped: 0, results: [] }); });
  });
});

const byText = (selector: string, text: string) =>
  [...document.querySelectorAll<HTMLElement>(selector)].find((node) => node.textContent?.includes(text));

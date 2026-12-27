import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ApiError, api } from "./api";
import { FilmSeriesDownloadDialog } from "./FilmSeriesDownloadDialog";
import { setLocale } from "./i18n";
import { listenToPocket } from "./pocket";
import type { FilmSeries, SourceProfile } from "./types";

const profile: SourceProfile = {
  id: "balanced", nameKey: "rules.preset.balanced", template: "rules", revision: 3,
  operations: ["downloadToLibrary"],
  sizeLimits: {},
  policy: {
    schemaVersion: 1,
    scope: { mode: "allAvailable" },
    constraints: { sourceKinds: ["http", "torrent"], audio: { mode: "preferred", preferred: { preference: "audio" } }, subtitles: { mode: "optional", preferred: { preference: "subtitle" } } },
    criteria: [{ kind: "providerOrder", from: "viewer" }],
    nextEpisode: "profile",
    existingLocalCopy: "meetsRequirements",
  },
};
const deviceProfile: SourceProfile = { ...profile, id: "device", operations: ["downloadToDevice"] };

const series: FilmSeries = {
  tmdbId: 100, name: "The Series",
  parts: [
    { tmdbId: 1, id: "tt1", name: "Here", year: "2001", released: true, current: true, available: ["local"], watched: false },
    { tmdbId: 2, id: "tt2", name: "Second", year: "2002", released: true, current: false, available: [], watched: false, downloadable: true },
    { tmdbId: 3, id: "tt3", name: "Third", year: "2003", released: true, current: false, available: [], watched: false, downloadable: true },
    { tmdbId: 4, id: "tt4", name: "Fourth", released: true, current: false, available: [], watched: false, download: "queued" },
    { tmdbId: 5, id: "tt5", name: "Fifth", released: true, current: false, available: [], availabilityUnknown: true, watched: false },
    { tmdbId: 6, name: "Sixth", released: true, current: false, available: [], watched: false },
    { tmdbId: 7, id: "tt7", name: "Seventh", released: false, current: false, available: [], watched: false },
  ],
};

let root: Root;
let host: HTMLDivElement;
const onQueued = vi.fn();
const onClose = vi.fn();
const onKept = vi.fn();
const pocketPost = vi.fn();
let stopPocket = () => undefined as void;

const flush = () => act(async () => { await new Promise((done) => setTimeout(done, 0)); });
const open = async () => {
  await act(async () => {
    root.render(<FilmSeriesDownloadDialog request={{ id: "tt1", series }} libraries={[]} onQueued={onQueued} onKept={onKept} onClose={onClose}/>);
  });
  await flush();
};
const boxes = () => [...host.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
const add = () => host.querySelector<HTMLButtonElement>(".dialog-foot .primary")!;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  window.localStorage.clear();
  onQueued.mockReset();
  onClose.mockReset();
  onKept.mockReset();
  pocketPost.mockReset();
  vi.spyOn(api, "sourceProfiles").mockResolvedValue([profile]);
  vi.spyOn(api, "downloadFilmSeries").mockResolvedValue({ added: 2, skipped: 0, results: [] });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  stopPocket(); stopPocket = () => undefined;
  act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(window, "webkit");
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const usePocket = (titles: unknown[] = []) => {
  vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
  Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage: pocketPost } } } });
  stopPocket = listenToPocket();
  act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: titles })); });
};

describe("FilmSeriesDownloadDialog", () => {
  it("lists the films before anything is sent and says why the others are left out", async () => {
    await open();
    expect(boxes().map((box) => [box.closest("label")!.textContent, box.checked])).toEqual([["Second (2002)", true], ["Third (2003)", true]]);
    expect([...host.querySelectorAll(".film-series-others li")].map((line) => line.textContent)).toEqual([
      "Fourth · In the download queue",
      "Fifth · Availability could not be checked",
      "Sixth · Not in library. No IMDb ID, so it can't be opened or downloaded",
      "Seventh · Not released yet",
    ]);
    expect(host.textContent).not.toContain("Here");
    expect(api.downloadFilmSeries).not.toHaveBeenCalled();
  });

  it("queues all missing films by the chosen rules", async () => {
    await open();
    expect(add().textContent).toBe("Add 2 films to queue");
    act(() => add().click());
    await flush();
    expect(api.downloadFilmSeries).toHaveBeenCalledTimes(1);
    expect(api.downloadFilmSeries).toHaveBeenCalledWith("tt1", [2, 3], { profile: { profileId: "balanced", revision: 3 } }, undefined);
    expect(onQueued).toHaveBeenCalledWith(2, 0);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("saves only missing films to this device with the device rules", async () => {
    vi.mocked(api.sourceProfiles).mockResolvedValue([profile, deviceProfile]);
    usePocket([{
      id: "pocket-two", path: "Films/Second.mkv", name: "Second", titleType: "movie", titleId: "tt2",
      state: "ready", received: 0, size: 2_000_000,
    }]);
    await open();
    expect(host.querySelector<HTMLInputElement>('input[name="save-place"][value="device"]')?.checked).toBe(true);
    expect(host.querySelector(".save-target-preview")).toBeNull();
    expect(host.querySelector<HTMLInputElement>('input[name="film-series-rules"]:checked')?.value).toBe("device");
    expect(add().textContent).toBe("Save");
    act(() => add().click());
    await flush();
    expect(pocketPost).toHaveBeenLastCalledWith({
      type: "keep",
      titles: [{
        kind: "catalogue", type: "movie", id: "tt3", videoId: "tt3", title: "Third", year: 2003,
        profile: { profileId: "device", revision: 3 },
      }],
    });
    expect(api.downloadFilmSeries).not.toHaveBeenCalled();
    expect(onKept).toHaveBeenCalledWith(1);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("queues a single film when the rest is unticked, and nothing when none is left", async () => {
    await open();
    act(() => boxes()[0]!.click());
    expect(add().textContent).toBe("Add 1 film to queue");
    act(() => boxes()[1]!.click());
    expect(add().disabled).toBe(true);
    act(() => boxes()[1]!.click());
    act(() => add().click());
    await flush();
    expect(vi.mocked(api.downloadFilmSeries).mock.calls[0]![1]).toEqual([3]);
  });

  it("stays open with the reason when the server refuses", async () => {
    vi.mocked(api.downloadFilmSeries).mockRejectedValue(new ApiError("The film series could not be loaded.", 503, undefined, "err.filmSeriesUnavailable"));
    await open();
    act(() => add().click());
    await flush();
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("The film series could not be loaded. Try again later.");
    expect(onClose).not.toHaveBeenCalled();
    expect(onQueued).not.toHaveBeenCalled();
    expect(add().disabled).toBe(false);
  });

  it("closes on Escape without queueing", async () => {
    await open();
    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(api.downloadFilmSeries).not.toHaveBeenCalled();
  });

  it("reads the download rules again after a failure", async () => {
    vi.mocked(api.sourceProfiles).mockRejectedValueOnce(new Error("The server is not answering."));
    await open();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("The server is not answering.");
    expect(add().disabled).toBe(true);
    await act(async () => { [...host.querySelectorAll("button")].find((item) => item.textContent === "Try again")!.click(); });
    await flush();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(add().disabled).toBe(false);
  });
});

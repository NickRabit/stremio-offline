import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "./api";
import { resolveSourceProfile, SeriesDownloadDialog } from "./SeriesDownloadDialog";
import { ChildModeProvider } from "./child-mode";
import { setLocale, t } from "./i18n";
import { listenToPocket } from "./pocket";
import type { FollowAutoDownload, LibraryView, SourceProfile, Stream } from "./types";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const profile = (
  id: string,
  nameKey: string,
  audio: "preferred" | "strict" = "preferred",
  preferred: { preference: "audio" } | { code: string } = { preference: "audio" },
  audioTier = true,
  operations: SourceProfile["operations"] = ["downloadToLibrary"],
): SourceProfile => ({
  id, nameKey, template: "rules", revision: 3, operations,
  sizeLimits: { episodeBytes: 4_000_000_000, movieBytes: 15_000_000_000 },
  policy: {
    schemaVersion: 1, scope: { mode: "allAvailable" },
    constraints: {
      sourceKinds: ["localFile", "mediaServerOriginal", "http", "torrent"],
      audio: { mode: audio, preferred },
      subtitles: { mode: "optional", preferred: { preference: "subtitle" } },
      heightPixels: { min: 720, max: 1080 }, bytes: { max: 4_000_000_000 },
    },
    criteria: [
      ...(audioTier ? [{ kind: "audioTier" as const }] : []),
      { kind: "providerOrder", from: "viewer" },
    ],
    nextEpisode: "profile", existingLocalCopy: "meetsRequirements",
  },
});
const balanced = profile("balanced", "rules.preset.balanced");
const best = profile("best", "rules.preset.best");
const myLanguage = profile("my-language", "rules.preset.myLanguage", "strict");
const anyLanguage = profile("any-language", "rules.preset.smaller", "preferred", { preference: "audio" }, false);
const english = profile("english", "rules.preset.best", "preferred", { code: "en" });
const deviceProfile = profile("device", "rules.preset.balanced", "preferred", { preference: "audio" }, true, ["downloadToDevice"]);
const selectedStream: Stream = { sourceId: "selected-source", kind: "unsupported", playable: true, name: "1080p · English" };
const movieLibrary: LibraryView = {
  id: "lib_films", name: "Films", type: "movie", enabled: true, order: 0, addedAt: "2026-01-01T00:00:00.000Z",
  writeArtwork: false, autoScanMetadata: false, unreachable: false, readOnly: false, writable: true,
  defaultMovie: true, defaultSeries: false, titles: 0, files: 0, bytes: 0,
};
const archiveLibrary: LibraryView = {
  ...movieLibrary, id: "lib_archive", name: "Archive", defaultMovie: false,
};

let fetchMock: ReturnType<typeof vi.fn>;
let pocketPost: ReturnType<typeof vi.fn>;
let stopPocket = () => undefined as void;
let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  pocketPost = vi.fn();
  window.localStorage.clear();
});
afterEach(() => { stopPocket(); stopPocket = () => undefined; act(() => root.unmount()); host.remove(); Reflect.deleteProperty(window, "webkit"); vi.unstubAllGlobals(); });

const flush = async () => { await act(async () => { await new Promise((done) => setTimeout(done, 0)); }); };
const usePocket = (titles: unknown[] = []) => {
  vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
  Object.defineProperty(window, "webkit", { configurable: true, value: { messageHandlers: { stremioOffline: { postMessage: pocketPost } } } });
  stopPocket = listenToPocket();
  act(() => { window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: titles })); });
};
const setupFetch = (profiles: SourceProfile[] | Error) => {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (String(url) === "/api/source-profiles") {
      if (profiles instanceof Error) throw profiles;
      return json({ profiles });
    }
    if (String(url).startsWith("/api/library/folders")) return json({ path: "", folders: [] });
    if ((init?.method ?? "GET") === "PATCH") return json({});
    if (String(url).startsWith("/api/follows")) return json({ id: "f1", type: "series", metaId: "tt1", name: "Show", enabled: true, downloads: {} });
    return json({});
  });
};
const renderDialog = async (props: Partial<ComponentProps<typeof SeriesDownloadDialog>> = {}, child = false) => {
  await act(async () => {
    root.render(<ChildModeProvider child={child} catalogue={child}><SeriesDownloadDialog type="series" label="Season 1" title="Show" episodes={[{ id: "tt1:1:1", season: 1, episode: 1 }]}
      libraries={[]} onClose={() => undefined} onSubmit={vi.fn().mockResolvedValue(undefined)} {...props}/></ChildModeProvider>);
  });
  await flush();
};
const selectedProfile = () => host.querySelector<HTMLInputElement>('input[name="download-rules"]:checked')?.value;
const primary = () => [...host.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.classList.contains("primary"))!;

describe("SeriesDownloadDialog", () => {
  it("falls back to the first offered rule when Balanced is missing", () => {
    const offered = [best, myLanguage];
    expect(resolveSourceProfile(offered, undefined, false)).toBe(offered[0]);
    expect(resolveSourceProfile(offered, "missing", false)).toBe(offered[0]);
  });

  it("offers a child only notification following, with no download or retention setup", async () => {
    setupFetch([balanced]);
    await renderDialog({ follow: { create: { metaId: "tt1", name: "Show" } } }, true);
    expect(host.querySelectorAll('input[name="follow-mode"]')).toHaveLength(1);
    expect((host.querySelector('input[name="follow-mode"]') as HTMLInputElement).value).toBe("notify");
    expect(host.textContent).not.toContain("Download rules");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("renders only download-rule cards and no legacy source, audio or subtitle controls", async () => {
    setupFetch([balanced, myLanguage]);
    await renderDialog();
    expect(host.textContent).toContain("Download rules");
    expect(host.textContent).toContain("Balanced");
    expect(host.textContent).toContain("720p–1080p · prefer my language · up to ~4 GB per episode");
    expect(host.querySelector('input[name="source-strategy"]')).toBeNull();
    expect(host.querySelector(".bulk-sources")).toBeNull();
    expect(host.textContent).not.toContain("Fallback audio");
    expect(host.textContent).not.toContain("Subtitle language");
  });

  it("reads the download rules again after a failure", async () => {
    setupFetch(new Error("offline"));
    await renderDialog();
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    expect(host.textContent).not.toContain("Ask an administrator");
    expect(primary().disabled).toBe(true);
    setupFetch([balanced]);
    await act(async () => { [...host.querySelectorAll("button")].find((item) => item.textContent === "Try again")!.click(); });
    await flush();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(primary().disabled).toBe(false);
  });

  it("disables submit when the rule list is empty", async () => {
    setupFetch([]);
    await renderDialog();
    expect(host.textContent).toContain("Download rules are unavailable. Ask an administrator.");
    expect(primary().disabled).toBe(true);
  });

  it("defaults a manual download to this device, uses device rules, and leaves pocket episodes out", async () => {
    usePocket([{
      id: "pocket-one", path: "Show/S01E01.mkv", name: "Pilot", show: "Show", season: 1, episode: 1,
      titleType: "series", titleId: "tt1", state: "ready", received: 0, size: 1_000_000,
    }]);
    setupFetch([balanced, deviceProfile]);
    const onKept = vi.fn();
    await renderDialog({
      media: { kind: "episode", title: "Show", id: "tt1", poster: "/show.jpg", background: "/wide.jpg" },
      episodes: [
        { id: "tt1:1:1", season: 1, episode: 1, title: "Pilot" },
        { id: "tt1:1:2", season: 1, episode: 2, title: "Second" },
      ],
      onKept,
    });
    expect(host.querySelector<HTMLInputElement>('input[name="save-place"][value="device"]')?.checked).toBe(true);
    expect(host.querySelector<HTMLInputElement>('input[name="save-place"][value="server"]')).not.toBeNull();
    expect(host.querySelector('[role="radiogroup"][aria-label="Where to"]')?.textContent).toContain("This device");
    expect(host.querySelector('[role="radiogroup"][aria-label="Where to"]')?.textContent).toContain("Server library");
    expect(host.querySelector(".save-target-preview")).toBeNull();
    expect(selectedProfile()).toBe("device");
    expect(primary().textContent).toBe("Save");
    await act(async () => { primary().click(); await Promise.resolve(); });
    expect(pocketPost).toHaveBeenLastCalledWith({
      type: "keep",
      titles: [{
        kind: "catalogue", type: "series", id: "tt1", videoId: "tt1:1:2", title: "Show",
        season: 1, episode: 2, episodeTitle: "Second", poster: "/show.jpg", background: "/wide.jpg",
        profile: { profileId: "device", revision: 3 },
      }],
    });
    expect(onKept).toHaveBeenCalledWith(1);
  });

  it("sends the selected source id when the exact source is kept on this device", async () => {
    usePocket();
    setupFetch([deviceProfile]);
    await renderDialog({
      type: "movie",
      media: { kind: "movie", title: "Film", id: "tt-film", year: 1999 },
      episodes: [{ id: "tt-film" }],
      exactSource: { stream: selectedStream, label: "1080p · English", preferred: true },
    });
    await act(async () => { primary().click(); await Promise.resolve(); });
    expect(pocketPost).toHaveBeenLastCalledWith({
      type: "keep",
      titles: [{
        kind: "catalogue", type: "movie", id: "tt-film", videoId: "tt-film", title: "Film", year: 1999,
        sourceId: "selected-source",
      }],
    });
  });

  it("says that an episode is already on this device instead of a dead button alone", async () => {
    usePocket([{
      id: "pocket-one", path: "Show/S01E01.mkv", name: "Pilot", show: "Show", season: 1, episode: 1,
      titleType: "series", titleId: "tt1", state: "ready", received: 0, size: 1_000_000,
    }]);
    setupFetch([balanced, deviceProfile]);
    await renderDialog({
      media: { kind: "episode", title: "Show", id: "tt1" },
      episodes: [{ id: "tt1:1:1", season: 1, episode: 1, title: "Pilot" }],
      exactSource: { stream: selectedStream, label: "1080p · English", preferred: true },
      onExactSave: vi.fn(),
    });
    expect(primary().disabled).toBe(true);
    expect(host.querySelector(".dialog-foot")!.textContent).toContain("This is already on this device.");
    expect(host.querySelector(".dialog-foot")!.textContent).not.toContain("Sources are");
    await act(async () => { host.querySelector<HTMLInputElement>('input[name="save-place"][value="server"]')!.click(); });
    expect(primary().disabled).toBe(false);
    expect(host.querySelector(".dialog-foot")!.textContent).not.toContain("This is already on this device.");
  });

  it("offers a file the server has only for the device, and rules for its library", async () => {
    usePocket();
    setupFetch([balanced, deviceProfile]);
    const onExactSave = vi.fn();
    await renderDialog({
      exactSource: { stream: selectedStream, label: "Pilot.mkv", preferred: true, queueable: false }, onExactSave,
    });
    const exact = () => host.querySelector<HTMLInputElement>('input[value="exact-source"]');
    expect(exact()?.checked).toBe(true);
    await act(async () => { host.querySelector<HTMLInputElement>('input[name="save-place"][value="server"]')!.click(); });
    expect(exact()).toBeNull();
    expect(host.querySelector<HTMLInputElement>('input[name="download-rules"]:checked')?.value).toBe(balanced.id);
    await act(async () => { primary().click(); await Promise.resolve(); });
    expect(onExactSave).not.toHaveBeenCalled();
  });

  it("remembers the save place for the next dialog and hides server rules without the library right", async () => {
    usePocket();
    setupFetch([balanced, deviceProfile]);
    await renderDialog();
    await act(async () => { host.querySelector<HTMLInputElement>('input[name="save-place"][value="server"]')!.click(); });
    await act(async () => { primary().click(); await Promise.resolve(); });
    expect(window.localStorage.getItem("stremio-offline-save-place")).toBe("server");

    act(() => root.unmount());
    root = createRoot(host);
    setupFetch([deviceProfile]);
    await renderDialog();
    expect(host.querySelector('input[name="save-place"][value="server"]')).toBeNull();
    expect(host.textContent).not.toContain("Server library");
    expect(host.querySelector<HTMLInputElement>('input[name="save-place"][value="device"]')?.checked).toBe(true);
  });

  it("uses the bulk default, otherwise Balanced", async () => {
    setupFetch([balanced, best, myLanguage]);
    await renderDialog({ downloadSourceProfileId: "best" });
    expect(selectedProfile()).toBe("best");
    act(() => root.unmount());
    root = createRoot(host);
    setupFetch([balanced, best, myLanguage]);
    await renderDialog();
    expect(selectedProfile()).toBe("balanced");
  });

  it("uses the follow default, otherwise My language only", async () => {
    setupFetch([balanced, best, myLanguage]);
    await renderDialog({ followSourceProfileId: "best", follow: { followId: "f1" } });
    expect(selectedProfile()).toBe("best");
    act(() => root.unmount());
    root = createRoot(host);
    setupFetch([balanced, best, myLanguage]);
    await renderDialog({ follow: { followId: "f1" } });
    expect(selectedProfile()).toBe("my-language");
  });

  it("shows grace only for preferred audio and sends graceDays", async () => {
    setupFetch([balanced, myLanguage, anyLanguage]);
    await renderDialog({ follow: { followId: "f1" } });
    expect(host.querySelector('select[aria-label="Wait for audio in my language"]')).toBeNull();
    await act(async () => {
      host.querySelector<HTMLInputElement>('input[name="download-rules"][value="any-language"]')!.click();
    });
    expect(host.querySelector('select[aria-label="Wait for audio in my language"]')).toBeNull();
    await act(async () => {
      host.querySelector<HTMLInputElement>('input[name="download-rules"][value="balanced"]')!.click();
    });
    const grace = host.querySelector<HTMLSelectElement>('select[aria-label="Wait for audio in my language"]')!;
    expect(grace.value).toBe("2");
    await act(async () => { grace.value = "7"; grace.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => { primary().click(); await Promise.resolve(); });
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")!;
    const body = JSON.parse(String((patch[1] as RequestInit).body));
    expect(body.autoDownload.graceDays).toBe(7);
    expect(body.autoDownload.selection).toEqual({ profile: { profileId: "balanced", revision: 3 } });
  });

  it("names the chosen language in the grace label", async () => {
    setupFetch([english, balanced]);
    await renderDialog({ follow: { followId: "f1" }, followSourceProfileId: "english" });
    expect(host.querySelector('select[aria-label="Wait for audio in English"]')).not.toBeNull();
  });

  it("writes the chosen language in lower case inside a Czech label", async () => {
    setLocale("cs");
    setupFetch([english, balanced]);
    await renderDialog({ follow: { followId: "f1" }, followSourceProfileId: "english" });
    expect(host.querySelector('select[aria-label="Čekat na zvukovou stopu: angličtina"]')).not.toBeNull();
  });

  it("shows the legacy note and saves the preselected profile", async () => {
    const legacy: FollowAutoDownload = {
      enabledAt: "2024-01-01T00:00:00.000Z", startMode: "new",
      selection: { addonKeys: ["old"], sourceStrategy: "priority", audioLanguage: "cs", subtitleMode: "off" },
    };
    setupFetch([balanced, myLanguage]);
    await renderDialog({ follow: { followId: "f1", initial: legacy } });
    expect(host.textContent).toContain("This follow uses the original settings. Saving switches it to download rules.");
    expect(selectedProfile()).toBe("balanced");
    await act(async () => { primary().click(); await Promise.resolve(); });
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")!;
    expect(JSON.parse(String((patch[1] as RequestInit).body)).autoDownload.selection)
      .toEqual({ profile: { profileId: "balanced", revision: 3 } });
  });

  it("remembers the selected rule for the matching mode and never calls follow defaults", async () => {
    const remember = vi.fn().mockResolvedValue(undefined);
    setupFetch([balanced, best]);
    await renderDialog({ downloadSourceProfileId: "balanced", onRememberDownloadSourceProfile: remember });
    await act(async () => { host.querySelector<HTMLInputElement>('input[name="download-rules"][value="best"]')!.click(); });
    const checkbox = host.querySelector<HTMLInputElement>('input[aria-label="Use as default for manual downloads"]')!;
    await act(async () => { checkbox.click(); primary().click(); await Promise.resolve(); await Promise.resolve(); });
    expect(remember).toHaveBeenCalledWith("best");
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/follows/defaults")).toBe(false);
  });

  it("keeps an existing follow's rule ahead of its default", async () => {
    const initial: FollowAutoDownload = {
      enabledAt: "2024-01-01T00:00:00.000Z", startMode: "new",
      selection: { addonKeys: ["old"], sourceStrategy: "priority", audioLanguage: "cs", subtitleMode: "off" },
      sourceProfile: { profileId: "balanced", revision: 2 },
    };
    setupFetch([balanced, best, myLanguage]);
    await renderDialog({ followSourceProfileId: "best", follow: { followId: "f1", initial } });
    expect(selectedProfile()).toBe("balanced");
  });

  it("gets its rules and episodes although the page behind redraws while they are read", async () => {
    let answer = () => undefined as void;
    fetchMock.mockImplementation((url: string) => String(url) === "/api/source-profiles"
      ? new Promise((done) => { answer = () => done(json({ profiles: [balanced, best] })); })
      : Promise.resolve(json({ path: "", folders: [] })));
    const draw = (episodes: ComponentProps<typeof SeriesDownloadDialog>["episodes"]) => act(async () => {
      root.render(<SeriesDownloadDialog type="series" label="Show" title="Show" libraries={[]} episodes={episodes}
        follow={{ create: { metaId: "tt1", name: "Show" }, onFollowed: () => undefined }} onClose={() => undefined}/>);
    });
    const choose = (selector: string) => act(async () => { host.querySelector<HTMLInputElement>(selector)!.click(); });
    await draw([]);
    await choose('input[type="radio"][value="download"]');
    await choose('input[name="follow-start"][value="from"]');
    await draw([{ id: "tt1:1:1", season: 1, episode: 1 }, { id: "tt1:1:2", season: 1, episode: 2 }]);
    await act(async () => { answer(); });
    await flush();
    expect(host.querySelectorAll('input[name="download-rules"]')).toHaveLength(2);
    expect([...host.querySelector('input[name="follow-start"]')!.closest("section")!.querySelectorAll("select")].slice(-2).map((select) => select.value), "season and episode").toEqual(["1", "1"]);
    expect(host.querySelector<HTMLButtonElement>(".dialog-foot button.primary")!.disabled).toBe(false);
  });

  it("asks for the preview of a follow once, however often the page behind redraws", async () => {
    vi.useFakeTimers();
    try {
      setupFetch([balanced]);
      const preview = vi.spyOn(api, "followPreview").mockResolvedValue({ count: 4, episodes: [] });
      const draw = () => act(async () => {
        root.render(<SeriesDownloadDialog type="series" label="Show" title="Show" libraries={[]} episodes={[{ id: "tt1:1:1", season: 1, episode: 1 }]}
          follow={{ followId: "f1" }} onClose={() => undefined}/>);
      });
      for (let turn = 0; turn < 4; turn += 1) {
        await draw();
        await act(async () => { await vi.advanceTimersByTimeAsync(200); });
      }
      expect(preview).toHaveBeenCalledTimes(1);
      preview.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says when the preview could not be read instead of promising that nothing downloads", async () => {
    vi.useFakeTimers();
    try {
      setupFetch([balanced]);
      const preview = vi.spyOn(api, "followPreview").mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ count: 4, episodes: [] });
      await act(async () => {
        root.render(<SeriesDownloadDialog type="series" label="Show" title="Show" libraries={[]} episodes={[{ id: "tt1:1:1", season: 1, episode: 1 }]}
          follow={{ followId: "f1" }} onClose={() => undefined}/>);
      });
      expect(host.textContent).not.toContain(t("follow.previewNone"));
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(host.textContent).toContain(t("follow.previewFailed"));
      expect(host.textContent).not.toContain(t("follow.previewNone"));
      const retry = [...host.querySelectorAll("button")].find((button) => button.textContent === t("common.retry"))!;
      await act(async () => { retry.click(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(400); });
      expect(host.textContent).toContain(t("follow.previewCount", { count: 4 }));
      preview.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not promise that nothing downloads before the episodes are known", async () => {
    setupFetch([balanced]);
    const draw = (episodes: Array<{ id: string; season: number; episode: number; released: string }>) => act(async () => {
      root.render(<SeriesDownloadDialog type="series" label="Show" title="Show" libraries={[]} episodes={episodes}
        follow={{}} onClose={() => undefined}/>);
    });
    await draw([]);
    await act(async () => { host.querySelector<HTMLInputElement>('input[name="follow-start"][value="ahead"]')!.click(); });
    expect(host.textContent).toContain(t("follow.previewFailed"));
    expect(host.textContent).not.toContain(t("follow.previewNone"));
    await draw([{ id: "tt1:1:1", season: 1, episode: 1, released: "2020-01-01T00:00:00Z" }]);
    expect(host.textContent).toContain(t("follow.previewCount", { count: 1 }));
  });

  it("sends an ahead start rule and administrator retention", async () => {
    setupFetch([myLanguage]);
    await renderDialog({ canRetain: true, follow: { followId: "f1" } });
    await act(async () => { host.querySelector<HTMLInputElement>('input[name="follow-start"][value="ahead"]')!.click(); });
    const ahead = host.querySelector<HTMLSelectElement>('select[aria-label="Keep episodes ready from where I am watching"]')!;
    const retention = host.querySelector<HTMLSelectElement>('select[aria-label="After watching"]')!;
    await act(async () => {
      ahead.value = "5"; ahead.dispatchEvent(new Event("change", { bubbles: true }));
      retention.value = "7"; retention.dispatchEvent(new Event("change", { bubbles: true }));
      primary().click(); await Promise.resolve();
    });
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")!;
    expect(JSON.parse(String((patch[1] as RequestInit).body))).toMatchObject({
      retention: { afterWatchedDays: 7 },
      autoDownload: { startMode: "ahead", aheadCount: 5 },
    });
  });

  it("creates a notify-only follow without loading rules or saving follow defaults", async () => {
    setupFetch([balanced]);
    await renderDialog({ follow: { create: { metaId: "tt1", name: "Show", addonKey: "catalog" }, onFollowed: vi.fn() } });
    await act(async () => { primary().click(); await Promise.resolve(); });
    const post = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "POST")!;
    expect(JSON.parse(String((post[1] as RequestInit).body)).addonKey).toBe("catalog");
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/source-profiles")).toBe(false);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/follows/defaults")).toBe(false);
  });

  it("creates a follow and enables automatic downloads with one rules selection", async () => {
    setupFetch([balanced]);
    await renderDialog({ follow: { create: { metaId: "tt1", name: "Show" }, onFollowed: vi.fn() } });
    await act(async () => { host.querySelector<HTMLInputElement>('input[name="follow-mode"][value="download"]')!.click(); });
    await flush();
    await act(async () => { primary().click(); await Promise.resolve(); await Promise.resolve(); });
    const methods = fetchMock.mock.calls.filter(([url]) => String(url).startsWith("/api/follows"))
      .map(([url, init]) => `${(init as RequestInit | undefined)?.method ?? "GET"} ${String(url)}`);
    expect(methods).toEqual(["POST /api/follows", "PATCH /api/follows/f1"]);
  });

  it("uses film wording and hides start and retention controls for a film", async () => {
    setupFetch([balanced]);
    await renderDialog({ type: "movie", episodes: [{ id: "tt9" }], follow: { create: { metaId: "tt9", name: "Film" } }, canRetain: true });
    expect(host.querySelector("h2")?.textContent).toBe("Follow film");
    await act(async () => { host.querySelector<HTMLInputElement>('input[name="follow-mode"][value="download"]')!.click(); });
    await flush();
    expect(host.textContent).toContain("720p–1080p · prefer my language · up to ~15 GB per film");
    expect(host.querySelector('input[name="follow-start"]')).toBeNull();
    expect(host.querySelector('select[aria-label="After watching"]')).toBeNull();
  });

  it("puts the exact source first and preselects it when it was explicitly picked", async () => {
    setupFetch([balanced, best]);
    await renderDialog({
      exactSource: { stream: selectedStream, label: "1080p · English", preferred: true },
      onRememberDownloadSourceProfile: vi.fn(),
    });
    const choices = [...host.querySelectorAll<HTMLInputElement>('input[name="download-rules"]')];
    expect(choices[0]?.value).toBe("exact-source");
    expect(choices[0]?.checked).toBe(true);
    expect(host.textContent).toContain("Selected source");
    expect(host.textContent).toContain("1080p · English");
    expect(host.querySelector('input[aria-label="Use as default for manual downloads"]')).toBeNull();
  });

  it("opens on the selected source the first time, even without an explicit pick", async () => {
    setupFetch([balanced, best]);
    await renderDialog({ exactSource: { stream: selectedStream, label: "1080p · English", preferred: false } });
    const choices = [...host.querySelectorAll<HTMLInputElement>('input[name="download-rules"]')];
    expect(choices[0]?.value).toBe("exact-source");
    expect(choices[0]?.checked).toBe(true);
  });

  it("remembers the last choice of the one-title dialog for the next time", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    setupFetch([balanced, best]);
    await renderDialog({ exactSource: { stream: selectedStream, label: "1080p · English", preferred: false }, onSubmit });
    await act(async () => { host.querySelector<HTMLInputElement>('input[name="download-rules"][value="best"]')!.click(); });
    await act(async () => { primary().click(); await Promise.resolve(); await Promise.resolve(); });
    expect(onSubmit).toHaveBeenCalled();
    act(() => root.unmount());
    root = createRoot(host);

    setupFetch([balanced, best]);
    await renderDialog({ exactSource: { stream: selectedStream, label: "1080p · English", preferred: false } });
    expect(host.querySelector<HTMLInputElement>('input[name="download-rules"][value="exact-source"]')!.checked).toBe(false);
    expect(selectedProfile()).toBe("best");
  });

  it("remembers a movie destination after a successful rule download", async () => {
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    setupFetch([balanced]);
    await renderDialog({
      type: "movie", title: "Heat", episodes: [{ id: "tt-film" }],
      libraries: [movieLibrary, archiveLibrary], onSubmit,
    });
    await act(async () => {
      [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
        .find((input) => input.closest("label")?.textContent?.includes("Somewhere else"))!.click();
    });
    await act(async () => {
      [...host.querySelectorAll<HTMLButtonElement>(".move-libraries button")]
        .find((button) => button.textContent?.includes("Archive"))!.click();
    });
    await act(async () => { primary().click(); await Promise.resolve(); await Promise.resolve(); });

    expect(onSubmit).toHaveBeenCalledWith(
      { profile: { profileId: "balanced", revision: 3 } },
      { libraryId: "lib_archive", subfolder: "", layout: "structured" },
    );
    expect(JSON.parse(window.localStorage.getItem("stremio-offline-save-target-movie")!)).toEqual({
      libraryId: "lib_archive", subfolder: "", layout: "structured",
    });

    act(() => root.unmount());
    root = createRoot(host);
    setupFetch([balanced]);
    await renderDialog({ type: "movie", title: "Heat", episodes: [{ id: "tt-film" }], libraries: [movieLibrary, archiveLibrary] });
    expect([...host.querySelectorAll(".move-libraries button")]
      .find((button) => button.textContent?.includes("Archive"))!.getAttribute("aria-pressed")).toBe("true");
  });

  it.each([false, true])("keeps the storage rule for an existing follow without a pinned library (late libraries: %s)", async (late) => {
    const remembered = JSON.stringify({ libraryId: "lib_archive", subfolder: "Shows", layout: "flat" });
    window.localStorage.setItem("stremio-offline-save-target-series", remembered);
    const libraries = [{ ...archiveLibrary, type: "mixed" as const }];
    const initial: FollowAutoDownload = {
      enabledAt: "2024-01-01T00:00:00.000Z", startMode: "new",
      selection: { addonKeys: ["old"], sourceStrategy: "priority", audioLanguage: "cs", subtitleMode: "off" },
    };
    const follow = { followId: "f1", initial };
    setupFetch([balanced]);
    if (late) await renderDialog({ follow });
    await renderDialog({ libraries, follow });
    await act(async () => { primary().click(); });
    const patch = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PATCH")!;
    expect(JSON.parse(String((patch[1] as RequestInit).body)).autoDownload.target).toBeUndefined();
    expect(window.localStorage.getItem("stremio-offline-save-target-series")).toBe(remembered);
  });

  it("keeps an existing follow's target and does not overwrite the remembered default", async () => {
    const remembered = { libraryId: "lib_archive", subfolder: "Shows", layout: "flat" };
    window.localStorage.setItem("stremio-offline-save-target-series", JSON.stringify(remembered));
    const films = { ...movieLibrary, type: "mixed" as const, defaultSeries: true };
    const archive = { ...archiveLibrary, type: "mixed" as const, defaultSeries: false };
    const initial: FollowAutoDownload = {
      enabledAt: "2024-01-01T00:00:00.000Z", startMode: "new",
      selection: {
        addonKeys: [], sourceStrategy: "priority", audioLanguage: "en", subtitleMode: "off",
        targetSettings: { libraryId: "lib_films", subfolder: "Current", layout: "structured" },
      },
      sourceProfile: { profileId: "balanced", revision: 3 },
    };
    setupFetch([balanced]);
    await renderDialog({ libraries: [films, archive], follow: { followId: "f1", initial } });
    expect([...host.querySelectorAll(".move-libraries button")]
      .find((button) => button.textContent?.includes("Films"))!.getAttribute("aria-pressed")).toBe("true");

    await act(async () => { primary().click(); await Promise.resolve(); await Promise.resolve(); });

    expect(JSON.parse(window.localStorage.getItem("stremio-offline-save-target-series")!)).toEqual(remembered);
  });

  it("falls back to the selected source when the remembered rules were deleted", async () => {
    window.localStorage.setItem("stremio-offline-single-download-choice", "gone");
    setupFetch([balanced, best]);
    await renderDialog({ exactSource: { stream: selectedStream, label: "1080p · English", preferred: false } });
    expect(host.querySelector<HTMLInputElement>('input[name="download-rules"][value="exact-source"]')!.checked).toBe(true);
  });

  it("keeps the dialog open and preserves both choices when the exact source fails to queue", async () => {
    const onExactSave = vi.fn().mockResolvedValue(false);
    const onClose = vi.fn();
    setupFetch([balanced]);
    await renderDialog({
      type: "movie", episodes: [{ id: "tt-film" }], libraries: [movieLibrary],
      exactSource: { stream: selectedStream, label: "1080p · English", preferred: true },
      onExactSave, onClose,
    });
    const somewhereElse = [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
      .find((input) => input.closest("label")?.textContent?.includes("Somewhere else"))!;
    await act(async () => { somewhereElse.click(); });
    await act(async () => { primary().click(); });
    expect(onExactSave).toHaveBeenCalledWith(expect.objectContaining({ libraryId: "lib_films" }));
    expect(window.localStorage.getItem("stremio-offline-save-target-movie")).toBeNull();
    expect(window.localStorage.getItem("stremio-offline-single-download-choice")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(primary().disabled).toBe(false);
  });

  it("saves the exact source with the chosen target and does not submit a rule", async () => {
    const onExactSave = vi.fn().mockResolvedValue(true);
    const onSubmit = vi.fn().mockResolvedValue(undefined);
    setupFetch([balanced]);
    await renderDialog({
      type: "movie",
      episodes: [{ id: "tt-film" }],
      libraries: [movieLibrary],
      exactSource: { stream: selectedStream, label: "1080p · English", preferred: true },
      onExactSave,
      onSubmit,
    });
    const somewhereElse = [...host.querySelectorAll<HTMLInputElement>('input[type="radio"]')]
      .find((input) => input.closest("label")?.textContent?.includes("Somewhere else"))!;
    await act(async () => { somewhereElse.click(); });
    await act(async () => { primary().click(); await Promise.resolve(); });
    expect(onExactSave).toHaveBeenCalledWith(expect.objectContaining({ libraryId: "lib_films" }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem("stremio-offline-save-target-movie")!)).toEqual({
      libraryId: "lib_films", subfolder: "", layout: "structured",
    });
  });

  it("submits a film through the bulk API when a rule is selected", async () => {
    setupFetch([balanced]);
    await renderDialog({
      type: "movie",
      title: "Heat",
      episodes: [{ id: "tt-film" }],
      exactSource: { stream: selectedStream, label: "1080p · English", preferred: false },
      onSubmit: async (selection, target) => {
        await api.downloadBulk("Heat", "movie", [{ id: "tt-film" }], selection, { id: "tt-film", metaType: "movie" }, target);
      },
    });
    await act(async () => { host.querySelector<HTMLInputElement>('input[name="download-rules"][value="balanced"]')!.click(); });
    await act(async () => { primary().click(); await Promise.resolve(); await Promise.resolve(); });
    const bulk = fetchMock.mock.calls.find(([url, init]) => String(url) === "/api/downloads/bulk" && (init as RequestInit | undefined)?.method === "POST")!;
    expect(JSON.parse(String((bulk[1] as RequestInit).body))).toMatchObject({
      type: "movie",
      episodes: [{ id: "tt-film" }],
      media: { id: "tt-film", metaType: "movie" },
    });
  });

  it.each([
    { type: "movie", episodes: [{ id: "tt-film" }], expected: "Download film" },
    { type: "series", episodes: [{ id: "tt-show:1:1", season: 1, episode: 1 }], expected: "Download episode" },
    { type: "series", episodes: [{ id: "tt-show:1:1", season: 1, episode: 1 }, { id: "tt-show:1:2", season: 1, episode: 2 }], expected: "Download series" },
  ])("uses the one-title title for $expected", async ({ type, episodes, expected }) => {
    setupFetch([balanced]);
    await renderDialog({ type, episodes });
    expect(host.querySelector("h2")?.textContent).toBe(expected);
  });
});

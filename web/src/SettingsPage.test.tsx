import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MdblistSettings, SettingsPage } from "./SettingsPage";
import { ApiError } from "./api";
import { setLocale } from "./i18n";
import { en } from "./i18n/en";
import type { Addon, Session, Settings as AppSettings, SourceProfile } from "./types";
import { DEFAULT_SUBTITLE_STYLE } from "./subtitle-style";
import { SETTINGS_SECTION_EVENT, openSettingsSection } from "./settings-sections";
import { noteNetwork, resetNetworkForTests } from "./network-place";
import { listenToPocket } from "./pocket";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const notificationStub = (url: string) => {
  if (url === "/api/backups") return Promise.resolve(json({ schedule: "weekly", kept: 4, folder: "/data/backups", running: false, backups: [] }));
  if (url === "/api/notifications/settings") {
    return Promise.resolve(json({ available: false, prefs: {}, destinations: [], channels: { ntfy: false }, admin: false }));
  }
  if (url === "/api/notifications/admin") {
    return Promise.resolve(json({ available: false, ntfy: { enabled: false, server: "", allowLan: false, tokenSet: false } }));
  }
};

const settings = (over: Partial<AppSettings> = {}): AppSettings => ({
  concurrentDownloads: 1, parallelPerProvider: 1, downloadSegments: 2,
  uiLanguage: "en", audioLanguage: "en", subtitleLanguage: "en", downloadTitleLanguage: "ui",
  mergeByName: true, streamSort: "rule:balanced", trackProgress: true, showResumeRow: true,
  upNextAt: "end", skipSegmentsAuto: false,
  libraryAutoScan: true, libraryScanPauseOnDownload: false, secureMode: true, addonRefreshHours: 24,
  tileSize: "medium",
  catalogTileShape: "poster", libraryTileShape: "poster", favoritesTileShape: "poster", resumeTileShape: "poster", followingTileShape: "poster", listsTileShape: "poster", homeTileShape: "wide", searchTileShape: "poster",
  startView: "catalog", libraryShelf: "resume", realDebridConfigured: false, tmdbConfigured: false, ...over,
});

const sourceProfiles: SourceProfile[] = [
  { id: "balanced", nameKey: "rules.preset.balanced", template: "rules", revision: 1, operations: ["downloadToLibrary", "play"], policy: {} as SourceProfile["policy"] },
  { id: "best", nameKey: "rules.preset.best", template: "rules", revision: 1, operations: ["downloadToLibrary", "play"], policy: {} as SourceProfile["policy"] },
  { id: "my-language", nameKey: "rules.preset.myLanguage", template: "rules", revision: 1, operations: ["downloadToLibrary", "play"], policy: {} as SourceProfile["policy"] },
];

const addonFixtures: Addon[] = [
  {
    key: "both", role: "both", enabled: true, globalSearch: true,
    displayUrl: "https://both.test/manifest.json",
    manifest: { id: "org.both", name: "Both addon", version: "1.0.0", resources: ["catalog", "stream"], catalogs: [{ id: "top", type: "movie" }] },
  },
  {
    key: "catalog", role: "catalog", enabled: true, globalSearch: true,
    displayUrl: "https://catalog.test/manifest.json",
    manifest: { id: "org.catalog", name: "Catalogue addon", version: "1.0.0", resources: ["catalog"], catalogs: [{ id: "new", type: "series" }] },
  },
];

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  setLocale("en");
  resetNetworkForTests();
  sessionStorage.clear();
  localStorage.clear();
  document.documentElement.removeAttribute("style");
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    const notifications = notificationStub(url);
    if (notifications) return notifications;
    if (url.includes("/api/home/layout")) {
      return Promise.resolve(json({ rows: [], layout: { order: [], hidden: [], feeds: [] } }));
    }
    return Promise.resolve(json({ saveHistory: true, liveSearch: true, defaultOrder: "source", recent: [] }));
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetNetworkForTests();
});

const render = async (
  over: Partial<AppSettings> = {},
  restricted = false,
  role: Session["role"] = "user",
  profiles: SourceProfile[] | null = sourceProfiles,
  deviceStreamSort: string | null = null,
  sessionOver: Partial<Session> = {},
  deviceStreamSortAway: string | null = null,
  onImported: (backup: unknown, skipMissing?: boolean) => Promise<string | undefined> = vi.fn(async () => undefined),
) => {
  const onSave = vi.fn(() => Promise.resolve());
  const onDeviceStreamSort = vi.fn();
  const onDeviceStreamSortAway = vi.fn();
  const onAddonsChanged = vi.fn(() => Promise.resolve());
  await act(async () => {
    root.render(<SettingsPage build={null} restricted={restricted} settings={settings(over)} search={null}
      deviceStreamSort={deviceStreamSort} onDeviceStreamSort={onDeviceStreamSort}
      deviceStreamSortAway={deviceStreamSortAway} onDeviceStreamSortAway={onDeviceStreamSortAway}
      onSearch={vi.fn()} languages={[{ code: "en", name: "English" }]} libraries={[]} addons={addonFixtures}
      session={{ username: "bob", role, ...sessionOver }} onSession={vi.fn()} onSave={onSave} sourceProfiles={profiles}
      onImported={onImported} onLibrariesChanged={vi.fn()} onAddonsChanged={onAddonsChanged}
      onNotify={vi.fn()} onError={vi.fn()}/>);
  });
  return { onSave, onDeviceStreamSort, onDeviceStreamSortAway, onAddonsChanged };
};

const settingsTabs = () => host.querySelectorAll<HTMLButtonElement>('[role="tablist"] [role="tab"]');

const tab = (name: string) => {
  const button = [...settingsTabs()]
    .find((candidate) => candidate.querySelector("span > span")?.textContent?.trim() === name);
  expect(button, `the ${name} tab is on screen`).toBeTruthy();
  return button!;
};

const selectTab = async (name: string) => {
  await act(async () => { tab(name).click(); await Promise.resolve(); });
};

const selectedTab = () => [...settingsTabs()].find((candidate) => candidate.getAttribute("aria-selected") === "true");

const stubSourceProfiles = () => {
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    const notifications = notificationStub(url);
    if (notifications) return notifications;
    if (url === "/api/source-profiles") return Promise.resolve(json({ profiles: sourceProfiles }));
    if (url === "/api/admin/source-profiles") return Promise.resolve(json({ profiles: sourceProfiles }));
    if (url === "/api/addons") return Promise.resolve(json([]));
    if (url === "/api/libraries") return Promise.resolve(json([]));
    if (url === "/api/media-servers/libraries") return Promise.resolve(json({ libraries: [] }));
    if (url.includes("/api/home/layout")) {
      return Promise.resolve(json({ rows: [], layout: { order: [], hidden: [], feeds: [] } }));
    }
    return Promise.resolve(json({ saveHistory: true, liveSearch: true, defaultOrder: "source", recent: [] }));
  }));
};

const startView = () => host.querySelector<HTMLSelectElement>('select[aria-label="Start page"]')!;

const adminSections = [
  "General",
  "Appearance and browsing",
  "Home screen",
  "Playback and subtitles",
  "Sources and downloads",
  "Search and history",
  "Notifications",
  "Account",
  "Libraries",
  "Addons",
  "Source selection rules",
  "Downloads",
  "Away from home",
  "Users",
  "Security and privacy",
  "Services and notification channels",
  "Backup",
  "Diagnostics",
];
const userSections = adminSections.slice(0, 8);

describe("SettingsPage tabs", () => {
  it("shows an administrator all eighteen grouped sections with Addons after Libraries", async () => {
    await render({}, false, "admin");
    expect([...settingsTabs()].map((candidate) =>
      candidate.querySelector("span > span")?.textContent?.trim()))
      .toEqual(adminSections);
    const names = [...settingsTabs()].map((candidate) =>
      candidate.querySelector("span > span")?.textContent?.trim());
    expect(names.indexOf("Addons")).toBe(names.indexOf("Libraries") + 1);
    expect(names.indexOf("Addons")).toBe(names.indexOf("Source selection rules") - 1);
    expect([...host.querySelectorAll(".settings-group-label")].map((label) => label.textContent))
      .toEqual(["My preferences", "Server administration"]);
    expect(selectedTab()?.id).toBe("settings-tab-general");
  });

  it("shows an ordinary account exactly the eight personal sections", async () => {
    await render();
    expect([...settingsTabs()].map((candidate) =>
      candidate.querySelector("span > span")?.textContent?.trim()))
      .toEqual(userSections);
    expect(host.querySelector(".settings-group-server")).toBeNull();
  });

  it("shows the administrator addons list, refresh interval and add toggle", async () => {
    await render({}, false, "admin");
    await selectTab("Addons");
    const section = host.querySelector<HTMLElement>(".addons-section")!;
    expect(section.textContent).toContain("Both addon");
    expect(section.textContent).toContain("Catalogue addon");
    expect(section.querySelector(`select[aria-label="${en["settings.addonRefreshLabel"]}"]`)).not.toBeNull();
    expect(section.querySelector("form.addon-form")).toBeNull();
    const add = [...section.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === en["addons.addAddon"])!;
    expect(add.getAttribute("aria-expanded")).toBe("false");
    await act(async () => { add.click(); });
    expect(add.getAttribute("aria-expanded")).toBe("true");
    expect(section.querySelector("form.addon-form input")).not.toBeNull();
  });

  it("offers protected sources to an administrator, switched off until they decide", async () => {
    const { onSave } = await render({}, false, "admin");
    await selectTab("Addons");
    const choice = () => host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.protectedPlayback"]}"]`);
    expect(choice()?.value).toBe("0");
    await act(async () => { choice()!.value = "1"; choice()!.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onSave).toHaveBeenCalledWith({ protectedPlayback: true });
    await render({ protectedPlayback: true }, false, "admin");
    expect(choice()?.value).toBe("1");
    await render({}, true, "admin");
    expect(choice()).toBeNull();
  });

  it("keeps Addons visible but read-only for a restricted administrator", async () => {
    await render({}, true, "admin");
    await selectTab("Addons");
    const section = host.querySelector<HTMLElement>(".addons-section")!;
    expect(section.textContent).toContain("Both addon");
    expect([...section.querySelectorAll("button")].some((button) => button.textContent?.trim() === en["addons.addAddon"])).toBe(false);
    expect(section.querySelector(`select[aria-label="${en["settings.addonRefreshLabel"]}"]`)).toBeNull();
    expect(section.querySelector("form.addon-form")).toBeNull();
  });

  it("keeps restricted sections entirely out of the index", async () => {
    await render({}, true, "admin");
    const names = [...settingsTabs()].map((candidate) =>
      candidate.querySelector("span > span")?.textContent?.trim());
    expect(names).toHaveLength(14);
    expect(names).toContain("Addons");
    for (const hidden of ["Notifications", "Source selection rules", "Backup", "Diagnostics"]) {
      expect(names).not.toContain(hidden);
    }
  });

  const pressTab = async (target: HTMLButtonElement, key: string) => {
    await act(async () => {
      target.focus();
      target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    });
  };

  it("uses vertical arrow keys and Home and End with one roving tab stop", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      const notifications = notificationStub(url);
      if (notifications) return notifications;
      if (url.includes("/api/media-servers/libraries")) return Promise.resolve(json({ libraries: [] }));
      if (url.includes("/api/media-servers")) return Promise.resolve(json({ connections: [], keyConfigured: true }));
      if (url.includes("/api/libraries")) return Promise.resolve(json([]));
      if (url.includes("/api/users")) return Promise.resolve(json([]));
      if (url.includes("/api/diagnostics")) return Promise.resolve(json({ error: "fail" }, 500));
      return Promise.resolve(json({}));
    }));

    await render({}, false, "admin");
    expect([...settingsTabs()].filter((candidate) => candidate.tabIndex === 0)).toHaveLength(1);
    await pressTab(tab("General"), "ArrowDown");
    expect(tab("Appearance and browsing").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Appearance and browsing"));
    expect(sessionStorage.getItem("stremio-offline-settings-tab")).toBe("appearance");

    await pressTab(tab("Appearance and browsing"), "ArrowUp");
    expect(tab("General").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("General"));

    await pressTab(tab("General"), "End");
    expect(tab("Diagnostics").getAttribute("aria-selected")).toBe("true");
    expect(document.activeElement).toBe(tab("Diagnostics"));
    expect(sessionStorage.getItem("stremio-offline-settings-tab")).toBe("diagnostics");
    await pressTab(tab("Diagnostics"), "Home");
    expect(tab("General").getAttribute("aria-selected")).toBe("true");
    expect(sessionStorage.getItem("stremio-offline-settings-tab")).toBe("general");
    expect([...settingsTabs()].filter((candidate) => candidate.tabIndex === 0)).toHaveLength(1);
  });

  it("maps old stored section ids to the visible personal sections", async () => {
    stubSourceProfiles();
    sessionStorage.setItem("stremio-offline-settings-tab", "services");
    await render();
    expect(selectedTab()?.id).toBe("settings-tab-general");

    sessionStorage.setItem("stremio-offline-settings-tab", "downloads");
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await render();
    expect(selectedTab()?.id).toBe("settings-tab-sources");

    sessionStorage.setItem("stremio-offline-settings-tab", "libraries");
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await render();
    expect(selectedTab()?.id).toBe("settings-tab-appearance");

    sessionStorage.setItem("stremio-offline-settings-tab", "libraries");
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await render({}, false, "admin");
    expect(selectedTab()?.id).toBe("settings-tab-libraries");
  });

  it("configures the download window for an administrator only", async () => {
    stubSourceProfiles();
    const { onSave } = await render({ serverTimeZone: "Europe/Prague" }, false, "admin");
    await selectTab("Downloads");
    const mode = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.downloadWindow"]}"]`)!;
    expect(mode).not.toBeNull();
    expect(host.textContent).toContain("Europe/Prague");
    await act(async () => { mode.value = "set"; mode.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onSave).toHaveBeenCalledWith({ downloadWindow: { start: "01:00", end: "07:00" } });

    const configured = await render({
      downloadWindow: { start: "01:00", end: "07:00" },
      serverTimeZone: "Europe/Prague",
    }, false, "admin");
    const from = host.querySelector<HTMLInputElement>(`input[aria-label="${en["settings.downloadWindowFrom"]}"]`)!;
    expect(from.type).toBe("time");
    expect(from.step).toBe("60");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(from, "02:00");
      from.dispatchEvent(new Event("input", { bubbles: true }));
      from.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(configured.onSave).toHaveBeenCalledWith({ downloadWindow: { start: "02:00", end: "07:00" } });
    const nextMode = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.downloadWindow"]}"]`)!;
    await act(async () => { nextMode.value = "any"; nextMode.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(configured.onSave).toHaveBeenCalledWith({ downloadWindow: null });
  });

  it("saves times sent with seconds and says when the window cannot be saved", async () => {
    stubSourceProfiles();
    const { onSave } = await render({ downloadWindow: { start: "01:00", end: "07:00" }, serverTimeZone: "Europe/Prague" }, false, "admin");
    await selectTab("Downloads");
    const setValue = async (input: HTMLInputElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const from = host.querySelector<HTMLInputElement>(`input[aria-label="${en["settings.downloadWindowFrom"]}"]`)!;
    await setValue(from, "02:30:00");
    expect(onSave).toHaveBeenLastCalledWith({ downloadWindow: { start: "02:30", end: "07:00" } });
    expect(host.textContent).not.toContain(en["err.downloadWindowInvalid"]);
    onSave.mockClear();
    await setValue(from, "07:00");
    expect(onSave).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(en["err.downloadWindowInvalid"]);
  });

  it("sets the download speed limit for an administrator", async () => {
    stubSourceProfiles();
    const { onSave } = await render({}, false, "admin");
    await selectTab("Downloads");
    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.speedLimit"]}"]`)!;
    expect(select).not.toBeNull();
    expect(select.value).toBe("0");
    await act(async () => { select.value = "20"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onSave).toHaveBeenCalledWith({ downloadSpeedLimitMbps: 20 });

    await render({ downloadSpeedLimitMbps: 50 }, false, "admin");
    expect(host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.speedLimit"]}"]`)!.value).toBe("50");
  });

  it("does not show the speed limit to an ordinary account", async () => {
    await render({}, false, "user");
    expect([...settingsTabs()].some((candidate) =>
      candidate.querySelector("span > span")?.textContent?.trim() === "Downloads")).toBe(false);
    expect(host.querySelector(`select[aria-label="${en["settings.speedLimit"]}"]`)).toBeNull();
  });

  it("does not show the download window to an ordinary account", async () => {
    await render({}, false, "user");
    expect([...settingsTabs()].some((candidate) =>
      candidate.querySelector("span > span")?.textContent?.trim() === "Downloads")).toBe(false);
    expect(host.querySelector(`select[aria-label="${en["settings.downloadWindow"]}"]`)).toBeNull();
    expect(host.querySelector(`input[aria-label="${en["settings.downloadWindowFrom"]}"]`)).toBeNull();
  });

  it("shows the home network setting only to administrators", async () => {
    await render({ homeNetworks: ["100.101.0.0/16"] }, false, "admin");
    expect([...settingsTabs()].some((candidate) =>
      candidate.querySelector("span > span")?.textContent?.trim() === en["settings.section.remote"])).toBe(true);
    await selectTab(en["settings.section.remote"]);
    const field = host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${en["settings.homeNetworkTitle"]}"]`)!;
    expect(field.value).toBe("100.101.0.0/16");
    expect(field.placeholder).toBe("100.101.0.0/16");
    expect(host.textContent).toContain(en["settings.homeNetworkHint"]);
    expect(host.textContent).toContain(en["settings.homeNetworkCheck"]);

    await render({}, false, "user");
    expect([...settingsTabs()].some((candidate) =>
      candidate.querySelector("span > span")?.textContent?.trim() === en["settings.section.remote"])).toBe(false);
    expect(host.querySelector(`textarea[aria-label="${en["settings.homeNetworkTitle"]}"]`)).toBeNull();
  });

  it("shows and saves the administrator's remote quality default", async () => {
    const { onSave } = await render({ remoteQualityDefault: 720, conversion: "hardware", bitrateControl: true }, false, "admin");
    await selectTab(en["settings.section.remote"]);
    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.remoteQualityDefault"]}"]`)!;
    expect(select.value).toBe("720");
    expect([...select.options].map((option) => option.textContent)).toEqual([
      en["settings.remoteQualityNone"], "1080p", "720p", "480p",
    ]);
    expect(host.textContent).toContain(en["settings.remoteQualityDefaultHint"]);

    await act(async () => {
      select.value = "";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSave).toHaveBeenCalledWith({ remoteQualityDefault: null });
    await act(async () => {
      select.value = "480";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSave).toHaveBeenCalledWith({ remoteQualityDefault: 480 });

    await render({ remoteQualityDefault: 720 }, false, "user");
    expect(host.querySelector(`select[aria-label="${en["settings.remoteQualityDefault"]}"]`)).toBeNull();
  });

  it("shows one converter warning for pending, software, unavailable and VAAPI bitrate control", async () => {
    const cases = [
      [{ conversion: "pending" as const }, en["settings.remoteConversionPending"]],
      [{ conversion: "software" as const }, en["settings.remoteConversionSoftware"]],
      [{ conversion: "none" as const }, en["settings.remoteConversionNone"]],
      [{ conversion: "hardware" as const, bitrateControl: false }, en["settings.remoteNoBitrateControl"]],
    ] as const;
    for (const [over, expected] of cases) {
      await render(over, false, "admin");
      await selectTab(en["settings.section.remote"]);
      const statuses = [...host.querySelectorAll<HTMLElement>(".remote-settings-section [role=\"status\"]")];
      expect(statuses).toHaveLength(1);
      expect(statuses[0]!.textContent).toBe(expected);
    }
    await render({ conversion: "hardware", bitrateControl: true }, false, "admin");
    await selectTab(en["settings.section.remote"]);
    expect(host.querySelector(".remote-settings-section [role=\"status\"]")).toBeNull();
  });

  it("saves the home network ranges trimmed, one per line", async () => {
    stubSourceProfiles();
    const { onSave } = await render({}, false, "admin");
    await selectTab(en["settings.section.remote"]);
    const field = host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${en["settings.homeNetworkTitle"]}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        field,
        "  100.101.0.0/16  \n\n 2001:db8::/32 ",
      );
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = [...host.querySelectorAll<HTMLButtonElement>(".remote-settings-section button")]
      .find((button) => button.textContent?.trim() === en["common.save"])!;
    await act(async () => { save.click(); await Promise.resolve(); });

    expect(onSave).toHaveBeenCalledWith({
      homeNetworks: ["100.101.0.0/16", "2001:db8::/32"],
    });
  });

  it("shows the stored range again after saving one the server writes the same way", async () => {
    stubSourceProfiles();
    await render({ homeNetworks: ["100.101.0.0/16"] }, false, "admin");
    await selectTab(en["settings.section.remote"]);
    const field = () => host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${en["settings.homeNetworkTitle"]}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field(), "100.101.42.9/16");
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = [...host.querySelectorAll<HTMLButtonElement>(".remote-settings-section button")]
      .find((button) => button.textContent?.trim() === en["common.save"])!;
    await act(async () => { save.click(); await Promise.resolve(); });
    await act(async () => { await Promise.resolve(); });

    expect(field().value).toBe("100.101.0.0/16");
  });

  it("shows a refused home network range under its field", async () => {
    stubSourceProfiles();
    const { onSave } = await render({}, false, "admin");
    onSave.mockRejectedValueOnce(new ApiError(
      "Not a usable address range: bad-range",
      400,
      undefined,
      "err.homeNetworkInvalid",
      { entry: "bad-range" },
    ));
    await selectTab(en["settings.section.remote"]);
    const field = host.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${en["settings.homeNetworkTitle"]}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "bad-range");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = [...host.querySelectorAll<HTMLButtonElement>(".remote-settings-section button")]
      .find((button) => button.textContent?.trim() === en["common.save"])!;
    await act(async () => { save.click(); await Promise.resolve(); });

    expect(host.querySelector(".remote-settings-section [role=\"alert\"]")?.textContent)
      .toBe(en["err.homeNetworkInvalid"].replace("{entry}", "bad-range"));
  });

  it("falls back to General for a stored Services tab on an ordinary account", async () => {
    sessionStorage.setItem("stremio-offline-settings-tab", "services");
    await render();
    expect(selectedTab()?.id).toBe("settings-tab-general");
  });

  it("no longer puts the manifest refresh interval in Services", async () => {
    await render({}, false, "admin");
    await selectTab("Services and notification channels");
    expect(host.querySelector(`select[aria-label="${en["settings.addonRefreshLabel"]}"]`)).toBeNull();
  });

  it("reopens a remembered Sources tab", async () => {
    sessionStorage.setItem("stremio-offline-settings-tab", "sources");
    await render();
    expect(selectedTab()?.id).toBe("settings-tab-sources");
    expect(host.textContent).toContain(en["settings.defaultsTitle"]);
  });

  it("puts the start page in General and saves the choice", async () => {
    const { onSave } = await render();
    const control = startView();
    expect(control, "the start page is on the page's first section").not.toBeNull();
    expect(control.value).toBe("catalog");
    await act(async () => { control.value = "library"; control.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onSave).toHaveBeenCalledWith({ startView: "library" });
  });

  it("puts the device-local interface scale after the start page and reports a limited window", async () => {
    const width = vi.spyOn(window, "innerWidth", "get").mockReturnValue(1920);
    const height = vi.spyOn(window, "innerHeight", "get").mockReturnValue(1080);
    const { onSave } = await render({}, true);
    const titles = [...host.querySelectorAll<HTMLElement>(".setting-control strong")].map((element) => element.textContent);
    expect(titles.indexOf(en["settings.uiScale"])).toBe(titles.indexOf(en["settings.startView"]) + 1);

    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.uiScale"]}"]`)!;
    expect(select.disabled).toBe(false);
    expect([...select.options].map((option) => option.textContent)).toEqual(["100% (standard)", "115%", "130%", "150%"]);
    await act(async () => {
      select.value = "1.5";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSave).not.toHaveBeenCalled();
    expect(localStorage.getItem("ui-scale")).toBe("1.5");
    expect(document.documentElement.style.zoom).toBe("1.5");

    width.mockReturnValue(1280);
    height.mockReturnValue(720);
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(host.textContent).toContain(en["settings.uiScaleLimited"].replace("{percent}", "112%"));
  });

  it("offers saving over mobile data only inside the app, in the section and in the search", async () => {
    const words = en["downloads.pocket.mobile"];
    await render({}, true);
    const search = async (value: string) => {
      const input = host.querySelector<HTMLInputElement>(".settings-search")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      return host.querySelectorAll(".settings-search-hit").length;
    };
    expect(await search(words)).toBe(0);
    await search("");
    expect(host.textContent).not.toContain(words);

    const postMessage = vi.fn();
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
    vi.stubGlobal("webkit", { messageHandlers: { stremioOffline: { postMessage } } });
    const stop = listenToPocket();
    try {
      const tell = (mobileAllowed: boolean) => act(async () => {
        window.dispatchEvent(new CustomEvent("stremio-offline-pocket-network", { detail: { mobileAllowed, onMobile: false } }));
      });
      await tell(false);
      const box = () => [...host.querySelectorAll<HTMLElement>(".setting-control")]
        .find((row) => row.querySelector("strong")?.textContent === words)!.querySelector("input")!;
      expect(box().checked).toBe(false);
      await act(async () => { box().click(); });
      expect(postMessage).toHaveBeenLastCalledWith({ type: "mobile", allowed: true });
      await tell(true);
      expect(box().checked).toBe(true);
      expect(await search(words)).toBe(1);
    } finally { stop(); vi.unstubAllGlobals(); }
  });

  it("offers to keep the display on only in an app that can do it", async () => {
    const words = en["downloads.pocket.lit"];
    const postMessage = vi.fn();
    vi.stubGlobal("navigator", { userAgent: "StremioOfflinePhone/1" });
    vi.stubGlobal("webkit", { messageHandlers: { stremioOffline: { postMessage } } });
    const stop = listenToPocket();
    try {
      await render({}, true);
      const tell = (staysLit?: boolean) => act(async () => {
        window.dispatchEvent(new CustomEvent("stremio-offline-pocket-network", { detail: { mobileAllowed: false, onMobile: true, staysLit } }));
      });
      const box = () => [...host.querySelectorAll<HTMLElement>(".setting-control")]
        .find((row) => row.querySelector("strong")?.textContent === words)?.querySelector("input");
      await tell();
      expect(box()).toBeUndefined();
      await tell(false);
      expect(box()!.checked).toBe(false);
      await act(async () => { box()!.click(); });
      expect(postMessage).toHaveBeenLastCalledWith({ type: "lit", on: true });
      await tell(true);
      expect(box()!.checked).toBe(true);
    } finally { stop(); vi.unstubAllGlobals(); }
  });

  it("keeps the device name below interface size and saves it on blur or Enter", async () => {
    await render({}, true);
    const titles = [...host.querySelectorAll<HTMLElement>(".setting-control strong")].map((element) => element.textContent);
    expect(titles.indexOf(en["settings.deviceName"])).toBe(titles.indexOf(en["settings.uiScale"]) + 1);
    const input = host.querySelector<HTMLInputElement>(`input[aria-label="${en["settings.deviceName"]}"]`)!;
    expect(input.disabled).toBe(false);
    expect(input.maxLength).toBe(40);
    expect(input.placeholder).toBe(en["settings.deviceNamePlaceholder"]);

    const type = async (value: string) => {
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await type("  Living room TV  ");
    await act(async () => {
      input.focus();
      input.blur();
    });
    expect(localStorage.getItem("device-name")).toBe("Living room TV");

    await type(" Work laptop ");
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(localStorage.getItem("device-name")).toBe("Work laptop");

    await type("");
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(localStorage.getItem("device-name")).toBeNull();
  });

  it("is disabled for a restricted account", async () => {
    await render({}, true);
    expect(startView().disabled).toBe(true);
    await selectTab("Account");
    expect(host.textContent).not.toContain(en["pair.title"]);
  });

  it("offers device pairing from ordinary Account Settings", async () => {
    await render();
    await selectTab("Account");
    expect([...host.querySelectorAll("button")].some((candidate) => candidate.textContent?.trim() === en["pair.title"])).toBe(true);
  });

  it("reopens the tab the session stored", async () => {
    await render();
    await selectTab("Home screen");
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await render();
    expect(selectedTab()?.id).toBe("settings-tab-home");
    expect(host.querySelector(".home-layout-section")).not.toBeNull();
  });

  it("shows an administrator the Libraries section and Playback only once it is chosen", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      const notifications = notificationStub(url);
      if (notifications) return notifications;
      if (url.includes("/api/media-servers/libraries")) return Promise.resolve(json({ libraries: [] }));
      if (url.includes("/api/media-servers")) return Promise.resolve(json({ connections: [], keyConfigured: true }));
      if (url.includes("/api/libraries")) return Promise.resolve(json([]));
      if (url.includes("/api/users")) return Promise.resolve(json([]));
      return Promise.resolve(json({}));
    }));

    await render({}, false, "admin");
    expect(host.querySelector(".library-manager")).toBeNull();
    expect(host.querySelector('select[aria-label="Preferred audio language"]')).toBeNull();
    await selectTab("Libraries");
    expect(host.querySelector(".library-manager")).not.toBeNull();
    await selectTab("Playback and subtitles");
    expect(host.querySelector('select[aria-label="Preferred audio language"]')).not.toBeNull();
    expect(host.querySelector(`select[aria-label="${en["settings.streamSort"]}"]`)).toBeNull();
  });
});

describe("SettingsPage search and external opens", () => {
  const search = async (value: string) => {
    const input = host.querySelector<HTMLInputElement>(".settings-search")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("finds Real-Debrid through its control name under Services, next to TMDB", async () => {
    stubSourceProfiles();
    await render({}, false, "admin");
    await search("real");
    const hit = [...host.querySelectorAll<HTMLButtonElement>(".settings-search-hit")]
      .find((candidate) => candidate.textContent?.includes(en["settings.section.services"]));
    expect(hit).toBeTruthy();
    expect(hit?.textContent).toContain(en["debrid.title"]);
    await act(async () => { hit!.click(); await Promise.resolve(); });
    expect(selectedTab()?.id).toBe("settings-tab-services");
    const debrid = [...host.querySelectorAll<HTMLElement>(".credentials-section")]
      .find((section) => section.textContent?.includes(en["debrid.title"]));
    expect(debrid?.classList.contains("settings-reveal")).toBe(true);
  });

  it("shows Real-Debrid in Services and not in Source selection rules", async () => {
    stubSourceProfiles();
    await render({}, false, "admin");
    await selectTab(en["settings.section.rules"]);
    const grid = () => host.querySelector(".settings-grid")?.textContent ?? "";
    expect(grid()).not.toContain(en["debrid.title"]);
    await selectTab(en["settings.section.services"]);
    expect(grid()).toContain(en["debrid.title"]);
    expect(grid()).toContain(en["tmdb.title"]);
  });

  it("shows the MDBList key in Services and saves a replacement", async () => {
    stubSourceProfiles();
    const { onSave } = await render({ mdblistConfigured: true }, false, "admin");
    await selectTab(en["settings.section.services"]);
    const section = [...host.querySelectorAll<HTMLElement>(".credentials-section")]
      .find((candidate) => candidate.textContent?.includes(en["mdblist.title"]))!;
    expect(section).toBeTruthy();
    expect(section.textContent).toContain(en["mdblist.stored"]);
    const input = section.querySelector<HTMLInputElement>(`input[aria-label="${en["mdblist.keyLabel"]}"]`)!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "mdblist-key");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = [...section.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === en["mdblist.replaceKey"])!;
    await act(async () => { save.click(); await Promise.resolve(); });
    expect(onSave).toHaveBeenCalledWith({ mdblistApiKey: "mdblist-key" });
  });

  it("keeps the Trakt card away from a child account and makes no tracker request", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      const notifications = notificationStub(url);
      if (notifications) return notifications;
      if (url.includes("/api/home/layout")) {
        return Promise.resolve(json({ rows: [], layout: { order: [], hidden: [], feeds: [] } }));
      }
      return Promise.resolve(json({ saveHistory: true, liveSearch: true, defaultOrder: "source", recent: [] }));
    }));
    await render({}, false, "user", sourceProfiles, null, { child: true });
    await selectTab("Account");
    expect(host.querySelector(".trakt-section")).toBeNull();
    expect(calls).not.toContain("/api/trackers");
  });

  it("offers a restore without the addons that do not answer, and stops when that is refused", async () => {
    const refusal = new ApiError("no", 502, undefined, "err.backupAddonLoad", { addons: "addon.example" });
    const pick = async () => {
      const input = host.querySelector<HTMLInputElement>('.settings-backup-section input[type="file"]')!;
      Object.defineProperty(input, "files", { configurable: true, value: [new File(["{}"], "backup.json", { type: "application/json" })] });
      await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); await new Promise((done) => setTimeout(done, 20)); });
    };
    const onImported = vi.fn(async (_backup: unknown, skipMissing?: boolean) => { if (!skipMissing) throw refusal; return undefined; });
    const base = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => String(input).includes("/api/settings/import/preview")
      ? Promise.resolve(json({ settings: [], addons: { added: [], removed: [], changed: [], reordered: false }, missing: [], newRules: 0 }))
      : base(input)));
    const pickAndImport = async () => {
      await pick();
      await act(async () => { document.querySelector<HTMLButtonElement>('.import-preview footer .primary')!.click(); await new Promise((done) => setTimeout(done, 20)); });
    };
    const confirmMock = vi.fn(() => true);
    vi.stubGlobal("confirm", confirmMock);
    await render({}, false, "admin", sourceProfiles, null, {}, null, onImported);
    await selectTab(en["settings.section.backup"]);
    await pickAndImport();
    expect(confirmMock).toHaveBeenLastCalledWith(expect.stringContaining("addon.example"));
    expect(onImported.mock.calls.map((call) => call[1])).toEqual([undefined, true]);

    onImported.mockClear();
    confirmMock.mockImplementationOnce(() => false);
    await pickAndImport();
    expect(onImported.mock.calls.map((call) => call[1])).toEqual([undefined]);

    // The answer comes after the page was left: nothing is asked over the next one.
    onImported.mockClear();
    confirmMock.mockClear();
    let refuse!: (error: unknown) => void;
    onImported.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
    await pickAndImport();
    await act(async () => { root.render(null); });
    await act(async () => { refuse(refusal); await Promise.resolve(); });
    expect(confirmMock).not.toHaveBeenCalled();
    expect(onImported).toHaveBeenCalledTimes(1);
  });

  it("saves and removes the Trakt client id in Services", async () => {
    const confirmMock = vi.fn(() => true);
    vi.stubGlobal("confirm", confirmMock);
    const { onSave } = await render({ traktClientId: "client-id-1234567890" }, false, "admin");
    await selectTab(en["settings.section.services"]);
    const section = [...host.querySelectorAll<HTMLElement>(".credentials-section")]
      .find((candidate) => candidate.textContent?.includes(en["traktAdmin.title"]))!;
    expect(section.textContent).toContain(en["traktAdmin.own"]);
    const input = section.querySelector<HTMLInputElement>(`input[aria-label="${en["traktAdmin.clientId"]}"]`)!;
    expect(input.type).toBe("text");
    expect(section.querySelector<HTMLAnchorElement>('a[href="https://developer.trakt.tv/apps"]')).not.toBeNull();
    expect(section.querySelector("code")?.textContent).toBe("urn:ietf:wg:oauth:2.0:oob");

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "replacement-client-id-123");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const save = [...section.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === en["common.save"])!;
    await act(async () => { save.click(); await Promise.resolve(); });
    expect(onSave).toHaveBeenCalledWith({ traktClientId: "replacement-client-id-123" });

    const remove = [...section.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === en["common.remove"])!;
    await act(async () => { remove.click(); await Promise.resolve(); });
    expect(confirmMock).toHaveBeenCalledWith(en["traktAdmin.removeConfirm"]);
    expect(onSave).toHaveBeenCalledWith({ traktClientId: "" });
  });

  it("points a configured Trakt app at the Account page, where accounts connect", async () => {
    await render({ traktClientId: "client-id-1234567890" }, false, "admin");
    await selectTab(en["settings.section.services"]);
    const section = [...host.querySelectorAll<HTMLElement>(".credentials-section")]
      .find((candidate) => candidate.textContent?.includes(en["traktAdmin.title"]))!;
    expect(section.textContent).toContain(en["traktAdmin.connectHere"]);
    const open = [...section.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === en["traktAdmin.openAccount"])!;
    await act(async () => { open.click(); await Promise.resolve(); });
    expect(host.querySelector(".trakt-section")).not.toBeNull();
  });

  it("keeps the MDBList key read-only for a restricted account", async () => {
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await act(async () => {
      root.render(<MdblistSettings configured={false} restricted onSave={vi.fn(() => Promise.resolve())} onError={vi.fn()}/>);
    });
    expect(host.textContent).toContain(en["mdblist.missing"]);
    expect(host.querySelector(`input[aria-label="${en["mdblist.keyLabel"]}"]`)).toBeNull();
    expect(host.querySelector("button")).toBeNull();
  });

  it("finds Addons by the manifest URL setting", async () => {
    await render({}, false, "admin");
    await search("manifest");
    const hit = [...host.querySelectorAll<HTMLButtonElement>(".settings-search-hit")]
      .find((candidate) => candidate.textContent?.includes(en["settings.section.addons"]));
    expect(hit).toBeTruthy();
  });

  it("reports no matching setting and hides administrator terms from an ordinary account", async () => {
    await render();
    await search("speed");
    expect(host.querySelectorAll(".settings-search-hit")).toHaveLength(0);
    expect(host.querySelector(".settings-search-empty")?.textContent).toBe(en["settings.searchEmpty"]);

    await search("nothing-matches");
    expect(host.querySelector(".settings-search-empty")?.textContent).toBe(en["settings.searchEmpty"]);
  });

  it("opens Account from a pending request and from a mounted-page event", async () => {
    await act(async () => { openSettingsSection("account"); });
    await render();
    expect(selectedTab()?.id).toBe("settings-tab-account");

    await selectTab("General");
    await act(async () => {
      window.dispatchEvent(new CustomEvent(SETTINGS_SECTION_EVENT, { detail: "account" }));
    });
    expect(selectedTab()?.id).toBe("settings-tab-account");
  });

  it("uses an index and full-section detail view on a phone", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true,
      media: "(max-width: 700px)",
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }));
    await render();
    const index = host.querySelector<HTMLElement>(".settings-index")!;
    const content = host.querySelector<HTMLElement>(".settings-content")!;
    expect(index.hidden).toBe(false);
    expect(content.hidden).toBe(true);

    await selectTab("Account");
    expect(index.hidden).toBe(true);
    expect(content.hidden).toBe(false);
    // The index tab just disappeared, so focus lands on the heading of what opened.
    expect(document.activeElement?.id).toBe("settings-section-heading");
    expect(document.activeElement?.textContent).toBe("Account");
    const back = host.querySelector<HTMLButtonElement>(".settings-back")!;
    expect(back.textContent?.trim()).toBe(en["settings.back"]);
    await act(async () => { back.click(); });
    expect(index.hidden).toBe(false);
    expect(content.hidden).toBe(true);
    expect(document.activeElement).toBe(tab("Account"));
  });

  it("uses the index and detail view on a tablet held upright too", async () => {
    // A 768 px wide window: a query matches only when the width limit it names is at least that.
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: Number(/max-width:\s*(\d+)px/.exec(query)?.[1] ?? 0) >= 768,
      media: query, onchange: null,
      addEventListener: () => undefined, removeEventListener: () => undefined,
      addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
    }));
    await render();
    expect(host.querySelector<HTMLElement>(".settings-content")!.hidden).toBe(true);
    await selectTab("Account");
    expect(host.querySelector<HTMLElement>(".settings-index")!.hidden).toBe(true);
    expect(host.querySelector(".settings-back")).not.toBeNull();
  });

  it("keeps the arrow keys on the phone index and opens a section only on activation", async () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: true, media: "(max-width: 700px)", onchange: null,
      addEventListener: () => undefined, removeEventListener: () => undefined,
      addListener: () => undefined, removeListener: () => undefined, dispatchEvent: () => false,
    }));
    await render();
    const index = host.querySelector<HTMLElement>(".settings-index")!;
    const first = tab("General");
    await act(async () => { first.focus(); first.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(index.hidden, "an arrow key must not leave the index").toBe(false);
    expect(document.activeElement).toBe(tab("Appearance and browsing"));
    expect(tab("Appearance and browsing").getAttribute("aria-selected")).toBe("true");
    await act(async () => { tab("Appearance and browsing").click(); });
    expect(index.hidden).toBe(true);
  });

  it("falls back to a visible section when the account loses administration", async () => {
    await render({}, false, "admin");
    await selectTab("Security and privacy");
    expect(host.querySelector(`select[aria-label="${en["settings.secureModeLabel"]}"]`)).not.toBeNull();
    await render({}, false, "user");
    expect(host.querySelector(`select[aria-label="${en["settings.secureModeLabel"]}"]`), "a server control must not stay on screen").toBeNull();
    expect(selectedTab()?.id).toBe("settings-tab-general");
    expect(host.querySelector("#settings-panel")?.getAttribute("aria-labelledby")).toBe("settings-section-heading");
    expect(host.querySelector("#settings-section-heading")?.textContent).toBe("General");
  });

  it("moves administrator sign-in controls into Security and privacy in order", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      const notifications = notificationStub(url);
      if (notifications) return notifications;
      if (url === "/api/users/two-factor-requirement") return Promise.resolve(json({ required: false }));
      if (url === "/api/security/rules") return Promise.resolve(json({
        available: true,
        bans: [{ id: "ban", kind: "manual", range: "2001:db8::5/128", startedAt: 1, expiresAt: null, actor: "ada", reason: null }],
        exceptions: [],
        currentAddress: "192.0.2.1",
        canCreateBan: true,
      }));
      if (url.includes("/api/home/layout")) {
        return Promise.resolve(json({ rows: [], layout: { order: [], hidden: [], feeds: [] } }));
      }
      return Promise.resolve(json({ saveHistory: true, liveSearch: true, defaultOrder: "source", recent: [] }));
    }));
    await render({}, false, "admin");
    await selectTab("Security and privacy");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    const sections = [...host.querySelectorAll<HTMLElement>(".settings-grid > section")];
    expect(sections.map((section) => section.className.split(" ").find((name) =>
      ["sign-in-settings", "sign-in-attempts-settings", "sign-in-rules-settings", "security-privacy-section"].includes(name))))
      .toEqual(["sign-in-settings", "sign-in-attempts-settings", "sign-in-rules-settings", "security-privacy-section"]);
    expect(host.querySelectorAll(".settings-section-head strong").length)
      .toBe(new Set([...host.querySelectorAll(".settings-section-head strong")].map((node) => node.textContent)).size);
    expect(host.querySelector<HTMLInputElement>('input[aria-label="Require two-factor sign-in for administrators"]')).not.toBeNull();
    expect(host.querySelector(".stats-rules-ban-form")).not.toBeNull();
    expect(host.textContent).toContain(en["stats.rules.bans"]);
    expect(host.textContent).toContain(en["stats.rules.exceptions"]);
  });

  it("keeps sign-in attempts and rules out of restricted Security", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      const notifications = notificationStub(url);
      if (notifications) return notifications;
      if (url === "/api/users/two-factor-requirement") return Promise.resolve(json({ required: false }));
      if (url.includes("/api/home/layout")) {
        return Promise.resolve(json({ rows: [], layout: { order: [], hidden: [], feeds: [] } }));
      }
      return Promise.resolve(json({ saveHistory: true, liveSearch: true, defaultOrder: "source", recent: [] }));
    }));
    await render({}, true, "admin");
    await selectTab("Security and privacy");

    expect(host.querySelector<HTMLInputElement>('input[aria-label="Require two-factor sign-in for administrators"]')?.disabled).toBe(true);
    expect(host.querySelector(".sign-in-rules-settings")).toBeNull();
    expect(host.querySelector(".sign-in-attempts-settings")).toBeNull();
    expect(host.querySelector(`select[aria-label="${en["settings.secureModeLabel"]}"]`)).not.toBeNull();
  });

  it("finds blocked sign-in addresses in Security", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      const notifications = notificationStub(url);
      if (notifications) return notifications;
      if (url === "/api/users/two-factor-requirement") return Promise.resolve(json({ required: false }));
      if (url === "/api/security/rules") return Promise.resolve(json({
        available: true, bans: [], exceptions: [], currentAddress: "192.0.2.1", canCreateBan: true,
      }));
      return Promise.resolve(json({ saveHistory: true, liveSearch: true, defaultOrder: "source", recent: [] }));
    }));
    await render({}, false, "admin");
    const search = host.querySelector<HTMLInputElement>(".settings-search")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "blocked");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const hits = [...host.querySelectorAll<HTMLButtonElement>(".settings-search-hit")];
    const hit = hits.find((candidate) => candidate.textContent?.includes(en["settings.section.security"]));
    expect(hit).toBeTruthy();
    await act(async () => { hit!.click(); await Promise.resolve(); });
    // The term is a heading inside the blocking card, not a control label, and still gets revealed.
    await vi.waitFor(() => expect(host.querySelector(".sign-in-rules-settings")?.classList.contains("settings-reveal")).toBe(true));
  });

  it("finds the second audio language by its own title", async () => {
    await render();
    const input = host.querySelector<HTMLInputElement>(".settings-search")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, en["settings.audioFallback"]);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const hit = [...host.querySelectorAll<HTMLButtonElement>(".settings-search-hit")]
      .find((candidate) => candidate.textContent?.includes(en["settings.section.playback"]));
    expect(hit).toBeTruthy();
  });

  it("reveals the tile shape block searched in Appearance", async () => {
    await render();
    const input = host.querySelector<HTMLInputElement>(".settings-search")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "tile shape");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const hit = [...host.querySelectorAll<HTMLButtonElement>(".settings-search-hit")]
      .find((candidate) => candidate.textContent?.includes(en["settings.tileShapes"]));
    expect(hit).toBeTruthy();
    await act(async () => { hit!.click(); await Promise.resolve(); });
    expect(host.querySelector(".tile-shapes-heading")?.classList.contains("settings-reveal")).toBe(true);
  });

  it("shows the poster and media-server counters in Diagnostics for an administrator", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      const notifications = notificationStub(url);
      if (notifications) return notifications;
      if (url.startsWith("/api/stats?hours=")) return Promise.resolve(json({
        images: {
          remote: { memory: 1, disk: 2, upstream: 3 },
          library: { memory: 4, disk: 5, upstream: 6 },
          catalog: { memory: 7, disk: 8, upstream: 9 },
          home: { memory: 10, disk: 11, upstream: 12 },
        },
        provider: {
          info: 0, login: 0, user: 0, views: 0, items: 0, directory: 0, match: 0,
          detail: 0, ancestors: 0, versions: 0, artwork: 0, subtitle: 0, original: 0, playback: 0,
        },
      }));
      if (url.startsWith("/api/diagnostics")) return Promise.resolve(json({
        version: "test", uptimeSeconds: 60, playback: { capabilities: "ready", sessions: [], ffmpeg: { version: "8" } },
        downloads: { byStatus: { failed: 1 }, failed: [{ id: "a", title: "Gone film", error: "HTTP 404", errorKey: "err.sourceHttp", errorVars: { status: 404 } }] },
        outbound: [], storage: [], logLevel: "INFO",
      }));
      if (url.startsWith("/api/logs")) return Promise.resolve(new Response("", { status: 200 }));
      if (url.includes("/api/home/layout")) {
        return Promise.resolve(json({ rows: [], layout: { order: [], hidden: [], feeds: [] } }));
      }
      return Promise.resolve(json({ saveHistory: true, liveSearch: true, defaultOrder: "source", recent: [] }));
    });
    vi.stubGlobal("fetch", fetchMock);
    await render({}, false, "admin");
    await selectTab("Diagnostics");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    await act(async () => {
      host.querySelector<HTMLButtonElement>(".diagnostics-toggle")!.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(host.textContent).toContain("The source answered with error HTTP 404.");
    const counters = host.querySelector<HTMLElement>(".diagnostics-counters")!;
    expect(counters.textContent).toContain(en["diag.countersTitle"]);
    expect(counters.textContent).toContain(en["stats.images.title"]);
    expect(counters.textContent).toContain(en["stats.provider.title"]);
    expect(counters.querySelector(".stats-columns")).not.toBeNull();
    expect(counters.querySelector(".stats-cards")).not.toBeNull();
    const month = [...counters.querySelectorAll<HTMLButtonElement>(".stats-periods button")]
      .find((button) => button.textContent === en["stats.period.month"])!;
    expect(month.getAttribute("aria-pressed")).toBe("true");
    const week = [...counters.querySelectorAll<HTMLButtonElement>(".stats-periods button")]
      .find((button) => button.textContent === en["stats.period.week"])!;
    await act(async () => {
      week.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/api/stats?hours=168"))).toBe(true);
  });

  it("reveals a searched control that renders after the section opens", async () => {
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/notifications/settings") {
        return new Promise((resolve) => setTimeout(() => resolve(json({
          available: true, prefs: { events: {}, allAccounts: false, quiet: null }, destinations: [],
          channels: { ntfy: true, push: false }, vapidPublicKey: null, admin: false,
        })), 30));
      }
      return notificationStub(url) ?? Promise.resolve(json({}));
    }));
    await render();
    const search = host.querySelector<HTMLInputElement>(".settings-search")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search, "quiet");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const hit = host.querySelector<HTMLButtonElement>(".settings-search-hit")!;
    expect(hit.textContent).toContain(en["settings.section.notify"]);
    await act(async () => { hit.click(); });
    const quiet = () => [...host.querySelectorAll(".setting-control strong, .settings-section-head strong")]
      .find((element) => element.textContent?.trim() === en["notifySettings.quiet"]);
    for (let attempt = 0; attempt < 50 && !quiet(); attempt += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
    expect(quiet(), "the notification settings loaded").toBeTruthy();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(quiet()!.closest(".settings-reveal"), "the control is highlighted once it appears").not.toBeNull();

    await selectTab("General");
    await selectTab("Notifications");
    expect(host.querySelector(".settings-reveal"), "an ordinary visit does not repeat the old hit").toBeNull();
  });
});

describe("SettingsPage Home screen", () => {
  it("shows the Home section to an ordinary account", async () => {
    await render();
    await selectTab("Home screen");
    expect(host.querySelector(".home-layout-section")).not.toBeNull();
  });

  it("renders only the Home rows editor in its own section", async () => {
    await render();
    await selectTab("Home screen");
    expect(host.querySelector(".home-layout-section")).not.toBeNull();
    expect(host.querySelector(".language-section")).toBeNull();
    expect(host.querySelector(".search-settings")).toBeNull();
  });
});

describe("SettingsPage appearance section", () => {
  const shapeLabels = [
    en["nav.home"],
    en["nav.catalog"],
    en["nav.library"],
    en["nav.favorites"],
    en["nav.resume"],
    en["nav.following"],
    en["nav.lists"],
    en["searchAll.title"],
  ].map((title) => `${en["settings.tileShapes"]}: ${title}`);

  it("shows an ordinary account the same-titles control and no manager", async () => {
    await render();
    await selectTab("Appearance and browsing");
    expect(host.querySelector('select[aria-label="Identical titles"]')).not.toBeNull();
    expect(host.querySelector(".library-manager")).toBeNull();
    expect(host.querySelector(".media-server-manager")).toBeNull();
  });

  it("shows all eight page shapes and saves the Favourites row independently", async () => {
    const { onSave } = await render();
    await selectTab("Appearance and browsing");
    const section = host.querySelector<HTMLElement>(".appearance-section")!;
    const controls = [...section.querySelectorAll<HTMLSelectElement>("select")]
      .filter((select) => select.getAttribute("aria-label")?.startsWith(`${en["settings.tileShapes"]}: `));

    expect(controls.map((select) => select.getAttribute("aria-label"))).toEqual(shapeLabels);
    // Home starts in landscape and the other pages in portrait, so no option claims to be the default.
    expect([...controls[0]!.options].map((option) => option.textContent)).toEqual(["Portrait", "Landscape"]);
    expect(section.textContent).toContain(en["settings.tileShapesHint"]);

    const favorites = controls.find((select) => select.getAttribute("aria-label") === shapeLabels[3])!;
    await act(async () => {
      favorites.value = "wide";
      favorites.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSave).toHaveBeenCalledWith({ favoritesTileShape: "wide" });
  });

  it("hides the Home shape and disables the remaining shapes in restricted mode", async () => {
    await render({}, true);
    await selectTab("Appearance and browsing");
    const controls = [...host.querySelectorAll<HTMLSelectElement>(".appearance-section select")]
      .filter((select) => select.getAttribute("aria-label")?.startsWith(`${en["settings.tileShapes"]}: `));

    expect(controls).toHaveLength(7);
    expect(controls.some((select) => select.getAttribute("aria-label") === shapeLabels[0])).toBe(false);
    expect(controls.every((select) => select.disabled)).toBe(true);
  });
});

describe("SettingsPage library row", () => {
  it("no longer offers a dead Continue watching row switch", async () => {
    const { onSave } = await render();
    expect([...host.querySelectorAll("select")].some((select) => select.getAttribute("aria-label") === "Part-watched row")).toBe(false);
    await act(async () => {
      for (const select of [...host.querySelectorAll<HTMLSelectElement>("select")]) select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSave).not.toHaveBeenCalledWith({ showResumeRow: false });
  });
});

describe("SettingsPage sources section", () => {
  it("shows defaults, source order and download titles in order", async () => {
    stubSourceProfiles();
    await render({}, false, "admin");
    await selectTab("Sources and downloads");

    const defaults = host.querySelector<HTMLElement>(".source-defaults-section")!;
    expect(defaults.textContent).toContain(en["settings.defaultsTitle"]);
    expect(defaults.textContent).toContain(en["settings.defaultsHint"]);
    expect(defaults.textContent).toContain(en["settings.defaultRulesDownloadsHint"]);
    expect(defaults.textContent).toContain(en["settings.defaultRulesFollowsHint"]);
    const downloads = defaults.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.defaultRulesDownloads"]}"]`)!;
    const follows = defaults.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.defaultRulesFollows"]}"]`)!;
    expect(defaults.querySelectorAll("select")).toHaveLength(2);
    expect(downloads.value).toBe("balanced");
    expect(follows.value).toBe("my-language");

    const sourceOrder = host.querySelector<HTMLElement>(".source-order-section")!;
    const order = sourceOrder.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.streamSort"]}"]`)!;
    expect([...order.options].map((option) => option.textContent)).toEqual([
      en["rules.preset.balanced"], en["rules.preset.best"], en["rules.preset.myLanguage"],
      en["sources.sortLargest"], en["sources.sortSmallest"], en["sources.sortAddon"],
    ]);
    expect(order.value).toBe("rule:balanced");
    expect(sourceOrder.textContent).toContain(en["settings.defaultRulesHint"]);
    // The file-name language shares the order card; no card promises download limits here.
    expect(sourceOrder.querySelector(`select[aria-label="${en["settings.downloadTitleLanguage"]}"]`)).not.toBeNull();
    expect(host.querySelector(".download-title-section")).toBeNull();
    expect(host.querySelector(".source-profiles-section")).toBeNull();

    const sections = [...host.querySelectorAll<HTMLElement>(".settings-grid > section")];
    expect(sections.indexOf(defaults)).toBeLessThan(sections.indexOf(sourceOrder));
  });

  it("shows an ordinary account the addons available to it in Sources and downloads", async () => {
    stubSourceProfiles();
    await render();
    await selectTab("Sources and downloads");
    const section = host.querySelector<HTMLElement>(".my-addons-section")!;
    expect(section.textContent).toContain(en["settings.myAddonsTitle"]);
    expect(section.textContent).toContain("Both addon");
    expect(section.textContent).toContain("Catalogue addon");
    expect([...settingsTabs()].some((candidate) =>
      candidate.querySelector("span > span")?.textContent?.trim() === "Addons")).toBe(false);
  });

  it("lets an administrator open Addons from Sources and downloads", async () => {
    stubSourceProfiles();
    await render({}, false, "admin");
    await selectTab("Sources and downloads");
    const section = host.querySelector<HTMLElement>(".admin-addon-order-section")!;
    expect(section.textContent).toContain(en["settings.adminAddonOrder"]);
    const open = [...section.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === en["settings.openAddons"])!;
    await act(async () => { open.click(); });
    expect(selectedTab()?.id).toBe("settings-tab-addons");
    expect(host.querySelector(".addons-section")).not.toBeNull();
  });

  it("saves the rule download and follow defaults and the source order", async () => {
    stubSourceProfiles();
    const { onSave } = await render();
    await selectTab("Sources and downloads");

    const choices = [
      [en["settings.defaultRulesDownloads"], { downloadSourceProfile: "best" }],
      [en["settings.defaultRulesFollows"], { followSourceProfile: "best" }],
      [en["settings.streamSort"], { streamSort: "rule:best" }],
    ] as const;
    for (const [label, patch] of choices) {
      const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
      await act(async () => {
        select.value = label === en["settings.streamSort"] ? "rule:best" : "best";
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
      expect(onSave).toHaveBeenCalledWith(patch);
    }
  });

  it("uses stored download and follow defaults", async () => {
    stubSourceProfiles();
    await render({ downloadSourceProfile: "best", followSourceProfile: "best", streamSort: "rule:best" });
    await selectTab("Sources and downloads");
    expect(host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.defaultRulesDownloads"]}"]`)!.value).toBe("best");
    expect(host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.defaultRulesFollows"]}"]`)!.value).toBe("best");
    expect(host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.streamSort"]}"]`)!.value).toBe("rule:best");
  });

  it("offers a device source order that starts with the account", async () => {
    stubSourceProfiles();
    await render();
    await selectTab("Sources and downloads");
    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.streamSortDevice"]}"]`)!;

    expect(select.value).toBe("");
    expect([...select.options].map((option) => [option.value, option.textContent])).toEqual([
      ["", en["settings.streamSortDeviceAccount"]],
      ["rule:balanced", "Balanced"],
      ["rule:best", "Best quality"],
      ["rule:my-language", "My language only"],
      ["size-desc", en["sources.sortLargest"]],
      ["size-asc", en["sources.sortSmallest"]],
      ["addon", en["sources.sortAddon"]],
    ]);
    expect(new Set([...select.options].map((option) => option.value)).size).toBe(select.options.length);
  });

  it("reports only device source-order changes to the device callback", async () => {
    stubSourceProfiles();
    const { onSave, onDeviceStreamSort } = await render();
    await selectTab("Sources and downloads");
    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.streamSortDevice"]}"]`)!;

    await act(async () => { select.value = "size-asc"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onDeviceStreamSort).toHaveBeenLastCalledWith("size-asc");
    expect(onSave).not.toHaveBeenCalled();

    await act(async () => { select.value = ""; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onDeviceStreamSort).toHaveBeenLastCalledWith(null);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("shows the account when a stored device rule is missing and keeps every option value unique", async () => {
    stubSourceProfiles();
    await render({ streamSort: "rule:balanced" }, false, "user", sourceProfiles, "rule:deleted");
    await selectTab("Sources and downloads");
    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.streamSortDevice"]}"]`)!;

    expect(select.value).toBe("");
    expect(new Set([...select.options].map((option) => option.value)).size).toBe(select.options.length);
  });

  it("saves both away orders and follows the current network place", async () => {
    stubSourceProfiles();
    const { onSave, onDeviceStreamSortAway } = await render(
      { streamSort: "rule:balanced", streamSortAway: "rule:best" },
      false,
      "user",
      sourceProfiles,
      null,
      {},
      "rule:balanced",
    );
    await selectTab("Sources and downloads");
    const account = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.streamSortAway"]}"]`)!;
    expect(account.value).toBe("rule:best");
    expect([...account.options].slice(0, 2).map((option) => [option.value, option.textContent])).toEqual([
      ["", en["settings.streamSortAwaySame"]],
      ["rule:balanced", "Balanced"],
    ]);
    expect([...account.options].some((option) => option.textContent === en["sources.sortRecommended"])).toBe(false);

    await act(async () => { account.value = "size-asc"; account.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onSave).toHaveBeenLastCalledWith({ streamSortAway: "size-asc" });
    await act(async () => { account.value = ""; account.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onSave).toHaveBeenLastCalledWith({ streamSortAway: null });

    const device = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.streamSortAwayDevice"]}"]`)!;
    expect(device.value).toBe("rule:balanced");
    expect([...device.options].slice(0, 2).map((option) => [option.value, option.textContent])).toEqual([
      ["", en["settings.streamSortDeviceAccount"]],
      ["rule:balanced", "Balanced"],
    ]);
    onSave.mockClear();
    await act(async () => { device.value = "rule:best"; device.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onDeviceStreamSortAway).toHaveBeenLastCalledWith("rule:best");
    expect(onSave).not.toHaveBeenCalled();
    await act(async () => { device.value = ""; device.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(onDeviceStreamSortAway).toHaveBeenLastCalledWith(null);

    expect(host.querySelector(".source-order-section")?.textContent).toContain(en["settings.networkHome"]);
    act(() => noteNetwork("away"));
    expect(host.querySelector(".source-order-section")?.textContent).toContain(en["settings.networkAway"]);
    expect(host.querySelector(".source-order-section")?.textContent).not.toContain(en["settings.networkHome"]);
    act(() => noteNetwork("home"));
    expect(host.querySelector(".source-order-section")?.textContent).toContain(en["settings.networkHome"]);
  });

  it("disables both away selects for a restricted account", async () => {
    stubSourceProfiles();
    await render({}, true);
    await selectTab("Sources and downloads");
    expect(host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.streamSortAway"]}"]`)!.disabled).toBe(true);
    expect(host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.streamSortAwayDevice"]}"]`)!.disabled).toBe(true);
  });

  it("shows defaults and source order without rules to a non-admin", async () => {
    stubSourceProfiles();
    await render();
    await selectTab("Sources and downloads");
    expect(host.querySelector(`select[aria-label="${en["settings.defaultRulesDownloads"]}"]`)).not.toBeNull();
    expect(host.querySelector(`select[aria-label="${en["settings.defaultRulesFollows"]}"]`)).not.toBeNull();
    expect(host.querySelector(`select[aria-label="${en["settings.streamSort"]}"]`)).not.toBeNull();
    expect(host.querySelector(".source-profiles-section")).toBeNull();
    expect(host.textContent).not.toContain(en["settings.sourceRulesTitle"]);
  });

  it("offers download and follow defaults only from rules the account may download with", async () => {
    stubSourceProfiles();
    const playOnly = sourceProfiles.map((profile) => ({ ...profile, operations: ["play", "downloadToDevice"] as SourceProfile["operations"] }));
    await render({}, false, "user", playOnly);
    await selectTab("Sources and downloads");
    expect(host.querySelector(".source-defaults-section")).toBeNull();
    expect(host.querySelector(`select[aria-label="${en["settings.defaultRulesDownloads"]}"]`)).toBeNull();
    expect(host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.streamSort"]}"]`)!.value).toBe("rule:balanced");
  });

  it("leaves rules out of the download defaults when the account may not download with them", async () => {
    stubSourceProfiles();
    const mixed = sourceProfiles.map((profile) => profile.id === "best"
      ? { ...profile, operations: ["play"] as SourceProfile["operations"] } : profile);
    await render({}, false, "user", mixed);
    await selectTab("Sources and downloads");
    const downloads = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.defaultRulesDownloads"]}"]`)!;
    expect([...downloads.options].map((option) => option.value)).toEqual(["balanced", "my-language"]);
  });

  it("disables the source preferences when restricted", async () => {
    stubSourceProfiles();
    await render({}, true);
    await selectTab("Sources and downloads");
    const selects = [...host.querySelectorAll<HTMLSelectElement>(".settings-grid select")];
    expect(selects).toHaveLength(7);
    expect(selects.every((select) => select.disabled)).toBe(true);
  });
});

describe("SettingsPage playback options", () => {
  it("shows and saves the account's own remote quality and hides it from a child", async () => {
    const { onSave } = await render({ remoteQuality: "none" });
    await selectTab("Playback and subtitles");
    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.remoteQuality"]}"]`)!;
    expect(select.value).toBe("none");
    expect([...select.options].map((option) => option.textContent)).toEqual([
      en["settings.remoteQualityInherit"],
      en["settings.remoteQualityNone"],
      "1080p",
      "720p",
      "480p",
    ]);
    expect(host.textContent).toContain(en["settings.remoteQualityHint"]);

    await act(async () => {
      select.value = "inherit";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSave).toHaveBeenCalledWith({ remoteQuality: null });
    await act(async () => {
      select.value = "480";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSave).toHaveBeenCalledWith({ remoteQuality: 480 });

    await render({}, false, "user", sourceProfiles, null, { child: true });
    await selectTab("Playback and subtitles");
    expect(host.querySelector(`select[aria-label="${en["settings.remoteQuality"]}"]`)).toBeNull();
  });

  it("shows and saves the next-episode and skip controls", async () => {
    const { onSave } = await render({ upNextAt: "sec120", skipSegmentsAuto: true });
    await selectTab("Playback and subtitles");
    const next = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.upNextAtLabel"]}"]`)!;
    const skip = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.skipSegmentsLabel"]}"]`)!;
    expect(next.value).toBe("sec120");
    expect(next.options).toHaveLength(8);
    expect(skip.value).toBe("1");

    await act(async () => {
      next.value = "pct98";
      next.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSave).toHaveBeenCalledWith({ upNextAt: "pct98" });
    await act(async () => {
      skip.value = "0";
      skip.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSave).toHaveBeenCalledWith({ skipSegmentsAuto: false });
  });

  it("defaults Still watching to three and can turn it off", async () => {
    const { onSave } = await render();
    await selectTab("Playback and subtitles");
    const select = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.stillWatchingLabel"]}"]`)!;
    expect(select.value).toBe("3");

    await act(async () => {
      select.value = "off";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSave).toHaveBeenCalledWith({ stillWatching: "off" });
  });

  it("renders and saves the second subtitle language and subtitle-menu filter", async () => {
    const { onSave } = await render({ secondSubtitleLanguage: "en", subtitleMenuPreferredOnly: true });
    await selectTab("Playback and subtitles");
    const second = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.subtitleFallbackLabel"]}"]`)!;
    const filter = host.querySelector<HTMLInputElement>(`input[aria-label="${en["settings.subtitleMenuPreferred"]}"]`)!;
    expect(second.value).toBe("en");
    expect(second.options[0]!.value).toBe("none");
    expect(filter.checked).toBe(true);

    await act(async () => {
      second.value = "none";
      second.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSave).toHaveBeenCalledWith({ secondSubtitleLanguage: "none" });
    await act(async () => { filter.click(); });
    expect(onSave).toHaveBeenCalledWith({ subtitleMenuPreferredOnly: false });
  });

  it("turns automatic subtitle timing on", async () => {
    const { onSave } = await render();
    await selectTab("Playback and subtitles");
    const toggle = host.querySelector<HTMLInputElement>(`input[aria-label="${en["settings.subtitleAutoSync"]}"]`)!;
    expect(toggle.checked).toBe(false);
    expect(host.textContent).toContain(en["settings.subtitleAutoSyncHint"]);

    await act(async () => { toggle.click(); });
    expect(onSave).toHaveBeenCalledWith({ subtitleAutoSync: true });
  });

  it("asks about an unnamed sound only once somebody turned that on", async () => {
    const { onSave } = await render();
    await selectTab("Playback and subtitles");
    const toggle = host.querySelector<HTMLInputElement>(`input[aria-label="${en["settings.askUnderstood"]}"]`)!;
    expect(toggle.checked).toBe(false);
    await act(async () => { toggle.click(); });
    expect(onSave).toHaveBeenCalledWith({ askUnderstood: true });
  });

  it("offers styled subtitles only where the browser can draw them", async () => {
    await render();
    await selectTab("Playback and subtitles");
    const find = () => host.querySelector<HTMLInputElement>(`input[aria-label="${en["settings.styledSubtitles"]}"]`);
    expect(find()).toBeNull();

    vi.stubGlobal("Worker", class {});
    Object.defineProperty(HTMLCanvasElement.prototype, "transferControlToOffscreen", { configurable: true, value() {} });
    Object.defineProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback", { configurable: true, value() {} });
    try {
      const { onSave } = await render();
      await selectTab("Playback and subtitles");
      expect(find()!.checked).toBe(false);
      expect(host.textContent).toContain(en["settings.styledSubtitlesHint"]);
      await act(async () => { find()!.click(); });
      expect(onSave).toHaveBeenCalledWith({ styledSubtitles: true });
    } finally {
      vi.unstubAllGlobals();
      Reflect.deleteProperty(HTMLCanvasElement.prototype, "transferControlToOffscreen");
      Reflect.deleteProperty(HTMLVideoElement.prototype, "requestVideoFrameCallback");
    }
  });

  it("renders and saves the second audio language", async () => {
    const { onSave } = await render({ secondAudioLanguage: "en" });
    await selectTab("Playback and subtitles");
    const second = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.audioFallbackLabel"]}"]`)!;
    expect(second.value).toBe("en");
    expect(second.options[0]!.value).toBe("none");

    await act(async () => {
      second.value = "none";
      second.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSave).toHaveBeenCalledWith({ secondAudioLanguage: "none" });
  });

  it("saves a whole subtitle style when the size changes", async () => {
    const { onSave } = await render();
    await selectTab("Playback and subtitles");
    const size = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.subtitleSize"]}"]`)!;

    await act(async () => {
      size.value = "200";
      size.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith({
      subtitleStyle: { ...DEFAULT_SUBTITLE_STYLE, size: 200 },
    });
  });

  it("labels which subtitle style the switch is editing", async () => {
    await render({ subtitleStyleHdr: { ...DEFAULT_SUBTITLE_STYLE, textOpacity: 75 } });
    await selectTab("Playback and subtitles");
    const editing = () => host.querySelector<HTMLElement>(".subtitle-editing");
    expect(editing()?.textContent).toBe(en["settings.subtitleEditingSdr"]);

    const hdr = [...host.querySelectorAll<HTMLButtonElement>(".filter-tabs button")]
      .find((button) => button.textContent?.trim() === en["settings.subtitlePreviewHdr"])!;
    await act(async () => { hdr.click(); });
    expect(editing()?.textContent).toBe(en["settings.subtitleEditingHdr"]);
  });

  it("omits the subtitle editing label without an HDR style", async () => {
    await render();
    await selectTab("Playback and subtitles");
    expect(host.querySelector(".subtitle-editing")).toBeNull();
  });

  it("resets both subtitle styles together", async () => {
    const { onSave } = await render({
      subtitleStyle: { ...DEFAULT_SUBTITLE_STYLE, size: 125 },
      subtitleStyleHdr: { ...DEFAULT_SUBTITLE_STYLE, textOpacity: 75 },
    });
    await selectTab("Playback and subtitles");
    const reset = [...host.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => button.textContent?.trim() === en["settings.subtitleStyleReset"])!;

    await act(async () => { reset.click(); });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith({ subtitleStyle: null, subtitleStyleHdr: null });
  });

  it("disables every subtitle control in restricted mode", async () => {
    await render({
      subtitleStyle: { ...DEFAULT_SUBTITLE_STYLE, size: 125 },
      subtitleStyleHdr: { ...DEFAULT_SUBTITLE_STYLE, textOpacity: 75 },
    }, true);
    await selectTab("Playback and subtitles");
    const section = host.querySelector<HTMLElement>(".subtitle-style-section")!;
    const controls = [...section.querySelectorAll<HTMLSelectElement | HTMLButtonElement>("select, button")];

    expect(controls.length).toBeGreaterThanOrEqual(11);
    expect(controls.every((control) => control.disabled)).toBe(true);
  });

  it("creates a dimmer HDR copy from Own style", async () => {
    const { onSave } = await render({ subtitleStyle: { ...DEFAULT_SUBTITLE_STYLE, size: 150, color: "green" } });
    await selectTab("Playback and subtitles");
    const hdr = host.querySelector<HTMLSelectElement>(`select[aria-label="${en["settings.subtitleHdr"]}"]`)!;

    await act(async () => {
      hdr.value = "own";
      hdr.dispatchEvent(new Event("change", { bubbles: true }));
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith({
      subtitleStyleHdr: {
        ...DEFAULT_SUBTITLE_STYLE,
        size: 150,
        color: "green",
        textOpacity: 75,
      },
    });
  });
});

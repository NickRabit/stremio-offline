import {
  Activity,
  Bell,
  CirclePlay,
  Download,
  FileJson,
  Globe,
  House,
  Languages,
  LayoutGrid,
  Library,
  ListFilter,
  PackagePlus,
  Plug,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  UserRound,
  Users,
  type LucideIcon,
} from "lucide-react";
import type { Key } from "./i18n";

export type SettingsSectionId =
  | "general" | "appearance" | "home" | "playback" | "sources" | "privacy" | "notify" | "account"
  | "libraries" | "addons" | "rules" | "downloads" | "remote" | "users" | "security" | "services" | "backup" | "diagnostics";

export type SettingsSection = {
  id: SettingsSectionId;
  group: "me" | "server";
  icon: LucideIcon;
  title: Key;
  text: Key;
  terms: readonly Key[];
  hiddenRestricted?: boolean;
};

export const SETTINGS_SECTIONS: readonly SettingsSection[] = [
  {
    id: "general",
    group: "me",
    icon: Languages,
    title: "settings.section.general",
    text: "settings.section.generalText",
    terms: ["settings.uiLanguage", "settings.startView", "settings.uiScale", "settings.deviceName", "downloads.pocket.mobile", "downloads.pocket.lit"],
  },
  {
    id: "appearance",
    group: "me",
    icon: LayoutGrid,
    title: "settings.section.appearance",
    text: "settings.section.appearanceText",
    terms: ["settings.tileSize", "settings.tileShapes", "settings.catalogOpen", "settings.sameTitles"],
  },
  {
    id: "home",
    group: "me",
    icon: House,
    title: "settings.section.home",
    text: "settings.section.homeText",
    terms: ["settings.homeTitle"],
  },
  {
    id: "playback",
    group: "me",
    icon: CirclePlay,
    title: "settings.section.playback",
    text: "settings.section.playbackText",
    terms: [
      "settings.audioLanguage",
      "settings.audioFallback",
      "settings.subtitleLanguage",
      "settings.subtitleFallback",
      "settings.subtitleMenuPreferred",
      "settings.upNextAt",
      "settings.skipSegments",
      "settings.resumeOpen",
      "settings.subtitleStyleTitle",
      "settings.subtitleSize",
      "settings.subtitleColor",
      "settings.subtitleTextOpacity",
      "settings.subtitleBackground",
      "settings.subtitleBackgroundOpacity",
      "settings.subtitleHdr",
    ],
  },
  {
    id: "sources",
    group: "me",
    icon: ListFilter,
    title: "settings.section.sources",
    text: "settings.section.sourcesText",
    terms: ["settings.streamSort", "settings.streamSortDevice", "settings.defaultRulesDownloads", "settings.defaultRulesFollows", "settings.downloadTitleLanguage", "settings.myAddonsTitle"],
  },
  {
    id: "privacy",
    group: "me",
    icon: Search,
    title: "settings.section.privacy",
    text: "settings.section.privacyText",
    terms: ["settings.searchTitle", "settings.searchLive", "settings.searchOrder", "settings.searchHistory", "settings.trackProgress", "settings.history"],
  },
  {
    id: "notify",
    group: "me",
    icon: Bell,
    title: "settings.section.notify",
    text: "settings.section.notifyText",
    terms: ["notifySettings.title", "notifySettings.quiet", "notifySettings.detail"],
    hiddenRestricted: true,
  },
  {
    id: "account",
    group: "me",
    icon: UserRound,
    title: "settings.section.account",
    text: "settings.section.accountText",
    terms: ["tv.serverAddress", "auth.sectionTitle", "twoFactor.title", "desktopRecovery.title", "avatar.title", "profiles.ownPin", "tvAddon.title", "trakt.title"],
  },
  {
    id: "libraries",
    group: "server",
    icon: Library,
    title: "settings.section.libraries",
    text: "settings.section.librariesText",
    terms: ["settings.localLibrariesTitle", "mediaServer.title", "settings.autoScan", "settings.scanDuringDownload"],
  },
  {
    id: "addons",
    group: "server",
    icon: PackagePlus,
    title: "settings.section.addons",
    text: "settings.section.addonsText",
    terms: ["addons.refreshAll", "addons.manifestUrl", "addons.streamSources", "settings.addonRefresh", "settings.protectedPlayback"],
  },
  {
    id: "rules",
    group: "server",
    icon: SlidersHorizontal,
    title: "settings.section.rules",
    text: "settings.section.rulesText",
    terms: ["settings.sourceRulesTitle"],
    hiddenRestricted: true,
  },
  {
    id: "downloads",
    group: "server",
    icon: Download,
    title: "settings.section.downloads",
    text: "settings.section.downloadsText",
    terms: ["settings.concurrent", "settings.perProvider", "settings.segments", "settings.downloadWindow", "settings.speedLimit"],
  },
  {
    id: "remote",
    group: "server",
    icon: Globe,
    title: "settings.section.remote",
    text: "settings.section.remoteText",
    terms: ["settings.homeNetworkTitle"],
  },
  {
    id: "users",
    group: "server",
    icon: Users,
    title: "settings.section.users",
    text: "settings.section.usersText",
    terms: ["users.title"],
  },
  {
    id: "security",
    group: "server",
    icon: ShieldCheck,
    title: "settings.section.security",
    text: "settings.section.securityText",
    terms: ["settings.signInTitle", "users.twoFactorRequire", "stats.rules.bans", "stats.rules.exceptions", "settings.secureMode"],
  },
  {
    id: "services",
    group: "server",
    icon: Plug,
    title: "settings.section.services",
    text: "settings.section.servicesText",
    terms: ["tmdb.title", "mdblist.title", "traktAdmin.title", "debrid.title", "notifyAdmin.title"],
  },
  {
    id: "backup",
    group: "server",
    icon: FileJson,
    title: "settings.section.backup",
    text: "settings.section.backupText",
    terms: ["serverBackup.title", "settings.backupTitle", "settings.exportKind"],
    hiddenRestricted: true,
  },
  {
    id: "diagnostics",
    group: "server",
    icon: Activity,
    title: "settings.section.diagnostics",
    text: "settings.section.diagnosticsText",
    terms: ["diag.countersTitle", "stats.images.title", "stats.provider.title", "settings.storageTitle", "diag.title"],
    hiddenRestricted: true,
  },
];

export const SETTINGS_SECTION_KEY = "stremio-offline-settings-tab";
export const SETTINGS_SECTION_EVENT = "stremio-offline-settings-section";

let pendingOpen: SettingsSectionId | null = null;
let pendingBlockRange: string | null = null;

export function visibleSettingsSections(opts: { admin: boolean; restricted: boolean }): SettingsSection[] {
  return SETTINGS_SECTIONS.filter((section) =>
    (section.group === "me" || opts.admin)
    && (!section.hiddenRestricted || !opts.restricted));
}

export function storedSettingsSection(opts: { admin: boolean; restricted: boolean }): SettingsSectionId | null {
  let stored: string | null;
  try { stored = sessionStorage.getItem(SETTINGS_SECTION_KEY); }
  catch { return null; }
  if (!stored) return null;

  let mapped: SettingsSectionId | null;
  if (stored === "libraries") mapped = opts.admin ? "libraries" : "appearance";
  else if (stored === "downloads") mapped = opts.admin ? "downloads" : "sources";
  else if (stored === "services") mapped = opts.admin ? "services" : null;
  else if (stored === "home" || stored === "playback" || stored === "sources" || stored === "account") mapped = stored;
  else mapped = SETTINGS_SECTIONS.some((section) => section.id === stored) ? stored as SettingsSectionId : null;

  return mapped && visibleSettingsSections(opts).some((section) => section.id === mapped) ? mapped : null;
}

export function addonsSectionFor(admin: boolean): SettingsSectionId {
  return admin ? "addons" : "sources";
}

export function consumePendingSettingsSection(): SettingsSectionId | null {
  const next = pendingOpen;
  pendingOpen = null;
  return next;
}

export function peekPendingSettingsSection(): SettingsSectionId | null {
  return pendingOpen;
}

export function takePendingBlockRange(): string | null {
  const range = pendingBlockRange;
  pendingBlockRange = null;
  return range;
}

export function openSettingsSection(id: SettingsSectionId, options?: { blockRange?: string }): void {
  try { sessionStorage.setItem(SETTINGS_SECTION_KEY, id); } catch { /* private mode may refuse storage */ }
  pendingOpen = id;
  pendingBlockRange = options?.blockRange ?? null;
  window.dispatchEvent(new CustomEvent<SettingsSectionId>(SETTINGS_SECTION_EVENT, { detail: id }));
}

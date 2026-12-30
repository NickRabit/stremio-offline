import { useRef } from "react";
import { X } from "lucide-react";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { localeTag, t, type Key as MessageKey } from "./i18n";
import type { Settings, SettingsImportPreview } from "./types";

type ImportedSetting = Exclude<keyof Settings, "realDebridConfigured" | "tmdbConfigured" | "mdblistConfigured" | "serverTimeZone" | "conversion" | "bitrateControl">
  | "realDebridToken" | "tmdbApiKey" | "mdblistApiKey" | "instanceBackup" | "defaultMovieLibrary" | "defaultSeriesLibrary";

/** What each setting is called on its own page. `null`: it has no name there. */
const SETTING_NAMES: Record<ImportedSetting, MessageKey | null> = {
  concurrentDownloads: "settings.concurrent",
  parallelPerProvider: "settings.perProvider",
  downloadSegments: "settings.segments",
  downloadWindow: "settings.downloadWindow",
  downloadSpeedLimitMbps: "settings.speedLimit",
  homeNetworks: "settings.homeNetworkTitle",
  remoteQualityDefault: "settings.remoteQualityDefault",
  defaultMovieLibrary: "library.defaultMovie",
  defaultSeriesLibrary: "library.defaultSeries",
  libraryAutoScan: "settings.autoScan",
  libraryScanPauseOnDownload: "settings.scanDuringDownload",
  secureMode: "settings.secureMode",
  logLevel: "diag.logLevel",
  addonRefreshHours: "settings.addonRefresh",
  protectedPlayback: "settings.protectedPlayback",
  traktClientId: "traktAdmin.title",
  realDebridToken: "debrid.title",
  tmdbApiKey: "tmdb.title",
  mdblistApiKey: "mdblist.title",
  instanceBackup: "serverBackup.schedule",
  uiLanguage: "settings.uiLanguage",
  audioLanguage: "settings.audioLanguage",
  secondAudioLanguage: "settings.audioFallback",
  subtitleLanguage: "settings.subtitleLanguage",
  secondSubtitleLanguage: "settings.subtitleFallback",
  downloadTitleLanguage: "settings.downloadTitleLanguage",
  mergeByName: "settings.sameTitles",
  streamSort: "settings.streamSort",
  streamSortAway: "settings.streamSortAway",
  defaultRulesProfileId: "settings.defaultRules",
  downloadSourceProfile: "settings.defaultRulesDownloads",
  followSourceProfile: "settings.defaultRulesFollows",
  trackProgress: "settings.trackProgress",
  showResumeRow: null,
  upNextAt: "settings.upNextAt",
  skipSegmentsAuto: "settings.skipSegments",
  subtitleAutoSync: "settings.subtitleAutoSync",
  askUnderstood: "settings.askUnderstood",
  styledSubtitles: "settings.styledSubtitles",
  hideSpoilers: null,
  skipBackSubtitles: "settings.skipBackSubtitles",
  subtitleMenuPreferredOnly: "settings.subtitleMenuPreferred",
  stillWatching: "settings.stillWatching",
  subtitleStyle: "settings.subtitleStyleTitle",
  subtitleStyleHdr: "settings.subtitleStyleTitle",
  remoteQuality: "settings.remoteQuality",
  homeLayout: "settings.homeTitle",
  startView: "settings.startView",
  libraryShelf: null,
  catalogOpen: "settings.catalogOpen",
  resumeOpen: "settings.resumeOpen",
  tileSize: "settings.tileSize",
  homeTileShape: "settings.tileShapes",
  catalogTileShape: "settings.tileShapes",
  libraryTileShape: "settings.tileShapes",
  favoritesTileShape: "settings.tileShapes",
  resumeTileShape: "settings.tileShapes",
  followingTileShape: "settings.tileShapes",
  listsTileShape: "settings.tileShapes",
  searchTileShape: "settings.tileShapes",
};

export function settingNames(keys: readonly string[]): { names: string[]; unnamed: number } {
  const known = keys.map((key) => Object.hasOwn(SETTING_NAMES, key) ? SETTING_NAMES[key as ImportedSetting] : null);
  return { names: [...new Set(known.flatMap((key) => key ? [t(key)] : []))], unnamed: known.filter((key) => !key).length };
}

/** What a settings file would change here, shown before anything is written. */
export function SettingsImportDialog({ preview, onClose, onImport }: { preview: SettingsImportPreview; onClose(): void; onImport(): void }) {
  const overlay = useRef<HTMLDivElement>(null);
  useDialogFocus(overlay, onClose);
  useDialogViewport(overlay);
  const { names, unnamed } = settingNames(preview.settings);
  const { addons, missing, mediaServers } = preview;
  const lists: Array<[MessageKey, string[]]> = [
    ["settings.importPreviewSettings", [...names, ...(unnamed ? [t("settings.importPreviewUnnamed", { count: unnamed })] : [])]],
    ["settings.importPreviewAdded", addons.added],
    ["settings.importPreviewRemoved", addons.removed],
    ["settings.importPreviewChanged", addons.changed],
  ];
  const shown = lists.filter(([, items]) => items.length);
  const notes = [
    addons.reordered && t("settings.importPreviewReordered"),
    preview.newRules > 0 && t("settings.importPreviewRules", { count: preview.newRules }),
    mediaServers && (mediaServers.after.length
      ? t("settings.importPreviewServers", { servers: mediaServers.after.join(", ") })
      : mediaServers.before.length > 0 && t("settings.importPreviewServersGone", { servers: mediaServers.before.join(", ") })),
  ].filter((note): note is string => Boolean(note));
  const title = t("settings.import");
  return <div ref={overlay} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={title}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="panel identify-card dialog-split device-dialog import-preview">
      <div className="identify-head">
        <h2>{title}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <p>{t("settings.importPreviewText")}{preview.exportedAt && !Number.isNaN(Date.parse(preview.exportedAt))
          ? ` ${t("settings.importPreviewFrom", { when: new Date(preview.exportedAt).toLocaleString(localeTag(), { dateStyle: "medium", timeStyle: "short" }) })}` : ""}</p>
        {!shown.length && !notes.length && !missing.length && <p>{t("settings.importPreviewSame")}</p>}
        {shown.map(([key, items]) => <section key={key}>
          <h3>{t(key)}</h3>
          <ul>{items.map((item, index) => <li key={index}>{item}</li>)}</ul>
        </section>)}
        {notes.map((note) => <p key={note}>{note}</p>)}
        {missing.length > 0 && <p className="login-error">{t("settings.importPreviewMissing", { addons: missing.join(", ") })}</p>}
      </div>
      <footer className="dialog-foot">
        <button type="button" onClick={onClose}>{t("common.cancel")}</button>
        <button type="button" className="primary" onClick={onImport}>{t("settings.import")}</button>
      </footer>
    </div>
  </div>;
}

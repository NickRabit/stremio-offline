import { PasswordInput } from "./PasswordInput";
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { usePagePlace } from "./page-places";
import { Captions, Check, ChevronLeft, ChevronRight, CirclePlay, Download, FileJson, Globe, HardDrive, Heart, KeyRound, Library, Link2, ListFilter, PackagePlus, Server, ShieldCheck, Trash2, Upload, Users } from "lucide-react";
import { ApiError, api, describeError } from "./api";
import { AddonManager } from "./AddonManager";
import { TraktAccountCard } from "./ConnectedServices";
import { DiagnosticsSection } from "./DiagnosticsPanel";
import { AccountSettings } from "./Login";
import { DeviceFilesSettings } from "./DeviceFilesSettings";
import { ServerAddressSettings } from "./ServerAddressSettings";
import { LibraryManager } from "./LibraryManager";
import { MediaServerManager } from "./MediaServerManager";
import { SearchSettings } from "./SearchSettings";
import { HomeLayoutSettings } from "./HomeLayoutSettings";
import { NotificationChannelSettings, NotificationSettings } from "./NotificationSettings";
import { Heading, normalizeSearchText, SettingControl, SettingsLoad, SettingsSectionHead, SettingsSectionTitle } from "./settings-ui";
import { ServerBackupSettings, SettingsBackupSection } from "./BackupSettings";
import { askConfirm } from "./confirm-dialog";
import { LOCALES, LOCALE_NAMES, languageName, localeTag, t, useI18n, type Key, type Locale } from "./i18n";
import { sourceProfileName } from "./source-profile-copy";
import type { Addon, BuildInfo, LibraryView, RemoteQualityTier, SearchState, Session, Settings as AppSettings, SettingsPatch, SourceProfile, StillWatching, UpNextAt } from "./types";
import { resolveSourceProfile } from "./SeriesDownloadDialog";
import { SourceProfilesSettings } from "./SourceProfilesSettings";
import { SourceSortOptions } from "./source-rows";
import { UserManager } from "./UserManager";
import { KodiSettings } from "./KodiSettings";
import { TvAddonSettings } from "./TvAddonSettings";
import { DiagnosticsCounters } from "./stats-counters";
import { SignInAttemptsSettings, SignInRulesSettings } from "./SignInRulesSettings";
import { TwoFactorRequirement } from "./TwoFactorRequirement";
import { resolveStreamSort } from "./streams";
import { applicableDeviceStreamSort } from "./device-stream-sort";
import { deviceName, rememberDeviceName } from "./device-name";
import { useNetworkAway } from "./network-place";
import { allowMobileData, keepDisplayLit, usePocketNetwork } from "./pocket";
import { DOWNLOAD_SPEED_LIMITS } from "../../server/src/byte-rate";
import { UI_SCALES, useUiScale, writeUiScale, type UiScale } from "./ui-scale";
import { useRovingTabs } from "./use-roving-tabs";
import { useUnsavedDraft } from "./unsaved-drafts";
import { styledSubtitlesSupported } from "./ass-canvas";
import {
  SETTINGS_SECTION_EVENT,
  SETTINGS_SECTION_KEY,
  consumePendingSettingsSection,
  peekPendingSettingsSection,
  storedSettingsSection,
  visibleSettingsSections,
  type SettingsSectionId,
} from "./settings-sections";
import {
  DEFAULT_SUBTITLE_STYLE,
  SUBTITLE_BACKGROUND_OPACITIES,
  SUBTITLE_BACKGROUNDS,
  SUBTITLE_COLORS,
  SUBTITLE_EDGES,
  SUBTITLE_POSITIONS,
  SUBTITLE_SIZES,
  SUBTITLE_TEXT_OPACITIES,
  SubtitleText,
  subtitleStyleVars,
  type SubtitleStyle,
} from "./subtitle-style";

export function TmdbSettings({ configured, onSave, onError, restricted = false }: { configured: boolean; onSave: (patch: SettingsPatch) => Promise<void>; onError: (error: unknown) => void; restricted?: boolean }) {
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  useUnsavedDraft(apiKey.trim() !== "", apiKey);
  const submit = async () => {
    const value = apiKey.trim();
    if (!value) return;
    setBusy(true);
    try { await onSave({ tmdbApiKey: value }); setApiKey(""); }
    catch (error) { onError(error); }
    finally { setBusy(false); }
  };
  const clear = async () => {
    if (!await askConfirm(t("tmdb.removeConfirm"), t("common.remove"))) return;
    setBusy(true);
    try { await onSave({ tmdbApiKey: "" }); setApiKey(""); }
    catch (error) { onError(error); }
    finally { setBusy(false); }
  };
  return <section className="panel settings-section credentials-section">
    <SettingsSectionHead icon={<KeyRound/>} title={t("tmdb.title")} text={t("tmdb.sectionText")}/>
    {configured
      ? <p className="credentials-status" role="status">{t("tmdb.stored")}</p>
      : <p className="credentials-status muted">{t("tmdb.missing")}</p>}
    {!restricted && <div className="credentials-row"><label className="credentials-field">
      <span>{t(configured ? "tmdb.replaceKey" : "tmdb.apiKey")}</span>
      <PasswordInput autoComplete="off" spellCheck={false} value={apiKey} onChange={(event) => setApiKey(event.target.value)}
        aria-label={t("tmdb.keyLabel")} placeholder={configured ? "••••••••" : t("tmdb.keyPlaceholder")}/>
    </label>
    <div className="setting-actions">
      <button className="primary" disabled={busy || !apiKey.trim()} onClick={() => void submit()}>{t(configured ? "tmdb.replaceKey" : "tmdb.saveKey")}</button>
      {configured && <button className="danger" disabled={busy} onClick={() => void clear()}>{t("common.remove")}</button>}
    </div></div>}
  </section>;
}

export function MdblistSettings({ configured, onSave, onError, restricted = false }: { configured: boolean; onSave: (patch: SettingsPatch) => Promise<void>; onError: (error: unknown) => void; restricted?: boolean }) {
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  useUnsavedDraft(apiKey.trim() !== "", apiKey);
  const submit = async () => {
    const value = apiKey.trim();
    if (!value) return;
    setBusy(true);
    try { await onSave({ mdblistApiKey: value }); setApiKey(""); }
    catch (error) { onError(error); }
    finally { setBusy(false); }
  };
  const clear = async () => {
    if (!await askConfirm(t("mdblist.removeConfirm"), t("common.remove"))) return;
    setBusy(true);
    try { await onSave({ mdblistApiKey: "" }); setApiKey(""); }
    catch (error) { onError(error); }
    finally { setBusy(false); }
  };
  return <section className="panel settings-section credentials-section">
    <SettingsSectionHead icon={<KeyRound/>} title={t("mdblist.title")} text={t("mdblist.sectionText")}/>
    {configured
      ? <p className="credentials-status" role="status">{t("mdblist.stored")}</p>
      : <p className="credentials-status muted">{t("mdblist.missing")}</p>}
    {!restricted && <div className="credentials-row"><label className="credentials-field">
      <span>{t(configured ? "mdblist.replaceKey" : "mdblist.apiKey")}</span>
      <PasswordInput autoComplete="off" spellCheck={false} value={apiKey} onChange={(event) => setApiKey(event.target.value)}
        aria-label={t("mdblist.keyLabel")} placeholder={configured ? "••••••••" : t("mdblist.keyPlaceholder")}/>
    </label>
    <div className="setting-actions">
      <button className="primary" disabled={busy || !apiKey.trim()} onClick={() => void submit()}>{t(configured ? "mdblist.replaceKey" : "mdblist.saveKey")}</button>
      {configured && <button className="danger" disabled={busy} onClick={() => void clear()}>{t("common.remove")}</button>}
    </div></div>}
  </section>;
}

export function TraktSettings({ configured, onSave, onError, restricted = false, admin = false, onOpenAccount }: {
  configured: boolean;
  onSave: (patch: SettingsPatch) => Promise<void>;
  onError: (error: unknown) => void;
  restricted?: boolean;
  admin?: boolean;
  /** Each account connects its own Trakt on the Account page, not here. */
  onOpenAccount?: () => void;
}) {
  const [clientId, setClientId] = useState("");
  const [shipped, setShipped] = useState<boolean | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  useUnsavedDraft(clientId.trim() !== "", clientId);

  useEffect(() => {
    if (configured) return;
    let live = true;
    setFailed(false);
    api.trackers().then(
      (answer) => { if (live) setShipped(answer.clientIdConfigured); },
      (error) => { if (live) { setFailed(true); onError(error); } },
    );
    return () => { live = false; };
  }, [configured, attempt]);

  const submit = async () => {
    const value = clientId.trim();
    if (!value) return;
    setBusy(true);
    try {
      await onSave({ traktClientId: value });
      setClientId("");
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!await askConfirm(t("traktAdmin.removeConfirm"), t("common.remove"))) return;
    setBusy(true);
    try {
      await onSave({ traktClientId: "" });
      setClientId("");
      // The read that went out with the click may have come before the removal.
      setShipped(null);
      setAttempt((value) => value + 1);
    } catch (error) {
      onError(error);
    } finally {
      setBusy(false);
    }
  };

  return <section className="panel settings-section credentials-section trakt-admin-section">
    <SettingsSectionHead icon={<Link2/>} title={t("traktAdmin.title")} text={t("traktAdmin.sectionText")}/>
    {!configured && shipped === null
      ? <SettingsLoad failed={failed} onRetry={() => setAttempt((value) => value + 1)}/>
      : <p className={`credentials-status${configured || shipped ? "" : " muted"}`} role="status">
        {configured ? t("traktAdmin.own") : shipped ? t("traktAdmin.shipped") : t("traktAdmin.missing")}
      </p>}
    {(configured || shipped) && <div className="trakt-admin-connect">
      <p className="setting-note">{t("traktAdmin.connectHere")}</p>
      {onOpenAccount && <button type="button" onClick={onOpenAccount}>{t("traktAdmin.openAccount")}</button>}
    </div>}
    {!restricted && admin && <div className="credentials-row">
      <label className="credentials-field">
        <span>{t("traktAdmin.clientId")}</span>
        <input value={clientId} autoComplete="off" spellCheck={false}
          aria-label={t("traktAdmin.clientId")} placeholder={t("traktAdmin.placeholder")}
          onChange={(event) => setClientId(event.target.value)}/>
      </label>
      <div className="setting-actions">
        <button type="button" className="primary" disabled={busy || !clientId.trim()} onClick={() => void submit()}>
          {t("common.save")}
        </button>
        {configured && <button type="button" className="danger" disabled={busy} onClick={() => void remove()}>
          {t("common.remove")}
        </button>}
      </div>
    </div>}
    {admin && <p className="setting-note">
      {t("traktAdmin.howTo")}{" "}
      <a href="https://developer.trakt.tv/apps" target="_blank" rel="noreferrer">developer.trakt.tv/apps</a>
      {". "}{t("traktAdmin.redirect")}{" "}
      <code>urn:ietf:wg:oauth:2.0:oob</code>
      {". "}{t("traktAdmin.noSecret")}
    </p>}
  </section>;
}

export function RealDebridSettings({ configured, onSave, onError, restricted = false }: { configured: boolean; onSave: (patch: SettingsPatch) => Promise<void>; onError: (error: unknown) => void; restricted?: boolean }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  useUnsavedDraft(token.trim() !== "", token);
  const submit = async () => {
    const value = token.trim();
    if (!value) return;
    setBusy(true);
    try { await onSave({ realDebridToken: value }); setToken(""); }
    catch (error) { onError(error); }
    finally { setBusy(false); }
  };
  const clear = async () => {
    if (!await askConfirm(t("debrid.removeConfirm"), t("common.remove"))) return;
    setBusy(true);
    try { await onSave({ realDebridToken: "" }); setToken(""); }
    catch (error) { onError(error); }
    finally { setBusy(false); }
  };
  return <section className="panel settings-section credentials-section">
    <SettingsSectionHead icon={<KeyRound/>} title={t("debrid.title")} text={t("debrid.sectionText")}/>
    {configured
      ? <p className="credentials-status" role="status">{t("debrid.stored")}</p>
      : <p className="credentials-status muted">{t("debrid.missing")}</p>}
    {!restricted && <div className="credentials-row"><label className="credentials-field">
      <span>{t(configured ? "debrid.replaceToken" : "debrid.apiToken")}</span>
      <PasswordInput autoComplete="off" spellCheck={false} value={token} onChange={(event) => setToken(event.target.value)}
        aria-label={t("debrid.tokenLabel")} placeholder={configured ? "••••••••" : t("debrid.tokenPlaceholder")}/>
    </label>
    <div className="setting-actions">
      <button className="primary" disabled={busy || !token.trim()} onClick={() => void submit()}>{t(configured ? "debrid.replaceToken" : "debrid.saveToken")}</button>
      {configured && <button className="danger" disabled={busy} onClick={() => void clear()}>{t("common.remove")}</button>}
    </div></div>}
  </section>;
}

const REFRESH_HOURS = [0, 6, 12, 24, 48, 168] as const;
const refreshIntervalLabel = (hours: number) =>
  hours === 0 ? t("settings.addonRefreshOff")
  : hours === 168 ? t("settings.addonRefreshWeekly")
  : t("settings.addonRefreshHoursOption", { count: hours });

const tileShapeFields = [
  { title: "nav.home", field: "homeTileShape" },
  { title: "nav.catalog", field: "catalogTileShape" },
  { title: "nav.library", field: "libraryTileShape" },
  { title: "nav.favorites", field: "favoritesTileShape" },
  { title: "nav.resume", field: "resumeTileShape" },
  { title: "nav.following", field: "followingTileShape" },
  { title: "nav.lists", field: "listsTileShape" },
  { title: "searchAll.title", field: "searchTileShape" },
] as const satisfies readonly {
  title: Key;
  field: "homeTileShape" | "catalogTileShape" | "libraryTileShape" | "favoritesTileShape" | "resumeTileShape" | "followingTileShape" | "listsTileShape" | "searchTileShape";
}[];

const upNextLabel = (value: UpNextAt) => {
  if (value === "end") return t("settings.upNextEnd");
  if (value === "pct97") return t("settings.upNextPercent", { percent: 97 });
  if (value === "pct98") return t("settings.upNextPercent", { percent: 98 });
  if (value === "pct99") return t("settings.upNextPercent", { percent: 99 });
  if (value === "sec30") return t("settings.upNextSeconds", { seconds: 30 });
  if (value === "sec60") return t("settings.upNextMinutes", { minutes: 1 });
  if (value === "sec120") return t("settings.upNextMinutes", { minutes: 2 });
  return t("settings.upNextMinutes", { minutes: 3 });
};

function SubtitleAppearanceSettings({ settings, restricted, onSave }: {
  settings: AppSettings;
  restricted: boolean;
  onSave: (patch: SettingsPatch) => Promise<void>;
}) {
  const { t } = useI18n();
  const [previewHdr, setPreviewHdr] = useState(false);
  const percent = new Intl.NumberFormat(localeTag(), { style: "percent" });
  const liftedPercent = new Intl.NumberFormat(localeTag(), { style: "percent", signDisplay: "always" });
  const sdr = settings.subtitleStyle ?? DEFAULT_SUBTITLE_STYLE;
  const hdr = settings.subtitleStyleHdr;
  const showingHdr = Boolean(hdr) && previewHdr;
  const shown = showingHdr ? hdr! : sdr;
  const saveStyle = (patch: Partial<SubtitleStyle>) => {
    const next = { ...shown, ...patch };
    void onSave(showingHdr ? { subtitleStyleHdr: next } : { subtitleStyle: next });
  };
  useEffect(() => {
    if (!hdr) setPreviewHdr(false);
  }, [hdr]);

  return <>
    {/* The switch, the label and the preview stay on screen together while the controls below
        scroll under them, on a solid strip so nothing shows through beside the preview. */}
    <div className="subtitle-preview-sticky">
    {hdr && <div className="filter-tabs" role="group" aria-label={t("settings.subtitleStyleTitle")}>
      <button type="button" className={!previewHdr ? "active" : undefined} aria-pressed={!previewHdr} disabled={restricted} onClick={() => setPreviewHdr(false)}>{t("settings.subtitlePreviewSdr")}</button>
      <button type="button" className={previewHdr ? "active" : undefined} aria-pressed={previewHdr} disabled={restricted} onClick={() => setPreviewHdr(true)}>{t("settings.subtitlePreviewHdr")}</button>
    </div>}
    {hdr && <small className="subtitle-editing" aria-live="polite">{t(showingHdr ? "settings.subtitleEditingHdr" : "settings.subtitleEditingSdr")}</small>}
    <div className="subtitle-preview" style={{ ...subtitleStyleVars(shown), "--player-bottom-height": "0px", ...(shown.position > 0 ? { "--sub-lift": `${shown.position}%` } : {}) } as CSSProperties}>
      <div className="player-subtitles">
        <SubtitleText text={`${t("settings.subtitlePreviewLine1")}\n${t("settings.subtitlePreviewLine2")}`} style={shown}/>
      </div>
    </div>
    </div>
    <SettingControl title={t("settings.subtitleSize")}>
      <select aria-label={t("settings.subtitleSize")} disabled={restricted} value={shown.size} onChange={(event) => saveStyle({ size: Number(event.target.value) as SubtitleStyle["size"] })}>
        {SUBTITLE_SIZES.map((value) => <option key={value} value={value}>{percent.format(value / 100)}</option>)}
      </select>
    </SettingControl>
    <SettingControl title={t("settings.subtitleColor")}>
      <select aria-label={t("settings.subtitleColor")} disabled={restricted} value={shown.color} onChange={(event) => saveStyle({ color: event.target.value as SubtitleStyle["color"] })}>
        {SUBTITLE_COLORS.map((value) => <option key={value} value={value}>{t(`settings.subtitleColor${value[0]!.toUpperCase()}${value.slice(1)}` as Key)}</option>)}
      </select>
    </SettingControl>
    <SettingControl title={t("settings.subtitleTextOpacity")}>
      <select aria-label={t("settings.subtitleTextOpacity")} disabled={restricted} value={shown.textOpacity} onChange={(event) => saveStyle({ textOpacity: Number(event.target.value) as SubtitleStyle["textOpacity"] })}>
        {SUBTITLE_TEXT_OPACITIES.map((value) => <option key={value} value={value}>{percent.format(value / 100)}</option>)}
      </select>
    </SettingControl>
    <SettingControl title={t("settings.subtitleBackground")}>
      <select aria-label={t("settings.subtitleBackground")} disabled={restricted} value={shown.background} onChange={(event) => saveStyle({ background: event.target.value as SubtitleStyle["background"] })}>
        <option value="none">{t("settings.subtitleBackgroundNone")}</option>
        <option value="box">{t("settings.subtitleBackgroundBox")}</option>
        <option value="line">{t("settings.subtitleBackgroundLine")}</option>
      </select>
    </SettingControl>
    <SettingControl title={t("settings.subtitleBackgroundOpacity")}>
      <select aria-label={t("settings.subtitleBackgroundOpacity")} disabled={restricted || shown.background === "none"} value={shown.backgroundOpacity} onChange={(event) => saveStyle({ backgroundOpacity: Number(event.target.value) as SubtitleStyle["backgroundOpacity"] })}>
        {SUBTITLE_BACKGROUND_OPACITIES.map((value) => <option key={value} value={value}>{percent.format(value / 100)}</option>)}
      </select>
    </SettingControl>
    <SettingControl title={t("settings.subtitleEdge")}>
      <select aria-label={t("settings.subtitleEdge")} disabled={restricted} value={shown.edge} onChange={(event) => saveStyle({ edge: event.target.value as SubtitleStyle["edge"] })}>
        <option value="shadow">{t("settings.subtitleEdgeShadow")}</option>
        <option value="outline">{t("settings.subtitleEdgeOutline")}</option>
        <option value="none">{t("settings.subtitleEdgeNone")}</option>
      </select>
    </SettingControl>
    <SettingControl title={t("settings.subtitlePosition")}>
      <select aria-label={t("settings.subtitlePosition")} disabled={restricted} value={shown.position} onChange={(event) => saveStyle({ position: Number(event.target.value) as SubtitleStyle["position"] })}>
        {SUBTITLE_POSITIONS.map((value) => <option key={value} value={value}>{value === 0 ? t("settings.subtitlePositionDefault") : liftedPercent.format(value / 100)}</option>)}
      </select>
    </SettingControl>
    <SettingControl title={t("settings.subtitleHdr")} text={t("settings.subtitleHdrHint")}>
      <select aria-label={t("settings.subtitleHdr")} disabled={restricted} value={hdr ? "own" : "same"} onChange={(event) => {
        if (event.target.value === "own") {
          void onSave({ subtitleStyleHdr: { ...sdr, textOpacity: 75 } });
        } else {
          void onSave({ subtitleStyleHdr: null });
        }
      }}>
        <option value="same">{t("settings.subtitleHdrSame")}</option>
        <option value="own">{t("settings.subtitleHdrOwn")}</option>
      </select>
    </SettingControl>
    <div className="setting-actions">
      <button disabled={restricted || (!settings.subtitleStyle && !settings.subtitleStyleHdr)} onClick={() => void onSave({ subtitleStyle: null, subtitleStyleHdr: null })}>
        {t("settings.subtitleStyleReset")}
      </button>
    </div>
  </>;
}

const SETTINGS_PANEL_ID = "settings-panel";
const SETTINGS_HEADING_ID = "settings-section-heading";

const DOWNLOAD_WINDOW_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
const REMOTE_QUALITY_TIERS = [1080, 720, 480] as const satisfies readonly RemoteQualityTier[];

const remoteConversionWarning = (settings: AppSettings): Key | null => {
  if (settings.conversion === "pending") return "settings.remoteConversionPending";
  if (settings.conversion === "software") return "settings.remoteConversionSoftware";
  if (settings.conversion === "none") return "settings.remoteConversionNone";
  if (settings.bitrateControl === false) return "settings.remoteNoBitrateControl";
  return null;
};

function DownloadWindowSettings({ settings, restricted, onSave }: { settings: AppSettings; restricted: boolean; onSave: (patch: SettingsPatch) => Promise<void> }) {
  const { t } = useI18n();
  const [start, setStart] = useState(settings.downloadWindow?.start ?? "01:00");
  const [end, setEnd] = useState(settings.downloadWindow?.end ?? "07:00");
  useEffect(() => {
    setStart(settings.downloadWindow?.start ?? "01:00");
    setEnd(settings.downloadWindow?.end ?? "07:00");
  }, [settings.downloadWindow?.start, settings.downloadWindow?.end]);
  const configured = Boolean(settings.downloadWindow);
  // A browser may send seconds; the server takes `HH:MM:00` as `HH:MM`, and so does this.
  const minutes = (value: string) => /^\d\d:\d\d:00$/.test(value) ? value.slice(0, 5) : value;
  const savable = (from: string, to: string) => DOWNLOAD_WINDOW_TIME.test(minutes(from)) && DOWNLOAD_WINDOW_TIME.test(minutes(to)) && minutes(from) !== minutes(to);
  const saveTimes = (nextStart: string, nextEnd: string) => {
    if (!savable(nextStart, nextEnd)) return;
    void onSave({ downloadWindow: { start: minutes(nextStart), end: minutes(nextEnd) } });
  };
  return <SettingControl
    title={t("settings.downloadWindow")}
    text={t("settings.downloadWindowHint", { zone: settings.serverTimeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone })}
  >
    <div className="download-window-setting">
      <select
        aria-label={t("settings.downloadWindow")}
        disabled={restricted}
        value={configured ? "set" : "any"}
        onChange={(event) => {
          if (event.target.value === "any") void onSave({ downloadWindow: null });
          else saveTimes(start, end);
        }}
      >
        <option value="any">{t("settings.downloadWindowAny")}</option>
        <option value="set">{t("settings.downloadWindowSet")}</option>
      </select>
      {configured && <div className="download-window-times">
        <input
          type="time"
          step={60}
          aria-label={t("settings.downloadWindowFrom")}
          disabled={restricted}
          value={start}
          onChange={(event) => { setStart(event.target.value); saveTimes(event.target.value, end); }}
        />
        <input
          type="time"
          step={60}
          aria-label={t("settings.downloadWindowTo")}
          disabled={restricted}
          value={end}
          onChange={(event) => { setEnd(event.target.value); saveTimes(start, event.target.value); }}
        />
      </div>}
      {configured && !savable(start, end) && <small className="setting-note" role="alert">{t("err.downloadWindowInvalid")}</small>}
    </div>
  </SettingControl>;
}

function HomeNetworkSettings({ settings, restricted, onSave }: { settings: AppSettings; restricted: boolean; onSave: (patch: SettingsPatch) => Promise<void> }) {
  const { t } = useI18n();
  const savedLines = (settings.homeNetworks ?? []).join("\n");
  const conversionWarning = remoteConversionWarning(settings);
  const [lines, setLines] = useState(savedLines);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // Bumped by every successful save: the server writes a range in its own form, and one equal to
  // what it already held leaves `savedLines` unchanged, so the draft must still be reset to it.
  const [saves, setSaves] = useState(0);
  useEffect(() => {
    setLines(savedLines);
  }, [savedLines, saves]);
  useUnsavedDraft(lines !== savedLines, lines);
  const submit = async () => {
    setBusy(true);
    setError("");
    try {
      await onSave({
        homeNetworks: lines.split(/\r?\n/).map((line) => line.trim()).filter(Boolean),
      });
      setSaves((count) => count + 1);
    } catch (caught) {
      setError(describeError(caught));
    } finally {
      setBusy(false);
    }
  };
  return <section className="panel settings-section remote-settings-section">
    <SettingsSectionHead icon={<Globe/>} title={t("settings.homeNetworkTitle")} text={t("settings.homeNetworkHint")}/>
    <form onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <textarea
        aria-label={t("settings.homeNetworkTitle")}
        placeholder="100.101.0.0/16"
        rows={5}
        spellCheck={false}
        autoCapitalize="off"
        disabled={restricted || busy}
        value={lines}
        onChange={(event) => setLines(event.target.value)}
      />
      {error && <small className="setting-note" role="alert">{error}</small>}
      <div className="setting-actions">
        <button type="submit" className="primary" disabled={restricted || busy}>{t("common.save")}</button>
      </div>
    </form>
    <SettingControl title={t("settings.remoteQualityDefault")} text={t("settings.remoteQualityDefaultHint")}>
      <select
        aria-label={t("settings.remoteQualityDefault")}
        disabled={restricted}
        value={settings.remoteQualityDefault === undefined ? "" : String(settings.remoteQualityDefault)}
        onChange={(event) => void onSave({
          remoteQualityDefault: event.target.value === "" ? null : Number(event.target.value) as RemoteQualityTier,
        })}
      >
        <option value="">{t("settings.remoteQualityNone")}</option>
        {REMOTE_QUALITY_TIERS.map((height) => <option key={height} value={height}>{height}p</option>)}
      </select>
    </SettingControl>
    {conversionWarning && <p className="setting-note" role="status">{t(conversionWarning)}</p>}
    <p className="setting-note">{t("settings.homeNetworkCheck")}</p>
  </section>;
}

/** Below this width Settings shows the index or one section, not both side by side: a tablet
 *  held upright keeps the app's sidebar, and the two columns left beside it are too narrow. */
const SETTINGS_NARROW_QUERY = "(max-width: 900px)";

export function SettingsPage({ build, restricted = false, settings, deviceStreamSort, onDeviceStreamSort, deviceStreamSortAway, onDeviceStreamSortAway, search, onSearch, languages, libraries = [], addons, addonsMissing, session, onSession, onSave, onImported, onLibrariesChanged, onAddonsChanged, onSignInHere, onNotify, onError, sourceProfiles, onSourceProfilesChanged, onAccountSettingsChanged }: { onSourceProfilesChanged?: () => void; onAccountSettingsChanged?: () => void; build: BuildInfo | null; restricted?: boolean; settings: AppSettings; deviceStreamSort?: string | null; onDeviceStreamSort?: (value: string | null) => void; deviceStreamSortAway?: string | null; onDeviceStreamSortAway?: (value: string | null) => void; search: SearchState | null; onSearch: (state: SearchState) => void; languages: Array<{ code: string; name: string }>; libraries?: LibraryView[]; addons: Addon[]; addonsMissing?: "loading" | "failed" | undefined; session: Session; onSession: (session: Session) => void; onSave: (patch: SettingsPatch) => Promise<void>; onImported: (backup: unknown, skipMissing?: boolean) => Promise<string | undefined>; onLibrariesChanged: () => void; onAddonsChanged: () => Promise<void>; onSignInHere?: (username: string) => void; onNotify: (message: string) => void; onError: (error: unknown) => void; sourceProfiles: SourceProfile[] | null }) {
  const { t, locale, setLocale } = useI18n();
  const away = useNetworkAway();
  const { chosen: chosenUiScale, effective: effectiveUiScaleValue } = useUiScale();
  const [savedDeviceName, setSavedDeviceName] = useState(() => deviceName() ?? "");
  const pocketNetwork = usePocketNetwork();
  /** The server learns a name from the start-up call, so a changed one is sent at once. */
  const saveDeviceName = (value: string) => {
    if ((deviceName() ?? "") === value.trim()) return;
    rememberDeviceName(value);
    void api.me().catch(() => undefined);
  };
  const uiScalePercent = new Intl.NumberFormat(localeTag(), { style: "percent" });
  const admin = session.role === "admin";
  const sections = visibleSettingsSections({ admin, restricted });
  const pendingRef = useRef<SettingsSectionId | null | undefined>(undefined);
  if (pendingRef.current === undefined) pendingRef.current = peekPendingSettingsSection();
  const pendingSection = pendingRef.current && sections.some((section) => section.id === pendingRef.current)
    ? pendingRef.current
    : null;
  const [narrow, setNarrow] = useState(() =>
    typeof window.matchMedia === "function" && window.matchMedia(SETTINGS_NARROW_QUERY).matches);
  const [requestedSection, setSection] = useState<SettingsSectionId>(() =>
    pendingSection ?? storedSettingsSection({ admin, restricted }) ?? sections[0]!.id);
  // A role or restricted-mode change while the page is open can take the chosen section away.
  const section = sections.some((candidate) => candidate.id === requestedSection) ? requestedSection : sections[0]!.id;
  const [detail, setDetail] = useState(() => Boolean(narrow && pendingSection));
  usePagePlace("settings", narrow && detail ? section : "", () => ({ section: narrow && detail ? section : null, top: window.scrollY }), (place) => {
    if (!place.section) return;
    selectSection(place.section);
    requestAnimationFrame(() => scrollWindow(place.top));
  });
  const [query, setQuery] = useState("");
  const [reveal, setReveal] = useState<{ section: SettingsSectionId; term: Key; nonce: number } | null>(null);
  const indexScrollTop = useRef(0);
  const focusSelectedOnIndex = useRef(false);
  // On a phone the index tab disappears when a section opens, so focus moves to the section heading.
  const focusDetailHeading = useRef(false);
  const revealElement = useRef<HTMLElement | null>(null);
  const revealTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(SETTINGS_NARROW_QUERY);
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => { consumePendingSettingsSection(); }, []);

  const headerRef = useRef<HTMLElement>(null);
  const scrollWindow = (top: number) => {
    if (window.scrollY === top) return;
    try { window.scrollTo({ top }); } catch { /* scrolling is unavailable in jsdom */ }
  };
  const selectSection = (next: SettingsSectionId, term?: Key) => {
    if (!sections.some((candidate) => candidate.id === next)) return;
    if (narrow && !detail) indexScrollTop.current = window.scrollY;
    setSection(next);
    setReveal(term ? { section: next, term, nonce: Date.now() } : null);
    try { sessionStorage.setItem(SETTINGS_SECTION_KEY, next); } catch { /* private mode may refuse storage */ }
    if (narrow) {
      focusDetailHeading.current = true;
      setDetail(true);
      scrollWindow(0);
      return;
    }
    // The index stays in view while the page is scrolled; the section it opens starts at its heading.
    if (next !== section) headerRef.current?.scrollIntoView?.({ block: "nearest" });
  };
  // On a phone the arrows only move along the index; Enter, Space or a tap opens the section.
  const moveSelection = (next: SettingsSectionId) => {
    if (!narrow) { selectSection(next); return; }
    setSection(next);
    setReveal(null);
    try { sessionStorage.setItem(SETTINGS_SECTION_KEY, next); } catch { /* private mode may refuse storage */ }
  };
  const tabProps = useRovingTabs(sections.map((candidate) => candidate.id), section, moveSelection, { vertical: true });

  useEffect(() => {
    const onOpen = (event: Event) => {
      consumePendingSettingsSection();
      const next = (event as CustomEvent<SettingsSectionId>).detail;
      if (next) selectSection(next);
    };
    window.addEventListener(SETTINGS_SECTION_EVENT, onOpen);
    return () => window.removeEventListener(SETTINGS_SECTION_EVENT, onOpen);
  });

  useEffect(() => {
    if (!narrow || !detail || !focusDetailHeading.current) return;
    focusDetailHeading.current = false;
    document.getElementById(SETTINGS_HEADING_ID)?.focus({ preventScroll: true });
  }, [detail, narrow, section]);

  useEffect(() => {
    if (!narrow || detail || !focusSelectedOnIndex.current) return;
    focusSelectedOnIndex.current = false;
    document.getElementById(`settings-tab-${section}`)?.focus();
    scrollWindow(indexScrollTop.current);
  }, [detail, narrow, section]);

  // A section may load its controls after it renders, so the reveal waits for the target to appear.
  useEffect(() => {
    if (!reveal || reveal.section !== section) return;
    const term = t(reveal.term).trim();
    // A term names a control's label, a card's head, or a heading inside a card (blocked
    // addresses, poster counters, tile shapes), so every one of those is a target.
    const find = () => {
      const match = [...document.querySelectorAll<HTMLElement>("#settings-panel strong, #settings-panel h3, #settings-panel h4")]
        .find((candidate) => candidate.textContent?.trim() === term);
      return match?.closest<HTMLElement>(".setting-control, .tile-shapes-heading, .settings-section, section, details") ?? null;
    };
    const show = (container: HTMLElement) => {
      revealElement.current?.classList.remove("settings-reveal");
      revealElement.current = container;
      container.classList.add("settings-reveal");
      container.scrollIntoView?.({ block: "center" });
      window.clearTimeout(revealTimer.current);
      revealTimer.current = window.setTimeout(() => {
        container.classList.remove("settings-reveal");
        if (revealElement.current === container) revealElement.current = null;
      }, 1600);
      setReveal(null);
    };
    const found = find();
    if (found) { show(found); return; }
    const panel = document.getElementById(SETTINGS_PANEL_ID);
    if (!panel || typeof MutationObserver === "undefined") return;
    const observer = new MutationObserver(() => {
      const target = find();
      if (target) { observer.disconnect(); show(target); }
    });
    observer.observe(panel, { childList: true, subtree: true, characterData: true });
    const giveUp = window.setTimeout(() => { observer.disconnect(); setReveal(null); }, 5000);
    return () => { observer.disconnect(); window.clearTimeout(giveUp); };
  }, [reveal, section, t]);
  useEffect(() => () => {
    window.clearTimeout(revealTimer.current);
    revealElement.current?.classList.remove("settings-reveal");
  }, []);

  // The names come from the browser in the active language, so they need sorting there too.
  const languageOptions = languages
    .map((item) => ({ code: item.code, name: languageName(item.code) }))
    .sort((a, b) => a.name.localeCompare(b.name, localeTag()))
    .map((item) => <option key={item.code} value={item.code}>{item.name}</option>);
  const tileShapes = [{ value: "poster", key: "settings.shape.poster" }, { value: "wide", key: "settings.shape.wide" }] as const;
  const tileSizes = [{ value: "compact", key: "settings.tile.compact" }, { value: "small", key: "settings.tile.small" }, { value: "medium", key: "settings.tile.medium" }, { value: "large", key: "settings.tile.large" }, { value: "xlarge", key: "settings.tile.xlarge" }] as const;
  // The server stores a download or follow default only from rules this account may download with.
  const ruleProfiles = sourceProfiles?.filter((profile) => profile.template === "rules" && profile.operations.includes("downloadToLibrary")) ?? [];
  // Which root a download lands under is a property of the library, and a mount differs per
  // install; showing a fixed path was the last thing here that assumed one.
  const libraryRoot = (libraries.find((library) => library.defaultMovie) ?? libraries[0])?.root ?? t("settings.noLibraryRoot");
  const selectedSection = sections.find((candidate) => candidate.id === section) ?? sections[0]!;
  const groups = [
    { id: "me" as const, label: "settings.group.me" as const, items: sections.filter((candidate) => candidate.group === "me") },
    { id: "server" as const, label: "settings.group.server" as const, items: sections.filter((candidate) => candidate.group === "server") },
  ].filter((group) => group.items.length > 0);
  const normalizedQuery = normalizeSearchText(query);
  /** Settings only the app has, and only one new enough. */
  const offered = (term: string) => term === "downloads.pocket.mobile" ? pocketNetwork !== null
    : term !== "downloads.pocket.lit" || pocketNetwork?.staysLit !== undefined;
  const searchHits = normalizedQuery
    ? sections.flatMap((candidate) => {
        const matchedTerm = candidate.terms.find((term) => offered(term) && normalizeSearchText(t(term)).includes(normalizedQuery));
        const matchesSection = normalizeSearchText(t(candidate.title)).includes(normalizedQuery)
          || normalizeSearchText(t(candidate.text)).includes(normalizedQuery);
        return matchedTerm || matchesSection ? [{ section: candidate, term: matchedTerm }] : [];
      })
    : [];

  const returnToIndex = () => {
    focusSelectedOnIndex.current = true;
    setDetail(false);
  };

  return <section className="settings-page">{!(narrow && detail) && <div className="settings-title"><Heading eyebrow={t("settings.eyebrow")} title={t("settings.title")}/><span><Check/> {t("settings.autosave")}</span></div>}
    {restricted && <p className="notice">{t("restricted.notice")}</p>}
    <div className={`settings-layout${narrow ? " is-narrow" : ""}${detail ? " is-detail" : ""}`}>
      <nav className="settings-index" hidden={narrow && detail}>
        <input type="search" className="settings-search" aria-label={t("settings.search")} placeholder={t("settings.search")}
          value={query} onChange={(event) => setQuery(event.target.value)}/>
        {normalizedQuery
          ? <div className="settings-search-results">
              {searchHits.length > 0
                ? searchHits.map((hit) => <button key={hit.section.id} type="button" className="settings-search-hit"
                    onClick={() => { selectSection(hit.section.id, hit.term); setQuery(""); }}>
                    <span><strong>{t(hit.section.title)}</strong>{hit.term && <small>{t(hit.term)}</small>}</span>
                    <ChevronRight aria-hidden="true"/>
                  </button>)
                : <p className="settings-search-empty" role="status">{t("settings.searchEmpty")}</p>}
            </div>
          : <div role="tablist" aria-orientation="vertical" aria-label={t("settings.sectionsLabel")}>
              {groups.map((group) => <div key={group.id} className={`settings-group settings-group-${group.id}`}>
                <div className="settings-group-label">{t(group.label)}</div>
                {group.items.map((candidate) => {
                  const Icon = candidate.icon;
                  return <button key={candidate.id} type="button" role="tab" id={`settings-tab-${candidate.id}`}
                    aria-selected={candidate.id === section} aria-controls={SETTINGS_PANEL_ID}
                    aria-describedby={`settings-tab-${candidate.id}-text`}
                    className={`settings-tab settings-tab-${candidate.group}${candidate.id === section ? " active" : ""}`}
                    onClick={() => selectSection(candidate.id)} {...tabProps(candidate.id)}>
                    <i><Icon aria-hidden="true"/></i>
                    <span><span>{t(candidate.title)}</span><small id={`settings-tab-${candidate.id}-text`} aria-hidden="true" title={t(candidate.text)}>{t(candidate.text)}</small></span>
                    {narrow && <ChevronRight className="settings-tab-chevron" aria-hidden="true"/>}
                  </button>;
                })}
              </div>)}
            </div>}
      </nav>
      <div className="settings-content" hidden={narrow && !detail}>
        {narrow && <button type="button" className="settings-back" data-back="" onClick={returnToIndex}><ChevronLeft aria-hidden="true"/>{t("settings.back")}</button>}
        <header ref={headerRef} className="settings-section-header">
          <i>{(() => { const Icon = selectedSection.icon; return <Icon aria-hidden="true"/>; })()}</i>
          <div><h2 id={SETTINGS_HEADING_ID} tabIndex={-1}>{t(selectedSection.title)}</h2><p>{t(selectedSection.text)}</p></div>
          <span className={`scope-badge settings-scope-${selectedSection.group}`}>{t(`settings.scope.${selectedSection.group}` as Key)}</span>
        </header>
        <SettingsSectionTitle.Provider value={t(selectedSection.title)}>
        <div className="settings-grid" id={SETTINGS_PANEL_ID} role="tabpanel" aria-labelledby={SETTINGS_HEADING_ID}>
      {section === "general" && <section className="panel settings-section language-section">
        <SettingControl title={t("settings.uiLanguage")} text={t("settings.uiLanguageHint")}>
          <select aria-label={t("settings.uiLanguage")} disabled={restricted} value={locale} onChange={(event) => {
            const next = event.target.value as Locale;
            setLocale(next);
            void onSave({ uiLanguage: next });
          }}>{LOCALES.map((code) => <option key={code} value={code}>{LOCALE_NAMES[code]}</option>)}</select>
        </SettingControl>
        <SettingControl title={t("settings.startView")} text={t("settings.startViewHint")}>
          <select aria-label={t("settings.startView")} disabled={restricted} value={settings.startView} onChange={(event) => void onSave({ startView: event.target.value as AppSettings["startView"] })}>
            <option value="catalog">{t("nav.catalog")}</option><option value="home">{t("nav.home")}</option><option value="library">{t("nav.library")}</option>
          </select>
        </SettingControl>
        <SettingControl title={t("settings.uiScale")} text={t("settings.uiScaleHint")}>
          <div className="ui-scale-setting">
            <select aria-label={t("settings.uiScale")} value={chosenUiScale} onChange={(event) => writeUiScale(Number(event.target.value) as UiScale, event.currentTarget)}>
              {UI_SCALES.map((scale) => {
                const percent = uiScalePercent.format(scale);
                return <option key={scale} value={scale}>{scale === 1 ? t("settings.uiScaleStandard", { percent }) : percent}</option>;
              })}
            </select>
            {effectiveUiScaleValue < chosenUiScale && <small className="setting-note" role="status">
              {t("settings.uiScaleLimited", { percent: uiScalePercent.format(effectiveUiScaleValue) })}
            </small>}
          </div>
        </SettingControl>
        <SettingControl title={t("settings.deviceName")} text={t("settings.deviceNameHint")}>
          <input
            aria-label={t("settings.deviceName")}
            maxLength={40}
            placeholder={t("settings.deviceNamePlaceholder")}
            value={savedDeviceName}
            onBlur={() => saveDeviceName(savedDeviceName)}
            onChange={(event) => setSavedDeviceName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") saveDeviceName(savedDeviceName);
            }}
          />
        </SettingControl>
        {pocketNetwork && <SettingControl title={t("downloads.pocket.mobile")} text={t("downloads.pocket.mobileHint")}>
          <span className="switch"><input type="checkbox" role="switch" checked={pocketNetwork.mobileAllowed} onChange={(event) => allowMobileData(event.target.checked)}/><span/></span>
        </SettingControl>}
        {pocketNetwork?.staysLit !== undefined && <SettingControl title={t("downloads.pocket.lit")} text={t("downloads.pocket.litHint")}>
          <span className="switch"><input type="checkbox" role="switch" checked={pocketNetwork.staysLit} onChange={(event) => keepDisplayLit(event.target.checked)}/><span/></span>
        </SettingControl>}
      </section>}
      {section === "appearance" && <section className="panel settings-section appearance-section">
        <SettingControl title={t("settings.tileSize")} text={t("settings.tileSizeHint")}><select aria-label={t("settings.tileSize")} disabled={restricted} value={settings.tileSize} onChange={(event) => void onSave({ tileSize: event.target.value as AppSettings["tileSize"] })}>{tileSizes.map((size) => <option key={size.value} value={size.value}>{t(size.key)}</option>)}</select></SettingControl>
        <div className="tile-shapes-heading">
          <strong>{t("settings.tileShapes")}</strong>
          <small>{t("settings.tileShapesHint")}</small>
        </div>
        {tileShapeFields.map((row) => restricted && row.field === "homeTileShape" ? null : <SettingControl key={row.field} title={t(row.title)}>
          <select
            aria-label={`${t("settings.tileShapes")}: ${t(row.title)}`}
            disabled={restricted}
            value={settings[row.field]}
            onChange={(event) => void onSave({ [row.field]: event.target.value as AppSettings["homeTileShape"] })}
          >
            {tileShapes.map((shape) => <option key={shape.value} value={shape.value}>{t(shape.key)}</option>)}
          </select>
        </SettingControl>)}
        <SettingControl title={t("settings.catalogOpen")} text={t("settings.catalogOpenHint")}><select aria-label={t("settings.catalogOpen")} disabled={restricted} value={settings.catalogOpen ?? "panel"} onChange={(event) => void onSave({ catalogOpen: event.target.value as "panel" | "detail" })}><option value="panel">{t("settings.catalogOpenPanel")}</option><option value="detail">{t("settings.catalogOpenDetail")}</option></select></SettingControl>
        <SettingControl title={t("settings.sameTitles")} text={t("settings.sameTitlesHint")}><select aria-label={t("settings.sameTitles")} disabled={restricted} value={settings.mergeByName ? "1" : "0"} onChange={(event) => void onSave({ mergeByName: event.target.value === "1" })}><option value="1">{t("settings.merge")}</option><option value="0">{t("settings.showSeparately")}</option></select></SettingControl>
      </section>}
      {section === "home" && <HomeLayoutSettings disabled={restricted} onError={onError}/>}
      {section === "playback" && <>
        <section className="panel settings-section playback-section"><SettingsSectionHead icon={<CirclePlay/>} title={t("settings.playbackTitle")} text={t("settings.playbackText")}/>
          <div className="playback-settings">
            <SettingControl title={t("settings.audioLanguage")} text={t("settings.audioLanguageHint")}><select aria-label={t("settings.audioLanguageLabel")} disabled={restricted} value={settings.audioLanguage} onChange={(event) => void onSave({ audioLanguage: event.target.value })}>{languageOptions}</select></SettingControl>
            <SettingControl title={t("settings.audioFallback")} text={t("settings.audioFallbackHint")}><select aria-label={t("settings.audioFallbackLabel")} disabled={restricted} value={settings.secondAudioLanguage ?? "en"} onChange={(event) => void onSave({ secondAudioLanguage: event.target.value })}><option value="none">{t("settings.audioFallbackNone")}</option>{languageOptions}</select></SettingControl>
            <SettingControl title={t("settings.subtitleLanguage")} text={t("settings.subtitleLanguageHint")}><select aria-label={t("settings.subtitleLanguageLabel")} disabled={restricted} value={settings.subtitleLanguage} onChange={(event) => void onSave({ subtitleLanguage: event.target.value })}>{languageOptions}</select></SettingControl>
            <SettingControl title={t("settings.subtitleFallback")} text={t("settings.subtitleFallbackHint")}><select aria-label={t("settings.subtitleFallbackLabel")} disabled={restricted} value={settings.secondSubtitleLanguage ?? "en"} onChange={(event) => void onSave({ secondSubtitleLanguage: event.target.value })}><option value="none">{t("settings.subtitleFallbackNone")}</option>{languageOptions}</select></SettingControl>
          </div>
          {!session.child && <SettingControl title={t("settings.remoteQuality")} text={t("settings.remoteQualityHint")}>
            <select
              aria-label={t("settings.remoteQuality")}
              disabled={restricted}
              value={settings.remoteQuality === undefined ? "inherit" : String(settings.remoteQuality)}
              onChange={(event) => {
                const value = event.target.value;
                void onSave({
                  remoteQuality: value === "inherit" ? null : value === "none" ? "none" : Number(value) as RemoteQualityTier,
                });
              }}
            >
              <option value="inherit">{t("settings.remoteQualityInherit")}</option>
              <option value="none">{t("settings.remoteQualityNone")}</option>
              {REMOTE_QUALITY_TIERS.map((height) => <option key={height} value={height}>{height}p</option>)}
            </select>
          </SettingControl>}
          <SettingControl title={t("settings.subtitleMenuPreferred")} text={t("settings.subtitleMenuPreferredHint")}>
            <label className="switch"><input type="checkbox" role="switch" aria-label={t("settings.subtitleMenuPreferred")} disabled={restricted} checked={settings.subtitleMenuPreferredOnly === true} onChange={(event) => void onSave({ subtitleMenuPreferredOnly: event.target.checked })}/><span/></label>
          </SettingControl>
          <SettingControl title={t("settings.subtitleAutoSync")} text={t("settings.subtitleAutoSyncHint")}>
            <label className="switch"><input type="checkbox" role="switch" aria-label={t("settings.subtitleAutoSync")} disabled={restricted} checked={settings.subtitleAutoSync === true} onChange={(event) => void onSave({ subtitleAutoSync: event.target.checked })}/><span/></label>
          </SettingControl>
          <SettingControl title={t("settings.askUnderstood")} text={t("settings.askUnderstoodHint")}>
            <label className="switch"><input type="checkbox" role="switch" aria-label={t("settings.askUnderstood")} disabled={restricted} checked={settings.askUnderstood === true} onChange={(event) => void onSave({ askUnderstood: event.target.checked })}/><span/></label>
          </SettingControl>
          {styledSubtitlesSupported() && <SettingControl title={t("settings.styledSubtitles")} text={t("settings.styledSubtitlesHint")}>
            <label className="switch"><input type="checkbox" role="switch" aria-label={t("settings.styledSubtitles")} disabled={restricted} checked={settings.styledSubtitles === true} onChange={(event) => void onSave({ styledSubtitles: event.target.checked })}/><span/></label>
          </SettingControl>}
          <SettingControl title={t("settings.upNextAt")} text={t("settings.upNextAtHint")}>
            <select aria-label={t("settings.upNextAtLabel")} disabled={restricted} value={settings.upNextAt ?? "end"} onChange={(event) => void onSave({ upNextAt: event.target.value as UpNextAt })}>
              {(["end", "pct97", "pct98", "pct99", "sec30", "sec60", "sec120", "sec180"] as const).map((value) => <option key={value} value={value}>{upNextLabel(value)}</option>)}
            </select>
          </SettingControl>
          <SettingControl title={t("settings.stillWatching")} text={t("settings.stillWatchingHint")}>
            <select aria-label={t("settings.stillWatchingLabel")} disabled={restricted} value={settings.stillWatching ?? "3"} onChange={(event) => void onSave({ stillWatching: event.target.value as StillWatching })}>
              <option value="off">{t("settings.stillWatchingOff")}</option>
              {(["2", "3", "4", "5"] as const).map((value) => <option key={value} value={value}>{t("settings.stillWatchingAfter", { count: value })}</option>)}
            </select>
          </SettingControl>
          <SettingControl title={t("settings.skipSegments")} text={t("settings.skipSegmentsHint")}>
            <select aria-label={t("settings.skipSegmentsLabel")} disabled={restricted} value={settings.skipSegmentsAuto ? "1" : "0"} onChange={(event) => void onSave({ skipSegmentsAuto: event.target.value === "1" })}>
              <option value="0">{t("settings.skipAsk")}</option><option value="1">{t("settings.skipAuto")}</option>
            </select>
          </SettingControl>
          <SettingControl title={t("settings.skipBackSubtitles")} text={t("settings.skipBackSubtitlesHint")}>
            <select aria-label={t("settings.skipBackSubtitlesLabel")} disabled={restricted} value={settings.skipBackSubtitles === false ? "0" : "1"} onChange={(event) => void onSave({ skipBackSubtitles: event.target.value === "1" })}>
              <option value="1">{t("settings.skipBackSubtitlesOn")}</option><option value="0">{t("settings.skipBackSubtitlesOff")}</option>
            </select>
          </SettingControl>
          <SettingControl title={t("settings.resumeOpen")} text={t("settings.resumeOpenHint")}><select aria-label={t("settings.resumeOpen")} disabled={restricted} value={settings.resumeOpen ?? "detail"} onChange={(event) => void onSave({ resumeOpen: event.target.value as "detail" | "play" })}><option value="detail">{t("settings.resumeOpenDetail")}</option><option value="play">{t("settings.resumeOpenPlay")}</option></select></SettingControl>
        </section>
        <section className="panel settings-section playback-section subtitle-style-section"><SettingsSectionHead icon={<Captions/>} title={t("settings.subtitleStyleTitle")} text={t("settings.subtitleStyleText")}/>
          <SubtitleAppearanceSettings settings={settings} restricted={restricted} onSave={onSave}/>
        </section>
        <DeviceFilesSettings/>
      </>}
      {section === "privacy" && <>
        <SearchSettings state={search} onState={onSearch} onNotify={onNotify} onError={onError}/>
        <section className="panel settings-section history-section">
          <SettingsSectionHead icon={<CirclePlay/>} title={t("settings.leftOffTitle")} text={t("settings.leftOffText")}/>
          <SettingControl title={t("settings.trackProgress")} text={t("settings.trackProgressHint")}>
            <select aria-label={t("settings.trackProgressLabel")} disabled={restricted} value={settings.trackProgress ? "1" : "0"} onChange={(event) => void onSave({ trackProgress: event.target.value === "1" })}>
              <option value="1">{t("settings.store")}</option><option value="0">{t("settings.doNotStore")}</option>
            </select>
          </SettingControl>{!restricted && <SettingControl title={t("settings.history")} text={t("settings.historyHint")}>
            <button className="danger" onClick={async () => {
              if (!await askConfirm(t("settings.historyConfirm"), t("common.delete"))) return;
              try { await api.clearProgress(); onNotify(t("settings.historyCleared")); } catch (error) { onError(error); }
            }}><Trash2/> {t("settings.clearHistory")}</button></SettingControl>}
        </section>
      </>}
      {section === "notify" && <NotificationSettings restricted={restricted} onNotify={onNotify} onError={onError}/>}
      {section === "sources" && <>
      {ruleProfiles.length > 0 && <section className="panel settings-section source-defaults-section">
        <SettingsSectionHead icon={<ListFilter/>} title={t("settings.defaultsTitle")} text={t("settings.defaultsHint")}/>
        <>
          <SettingControl title={t("settings.defaultRulesDownloads")} text={t("settings.defaultRulesDownloadsHint")}>
            <select aria-label={t("settings.defaultRulesDownloads")} disabled={restricted} value={resolveSourceProfile(ruleProfiles, settings.downloadSourceProfile, false)?.id ?? ""} onChange={(event) => void onSave({ downloadSourceProfile: event.target.value })}>
              {ruleProfiles.map((profile) => <option key={profile.id} value={profile.id}>{sourceProfileName(profile.nameKey, profile.name)}</option>)}
            </select>
          </SettingControl>
          <SettingControl title={t("settings.defaultRulesFollows")} text={t("settings.defaultRulesFollowsHint")}>
            <select aria-label={t("settings.defaultRulesFollows")} disabled={restricted} value={resolveSourceProfile(ruleProfiles, settings.followSourceProfile, true)?.id ?? ""} onChange={(event) => void onSave({ followSourceProfile: event.target.value })}>
              {ruleProfiles.map((profile) => <option key={profile.id} value={profile.id}>{sourceProfileName(profile.nameKey, profile.name)}</option>)}
            </select>
          </SettingControl>
        </>
      </section>}
      <section className="panel settings-section source-order-section">
        <SettingsSectionHead icon={<ListFilter/>} title={t("settings.sourceOrderTitle")} text={t("settings.sourceOrderText")}/>
        <SettingControl title={t("settings.streamSort")} text={t("settings.defaultRulesHint")}>
          <select aria-label={t("settings.streamSort")} disabled={restricted} value={resolveStreamSort(settings.streamSort, sourceProfiles)} onChange={(event) => void onSave({ streamSort: event.target.value })}>
            <SourceSortOptions profiles={sourceProfiles} value={settings.streamSort}/>
          </select>
        </SettingControl>
        <SettingControl title={t("settings.streamSortDevice")} text={t("settings.streamSortDeviceHint")}>
          <select aria-label={t("settings.streamSortDevice")} disabled={restricted}
            value={applicableDeviceStreamSort(deviceStreamSort ?? null, sourceProfiles) ?? ""}
            onChange={(event) => onDeviceStreamSort?.(event.target.value || null)}>
            <option value="">{t("settings.streamSortDeviceAccount")}</option>
            <SourceSortOptions profiles={sourceProfiles} value={deviceStreamSort ?? settings.streamSort}/>
          </select>
        </SettingControl>
        <SettingControl title={t("settings.streamSortAway")} text={t("settings.streamSortAwayHint")}>
          <select aria-label={t("settings.streamSortAway")} disabled={restricted}
            value={settings.streamSortAway ?? ""}
            onChange={(event) => void onSave({ streamSortAway: event.target.value || null })}>
            <option value="">{t("settings.streamSortAwaySame")}</option>
            <SourceSortOptions profiles={sourceProfiles} value={settings.streamSortAway ?? settings.streamSort}/>
          </select>
        </SettingControl>
        <SettingControl title={t("settings.streamSortAwayDevice")} text={t("settings.streamSortAwayDeviceHint")}>
          <select aria-label={t("settings.streamSortAwayDevice")} disabled={restricted}
            value={applicableDeviceStreamSort(deviceStreamSortAway ?? null, sourceProfiles) ?? ""}
            onChange={(event) => onDeviceStreamSortAway?.(event.target.value || null)}>
            <option value="">{t("settings.streamSortDeviceAccount")}</option>
            <SourceSortOptions profiles={sourceProfiles} value={deviceStreamSortAway ?? settings.streamSortAway ?? settings.streamSort}/>
          </select>
        </SettingControl>
        <p className="setting-note">{t(away ? "settings.networkAway" : "settings.networkHome")}</p>
        {/* One card for the account's own source and file-name choices: the download limits the
            old "Downloads" head promised live in the server's Downloads section now. */}
        <SettingControl title={t("settings.downloadTitleLanguage")} text={t("settings.downloadTitleLanguageHint")}>
          <select aria-label={t("settings.downloadTitleLanguage")} disabled={restricted} value={settings.downloadTitleLanguage} onChange={(event) => void onSave({ downloadTitleLanguage: event.target.value })}>
            <option value="ui">{t("settings.downloadTitleLanguageUi", { language: LOCALE_NAMES[locale] })}</option>{languageOptions}
          </select>
        </SettingControl>
      </section>
      {!admin && <section className="panel settings-section my-addons-section">
        <SettingsSectionHead icon={<PackagePlus/>} title={t("settings.myAddonsTitle")} text={t("settings.myAddonsText")}/>
        <AddonManager embedded addons={addons} missing={addonsMissing} libraries={libraries} restricted={restricted} admin={false} child={session.child}
          onChanged={onAddonsChanged} onOrderChanged={onAddonsChanged} onNotify={onNotify} onError={onError}/>
      </section>}
      {admin && <section className="panel settings-section admin-addon-order-section">
        <SettingsSectionHead icon={<PackagePlus/>} title={t("settings.section.addons")} text={t("settings.adminAddonOrder")}/>
        <button type="button" onClick={() => selectSection("addons")}>{t("settings.openAddons")}</button>
      </section>}
      </>}
      {section === "rules" && <>
        {!restricted && <SourceProfilesSettings languages={languages} titleKey="settings.sourceRulesTitle" hintKey="settings.sourceRulesHint" {...(onSourceProfilesChanged ? { onChanged: onSourceProfilesChanged } : {})}/>}
      </>}
      {section === "services" && <>
      <TmdbSettings configured={settings.tmdbConfigured} onSave={onSave} onError={onError} restricted={restricted || !admin}/>
      <MdblistSettings configured={settings.mdblistConfigured ?? false} onSave={onSave} onError={onError} restricted={restricted || !admin}/>
      <TraktSettings configured={Boolean(settings.traktClientId)} onSave={onSave} onError={onError}
        restricted={restricted} admin={admin} {...(session.child ? {} : { onOpenAccount: () => selectSection("account") })}/>
      <RealDebridSettings configured={settings.realDebridConfigured} onSave={onSave} onError={onError} restricted={restricted || !admin}/>
      <NotificationChannelSettings restricted={restricted} onNotify={onNotify} onError={onError}/>
      </>}
      {section === "account" && <>
        <ServerAddressSettings session={session}/>
        <AccountSettings session={session} onSession={onSession} onNotify={onNotify} onError={onError} restricted={restricted}/>
        {!session.child && <TvAddonSettings session={session} restricted={restricted} onNotify={onNotify} onError={onError}/>}
        {!session.child && <KodiSettings onNotify={onNotify} onError={onError}/>}
        {!session.child && <TraktAccountCard restricted={restricted} trackProgress={settings.trackProgress} admin={admin}
          onOpenServices={() => selectSection("services")} onNotify={onNotify} onError={onError}/>}
      </>}
      {section === "libraries" && <>
        <section className="panel settings-section library-manager-section"><SettingsSectionHead icon={<Library/>} title={t("settings.localLibrariesTitle")} text={t("library.librariesHint")}/><LibraryManager restricted={restricted || !admin} onChanged={onLibrariesChanged} onError={onError} onNotify={onNotify}/></section>
        {!restricted && <section className="panel settings-section media-server-section"><SettingsSectionHead icon={<Server/>} title={t("mediaServer.title")} text={t("mediaServer.hint")}/><MediaServerManager onError={onError} onChanged={onLibrariesChanged} localLibraries={libraries}/></section>}
        <section className="panel settings-section library-scan-section">
          <SettingsSectionHead icon={<HardDrive/>} title={t("settings.libraryScanTitle")} text={t("settings.libraryScanText")}/>
          <SettingControl title={t("settings.autoScan")} text={t("settings.autoScanHint")}>
            <select aria-label={t("settings.autoScanLabel")} disabled={restricted || !admin} value={settings.libraryAutoScan ? "1" : "0"} onChange={(event) => void onSave({ libraryAutoScan: event.target.value === "1" })}>
              <option value="1">{t("settings.autoScanOn")}</option><option value="0">{t("settings.autoScanOff")}</option>
            </select>
          </SettingControl>
          <SettingControl title={t("settings.scanDuringDownload")} text={t("settings.scanDuringDownloadHint")}>
            <select aria-label={t("settings.scanDuringDownloadLabel")} disabled={restricted || !admin} value={settings.libraryScanPauseOnDownload ? "0" : "1"} onChange={(event) => void onSave({ libraryScanPauseOnDownload: event.target.value === "0" })}>
              <option value="1">{t("settings.scanDuringDownloadOn")}</option><option value="0">{t("settings.scanDuringDownloadOff")}</option>
            </select>
          </SettingControl>
        </section>
      </>}
      {section === "addons" && <section className="panel settings-section addons-section">
        <AddonManager embedded addons={addons} missing={addonsMissing} libraries={libraries} restricted={restricted} admin={admin} child={session.child}
          onChanged={onAddonsChanged} onOrderChanged={onAddonsChanged} onNotify={onNotify} onError={onError}
          {...(!restricted ? { refreshSetting: <><SettingControl title={t("settings.addonRefresh")} text={t("settings.addonRefreshHint")}>
            <select aria-label={t("settings.addonRefreshLabel")} value={settings.addonRefreshHours ?? 24} onChange={(event) => void onSave({ addonRefreshHours: Number(event.target.value) })}>
              {REFRESH_HOURS.map((hours) => <option key={hours} value={hours}>{refreshIntervalLabel(hours)}</option>)}
            </select>
          </SettingControl>
          {admin && <SettingControl title={t("settings.protectedPlayback")} text={t("settings.protectedPlaybackHint")}>
            <select aria-label={t("settings.protectedPlayback")} value={settings.protectedPlayback ? "1" : "0"} onChange={(event) => void onSave({ protectedPlayback: event.target.value === "1" })}>
              <option value="0">{t("settings.protectedPlaybackOff")}</option><option value="1">{t("settings.protectedPlaybackOn")}</option>
            </select>
          </SettingControl>}</> } : {})}/>
      </section>}
      {section === "downloads" && <section className="panel settings-section download-settings-section">
        <SettingControl title={t("settings.concurrent")} text={t("settings.concurrentHint")}>
          <select aria-label={t("settings.concurrent")} disabled={restricted || !admin} value={settings.concurrentDownloads} onChange={(event) => void onSave({ concurrentDownloads: Number(event.target.value) })}>
            {[1,2,3,4,5,6,7,8].map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        </SettingControl>
        <SettingControl title={t("settings.perProvider")} text={t("settings.perProviderHint")}>
          <select aria-label={t("settings.perProvider")} disabled={restricted || !admin} value={settings.parallelPerProvider ?? 1} onChange={(event) => void onSave({ parallelPerProvider: Number(event.target.value) })}>
            {[1,2,3,4].map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        </SettingControl>
        <SettingControl title={t("settings.segments")} text={t("settings.segmentsHint")}>
          <select aria-label={t("settings.segments")} disabled={restricted || !admin} value={settings.downloadSegments ?? 1} onChange={(event) => void onSave({ downloadSegments: Number(event.target.value) })}>
            {[1,2,3,4,6,8].map((value) => <option key={value} value={value}>{value}</option>)}
          </select>
        </SettingControl>
        <DownloadWindowSettings settings={settings} restricted={restricted} onSave={onSave}/>
        <SettingControl title={t("settings.speedLimit")} text={t("settings.speedLimitHint")}>
          <select aria-label={t("settings.speedLimit")} disabled={restricted} value={settings.downloadSpeedLimitMbps ?? 0} onChange={(event) => void onSave({ downloadSpeedLimitMbps: Number(event.target.value) })}>
            {DOWNLOAD_SPEED_LIMITS.map((limit) => <option key={limit} value={limit}>{limit === 0 ? t("settings.speedLimitOff") : t("settings.speedLimitValue", { limit })}</option>)}
          </select>
        </SettingControl>
      </section>}
      {section === "remote" && <HomeNetworkSettings settings={settings} restricted={restricted} onSave={onSave}/>}
      {section === "users" && <section className="panel settings-section user-manager-section"><SettingsSectionHead icon={<Users/>} title={t("users.title")} text={t("users.hint")}/><UserManager session={session} restricted={restricted} onChanged={onLibrariesChanged} onAddonsChanged={() => void onAddonsChanged().catch(onError)} onAccountsChanged={() => { onAccountSettingsChanged?.(); void api.me().then((next) => { if (!("setup" in next)) { const updated = { ...session, ...next }; if (!("avatar" in next)) delete updated.avatar; onSession(updated); } }).catch(() => undefined); }} onSignInHere={onSignInHere} onNotify={onNotify} onError={onError}/></section>}
      {section === "security" && <>
        <section className="panel settings-section sign-in-settings">
          <SettingsSectionHead icon={<ShieldCheck/>} title={t("settings.signInTitle")}/>
          <TwoFactorRequirement restricted={restricted} onError={onError}/>
        </section>
        {!restricted && <SignInAttemptsSettings onError={onError}/>}
        {!restricted && <SignInRulesSettings onError={onError} onNotify={onNotify}/>}
        <section className="panel settings-section security-privacy-section"><SettingsSectionHead icon={<ShieldCheck/>} title={t("settings.privacyTitle")} text={t("settings.privacyText")}/>
          <SettingControl title={t("settings.secureMode")} text={t("settings.secureModeHint")}>
            <select aria-label={t("settings.secureModeLabel")} disabled={restricted} value={settings.secureMode ? "1" : "0"} onChange={(event) => void onSave({ secureMode: event.target.value === "1" })}>
              <option value="1">{t("settings.secureModeOn")}</option><option value="0">{t("settings.secureModeOff")}</option>
            </select></SettingControl>
        </section>
      </>}
      {section === "backup" && !restricted && <>
        <ServerBackupSettings session={session} onError={onError}/>
        <SettingsBackupSection onImported={onImported} onNotify={onNotify} onError={onError}/>
      </>}
      {section === "diagnostics" && !restricted && <>
        <DiagnosticsCounters onError={onError}/>
        <section className="panel settings-section storage-section"><SettingsSectionHead icon={<HardDrive/>} title={t("settings.storageTitle")} text={t("settings.storageText")}/><p>{t("settings.artworkMoved")}</p><div className="storage-path"><span>{t("settings.dockerPath")}</span><code>{libraryRoot}</code></div><p>{t("settings.storageNoteBefore")} <code>DOWNLOAD_PATH</code> {t("settings.storageNoteAfter")}</p></section>
        <DiagnosticsSection build={build} onNotify={onNotify} onError={onError}/>
      </>}
        </div>
        </SettingsSectionTitle.Provider>
      </div>
    </div>
    <a className="support-link" href="https://ko-fi.com/nickrabit" target="_blank" rel="noopener noreferrer"><Heart aria-hidden="true"/><span><strong>{t("settings.supportTitle")}</strong><small>{t("settings.supportText")}</small></span><ChevronRight aria-hidden="true"/></a>
  </section>;
}

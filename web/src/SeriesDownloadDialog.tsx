import { useEffect, useMemo, useRef, useState } from "react";
import { Bell, CalendarClock, FolderOpen, HardDrive, ListFilter, Trash2, X } from "lucide-react";
import { api, describeError } from "./api";
import { useChildMode } from "./child-mode";
import { useDialogFocus } from "./dialog-focus";
import { bytes } from "./download-format";
import { inlineLanguageName, t, useI18n } from "./i18n";
import { SaveTargetFields } from "./SaveTargetFields";
import { readRememberedTarget, rememberTarget, type SaveTarget } from "./save-target";
import { profileAudioLanguage, profileAudioMode, profileSummary, sourceProfileName } from "./source-profile-copy";
import { catalogueKeepRequest, isKept, keepInPocket, readSavePlace, rememberSavePlace, usePocket, usePocketNetwork, type SavePlace } from "./pocket";
import type { FollowAutoDownload, FollowPreview, FollowStartMode, FollowView, LibraryView, ProfileSelection, SourceProfile, Stream } from "./types";

interface Episode { id: string; season?: number; episode?: number; title?: string; released?: string }

const localPreview = (episodes: Episode[], startMode: FollowStartMode, startSeason?: number, startEpisode?: number, aheadCount?: number): FollowPreview => {
  if (startMode === "new") return { count: 0, episodes: [] };
  const now = Date.now();
  if (startMode === "ahead") {
    const window = episodes.filter((episode) => episode.season != null && episode.season >= 1 && episode.episode != null)
      .sort((left, right) => (left.season ?? 0) - (right.season ?? 0) || (left.episode ?? 0) - (right.episode ?? 0))
      .slice(0, Math.max(0, aheadCount ?? 0));
    return { count: window.filter((episode) => episode.released && Date.parse(episode.released) <= now).length, episodes: [] };
  }
  const due = episodes.filter((episode) => episode.season != null && episode.episode != null && episode.released
    && Date.parse(episode.released) <= now
    && (episode.season > (startSeason ?? 0) || (episode.season === startSeason && episode.episode >= (startEpisode ?? 0))));
  return { count: due.length, episodes: [] };
};
const pad2 = (value: number) => String(Math.max(0, Math.trunc(value))).padStart(2, "0");
const catalogueText = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;
const catalogueNumber = (value: unknown): number | undefined => {
  const number = typeof value === "number" ? value : typeof value === "string" ? Number(value.slice(0, 4)) : NaN;
  return Number.isFinite(number) ? number : undefined;
};
export type ProfileOperation = "downloadToLibrary" | "downloadToDevice";
export const usableProfileFor = (profile: SourceProfile, operation: ProfileOperation) => profile.template === "rules"
  && profile.operations.includes(operation)
  && Boolean(sourceProfileName(profile.nameKey, profile.name));
export const usableProfile = (profile: SourceProfile) => usableProfileFor(profile, "downloadToLibrary");
export const usableDeviceProfile = (profile: SourceProfile) => usableProfileFor(profile, "downloadToDevice");

/** What the one-title dialog (opened from the "To library" arrow) last saved with: the selected
 *  source, or a rules profile id. A per-browser convenience, so a failed storage read just means
 *  "the selected source". */
const SINGLE_CHOICE_KEY = "stremio-offline-single-download-choice";
const EXACT_CHOICE = "exact";
const readSingleChoice = (): string | null => {
  try { return window.localStorage.getItem(SINGLE_CHOICE_KEY); } catch { return null; }
};
const writeSingleChoice = (value: string) => {
  try { window.localStorage.setItem(SINGLE_CHOICE_KEY, value); } catch { /* a convenience only */ }
};

export const resolveSourceProfile = (
  profiles: readonly SourceProfile[],
  preferredId: string | undefined,
  follow: boolean,
  operation: ProfileOperation = "downloadToLibrary",
) => {
  const offered = profiles.filter((profile) => usableProfileFor(profile, operation));
  const preset = follow ? "rules.preset.myLanguage" : "rules.preset.balanced";
  return offered.find((profile) => profile.id === preferredId)
    ?? offered.find((profile) => profile.nameKey === preset)
    ?? offered[0];
};

export function SavePlaceChoice({ place, onChange, serverAvailable }: {
  place: SavePlace;
  onChange: (place: SavePlace) => void;
  serverAvailable: boolean;
}) {
  const free = usePocketNetwork()?.free;
  return <section className="bulk-section">
    <div className="bulk-section-head"><HardDrive/><div><h3>{t("saveTarget.whereTo")}</h3></div></div>
    <div className="bulk-strategy save-place" role="radiogroup" aria-label={t("saveTarget.whereTo")}>
      <label className={place === "device" ? "selected" : ""}>
        <input type="radio" name="save-place" value="device" checked={place === "device"} onChange={() => onChange("device")}/>
        <span><strong>{t("saveTarget.thisDevice")}</strong>{free !== undefined && <small>{t("downloads.pocket.free", { size: bytes(free) })}</small>}</span>
      </label>
      {serverAvailable && <label className={place === "server" ? "selected" : ""}>
        <input type="radio" name="save-place" value="server" checked={place === "server"} onChange={() => onChange("server")}/>
        <span><strong>{t("saveTarget.serverLibrary")}</strong></span>
      </label>}
    </div>
  </section>;
}

export function SeriesDownloadDialog({ type, label, title, episodes, libraries, follow, canRetain = false,
  downloadSourceProfileId, followSourceProfileId, onRememberDownloadSourceProfile, onRememberFollowSourceProfile,
  exactSource, onExactSave, media, onKept, onClose, onSubmit }: {
  type: string; label: string; title: string; episodes: Episode[]; libraries: LibraryView[];
  canRetain?: boolean;
  downloadSourceProfileId?: string;
  followSourceProfileId?: string;
  onRememberDownloadSourceProfile?: (profileId: string | null) => Promise<void>;
  onRememberFollowSourceProfile?: (profileId: string | null) => Promise<void>;
  follow?: { followId?: string; initial?: FollowAutoDownload; create?: { metaId: string; name: string; poster?: string; addonKey?: string }; onFollowed?: (follow: FollowView) => void };
  /** `queueable` false: a file of the server's library, which can go to the device but not to that library again. */
  exactSource?: { stream: Stream; label: string; preferred: boolean; queueable?: boolean };
  onExactSave?: (target?: SaveTarget) => Promise<boolean>;
  media?: Record<string, unknown>;
  onKept?: (count: number) => void;
  onClose: () => void;
  onSubmit?: (selection: ProfileSelection, target?: SaveTarget) => Promise<void>;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocus(dialog);
  useI18n();
  const { child } = useChildMode();
  const pocket = usePocket();
  const initial = follow?.initial;
  const creating = Boolean(follow?.create);
  const isMovie = type === "movie";
  const kind = isMovie ? "movie" : "series";
  const [followMode, setFollowMode] = useState<"notify" | "download">("notify");
  const downloading = !child && (!creating || followMode === "download");
  const [profiles, setProfiles] = useState<SourceProfile[] | null>(null);
  const [profilesState, setProfilesState] = useState<"idle" | "loading" | "ready" | "unavailable">("idle");
  const [profileId, setProfileId] = useState("");
  const [place, setPlace] = useState<SavePlace>(() => pocket ? "device" : "server");
  const userChosePlace = useRef(false);
  // The arrow's dialog opens on what was last used there; the first time, on the selected source.
  const [singleChoice] = useState(() => (exactSource ? readSingleChoice() : null));
  const [exactPicked, setExactSelected] = useState(Boolean(exactSource && (exactSource.preferred || singleChoice === null || singleChoice === EXACT_CHOICE)));
  const [rememberProfile, setRememberProfile] = useState(false);
  const [graceDays, setGraceDays] = useState(initial?.graceDays ?? (follow ? 2 : 0));
  const [retentionDays, setRetentionDays] = useState<number>(initial?.retention?.afterWatchedDays ?? 0);
  const editingFollow = Boolean(follow?.followId);
  const [target, setTarget] = useState<SaveTarget | null>(() => {
    if (!editingFollow) return readRememberedTarget(kind, libraries);
    const settings = initial?.selection.targetSettings;
    return settings?.libraryId
      ? { libraryId: settings.libraryId, subfolder: settings.subfolder, layout: settings.layout }
      : null;
  });
  const targetTouched = useRef(false);
  const waitingForTargetLibraries = useRef(!editingFollow && libraries.length === 0);
  const [startMode, setStartMode] = useState<FollowStartMode>(initial?.startMode ?? "new");
  const [startSeason, setStartSeason] = useState<number | undefined>(initial?.startSeason);
  const [startEpisode, setStartEpisode] = useState<number | undefined>(initial?.startEpisode);
  const [aheadCount, setAheadCount] = useState(initial?.aheadCount ?? 3);
  const [preview, setPreview] = useState<FollowPreview | "loading" | "failed" | null>(null);
  const [previewTry, setPreviewTry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const deviceProfiles = !follow && pocket ? (profiles ?? []).filter(usableDeviceProfile) : [];
  const libraryProfiles = (profiles ?? []).filter(usableProfile);
  const usingDevice = downloading && !follow && place === "device" && Boolean(pocket) && deviceProfiles.length > 0;
  const exactOffered = exactSource && (usingDevice || exactSource.queueable !== false) ? exactSource : undefined;
  const exactSelected = exactPicked && Boolean(exactOffered);
  const offeredProfiles = usingDevice ? deviceProfiles : libraryProfiles;
  const selectedProfile = offeredProfiles.find((profile) => profile.id === profileId);
  const waitsForAudio = selectedProfile !== undefined && profileAudioMode(selectedProfile) === "prefer";
  const graceLanguage = selectedProfile === undefined ? undefined : profileAudioLanguage(selectedProfile);
  const graceLabel = graceLanguage === undefined
    ? t("rules.waitForAudio")
    : t("rules.waitForAudioLanguage", { language: inlineLanguageName(graceLanguage) });
  const defaultProfileId = follow ? followSourceProfileId : downloadSourceProfileId;
  const remember = follow ? onRememberFollowSourceProfile : onRememberDownloadSourceProfile;
  const showRemember = !exactSelected && Boolean(remember) && Boolean(profileId) && profileId !== (defaultProfileId ?? "");
  const legacyFollow = Boolean(follow?.followId && initial && !initial.sourceProfile);
  const profilesRequested = useRef(false);
  const [profilesError, setProfilesError] = useState("");

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape" && !busy) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  useEffect(() => {
    if (!waitingForTargetLibraries.current) return;
    if (targetTouched.current) { waitingForTargetLibraries.current = false; return; }
    if (libraries.length === 0) return;
    waitingForTargetLibraries.current = false;
    const remembered = readRememberedTarget(kind, libraries);
    if (remembered) setTarget(remembered);
  }, [kind, libraries]);

  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // The page behind redraws all the time and hands over new objects, so the answer is measured
  // against the newest of them instead of being thrown away.
  const chooseProfile = useRef((_items: SourceProfile[]) => {});
  chooseProfile.current = (items) => {
    const canDevice = !follow && Boolean(pocket) && items.some(usableDeviceProfile);
    const canServer = items.some(usableProfile);
    const nextPlace: SavePlace = canDevice
      ? canServer ? userChosePlace.current ? place : readSavePlace(true, true) : "device"
      : "server";
    setProfiles(items);
    setPlace(nextPlace);
    const offered = items.filter((profile) => usableProfileFor(profile, nextPlace === "device" ? "downloadToDevice" : "downloadToLibrary"));
    if (!offered.length) { setProfilesState("unavailable"); setProfileId(""); return; }
    const initialId = initial?.sourceProfile?.profileId;
    const modeDefault = follow ? followSourceProfileId : downloadSourceProfileId;
    const legacy = Boolean(follow?.followId && initial && !initial.sourceProfile);
    const remembered = exactSource && !exactSource.preferred && singleChoice && singleChoice !== EXACT_CHOICE
      ? offered.find((profile) => profile.id === singleChoice)
      : undefined;
    // A remembered rules profile that no longer exists falls back to the selected source.
    if (exactSource && !exactSource.preferred && singleChoice && singleChoice !== EXACT_CHOICE && !remembered) setExactSelected(true);
    const chosen = legacy ? offered[0]! : remembered ?? offered.find((profile) => profile.id === initialId)
      ?? resolveSourceProfile(items, modeDefault, Boolean(follow), nextPlace === "device" ? "downloadToDevice" : "downloadToLibrary")
      ?? offered[0]!;
    setProfileId(chosen.id);
    setProfilesState("ready");
  };
  const choosePlace = (next: SavePlace) => {
    userChosePlace.current = true;
    setPlace(next);
    const operation = next === "device" ? "downloadToDevice" : "downloadToLibrary";
    const offered = (profiles ?? []).filter((profile) => usableProfileFor(profile, operation));
    const chosen = resolveSourceProfile(profiles ?? [], downloadSourceProfileId, false, operation);
    setProfileId(chosen?.id ?? "");
    setProfilesState(offered.length ? "ready" : "unavailable");
  };
  const readProfiles = () => {
    profilesRequested.current = true;
    setProfilesError("");
    setProfilesState("loading");
    api.sourceProfiles().then((items) => { if (alive.current) chooseProfile.current(items); })
      .catch((failure) => { if (alive.current) { setProfilesState("idle"); setProfilesError(describeError(failure)); } });
  };
  useEffect(() => {
    if (downloading && !profilesRequested.current) readProfiles();
  }, [downloading]);

  // The server is asked by the follow's id: the page behind hands over a new object with every redraw.
  const following = Boolean(follow);
  const followId = follow?.followId;
  const counted = followId ? undefined : episodes;
  useEffect(() => {
    if (!following) return;
    if (startMode === "from" && (startSeason == null || startEpisode == null)) { setPreview(null); return; }
    if (!followId) {
      // Without the list of episodes nothing is known yet, and the server may well find some to download.
      setPreview(startMode === "ahead" && !counted?.length ? "failed" : localPreview(counted ?? [], startMode, startSeason, startEpisode, aheadCount));
      return;
    }
    let stale = false;
    setPreview("loading");
    const timer = window.setTimeout(() => {
      api.followPreview(followId, { startMode, startSeason, startEpisode, aheadCount })
        .then((answer) => { if (!stale) setPreview(answer); })
        .catch(() => { if (!stale) setPreview("failed"); });
    }, 300);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [following, followId, counted, startMode, startSeason, startEpisode, aheadCount, previewTry]);

  const startSeasons = useMemo(() => [...new Set(episodes.map((episode) => episode.season)
    .filter((value): value is number => typeof value === "number"))].sort((a, b) => a - b), [episodes]);
  const startSeasonEpisodes = episodes.filter((episode) => episode.season === startSeason && typeof episode.episode === "number")
    .sort((a, b) => (a.episode ?? 0) - (b.episode ?? 0));
  const startMissing = Boolean(follow && !isMovie && startMode === "from" && (startSeason == null || startEpisode == null));
  const chooseFrom = () => setStartMode("from");
  // The episodes may arrive only after the choice was made.
  useEffect(() => {
    if (startMode !== "from" || startSeason != null || !startSeasons.length) return;
    setStartSeason(startSeasons[0]);
    setStartEpisode(episodes.find((episode) => episode.season === startSeasons[0])?.episode);
  }, [startMode, startSeason, startSeasons]);

  const deviceRequests = (() => {
    if (!usingDevice || !pocket) return [];
    const source = exactSelected && exactSource ? { sourceId: exactSource.stream.sourceId }
      : selectedProfile ? { profile: { profileId: selectedProfile.id, revision: selectedProfile.revision } } : null;
    if (!source) return [];
    const details = media ?? {};
    const keepType = isMovie ? "movie" : "series";
    const keepTitle = catalogueText(details.title) ?? title;
    const keepId = catalogueText(details.id) ?? (isMovie ? episodes[0]?.id : episodes[0]?.id?.replace(/(:\d+){1,2}$/, ""));
    const year = catalogueNumber(details.year);
    const poster = catalogueText(details.poster);
    const background = catalogueText(details.background);
    return episodes.flatMap((episode) => {
      if (isKept(pocket, {
        type: keepType,
        ...(keepId ? { id: keepId } : {}),
        ...(episode.season !== undefined ? { season: episode.season } : {}),
        ...(episode.episode !== undefined ? { episode: episode.episode } : {}),
      })) return [];
      const episodeTitle = episode.title ?? catalogueText(details.episodeTitle);
      return [catalogueKeepRequest({
        type: keepType,
        ...(keepId ? { id: keepId } : {}),
        videoId: episode.id,
        title: keepTitle,
        ...(year !== undefined ? { year } : {}),
        ...(episode.season !== undefined ? { season: episode.season } : {}),
        ...(episode.episode !== undefined ? { episode: episode.episode } : {}),
        ...(!isMovie && episodeTitle ? { episodeTitle } : {}),
        ...(poster ? { poster } : {}),
        ...(background ? { background } : {}),
      }, source)];
    });
  })();

  const allKept = usingDevice && episodes.length > 0 && !deviceRequests.length && (exactSelected ? Boolean(exactSource) : Boolean(selectedProfile));

  const submit = async () => {
    if (downloading && (usingDevice ? !deviceRequests.length : !exactSelected && !selectedProfile)) return;
    setBusy(true); setError("");
    try {
      if (follow?.create && followMode === "notify") {
        follow.onFollowed?.(await api.follow({ type, id: follow.create.metaId, name: follow.create.name, poster: follow.create.poster, ...(follow.create.addonKey ? { addonKey: follow.create.addonKey } : {}) }));
        onClose();
        return;
      }
      if (usingDevice) {
        if (!deviceRequests.length) return;
        keepInPocket(deviceRequests);
        if (deviceProfiles.length && libraryProfiles.length) rememberSavePlace("device");
        if (exactSelected && exactSource) writeSingleChoice(EXACT_CHOICE);
        if (rememberProfile && showRemember) void Promise.resolve().then(() => remember?.(profileId)).catch(() => undefined);
        onKept?.(deviceRequests.length);
        onClose();
        return;
      }
      if (exactSelected && exactSource) {
        if (!await onExactSave?.(target ?? undefined)) return;
        if (!editingFollow) rememberTarget(kind, target);
        if (!follow && pocket && deviceProfiles.length && libraryProfiles.length) rememberSavePlace("server");
        writeSingleChoice(EXACT_CHOICE);
        onClose();
        return;
      }
      const selection: ProfileSelection = { profile: { profileId: selectedProfile!.id, revision: selectedProfile!.revision } };
      if (follow) {
        const created = follow.create ? await api.follow({ type, id: follow.create.metaId, name: follow.create.name, poster: follow.create.poster, ...(follow.create.addonKey ? { addonKey: follow.create.addonKey } : {}) }) : undefined;
        const followId = created?.id ?? follow.followId!;
        const updated = await api.updateFollow(followId, {
          ...(canRetain ? { retention: retentionDays > 0 ? { afterWatchedDays: retentionDays } : null } : {}),
          autoDownload: {
            startMode,
            ...(startMode === "from" && startSeason != null && startEpisode != null ? { startSeason, startEpisode } : {}),
            ...(startMode === "ahead" ? { aheadCount } : {}),
            graceDays: waitsForAudio ? graceDays : 0,
            selection,
            ...(target ? { target } : {}),
          },
        });
        follow.onFollowed?.(updated);
      } else if (onSubmit) {
        await onSubmit(selection, target ?? undefined);
        if (exactSource) writeSingleChoice(selectedProfile!.id);
      }
      if (downloading && !editingFollow) rememberTarget(kind, target);
      if (!follow && pocket && deviceProfiles.length && libraryProfiles.length) rememberSavePlace("server");
      if (rememberProfile && showRemember) void Promise.resolve().then(() => remember?.(profileId)).catch(() => undefined);
      onClose();
    } catch (value) { setError(describeError(value)); }
    finally { setBusy(false); }
  };
  const dialogTitle = creating
    ? t(isMovie ? "follow.createTitleMovie" : "follow.createTitle")
    : follow
      ? t("follow.setupTitle")
      : isMovie
        ? t("bulk.titleMovie")
        : type === "series" && episodes.length === 1
          ? t("bulk.titleEpisode")
          : t("bulk.title");

  return <div ref={dialog} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-labelledby="bulk-dialog-title" onClick={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div className="panel identify-card dialog-split bulk-card">
      <div className="identify-head bulk-head"><div><span className="bulk-eyebrow">{label}</span><h2 id="bulk-dialog-title">{dialogTitle}</h2></div><button className="icon-button" aria-label={t("common.cancel")} disabled={busy} onClick={onClose}><X/></button></div>
      <div className="dialog-body bulk-body" inert={busy}>
        {creating && <section className="bulk-section"><div className="bulk-section-head"><Bell/><div><h3>{t("follow.howHeading")}</h3></div></div>
          <div className="bulk-strategy" role="radiogroup" aria-label={t("follow.howHeading")}>{(child ? ["notify"] as const : ["notify", "download"] as const).map((mode) => <label key={mode} className={followMode === mode ? "selected" : ""}><input type="radio" name="follow-mode" value={mode} checked={followMode === mode} onChange={() => setFollowMode(mode)}/><span><strong>{t(mode === "notify" ? (isMovie ? "follow.movieNotify" : "follow.modeNotify") : (isMovie ? "follow.movieDownload" : "follow.modeDownload"))}</strong><small>{t(mode === "notify" ? (isMovie ? "follow.movieNotifyHint" : "follow.modeNotifyHint") : (isMovie ? "follow.movieDownloadHint" : "follow.modeDownloadHint"))}</small></span></label>)}</div>
        </section>}
        {follow && downloading && !isMovie && <section className="bulk-section"><div className="bulk-section-head"><CalendarClock/><div><h3>{t("follow.startHeading")}</h3></div></div>
          <div className="bulk-strategy" role="radiogroup" aria-label={t("follow.startHeading")}>
            <label className={startMode === "new" ? "selected" : ""}><input type="radio" name="follow-start" value="new" checked={startMode === "new"} onChange={() => setStartMode("new")}/><span><strong>{t("follow.startNew")}</strong></span></label>
            <label className={startMode === "from" ? "selected" : ""}><input type="radio" name="follow-start" value="from" checked={startMode === "from"} onChange={chooseFrom}/><span><strong>{t("follow.startFromLabel")}</strong></span></label>
            <label className={startMode === "ahead" ? "selected" : ""}><input type="radio" name="follow-start" value="ahead" checked={startMode === "ahead"} onChange={() => setStartMode("ahead")}/><span><strong>{t("follow.startAhead")}</strong><select aria-label={t("follow.startAhead")} value={aheadCount} onChange={(event) => { setStartMode("ahead"); setAheadCount(Number(event.target.value)); }}>{Array.from({ length: 10 }, (_value, index) => index + 1).map((count) => <option key={count} value={count}>{t("follow.aheadCount", { count })}</option>)}</select></span></label>
          </div>
          {startMode === "from" && <div className="bulk-language-grid"><label><span>{t("episodes.season")}</span><select value={startSeason ?? ""} onChange={(event) => { const season = Number(event.target.value); setStartSeason(season); setStartEpisode(episodes.find((episode) => episode.season === season)?.episode); }}>{startSeasons.map((season) => <option key={season} value={season}>{t("episodes.seasonNumber", { season })}</option>)}</select></label><label><span>{t("episodes.heading")}</span><select value={startEpisode ?? ""} onChange={(event) => setStartEpisode(Number(event.target.value))}>{startSeasonEpisodes.map((episode) => <option key={episode.id} value={episode.episode}>{`S${pad2(episode.season ?? 1)}E${pad2(episode.episode ?? 1)}`}</option>)}</select></label></div>}
          <p className={`identify-hint ${preview === "failed" ? "follow-warning" : ""}`} aria-live="polite">{preview === "loading" ? t("common.loading")
            : preview === "failed" ? t("follow.previewFailed")
            : preview && preview.count ? t("follow.previewCount", { count: preview.count }) : t("follow.previewNone")}</p>
          {preview === "failed" && followId && <button type="button" className="secondary" onClick={() => setPreviewTry((count) => count + 1)}>{t("common.retry")}</button>}
        </section>}
        {downloading && <>
          {!follow && pocket && deviceProfiles.length > 0 && <SavePlaceChoice place={usingDevice ? "device" : "server"} onChange={choosePlace} serverAvailable={libraryProfiles.length > 0}/>}
          <section className="bulk-section"><div className="bulk-section-head"><ListFilter/><div><h3>{t("rules.title")}</h3></div></div>
            {legacyFollow && <p className="identify-hint follow-warning">{t("rules.legacyFollowNote")}</p>}
            {profilesState === "loading" && <p className="identify-hint">{t("common.loading")}</p>}
            {profilesError && <><p className="login-error" role="alert">{profilesError}</p><button type="button" className="secondary" onClick={readProfiles}>{t("common.retry")}</button></>}
            {profilesState === "unavailable" && <p className="identify-hint follow-warning">{t("rules.unavailable")}</p>}
            {(exactOffered || profilesState === "ready") && <div className="bulk-strategy rules-choice" role="radiogroup" aria-label={t("rules.title")}>
              {exactOffered && <label className={exactSelected ? "selected" : ""}><input type="radio" name="download-rules" value="exact-source" checked={exactSelected} onChange={() => { setExactSelected(true); setRememberProfile(false); }}/><span><strong>{t("rules.selectedSource")}</strong><small>{exactOffered.label}</small></span></label>}
              {profilesState === "ready" && offeredProfiles.map((profile) => <label key={profile.id} className={!exactSelected && profileId === profile.id ? "selected" : ""}><input type="radio" name="download-rules" value={profile.id} checked={!exactSelected && profileId === profile.id} onChange={() => { setExactSelected(false); setProfileId(profile.id); setRememberProfile(false); }}/><span><strong>{sourceProfileName(profile.nameKey, profile.name)}</strong><small>{profileSummary(profile, isMovie ? "movie" : "episode")}</small></span></label>)}
            </div>}
            {follow && waitsForAudio && <div className="bulk-language-grid rules-grace"><label><span>{graceLabel}</span><select aria-label={graceLabel} value={graceDays} onChange={(event) => setGraceDays(Number(event.target.value))}><option value={0}>{t("rules.waitNone")}</option>{[1, 2, 3, 7, 14].map((days) => <option key={days} value={days}>{t("rules.waitDays", { count: days })}</option>)}</select></label></div>}
            {showRemember && <label className="bulk-remember-profile"><input type="checkbox" aria-label={t(follow ? "rules.rememberForFollows" : "rules.rememberForDownloads")} checked={rememberProfile} onChange={(event) => setRememberProfile(event.target.checked)}/><span>{t(follow ? "rules.rememberForFollows" : "rules.rememberForDownloads")}</span></label>}
          </section>
          {!usingDevice && <section className="bulk-section"><div className="bulk-section-head"><FolderOpen/><div><h3>{t("saveTarget.where")}</h3><p>{t("saveTarget.whereHint")}</p></div></div><SaveTargetFields kind={kind} title={title} libraries={libraries} rule={undefined} value={target}
            onChange={(next) => { targetTouched.current = true; setTarget(next); }}/></section>}
          {follow && !isMovie && canRetain && <section className="bulk-section"><div className="bulk-section-head"><Trash2/><div><h3>{t("follow.retentionHeading")}</h3></div></div><div className="bulk-language-grid"><label><select aria-label={t("follow.retentionHeading")} value={retentionDays} onChange={(event) => setRetentionDays(Number(event.target.value))}><option value={0}>{t("follow.retentionKeep")}</option>{[1, 7, 30].map((days) => <option key={days} value={days}>{t("follow.retentionAfter", { count: days })}</option>)}</select></label></div><p className="identify-hint">{t("follow.retentionHint")}</p></section>}
        </>}
        {error && <p className="login-error" role="alert">{error}</p>}
      </div>
      <footer className="dialog-foot">{allKept ? <p className="identify-hint" role="status">{t("bulk.alreadyInDevice")}</p> : (!isMovie || (creating && !downloading)) && !(usingDevice && exactSelected) && <p className="identify-hint">{creating && !downloading ? t(isMovie ? "follow.movieNotifyHint" : "follow.modeNotifyHint") : follow ? t("follow.setupHint") : t(usingDevice ? "seriesBulk.sourcesLater" : "bulk.queueHint")}</p>}<button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button><button type="button" className="primary" disabled={busy || (downloading && (startMissing || (usingDevice ? !deviceRequests.length : exactSelected ? !onExactSave : profilesState !== "ready" || !selectedProfile)))} onClick={() => void submit()}>{busy ? t("save.adding") : usingDevice ? t("common.save") : creating ? t(downloading ? "follow.followAndDownload" : "follow.followSave") : follow ? t("follow.setupSave") : t("bulk.add")}</button></footer>
    </div>
  </div>;
}

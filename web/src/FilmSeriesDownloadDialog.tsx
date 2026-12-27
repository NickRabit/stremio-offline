import { useEffect, useRef, useState } from "react";
import { Film, FolderOpen, ListFilter, X } from "lucide-react";
import { api, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { filmSeriesReason } from "./film-series";
import { t, useI18n } from "./i18n";
import { SaveTargetFields } from "./SaveTargetFields";
import { readRememberedTarget, rememberTarget, type SaveTarget } from "./save-target";
import { catalogueKeepRequest, isKept, keepInPocket, readSavePlace, rememberSavePlace, usePocket, type SavePlace } from "./pocket";
import { resolveSourceProfile, SavePlaceChoice, usableDeviceProfile, usableProfile, usableProfileFor } from "./SeriesDownloadDialog";
import { profileSummary, sourceProfileName } from "./source-profile-copy";
import type { FilmSeries, FilmSeriesPart, LibraryView, SourceProfile } from "./types";

export interface FilmSeriesDownloadRequest {
  /** The film whose detail the series was opened from; the server finds the series by it. */
  id: string;
  series: FilmSeries;
}

const nameOf = (part: FilmSeriesPart) => part.year ? `${part.name} (${part.year})` : part.name;

/** Lists the missing films of a series, all ticked, and queues the ones left ticked by one set of
 *  download rules. Leaving a single one ticked downloads just that film. */
export function FilmSeriesDownloadDialog({ request, libraries, downloadSourceProfileId, onQueued, onKept, onClose }: {
  request: FilmSeriesDownloadRequest;
  libraries: LibraryView[];
  downloadSourceProfileId?: string;
  onQueued: (added: number, skipped: number) => void;
  onKept?: (count: number) => void;
  onClose: () => void;
}) {
  useI18n();
  const pocket = usePocket();
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocus(dialog);
  useDialogViewport(dialog);
  // The list stays as it was opened: what is confirmed is what was read.
  const [offered] = useState(() => request.series.parts.filter((part) => part.downloadable));
  const [others] = useState(() => request.series.parts.filter((part) => !part.downloadable && (part.download || !part.available.length)));
  const [chosen, setChosen] = useState<ReadonlySet<number>>(() => new Set(offered.map((part) => part.tmdbId)));
  const [profiles, setProfiles] = useState<SourceProfile[] | null>(null);
  const [profileId, setProfileId] = useState("");
  const [place, setPlace] = useState<SavePlace>(() => pocket ? "device" : "server");
  const userChosePlace = useRef(false);
  const [rulesError, setRulesError] = useState("");
  const [rulesTry, setRulesTry] = useState(0);
  const [target, setTarget] = useState<SaveTarget | null>(() => readRememberedTarget("movie", libraries));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const deviceProfiles = pocket ? (profiles ?? []).filter(usableDeviceProfile) : [];
  const libraryProfiles = (profiles ?? []).filter(usableProfile);
  const usingDevice = Boolean(pocket) && place === "device" && deviceProfiles.length > 0;
  const offeredProfiles = profiles?.filter((candidate) => usableProfileFor(candidate, usingDevice ? "downloadToDevice" : "downloadToLibrary")) ?? null;
  const profile = offeredProfiles?.find((candidate) => candidate.id === profileId);
  const wanted = offered.filter((part) => chosen.has(part.tmdbId));
  const deviceRequests = usingDevice && profile ? wanted.flatMap((part) => {
    if (isKept(pocket, { type: "movie", ...(part.id ? { id: part.id } : {}) })) return [];
    const year = part.year ? Number(part.year.slice(0, 4)) : undefined;
    return [catalogueKeepRequest({
      type: "movie",
      ...(part.id ? { id: part.id, videoId: part.id } : {}),
      title: part.name,
      ...(year !== undefined && Number.isFinite(year) ? { year } : {}),
      ...(part.poster ? { poster: part.poster } : {}),
    }, { profile: { profileId: profile.id, revision: profile.revision } })];
  }) : [];

  useEffect(() => {
    let live = true;
    setRulesError("");
    void api.sourceProfiles().then((items) => {
      if (!live) return;
      setProfiles(items);
    }).catch((failure) => { if (live) setRulesError(describeError(failure)); });
    return () => { live = false; };
  }, [downloadSourceProfileId, rulesTry]);

  useEffect(() => {
    if (!profiles || userChosePlace.current) return;
    setPlace(readSavePlace(deviceProfiles.length > 0, libraryProfiles.length > 0));
  }, [profiles, deviceProfiles.length, libraryProfiles.length]);

  useEffect(() => {
    const offered = profiles?.filter((candidate) => usableProfileFor(candidate, usingDevice ? "downloadToDevice" : "downloadToLibrary")) ?? [];
    if (offered.some((candidate) => candidate.id === profileId)) return;
    setProfileId(resolveSourceProfile(offered, downloadSourceProfileId, false, usingDevice ? "downloadToDevice" : "downloadToLibrary")?.id ?? "");
  }, [profiles, usingDevice, downloadSourceProfileId, profileId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || busy) return;
      event.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose]);

  const toggle = (part: FilmSeriesPart, on: boolean) => setChosen((current) => {
    const next = new Set(current);
    if (on) next.add(part.tmdbId); else next.delete(part.tmdbId);
    return next;
  });
  const close = () => { if (!busy) onClose(); };
  const submit = async () => {
    if (!profile || !wanted.length || busy || (usingDevice && !deviceRequests.length)) return;
    setBusy(true);
    setError("");
    try {
      if (usingDevice) {
        if (!deviceRequests.length) return;
        keepInPocket(deviceRequests);
        if (deviceProfiles.length && libraryProfiles.length) rememberSavePlace("device");
        onKept?.(deviceRequests.length);
        onClose();
        return;
      }
      const result = await api.downloadFilmSeries(request.id, wanted.map((part) => part.tmdbId),
        { profile: { profileId: profile.id, revision: profile.revision } }, target ?? undefined);
      rememberTarget("movie", target);
      if (pocket && deviceProfiles.length && libraryProfiles.length) rememberSavePlace("server");
      onQueued(result.added, result.skipped);
      onClose();
    } catch (value) {
      setError(describeError(value));
      setBusy(false);
    }
  };

  return <div ref={dialog} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-labelledby="film-series-download-title"
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="panel identify-card dialog-split bulk-card film-series-download">
      <div className="identify-head bulk-head">
        <div><span className="bulk-eyebrow">{request.series.name}</span><h2 id="film-series-download-title">{t("filmSeries.downloadTitle")}</h2></div>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={busy} onClick={close}><X/></button>
      </div>
      <div className="dialog-body bulk-body" inert={busy}>
        <section className="bulk-section">
          <div className="bulk-section-head"><Film/><div><h3>{t("filmSeries.which")}</h3></div></div>
          <div className="bulk-strategy" role="group" aria-label={t("filmSeries.which")}>
            {offered.map((part) => <label key={part.tmdbId} className={chosen.has(part.tmdbId) ? "selected" : ""}>
              <input type="checkbox" checked={chosen.has(part.tmdbId)} disabled={busy} onChange={(event) => toggle(part, event.target.checked)}/>
              <span><strong>{nameOf(part)}</strong></span>
            </label>)}
          </div>
          {others.length > 0 && <div className="film-series-others">
            <p className="identify-hint">{t("filmSeries.notOffered")}</p>
            <ul className="series-bulk-skipped">{others.map((part) => <li key={part.tmdbId}>{`${nameOf(part)} · ${filmSeriesReason(part)}`}</li>)}</ul>
          </div>}
        </section>
        {pocket && profiles !== null && deviceProfiles.length > 0 &&
          <SavePlaceChoice place={usingDevice ? "device" : "server"} onChange={(next) => {
            userChosePlace.current = true;
            setPlace(next);
          }} serverAvailable={libraryProfiles.length > 0}/>}
        <section className="bulk-section">
          <div className="bulk-section-head"><ListFilter/><div><h3>{t("rules.title")}</h3></div></div>
          {offeredProfiles === null && !rulesError && <p className="identify-hint">{t("common.loading")}</p>}
          {rulesError && <><p className="login-error" role="alert">{rulesError}</p><button type="button" className="secondary" onClick={() => setRulesTry((count) => count + 1)}>{t("common.retry")}</button></>}
          {offeredProfiles?.length === 0 && <p className="identify-hint follow-warning">{t("rules.unavailable")}</p>}
          {offeredProfiles && offeredProfiles.length > 0 && <div className="bulk-strategy rules-choice" role="radiogroup" aria-label={t("rules.title")}>
            {offeredProfiles.map((candidate) => <label key={candidate.id} className={profileId === candidate.id ? "selected" : ""}>
              <input type="radio" name="film-series-rules" value={candidate.id} checked={profileId === candidate.id} onChange={() => setProfileId(candidate.id)}/>
              <span><strong>{sourceProfileName(candidate.nameKey, candidate.name)}</strong><small>{profileSummary(candidate, "movie")}</small></span>
            </label>)}
          </div>}
        </section>
        {!usingDevice && <section className="bulk-section">
          <div className="bulk-section-head"><FolderOpen/><div><h3>{t("saveTarget.where")}</h3><p>{t("saveTarget.whereHint")}</p></div></div>
          <SaveTargetFields kind="movie" title={(wanted[0] ?? offered[0])?.name ?? request.series.name} libraries={libraries} rule={undefined} value={target} onChange={setTarget}/>
        </section>}
      </div>
      <footer className="dialog-foot">
        {error ? <p className="login-error" role="alert">{error}</p> : <p className="identify-hint">{usingDevice ? t("save.toDeviceHint") : t("filmSeries.sourcesLater")}</p>}
        <button type="button" disabled={busy} onClick={close}>{t("common.cancel")}</button>
        <button type="button" className="primary" disabled={busy || !profile || (usingDevice ? !deviceRequests.length : !wanted.length)} onClick={() => void submit()}>
          {busy ? t("save.adding") : usingDevice ? t("common.save") : t("filmSeries.add", { count: wanted.length })}
        </button>
      </footer>
    </div>
  </div>;
}

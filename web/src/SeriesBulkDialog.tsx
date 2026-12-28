import { useEffect, useMemo, useRef, useState } from "react";
import { FolderOpen, ListFilter, ListOrdered, Server, X } from "lucide-react";
import { api, describeError } from "./api";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { t, useI18n } from "./i18n";
import { mediaServerLabel } from "./media-server-kinds";
import { galleryPayload, gridArt } from "./meta";
import { catalogueGalleryImages } from "./gallery-images";
import { SaveTargetFields } from "./SaveTargetFields";
import { readRememberedTarget, rememberTarget, type SaveTarget } from "./save-target";
import { catalogueKeepRequest, isKept, keepInPocket, readSavePlace, rememberSavePlace, keepNextInPocket, stopNextInPocket, usePocket, usePocketShows, type SavePlace } from "./pocket";
import type { KeepRequest } from "./embedded";
import { listTitleIdentity } from "./native-addon-sources";
import { remoteKeepRequest, showEpisodes } from "./remote-keep";
import { resolveSourceProfile, SavePlaceChoice, usableDeviceProfile, usableProfile, usableProfileFor } from "./SeriesDownloadDialog";
import { profileSummary, sourceProfileName } from "./source-profile-copy";
import type {
  BulkDownloadOrigin,
  BulkPrepareResponse,
  CatalogueBulkRequest,
  LibraryView,
  Meta,
  PreparedBulkEpisode,
  ProfileSelection,
  RemoteBulkRequest,
  RemoteItem,
  SeriesBulkRequest,
  SourceProfile,
} from "./types";

/** How many episodes ahead a show may be kept in the device. */
export const AHEAD = [1, 2, 3, 5, 10];

const pad = (value: number) => String(Math.max(0, Math.trunc(value))).padStart(2, "0");
const catalogueText = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;
const episodeCode = (episode: PreparedBulkEpisode) =>
  episode.season === undefined || episode.episode === undefined ? "" : `S${pad(episode.season)}E${pad(episode.episode)}`;
const inScope = (episode: PreparedBulkEpisode, scope: "season" | "series" | "pick", season: number | undefined, specials: boolean) =>
  scope !== "series"
    ? episode.season === season
    : episode.season !== undefined && (episode.season >= 1 || (specials && episode.season === 0));
const episodeOrder = (left: PreparedBulkEpisode, right: PreparedBulkEpisode) =>
  (left.season ?? Number.MAX_SAFE_INTEGER) - (right.season ?? Number.MAX_SAFE_INTEGER)
  || (left.episode ?? Number.MAX_SAFE_INTEGER) - (right.episode ?? Number.MAX_SAFE_INTEGER);
const sameTarget = (left: SaveTarget | null, right: SaveTarget) => left !== null
  && left.libraryId === right.libraryId && left.subfolder === right.subfolder && left.layout === right.layout;

export function SeriesBulkDialog({ request, libraries, downloadSourceProfileId, onQueued, onNext, onKept, onClose }: {
  request: SeriesBulkRequest;
  libraries: LibraryView[];
  downloadSourceProfileId?: string;
  onQueued: (added: number, skipped: number) => void;
  onNext?: () => void;
  onKept?: (count: number) => void;
  onClose: () => void;
}) {
  useI18n();
  const dialog = useRef<HTMLDivElement>(null);
  useDialogFocus(dialog);
  useDialogViewport(dialog);
  const pocket = usePocket();
  const remote = !("media" in request);
  const own = remote ? undefined : request.own;
  const [profiles, setProfiles] = useState<SourceProfile[] | null>(null);
  const [profilesError, setProfilesError] = useState("");
  const [profilesTry, setProfilesTry] = useState(0);
  const [profileId, setProfileId] = useState("");
  const [place, setPlace] = useState<SavePlace>(() => pocket ? "device" : "server");
  const userChosePlace = useRef(false);
  const shows = usePocketShows();
  const keptShow = remote ? undefined : shows?.find((show) => show.id === catalogueText(request.media.id));
  const [scope, setScope] = useState<"season" | "series" | "pick" | "next">(keptShow && request.scope === "series" ? "next" : request.scope);
  const [ahead, setAhead] = useState(keptShow?.count ?? 3);
  const [season, setSeason] = useState<number | undefined>(request.scope === "season" ? request.season : undefined);
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const [ownEpisodes, setOwnEpisodes] = useState<RemoteItem[] | null>(null);
  const [includeSpecials, setIncludeSpecials] = useState(false);
  const [sourceMode, setSourceMode] = useState<"library" | "catalogue">(remote ? "library" : "catalogue");
  const [target, setTarget] = useState<SaveTarget | null>(() => own?.target ?? readRememberedTarget("series", libraries));
  const targetTouched = useRef(false);
  const waitingForTargetLibraries = useRef(libraries.length === 0);
  const [answer, setAnswer] = useState<BulkPrepareResponse | null>(null);
  const [resolvedCatalogueId, setResolvedCatalogueId] = useState<string | undefined>(undefined);
  const [preparedKey, setPreparedKey] = useState("");
  const [preparing, setPreparing] = useState(false);
  const [prepareError, setPrepareError] = useState("");
  const [sourceError, setSourceError] = useState("");
  const [catalogueMeta, setCatalogueMeta] = useState<Meta | null>(null);
  const [skippedOpen, setSkippedOpen] = useState(false);
  const [commitError, setCommitError] = useState("");
  const [committing, setCommitting] = useState(false);
  const [addedBeforeError, setAddedBeforeError] = useState(0);
  const [done, setDone] = useState(0);
  const [total, setTotal] = useState(0);
  const [nonce, setNonce] = useState(0);
  const prepareAbort = useRef<AbortController | null>(null);
  const cache = useRef(new Map<string, BulkPrepareResponse>());
  const forcePrepare = useRef(false);
  // What earlier attempts of the same request already queued, so a retry goes on from there.
  const queued = useRef(new Map<string, { ids: Set<string>; added: number; skipped: number }>());
  const catalogueAttempt = useRef<string | null>(null);
  const serverOnly = remote && sourceMode === "library";
  const deviceProfiles = pocket ? (profiles ?? []).filter(usableDeviceProfile) : [];
  const libraryProfiles = (profiles ?? []).filter(usableProfile);
  const deviceOffered = serverOnly ? Boolean(pocket) && request.series !== undefined : Boolean(pocket) && (deviceProfiles.length > 0 || (!remote && Boolean(request.held?.length)));
  const usingDevice = deviceOffered && (place === "device" || scope === "next");
  /** The media server's own files go straight to the device, so no rules choose them. */
  const ownToDevice = usingDevice && serverOnly;
  const offeredProfiles = profiles?.filter((candidate) => usableProfileFor(candidate, usingDevice ? "downloadToDevice" : "downloadToLibrary")) ?? null;
  const profile = offeredProfiles?.find((candidate) => candidate.id === profileId);
  const catalogueId = remote ? resolvedCatalogueId : undefined;

  useEffect(() => {
    if (own || !waitingForTargetLibraries.current || targetTouched.current || libraries.length === 0) return;
    waitingForTargetLibraries.current = false;
    const remembered = readRememberedTarget("series", libraries);
    if (remembered) setTarget(remembered);
  }, [libraries, own]);

  useEffect(() => {
    let live = true;
    setProfilesError("");
    void api.sourceProfiles()
      .then((items) => {
        if (!live) return;
        setProfiles(items);
      })
      .catch((error) => { if (live) setProfilesError(describeError(error)); });
    return () => { live = false; };
  }, [downloadSourceProfileId, profilesTry]);

  useEffect(() => {
    if (!profiles) return;
    if (!userChosePlace.current) {
      setPlace(readSavePlace(deviceOffered, libraryProfiles.length > 0));
    }
  }, [profiles, deviceOffered, libraryProfiles.length]);

  useEffect(() => {
    const offered = profiles?.filter((candidate) => usableProfileFor(candidate, usingDevice ? "downloadToDevice" : "downloadToLibrary")) ?? [];
    const preferred = resolveSourceProfile(offered, downloadSourceProfileId, false, usingDevice ? "downloadToDevice" : "downloadToLibrary");
    if (offered.some((candidate) => candidate.id === profileId)) return;
    const kept = offered.find((candidate) => candidate.id === keptShow?.profile);
    setProfileId((kept ?? preferred)?.id ?? "");
  }, [profiles, usingDevice, downloadSourceProfileId, profileId]);

  useEffect(() => {
    if (!remote || sourceMode !== "catalogue" || !catalogueId || catalogueMeta) return;
    if (catalogueAttempt.current === catalogueId) return;
    catalogueAttempt.current = catalogueId;
    setSourceError("");
    void api.meta("series", catalogueId)
      .then(setCatalogueMeta)
      .catch((error) => setSourceError(describeError(error)));
  }, [remote, sourceMode, catalogueId, catalogueMeta]);

  const preparedOrigin = useMemo(() => {
    if (!remote) {
      const catalogue = request as CatalogueBulkRequest;
      return {
        origin: { kind: "catalogue" as const, media: catalogue.media, episodes: catalogue.episodes },
        title: catalogue.title,
      };
    }
    const remoteRequest = request as RemoteBulkRequest;
    if (sourceMode === "library") {
      return {
        origin: { kind: "remote" as const, libraryId: remoteRequest.libraryId, seriesItemId: remoteRequest.seriesItemId },
        title: remoteRequest.title,
      };
    }
    if (!catalogueId || !catalogueMeta) return null;
    return {
      origin: {
        kind: "catalogue" as const,
        media: { id: catalogueId, metaType: "series", ...gridArt(catalogueMeta, catalogueMeta), gallery: galleryPayload(catalogueGalleryImages(catalogueMeta)) },
        episodes: (catalogueMeta.videos ?? []).flatMap((video) => {
          const id = video.id == null ? "" : String(video.id).trim();
          return id ? [{
            id,
            ...(video.season !== undefined ? { season: video.season } : {}),
            ...(video.episode !== undefined ? { episode: video.episode } : {}),
            ...(video.title || video.name ? { title: video.title || video.name } : {}),
            ...(video.released ? { released: String(video.released) } : {}),
          }] : [];
        }),
      },
      title: catalogueMeta.name || remoteRequest.title,
    };
  }, [remote, request, sourceMode, catalogueId, catalogueMeta]);
  const destinationTitle = !remote && own && sameTarget(target, own.target)
    ? own.title
    : preparedOrigin?.title ?? request.title;

  const prepareKey = useMemo(() => JSON.stringify({
    origin: preparedOrigin?.origin ?? null,
    title: destinationTitle,
    profile: profile ? { id: profile.id, revision: profile.revision } : null,
    target,
  }), [preparedOrigin, destinationTitle, profile, target]);

  useEffect(() => {
    if (!ownToDevice || ownEpisodes) return;
    const { libraryId, seriesItemId } = request as RemoteBulkRequest;
    const controller = new AbortController();
    setPrepareError("");
    setPreparing(true);
    void showEpisodes(libraryId, seriesItemId, controller.signal).then(setOwnEpisodes, (error) => {
      if (!controller.signal.aborted) setPrepareError(describeError(error));
    }).finally(() => { if (!controller.signal.aborted) setPreparing(false); });
    return () => controller.abort();
  }, [ownToDevice, ownEpisodes, request, nonce]);

  useEffect(() => {
    if (ownToDevice) { prepareAbort.current?.abort(); return; }
    if (usingDevice && !remote) {
      prepareAbort.current?.abort();
      setAnswer(null);
      setPreparedKey("");
      setPrepareError("");
      setPreparing(false);
      return;
    }
    if (!profile || !preparedOrigin) {
      setPreparing(Boolean(remote && sourceMode === "catalogue" && catalogueId && !catalogueMeta && !sourceError));
      return;
    }
    const cached = cache.current.get(prepareKey);
    if (cached && !forcePrepare.current) {
      setAnswer(cached);
      setPreparedKey(prepareKey);
      setPrepareError("");
      setPreparing(false);
      return;
    }
    forcePrepare.current = false;
    prepareAbort.current?.abort();
    const controller = new AbortController();
    prepareAbort.current = controller;
    setAnswer(null);
    setPreparedKey("");
    setPrepareError("");
    setPreparing(true);
    let live = true;
    const timer = window.setTimeout(() => {
      const selection: ProfileSelection = { profile: { profileId: profile.id, revision: profile.revision } };
      void api.prepareBulk({
        scope: "series",
        specials: true,
        title: destinationTitle,
        selection,
        ...(target ? { target } : {}),
        origin: preparedOrigin.origin,
      }, controller.signal).then((response) => {
        if (!live || controller.signal.aborted) return;
        cache.current.set(prepareKey, response);
        if (response.series.catalogueId) setResolvedCatalogueId(response.series.catalogueId);
        setAnswer(response);
        setPreparedKey(prepareKey);
        setPreparing(false);
      }).catch((error) => {
        if (!live || controller.signal.aborted) return;
        setPrepareError(describeError(error));
        setPreparing(false);
      });
    }, 250);
    return () => {
      live = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [prepareKey, profile, preparedOrigin, destinationTitle, target, nonce, remote, sourceMode, catalogueId, catalogueMeta, sourceError, usingDevice, ownToDevice]);

  useEffect(() => () => prepareAbort.current?.abort(), []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || committing) return;
      event.preventDefault();
      prepareAbort.current?.abort();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [committing, onClose]);

  const listEpisodes = useMemo<PreparedBulkEpisode[]>(() => {
    if (!usingDevice) return answer?.episodes ?? [];
    if (ownToDevice) return (ownEpisodes ?? []).map((episode) => ({
      id: episode.id, title: episode.name,
      ...(episode.season != null ? { season: episode.season } : {}),
      ...(episode.episode != null ? { episode: episode.episode } : {}),
      status: episode.season == null || episode.episode == null ? "unnumbered" : "ready",
    }));
    const origin = preparedOrigin?.origin;
    return origin?.kind === "catalogue" ? origin.episodes.map((episode) => ({
      ...episode,
      status: episode.season === undefined || episode.episode === undefined ? "unnumbered"
        : episode.released && Date.parse(episode.released) > Date.now() ? "unreleased" : "ready",
    })) : [];
  }, [answer, preparedOrigin, usingDevice, ownToDevice, ownEpisodes]);
  const seasons = useMemo(() => [...new Set(listEpisodes.map((episode) => episode.season)
    .filter((value): value is number => value !== undefined))]
    .sort((left, right) => (left === 0 ? 1 : right === 0 ? -1 : left - right)), [listEpisodes]);
  const hasSpecials = seasons.includes(0);

  useEffect(() => {
    if (scope !== "season" && scope !== "pick" || !listEpisodes.length) return;
    if (season !== undefined && seasons.includes(season)) return;
    setSeason(seasons.find((value) => value >= 1) ?? seasons[0]);
  }, [scope, listEpisodes.length, seasons, season]);

  const listed = useMemo(() => listEpisodes
    .filter((episode) => scope !== "next" && inScope(episode, scope, season, includeSpecials))
    .sort(episodeOrder), [listEpisodes, scope, season, includeSpecials]);
  const filtered = useMemo(() => scope === "pick"
    ? listEpisodes.filter((episode) => picked.has(episode.id)).sort(episodeOrder) : listed, [listEpisodes, listed, scope, picked]);
  const held = new Map((remote ? [] : request.held ?? []).map((episode) => [`${episode.season}:${episode.episode}`, episode.path]));
  const statusOf = (episode: PreparedBulkEpisode): PreparedBulkEpisode["status"] =>
    !usingDevice && episode.status === "ready" && episode.season !== undefined && episode.episode !== undefined
      && held.has(`${episode.season}:${episode.episode}`) ? "inTarget" : episode.status;
  const sent = queued.current.get(prepareKey)?.ids;
  const deviceMedia = preparedOrigin?.origin.kind === "catalogue" ? preparedOrigin.origin.media : {};
  const deviceCatalogueId = catalogueText(deviceMedia.id)
    ?? (ownToDevice ? listTitleIdentity((request as RemoteBulkRequest).series, null)?.id : undefined);
  const heldPath = (episode: PreparedBulkEpisode) => held.get(`${episode.season}:${episode.episode}`);
  const inDevice = (episode: PreparedBulkEpisode) => {
    const path = heldPath(episode);
    return isKept(pocket, {
      type: "series",
      ...(deviceCatalogueId ? { id: deviceCatalogueId } : {}),
      ...(episode.season !== undefined ? { season: episode.season } : {}),
      ...(episode.episode !== undefined ? { episode: episode.episode } : {}),
      ...(ownToDevice ? { remote: `${(request as RemoteBulkRequest).libraryId}/${episode.id}` } : {}),
    }) || (path !== undefined && isKept(pocket, { path }));
  };
  const ready = usingDevice
    ? filtered.filter((episode) => episode.status === "ready" && !inDevice(episode) && (profile || ownToDevice || heldPath(episode)))
    : filtered.filter((episode) => statusOf(episode) === "ready" && !sent?.has(episode.id));
  const skipped = filtered.filter((episode) => statusOf(episode) !== "ready");
  const counts = {
    ready: ready.length,
    inDevice: usingDevice ? filtered.filter(inDevice).length : 0,
    fromLibrary: usingDevice ? ready.filter(heldPath).length : 0,
    inTarget: filtered.filter((episode) => statusOf(episode) === "inTarget").length,
    queued: usingDevice ? 0 : filtered.filter((episode) => statusOf(episode) === "queued" || (statusOf(episode) === "ready" && sent?.has(episode.id))).length,
    unreleased: filtered.filter((episode) => statusOf(episode) === "unreleased").length,
    unnumbered: filtered.filter((episode) => statusOf(episode) === "unnumbered" || statusOf(episode) === "invalid").length,
  };
  const matches = ownToDevice ? ownEpisodes !== null : usingDevice ? preparedOrigin?.origin.kind === "catalogue" : answer !== null && preparedKey === prepareKey;
  const kept = shows?.find((show) => show.id === deviceCatalogueId);
  const nextOffered = shows !== null && !serverOnly && deviceOffered && deviceCatalogueId !== undefined;
  const complete = usingDevice ? Boolean(matches) : matches && answer !== null && answer.listing.complete;
  const canQueue = scope === "next" ? nextOffered && profiles !== null
    : complete && counts.ready > 0 && !committing && !preparing;
  const summary = counts.ready === 0
    ? t("seriesBulk.nothing")
    : [
      t("seriesBulk.ready", { count: counts.ready }),
      counts.fromLibrary ? t("seriesBulk.heldFiles", { count: counts.fromLibrary }) : "",
      counts.inDevice ? t("seriesBulk.inDevice", { count: counts.inDevice }) : "",
      counts.inTarget ? t("seriesBulk.inTarget", { count: counts.inTarget }) : "",
      counts.queued ? t("seriesBulk.queued", { count: counts.queued }) : "",
      counts.unreleased ? t("seriesBulk.unreleased", { count: counts.unreleased }) : "",
      counts.unnumbered ? t("seriesBulk.unnumbered", { count: counts.unnumbered }) : "",
    ].filter(Boolean).join(" · ");
  const reason = (episode: PreparedBulkEpisode) => statusOf(episode) === "inTarget"
    ? t("seriesBulk.reasonInTarget")
    : statusOf(episode) === "queued"
      ? t("seriesBulk.reasonQueued")
      : statusOf(episode) === "unreleased"
        ? t("seriesBulk.reasonUnreleased")
        : t("seriesBulk.reasonUnnumbered");
  const targetName = !usingDevice && answer && preparedKey === prepareKey ? answer.target.libraryName : "";
  const deviceRequests = ownToDevice ? (ownEpisodes ?? []).filter((episode) => ready.some(({ id }) => id === episode.id))
    .map((episode) => remoteKeepRequest((request as RemoteBulkRequest).libraryId, episode, (request as RemoteBulkRequest).series!))
    : usingDevice ? ready.flatMap((episode, at): KeepRequest[] => {
    const path = heldPath(episode);
    if (path) return ready.findIndex((other) => heldPath(other) === path) < at ? [] : [{ kind: "library", path }];
    return profile ? [catalogueKeepRequest({
    type: "series",
    ...(deviceCatalogueId ? { id: deviceCatalogueId } : {}),
    videoId: episode.id,
    title: catalogueText(deviceMedia.title) ?? preparedOrigin?.title ?? request.title,
    ...(episode.season !== undefined ? { season: episode.season } : {}),
    ...(episode.episode !== undefined ? { episode: episode.episode } : {}),
    ...(episode.title ? { episodeTitle: episode.title } : {}),
    ...(catalogueText(deviceMedia.poster) ? { poster: catalogueText(deviceMedia.poster) } : {}),
    ...(catalogueText(deviceMedia.background) ? { background: catalogueText(deviceMedia.background) } : {}),
  }, { profile: { profileId: profile.id, revision: profile.revision } })] : [];
  }) : [];
  const pick = (episodes: readonly PreparedBulkEpisode[], on: boolean) => setPicked((current) => {
    const next = new Set(current);
    for (const { id } of episodes) if (on) next.add(id); else next.delete(id);
    return next;
  });
  const commit = async () => {
    if (!canQueue) return;
    if (scope === "next") {
      const poster = catalogueText(deviceMedia.poster), background = catalogueText(deviceMedia.background);
      keepNextInPocket({
        id: deviceCatalogueId!, title: catalogueText(deviceMedia.title) ?? request.title, count: ahead,
        ...(profile ? { profile: profile.id } : {}), ...(poster ? { poster } : {}), ...(background ? { background } : {}),
      });
      onNext?.();
      onClose();
      return;
    }
    if (usingDevice) {
      keepInPocket(deviceRequests);
      if (libraryProfiles.length) rememberSavePlace("device");
      onKept?.(deviceRequests.length);
      onClose();
      return;
    }
    if (!profile) return;
    const selection: ProfileSelection = { profile: { profileId: profile.id, revision: profile.revision } };
    const librarySource = remote && sourceMode === "library";
    const origin: BulkDownloadOrigin | undefined = librarySource
      ? { kind: "remote", libraryId: request.libraryId, seriesItemId: request.seriesItemId }
      : undefined;
    const media = preparedOrigin?.origin.kind === "catalogue" ? preparedOrigin.origin.media : undefined;
    setCommitting(true);
    setCommitError("");
    setAddedBeforeError(0);
    const kept = queued.current.get(prepareKey) ?? { ids: new Set<string>(), added: 0, skipped: 0 };
    queued.current.set(prepareKey, kept);
    setDone(0);
    setTotal(ready.length);
    try {
      for (let offset = 0; offset < ready.length; offset += 500) {
        const batch = ready.slice(offset, offset + 500).map((episode) => ({
          id: episode.id,
          ...(episode.season !== undefined ? { season: episode.season } : {}),
          ...(episode.episode !== undefined ? { episode: episode.episode } : {}),
          ...(episode.title ? { title: episode.title } : {}),
          ...(librarySource && episode.remoteItemId ? { remoteItemId: episode.remoteItemId } : {}),
        }));
        const result = await api.downloadBulk(destinationTitle, "series", batch, selection, media, target ?? undefined, origin);
        kept.added += result.added;
        kept.skipped += result.skipped;
        for (const episode of batch) kept.ids.add(episode.id);
        setDone(offset + batch.length);
      }
      if (!own) rememberTarget("series", target);
      else if (target && targetTouched.current && !sameTarget(target, own.target)) rememberTarget("series", target);
      if (deviceOffered) rememberSavePlace("server");
      onQueued(kept.added, kept.skipped);
      onClose();
    } catch (error) {
      setCommitError(describeError(error));
      setAddedBeforeError(kept.added);
      setCommitting(false);
    }
  };
  const close = () => {
    if (committing) return;
    prepareAbort.current?.abort();
    onClose();
  };

  return <div ref={dialog} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-labelledby="series-bulk-title"
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
    <div className="panel identify-card dialog-split bulk-card series-bulk-card">
      <div className="identify-head bulk-head">
        <div><span className="bulk-eyebrow">{request.title}</span><h2 id="series-bulk-title">{t("seriesBulk.title")}</h2></div>
        <button type="button" className="icon-button" aria-label={t("common.close")} disabled={committing} onClick={close}><X/></button>
      </div>
      <div className="dialog-body bulk-body" inert={committing}>
        <section className="bulk-section">
          <div className="bulk-section-head"><ListOrdered/><div><h3>{t("seriesBulk.what")}</h3></div></div>
          <div className="bulk-strategy" role="radiogroup" aria-label={t("seriesBulk.what")}>
            <label className={scope === "season" ? "selected" : ""}>
              <input type="radio" name="series-bulk-scope" value="season" checked={scope === "season"} onChange={() => setScope("season")}/>
              <span><strong>{t("seriesBulk.season")}</strong></span>
            </label>
            <label className={scope === "series" ? "selected" : ""}>
              <input type="radio" name="series-bulk-scope" value="series" checked={scope === "series"} onChange={() => setScope("series")}/>
              <span><strong>{t("seriesBulk.wholeSeries")}</strong></span>
            </label>
            <label className={scope === "pick" ? "selected" : ""}>
              <input type="radio" name="series-bulk-scope" value="pick" checked={scope === "pick"} onChange={() => setScope("pick")}/>
              <span><strong>{t("seriesBulk.pick")}</strong></span>
            </label>
            {nextOffered && <label className={scope === "next" ? "selected" : ""}>
              <input type="radio" name="series-bulk-scope" value="next" checked={scope === "next"} onChange={() => setScope("next")}/>
              <span><strong>{t("seriesBulk.next")}</strong><small>{t("seriesBulk.nextHint")}</small></span>
            </label>}
          </div>
          {(scope === "season" || scope === "pick") && <div className="bulk-language-grid">
            <label><span>{t("seriesBulk.season")}</span><select aria-label={t("seriesBulk.season")} value={season ?? ""}
              onChange={(event) => setSeason(Number(event.target.value))}>
              {seasons.map((value) => <option key={value} value={value}>{value === 0 ? t("episodes.specials") : t("episodes.seasonNumber", { season: value })}</option>)}
            </select></label>
          </div>}
          {scope === "pick" && listed.length > 0 && <ul className="series-bulk-picks">
            <li><label><input type="checkbox" checked={listed.every((episode) => picked.has(episode.id))}
              onChange={(event) => pick(listed, event.target.checked)}/><span>{t("seriesBulk.pickSeason")}</span></label></li>
            {listed.map((episode) => <li key={episode.id}><label>
              <input type="checkbox" checked={picked.has(episode.id)} onChange={(event) => pick([episode], event.target.checked)}/>
              <span>{[episodeCode(episode), episode.title].filter(Boolean).join(" · ")}
                {usingDevice && inDevice(episode) ? <small>{t("downloads.section.pocket")}</small>
                  : statusOf(episode) !== "ready" && <small>{reason(episode)}</small>}</span>
            </label></li>)}
          </ul>}
          {scope === "next" && <div className="bulk-language-grid">
            <label><span>{t("seriesBulk.nextCount")}</span><select aria-label={t("seriesBulk.nextCount")} value={ahead}
              onChange={(event) => setAhead(Number(event.target.value))}>
              {AHEAD.map((value) => <option key={value} value={value}>{t("follow.aheadCount", { count: value })}</option>)}
            </select></label>
          </div>}
          {scope === "series" && hasSpecials && <label className="bulk-remember-profile">
            <input type="checkbox" checked={includeSpecials} onChange={(event) => setIncludeSpecials(event.target.checked)}/>
            <span>{t("seriesBulk.includeSpecials")}</span>
          </label>}
        </section>

        {remote && <section className="bulk-section">
          <div className="bulk-section-head"><Server/><div><h3>{t("seriesBulk.source")}</h3></div></div>
          <div className="bulk-strategy rules-choice" role="radiogroup" aria-label={t("seriesBulk.source")}>
            <label className={sourceMode === "library" ? "selected" : ""}>
              <input type="radio" name="series-bulk-source" value="library" checked={sourceMode === "library"} onChange={() => setSourceMode("library")}/>
              <span><strong>{t("seriesBulk.fromLibrary", {
                provider: mediaServerLabel(request.provider),
                library: request.libraryName,
              })}</strong><small>{t("seriesBulk.fromLibraryHint")}</small></span>
            </label>
            {catalogueId && <label className={sourceMode === "catalogue" ? "selected" : ""}>
              <input type="radio" name="series-bulk-source" value="catalogue" checked={sourceMode === "catalogue"} onChange={() => setSourceMode("catalogue")}/>
              <span><strong>{t("seriesBulk.fromCatalogue")}</strong><small>{t("seriesBulk.fromCatalogueHint")}</small></span>
            </label>}
          </div>
          {sourceError && <p className="login-error" role="alert">{sourceError}</p>}
        </section>}

        {deviceOffered && scope !== "next" && profiles !== null &&
          <SavePlaceChoice place={usingDevice ? "device" : "server"} onChange={(next) => {
            userChosePlace.current = true;
            setPlace(next);
          }} serverAvailable={libraryProfiles.length > 0}/>}

        {!ownToDevice && (!usingDevice || scope === "next" || filtered.some((episode) => !heldPath(episode))) && <section className="bulk-section">
          <div className="bulk-section-head"><ListFilter/><div><h3>{t("rules.title")}</h3></div></div>
          {offeredProfiles === null && <p className="identify-hint">{t("common.loading")}</p>}
          {profilesError && <><p className="login-error" role="alert">{profilesError}</p><button type="button" className="secondary" onClick={() => setProfilesTry((count) => count + 1)}>{t("common.retry")}</button></>}
          {offeredProfiles?.length === 0 && <p className="identify-hint follow-warning">{t("rules.unavailable")}</p>}
          {offeredProfiles && offeredProfiles.length > 0 && <div className="bulk-strategy rules-choice" role="radiogroup" aria-label={t("rules.title")}>
            {offeredProfiles.map((candidate) => <label key={candidate.id} className={profileId === candidate.id ? "selected" : ""}>
              <input type="radio" name="series-bulk-rules" value={candidate.id} checked={profileId === candidate.id} onChange={() => setProfileId(candidate.id)}/>
              <span><strong>{sourceProfileName(candidate.nameKey, candidate.name)}</strong><small>{profileSummary(candidate, "episode")}</small></span>
            </label>)}
          </div>}
          {remote && sourceMode === "library" && <p className="identify-hint">{t("seriesBulk.remoteRulesHint")}</p>}
        </section>}

        {!usingDevice && <section className="bulk-section">
          <div className="bulk-section-head"><FolderOpen/><div><h3>{t("saveTarget.where")}</h3><p>{t("saveTarget.whereHint")}</p></div></div>
          <SaveTargetFields kind="series" title={destinationTitle} libraries={libraries} rule={undefined} value={target}
            onChange={(next) => { targetTouched.current = true; setTarget(next); }}/>
          {targetName && <p className="identify-hint">{t("seriesBulk.savesTo", { library: targetName })}</p>}
        </section>}

        {scope !== "next" && <section className="bulk-section series-bulk-summary" aria-live="polite">
          {preparing
            ? <p className="identify-hint"><span className="loading-spinner"/>{t("seriesBulk.preparing")}</p>
            : matches && <p className="identify-hint series-bulk-count">{summary}</p>}
          {!ownToDevice && <p className="identify-hint">{t("seriesBulk.sourcesLater")}</p>}
          {skipped.length > 0 && <>
            <button type="button" className="link-button" aria-expanded={skippedOpen} onClick={() => setSkippedOpen((value) => !value)}>
              {skippedOpen ? t("seriesBulk.hideSkipped") : t("seriesBulk.showSkipped", { count: skipped.length })}
            </button>
            {skippedOpen && <ul className="series-bulk-skipped">{skipped.map((episode) => <li key={`${episode.id}:${episode.season}:${episode.episode}`}>
              {[episodeCode(episode), episode.title, reason(episode)].filter(Boolean).join(" · ")}
            </li>)}</ul>}
          </>}
          {answer && answer.listing.complete === false && <div className="series-bulk-incomplete">
            <p className="login-error" role="alert">{t("seriesBulk.incomplete")}</p>
            <button type="button" onClick={() => {
              cache.current.delete(prepareKey);
              forcePrepare.current = true;
              setNonce((value) => value + 1);
            }}>{t("home.retry")}</button>
          </div>}
          {prepareError && <p className="login-error" role="alert">{prepareError}</p>}
          {prepareError && ownToDevice && <button type="button" className="secondary" onClick={() => setNonce((value) => value + 1)}>{t("common.retry")}</button>}
        </section>}
      </div>
      <footer className="dialog-foot">
        {commitError
          ? <p className="login-error" role="alert">{commitError}{addedBeforeError > 0 && ` ${t("seriesBulk.partlyAdded", { count: addedBeforeError })}`}</p>
          : <p className="identify-hint">{committing ? t("seriesBulk.adding", { done, total }) : t(scope === "next" ? "seriesBulk.nextFoot" : usingDevice ? "seriesBulk.skipHintDevice" : "seriesBulk.skipHint")}</p>}
        {scope === "next" && kept
          ? <button type="button" onClick={() => void stopNextInPocket(kept).then((stopped) => { if (stopped) onClose(); })}>{t("downloads.pocket.nextOff")}</button>
          : <button type="button" disabled={committing} onClick={close}>{t("common.cancel")}</button>}
        <button type="button" className="primary" disabled={!canQueue} onClick={() => void commit()}>
          {usingDevice ? t("common.save") : t("seriesBulk.add", { count: counts.ready })}
        </button>
      </footer>
    </div>
  </div>;
}

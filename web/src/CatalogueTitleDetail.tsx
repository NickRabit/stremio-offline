import { catalogueSaveNamesTitle } from "./catalogue-save";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { genreLabel } from "./genres";
import { api, describeError } from "./api";
import { useChildMode } from "./child-mode";
import { catalogueGalleryImages, galleryLabel, mergeGallery, type GalleryImage } from "./gallery-images";
import { DetailRatings, ratingsFrom, useCopyPending } from "./detail-copy";
import { EpisodeCard, EpisodeCardPlaceholder, EpisodePicker, episodePickerSeason } from "./EpisodePicker";
import { matchSeasonRatings, matchSeasonTexts, useSeasonRatings, type RatingCandidate } from "./episode-ratings";
import { localeTag, t, useI18n } from "./i18n";
import { runtimeLabel } from "./runtime-format";
import { LibraryTitleDetail } from "./LibraryTitleDetail";
import { targetTitle, tvRequest } from "./live-tv";
import { detailArt, galleryPayload } from "./meta";
import { synopsisOf, TitleExtraFacts, TitleExtrasRows, trailerFromExtras } from "./TitleExtras";
import { useTitleExtras } from "./title-extras";
import { useFilmSeries } from "./film-series";
import { useCatalogueStills } from "./title-enrichment";
import { useLibrarySources } from "./library-sources";
import { titleLanguage } from "./languages";
import { arrangeStreams, catalogSourceRows, compareRuleRank, homeFallback, isLocalStream, pickDefaultStream, resolveStreamSort, sortRuleId, type StreamOrder } from "./streams";
import type { CatalogueBulkRequest, Meta, SiteLink, SourceProfile, Stream, Trailer, Video } from "./types";
import { episodeWatched, filmWatched, useWatchedTitle } from "./watch-history";
import { useTitleStatus } from "./title-status";

/** One catalogue title's detail: the same body the libraries draw, hosted for a title that only
 *  the catalogue knows. Its own rows are the streams the catalogue panel loads for that title;
 *  the other libraries and the account's own copies arrive through the shared chooser, read the
 *  moment it is opened and never while this detail is merely on screen. */
export interface CatalogueDetailTarget {
  type: "movie" | "series";
  id: string;
  name: string;
  poster?: string;
  /** The wide picture the listing drew, carried for a download. The page itself shows the
   *  metadata's own backdrop. */
  background?: string;
  /** The episode the catalogue had selected, and the exact video id it was listed under. */
  season?: number;
  episode?: number;
  videoId?: string;
  episodeTitle?: string;
  /** The row the catalogue played from, so the detail opens on the same version. */
  initialSource?: Stream;
  /** The catalogue's own metadata, which this detail never reads again. */
  initialMeta?: Meta;
  /** Opened from Continue watching: Play is pressed as soon as the rows arrive, on the row the
   *  title was last played from (`stableKey`) when it is still offered, else on the row Play
   *  offers. A title with nothing playable stays on screen. */
  /** `position` is where the card that asked to continue says the title was left, in seconds. */
  resume?: { stableKey?: string; position?: number };
}

/** The catalogue id a detail asks its own rows by: the exact video the catalogue lists wins, then
 *  the episode it constructed from the season and number, and a film is the title itself. */
export function catalogueStreamId(target: { id: string; season?: number; episode?: number; videoId?: string }): string {
  if (target.videoId) return target.videoId;
  return target.season != null && target.episode != null ? `${target.id}:${target.season}:${target.episode}` : target.id;
}

export interface CatalogueTitleDetailProps {
  target: CatalogueDetailTarget;
  /** The rows the catalogue panel already read for this exact selection. Given, they answer for
   *  the title and the providers are not asked a second time; a Home or favourite entry has none. */
  initialSources?: Stream[];
  /** Load the title's other library copies with the title itself and rank them with every source. */
  libraryFirst?: boolean;
  /** Load the title's Jellyfin/Emby copies with the title itself and let them lead Play. */
  remoteFirst?: boolean;
  /** Opens the app's gallery overlay over the pictures the metadata supplied. */
  onGallery?: (images: GalleryImage[], target: CatalogueDetailTarget) => void;
  /** The title's chips, drawn by the shared row: the kind, the follow chip and the sites that know
   *  the title. The catalogue grows them itself, so they survive opening the full detail. */
  chips?: ReactNode;
  /** The sites that know the title (ČSFD, TMDB, IMDb); the ratings row links each one. */
  siteLinks?: SiteLink[];
  /** The trailer the secondary action opens. Left out of the chips, which no longer carry it. */
  trailer?: Trailer | null;
  onTrailer?: (trailer: Trailer) => void;
  secureMode?: boolean;
  /** The catalogue watchlist, drawn as the Favourite action. Its accessible name stays the watchlist's. */
  favorite?: boolean;
  onToggleFavorite?: (favorite: boolean) => void | Promise<unknown>;
  onAddToList?: () => void;
  favoriteDisabled?: boolean;
  favoriteAriaLabel?: string;
  favoriteTitle?: string;
  /** The viewer's audio language, which the legacy fallback order prefers. */
  preferredLanguage?: string;
  /** Told what this detail holds whenever it changes: the metadata it drew, the episode it is on,
   *  and whether a row of it can play yet. The chips and the saved position the caller draws
   *  answer for that title, not for whatever the browse panel has selected. */
  onRead?: (state: { meta: Meta | null; target: CatalogueDetailTarget; pending: boolean; playable: boolean }) => void;
  /** The saved position of the source this detail has selected, keyed by its identity. */
  progress?: { position: number; duration: number; sourceKey: string };
  /** True while a saved position the caller knows of waits for the chosen row to be confirmed. */
  progressPending?: boolean;
  /** The stable key of the source the title was last played from, preselected when listed. */
  resumeStableKey?: string;
  /** Told whenever the selected version changes, so the caller can read that version's own state. */
  onSourceChange?: (stream: Stream | null, explicitlyPicked: boolean) => void;
  /** Clears the saved position of the title this detail holds; true once the write succeeded. */
  onClearProgress?: (stream: Stream) => Promise<boolean>;
  /** Whether the episode on screen has anything left to resume, and the way to say it is seen:
   *  the store keeps resume positions, so "seen" is that nothing is left to resume. */
  watched?: boolean;
  watchedLabel?: string;
  onToggleWatched?: () => void | Promise<unknown>;
  /** Whether this account may use per-film and per-episode watched state. */
  watchHistory?: boolean;
  /** `startAt` (seconds) starts the stream there instead of at its own saved position. */
  onPlay: (stream: Stream, target: CatalogueDetailTarget, fromBeginning: boolean, startAt?: number) => void;
  /** The server has confirmed it has no internet: Continue watching then offers the local copy
   *  instead of waiting for, or silently replacing, the source the title was watched from. */
  offline?: boolean;
  /** Where Continue watching left the title, in seconds, whichever source it was watched from. */
  resumePosition?: number;
  onSaveToLibrary: (stream: Stream, target: CatalogueDetailTarget) => void;
  onSaveElsewhere: (stream: Stream, target: CatalogueDetailTarget) => void;
  onBulkDownload?: (request: CatalogueBulkRequest) => void;
  saveSupported: (stream: Stream) => boolean;
  onDownloadToDevice: (stream: Stream, target: CatalogueDetailTarget) => void;
  /** The viewer's addon order, which the catalogue ranks rows of one language by. */
  addonPriority?: Map<string, number>;
  /** Whether torrent rows are offered: without a debrid service the catalogue hides them. */
  showTorrents?: boolean;
  sourceProfiles?: SourceProfile[] | null;
  defaultSort?: string;
  homeSort?: StreamOrder;
  /** The episode the player opened from this detail is playing now. When it changes -- the player
   *  moved on to the next episode -- the detail selects it, so closing the player lands on it. */
  playingEpisode?: { season?: number; episode?: number; videoId?: string };
  hideSpoilers?: boolean;
  startedEpisodeIds?: ReadonlySet<string>;
  /** Where the viewer is in this series: the episode left half-watched, or the one after the last
   *  finished. A series opened without an episode lands on it. */
  continueEpisode?: { season: number; episode: number };
  /** False while the progress list that names `continueEpisode` has not answered yet. */
  continueKnown?: boolean;
}

/** One row per source id: an addon that repeats a source under two labels is still one thing. */
const dedupe = (streams: Stream[]): Stream[] => {
  const seen = new Set<string>();
  return streams.filter((stream) => stream.sourceId.trim().length > 0 && !seen.has(stream.sourceId) && (seen.add(stream.sourceId), true));
};

/** `32:10`, or `1:32:10` past the hour. */
const clockTime = (seconds: number): string => {
  const whole = Math.max(0, Math.floor(seconds));
  const pad = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(whole / 3600);
  const minutes = Math.floor((whole % 3600) / 60);
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(whole % 60)}` : `${minutes}:${pad(whole % 60)}`;
};

export function CatalogueTitleDetail(props: CatalogueTitleDetailProps) {
  const { offline = false, resumePosition, target, initialSources, libraryFirst = false, remoteFirst = false, onGallery, chips, siteLinks, trailer, onTrailer, secureMode, favorite, onToggleFavorite, onAddToList, favoriteDisabled, favoriteAriaLabel, favoriteTitle, preferredLanguage, onRead, progress, resumeStableKey, onSourceChange, onClearProgress, watched: appWatched, watchedLabel: appWatchedLabel, onToggleWatched: appOnToggleWatched, onPlay, onSaveToLibrary, onSaveElsewhere, onBulkDownload, saveSupported, onDownloadToDevice, addonPriority, showTorrents = true, sourceProfiles = null, defaultSort = "recommended", homeSort, playingEpisode, hideSpoilers = false, startedEpisodeIds, continueEpisode, continueKnown = true, watchHistory } = props;
  const { locale } = useI18n();
  const { child } = useChildMode();
  const { type, id, name } = target;
  const watched = useWatchedTitle(type, id, watchHistory === true);
  const titleStatus = useTitleStatus(type, id, true);
  const reloadWatched = watched.reload;
  const reloadTitleStatus = titleStatus.reload;
  const markWatched = async (request: Parameters<typeof watched.mark>[0]): Promise<boolean> => {
    const marked = await watched.mark(request);
    if (marked) reloadTitleStatus();
    return marked;
  };
  const toggleFavorite = onToggleFavorite ? async (next: boolean) => {
    try {
      await onToggleFavorite(next);
    } finally {
      reloadTitleStatus();
    }
  } : undefined;
  // A play that finished, or a position forgotten elsewhere, changes the marks behind this detail.
  const progressStamp = `${progress?.position ?? ""}|${[...(startedEpisodeIds ?? [])].sort().join(",")}`;
  const firstStamp = useRef(progressStamp);
  useEffect(() => {
    if (firstStamp.current === progressStamp) return;
    firstStamp.current = progressStamp;
    reloadWatched();
    reloadTitleStatus();
  }, [progressStamp, reloadWatched, reloadTitleStatus]);
  const titleExtras = useTitleExtras(type, id);
  const filmSeries = useFilmSeries(type, id);
  const incomingId = catalogueStreamId(target);
  const metaKey = `${type}:${id}`;
  const [heldMeta, setHeldMeta] = useState<{ key: string; meta: Meta | null }>({ key: metaKey, meta: target.initialMeta ?? null });
  // Only this title's own metadata: the one render before the effect below clears the last title's
  // would hand that title's backdrop over, and a cached picture loads fast enough to stay.
  const snapshot = heldMeta.key === metaKey ? heldMeta.meta : target.initialMeta ?? null;
  const [metaError, setMetaError] = useState("");
  const [metaNonce, setMetaNonce] = useState(0);
  // The lines under the title come from two answers and appear together, never later than the wait.
  const copyPending = useCopyPending(`${type}:${id}`, !metaError && (snapshot === null || titleExtras.loading));
  const trailerPending = useCopyPending(`${type}:${id}`, titleExtras.loading);
  const [pickedEpisode, setPickedEpisode] = useState<Video | null>(null);
  const [pickerSeason, setPickerSeason] = useState<number | null>(null);
  const [rows, setRows] = useState<Stream[] | null>(null);
  const [pendingProviders, setPendingProviders] = useState(0);
  const [sourceError, setSourceError] = useState("");
  const [missedError, setMissedError] = useState("");
  const [nonce, setNonce] = useState(0);
  const [chooserOpen, setChooserOpen] = useState(false);
  const [local, setLocal] = useState<Stream[]>([]);
  const resumed = useRef(false);
  const [offlineResumeDone, setOfflineResumeDone] = useState(false);

  // The catalogue's snapshot is already the answer; a title that only Home or a favourite knows
  // reads its metadata here, and a failure says so with a retry instead of an empty detail.
  useEffect(() => {
    if (target.initialMeta) { setHeldMeta({ key: metaKey, meta: target.initialMeta }); setMetaError(""); return; }
    let live = true;
    setHeldMeta({ key: metaKey, meta: null }); setMetaError("");
    api.meta(type, id, locale)
      .then((meta) => { if (live) setHeldMeta({ key: metaKey, meta }); })
      .catch((error) => { if (live) setMetaError(describeError(error)); });
    return () => { live = false; };
  }, [type, id, target.initialMeta, metaNonce, locale]);

  // Another title opens here: nothing of the first one's own choice survives it.
  useEffect(() => {
    setPickedEpisode(null); setPickerSeason(null); setSourceError("");
    resumed.current = false;
    setOfflineResumeDone(false);
  }, [type, id]);

  const videos = snapshot?.videos ?? [];
  /** The episode the detail opened on: the exact video the catalogue listed, or the one its season
   *  and number name, kept even before the metadata that would describe it has landed. */
  const opening = useMemo((): Video | null => {
    if (type !== "series" || (!target.videoId && (target.season == null || target.episode == null))) return null;
    const listed = target.videoId
      ? videos.find((video) => video.id != null && String(video.id) === String(target.videoId))
      : videos.find((video) => video.season === target.season && video.episode === target.episode);
    return listed ?? {
      ...(target.videoId ? { id: target.videoId } : {}),
      ...(target.season != null ? { season: target.season } : {}),
      ...(target.episode != null ? { episode: target.episode } : {}),
    };
  }, [type, target.videoId, target.season, target.episode, videos]);
  // A series opened without an episode waits for its episode list, so the episode's own id is known
  // before its sources are asked for. Where the viewer is gets fixed then: a later progress reload
  // (marking it watched, finishing it in the player) never moves the episode on screen.
  const titleKey = `${type}:${id}`;
  const heldStart = useRef<{ title: string; at?: { season: number; episode: number } } | null>(null);
  if (heldStart.current?.title !== titleKey && continueKnown && (videos.length > 0 || metaError)) {
    heldStart.current = { title: titleKey, ...(continueEpisode ? { at: { season: continueEpisode.season, episode: continueEpisode.episode } } : {}) };
  }
  const startHeld = heldStart.current?.title === titleKey;
  const startAt = startHeld ? heldStart.current!.at : undefined;
  const startEpisode = useMemo((): Video | null => {
    if (type !== "series" || opening || !startHeld) return null;
    const continued = startAt
      ? videos.find((video) => video.season === startAt.season && video.episode === startAt.episode)
        ?? { season: startAt.season, episode: startAt.episode }
      : undefined;
    return continued ?? videos.reduce<Video | null>((best, video) => {
      if (typeof video.season !== "number" || video.season < 1) return best;
      return !best || video.season < best.season! || (video.season === best.season && (video.episode ?? 0) < (best.episode ?? 0)) ? video : best;
    }, null);
  }, [type, opening, videos, startHeld, startAt?.season, startAt?.episode]);
  const episode = pickedEpisode ?? opening ?? startEpisode;
  // A series without an episode asks for nothing: its id is not a film, and no row exists yet to
  // play.
  const waitingEpisode = type === "series" && episode === null;
  const streamId = type === "series"
    ? catalogueStreamId({
        id,
        ...(episode?.season != null ? { season: episode.season } : {}),
        ...(episode?.episode != null ? { episode: episode.episode } : {}),
        ...(episode?.id != null ? { videoId: String(episode.id) } : {}),
      })
    : id;
  const streamIdRef = useRef(streamId);
  streamIdRef.current = streamId;
  const playingKey = playingEpisode ? catalogueStreamId({ id, ...playingEpisode }) : null;
  const followedKey = useRef<string | null>(null);
  // Follows the player once per episode it moves to; an episode the viewer picks afterwards stays.
  // Metadata that lands later only fills in the episode it already followed.
  useEffect(() => {
    if (type !== "series" || playingKey === null || !playingEpisode) return;
    const listed = (playingEpisode.videoId
      ? videos.find((video) => video.id != null && String(video.id) === String(playingEpisode.videoId))
      : undefined)
      ?? videos.find((video) => playingEpisode.season != null && playingEpisode.episode != null
        && video.season === playingEpisode.season && video.episode === playingEpisode.episode);
    if (followedKey.current === playingKey) {
      if (listed) setPickedEpisode((current) => current && !current.title && !current.name && current.id === playingEpisode.videoId ? listed : current);
      return;
    }
    followedKey.current = playingKey;
    if (playingKey === streamIdRef.current) return;
    const video: Video = listed ?? {
      ...(playingEpisode.videoId ? { id: playingEpisode.videoId } : {}),
      ...(playingEpisode.season != null ? { season: playingEpisode.season } : {}),
      ...(playingEpisode.episode != null ? { episode: playingEpisode.episode } : {}),
    };
    setPickedEpisode(video);
    setPickerSeason(video.season ?? null);
  }, [playingKey, snapshot]);
  const effective: CatalogueDetailTarget = {
    type, id, name,
    ...(target.poster ? { poster: target.poster } : {}),
    ...(target.background ? { background: target.background } : {}),
    ...(episode ? {
      ...(episode.season != null ? { season: episode.season } : {}),
      ...(episode.episode != null ? { episode: episode.episode } : {}),
      ...(episode.id != null ? { videoId: String(episode.id) } : {}),
      ...(episode.title || episode.name ? { episodeTitle: episode.title || episode.name } : {}),
    } : {}),
  };
  // The rows the catalogue read answer for the selection they were read for; another episode is
  // asked for afresh, so one episode's list can never stand in for another's.
  const handed = initialSources !== undefined && streamId === incomingId ? initialSources : undefined;
  // The same goes for the row the detail was opened on: it belongs to the episode it was picked
  // for and is never offered, let alone selected, under another one.
  const seed = streamId === incomingId ? target.initialSource : undefined;

  useEffect(() => {
    if (waitingEpisode) { setRows(null); setPendingProviders(0); setSourceError(""); setMissedError(""); return; }
    if (handed !== undefined) { setRows(handed); setPendingProviders(0); setSourceError(""); setMissedError(""); return; }
    const controller = new AbortController();
    let live = true;
    setRows(null); setPendingProviders(0); setSourceError(""); setMissedError("");
    void (async () => {
      try {
        const providers = await api.streamSources(type, streamId, controller.signal);
        if (!live) return;
        setPendingProviders(providers.length);
        if (providers.length === 0) { setRows([]); return; }
        const failures: Array<{ error: unknown } | undefined> = new Array(providers.length).fill(undefined);
        let completed = 0;
        providers.forEach((provider, index) => {
          void api.streams(type, streamId, provider.key, controller.signal)
            .then((answer) => {
              if (live) setRows((current) => dedupe([...(current ?? []), ...answer]));
            })
            .catch((error: unknown) => { if (live) failures[index] = { error }; })
            .finally(() => {
              if (!live) return;
              completed += 1;
              setPendingProviders((count) => Math.max(0, count - 1));
              if (completed !== providers.length) return;
              const firstFailure = failures.find((failure) => failure !== undefined);
              if (!firstFailure) return;
              setRows((current) => current ?? []);
              setMissedError(describeError(firstFailure.error));
            });
        });
      } catch (error) {
        if (!live) return;
        setRows([]);
        setSourceError(describeError(error));
      }
    })();
    return () => { live = false; controller.abort(); };
  }, [type, streamId, nonce, handed, waitingEpisode]);

  // The viewer's own copies are asked for beside the addons, the way the catalogue asks for them:
  // they lead its list and its default, so the detail of the same title must hold them too.
  const [localReading, setLocalReading] = useState(true);
  useEffect(() => {
    setLocal([]);
    setLocalReading(!waitingEpisode);
    if (waitingEpisode) return;
    const controller = new AbortController();
    void api.localStreams(type, streamId, controller.signal)
      .then((found) => setLocal(found.filter(isLocalStream)))
      .catch(() => undefined)
      .finally(() => { if (!controller.signal.aborted) setLocalReading(false); });
    return () => controller.abort();
  }, [type, streamId, waitingEpisode]);

  // The catalogue's own order over the same rows: own copies first, then the addon rows by the
  // viewer's language, their addon order and size; torrents only where a debrid service plays them.
  const metaLanguage = titleLanguage(snapshot?.language);
  const offered = (stream: Stream) => showTorrents || stream.kind !== "torrent";
  const resolvedSort = resolveStreamSort(defaultSort, sourceProfiles);
  /** The library copies and offered addon rows as `sort` arranges them, from the rows as listed:
   *  the away order's fallback arranges them again by the home order the same way. */
  const arrangeRows = (sort: StreamOrder): Stream[] | null => {
    const own = [...local, ...(rows ?? []).filter(isLocalStream)]
      .filter((stream, index, all) => all.findIndex((other) => (other.localPath ?? other.sourceId) === (stream.localPath ?? stream.sourceId)) === index);
    if (rows === null) {
      if (local.length === 0) return null;
      return catalogSourceRows(own, [], "", sort);
    }
    const addon = arrangeStreams(rows.filter((stream) => !isLocalStream(stream) && offered(stream)),
      { addon: "", language: "", sort }, preferredLanguage ?? "", addonPriority, metaLanguage);
    return catalogSourceRows(own, addon, "", sort);
  };
  const ordered = useMemo(() => arrangeRows(resolvedSort), [rows, local, preferredLanguage, addonPriority, metaLanguage, showTorrents, resolvedSort]);
  // A resumed version that is not among the rows already in hand lives in another library.
  // Those groups load without opening the chooser. The key itself arrives from the caller,
  // who already read the title's catalogue record, so nothing here waits on a selected row.
  const resumeElsewhere = Boolean(resumeStableKey && ordered && pendingProviders === 0
    && !ordered.some((stream) => stream.stableKey === resumeStableKey));
  const extraOpen = chooserOpen || libraryFirst || remoteFirst || resumeElsewhere;
  const extra = useLibrarySources({
    scope: `catalogue:${type}:${streamId}`,
    open: extraOpen,
    catalogue: waitingEpisode ? null : { type, id: streamId },
    nameHint: name,
    libraries: null,
    localCopies: true,
  });

  const libraryRows = useMemo(() => {
    if ((!libraryFirst && !remoteFirst) || ordered === null) return [];
    const present = new Set(ordered.map((stream) => stream.localPath ?? stream.sourceId));
    const added = new Set<string>();
    return extra.groups
      .filter((group) => (group.kind === "remote" || (libraryFirst && group.kind === "local")) && group.status === "loaded")
      .flatMap((group) => group.streams)
      .filter((stream) => {
        const key = stream.localPath ?? stream.sourceId;
        if (!stream.playable || present.has(key) || added.has(key)) return false;
        added.add(key);
        return true;
      });
  }, [libraryFirst, remoteFirst, ordered, extra.groups]);
  const mergeRows = (arranged: Stream[], sort: StreamOrder): Stream[] => {
    const ruleId = sortRuleId(sort);
    const merged = [...libraryRows, ...arranged];
    // A title opened from a Jellyfin/Emby one keeps the rows exactly as before #674; only a search
    // open ranks the library rows with every other source.
    if (remoteFirst) return merged;
    return ruleId && merged.some((stream) => stream.rules?.[ruleId])
      ? merged.sort((left, right) => compareRuleRank(left, right, ruleId))
      : merged;
  };
  const detailSources = useMemo(
    () => ordered === null ? null : mergeRows(ordered, resolvedSort),
    [libraryRows, ordered, resolvedSort, remoteFirst],
  );
  /** The first playable row the active rule accepts, then the first unverified row. */
  const firstPlayable = pickDefaultStream(
    detailSources ?? [],
    sortRuleId(resolvedSort),
    undefined,
    homeSort
      ? homeFallback((sort) => mergeRows(arrangeRows(sort) ?? [], sort), homeSort)
      : undefined,
  ) ?? null;
  // What this detail holds is the caller's business too: its chips, its saved position and the
  // episode after the one it plays all belong to the title read here.
  const playable = (detailSources ?? rows ?? []).some((stream) => stream.playable);
  const pending = rows === null || pendingProviders > 0 || localReading;
  // Nothing found while a provider did not answer is not an empty title: it says why and keeps the
  // retry. A version that can be played from anywhere makes the silent provider unimportant.
  const settling = pending || (extraOpen && extra.loading);
  const nothingFound = !settling && !playable && !seed?.playable
    && !extra.groups.some((group) => group.streams.some((stream) => stream.playable));
  const shownSourceError = sourceError || (nothingFound ? missedError : "");
  /** No episode will come: the metadata failed or lists none, so nothing is on its way. */
  const noEpisode = waitingEpisode && (Boolean(metaError) || (snapshot !== null && videos.length === 0));
  const latest = useRef({ snapshot, effective, pending, playable });
  latest.current = { snapshot, effective, pending, playable };
  const report = useRef(onRead);
  report.current = onRead;
  const episodeKey = `${effective.type}:${catalogueStreamId(effective)}`;
  useEffect(() => {
    const read = latest.current;
    report.current?.({ meta: read.snapshot, target: read.effective, pending: read.pending, playable: read.playable });
  }, [episodeKey, snapshot, rows, pending, playable]);

  // Continue watching plays once, the first time the rows are known: an addon that renames or
  // resizes the row it answered with must not leave the card that asked to play doing nothing.
  useEffect(() => {
    if (!target.resume || resumed.current) return;
    const key = target.resume.stableKey;
    const keyed = key ? ordered?.find((stream) => stream.playable && stream.stableKey === key) : undefined;
    // The resumed copy found among the local rows plays without waiting for the addons.
    if (rows === null && !keyed) return;
    // Offline, the source it was watched from will not come: the local copy is offered below,
    // one click away, since a downloaded file may be another cut.
    if (!keyed && offline) return;
    if (!keyed && pendingProviders > 0) return;
    resumed.current = true;
    const pick = keyed ?? firstPlayable;
    if (pick) onPlay(pick, latest.current.effective, false);
  }, [target.resume, rows, ordered, firstPlayable, pendingProviders, onPlay, offline]);
  const resumeKey = target.resume?.stableKey;
  // Only for the episode Continue watching opened: another one picked here has its own position.
  // Compared as episodes, not stream ids: the card names season and number, and the addon's own
  // video id the detail finds for them is a different string.
  const onOpening = !pickedEpisode || (opening !== null && (pickedEpisode.id != null && opening.id != null
    ? String(pickedEpisode.id) === String(opening.id)
    : pickedEpisode.season === opening.season && pickedEpisode.episode === opening.episode));
  const offlineResumeRow = offline && target.resume && !offlineResumeDone && onOpening
    && !(resumeKey && ordered?.some((stream) => stream.playable && stream.stableKey === resumeKey))
    ? ordered?.find((stream) => stream.playable && isLocalStream(stream)) : undefined;
  // The progress list may not hold the position yet; the card that asked to continue knows it.
  const resumeAt = resumePosition ?? target.resume?.position;
  const resumeFromLocal = (stream: Stream) => {
    resumed.current = true;
    setOfflineResumeDone(true);
    onPlay(stream, latest.current.effective, false, resumeAt);
  };

  // A listing's poster stands in when the title's own metadata has none that loads.
  const gallery = useMemo(() => {
    const own = catalogueGalleryImages(snapshot);
    const listed: GalleryImage[] = snapshot?.poster || !target.poster ? [] : [{ url: target.poster, label: galleryLabel("poster"), shape: "poster", kind: "poster" }];
    return mergeGallery(listed, own);
  }, [snapshot, target.poster]);
  // The metadata holds only the poster, backdrop and logo; the corner also counts the stills.
  const catalogueStills = useCatalogueStills({ type, id }, locale, Boolean(onGallery));
  const cornerGallery = useMemo(() => mergeGallery(gallery, catalogueStills), [gallery, catalogueStills]);
  const backdrops = useMemo(() => [snapshot?.background, snapshot?.poster, target.poster], [snapshot, target.poster]);
  const factText = snapshot
    ? [String(snapshot.releaseInfo ?? snapshot.year ?? ""), ...(snapshot.genres ?? []).slice(0, 3).map(genreLabel), runtimeLabel(snapshot.runtime, localeTag()) ?? ""]
      .map((value) => value.trim()).filter(Boolean).join(" · ")
    : "";
  const pieces = TitleExtraFacts({ extras: titleExtras.extras, language: locale, name });
  const scores = ratingsFrom(titleExtras.extras, snapshot);
  // The card view shows a frame and the synopsis only for an episode the viewer has seen or started
  // when spoilers are hidden, the same rule as the chosen-episode card.
  const spoilerFree = (video: (typeof videos)[number]) => !hideSpoilers
    || (video.id != null && Boolean(startedEpisodeIds?.has(String(video.id))))
    || episodeWatched(watched.answer, video.season, video.episode);
  const catalogueEpisodes = videos.map((video, index) => ({
    key: String(video.id ?? index),
    ...(video.season != null ? { season: video.season } : {}),
    ...(video.episode != null ? { episode: video.episode } : {}),
    ...(video.title || video.name ? { title: video.title || video.name } : {}),
    watched: type === "series" && episodeWatched(watched.answer, video.season, video.episode),
    ...(spoilerFree(video) && video.thumbnail ? { still: video.thumbnail } : {}),
    ...(spoilerFree(video) && video.overview && video.overview.trim() !== (video.title || video.name || "").trim() ? { overview: video.overview } : {}),
  }));
  const episodeIndex = episode ? videos.indexOf(episode) : -1;
  const selectedEpisode = episodeIndex >= 0 ? catalogueEpisodes[episodeIndex] : episode?.id == null ? undefined
    : catalogueEpisodes.find((candidate, index) => String(videos[index]?.id) === String(episode.id));
  const selectedKey = selectedEpisode?.key ?? (episode
    ? episode.id != null ? String(episode.id) : `catalogue:${episode.season ?? ""}:${episode.episode ?? ""}`
    : null);
  const bulkRequest = (scope: "season" | "series", season?: number): CatalogueBulkRequest => ({
    scope,
    ...(scope === "season" && season !== undefined ? { season } : {}),
    title: name,
    media: { id, metaType: type, ...detailArt(target, snapshot), gallery: galleryPayload(gallery) },
    episodes: videos.flatMap((video) => {
      const videoId = video.id == null ? "" : String(video.id).trim();
      return videoId ? [{
        id: videoId,
        ...(video.season != null ? { season: video.season } : {}),
        ...(video.episode != null ? { episode: video.episode } : {}),
        ...(video.title || video.name ? { title: video.title || video.name } : {}),
        ...(video.released ? { released: String(video.released) } : {}),
      }] : [];
    }),
  });
  const pickerEpisodes = episode && !selectedEpisode ? [{
    key: selectedKey!,
    ...(episode.season != null ? { season: episode.season } : {}),
    ...(episode.episode != null ? { episode: episode.episode } : {}),
    ...(episode.title || episode.name ? { title: episode.title || episode.name } : {}),
    watched: episodeWatched(watched.answer, episode.season, episode.episode),
  }, ...catalogueEpisodes] : catalogueEpisodes;
  const activeSeason = episodePickerSeason(pickerEpisodes, selectedKey, pickerSeason);
  const seasonRatings = useSeasonRatings(id, type === "series" ? activeSeason : null, !child && Boolean(titleExtras.extras));
  const seasonPosters = useMemo(() => new Map((titleExtras.extras?.seasons ?? []).flatMap((season) =>
    season.poster ? [[season.season, season.poster] as const] : [])), [titleExtras.extras?.seasons]);
  const ratingCandidates = useMemo(() => {
    if (!seasonRatings || type !== "series") return undefined;
    return videos.flatMap((video, index) => {
      if (video.season !== activeSeason || typeof video.episode !== "number") return [];
      const candidate: RatingCandidate = {
        key: String(video.id ?? index),
        episode: video.episode,
        ...(video.released ? { released: String(video.released) } : {}),
      };
      return [{ candidate, videoId: video.id == null ? null : String(video.id) }];
    });
  }, [seasonRatings, type, videos, activeSeason]);
  const episodeTexts = useMemo(() => seasonRatings && ratingCandidates
    ? matchSeasonTexts(ratingCandidates.map((row) => row.candidate), seasonRatings) : undefined, [seasonRatings, ratingCandidates]);
  const episodeRatings = useMemo(() => {
    if (!seasonRatings || !ratingCandidates) return undefined;
    const candidates = ratingCandidates;
    const matched = matchSeasonRatings(candidates.map((row) => row.candidate), seasonRatings);
    if (!hideSpoilers) return matched;
    const visible = new Map(matched);
    for (const { candidate, videoId } of candidates) {
      if (videoId === null || (!startedEpisodeIds?.has(videoId) && !episodeWatched(watched.answer, activeSeason, candidate.episode))) visible.delete(candidate.key);
    }
    return visible;
  }, [seasonRatings, ratingCandidates, hideSpoilers, startedEpisodeIds, activeSeason, watched.answer]);
  const shownEpisode = episode;
  const shownKey = shownEpisode ? selectedKey : null;
  const spoilerHidden = Boolean(hideSpoilers && shownEpisode
    && !(shownEpisode.id != null && startedEpisodeIds?.has(String(shownEpisode.id)))
    && !episodeWatched(watched.answer, shownEpisode.season, shownEpisode.episode));
  const shownRating = shownKey ? episodeRatings?.get(shownKey) : undefined;
  const shownText = shownKey ? episodeTexts?.get(shownKey) : undefined;
  const shownTitle = shownText?.title ?? (shownEpisode ? shownEpisode.title || shownEpisode.name : undefined);
  const shownOverview = shownText?.overview ?? shownEpisode?.overview;
  // Until the episode list has landed and the start episode is fixed, the card's room is held.
  const episodeCardPending = type === "series" && !shownEpisode && !metaError && (snapshot === null || (videos.length > 0 && !startHeld));
  const episodeCard = episodeCardPending ? <EpisodeCardPlaceholder/> : type === "series" && shownEpisode ? <EpisodeCard episode={{
    key: shownKey ?? "",
    ...(shownEpisode.season != null ? { season: shownEpisode.season } : {}),
    ...(shownEpisode.episode != null ? { episode: shownEpisode.episode } : {}),
    ...(shownTitle ? { title: shownTitle } : {}),
  }} {...(!spoilerHidden && shownEpisode.thumbnail ? { still: shownEpisode.thumbnail } : {})}
    {...(!spoilerHidden && shownOverview ? { overview: shownOverview } : {})}
    {...(shownRating ? { rating: new Intl.NumberFormat(locale, { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(shownRating.rating) } : {})}
    {...(progress && progress.duration > 0 && progress.position > 0 ? { remainingMinutes: (progress.duration - progress.position) / 60 } : {})}/> : undefined;
  // Failed metadata says so above, with its retry; an empty list here would claim there are no episodes.
  const episodePicker = type !== "series" || (metaError && !pickerEpisodes.length) ? undefined : <EpisodePicker
    episodes={episodeTexts?.size ? pickerEpisodes.map((row) => {
      const text = episodeTexts.get(row.key);
      return {
        ...row,
        ...(text?.title ? { title: text.title } : {}),
        ...(text?.overview && row.overview !== undefined ? { overview: text.overview } : {}),
      };
    }) : pickerEpisodes}
    cards
    selectedKey={selectedKey}
    onPick={(key) => {
      // The picker may lead with an episode the metadata does not list, so its positions are not the videos'.
      const index = catalogueEpisodes.findIndex((candidate) => candidate.key === key);
      if (index >= 0) setPickedEpisode(videos[index]!);
    }}
    loading={snapshot === null && !metaError}
    season={pickerSeason}
    onSeason={setPickerSeason}
    ratings={episodeRatings}
    seasonPosters={seasonPosters}
    {...(!child && snapshot !== null && videos.length > 0 && onBulkDownload ? {
      bulk: {
        onSeason: (season: number) => onBulkDownload(bulkRequest("season", season)),
        onSeries: () => onBulkDownload(bulkRequest("series")),
      },
    } : {})}
    {...(watched.answer?.enabled && watched.answer.type === "series" ? {
      watchedMenu: {
        onSeason: (season: number, nextWatched: boolean) => void markWatched({ scope: "season", season, watched: nextWatched }),
        onUpTo: (key: string) => {
          const row = pickerEpisodes.find((candidate) => candidate.key === key);
          if (typeof row?.season === "number" && typeof row.episode === "number") {
            void markWatched({ scope: "upTo", season: row.season, episode: row.episode, watched: true });
          }
        },
        onShow: (nextWatched: boolean) => void markWatched({ scope: "title", watched: nextWatched }),
      },
    } : {})}
  />;

  const overrideWatched = watched.answer?.enabled === true
    && (type === "movie" || (shownEpisode !== null
      && typeof shownEpisode.season === "number"
      && typeof shownEpisode.episode === "number"));
  const currentWatched = overrideWatched
    ? type === "movie"
      ? filmWatched(watched.answer)
      : episodeWatched(watched.answer, shownEpisode?.season, shownEpisode?.episode)
    : appWatched;
  const toggleWatched = overrideWatched ? async () => {
    const nextWatched = !currentWatched;
    const marked = type === "movie"
      ? await markWatched({ scope: "title", watched: nextWatched })
      : shownEpisode && typeof shownEpisode.season === "number" && typeof shownEpisode.episode === "number"
        ? await markWatched({ scope: "episode", season: shownEpisode.season, episode: shownEpisode.episode, watched: nextWatched })
        : false;
    // Seen means there is nothing left to resume; marking it unseen keeps the position.
    if (marked && nextWatched && progress && firstPlayable && onClearProgress) await onClearProgress(firstPlayable);
  } : appOnToggleWatched
    ? async () => {
      try {
        await appOnToggleWatched();
      } finally {
        reloadTitleStatus();
      }
    }
    : undefined;

  return <div className="catalogue-title-detail">
    {offlineResumeRow && <div className="offline-resume" role="status">
      <span>{t("detail.offlineResumeHint")}</span>
      <button type="button" className="primary" onClick={() => resumeFromLocal(offlineResumeRow)}>
        {t("detail.offlineResume", { time: clockTime(resumeAt ?? 0) })}
      </button>
    </div>}
    {watched.failed && <div className="remote-error" role="alert">{t("episodes.markFailed")}</div>}
    {metaError && <div className="remote-error" role="alert">
      <span>{metaError}</span>
      <button type="button" onClick={() => setMetaNonce((value) => value + 1)}>{t("home.retry")}</button>
    </div>}
    <LibraryTitleDetail
      identityKey={`${type}:${streamId}`}
      backdropKey={`${type}:${id}`}
      {...(resumeStableKey ? { resumeStableKey } : {})}
      title={name}
      {...(snapshot?.poster ?? target.poster ? { poster: snapshot?.poster ?? target.poster } : {})}
      backdrops={backdrops}
      gallery={cornerGallery}
      {...(onGallery ? { onGallery: (images: GalleryImage[]) => onGallery(images, effective) } : {})}
      {...(factText ? { facts: factText } : {})}
      originalLine={pieces.originalLine}
      age={pieces.ageBadge}
      ratings={<DetailRatings imdb={scores.imdb} tmdb={scores.tmdb} tmdbVotes={scores.tmdbVotes} rottenTomatoes={scores.rottenTomatoes} metacritic={scores.metacritic} letterboxd={scores.letterboxd} {...(scores.links ? { links: scores.links } : {})} {...(siteLinks ? { sites: siteLinks } : {})}/>}
      heroExtra={pieces.nextLine}
      people={titleExtras.extras?.people}
      trailer={trailer ?? trailerFromExtras(titleExtras.extras, locale)}
      onTrailer={onTrailer}
      secureMode={secureMode}
      extras={<TitleExtrasRows extras={titleExtras.extras} loading={titleExtras.loading} filmSeries={filmSeries} secureMode={secureMode} onTrailer={onTrailer} currentTitle={{ type, id }} {...(name ? { titleName: name } : {})}/>}
      {...(synopsisOf(snapshot?.description, titleExtras.extras) ? { description: synopsisOf(snapshot?.description, titleExtras.extras) } : {})}
      descriptionLoading={snapshot === null && !metaError}
      copyPending={copyPending}
      trailerPending={trailerPending}
      {...(chips ? { chips } : {})}
      {...(toggleFavorite ? { favorite: favorite ?? false, onToggleFavorite: toggleFavorite, favoriteDisabled, ...(favoriteAriaLabel ? { favoriteAriaLabel } : {}), ...(favoriteTitle ? { favoriteTitle } : {}) } : {})}
      {...(onAddToList ? { onAddToList } : {})}
      {...(type === "movie" || type === "series" ? { rated: { type, id } } : {})}
      titleStatus={titleStatus.answer}
      onTitleStatus={(status) => titleStatus.set(status, name)}
      sources={detailSources}
      keepOrder
      {...(addonPriority ? { addonPriority } : {})}
      defaultSources={firstPlayable ? [firstPlayable] : []}
      {...(seed ? { initialSource: seed } : {})}
      episodes={episodePicker}
      {...(episodeCard ? { episodeCard } : {})}
      {...(noEpisode ? { placeholder: false } : waitingEpisode || settling ? { placeholder: null } : {})}
      {...(waitingEpisode ? {} : { sourceGroups: { groups: showTorrents ? extra.groups : extra.groups.map((group) => ({ ...group, streams: group.streams.filter(offered) })), retry: extra.retry, renew: extra.renew, refind: extra.refind }, onOpenSources: () => setChooserOpen(true) })}
      nativeSourceLabel={t("sources.heading")}
      {...(preferredLanguage ? { preferredLanguage } : {})}
      inspect={(stream, signal) => api.inspect(stream, signal)}
      sourceProfiles={sourceProfiles}
      defaultSort={defaultSort}
      {...(homeSort ? { homeSort } : {})}
      {...(progress ? { progress } : {})}
      progressPending={props.progressPending ?? false}
      {...(onSourceChange ? { onSourceChange } : {})}
      {...(onClearProgress ? { onClearProgress } : {})}
      {...(toggleWatched ? { watched: currentWatched ?? false, onToggleWatched: () => void toggleWatched() } : {})}
      {...(overrideWatched ? { watchedLabel: t(currentWatched ? "mediaServer.markUnwatched" : "mediaServer.markWatched") }
        : appWatchedLabel ? { watchedLabel: appWatchedLabel } : {})}
      {...(shownSourceError ? { sourceError: shownSourceError } : {})}
      onRetry={() => setNonce((value) => value + 1)}
      onPlay={(stream, fromBeginning) => onPlay(stream, effective, fromBeginning ?? false)}
      {...(!child ? {
        onSaveToLibrary: (stream: Stream) => onSaveToLibrary(stream, effective),
        ...(catalogueSaveNamesTitle(effective) ? { onSaveElsewhere: (stream: Stream) => onSaveElsewhere(stream, effective) } : {}),
      } : {})}
      saveSupported={saveSupported}
      tvRequest={(stream) => tvRequest(stream, targetTitle(effective))}
      {...(!child ? { onDownloadToDevice: (stream: Stream) => onDownloadToDevice(stream, effective) } : {})}
    />
  </div>;
}

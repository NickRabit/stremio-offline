import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, describeError } from "./api";
import { AddToListDialog, type AddToListTitle } from "./AddToListDialog";
import { catalogueBulkRequest } from "./catalogue-bulk";
import { useChildMode } from "./child-mode";
import { DetailRatings, ratingsFrom, useCopyPending } from "./detail-copy";
import { bytes } from "./settings-ui";
import { genreLabel } from "./genres";
import { EpisodeCard } from "./EpisodePicker";
import { localeTag, t, useI18n } from "./i18n";
import { localEpisode } from "./LocalEpisodePicker";
import { runtimeLabel } from "./runtime-format";
import { LibraryTitleDetail } from "./LibraryTitleDetail";
import { namedTitle, tvRequest } from "./live-tv";
import { galleryPayload, gridArt } from "./meta";
import { orderSources, sourceIdentity } from "./library-detail-sources";
import { useLibrarySources } from "./library-sources";
import { episodeFacts, isOfTitle, useSeasonFacts, useSeasonPosters, type CatalogueEpisodes } from "./season-facts";
import { sourceProgressOwner, versionSavedRow } from "./source-progress";
import { TitleChips } from "./TitleChips";
import { FollowChip } from "./title-follow";
import { catalogueGalleryImages, localGalleryImage, mergeGallery, posterAndWide, type GalleryImage } from "./gallery-images";
import { canQueue, isLocalStream, type StreamOrder } from "./streams";
import { useCatalogueStills, useTitleEnrichment, type CatalogueRef } from "./title-enrichment";
import { synopsisOf, TitleExtraFacts, TitleExtrasRows, trailerFromExtras } from "./TitleExtras";
import { useTitleExtras } from "./title-extras";
import { useFilmSeries } from "./film-series";
import { genericProgressKey } from "./native-addon-sources";
import { playbackIdentity } from "./playback-identity";
import { episodeWatched, filmWatched, useWatchedTitle } from "./watch-history";
import { titleActions, type FavoriteAction, type StatusControl } from "./title-actions";
import { useTitleStatus } from "./title-status";
import { devicePath, inDevice, serverPath, withDeviceCopies, withoutServer } from "./device-library";
import { isHere, stillHere, useHere, type PocketTarget } from "./pocket";
import type { CatalogueDetailTarget } from "./CatalogueTitleDetail";
import type { LibraryDeleteTarget } from "./library-delete";
import type { BrowseFile, BrowseFolder, CatalogueBulkRequest, IdentityPreview, SourceProfile, Stream, Trailer, Video } from "./types";

export type LocalDetailItem = ({ kind: "folder" } & BrowseFolder) | ({ kind: "file" } & BrowseFile);

/** A row a library detail offers beside its own files: an addon answer or a copy another media
 *  server holds, with everything its own playback and saves need captured at the click. */
export interface AlternativePlay {
  stream: Stream;
  title: string;
  poster?: string;
  /** The catalogue key an addon answer plays and records under; absent for another library's copy. */
  catalogue: CatalogueRef | null;
  media: Record<string, unknown>;
  kind: "movie" | "series";
  fromBeginning?: boolean;
  /** The bulk-route target the arrow opens the rules dialog with, when the title is named exactly. */
  catalogueDetail?: CatalogueDetailTarget;
  /** The viewer asked to name the destination themselves instead of taking the source's own rule,
   *  which is what the second half of the save button does. */
  choose?: boolean;
}

interface Props {
  item: LocalDetailItem;
  favorite: boolean;
  progress?: { position: number; duration: number };
  progressRevision?: number;
  onToggleFavorite: (favorite: boolean) => void | Promise<unknown>;
  /** The star of a title in this device is the title's own; a file nobody knows the title of has none here. */
  deviceFavorite?: (title: { type: string; id: string; name: string; poster?: string }) => FavoriteAction;
  /** Forgets one file's saved position; true once the owner's write and refresh succeeded. */
  onResetProgress: (path: string) => Promise<boolean>;
  /** Marks the row on screen as seen, or takes that back. Only the caller knows where a file's own
   *  position is written, so it is handed the path the viewer has chosen. */
  onToggleWatched?: (path: string, options?: { seen?: boolean }) => void | Promise<void>;
  watchState?: { watched: boolean; onToggle: () => Promise<void> };
  /** The path of the series an episode is opened under. */
  ratedSeries?: string;
  /** The status of that series, where the caller keeps it; a file on its own reads its own. */
  titleStatus?: StatusControl;
  /** Plays one of this library's own files. The identity the detail already resolved travels with
   *  it, so the player can offer the title's other sources without resolving it a second time. */
  onPlay: (stream: Stream, fromBeginning: boolean | undefined, catalogue: CatalogueRef | null) => void;
  onOpenFolder?: () => void;
  /** Tells the library which title this is; absent where the account may not. */
  onIdentify?: () => void;
  /** What of the title may be deleted, with the version on the screen among it. */
  deleteTargets?: (shown: string | undefined) => LibraryDeleteTarget[];
  onDelete?: (targets: LibraryDeleteTarget[]) => void;
  /** A delete waits in a queue, so the title is still here for a while after it was asked for. */
  isDeleting?: (path: string) => boolean;
  /** The reader's interface language, so the catalogue is asked in it. */
  uiLanguage: string;
  /** Secure Mode, which decides how the trailer chip behaves. */
  secureMode: boolean;
  /** The app owns the trailer overlay; the chip only asks for it. */
  onTrailer: (trailer: Trailer) => void;
  /** Opens the app's gallery overlay; a path asks it to merge the stored pictures in first. */
  onGallery?: (images: GalleryImage[], path: string, ref?: CatalogueRef | null) => void;
  /** The account the extra sources are read for, so another account's answers are never kept. */
  accountScope?: string;
  /** Starts an addon or another library's copy, which the library's own player cannot hold. */
  onPlayAlternative?: (request: AlternativePlay) => void;
  /** Saves the selected row to the device at the keyboard; the parent owns the transfer, fetching
   *  its own file from its path and handing an addon answer to the server. */
  onDownloadToDevice?: (stream: Stream) => void;
  /** Queues an addon or another library's copy; a row of this library's own files is never
   *  offered a second copy of itself. */
  onSaveAlternative?: (request: AlternativePlay) => void;
  /** The viewer's audio language, which the chooser's legacy fallback order prefers. */
  preferredLanguage?: string;
  onBulkDownload?: (request: CatalogueBulkRequest) => void;
  /** Whether a debrid token is configured, so a torrent row may be offered a copy at all. */
  realDebridConfigured?: boolean;
  sourceProfiles?: SourceProfile[] | null;
  defaultSort?: string;
  homeSort?: StreamOrder;
  /** The show's episode list, drawn with what the catalogue knows about its episodes: null until
   *  that is read, and for a show nothing identifies. */
  episodes?: ReactNode | ((catalogue: CatalogueEpisodes | null) => ReactNode);
  hideSpoilers?: boolean;
  /** The poster of the show's own folder, for when the catalogue has none. */
  seriesPoster?: string;
  /** The show's own folder, when this file is one episode of a series opened as a whole. */
  seriesKey?: string;
}

/** The local counterpart of a remote title's detail: it discovers the exact file and, when the
 *  file or its folder is bound to a title, the other copies of that same title, then hands them to
 *  the shared shell. The catalogue hero, the synopsis and the source picker are the ones a remote
 *  library uses. */
const COPIES_WAIT_MS = 2_500;
/** The show each opened series folder was bound to, so its next episode's hero is ready at once. */
const knownSeries = new Map<string, CatalogueRef>();
/** A show may have been identified as another one. */
export const forgetKnownSeries = () => knownSeries.clear();
const NO_VIDEOS: Video[] = [];

/** The opened file keeps its own handle and takes everything the listing read about it: the
 *  handle's answer says nothing about picture, sound, languages or the rules. */
function withListedFacts(opened: Stream, listed: Stream): Stream {
  const { sourceId: _sourceId, subtitles: _subtitles, stableKey: _stableKey, behaviorHints: _hints, ...facts } = listed;
  return { ...opened, ...facts };
}

export function LocalLibraryDetail({ item, favorite, deviceFavorite, progress, progressRevision = 0, onToggleFavorite, onResetProgress, onToggleWatched, watchState, ratedSeries, titleStatus, onPlay, onOpenFolder, onIdentify, deleteTargets, onDelete, isDeleting, uiLanguage, secureMode, onTrailer, onGallery, accountScope = "", onPlayAlternative, onSaveAlternative, onDownloadToDevice: downloadToDevice, preferredLanguage, onBulkDownload, realDebridConfigured = false, sourceProfiles = null, defaultSort, homeSort, episodes, seriesPoster, seriesKey, hideSpoilers }: Props) {
  useI18n();
  const { child, pocket } = useChildMode();
  const [listed, setSources] = useState<Stream[] | null>(null);
  // What the device has now, once it changed under the open page: the list above may still be on its way.
  const [deviceRows, setDeviceRows] = useState<Stream[] | null>(null);
  const here = useHere();
  const hereRead = useRef(here);
  const sources = useMemo(() => {
    const rows = listed && deviceRows ? withDeviceCopies(listed, deviceRows) : listed;
    return rows?.every(stillHere) === false ? rows.filter(stillHere) : rows;
  }, [listed, deviceRows, here]);
  const [error, setError] = useState("");
  const [nonce, setNonce] = useState(0);
  const [identity, setIdentity] = useState<IdentityPreview | null>(null);
  const [chooserOpen, setChooserOpen] = useState(false);
  const [addToListOpen, setAddToListOpen] = useState(false);
  const [failedPoster, setFailedPoster] = useState<string>();
  const [selected, setSelected] = useState<Stream | null>(null);
  /** The source list the detail has already reported a selection for. A null report only counts
   *  once that list is the one on screen, so a list still loading is not a refusal. */
  /** The file shown before its other copies came; they must not take the selection from it. */
  const [shownFirst, setShownFirst] = useState<Stream | null>(null);
  const [decidedSources, setDecidedSources] = useState<Stream[] | null>(null);
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;
  const [saved, setSaved] = useState<{ sourceKey: string; position: number; duration: number } | null>(null);
  /** The source the title's stored position names, as the read of it answered. */
  const [resumeStableKey, setResumeStableKey] = useState<string | undefined>(undefined);
  const epoch = useRef(0);
  const progressEpoch = useRef(0);
  const isFile = item.kind === "file";
  // A film's own file or its folder, or one numbered episode file opened on its own: the server
  // resolves the path to the title it is bound to, or an episode to its folder's own series, and
  // answers "no history" for an unbound film, so only a title with history gets the toggle.
  const standaloneFilm = episodes === undefined && !(isFile && item.season != null);
  const looseEpisode = isFile && episodes === undefined && typeof item.season === "number" && typeof item.episode === "number"
    ? { season: item.season, episode: item.episode }
    : null;
  const ownKind = standaloneFilm ? "movie" : looseEpisode ? "series" : null;
  const fileWatched = useWatchedTitle(ownKind ?? "movie", ownKind ? `local:${item.path}` : undefined, ownKind !== null && !watchState);
  // The server keeps the account's words about a title; a path in this device means nothing to it.
  const onServer = (path: string): string | undefined => !inDevice(path) ? `local:${path}`
    : boundRef(identity)?.id ?? (identity ? `local:${serverPath(path)}` : undefined);
  const ownId = onServer(item.path);
  const fileTitleStatus = useTitleStatus(ownKind ?? "movie", ownKind ? ownId : undefined, ownKind !== null && !watchState);
  const reloadFileTitleStatus = fileTitleStatus.reload;
  const reloadTitleStatus = titleStatus?.reload ?? reloadFileTitleStatus;
  const selectedKey = selected ? sourceIdentity(selected) : null;
  const currentSelection = useRef(selectedKey);
  currentSelection.current = selectedKey;
  // The identity the source resolution already found: the film, or the exact episode of its show.
  // Nothing is asked about a title without one, and a loose number never stands in for a season.
  // Another episode of the same show keeps the show's title in hand while its own file is read,
  // so the series lines above never blank out between two episodes.
  const remembered = identity === null && seriesKey ? knownSeries.get(seriesKey) : undefined;
  const bound = boundRef(identity) ?? (remembered && isOfTitle(item, remembered.id) ? remembered : null);
  useEffect(() => {
    const own = boundRef(identity);
    if (seriesKey && own?.type === "series") knownSeries.set(seriesKey, own);
  }, [seriesKey, identity]);
  const catalogueStills = useCatalogueStills(bound, uiLanguage, Boolean(onGallery));
  const [stored, setStored] = useState<{ path: string; images: GalleryImage[] }>({ path: "", images: [] });
  const galleryWanted = Boolean(onGallery);
  useEffect(() => {
    if (!galleryWanted) return;
    let live = true;
    api.libraryGallery(item.path)
      .then((answer) => { if (live) setStored({ path: item.path, images: answer.images.map(localGalleryImage) }); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [item.path, galleryWanted]);
  const storedGallery = stored.path === item.path ? stored.images : undefined;
  const catalogue = identity ? sourceRef(identity, item) : null;
  const pocketTarget = (stream: Stream): PocketTarget | undefined => {
    if (stream.localPath) return { path: stream.localPath };
    if (!bound) return undefined;
    const season = isFile ? item.season ?? identity?.parsed?.season : identity?.parsed?.season;
    const episode = isFile ? item.episode ?? identity?.parsed?.episode : identity?.parsed?.episode;
    return {
      type: bound.type,
      id: bound.id,
      ...(bound.type === "series" && season !== undefined ? { season } : {}),
      ...(bound.type === "series" && episode !== undefined ? { episode } : {}),
    };
  };
  const folderSource = !isFile && sources?.length
    ? orderSources(sources.filter((stream) => stream.localPath?.startsWith(`${item.path}/`)))[0]
    : undefined;
  // Where the selected row's own saved position lives: the file the viewer clicked, the copy's own
  // remote item, or the exact catalogue key of the addon answer. Nothing is guessed from the row
  // the detail was opened on.
  const owner = selected ? sourceProgressOwner(selected, catalogue) : null;
  const ownerKey = owner?.key ?? null;
  // The title's own key, the one a non-file version writes. It is what names the version to open
  // on when the rule has refused every row this library holds, so nothing is selected to read.
  const catalogueKey = catalogue ? genericProgressKey(catalogue) : null;
  const selectionSettled = sources !== null && decidedSources === sources;
  const readTitle = selectionSettled && !selected && catalogueKey !== null;
  // A stored version that is not one of this library's own rows lives in another group. Those
  // groups are read without opening the chooser, and only then: a title with no resume record
  // never asks an addon or a media server merely because its detail opened.
  const resumeElsewhere = Boolean(resumeStableKey && sources !== null && !sources.some((stream) => stream.stableKey === resumeStableKey));
  const extra = useLibrarySources({
    scope: `${accountScope}\u0000${item.path}`,
    open: !child && (chooserOpen || resumeElsewhere),
    catalogue: child ? null : catalogue,
    ...(identity?.bound?.type === "series" ? { nameHint: identity.bound.name } : {}),
    libraries: null,
    localCopies: false,
  });

  useEffect(() => {
    const controller = new AbortController();
    const mine = ++epoch.current;
    const live = () => mine === epoch.current && !controller.signal.aborted;
    setSources(null);
    hereRead.current = here;
    setDeviceRows(null);
    setError("");
    setIdentity(null);
    setShownFirst(null);
    let enough: number | undefined;
    const run = async () => {
      try {
        if (isFile) {
          // The clicked file is the one authoritative source; extra copies are a bonus, and a
          // failed lookup must never hide a file that plays.
          let direct: Stream | null = null;
          let failure: unknown;
          try {
            const source = await api.librarySource(item.path, controller.signal);
            direct = { ...source, localPath: item.path, behaviorHints: { ...source.behaviorHints, videoSize: item.size } };
          } catch (value) { failure = value; }
          if (!live()) return;
          // The other copies are worth a short wait, or the choice of a version would jump under
          // the viewer; a lookup that hangs must not keep a file that is ready from playing.
          const known = direct;
          if (known) enough = window.setTimeout(() => { if (live()) { setSources([known]); setShownFirst(known); } }, COPIES_WAIT_MS);
          let copies: Stream[] = [];
          try {
            // The copy in this device needs no server, not even for its name.
            if (isHere(item.path)) copies = [{ ...await api.librarySource(devicePath(item.path), controller.signal), localPath: devicePath(item.path) }];
            const preview = await api.libraryIdentity(item.path, controller.signal);
            if (!live()) return;
            setIdentity(preview);
            const id = preview.bound ? episodeId(preview, item) : null;
            if (id) copies = await api.localStreams(preview.bound!.type, id, controller.signal);
          } catch { /* the extra copies are best effort; the exact file still plays */ }
          window.clearTimeout(enough);
          if (!live()) return;
          const byPath = new Map<string, Stream>();
          if (direct) byPath.set(item.path, direct);
          for (const copy of copies) {
            if (!copy.localPath) continue;
            const existing = byPath.get(copy.localPath);
            byPath.set(copy.localPath, existing ? withListedFacts(existing, copy) : copy);
          }
          const merged = [...byPath.values()];
          if (!merged.length) { setError(describeError(failure)); setSources([]); return; }
          setSources(merged);
          return;
        }
        // A matched movie folder stands for one title, so its copies are that title's versions and
        // a failure here is a real one: a single guessed file must never be passed off as them.
        const preview = await api.libraryIdentity(item.path, controller.signal);
        if (!live()) return;
        setIdentity(preview);
        if (!preview.bound || preview.bound.type !== "movie") { setSources([]); return; }
        const copies = await api.localStreams("movie", preview.bound.id, controller.signal);
        if (!live()) return;
        setSources(copies);
      } catch (value) {
        if (!live()) return;
        setError(describeError(value));
        setSources([]);
      }
    };
    void run();
    return () => { window.clearTimeout(enough); controller.abort(); if (epoch.current === mine) epoch.current += 1; };
  }, [item.path, nonce]);
  // Read again after a film came or went, and once more when the title gets its name.
  useEffect(() => {
    if (hereRead.current === here || inDevice(item.path)) return;
    let live = true;
    const bound = identity?.bound;
    const id = !identity || !bound ? null : item.kind === "file" ? episodeId(identity, item) : bound.type === "movie" ? bound.id : null;
    const own = async (): Promise<Stream[]> => isHere(item.path) ? [{ ...await api.librarySource(devicePath(item.path)), localPath: devicePath(item.path) }] : [];
    void (id ? api.deviceStreams(bound!.type, id) : own().catch(() => []))
      .then((found) => { if (live) setDeviceRows(found); });
    return () => { live = false; };
  }, [here, item.path, identity]);

  const selectedPath = owner?.kind === "file" ? owner.path : undefined;
  const selectedRemote = owner?.kind === "remote" ? owner.item : null;
  const ownerRemote = owner?.kind === "catalogue" ? owner.remote : owner?.kind === "remote" ? owner.item : undefined;
  const ownWatched = (): boolean => ownKind === "movie"
    ? filmWatched(fileWatched.answer)
    : looseEpisode ? episodeWatched(fileWatched.answer, looseEpisode.season, looseEpisode.episode) : false;
  const ownAnswer = fileWatched.answer;
  const ownWatchState = ownAnswer?.enabled && ownAnswer.type === ownKind
    ? {
      watched: ownWatched(),
      onToggle: async () => {
        try {
          const next = !ownWatched();
          const marked = ownKind === "movie"
            ? await fileWatched.mark({ scope: "title", watched: next })
            : looseEpisode
              ? await fileWatched.mark({ scope: "episode", ...looseEpisode, watched: next, episodes: [looseEpisode] })
              : false;
          // Seen means nothing left to resume: the position goes, the show's pointer stays where the
          // mark put it, and the caller reloads its listing either way.
          if (marked && next && selectedPath && onToggleWatched) {
            const key = currentSelection.current;
            await onToggleWatched(selectedPath, { seen: true });
            if (key && currentSelection.current === key) {
              progressEpoch.current += 1;
              setSaved({ sourceKey: key, position: 0, duration: 0 });
            }
          }
        } finally {
          reloadTitleStatus();
        }
      },
    }
    : undefined;
  const effectiveWatchState = watchState ?? ownWatchState;
  // Until the history has answered, the position-only action must not stand in for it.
  const ownPending = ownKind !== null && !watchState && fileWatched.answer === null;
  const reloadOwnWatched = fileWatched.reload;
  const watchedRevision = useRef(progressRevision);
  useEffect(() => {
    if (watchedRevision.current === progressRevision) return;
    watchedRevision.current = progressRevision;
    reloadOwnWatched();
    reloadFileTitleStatus();
  }, [progressRevision, reloadOwnWatched, reloadFileTitleStatus]);

  // The selected version's saved position: the clicked file's value stands in at once, then the
  // authoritative read replaces it. The viewer's own file reads its own key; every other version
  // reads the title's, falling back to the version's own remote state, where a media server kept
  // the position before the title held it. A failed read keeps only what already belonged to this
  // same version, so nothing of another one can flash over it. With no row selected, the title's
  // own key is the record a non-file version wrote, and its stableKey is the version to open on.
  useEffect(() => {
    if (selected && selectedKey && ownerKey && owner) {
      const controller = new AbortController();
      const mine = ++progressEpoch.current;
      const live = () => mine === progressEpoch.current && !controller.signal.aborted;
      const initial = isFile && selectedPath === item.path && progress && progress.position > 0
        ? { sourceKey: selectedKey, position: progress.position, duration: progress.duration }
        : null;
      setSaved(initial);
      void versionSavedRow(owner.kind === "remote" ? undefined : owner.progressKey, ownerRemote, controller.signal)
        .then((entry) => {
          if (!live()) return;
          const own = entry && entry.position > 0 ? entry : { position: 0, duration: 0 };
          setSaved({ sourceKey: selectedKey, position: own.position, duration: own.duration });
          // The record the row was read through names the source it was played from, which the
          // detail uses to open on that source rather than on its own default.
          setResumeStableKey(entry?.stableKey);
        })
        .catch(() => undefined);
      return () => { controller.abort(); if (progressEpoch.current === mine) progressEpoch.current += 1; };
    }
    if (!readTitle || !catalogueKey) { setSaved(null); setResumeStableKey(undefined); return; }
    const controller = new AbortController();
    const mine = ++progressEpoch.current;
    const live = () => mine === progressEpoch.current && !controller.signal.aborted;
    setSaved(null);
    void versionSavedRow(catalogueKey, undefined, controller.signal)
      .then((entry) => {
        if (!live()) return;
        setResumeStableKey(entry?.stableKey);
      })
      .catch(() => undefined);
    return () => { controller.abort(); if (progressEpoch.current === mine) progressEpoch.current += 1; };
  }, [ownerKey, owner?.kind, selectedPath, selectedRemote?.libraryId, selectedRemote?.itemId, selectedRemote?.mediaSourceId, selectedKey, progressRevision, readTitle, catalogueKey]);

  const clearSelectedProgress = async (stream: Stream): Promise<boolean> => {
    const key = sourceIdentity(stream);
    const own = sourceProgressOwner(stream, catalogue);
    let done = false;
    if (own?.kind === "file") done = await onResetProgress(own.path);
    else if (own?.kind === "remote") {
      try { await api.saveRemoteState(own.item.libraryId, own.item.itemId, { position: 0, duration: 0, mediaSourceId: own.item.mediaSourceId, final: true }); done = true; }
      catch { done = false; }
    } else if (own?.kind === "catalogue") {
      try {
        await api.forgetProgress(own.progressKey);
        // The version's own row goes with the title's: the read falls back to it, and it would hand
        // the dropped position straight back.
        if (own.remote) await api.saveRemoteState(own.remote.libraryId, own.remote.itemId, { position: 0, duration: 0, mediaSourceId: own.remote.mediaSourceId, final: true });
        done = true;
      } catch { done = false; }
    }
    if (done && currentSelection.current === key) {
      progressEpoch.current += 1;
      setSaved({ sourceKey: key, position: 0, duration: 0 });
    }
    return done;
  };

  // The catalogue identity the source resolution already found: the series of an episode, or the
  // film itself. Its metadata supplies a backdrop and never replaces the file's own synopsis.
  const enrichment = useTitleEnrichment({ kind: "local", path: item.path }, bound, uiLanguage);
  const titleExtras = useTitleExtras(bound?.type, bound?.id);
  const filmSeries = useFilmSeries(bound?.type, bound?.id);
  // The binding and the title's extras arrive one after the other; the lines under the title wait
  // for both, never longer than the shared wait.
  const copyPending = useCopyPending(item.path, bound === null && identity === null || titleExtras.loading);
  const trailerPending = useCopyPending(item.path, bound === null && identity === null || titleExtras.loading);
  const episode = isFile && item.season != null;
  const title = episode
    ? item.series?.name || (identity?.bound?.type === "series" ? identity.bound.name : "") || item.catalogName || item.label
    : item.catalogName || (isFile ? item.label : item.name);
  /** The subject an alternative row is saved under: the identity the file already carries, never
   *  the file's own path. */
  const alternativeMedia = (): Record<string, unknown> => {
    const bound = identity?.bound;
    if (!bound) return {};
    if (bound.type === "movie") return { kind: "movie", title: bound.name ?? title, id: bound.id, metaType: "movie" };
    const season = isFile ? item.season ?? identity?.parsed?.season ?? bound.season : identity?.parsed?.season ?? bound.season;
    const episode = isFile ? item.episode ?? identity?.parsed?.episode ?? bound.episode : identity?.parsed?.episode ?? bound.episode;
    return {
      kind: "episode", title: bound.name ?? title,
      ...(typeof season === "number" ? { season } : {}), ...(typeof episode === "number" ? { episode } : {}),
      episodeTitle: title, ...(catalogue ? { id: bound.id, metaType: "series" } : {}),
    };
  };
  const catalogueDownloadDetail = (): CatalogueDetailTarget | null => {
    const bound = identity?.bound;
    if (!bound) return null;
    const name = bound.name ?? title;
    if (bound.type === "movie") {
      return { type: "movie", id: bound.id, name, ...(item.poster ? { poster: item.poster } : {}) };
    }
    if (bound.type !== "series") return null;
    const season = isFile ? item.season ?? identity?.parsed?.season ?? bound.season : identity?.parsed?.season ?? bound.season;
    const episode = isFile ? item.episode ?? identity?.parsed?.episode ?? bound.episode : identity?.parsed?.episode ?? bound.episode;
    if (typeof season !== "number" || !Number.isInteger(season) || season < 0) return null;
    if (typeof episode !== "number" || !Number.isInteger(episode) || episode < 1) return null;
    return {
      type: "series", id: bound.id, name, season, episode, videoId: `${bound.id}:${season}:${episode}`, episodeTitle: title,
      ...(item.poster ? { poster: item.poster } : {}),
    };
  };
  // Opened as a show with its episode picker, the title is the series, as in the catalogue.
  const chips = <TitleChips kind={t(episodes ? "catalog.oneSeries" : episode ? "episodes.one" : "catalog.oneMovie")} onTrailer={onTrailer} secureMode={secureMode}
    trailing={bound && <FollowChip title={{ type: bound.type, id: bound.id, name: identity?.bound?.name || title,
      // The file's own picture may be a frame of one episode, so a follow keeps the show's.
      ...(enrichment.meta?.poster ? { poster: enrichment.meta.poster } : {}),
      ...(enrichment.meta?.videos ? { videos: enrichment.meta.videos } : {}) }}/>}/>;
  // One facts line on every detail: year, genres, runtime. The size is the version's, in the source box.
  const facts = [enrichment.meta?.releaseInfo?.trim() || item.year, ...(enrichment.meta?.genres ?? []).slice(0, 3).map(genreLabel),
    runtimeLabel(enrichment.meta?.runtime, localeTag())].filter(Boolean).join(" · ");
  // A show's episode keeps the show's synopsis and picture above; the episode's own go to its card.
  const seriesSynopsis = synopsisOf(enrichment.meta?.description, titleExtras.extras);
  const description = episode && episodes ? seriesSynopsis : synopsisOf(item.description, titleExtras.extras);
  // The season read whole, so the numbers match even where the library holds only a part of it.
  const catalogueVideos = enrichment.meta?.videos ?? NO_VIDEOS;
  const seasonFactsWanted = (!child || pocket === true) && Boolean(episodes) && bound?.type === "series" && Boolean(titleExtras.extras);
  const seasonFacts = useSeasonFacts(bound?.id, catalogueVideos, episode ? item.season : null, seasonFactsWanted);
  const seasonPosters = useSeasonPosters(titleExtras.extras);
  const catalogueBulk = onBulkDownload && !child && episodes !== undefined && bound?.type === "series"
    && catalogueVideos.some((video) => {
      const id = video.id == null ? "" : String(video.id).trim();
      return Boolean(id) && typeof video.season === "number" && typeof video.episode === "number";
    })
    ? (() => {
      const bulkTitle = identity?.bound?.name || title;
      const media = {
        id: bound.id, metaType: "series", ...gridArt(enrichment.meta, enrichment.meta),
        gallery: galleryPayload(catalogueGalleryImages(enrichment.meta)),
      };
      const request = (scope: "season" | "series", season?: number) => catalogueBulkRequest({
        scope, ...(scope === "season" && season !== undefined ? { season } : {}),
        title: bulkTitle, media, videos: catalogueVideos,
      });
      return {
        onSeason: (season: number) => onBulkDownload(request("season", season)),
        onSeries: () => onBulkDownload(request("series")),
      };
    })()
    : undefined;
  const catalogueEpisodes = bound?.type === "series"
    ? {
      id: bound.id, videos: catalogueVideos, facts: seasonFactsWanted,
      ...(catalogueBulk ? { bulk: catalogueBulk } : {}),
      chosen: { season: episode ? item.season : null, facts: seasonFacts }, seasonPosters,
    } : null;
  const chosenEpisodeSpoilersVisible = hideSpoilers !== true
    || watchState?.watched === true
    || (isFile && (item.progress?.position ?? 0) > 0);
  const said = episode && episodes ? localEpisode(item, episodeFacts(catalogueVideos, seasonFacts, item.season, item.episode), chosenEpisodeSpoilersVisible) : null;
  const episodeCard = episode && said ? <EpisodeCard episode={{
    key: item.path,
    ...(item.season != null ? { season: item.season } : {}),
    ...(item.episode != null ? { episode: item.episode } : {}),
    title: said.title,
  }} {...(said.still ? { still: said.still } : {})}
    {...(said.spareStill ? { spareStill: said.spareStill } : {})}
    {...(said.overview && said.overview !== seriesSynopsis ? { overview: said.overview } : {})}
    {...(said.rating ? { rating: new Intl.NumberFormat(localeTag(), { minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(said.rating.rating) } : {})}
    {...(saved && saved.duration > 0 && saved.position > 0 ? { remainingMinutes: (saved.duration - saved.position) / 60 } : {})}/> : undefined;
  const pieces = TitleExtraFacts({ extras: titleExtras.extras, language: uiLanguage, name: title });
  const scores = ratingsFrom(titleExtras.extras, enrichment.meta);
  // Prefer full-resolution backdrops; unmatched files can still use their existing preview.
  // An episode's own picture is a frame of it; the poster beside a show's title is the show's, and
  // the frame stands in only where it gives nothing away.
  const ownFrame = chosenEpisodeSpoilersVisible ? item.poster : undefined;
  const cataloguePoster = enrichment.meta?.poster;
  const poster = !episode ? item.poster
    : (cataloguePoster !== failedPoster ? cataloguePoster : undefined) ?? seriesPoster ?? ownFrame ?? cataloguePoster;
  const backdrops = episode && episodes ? [enrichment.meta?.background, ownFrame] : [enrichment.meta?.background, item.wide, item.poster];
  // The corner counts what the opened gallery shows: the file's own artwork, the catalogue's
  // pictures and stills, and the pictures saved with the download.
  const framesHidden = episode && !chosenEpisodeSpoilersVisible;
  const pictures = mergeGallery(posterAndWide(poster, framesHidden ? undefined : item.wide), catalogueGalleryImages(enrichment.meta), storedGallery, catalogueStills);
  // The first picture is drawn on the page itself, so it must not be a still of an unseen episode.
  const gallery = framesHidden && pictures[0]?.kind === "still" ? pictures.filter((image) => image.kind !== "still") : pictures;
  const listTitle: AddToListTitle | null = !child && bound ? {
    type: bound.type,
    id: bound.id,
    name: identity?.bound?.name || title,
    ...(item.year ? { year: item.year } : {}),
    ...(poster ?? enrichment.meta?.poster ? { poster: poster ?? enrichment.meta?.poster } : {}),
    origin: { kind: "local" },
  } : null;

  const actions = titleActions({
    // A file of an opened show may have no number and still stands for the show here.
    child, name: (titleStatus && isFile && item.series?.name) || title,
    // Without a server neither a star nor a rating has where to be kept.
    favorite: withoutServer() ? "not-offered"
      : !inDevice(item.path) ? { on: favorite, toggle: onToggleFavorite }
      : !deviceFavorite ? "not-offered"
      : !bound ? "unknown-title"
      : deviceFavorite({ ...bound, name: identity?.bound?.name || (titleStatus && item.kind === "file" && item.series?.name) || title, ...(enrichment.meta?.poster ? { poster: enrichment.meta.poster } : {}) }),
    openLists: listTitle ? () => setAddToListOpen(true) : "unknown-title",
    rated: withoutServer() ? "not-offered" : ratedSeries && onServer(ratedSeries) ? { type: "series", id: onServer(ratedSeries)! }
      : ownId && (ownKind === "series" || (ownKind && bound)) ? { type: ownKind, id: ownId } : "unknown-title",
    status: titleStatus ?? (ownKind ? fileTitleStatus : "unknown-title"),
  });

  const removable = onDelete ? deleteTargets?.(selected?.localPath) ?? [] : [];
  const deleting = removable.length > 0 && isDeleting?.(removable[0]!.path) === true;

  return <>{fileWatched.failed && <div className="remote-error" role="alert">{t("episodes.markFailed")}</div>}
  <div className="library-local-detail" data-path={item.path} tabIndex={-1}><LibraryTitleDetail
    identityKey={item.path}
    {...(episode && episodes ? { backdropKey: `local-series:${seriesKey ?? item.series?.name ?? title}` } : {})}
    inspect={(stream, signal) => api.inspect(stream, signal)}
    preferLocalCopy
    title={title}
    poster={poster}
    onPosterFailed={(url) => { if (url === cataloguePoster) setFailedPoster(url); }}
    backdrops={backdrops}
    gallery={gallery}
    {...(onGallery ? { onGallery: (images) => onGallery(images, item.path, bound) } : {})}
    {...(facts ? { facts } : {})}
    originalLine={pieces.originalLine}
    age={pieces.ageBadge}
      ratings={<DetailRatings imdb={scores.imdb} tmdb={scores.tmdb} tmdbVotes={scores.tmdbVotes} rottenTomatoes={scores.rottenTomatoes} metacritic={scores.metacritic} letterboxd={scores.letterboxd} {...(scores.links ? { links: scores.links } : {})} sites={enrichment.links ?? []}/>}
    heroExtra={pieces.nextLine}
    {...((!child || pocket) && titleExtras.extras?.people ? { people: titleExtras.extras.people } : {})}
    {...(!child ? { trailer: enrichment.trailer ?? trailerFromExtras(titleExtras.extras, uiLanguage), onTrailer } : {})}
    secureMode={secureMode}
    {...(!child || pocket ? { extras: <TitleExtrasRows extras={titleExtras.extras} loading={titleExtras.loading} filmSeries={filmSeries} secureMode={secureMode} onTrailer={onTrailer} {...(bound ? { currentTitle: { type: bound.type, id: bound.id } } : {})} {...(title ? { titleName: title } : {})}/> } : {})}
    copyPending={copyPending}
    progressPending={Boolean(progress && progress.position > 0) && (saved === null || saved.sourceKey !== selectedKey)}
    trailerPending={trailerPending}
    {...(description ? { description } : {})}
    chips={chips}
    actions={actions}
    episodes={typeof episodes === "function" ? episodes(catalogueEpisodes) : episodes}
    {...(episodeCard ? { episodeCard } : {})}
    {...(onOpenFolder ? { onOpenFolder } : {})}
    {...(onIdentify ? { identify: { label: t(identity?.bound || item.match === "matched" ? "library.fixMatchAction" : "library.identifyAction"), run: onIdentify } } : {})}
    {...(removable.length ? { remove: { label: t(deleting ? "remoteDelete.deleting" : "library.deleteAction"), disabled: deleting, run: () => onDelete!(removable) } } : {})}
    sources={sources}
    {...(shownFirst ? { initialSource: shownFirst } : {})}
    {...(folderSource ? { preferredSource: folderSource } : {})}
    {...(resumeStableKey ? { resumeStableKey } : {})}
    {...(error && !sources?.length ? { sourceError: error } : {})}
    onRetry={() => setNonce((value) => value + 1)}
    onSourceChange={(stream) => {
      setSelected(stream);
      const current = sourcesRef.current;
      if (current) setDecidedSources(current);
    }}
    sourceProfiles={sourceProfiles}
    {...(defaultSort ? { defaultSort } : {})}
    {...(homeSort ? { homeSort } : {})}
    {...(saved ? { progress: saved } : {})}
    onClearProgress={clearSelectedProgress}
    {...(!child && catalogue ? { sourceGroups: { groups: extra.groups, retry: extra.retry, renew: extra.renew, refind: extra.refind }, onOpenSources: () => setChooserOpen(true) } : {})}
    {...(!child && catalogue && onSaveAlternative ? {
      onSaveToLibrary: (stream: Stream) => onSaveAlternative({
        stream, title, ...(item.poster ? { poster: item.poster } : {}), catalogue, media: alternativeMedia(),
        kind: identity?.bound?.type === "series" ? "series" : "movie",
      }),
      // The other half opens the rules for an exact catalogue title; otherwise it keeps the
      // destination dialog. Without it the shell draws one button that always asks.
      onSaveElsewhere: (stream: Stream) => {
        const detail = catalogueDownloadDetail();
        onSaveAlternative({
          stream, title, ...(item.poster ? { poster: item.poster } : {}), catalogue, media: alternativeMedia(),
          kind: identity?.bound?.type === "series" ? "series" : "movie",
          ...(detail ? { catalogueDetail: detail } : { choose: true }),
        });
      },
      // A file of this library is never queued as a copy of itself, and only a source the server
      // proved the account may copy is offered at all: a click always reaches a real decision.
      saveSupported: (stream: Stream) => canQueue(stream, realDebridConfigured),
    } : {})}
    // The position belongs to the row on screen, never to the item as a whole. A title watch state
    // replaces the legacy action; without one, a row is markable only while it has a position.
    {...(effectiveWatchState
      ? {
        watched: effectiveWatchState.watched,
        watchedLabel: t(effectiveWatchState.watched ? "mediaServer.markUnwatched" : "mediaServer.markWatched"),
        onToggleWatched: () => void effectiveWatchState.onToggle(),
      }
      : ownPending
        ? { watched: false, watchedLabel: t("mediaServer.markWatched"), watchedDisabled: true, onToggleWatched: () => undefined }
      : selectedPath && onToggleWatched && saved && saved.position > 0
        ? { watched: false, watchedLabel: t("mediaServer.markWatched"), onToggleWatched: async () => {
          try {
            await onToggleWatched(selectedPath);
          } finally {
            if (!watchState) reloadTitleStatus();
          }
        } }
        : {})}
    // The device action is the caller's: it fetches its own file from its path and hands every other
    // row to the server, which downloads it on the viewer's behalf. It is the row on screen that
    // decides, so a detail standing for a title offers it for the copy the viewer has chosen exactly
    // as a detail standing for one file does.
    {...((!child || pocket) && downloadToDevice ? { onDownloadToDevice: (stream: Stream) => downloadToDevice(stream) } : {})}
    pocketTarget={pocketTarget}
    {...(preferredLanguage ? { preferredLanguage } : {})}
    tvRequest={(stream) => tvRequest(stream, namedTitle(catalogue))}
    onPlay={(stream, fromBeginning) => {
      // The library's own file plays through the library player; a row that belongs to an addon or
      // to another media server is handed on as the source it really is, with its own identity.
      if (isLocalStream(stream) || stream.localPath) { onPlay(stream, fromBeginning, catalogue); return; }
      if (!child) onPlayAlternative?.({
        stream, title, ...(item.poster ? { poster: item.poster } : {}), catalogue, media: alternativeMedia(),
        kind: identity?.bound?.type === "series" ? "series" : "movie", ...(fromBeginning ? { fromBeginning: true } : {}),
      });
    }}/></div>
    {addToListOpen && listTitle && <AddToListDialog title={listTitle} onClose={() => setAddToListOpen(false)}/>}
  </>;
}

/** The exact catalogue request an episode's extra sources are asked by: its parent show with its
 *  own numbering appended, and only when both numbers are really there. A film asks by its own
 *  id; anything else has no title to ask about, and a row the matcher only suggested asks about
 *  nothing -- the same rule the player resolves a playing file by. */
export function sourceRef(identity: IdentityPreview, item: LocalDetailItem): CatalogueRef | null {
  return playbackIdentity(identity, item.kind === "file"
    ? { kind: "file", season: item.season, episode: item.episode }
    : { kind: "folder" });
}

/** The catalogue id of the exact episode a file holds, or the title id of a film: the one rule,
 *  so a file the detail offers the title's sources for is a file the player reports under the
 *  same identity. Nothing is guessed from a loose number. */
export function episodeId(identity: IdentityPreview, item: LocalDetailItem): string | null {
  return sourceRef(identity, item)?.id ?? null;
}

/** The catalogue identity a bound library item already carries, so the enrichment never has to
 *  resolve it a second time. A binding that is neither a film nor a show is not a title. */
export function boundRef(identity: IdentityPreview | null): CatalogueRef | null {
  const bound = identity?.bound;
  if (!bound || (bound.type !== "movie" && bound.type !== "series")) return null;
  return { type: bound.type, id: bound.id };
}

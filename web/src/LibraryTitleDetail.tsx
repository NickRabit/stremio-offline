import { cloneElement, Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, type HTMLAttributes, type ReactElement, type ReactNode, type SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import { useDialogFocus } from "./dialog-focus";
import { useDialogViewport } from "./dialog-viewport";
import { Check, ChevronDown, CirclePlay, Download, FolderInput, FolderOpen, HardDrive, Images, ListPlus, ListRestart, Pencil, Play, RefreshCw, RotateCcw, Smartphone, Sparkles, Star, Trash2, Tv, Users, X } from "lucide-react";
import { ClampedDescription, CrewLine, DetailFavoriteButton, DetailIcon, DetailTrailerButton } from "./detail-copy";
import { DetailBackdrop, DetailHero, LIBRARY_HERO_EMPTY_GRADIENT, useBackdrop } from "./DetailHero";
import type { GalleryImage } from "./gallery-images";
import { hideBroken } from "./settings-ui";
import { languageName, t, useI18n } from "./i18n";
import { defaultSource, orderSources, playableSources, sourceIdentity, sourceRowKey } from "./library-detail-sources";
import { librarySourceEntries, librarySourceRows, type LibrarySourceGroup, type LibrarySourcePanel } from "./library-sources";
import { providerLabel, streamLabel } from "./source-rows";
import { isLocalStream, isRemoteStream, pickDefaultStream, resolveStreamSort, sortRuleId, streamBadge, streamLanguages, streamSize, type StreamOrder } from "./streams";
import { onlineRefusal } from "./online-playback";
import { audioFactsText, audioFormat } from "./release-audio";
import { bytes } from "./settings-ui";
import { SourceChooser } from "./SourceChooser";
import { useSourceInspection } from "./source-inspection";
import { trailerAction } from "./trailers";
import { offered, type TitleActions } from "./title-actions";
import { ratedKey, TitleRating } from "./TitleRating";
import { TitleStatusMenu } from "./TitleStatusMenu";
import { useLiveTv } from "./LiveTv";
import { partyTitle, type TvRequest } from "./live-tv";
import { useParty } from "./Party";
import { isDeviceStream } from "./device-library";
import { pocketSaveAction, runPocketAction, usePocket, type PocketTarget } from "./pocket";
import type { Inspection, SourceProfile, Stream, TitlePerson, Trailer, VideoFacts } from "./types";

/** An action whose words belong to the library that keeps the title: its own, or a media server's. */
export interface TitleChange { label: string; disabled?: boolean; run: () => void }

export interface LibraryTitleDetailProps {
  /** Scopes the viewer's source choice to one title, so another title opens with a fresh default. */
  identityKey: string;
  /** Who the backdrop belongs to; a show's episodes share the show's. Defaults to identityKey. */
  backdropKey?: string;
  title: string;
  poster?: string;
  /** Told which leading picture did not load, so a host that holds another can hand it over. */
  onPosterFailed?: (url: string) => void;
  /** The backdrops to try, best first, optionally ending with an existing preview. */
  backdrops?: Array<string | undefined>;
  /** The pictures the gallery overlay will hold, computed by the caller from its own metadata. */
  gallery?: GalleryImage[];
  /** Opens the app's gallery overlay, optionally after reading the stored pictures at a path. */
  onGallery?: (images: GalleryImage[], path?: string) => void;
  /** The metadata line: what the catalogue, the provider or the file record said. */
  facts?: ReactNode;
  /** Appended inside the facts line. The line is drawn for this alone when `facts` is empty. */
  factsExtra?: ReactNode;
  /** The original-title line, drawn directly under the heading. */
  originalLine?: ReactNode;
  /** The ratings row, drawn after the facts line. */
  ratings?: ReactNode;
  /** Between the ratings row and the synopsis: the next episode. */
  heroExtra?: ReactNode;
  /** Director, creator and novel, drawn under the synopsis when any of them are known. */
  people?: TitlePerson[];
  /** The trailer the secondary action opens. Left out, the action is not drawn. */
  trailer?: Trailer | null;
  onTrailer?: (trailer: Trailer) => void;
  secureMode?: boolean;
  /** After the actions, before the source picker. */
  extras?: ReactNode;
  description?: string;
  /** The title's chips, drawn by the shared row so a library matches the catalogue. */
  chips?: ReactNode;
  /** The age rating, drawn in the top row right after the kind. */
  age?: ReactNode;
  /** The favourite, the list, the rating and the status: each is here, or says why it is not. */
  actions: TitleActions;
  /** The watched control; absent when the owner has nothing to mark. */
  watched?: boolean;
  onToggleWatched?: () => void | Promise<unknown>;
  watchedDisabled?: boolean;
  watchedLabel?: string;
  /** The owner's own "open folder" control, drawn last on the one action row. */
  onOpenFolder?: () => void;
  /** Telling the library that keeps the title which one it is. */
  identify?: TitleChange;
  /** Having that server look up what the title lacks. */
  onRefreshData?: () => void;
  refreshDataDisabled?: boolean;
  /** Moving and renaming the title's files, where the application can. */
  onMove?: () => void;
  onRename?: () => void;
  moveDisabled?: boolean;
  /** Deleting the title where it is kept. */
  remove?: TitleChange;
  /** The playable versions, or null while they are still being read. */
  sources: Stream[] | null;
  /** The row the caller opened this detail on. It is selected as soon as the listing holds it,
   *  a row that arrives later never replaces it, and a row the viewer picks still wins. */
  initialSource?: Stream;
  /** A copy owned by the opened item, preferred after a saved-position source and before the
   *  source order's default. A matched folder uses this to keep another copy of the title from
   *  becoming its first source. */
  preferredSource?: Stream;
  /** The source the title's stored position was last played from: the detail opens on that row
   *  wherever the title still offers it, unless the viewer picked one themselves. */
  resumeStableKey?: string;
  /** The caller already ordered `sources` (the catalogue's own order): they are listed as given,
   *  not largest first. */
  keepOrder?: boolean;
  /** The viewer's addon order, which the source chooser ranks addon rows by. */
  addonPriority?: Map<string, number>;
  /** The native rows alone, when `sources` merges them with loaded addon rows: the default
   *  version is then drawn from these, so a larger addon answer never replaces it. */
  defaultSources?: Stream[] | null;
  /** The item itself is what the viewer opened -- a media server's own item -- so its own versions
   *  are the default: the rule ranks them, groups loaded beside them never replace them, and when
   *  the rule passes none, its own version is still the one Play plays. Left off, a
   *  refusal asks the viewer to choose. */
  ownFallback?: boolean;
  /** A library file's own detail: a copy already in a library is the default even when the rule
   *  breaks it, ahead of anything the rule would pick. */
  preferLocalCopy?: boolean;
  /** The groups beside the title's own versions: addon answers, the viewer's other copies and the
   *  other libraries. Its presence alone makes the arrow appear, and opening it reads them all. */
  sourceGroups?: LibrarySourcePanel;
  /** Told the moment the chooser opens: the one intent that starts every group. */
  onOpenSources?: () => void;
  /** What the title's own rows are called in the filter menu. */
  nativeSourceLabel?: string;
  /** The viewer's audio language, which the legacy fallback order prefers. */
  preferredLanguage?: string;
  inspect?: (stream: Stream, signal: AbortSignal) => Promise<Inspection>;
  sourceProfiles?: SourceProfile[] | null;
  defaultSort?: string;
  homeSort?: StreamOrder;
  sourceError?: string;
  onRetry?: () => void;
  /** What the caller wants in the source list's own place while it has nothing of its own to
   *  show -- an episode still to be chosen. Left out, the list says loading or that it is empty. */
  placeholder?: ReactNode;
  /** True while the title's own metadata is still on its way: the synopsis keeps its place with a
   *  pulsing stand-in rather than saying there is none. */
  descriptionLoading?: boolean;
  /** True while the lines under the title (original name, facts, ratings, crew) and the synopsis
   *  are still being gathered: one stand-in holds their place, so they appear together. */
  copyPending?: boolean;
  /** True while the trailer is still unknown: a disabled stand-in keeps the action row in place. */
  trailerPending?: boolean;
  /** True while a saved position the caller already knows of is still being confirmed: its row
   *  and the from-start action hold their place instead of arriving later. */
  progressPending?: boolean;
  /** The episode list, drawn after the source box so the actions stay right under the hero. */
  episodes?: ReactNode;
  /** The selected episode, drawn right under the hero: what Play, the timeline and the source box
   *  below now stand for. Picking another episode rewrites it in place. */
  episodeCard?: ReactNode;
  /** When the library got this file, drawn as the source box's last row. */
  added?: string;
  /** The saved position of the selected source, keyed by its identity so another version's
   *  position can never be drawn. */
  progress?: { position: number; duration: number; sourceKey: string };
  /** Told whenever the played version changes, so a caller can read that version's own state. */
  onSourceChange?: (stream: Stream | null, explicitlyPicked: boolean) => void;
  /** Clears the selected source's saved position; true once the owner's write succeeded. */
  onClearProgress?: (stream: Stream) => Promise<boolean>;
  /** Start-over asks for the same stream with `fromBeginning`, which leaves its progress alone. */
  onPlay: (stream: Stream, fromBeginning?: boolean) => void;
  /** Queues a copy of the currently selected version into a local library. Absent where saving
   *  has no meaning, so the action only appears for a source that can be copied. */
  onSaveToLibrary?: (stream: Stream) => void;
  /** The other half of the save split: the viewer wants to choose the destination themselves.
   *  Absent keeps the single save button the local detail draws. */
  onSaveElsewhere?: (stream: Stream) => void;
  /** Saves the selected version to the device at the keyboard. Absent for a remote original and
   *  wherever the account may not do it. */
  onDownloadToDevice?: (stream: Stream) => void;
  /** The pocket identity of the selected row when the detail knows more than its file path. */
  pocketTarget?: PocketTarget | ((stream: Stream) => PocketTarget | undefined);
  /** What a television is asked to play for one row; absent, or null, offers nothing. */
  tvRequest?: (stream: Stream) => TvRequest | null;
  /** Whether one row may be copied at all; absent offers the action for every row. */
  saveSupported?: (stream: Stream) => boolean;
  /** A source row's own tag; absent falls back to the library's name. */
  sourceBadge?: (stream: Stream) => string;
}

/** A nonnegative, floored clock, with hours only when they are there. */
const clock = (value: number) => {
  const total = Math.max(0, Math.floor(Number.isFinite(value) ? value : 0));
  const hours = Math.floor(total / 3600);
  return `${hours ? `${hours}:` : ""}${String(Math.floor((total % 3600) / 60)).padStart(hours ? 2 : 1, "0")}:${String(total % 60).padStart(2, "0")}`;
};

/** Height as text, then the range and codec as tags. Nothing when the stream named no fact. */
const videoLine = (facts: VideoFacts | undefined): { height: string; tags: Array<{ text: string; hdr: boolean }> } | null => {
  if (!facts) return null;
  const height = typeof facts.heightPixels === "number" && Number.isFinite(facts.heightPixels) && facts.heightPixels > 0
    ? t("rules.resolutionValue", { height: Math.round(facts.heightPixels) }) : "";
  const tags: Array<{ text: string; hdr: boolean }> = [];
  // The catalogue calls this range "HDR"; the detail's tag is the HDR10 name the release uses.
  if (facts.range === "hdr") tags.push({ text: "HDR10", hdr: true });
  else if (facts.range === "dolbyVision") tags.push({ text: t("sources.range.dolbyVision"), hdr: true });
  if (facts.codec) tags.push({ text: t(`sources.codec.${facts.codec}`), hdr: false });
  return height || tags.length ? { height, tags } : null;
};

/** The one detail body a playable title shares, local or remote: the catalogue hero, the synopsis
 *  and the sources with a split Play button. The provider-specific parts arrive as props, so the
 *  two containers cannot drift apart and a future add-on stream joins the same selector. */
const TECH_SKELETON_ROWS = ["detail.tech.source", "detail.tech.video", "detail.tech.audio", "detail.tech.subtitles", "detail.tech.file"] as const;

/** A row of the source box whose value is not in yet (a pulse) or that nobody can tell (a dash). */
const techPending = (checking: boolean) => <dd>{checking
  ? <i className="tech-loading" role="status" aria-label={t("sources.probing")}/>
  : <span className="tech-none">—</span>}</dd>;

/** The facts line breaks only between facts, never inside one ("25 min", "1 h 59 min"). */
function factPieces(facts: string): ReactNode {
  const parts = facts.split(" · ");
  // The dot stays with the fact before it, so a wrapped line never starts with one.
  return parts.map((fact, index) => <Fragment key={index}>{index > 0 ? " " : null}<span className="meta-fact">{fact}{index < parts.length - 1 ? " ·" : null}</span></Fragment>);
}

export function LibraryTitleDetail({ identityKey, backdropKey, title, poster, onPosterFailed, backdrops, gallery, onGallery, facts, factsExtra, originalLine, ratings, heroExtra, people, trailer, onTrailer, secureMode, extras, description, chips, age, actions, watched, onToggleWatched, watchedDisabled, watchedLabel, onOpenFolder, identify, onRefreshData, refreshDataDisabled, onMove, onRename, moveDisabled, remove, sources, initialSource, preferredSource, resumeStableKey, keepOrder, addonPriority, defaultSources, ownFallback = false, preferLocalCopy = false, sourceGroups, onOpenSources, nativeSourceLabel, preferredLanguage, inspect, sourceProfiles = null, defaultSort = "recommended", homeSort, sourceError, onRetry, placeholder, descriptionLoading, copyPending = false, trailerPending = false, progressPending = false, episodes, episodeCard, added, progress, onSourceChange, onClearProgress, onPlay, onSaveToLibrary, onSaveElsewhere, onDownloadToDevice, pocketTarget, saveSupported, sourceBadge, tvRequest }: LibraryTitleDetailProps) {
  useI18n();
  const pocket = usePocket();
  const tv = useLiveTv();
  const party = useParty();
  const [partyBusy, setPartyBusy] = useState(false);
  const backdrop = useBackdrop(backdrops ?? [], backdropKey ?? identityKey);
  const [chosen, setChosen] = useState<{ identity: string; key: string } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [clearing, setClearing] = useState<string | null>(null);
  const [cleared, setCleared] = useState<{ scope: string; position: number; duration: number } | null>(null);
  const arrowRef = useRef<HTMLButtonElement | null>(null);
  const playRef = useRef<HTMLButtonElement | null>(null);
  const wasOpen = useRef(false);

  // Another title opens over this one: the picker closes with it.
  useEffect(() => { setPickerOpen(false); }, [identityKey]);
  // Closing the picker hands the focus back to the arrow that opened it.
  useEffect(() => {
    if (wasOpen.current && !pickerOpen) arrowRef.current?.focus();
    wasOpen.current = pickerOpen;
  }, [pickerOpen]);

  // The title's own versions lead the picker, largest reported size first; the groups follow in
  // the order their plan gave. The default is the largest own version: a row that arrived from
  // another library or an addon is never chosen silently, though the viewer can still pick one.
  // The row the caller opened on leads the title's own versions when the listing does not hold it
  // yet, matched by row identity so two names for one file are never listed twice.
  const own = useMemo(() => {
    const order = keepOrder ? (streams: Stream[]) => streams : orderSources;
    const rows = order(playableSources(sources ?? []));
    if (!initialSource?.playable) return rows;
    const key = sourceRowKey(initialSource);
    return rows.some((stream) => sourceRowKey(stream) === key) ? rows : order([initialSource, ...rows]);
  }, [sources, initialSource, keepOrder]);
  const groups = sourceGroups?.groups ?? [];
  const resolvedSort = resolveStreamSort(defaultSort, sourceProfiles);
  const sourceEntries = useMemo(
    () => librarySourceEntries(own, nativeSourceLabel ?? t("sources.localFilter"), groups, () => ""),
    [own, groups, nativeSourceLabel],
  );
  const pickable = useMemo(
    () => librarySourceRows(sourceEntries, "", "", resolvedSort, preferredLanguage ?? ""),
    [sourceEntries, preferredLanguage, resolvedSort],
  );
  const homePickable = homeSort
    ? librarySourceRows(sourceEntries, "", "", homeSort, preferredLanguage ?? "")
    : undefined;
  const activeRuleId = sortRuleId(resolvedSort);
  const ruleAware = Boolean(activeRuleId && pickable.some((stream) => stream.rules?.[activeRuleId]));
  const localCopy = preferLocalCopy ? pickable.find((stream) => stream.playable && isLocalStream(stream)) : undefined;
  // A size or addon order picks the first of the title's own versions in that order; only the
  // rule-less "recommended" keeps the largest one.
  const fixedOrderPick = (pool: Stream[]): Stream | null => resolvedSort === "recommended" || activeRuleId
    ? defaultSource(pool)
    : pickable.find((row) => row.playable && pool.some((mine) => sourceRowKey(mine) === sourceRowKey(row))) ?? defaultSource(pool);
  const defaultPick = defaultSources === null
    ? null
    : localCopy
      ? localCopy
    : ruleAware
      // A media server's own item stays on its own versions: the rule ranks those, and the groups
      // the chooser loads beside them never take the default away from what the viewer opened.
      ? ownFallback
        ? pickDefaultStream(
            pickable.filter((row) => (defaultSources ?? own).some((mine) => sourceRowKey(mine) === sourceRowKey(row))),
            activeRuleId,
            undefined,
            homePickable && homeSort
              ? () => pickDefaultStream(
                  homePickable.filter((row) => (defaultSources ?? own).some((mine) => sourceRowKey(mine) === sourceRowKey(row))),
                  sortRuleId(homeSort),
                )
              : undefined,
          )
          ?? defaultSource(defaultSources ?? own)
        : pickDefaultStream(
            pickable,
            activeRuleId,
            undefined,
            homePickable && homeSort
              // A caller that already chose its default (the catalogue detail, from rows it
              // arranged itself) knows home's pick better than these rows, kept in its order.
              ? () => (defaultSources?.length
                ? pickable.find((row) => defaultSources.some((mine) => sourceRowKey(mine) === sourceRowKey(row)))
                : undefined) ?? pickDefaultStream(homePickable, sortRuleId(homeSort))
              : undefined,
          ) ?? null
      : fixedOrderPick(defaultSources === undefined ? own : defaultSources);
  const picked = chosen?.identity === identityKey ? pickable.find((stream) => sourceRowKey(stream) === chosen.key) : undefined;
  // The row this detail was opened on is the selection until the viewer picks another one: later
  // arrivals keep it, and while it is still on its way the default stands in for it.
  const seeded = initialSource && initialSource.playable
    ? pickable.find((stream) => sourceRowKey(stream) === sourceRowKey(initialSource)) : undefined;
  // The row the title's own stored position names, once the detail holds it: a switch is what
  // makes the next open land on the source it moved to. A row that is not here yet is simply not
  // a candidate, so a group still to load can never be selected for it.
  const stored = resumeStableKey ? pickable.find((row) => row.stableKey === resumeStableKey) : undefined;
  const preferred = preferredSource && preferredSource.playable
    ? pickable.find((row) => sourceRowKey(row) === sourceRowKey(preferredSource)) : undefined;
  // The copy in this device plays without a server and without data, so it comes before the rest.
  const here = own.find((row) => row.playable && isDeviceStream(row));
  const selected = picked ?? here ?? seeded ?? stored ?? preferred ?? defaultPick;
  const ruleRefusal = Boolean(ruleAware && !selected && pickable.some((stream) => stream.playable));
  const multiple = own.length > 1 || sourceGroups != null || ruleRefusal;
  const onTv = selected ? tvRequest?.(selected) ?? null : null;
  const playTogether = async () => {
    const request = selected && tvRequest && partyTitle(selected, tvRequest);
    if (!selected || !request) return;
    setPartyBusy(true);
    const started = await party.start({ ...request, position: savedPosition?.position ?? 0 });
    setPartyBusy(false);
    if (!started) return;
    party.alias(request.fallback);
    onPlay(selected, false);
  };
  const onlineRefused = [...(sources ?? []), ...(sourceGroups?.groups ?? []).flatMap((group) => group.streams)].map(onlineRefusal).find(Boolean);
  const canSave = selected !== null && (saveSupported?.(selected) ?? true);
  const canSaveElsewhere = canSave || Boolean(
    pocket && onDownloadToDevice && selected?.playable && selected.capabilities?.downloadToDevice !== false,
  );
  // A device save is offered wherever the caller can hand the row to the server: a file of this
  // machine, an addon answer, and a media server's own original, whose projection carries the
  // account's own right the way its copy into a library does. Only a source that says no hides it.
  const canDownloadToDevice = Boolean(onDownloadToDevice && selected && selected.playable)
    && selected?.capabilities?.downloadToDevice !== false;
  const selectedPocketTarget = selected
    ? (typeof pocketTarget === "function" ? pocketTarget(selected) : pocketTarget)
      ?? (selected.localPath ? { path: selected.localPath } : undefined)
    : undefined;
  const selectedPocketAction = pocket && selectedPocketTarget ? pocketSaveAction(pocket, selectedPocketTarget) : { kind: "save" as const };
  const deviceDisabled = selectedPocketAction.kind === "saving"
    || (selectedPocketAction.kind === "save" && !canDownloadToDevice);
  const deviceLabel = selectedPocketAction.kind === "saving" ? t("downloads.pocket.saving")
    : selectedPocketAction.kind === "remove" ? t("downloads.pocket.remove")
      : t("library.downloadToDevice");
  // The tag a row wears: the transport the catalogue names it by (HTTP, RD, the provider, the local
  // chip), never the addon's own label, which travels as the row's caption instead. A caller's own
  // badge dresses a row that names no transport itself, and never overrides what the row's own
  // provider or the addon's answer says.
  const badgeOf = (stream: Stream) => {
    if (stream.addonName || stream.addonKey) return streamBadge(stream);
    // A copy another media server owns wears its own provider, never the one the detail was
    // opened on: the caller's badge is a fallback, not the row's identity.
    if (isRemoteStream(stream) && stream.provider) return providerLabel(stream.provider);
    return sourceBadge?.(stream) || (stream.provider ? providerLabel(stream.provider) : "")
      || stream.libraryName || t("sources.localBadge");
  };
  /** Where the version comes from: the addon, the provider's library, or this machine's library. */
  const sourcePlace = (stream: Stream) => {
    if (stream.addonName) return stream.addonName;
    if (stream.addonKey) return t("sources.heading");
    if (isRemoteStream(stream)) {
      const place = [stream.provider ? providerLabel(stream.provider) : "", stream.libraryName].filter(Boolean).join(" · ");
      if (place) return place;
    }
    return stream.libraryName || sourceBadge?.(stream) || (stream.provider ? providerLabel(stream.provider) : "") || t("sources.localBadge");
  };
  const choose = (stream: Stream) => {
    setChosen({ identity: identityKey, key: sourceRowKey(stream) });
    setPickerOpen(false);
  };
  const openPicker = () => {
    onOpenSources?.();
    setPickerOpen(true);
  };
  const lastTech = useRef<{ scope: string; box: ReactElement<HTMLAttributes<HTMLElement>> } | null>(null);
  const playOrChoose = (fromBeginning?: boolean) => {
    if (selected && fromBeginning === undefined) onPlay(selected);
    else if (selected) onPlay(selected, fromBeginning);
    else if (ruleRefusal) openPicker();
  };

  const selectedKey = selected ? sourceIdentity(selected) : null;
  const selectionScope = `${identityKey}\0${selectedKey ?? ""}`;
  const currentScope = useRef(selectionScope);
  currentScope.current = selectionScope;
  // The chosen version is announced once per actual change, never on a re-render: a caller
  // reading the new version's state must not be asked again just because the tree redrew.
  // A new source list is a change even when the selection stays empty, so a host can tell a
  // rule that refused every row from a list that has not arrived yet.
  const onChangeRef = useRef(onSourceChange);
  onChangeRef.current = onSourceChange;
  const explicitlyPicked = Boolean(picked);
  const announced = useRef<{ identity: string; key: string | null; explicitlyPicked: boolean; sources: Stream[] | null } | null>(null);
  useEffect(() => {
    if (announced.current?.identity === identityKey && announced.current.key === selectedKey
      && announced.current.explicitlyPicked === explicitlyPicked && announced.current.sources === sources) return;
    announced.current = { identity: identityKey, key: selectedKey, explicitlyPicked, sources };
    onChangeRef.current?.(selected ? selected : null, explicitlyPicked);
  }, [identityKey, selectedKey, explicitlyPicked, sources]);
  // A cleared version stays hidden until the selection moves on; the owner's own refresh then
  // says what the store really holds.
  useEffect(() => { setCleared(null); setClearing(null); }, [identityKey, selectedKey]);

  useEffect(() => {
    if (cleared?.scope === selectionScope && progress
      && (progress.position !== cleared.position || progress.duration !== cleared.duration)) setCleared(null);
  }, [cleared, selectionScope, progress?.position, progress?.duration]);

  const matchedPosition = progress && selectedKey && progress.sourceKey === selectedKey && !(cleared?.scope === selectionScope
    && cleared.position === progress.position && cleared.duration === progress.duration)
    && Number.isFinite(progress.position) && progress.position > 0 ? progress : null;
  // A new selection reaches the caller one render later; until its position comes back for the new
  // row, the bar on screen stays instead of vanishing for a frame and pulling everything up.
  const shownPosition = useRef<{ identity: string; value: NonNullable<typeof progress> } | null>(null);
  const catchingUp = !matchedPosition && progress && selectedKey && progress.sourceKey !== selectedKey
    && shownPosition.current?.identity === identityKey;
  const savedPosition = matchedPosition ?? (catchingUp ? shownPosition.current!.value : null);
  shownPosition.current = savedPosition ? { identity: identityKey, value: savedPosition } : null;
  const fullDuration = Boolean(savedPosition && Number.isFinite(savedPosition.duration) && savedPosition.duration > 0);
  const percent = fullDuration ? Math.min(100, Math.max(0, Math.round((savedPosition!.position / savedPosition!.duration) * 100))) : 0;
  const clear = async (stream: Stream) => {
    if (!onClearProgress) return;
    const key = sourceIdentity(stream);
    const scope = selectionScope;
    const trigger = document.activeElement;
    const position = progress?.position ?? 0;
    const duration = progress?.duration ?? 0;
    if (clearing === key) return;
    setClearing(key);
    let done = false;
    try { done = await onClearProgress(stream); } catch { done = false; }
    if (currentScope.current !== scope) return;
    setClearing((current) => current === key ? null : current);
    if (done) {
      setCleared({ scope, position, duration });
      if (document.activeElement === trigger || (trigger instanceof HTMLElement && !trigger.isConnected && document.activeElement === document.body)) playRef.current?.focus();
    }
  };

  // Filled only once a version is actually selected. While the list is still loading the skeleton
  // above the progress bar is the only source row, so the two never draw together.
  const shown = sources !== null && selected && !ruleRefusal ? selected : null;
  const inspection = useSourceInspection(shown, inspect);
  const video = shown ? videoLine(shown.videoFacts) : null;
  const listedAudio = shown ? streamLanguages(shown) : [];
  const audioNames = listedAudio.map((code) => languageName(code)).filter(Boolean);
  const inspectedAudio = inspection.state === "done" && inspection.tracks.audioKnown ? inspection.tracks : null;
  const inspectedSubtitles = inspection.state === "done" && inspection.tracks.subtitlesKnown && inspection.tracks.subtitles.length > 0
    ? inspection.tracks : null;
  const checkedAudioNames = inspectedAudio?.audio.map((code) => languageName(code)) ?? [];
  const checkedSubtitleNames = inspectedSubtitles?.subtitles.map((code) => languageName(code)) ?? [];
  const preferredMissingName = inspectedAudio && preferredLanguage
    && listedAudio.includes(preferredLanguage) && !inspectedAudio.audio.includes(preferredLanguage)
    ? languageName(preferredLanguage) : null;
  const checking = inspection.state === "checking";
  const readTracks = inspection.state === "done" ? inspection.tracks : null;
  // The file was read but names no language: the release name's guess stays, marked as one.
  const audioUntagged = Boolean(readTracks?.audioUntagged);
  const noSubtitleTracks = inspection.state === "done" && inspection.tracks.noSubtitleTracks;
  const releaseText = shown?.behaviorHints?.filename ?? shown?.title ?? shown?.name;
  // What the server read out of a library file beats what its name advertises.
  const audioTag = audioFactsText(shown?.audioFacts) ?? (releaseText ? audioFormat(releaseText) : undefined) ?? audioFactsText(readTracks?.audioFacts);
  // Without probed facts the release name may still say the resolution; a source badge such as a
  // library's LOCAL says nothing about the picture, so only an addon's own quality label stands in.
  const releaseHeight = releaseText ? /\b(2160|1440|1080|720|576|480)[pi]\b/i.exec(releaseText)?.[1] ?? (/\b4k\b|\buhd\b/i.test(releaseText) ? "2160" : undefined) : undefined;
  const addonQuality = shown && (shown.addonName || shown.addonKey) ? streamBadge(shown) : "";
  const subtitleNames = shown ? (shown.subtitleLanguages ?? []).map((code) => languageName(code)).filter(Boolean) : [];
  const addonSubtitleCount = shown?.subtitles?.filter((subtitle) => !subtitle.embedded).length ?? 0;
  const fromFileTag = <span className="tag verified" title={t("detail.tech.fromFileHint")}><Check aria-hidden="true"/>{t("detail.tech.fromFile")}</span>;
  const fileName = shown?.behaviorHints?.filename;
  const placeName = shown ? sourcePlace(shown) : "";
  const sizeLabel = shown && streamSize(shown) ? bytes(streamSize(shown)) : "";
  const sourceLabel = [placeName, sizeLabel].filter(Boolean).join(" · ");
  // The version itself, named as its row in the chooser names it, so it is plain which one Play,
  // To library and To device act on; a file name is already its own row below.
  const shownLabel = shown ? streamLabel(shown) : "";
  // A label that is only the file name without its extension says nothing the File row does not.
  const versionName = shownLabel && shownLabel !== placeName && !(fileName && fileName.replace(/\.[^.]+$/, "") === shownLabel) && shownLabel !== fileName ? shownLabel : "";
  const moreCount = pickable.length > 1 ? pickable.length - 1 : 0;
  const watchedName = watchedLabel ?? t(watched ? "mediaServer.markUnwatched" : "mediaServer.markWatched");
  // While the sources are still coming, the device action waits as a disabled stand-in, and so
  // does a trailer not known yet: the row keeps its buttons where they will be.
  const deviceStandIn = sources === null && Boolean(onDownloadToDevice) && !canDownloadToDevice;
  const trailerStandIn = trailerPending && !trailer;
  // The row is one fixed set in one order on every detail: an action this title cannot take right
  // now stays in its place, disabled, so the row never reshuffles between titles. Only an action
  // the account or the place cannot offer at all (a child's favourites, a remote folder) is left out.
  const trailerShown = Boolean(trailerAction(trailer, secureMode ?? false));

  // The chips are the hero's own row rather than the first line of the copy: the corner art sits
  // beside that row, and a row it narrows is a row that wraps on a phone. The star lives with the
  // other secondary actions, so a row of chips no longer has to lead with it.
  // The title's own actions also join the kind at the top: the trailer, following, the favourite
  // and a list concern the whole title, so a series does not hide them under its episodes. They
  // stay in the action row under Play as well, where they have always been.
  const favorite = offered(actions.favorite);
  const openLists = offered(actions.list);
  const rated = offered(actions.rating);
  const status = offered(actions.status);
  const favoriteName = favorite?.ariaLabel ?? t(favorite?.on ? "favorite.remove" : "favorite.add");
  const topTrailer = trailerAction(trailer, secureMode ?? false);
  const titleActions = topTrailer || favorite || openLists || rated || status?.answer?.enabled ? <>
    {topTrailer && (topTrailer.kind === "external"
      ? <a className="title-action trailer" href={topTrailer.href} target="_blank" rel="noopener noreferrer" title={t("trailers.openHint")} aria-label={t("trailers.openOnYouTube")}>
        <Play/><span className="title-action-label">{t("detail.action.trailer")}</span></a>
      : <button type="button" className="title-action trailer" title={t("trailers.openHint")} aria-label={t("trailers.watch")}
        onClick={() => onTrailer?.(topTrailer.trailer)}><Play/><span className="title-action-label">{t("detail.action.trailer")}</span></button>)}
    {favorite && <button type="button" className={`title-action watch-star${favorite.on ? " on" : ""}`} aria-pressed={favorite.on}
      disabled={favorite.disabled ?? false} aria-label={favoriteName} title={favorite.title ?? favoriteName}
      onClick={() => void favorite.toggle(!favorite.on)}><Star/><span className="title-action-label">{t("detail.action.favorite")}</span></button>}
    {openLists && <button type="button" className="title-action" aria-label={t("lists.addTo")} title={t("lists.addTo")}
      onClick={openLists}><ListPlus/><span className="title-action-label">{t("detail.action.list")}</span></button>}
    {rated && <TitleRating key={ratedKey(rated)} title={rated}/>}
    {status?.answer?.enabled && <TitleStatusMenu key={identityKey} answer={status.answer} onTitleStatus={status.set}/>}
  </> : null;
  const chipRow = chips || age || titleActions ? <div className="library-detail-chips">{chips}{age ? <span className="title-age">{age}</span> : null}{titleActions}</div> : undefined;
  // The gallery is the same overlay the catalogue and a library row open; the corner only says how
  // many pictures it holds and, for a local title, that the saved ones are read when it is opened.
  const primary = gallery?.[0]?.url ?? poster;
  const trigger = primary && onGallery ? {
    image: primary,
    wide: gallery?.[0]?.shape === "wide",
    label: (gallery?.length ?? 0) > 1 ? t("gallery.stillCount", { count: gallery!.length }) : t("gallery.enlarge"),
    open: () => onGallery(gallery ?? [], undefined),
  } : undefined;

  const brokenPicture = (event: SyntheticEvent<HTMLImageElement>) => { hideBroken(event); if (primary) onPosterFailed?.(primary); };

  // Below the width where the poster gets a column of its own, a smaller one stands left of the
  // title and its facts instead of the corner tile; both open the gallery.
  const headingPoster = trigger && !trigger.wide
    ? <button type="button" className="detail-heading-poster" title={t("gallery.openHint")} aria-label={trigger.label} onClick={() => trigger.open()}>
      <img key={trigger.image} src={trigger.image} alt="" onError={brokenPicture}/><span><Images/>{(gallery?.length ?? 0) > 1 ? gallery!.length : null}</span>
    </button>
    : null;
  const copy = <>
    <div className={`detail-heading${headingPoster ? " has-heading-poster" : ""}${(title?.length ?? 0) > 28 ? " long-title" : ""}`}>
      {headingPoster}
      <div className="detail-heading-text">
        <h2>{title}</h2>
        {copyPending
          ? <div className="detail-copy-skeleton detail-skeleton" aria-hidden="true"><i/><i/><b/></div>
          : <>
            {originalLine}
            {(facts || factsExtra) && <p className="meta-line">{typeof facts === "string" ? factPieces(facts) : facts}{facts && factsExtra ? " " : null}{factsExtra}</p>}
          </>}
      </div>
      {!copyPending && ratings}
    </div>
    {heroExtra}
    {(descriptionLoading || copyPending) && (copyPending || !description)
      ? <div className="library-detail-synopsis detail-skeleton" role="status" aria-label={t("common.loading")}><i/><i/><i/></div>
      : <ClampedDescription text={description || t("catalog.noDescription")}/>}
    {copyPending ? <div className="detail-crew-skeleton detail-skeleton" aria-hidden="true"><i/></div> : <CrewLine people={people} {...(title ? { titleName: title } : {})}/>}
  </>;


  const techBox: ReactElement<HTMLAttributes<HTMLElement>> | null = sources !== null && (ruleRefusal || shown) ? <dl className="detail-tech">
    <dt>{t("detail.tech.source")}</dt>
    <dd>
      {ruleRefusal || !shown ? t("detail.willPlayChoose") : <>
        {versionName && <strong className="detail-version">{versionName}</strong>}
        {/* The place may be shortened on a narrow screen; the size never is. */}
        {sourceLabel && <span className="source-line" title={sourceLabel}>
          {placeName && <span className="source-place">{placeName}</span>}
          {sizeLabel && <span className="source-size">{placeName ? ` · ${sizeLabel}` : sizeLabel}</span>}
        </span>}
        {moreCount > 0 && <button type="button" className="detail-versions" onClick={openPicker}>
          {t("detail.moreVersions", { count: moreCount })} <ChevronDown/>
        </button>}
      </>}
    </dd>
    {/* Every row stands from the start, so nothing below moves as the file is read: a value
        still on its way pulses in place, one nobody can tell reads as a dash. */}
    {shown && <>
      <dt>{t("detail.tech.video")}</dt>
      {!(video || releaseHeight || readTracks?.videoHeight || addonQuality) ? techPending(checking) : <>
        <dd>{video
          ? <>{video.height}{video.tags.map((tag) => <span key={tag.text} className={tag.hdr ? "tag hdr" : "tag"}>{tag.text}</span>)}</>
          : releaseHeight ? t("rules.resolutionValue", { height: Number(releaseHeight) })
            : readTracks?.videoHeight ? t("rules.resolutionValue", { height: readTracks.videoHeight }) : addonQuality}</dd>
      </>}
      <dt>{t("detail.tech.audio")}</dt>
      {!(audioNames.length > 0 || audioTag || inspectedAudio || audioUntagged) ? techPending(checking) : <>
        <dd>{inspectedAudio
          ? <>
            {checkedAudioNames.join(", ")}
            {audioTag && <span className="tag">{audioTag}</span>}
            {fromFileTag}
            {preferredMissingName && <span className="tag missing">
              {t("detail.tech.missingLanguage", { language: preferredMissingName })}
            </span>}
          </>
          : <>
            {audioNames.join(", ")}
            {audioTag && <span className="tag">{audioTag}</span>}
            {checking && <span className="checking">{t("sources.probing")}</span>}
            {audioUntagged && <span className="note">{t("detail.tech.languageUnknown")}</span>}
          </>}</dd>
      </>}
      <dt>{t("detail.tech.subtitles")}</dt>
      {!(subtitleNames.length > 0 || addonSubtitleCount > 0 || inspectedSubtitles || noSubtitleTracks) ? techPending(checking) : <>
        <dd>
          {inspectedSubtitles
            ? <>{checkedSubtitleNames.join(", ")}{fromFileTag}</>
            : noSubtitleTracks ? t("detail.tech.noneInFile") : subtitleNames.join(", ")}
          {addonSubtitleCount > 0 && <span>{t("detail.subtitlesFromAddons", { count: addonSubtitleCount })}</span>}
        </dd>
      </>}
      <dt>{t("detail.tech.file")}</dt>
      <dd>{fileName && fileName !== placeName ? <span className="source-file" title={fileName}>{fileName}</span> : <span className="tech-none">—</span>}</dd>
      {added && <>
        <dt>{t("detail.tech.added")}</dt>
        <dd>{added}</dd>
      </>}
    </>}
  </dl> : null;
  const techScope = backdropKey ?? identityKey;
  const staleTech = lastTech.current?.scope === techScope ? lastTech.current.box : null;
  useLayoutEffect(() => { if (techBox) lastTech.current = { scope: techScope, box: techBox }; });

  // A portrait picture takes the left-hand column on wide details and stands beside the heading
  // below that; the corner tile remains only where container queries are unavailable.
  const posterColumn = trigger && !trigger.wide
    ? <button type="button" className="detail-poster" title={t("gallery.openHint")} onClick={() => trigger.open()}>
      <img key={trigger.image} src={trigger.image} alt="" onError={brokenPicture}/><span><Images/> {trigger.label}</span>
    </button>
    : null;
  const techPanel = <>
    {/* The box keeps its place while the version is still being found, an episode's too, so the
        list below never drops when it lands. */}
    {!sourceError && (placeholder == null || Boolean(episodeCard)) && (sources === null || (placeholder === null && !pickable.length) || (!ruleRefusal && !shown && pickable.length > 0)) && (staleTech
      // Another episode of the same title keeps the last box standing, dimmed, until its own lands.
      ? cloneElement(staleTech, { className: "detail-tech detail-tech-stale", role: "status", "aria-label": t("common.loading"), "aria-busy": true },
        <div className="detail-tech-stale-rows" inert>{staleTech.props.children}</div>)
      : <dl className="library-detail-source detail-skeleton detail-tech-skeleton" role="status" aria-label={t("common.loading")}>
        {TECH_SKELETON_ROWS.map((key) => <Fragment key={key}><dt>{t(key)}</dt><dd><i/></dd></Fragment>)}
        {added && <><dt>{t("detail.tech.added")}</dt><dd>{added}</dd></>}
      </dl>)}
    {techBox}
  </>;

  return <div className={`library-title-detail${posterColumn ? " has-poster" : ""}`}
    style={backdrop ? undefined : { backgroundImage: LIBRARY_HERO_EMPTY_GRADIENT }}>
    <DetailBackdrop url={backdrop}/>
    <div className="detail-top">
    {posterColumn && chipRow ? <div className="detail-chips">{chipRow}</div> : null}
    <div className="detail-top-grid">
    {posterColumn}
    <div className="detail-main">
    <DetailHero className="library-detail-hero"
      {...(chipRow && !posterColumn ? { chips: chipRow } : {})}
      gallery={trigger ? <button type="button" className={`gallery-open ${trigger.wide ? "wide" : "poster"}`} title={t("gallery.openHint")} onClick={() => trigger.open()}>
        <img key={trigger.image} src={trigger.image} alt="" onError={brokenPicture}/><span><Images/> {trigger.label}</span>
      </button> : undefined}
      copy={copy}/>
    {episodeCard}
    </div></div>
    {sourceError ? <div className="remote-error" role="alert">
      <span>{sourceError}</span>
      {onRetry && <button type="button" onClick={onRetry}>{t("home.retry")}</button>}
    </div> : sources === null ? (placeholder === undefined
      // The row a picked source will fill, at its own height: nothing below it moves when it lands.
      ? null : placeholder)
      : !pickable.length ? (placeholder === undefined ? <><p className="identify-hint">{t("mediaServer.noSources")}</p><p className="identify-hint">{onlineRefused ?? t("mediaServer.noSourcesHint")}</p></> : placeholder) : null}
    {/* A position the caller still holds for the previous row is one on its way for this one. */}
    {!savedPosition && (progressPending || Boolean(progress && selectedKey && progress.sourceKey !== selectedKey && progress.position > 0))
      && <div className="library-detail-progress detail-skeleton" aria-hidden="true"><i/></div>}
    {savedPosition && <div className="library-detail-progress">
      {fullDuration && <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} aria-label={t("player.position")}>
        <i style={{ width: `${percent}%` }}/>
      </div>}
      <span>{fullDuration
        ? t("library.savedPosition", { position: clock(savedPosition.position), duration: clock(savedPosition.duration) })
        : t("library.savedPositionUnknown", { position: clock(savedPosition.position) })}</span>
      {onClearProgress && <button type="button" className="icon-button" aria-label={t("home.forget")} title={t("home.forget")}
        disabled={clearing === selectedKey} onClick={() => selected && void clear(selected)}><RotateCcw/></button>}
    </div>}
    <div className="library-detail-actions">
      <div className="actions library-detail-play">
        {multiple ? <div className="split-button">
          <button ref={playRef} type="button" className="primary" disabled={!selected && !ruleRefusal} onClick={() => playOrChoose()}><CirclePlay/> {t("player.play")}</button>
          <button ref={arrowRef} type="button" className="split-button-toggle primary" aria-haspopup="dialog" aria-expanded={pickerOpen}
            aria-label={t("library.chooseSource")} title={t("library.chooseSource")} onClick={openPicker}><ChevronDown/></button>
        </div>
          : <button ref={playRef} type="button" className="primary" disabled={!selected && !ruleRefusal} onClick={() => playOrChoose()}><CirclePlay/> {t("player.play")}</button>}
      </div>
      {onSaveToLibrary && (onSaveElsewhere
        ? <div className="split-button library-detail-save">
          <button type="button" aria-label={t("save.toLibrary")} title={t("save.toLibrary")} disabled={!canSave}
            onClick={() => selected && canSave && onSaveToLibrary(selected)}><HardDrive/> <span className="library-detail-action-label">{t("save.toLibrary")}</span></button>
          <button type="button" className="split-button-toggle" aria-haspopup="dialog" aria-label={t("save.toLibraryElsewhere")} title={t("save.toLibraryElsewhere")} disabled={!canSaveElsewhere}
            onClick={() => selected && canSaveElsewhere && onSaveElsewhere(selected)}><ChevronDown/></button>
        </div>
        : <button type="button" aria-label={t("save.toLibrary")} title={t("save.toLibrary")} disabled={!canSave}
          onClick={() => selected && canSave && onSaveToLibrary(selected)}><HardDrive/> <span className="library-detail-action-label">{t("save.toLibrary")}</span></button>)}
      <div className="detail-secondary">
        {trailerShown
          ? <DetailTrailerButton trailer={trailer} secureMode={secureMode} onTrailer={onTrailer}/>
          : <DetailIcon icon={<Play/>} label={t("detail.action.trailer")} disabled aria-label={trailerStandIn ? t("common.loading") : t("detail.action.trailer")}/>}
        {savedPosition
          ? <DetailIcon icon={<ListRestart/>} label={t("detail.action.fromStart")} aria-label={t("player.playFromStart")} title={t("player.playFromStart")}
            onClick={() => playOrChoose(true)}/>
          : <DetailIcon icon={<ListRestart/>} label={t("detail.action.fromStart")} disabled
            aria-label={progressPending ? t("common.loading") : t("player.playFromStart")}/>}
        {onToggleWatched
          ? <DetailIcon icon={watched === undefined ? <RotateCcw/> : <Check/>} label={t("detail.action.watched")}
            {...(watched ? { className: "on" } : {})} aria-pressed={watched} disabled={watchedDisabled ?? false} aria-label={watchedName} title={watchedName} onClick={() => onToggleWatched()}/>
          : <DetailIcon icon={<Check/>} label={t("detail.action.watched")} disabled aria-label={progressPending ? t("common.loading") : t("mediaServer.markWatched")}/>}
        {onDownloadToDevice && (!deviceDisabled
          ? <DetailIcon icon={selectedPocketAction.kind === "remove" ? <Smartphone/> : <Download/>} {...(selectedPocketAction.kind === "remove" ? { className: "on" } : {})}
            label={selectedPocketAction.kind === "remove" ? t("common.remove") : t("detail.action.device")}
            aria-label={deviceLabel} title={deviceLabel}
            onClick={() => {
              if (!selected) return;
              if (pocket && selectedPocketTarget) void runPocketAction(pocket, selectedPocketTarget, () => {
                onDownloadToDevice(selected);
                return true;
              });
              else onDownloadToDevice(selected);
            }}/>
          : <DetailIcon icon={<Download/>} label={selectedPocketAction.kind === "saving" ? t("downloads.pocket.saving") : t("detail.action.device")} disabled
            aria-label={deviceStandIn ? t("common.loading") : deviceLabel} title={deviceLabel}/>)}
        {tv.available && tvRequest && <DetailIcon icon={<Tv/>} label={t("live.action")} aria-label={t("live.playOnTv")} title={t("live.playOnTv")}
          disabled={!onTv} onClick={() => { if (onTv) void tv.play(onTv); }}/>}
        {party.available && tvRequest && (!party.party || party.party.host) && <DetailIcon icon={<Users/>} label={t("party.action")} aria-label={t("party.title")} title={t("party.title")}
          disabled={!onTv || partyBusy} onClick={() => void playTogether()}/>}
        {favorite && <DetailFavoriteButton favorite={favorite.on} disabled={favorite.disabled} onToggle={favorite.toggle}
          {...(favorite.ariaLabel ? { ariaLabel: favorite.ariaLabel } : {})} {...(favorite.title ? { title: favorite.title } : {})}/>}
        {openLists && <DetailIcon icon={<ListPlus/>} label={t("detail.action.list")} aria-label={t("lists.addTo")} title={t("lists.addTo")} onClick={openLists}/>}
        {onOpenFolder && <DetailIcon icon={<FolderOpen/>} label={t("detail.action.folder")} aria-label={t("library.openFolder")} title={t("library.openFolder")} onClick={onOpenFolder}/>}
        {identify && <DetailIcon icon={<Sparkles/>} label={t("detail.action.identify")} data-action="identify" aria-label={identify.label} title={identify.label} disabled={identify.disabled ?? false} onClick={identify.run}/>}
        {onRefreshData && <DetailIcon icon={<RefreshCw/>} label={t("detail.action.refresh")} aria-label={t("remoteRefresh.action")} title={t("remoteRefresh.action")} disabled={refreshDataDisabled ?? false} onClick={onRefreshData}/>}
        {onRename && <DetailIcon icon={<Pencil/>} label={t("library.rename")} aria-label={t("library.rename")} title={t("library.rename")} disabled={moveDisabled ?? false} onClick={onRename}/>}
        {onMove && <DetailIcon icon={<FolderInput/>} label={t("library.move")} aria-label={t("library.move")} title={t("library.move")} disabled={moveDisabled ?? false} onClick={onMove}/>}
        {remove && <DetailIcon icon={<Trash2/>} label={t("common.delete")} aria-label={remove.label} title={remove.label} disabled={remove.disabled ?? false} onClick={remove.run}/>}
      </div>
    </div>
    {techPanel}</div>
    {episodes}
    {extras}
    {pickerOpen && <SourcePicker own={own} groups={groups} panel={sourceGroups} selected={selected} badgeOf={badgeOf} {...(addonPriority ? { priority: addonPriority } : {})}
      nativeLabel={nativeSourceLabel ?? t("sources.localFilter")} preferredLanguage={preferredLanguage ?? ""}
      sourceProfiles={sourceProfiles} defaultSort={defaultSort} {...(homeSort ? { homeSort } : {})}
      onSelect={choose} onSortPick={(stream) => setChosen({ identity: identityKey, key: sourceRowKey(stream) })} onClose={() => setPickerOpen(false)}/>}
  </div>;
}

/** The destination picker beside Play: the same dialog shell as Save to…, one row per playable
 *  source with the catalogue's own filters and rows. Clicking a row chooses it and closes; Escape
 *  returns to the arrow. */
function SourcePicker({ own, groups, panel, selected, badgeOf, nativeLabel, preferredLanguage, priority, sourceProfiles, defaultSort, homeSort, onSelect, onSortPick, onClose }: {
  priority?: Map<string, number>;
  own: Stream[];
  groups: LibrarySourceGroup[];
  panel?: LibrarySourcePanel;
  selected: Stream | null;
  badgeOf: (stream: Stream) => string;
  nativeLabel: string;
  preferredLanguage: string;
  sourceProfiles: SourceProfile[] | null;
  defaultSort: string;
  homeSort?: StreamOrder;
  onSelect: (stream: Stream) => void;
  /** A change of sorting picks the row that order would play, and the dialog stays open. */
  onSortPick: (stream: Stream) => void;
  onClose: () => void;
}) {
  useI18n();
  const overlayRef = useRef<HTMLDivElement | null>(null);
  useDialogFocus(overlayRef);
  useDialogViewport(overlayRef);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // The library panel is a container-query container, which would trap a fixed overlay inside it
  // and clip it; the dialog is portalled to the body so it covers the viewport as the shell intends.
  return createPortal(<div ref={overlayRef} tabIndex={-1} className="identify-overlay" role="dialog" aria-modal="true" aria-label={t("library.chooseSource")}
    onKeyDown={(event) => {
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); return; }
    }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="panel identify-card dialog-split library-source-card">
      <div className="identify-head">
        <h2>{t("library.chooseSource")}</h2>
        <button type="button" className="icon-button" aria-label={t("common.close")} onClick={onClose}><X/></button>
      </div>
      <div className="dialog-body">
        <p className="identify-hint">{t("mediaServer.versionsHint")}</p>
        <SourceChooser lead={own} leadLabel={nativeLabel} groups={groups} {...(panel ? { panel } : {})}
          selected={selected} onSelect={onSelect} preferredLanguage={preferredLanguage} badgeOf={badgeOf} {...(priority ? { priority } : {})}
          sourceProfiles={sourceProfiles} defaultSort={defaultSort} {...(homeSort ? { homeSort } : {})} onSortPick={onSortPick}
          listClassName="stream-list remote-streams library-source-list"/>
      </div>
      <footer className="dialog-foot">
        <button type="button" onClick={onClose}>{t("common.close")}</button>
      </footer>
    </div>
  </div>, document.body);
}

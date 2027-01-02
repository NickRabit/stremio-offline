import { coverInApp } from "./embedded";
import { enterPlayerFullscreen, exitPlayerFullscreen, playerIsFullscreen, supportsPlayerFullscreen } from "./player-fullscreen";
import { exitPictureInPicture, inPictureInPicture, nativeVideoPresentation, pictureInPictureFacts, pictureInPictureSupported, togglePictureInPicture } from "./player-presentation";
import type Hls from "hls.js";
import { openProtected, type ProtectedFailure, type ProtectedPlayer } from "./protected-player";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from "react";
import { AudioLines, Captions, CaptionsOff, Check, ChevronDown, ChevronLeft, ChevronRight, Download, HardDrive, ListVideo, Star, Gauge, Maximize, Minimize, Pause, PictureInPicture2, Play, RectangleHorizontal, RotateCcw, RotateCw, Settings, SlidersHorizontal, SkipBack, SkipForward, Trash2, Tv, Users, Volume2, Moon, VolumeX, X, ZoomIn } from "lucide-react";
import { ApiError, api, describeError, guardChildRequest, styledSubtitleUrl, subtitleUrl } from "./api";
import { useChildMode } from "./child-mode";
import { useDialogFocus } from "./dialog-focus";
import { hlsIfLoaded, loadHls } from "./hls-loader";
import { pickOnlineTracks, sameTrack } from "./online-playback";
import { sidecarFrom, styledSidecarOf, watchSidecar } from "./player-sidecar";
import { styledSubtitlesSupported } from "./ass-canvas";
import { StyledSubtitles } from "./StyledSubtitles";
import { label, languageCode, pickAddonSubtitle } from "./languages";
import { hostOf, report } from "./diagnostics";
import { releaseMediaElement, AHEAD_CATCHUP_MS, hlsPlayerConfig, ignoreHlsErrorDuringRestart, planDecodeRecovery, planSeek, recordDecodeRecover, recordMediaReset, type MediaReset, watchDirectStart, watchAfterReset, watchRemuxStart, waitForSeekable, reloadOnceListed, endedByJump } from "./player-hls";
import { clampVolume, readVolume, writeVolume } from "./player-volume";
import { formatZoom, parseZoom, readZoom, writeZoom, ZOOMS, type Zoom } from "./player-zoom";
import { playerShortcut } from "./player-shortcuts";
import { parseSleep, SLEEP_MINUTES, sleepValue, type Sleep } from "./player-sleep";
import { applySpeed, formatSpeed, parseSpeed, readSpeed, SPEEDS, stepSpeed, writeSpeed, type Speed } from "./player-speed";
import { bindMediaSession, claimMediaSession, clearMediaSession, mediaPositionState, mediaSession, ownsMediaSession, releaseMediaSession, setMediaMetadata } from "./player-media-session";
import { PlaybackWakeLock, screenWakeLock } from "./playback-wake-lock";
import { initialPlaybackPosition, progressToSave } from "./player-progress";
import { reserveProgressSave } from "./progress-wait";
import { remoteVersionKey, versionSavedRow } from "./source-progress";
import { SourceChooser } from "./SourceChooser";
import { inDevice, keptSubtitle } from "./device-library";
import { pocketSaveAction, runPocketAction, usePocket, type PocketTarget } from "./pocket";
import type { StreamOrder } from "./streams";
import type { LibrarySourceGroup, LibrarySourcePanel } from "./library-sources";
import { detectCapabilities } from "./capabilities";
import { languageName, serverText, t, useI18n, type Key } from "./i18n";
import { CHANNELS, playingBadges } from "./player-badges";
import { chapterAt, chapterLabel } from "./player-chapters";
import { endsAt, formatTimeOfDay } from "./player-clock";
import { activeSegment, fitSegments, introQueryOf, upNextPoint, type SegmentKind } from "./player-segments";
import { shouldAskStillWatching, STILL_WATCHING_TIMEOUT_MS } from "./still-watching";
import { useLiveTv } from "./LiveTv";
import { fmt, TimelineBar } from "./TimelineBar";
import { namedTitle, tvRequest } from "./live-tv";
import { PartyPanel, useParty } from "./Party";
import { startsAfterTouch, usePartySeat } from "./party-player";
import { sameTitle, type PartyPlayer } from "./party-sync";
import type { Capabilities, IntroSegments, LiveTitle, OnlineAccess, PlaybackChapter, PlaybackMode, PlaybackSession, SourceProfile, StillWatching, Stream, Subtitle, Track, UpNextAt } from "./types";
import { toCssPx } from "./ui-scale";
import { SubtitleText, effectiveSubtitleStyle, subtitleStyleVars, type SubtitleStyle } from "./subtitle-style";
import { pickReplaySubtitle, replayAfterSkip, replayAtPosition, replayShowing, type SubtitleReplay } from "./subtitle-replay";
import { readSound, soundEligible, writeSound, type SoundPrefs } from "./player-sound";
import { elementCaptured, usePlayerSound } from "./use-player-sound";
import { closeDeviceFile, deviceFilesOn, deviceFileSkills, openDeviceFile, watchStanding, type DeviceFile } from "./device-files";
import { handOver as sendToAirPlay, useAirPlay, type AirPlayFilm, type AirPlayReturn } from "./airplay";
import { safariAirPlay } from "./safari-airplay";
import { SafariTelevision, type TelevisionControls } from "./SafariTelevision";

/** A start with more is refused whole; the rest keep playing under the ids they were listed with. */
const SUBTITLE_IDS_LIMIT = 100;
/** The server puts no more subtitles than this into a stream for a television. */
const AIRPLAY_TEXTS = 60;
const SIDECAR_SEEK_DEBOUNCE_MS = 600;
const SIDECAR_SEEK_RETRY_MS = [1_000, 2_000, 4_000, 8_000, 15_000];

interface PlaybackHandoff {
  audioTrack: number;
  subtitleTrack: number | null;
  quality: number | null;
  subtitleDelay: number;
  addonSubtitle: Subtitle | null;
  addonSubtitleIndex: number | null;
  subtitlesHidden: boolean;
  /** The subtitles came by themselves, the viewer did not choose them. */
  autoSubtitle: boolean;
}

type SubtitleHandoff = Pick<PlaybackHandoff, "addonSubtitle" | "addonSubtitleIndex">;

type AutoSync =
  | { key: string; state: "measuring" }
  | { key: string; state: "shifted"; sync: number; stretch: number; undone: boolean }
  | { key: string; state: "inStep" | "unsure" };

function carriedSubtitle(handoff: SubtitleHandoff | null, available: readonly Subtitle[]): Subtitle | null {
  if (!handoff?.addonSubtitle) return null;
  const chosen = handoff.addonSubtitle;
  const matches = (subtitle: Subtitle) => subtitle.lang === chosen.lang && subtitle.addonName === chosen.addonName;
  const indexed = handoff.addonSubtitleIndex === null ? undefined : available[handoff.addonSubtitleIndex];
  return indexed && matches(indexed) ? indexed : available.find(matches) ?? null;
}

/** The title's sources as the place that plays it holds them: the rows it leads with, every other
 *  group of the title, and the two actions over them. The host reads the groups through
 *  `useLibrarySources`, whose `open` is what this panel flips. */
export interface PlayerSources {
  /** The rows this place leads with: the file on screen, the row that started the play. */
  lead: Stream[];
  leadLabel: string;
  /** Every other group of the title, from `useLibrarySources`. */
  groups: LibrarySourceGroup[];
  panel?: LibrarySourcePanel;
  /** Called when the viewer opens the Sources panel: the host flips the hook's `open`. */
  onOpen: () => void;
  /** Starts another source at the position the one on screen reached. The position is 0 when the
   *  playing length says the new source cannot hold it. */
  /** No position means the saved one: the source left never got as far as reading it. */
  onSwitch: (stream: Stream, positionSeconds: number | undefined) => Promise<void> | void;
}

interface Props { /** The title a television is asked for; a library file or a media-server version names itself. */
  tvTitle?: LiveTitle | null; previousTitle?: string; onPrevious?: () => Promise<boolean>; nextTitle?: string; nextBusy?: boolean; onNext?: () => Promise<boolean>; autoNext?: boolean; open: boolean; title: string; stream: Stream | null; subtitles: Subtitle[]; subtitleLanguage: string; secondSubtitleLanguage?: string; subtitleMenuPreferredOnly?: boolean; askUnderstood?: boolean; subtitleAutoSync?: boolean; styledSubtitles?: boolean; audioLanguage: string; secondAudioLanguage?: string; onPreferences?: (preferences: { audioLanguage?: string; subtitleLanguage?: string | null }) => void; progressKey?: string; progressPoster?: string; progressAddonKey?: string; favorite?: boolean; fromBeginning?: boolean; onToggleFavorite?: () => void; onDownload: () => Promise<boolean>; onSaveElsewhere?: () => void; onDeviceDownload: () => Promise<boolean>; pocketTarget?: PocketTarget; onProgressSaved?: (key: string) => void; onClose: () => void; upNextAt?: UpNextAt; skipSegmentsAuto?: boolean; skipBackSubtitles?: boolean; stillWatching?: StillWatching; shuffle?: boolean;
  /** The catalogue title on screen (`series:tt…:1:2`) when the progress key names a library file instead. */
  catalogueKey?: string;
  /** The playing title's sources; absent for a place that offers none at all. */
  sources?: PlayerSources;
  /** Where a freshly handed source starts; a switch carries the position it was chosen at. */
  startAtSeconds?: number;
  sourceProfiles?: SourceProfile[] | null;
  defaultSort?: string;
  homeSort?: StreamOrder;
  subtitleStyle?: SubtitleStyle;
  subtitleStyleHdr?: SubtitleStyle;
}


const PARTY_SEEK_MS = 350;
/** The lengths are compared once both have settled after a change of source or title. */
const CUT_SETTLE_MS = 1_500;
const CUT_SHOWN_MS = 12_000;
const NO_PLAYER: PartyPlayer = {
  position: () => 0, busy: () => true, failed: () => false, ready: () => false, paused: () => true, ended: () => false, direct: () => true, covers: () => false,
  play: async () => undefined, pause: () => undefined, seek: () => undefined, setRate: () => undefined, mustPlayFirst: () => false,
};
/** `series:tt…:1:2` as the pair a title is named by. */
const catalogueKeyTitle = (key: string | undefined) => {
  const at = key?.indexOf(":") ?? -1;
  return key && at > 0 ? { type: key.slice(0, at), id: key.slice(at + 1) } : null;
};

const newRemotePlayId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");

const supports = (type: string) => {
  try { if (typeof MediaSource !== "undefined" && MediaSource.isTypeSupported) return MediaSource.isTypeSupported(type); } catch { /* MSE may be unavailable */ }
  try { return document.createElement("video").canPlayType(type) !== ""; } catch { return false; }
};
const capabilities = (): Capabilities => ({
  ...detectCapabilities(supports, navigator.userAgent, navigator.maxTouchPoints), startsInside: true,
});

const MODE_KEY: Record<PlaybackMode, Key> = {
  direct: "player.mode.direct",
  remux: "player.mode.direct",
  transcode: "player.mode.transcode",
};

const SHORT_END_RESTARTS = 3;
const SHORT_END_PROGRESS_S = 60;
const PAUSED_REPORT_MS = 15_000;
/** How long one wait may take before another source is offered beside it. The wait itself goes on:
 *  a slow source still starts. */
const SLOW_SOURCE_MS = 6_000;

/** Target transcode qualities; the values must match QUALITY_BITRATE on the server. */
const QUALITIES = [1080, 720, 480];
/** Seconds into a conversion's playlist that the server hands over: two 2 s segments. */
const CONVERSION_SETTLE_S = 4;
/** How long a stall in that stretch may last before it counts after all: a handover hiccup is
 *  over within about a second, a link that cannot deliver is not. */
const EARLY_STALL_GRACE_MS = 2_000;
/** After a seek the element may wait for data at the new spot -- Safari reports the seek done
 *  before it has any -- so a stall within this long of it, before playback resumed, is the seek
 *  loading. It counts only when playback has not resumed SEEK_STALL_GRACE_MS later. */
const SEEK_SETTLE_MS = 10_000;
const SEEK_STALL_GRACE_MS = 4_000;
/** Safari may play one frame at the new spot and wait again; that is still the seek loading. */
const SEEK_RESUME_SETTLE_MS = 1_000;
const effectiveQuality = (quality: number | null, limit: number | null | undefined) =>
  quality === null ? limit ?? null : limit == null ? quality : Math.min(quality, limit);
const lowerQuality = (quality: number | null, limit?: number | null) => {
  const current = effectiveQuality(quality, limit);
  return current === null || current === 1080 ? 720 : current === 720 ? 480 : null;
};

/** The language by its name, as the rest of the app writes it; a tag no table knows stays as it is. */
const trackLanguage = (tag?: string) => {
  const code = languageCode(tag);
  return /^[a-z]{2}$/.test(code) ? languageName(code) : label(tag);
};

/** Files routinely tag several tracks with the same language, so a track has to be
 *  recognisable by something else as well. */
/** A track by the number the server gives it. Picture subtitles are left out of the list, so that is not its place in it. */
const numbered = <T extends { index: number }>(tracks: readonly T[], index: number) => tracks.find((track) => track.index === index);

const trackLabel = (track: Track) => {
  const parts = [trackLanguage(track.language)];
  if (track.title && !(track.forced && /^forced$/i.test(track.title.trim()))) parts.push(track.title);
  if (track.channels) parts.push(CHANNELS[track.channels] ?? `${track.channels}ch`);
  if (track.forced) parts.push(t("tv.subtitleForced"));
  return track.codec ? `${parts.join(" · ")} (${track.codec})` : parts.join(" · ");
};

/** React does not listen on a `track`, so whether its file arrived is asked of the element itself. */
function SubtitleTrack({ src: address, kept, srcLang, label: name, onSettled }: {
  src: string;
  /** The film is in this device, and its subtitles with it. */
  kept: boolean;
  srcLang?: string; label: string; onSettled: (loaded: boolean) => void;
}) {
  const [src, setSrc] = useState(kept ? "" : address);
  const element = useRef<HTMLTrackElement>(null);
  const settled = useRef(onSettled);
  settled.current = onSettled;
  useEffect(() => {
    if (!kept) return;
    let live = true, made = "";
    void keptSubtitle(address).then((text) => {
      if (!live) return;
      if (text === undefined) { settled.current(false); return; }
      made = URL.createObjectURL(new Blob([text], { type: "text/vtt" }));
      setSrc(made);
    });
    return () => { live = false; if (made) URL.revokeObjectURL(made); };
  }, []);
  useEffect(() => {
    const track = element.current;
    if (!track) return;
    const loaded = () => settled.current(true);
    const failed = () => settled.current(false);
    track.addEventListener("load", loaded);
    track.addEventListener("error", failed);
    return () => { track.removeEventListener("load", loaded); track.removeEventListener("error", failed); };
  }, [src]);
  return src ? <track ref={element} kind="subtitles" src={src} srcLang={srcLang} label={name} default /> : null;
}

/** Room for three lines of subtitles under the picture of an upright phone. */
const SUBTITLE_ROOM_PX = 80;
/** The empty strip under a picture that does not fill the height of the screen. */
const pictureGap = (screen: { width: number; height: number }, { videoWidth, videoHeight }: { videoWidth: number; videoHeight: number }): number | null =>
  videoWidth > 0 && videoHeight > 0 ? Math.max(0, (screen.height - screen.width * videoHeight / videoWidth) / 2) : null;
const SUBTITLE_DELAY_STEP_S = 0.25;
const SUBTITLE_DELAY_LIMIT_S = 30;

const isSessionGone = (value: unknown): boolean =>
  value instanceof ApiError && (value.code === "RESOURCE_NOT_FOUND" || value.messageKey === "err.playbackSessionGone");

/** A start names nothing but its source: the server either let the id expire or, after a restart,
 *  never heard of it. Either way the row has to be found again in a fresh list. */
const sourceIdGone = (value: unknown): boolean =>
  value instanceof ApiError && (value.code === "RESOURCE_EXPIRED" || value.code === "RESOURCE_NOT_FOUND");

/** How long the player asks whether the viewer understands a sound nothing names. */
const SOUND_OFFER_MS = 15_000;

/** A proxy in front of a server that is starting answers for it with one of these. */
const serverUnreachable = (value: unknown): boolean => value instanceof ApiError
  && (value.code === "NETWORK_ERROR" || [408, 502, 503, 504].includes(value.status));

/** A copy kept in the phone carries its sounds inside: the player switches them itself, without a conversion. */
const soundsInside = (session: PlaybackSession) => /^(--this-device--)?pocket-/.test(session.id) && session.audioTracks.length > 1;

/** A file of the library outlives its id: a server that restarted gives it a new one. */
const startSource = async (stream: Stream, ...rest: Tail<Parameters<typeof api.startPlayback>>) => {
  if (stream.kind === "online") return api.startOnline(stream);
  try {
    return await api.startPlayback(stream, ...rest);
  } catch (value) {
    if (!stream.localPath || !sourceIdGone(value)) throw value;
    return api.startPlayback(await api.librarySource(stream.localPath), ...rest);
  }
};
type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never;

/** Keeps the keyboard in the player: Enter would press the tile behind it and start the film again. */
function PlayerFocus({ overlay }: { overlay: RefObject<HTMLDivElement | null> }) {
  useDialogFocus(overlay);
  // On the player itself rather than its first button, which Enter would press just the same.
  useEffect(() => { overlay.current?.focus({ preventScroll: true }); }, [overlay]);
  return null;
}

const SERVER_RETRY_MS = 2_000;
const SERVER_AWAY_LIMIT_MS = 180_000;

const SKIP_KEY: Record<SegmentKind, Key> = {
  intro: "player.skipIntro",
  recap: "player.skipRecap",
  outro: "player.skipOutro",
};

/** One addon often lists several subtitles in one language: only a number tells them apart. */
const addonSubtitleLabels = (subtitles: Subtitle[]) => {
  const names = subtitles.map(addonSubtitleLabel);
  return names.map((name, index) => names.indexOf(name) === names.lastIndexOf(name)
    ? name : `${name} (${names.slice(0, index + 1).filter((other) => other === name).length})`);
};

const addonSubtitleLabel = (subtitle: Subtitle) =>
  `${t(subtitle.embedded ? "player.embedded" : "player.fromAddon")} · ${trackLanguage(subtitle.lang)}${subtitle.addonName ? ` · ${subtitle.addonName}` : ""}`;

export function Player({ tvTitle = null, previousTitle, onPrevious: ownPrevious, nextTitle: ownNextTitle, nextBusy, onNext: ownNext, autoNext: ownAutoNext, open, title, stream, subtitles, subtitleLanguage, secondSubtitleLanguage = "en", subtitleMenuPreferredOnly = false, askUnderstood = false, subtitleAutoSync = false, styledSubtitles = false, audioLanguage, secondAudioLanguage = "en", onPreferences, progressKey, progressPoster, progressAddonKey, favorite, fromBeginning = false, onToggleFavorite, onDownload, onSaveElsewhere, onDeviceDownload, pocketTarget, onProgressSaved, onClose, sources, startAtSeconds, sourceProfiles = null, defaultSort, homeSort, upNextAt, skipSegmentsAuto: ownSkipSegments = false, skipBackSubtitles = false, stillWatching, shuffle = false, catalogueKey, subtitleStyle, subtitleStyleHdr }: Props) {
  const { child, pocket: withoutServer = false } = useChildMode();
  const pocket = usePocket();
  // Subscribes the whole overlay to the language, so a switch behind it redraws every label.
  useI18n();
  const partyAccount = useParty();
  const [partyOpen, setPartyOpen] = useState(false);
  const [partyBusy, setPartyBusy] = useState(false);
  const partyPlayerRef = useRef<PartyPlayer>(NO_PLAYER);
  const partyTitles = [namedTitle(catalogueKeyTitle(catalogueKey)), tvTitle, tvRequest(stream, tvTitle)?.title];
  const [partyLength, setPartyLength] = useState(0);
  const seat = usePartySeat(partyPlayerRef, { open, source: stream?.sourceId, titles: partyTitles, duration: partyLength });
  const party = seat.party;
  const seatRef = useRef(seat);
  seatRef.current = seat;
  // Nobody has a speed, a skipped intro or a next episode of their own while watching together.
  const onPrevious = party ? undefined : ownPrevious;
  const onNext = party ? seat.next : ownNext;
  const nextTitle = party ? party.next : ownNextTitle;
  const autoNext = party ? party.host && (ownAutoNext || !ownNext) : ownAutoNext;
  const skipSegmentsAuto = !party && ownSkipSegments;
  const [subtitleIds, setSubtitleIds] = useState<Record<string, string>>({});
  const onProgressSavedRef = useRef(onProgressSaved);
  onProgressSavedRef.current = onProgressSaved;
  const overlayRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** The panel's own pages: the settings, or the chapter list opened from them. */
  const [settingsView, setSettingsView] = useState<"main" | "chapters">("main");
  useEffect(() => { if (open) return coverInApp("player"); }, [open]);
  useEffect(() => { if (!settingsOpen) setSettingsView("main"); }, [settingsOpen]);
  const settingsPageRef = useRef<HTMLButtonElement>(null);
  const shownSettingsRef = useRef({ open: settingsOpen, view: settingsView });
  // The button that turned the page is gone with it, and the focus would leave the panel.
  useEffect(() => {
    const before = shownSettingsRef.current;
    shownSettingsRef.current = { open: settingsOpen, view: settingsView };
    if (before.open && settingsOpen && before.view !== settingsView) settingsPageRef.current?.focus();
  }, [settingsOpen, settingsView]);
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [sourceFailure, setSourceFailure] = useState("");
  const [sourceBusy, setSourceBusy] = useState<string | null>(null);
  const [pictureFilled, setPictureFilled] = useState(false);
  const [browserFullscreen, setBrowserFullscreen] = useState(false);
  const [volume, setVolume] = useState(readVolume);
  const [muted, setMuted] = useState(false);
  const loudVolumeRef = useRef(volume || 1);
  if (volume > 0) loudVolumeRef.current = volume;
  const silent = muted || volume === 0;
  /** The sound went off during this film: subtitles that are off or hidden show until it is back. */
  const [quiet, setQuiet] = useState(false);
  const [sleep, setSleep] = useState<Sleep>(null);
  const sleepRef = useRef<Sleep>(null);
  sleepRef.current = sleep;
  const handedOverRef = useRef(false);
  /** The television plays what this page sent it, so the place is still saved from here. */
  const savesHereRef = useRef(false);
  const televisionRef = useRef<TelevisionControls | null>(null);
  const [television, setTelevision] = useState<{ film: AirPlayFilm; sounds: Track[]; done: (answer: AirPlayReturn) => void } | null>(null);
  const airPlayGenerationRef = useRef(0);
  const airPlayErrorRef = useRef(false);
  const remoteReportRef = useRef<{ stop: () => void; start: () => void } | null>(null);
  const playerStreamRef = useRef(stream);
  playerStreamRef.current = stream;
  const [slept, setSlept] = useState(false);
  /** The timer has paused the film and nobody has touched anything since: a start, a seek or a
   *  recovery that was under way must not set it going again. */
  const sleepHeldRef = useRef(false);
  const autoPlay = (video: HTMLVideoElement) => {
    if (sleepHeldRef.current || handedOverRef.current) return;
    void video.play().catch(() => { if (video === videoRef.current && video.paused && !seekInFlightRef.current) setPaused(true); });
  };
  const [ownSpeed, setSpeedState] = useState<Speed>(() => readSpeed());
  const speed: Speed = party ? 1 : ownSpeed;
  const [soundPrefs, setSoundPrefs] = useState<SoundPrefs>(() => readSound());
  const speedRef = useRef(speed);
  speedRef.current = speed;
  // The picture's zoom on top of Fit or Fill screen, kept by this browser like the speed.
  const [zoom, setZoomState] = useState<Zoom>(() => readZoom());
  const setZoom = (next: Zoom) => {
    setZoomState(next);
    writeZoom(next);
  };
  const setSpeed = (next: Speed) => {
    if (seatRef.current.party) return;
    if (next <= 1) setSpeedHint(false);
    setSpeedState(next);
    speedRef.current = next;
    writeSpeed(next);
  };
  const videoRef = useRef<HTMLVideoElement>(null);
  /** Raised to get a new video element in place of the one on screen. */
  const [elementKey, setElementKey] = useState(0);
  const [soundVideo, setSoundVideo] = useState<HTMLVideoElement | null>(null);
  const bindVideo = useCallback((video: HTMLVideoElement | null) => {
    videoRef.current = video;
    setSoundVideo(video);
  }, []);
  const audioPreferenceRef = useRef(audioLanguage);
  const subtitlePreferenceRef = useRef<string | null>(subtitleLanguage);
  const autoSubtitleRef = useRef(true);
  /** The audio language the start told the server the viewer understands. `applySession` moves
   *  `audioPreferenceRef` to the language now playing, so an addon fill that read it afterwards
   *  would always find the dialogue "understood" and never put a subtitle on. */
  const startUnderstoodRef = useRef<string | undefined>(audioLanguage);
  const [allSubtitleLanguages, setAllSubtitleLanguages] = useState(false);
  const [upNext, setUpNext] = useState(false);
  const [upNextSeconds, setUpNextSeconds] = useState(5);
  const [stillAsk, setStillAsk] = useState(false);
  const [rawSegments, setSegments] = useState<IntroSegments | null>(null);
  const autoSkippedRef = useRef<Set<SegmentKind>>(new Set());
  const previousPositionRef = useRef(0);
  const thresholdDismissedRef = useRef(false);
  const advancingRef = useRef(false);
  const autoAdvancesRef = useRef(0);
  /** The party's next episode comes from this countdown, not from a viewer. */
  const ranOutRef = useRef(false);
  const noteInput = () => { autoAdvancesRef.current = 0; sleepHeldRef.current = false; };
  const onNextRef = useRef(onNext);
  onNextRef.current = onNext;
  const onPreviousRef = useRef(onPrevious);
  onPreviousRef.current = onPrevious;
  const nextBusyRef = useRef(nextBusy);
  nextBusyRef.current = nextBusy;
  const toggleRef = useRef<() => void>(() => undefined);
  const seekToRef = useRef<(target: number) => void>(() => undefined);
  const skipBackRef = useRef<(seconds: number) => void>(() => undefined);
  const mediaOwnerRef = useRef(Symbol("player"));
  const mediaOpenedRef = useRef(false);
  const mediaHandlersCleanupRef = useRef<(() => void) | null>(null);

  const cancelNext = () => { setUpNext(false); setUpNextSeconds(5); };
  const dismissNext = () => {
    thresholdDismissedRef.current = true;
    cancelNext();
  };
  /** `automatic`: the countdown ran out. Only a hand-off that really happened counts towards
   *  Still watching?; one that failed or was already under way leaves the count alone. */
  const startNext = async (automatic = false) => {
    const advance = onNextRef.current;
    if (advancingRef.current || !advance) return;
    if (automatic && (handedOverRef.current || sleepHeldRef.current || sleepRef.current === "end")) return;
    advancingRef.current = true;
    setError("");
    setUpNext(false);
    // A hand-off that fails leaves the viewer where they are: closing the player behind their
    // back would take the error message with it, and the transport still has the button.
    ranOutRef.current = automatic;
    try {
      const advanced = await advance();
      if (advanced) {
        if (automatic) autoAdvancesRef.current += 1;
        return;
      }
      ranOutRef.current = false;
      if (advanced === undefined) return;
      report("WARN", "The next episode could not be started", { title, stream: stream?.kind });
      setError(t("player.noOtherSource"));
    } catch (failure) {
      const message = failure instanceof Error ? failure.message : String(failure);
      report("ERROR", `The next episode could not be started: ${message}`, { title, stream: stream?.kind });
      setError(describeError(failure));
    } finally { advancingRef.current = false; }
  };

  /** Together only the host's device counts down; the others are shown what may follow. */
  const countsDown = autoNext === true;
  useEffect(() => {
    if (!upNext || !countsDown) return;
    const deadline = Date.now() + 5000;
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setUpNextSeconds(remaining);
      if (remaining === 0) void startNext(true);
    };
    tick();
    const timer = window.setInterval(tick, 200);
    return () => clearInterval(timer);
  }, [upNext, countsDown]);

  useEffect(() => {
    cancelNext();
    autoSkippedRef.current.clear();
    previousPositionRef.current = 0;
    thresholdDismissedRef.current = false;
    setStillAsk(false);
  }, [stream, progressKey]);
  useEffect(() => { setAllSubtitleLanguages(false); }, [stream]);

  useEffect(() => {
    setSegments(null);
    const query = introQueryOf(catalogueKey ?? progressKey);
    if (!query) return;
    const controller = new AbortController();
    void api.introSegments(query, controller.signal).then(
      (next) => { if (!controller.signal.aborted) setSegments(next); },
      () => undefined,
    );
    return () => controller.abort();
  }, [stream, progressKey, catalogueKey]);

  // Track choices and a running countdown belong to the film on screen. The player outlives
  // its overlay, so both are dropped when it closes instead of following the viewer to the
  // next title.
  useEffect(() => {
    if (!open) {
      cancelNext();
      setStillAsk(false);
      return;
    }
    autoAdvancesRef.current = 0;
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const overlay = overlayRef.current;
    window.addEventListener("keydown", noteInput, true);
    overlay?.addEventListener("pointerdown", noteInput);
    overlay?.addEventListener("wheel", noteInput, { passive: true });
    return () => {
      window.removeEventListener("keydown", noteInput, true);
      overlay?.removeEventListener("pointerdown", noteInput);
      overlay?.removeEventListener("wheel", noteInput);
    };
  }, [open]);
  // While closed, the next film starts from the account's languages. They can arrive after the
  // player is mounted (settings load after sign-in) or change in the settings meanwhile.
  useEffect(() => {
    if (open) return;
    audioPreferenceRef.current = audioLanguage;
    subtitlePreferenceRef.current = subtitleLanguage;
  }, [open, audioLanguage, subtitleLanguage]);

  // The overlay is unmounted whenever the player closes, so the element's own volume is back to
  // the browser's default on every open: the remembered one is applied here instead. Listening
  // for `volumechange` is what keeps the slider and the memory in step with keys and the system
  // mixer, which change the element without going through the range input.
  useEffect(() => {
    if (!open) return;
    const video = videoRef.current;
    if (!video) return;
    video.volume = volume;
    video.muted = muted;
    const remember = () => {
      setMuted(video.muted);
      setVolume((current) => {
        const next = clampVolume(video.volume);
        if (Math.abs(next - current) < 0.001) return current;
        writeVolume(next);
        return next;
      });
    };
    video.addEventListener("volumechange", remember);
    return () => video.removeEventListener("volumechange", remember);
  }, [open, volume, muted, elementKey]);

  // A film opened with the volume already down says nothing about subtitles; turning it down does.
  const wasSilentRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (!open) {
      wasSilentRef.current = null;
      setMuted(false);
      setQuiet(false);
      return;
    }
    if (!silent) setQuiet(false);
    else if (wasSilentRef.current === false) setQuiet(true);
    wasSilentRef.current = silent;
  }, [open, silent]);
  const toggleMuted = () => {
    if (!silent) { setMuted(true); return; }
    setMuted(false);
    if (volume === 0) { setVolume(loudVolumeRef.current); writeVolume(loudVolumeRef.current); }
  };

  useEffect(() => {
    if (!open) return;
    const video = videoRef.current;
    if (!video) return;
    const apply = () => applySpeed(video, speedRef.current);
    apply();
    video.addEventListener("loadedmetadata", apply);
    return () => video.removeEventListener("loadedmetadata", apply);
  }, [open, elementKey]);

  useEffect(() => {
    if (!open) return;
    const video = videoRef.current;
    if (video) applySpeed(video, speed);
  }, [open, speed, elementKey]);

  const hlsRef = useRef<Hls | null>(null);
  const protectedRef = useRef<ProtectedPlayer | null>(null);
  const openingRef = useRef<AbortController | null>(null);
  const leavingRef = useRef<Promise<void> | null>(null);
  const onlineFailedRef = useRef<(failure: ProtectedFailure) => void>(() => undefined);
  /** The tracks an online film plays with, for the playback that takes over from a lost one. */
  const onlineChoiceRef = useRef<{ audio?: Track; subtitle?: Track | null }>({});
  /** Bumped by every attach, so one still waiting for hls.js knows a later one replaced it. */
  const attachSeqRef = useRef(0);
  const sessionRef = useRef<string | null>(null);
  const remotePlayIdRef = useRef<string | null>(null);
  const lastRemoteReportAt = useRef(Date.now());
  const modeRef = useRef<PlaybackMode>("transcode");
  /** Film time of the element's zero. */
  const offsetRef = useRef(0);
  /** Where in the element's own time a copied picture is wanted from, until the element gets there. */
  const startInsideRef = useRef(0);
  /** A move within the converted part that waits for the conversion to get there. */
  const catchingUpRef = useRef(false);
  const probeDurationRef = useRef(0);
  const timeRef = useRef(0);
  const seekingRef = useRef(false);
  const seekInFlightRef = useRef(false);
  /** Bumped by every stream attached, so an answer that a later one overtook can tell. */
  const sourceEpochRef = useRef(0);
  /** The URL of that stream, set in the same step: the rendered descriptor may lag behind it. */
  const attachedUrlRef = useRef<string | null>(null);
  const pendingSeekRef = useRef<number | null>(null);
  const seekEpochRef = useRef(0);
  const catchupRef = useRef(0);
  const decodeRecoversRef = useRef<number[]>([]);
  const shortEndsRef = useRef(0);
  const serverAwayRef = useRef(false);
  const holdForServerRef = useRef(async (_failed: string, _resume: () => void) => {});
  const lastTickRef = useRef({ position: 0, at: 0 });
  /** Where a direct stream stopped having any film, once it jumped from there to its end. */
  const cutShortAtRef = useRef<number | null>(null);
  const shortRestartFromRef = useRef<number | null>(null);
  const shortRestartRef = useRef(false);
  const recoverFromDecodeRef = useRef<(reason: string) => void>(() => undefined);
  /** Once playback is given up, the element and hls.js must stop, or they keep failing
   * every few seconds and flood the log with the same error until the window is closed. */
  const abandonedRef = useRef(false);
  const escalateRef = useRef(false);
  /** A direct stream the element refused before a single frame played gets one escalated session. */
  const playedRef = useRef(false);
  const directRefusedRef = useRef(false);
  /** The escalation under way is for a direct start that never loaded, which a copy can still fix. */
  const escalateStalledRef = useRef(false);
  /** A copy asked for because the direct stream never loaded: refused too, it is transcoded. */
  const stalledCopyRef = useRef(false);
  const cancelDirectWatchRef = useRef<(() => void) | null>(null);
  /** Where a direct stream is to start once its metadata arrives; a conversion asked for before
   *  then starts there too, not at zero. */
  const directStartRef = useRef(0);
  const lostRecoveredRef = useRef(false);
  /** Seconds an online film has played since a recovery; another is allowed only after some of them. */
  const lostPlayedRef = useRef(0);
  const lostWhilePausedRef = useRef(false);
  /** Writes the title's position now. A media-server version without a title reports its own. */
  const saveNowRef = useRef<() => Promise<void>>(async () => undefined);
  /** A new session is already being obtained for the lost one, possibly through a renewed source. */
  const recoveryInFlightRef = useRef(false);
  const sourceHandoffRef = useRef<{
    sourceId: string;
  } & PlaybackHandoff | null>(null);
  const pendingSubtitleRef = useRef<({
    sourceId: string;
  } & SubtitleHandoff) | null>(null);
  const checkSessionRef = useRef<() => void>(() => undefined);
  const recoverLostSessionRef = useRef<(reason: string, failed: string) => void>(() => undefined);
  /** Ends what watches a file the app has open. */
  const deviceFileRef = useRef<(() => void) | null>(null);
  const deviceFileFailedRef = useRef<(why: string, hidden: boolean, attached: () => boolean, plays?: boolean) => void>(() => undefined);
  const refuseDirectRef = useRef<(why: "stalled" | "refused", details?: Record<string, unknown>, plays?: boolean) => void>(() => undefined);
  const [sidecarReady, setSidecarReady] = useState(false);
  // The reader is still working through the film, so the track is attached again
  // whenever the picture is about to catch up with the cues it already has.
  const [sidecarPass, setSidecarPass] = useState(0);
  const [sidecarEpoch, setSidecarEpoch] = useState(0);
  const sidecarHoldingRef = useRef(false);
  const sidecarLastStateRef = useRef<{ complete: boolean; pass: number; coverage: number } | null>(null);
  const sidecarEpochRef = useRef(0);
  const sidecarMoveEpochRef = useRef(0);
  const sidecarSeekIdRef = useRef(0);
  const sidecarCoverageRef = useRef(-Infinity);
  const sidecarStartRef = useRef(-Infinity);
  const sidecarWatchRef = useRef<AbortController | null>(null);
  const sidecarRequestRef = useRef<AbortController | null>(null);
  const sidecarMoveTimerRef = useRef<number | undefined>(undefined);
  const sidecarPendingTargetRef = useRef<number | null>(null);
  const sidecarPendingEpochRef = useRef<number | null>(null);
  /** What the viewer dialled in: a positive delay holds the cues back against the picture. */
  const [subtitleDelay, setSubtitleDelay] = useState(0);
  const subtitleDelayRef = useRef(subtitleDelay);
  subtitleDelayRef.current = subtitleDelay;
  useEffect(() => { protectedRef.current?.setSubtitleDelay(subtitleDelay); }, [subtitleDelay]);
  const [autoSync, setAutoSync] = useState<AutoSync | null>(null);
  const autoSyncKeyRef = useRef<string | null>(null);
  const settledAutoSyncRef = useRef(new Map<string, AutoSync>());
  const [session, setSession] = useState<PlaybackSession | null>(null);
  /** The session on screen, for handlers created by an earlier render (hls.js, the ping loop). */
  const currentSessionRef = useRef(session);
  currentSessionRef.current = session;
  // An answer on its way may be one sent without the cap: an element is first captured only once
  // it is in, so an unfit stream it brings plays natively rather than through a graph it breaks.
  // Read at render; the player renders on every time update, and once a transition settles.
  const soundHold = seekInFlightRef.current || recoveryInFlightRef.current;
  const sound = usePlayerSound(open ? soundVideo : null, session, soundPrefs, soundHold);
  const soundPrefsRef = useRef(soundPrefs);
  soundPrefsRef.current = soundPrefs;
  const soundConnectedRef = useRef(sound.connected);
  soundConnectedRef.current = sound.connected;
  const soundLimitedSessionRef = useRef<string | null>(null);
  const soundCapabilityNeeded = () =>
    soundPrefsRef.current.dialogue || soundPrefsRef.current.level || soundConnectedRef.current
    || elementCaptured(videoRef.current);
  const wantsStyled = styledSubtitles && styledSubtitlesSupported();
  const playbackCapabilities = () => {
    const limited = soundCapabilityNeeded();
    // Web Audio hears nothing of a playlist the element plays by itself.
    const engine = !limited && deviceFilesOn() ? deviceFileSkills() : null;
    return { capabilities: { ...capabilities(), ...(limited ? { maxAudioChannels: 6 } : {}), ...(wantsStyled ? { styledSubtitles: true } : {}), ...(engine ? { engine } : {}) }, limited };
  };
  const rememberSoundCapability = (id: string, limited: boolean) => {
    soundLimitedSessionRef.current = limited ? id : null;
  };
  const trackSoundCapability = (id: string): { maxAudioChannels?: 6 | null } => {
    if (soundCapabilityNeeded()) {
      soundLimitedSessionRef.current = id;
      return { maxAudioChannels: 6 };
    }
    return soundLimitedSessionRef.current === id ? { maxAudioChannels: null } : {};
  };
  const settleTrackSoundCapability = (id: string, changes: { maxAudioChannels?: 6 | null }) => {
    if (changes.maxAudioChannels === null && soundLimitedSessionRef.current === id) {
      soundLimitedSessionRef.current = null;
    }
  };
  const changeSound = (key: keyof SoundPrefs, value: boolean) => {
    const next = { ...soundPrefsRef.current, [key]: value };
    soundPrefsRef.current = next;
    setSoundPrefs(next);
    writeSound(next);
    sound.activate();
    if (value && currentSessionRef.current?.engine) refuseDirectRef.current("stalled", { why: "sound" });
  };
  useLayoutEffect(() => {
    if (open && (soundPrefs.dialogue || soundPrefs.level)) sound.activate();
  }, [open, sound.activate, stream?.sourceId]);
  const [addonSubtitle, setAddonSubtitle] = useState<Subtitle | null>(null);
  const addonSubtitleRef = useRef(addonSubtitle);
  addonSubtitleRef.current = addonSubtitle;
  const [offset, setOffset] = useState(0);
  const [paused, setPaused] = useState(true);
  const pausedRef = useRef(paused);
  /** Whether the film plays once the move under way is done. The move stands the element still, so
   *  until then this, not the element, is what the viewer sees and changes with pause and play. */
  const movePlaysRef = useRef(false);
  pausedRef.current = paused;
  const [userPaused, setUserPaused] = useState(false);
  const userPausedRef = useRef(userPaused);
  userPausedRef.current = userPaused;
  const [playbackFailed, setPlaybackFailed] = useState(false);
  const [startAttempt, setStartAttempt] = useState(0);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const segments = useMemo(() => fitSegments(rawSegments, duration), [rawSegments, duration]);
  const [scrub, setScrub] = useState<number | null>(null);
  const [buffering, setBuffering] = useState(false);
  const [slowSource, setSlowSource] = useState(false);
  const [error, setError] = useState("");
  const stallsRef = useRef<number[]>([]);
  /** Moves whenever the stall count is reset (new title, quality change, hint dismissed), so a
   *  status answer that arrives afterwards cannot raise advice for the old situation. */
  const stallAdviceEpochRef = useRef(0);
  const bufferTimerRef = useRef<number | undefined>(undefined);
  /** A stall inside a conversion's first two segments, waiting to see whether playback resumes. */
  const earlyStallRef = useRef<number | undefined>(undefined);
  /** When the element last began a seek it has not played on from yet. */
  const seekBeganAtRef = useRef<number | null>(null);
  /** When playback first resumed after that seek. */
  const seekResumedAtRef = useRef<number | null>(null);
  /** The height to drop to, or "source" where only another source helps. */
  const [qualityHint, setQualityHint] = useState<number | "source" | null>(null);
  const [speedHint, setSpeedHint] = useState(false);
  const [downloadState, setDownloadState] = useState<"idle" | "busy" | "done">("idle");
  const [deviceDownloadBusy, setDeviceDownloadBusy] = useState(false);
  const [resumedFrom, setResumedFrom] = useState(0);
  const [seekKept, setSeekKept] = useState(false);
  /** The sound whose offer went away, by itself or closed: once is enough for one film. */
  const [soundOfferGone, setSoundOfferGone] = useState<string | null>(null);
  const [soundBusy, setSoundBusy] = useState(false);
  const [subtitleText, setSubtitleText] = useState("");
  const [nativeSubtitles, setNativeSubtitles] = useState(false);
  const [pip, setPip] = useState(false);
  const [pipAvailable, setPipAvailable] = useState(false);
  const [phonePortrait, setPhonePortrait] = useState(() => window.matchMedia("(max-width: 700px) and (orientation: portrait)").matches);
  // Hiding subtitles must not touch the session: switching the track on the server
  // restarts FFmpeg and waits for new segments. Only the rendering changes here, so the
  // track keeps running and comes back instantly.
  const [subtitlesHidden, setSubtitlesHidden] = useState(false);
  const subtitlesHiddenRef = useRef(false);
  /** The viewer's own quick-hide, without a replay's temporary reveal: what a handoff carries. */
  const viewerSubtitlesHiddenRef = useRef(false);
  const applySubtitleVisibilityRef = useRef<(() => void) | null>(null);
  const [replay, setReplay] = useState<SubtitleReplay | null>(null);
  const replayRef = useRef<SubtitleReplay | null>(null);
  const updateReplay = (next: SubtitleReplay | null) => {
    if (next === replayRef.current) return;
    replayRef.current = next;
    setReplay(next);
  };
  const [mobileLandscape, setMobileLandscape] = useState(false);
  const [fullscreenSupported, setFullscreenSupported] = useState(false);
  const [fullscreenUnavailable, setFullscreenUnavailable] = useState(false);
  const [cursorHidden, setCursorHidden] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  useEffect(() => {
    if (!open) return;
    let timer: number | undefined;
    const tick = () => {
      const current = Date.now();
      setNow(current);
      timer = window.setTimeout(tick, 60_000 - current % 60_000);
    };
    tick();
    // A hidden tab or a sleeping phone holds the timeout back; coming back shows the real minute.
    const wake = () => {
      if (document.visibilityState !== "visible") return;
      if (timer !== undefined) window.clearTimeout(timer);
      tick();
    };
    document.addEventListener("visibilitychange", wake);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", wake);
    };
  }, [open]);
  const controlsTimerRef = useRef<number | undefined>(undefined);
  const keyboardControlsRef = useRef(false);
  const controlsAtPressRef = useRef<boolean | null>(null);
  const tabbedRef = useRef(false);
  const trackTurnRef = useRef<{ id: string; done: Promise<void> } | null>(null);
  const automaticFullscreenRef = useRef(false);
  useEffect(() => {
    if (!open) { setSettingsOpen(false); setSourcesOpen(false); setSourceFailure(""); setBrowserFullscreen(false); setFullscreenUnavailable(false); setPictureFilled(false); return; }
    void loadHls().catch(() => undefined);
    const bottom = bottomRef.current;
    if (!bottom) return;
    const overlay = overlayRef.current, video = videoRef.current;
    const measure = () => {
      const height = toCssPx(bottom.getBoundingClientRect().height);
      overlay?.style.setProperty("--player-bottom-height", `${height}px`);
      if (!overlay || !video) return;
      const under = pictureGap(overlay.getBoundingClientRect(), video);
      const room = under === null ? 0 : toCssPx(under) - SUBTITLE_ROOM_PX;
      overlay.style.setProperty("--picture-gap", `${room + SUBTITLE_ROOM_PX}px`);
      overlay.toggleAttribute("data-subtitles-below", room > 0);
      overlay.toggleAttribute("data-subtitles-above-controls", room > height);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(bottom);
    if (overlay) observer.observe(overlay);
    video?.addEventListener("resize", measure);
    video?.addEventListener("loadedmetadata", measure);
    measure();
    setFullscreenSupported(supportsPlayerFullscreen(overlayRef.current));
    const sync = () => setBrowserFullscreen(playerIsFullscreen(overlayRef.current));
    const events = ["fullscreenchange", "webkitfullscreenchange"];
    for (const event of events) document.addEventListener(event, sync);
    sync();
    return () => {
      observer.disconnect();
      video?.removeEventListener("resize", measure);
      video?.removeEventListener("loadedmetadata", measure);
      for (const event of events) document.removeEventListener(event, sync);
    };
  }, [open]);
  useEffect(() => {
    if (!fullscreenUnavailable) return;
    const timer = window.setTimeout(() => setFullscreenUnavailable(false), 5000);
    return () => window.clearTimeout(timer);
  }, [fullscreenUnavailable]);
  // The resumed-at notice should inform, not get in the way; it leaves after five seconds.
  useEffect(() => {
    if (!resumedFrom) return;
    const timer = setTimeout(() => setResumedFrom(0), 5000);
    return () => clearTimeout(timer);
  }, [resumedFrom]);
  // The film plays on where it was, so the refused seek is a notice, not an error over the picture.
  useEffect(() => {
    if (!seekKept) return;
    const timer = setTimeout(() => setSeekKept(false), 5000);
    return () => clearTimeout(timer);
  }, [seekKept]);
  const reportRef = useRef<{ position: number; duration: number }>({ position: 0, duration: 0 });
  // A library file is already on disk, so offering to download it makes no sense.
  const isLocal = stream?.kind === "library";
  // A remote media-server source is read-only: it never reaches the download queue. Its position
  // is reported through the generic store under the title's key whenever the row carries one; only
  // a version no title can name reports through the local remote-state API.
  const remoteItem = stream?.remoteItem;
  const remoteSource = Boolean(stream?.provider || remoteItem);
  // A copy of another media server is queued only where the server proved the right for this
  // exact source; everything else keeps its own policy, where only an explicit refusal hides it.
  const libraryRight = stream?.capabilities?.downloadToLibrary;
  const canSaveToLibrary = !child && (remoteSource ? libraryRight === true : libraryRight !== false);
  const canOpenSaveElsewhere = !child && Boolean(onSaveElsewhere)
    && (canSaveToLibrary || Boolean(pocket && pocketTarget && stream?.playable && stream.kind !== "online"));
  // The device is the same kind of copy: a media server's own original is offered it wherever the
  // projection says the account's right is there, and only an explicit refusal hides it.
  const canSaveToDevice = !child && (remoteSource ? stream?.capabilities?.downloadToDevice === true : stream?.capabilities?.downloadToDevice !== false);
  const devicePocketAction = pocket && pocketTarget ? pocketSaveAction(pocket, pocketTarget) : { kind: "save" as const };
  const showsDeviceDownload = canSaveToDevice || devicePocketAction.kind === "remove"
    || (devicePocketAction.kind === "saving" && !child);
  const addonSubtitles = [...(stream?.subtitles ?? []), ...subtitles];
  const preferredSubtitleCode = languageCode(subtitleLanguage);
  const secondSubtitleCode = secondSubtitleLanguage === "none"
    || languageCode(secondSubtitleLanguage) === preferredSubtitleCode
    ? ""
    : languageCode(secondSubtitleLanguage);
  const addonSubtitleIds = addonSubtitles.slice(0, SUBTITLE_IDS_LIMIT).map((item) => item.subtitleId);
  const addonSubtitleLanguages = [...new Set(addonSubtitles.map((item) => languageCode(item.lang)).filter(Boolean))].slice(0, SUBTITLE_IDS_LIMIT);
  const subtitleValue = session?.subtitleTrack !== null && session?.subtitleTrack !== undefined
    ? `embedded:${session.subtitleTrack}`
    : addonSubtitle ? `addon:${addonSubtitles.indexOf(addonSubtitle)}` : "off";
  const playingSound = session && !session.online ? session.audioTracks[session.audioTrack] : undefined;
  const soundUnnamed = Boolean(playingSound && !playingSound.language);
  const soundKey = `${stream?.stableKey ?? stream?.sourceId ?? ""}:${session?.audioTrack ?? 0}`;
  const replaySubtitle = pickReplaySubtitle(addonSubtitles, subtitleLanguage, session?.audioTracks[session.audioTrack]?.language, secondSubtitleLanguage);
  const filterSubtitleMenu = subtitleMenuPreferredOnly && !allSubtitleLanguages;
  const keepsEmbeddedSubtitle = (track: Track) => {
    const code = languageCode(track.language);
    return !code || code === "und" || code === preferredSubtitleCode || (Boolean(secondSubtitleCode) && code === secondSubtitleCode)
      || subtitleValue === `embedded:${track.index}`;
  };
  const keepsAddonSubtitle = (item: Subtitle, index: number) => {
    const code = languageCode(item.lang);
    return !code || code === "und" || code === preferredSubtitleCode || (Boolean(secondSubtitleCode) && code === secondSubtitleCode)
      || subtitleValue === `addon:${index}`;
  };
  const addonSubtitleNames = addonSubtitleLabels(addonSubtitles);
  const embeddedSubtitleOptions = (session?.subtitleTracks ?? [])
    .filter((track) => !filterSubtitleMenu || keepsEmbeddedSubtitle(track));
  const addonSubtitleOptions = addonSubtitles
    .map((item, index) => ({ item, index }))
    .filter(({ item, index }) => !filterSubtitleMenu || keepsAddonSubtitle(item, index));
  const hasHiddenSubtitleOptions = filterSubtitleMenu
    && (embeddedSubtitleOptions.length < (session?.subtitleTracks.length ?? 0) || addonSubtitleOptions.length < addonSubtitles.length);
  const replaySource = (): "hidden" | "addon" | "none" => {
    if (subtitlesHidden && (subtitleValue !== "off" || session?.sidecarUrl)) return "hidden";
    if (subtitleValue === "off" && !session?.sidecarUrl && replaySubtitle) return "addon";
    return "none";
  };
  const quietReveals = quiet && replaySource() !== "none";
  /** With subtitles off and no sound, the button lends one and takes it back. */
  const lends = silent && replaySource() === "addon";
  const noSubtitles = subtitleValue === "off" && !session?.sidecarUrl;
  const subtitlesOut = lends ? !quiet : (subtitlesHidden || noSubtitles) && !quietReveals;
  /** What one tap turns on while none are chosen: the viewer's languages first, the file's own before an addon's, whole ones before forced. */
  const firstSubtitle = (): string | undefined => {
    const offered = [
      ...embeddedSubtitleOptions.map((track) => ({ value: `embedded:${track.index}`, code: languageCode(track.language), forced: track.forced === true, own: true })),
      ...addonSubtitleOptions.map(({ item, index }) => ({ value: `addon:${index}`, code: languageCode(item.lang), forced: item.forced === true, own: item.embedded === true })),
    ].sort((one, other) => Number(one.forced) - Number(other.forced) || Number(other.own) - Number(one.own));
    return (offered.find(({ code }) => code && code === preferredSubtitleCode)
      ?? offered.find(({ code }) => code && code === secondSubtitleCode) ?? offered[0])?.value;
  };
  const replayAddonSubtitle = (replay !== null || quiet) && replaySource() === "addon" ? replaySubtitle : null;
  const shownAddonSubtitle = replayAddonSubtitle ?? addonSubtitle;
  const [failedSubtitle, setFailedSubtitle] = useState<string | null>(null);
  const autoSyncIdentity = session && shownAddonSubtitle && stream?.localPath
    ? JSON.stringify([shownAddonSubtitle.subtitleId, stream.localPath, session.audioTrack])
    : null;
  const canAutoSync = subtitleAutoSync && Boolean(autoSyncIdentity) && subtitleValue !== "off" && !session?.sidecarUrl;
  const autoSyncKey = canAutoSync ? autoSyncIdentity : null;
  autoSyncKeyRef.current = autoSyncKey;
  const resolvedAutoSyncSubtitleId = autoSyncKey && shownAddonSubtitle
    ? subtitleIds[shownAddonSubtitle.subtitleId] ?? shownAddonSubtitle.subtitleId
    : null;
  const currentAutoSync = canAutoSync && autoSync?.key === autoSyncIdentity ? autoSync : null;
  const subtitleCorrection = currentAutoSync?.state === "shifted" && !currentAutoSync.undone ? currentAutoSync : null;
  const autoSyncMessage = currentAutoSync?.state === "measuring" ? t("player.subtitleSyncMeasuring")
    : currentAutoSync?.state === "shifted"
      ? currentAutoSync.undone ? null : t("player.subtitleSyncShifted", { value: `${currentAutoSync.sync > 0 ? "+" : ""}${currentAutoSync.sync.toFixed(2)} s` })
      : currentAutoSync?.state === "inStep" ? t("player.subtitleSyncInStep")
        : currentAutoSync?.state === "unsure" ? t("player.subtitleSyncUnsure")
          : null;

  const styledTrack = !wantsStyled || !session || withoutServer || inDevice(session.id) ? null
    : session.sidecarUrl
      ? session.styled && {
        key: `${session.id}:${session.subtitleTrack}`,
        url: sidecarReady ? styledSidecarOf(session.sidecarUrl) : undefined,
        revision: `${sidecarEpoch}:${sidecarPass}`,
        fonts: Array.from({ length: session.styled.fonts }, (_, index) => `/api/playback/${session.id}/font/${index}`),
      }
      : shownAddonSubtitle && {
        key: `addon:${shownAddonSubtitle.subtitleId}`,
        url: styledSubtitleUrl(subtitleIds[shownAddonSubtitle.subtitleId] ?? shownAddonSubtitle.subtitleId, shownAddonSubtitle.lang || subtitleLanguage),
        revision: "", fonts: [],
      };
  const [styledDrawn, setStyledDrawn] = useState<string | null>(null);

  // The request depends on the session's identity and audio track only: the session object is
  // replaced when its sidecar arrives, and restarting the request then would abort the measurement.
  const autoSyncSessionId = session?.id ?? null;
  const autoSyncAudioTrack = session?.audioTrack ?? null;
  useEffect(() => {
    const session = currentSessionRef.current;
    if (!open) {
      settledAutoSyncRef.current.clear();
      setAutoSync(null);
      return;
    }
    if (!autoSyncKey || !autoSyncIdentity || !canAutoSync || !session || !shownAddonSubtitle || sessionRef.current !== session.id) {
      setAutoSync(null);
      return;
    }
    const settled = settledAutoSyncRef.current.get(autoSyncIdentity);
    if (settled) {
      setAutoSync(settled);
      return;
    }
    const controller = new AbortController();
    const fail = () => {
      if (!controller.signal.aborted && autoSyncKeyRef.current === autoSyncIdentity) {
        setAutoSync((current) => current?.key === autoSyncIdentity && current.state === "measuring" ? null : current);
      }
    };
    setAutoSync({ key: autoSyncIdentity, state: "measuring" });
    void api.subtitleSync(session.id, {
      subtitleId: resolvedAutoSyncSubtitleId ?? shownAddonSubtitle.subtitleId,
      ...(shownAddonSubtitle.lang ? { lang: shownAddonSubtitle.lang } : {}),
      audioTrack: session.audioTrack,
      // The raw listing text, not the menu label: the server looks for a "forced" marking in it,
      // which a translated language name would drop.
      label: [shownAddonSubtitle.lang, shownAddonSubtitle.addonName].filter(Boolean).join(" "),
    }, controller.signal).then((answer) => {
      if (controller.signal.aborted || autoSyncKeyRef.current !== autoSyncIdentity) return;
      if (answer.outcome === "unsupported") {
        fail();
        return;
      }
      const next: AutoSync = answer.outcome === "shifted"
        ? { key: autoSyncIdentity, state: "shifted", sync: answer.shift, stretch: answer.stretch, undone: false }
        : { key: autoSyncIdentity, state: answer.outcome };
      settledAutoSyncRef.current.set(autoSyncIdentity, next);
      setAutoSync(next);
    }, fail);
    return () => controller.abort();
  }, [open, autoSyncKey, autoSyncIdentity, canAutoSync, autoSyncSessionId, autoSyncAudioTrack, resolvedAutoSyncSubtitleId, shownAddonSubtitle?.lang, shownAddonSubtitle?.addonName]);

  useEffect(() => {
    const pending = pendingSubtitleRef.current;
    if (!open || !pending || stream?.sourceId !== pending.sourceId) return;
    const match = carriedSubtitle(pending, addonSubtitles);
    if (!match) return;
    setAddonSubtitle(match);
    pendingSubtitleRef.current = null;
  }, [open, stream?.sourceId, stream?.subtitles, subtitles]);

  // Some browsers paint native WebVTT below the visible video box. Active cues
  // are mirrored into an HTML layer, and tracks stay in hidden mode so the
  // browser does not draw its own cue box. Overlay fullscreen must keep that
  // layer: Chromium on Windows otherwise promotes the video to a
  // DirectComposition plane and both the HTML overlay and native cues vanish.
  useEffect(() => {
    if (!open) return;
    const video = videoRef.current;
    if (!video) return;
    const bound = new Map<TextTrack, () => void>();
    const mirrored = new Set<TextTrack>();
    let useNativeRenderer = false;
    let syncingModes = false;
    let fullscreenSync = 0;

    const showActiveCues = () => {
      if (subtitlesHiddenRef.current) { setSubtitleText(""); return; }
      const lines = Array.from(video.textTracks)
        .filter((track) => mirrored.has(track) && track.activeCues)
        .flatMap((track) => Array.from(track.activeCues ?? []))
        .map((cue) => {
          const vttCue = cue as VTTCue;
          return typeof vttCue.getCueAsHTML === "function" ? vttCue.getCueAsHTML().textContent ?? "" : vttCue.text ?? "";
        })
        .map((text) => text.trim())
        .filter(Boolean);
      setSubtitleText(lines.join("\n"));
    };
    const syncTrackModes = () => {
      if (syncingModes) return;
      syncingModes = true;
      // The app's picker owns these tracks; browser caption preferences must not
      // leave a selected sidecar disabled in a standalone web app.
      for (const element of video.querySelectorAll("track")) mirrored.add(element.track);
      // Safari lists the tracks inside an online film as well; its lines come through the one below.
      const online = protectedRef.current?.textTrack;
      if (online) mirrored.add(online);
      for (const track of Array.from(video.textTracks)) {
        if (track.mode === "showing" && !currentSessionRef.current?.online) mirrored.add(track);
        // The picker never uses disabled: it unmounts the track or starts a new
        // session. Chromium may still flip an active track to disabled while
        // entering fullscreen, so a mirrored track is restored, not dropped.
        if (mirrored.has(track)) track.mode = useNativeRenderer && !subtitlesHiddenRef.current ? "showing" : "hidden";
      }
      syncingModes = false;
    };
    const bindTracks = () => {
      for (const track of Array.from(video.textTracks)) {
        if (bound.has(track)) continue;
        const onCueChange = showActiveCues;
        track.addEventListener("cuechange", onCueChange);
        bound.set(track, onCueChange);
      }
      syncTrackModes();
      showActiveCues();
    };
    const updatePresentationMode = () => {
      useNativeRenderer = nativeVideoPresentation(video, overlayRef.current);
      setNativeSubtitles(useNativeRenderer);
      setPip(inPictureInPicture(video));
      bindTracks();
      cancelAnimationFrame(fullscreenSync);
      fullscreenSync = requestAnimationFrame(() => bindTracks());
    };

    bindTracks();
    applySubtitleVisibilityRef.current = () => { syncTrackModes(); showActiveCues(); };
    video.textTracks.addEventListener("addtrack", bindTracks);
    // A track taken away with a line on screen never says that the line ended.
    video.textTracks.addEventListener("removetrack", showActiveCues);
    video.textTracks.addEventListener("change", bindTracks);
    video.addEventListener("loadedmetadata", bindTracks);
    document.addEventListener("fullscreenchange", updatePresentationMode);
    video.addEventListener("webkitbeginfullscreen", updatePresentationMode);
    video.addEventListener("webkitendfullscreen", updatePresentationMode);
    video.addEventListener("enterpictureinpicture", updatePresentationMode);
    video.addEventListener("leavepictureinpicture", updatePresentationMode);
    video.addEventListener("webkitpresentationmodechanged", updatePresentationMode);
    updatePresentationMode();
    return () => {
      cancelAnimationFrame(fullscreenSync);
      applySubtitleVisibilityRef.current = null;
      video.textTracks.removeEventListener("addtrack", bindTracks);
      video.textTracks.removeEventListener("removetrack", showActiveCues);
      video.textTracks.removeEventListener("change", bindTracks);
      video.removeEventListener("loadedmetadata", bindTracks);
      document.removeEventListener("fullscreenchange", updatePresentationMode);
      video.removeEventListener("webkitbeginfullscreen", updatePresentationMode);
      video.removeEventListener("webkitendfullscreen", updatePresentationMode);
      video.removeEventListener("enterpictureinpicture", updatePresentationMode);
      video.removeEventListener("leavepictureinpicture", updatePresentationMode);
      video.removeEventListener("webkitpresentationmodechanged", updatePresentationMode);
      for (const [track, listener] of bound) track.removeEventListener("cuechange", listener);
      for (const track of mirrored) if (track.mode === "hidden") track.mode = "showing";
      setSubtitleText("");
      setNativeSubtitles(false);
    };
  }, [open, session?.id, addonSubtitle?.subtitleId, replayAddonSubtitle?.subtitleId]);

  // A replay's own addon track loads as soon as it is armed, but shows only for the replayed part.
  viewerSubtitlesHiddenRef.current = subtitlesHidden;
  const effectiveHidden = (subtitlesHidden || replayAddonSubtitle !== null) && !quiet && !replayShowing(replay, time);
  useEffect(() => {
    subtitlesHiddenRef.current = effectiveHidden;
    applySubtitleVisibilityRef.current?.();
    // A new session starts from the viewer's own choice, so what is lent on top is applied again.
  }, [effectiveHidden, session?.id]);

  useEffect(() => {
    const query = window.matchMedia("(max-width: 700px) and (orientation: portrait)");
    const update = () => setPhonePortrait(query.matches);
    update();
    query.addEventListener?.("change", update);
    return () => query.removeEventListener?.("change", update);
  }, []);

  useEffect(() => {
    if (!open) { setPip(false); setPipAvailable(false); return; }
    const video = videoRef.current;
    if (!video) return;
    const sync = () => {
      setPipAvailable(pictureInPictureSupported(video) && video.readyState >= 1);
      setPip(inPictureInPicture(video));
    };
    sync();
    video.addEventListener("loadedmetadata", sync);
    video.addEventListener("enterpictureinpicture", sync);
    video.addEventListener("leavepictureinpicture", sync);
    video.addEventListener("webkitpresentationmodechanged", sync);
    return () => {
      video.removeEventListener("loadedmetadata", sync);
      video.removeEventListener("enterpictureinpicture", sync);
      video.removeEventListener("leavepictureinpicture", sync);
      video.removeEventListener("webkitpresentationmodechanged", sync);
    };
  }, [open, session?.id]);

  useEffect(() => {
    if (!open) return;
    const video = videoRef.current;
    return () => {
      if (video && document.pictureInPictureElement === video) void exitPictureInPicture(video).catch(() => undefined);
    };
  }, [open]);

  /** The element belongs to the engine leaving it until that has let its keys go. */
  const letGo = (left: Promise<unknown>) => {
    const until: Promise<void> = Promise.all([leavingRef.current, left.catch(() => undefined)])
      .then(() => { if (leavingRef.current === until) leavingRef.current = null; });
    leavingRef.current = until;
  };

  const dropDeviceFile = () => {
    if (!deviceFileRef.current) return;
    deviceFileRef.current();
    deviceFileRef.current = null;
    closeDeviceFile();
  };

  const detach = () => {
    attachSeqRef.current += 1;
    cancelDirectWatchRef.current?.(); cancelDirectWatchRef.current = null;
    hlsRef.current?.destroy(); hlsRef.current = null;
    openingRef.current?.abort(); openingRef.current = null;
    const leaving = protectedRef.current; protectedRef.current = null;
    if (leaving) letGo(leaving.destroy());
    releaseMediaElement(videoRef.current);
    dropDeviceFile();
  };

  /** Stop for good: with hls.js attached the element keeps refusing new segments and
   * every failure is reported again, so the session has to be torn down, not just labelled.
   * FFmpeg would otherwise keep converting and downloading for another five idle minutes. */
  const abandon = (message: string) => {
    if (abandonedRef.current) return;
    abandonedRef.current = true;
    recoveryInFlightRef.current = false;
    sourceHandoffRef.current = null;
    pendingSubtitleRef.current = null;
    detach();
    const video = videoRef.current;
    if (video) { video.pause(); video.removeAttribute("src"); video.load(); }
    clearBuffering();
    setError(message);
    setPlaybackFailed(true);
    setPaused(true);
    const id = sessionRef.current;
    if (id) void api.stopPlayback(id).catch(() => undefined);
  };

  /** The tracks of an online film, known once it is loaded; Safari may name some a little later.
   *  What the viewer has not picked by hand their languages decide, as the server does for a file it has read. */
  const showOnlineTracksRef = useRef<(engine: ProtectedPlayer, first: boolean) => void>(() => undefined);
  showOnlineTracksRef.current = (engine: ProtectedPlayer, first) => {
    const { audio, audioTrack, subtitles } = engine.tracks();
    const before = currentSessionRef.current;
    let spoken = audioTrack;
    let shown = before?.subtitleTrack ?? null;
    if (first || audio.length !== before?.audioTracks.length || subtitles.length !== before.subtitleTracks.length) {
      const kept = onlineChoiceRef.current;
      const own = pickOnlineTracks(audio, audioTrack, subtitles, {
        audio: audioPreferenceRef.current, secondAudio: secondAudioLanguage, understood: startUnderstoodRef.current,
        subtitles: subtitlePreferenceRef.current, secondSubtitles: secondSubtitleLanguage,
        addonLanguages: addonSubtitles.flatMap((item) => item.lang ?? []),
      });
      const auto = autoSubtitleRef.current;
      spoken = (kept.audio && sameTrack(audio, kept.audio)) ?? own.audioTrack;
      if (spoken !== audioTrack) engine.selectAudio(spoken);
      shown = auto ? own.subtitleTrack : (kept.subtitle && sameTrack(subtitles, kept.subtitle)) ?? null;
      engine.selectSubtitle(shown);
      if (auto) setAddonSubtitle((held) => shown !== null ? null : held ?? (subtitlePreferenceRef.current === null ? null : pickAddonSubtitle(
        addonSubtitles, subtitlePreferenceRef.current ?? subtitleLanguage,
        audio[spoken]?.language, startUnderstoodRef.current, secondSubtitleLanguage,
      )));
    }
    setSession((current) => current?.online ? { ...current, tracksKnown: true, audioTracks: audio, subtitleTracks: subtitles, audioTrack: spoken, subtitleTrack: shown } : current);
  };

  const attachProtected = (video: HTMLVideoElement, access: OnlineAccess, autoplay: boolean, startAt: number) => {
    const opening = new AbortController();
    openingRef.current = opening;
    let ready: ProtectedPlayer | undefined;
    let asked = false;
    const current = () => !opening.signal.aborted && !abandonedRef.current;
    const opened = openProtected(video, access, {
      startAt, signal: opening.signal,
      onSource: () => { if (autoplay && current()) { asked = true; autoPlay(video); } },
      onTracks: () => { if (ready && current()) showOnlineTracksRef.current(ready, false); },
      onFailure: (failure) => { if (current()) onlineFailedRef.current(failure); },
    });
    // Closed while it was opening: the next one waits for this one all the same.
    letGo(opened.then((engine) => {
      if (!current()) return engine.destroy();
      ready = engine;
      protectedRef.current = engine;
      engine.setSubtitleDelay(subtitleDelayRef.current);
      showOnlineTracksRef.current(engine, true);
      applySubtitleVisibilityRef.current?.();
      if (autoplay && !asked) autoPlay(video);
    }));
  };

  const attach = (url: string, mode: PlaybackMode, autoplay = true, playlist = false, startInside?: number, online?: { access: OnlineAccess; startAt: number }, file?: DeviceFile) => {
    const video = videoRef.current; if (!video) return;
    detach();
    const seq = attachSeqRef.current;
    const begin = () => {
      if (online) attachProtected(video, online.access, autoplay, online.startAt);
      else if (file) attachDeviceFile(video, seq, file, autoplay);
      else attachPlain(video, seq, url, mode, autoplay, playlist, startInside);
    };
    if (leavingRef.current) void leavingRef.current.then(() => { if (seq === attachSeqRef.current && !abandonedRef.current) begin(); });
    else begin();
  };

  const attachDeviceFile = (video: HTMLVideoElement, seq: number, file: DeviceFile, autoplay: boolean) => {
    const current = () => seq === attachSeqRef.current && !abandonedRef.current;
    let stopWatch: (() => void) | undefined;
    let hidden = false, opened = false;
    // The element has nothing to play yet, so it cannot say that the film was to play.
    const failed = (why: string) => { if (current()) deviceFileFailedRef.current(why, hidden, current, opened ? undefined : autoplay); };
    const onHidden = () => { if (document.visibilityState === "hidden") hidden = true; };
    const onError = () => failed(`element ${video.error?.code ?? "?"}`);
    document.addEventListener("visibilitychange", onHidden);
    video.addEventListener("error", onError);
    deviceFileRef.current = () => {
      stopWatch?.();
      document.removeEventListener("visibilitychange", onHidden);
      video.removeEventListener("error", onError);
    };
    openDeviceFile(file).then((address) => {
      if (!current()) return;
      opened = true;
      video.src = address;
      if (autoplay) autoPlay(video);
      stopWatch = watchStanding(video, () => failed("standing"), 15_000, file.sounds > 0 ? () => failed("missing audio") : undefined);
    }, (error: unknown) => failed(error instanceof Error ? error.message : String(error)));
  };

  const attachPlain = (video: HTMLVideoElement, seq: number, url: string, mode: PlaybackMode, autoplay: boolean, playlist: boolean, startInside?: number) => {
    // Direct play normally means handing the element the address and letting the
    // browser get on with it. A playlist is the exception: only Safari reads one
    // natively, so it falls through to hls.js the same way a converted stream
    // does — and costs the server nothing, unlike converting it would.
    if (mode === "direct" && !playlist) {
      video.src = url;
      if (autoplay) autoPlay(video);
      cancelDirectWatchRef.current = watchDirectStart(video,
        () => seq === attachSeqRef.current && !abandonedRef.current && !seekInFlightRef.current && modeRef.current === "direct",
        () => !video.paused && !userPausedRef.current,
        (waited) => refuseDirectRef.current("stalled", { waitedMs: waited, readyState: video.readyState, networkState: video.networkState }));
      return;
    }
    const attachNative = () => {
      // Safari starts a growing playlist near its end, and a move to exactly 0, where the element
      // still says it is, does nothing about that.
      if (startInside !== undefined) video.addEventListener("loadedmetadata", () => {
        if (seq === attachSeqRef.current) video.currentTime = Math.max(startInsideRef.current, 0.01);
      }, { once: true });
      video.src = url;
      if (autoplay) autoPlay(video);
    };
    const Hls = hlsIfLoaded();
    if (!Hls) {
      void loadHls().then(
        () => { if (seq === attachSeqRef.current && !abandonedRef.current) attachPlain(video, seq, url, mode, autoplay, playlist, startInside); },
        (error: unknown) => {
          if (seq !== attachSeqRef.current || abandonedRef.current) return;
          report("ERROR", "hls.js could not be loaded", { ...context(), reason: error instanceof Error ? error.message : String(error) });
          if (video.canPlayType("application/vnd.apple.mpegurl")) attachNative();
          else abandon(t("player.playbackFailed", { details: "hls.js", type: "load" }));
        },
      );
      return;
    }
    if (Hls.isSupported()) {
      // A longer buffer on both sides means the browser handles an ordinary few-second
      // skip itself, immediately, instead of restarting FFmpeg on the server.
      // maxBufferHole bridges the small gaps at segment boundaries (a video copy only cuts
      // on key frames) instead of letting playback freeze on them.
      const hls = new Hls(hlsPlayerConfig(startInside));
      hlsRef.current = hls;
      hls.on(Hls.Events.MANIFEST_PARSED, () => { if (autoplay) autoPlay(video); });
      let recoveries = 0;
      let mediaResets: MediaReset[] = [];
      let checkingSession = false;
      let failureWhileChecking: (() => void) | undefined;
      const cancelStartNudge = mode === "remux" ? watchRemuxStart(video,
        () => hlsRef.current === hls && !abandonedRef.current && !seekInFlightRef.current,
        () => report("INFO", "Nudged a stalled remux start", context())) : undefined;
      let cancelResetWatch: (() => void) | undefined;
      hls.on(Hls.Events.DESTROYING, () => { cancelStartNudge?.(); cancelResetWatch?.(); });
      hls.on(Hls.Events.FRAG_BUFFERED, () => { recoveries = 0; });
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (hlsRef.current !== hls || abandonedRef.current || recoveryInFlightRef.current) return;
        if (ignoreHlsErrorDuringRestart(seekInFlightRef.current)) return;
        // A request hls.js dropped itself, on a seek for one.
        if (!data.fatal && data.details === Hls.ErrorDetails.INTERNAL_ABORTED) return;
        report(data.fatal ? "ERROR" : "WARN", `hls.js: ${data.details}`, {
          ...context(), type: data.type, fatal: data.fatal,
          httpStatus: data.response?.code, responseText: typeof data.response?.text === "string" ? data.response.text.slice(0, 120) : undefined,
          fragment: hostOf(data.frag?.url), url: hostOf(data.url),
          // What MSE was actually asked for, and what it said. Without these a
          // bufferAddCodecError names the symptom and nothing that caused it.
          mimeType: (data as { mimeType?: string }).mimeType,
          reason: (data as { reason?: string }).reason,
          cause: ((data as { error?: Error }).error?.message ?? (data as { err?: Error }).err?.message)?.slice(0, 160),
        });
        const failed = t("player.playbackFailed", { details: data.details, type: data.type });
        const handleFailure = () => {
          const reset = data.details === Hls.ErrorDetails.MEDIA_SOURCE_REQUIRES_RESET;
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR && (data.fatal || reset)) {
            const noted = recordMediaReset(mediaResets, { position: timeRef.current, at: Date.now() });
            mediaResets = noted.resets;
            cancelResetWatch?.();
            if (noted.stuck) { recoverFromDecodeRef.current(data.details); return; }
            if (data.fatal) hls.recoverMediaError();
            cancelResetWatch = watchAfterReset(video,
              () => hlsRef.current === hls && !abandonedRef.current && !seekInFlightRef.current && !recoveryInFlightRef.current,
              () => recoverFromDecodeRef.current(`${data.details}, then standing`));
            return;
          }
          if (!data.fatal) return;
          if (recoveries < 2) {
            recoveries += 1;
            if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
              // Before the start -1 would mean the live end, afterwards it means the place it is at.
              hls.startLoad(startInside === undefined || (video.currentTime > 0 && !startInsideRef.current) ? -1 : startInsideRef.current);
              return;
            }
          }
          if (data.type !== Hls.ErrorTypes.NETWORK_ERROR) { abandon(failed); return; }
          void holdForServerRef.current(failed, () => {
            recoveries = 0;
            hls.startLoad(video.currentTime);
          });
        };
        const code = data.response?.code;
        // hls.js keeps retrying a missing segment for half a minute before it calls it fatal; a
        // session the server closed is worth asking about at the first 404.
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && (code === 404 || code === 410) && !checkingSession) {
          checkingSession = true;
          const checked = sessionRef.current;
          void sessionGone().then((gone) => {
            checkingSession = false;
            const later = failureWhileChecking; failureWhileChecking = undefined;
            if (checked !== sessionRef.current || hlsRef.current !== hls || abandonedRef.current || seekInFlightRef.current || recoveryInFlightRef.current) return;
            if (gone) recoverLostSession(`hls ${data.details}`, failed);
            else { handleFailure(); later?.(); }
          });
          return;
        }
        if (checkingSession) { if (data.fatal) failureWhileChecking = handleFailure; return; }
        handleFailure();
      });
      hls.loadSource(url); hls.attachMedia(video);
      // Named before the element holds anything, the place is where it starts rather than a seek
      // through media it is just being given.
      if (startInside) video.currentTime = startInside;
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) attachNative();
    else {
      report("ERROR", "The browser supports neither MSE nor native HLS", { ...context(), userAgent: navigator.userAgent });
      setError(t("player.noHls"));
      setPlaybackFailed(true);
    }
  };

  /** Film time the element stands at. On its way to a place inside the stream it counts as there already. */
  const filmTime = (video: HTMLVideoElement) => {
    if (video.currentTime >= startInsideRef.current - 0.25) startInsideRef.current = 0;
    return Math.max(0, offsetRef.current + Math.max(video.currentTime, startInsideRef.current));
  };
  /** Where a place in the film lies on an element that plays it directly. */
  const directTime = (film: number) => film - offsetRef.current;
  const moveInside = (video: HTMLVideoElement, relative: number) => { startInsideRef.current = 0; video.currentTime = relative; };
  const showTime = (value: number) => { timeRef.current = value; setTime(value); };
  const nudgeSubtitlesRef = useRef((_by: number) => {});
  // Read in the teardown below, which runs before the new render's props are visible.
  const openRef = useRef(open);
  openRef.current = open;

  /** Shared description of the session: without it an error report is a bare "it did not play". */
  const context = () => ({
    session: sessionRef.current ?? undefined, mode: modeRef.current, position: Math.round(timeRef.current),
    offset: Math.round(offsetRef.current), title,
    stream: stream?.kind,
  });

  const cancelSidecarMove = () => {
    if (sidecarMoveTimerRef.current !== undefined) window.clearTimeout(sidecarMoveTimerRef.current);
    sidecarMoveTimerRef.current = undefined;
    sidecarPendingTargetRef.current = null;
    sidecarPendingEpochRef.current = null;
  };

  const beginSidecarMove = () => {
    cancelSidecarMove();
    const epoch = ++sidecarMoveEpochRef.current;
    sidecarRequestRef.current?.abort();
    sidecarRequestRef.current = null;
    sidecarHoldingRef.current = true;
    sidecarCoverageRef.current = -Infinity;
    setSidecarReady(false);
    setSidecarPass(0);
    return epoch;
  };

  const finishSidecarMove = (epoch: number, url: string | undefined, target: number, id: string) => {
    if (epoch !== sidecarMoveEpochRef.current || sessionRef.current !== id) return false;
    cancelSidecarMove();
    if (url !== currentSessionRef.current?.sidecarUrl) sidecarStartRef.current = url ? target : -Infinity;
    sidecarCoverageRef.current = -Infinity;
    sidecarHoldingRef.current = false;
    if (url !== currentSessionRef.current?.sidecarUrl) {
      const watchedEpoch = ++sidecarEpochRef.current;
      setSession((current) => current?.id === id ? { ...current, sidecarUrl: url } : current);
      setSidecarEpoch(watchedEpoch);
    } else if (sidecarLastStateRef.current) {
      setSidecarReady(true);
      setSidecarPass(sidecarLastStateRef.current.pass);
    }
    return true;
  };

  const resumeSidecar = () => {
    sidecarHoldingRef.current = false;
    // The reader did not move, so what the watcher last read still covers the same stretch.
    sidecarCoverageRef.current = sidecarLastStateRef.current?.coverage ?? -Infinity;
    if (sidecarLastStateRef.current) {
      setSidecarReady(true);
      setSidecarPass(sidecarLastStateRef.current.pass);
    }
  };

  /** Answers whether the 410's revision was taken; false keeps the old watcher polling. */
  const adoptSidecarRevision = (url: string): boolean => {
    const current = currentSessionRef.current;
    if (!current || url === current.sidecarUrl) return true;
    // A reposition on its way answers with the newest revision itself; adopting an older one
    // here would cancel it and leave the reader where the earlier seek put it.
    if (sidecarRequestRef.current !== null || sidecarMoveTimerRef.current !== undefined) return false;
    const epoch = beginSidecarMove();
    finishSidecarMove(epoch, url, Math.max(0, timeRef.current), current.id);
    return true;
  };

  const sendSidecarMove = async (epoch: number, target: number) => {
    const current = currentSessionRef.current;
    if (!current?.sidecarUrl || current.subtitleTrack === null || epoch !== sidecarMoveEpochRef.current) return;
    const seekId = ++sidecarSeekIdRef.current;
    const request = new AbortController();
    sidecarRequestRef.current = request;
    try {
      let attempt = 0;
      while (true) {
        if (request.signal.aborted || epoch !== sidecarMoveEpochRef.current) return;
        try {
          const answer = await api.seekSidecar(current.id, target, seekId, request.signal);
          if (request.signal.aborted || epoch !== sidecarMoveEpochRef.current || sessionRef.current !== current.id) return;
          if (answer.seekId >= seekId) finishSidecarMove(epoch, answer.sidecarUrl, target, current.id);
          return;
        } catch (error) {
          if (request.signal.aborted || epoch !== sidecarMoveEpochRef.current) return;
          // A refusal (the session is gone, the request is bad, a server without this route) does
          // not get better by asking again: the track that was showing comes back as it was.
          // Too many requests and a timeout are temporary and are asked again.
          if (error instanceof ApiError && error.status >= 400 && error.status < 500
            && error.status !== 408 && error.status !== 429) {
            if (sessionRef.current === current.id) resumeSidecar();
            return;
          }
          if (sessionRef.current !== current.id) return;
          const waitMs = SIDECAR_SEEK_RETRY_MS[Math.min(attempt, SIDECAR_SEEK_RETRY_MS.length - 1)] ?? 15_000;
          attempt += 1;
          await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
        }
      }
    } finally {
      if (sidecarRequestRef.current === request) sidecarRequestRef.current = null;
    }
  };

  const moveSidecar = (target: number, force = false) => {
    const current = currentSessionRef.current;
    if (!current?.sidecarUrl || current.subtitleTrack === null) return;
    if (!force && target >= sidecarStartRef.current && target <= sidecarCoverageRef.current) return;
    let epoch = sidecarPendingEpochRef.current;
    if (epoch === null) {
      epoch = beginSidecarMove();
      sidecarPendingEpochRef.current = epoch;
    }
    sidecarPendingTargetRef.current = target;
    if (sidecarMoveTimerRef.current !== undefined) window.clearTimeout(sidecarMoveTimerRef.current);
    sidecarMoveTimerRef.current = window.setTimeout(() => {
      sidecarMoveTimerRef.current = undefined;
      const pending = sidecarPendingTargetRef.current;
      sidecarPendingTargetRef.current = null;
      sidecarPendingEpochRef.current = null;
      if (pending !== null) void sendSidecarMove(epoch, pending);
    }, SIDECAR_SEEK_DEBOUNCE_MS);
  };

  /** `directStart` is the position the server was asked to start at: in direct play the
   *  descriptor's offset is always 0, while the subtitle reader starts where playback does. */
  const applySession = (next: PlaybackSession, autoplay = true, directStart?: number) => {
    sourceEpochRef.current += 1;
    attachedUrlRef.current = next.url;
    // A direct position still waiting belongs to the stream this one replaces; whoever attaches a
    // direct stream sets its own right after.
    directStartRef.current = 0;
    // A fresh conversion deserves a fresh verdict, even after an earlier one was given up on.
    abandonedRef.current = false;
    recoveryInFlightRef.current = false;
    // Judged by the descriptor last set, not the one this closure rendered: a subtitle adopted
    // since then may already be the reader this stream keeps, and is ready.
    if (next.sidecarUrl !== currentSessionRef.current?.sidecarUrl) { setSidecarReady(false); setSidecarPass(0); }
    if (next.sidecarUrl !== currentSessionRef.current?.sidecarUrl) {
      sidecarStartRef.current = next.mode === "direct" && directStart !== undefined ? Math.max(0, directStart) : next.offset;
    }
    sessionRef.current = next.id; modeRef.current = next.mode;
    const start = next.streamStart ?? next.offset;
    offsetRef.current = start; startInsideRef.current = next.mode === "direct" ? 0 : Math.max(0, next.offset - start);
    audioPreferenceRef.current = next.audioTracks[next.audioTrack]?.language ?? audioPreferenceRef.current;
    const chosenSubtitleLanguage = next.subtitleTrack !== null ? numbered(next.subtitleTracks, next.subtitleTrack)?.language : undefined;
    const chosenIsSecond = Boolean(secondSubtitleCode) && languageCode(chosenSubtitleLanguage) === secondSubtitleCode;
    if (chosenSubtitleLanguage !== undefined
      && (!chosenIsSecond || languageCode(subtitlePreferenceRef.current ?? undefined) === secondSubtitleCode)) {
      subtitlePreferenceRef.current = chosenSubtitleLanguage;
    }
    onPreferences?.({ audioLanguage: audioPreferenceRef.current, subtitleLanguage: subtitlePreferenceRef.current });
    setSession(next); setOffset(start); showTime(next.offset);
    if (next.duration) { probeDurationRef.current = next.duration; setDuration(next.duration); }
    if (next.subtitleIds) setSubtitleIds(next.subtitleIds);
    attach(next.url, next.mode, autoplay && !seatRef.current.party, Boolean(next.playlist), next.mode === "direct" ? undefined : startInsideRef.current,
      // From the very beginning, what the service plays before the film is played too.
      next.online && { access: next.online, startAt: directStart ? directTime(directStart) : 0 },
      next.engine ? { url: next.url, at: directStart ?? 0, sound: next.audioTrack, sounds: next.audioTracks.length } : undefined);
    seatRef.current.opened();
  };

  const capturePlaybackHandoff = (): PlaybackHandoff | null => {
    const current = currentSessionRef.current;
    if (!current) return null;
    return {
      audioTrack: current.audioTrack, subtitleTrack: current.subtitleTrack,
      quality: current.quality, subtitleDelay: subtitleDelayRef.current,
      addonSubtitle: addonSubtitleRef.current,
      addonSubtitleIndex: addonSubtitleRef.current ? addonSubtitles.indexOf(addonSubtitleRef.current) : null,
      subtitlesHidden: viewerSubtitlesHiddenRef.current,
      autoSubtitle: autoSubtitleRef.current,
    };
  };

  const rememberPlaybackFor = (sourceId: string, handoff: PlaybackHandoff | null) => {
    if (!handoff) return;
    sourceHandoffRef.current = {
      sourceId, ...handoff,
    };
  };

  useEffect(() => {
    if (!open || !stream?.playable || !videoRef.current) return;
    // Web Audio keeps an element it has taken for good, and protected sound does not pass through it.
    if (stream.kind === "online" && elementCaptured(videoRef.current)) { setElementKey((key) => key + 1); return; }
    let disposed = false; const video = videoRef.current; const epoch = ++seekEpochRef.current;
    const handoff = sourceHandoffRef.current?.sourceId === stream.sourceId ? sourceHandoffRef.current : null;
    const handoffSubtitle = carriedSubtitle(handoff, addonSubtitles);
    onlineChoiceRef.current = {};
    // Track numbers of another source mean nothing in an online film: its own are picked by language.
    autoSubtitleRef.current = !handoff || handoff.autoSubtitle || (stream?.kind === "online" && handoff.addonSubtitle === null) || (handoff.subtitleTrack === null && handoff.addonSubtitle === null);
    soundLimitedSessionRef.current = null;
    pendingSubtitleRef.current = handoff?.addonSubtitle && !handoffSubtitle && stream.sourceId
      ? { sourceId: stream.sourceId, addonSubtitle: handoff.addonSubtitle, addonSubtitleIndex: handoff.addonSubtitleIndex }
      : null;
    setError(""); setUserPaused(sleepHeldRef.current); setPlaybackFailed(false); setBuffering(true); setTime(0); setDuration(0); setOffset(0); setScrub(null); setSession(null); setAddonSubtitle(handoffSubtitle); updateReplay(null);
    intendedStartRef.current = startAtSeconds;
    timeRef.current = 0; offsetRef.current = 0; startInsideRef.current = 0; probeDurationRef.current = 0; seekingRef.current = false; pendingSeekRef.current = null; seekBeganAtRef.current = null; seekResumedAtRef.current = null;
    reportRef.current = { position: 0, duration: 0 }; setResumedFrom(0);
    stallsRef.current = []; stallAdviceEpochRef.current += 1; setQualityHint(null); setSpeedHint(false); setDownloadState("idle");
    decodeRecoversRef.current = []; shortEndsRef.current = 0; lastTickRef.current = { position: 0, at: Date.now() }; cutShortAtRef.current = null; shortRestartFromRef.current = null; shortRestartRef.current = false; abandonedRef.current = false; lostRecoveredRef.current = handoff ? lostRecoveredRef.current : false; lostWhilePausedRef.current = false; escalateRef.current = false; escalateStalledRef.current = false; stalledCopyRef.current = false; directStartRef.current = 0; playedRef.current = false; directRefusedRef.current = false; setSidecarReady(false); setSidecarPass(0); sidecarHoldingRef.current = false; sidecarLastStateRef.current = null; sidecarCoverageRef.current = -Infinity; sidecarStartRef.current = -Infinity; cancelSidecarMove(); setSubtitleDelay(handoff?.subtitleDelay ?? 0);
    setSubtitlesHidden(handoff?.subtitlesHidden ?? false); subtitlesHiddenRef.current = handoff?.subtitlesHidden ?? false; viewerSubtitlesHiddenRef.current = handoff?.subtitlesHidden ?? false;
    // Resuming: the server knows the position and starts playback right there. A start-over
    // never reads the store and never writes to it -- the saved position simply stays.
    (async () => {
      // A key the row was handed is the title's own, and wins over the version's own store; without
      // one the version's remote state is the store, read with the guard it has always had.
      // A position handed over -- a source switch, a card's resume -- wins over the store, so the
      // store is not read: a slow read, or a media server's own, would only hold the start back.
      const together = seatRef.current.startAt(startAtSeconds);
      const saved = fromBeginning || startAtSeconds !== undefined || together !== undefined ? null : await versionSavedRow(progressKey, remoteItem);
      // The player may have been closed or handed another film while the state was in flight;
      // starting a session here would leave an orphan nobody watches.
      if (disposed) return null;
      // A switch hands over the position the other source was left at; anything else resumes
      // from the store the title keeps.
      const from = together !== undefined ? together : startAtSeconds !== undefined ? Math.max(0, startAtSeconds) : initialPlaybackPosition(saved, null, fromBeginning);
      if (from && together === undefined) setResumedFrom(from);
      intendedStartRef.current = from;
      startUnderstoodRef.current = audioPreferenceRef.current;
      const requested = playbackCapabilities();
      return { created: await startSource(stream, requested.capabilities, from, addonSubtitleIds, {
        audioLanguage: audioPreferenceRef.current, subtitleLanguage: subtitlePreferenceRef.current, addonSubtitleLanguages,
        ...(handoff ? {
          audioTrack: handoff.audioTrack, subtitleTrack: handoff.subtitleTrack, quality: handoff.quality,
        } : {}),
      }), from, limited: requested.limited };
    })().then((result) => {
      if (!result) return;
      const { created, limited } = result;
      // The place may come from a longer version. At the very end this one would only count as seen.
      const from = created.duration && result.from >= created.duration ? 0 : result.from;
      if (!from) { intendedStartRef.current = 0; setResumedFrom(0); }
      if (disposed) { void api.stopPlayback(created.id).catch(() => undefined); return; }
      rememberSoundCapability(created.id, limited);
      if (sourceHandoffRef.current?.sourceId === stream.sourceId) sourceHandoffRef.current = null;
      applySession(created, true, from);
      report("DEBUG", `Playback session started in ${created.mode} mode`, {
        ...context(), mode: created.mode, hardware: created.hardware, acceleration: created.acceleration,
        video: created.video, audio: created.audio, resumedFrom: Math.round(from), capabilities: capabilities(),
      });
      // For direct play the server need not start FFmpeg, so the video element sets the
      // starting time itself. With remux/transcode the offset is already in the session URL.
      directStartRef.current = created.mode === "direct" ? from : 0;
      if (from > 0 && created.mode === "direct") {
        // Only for the stream it was meant for: a conversion that replaced it starts at `from` already.
        const attached = attachSeqRef.current;
        const move = () => {
          if (disposed || attached !== attachSeqRef.current) return;
          directStartRef.current = 0;
          // The same for a session that did not know how long the film is.
          const at = directTime(from) < (video.duration || Infinity) ? from : 0;
          if (!at) { intendedStartRef.current = 0; setResumedFrom(0); }
          video.currentTime = at && directTime(at); showTime(at);
        };
        if (video.readyState >= 1) move(); else video.addEventListener("loadedmetadata", move, { once: true });
      }
      // The server has chosen among the tracks the film carries; an addon fills the gap only
      // where the film left one, and by the same rule -- silence over understood dialogue.
      if (!handoff && created.subtitleTrack === null && !created.sidecarUrl && !created.online && !created.audioTracks[created.audioTrack]?.said) {
        if (subtitlePreferenceRef.current !== null) setAddonSubtitle(pickAddonSubtitle(
          addonSubtitles, subtitlePreferenceRef.current ?? subtitleLanguage,
          created.audioTracks[created.audioTrack]?.language, startUnderstoodRef.current, secondSubtitleLanguage,
        ));
      }
    }).catch((value) => {
      // A newer film already owns the player. Writing here would put the old failure on it
      // and drop the screen lock under a film that is starting.
      if (disposed) return;
      const recovering = recoveryInFlightRef.current;
      if (recovering) lostRecoveredRef.current = true;
      recoveryInFlightRef.current = false;
      const switched = switchedRef.current;
      const refind = sources?.panel?.refind;
      if (sourceIdGone(value) && refind && switched && !switched.renewed && switched.row.sourceId === stream?.sourceId) {
        switched.renewed = true;
        recoveryInFlightRef.current = true;
        const handoff = capturePlaybackHandoff();
        report("WARN", "Chosen source expired; reading its group again", { ...context(), phase: "start" });
        void refind(switched.row).then(async (fresh) => {
          if (disposed) return;
          if (!fresh) throw value;
          rememberPlaybackFor(fresh.sourceId, handoff);
          switchedRef.current = { row: fresh, at: switched.at, renewed: true };
          await sources!.onSwitch(fresh, switched.at);
        }).catch((failure) => {
          if (disposed) return;
          lostRecoveredRef.current = true;
          recoveryInFlightRef.current = false;
          abandon(describeError(failure));
        });
        return;
      }
      const message = value instanceof Error ? value.message : String(value);
      report("ERROR", `Playback did not start: ${message}`, { ...context(), phase: "start", capabilities: capabilities() });
      if (recovering) {
        abandon(describeError(value));
        return;
      }
      if (sourceHandoffRef.current?.sourceId === stream.sourceId) sourceHandoffRef.current = null;
      setError(describeError(value));
      setPlaybackFailed(true);
    }).finally(() => { if (!disposed) setBuffering(false); });
    return () => {
      disposed = true; detach();
      cancelSidecarMove();
      sidecarRequestRef.current?.abort(); sidecarRequestRef.current = null;
      if (bufferTimerRef.current !== undefined) { clearTimeout(bufferTimerRef.current); bufferTimerRef.current = undefined; }
      cancelEarlyStall();
      if (seekEpochRef.current === epoch) { seekEpochRef.current += 1; pendingSeekRef.current = null; seekingRef.current = false; seekInFlightRef.current = false; }
      if (!openRef.current) {
        recoveryInFlightRef.current = false;
        sourceHandoffRef.current = null;
        pendingSubtitleRef.current = null;
      }
      video.pause(); video.removeAttribute("src"); video.load();
      const id = sessionRef.current; sessionRef.current = null;
      if (id) {
        // The session is the server's only view of what is playing, so say who ended it and why.
        // A teardown while the player is still open means something below it changed the film.
        report("INFO", "Playback released by the player", { session: id, reason: openRef.current ? "the source or the title changed" : "the player was closed", title, stream: stream?.kind });
        void api.stopPlayback(id).catch(() => undefined);
      }
    };
  }, [open, stream, progressKey, fromBeginning, startAtSeconds, startAttempt, elementKey]);

  useEffect(() => {
    const url = session?.sidecarUrl;
    if (!url) { setSidecarReady(false); setSidecarPass(0); return; }
    const controller = new AbortController();
    const epoch = sidecarEpochRef.current;
    sidecarWatchRef.current = controller;
    setSidecarReady(false); setSidecarPass(0);
    void watchSidecar(
      url,
      controller.signal,
      () => timeRef.current,
      ({ complete, pass, coverage }) => {
        if (controller.signal.aborted || epoch !== sidecarEpochRef.current) return;
        sidecarLastStateRef.current = { complete, pass, coverage };
        sidecarCoverageRef.current = coverage;
        if (sidecarHoldingRef.current) return;
        setSidecarReady(true); setSidecarPass(pass);
      },
      undefined,
      undefined,
      (current) => {
        if (controller.signal.aborted || epoch !== sidecarEpochRef.current) return true;
        return adoptSidecarRevision(current);
      },
    );
    return () => {
      controller.abort();
      if (sidecarWatchRef.current === controller) sidecarWatchRef.current = null;
    };
  }, [session?.sidecarUrl, sidecarEpoch]);

  /** Inside the produced part we seek at once; otherwise the conversion restarts at the new position. */
  const seekTo = async (target: number, forceRestart = false, autoplayOverride?: boolean) => {
    const video = videoRef.current; if (!video) return;
    cancelEarlyStall();
    const bounded = Math.max(0, duration ? Math.min(target, duration - 1) : target);
    const previous = timeRef.current;
    setScrub(null); showTime(bounded);
    if (bounded < previous) updateReplay(null);
    // A forced restart may be an escalation away from direct play, so it must reach the server.
    if (modeRef.current === "direct" && !forceRestart && !seekInFlightRef.current && !recoveryInFlightRef.current) {
      video.currentTime = directTime(bounded);
      void moveSidecar(bounded);
      return;
    }
    const token = ++catchupRef.current;
    catchingUpRef.current = false;
    const relative = bounded - offsetRef.current;
    const end = video.seekable.length ? video.seekable.end(video.seekable.length - 1) : 0;
    const plan = forceRestart || seekInFlightRef.current ? "restart" : planSeek(relative, end);
    if (plan === "native") {
      moveInside(video, relative);
      void moveSidecar(bounded);
      return;
    }
    if (plan === "wait") {
      const epoch = seekEpochRef.current;
      showBufferSoon();
      const id = sessionRef.current;
      if (id) void api.pingPlayback(id, { waitingFor: bounded }).catch(() => undefined);
      catchingUpRef.current = true;
      const superseded = () => token !== catchupRef.current || epoch !== seekEpochRef.current;
      const hls = hlsRef.current;
      let waiting = true;
      if (hls) void reloadOnceListed(hls, relative, () => video.currentTime,
        () => !waiting || superseded() || hlsRef.current !== hls);
      const covered = await waitForSeekable(
        () => video.seekable.length ? video.seekable.end(video.seekable.length - 1) : 0,
        relative, AHEAD_CATCHUP_MS, superseded,
      );
      waiting = false;
      clearBuffering();
      if (token === catchupRef.current) catchingUpRef.current = false;
      if (token !== catchupRef.current || epoch !== seekEpochRef.current) return;
      if (covered) {
        moveInside(video, relative);
        void moveSidecar(bounded);
        return;
      }
    }

    pendingSeekRef.current = bounded;
    if (seekInFlightRef.current || (recoveryInFlightRef.current && !forceRestart)) return;
    let id = sessionRef.current; if (!id) return;
    const epoch = seekEpochRef.current;
    const sidecarEpoch = beginSidecarMove();
    let sidecarFinished = false;
    movePlaysRef.current = autoplayOverride ?? !video.paused;
    let attached = false;
    // Keep the last frame. The previous HLS generation stays served for a few
    // seconds, so destroying it here only produced a black screen and bufferStalledError.
    seekInFlightRef.current = true; seekingRef.current = true; setBuffering(true); setError(""); setPlaybackFailed(false); setSeekKept(false);
    // Asked to go on after giving up: a new failure gives up again.
    const gaveUp = abandonedRef.current;
    abandonedRef.current = false;
    video.pause();
    // A session started to recover from one the server had forgotten. If the viewer closes the
    // film or moves on before it is taken up, nothing else knows about it, and it would convert
    // and pull at the source on its own.
    let started: string | undefined;
    try {
      while (pendingSeekRef.current !== null && epoch === seekEpochRef.current) {
        const requested = pendingSeekRef.current; pendingSeekRef.current = null;
        let recoveredDirectAt: number | null = null;
        let next: PlaybackSession;
        const escalating = escalateRef.current; escalateRef.current = false;
        const stalled = escalating && escalateStalledRef.current; escalateStalledRef.current = false;
        try {
          if (currentSessionRef.current?.online) {
            // Nothing is converted, so there is nothing to restart: a new playback takes its place.
            await api.stopPlayback(id).catch(() => undefined);
            throw new ApiError("The playback session no longer exists.", 404, undefined, "err.playbackSessionGone");
          }
          const channels = trackSoundCapability(id);
          next = escalating ? await api.escalatePlayback(id, requested, stalled, channels) : await api.seekPlayback(id, requested, channels);
          // A seek that kept the playing generation kept the cap that generation was planned
          // under too, so a cleared cap is still the server's until the next restart clears it.
          if (!next.seekRestored) settleTrackSoundCapability(id, channels);
        }
        catch (value) {
          if (epoch !== seekEpochRef.current) return;
          if (!isSessionGone(value)) throw value;
          recoveryInFlightRef.current = true;
          // A fresh start would only hand back the stream the browser just refused.
          if (escalating) { abandon(t("player.browserRefused")); return; }
          // The server may have restarted in the meantime, or cleaned up an idle session.
          // A new HLS session starts at the target; a direct stream is moved by the browser.
          let limited = false;
          try {
            const start = playbackCapabilities();
            limited = start.limited;
            next = await startSource(stream!, start.capabilities, requested, addonSubtitleIds, {
              audioLanguage: audioPreferenceRef.current, subtitleLanguage: subtitlePreferenceRef.current, addonSubtitleLanguages,
              // The same file, so the same track numbers: what the viewer picked by hand comes along.
              ...(currentSessionRef.current ? {
                audioTrack: currentSessionRef.current.audioTrack,
                subtitleTrack: currentSessionRef.current.subtitleTrack,
                quality: currentSessionRef.current.quality,
              } : {}),
            });
          } catch (refused) {
            if (epoch !== seekEpochRef.current) return;
            // The session was listed long ago, and so was its source: the server dropped both. The
            // same version is found in a fresh list and started where this one stopped.
            const refind = sources?.panel?.refind;
            if (!sourceIdGone(refused) || !refind || !stream) throw refused;
            const handoff = capturePlaybackHandoff();
            report("WARN", "Playing source expired; reading its group again", { ...context(), phase: "seek" });
            const fresh = await refind(stream);
            if (epoch !== seekEpochRef.current) return;
            if (!fresh) throw refused;
            rememberPlaybackFor(fresh.sourceId, handoff);
            const target = pendingSeekRef.current ?? requested;
            pendingSeekRef.current = null;
            switchedRef.current = { row: fresh, at: target, renewed: true };
            await sources!.onSwitch(fresh, target);
            return;
          }
          id = next.id; started = next.id;
          rememberSoundCapability(next.id, limited);
          if (next.mode === "direct") recoveredDirectAt = requested;
        }
        if (epoch !== seekEpochRef.current) return;
        // If the viewer picked another spot meanwhile, the old generation is never attached.
        if (pendingSeekRef.current !== null) continue;
        if (next.seekRestored && session?.id === next.id && session.url === next.url) {
          recoveryInFlightRef.current = false;
          setSession(next);
          sidecarFinished = finishSidecarMove(sidecarEpoch, next.sidecarUrl, requested, id);
          showTime(filmTime(video));
          hlsRef.current?.startLoad(Math.max(video.currentTime, startInsideRef.current));
          if (movePlaysRef.current && !seatRef.current.party) autoPlay(video);
        } else {
          applySession(next, movePlaysRef.current, requested);
          sidecarFinished = finishSidecarMove(sidecarEpoch, next.sidecarUrl, requested, id);
        }
        attached = true;
        if (next.seekRestored) {
          if (shortRestartRef.current) {
            abandon(t("player.sourceStoppedEarly"));
            return;
          }
          setSeekKept(true);
        }
        if (recoveredDirectAt !== null) {
          // Held until the element can take it, so whatever reads the position meanwhile -- a
          // recovery above all -- sees where the film is meant to be.
          directStartRef.current = recoveredDirectAt;
          const attached = sourceEpochRef.current;
          const moveDirect = () => {
            if (attached !== sourceEpochRef.current) return;
            directStartRef.current = 0;
            const current = videoRef.current; if (current) current.currentTime = directTime(recoveredDirectAt!); showTime(recoveredDirectAt!);
          };
          if (videoRef.current && videoRef.current.readyState >= 1) moveDirect();
          else videoRef.current?.addEventListener("loadedmetadata", moveDirect, { once: true });
        }
      }
    }
    catch (value) {
      if (epoch !== seekEpochRef.current) return;
      const recovering = recoveryInFlightRef.current;
      if (recovering) lostRecoveredRef.current = true;
      recoveryInFlightRef.current = false;
      const message = value instanceof Error ? value.message : String(value);
      report("ERROR", `Seek failed: ${message}`, { ...context(), phase: "seek", target: Math.round(bounded) });
      // A file the app has let go of has nothing left to play, so Play starts the film again.
      if (recovering || gaveUp || (currentSessionRef.current?.engine && !deviceFileRef.current)) {
        abandon(describeError(value));
        return;
      }
      if (epoch === seekEpochRef.current) setError(describeError(value));
      setPlaybackFailed(true);
    }
    finally {
      if (started && started !== sessionRef.current) void api.stopPlayback(started).catch(() => undefined);
      if (!sidecarFinished && sidecarEpoch === sidecarMoveEpochRef.current) {
        resumeSidecar();
      }
      if (epoch === seekEpochRef.current) {
        pendingSeekRef.current = null; seekInFlightRef.current = false; seekingRef.current = false; setBuffering(false);
        if (!attached) setPaused(video.paused);
      }
    }
  };
  const partyTargetRef = useRef<{ position: number; timer: number } | null>(null);
  /** Where a step of ten seconds starts: pressed again, from where the last one was going. */
  const steppedFrom = () => partyTargetRef.current?.position ?? timeRef.current;
  useEffect(() => () => window.clearTimeout(partyTargetRef.current?.timer), []);
  /** Where the viewer wants to be. Together it is the time line that moves, and this player with it. */
  const goTo = async (target: number) => {
    if (handedOverRef.current) return;
    // The keyboard and the media keys may hold on to a render older than the last time line.
    const { party: now } = seatRef.current;
    if (!now) return seekTo(target);
    if (!now.canControl) { setPartyNotice(t("party.hostControls")); return; }
    const bounded = Math.max(0, duration ? Math.min(target, duration - 1) : target);
    setScrub(bounded);
    window.clearTimeout(partyTargetRef.current?.timer);
    // Several quick steps are one move for the others.
    const move = { position: bounded, timer: window.setTimeout(() => {
      void seatRef.current.seek(bounded, now).then(() => {
        if (partyTargetRef.current !== move) return;
        partyTargetRef.current = null;
        setScrub(null);
      });
    }, PARTY_SEEK_MS) };
    partyTargetRef.current = move;
  };
  seekToRef.current = (target) => { void goTo(target); };
  const skipBack = (seconds: number) => {
    const from = steppedFrom();
    const to = Math.max(0, from - seconds);
    const previous = replayRef.current;
    void goTo(to);
    updateReplay(!seatRef.current.party && skipBackSubtitles && replaySource() !== "none" ? replayAfterSkip(previous, from, to) : null);
  };
  skipBackRef.current = skipBack;

  // Until the film is loaded the clock still says zero, not where it was to start.
  const restartHere = (autoplay: boolean) => seekTo(directStartRef.current || timeRef.current, true, autoplay);

  const sessionGone = async () => {
    const id = sessionRef.current;
    if (!id) return false;
    try {
      await api.pingPlayback(id, { paused: userPausedRef.current });
      return false;
    } catch (value) {
      return isSessionGone(value);
    }
  };

  /** A server being restarted or updated is back within a minute or two, and the film goes on from
   *  where it stopped. Only a server that does not answer is waited for; any other failure ends. */
  const holdForServer = async (failed: string, resume: () => void) => {
    const id = sessionRef.current;
    if (!id || serverAwayRef.current) return;
    const attached = attachSeqRef.current;
    const current = () => openRef.current && sessionRef.current === id && attachSeqRef.current === attached && !abandonedRef.current;
    const moving = () => seekInFlightRef.current || recoveryInFlightRef.current;
    const answer = () => api.pingPlayback(id, { paused: userPausedRef.current })
      .then(() => "there" as const, (value: unknown) => isSessionGone(value) ? "gone" as const : serverUnreachable(value) ? "away" as const : "there" as const);
    serverAwayRef.current = true;
    try {
      const until = Date.now() + SERVER_AWAY_LIMIT_MS;
      let state = await answer();
      if (!current() || moving()) return;
      if (state === "there") { abandon(failed); return; }
      if (state === "away") {
        report("WARN", "The server stopped answering, waiting for it", context());
        clearBuffering();
        while (state === "away" || moving()) {
          setError(t("api.unreachable"));
          if (Date.now() >= until) { abandon(t("api.unreachable")); return; }
          await new Promise((resolve) => setTimeout(resolve, SERVER_RETRY_MS));
          if (!current()) return;
          state = await answer();
          if (!current()) return;
        }
        setError(""); setPlaybackFailed(false);
      }
      if (state === "there") { resume(); return; }
    } finally { serverAwayRef.current = false; }
    recoverLostSession("the server came back", failed);
  };
  holdForServerRef.current = holdForServer;

  const lostSessionFailed = () => t("player.playbackFailed", { details: t("err.playbackSessionGone"), type: "networkError" });

  const recoverLostSession = (reason: string, failed: string) => {
    if (handedOverRef.current || abandonedRef.current || seekInFlightRef.current || recoveryInFlightRef.current) return;
    if (lostRecoveredRef.current) {
      abandon(failed);
      return;
    }
    if (reason !== "resume" && userPausedRef.current) {
      if (!lostWhilePausedRef.current) {
        lostWhilePausedRef.current = true;
        report("WARN", "The playback session was released while paused", { ...context(), reason });
      }
      return;
    }
    lostRecoveredRef.current = true;
    recoveryInFlightRef.current = true;
    report("WARN", "The playback session was gone, starting a new one", { ...context(), reason });
    void restartHere(!userPausedRef.current);
  };
  recoverLostSessionRef.current = recoverLostSession;

  /** The service's refusal and a browser that cannot play it are final. Pieces that stop arriving
   *  are not: an address may have run out during a long pause, and a new playback gets a new one. */
  onlineFailedRef.current = (failure) => {
    report("ERROR", `The online film failed (${failure.kind} ${failure.code})`, { ...context(), messageKey: failure.messageKey });
    const message = failure.messageKey ? serverText(failure.messageKey, "", undefined)
      : failure.kind === "media" ? t("player.browserRefused")
        : t("player.playbackFailed", { details: failure.code, type: failure.kind });
    const refused = failure.messageKey?.startsWith("err.online") && failure.messageKey !== "err.onlineUnavailable";
    if (failure.kind === "media" || refused) { abandon(message); return; }
    const again = () => recoverLostSession(`online ${failure.kind}`, message);
    const id = sessionRef.current;
    if (!id) { abandon(message); return; }
    void api.pingPlayback(id).then(() => false, serverUnreachable).then((away) => {
      if (id !== sessionRef.current || abandonedRef.current || !openRef.current) return;
      if (away) void holdForServer(message, again); else again();
    });
  };

  /** A direct stream the browser cannot start gets one conversion: a copy when it simply never
   *  loaded, a transcode when it refused the stream outright. */
  refuseDirectRef.current = (why, details = {}, plays) => {
    if (modeRef.current !== "direct" || abandonedRef.current || recoveryInFlightRef.current) return;
    // A stall is this stream's own, even when an earlier one of the session played.
    if (why === "refused" && (playedRef.current || directRefusedRef.current)) return;
    directRefusedRef.current = true;
    escalateRef.current = true;
    escalateStalledRef.current = why === "stalled";
    stalledCopyRef.current = why === "stalled";
    if (why === "stalled") playedRef.current = false;
    report("WARN", why === "stalled"
      ? "Direct play never loaded, asking for a conversion"
      : "Direct play refused before it started, asking for a conversion", { ...context(), ...details });
    // The app lets go of the source before the server opens it: some hosts allow one reader.
    dropDeviceFile();
    void seekTo(Math.max(timeRef.current, directStartRef.current), true, plays);
  };

  /** The server prepares the film when the app cannot open it. An app that slept loses only its own
   *  address, and a server that was away only the file, so those are opened once more. */
  deviceFileFailedRef.current = (why, hidden, attached, plays) => {
    const id = sessionRef.current;
    if (!id || seekInFlightRef.current || recoveryInFlightRef.current) return;
    const again = () => {
      report("WARN", "Opening the file in the app again", { ...context(), why });
      const at = directStartRef.current || timeRef.current;
      applySession(currentSessionRef.current!, !userPausedRef.current, at);
      if (at > 0) moveDirectTo(at);
    };
    void api.pingPlayback(id, { paused: userPausedRef.current }).then(() => false, (value: unknown) => isSessionGone(value) || serverUnreachable(value)).then((away) => {
      if (!attached() || !openRef.current) return;
      if (away) void holdForServer(t("player.browserRefused"), again);
      else if (hidden) again();
      else refuseDirectRef.current("stalled", { why }, plays && !userPausedRef.current);
    });
  };

  recoverFromDecodeRef.current = (reason: string) => {
    // A restart is already on its way; whatever it produces decides the next step.
    if (abandonedRef.current || seekInFlightRef.current || recoveryInFlightRef.current) return;
    const action = planDecodeRecovery(modeRef.current, decodeRecoversRef.current);
    if (action === "give-up") {
      abandon(t("player.browserRefused"));
      return;
    }
    decodeRecoversRef.current = recordDecodeRecover(decodeRecoversRef.current);
    escalateRef.current = action === "escalate";
    report("WARN", `Restarting conversion after a decode error (${reason})`, { ...context(), action });
    // Safari reports an element whose media source it has closed as paused.
    void seekTo(timeRef.current, true, !userPausedRef.current);
  };

  /** Subtitles are read beside the conversion, so switching them leaves the picture alone. Ones picked by
   *  themselves say nothing about the language the viewer wants next. */
  const changeSubtitle = async (subtitle: number | null, picked: "viewer" | "itself" = "viewer") => {
    const id = sessionRef.current; if (!id) return;
    if (currentSessionRef.current?.online) {
      const language = subtitle === null ? undefined : numbered(currentSessionRef.current.subtitleTracks, subtitle)?.language;
      if (subtitle !== null) subtitlePreferenceRef.current = language ?? subtitlePreferenceRef.current;
      onPreferences?.({ audioLanguage: audioPreferenceRef.current, subtitleLanguage: subtitlePreferenceRef.current });
      protectedRef.current?.selectSubtitle(subtitle);
      onlineChoiceRef.current = { ...onlineChoiceRef.current, subtitle: subtitle === null ? null : numbered(currentSessionRef.current.subtitleTracks, subtitle) };
      setSession((current) => current?.id === id ? { ...current, subtitleTrack: subtitle } : current);
      return;
    }
    setError("");
    const epoch = beginSidecarMove();
    const attached = sourceEpochRef.current;
    try {
      const next = await api.setTrack(id, { subtitle, time: timeRef.current });
      if (sessionRef.current !== next.id) return;
      if (picked === "viewer") {
        if (next.subtitleTrack !== null) subtitlePreferenceRef.current = numbered(next.subtitleTracks, next.subtitleTrack)?.language ?? subtitlePreferenceRef.current;
        onPreferences?.({ audioLanguage: audioPreferenceRef.current, subtitleLanguage: subtitlePreferenceRef.current });
      }
      // An answer that names another stream than the one attached since it left is older: that
      // stream's descriptor stays, or the player would judge the audio it plays (the channel cap
      // above all) by a retired one. An answer about the attached stream itself is adopted.
      if (attached === sourceEpochRef.current || next.url === attachedUrlRef.current) setSession(next);
      if (epoch === sidecarMoveEpochRef.current) {
        finishSidecarMove(epoch, next.sidecarUrl, timeRef.current, next.id);
      } else {
        const sidecarUrl = currentSessionRef.current?.sidecarUrl;
        setSession((current) => current?.id === next.id ? { ...current, sidecarUrl } : current);
      }
    } catch (value) {
      if (epoch === sidecarMoveEpochRef.current) {
        resumeSidecar();
      }
      const message = value instanceof Error ? value.message : String(value);
      report("ERROR", `Subtitle switch failed: ${message}`, { ...context(), phase: "track", changes: { subtitle } });
      setError(`${t("player.subtitleSwitchFailed")} ${describeError(value)}`.trim());
    }
  };


  useEffect(() => {
    if (!open || !session || !autoSubtitleRef.current || subtitlePreferenceRef.current === null) return;
    // What an online film speaks is not known until it is loaded.
    if (session.online && !session.tracksKnown) return;
    // Late addon subtitles can only improve a choice the start made by itself: the language the
    // viewer reads before the second one, and never over dialogue they already understand.
    const heard = session.audioTracks[session.audioTrack];
    const spoken = heard?.language;
    if (heard?.said) return;
    if (startUnderstoodRef.current && spoken === startUnderstoodRef.current) return;
    const preferred = languageCode(subtitlePreferenceRef.current ?? undefined);
    const second = secondSubtitleLanguage === "none" || languageCode(secondSubtitleLanguage) === preferred
      ? ""
      : languageCode(secondSubtitleLanguage);
    const addonIn = (language: string) => language
      ? addonSubtitles.find((item) => languageCode(item.lang) === language) ?? null
      : null;
    const preferredAddon = addonIn(preferred);
    const secondAddon = addonIn(second);
    const embedded = session.subtitleTrack !== null ? numbered(session.subtitleTracks, session.subtitleTrack) : undefined;
    const shownLanguage = embedded ? languageCode(embedded.language) : languageCode(addonSubtitle?.lang);
    const nothingShown = session.subtitleTrack === null && addonSubtitle === null;
    let target: Subtitle | null = null;
    if (nothingShown) target = preferredAddon ?? secondAddon;
    else if (second && shownLanguage === second && preferredAddon) target = preferredAddon;
    else if (embedded?.forced && shownLanguage === preferred && preferredAddon) target = preferredAddon;
    if (!target) return;

    let active = true;
    void (async () => {
      if (embedded) await changeSubtitle(null);
      // The viewer may have chosen for themselves while the track change was on its way.
      if (active && autoSubtitleRef.current) setAddonSubtitle(target);
    })();
    return () => { active = false; };
    // The session as well: subtitles that answered while the start was in flight are looked at
    // once it is there, since the start itself went out without them.
  }, [open, session?.id, session?.tracksKnown, stream?.sourceId, stream?.subtitles, subtitles]);

  const keptSound = session && soundsInside(session) ? session.audioTrack : null;
  useEffect(() => {
    const video = videoRef.current;
    if (keptSound === null || !video) return;
    const apply = () => {
      const tracks = (video as HTMLVideoElement & { audioTracks?: ArrayLike<{ enabled: boolean }> }).audioTracks;
      if (!tracks?.[keptSound]) return;
      tracks[keptSound].enabled = true;
      Array.from(tracks).forEach((track, index) => { if (index !== keptSound) track.enabled = false; });
    };
    apply();
    video.addEventListener("loadedmetadata", apply);
    return () => video.removeEventListener("loadedmetadata", apply);
  }, [session?.id, keptSound]);

  /** One change at a time: answers that overtake each other would attach the older stream last. */
  const changeTrack = async (changes: { audio?: number; subtitle?: number | null; quality?: number | null }) => {
    const id = sessionRef.current; if (!id) return;
    const online = currentSessionRef.current?.online ? currentSessionRef.current : null;
    if (online) {
      const audio = changes.audio;
      if (audio === undefined || !online.audioTracks[audio]) return;
      protectedRef.current?.selectAudio(audio);
      audioPreferenceRef.current = online.audioTracks[audio].language ?? audioPreferenceRef.current;
      onPreferences?.({ audioLanguage: audioPreferenceRef.current, subtitleLanguage: subtitlePreferenceRef.current });
      onlineChoiceRef.current = { ...onlineChoiceRef.current, audio: online.audioTracks[audio] };
      setSession((current) => current?.id === id ? { ...current, audioTrack: audio } : current);
      return;
    }
    const held = currentSessionRef.current;
    if (changes.audio !== undefined && held?.id === id && soundsInside(held)) {
      const audioTrack = changes.audio;
      audioPreferenceRef.current = held.audioTracks[audioTrack]?.language ?? audioPreferenceRef.current;
      setSession((now) => now?.id === id ? { ...now, audioTrack } : now);
      onPreferences?.({ audioLanguage: audioPreferenceRef.current, subtitleLanguage: subtitlePreferenceRef.current });
      return;
    }
    const before = trackTurnRef.current?.id === id ? trackTurnRef.current.done : null;
    const done = (async () => {
      if (before) {
        await before;
        if (sessionRef.current !== id || abandonedRef.current) return;
      }
      await switchTrack(id, changes);
    })();
    const turn = { id, done };
    trackTurnRef.current = turn;
    await done;
    if (trackTurnRef.current === turn) trackTurnRef.current = null;
  };

  /** Another track or quality means another FFmpeg mapping, so the conversion restarts at the current position. */
  const switchTrack = async (id: string, changes: { audio?: number; subtitle?: number | null; quality?: number | null }) => {
    const overtaken = () => sessionRef.current !== id;
    const at = timeRef.current;
    const epoch = seekEpochRef.current;
    const askedBefore = pendingSeekRef.current;
    // A seek already under way lets go of the lock itself, and makes the ones asked for after it.
    const seekRuns = seekInFlightRef.current;
    const video = videoRef.current;
    const sidecarEpoch = beginSidecarMove();
    cancelEarlyStall();
    seekInFlightRef.current = true; seekingRef.current = true; setBuffering(true); setError(""); setPlaybackFailed(false);
    if (!seekRuns) movePlaysRef.current = !userPausedRef.current;
    video?.pause();
    let movedTo: number | null = null;
    try {
      // If the connection fails on the way, the server still performs the switch and the two
      // states drift apart; a second attempt returns what the session really holds.
      let capability = trackSoundCapability(id);
      const next = await api.setTrack(id, { ...changes, ...capability, time: at })
        .catch((error) => {
          if (error instanceof ApiError) throw error;
          capability = trackSoundCapability(id);
          return api.setTrack(id, { ...changes, ...capability, time: at });
        });
      settleTrackSoundCapability(id, capability);
      if (overtaken()) return;
      // A seek asked for meanwhile only left its target here.
      if (!seekRuns && pendingSeekRef.current !== askedBefore) { movedTo = pendingSeekRef.current; pendingSeekRef.current = null; }
      applySession(next, movePlaysRef.current, at);
      finishSidecarMove(sidecarEpoch, next.sidecarUrl, at, next.id);
      // Going back to the original may end as direct playback from zero; we move the position ourselves.
      if (next.mode === "direct" && (movedTo ?? at) > 0) moveDirectTo(movedTo ?? at);
      if (next.mode === "direct" && movedTo !== null) {
        void moveSidecar(movedTo);
        movedTo = null;
      }
    }
    catch (value) {
      // The film changed while the switch was in flight. The new one has its own lock.
      if (overtaken()) return;
      if (!seekRuns) pendingSeekRef.current = null;
      if (sidecarEpoch === sidecarMoveEpochRef.current) {
        resumeSidecar();
      }
      const message = value instanceof Error ? value.message : String(value);
      report("ERROR", `Track switch failed: ${message}`, { ...context(), phase: "track", changes });
      setError(describeError(value));
      setPlaybackFailed(true);
      if (video && !seekRuns) setPaused(video.paused);
    }
    finally {
      // A film opened meanwhile has its own lock.
      if (epoch === seekEpochRef.current && !seekRuns) { seekInFlightRef.current = false; seekingRef.current = false; setBuffering(false); }
    }
    if (movedTo !== null && epoch === seekEpochRef.current && !recoveryInFlightRef.current) await seekTo(movedTo, false, movePlaysRef.current);
  };

  /** A direct stream attached at a position: its descriptor starts at zero, so the element is
   *  moved there once it can take it. Until then the position is held in `directStartRef`, so
   *  whatever reads it meanwhile -- a recovery above all -- sees where the film is meant to be. */
  const moveDirectTo = (at: number) => {
    directStartRef.current = at;
    const attached = sourceEpochRef.current;
    const moveDirect = () => {
      // Only the stream this attached; a later one has its own timeline.
      if (attached !== sourceEpochRef.current) return;
      directStartRef.current = 0;
      const current = videoRef.current; if (current) current.currentTime = directTime(at); showTime(at);
    };
    if (videoRef.current && videoRef.current.readyState >= 1) moveDirect();
    else videoRef.current?.addEventListener("loadedmetadata", moveDirect, { once: true });
  };

  /** A sound switch turned on, or an element captured, while the server was never told of the
   *  six-channel cap: a later restart the server plans on its own would otherwise leave it out.
   *  This is a note and nothing more -- the server takes the cap only when the stream playing
   *  meets it, and never restarts for it -- so its answer has nothing to attach. A stream that
   *  breaks the cap (a request answered after a switch went on) plays on through the plain
   *  pass-through: the next restart carries the cap, and the sound panel offers to convert it. */
  const syncSoundCapability = () => {
    const id = sessionRef.current;
    const current = currentSessionRef.current;
    if (!id || current?.id !== id || seekInFlightRef.current || !sound.supported) return;
    if (soundLimitedSessionRef.current === id || !soundCapabilityNeeded() || !soundEligible(current)) return;
    soundLimitedSessionRef.current = id;
    api.setTrack(id, { maxAudioChannels: 6, note: true, time: timeRef.current }).catch((value) => {
      if (soundLimitedSessionRef.current === id) soundLimitedSessionRef.current = null;
      report("WARN", `Channel limit not sent: ${value instanceof Error ? value.message : String(value)}`, { ...context(), phase: "track" });
    });
  };
  useEffect(() => {
    if (open) syncSoundCapability();
  }, [open, session, soundPrefs.dialogue, soundPrefs.level, sound.connected, sound.supported]);

  const changeQuality = (value: number | null) => {
    stallsRef.current = []; stallAdviceEpochRef.current += 1; setQualityHint(null); setSpeedHint(false);
    void changeTrack({ quality: value });
  };

  /** A stall waiting out its grace belongs to the stream it happened on: a seek, a track or
   *  quality change and a new stream all drop it, so it never counts against the next one. */
  function cancelEarlyStall() {
    if (earlyStallRef.current !== undefined) { clearTimeout(earlyStallRef.current); earlyStallRef.current = undefined; }
  }

  /** A micro-stall under 400 ms never lights the notice up; it would blink on every buffer top-up. */
  const showBufferSoon = () => {
    if (bufferTimerRef.current !== undefined) return;
    bufferTimerRef.current = window.setTimeout(() => { bufferTimerRef.current = undefined; setBuffering(true); }, 400);
  };
  const clearBuffering = () => {
    if (bufferTimerRef.current !== undefined) { clearTimeout(bufferTimerRef.current); bufferTimerRef.current = undefined; }
    cancelEarlyStall();
    setBuffering(false);
  };

  /** Repeated stalls outside a seek signal a weak link; offer a lower quality. A hiccup inside a
   *  conversion's first two segments is the handover -- hls.js learns of the third only on its
   *  first playlist reload -- so it counts only when playback has not resumed a while later. */
  const noteStall = () => {
    // Nobody waits for a paused film, and only `playing` would take the notice away.
    if (userPausedRef.current) return;
    showBufferSoon();
    const video = videoRef.current;
    if (!video || video.seeking || seekingRef.current) return;
    const now = Date.now();
    if ((seekBeganAtRef.current !== null && now - seekBeganAtRef.current < SEEK_SETTLE_MS)
      || (seekResumedAtRef.current !== null && now - seekResumedAtRef.current < SEEK_RESUME_SETTLE_MS)) {
      earlyStallRef.current ??= window.setTimeout(() => {
        earlyStallRef.current = undefined;
        if (!seekingRef.current) countStall();
      }, SEEK_STALL_GRACE_MS);
      return;
    }
    const began = Math.max(0, (currentSessionRef.current?.offset ?? 0) - offsetRef.current);
    if (modeRef.current === "direct" ? video.currentTime < 1 : video.currentTime < began + CONVERSION_SETTLE_S) {
      if (modeRef.current === "direct" || earlyStallRef.current !== undefined) return;
      earlyStallRef.current = window.setTimeout(() => {
        earlyStallRef.current = undefined;
        if (!seekingRef.current) countStall();
      }, EARLY_STALL_GRACE_MS);
      return;
    }
    countStall();
  };

  const countStall = () => {
    const now = Date.now();
    stallsRef.current = [...stallsRef.current.filter((at) => now - at < 60_000), now];
    if (stallsRef.current.length < 3) return;
    if (speedRef.current > 1) {
      stallAdviceEpochRef.current += 1;
      setQualityHint(null);
      setSpeedHint(true);
      return;
    }
    setSpeedHint(false);
    // A lower quality usually cuts the bitrate, which fixes stalling caused by the network; a file
    // that already fits a quality is copied at its own bitrate, so for one the offer helps less.
    // It also means transcoding, which a weak CPU cannot keep up with unaided -- the advice
    // would then hurt more than it helps. So we ask the server whether it has acceleration;
    // the hardware flag does not answer that, being always false while remuxing, where VAAPI
    // is not used at all.
    report("WARN", "Playback keeps stalling", {
      ...context(), stalls: stallsRef.current.length, quality: session?.quality ?? null,
      hardware: session?.hardware, acceleration: session?.acceleration,
    });
    const offerLower = () => {
      if (speedRef.current > 1) {
        setQualityHint(null);
        setSpeedHint(true);
        return;
      }
      setSpeedHint(false);
      const target = session?.online ? null : lowerQuality(session?.quality ?? null, session?.limit);
      if (target !== null) setQualityHint(target);
    };
    if (session?.online || (session?.acceleration && session.mode !== "transcode")) { offerLower(); return; }
    // The server knows whether a conversion is late over the size of the picture itself, where a lower
    // quality would not help. And a session that began while the server was still probing FFmpeg was
    // told "no acceleration"; ask again before deciding the advice would hurt.
    const id = sessionRef.current;
    if (!id) return;
    const adviceEpoch = stallAdviceEpochRef.current;
    const accelerated = session?.acceleration === true;
    void api.playbackStatus(id).catch(() => ({ acceleration: accelerated, tooHeavy: false })).then((status) => {
      if (!(accelerated || status.acceleration || status.tooHeavy) || sessionRef.current !== id || !openRef.current) return;
      // A quality chosen by hand (or the hint dismissed) while this was in flight wins.
      if (stallAdviceEpochRef.current !== adviceEpoch) return;
      if (status.tooHeavy) setQualityHint("source"); else offerLower();
    });
  };

  /** Steps small enough to land on the line, large enough to get there quickly. */
  const nudgeSubtitles = (by: number) => {
    setSubtitlesHidden(false);
    setSubtitleDelay((value) => Math.max(-SUBTITLE_DELAY_LIMIT_S, Math.min(SUBTITLE_DELAY_LIMIT_S, Math.round((value + by) * 100) / 100)));
  };

  nudgeSubtitlesRef.current = nudgeSubtitles;

  const toggleSubtitles = () => {
    updateReplay(null);
    if (lends) { setQuiet(!quiet); return; }
    const first = noSubtitles && !quietReveals ? firstSubtitle() : undefined;
    if (first) { void chooseSubtitle(first); return; }
    setQuiet(false);
    if (!quietReveals) setSubtitlesHidden((value) => !value);
  };

  /** The viewer says whether they understand a sound nothing names. The subtitles that came by themselves are
   *  then picked again as the start would pick them; the ones the viewer chose stay, and so does their language. */
  const sayUnderstood = async (understood: boolean) => {
    const id = sessionRef.current, before = currentSessionRef.current;
    if (!id || before?.id !== id || soundBusy) return;
    const audioTrack = before.audioTrack;
    setSoundBusy(true);
    // Answered in the settings: taking it back must not bring the question up again.
    if (!understood) setSoundOfferGone(soundKey);
    try {
      await api.understoodSound(id, audioTrack, understood);
      const held = currentSessionRef.current;
      if (sessionRef.current !== id || held?.id !== id) return;
      const audioTracks = held.audioTracks.map((track, index) => index === audioTrack ? { ...track, said: understood || undefined } : track);
      setSession((current) => current?.id === id ? { ...current, audioTracks } : current);
      if (held.audioTrack !== audioTrack || !autoSubtitleRef.current || subtitlePreferenceRef.current === null) return;
      const { subtitleTrack } = pickOnlineTracks(audioTracks, audioTrack, held.subtitleTracks, {
        understood: startUnderstoodRef.current, subtitles: subtitlePreferenceRef.current, secondSubtitles: secondSubtitleLanguage,
        addonLanguages: addonSubtitles.flatMap((item) => item.lang ?? []),
      });
      setAddonSubtitle(subtitleTrack === null && !understood
        ? pickAddonSubtitle(addonSubtitles, subtitlePreferenceRef.current, undefined, startUnderstoodRef.current, secondSubtitleLanguage) : null);
      if (subtitleTrack !== held.subtitleTrack) await changeSubtitle(subtitleTrack, "itself");
    } catch (value) {
      report("ERROR", `Understood sound not saved: ${value instanceof Error ? value.message : String(value)}`, { ...context(), phase: "track" });
      if (sessionRef.current === id) setError(describeError(value));
    } finally { setSoundBusy(false); }
  };

  const chooseSubtitle = async (value: string) => {
    if (value === "more") return;
    autoSubtitleRef.current = false;
    // Touching the picker is an explicit instruction, so it always ends the quick hide:
    // the chosen track shows up right away and turning subtitles off clears the crossed icon.
    pendingSubtitleRef.current = null;
    updateReplay(null);
    setQuiet(false);
    setSubtitlesHidden(false);
    if (value.startsWith("embedded:")) { setAddonSubtitle(null); await changeSubtitle(Number(value.slice(9))); return; }
    if (session?.subtitleTrack !== null && session !== null) await changeSubtitle(null);
    const next = value.startsWith("addon:") ? addonSubtitles[Number(value.slice(6))] ?? null : null;
    subtitlePreferenceRef.current = next?.lang ?? null;
    onPreferences?.({ audioLanguage: audioPreferenceRef.current, subtitleLanguage: subtitlePreferenceRef.current });
    setAddonSubtitle(next);
  };

  // A media-server original is reported as a playback session: every ten seconds while playing,
  // every twenty seconds while paused, immediately on a pause change or seek, and stopped on close.
  useEffect(() => {
    if (!open || !remoteItem) return;
    let playId = newRemotePlayId();
    remotePlayIdRef.current = playId;
    const body = (event: "start" | "progress" | "stop") => ({
      mediaSourceId: remoteItem.mediaSourceId,
      position: Math.round(reportRef.current.position),
      paused: pausedRef.current,
      event,
      playId,
    });
    const report = (event: "start" | "progress" | "stop") => {
      if ((handedOverRef.current && !savesHereRef.current) || remotePlayIdRef.current !== playId) return;
      void api.reportRemotePlayback(remoteItem.libraryId, remoteItem.itemId, body(event)).catch(() => undefined);
    };
    lastRemoteReportAt.current = Date.now();
    report("start");
    // The television reports a playback of its own.
    remoteReportRef.current = {
      stop: () => {
        if (remotePlayIdRef.current !== playId) return;
        report("stop");
        remotePlayIdRef.current = null;
      },
      start: () => {
        if (remotePlayIdRef.current) return;
        playId = newRemotePlayId();
        remotePlayIdRef.current = playId;
        lastRemoteReportAt.current = Date.now();
        report("start");
      },
    };
    const timer = setInterval(() => {
      // A wall clock set back makes the gap negative: report rather than stay silent until it catches up.
      const sinceLast = Date.now() - lastRemoteReportAt.current;
      if (pausedRef.current && sinceLast >= 0 && sinceLast < PAUSED_REPORT_MS) return;
      lastRemoteReportAt.current = Date.now();
      report("progress");
    }, 10_000);
    const leaving = () => {
      if ((!handedOverRef.current || savesHereRef.current) && remotePlayIdRef.current === playId) api.reportRemotePlaybackOnUnload(remoteItem.libraryId, remoteItem.itemId, body("stop"));
    };
    window.addEventListener("pagehide", leaving);
    return () => {
      clearInterval(timer);
      window.removeEventListener("pagehide", leaving);
      report("stop");
      if (remotePlayIdRef.current === playId) remotePlayIdRef.current = null;
      remoteReportRef.current = null;
    };
  }, [open, remoteItem]);

  const firstPauseReport = useRef(true);
  useEffect(() => {
    if (firstPauseReport.current) {
      firstPauseReport.current = false;
      return;
    }
    if (!open || !remoteItem) return;
    if (handedOverRef.current && !savesHereRef.current) return;
    const playId = remotePlayIdRef.current;
    if (!playId) return;
    lastRemoteReportAt.current = Date.now();
    void api.reportRemotePlayback(remoteItem.libraryId, remoteItem.itemId, {
      mediaSourceId: remoteItem.mediaSourceId,
      position: Math.round(reportRef.current.position),
      paused,
      event: "progress",
      playId,
    }).catch(() => undefined);
  }, [paused]);

  const reportSeek = () => {
    if (!open || !remoteItem) return;
    if (handedOverRef.current && !savesHereRef.current) return;
    const playId = remotePlayIdRef.current;
    if (!playId) return;
    lastRemoteReportAt.current = Date.now();
    void api.reportRemotePlayback(remoteItem.libraryId, remoteItem.itemId, {
      mediaSourceId: remoteItem.mediaSourceId,
      position: Math.round(reportRef.current.position),
      paused: pausedRef.current,
      event: "progress",
      playId,
    }).catch(() => undefined);
  };

  // The position is reported every ten seconds and once more on close, so nothing is lost.
  // Leaving the page unmounts nothing, so a closed tab or a desktop window switching servers
  // reports it from `pagehide` with a request that outlives the page.
  useEffect(() => {
    if (!open || !progressKey) return;
    const handOver = reserveProgressSave();
    // Capture the playing source: closing can replace the prop with the browse panel's row
    // before this effect saves its final position. A switch flushes the old source first.
    const payload = () => progressToSave(reportRef.current, {
      key: progressKey, title,
      path: stream?.localPath,
      poster: progressPoster,
      addonKey: progressAddonKey,
      ...(stream?.stableKey ? { stableKey: stream.stableKey } : {}),
      ...(shuffle ? { shuffle: true as const } : {}),
      // The row says which media-server version it was played from, so the detail can name it.
      ...(remoteItem ? { remote: { libraryId: remoteItem.libraryId, itemId: remoteItem.itemId, mediaSourceId: remoteItem.mediaSourceId } } : {}),
    });
    let lastSent: { position: number; duration: number } | undefined;
    const send = (final = false) => {
      if (handedOverRef.current && !savesHereRef.current) return;
      const body = payload();
      if (body) {
        if (!final && lastSent && Math.abs(body.position - lastSent.position) < 1 && body.duration === lastSent.duration) return;
        const saved = final ? { ...body, final: true as const } : body;
        void api.saveProgress(saved).then(() => {
          lastSent = { position: body.position, duration: body.duration };
          if (final) onProgressSavedRef.current?.(saved.key);
        }).catch(() => undefined);
      }
    };
    const leaving = () => {
      if (handedOverRef.current && !savesHereRef.current) return;
      const body = payload();
      if (body) api.saveProgressOnUnload({ ...body, final: true });
    };
    const timer = setInterval(send, 10_000);
    saveNowRef.current = async () => { const body = payload(); if (body) await api.saveProgress({ ...body, final: true }); };
    window.addEventListener("pagehide", leaving);
    return () => {
      saveNowRef.current = async () => undefined;
      clearInterval(timer);
      window.removeEventListener("pagehide", leaving);
      try { send(true); } finally { handOver(); }
    };
  }, [open, stream, progressKey, remoteItem, title, progressPoster, progressAddonKey, shuffle]);

  // The same cadence for a media-server version the catalogue cannot name: the only one that keeps
  // the position in the remote-state store of its own item.
  useEffect(() => {
    if (!open || !remoteItem || progressKey) return;
    const handOver = reserveProgressSave();
    const payload = () => {
      const { position, duration } = reportRef.current;
      if (!duration || position < 5) return null;
      return { position: Math.round(position), duration: Math.round(duration), mediaSourceId: remoteItem.mediaSourceId };
    };
    let lastSent: { position: number; duration: number } | undefined;
    // The final write names the version it wrote, so the detail behind the player can read its own
    // store again the moment the write landed -- never before it, and never on another version's.
    const send = (final = false) => {
      if (handedOverRef.current && !savesHereRef.current) return;
      const body = payload();
      if (!body) return;
      if (!final && lastSent && Math.abs(body.position - lastSent.position) < 1 && body.duration === lastSent.duration) return;
      void api.saveRemoteState(remoteItem.libraryId, remoteItem.itemId, final ? { ...body, final: true } : body)
        .then(() => {
          lastSent = { position: body.position, duration: body.duration };
          if (final) onProgressSavedRef.current?.(remoteVersionKey(remoteItem));
        })
        .catch(() => undefined);
    };
    const leaving = () => {
      if (handedOverRef.current && !savesHereRef.current) return;
      const body = payload();
      if (body) api.saveRemoteStateOnUnload(remoteItem.libraryId, remoteItem.itemId, { ...body, final: true });
    };
    const timer = setInterval(send, 10_000);
    saveNowRef.current = async () => { const body = payload(); if (body) await api.saveRemoteState(remoteItem.libraryId, remoteItem.itemId, { ...body, final: true }); };
    window.addEventListener("pagehide", leaving);
    return () => {
      saveNowRef.current = async () => undefined;
      clearInterval(timer);
      window.removeEventListener("pagehide", leaving);
      try { send(true); } finally { handOver(); }
    };
  }, [open, remoteItem, progressKey]);

  useEffect(() => {
    handedOverRef.current = false;
    savesHereRef.current = false;
    return () => { airPlayGenerationRef.current += 1; setTelevision(null); };
  }, [open, stream]);

  useEffect(() => {
    if (!open) return;
    const checkSession = async () => {
      // An online film stays recovered for a while, and still has to be kept alive.
      if (handedOverRef.current || abandonedRef.current || (lostRecoveredRef.current && !currentSessionRef.current?.online) || lostWhilePausedRef.current || recoveryInFlightRef.current) return;
      const id = sessionRef.current;
      if (!id) return;
      try {
        await api.pingPlayback(id, { paused: userPausedRef.current });
      } catch (value) {
        if (id === sessionRef.current && isSessionGone(value)) {
          recoverLostSessionRef.current("ping", lostSessionFailed());
        }
      }
    };
    checkSessionRef.current = () => void checkSession();
    const timer = setInterval(() => void checkSession(), 30_000);
    const visible = () => { if (document.visibilityState === "visible") void checkSession(); };
    document.addEventListener("visibilitychange", visible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", visible);
    };
  }, [open]);

  // Safari keeps asking for the pieces of a playback that is gone and never says so.
  useEffect(() => {
    if (!open || !session?.online) return;
    let last = -1;
    const timer = setInterval(() => {
      const video = videoRef.current;
      if (!video || video.paused || video.ended) return;
      if (video.currentTime === last) checkSessionRef.current();
      last = video.currentTime;
    }, 3_000);
    return () => clearInterval(timer);
  }, [open, session?.id]);

  // Closing the tab is not closing the player: nothing unmounts, so without this the server
  // keeps the conversion and its read of the source until it notices nobody is watching.
  useEffect(() => {
    if (!open) return;
    const leaving = () => { const id = sessionRef.current; if (id) api.stopPlaybackOnUnload(id); };
    window.addEventListener("pagehide", leaving);
    return () => window.removeEventListener("pagehide", leaving);
  }, [open]);

  const resumeLostWhilePaused = () => {
    if (!lostWhilePausedRef.current || handedOverRef.current) return;
    lostWhilePausedRef.current = false;
    userPausedRef.current = false;
    sleepHeldRef.current = false;
    recoverLostSession("resume", lostSessionFailed());
  };

  const toggle = () => {
    if (handedOverRef.current) return;
    const video = videoRef.current;
    if (!video) return;
    // Nothing is attached after a failed start, so playing the element would do nothing at all.
    if (playbackFailed && !sessionRef.current) {
      setStartAttempt((attempt) => attempt + 1);
      return;
    }
    // Together the button speaks for everybody, so it never restarts this player alone.
    if (abandonedRef.current && !seatRef.current.party) {
      setUserPaused(false);
      userPausedRef.current = false;
      lostRecoveredRef.current = false;
      void restartHere(true);
      return;
    }
    if (seatRef.current.party) { seatRef.current.toggle(); return; }
    const moving = seekInFlightRef.current;
    if (moving ? !movePlaysRef.current : video.paused) {
      if (airPlayErrorRef.current) {
        airPlayErrorRef.current = false;
        setError("");
      }
      if (soundPrefsRef.current.dialogue || soundPrefsRef.current.level) sound.activate();
      sleepHeldRef.current = false;
      setUserPaused(false);
      userPausedRef.current = false;
      if (lostWhilePausedRef.current) {
        resumeLostWhilePaused();
        return;
      }
      if (moving) { movePlaysRef.current = true; setPaused(false); return; }
      void video.play().catch(() => undefined);
    }
    else {
      setUserPaused(true);
      userPausedRef.current = true;
      if (moving) { movePlaysRef.current = false; setPaused(true); }
      video.pause();
    }
  };
  toggleRef.current = toggle;

  const lastMediaPositionAtRef = useRef(-Infinity);
  const mediaPositionKeyRef = useRef<string | null>(null);
  const mediaPositionPublishedRef = useRef(false);
  const reportMediaPosition = () => {
    const owner = mediaOwnerRef.current;
    if (!ownsMediaSession(owner)) return;
    const session = mediaSession();
    if (!session) return;
    const state = mediaPositionState(timeRef.current, duration, speedRef.current);
    if (!state) {
      if (!mediaPositionPublishedRef.current) return;
      try {
        session.setPositionState();
      } catch { /* the browser may not support position state */ }
      finally {
        mediaPositionPublishedRef.current = false;
        lastMediaPositionAtRef.current = Date.now();
      }
      return;
    }
    try {
      session.setPositionState(state);
      mediaPositionPublishedRef.current = true;
    } catch { /* the browser can refuse a position it cannot represent */ }
    finally { lastMediaPositionAtRef.current = Date.now(); }
  };
  const reportMediaPositionRef = useRef(reportMediaPosition);
  reportMediaPositionRef.current = reportMediaPosition;

  useEffect(() => {
    const owner = mediaOwnerRef.current;
    if (!open) {
      mediaOpenedRef.current = false;
      return;
    }
    if (!mediaOpenedRef.current) {
      claimMediaSession(owner);
      mediaOpenedRef.current = true;
      // A timeline another player published must not show while this one has no duration yet.
      try { mediaSession()?.setPositionState(); } catch { /* position state unsupported */ }
    }
    if (!ownsMediaSession(owner)) return;
    const session = mediaSession();
    if (!session) return;
    mediaHandlersCleanupRef.current?.();
    mediaHandlersCleanupRef.current = bindMediaSession(session, {
      play: () => { noteInput(); if (savesHereRef.current) { televisionRef.current?.play(); return; } if (shownPausedRef.current) toggleRef.current(); },
      pause: () => { noteInput(); if (savesHereRef.current) { televisionRef.current?.pause(); return; } if (!shownPausedRef.current) toggleRef.current(); },
      seekBy: (delta) => {
        noteInput();
        if (savesHereRef.current) { televisionRef.current?.seek(timeRef.current + delta); return; }
        if (delta < 0) skipBackRef.current(-delta);
        else void seekToRef.current(timeRef.current + delta);
      },
      seekTo: (seconds) => { noteInput(); if (savesHereRef.current) { televisionRef.current?.seek(seconds); return; } void seekToRef.current(seconds); },
      ...(onPrevious ? {
        previous: () => { noteInput(); if (!savesHereRef.current && !nextBusyRef.current) void onPreviousRef.current?.(); },
      } : {}),
      ...(onNext ? {
        next: () => { noteInput(); if (!savesHereRef.current && !nextBusyRef.current) void onNextRef.current?.(); },
      } : {}),
    });
  }, [open, Boolean(onNext), Boolean(onPrevious)]);

  useEffect(() => {
    if (!open) return;
    const owner = mediaOwnerRef.current;
    if (!ownsMediaSession(owner)) return;
    const session = mediaSession();
    if (session) setMediaMetadata(session, title, progressPoster, window.location.href);
  }, [open, title, progressPoster]);

  // Published from the video itself and on its own play/pause events: the React `paused` flag can
  // already hold the value a reopened player reaches, and then no effect would run again.
  useEffect(() => {
    if (!open) return;
    const video = videoRef.current;
    const publish = () => {
      if (savesHereRef.current || !ownsMediaSession(mediaOwnerRef.current)) return;
      const session = mediaSession();
      const plays = seekInFlightRef.current ? movePlaysRef.current : video?.paused === false;
      if (session) session.playbackState = plays ? "playing" : "paused";
    };
    publish();
    if (!video) return;
    video.addEventListener("play", publish);
    video.addEventListener("pause", publish);
    return () => {
      video.removeEventListener("play", publish);
      video.removeEventListener("pause", publish);
    };
  }, [open, paused, elementKey]);

  useEffect(() => {
    if (!open) {
      lastMediaPositionAtRef.current = -Infinity;
      mediaPositionKeyRef.current = null;
      return;
    }
    const key = `${duration}|${speed}|${paused}`;
    const changed = key !== mediaPositionKeyRef.current;
    mediaPositionKeyRef.current = key;
    if (!changed && Date.now() - lastMediaPositionAtRef.current < 5000) return;
    reportMediaPositionRef.current();
  }, [open, time, duration, speed, paused]);

  useEffect(() => {
    if (!open) return;
    const video = videoRef.current;
    if (!video) return;
    const seeked = () => {
      lastMediaPositionAtRef.current = -Infinity;
      reportMediaPositionRef.current();
    };
    video.addEventListener("seeked", seeked);
    return () => video.removeEventListener("seeked", seeked);
  }, [open, elementKey]);

  // Only the player holding the session may clear it; a losing player must leave the winner alone.
  useEffect(() => {
    if (!open) return;
    const owner = mediaOwnerRef.current;
    return () => {
      if (!releaseMediaSession(owner)) return;
      mediaHandlersCleanupRef.current?.();
      mediaHandlersCleanupRef.current = null;
      mediaPositionPublishedRef.current = false;
      mediaOpenedRef.current = false;
      lastMediaPositionAtRef.current = -Infinity;
      mediaPositionKeyRef.current = null;
      const session = mediaSession();
      if (session) clearMediaSession(session);
    };
  }, [open]);

  const clearControlsTimer = () => {
    if (controlsTimerRef.current === undefined) return;
    clearTimeout(controlsTimerRef.current);
    controlsTimerRef.current = undefined;
  };
  const revealControls = () => {
    setControlsVisible(true);
    hideControlsLater();
  };
  const hideControlsLater = () => {
    clearControlsTimer();
    if (videoRef.current?.paused || error || scrub !== null) return;
    controlsTimerRef.current = window.setTimeout(() => {
      controlsTimerRef.current = undefined;
      const overlay = overlayRef.current, active = document.activeElement;
      // The player itself has the focus from the start; only a control somebody went to keeps them.
      if (overlay?.querySelector(".player-settings")
        || (keyboardControlsRef.current && active !== overlay && overlay?.contains(active) && active?.matches(":focus-visible"))) { hideControlsLater(); return; }
      setControlsVisible(false);
    }, 3500);
  };
  useEffect(() => {
    if (!open) { clearControlsTimer(); setControlsVisible(true); return; }
    if (paused || error || scrub !== null) { clearControlsTimer(); setControlsVisible(true); return; }
    revealControls();
    return clearControlsTimer;
  }, [open, paused, buffering, error, scrub]);

  useEffect(() => {
    setCursorHidden(false);
    if (!open || !browserFullscreen) return;
    let timer: ReturnType<typeof setTimeout>;
    const reset = () => {
      setCursorHidden(false);
      clearTimeout(timer);
      timer = setTimeout(() => setCursorHidden(true), 10_000);
    };
    const move = (event: PointerEvent) => { if (event.pointerType === "mouse") reset(); };
    const overlay = overlayRef.current;
    overlay?.addEventListener("pointermove", move);
    overlay?.addEventListener("pointerdown", reset);
    window.addEventListener("keydown", reset);
    reset();
    return () => {
      clearTimeout(timer);
      overlay?.removeEventListener("pointermove", move);
      overlay?.removeEventListener("pointerdown", reset);
      window.removeEventListener("keydown", reset);
    };
  }, [open, browserFullscreen]);

  const toggleFullscreen = async () => {
    setFullscreenUnavailable(false);
    if (playerIsFullscreen(overlayRef.current)) {
      await exitPlayerFullscreen();
    } else if (!await enterPlayerFullscreen(overlayRef.current)) {
      setFullscreenUnavailable(true);
    }
  };

  const togglePip = () => {
    const video = videoRef.current;
    if (!video || !pictureInPictureSupported(video)) return;
    const entering = !inPictureInPicture(video);
    void togglePictureInPicture(video).then(() => {
      // A request the browser accepts without a word (iPhone Safari) shows up in the log as
      // one that never took effect, with what the browser claimed to support.
      if (entering) window.setTimeout(() => {
        if (!inPictureInPicture(video)) report("WARN", "Picture in picture did not start", pictureInPictureFacts(video));
      }, 2000);
      if (playerIsFullscreen(overlayRef.current)) return exitPlayerFullscreen();
    }).catch((error: unknown) => {
      report("WARN", "Picture in picture refused", { name: error instanceof Error ? error.name : "Error", message: error instanceof Error ? error.message : String(error), ...pictureInPictureFacts(video) });
    });
  };

  // A rotation carries no user activation, so a fullscreen request made straight from the
  // orientation handler is rejected. The first touch after the rotation does carry one, and that
  // is when the overlay claims the screen. iPhone Safari exposes no Fullscreen API for elements
  // at all; there the manifest's standalone display is what gives the player the whole screen.
  useEffect(() => {
    if (!open) { setMobileLandscape(false); automaticFullscreenRef.current = false; return; }
    const orientation = window.matchMedia("(orientation: landscape)");
    const gestures = ["pointerup", "touchend", "click"] as const;
    let previous = false;
    let armed = false;
    function disarm() {
      armed = false;
      for (const event of gestures) overlayRef.current?.removeEventListener(event, enterOnGesture);
    }
    function enterOnGesture() {
      disarm();
      void enterPlayerFullscreen(overlayRef.current).then((entered) => {
        automaticFullscreenRef.current = entered;
      });
    }
    const update = () => {
      const touchDevice = navigator.maxTouchPoints > 0 || window.matchMedia("(pointer: coarse)").matches;
      const landscape = orientation.matches && Math.min(window.innerWidth, window.innerHeight) <= 700 && Math.max(window.innerWidth, window.innerHeight) <= 1200;
      setMobileLandscape(landscape);
      if (landscape && touchDevice) {
        const overlay = overlayRef.current;
        if (!armed && overlay && supportsPlayerFullscreen(overlay) && !playerIsFullscreen(overlay)) {
          armed = true;
          for (const event of gestures) overlay.addEventListener(event, enterOnGesture);
        }
      } else if (!landscape && previous) {
        disarm();
        if (automaticFullscreenRef.current) void exitPlayerFullscreen();
        automaticFullscreenRef.current = false;
      }
      previous = landscape;
    };
    update();
    orientation.addEventListener?.("change", update);
    window.addEventListener("orientationchange", update);
    window.addEventListener("resize", update);
    return () => {
      disarm();
      orientation.removeEventListener?.("change", update);
      window.removeEventListener("orientationchange", update);
      window.removeEventListener("resize", update);
    };
  }, [open]);

  // In a tab Safari keeps its chrome, and it lays a fixed overlay out against the large
  // viewport, so the video ran on past the bottom edge of the screen. The visual viewport is
  // the part actually on screen, and in landscape the player is sized to that instead.
  useEffect(() => {
    const viewport = window.visualViewport;
    const overlay = overlayRef.current;
    if (!open || !mobileLandscape || !viewport || !overlay) return;
    const fit = () => {
      overlay.style.setProperty("--player-viewport-height", `${toCssPx(viewport.height)}px`);
      overlay.style.setProperty("--player-viewport-top", `${toCssPx(viewport.offsetTop)}px`);
    };
    fit();
    viewport.addEventListener("resize", fit);
    viewport.addEventListener("scroll", fit);
    return () => {
      viewport.removeEventListener("resize", fit);
      viewport.removeEventListener("scroll", fit);
      overlay.style.removeProperty("--player-viewport-height");
      overlay.style.removeProperty("--player-viewport-top");
    };
  }, [open, mobileLandscape]);

  /** Playback keeps running; the queue gets the very stream that is playing. */
  const download = async () => {
    if (downloadState !== "idle") return;
    setDownloadState("busy");
    setDownloadState(await onDownload() ? "done" : "idle");
  };

  // A row of the viewer's own library is marked by the file it points at: the row and the session
  // can be minted apart, so their ids are not the same handle for one file.
  const isPlayingRow = (row: Stream) => (stream?.sourceId ? row.sourceId === stream.sourceId : false)
    || (Boolean(row.localPath) && row.localPath === stream?.localPath);
  const openSources = () => {
    if (!sources) return;
    setSlowSource(false);
    setSourceFailure("");
    sources.onOpen();
    setSettingsOpen(false);
    setPartyOpen(false);
    sourceOpeningsRef.current += 1;
    setSourcesOpen(true);
  };
  /** How many times the panel was opened: a switch closes only the panel it was chosen in. */
  const sourceOpeningsRef = useRef(0);
  const canSwitchSource = Boolean(sources);
  useEffect(() => {
    if (!buffering || !canSwitchSource) return;
    const timer = window.setTimeout(() => setSlowSource(true), SLOW_SOURCE_MS);
    return () => { window.clearTimeout(timer); setSlowSource(false); };
  }, [buffering, canSwitchSource, stream?.sourceId]);
  // The panel belongs to the play that opened it: another row on screen drops it, so the next
  // title never shows a list read for the one before it.
  useEffect(() => { setSourcesOpen(false); }, [stream]);

  /** Hands the chosen row to the parent, which starts it through the ordinary play path. A
   *  refusal leaves the source on screen playing and says so in the list it came from. */
  const chooseSource = async (next: Stream) => {
    // One switch at a time, and the row already on screen is not a switch at all.
    if (!sources || sourceBusy !== null || isPlayingRow(next)) return;
    // Before anything plays there is no position yet, only the one the start was asked for.
    const at = sessionRef.current ? directStartRef.current || (duration > 0 && timeRef.current > duration ? 0 : timeRef.current) : intendedStartRef.current;
    if (party) partyAccount.alias(tvRequest(next, tvTitle)?.title);
    setSourceBusy(next.sourceId);
    setSourceFailure("");
    switchedRef.current = { row: next, at, renewed: false };
    const opening = sourceOpeningsRef.current;
    try {
      await sources.onSwitch(next, at);
      if (sourceOpeningsRef.current === opening) setSourcesOpen(false);
    } catch (error) {
      setSourceFailure(describeError(error));
    } finally { setSourceBusy(null); }
  };
  /** The row the viewer last switched to, so a start refused for an expired id can look it up in a
   *  fresh list once instead of failing on a row the panel held too long. */
  const switchedRef = useRef<{ row: Stream; at: number | undefined; renewed: boolean } | null>(null);
  /** Where the current start was asked to begin; undefined until the saved position is known. */
  const intendedStartRef = useRef<number | undefined>(undefined);


  const tv = useLiveTv();
  const airPlayInApp = useAirPlay();
  const airPlayHere = useMemo(() => safariAirPlay(), []);
  const airPlay = airPlayInApp || airPlayHere;
  const onTv = tvRequest(stream, tvTitle);

  const pauseForTv = () => {
    const playing = !userPausedRef.current;
    const video = videoRef.current;
    cancelNext();
    if (!userPausedRef.current) { setUserPaused(true); userPausedRef.current = true; }
    if (seekInFlightRef.current) { movePlaysRef.current = false; setPaused(true); }
    video?.pause();
    clearBuffering();
    if (video && inPictureInPicture(video)) void exitPictureInPicture(video).catch(() => undefined);
    // The dialog is drawn beside the player, where a fullscreen element would cover it.
    if (playerIsFullscreen(overlayRef.current)) void exitPlayerFullscreen();
    return playing;
  };

  const releaseForTv = async () => {
    const id = sessionRef.current;
    if (!id) return;
    lostWhilePausedRef.current = true;
    lostRecoveredRef.current = false;
    hlsRef.current?.stopLoad();
    await saveNowRef.current().catch(() => undefined);
    await api.stopPlayback(id).catch((failure) => { if (!isSessionGone(failure)) throw failure; });
  };

  /** A move still waiting for the server would start a playback of its own beside the television. */
  const dropMoves = () => {
    seekEpochRef.current += 1;
    catchupRef.current += 1;
    pendingSeekRef.current = null;
    seekInFlightRef.current = false; seekingRef.current = false; recoveryInFlightRef.current = false;
    catchingUpRef.current = false;
    setBuffering(false);
  };

  const airPlayFromHere = async (playing: boolean) => {
    if (handedOverRef.current || !stream || !session) return;
    // The dialog may have stayed open while another film took this one's place.
    if (playerStreamRef.current !== stream || !openRef.current) return;
    const sourceStream = stream;
    const sourceSession = session;
    const generation = ++airPlayGenerationRef.current;
    const current = () => airPlayGenerationRef.current === generation
      && playerStreamRef.current === sourceStream
      && openRef.current;
    savesHereRef.current = !airPlayInApp;
    if (airPlayInApp) remoteReportRef.current?.stop();
    handedOverRef.current = true;
    /** The film is this page's again. A timer that ran out meanwhile has nothing left to stop. */
    const takeBack = () => {
      const timer = sleepRef.current;
      if (timer !== null && timer !== "end" && Date.now() >= timer.at) { sleepRef.current = null; setSleep(null); }
      handedOverRef.current = false;
      savesHereRef.current = false;
      remoteReportRef.current?.start();
    };
    try {
      const id = sourceSession.id;
      const saved = inDevice(id) || id.startsWith("pocket-");
      let sourceId = sourceStream.sourceId;
      if (saved) await saveNowRef.current().catch(() => undefined);
      else {
        dropMoves();
        await releaseForTv();
        if (!current()) return;
        if (sourceStream.localPath) sourceId = (await api.librarySource(sourceStream.localPath)).sourceId;
      }
      if (!current()) return;
      const shownLanguage = shownAddonSubtitle
        ? shownAddonSubtitle.lang
        : sourceSession.subtitleTrack !== null ? numbered(sourceSession.subtitleTracks, sourceSession.subtitleTrack)?.language : undefined;
      const subtitle = saved && !subtitlesHiddenRef.current ? shownLanguage ?? null : null;
      const wantedText = subtitlesHiddenRef.current || subtitleValue === "off" ? null : subtitleValue;
      const texts = saved ? undefined : {
        wanted: wantedText,
        delay: subtitleDelayRef.current,
        list: [
          ...embeddedSubtitleOptions.map((track) => ({
            id: `embedded:${track.index}`, embedded: track.index, label: trackLabel(track), ...(track.language ? { language: track.language } : {}),
          })),
          ...addonSubtitleOptions.map(({ item, index }) => ({
            id: `addon:${index}`, subtitleId: item.subtitleId, label: addonSubtitleNames[index]!, ...(item.lang ? { language: item.lang } : {}),
            ...(subtitleCorrection && item === shownAddonSubtitle ? { sync: subtitleCorrection.sync, stretch: subtitleCorrection.stretch } : {}),
          })),
        ].filter(({ id }, place) => place < AIRPLAY_TEXTS - 1 || id === wantedText),
      };
      // Not through `progressToSave`: it keeps the first seconds to itself, and the television plays on from them.
      const progress = shuffle || !progressKey ? null : {
        key: progressKey,
        ...(sourceStream.stableKey ? { stableKey: sourceStream.stableKey } : {}),
        ...(sourceStream.localPath ? { path: sourceStream.localPath } : {}),
        ...(progressPoster ? { poster: progressPoster } : {}),
        ...(progressAddonKey ? { addonKey: progressAddonKey } : {}),
        ...(sourceStream.remoteItem?.mediaSourceId ? { mediaSourceId: sourceStream.remoteItem.mediaSourceId } : {}),
      };
      const film: AirPlayFilm = {
        saved: saved ? id : null,
        source: saved ? null : {
          sourceId,
          kind: sourceStream.kind === "library" ? "library" : "remote",
          ...(sourceStream.stableKey ? { stableKey: sourceStream.stableKey } : {}),
          ...(sourceStream.localPath ? { localPath: sourceStream.localPath } : {}),
          ...(sourceStream.addonKey ? { addonKey: sourceStream.addonKey } : {}),
          ...(sourceStream.remoteItem ? { remoteItem: sourceStream.remoteItem } : {}),
        },
        position: timeRef.current,
        duration,
        playing,
        sound: sourceSession.audioTrack,
        subtitle,
        ...(texts ? { texts } : {}),
        title,
        line: "",
        poster: progressPoster ?? null,
        progress,
      };
      const answer = airPlayInApp ? await sendToAirPlay(film)
        : await new Promise<AirPlayReturn>((done) => setTelevision({ film, sounds: sourceSession.audioTracks, done }));
      setTelevision(null);
      if (!current()) return;
      const savedKey = progressKey ?? (sourceStream.remoteItem ? remoteVersionKey(sourceStream.remoteItem) : undefined);
      if (savedKey) onProgressSavedRef.current?.(savedKey);
      if (answer.ended) {
        closePlayerRef.current();
        return;
      }
      airPlayErrorRef.current = false;
      setError("");
      if (!airPlayInApp && !answer.playing) setPaused(true);
      timeRef.current = answer.position;
      showTime(answer.position);
      if (directStartRef.current) directStartRef.current = answer.position;
      reportRef.current = { ...reportRef.current, position: answer.position };
      if (!saved) {
        // The restart asks for the sound of the held session by its number.
        const spoken = sourceSession.audioTracks[answer.sound];
        const heard = { ...sourceSession, ...(spoken ? { audioTrack: answer.sound } : {}) };
        if (answer.subtitle !== undefined && answer.subtitle !== wantedText) {
          const chosen = answer.subtitle;
          const track = chosen?.startsWith("embedded:") ? Number(chosen.slice(9)) : null;
          const beside = chosen?.startsWith("addon:") ? addonSubtitles[Number(chosen.slice(6))] ?? null : null;
          autoSubtitleRef.current = false;
          heard.subtitleTrack = track !== null && numbered(heard.subtitleTracks, track) ? track : null;
          heard.sidecarUrl = undefined;
          setAddonSubtitle(beside);
          setQuiet(false);
          setSubtitlesHidden(false);
          const language = heard.subtitleTrack !== null ? numbered(heard.subtitleTracks, heard.subtitleTrack)?.language : beside?.lang;
          subtitlePreferenceRef.current = language ?? (chosen === null ? null : subtitlePreferenceRef.current);
        }
        if (currentSessionRef.current?.id === heard.id) {
          audioPreferenceRef.current = spoken?.language ?? audioPreferenceRef.current;
          currentSessionRef.current = heard;
          setSession((now) => now?.id === heard.id ? heard : now);
        }
        takeBack();
        if (answer.playing) {
          setUserPaused(false);
          userPausedRef.current = false;
          sleepHeldRef.current = false;
          resumeLostWhilePaused();
        }
        return;
      }
      setUserPaused(!answer.playing);
      userPausedRef.current = !answer.playing;
      if (answer.playing) sleepHeldRef.current = false;
      if (answer.sound !== sourceSession.audioTrack) await changeTrack({ audio: answer.sound });
      if (!current()) return;
      await seekTo(answer.position, false, answer.playing);
      if (!current()) return;
      takeBack();
      if (answer.playing) {
        const video = videoRef.current;
        if (video) autoPlay(video);
      }
    } catch {
      if (!current()) return;
      takeBack();
      airPlayErrorRef.current = true;
      setError(t("airplay.failed"));
    }
  };

  /** Hands the title over. The session ends before the television opens the source, as after a
   *  long pause, so a hand-over that fails leaves a paused player whose Play starts a new one. */
  const playOnTv = async () => {
    if (handedOverRef.current) return;
    const playing = pauseForTv();
    if (!tv.available || !onTv) {
      await airPlayFromHere(playing);
      return;
    }
    const at = timeRef.current;
    const taken = await tv.play({
      ...onTv,
      ...(at > 0 ? { position: Math.round(at * 10) / 10 } : {}),
      ...(audioPreferenceRef.current ? { audio: audioPreferenceRef.current } : {}),
      // Off only when the viewer turned them off. A source without the right subtitles shows none
      // either, and says nothing about the ones the television finds.
      ...(subtitlesHidden || subtitlePreferenceRef.current === null ? { subtitle: null }
        : subtitleValue !== "off" ? { subtitle: subtitlePreferenceRef.current } : {}),
      release: releaseForTv,
    }, airPlay && session && !session.online && duration > 0
      ? () => { void airPlayFromHere(playing); }
      : undefined);
    if (taken) closePlayerRef.current();
  };

  const downloadToDevice = async () => {
    if (deviceDownloadBusy) return;
    setDeviceDownloadBusy(true);
    try {
      if (pocket && pocketTarget) await runPocketAction(pocket, pocketTarget, onDeviceDownload);
      else await onDeviceDownload();
    }
    finally { setDeviceDownloadBusy(false); }
  };

  const closePlayer = (over = false) => {
    setStillAsk(false);
    const together = Boolean(seatRef.current.party);
    updateReplay(null);
    const video = videoRef.current;
    if (video && inPictureInPicture(video)) void exitPictureInPicture(video).catch(() => undefined);
    video?.pause();
    const active = document.activeElement;
    if (active instanceof HTMLElement) active.blur();

    const fullscreen = playerIsFullscreen(overlayRef.current);
    onClose();
    if (together) partyAccount.closed(over);
    // The overlay goes first, fullscreen second. Otherwise Safari slides its tabs out
    // over the video when the close button is up there.
    if (fullscreen) window.setTimeout(() => {
      void exitPlayerFullscreen();
    }, 80);
  };
  /** Leaving at the end of the film closes it; leaving from the panel lets it play on alone. */
  const leaveParty = (over: boolean) => {
    setPartyOpen(false);
    if (over) closePlayer(true); else void partyAccount.leave();
  };
  const startParty = async () => {
    const title = partyTitles.find((candidate) => candidate) ?? null;
    if (!title || partyBusy) return;
    const fallback = partyTitles.find((candidate) => candidate && !sameTitle(candidate, title));
    setPartyBusy(true);
    setSettingsOpen(false); setSourcesOpen(false);
    const started = await partyAccount.start({
      title, ...(fallback ? { fallback } : {}), ...(stream?.stableKey ? { source: stream.stableKey } : {}), position: Math.round(timeRef.current * 10) / 10,
    });
    setPartyBusy(false);
    if (started) setPartyOpen(true);
  };
  // The timer outlives the render that set it: it closes through the newest closePlayer.
  const closePlayerRef = useRef(closePlayer);
  closePlayerRef.current = closePlayer;
  useEffect(() => {
    if (!stillAsk) return;
    const timer = window.setTimeout(() => closePlayerRef.current(), STILL_WATCHING_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [stillAsk]);

  const offerNext = () => {
    if ((!party || party.host) && shouldAskStillWatching(stillWatching, autoAdvancesRef.current)) {
      if (!party) videoRef.current?.pause(); else if (!seat.paused) seat.toggle();
      cancelNext();
      setSettingsOpen(false);
      setStillAsk(true);
      revealControls();
      return;
    }
    setSettingsOpen(false); setUpNextSeconds(5); setUpNext(true); revealControls();
  };

  // Nothing plays on by itself, so the film is over: the player steps aside and leaves the detail
  // view on screen instead of sitting on the last frame. A film with another file beside it offers
  // that file on the transport, but never plays it on its own.
  /** Continue on Still watching?: the next title when there still is one; otherwise the
   *  current title plays on, or -- when it has already ended -- the player closes the way
   *  the end of the last episode does. */
  const continueWatching = () => {
    if (onNextRef.current) { void startNext(); return; }
    const video = videoRef.current;
    if (!video || video.ended) { closePlayer(); return; }
    if (party) { if (seat.paused) seat.toggle(); return; }
    void video.play().catch(() => undefined);
  };

  const sleepNow = () => {
    setSleep(null);
    if (savesHereRef.current) { sleepHeldRef.current = true; televisionRef.current?.sleep(); return; }
    if (handedOverRef.current) return;
    const video = videoRef.current;
    if (upNext) dismissNext();
    if (video?.ended && !advancingRef.current && !stillAsk) { closePlayer(); return; }
    // A film that asks whether anybody is there, or has failed, stays as it is.
    if (stillAsk || (playbackFailed && !serverAwayRef.current)) return;
    // Held even when it already stands: a change of track or quality may be about to start it.
    sleepHeldRef.current = true;
    if (userPausedRef.current) return;
    setUserPaused(true);
    userPausedRef.current = true;
    if (seekInFlightRef.current) { movePlaysRef.current = false; setPaused(true); }
    video?.pause();
    setSlept(true);
    revealControls();
  };
  const chooseSleep = (value: string) => {
    const next = parseSleep(value, Date.now());
    if (next === "end" && upNext) dismissNext();
    setSleep(next);
    if (next === "end" && videoRef.current?.ended) closePlayer();
  };
  const sleepNowRef = useRef(sleepNow);
  sleepNowRef.current = sleepNow;
  const sleepAt = sleep !== null && sleep !== "end" ? sleep.at : null;
  useEffect(() => {
    if (!open || sleepAt === null) return;
    const check = () => { if (sleepRef.current !== null && Date.now() >= sleepAt) sleepNowRef.current(); };
    const timer = window.setInterval(check, 1_000);
    return () => window.clearInterval(timer);
  }, [open, sleepAt]);
  // Everybody in a party plays by one clock, so one member's timer has no say in it.
  const together = Boolean(party);
  useEffect(() => { if (!open || together) { setSleep(null); setSlept(false); sleepHeldRef.current = false; } }, [open, together]);

  const finishPlayback = () => {
    if (party) {
      if (onNext) offerNext();
      else if (!party.next) leaveParty(true);
      return;
    }
    if (sleep === "end" || !onNext || !autoNext) return closePlayer();
    offerNext();
  };

  const playbackEnded = async () => {
    const id = sessionRef.current;
    const cutAt = cutShortAtRef.current;
    cutShortAtRef.current = null;
    if (cutAt !== null) {
      report("WARN", "The file ended before the film did", { ...context(), reached: Math.round(cutAt) });
      showTime(cutAt);
      abandon(t("player.sourceStoppedEarly"));
      return;
    }
    if (modeRef.current === "direct" || !id) {
      finishPlayback();
      return;
    }
    const epoch = seekEpochRef.current;
    let status;
    try {
      status = await api.playbackStatus(id);
    } catch {
      if (!openRef.current || sessionRef.current !== id || seekEpochRef.current !== epoch) return;
      finishPlayback();
      return;
    }
    if (!openRef.current || sessionRef.current !== id || seekEpochRef.current !== epoch) return;
    if (status.conversion !== "short" && status.conversion !== "failed") {
      finishPlayback();
      return;
    }
    shortEndsRef.current += 1;
    if (shortEndsRef.current > SHORT_END_RESTARTS) {
      abandon(t("player.sourceStoppedEarly"));
      return;
    }
    shortRestartFromRef.current = timeRef.current;
    report("WARN", "The conversion ended before the film did, restarting", { ...context(), reached: status.reached });
    shortRestartRef.current = true;
    void restartHere(true).finally(() => { shortRestartRef.current = false; });
  };

  // The screen stays on for as long as the viewer means to watch, and goes back to sleeping on a
  // pause, a failed session or the player closing. A browser with no API, or one that refuses the
  // request, changes nothing about playback.
  useEffect(() => {
    const lock = new PlaybackWakeLock(screenWakeLock(navigator), () => document.visibilityState === "visible");
    const sync = () => lock.update(open && (television ? !paused : !userPaused && !playbackFailed));
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      void lock.release();
    };
  }, [open, userPaused, playbackFailed, television, television ? paused : false]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (savesHereRef.current) return;
      const target = event.target;
      if (target instanceof Element && !overlayRef.current?.contains(target) && target.closest('[aria-modal="true"]')) return;
      if (stillAsk) {
        if (event.key === "Escape") {
          event.preventDefault();
          setStillAsk(false);
          thresholdDismissedRef.current = true;
        }
        return;
      }
      keyboardControlsRef.current = true;
      if (event.key === "Tab") tabbedRef.current = true;
      if (event.key === "Escape" && partyOpen) { event.preventDefault(); setPartyOpen(false); return; }
      const closesPanel = event.key === "Escape" && (settingsOpen || sourcesOpen);
      if (!closesPanel && event.target instanceof HTMLSelectElement) return;
      if (!closesPanel && event.target instanceof HTMLInputElement && event.target.type !== "range") return;
      revealControls();
      // A mouse click leaves focus on the button. The browser draws no ring for it, but the
      // first shortcut switches it to keyboard modality and lights the ring on a control that
      // has nothing to do with that shortcut, so the player drops focus first.
      const shortcut = playerShortcut(event);
      // A control the viewer went to with Tab keeps the keys that work it.
      if (tabbedRef.current && target instanceof Element && overlayRef.current?.contains(target)
        && (event.key === " " ? target.closest("button, a, summary") : event.key.startsWith("Arrow") && target.matches('input[type="range"]'))) return;
      if (shortcut) {
        const active = document.activeElement;
        if (active instanceof HTMLElement && active !== document.body && overlayRef.current?.contains(active)) active.blur();
      }
      if (event.key === "Escape" && settingsOpen) {
        event.preventDefault();
        if (settingsView === "chapters") setSettingsView("main");
        else setSettingsOpen(false);
        return;
      }
      if (event.key === "Escape" && sourcesOpen) {
        event.preventDefault();
        setSourcesOpen(false);
        return;
      }
      if (shortcut === "toggle") { event.preventDefault(); toggle(); }
      else if (shortcut === "back") { event.preventDefault(); skipBackRef.current(10); }
      else if (shortcut === "forward") { event.preventDefault(); void goTo(steppedFrom() + 10); }
      else if (shortcut === "subtitles") { event.preventDefault(); toggleSubtitles(); }
      else if (shortcut === "mute") { event.preventDefault(); if (!event.repeat) toggleMuted(); }
      else if (shortcut === "slower") { event.preventDefault(); setSpeed(stepSpeed(speedRef.current, -1)); }
      else if (shortcut === "faster") { event.preventDefault(); setSpeed(stepSpeed(speedRef.current, 1)); }
      else if (shortcut === "subtitlesEarlier") { event.preventDefault(); nudgeSubtitlesRef.current(-SUBTITLE_DELAY_STEP_S); }
      else if (shortcut === "subtitlesLater") { event.preventDefault(); nudgeSubtitlesRef.current(SUBTITLE_DELAY_STEP_S); }
      else if (shortcut === "fullscreen") void toggleFullscreen();
      else if (shortcut === "pip") {
        const video = videoRef.current;
        if (video && pictureInPictureSupported(video)) { event.preventDefault(); togglePip(); }
      }
      else if (event.key === "Escape" && !document.fullscreenElement) closePlayer();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, time, duration, browserFullscreen, settingsOpen, settingsView, sourcesOpen, stillAsk, partyOpen, silent, volume, quiet, quietReveals, lends, playbackFailed]);

  const [partyNotice, setPartyNotice] = useState("");
  useEffect(() => {
    if (!partyNotice) return;
    const timer = window.setTimeout(() => setPartyNotice(""), 4000);
    return () => window.clearTimeout(timer);
  }, [partyNotice]);
  /** Safari's floating window has its own Play and Pause, which reach the element alone. */
  const partyActedRef = useRef(0);
  const actedOutside = (nowPaused: boolean) =>
    Boolean(party) && pip && !seekingRef.current && Date.now() - partyActedRef.current > 700 && nowPaused !== shownPaused;
  partyPlayerRef.current = {
    position: () => videoRef.current ? filmTime(videoRef.current) : offsetRef.current,
    // Safari may load nothing at all before it is asked to play.
    busy: () => !sessionRef.current || seekInFlightRef.current || recoveryInFlightRef.current || catchingUpRef.current
      || (!startsAfterTouch(navigator.userAgent) && (directStartRef.current > 0 || (videoRef.current?.readyState ?? 0) < 1)),
    failed: () => playbackFailed,
    ready: () => (videoRef.current?.readyState ?? 0) >= 3 && !videoRef.current!.seeking,
    paused: () => videoRef.current?.paused !== false,
    ended: () => videoRef.current?.ended === true,
    direct: () => modeRef.current === "direct",
    covers: (position) => {
      const { seekable } = videoRef.current ?? {};
      return modeRef.current === "direct"
        || Boolean(seekable?.length && planSeek(position - offsetRef.current, seekable.end(seekable.length - 1)) === "native");
    },
    play: async () => {
      partyActedRef.current = Date.now();
      setUserPaused(false); userPausedRef.current = false;
      if (lostWhilePausedRef.current) { resumeLostWhilePaused(); return; }
      await videoRef.current?.play();
    },
    pause: () => {
      partyActedRef.current = Date.now();
      const still = seatRef.current.paused || seatRef.current.apart;
      setUserPaused(still); userPausedRef.current = still;
      videoRef.current?.pause();
    },
    seek: (position) => { void seekTo(position); },
    setRate: (rate) => { if (videoRef.current) videoRef.current.playbackRate = rate; },
    mustPlayFirst: () => startsAfterTouch(navigator.userAgent),
  };
  useEffect(() => { setPartyLength(duration); }, [duration]);
  const [cutShown, setCutShown] = useState(false);
  const cutSaidRef = useRef("");
  const cutHasRoom = !partyOpen && !sourcesOpen && !error && !slowSource && !speedHint && qualityHint === null;
  useEffect(() => {
    if (duration && !seat.otherCut) cutSaidRef.current = "";
    if (!seat.otherCut || !cutHasRoom || cutSaidRef.current === seat.otherCut) return;
    let timer = window.setTimeout(() => {
      setCutShown(true);
      timer = window.setTimeout(hideCut, CUT_SHOWN_MS);
    }, CUT_SETTLE_MS);
    return () => { window.clearTimeout(timer); setCutShown(false); };
  }, [seat.otherCut, cutHasRoom, duration > 0]);
  const hideCut = () => { cutSaidRef.current = seat.otherCut; setCutShown(false); };
  useEffect(() => { if (!party) setPartyOpen(false); }, [Boolean(party)]);
  // Started from a title's page, with nobody else here yet: the invitation is what comes next.
  const invites = open && party?.host === true && party.members.length < 2 && partyAccount.code !== null;
  useEffect(() => { if (invites) setPartyOpen(true); }, [open, party?.id]);
  // Anybody acting answers Still watching? for all.
  useEffect(() => {
    if (!party?.last || !["resume", "seek", "title"].includes(party.last.deed)) return;
    if (party.last.deed !== "title" || !ranOutRef.current) noteInput();
    ranOutRef.current = false;
    setStillAsk(false);
  }, [party?.last?.seq]);
  const shownPaused = party && !seat.apart ? seat.paused : paused;
  const shownPausedRef = useRef(shownPaused);
  shownPausedRef.current = shownPaused;

  // Only subtitles that came by themselves raise the question: whoever chose theirs has answered it.
  const offersSound = askUnderstood && soundUnnamed && !playingSound?.said && soundOfferGone !== soundKey && autoSubtitleRef.current
    && subtitleValue !== "off" && !subtitlesOut && !resumedFrom && !seekKept && !buffering && !error;
  useEffect(() => {
    if (!offersSound) return;
    const timer = setTimeout(() => setSoundOfferGone(soundKey), SOUND_OFFER_MS);
    return () => clearTimeout(timer);
  }, [offersSound, soundKey]);

  if (!open) return null;
  const waitingFor = party?.waitingFor ?? [];
  const partySays = !party ? "" : !partyAccount.connected ? t("party.reconnecting")
    : partyNotice || partyAccount.notice || (party.timeline.state === "waiting" && waitingFor.length ? t("party.waitingFor", { names: waitingFor.join(", ") }) : "");
  const toLibraryAction = <button className="player-action" disabled={downloadState === "busy" || !canSaveToLibrary} onClick={() => { if (canSaveToLibrary) void download(); }} title={t("save.toLibraryHint")} aria-label={t("save.toLibraryHint")}>
    {downloadState === "done" ? <><Check /> <span>{t("save.queued")}</span></> : <><HardDrive /> <span>{downloadState === "busy" ? t("save.adding") : t("save.toLibrary")}</span></>}
  </button>;
  const position = scrub ?? time;
  const seekable = duration || Math.max(time, 1);
  const badges = playingBadges(session?.playing);
  const subtitleStyleForSession = effectiveSubtitleStyle(
    { subtitleStyle, subtitleStyleHdr },
    Boolean(session?.playing?.hdr),
  );
  const subtitleVars = subtitleStyleVars(subtitleStyleForSession);
  const chapters = (session?.chapters?.length ?? 0) >= 2 ? session?.chapters : undefined;
  const chapterIndex = chapterAt(chapters, position);
  // The minute tick only re-renders a paused player; while playing the position moves the clock along.
  const clockNow = Math.max(now, Date.now());
  const endAt = endsAt(clockNow, position, duration, speed);
  const segment = activeSegment(segments, position);
  const nextPoint = upNextPoint(upNextAt, duration, segments?.outro);
  const pipLabel = t(pip ? "player.exitPictureInPicture" : "player.pictureInPicture");
  const soundUnavailable = !sound.supported
    ? t("player.soundNoBrowser")
    : session && !sound.eligible && !session.engine ? t("player.soundNoChannels") : null;
  // A stream that breaks the cap while the switches need it -- one answered after a switch went
  // on -- is converted only when the viewer asks: an ordinary track change carrying the cap.
  const soundConvertible = !!session && !withoutServer && !session.online && !session.engine && !inDevice(session.id) && sound.supported && !soundEligible(session) && !seekInFlightRef.current
    && (soundPrefs.dialogue || soundPrefs.level || elementCaptured(videoRef.current));

  return <div ref={overlayRef} className={`player-overlay${nativeSubtitles ? " native-subtitles" : ""}${mobileLandscape ? " mobile-landscape" : ""}${pictureFilled ? " picture-filled" : ""}${zoom === 100 ? "" : " picture-zoomed"}${controlsVisible ? "" : " controls-hidden"}${cursorHidden ? " cursor-hidden" : ""}${Object.keys(subtitleVars).length ? " custom-subtitles" : ""}`} style={zoom === 100 ? subtitleVars : { ...subtitleVars, "--picture-zoom": String(zoom / 100) } as CSSProperties} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} onPointerMove={(event) => { if (event.pointerType !== "touch") revealControls(); }} onPointerDown={(event) => { controlsAtPressRef.current = controlsVisible; keyboardControlsRef.current = false; tabbedRef.current = false; if (!(event.target as HTMLElement).closest(".player-host")) revealControls(); }} onFocusCapture={revealControls}>
    <PlayerFocus overlay={overlayRef}/>
    <div className="player-head">
      <div><small>{session ? t(session.online ? "player.mode.online" : MODE_KEY[session.mode]) : !playbackFailed && t("player.mode.preparing")}{session?.mode === "transcode" ? ` · ${t(session.hardware ? "player.hardware" : "player.software")}` : ""}</small><strong>{title}</strong>{badges.length > 0 && <span className="player-badges">{badges.map((badge) => <i key={badge}>{badge}</i>)}</span>}</div>
      {onToggleFavorite && <button className={`player-star ${favorite ? "on" : ""}`} aria-label={favorite ? t("favorite.remove") : t("favorite.add")} aria-pressed={Boolean(favorite)} title={favorite ? t("favorite.remove") : t("favorite.add")} onClick={onToggleFavorite}>
        <Star/> <span>{favorite ? t("favorite.on") : t("favorite.off")}</span>
      </button>}
      <time className="player-clock" aria-live="off">{formatTimeOfDay(clockNow)}</time>
      <button className="icon-button" aria-label={t("player.close")} onClick={() => closePlayer()}><X /></button>
    </div>
    <div className="player-host" onDoubleClick={(event) => {
      if ((event.target as HTMLElement).closest("button, input, select, a")) return;
      if (!window.matchMedia("(pointer: fine)").matches || !supportsPlayerFullscreen(overlayRef.current)) return;
      event.preventDefault();
      void toggleFullscreen();
    }} onClick={(event) => {
      if ((event.target as HTMLElement).closest("button, input, select, a")) return;
      setSettingsOpen(false);
      setPartyOpen(false);
      // A press that takes the focus off the timeline shows the controls before its own click arrives.
      const shown = controlsAtPressRef.current ?? controlsVisible;
      controlsAtPressRef.current = null;
      if (settingsOpen || partyOpen || shown) { clearControlsTimer(); setControlsVisible(false); }
      else revealControls();
    }}>
      <video key={elementKey} ref={bindVideo} playsInline disableRemotePlayback x-webkit-airplay="deny"
        onPlay={(event) => {
          // The phone's own controls can still start the film that plays on the television.
          if (handedOverRef.current) { event.currentTarget.pause(); return; }
          if (lostWhilePausedRef.current) {
            videoRef.current?.pause();
            setUserPaused(false);
            userPausedRef.current = false;
            resumeLostWhilePaused();
            return;
          }
          setPaused(false);
          // After a move or another track the film may start long after the controls were shown.
          if (controlsTimerRef.current === undefined) hideControlsLater();
          setSlept(false);
          // The floating window and the phone's own fullscreen resume the element past our button.
          if (!party && userPausedRef.current && !event.currentTarget.paused) {
            sleepHeldRef.current = false;
            setUserPaused(false);
            userPausedRef.current = false;
          }
          if (actedOutside(false)) toggle();
          // A failed seek or track change leaves the lock off. Playing again means it recovered.
          setPlaybackFailed(false);
          cancelNext();
          // Playing the title again from behind the question answers it: nothing may count down
          // to the next title behind a dialog that is still on screen.
          if (stillAsk) { setStillAsk(false); thresholdDismissedRef.current = true; }
        }} onPause={(event) => { if (!seekInFlightRef.current || !movePlaysRef.current) setPaused(true); if (!event.currentTarget.ended && actedOutside(true)) toggle(); }} onSeeking={(event) => { lastTickRef.current = { position: filmTime(event.currentTarget), at: Date.now() }; seekBeganAtRef.current = Date.now(); seekResumedAtRef.current = null; cancelEarlyStall(); cancelNext(); }} onSeeked={reportSeek}
        onEnded={() => { void playbackEnded(); }}
        onTimeUpdate={(event) => {
          const absolute = filmTime(event.currentTarget);
          const tick = { position: absolute, at: Date.now() };
          if (modeRef.current === "direct" && event.currentTarget.ended
            && endedByJump(lastTickRef.current, { ...tick, duration: event.currentTarget.duration + offsetRef.current, rate: event.currentTarget.playbackRate })) {
            cutShortAtRef.current = lastTickRef.current.position;
            return;
          }
          // A jump, by hand or to where a new playback goes on, is not playing.
          const playedFor = absolute - lastTickRef.current.position;
          lastTickRef.current = tick;
          if (replayRef.current) updateReplay(replayAtPosition(replayRef.current, absolute));
          if (!lostRecoveredRef.current) lostPlayedRef.current = 0;
          else if (playedFor > 0 && playedFor < 5) {
            lostPlayedRef.current += playedFor;
            if (lostPlayedRef.current >= SHORT_END_PROGRESS_S) lostRecoveredRef.current = false;
          }
          if (shortRestartFromRef.current !== null && absolute >= shortRestartFromRef.current + SHORT_END_PROGRESS_S) {
            shortEndsRef.current = 0;
            shortRestartFromRef.current = null;
          }
          const previousPosition = previousPositionRef.current;
          const currentSegment = activeSegment(segments, absolute);
          if (skipSegmentsAuto && !pausedRef.current && currentSegment && event.currentTarget.currentTime >= directTime(0)
            && (currentSegment.kind === "intro" || currentSegment.kind === "recap")
            && !autoSkippedRef.current.has(currentSegment.kind)
            && previousPosition < currentSegment.range.start + 1) {
            autoSkippedRef.current.add(currentSegment.kind);
            void seekTo(currentSegment.range.end);
          }
          if (nextPoint !== undefined && onNext && (autoNext || party) && sleep !== "end"
            && previousPosition < nextPoint && absolute >= nextPoint
            && !pausedRef.current && !upNext && !stillAsk && !thresholdDismissedRef.current) {
            offerNext();
          }
          if (nextPoint !== undefined && absolute < nextPoint) thresholdDismissedRef.current = false;
          previousPositionRef.current = absolute;
          reportRef.current = { position: absolute, duration: duration || probeDurationRef.current };
          if (scrub === null && !seekingRef.current) showTime(absolute);
        }}
        onDurationChange={(event) => { const value = event.currentTarget.duration; if (Number.isFinite(value) && modeRef.current === "direct") setDuration(value + offsetRef.current); }}
        onWaiting={noteStall} onPlaying={() => {
          playedRef.current = true; stalledCopyRef.current = false;
          // An online piece that always fails would otherwise ask for a new playback and licence for ever.
          if (!currentSessionRef.current?.online) lostRecoveredRef.current = false;
          if (seekBeganAtRef.current !== null) { seekBeganAtRef.current = null; seekResumedAtRef.current = Date.now(); }
          clearBuffering();
        }}
        onError={(event) => {
          if (event.target !== event.currentTarget) return;
          if (seekInFlightRef.current || abandonedRef.current || recoveryInFlightRef.current) return;
          // Its own player hears of it too and knows more.
          if (currentSessionRef.current?.online || currentSessionRef.current?.engine) return;
          const media = videoRef.current?.error;
          report("ERROR", `The video element refused the stream (code ${media?.code ?? "?"})`, {
            ...context(), code: media?.code, detail: media?.message,
            networkState: videoRef.current?.networkState, readyState: videoRef.current?.readyState,
            // Safari reports code 4 with an empty message, so the only way to tell
            // a source it would not load from one it could not decode is to say
            // what it was handed and whether hls.js was driving.
            src: hostOf(videoRef.current?.currentSrc) || undefined,
            viaHls: Boolean(hlsRef.current),
          });
          if (media?.code === 3) {
            recoverFromDecodeRef.current("element");
            return;
          }
          // The probe can say a file is playable as it is while the browser still refuses it
          // (Safari and HEVC under hev1); a conversion of it may still play.
          if (media?.code === 4 && modeRef.current === "direct" && !playedRef.current && !directRefusedRef.current) {
            refuseDirectRef.current("refused");
            return;
          }
          if (media?.code === 4 && modeRef.current === "remux" && stalledCopyRef.current && !playedRef.current && !seekInFlightRef.current && !recoveryInFlightRef.current) {
            stalledCopyRef.current = false;
            escalateRef.current = true;
            report("WARN", "The copy of a direct stream that never loaded was refused, asking for a transcode", context());
            void seekTo(timeRef.current, true);
            return;
          }
          const failed = t("player.browserRefused");
          if (!sessionRef.current) {
            abandon(failed);
            return;
          }
          void holdForServer(failed, () => { void restartHere(!userPausedRef.current); });
        }}>
        {sidecarReady && session?.sidecarUrl
          ? <track key={`${session.sidecarUrl}:${sidecarEpoch}:${sidecarPass}:${subtitleDelay}`} kind="subtitles" src={`${sidecarFrom(session)}&pass=${sidecarPass}${subtitleDelay ? `&delay=${subtitleDelay.toFixed(2)}` : ""}`} srcLang={subtitleLanguage} label={t("player.subtitles")} default />
          : shownAddonSubtitle && <SubtitleTrack key={`${subtitleIds[shownAddonSubtitle.subtitleId] ?? shownAddonSubtitle.subtitleId}:${offset}:${subtitleDelay}${subtitleCorrection ? `:${subtitleCorrection.sync}:${subtitleCorrection.stretch}` : ""}`} src={subtitleUrl(subtitleIds[shownAddonSubtitle.subtitleId] ?? shownAddonSubtitle.subtitleId, offset, subtitleDelay, shownAddonSubtitle.lang || subtitleLanguage, subtitleCorrection?.sync, subtitleCorrection?.stretch)} kept={withoutServer || inDevice(shownAddonSubtitle.subtitleId)} srcLang={shownAddonSubtitle.lang || subtitleLanguage} label={label(shownAddonSubtitle.lang)}
            onSettled={(loaded) => setFailedSubtitle(loaded ? null : shownAddonSubtitle.subtitleId)} />}
      </video>
      {styledTrack && <StyledSubtitles key={styledTrack.key} video={videoRef} url={styledTrack.url} revision={styledTrack.revision} fonts={styledTrack.fonts}
        start={offset} delay={subtitleDelay} sync={subtitleCorrection?.sync ?? 0} stretch={subtitleCorrection?.stretch ?? 1}
        hidden={effectiveHidden || nativeSubtitles} layout={`${pictureFilled}:${zoom}`}
        onDrawn={(drawn) => setStyledDrawn(drawn ? styledTrack.key : null)}
        onGivenUp={(reason) => report("WARN", "Styled subtitles gave way to plain text", { ...context(), reason })} />}
      {subtitleText && styledDrawn !== styledTrack?.key && <div className="player-subtitles" aria-live="off"><SubtitleText text={subtitleText} style={subtitleStyleForSession}/></div>}
      {resumedFrom > 0 && <div className="player-resumed">{t("player.resumedAt", { time: fmt(resumedFrom) })}<button onClick={() => { setResumedFrom(0); void goTo(0); }}>{t("player.playFromStart")}</button></div>}
      {seekKept && !resumedFrom && !error && <div className="player-resumed" role="status">{t("player.seekRestored")}</div>}
      {offersSound && <div className="player-resumed player-sound-offer" role="status"><span>{t("player.soundUnknown")}</span>
        <button disabled={soundBusy} title={t("player.understandSoundNote")} onClick={() => void sayUnderstood(true)}>{t("player.soundUnderstood")}</button>
        <button className="icon-button" aria-label={t("player.hideHint")} onClick={() => setSoundOfferGone(soundKey)}><X /></button>
      </div>}
      {buffering && !error && <div className="player-buffer">{t("common.loading")}</div>}
      {error && <div className="player-error"><div>
        <p role="alert">{error}</p>
        {playbackFailed && sources && !sourcesOpen && <button className="secondary" onClick={openSources}><ListVideo /> {t("player.chooseOtherSource")}</button>}
      </div></div>}
      {slowSource && !error && !sourcesOpen && !speedHint && qualityHint === null && <div className="player-hint" role="status">
        <span>{t("player.slowSource")}</span>
        <button onClick={openSources}>{t("player.chooseOtherSource")}</button>
        <button className="icon-button" aria-label={t("player.hideHint")} onClick={() => setSlowSource(false)}><X /></button>
      </div>}
      {cutShown && <div className="player-hint" role="status">
        <span>{t("party.otherCut")}</span>
        {sources && <button onClick={() => { hideCut(); openSources(); }}>{t("player.chooseOtherSource")}</button>}
        <button className="icon-button" aria-label={t("player.hideHint")} onClick={hideCut}><X /></button>
      </div>}
      {speedHint && !error && <div className="player-hint">
        <span>{t("player.speedStalling")}</span>
        <button onClick={() => { setSpeed(1); stallsRef.current = []; stallAdviceEpochRef.current += 1; setQualityHint(null); setSpeedHint(false); }}>{t("player.speedBackToNormal")}</button>
        <button className="icon-button" aria-label={t("player.hideHint")} onClick={() => { stallsRef.current = []; stallAdviceEpochRef.current += 1; setQualityHint(null); setSpeedHint(false); }}><X /></button>
      </div>}
      {qualityHint !== null && !error && <div className="player-hint">
        <span>{t(qualityHint === "source" ? "player.serverTooSlow" : "player.stalling")}</span>
        {qualityHint !== "source"
          ? <button onClick={() => changeQuality(qualityHint)}>{t("player.lowerQualityTo", { height: qualityHint })}</button>
          : sources && <button onClick={() => { setQualityHint(null); openSources(); }}>{t("player.chooseOtherSource")}</button>}
        <button className="icon-button" aria-label={t("player.hideHint")} onClick={() => { stallsRef.current = []; stallAdviceEpochRef.current += 1; setQualityHint(null); setSpeedHint(false); }}><X /></button>
      </div>}
      {stillAsk ? <div className="player-still-watching" role="alertdialog" aria-labelledby="player-still-watching-title">
        <strong id="player-still-watching-title">{t("player.stillWatchingTitle")}</strong>
        <span>{t("player.stillWatchingBody")}</span>
        {nextTitle && <small>{t("player.upNext")} {nextTitle}</small>}
        <div>
          <button className="primary" autoFocus disabled={nextBusy} onClick={() => { noteInput(); setStillAsk(false); continueWatching(); }}>{t("player.stillWatchingContinue")}</button>
          <button onClick={() => { setStillAsk(false); closePlayer(); }}>{t("player.stillWatchingStop")}</button>
        </div>
      </div> : upNext && <div className="player-up-next" role="status">
        <small>{t("player.upNext")}</small>
        <strong>{nextTitle}</strong>
        {countsDown && <span>{t("player.upNextCountdown", { seconds: upNextSeconds })}</span>}
        <div><button className="primary" disabled={nextBusy} onClick={() => void startNext()}>{t("player.playNow")}</button><button disabled={nextBusy} onClick={dismissNext}>{t("common.cancel")}</button></div>
      </div>}
      {segment && !upNext && <button className="player-skip" onClick={() => {
        if (segment.kind === "outro" && onNext) void startNext();
        else void goTo(segment.range.end);
      }}>{t(SKIP_KEY[segment.kind])}</button>}
    </div>
    <div ref={bottomRef} className="player-bottom">
      {((chapterIndex >= 0 && chapters) || endAt !== null || speed !== 1 || sleep !== null) && <div className="player-meta" aria-live="off">
        {chapterIndex >= 0 && chapters && <div className="player-chapter">{chapterLabel(chapters, chapterIndex)}</div>}
        {speed !== 1 && <span className="player-speed">{formatSpeed(speed)}</span>}
        {sleep !== null && <span className="player-sleep"><Moon /> {sleep === "end" ? t("player.sleepsAtEnd") : t("player.sleepsAt", { time: formatTimeOfDay(sleep.at) })}</span>}
        {endAt !== null && <span className="player-ends-at">{t("player.endsAt", { time: formatTimeOfDay(endAt) })}</span>}
      </div>}
      <div className="timeline">
        <span>{fmt(position)}</span>
        <TimelineBar sessionId={withoutServer || session?.online || inDevice(session?.id) ? undefined : session?.id} chapters={chapters} segments={segments} value={Math.min(position, seekable)} max={seekable}
          onScrub={(next) => { revealControls(); setScrub(next); }}
          onSeek={(next) => void goTo(next)}
          onReveal={revealControls} />
        <span>{fmt(duration)}</span>
      </div>
      <div className="player-controls">
        {onPrevious && <button className="previous-episode" disabled={nextBusy} aria-label={t("player.previousEpisode")} title={t("player.previousEpisodeTitle", { title: previousTitle ?? "" })} onClick={() => void onPrevious()}><SkipBack /></button>}
        {/* Playback is its own group: on a phone held upright it moves onto the picture, while the
            episode steps stay at the ends of the row below. */}
        <div className="transport-controls">
          <button className="seek-step" aria-label={t("live.back")} title={t("live.back")} onClick={() => skipBack(10)}><RotateCcw /> 10</button>
          <button className="play-toggle" aria-label={shownPaused ? t("player.play") : t("player.pause")} onClick={toggle}>{shownPaused ? <Play /> : <Pause />}</button>
          <button className="seek-step" aria-label={t("live.forward")} title={t("live.forward")} onClick={() => void goTo(steppedFrom() + 10)}>10 <RotateCw /></button>
        </div>
        {onNext && <button className="next-episode" disabled={nextBusy} aria-label={t("player.nextEpisode")} title={t("player.nextEpisodeTitle", { title: nextTitle ?? "" })} onClick={() => void onNext()}><SkipForward /></button>}
        <button className="player-mute" aria-label={t(silent ? "player.unmute" : "player.mute")} title={`${t(silent ? "player.unmute" : "player.mute")} (M)`} onClick={toggleMuted}>{silent ? <VolumeX /> : <Volume2 />}</button>
        <input aria-label={t("player.volume")} className="volume" type="range" min="0" max="100" value={muted ? 0 : Math.round(volume * 100)}
          onChange={(event) => { const next = clampVolume(Number(event.target.value) / 100); setMuted(false); setVolume(next); writeVolume(next); }} />

        {((session?.subtitleTracks.length ?? 0) > 0 || addonSubtitles.length > 0 || session?.sidecarUrl) && <button disabled={noSubtitles && !lends && !firstSubtitle()} aria-label={subtitlesOut ? t("player.showSubtitles") : t("player.hideSubtitles")} title={subtitlesOut ? t("player.showSubtitlesKey") : t("player.hideSubtitlesKey")} aria-pressed={!subtitlesOut} onClick={toggleSubtitles}>{subtitlesOut ? <CaptionsOff /> : <Captions />}</button>}
        <div className="player-view-controls">
          <button className="player-fill-toggle" aria-label={t("player.fillScreen")} title={t("player.fillScreen")} aria-pressed={pictureFilled} onClick={() => setPictureFilled(!pictureFilled)}><RectangleHorizontal /></button>
          {sources && <button className="player-action player-sources-toggle" aria-label={t("sources.heading")} title={t("sources.heading")} aria-expanded={sourcesOpen} aria-controls="player-sources" onClick={() => sourcesOpen ? setSourcesOpen(false) : openSources()}><ListVideo /> <span>{t("sources.heading")}</span></button>}
          {pipAvailable && !phonePortrait && <button className="player-pip-toggle" aria-label={pipLabel} title={pipLabel} aria-pressed={pip} onClick={togglePip}><PictureInPicture2 /></button>}
          {(party || (partyAccount.available && session && partyTitles.some(Boolean))) && <button className={`player-party-toggle${party ? " on" : ""}`} disabled={partyBusy}
            aria-label={t("party.title")} title={t("party.title")} {...(party ? { "aria-expanded": partyOpen, "aria-controls": "player-party" } : {})}
            onClick={() => { if (!party) void startParty(); else { setSettingsOpen(false); setSourcesOpen(false); setPartyOpen(!partyOpen); } }}><Users />{party && party.members.length > 1 && <b>{party.members.length}</b>}</button>}
          {((tv.available && onTv) || (airPlay && session && !session.online && duration > 0)) && session && !party
            && <button className="player-tv-toggle" aria-label={t("live.playOnTv")} title={t("live.playOnTv")} onClick={() => void playOnTv()}><Tv /></button>}
          <button className="player-settings-toggle" aria-label={t("player.settings")} title={t("player.settings")} aria-expanded={settingsOpen} aria-controls="player-settings" onClick={() => { setSourcesOpen(false); setPartyOpen(false); setSettingsOpen(!settingsOpen); }}><Settings /></button>
          {fullscreenSupported && <button className="player-action fullscreen-action" onClick={() => void toggleFullscreen()} title={t(browserFullscreen ? "player.exitFullscreen" : "player.fullscreen")} aria-label={t(browserFullscreen ? "player.exitFullscreen" : "player.fullscreen")}>{browserFullscreen ? <Minimize/> : <Maximize/>} <span>{t(browserFullscreen ? "player.exitFullscreen" : "player.fullscreen")}</span></button>}
        </div>
      </div>
    </div>
    {television && <SafariTelevision film={television.film} sounds={television.sounds} soundLabel={trackLabel} controlsRef={televisionRef} onDone={television.done}
      onPlace={(position, standing) => {
        timeRef.current = position;
        reportRef.current = { ...reportRef.current, position };
        setPaused(standing);
        if (Date.now() - lastMediaPositionAtRef.current >= 5000) reportMediaPositionRef.current();
      }}/>}
    {partySays && !error && <div className="player-party-says" role="status"><Users/> {partySays}</div>}
    {party && seat.apart && <div className="player-party-says"><span>{t("party.alone")}</span><button type="button" onClick={seat.toggle}>{t("party.rejoin")}</button></div>}
    {party && seat.touchNeeded && <button type="button" className="player-party-touch primary" onClick={seat.touched}><Play/> {t("party.touch")}</button>}
    {partyOpen && party && <PartyPanel otherCut={Boolean(seat.otherCut)} onClose={() => setPartyOpen(false)} onLeave={() => leaveParty(false)}/>}
    {fullscreenUnavailable && <div className="fullscreen-notice" role="status">{t("player.fullscreenUnavailable")}</div>}
    {slept && <div className="fullscreen-notice" role="status">{t("player.slept")}</div>}
    {sound.waiting && <div className="fullscreen-notice player-sound-notice" role="status">
      <span>{t("player.soundWaiting")}</span>
      <button type="button" onClick={sound.activate}>{t("player.soundWaitingAction")}</button>
    </div>}
    {sourcesOpen && sources && <div id="player-sources" className="player-settings player-sources" role="region" aria-label={t("sources.heading")}>
      <div className="player-settings-head"><strong>{t("sources.heading")}</strong><button aria-label={t("common.close")} onClick={() => setSourcesOpen(false)}><X /></button></div>
      {sourceFailure && <p className="notice" role="alert">{sourceFailure}</p>}
      {/* The detail's own chooser body, the row on screen first and marked: the same groups, the
          same menus, the same badge, label, provider, size and languages. */}
      <SourceChooser lead={sources.lead} leadLabel={sources.leadLabel} groups={sources.groups} {...(sources.panel ? { panel: sources.panel } : {})}
        selected={stream} onSelect={(row) => void chooseSource(row)} preferredLanguage={audioLanguage}
        sourceProfiles={sourceProfiles} {...(defaultSort ? { defaultSort } : {})} {...(homeSort ? { homeSort } : {})}
        listClassName="stream-list player-source-list"/>
    </div>}
    {settingsOpen && <div id="player-settings" className={`player-settings${settingsView === "chapters" ? " player-settings-chapters" : ""}`} role="region" aria-label={t("player.settings")}>
      {settingsView === "chapters" && chapters ? <>
        <div className="player-settings-head">
          <button ref={settingsPageRef} className="player-settings-back" aria-label={t("player.settingsBack")} title={t("player.settingsBack")} onClick={() => setSettingsView("main")}><ChevronLeft /></button>
          <strong>{t("player.chapters")}</strong>
          <button aria-label={t("player.closeSettings")} onClick={() => setSettingsOpen(false)}><X /></button>
        </div>
        <div className="player-chapters" role="group" aria-label={t("player.chapters")}>
          {chapters.map((chapter, index) => <button key={chapter.start} aria-current={index === chapterIndex ? "true" : undefined}
            ref={index === chapterIndex ? (node) => node?.scrollIntoView?.({ block: "nearest" }) : undefined}
            onClick={() => { void goTo(chapter.start); }}>
            <span>{chapterLabel(chapters, index)}</span><small>{fmt(chapter.start)}</small>
          </button>)}
        </div>
      </> : <>
      <div className="player-settings-head"><strong>{t("player.settings")}</strong><button aria-label={t("player.closeSettings")} onClick={() => setSettingsOpen(false)}><X /></button></div>
      <div className="player-settings-body">
        {pipAvailable && phonePortrait && <button className="player-pip-row" aria-label={pipLabel} title={pipLabel} aria-pressed={pip} onClick={togglePip}><PictureInPicture2 /> {t("player.pictureInPictureRow")}</button>}
        {chapters && chapters.length >= 2 && <button ref={settingsPageRef} className="player-settings-row" onClick={() => setSettingsView("chapters")}>
          <ListVideo />
          <span>{t("player.chapters")}</span>
          <small>{chapterIndex >= 0 ? chapterLabel(chapters, chapterIndex) : chapters.length}</small>
          <ChevronRight />
        </button>}
        <section className="player-settings-group" aria-labelledby="player-settings-picture">
          <strong id="player-settings-picture">{t("player.picture")}</strong>
          <label className="track-picker" title={t("player.speedKey")}>
            <Gauge />
            <select aria-label={t("player.speed")} value={speed} disabled={Boolean(party)} onChange={(event) => setSpeed(parseSpeed(event.target.value))}>
              {SPEEDS.map((value) => <option key={value} value={value}>{value === 1 ? t("player.speedNormal") : formatSpeed(value)}</option>)}
            </select>
          </label>
          {session && !withoutServer && !session.online && !inDevice(session.id) && <label className="track-picker" title={t("player.quality")}>
            <SlidersHorizontal />
            <select aria-label={t("player.quality")} value={session.quality ?? "original"}
              onChange={(event) => changeQuality(event.target.value === "original" ? null : Number(event.target.value))}>
              <option value="original">
                {session.limit === undefined
                  ? t("player.qualityOriginal")
                  : t("player.qualityAutoLimited", { height: session.limit })}
              </option>
              {QUALITIES.map((height) => {
                const aboveLimit = session.limit !== undefined && height > session.limit;
                return <option key={height} value={height} disabled={aboveLimit} title={aboveLimit ? t("player.qualityAboveLimit") : undefined}>{height}p</option>;
              })}
            </select>
          </label>}
          <label className="track-picker" title={t("player.zoomNote")}>
            <ZoomIn />
            <select aria-label={t("player.zoom")} value={zoom} onChange={(event) => setZoom(parseZoom(event.target.value))}>
              {ZOOMS.map((value) => <option key={value} value={value}>{value === 100 ? `${t("player.zoom")}: ${t("player.zoomOff")}` : `${t("player.zoom")}: ${formatZoom(value)}`}</option>)}
            </select>
          </label>
          <label className="track-picker" title={t("player.sleepNote")}>
            <Moon />
            <select aria-label={t("player.sleep")} value={sleepValue(sleep)} disabled={Boolean(party)} onChange={(event) => chooseSleep(event.target.value)}>
              <option value="off">{`${t("player.sleep")}: ${t("player.sleepOff")}`}</option>
              {SLEEP_MINUTES.map((minutes) => <option key={minutes} value={minutes}>{`${t("player.sleep")}: ${t("player.sleepMinutes", { minutes })}`}</option>)}
              <option value="end">{`${t("player.sleep")}: ${t("player.sleepEnd")}`}</option>
            </select>
          </label>
        </section>
        <section className="player-settings-group player-sound" aria-labelledby="player-sound-heading">
          <strong id="player-sound-heading">{t("player.sound")}</strong>
          {(session?.audioTracks.length ?? 0) > 1 && <label className="track-picker" title={t("player.audioTrack")}>
            <AudioLines />
            <select aria-label={t("player.audioTrack")} value={session?.audioTrack ?? 0} onChange={(event) => void changeTrack({ audio: Number(event.target.value) })}>
              {session?.audioTracks.map((track) => <option key={track.index} value={track.index}>{trackLabel(track)}</option>)}
            </select>
          </label>}
          {soundUnnamed && <label className="player-sound-option">
            <span className="switch">
              <input type="checkbox" role="switch" aria-checked={Boolean(playingSound?.said)}
                aria-label={t("player.understandSound")} aria-describedby="player-sound-understood-note"
                checked={Boolean(playingSound?.said)} disabled={soundBusy}
                onChange={(event) => void sayUnderstood(event.target.checked)}/><span/>
            </span>
            <span>
              <strong>{t("player.understandSound")}</strong>
              <small id="player-sound-understood-note">{t("player.understandSoundNote")}</small>
            </span>
          </label>}
          <label className="player-sound-option" title={soundUnavailable ?? undefined}>
            <span className="switch">
              <input type="checkbox" role="switch" aria-checked={soundPrefs.dialogue}
                aria-label={t("player.dialogueBoost")} aria-describedby="player-sound-dialogue-note"
                checked={soundPrefs.dialogue} disabled={Boolean(soundUnavailable)}
                onChange={(event) => changeSound("dialogue", event.target.checked)}/><span/>
            </span>
            <span>
              <strong>{t("player.dialogueBoost")}</strong>
              <small id="player-sound-dialogue-note">{soundUnavailable ?? t("player.dialogueBoostNote")}</small>
            </span>
          </label>
          <label className="player-sound-option" title={soundUnavailable ?? undefined}>
            <span className="switch">
              <input type="checkbox" role="switch" aria-checked={soundPrefs.level}
                aria-label={t("player.loudnessLevel")} aria-describedby="player-sound-level-note"
                checked={soundPrefs.level} disabled={Boolean(soundUnavailable)}
                onChange={(event) => changeSound("level", event.target.checked)}/><span/>
            </span>
            <span>
              <strong>{t("player.loudnessLevel")}</strong>
              <small id="player-sound-level-note">{soundUnavailable ?? t("player.loudnessLevelNote")}</small>
            </span>
          </label>
          {soundConvertible && <button type="button" className="player-sound-convert" onClick={() => void changeTrack({})}>{t("player.soundConvert")}</button>}
        </section>
        {((session?.subtitleTracks.length ?? 0) > 0 || addonSubtitles.length > 0 || subtitleValue !== "off" || Boolean(session?.sidecarUrl)) && <section className="player-settings-group" aria-labelledby="player-settings-subtitles">
          <strong id="player-settings-subtitles">{t("player.subtitles")}</strong>
          {((session?.subtitleTracks.length ?? 0) > 0 || addonSubtitles.length > 0) && <div className="track-picker">
            <button className={`picker-toggle${subtitlesOut ? " off" : ""}`} disabled={noSubtitles && !lends && !firstSubtitle()}
              onClick={toggleSubtitles}
              title={subtitlesOut ? t("player.showSubtitlesKey") : t("player.hideSubtitlesKey")}
              aria-pressed={!subtitlesOut} aria-label={subtitlesOut ? t("player.showSubtitles") : t("player.hideSubtitles")}>
              {subtitlesOut ? <CaptionsOff /> : <Captions />}
            </button>
            <select aria-label={t("player.subtitles")} value={subtitleValue} onChange={(event) => {
              if (event.target.value === "more") setAllSubtitleLanguages(true);
              else void chooseSubtitle(event.target.value);
            }}>
              <option value="off">{t("player.subtitlesOff")}</option>
              {embeddedSubtitleOptions.map((track) => <option key={`e${track.index}`} value={`embedded:${track.index}`}>{t("player.embedded")} · {trackLabel(track)}</option>)}
              {addonSubtitleOptions.map(({ item, index }) => <option key={`a${index}`} value={`addon:${index}`}>{addonSubtitleNames[index]}</option>)}
              {hasHiddenSubtitleOptions && <option value="more">{t("player.subtitlesMoreLanguages")}</option>}
            </select>
          </div>}
          {subtitleValue !== "off" && !session?.sidecarUrl && failedSubtitle !== null && failedSubtitle === shownAddonSubtitle?.subtitleId
            && <div className="subtitle-auto-sync" role="status"><span className="wrap">{t("player.subtitleLoadFailed")}</span></div>}
          {autoSyncMessage && <div className="subtitle-auto-sync" role="status">
            <span>{autoSyncMessage}</span>
            {currentAutoSync?.state === "shifted" && !currentAutoSync.undone && <button type="button" onClick={() => {
              const undone: AutoSync = { ...currentAutoSync, undone: true };
              settledAutoSyncRef.current.set(undone.key, undone);
              setAutoSync(undone);
            }}>{t("player.subtitleSyncUndo")}</button>}
          </div>}
          {(subtitleValue !== "off" || session?.sidecarUrl) && <div className="track-picker subtitle-delay">
            <span className="subtitle-delay-label">{t("player.subtitleDelay")}</span>
            <button aria-label={t("player.subtitleEarlier")} title={t("player.subtitleEarlierKey")} onClick={() => nudgeSubtitles(-SUBTITLE_DELAY_STEP_S)}>−</button>
            <output aria-live="off">{subtitleDelay ? `${subtitleDelay > 0 ? "+" : ""}${subtitleDelay.toFixed(2)} s` : t("player.subtitleInStep")}</output>
            <button aria-label={t("player.subtitleLater")} title={t("player.subtitleLaterKey")} onClick={() => nudgeSubtitles(SUBTITLE_DELAY_STEP_S)}>+</button>
            <button className="subtitle-delay-reset" disabled={!subtitleDelay} aria-label={t("player.subtitleDelayReset")} onClick={() => setSubtitleDelay(0)}><RotateCcw /></button>
          </div>}
        </section>}
      </div>
      {(session?.video || (!isLocal && (canSaveToLibrary || canOpenSaveElsewhere)) || showsDeviceDownload) && <div className="player-settings-foot">
        {session?.video && <span className="codec-badge"><Gauge /> {session.video}{session.audio ? ` · ${session.audio}` : ""}</span>}
        {!isLocal && canSaveToLibrary && (onSaveElsewhere ? <div className="split-button player-save-split">
          {toLibraryAction}
          <button type="button" className="player-action split-button-toggle" disabled={downloadState === "busy"} aria-haspopup="dialog" aria-label={t("save.toLibraryElsewhere")} title={t("save.toLibraryElsewhere")} onClick={async () => {
            if (playerIsFullscreen(overlayRef.current)) await exitPlayerFullscreen();
            onSaveElsewhere();
          }}><ChevronDown /></button>
        </div> : toLibraryAction)}
        {!isLocal && !canSaveToLibrary && canOpenSaveElsewhere && <button type="button" className="player-action" disabled={downloadState === "busy"} aria-haspopup="dialog"
          title={t("save.toLibraryElsewhere")} aria-label={t("save.toLibraryElsewhere")} onClick={async () => {
            if (playerIsFullscreen(overlayRef.current)) await exitPlayerFullscreen();
            onSaveElsewhere?.();
          }}><ChevronDown /> <span>{t("save.toLibraryElsewhere")}</span></button>}
        {showsDeviceDownload && <button className="player-action" disabled={deviceDownloadBusy || devicePocketAction.kind === "saving"} onClick={() => void downloadToDevice()}
          title={devicePocketAction.kind === "remove" ? t("downloads.pocket.remove") : devicePocketAction.kind === "saving" ? t("downloads.pocket.saving") : t("save.toDeviceHint")}
          aria-label={devicePocketAction.kind === "remove" ? t("downloads.pocket.remove") : devicePocketAction.kind === "saving" ? t("downloads.pocket.saving") : t("save.toDeviceHint")}>
          {devicePocketAction.kind === "remove" ? <Trash2 /> : <Download />} <span>{devicePocketAction.kind === "saving" ? t("downloads.pocket.saving") : devicePocketAction.kind === "remove" ? t("downloads.pocket.remove") : deviceDownloadBusy ? t("save.preparing") : t("save.toDevice")}</span>
        </button>}
      </div>}
      </>}
    </div>}
  </div>;
}

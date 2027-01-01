import { AppError } from "./errors.js";
import { spawn, type ChildProcess } from "node:child_process";
import { access, chmod, lstat, mkdir, readFile, readdir, rm, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { mediaResources, safeSourceText } from "./media-resources.js";
import { createHash } from "node:crypto";
import { PlayerPreviews } from "./player-previews.js";
import { PlayerSidecars } from "./player-sidecars.js";
import { offeredFrom, pictureMeter, shownTexts, textFile, textMasterUrl, textOutputs, wholeTextFile, type Hdr, type StreamTexts, type TextFile } from "./stream-texts.js";
import { internalUrl } from "./internal-url.js";
import { log } from "./logger.js";
import { ConversionMonitor, sourcePace } from "./conversion-pace.js";
import { FirstFrameReader, firstFrameArgs } from "./first-frame.js";
import { HEVC_COPY_TAG, readyInit } from "./init-segment.js";
import { pickByLanguage } from "./language.js";
import { ffmpegPath, killMediaChild, mediaChildSuspended, mediaStopping, resumeMediaChild, runMedia, suspendMediaChild, trackMedia } from "./media-tools.js";
import { keyframes } from "./keyframes.js";
import { cutPlaces, headerShift, pieceAt, pieceEnd, pieceFiles, runReader, wholePlaylist, type HeaderShift, type RunParts, type WholeFilm } from "./whole-film.js";
import { playlistArgs, probe, type MediaInfo, type Track } from "./probe.js";
import { preferredSubtitleTrack } from "./subtitle-choice.js";
import { safeFetch } from "./security.js";
import { mp4Patch, mp4Patches, mp4Scan, mp4SourceKey, type Mp4Layout, type Mp4Scan, type RangeReader } from "./mp4-layout.js";
import { isRemoteMediaStream } from "./media-server-reference.js";
import { withListedSound } from "./ranking.js";
import { withUnderstoodSound, type UnderstoodSounds } from "./understood-sound.js";
import type { StreamItem } from "./types.js";
import { videoResolutionClass } from "./video-resolution.js";
import type { RemoteQualityTier } from "./remote-quality.js";

const REACHABILITY_TIMEOUT_MS = 8_000;
/** Some hosts prepare a link only once somebody asks for it, which takes them up to half a minute. A film somebody waits for
 *  gets that long; a pass over many sources does not. */
const LINK_WAIT_MS = 30_000;
const LINK_PAUSE_MS = 1_000;
const LINK_PAUSE_MAX_MS = 8_000;
/** How long a link that was just there needs no other check. */
const LINK_READY_MS = 60_000;
/** What a host says while the link is not ready yet. */
const NOT_READY = new Set([502, 503, 504]);
/** The whole layout check, all its header reads together. */
const LAYOUT_TIMEOUT_MS = 3_000;
const LAYOUT_TTL_MS = 10 * 60_000;
const MAX_CONVERSIONS_PER_ACCOUNT = 8;

/** A one-byte range request is far cheaper than spawning ffprobe, so a source that is simply
 *  gone -- a dead torrent, an expired debrid link -- is ruled out before paying for that. Only
 *  a plain HTTP(S) address can be checked this way; a local file has nothing to connect to.
 *  A caller that aborts gets its abort back; an ordinary failure is still just `false`. */
export async function sourceReachable(stream: StreamItem, timeoutMs = REACHABILITY_TIMEOUT_MS, signal?: AbortSignal): Promise<boolean> {
  return (await askSource(stream, timeoutMs, signal)).state === "ready";
}

/** `down`: nobody could be reached. `refused`: the host is there and does not give out this one file. */
type SourceAnswer = { state: "ready" | "slow" | "refused" | "down"; retryAt?: number };

async function askSource(stream: StreamItem, timeoutMs: number, signal?: AbortSignal, range = "bytes=0-0"): Promise<SourceAnswer> {
  signal?.throwIfAborted();
  if (!stream.url || !/^https?:\/\//i.test(stream.url)) return { state: "ready" };
  const deadline = AbortSignal.timeout(timeoutMs);
  try {
    const response = await safeFetch(stream.url, {
      headers: { ...(stream.behaviorHints?.proxyHeaders?.request ?? {}), range },
      signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    await response.body?.cancel().catch(() => undefined);
    signal?.throwIfAborted();
    if (response.ok) return { state: "ready" };
    if (!NOT_READY.has(response.status)) return { state: "refused" };
    const later = response.headers.get("retry-after") ?? "";
    const retryAt = /^\d+$/.test(later) ? Date.now() + Number(later) * 1000 : Date.parse(later);
    return { state: "slow", ...(retryAt > Date.now() ? { retryAt } : {}) };
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    // An address we may not ask, or the server without the internet, is our own refusal.
    return { state: deadline.aborted ? "slow" : error instanceof AppError ? "refused" : "down" };
  }
}

/** Asks for a link the host is still preparing until it is there. The request stays open, because some hosts start over
 *  when it is dropped. It asks for the whole file, as FFmpeg does: a host can be silent about a single byte only. */
export async function linkPrepared(stream: StreamItem, waitMs = LINK_WAIT_MS, pauseMs = LINK_PAUSE_MS, notBefore = 0): Promise<boolean> {
  return (await waitForLink(stream, waitMs, pauseMs, notBefore)).state === "ready";
}

/** Whether the host of a file still answers for it, given the time a player would give it. */
export async function hostGivesFiles(stream: StreamItem): Promise<boolean> {
  return fileCame(await waitForLink(stream)) !== false;
}

/** Undefined for a host that is there but does not have this one file, or names the time it will. */
const fileCame = ({ state, retryAt }: SourceAnswer): boolean | undefined =>
  state === "ready" ? true : state === "refused" || retryAt !== undefined ? undefined : false;

async function waitForLink(stream: StreamItem, waitMs = LINK_WAIT_MS, pauseMs = LINK_PAUSE_MS, notBefore = 0): Promise<SourceAnswer> {
  let last: SourceAnswer = { state: "slow", ...(notBefore ? { retryAt: notBefore } : {}) };
  const until = Date.now() + waitMs;
  for (let pause = pauseMs, next = notBefore; ; pause = Math.min(pause * 2, LINK_PAUSE_MAX_MS)) {
    if (next >= until || Date.now() >= until) return last;
    if (next > Date.now()) await sleep(next - Date.now());
    const answer = await askSource(stream, Math.max(1, until - Date.now()), undefined, "bytes=0-");
    if (answer.state !== "slow") return answer;
    last = answer;
    next = Math.max(Date.now() + pause, answer.retryAt ?? 0);
  }
}

/** direct = the browser plays the file as is, remux = repackaging without re-encoding video, transcode = a real conversion. */
export type PlaybackMode = "direct" | "remux" | "transcode";
export type StopReason = "closed" | "orphaned" | "unclaimed" | "idle" | "failed" | "revoked" | "shutdown" | "paused";

export interface ClientCapabilities {
  h264?: boolean; hevc?: boolean; hevc10?: boolean; vp8?: boolean; vp9?: boolean; av1?: boolean;
  aac?: boolean; mp3?: boolean; opus?: boolean; vorbis?: boolean; ac3?: boolean; eac3?: boolean; flac?: boolean;
  /** The most decoded audio channels the player can take from one stream. */
  maxAudioChannels?: number;
  /** Present only for a native client: the containers it plays as they are ("mp4", "webm", "mkv", "ts", "avi", "mpeg", "asf", "flv"). */
  containers?: string[];
  /** Eight-bit video codecs, by ffprobe name ("mpeg4", "mpeg2video", "vc1", ...), it decodes beside the flags above. */
  videoDecode?: string[];
  /** Audio codecs, by ffprobe name ("aac", "ac3", "eac3", "dts", "truehd", "flac", "opus", ...), the device decodes. */
  audioDecode?: string[];
  /** Audio codecs the device passes to a receiver as a bitstream. */
  audioPassthrough?: string[];
  /** Embedded subtitle codecs, by ffprobe name ("subrip", "ass", "webvtt", "hdmv_pgs_subtitle"), the player renders itself. */
  subtitles?: string[];
  /** Video codecs ("h264", "hevc", "vp9", "av1") the native client also decodes at 10 bits. */
  deepColor?: string[];
  /** The player goes to the wanted place by itself when a copied picture has to start before it. */
  startsInside?: boolean;
  /** The player takes 5.1 AAC, so sound that has to be converted need not be folded into stereo. */
  surroundAac?: boolean;
  /** The player draws ASS subtitles itself and its account wants them drawn. */
  styledSubtitles?: boolean;
  /** The player takes a converted film as one list of its whole length and moves in it by itself. */
  wholeList?: boolean;
  /** What a second engine beside the usual player opens as a whole file. It never says anything about a conversion:
   *  that one is made for the usual player. */
  engine?: Omit<ClientCapabilities, "engine">;
}

const CAPABILITY_BOOLEANS = ["h264", "hevc", "hevc10", "vp8", "vp9", "av1", "aac", "mp3", "opus", "vorbis", "ac3", "eac3", "flac", "startsInside", "surroundAac", "styledSubtitles", "wholeList"] as const;
const CAPABILITY_LISTS = ["containers", "videoDecode", "audioDecode", "audioPassthrough", "subtitles", "deepColor"] as const;
const CAPABILITY_ENTRY = /^[a-z0-9._-]{1,32}$/;
const CAPABILITY_LIST_LIMIT = 32;

/** What the client claims it can play. A native client sends lists so the file can be handed over
 *  untouched; anything malformed or unknown is dropped rather than taken on trust. */
export function clientCapabilities(raw: unknown, nested = true): ClientCapabilities {
  const caps: ClientCapabilities = {};
  if (typeof raw !== "object" || raw === null) return caps;
  const source = raw as Record<string, unknown>;
  if (typeof source.maxAudioChannels === "number"
    && Number.isInteger(source.maxAudioChannels)
    && source.maxAudioChannels >= 1 && source.maxAudioChannels <= 8) {
    caps.maxAudioChannels = source.maxAudioChannels;
  }
  for (const key of CAPABILITY_BOOLEANS) {
    const value = source[key];
    if (typeof value === "boolean") caps[key] = value;
  }
  for (const key of CAPABILITY_LISTS) {
    const value = source[key];
    if (!Array.isArray(value)) continue;
    const kept: string[] = [];
    for (const entry of value) {
      if (typeof entry !== "string") continue;
      const token = entry.toLowerCase();
      if (!CAPABILITY_ENTRY.test(token) || kept.includes(token)) continue;
      kept.push(token);
      if (kept.length === CAPABILITY_LIST_LIMIT) break;
    }
    caps[key] = kept;
  }
  if (nested) {
    const engine = clientCapabilities(source.engine, false);
    if (engine.containers?.length) caps.engine = engine;
  }
  return caps;
}

export function maxAudioChannels(value: unknown): number | null | undefined {
  if (value === null) return null;
  if (typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 8) return value;
  return undefined;
}

/** A player that names `maxAudioChannels` mixes speaker layouts itself (the web's sound graph
 *  does, through Web Audio), and Web Audio defines speaker mixing only for 1, 2, 4 and 6
 *  channels: any other count would lose channels there, so it is converted instead. */
const SPEAKER_LAYOUTS = new Set([1, 2, 4, 6]);
const layoutWithin = (channels: number | undefined, limit: number) =>
  channels !== undefined && channels <= limit && SPEAKER_LAYOUTS.has(channels);

/** A native client is one that declares containers; a browser declares only booleans. */
const native = (caps: ClientCapabilities) => Array.isArray(caps.containers);
/** Only the player of a web page: televisions name their containers, the phone apps the engine beside it. */
export const webPlayerOnly = (caps: ClientCapabilities) => !native(caps) && !caps.engine;

export interface PlaybackOptions {
  audioLanguage?: string;
  secondAudioLanguage?: string;
  subtitleLanguage?: string;
  /** The request names the language itself. A native client does so only for subtitles its viewer was reading. */
  subtitleAsked?: boolean;
  /** What a television that starts again had on screen: only the forced lines, or a full embedded subtitle. The full
   *  one comes back whatever the sound is, because `audioLanguage` then names the sound that was playing. */
  subtitleForced?: boolean;
  secondSubtitleLanguage?: string;
  addonSubtitleLanguages?: string[];
  understoodSounds?: UnderstoodSounds;
  audioTrack?: number;
  subtitleTrack?: number | null;
  startTime?: number;
  /** Maximum picture height; null or undefined = the original, with the video untouched. */
  quality?: number | null;
  /** Away-from-home resolution limit; applied only when an encoder is confirmed. */
  limit?: RemoteQualityTier;
  /** Whether the start request came from away; carried for the start log. */
  away?: boolean;
  /** The same film in the same browser: a copy it refused at its start is not tried again for a while.
   *  Never given for a client with a player of its own, which takes what a browser may refuse. */
  copyKey?: string;
  /** Subtitles for a player that takes them from the stream alone. */
  texts?: StreamTexts;
  /** The television takes no HDR with subtitles, so the picture is made an ordinary one where the server can do that. */
  ordinaryPicture?: boolean;
  /** Told the session's id before a conversion opens the source, long before the start answers. */
  onSession?: (id: string) => void;
}

export interface PlaybackChapter { start: number; end: number; title?: string }
export interface PlaybackFacts {
  /** `videoResolutionClass` of what is played: 2160, 1440, 1080, 720, 576, 480, 360 or a rounded line count. */
  resolution?: number;
  hdr?: "dolbyVision" | "hdr10" | "hlg";
  /** Pictures a second, for a client that switches the television to them. */
  frameRate?: number;
  videoCodec?: string;
  audioCodec?: string;
  audioChannels?: number;
}

export interface PlaybackDescriptor {
  /** A failed seek restored this generation; the client should resume it. */
  seekRestored?: boolean;
  /** An HDR film the server could also send as an ordinary picture, to a television that asks for one. */
  ordinaryPicture?: boolean;
  id: string; mode: PlaybackMode; url: string; offset: number;
  /** Film time of the stream's first frame, when a copied picture starts on the keyframe before
   *  `offset` rather than at it. Only for a client that declared `startsInside`; subtitles are
   *  still served against `offset`. */
  streamStart?: number;
  duration?: number; video?: string; audio?: string; hardware: boolean;
  /** Whether the server can transcode with hardware acceleration; unused in remux mode. */
  acceleration: boolean;
  audioTracks: Track[]; subtitleTracks: Track[];
  audioTrack: number; subtitleTrack: number | null;
  /** The viewer's choice; null means Original or Automatic. */
  quality: number | null;
  /** The effective away-from-home limit, absent when none applies. */
  limit?: number;
  /** What the conversion copies rather than re-encodes; absent for a direct stream. */
  copy?: { video: boolean; audio: boolean };
  chapters?: PlaybackChapter[];
  playing?: PlaybackFacts;
  /** The subtitles the stream names, or would name as a conversion; the player finds them by their labels. */
  texts?: Array<{ id: string; label: string; language?: string }>;
  sidecarUrl?: string;
  /** Present when the chosen track is also served as its author wrote it, at the address of the
   *  sidecar with `sidecar.ass` for its last part. */
  styled?: { fonts: number };
  /**
   * Whether `url` addresses a playlist rather than the media. The client cannot
   * tell: a proxied source has no extension to read it from, and in direct mode
   * the difference decides whether the element can be handed the address at all.
   */
  playlist?: boolean;
  /** The file is one for the second engine of the client, named in `ClientCapabilities.engine`. */
  engine?: boolean;
  /** The list names the whole film in its own time, so the player moves in it like in a file. */
  whole?: boolean;
}

export interface PlaybackStatus {
  generation: number;
  /** "direct": nothing is converted; "running": the current generation has not exited cleanly (yet);
   *  "complete": it reached the end; "short": it stopped well before the end;
   *  "failed": it exited with an error before the end. */
  conversion: "direct" | "running" | "complete" | "short" | "failed";
  /** Absolute film time the short conversion reached. */
  reached?: number;
  /** Whether the server has hardware encoding, as the capability probe found it by now: a session
   *  that began while the probe was still running was described without it. */
  acceleration: boolean;
  /** The server falls behind over reading a large picture, which a lower quality leaves as costly. */
  tooHeavy?: boolean;
  /** How many seconds of the current conversion the player has taken. */
  fetched?: number;
}

export function shortConversion(reached: number | undefined, expected: number | undefined): boolean {
  return expected !== undefined && Number.isFinite(expected) && expected > 0
    && reached !== undefined && Number.isFinite(reached)
    && expected - reached > Math.max(30, expected * 0.02);
}

/** The allowed target qualities and the video bitrate ceiling for each. */
/** What the source is called in the statistics. Shared with index.ts so transferred bytes
 * and started playbacks land in one entry instead of two nearly identical ones. */
/** A source that lists segments: by its address, or by what the probe made of it. */
export function isPlaylistSource(stream: StreamItem, info?: MediaInfo): boolean {
  const container = (info?.container ?? "").toLowerCase();
  if (container.split(",").some((token) => token.trim() === "hls")) return true;

  try {
    return new URL(stream.url ?? "").pathname.toLowerCase().endsWith(".m3u8");
  } catch {
    return false;
  }
}

const isTransportStream = (info?: MediaInfo) => (info?.container ?? "").toLowerCase().split(",").includes("mpegts");

export const sourceTitle = (stream: StreamItem) => stream.behaviorHints?.filename ?? stream.title ?? stream.name;

/** Whether `ffmpeg -version` names libx264 in its configure line, the software encoder transcodes use. */
export const hasSoftwareEncoder = (versionOutput: string) => /--enable-libx264\b/.test(versionOutput);

/** The hardware and software passes a conversion tries, in order. Copying the video needs neither. */
export function conversionAttempts(copyVideo: boolean, hardware: boolean, software: boolean): boolean[] {
  if (copyVideo || !hardware) return [false];
  return software ? [true, false] : [true];
}

export const QUALITY_BITRATE: Record<number, string> = { 1080: "6M", 720: "3M", 480: "1500k" };
const bitsPerSecond = (rate: string) => Number.parseFloat(rate) * (rate.endsWith("M") ? 1_000_000 : rate.endsWith("k") ? 1_000 : 1);

/** The probe reports a file's average bitrate, while the quality's bitrate is a ceiling; a file
 *  this far under it leaves room for its peaks. */
const AVERAGE_HEADROOM = 0.75;

/** A file no taller than the chosen quality and well under its bitrate already is that quality,
 *  so a copy delivers what the viewer asked for. An unknown height or bitrate is not taken on trust. */
export const fitsQuality = (info: MediaInfo | undefined, quality: number) =>
  Boolean(info?.video?.height && info.video.height <= quality
    && info.bitrate && info.bitrate <= bitsPerSecond(QUALITY_BITRATE[quality]) * AVERAGE_HEADROOM);

const effectiveQuality = (requested: number | null, limit: number | null): number | null =>
  requested === null ? limit : limit === null ? requested : Math.min(requested, limit);

/** One session as the statistics see it. The stream comes along whole, so the caller can
 * name the source the same way it names the traffic it counts. */
export interface ActiveSession {
  id: string; stream: StreamItem; mode: PlaybackMode; hardware: boolean;
  quality: number | null; duration?: number; startedAt: string; idleSeconds: number;
}

/** A simple operation queue for one session. A seek and a track change must not run
 * concurrently, because each restart creates and cleans up its own HLS generation. */
export class SerialOperations {
  private tail: Promise<void> = Promise.resolve();

  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  wait() { return this.tail; }
}

interface GenerationLedger {
  generation: number;
  offset: number;
  streamStart?: number;
  furthestSegment: number;
  directory?: string;
  fetchedPrefix?: {
    lines: number;
    seconds: number;
    through: number;
    duration?: number;
  };
  fetchedRead?: Promise<void>;
  /** Where the client waits for the producer, counted as fetched until it gets there or expires. */
  waitingFloor?: { seconds: number; until: number };
  producedSeconds?: number;
  fetchedSeconds?: number;
  bytes?: number;
  /** When FFmpeg started, when its list last grew and how far it was when FFmpeg was last let go on. */
  startedAt?: number;
  grown?: { made: number; at: number };
  letGoAt?: number;
  /** The longest piece its list promises. */
  target?: number;
  /** What it has written, for a film told as a whole, and how that fits the header the player has. */
  written?: () => RunParts | undefined;
  shift?: HeaderShift;
  /** How many requests wait for a piece it is just coming to. */
  awaited?: number;
}

export type WholeFile = TextFile | { type: "header"; body: Buffer } | { type: "piece"; files: string[]; shift: HeaderShift } | { type: "missing" } | { type: "untold" };

interface ConversionLedger {
  generations: Map<number, GenerationLedger>;
  mode: PlaybackMode;
}

interface Session {
  id: string; stream: StreamItem; capabilities: ClientCapabilities; info?: MediaInfo;
  mode: PlaybackMode; generation: number; offset: number; hardware: boolean;
  streamStart?: number;
  /** The newest client-side seek acknowledged for the sidecar reader. */
  sidecarSeekId?: number;
  /** Failed attempts must not reuse output directories after a rollback. */
  generationSequence?: number;
  fallback?: { generation: number; directory: string; whole?: WholeFilm };
  audioTrack: number; subtitleTrack: number | null;
  requestedQuality: number | null; limit: number | null; quality: number | null;
  process?: ChildProcess; directory?: string; error?: string; startedAt: number; lastAccess: number; pendingKill?: Promise<void>;
  operations: SerialOperations; stopped: boolean;
  restarting?: number;
  /** The run a restart is replacing. */
  leaving?: ChildProcess;
  suspendedSince?: number;
  suspendedMs: number;
  /** Until the client first loads it, a session is only a promise; an unclaimed one is closed after a while. */
  claimed: boolean;
  /** When the player itself last asked for anything. */
  clientAt?: number;
  /** When the player first reported paused without a later sign of playing. */
  pausedSince?: number;
  /** The generation whose trailing requests are still served for a while after a restart. */
  retired?: { generation: number; directory: string; until: number; whole?: WholeFilm };
  /** The client refused the copied stream, so this session must never copy again. */
  copyRejected?: boolean;
  copyKey?: string;
  /** An MP4 whose media is split into many top-level boxes: a browser never opens it as it is. */
  splitLayout?: boolean;
  /** The direct file is one only the second engine of the client opens. */
  engine?: boolean;
  /** That engine could not play it, so the film stays with the usual player. */
  engineRefused?: boolean;
  ending?: { generation: number; short: boolean; failed?: boolean; reached?: number };
  ledger?: ConversionLedger;
  conversionStarting?: boolean;
  accountUserId?: string;
  conversionSlot?: string;
  ordinaryPicture?: boolean;
  texts?: StreamTexts;
  whole?: WholeFilm;
}

/** Main and Main 10 are two different codecs to a browser. A ten-bit stream must not be copied
 *  just because the browser handles eight-bit -- SourceBuffer would refuse it (bufferAddCodecError). */
const hevcPlayable = (video: MediaInfo["video"], caps: ClientCapabilities) => {
  const deep = /\b1[02]\b/.test(video?.profile ?? "") || /p1[02](le|be)$/i.test(video?.pixelFormat ?? "");
  return deep ? caps.hevc10 === true : caps.hevc === true;
};

/** What a native client has to declare before it is handed a video stream as it is. A codec flag
 *  covers eight-bit 4:2:0 only: ten or twelve bits need `deepColor` (or `hevc10`). Anything else --
 *  4:2:2, 4:4:4, an unusual depth, or a pixel format the probe did not report -- is never assumed,
 *  since TV decoders rarely take it and a refused stream costs a failed start. The level is not
 *  checked; a stream the decoder still refuses goes through `escalate`. */
const EIGHT_BIT_420 = /^(yuv420p|yuvj420p|nv12|nv21)$/i;
const DEEP_420 = /^(yuv420p1[02](le|be)?|p01[02](le|be)?)$/i;
const nativeVideoPlayable = (video: MediaInfo["video"], caps: ClientCapabilities): boolean => {
  if (!video) return false;
  const profile = video.profile ?? "";
  const format = video.pixelFormat ?? "";
  if (/4:[24][24]|Predictive/i.test(profile) || (video.codec === "vp9" && /Profile [13]/i.test(profile))) return false;
  // A ten- or twelve-bit profile with an eight-bit pixel format is a contradictory probe; the
  // deeper reading wins, so the client still has to have declared the depth.
  const deep = DEEP_420.test(format) || /\b1[02]\b|Profile 2/i.test(profile);
  if (!DEEP_420.test(format) && !EIGHT_BIT_420.test(format)) return false;
  const deepOk = (codec: string) => caps.deepColor?.includes(codec) ?? false;
  switch (video.codec) {
    case "h264": return caps.h264 === true && (!deep || deepOk("h264"));
    case "hevc": return deep ? caps.hevc10 === true || deepOk("hevc") : caps.hevc === true;
    case "vp8": return caps.vp8 === true && !deep;
    case "vp9": case "av1": return caps[video.codec] === true && (!deep || deepOk(video.codec));
    default: return !deep && (caps.videoDecode?.includes(video.codec ?? "") ?? false);
  }
};

/** A source whose software decode cannot keep up: HEVC, AV1, VP9, anything 10-bit, or over 1080 lines.
 *  Only those pay back a hardware decode on Windows; a 1080p H.264 is cheaper decoded on the CPU. */
const isHeavySource = (video?: MediaInfo["video"]): boolean => {
  if (!video) return false;
  return video.codec === "hevc" || video.codec === "av1" || video.codec === "vp9"
    || /p1[02](le|be)$/i.test(video.pixelFormat ?? "") || (video.height ?? 0) > 1080;
};

const largePicture = (video?: MediaInfo["video"]): boolean => (video?.height ?? 0) > 1080 || (video?.width ?? 0) > 1920;

/** How long a copy refused by a browser is not tried on it again, and how many are remembered. */
const REFUSED_COPY_MS = 6 * 60 * 60_000;
const REFUSED_COPIES = 500;
/** A refusal this close to the start is one of the copy itself, not of a place inside the film. */
const REFUSED_AT_START_S = 3;

/** How far a stream with subtitles is made ahead of what the player has fetched. */
const TEXTS_LEAD_S = 120;
/** How much of it may be there at once; the rest is added at the read rate. */
const TEXTS_BURST_S = 30;
/** Apple's player gives a stream up when its list stands still for 1.5 of its target duration. */
const LIST_STANDS = 0.75;
/** A film whose index takes longer than this to read gets the list that grows. */
const INDEX_TIMEOUT_MS = 8_000;
/** How far past the last piece made the conversion is left to come by itself, copied and converted. */
const COMES_BY_ITSELF_S = { copied: 30, converted: 12 };
/** A player that moves asks for several pieces in a row; only the one it stays with moves the conversion. */
const MOVE_SETTLES_MS = 150;
const PIECE_LOOK_MS = 50;
const PIECE_WAIT_MS = 60_000;
/** Subtitles of a piece nobody makes now are not worth holding the picture for. */
const PIECE_TEXTS_WAIT_MS = 10_000;
/** Apple's player asks for a missing piece again for ever. After so many the session ends, and the client opens the film anew. */
const PIECE_FAILURES = 3;
/** The picture can be there a moment before its last line is. */
const TEXTS_SETTLE_S = 2;
const isHdr = (video?: MediaInfo["video"]) => video?.transfer === "smpte2084" || video?.transfer === "arib-std-b67";
/** A step of its own after the picture is made smaller: together they take twice as long. */
const ORDINARY_COLORS = "scale=out_primaries=bt709:out_transfer=bt709:out_color_matrix=bt709:intent=perceptual";
/** How often it is looked at; a fast disk makes a minute of a small film in a blink. */
const PACE_MS = 25;

const readRate = (copyVideo: boolean) => process.env[copyVideo ? "FFMPEG_READRATE_REMUX" : "FFMPEG_READRATE"] ?? (copyVideo ? "3" : "1.5");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Stops waiting, not the work, when `signal` ends. */
function unlessAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
const DIRECT_MP4 = new Set([".mp4", ".m4v", ".mov"]);
const MP4_FORMAT = new Set(["mp4", "mov", "m4a", "m4v", "3gp", "3g2", "mj2", "ism"]);
const WEBM_VIDEO = new Set(["vp8", "vp9", "av1"]);
const WEBM_AUDIO = new Set(["opus", "vorbis"]);
const COPYABLE_AUDIO: Record<string, keyof ClientCapabilities> = { aac: "aac", mp3: "mp3", opus: "opus", ac3: "ac3", eac3: "eac3", flac: "flac" };

/** True when the client can start: `segments` media segments whose init is named, or a finished
 *  playlist with whatever it has.
 *  fMP4 lists the first segment while the decoder config is still being written. On a slow NAS that
 *  window is long enough for Safari to fetch a truncated init.mp4 and refuse the stream (code 3),
 *  and for Chrome to report bufferAddCodecError. EXT-X-MAP means the muxer finished the init. */
export const hlsCanStart = (playlist: string, segments = 1) => {
  const listed = (playlist.match(/#EXTINF/g) ?? []).length;
  const ended = playlist.includes("#EXT-X-ENDLIST");
  if (ended && !listed) return true;
  return listed >= (ended ? 1 : segments) && /#EXT-X-MAP:URI="[^"]+"/i.test(playlist);
};

/** A transcode's segments are exactly 2 s and hls.js reloads a live playlist only once per segment
 *  length, so a player handed a single segment runs dry just before it learns of the next one and
 *  stalls -- though FFmpeg is far ahead by then. Two segments cover that first reload. A remux cuts
 *  at the source's keyframes, usually longer, and starts on one. A player that then goes on to the
 *  wanted place inside that segment (`insideFirst`) may have next to nothing of it left, and it
 *  reads the playlist again only after a whole segment's length. */
export const handoverSegments = (mode: PlaybackMode, insideFirst = false) => mode === "transcode" || insideFirst ? 2 : 1;

/** Init and segment files the playlist already names. All of them must exist before we hand the URL over. */
export const hlsPlaylistFiles = (playlist: string) => {
  const files: string[] = [];
  const map = playlist.match(/#EXT-X-MAP:URI="([^"]+)"/i);
  if (map && !map[1].includes("/") && !map[1].includes("\\")) files.push(map[1]);
  for (const line of playlist.split(/\r?\n/)) {
    const name = line.trim();
    if (name && !name.startsWith("#") && !name.includes("/") && !name.includes("\\")) files.push(name);
  }
  return files;
};

/** A copied picture this close before the wanted place counts as starting at it. */
const FIRST_FRAME_SLACK_S = 0.5;
/** A slow source is not waited on for the segment after the wanted place any longer than this. */
const NEXT_SEGMENT_WAIT_MS = 10_000;

/** How often a conversion's first segments are looked for. Reads of one small playlist, no writes. */
const HLS_READY_POLL_MS = 25;

export async function waitForHlsOutput(directory: string, finished: () => boolean, cancelled: () => boolean, timeoutMs = 40_000, segments: number | (() => number) = 1, pause: (ms: number) => Promise<unknown> = sleep): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !cancelled()) {
    try {
      const playlist = await readFile(path.join(directory, "index-0.m3u8"), "utf8");
      if (hlsCanStart(playlist, typeof segments === "number" ? segments : segments())) {
        const files = await Promise.all(hlsPlaylistFiles(playlist).map((name) => stat(path.join(directory, name)).then((value) => value.size > 0, () => false)));
        if (files.every(Boolean)) return playlist;
      }
    } catch { /* FFmpeg has not published a playlist yet. */ }
    if (finished()) return;
    // Every conversion start and seek waits here: a short poll is seen soon after FFmpeg writes.
    await pause(HLS_READY_POLL_MS);
  }
}
// AC-3 family does not expose enough codec information to the fragmented MP4 muxer
// until the first packet arrives. After an input seek video can arrive first, making
// HLS fail while writing the init segment ("Cannot write moov atom before AC3 packets").
/** NVENC refusing a session because the card is busy, not because it cannot encode. */
export const nvencBusy = (error: string | undefined) =>
  /OpenEncodeSessionEx failed|out of memory|No capable devices found|incompatible client key|CUDA_ERROR_OUT_OF_MEMORY/i.test(error ?? "");
const AUDIO_REQUIRING_PACKET_FOR_FMP4 = new Set(["ac3", "eac3"]);
const MEDIA_SEGMENT = /^seg-0-(\d{6})\.m4s$/;
// The web player waits for the producer only up to AHEAD_CATCHUP_S (20 s) past the playlist end and
// for AHEAD_CATCHUP_MS (8 s); a position further out, or a wait long past, says nothing more.
const WAITING_AHEAD_S = 20;
const WAITING_FOR_MS = 30_000;
const IDLE_MS = 5 * 60_000;
// If the start finishes after the client gave up, the session and its FFmpeg hang around for
// five minutes, reading from the source the whole time. An unclaimed session has nothing to wait for.
const UNCLAIMED_MS = 45_000;
/** A session with nobody watching it. The player asks for a segment every couple of seconds and
 *  pings every thirty, so silence this long means it is gone -- and FFmpeg would otherwise convert
 *  and pull at the source for the whole idle limit with no one to show it to. */
const ORPHAN_MS = 90_000;
const DEFAULT_PAUSED_RELEASE_MINUTES = 30;

function pausedReleaseMs(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_PAUSED_RELEASE_MINUTES * 60_000;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes < 0) return DEFAULT_PAUSED_RELEASE_MINUTES * 60_000;
  return minutes * 60_000;
}
// Requests sent just before a transcode restart arrive at the new generation. hls.js treats a 404
// on a playlist as fatal, so the old generation is kept around for a while.
const RETIRED_MS = 15_000;
// The version probe is retried once with more room: a loaded host can push the first exec past
// the shorter limit, and losing the answer costs speed on every start and seek until a restart.
const VERSION_TIMEOUTS_MS = [10_000, 30_000];
/** After both tries failed, the version is asked again in the background: on a NAS that has just
 *  pulled a new image, the first FFmpeg start can take well over 40 seconds, and without the answer
 *  every start and seek waits on the read rate limit and a software transcode is never offered.
 *  The last delay repeats until FFmpeg answers or the server stops. */
const VERSION_RETRY_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000];

/** Neither the log nor the user may see the source address -- it often carries an addon token. */
const redact = (text: string) => text.replace(/https?:\/\/\S+/g, "<zdroj>");
const NOISE = /you should use tag|deprecated|Last message repeated|Resumed reading at pts|^\s*$/i;
export const SOURCE_UNREACHABLE = "The source could not be opened: it did not answer, or it refused the connection.";

export const describeFailure = (stderr: string, code: number | null) => {
  const lines = redact(stderr).split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !NOISE.test(line));
  // "Server returned 400 Bad Request" -- or "5XX Server Error reply", FFmpeg's wording for every
  // 5xx -- is our own proxy answering for a source that stays
  // silent or refuses the connection. Without a word about the source it reads like a
  // conversion error, which is the wrong place to go looking.
  if (lines.some((line) => /Error opening input/i.test(line)) && lines.some((line) => /Server returned (?:\d{3}|\dXX)/i.test(line))) {
    return SOURCE_UNREACHABLE;
  }
  return lines.length ? lines.slice(-2).join(" ") : `FFmpeg exited with code ${code}.`;
};

const SOURCE_STARVED = "The conversion spent its 40 seconds waiting for the source.";
/** This much of the wait spent on the source leaves the encoder nothing to be blamed for. */
const STARVED_MS = 20_000;

/** Named one by one: FFmpeg also says "Error opening input" over a hardware option it does not
 *  know, and there the software pass has to follow. */
const sourceNotOpened = (reason: string | undefined) => reason === SOURCE_UNREACHABLE || reason === SOURCE_STARVED
  || /Error opening input files?: (?:Invalid data found|Input\/output error|End of file|Connection |Operation timed out)/i.test(reason ?? "");

export const DOLBY_VISION_UNITS_FILTER = "filter_units=remove_types=62|63";

interface CancelableInspectionSubscriber {
  stream: StreamItem;
  signal: AbortSignal;
  resolve(info: MediaInfo | undefined): void;
  reject(reason: unknown): void;
  onAbort(): void;
}

interface CancelableInspection {
  controller: AbortController;
  subscribers: Set<CancelableInspectionSubscriber>;
  used: Set<CancelableInspectionSubscriber>;
  source?: CancelableInspectionSubscriber;
}

/** Whether one folder is the other or lies inside it, either way round. */
function overlaps(a: string, b: string): boolean {
  const inside = (parent: string, child: string) => {
    const relative = path.relative(path.resolve(parent), path.resolve(child));
    return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
  };
  return inside(a, b) || inside(b, a);
}

export class PlaybackManager {
  private previews = new PlayerPreviews();
  private sessions = new Map<string, Session>();
  /** Sources whose last check found the host still preparing the link, and when it wants to be asked again. */
  private slowLinks = new Map<string, number>();
  /** Until when a link that had to be waited for counts as there. */
  private readyLinks = new Map<string, number>();
  /** Links being waited for. A wait runs to its end without its viewer too: they often come back, and it is one request. */
  private preparing = new Map<string, Promise<boolean>>();
  private linkWaitMs = LINK_WAIT_MS;
  private readonly stopListeners = new Map<string, Set<() => void>>();
  /** Conversions this manager SIGKILLed after they timed out. Their exit event can lag behind the
   *  retry, and a process already sent SIGKILL is not one the purge has to protect. */
  private readonly abandoned = new WeakSet<ChildProcess>();
  private readonly leadCapHigh: number;
  private readonly leadCapLow: number;
  private inspected = new Map<string, { info?: MediaInfo; at: number }>();
  private layouts = new Map<string, { layout: Mp4Layout; at: number }>();
  private indexes = new Map<string, { times?: number[]; at: number }>();
  private inspecting = new Map<string, Promise<MediaInfo | undefined>>();
  private readonly cancelableInspecting = new Map<string, CancelableInspection>();
  private sidecars = new PlayerSidecars(undefined, (id, error) => {
    const reason = error instanceof Error ? error.message : String(error);
    log("WARN", "Embedded subtitles could not be extracted as a sidecar", { id, reason: reason.slice(0, 200) });
  });
  private root: string;
  private readonly fallbackRoot: string;
  private readonly configuredRoot?: string;
  private vaapiDevice?: string;
  /** Some chips decode and encode but have no video processing unit, so scale_vaapi fails. */
  private vaapiScaling = true;
  /** Some drivers only offer constant quality, so a target bitrate makes the encoder refuse to open. */
  private vaapiBitrate = true;
  private vaapiFailures = 0;
  /** NVENC runs on any platform; a machine with no NVIDIA driver simply fails the probe. */
  private nvenc = false;
  private nvencFailures = 0;
  private videotoolbox = false;
  /** Intel Macs offer no constant-quality mode, so those encode at a fixed bitrate instead. */
  private videotoolboxQuality = false;
  private videotoolboxFailures = 0;
  private mediafoundation = false;
  /** The vendor MFT encodes when the hardware probe passes; a machine without one gets the software one. */
  private mediafoundationHardware = false;
  private mediafoundationQuality = false;
  private mediafoundationFailures = 0;
  /** -readrate_initial_burst exists only from FFmpeg 6; an older build would die on the option. */
  private initialBurst = false;
  /** Whether its scaler can make ordinary colours of an HDR picture. Tried with FFmpeg 9.1. */
  private mapsColors = false;
  /** An LGPL build, like the one the desktop app carries, has no libx264: hardware is all there is. */
  private softwareEncoder = true;
  private ffmpegVersion?: string;
  private versionRetry?: NodeJS.Timeout;
  private versionRetrying = false;
  /** Tests shorten these. */
  private versionTimeoutsMs = VERSION_TIMEOUTS_MS;
  private versionRetryMs = VERSION_RETRY_MS;
  private capabilitiesProbe?: Promise<void>;
  private capabilityState: "pending" | "ready" | "failed" = "pending";
  private readonly pausedReleaseMs: number;
  private readonly conversionSlots = new Map<string, Set<Session>>();
  /** Told of every remote file somebody looked into or wanted to play: whether it came. */
  onFileAsked?: (stream: StreamItem, came: boolean) => void;

  constructor(
    dataDir = process.env.DATA_DIR ?? "/data",
    private onStop: (id: string) => void = () => {},
    playbackDir = process.env.PLAYBACK_DIR,
  ) {
    this.pausedReleaseMs = pausedReleaseMs(process.env.PLAYBACK_PAUSED_RELEASE_MINUTES);
    const configuredLead = process.env.PLAYBACK_LEAD_CAP_SECONDS;
    const lead = configuredLead === undefined ? Number.NaN : Number(configuredLead);
    if (process.platform === "win32") {
      this.leadCapHigh = 0;
      this.leadCapLow = 0;
      if (configuredLead !== undefined) {
        log("WARN", "The conversion lead cap needs SIGSTOP, which this platform lacks; it stays off");
      }
    } else {
      this.leadCapHigh = Number.isFinite(lead) && lead > 0 ? lead : 0;
      this.leadCapLow = Math.round(this.leadCapHigh * 0.6);
    }
    this.fallbackRoot = path.join(dataDir, "playback");
    const configured = playbackDir?.trim();
    // FFmpeg runs with the session folder as its working directory and is also given that folder
    // as the output prefix, so a relative root would nest the output inside itself.
    this.configuredRoot = configured ? path.resolve(configured, "stremio-offline-playback") : undefined;
    this.root = this.configuredRoot ?? this.fallbackRoot;
  }

  async load() {
    if (this.configuredRoot) {
      try {
        await access(path.dirname(this.configuredRoot), constants.W_OK);
        await this.emptyRoot(this.configuredRoot, false);
        await access(this.configuredRoot, constants.R_OK | constants.W_OK);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        log("ERROR", "Configured playback directory is unusable, falling back to DATA_DIR/playback", {
          directory: this.configuredRoot,
          reason,
        });
        this.root = this.fallbackRoot;
        // The fallback is the server's own folder, emptied at every start, unless the configured
        // folder is that folder or overlaps it: then emptying it would delete the owner's files,
        // so it is only created and nothing in it is removed.
        if (overlaps(path.dirname(this.configuredRoot), this.fallbackRoot)) {
          log("ERROR", "PLAYBACK_DIR overlaps DATA_DIR/playback, so nothing in it is cleaned at start", {
            directory: path.dirname(this.configuredRoot),
          });
          await mkdir(this.root, { recursive: true, mode: 0o700 });
        } else {
          await this.emptyRoot(this.root, true);
        }
      }
    } else {
      await this.emptyRoot(this.root, true);
    }
    setInterval(() => this.reap(), 30_000).unref();
  }

  probeCapabilities(): Promise<void> {
    return this.capabilitiesProbe ??= this.probeCapabilitiesNow();
  }

  private async probeCapabilitiesNow() {
    // A server already on its way out does not start FFmpeg to find out what it could have done.
    if (mediaStopping()) {
      this.capabilityState = "failed";
      return;
    }
    try {
      await this.readCapabilities();
      this.capabilityState = "ready";
    } catch (error) {
      this.capabilityState = "failed";
      log("WARN", "FFmpeg capabilities could not be probed", {
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    // The packaged-app smoke waits for this line before it stops the backend.
    log("INFO", "FFmpeg capabilities probed", { state: this.capabilityState, version: this.ffmpegVersion ?? null });
  }

  private async readCapabilities() {
    const stdout = await this.readFfmpegVersion();
    if (stdout !== undefined) this.applyFfmpegVersion(stdout);
    const device = process.env.VAAPI_DEVICE;
    if (device) await this.checkVaapi(device);
    // NVENC loads the driver's library at run time, so the LGPL build can carry it. It is the only
    // GPU path on a Linux NVIDIA box, and it also skips Media Foundation on Windows. A working
    // VAAPI device already covers the same job, so it stands down and pays no extra probe.
    // Macs have no NVIDIA encoder to find; elsewhere a working VAAPI wins and NVENC is not asked.
    if (process.platform !== "darwin" && process.env.NVENC !== "0" && !this.vaapiDevice) await this.checkNvenc();
    // VideoToolbox is macOS-only. A VAAPI device on a Mac is a misconfiguration, and if it did come
    // up it wins; Linux and Docker never reach this line.
    if (process.platform === "darwin" && process.env.VIDEOTOOLBOX !== "0" && !this.vaapiDevice) await this.checkVideotoolbox();
    // Media Foundation is Windows-only and never shares a machine with VAAPI.
    if (process.platform === "win32" && process.env.MEDIAFOUNDATION !== "0" && !this.vaapiDevice) await this.checkMediaFoundation();
  }

  private applyFfmpegVersion(stdout: string) {
    this.ffmpegVersion = stdout.split("\n")[0]?.replace(/^ffmpeg version\s*/i, "").split(" ")[0];
    const major = Number(/version\s+n?(\d+)[.\s-]/.exec(stdout)?.[1]);
    this.initialBurst = major >= 6;
    this.mapsColors = major >= 9;
    if (!this.initialBurst) log("WARN", "FFmpeg is older than 6, start and seek will be slowed by the read rate limit", { major });
    this.softwareEncoder = hasSoftwareEncoder(stdout);
    if (!this.softwareEncoder) log("INFO", "This FFmpeg has no libx264, so a real transcode needs hardware encoding");
  }

  /** Asks for the version again later, without holding anything up; see `VERSION_RETRY_MS`. */
  private retryFfmpegVersion(attempt: number) {
    const delays = this.versionRetryMs;
    const delay = delays[Math.min(attempt, delays.length - 1)]!;
    clearTimeout(this.versionRetry);
    this.versionRetry = setTimeout(() => {
      this.versionRetry = undefined;
      if (mediaStopping()) return;
      this.versionRetrying = true;
      runMedia(ffmpegPath(), ["-version"], { timeout: this.versionTimeoutsMs.at(-1) }).then(async ({ stdout }) => {
        if (mediaStopping()) return;
        this.applyFfmpegVersion(stdout);
        log("INFO", "FFmpeg version read on a later try", { version: this.ffmpegVersion ?? null, attempt: attempt + 1 });
        // The encoder checks ran on the same slow start and may have timed out as well: a GPU
        // that is there would otherwise stay unused until a restart.
        const device = process.env.VAAPI_DEVICE;
        if (device && !this.vaapiDevice) await this.checkVaapi(device);
        if (process.platform !== "darwin" && process.env.NVENC !== "0" && !this.vaapiDevice && !this.nvenc) await this.checkNvenc();
      }, (error: unknown) => {
        // A missing binary does not appear later; only a slow or failing one is asked again.
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return;
        if (!mediaStopping()) this.retryFfmpegVersion(attempt + 1);
      }).finally(() => { this.versionRetrying = false; }).catch(() => undefined);
    }, delay);
    this.versionRetry.unref();
  }

  private capabilitiesReady() {
    return this.probeCapabilities();
  }

  /** What the settings warning and a capped start can rely on from the encoder probe. */
  conversionState(): "hardware" | "software" | "pending" | "none" {
    if (this.hasHardwareEncoder()) return "hardware";
    if (this.mediafoundation || (this.softwareEncoder && this.ffmpegVersion !== undefined)) return "software";
    if (this.capabilityState === "pending" || this.versionRetry !== undefined || this.versionRetrying) return "pending";
    return "none";
  }

  /** Whether a capped conversion would receive a target bitrate from the chosen encoder. */
  bitrateControl(): boolean {
    return this.accelerator() !== "vaapi" || this.vaapiBitrate;
  }

  /** Empties the root. The root itself is checked without following links, so nothing is ever
   *  read or deleted through a link. Something other than a real folder in its place is the
   *  owner's in a configured PLAYBACK_DIR: it is left alone and the caller falls back. Only the
   *  server's own DATA_DIR/playback has such an entry removed, as it always had. */
  private async emptyRoot(root: string, replaceForeign: boolean) {
    const entry = await lstat(root).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (entry && !entry.isDirectory()) {
      if (!replaceForeign) throw new Error(`${root} exists and is not a folder`);
      await rm(root, { force: true });
    } else if (entry) {
      const entries = await readdir(root);
      await Promise.all(entries.map((name) => rm(path.join(root, name), { recursive: true, force: true })));
    }
    await mkdir(root, { recursive: true, mode: 0o700 });
    await chmod(root, 0o700);
  }

  /** A cold container start can keep the first exec waiting on the disk past the timeout, and
   *  without the version the read rate limit stays on for every start and seek until a restart.
   *  A missing binary fails at once, so the second attempt only costs time when it can still help. */
  private async readFfmpegVersion() {
    let reason = "";
    for (const timeout of this.versionTimeoutsMs) {
      try {
        return (await runMedia(ffmpegPath(), ["-version"], { timeout })).stdout;
      } catch (error) {
        // A timeout reads like any other failure ("Command failed: ffmpeg -version"); say which.
        const killed = (error as { killed?: boolean } | undefined)?.killed;
        reason = `${error instanceof Error ? error.message.trim() : String(error)}${killed ? ` (no answer in ${timeout / 1000} s)` : ""}`;
      }
    }
    log("WARN", "FFmpeg version could not be determined, start and seek will be slowed by the read rate limit", { reason });
    if (!mediaStopping()) this.retryFfmpegVersion(0);
    return undefined;
  }

  /** A session nobody claims holds FFmpeg and the read from the source. An unclaimed session
   *  is a start the client never took up, and has no reason to wait out the whole idle limit. */
  private reap() {
    for (const session of [...this.sessions.values()]) {
      const now = Date.now();
      if (this.pausedReleaseMs > 0 && session.mode !== "direct" && session.pausedSince !== undefined
        && now - session.pausedSince > this.pausedReleaseMs) {
        log("INFO", "Paused session released", {
          id: session.id, mode: session.mode, minutes: Math.round((now - session.pausedSince) / 60_000),
        });
        void this.stop(session.id, "paused"); continue;
      }
      const unattended = now - (session.clientAt ?? session.startedAt);
      if (session.claimed && unattended > ORPHAN_MS) {
        log("INFO", "No player has asked for this session, closing it", { id: session.id, mode: session.mode, seconds: Math.round(unattended / 1000) });
        void this.stop(session.id, "orphaned"); continue;
      }
      const idle = Date.now() - session.lastAccess;
      if (!session.claimed && session.mode !== "direct" && idle > UNCLAIMED_MS) {
        log("INFO", "Unclaimed session closed", { id: session.id, mode: session.mode, seconds: Math.round(idle / 1000) });
        void this.stop(session.id, "unclaimed"); continue;
      }
      if (idle > IDLE_MS) {
        log("INFO", "Idle session closed", { id: session.id, mode: session.mode, idleMinutes: Math.round(idle / 60_000) });
        void this.stop(session.id, "idle");
      }
    }
  }

  /** Reads the source tracks without starting playback; the result is held for a while so the source is left alone. */
  async inspect(stream: StreamItem, signal?: AbortSignal): Promise<MediaInfo | undefined> {
    if (!stream.url) throw new AppError("This source has no direct address to play.", "err.noPlayableAddress");
    signal?.throwIfAborted();
    const key = this.inspectionKey(stream);
    const cached = this.inspected.get(key);
    if (cached && Date.now() - cached.at < 10 * 60_000) return cached.info;
    if (signal) return this.inspectCancelable(stream, key, signal);
    const inflight = this.inspecting.get(key);
    if (inflight) return inflight;
    const pending = this.loadInspection(stream);
    this.inspecting.set(key, pending);
    // Cleanup belongs here, and only for the entry this call created: a completion that replaced
    // an older one must not delete the newer work.
    void pending.finally(() => { if (this.inspecting.get(key) === pending) this.inspecting.delete(key); }).catch(() => undefined);
    return pending;
  }

  /** For a source somebody looks at or waits for: gives its host the time to prepare the link. `lost` when it never did. */
  async inspectPatiently(stream: StreamItem, signal?: AbortSignal): Promise<{ info?: MediaInfo; lost?: boolean }> {
    const key = this.inspectionKey(stream);
    if (!this.preparing.has(key)) {
      const info = await this.inspect(stream, signal);
      if (info || (!this.slowLinks.has(key) && !this.preparing.has(key))) return { info };
    }
    if (!await unlessAborted(this.prepared(stream, key), signal)) return { lost: true };
    return { info: await this.inspect(stream, signal) };
  }

  private prepared(stream: StreamItem, key: string): Promise<boolean> {
    const waiting = this.preparing.get(key);
    if (waiting) return waiting;
    const started = Date.now();
    const pending = waitForLink(stream, this.linkWaitMs, LINK_PAUSE_MS, this.slowLinks.get(key)).then((answer) => {
      const ready = answer.state === "ready";
      this.fileAsked(stream, answer);
      this.slowLinks.delete(key);
      if (this.readyLinks.size > 200) this.readyLinks.clear();
      if (ready) this.readyLinks.set(key, Date.now() + LINK_READY_MS);
      log(ready ? "INFO" : "WARN", ready ? "The source prepared its link" : "The source did not prepare its link", { host: this.hostOf(stream.url), ms: Date.now() - started });
      return ready;
    }).finally(() => this.preparing.delete(key));
    this.preparing.set(key, pending);
    return pending;
  }

  /** The guarded loopback address FFmpeg may open for this source. */
  deviceInput(stream: StreamItem): string {
    return this.localUrl(this.proxyPath(stream));
  }

  /** The MP4 layout a phone download needs to know before promising a direct copy. */
  async layout(stream: StreamItem, signal?: AbortSignal): Promise<Mp4Layout> {
    return this.sourceLayout(stream, signal);
  }

  private inspectCancelable(stream: StreamItem, key: string, signal: AbortSignal): Promise<MediaInfo | undefined> {
    let entry = this.cancelableInspecting.get(key);
    if (!entry) {
      entry = { controller: new AbortController(), subscribers: new Set(), used: new Set() };
      this.cancelableInspecting.set(key, entry);
    }
    return new Promise((resolve, reject) => {
      const subscriber: CancelableInspectionSubscriber = {
        stream, signal, resolve, reject,
        onAbort: () => { this.leaveCancelableInspection(key, entry, subscriber); },
      };
      entry.subscribers.add(subscriber);
      signal.addEventListener("abort", subscriber.onAbort, { once: true });
      if (signal.aborted) return subscriber.onAbort();
      if (!entry.source) this.startCancelableInspection(key, entry, subscriber);
    });
  }

  private startCancelableInspection(key: string, entry: CancelableInspection, subscriber: CancelableInspectionSubscriber) {
    const controller = new AbortController();
    entry.controller = controller;
    entry.source = subscriber;
    entry.used.add(subscriber);
    const pending = this.loadInspection(subscriber.stream, controller.signal);
    void pending.then(
      (info) => {
        if (entry.controller !== controller || controller.signal.aborted) return;
        this.finishCancelableInspection(key, entry, (caller) => caller.resolve(info));
      },
      (error) => {
        if (entry.controller !== controller || controller.signal.aborted) return;
        this.finishCancelableInspection(key, entry, (caller) => caller.reject(error));
      },
    );
  }

  private finishCancelableInspection(key: string, entry: CancelableInspection, settle: (subscriber: CancelableInspectionSubscriber) => void) {
    if (this.cancelableInspecting.get(key) === entry) this.cancelableInspecting.delete(key);
    entry.source = undefined;
    for (const subscriber of [...entry.subscribers]) {
      entry.subscribers.delete(subscriber);
      subscriber.signal.removeEventListener("abort", subscriber.onAbort);
      settle(subscriber);
    }
  }

  private leaveCancelableInspection(key: string, entry: CancelableInspection, subscriber: CancelableInspectionSubscriber) {
    if (!entry.subscribers.delete(subscriber)) return;
    subscriber.signal.removeEventListener("abort", subscriber.onAbort);
    subscriber.reject(subscriber.signal.reason);
    if (!entry.subscribers.size) {
      if (this.cancelableInspecting.get(key) === entry) this.cancelableInspecting.delete(key);
      entry.source = undefined;
      entry.controller.abort();
      return;
    }
    if (entry.source !== subscriber) return;
    const next = [...entry.subscribers].find((caller) => !entry.used.has(caller));
    if (!next) return;
    entry.controller.abort();
    this.startCancelableInspection(key, entry, next);
  }

  private inspectionKey(stream: StreamItem) {
    return mp4SourceKey(stream);
  }

  /** Reads parts of a source through the media proxy, and says how long it is once an answer told. */
  private sourceReader(stream: StreamItem, signal: AbortSignal): { read: RangeReader; size: () => number | undefined } {
    const url = this.localUrl(this.proxyPath(stream));
    let size: number | undefined;
    const read: RangeReader = async (start, length) => {
      const response = await fetch(url, { headers: { range: `bytes=${start}-${start + length - 1}`, "x-header-read": "1" }, signal });
      const range = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(response.headers.get("content-range") ?? "");
      // Only the bytes asked for, or a little more; a source answering with far more is not read.
      if (response.status !== 206 || !range || Number(range[1]) !== start || Number(range[2]) - start + 1 > length * 4) {
        await response.body?.cancel().catch(() => undefined);
        return null;
      }
      // A total that only echoes the end asked for says nothing about the file.
      if (range[3] !== "*" && Number(range[3]) > start + length) size = Math.max(size ?? 0, Number(range[3]));
      // Read as it comes, and given up on past the limit: the declared end is not to be trusted.
      const limit = length * 4;
      const chunks: Uint8Array[] = [];
      let received = 0;
      const reader = response.body?.getReader();
      if (!reader) return null;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > limit) { await reader.cancel().catch(() => undefined); return null; }
        chunks.push(value);
      }
      return Buffer.concat(chunks);
    };
    return { read, size: () => size };
  }

  /** The places a copied picture can be cut at, from the index of the film. */
  private async filmIndex(stream: StreamItem): Promise<number[] | undefined> {
    const key = this.inspectionKey(stream);
    const known = this.indexes.get(key);
    if (known && Date.now() - known.at < LAYOUT_TTL_MS) return known.times;
    const started = Date.now();
    const { read, size } = this.sourceReader(stream, AbortSignal.timeout(INDEX_TIMEOUT_MS));
    try {
      const times = await keyframes(read, size);
      if (this.indexes.size > 50) this.indexes.clear();
      this.indexes.set(key, { times, at: Date.now() });
      log("DEBUG", "Film index read", { keyframes: times?.length ?? 0, ms: Date.now() - started });
      return times;
    } catch (error) {
      log("INFO", "The index of the film could not be read", { ms: Date.now() - started, reason: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  /** Plans one list for the whole film, for a player that takes it and a film that says enough about itself. */
  private async planWhole(session: Session, at: number): Promise<WholeFilm | undefined> {
    const { info, stream, capabilities } = session;
    if (!capabilities.wholeList || !info?.video || info.variant || isPlaylistSource(stream, info)
      || !/\b(matroska|webm|mov|mp4)\b/.test(info.container ?? "")) return undefined;
    const cuts = cutPlaces(info.duration, await this.filmIndex(stream), this.plan(session).copyVideo);
    return cuts && { cuts, end: info.duration!, generation: 0, at, asking: new Set(), turn: 0 };
  }

  /** The top-level layout of a remote MP4, from a handful of header reads through the media
   *  proxy, remembered with the inspection. A source that will not answer ranges, or a check
   *  that runs long, is `unknown`, and the file is handed over as before. */
  private async sourceLayout(stream: StreamItem, signal?: AbortSignal): Promise<Mp4Layout> {
    // Remote files only: an addon's link or a verified media-server original.
    if (!/^https?:\/\//i.test(stream.url ?? "") && !isRemoteMediaStream(stream)) return "unknown";
    const key = this.inspectionKey(stream);
    const known = this.layouts.get(key);
    // As long as an inspection is trusted: a replaced file is looked at again.
    if (known && Date.now() - known.at < LAYOUT_TTL_MS) return known.layout;
    const deadline = AbortSignal.timeout(LAYOUT_TIMEOUT_MS);
    const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const { read, size } = this.sourceReader(stream, abort);
    const started = Date.now();
    let scan: Mp4Scan;
    try {
      const first = await read(0, 16);
      scan = first ? await mp4Scan((start, length) => start === 0 ? Promise.resolve(first) : read(start, length), size()) : { layout: "unknown" };
    } catch (error) {
      if (signal?.aborted) throw signal.reason ?? error;
      scan = { layout: "unknown" };
    }
    const { layout } = scan;
    // From now on the proxy serves the file as an ordinary one -- to the browser, the TV, FFmpeg.
    const patch = layout === "unknown" ? mp4Patches.get(key) : mp4Patch(scan, size());
    if (layout !== "unknown") mp4Patches.set(key, patch);
    log(layout === "split" ? "INFO" : "DEBUG", "Source layout checked", { layout, served: patch ? "as one media box" : "as it is", ms: Date.now() - started, host: this.hostOf(stream.url) });
    if (layout !== "unknown") {
      if (this.layouts.size > 200) this.layouts.clear();
      this.layouts.set(key, { layout, at: Date.now() });
    }
    return layout;
  }

  /** Checked only where it matters, a browser about to be handed an MP4 as it is: a few header
   *  reads instead of the twenty seconds the browser would spend getting nowhere. True when it
   *  ruled direct play out. */
  private async checkLayout(session: Session, signal?: AbortSignal): Promise<boolean> {
    if (session.splitLayout !== undefined || native(session.capabilities) || !session.info) return false;
    if (this.directKind(session.stream, session.info) !== "mp4") return false;
    // A split file the proxy can serve as an ordinary one plays directly, at once.
    session.splitLayout = await this.sourceLayout(session.stream, signal) === "split"
      && !mp4Patches.get(this.inspectionKey(session.stream));
    return session.splitLayout;
  }

  private async loadInspection(stream: StreamItem, signal?: AbortSignal) {
    // Before the probe: ffprobe opening a split MP4 walks every media box, a request each.
    if (DIRECT_MP4.has(this.extension(stream))) await this.sourceLayout(stream, signal);
    const info = await this.probeSource(stream, signal);
    // Only a source that was still wanted when the probe finished is worth logging or remembering.
    signal?.throwIfAborted();
    log(info ? "INFO" : "WARN", info ? "Source inspected" : "Source could not be inspected (ffprobe found nothing usable)", {
      video: info?.video?.codec, duration: info?.duration ? Math.round(info.duration) : undefined,
      profile: info?.video?.profile, pixelFormat: info?.video?.pixelFormat,
      size: info?.video?.width && info.video.height ? `${info.video.width}x${info.video.height}` : undefined,
      dolbyVisionProfile: info?.video?.dolbyVisionProfile,
      dolbyVisionEnhancementLayer: info?.video?.dolbyVisionEnhancementLayer,
      audio: info?.audioTracks.map((track) => `${track.codec}/${track.language ?? "?"}${track.title ? `/${track.title}` : ""}`),
      subtitles: info?.subtitleTracks.map((track) => `${track.codec}/${track.language ?? "?"}${track.title ? `/${track.title}` : ""}`),
    });
    if (this.inspected.size > 200) this.inspected.clear();
    if (info?.video) this.inspected.set(this.inspectionKey(stream), { info, at: Date.now() });
    return info;
  }

  private async probeSource(stream: StreamItem, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const key = this.inspectionKey(stream);
    this.slowLinks.delete(key);
    const { state, retryAt }: SourceAnswer = (this.readyLinks.get(key) ?? 0) > Date.now()
      ? { state: "ready" } : await askSource(stream, REACHABILITY_TIMEOUT_MS, signal);
    // Of a slow one the wait says more.
    if (state !== "slow") this.fileAsked(stream, { state });
    if (state !== "ready") {
      if (this.slowLinks.size > 200) this.slowLinks.clear();
      if (state === "slow") this.slowLinks.set(key, retryAt ?? 0);
      log("INFO", "Source unreachable, ffprobe was skipped", { host: this.hostOf(stream.url), state });
      return undefined;
    }
    signal?.throwIfAborted();
    return probe(this.localUrl(this.proxyPath(stream)), signal);
  }

  private fileAsked(stream: StreamItem, answer: SourceAnswer) {
    const came = fileCame(answer);
    if (came !== undefined) this.onFileAsked?.(stream, came);
  }

  private hostOf(url?: string) { try { return url ? new URL(url).hostname : undefined; } catch { return undefined; } }

  async start(
    stream: StreamItem,
    capabilities: ClientCapabilities = {},
    options: PlaybackOptions = {},
    signal?: AbortSignal,
    accountUserId?: string,
  ): Promise<PlaybackDescriptor> {
    signal?.throwIfAborted();
    if (!stream.url) throw new AppError("This source has no direct address to play.", "err.noPlayableAddress");
    const id = crypto.randomUUID();
    const source = this.proxyPath(stream);
    // Through inspect(), so the source list and the player never disagree about what the file holds.
    // Direct play needs nothing from the FFmpeg capability probe; a conversion waits for it in spawnAt.
    const looked = await this.inspectPatiently(stream, signal);
    // Converting a file nobody could open would only make the viewer wait longer.
    if (looked.lost) throw new Error(SOURCE_UNREACHABLE);
    const info = withUnderstoodSound(withListedSound(looked.info, stream), options.understoodSounds);
    signal?.throwIfAborted();
    const audioTracks = info?.audioTracks ?? [];
    const subtitleTracks = info?.subtitleTracks ?? [];

    const audioTrack = options.audioTrack ?? Math.max(0, pickByLanguage(audioTracks, options.audioLanguage, options.secondAudioLanguage ?? "en"));
    const subtitleTrack = options.subtitleTrack !== undefined
      ? options.subtitleTrack
      : preferredSubtitleTrack(subtitleTracks, {
        preferred: options.subtitleLanguage,
        second: options.secondSubtitleLanguage,
        spoken: audioTracks[audioTrack]?.language,
        understood: options.subtitleForced === false ? undefined : options.audioLanguage,
        said: audioTracks[audioTrack]?.said && !(options.subtitleAsked && native(capabilities) && !options.subtitleForced),
        addonLanguages: options.addonSubtitleLanguages,
      });

    const requestedQuality = options.quality != null && QUALITY_BITRATE[options.quality] ? options.quality : null;
    const requestedLimit = options.limit !== undefined && QUALITY_BITRATE[options.limit] ? options.limit : undefined;
    let limit: number | null = null;
    if (requestedLimit !== undefined) {
      await this.capabilitiesReady();
      signal?.throwIfAborted();
      const conversion = this.conversionState();
      if (conversion === "hardware" || conversion === "software") limit = requestedLimit;
      else log("INFO", "Away quality limit not applied", { id, limit: requestedLimit, state: conversion });
    }
    const quality = effectiveQuality(requestedQuality, limit);
    const session: Session = {
      id, stream, capabilities, info, mode: "direct", generation: 0, offset: 0, hardware: false,
      audioTrack, subtitleTrack, requestedQuality, limit, quality,
      startedAt: Date.now(), lastAccess: Date.now(), operations: new SerialOperations(), stopped: false, claimed: false, suspendedMs: 0,
      accountUserId, copyKey: options.copyKey, texts: offeredFrom(options.texts, subtitleTracks), ordinaryPicture: options.ordinaryPicture === true,
    };
    if (isHdr(info?.video) && capabilities.wholeList) { await this.capabilitiesReady(); signal?.throwIfAborted(); }
    this.sessions.set(id, session);
    options.onSession?.(id);
    const summary = {
      video: info?.video?.codec, audio: info?.audio?.codec, audioTracks: audioTracks.length, subtitleTracks: subtitleTracks.length,
      dolbyVisionEnhancementLayer: info?.video?.dolbyVisionEnhancementLayer,
    };
    // The request that created a session can close while its conversion is still opening the
    // source. Cancelling then stops the session; the listener is temporary, because once start()
    // has answered the session belongs to the player, not to the response that asked for it.
    let stopping: Promise<void> | undefined;
    let reason = "";
    const abort = () => { stopping ??= this.stop(id, "failed").catch(() => undefined); };
    signal?.addEventListener("abort", abort, { once: true });
    try {
      if (signal?.aborted) signal.throwIfAborted();
      // Audio and quality decide conversion. Embedded subtitles ride as a sidecar unless the
      // client renders them itself: muxing WebVTT into fMP4 HLS makes the muxer die with
      // "timescale not set".
      let direct = this.directAllowed(session);
      if (direct.ok && !direct.engine && await this.checkLayout(session, signal)) direct = this.directAllowed(session);
      reason = direct.reason;
      // A place past the end was reached in a longer version; the last seconds of this one would only count it as seen.
      const wanted = info?.duration && (options.startTime ?? 0) >= info.duration ? 0 : options.startTime ?? 0;
      if (direct.ok) {
        signal?.throwIfAborted();
        session.engine = direct.engine;
        if (subtitleTrack !== null && !this.clientRendersSubtitle(session)) this.extractSidecar(session, wanted);
        log("INFO", "Direct play from source", { id, engine: direct.engine, reason: direct.reason, away: options.away === true, limit: session.limit, ...summary });
        return this.describe(session, source);
      }

      this.reserveConversion(session);
      // Only where a copy would come: the file itself may still play as it is.
      if (this.copyWasRefused(options.copyKey)) session.copyRejected = true;
      const plan = this.plan(session);
      session.mode = plan.copyVideo ? "remux" : "transcode";
      const limit = info?.duration ? Math.max(0, info.duration - 2) : Number.POSITIVE_INFINITY;
      const startTime = Math.max(0, Math.min(wanted, limit));
      session.whole = await this.planWhole(session, startTime);
      const url = await this.spawnAt(session, startTime);
      signal?.throwIfAborted();
      if (subtitleTrack !== null) this.extractSidecar(session);
      log("INFO", "Conversion started", {
        id, mode: session.mode, reason, hardware: session.hardware,
        copyVideo: plan.copyVideo, copyAudio: this.audioCopied(session, startTime),
        audioTrack, subtitleTrack, quality: session.quality, away: options.away === true, limit: session.limit,
        whole: session.whole !== undefined, startTime: Math.round(startTime), ...summary,
      });
      return this.describe(session, url);
    } catch (error) {
      if (!signal?.aborted) log("ERROR", "Playback could not be started", { id, mode: session.mode, plan: reason, error });
      // Wait for the stop the abort already started, so nothing is left running behind the throw.
      await (stopping ?? this.stop(id, "failed"));
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  /** A seek outside the part already produced: FFmpeg restarts from the new position and the client shifts its timeline. */
  async seek(id: string, time: number, channelCap?: number | null) {
    const session = this.require(id);
    session.pausedSince = undefined;
    return session.operations.run(() => {
      const restore = this.takeChannelCap(session, channelCap);
      return this.restart(session, time, "Playback seek", true, restore);
    });
  }

  /** A re-planning operation carries the client's channel cap as it stands when the request was
   *  sent, so the plan never depends on an earlier request having arrived first. Returns the
   *  rollback for a failed restart. */
  private takeChannelCap(session: Session, channelCap: number | null | undefined): (() => void) | undefined {
    if (channelCap === undefined) return undefined;
    const before = session.capabilities.maxAudioChannels;
    if (channelCap === null) delete session.capabilities.maxAudioChannels;
    else session.capabilities.maxAudioChannels = channelCap;
    return () => {
      if (before === undefined) delete session.capabilities.maxAudioChannels;
      else session.capabilities.maxAudioChannels = before;
    };
  }

  status(id: string): PlaybackStatus {
    const session = this.require(id);
    const acceleration = this.hasAcceleration();
    if (session.mode === "direct") return { generation: session.generation, conversion: "direct", acceleration };
    const ending = session.ending?.generation === session.generation ? session.ending : undefined;
    const fetched = session.ledger?.generations.get(session.generation)?.fetchedSeconds;
    if (!ending) return { generation: session.generation, conversion: "running", acceleration, ...(fetched === undefined ? {} : { fetched }), ...(this.tooHeavy(session) ? { tooHeavy: true } : {}) };
    if (ending.failed) return { generation: session.generation, conversion: "failed", reached: ending.reached, acceleration };
    if (!ending.short) return { generation: session.generation, conversion: "complete", acceleration, ...(fetched === undefined ? {} : { fetched }) };
    return { generation: session.generation, conversion: "short", reached: ending.reached, acceleration };
  }

  /** Four fifths of the processor time of a 4K HEVC conversion goes into reading the picture, and that
   *  stays the same at 1080p or 720p. Only a graphics card that reads it too changes that. */
  private tooHeavy(session: Session): boolean {
    const video = session.info?.video;
    if (session.mode !== "transcode" || !isHeavySource(video) || !largePicture(video)) return false;
    const accel = session.hardware ? this.accelerator() : null;
    if (accel === "videotoolbox" || (accel === "mediafoundation" && this.mediafoundationHardware) || (accel === "vaapi" && this.vaapiScaling)) return false;
    return this.pace(session.id)?.likelyCause === "ffmpeg";
  }

  private refusedCopies = new Map<string, number>();

  private copyWasRefused(key: string | undefined): boolean {
    return key !== undefined && Date.now() - (this.refusedCopies.get(key) ?? -Infinity) < REFUSED_COPY_MS;
  }

  private rememberRefusedCopy(session: Session, time: number): void {
    if (!session.copyKey || session.mode !== "remux" || Math.abs(time - session.offset) > REFUSED_AT_START_S) return;
    this.refusedCopies.delete(session.copyKey);
    this.refusedCopies.set(session.copyKey, Date.now());
    if (this.refusedCopies.size > REFUSED_COPIES) this.refusedCopies.delete(this.refusedCopies.keys().next().value!);
  }

  private hasAcceleration(): boolean {
    return Boolean(this.vaapiDevice || this.nvenc || this.videotoolbox || this.mediafoundation);
  }

  private hasHardwareEncoder(): boolean {
    return Boolean(this.vaapiDevice || this.nvenc || this.videotoolbox || (this.mediafoundation && this.mediafoundationHardware));
  }


  /** The browser refused what the server sent. Repeating it is pointless: the copy is dropped
   * and the session starts again as a real transcode. */
  async escalate(id: string, time: number, stalled = false, channelCap?: number | null, playing: { audio?: number; subtitle?: number | null } = {}) {
    const session = this.require(id);
    session.pausedSince = undefined;
    return session.operations.run(() => {
      const restoreCap = this.takeChannelCap(session, channelCap);
      // A client that played the file itself may have changed its tracks without a word.
      const { audioTrack, subtitleTrack } = session;
      if (playing.audio !== undefined) session.audioTrack = Math.max(0, playing.audio);
      if (playing.subtitle !== undefined) session.subtitleTrack = playing.subtitle;
      const restore = () => {
        restoreCap?.();
        session.audioTrack = audioTrack;
        session.subtitleTrack = subtitleTrack;
      };
      // A direct start that never loaded says nothing against the codecs: the file is copied into
      // a stream the browser can take, and only a refusal of that copy costs a transcode.
      if (stalled && session.mode === "direct" && !session.copyRejected) {
        if (session.engine) session.engineRefused = true;
        return this.restart(session, time, "Direct play never started, converting instead", false, restore);
      }
      const first = !session.copyRejected;
      if (first) this.rememberRefusedCopy(session, time);
      session.copyRejected = true;
      return this.restart(session, time, first ? "Copy refused by the client, transcoding instead" : "Playback restarted after another decode error", false, restore);
    });
  }

  /** Switching a track or the quality means new mappings or filters, so a restart from the current position. */
  async track(id: string, changes: { audio?: number; subtitle?: number | null; quality?: number | null; time?: number; maxAudioChannels?: number | null; note?: boolean }) {
    const session = this.require(id);
    session.pausedSince = undefined;
    return session.operations.run(async () => {
      this.assertActive(session);
      const before = {
        audioTrack: session.audioTrack,
        subtitleTrack: session.subtitleTrack,
        requestedQuality: session.requestedQuality,
        limit: session.limit,
        quality: session.quality,
        maxAudioChannels: session.capabilities.maxAudioChannels,
      };
      // A new channel cap needs a restart only when what plays now breaks it; a stereo conversion
      // or a file within it keeps playing, so a sound switch turned on never interrupts it.
      const requestedLimit = changes.maxAudioChannels;
      const limitForcesRestart = requestedLimit !== undefined && requestedLimit !== null
        && requestedLimit !== before.maxAudioChannels && !this.outputWithinChannels(session, requestedLimit);
      // A note only tells of a cap the stream playing already meets. One it breaks is not taken:
      // the note never restarts anything, so the server and the player keep the same stream, and
      // the cap comes with the next request that restarts it anyway.
      if (changes.note && changes.audio === undefined && changes.quality === undefined && changes.subtitle === undefined && limitForcesRestart) {
        log("INFO", "Channel limit not taken, the stream playing breaks it", { id, maxAudioChannels: requestedLimit });
        return this.describe(session, this.currentUrl(session));
      }
      // A looser cap cannot change a conversion that keeps running: its audio was planned under the
      // old one, and the descriptor is derived from the session's capabilities. So the old cap stays
      // until the next restart re-plans it, and the answer describes what really plays.
      const relaxes = requestedLimit !== undefined && before.maxAudioChannels !== undefined
        && (requestedLimit === null || requestedLimit > before.maxAudioChannels);
      const holdCap = () => {
        if (relaxes && session.mode !== "direct") session.capabilities.maxAudioChannels = before.maxAudioChannels;
      };
      const restore = () => {
        session.audioTrack = before.audioTrack;
        session.subtitleTrack = before.subtitleTrack;
        session.requestedQuality = before.requestedQuality;
        session.limit = before.limit;
        session.quality = before.quality;
        if (before.maxAudioChannels === undefined) delete session.capabilities.maxAudioChannels;
        else session.capabilities.maxAudioChannels = before.maxAudioChannels;
      };
      try {
        if (changes.audio !== undefined) session.audioTrack = Math.max(0, changes.audio);
        if (changes.subtitle !== undefined) session.subtitleTrack = changes.subtitle;
        if (changes.quality !== undefined) {
          session.requestedQuality = changes.quality != null && QUALITY_BITRATE[changes.quality] ? changes.quality : null;
          session.quality = effectiveQuality(session.requestedQuality, session.limit);
        }
        if (changes.maxAudioChannels === null) delete session.capabilities.maxAudioChannels;
        else if (changes.maxAudioChannels !== undefined) session.capabilities.maxAudioChannels = changes.maxAudioChannels;
        // A native direct session plays the new track as it is: no restart while the container and
        // the new codec are still among those the client declared.
        const other = session.mode === "direct" && (native(session.capabilities) || session.engine) && changes.quality === undefined
          && (changes.audio !== undefined || changes.subtitle !== undefined) ? this.directAllowed(session) : undefined;
        if (other?.ok) {
          // The second engine keeps the film also for a sound the usual player could take.
          session.engine ||= other.engine;
          if (session.subtitleTrack !== null && !this.clientRendersSubtitle(session)) this.extractSidecar(session, changes.time ?? 0);
          else await this.sidecars.stop(id);
          log("INFO", "Direct play track switched", { id, audioTrack: session.audioTrack, subtitleTrack: session.subtitleTrack });
          return this.describe(session, this.proxyPath(session.stream));
        }
        // Subtitles never ride in the conversion, they are read beside it. Restarting FFmpeg
        // for them would interrupt the picture and ask the source for another connection --
        // which is the one thing these hosts tend to refuse.
        if (changes.audio === undefined && changes.quality === undefined && changes.subtitle === undefined && !limitForcesRestart) {
          holdCap();
          log("INFO", "Channel limit noted", { id, maxAudioChannels: session.capabilities.maxAudioChannels });
          return this.describe(session, this.currentUrl(session));
        }
        if (changes.subtitle !== undefined && changes.audio === undefined && changes.quality === undefined && !limitForcesRestart) {
          holdCap();
          if (session.subtitleTrack !== null && !this.clientRendersSubtitle(session)) {
            this.extractSidecar(session, session.mode === "direct" ? changes.time ?? 0 : session.offset);
          }
          else await this.sidecars.stop(id);
          log("INFO", "Subtitle track switched", { id, subtitleTrack: session.subtitleTrack, offset: Math.round(session.offset) });
          return this.describe(session, this.currentUrl(session));
        }
        // Going back to the original may satisfy the conditions for direct play again.
        let direct = this.directAllowed(session);
        if (direct.ok && !direct.engine && await this.checkLayout(session)) direct = this.directAllowed(session);
        if (direct.ok) {
          session.engine = direct.engine;
          session.pendingKill = this.kill(session);
          // Late questions about the whole film are still answered from it.
          if (session.whole && session.directory) this.retire(session, session.directory, session.generation, session.process, session.whole);
          session.mode = "direct"; session.offset = 0; session.whole = undefined;
          this.releaseConversion(session);
          if (session.subtitleTrack !== null && !this.clientRendersSubtitle(session)) this.extractSidecar(session, changes.time ?? 0);
          else await this.sidecars.stop(id);
          log("INFO", "Back to direct play", { id });
          return this.describe(session, this.proxyPath(session.stream));
        }
        return await this.restart(session, changes.time ?? session.offset, "Track or quality switched", false, restore);
      } catch (error) {
        if (!session.stopped) restore();
        throw error;
      }
    });
  }

  private async restart(session: Session, time: number, message: string, restoreSeek = false, restoreOnFailure?: () => void, sameList = false) {
    const previous = session.process;
    session.leaving = previous;
    session.restarting = (session.restarting ?? 0) + 1;
    // The run of a whole film may have no brake but this one. What it has made is enough until the next one is there.
    if (!session.whole) this.resume(session);
    try { return await this.restartConversion(session, time, message, restoreSeek, restoreOnFailure, sameList); }
    catch (error) {
      if (!session.stopped) restoreOnFailure?.();
      // A direct film restored after a failed conversion carries offset 0 while the element plays
      // on at the position asked for: its reader is placed there, so the one already running for
      // that stretch is kept rather than replaced.
      if (!session.stopped && session.subtitleTrack !== null) this.extractSidecar(session, session.mode === "direct" ? time : session.offset);
      throw error;
    } finally {
      session.fallback = undefined;
      if (session.stopped) await this.killChild(previous);
      session.restarting = Math.max(0, (session.restarting ?? 1) - 1);
      this.evaluateLead(session);
    }
  }

  private async restartConversion(session: Session, time: number, message: string, restoreSeek = false, restoreOnFailure?: () => void, sameList = false) {
    this.assertActive(session);
    const id = session.id;
    const requestedAt = Date.now();
    const limit = session.info?.duration ? Math.max(0, session.info.duration - 2) : Number.POSITIVE_INFINITY;
    const target = Math.max(0, Math.min(time, limit));
    // The source usually allows one connection at a time, so the subtitle reader lets
    // go of it before the conversion asks for its own.
    await this.sidecars.release(id);
    this.assertActive(session);
    // What is playing is worth more than the seek: the film keeps running while the new position
    // is opened, so a source that refuses the connection costs the viewer a jump, not the film.
    const playingMonitor = this.monitors.get(id);
    const playing = { process: session.process, generation: session.generation, directory: session.directory, offset: session.offset, streamStart: session.streamStart, mode: session.mode, retired: session.retired, hardware: session.hardware, error: session.error, ending: session.ending, whole: session.whole };
    session.suspendedSince = undefined;
    if (playing.directory) session.fallback = { generation: playing.generation, directory: playing.directory, whole: playing.whole };
    if (session.mode === "direct") session.mode = this.plan(session).copyVideo ? "remux" : "transcode";
    if (!sameList) session.whole = await this.planWhole(session, target);
    this.assertActive(session);
    session.offset = target;
    let url: string;
    try { url = await this.spawnAt(session, target); }
    catch (error) {
      this.assertActive(session);
      log("WARN", "Conversion restart failed, trying once more", { id, offset: Math.round(target), reason: error instanceof Error ? error.message : String(error) });
      await sleep(1000);
      this.assertActive(session);
      try { url = await this.spawnAt(session, target); }
      catch (again) {
        if (await this.usableFallback(playing)) {
          Object.assign(session, playing);
          session.suspendedSince = playing.process && mediaChildSuspended(playing.process) ? Date.now() : undefined;
          if (playingMonitor) this.monitors.set(id, playingMonitor);
          else this.monitors.delete(id);
          this.evaluateLead(session);
          log("WARN", "The new position could not be opened, the film carries on where it was", { id, wanted: Math.round(target), playing: Math.round(playing.offset) });
          if (restoreSeek && !session.stopped) {
            // The playing generation is back, so is what it was planned under (the seek's channel
            // cap): the answer must describe the audio FFmpeg really writes.
            restoreOnFailure?.();
            if (session.subtitleTrack !== null) this.extractSidecar(session);
            return { ...this.describe(session, this.currentUrl(session)), seekRestored: true };
          }
        } else if (playing.mode === "direct" && !session.stopped) {
          // Direct playback needs no process to fall back on: the file is still there. Its state
          // comes back whole, so the descriptor still names the stream the player keeps; the
          // generation sequence stays advanced, so the failed number is never reused.
          Object.assign(session, playing);
          this.releaseConversion(session);
          if (session.ledger) session.ledger.mode = "direct";
          if (playingMonitor) this.monitors.set(id, playingMonitor);
          else this.monitors.delete(id);
          log("WARN", "The conversion could not be started, the film carries on as it played", { id, wanted: Math.round(target) });
        }
        throw again;
      }
    }
    // Only now is there something to play instead of it.
    if (playing.directory) this.retire(session, playing.directory, playing.generation, playing.process, playing.whole);
    session.pendingKill = this.killChild(playing.process);
    if (session.subtitleTrack !== null) this.extractSidecar(session);
    // Whether the restart ended up on the GPU is worth knowing: a transcode that says
    // nothing looks the same in the log as one that quietly fell back to the processor.
    log("INFO", message, { id, offset: Math.round(target), mode: session.mode, hardware: session.hardware, audioTrack: session.audioTrack, subtitleTrack: session.subtitleTrack, ms: Date.now() - requestedAt });
    return this.describe(session, url);
  }

  private async usableFallback(playing: Pick<Session, "process" | "directory">): Promise<boolean> {
    if (!playing.process || !playing.directory) return false;
    if (playing.process.exitCode === null && playing.process.signalCode === null) return true;
    if (playing.process.exitCode !== 0 || playing.process.signalCode !== null) return false;
    try {
      await stat(path.join(playing.directory, "master.m3u8"));
      return true;
    } catch {
      return false;
    }
  }

  async preview(id: string, time: number, signal: AbortSignal) {
    const session = this.playing(id);
    if (!session || !Number.isFinite(time) || time < 0) return undefined;
    // Each preview opens the file afresh, several connections at a time while the pointer moves:
    // a remote host that counts them stops answering, and the film it is playing stops with it.
    if (!session.stream.url?.startsWith("file://")) return undefined;
    const at = Math.min(time, Math.max(0, (session.info?.duration ?? time + 1) - 0.1));
    return this.previews.frame(id, this.localUrl(this.proxyPath(session.stream)), at, signal);
  }

  syncSource(id: string): {
    url: string;
    library: boolean;
    libraryKey?: string;
    duration?: number;
    audioTracks: Track[];
  } | undefined {
    const session = this.playing(id);
    if (!session) return undefined;
    const library = session.stream.url?.startsWith("file://") ?? false;
    return {
      url: this.localUrl(this.proxyPath(session.stream)),
      library,
      ...(library ? { libraryKey: session.stream.url!.slice(7) } : {}),
      ...(session.info?.duration === undefined ? {} : { duration: session.info.duration }),
      audioTracks: session.info?.audioTracks ?? [],
    };
  }

  /** Names a sound the file says nothing about, or takes the name back; undefined when it was never the viewer's to name. */
  understand(id: string, audioTrack: number, understood: boolean): Track[] | undefined {
    const session = this.playing(id);
    const track = session?.info?.audioTracks[audioTrack];
    if (!session?.info || !track || track.language) return undefined;
    const { said: _said, ...plain } = track;
    const audioTracks = session.info.audioTracks.map((one, index) =>
      index === audioTrack ? { ...plain, ...(understood ? { said: true as const } : {}) } : one);
    session.info = { ...session.info, audioTracks };
    return audioTracks;
  }

  conversionStarting(): boolean {
    return [...this.sessions.values()].some((session) => !session.stopped && session.conversionStarting === true);
  }

  onStopped(id: string, listener: () => void): () => void {
    const listeners = this.stopListeners.get(id) ?? new Set<() => void>();
    listeners.add(listener);
    this.stopListeners.set(id, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.stopListeners.delete(id);
    };
  }

  touch(id: string) {
    const session = this.sessions.get(id);
    if (session) { session.lastAccess = Date.now(); session.claimed = true; }
  }

  /** The player itself asked for something -- a segment, a ping, a seek. FFmpeg reading the
   *  source does not count: an abandoned session reads on quite happily. */
  attended(id: string) {
    const session = this.sessions.get(id);
    if (session) { session.clientAt = Date.now(); session.lastAccess = Date.now(); session.claimed = true; }
  }

  ping(id: string, paused: boolean | undefined): void {
    const session = this.sessions.get(id);
    if (!session) return;
    if (paused === true) session.pausedSince ??= Date.now();
    else if (paused === false) session.pausedSince = undefined;
  }

  async stop(id: string, reason: StopReason = "closed") {
    this.previews.stop(id);
    const session = this.sessions.get(id);
    if (!session) return;
    log("DEBUG", "Playback session stopped", { id, mode: session.mode, generation: session.generation, position: Math.round(session.offset) });
    session.stopped = true;
    this.resume(session);
    this.sessions.delete(id);
    const listeners = this.stopListeners.get(id);
    this.stopListeners.delete(id);
    for (const listener of listeners ?? []) {
      try { listener(); } catch (error) { log("WARN", "A playback stop listener failed", { id, error }); }
    }
    // The account's conversion is over once its process is gone, not when it was told to end.
    try {
      await Promise.all([this.sidecars.stop(id, true), this.kill(session)]);
      this.onStop(id);
      await session.operations.wait();
      await this.kill(session);
    } finally { this.releaseConversion(session); }
    await this.settleLedger(session);
    if (session.ledger) {
      const generations = [...session.ledger.generations.values()];
      session.ledger.mode = session.mode;
      const producedSeconds = Math.round(generations.reduce((sum, entry) => sum + (entry.producedSeconds ?? 0), 0));
      const fetchedSeconds = Math.round(generations.reduce((sum, entry) => sum + (entry.fetchedSeconds ?? 0), 0));
      log("INFO", "Conversion summary", {
        id,
        mode: session.mode,
        generations: generations.length,
        producedSeconds,
        fetchedSeconds,
        unfetchedSeconds: Math.max(0, producedSeconds - fetchedSeconds),
        bytesWritten: Math.round(generations.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0)),
        suspendedSeconds: Math.round((session.suspendedMs ?? 0) / 1000),
        ended: reason,
      });
    }
    await this.purgeNow(path.join(this.root, id));
  }

  /** What is playing right now, for the statistics. The bytes are not here: they are counted
   * where they flow, in the proxy, and joined to the session by its id. */
  active(now = Date.now()): ActiveSession[] {
    return [...this.sessions.values()].map((session) => ({
      id: session.id,
      stream: session.stream,
      mode: session.mode,
      hardware: session.hardware,
      quality: session.quality,
      duration: session.info?.duration,
      startedAt: new Date(session.startedAt).toISOString(),
      idleSeconds: Math.round((now - session.lastAccess) / 1000),
    }));
  }

  /** Overview for diagnostics: what the server can do and what is running right now. */
  diagnostics() {
    return {
      capabilities: this.capabilityState,
      ffmpeg: { version: this.ffmpegVersion, initialBurst: this.initialBurst, softwareEncoder: this.softwareEncoder },
      vaapi: { device: this.vaapiDevice, scaling: this.vaapiScaling, bitrate: this.vaapiBitrate, failures: this.vaapiFailures },
      nvenc: { available: this.nvenc, failures: this.nvencFailures },
      videotoolbox: { available: this.videotoolbox, constantQuality: this.videotoolboxQuality, failures: this.videotoolboxFailures },
      mediafoundation: { available: this.mediafoundation, hardware: this.mediafoundationHardware, constantQuality: this.mediafoundationQuality, failures: this.mediafoundationFailures },
      sessions: [...this.sessions.values()].map((session) => ({
        id: session.id, mode: session.mode, hardware: session.hardware, generation: session.generation,
        title: sourceTitle(session.stream) || undefined,
        video: session.info?.video?.codec, audio: session.info?.audio?.codec,
        audioTrack: session.audioTrack, subtitleTrack: session.subtitleTrack, quality: session.quality,
        offset: Math.round(session.offset), idleSeconds: Math.round((Date.now() - session.lastAccess) / 1000),
      })),
    };
  }

  directory(id: string, generation: string) {
    const session = this.playing(id);
    if (!session) return undefined;
    const retired = session.retired;
    const fallback = session.fallback;
    const directory = fallback && String(fallback.whole?.generation ?? fallback.generation) === generation && !(fallback.whole && fallback.whole === session.whole) ? fallback.directory
      : String(session.whole?.generation ?? session.generation) === generation ? session.directory
      : retired && String(retired.whole?.generation ?? retired.generation) === generation && retired.until > Date.now() ? retired.directory
      : undefined;
    if (!directory) return undefined;
    session.claimed = true;
    session.lastAccess = Date.now();
    return directory;
  }

  /** One file of a film told as a whole, or nothing when the address is of another stream. A piece not made yet is
   *  waited for, and the conversion is moved to it when it would not come there soon. Without a signal nobody waits:
   *  the question is only whether there is such a file. */
  async wholeFile(id: string, generation: string, file: string, address: (file: string) => string, signal?: AbortSignal): Promise<WholeFile | undefined> {
    const session = this.playing(id);
    const whole = [session?.whole, session?.fallback?.whole, session?.retired?.whole].find((one) => one && String(one.generation) === generation);
    if (!session || !whole || !this.directory(id, generation)) return undefined;
    if (file === "index-0.m3u8") return { type: "playlist", body: wholePlaylist(whole, address) };
    if (file === "init.mp4") return whole.header ? { type: "header", body: whole.header } : { type: "missing" };
    const piece = Number(/^piece-(\d{1,6})\.m4s$/.exec(file)?.[1] ?? -1);
    if (!signal) {
      const asked = piece < 0 ? Number(/^text-\d{1,3}-(\d{1,6})\.vtt$/.exec(file)?.[1] ?? -1) : piece;
      if (whole.cuts[asked] !== undefined) return { type: "untold" };
    }
    signal ??= AbortSignal.abort();
    if (whole.cuts[piece] !== undefined) {
      const made = await this.wholePiece(session, whole, piece, signal);
      if (made) whole.failures = 0;
      // What nobody waits for any more is no failure.
      else if (!signal.aborted && !session.stopped && session.whole === whole && (whole.broken || (whole.failures = (whole.failures ?? 0) + 1) >= PIECE_FAILURES)) {
        log("WARN", "The film cannot go on in this list, closing the session", { id, piece, at: Math.round(whole.cuts[piece]!) });
        void this.stop(id, "failed").catch(() => undefined);
      }
      return made ? { type: "piece", ...made } : { type: "missing" };
    }
    return session.texts && await wholeTextFile(file, session.texts, whole, address, (wanted) => this.textsWritten(session, whole, wanted, signal));
  }

  /** Where the run that is writing now has come to. "starting" while there is none yet, nothing once the film has another list. */
  private wholeRun(session: Session, whole: WholeFilm): { entry: GenerationLedger; run?: RunParts } | "starting" | undefined {
    const current = session.whole === whole ? session.generation : [session.fallback, session.retired].find((one) => one?.whole === whole)?.generation;
    if (current === undefined) return undefined;
    const entry = session.ledger?.generations.get(current);
    if (entry && !entry.shift && !session.restarting) return { entry };
    return entry?.shift ? { entry, run: entry.written?.() } : "starting";
  }

  private async wholePiece(session: Session, whole: WholeFilm, piece: number, signal: AbortSignal): Promise<{ files: string[]; shift: HeaderShift } | undefined> {
    const turn = ++whole.turn, asked = Date.now(), cut = whole.cuts[piece]!;
    const move: { state: "none" | "going" | "done" | "failed"; generation?: number } = { state: "none" };
    let newestSince: number | undefined, awaiting: GenerationLedger | undefined;
    const waitFor = (entry?: GenerationLedger) => {
      if (awaiting === entry) return;
      if (awaiting) awaiting.awaited = (awaiting.awaited ?? 1) - 1;
      if (entry) entry.awaited = (entry.awaited ?? 0) + 1;
      awaiting = entry;
    };
    whole.asking.add(turn);
    try {
      while (!signal.aborted && !session.stopped && !whole.broken && Date.now() - asked < PIECE_WAIT_MS) {
        const now = this.wholeRun(session, whole);
        if (!now || move.state === "failed") return undefined;
        if (now === "starting") { await sleep(PIECE_LOOK_MS); continue; }
        const { entry, run } = now;
        const files = pieceFiles(whole, piece, run);
        const far = this.pieceIsFar(session, whole, cut, entry, run, files);
        waitFor(!far && files === "later" ? entry : undefined);
        if (!far) {
          session.pausedSince = undefined;
          // A run seeks to the keyframe before its place, and counts from there.
          if (typeof files === "object") entry.fetchedSeconds = Math.max(entry.fetchedSeconds ?? 0, pieceEnd(whole, piece) - Math.min(run?.start ?? entry.offset, entry.offset));
          this.evaluateLead(session);
        }
        if (typeof files === "object") {
          entry.furthestSegment = Math.max(entry.furthestSegment, ...files.map((name) => Number(MEDIA_SEGMENT.exec(path.basename(name))?.[1] ?? -1)));
          return { files, shift: entry.shift! };
        }
        newestSince = turn === Math.max(...whole.asking) ? newestSince ?? Date.now() : undefined;
        if (far && session.whole === whole && !session.restarting) {
          // Another question took the conversion away again.
          if (move.state === "done" && move.generation !== session.generation) move.state = "none";
          // It was moved here already, and the film has nothing at this place.
          if (move.state === "done") return undefined;
          if (move.state === "none" && newestSince !== undefined && Date.now() - newestSince >= MOVE_SETTLES_MS) {
            move.state = "going";
            // Not waited for: a source that does not answer holds a move for longer than anybody asks.
            void this.moveWhole(session, whole, piece, turn, signal).then((done) => { Object.assign(move, { state: done ? "done" : "none", generation: session.generation }); }, (error) => {
              move.state = "failed";
              log("WARN", "The conversion could not be moved", { id: session.id, to: Math.round(cut), reason: error instanceof Error ? error.message : String(error) });
            });
          }
        }
        await sleep(PIECE_LOOK_MS);
      }
      return undefined;
    } finally {
      whole.asking.delete(turn);
      waitFor();
    }
  }

  /** Whether the run that is writing would come to a piece too late, or never. */
  private pieceIsFar(session: Session, whole: WholeFilm, cut: number, entry: GenerationLedger, run: RunParts | undefined, files: ReturnType<typeof pieceFiles>): boolean {
    if (typeof files === "object") return false;
    // Without a shift the run never came to its first picture.
    if (files === "never" || !entry.shift) return true;
    const child = session.process;
    if (session.whole === whole && !run?.ended && child && (child.exitCode !== null || child.signalCode !== null)) return true;
    const reach = session.mode === "remux" ? COMES_BY_ITSELF_S.copied : COMES_BY_ITSELF_S.converted;
    return cut < entry.offset - 0.1 || cut > (run?.end ?? entry.offset) + reach;
  }

  /** Whether it was moved; not when the question was overtaken meanwhile. */
  private moveWhole(session: Session, whole: WholeFilm, piece: number, turn: number, signal: AbortSignal): Promise<boolean> {
    return session.operations.run(async () => {
      if (signal.aborted || session.whole !== whole || turn !== Math.max(...whole.asking)) return false;
      await this.restart(session, whole.cuts[piece]!, "Playback moved", false, undefined, true);
      return true;
    });
  }

  /** Waits until the lines spoken in a piece are on the disk. Never moves the conversion: the picture does that. */
  private async textsWritten(session: Session, whole: WholeFilm, piece: number, signal: AbortSignal): Promise<string | undefined> {
    const asked = Date.now(), cut = whole.cuts[piece]!;
    // Lines shown sooner are spoken, and so read, later than the piece.
    const needed = pieceEnd(whole, piece) + Math.max(0, -(session.texts?.delay ?? 0)) + TEXTS_SETTLE_S;
    while (!signal.aborted && !session.stopped && Date.now() - asked <= PIECE_TEXTS_WAIT_MS) {
      const now = this.wholeRun(session, whole);
      if (!now) return undefined;
      if (now === "starting") { await sleep(PIECE_LOOK_MS); continue; }
      const { run, entry } = now;
      if (run && run.start <= cut + 0.2 && (run.ended ? typeof pieceFiles(whole, piece, run) === "object" : run.end >= needed)) return entry.directory;
      await sleep(PIECE_LOOK_MS);
    }
    return undefined;
  }

  /** One file of the subtitles that go with a run of the conversion. */
  async textFile(id: string, generation: string, file: string, address: (file: string) => string) {
    const session = this.playing(id);
    const entry = session?.ledger?.generations.get(Number(generation));
    const directory = this.directory(id, generation);
    if (!session?.texts || !entry || !directory) return undefined;
    return textFile(file, session.texts, { directory, offset: entry.offset, streamStart: entry.streamStart ?? entry.offset, bitrate: this.plan(session).copyVideo ? session.info?.bitrate : undefined }, this.hdrOf(session), address);
  }

  private hdrOf(session: Session): Hdr | undefined {
    const video = session.info?.video;
    const range = video?.transfer === "smpte2084" ? "PQ" : video?.transfer === "arib-std-b67" ? "HLG" : undefined;
    // A converted picture is never in HDR.
    if (!range || !this.plan(session).copyVideo) return undefined;
    return { range, width: video?.width || 3840, height: video?.height || 2160, frameRate: video?.frameRate ?? 24 };
  }

  /** Whether the picture carries the PQ curve. A conversion keeps the mark, so it holds for that too. */
  pqPicture(id: string): boolean {
    const session = this.playing(id);
    return session?.info?.video?.transfer === "smpte2084" && !this.ordinaryColors(session);
  }

  /** A television that refused the HDR picture refuses a converted one with its mark too. Only the app that hands
   *  films over to televisions gets this. */
  private ordinaryColors(session: Session, hardware = session.hardware === true): boolean {
    return this.mapsColors && session.capabilities.wholeList === true && !this.plan(session).copyVideo
      && isHdr(session.info?.video) && !(hardware && this.accelerator() === "vaapi" && this.vaapiScaling);
  }

  /** Whether an HDR film could be had as an ordinary picture. A GPU that keeps the pictures to itself does not change their colours. */
  private makesOrdinary(session: Session): boolean {
    return this.mapsColors && session.capabilities.wholeList === true && isHdr(session.info?.video)
      && ["hardware", "software"].includes(this.conversionState()) && !(this.accelerator() === "vaapi" && this.vaapiScaling);
  }

  fetched(id: string, generation: string, file: string): void {
    const index = Number(MEDIA_SEGMENT.exec(file)?.[1]);
    if (!Number.isInteger(index)) return;
    const session = this.sessions.get(id);
    const entry = session?.ledger?.generations.get(Number(generation));
    if (!session || !entry || index <= entry.furthestSegment) return;
    session.pausedSince = undefined;
    if (!this.leadCap(session).high) {
      entry.furthestSegment = index;
      return;
    }
    entry.fetchedRead = (entry.fetchedRead ?? Promise.resolve()).then(async () => {
      if (index <= entry.furthestSegment) return;
      const fetchedSeconds = await this.readFetchedPrefix(entry, index);
      if (fetchedSeconds === undefined) return;
      entry.furthestSegment = Math.max(entry.furthestSegment, index);
      entry.fetchedSeconds = fetchedSeconds;
      this.evaluateLead(session);
    }).catch(() => undefined);
  }

  waitingFor(id: string, absolute: number): void {
    if (!Number.isFinite(absolute) || absolute < 0) return;
    const session = this.playing(id);
    if (!session || !this.leadCap(session).high) return;
    const entry = session?.ledger?.generations.get(session.generation);
    if (!entry) return;
    const produced = this.monitors.get(session.id)?.progress.latest?.outTime ?? 0;
    entry.waitingFloor = {
      seconds: Math.min(Math.max(0, absolute - session.offset), produced + WAITING_AHEAD_S),
      until: Date.now() + WAITING_FOR_MS,
    };
    this.evaluateLead(session);
  }

  private async readFetchedPrefix(entry: GenerationLedger, index: number): Promise<number | undefined> {
    const prefix = entry.fetchedPrefix ??= { lines: 0, seconds: 0, through: -1 };
    if (index <= prefix.through) return prefix.seconds;
    const directory = entry.directory;
    if (!directory) return undefined;
    const playlist = await readFile(path.join(directory, "index-0.m3u8"), "utf8");
    const lines = playlist.split(/\r?\n/);
    for (; prefix.lines < lines.length; prefix.lines += 1) {
      const line = lines[prefix.lines]!.trim();
      const extinf = /^#EXTINF:([0-9]+(?:\.[0-9]+)?)/.exec(line);
      if (extinf) {
        prefix.duration = Number(extinf[1]);
        continue;
      }
      const segment = MEDIA_SEGMENT.exec(line);
      if (!segment) continue;
      const segmentIndex = Number(segment[1]);
      if (!Number.isInteger(segmentIndex)) continue;
      prefix.seconds += prefix.duration ?? 0;
      prefix.duration = undefined;
      prefix.through = Math.max(prefix.through, segmentIndex);
      if (segmentIndex >= index) {
        prefix.lines += 1;
        return prefix.seconds;
      }
    }
    return prefix.through >= index ? prefix.seconds : undefined;
  }

  /** FFmpeg brakes by the slowest stream it reads, and a few lines of subtitles in a whole film are slower than any:
   *  it would copy the film at once. In a whole film somebody may wait for a piece while FFmpeg brakes. So such a run
   *  always has a cap, and from its first second. */
  private runsAway(session: Session): boolean {
    return process.platform !== "win32" && (session.whole !== undefined || textOutputs(session.texts, "").length > 0);
  }

  private leadCap(session: Session): { high: number; low: number } {
    if (this.leadCapHigh || !this.runsAway(session)) return { high: this.leadCapHigh, low: this.leadCapLow };
    return { high: TEXTS_LEAD_S, low: TEXTS_LEAD_S };
  }

  /** How far ahead a run may be by now. One without FFmpeg's own brake is let on as fast as that brake would. */
  private allowedLead(session: Session, entry: GenerationLedger, cap: number): number {
    const rate = Number(readRate(this.plan(session).copyVideo));
    return entry.startedAt !== undefined && this.runsAway(session) && rate > 0
      ? Math.min(cap, TEXTS_BURST_S + Math.max(0, rate - 1) * (Date.now() - entry.startedAt) / 1000) : cap;
  }

  /** The list of a whole film is finished from the start, so its conversion can simply stop until it is needed. */
  private paceWhole(session: Session, child: ChildProcess, entry: GenerationLedger, cap: number) {
    const made = this.monitors.get(session.id)?.progress.latest?.outTime;
    if (made === undefined) return;
    const high = this.allowedLead(session, entry, cap);
    // A piece reaches the disk only whole, so the one somebody waits for may need more than the cap lets through.
    const ahead = entry.awaited ? 0 : made - (entry.fetchedSeconds ?? 0);
    if (mediaChildSuspended(child) && session.suspendedSince !== undefined) {
      if (ahead < (high < cap ? high : cap * 0.6)) this.resume(session);
    } else if (ahead > high && suspendMediaChild(child)) {
      session.suspendedSince = Date.now();
      this.monitors.get(session.id)?.suspend();
    }
  }

  /** A stream with subtitles must never stand still: Apple's player then stops asking for more, also while paused.
   *  Past the cap it is let go on a piece at a time, as fast as the film plays. */
  private paceTexts(session: Session, child: ChildProcess, entry: GenerationLedger, cap: number) {
    const made = this.monitors.get(session.id)?.progress.latest?.outTime;
    if (made === undefined) return;
    const now = Date.now();
    if (!entry.grown || made > entry.grown.made) entry.grown = { made, at: now };
    const high = this.allowedLead(session, entry, cap);
    const fetched = Math.max(entry.fetchedSeconds ?? 0, entry.waitingFloor?.seconds ?? 0);
    const held = mediaChildSuspended(child) && session.suspendedSince !== undefined;
    const ahead = made - fetched > high;
    if (held) {
      if (ahead && now - entry.grown.at < (entry.target ?? 2) * 1000 * LIST_STANDS) return;
      entry.letGoAt = made;
      this.resume(session);
    } else if (ahead && (entry.letGoAt === undefined || made > entry.letGoAt) && suspendMediaChild(child)) {
      session.suspendedSince = now;
      this.monitors.get(session.id)?.suspend();
    }
  }

  private evaluateLead(session: Session) {
    const cap = this.leadCap(session);
    const child = session.process;
    const entry = session.ledger?.generations.get(session.generation);
    const produced = this.monitors.get(session.id)?.progress.latest?.outTime;
    if (entry?.waitingFloor && (entry.waitingFloor.until <= Date.now()
      || (entry.fetchedSeconds ?? 0) >= entry.waitingFloor.seconds)) entry.waitingFloor = undefined;
    if (cap.high && (session.whole || session.texts?.offers.length) && child && entry && !session.stopped && child.exitCode === null && child.signalCode === null
      && !(session.restarting && child === session.leaving)) {
      return session.whole ? this.paceWhole(session, child, entry, cap.high) : this.paceTexts(session, child, entry, cap.high);
    }
    const floor = entry?.waitingFloor?.seconds;
    const fetched = entry?.fetchedSeconds === undefined ? floor
      : floor === undefined ? entry.fetchedSeconds
        : Math.max(entry.fetchedSeconds, floor);
    const lead = produced !== undefined && fetched !== undefined ? produced - fetched : undefined;

    if (child && mediaChildSuspended(child) && session.suspendedSince !== undefined) {
      if (session.stopped || child.exitCode !== null || child.signalCode !== null
        || (session.restarting ?? 0) > 0 || lead === undefined || lead < cap.low) {
        this.resume(session);
      }
      return;
    }
    if (!cap.high || session.stopped || !child
      || child.exitCode !== null || child.signalCode !== null
      || (session.restarting ?? 0) > 0 || !entry || entry.furthestSegment < 0 || lead === undefined) return;
    if (lead <= cap.high || !suspendMediaChild(child)) return;

    session.suspendedSince = Date.now();
    this.monitors.get(session.id)?.suspend();
    log("DEBUG", "Conversion suspended", {
      id: session.id, generation: session.generation, produced, fetched, lead,
    });
  }

  private resume(session: Session) {
    const child = session.process;
    if (!child || !mediaChildSuspended(child)) return;
    const at = Date.now();
    resumeMediaChild(child);
    const since = session.suspendedSince ?? at;
    session.suspendedMs = (session.suspendedMs ?? 0) + Math.max(0, at - since);
    session.suspendedSince = undefined;
    this.monitors.get(session.id)?.resume();
    log("DEBUG", "Conversion resumed", {
      id: session.id,
      generation: session.generation,
      produced: this.monitors.get(session.id)?.progress.latest?.outTime,
      fetched: session.ledger?.generations.get(session.generation)?.fetchedSeconds,
      lead: (() => {
        const produced = this.monitors.get(session.id)?.progress.latest?.outTime;
        const fetched = session.ledger?.generations.get(session.generation)?.fetchedSeconds;
        return produced !== undefined && fetched !== undefined ? produced - fetched : undefined;
      })(),
    });
  }

  private require(id: string) {
    const session = this.playing(id);
    if (!session) throw new AppError("The playback session no longer exists.", "err.playbackSessionGone");
    return session;
  }

  /** A session the player let go of is nobody's to read or steer until it is taken back:
   *  from outside the server the film is over, whatever FFmpeg is still doing inside it. */
  private playing(id: string) {
    const session = this.sessions.get(id);
    return session && !session.stopped ? session : undefined;
  }

  private assertActive(session: Session) {
    if (session.stopped || this.sessions.get(session.id) !== session) throw new AppError("The playback session no longer exists.", "err.playbackSessionGone");
  }

  private describe(session: Session, url: string): PlaybackDescriptor {
    const copy = session.mode === "direct" ? undefined : this.plan(session);
    const videoCopied = session.mode === "direct" || Boolean(copy?.copyVideo);
    const audioCopied = session.mode === "direct" || this.audioCopied(session, session.offset);
    const video = session.info?.video;
    const audio = session.mode === "direct"
      ? session.info?.audioTracks?.[session.audioTrack] ?? session.info?.audio
      : this.selectedAudio(session).track;
    const quality = session.quality ?? (this.ordinaryColors(session) ? 1080 : null);
    const sourceResolution = videoResolutionClass(video?.width, video?.height);
    const scaledWidth = quality !== null && video?.width !== undefined && video.height !== undefined
      ? Math.round(video.width * quality / video.height)
      : undefined;
    const resolution = videoCopied
      ? sourceResolution
      : quality !== null && video?.height !== undefined && video.height > quality
        ? videoResolutionClass(scaledWidth, quality)
        : sourceResolution;
    const playing: PlaybackFacts = {
      resolution,
      ...(videoCopied && video?.dolbyVision
        ? { hdr: "dolbyVision" as const }
        : videoCopied && video?.transfer === "smpte2084"
          ? { hdr: "hdr10" as const }
          : videoCopied && video?.transfer === "arib-std-b67"
            ? { hdr: "hlg" as const }
            : {}),
      ...(video?.frameRate ? { frameRate: video.frameRate } : {}),
      ...((videoCopied ? video?.codec : "h264") ? { videoCodec: videoCopied ? video?.codec : "h264" } : {}),
      ...(audio
        ? audioCopied
          ? { audioCodec: audio.codec, ...(audio.channels !== undefined ? { audioChannels: audio.channels } : {}) }
          : { audioCodec: "aac", audioChannels: this.convertedChannels(session) }
        : {}),
    };
    const styled = this.styledRead(session);
    const chapters = session.info?.chapters?.map((chapter) => {
      const title = safeSourceText(chapter.title, session.stream);
      return { start: chapter.start, end: chapter.end, ...(title ? { title } : {}) };
    });
    return {
      id: session.id, mode: session.mode, url: session.texts && session.mode !== "direct" ? textMasterUrl(url) : url, offset: session.whole && session.mode !== "direct" ? 0 : session.offset,
      ...(session.whole && session.mode !== "direct" ? { whole: true } : {}),
      ...(this.makesOrdinary(session) ? { ordinaryPicture: true } : {}),
      ...(session.texts ? { texts: shownTexts(session.texts).map(({ id, label, language }) => ({ id, label, ...(language ? { language } : {}) })) } : {}),
      ...(session.mode === "remux" && session.streamStart !== undefined ? { streamStart: session.streamStart } : {}),
      duration: session.info?.duration, video: session.info?.video?.codec, audio: session.info?.audio?.codec,
      hardware: session.hardware, acceleration: this.hasAcceleration(),
      audioTracks: (session.info?.audioTracks ?? []).map((track) => ({ ...track, title: safeSourceText(track.title, session.stream) })),
      subtitleTracks: (session.info?.subtitleTracks ?? []).map((track) => ({ ...track, title: safeSourceText(track.title, session.stream) })),
      audioTrack: session.audioTrack, subtitleTrack: session.subtitleTrack, quality: session.requestedQuality,
      ...(session.limit !== null ? { limit: session.limit } : {}),
      sidecarUrl: session.subtitleTrack !== null && !this.clientRendersSubtitle(session) ? this.sidecarUrl(session) : undefined,
      ...(styled ? { styled: { fonts: styled.fonts.length } } : {}),
      copy: copy ? { video: copy.copyVideo, audio: audioCopied } : undefined,
      ...(chapters?.length ? { chapters } : {}),
      ...(Object.values(playing).some((value) => value !== undefined) ? { playing } : {}),
      ...(session.mode === "direct" && session.engine ? { engine: true } : {}),
      playlist: session.mode === "direct" ? isPlaylistSource(session.stream, session.info) : true,
    };
  }

  async sidecar(id: string, revision: string | undefined, offset: number, delay = 0, position: number | null = offset, original = false) {
    const session = this.playing(id);
    if (!session || session.subtitleTrack === null) return undefined;
    const result = await this.sidecars.readState(id, revision, offset, delay, position, original);
    if (result.state === "not-ready") return undefined;
    if (result.state === "retired") {
      const sidecarUrl = this.sidecarUrl(session);
      return sidecarUrl ? { retired: true as const, sidecarUrl } : undefined;
    }
    session.claimed = true;
    session.lastAccess = Date.now();
    return result;
  }

  async subtitleFont(id: string, index: number) {
    const session = this.playing(id);
    return session ? this.sidecars.font(id, index) : undefined;
  }

  async sidecarProbe(id: string, revision: string | undefined, offset: number, _delay = 0, position: number | null = offset) {
    const session = this.playing(id);
    if (!session || session.subtitleTrack === null) return undefined;
    const result = await this.sidecars.readiness(id, revision, offset, position);
    if (result.state === "not-ready") return undefined;
    if (result.state === "retired") {
      const sidecarUrl = this.sidecarUrl(session);
      return sidecarUrl ? { retired: true as const, sidecarUrl } : undefined;
    }
    session.claimed = true;
    session.lastAccess = Date.now();
    return result;
  }

  async repositionSidecar(id: string, position: number, seekId: number): Promise<{ sidecarUrl?: string; seekId: number }> {
    const session = this.require(id);
    return session.operations.run(async () => {
      this.assertActive(session);
      const newest = session.sidecarSeekId ?? -1;
      if (seekId <= newest) return { sidecarUrl: this.sidecarUrl(session), seekId: newest };
      session.sidecarSeekId = seekId;
      const index = session.subtitleTrack;
      if (index === null || this.clientRendersSubtitle(session)) return { sidecarUrl: undefined, seekId };
      this.sidecars.reposition(
        session.id,
        path.join(this.root, session.id),
        index,
        Math.max(0, position),
        this.sidecarArgs(session, index),
        this.styledRead(session),
      );
      return { sidecarUrl: this.sidecarUrl(session), seekId };
    });
  }

  /** What the player is playing right now: the generation being written, or the file itself. */
  private currentUrl(session: Session) {
    return session.mode === "direct"
      ? this.proxyPath(session.stream)
      : `/api/playback/${session.id}/${session.whole?.generation ?? session.generation}/master.m3u8`;
  }

  /** The offset rides in the address: a seek only re-reads the same cues, shifted. */
  private sidecarUrl(session: Session) {
    const revision = this.sidecars.revision(session.id);
    if (!revision) return undefined;
    return `/api/playback/${session.id}/sidecar.vtt?revision=${revision}&offset=${session.offset.toFixed(3)}`;
  }

  /** A native client that declared the subtitle codec renders it from the container itself, so
   *  no FFmpeg reader is started and no sidecar address is handed to the player. */
  private clientRendersSubtitle(session: Session): boolean {
    if (!native(session.capabilities) || session.mode !== "direct" || session.subtitleTrack === null) return false;
    const codec = session.info?.subtitleTracks.find((track) => track.index === session.subtitleTrack)?.codec;
    return codec !== undefined && (session.capabilities.subtitles?.includes(codec) ?? false);
  }

  private extractSidecar(session: Session, start = session.offset) {
    const index = session.subtitleTrack;
    if (index === null) return;
    const duration = session.info?.duration;
    const limit = duration ? Math.max(0, duration - 2) : Number.POSITIVE_INFINITY;
    const position = Number.isFinite(start)
      ? Math.max(0, Math.min(start, limit))
      : Number.isFinite(limit) ? limit : 0;
    this.sidecars.ensure(session.id, path.join(this.root, session.id), index, position, this.sidecarArgs(session, index), this.styledRead(session));
  }

  /** The chosen track read as ASS, for a player that draws it. */
  private styledRead(session: Session) {
    if (session.capabilities.styledSubtitles !== true || session.subtitleTrack === null || this.clientRendersSubtitle(session)) return undefined;
    const track = session.info?.subtitleTracks.find((item) => item.index === session.subtitleTrack);
    return track?.codec === "ass" ? { fonts: session.info?.fonts ?? [] } : undefined;
  }

  private sidecarArgs(session: Session, index: number) {
    const source = this.localUrl(this.proxyPath(session.stream));
    const playlist = isPlaylistSource(session.stream, session.info);
    return async (start: number, styled: boolean) => [
      "-hide_banner", "-loglevel", "error", "-nostdin",
      // The sidecar reads from the same remote host as the conversion and can lose the
      // connection the same way. Reconnecting keeps the cue timestamps coming without
      // starting the extraction from a different source position.
      "-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_on_network_error", "1", "-reconnect_delay_max", "10",
      // The same playlist through the same demuxer, so the same flags -- and the same
      // reason to leave them out when the source is an ordinary file.
      ...(playlist ? await playlistArgs("ffmpeg") : []),
      ...(start > 0 ? ["-ss", start.toFixed(3)] : []),
      // An input seek lands on the packet before the requested time, not on it, so
      // without -copyts the cues would be rebased to an unknown point -- minutes off.
      // Source timestamps keep them aligned whatever the seek actually hit.
      "-copyts", "-start_at_zero",
      "-i", source,
      "-map", `0:s:${index}`, "-c:s", styled ? "copy" : "webvtt",
    ];
  }

  private proxyPath(stream: StreamItem) { return mediaResources.path(stream); }
  private localUrl(relative: string) { return internalUrl(relative); }

  private extension(stream: StreamItem) {
    let name = stream.behaviorHints?.filename ?? "";
    if (!name) { try { name = new URL(stream.url!).pathname; } catch { name = ""; } }
    return path.extname(name).toLowerCase();
  }

  /** Probe beats a misleading filename: a Matroska file named .mp4 is not MP4. */
  private directKind(stream: StreamItem, info: MediaInfo): "mp4" | "webm" | "other" {
    const extension = this.extension(stream);
    const tokens = new Set((info.container ?? "").toLowerCase().split(",").map((item) => item.trim()).filter(Boolean));
    if ([...tokens].some((token) => MP4_FORMAT.has(token))) return "mp4";
    const video = info.video?.codec ?? "";
    if ((tokens.has("webm") || tokens.has("matroska")) && WEBM_VIDEO.has(video)) return "webm";
    if (tokens.has("matroska") || tokens.has("webm")) return "other";
    // An addon may name a playlist "film.mp4". Handed to the browser, a playlist whose segments
    // neither start on a keyframe nor repeat the stream headers -- xHamster's do both -- plays from
    // the first segment and never after a seek. FFmpeg reads the headers once and copies through.
    if (tokens.has("hls") || tokens.has("applehttp")) return "other";
    if (DIRECT_MP4.has(extension)) return "mp4";
    if (extension === ".webm") return "webm";
    return "other";
  }

  /** The container a native client has to have declared. The probe wins; the extension only fills
   *  in when ffprobe named no format at all. */
  private nativeContainer(stream: StreamItem, info: MediaInfo): "mp4" | "webm" | "mkv" | "ts" | "hls" | "avi" | "mpeg" | "asf" | "flv" | undefined {
    const tokens = new Set((info.container ?? "").toLowerCase().split(",").map((item) => item.trim()).filter(Boolean));
    const video = info.video?.codec ?? "";
    if ([...tokens].some((token) => MP4_FORMAT.has(token))) return "mp4";
    if (tokens.has("hls") || tokens.has("applehttp")) return "hls";
    if (tokens.has("matroska")) return tokens.has("webm") && WEBM_VIDEO.has(video) ? "webm" : "mkv";
    if (tokens.has("webm")) return "webm";
    if (tokens.has("mpegts")) return "ts";
    for (const kind of ["avi", "mpeg", "asf", "flv"] as const) if (tokens.has(kind)) return kind;
    if (!tokens.size) {
      const extension = this.extension(stream);
      if (DIRECT_MP4.has(extension)) return "mp4";
      if (extension === ".webm") return "webm";
      if (extension === ".mkv") return "mkv";
      if (extension === ".ts" || extension === ".m2ts") return "ts";
      if (extension === ".avi") return "avi";
      if (extension === ".mpg" || extension === ".mpeg" || extension === ".vob") return "mpeg";
      if (extension === ".wmv" || extension === ".asf") return "asf";
      if (extension === ".flv") return "flv";
    }
    return undefined;
  }

  /** The cheapest path: a file the browser handles on its own. Seeking then runs natively over HTTP Range.
   * A refusal carries its reason: "why is this being transcoded" is the first question about any playback
   * problem, and without it nobody can answer it from the log. */
  private directPlay(stream: StreamItem, info: MediaInfo | undefined, caps: ClientCapabilities, audioTrack = 0): { ok: boolean; reason: string } {
    if (native(caps)) {
      if (!info?.video) return { ok: false, reason: "source has no probed video stream" };
      const kind = this.nativeContainer(stream, info);
      if (kind === "hls" || kind === undefined) {
        return { ok: false, reason: `container ${info.container || this.extension(stream) || "unknown"} is not directly playable` };
      }
      if (!(caps.containers?.includes(kind) ?? false)) return { ok: false, reason: `client does not play ${kind} as it is` };
      const codec = info.video.codec;
      if (!nativeVideoPlayable(info.video, caps)) {
        return { ok: false, reason: `client cannot play video codec ${codec || "unknown"}${info.video.profile ? ` (${info.video.profile})` : ""}` };
      }
      const audio = info.audioTracks?.[audioTrack]?.codec ?? info.audio?.codec;
      if (audio && !((caps.audioDecode?.includes(audio) ?? false) || (caps.audioPassthrough?.includes(audio) ?? false))) {
        return { ok: false, reason: `client cannot play audio codec ${audio}` };
      }
      return { ok: true, reason: "native client plays container and codecs as they are" };
    }
    if (stream.behaviorHints?.notWebReady) return { ok: false, reason: "addon marks the source as not web ready" };
    if (!info?.video) return { ok: false, reason: "source has no probed video stream" };
    const kind = this.directKind(stream, info);
    const extension = this.extension(stream);
    const video = info.video.codec;
    const audio = info.audio?.codec;
    if (kind === "mp4") {
      if (!(video === "h264" || (video === "hevc" && hevcPlayable(info.video, caps)))) {
        return { ok: false, reason: `client cannot play video codec ${video || "unknown"}${info.video.profile ? ` (${info.video.profile})` : ""}` };
      }
      // Safari refuses HEVC under the hev1 tag (code 4); the copy route rewrites it to hvc1.
      if (video === "hevc" && info.video.codecTag === "hev1") return { ok: false, reason: "hevc tagged hev1 needs the hvc1 tag" };
      if (audio && audio !== "aac" && audio !== "mp3") return { ok: false, reason: `audio codec ${audio} is not playable in mp4` };
      return { ok: true, reason: "container and codecs are playable as they are" };
    }
    if (kind === "webm") {
      if (!(video === "vp8" || video === "vp9" || (video === "av1" && caps.av1 === true))) {
        return { ok: false, reason: `client cannot play video codec ${video || "unknown"} in webm` };
      }
      if (audio && !WEBM_AUDIO.has(audio)) return { ok: false, reason: `audio codec ${audio} is not playable in webm` };
      return { ok: true, reason: "container and codecs are playable as they are" };
    }
    return { ok: false, reason: `container ${info.container || extension || "unknown"} is not directly playable` };
  }
  /** Which session may hand the file over untouched right now. A native client picks its own
   *  tracks; a browser only ever gets the default one, and a chosen quality or a refused copy
   *  rules direct play out for either. What the usual player does not open may still be one for
   *  the second engine of the client. */
  private directAllowed(session: Session): { ok: boolean; reason: string; engine?: boolean } {
    if (session.requestedQuality !== null) return { ok: false, reason: "a quality was chosen" };
    if (session.limit !== null && !fitsQuality(session.info, session.limit)) {
      return { ok: false, reason: "the source does not fit the away quality limit" };
    }
    if (session.limit !== null && (session.info?.videoStreams ?? 1) > 1) {
      return { ok: false, reason: "the source has more than one playable video stream" };
    }
    if (session.copyRejected) return { ok: false, reason: "the client refused a copy" };
    if (session.ordinaryPicture && this.makesOrdinary(session)) return { ok: false, reason: "the television takes no HDR with subtitles" };
    // A stream that carries subtitles keeps them through a change of sound or quality.
    if (session.texts && (session.texts.wanted !== null || session.mode !== "direct")) return { ok: false, reason: "subtitles have to be in the stream" };
    const usual = this.usualDirect(session);
    const engine = session.capabilities.engine;
    // Only a client that puts the sound through Web Audio names a channel limit, and that hears nothing of the second engine.
    if (usual.ok || !engine || session.engineRefused || session.capabilities.maxAudioChannels !== undefined) return usual;
    const second = this.directPlay(session.stream, session.info, engine, session.audioTrack);
    return second.ok ? { ok: true, reason: `second engine, because ${usual.reason}`, engine: true } : usual;
  }

  private usualDirect(session: Session): { ok: boolean; reason: string } {
    const channelLimit = session.capabilities.maxAudioChannels;
    if (channelLimit !== undefined && (session.info?.audioTracks ?? []).some((track) => !layoutWithin(track.channels, channelLimit))) {
      return { ok: false, reason: "an audio track has more channels than the client takes" };
    }
    if (session.splitLayout && !native(session.capabilities)) {
      return { ok: false, reason: "mp4 media is split into many boxes, which a browser does not open as it is" };
    }
    if (native(session.capabilities)) return this.directPlay(session.stream, session.info, session.capabilities, session.audioTrack);
    if (session.audioTrack !== 0) return { ok: false, reason: "a non-default audio track was requested" };
    return this.directPlay(session.stream, session.info, session.capabilities);
  }

  /** A device that exists and opens is not proof that it can encode: on some builds libva
   * fails only when the context is created. So one tiny frame is actually encoded and the
   * result decides, not a guess -- otherwise every playback would pay for a several-second
   * attempt that fails anyway. */
  private async checkVaapi(device: string) {
    try { await access(device, constants.R_OK | constants.W_OK); }
    catch {
      // Report which group actually owns the device and which ones the process holds:
      // otherwise finding the right RENDER_GID means a trip to the container terminal.
      let owner: number | undefined;
      try { owner = (await stat(device)).gid; } catch { /* device may be gone entirely */ }
      log("WARN", "VAAPI_DEVICE is not accessible, conversion will run in software. Set RENDER_GID in .env to the deviceGroup value below", {
        device,
        deviceGroup: owner,
        ourGroups: process.getgroups?.() ?? [],
        runningAs: `${process.getuid?.()}:${process.getgid?.()}`,
      });
      return;
    }
    try {
      await this.runVaapiProbe(device, "format=nv12,hwupload");
      this.vaapiDevice = device;
      // Encoding working says nothing about scaling: the video processing unit is a
      // separate piece and DSM chips often lack it. Probing the encoder alone would
      // let playback fail later with "the requested VAProfile is not supported".
      this.vaapiScaling = await this.probeVaapi(device, "format=nv12,hwupload,scale_vaapi=w=128:h=72:format=nv12");
      this.vaapiBitrate = await this.probeVaapi(device, "format=nv12,hwupload", ["-b:v", "1M", "-maxrate", "1M"]);
      log("INFO", "VAAPI is available", { device, gpuScaling: this.vaapiScaling, bitrateControl: this.vaapiBitrate });
      if (!this.vaapiScaling) log("INFO", "The GPU cannot scale, downscaling will run on the processor", { device });
      if (!this.vaapiBitrate) log("INFO", "The GPU cannot target a bitrate, encoding at constant quality instead", { device });
    } catch (error) {
      const output = (error as { stderr?: string }).stderr ?? String(error);
      const reason = output.split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? "unknown error";
      log("WARN", "VAAPI does not work, conversion will run in software. Try setting LIBVA_DRIVER_NAME=iHD or i965 in .env; vainfo in the container terminal has the details", { device, reason });
    }
  }

  private async runVaapiProbe(device: string, filters: string, encoder: string[] = []) {
    await runMedia(ffmpegPath(), [
      "-hide_banner", "-loglevel", "error", "-nostdin",
      "-init_hw_device", `vaapi=va:${device}`, "-filter_hw_device", "va",
      "-f", "lavfi", "-i", "nullsrc=s=256x144:d=0.1",
      "-vf", filters, "-c:v", "h264_vaapi", ...encoder, "-f", "null", "-",
    ], { timeout: 30_000 });
  }

  private async probeVaapi(device: string, filters: string, encoder: string[] = []) {
    try { await this.runVaapiProbe(device, filters, encoder); return true; }
    catch { return false; }
  }

  /** h264_nvenc appears only in a build configured with NVENC, and a machine with no NVIDIA driver
   *  fails the frame probe. Both are ordinary absences, so they are logged at INFO rather than WARN. */
  private async checkNvenc() {
    if (!(await this.hasNvencEncoder())) {
      log("INFO", "NVENC is not available, this FFmpeg has no h264_nvenc");
      return;
    }
    try {
      await this.runNvencProbe();
      this.nvenc = true;
      log("INFO", "NVENC is available", { preset: "p4" });
    } catch (error) {
      const output = (error as { stderr?: string }).stderr ?? String(error);
      const reason = output.split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? "unknown error";
      log("INFO", "NVENC is not available, conversion will run in software", { reason });
    }
  }

  private async hasNvencEncoder() {
    try {
      const { stdout } = await runMedia(ffmpegPath(), ["-hide_banner", "-encoders"], { timeout: 10_000 });
      return /\bh264_nvenc\b/.test(stdout);
    } catch { return false; }
  }

  private async runNvencProbe() {
    await runMedia(ffmpegPath(), [
      "-hide_banner", "-loglevel", "error", "-nostdin",
      "-f", "lavfi", "-i", "nullsrc=s=256x144:d=0.1",
      "-vf", "format=nv12", "-c:v", "h264_nvenc", "-preset", "p4", "-f", "null", "-",
    ], { timeout: 30_000 });
  }

  /** VideoToolbox is always there on a Mac, but a frame is still encoded: the encoder can fail
   *  even when the framework loads, and only the result says whether a conversion would work. */
  /** The hardware path a conversion started now would use, in the order they are preferred. */
  private accelerator(): "vaapi" | "nvenc" | "videotoolbox" | "mediafoundation" | null {
    if (this.vaapiDevice) return "vaapi";
    if (this.nvenc) return "nvenc";
    if (this.videotoolbox) return "videotoolbox";
    return this.mediafoundation ? "mediafoundation" : null;
  }

  /** A hardware pass that opened the film clears its accelerator's streak: only *consecutive*
   *  failures should switch a path off, so one bad file does not cost the GPU until restart. */
  private clearFailures(accelerator: "vaapi" | "nvenc" | "videotoolbox" | "mediafoundation") {
    if (accelerator === "videotoolbox") this.videotoolboxFailures = 0;
    else if (accelerator === "mediafoundation") this.mediafoundationFailures = 0;
    else if (accelerator === "nvenc") this.nvencFailures = 0;
    else this.vaapiFailures = 0;
  }

  private async checkVideotoolbox() {
    try {
      await this.runVideotoolboxProbe(["-q:v", "60"]);
      this.videotoolbox = true;
      this.videotoolboxQuality = true;
      log("INFO", "VideoToolbox is available", { constantQuality: true });
      return;
    } catch { /* Intel Macs have no constant-quality mode; the bitrate probe decides. */ }
    try {
      await this.runVideotoolboxProbe(["-b:v", "1M"]);
      this.videotoolbox = true;
      log("INFO", "VideoToolbox is available", { constantQuality: false });
    } catch (error) {
      const output = (error as { stderr?: string }).stderr ?? String(error);
      const reason = output.split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? "unknown error";
      log("WARN", "VideoToolbox does not work, conversion will run in software", { reason });
    }
  }

  private async runVideotoolboxProbe(encoder: string[]) {
    await runMedia(ffmpegPath(), [
      "-hide_banner", "-loglevel", "error", "-nostdin",
      "-f", "lavfi", "-i", "nullsrc=s=256x144:d=0.1",
      "-vf", "format=nv12", "-c:v", "h264_videotoolbox", ...encoder, "-f", "null", "-",
    ], { timeout: 30_000 });
  }

  /** The vendor MFT gives constant quality; the first probe demands it. A machine without one, a VM
   *  with no GPU included, answers only the plain CBR probe and encodes through Microsoft's software MFT. */
  private async checkMediaFoundation() {
    try {
      await this.runMediaFoundationProbe(["-hw_encoding", "1", "-rate_control", "quality", "-quality", process.env.MEDIAFOUNDATION_QUALITY ?? "60"]);
      this.mediafoundation = true;
      this.mediafoundationHardware = true;
      this.mediafoundationQuality = true;
      log("INFO", "Media Foundation is available", { hardware: true, constantQuality: true });
      return;
    } catch { /* no vendor encoder, so the CBR probe decides whether the software MFT answers. */ }
    try {
      await this.runMediaFoundationProbe(["-rate_control", "cbr", "-b:v", "1M"]);
      this.mediafoundation = true;
      log("INFO", "Media Foundation is available", { hardware: false, constantQuality: false });
    } catch (error) {
      const output = (error as { stderr?: string }).stderr ?? String(error);
      const reason = output.split("\n").map((line) => line.trim()).filter(Boolean)[0] ?? "unknown error";
      log("WARN", "Media Foundation does not work, conversion will run in software", { reason });
    }
  }

  private async runMediaFoundationProbe(encoder: string[]) {
    await runMedia(ffmpegPath(), [
      "-hide_banner", "-loglevel", "error", "-nostdin",
      "-f", "lavfi", "-i", "nullsrc=s=256x144:d=0.1",
      "-vf", "format=nv12", "-c:v", "h264_mf", ...encoder, "-f", "null", "-",
    ], { timeout: 30_000 });
  }

  /** Emby calls this Direct Stream: the container is repackaged, the video only copied. */
  private plan(session: Session) {
    const caps = session.capabilities;
    const video = session.info?.video?.codec ?? "";
    const audio = session.info?.audioTracks?.[session.audioTrack]?.codec ?? session.info?.audio?.codec ?? "";
    // A lower chosen quality forces a real transcode, unless the file already fits it; a copy of a
    // larger one would carry the original resolution.
    // A refused copy says the probe and the capability list disagreed with the real decoder.
    // Which stream was to blame is unknowable from here, so both go through the encoder.
    const fits = session.quality === null || fitsQuality(session.info, session.quality);
    // AVI stores no presentation times. A copied picture without them is never cut into segments, and
    // times made up for it put the B-frames out of order, so it goes through the encoder.
    const timed = !session.info?.container?.toLowerCase().split(",").includes("avi");
    const ordinary = session.ordinaryPicture === true && this.makesOrdinary(session);
    const copyVideo = !session.copyRejected && !ordinary && timed && fits && (native(caps)
      ? (video === "h264" || video === "hevc") && nativeVideoPlayable(session.info?.video, caps)
      : (video === "h264" && caps.h264 !== false) || (video === "hevc" && hevcPlayable(session.info?.video, caps)));
    const audioCapability = COPYABLE_AUDIO[audio];
    const selectedChannels = caps.maxAudioChannels === undefined ? undefined : this.selectedAudio(session).track?.channels;
    // A native client names the audio codecs it decodes or passes through; a browser only sends
    // booleans. Either way the codec has to be one the muxer can carry unchanged.
    const copyAudio = !session.copyRejected && (native(caps)
      ? Boolean(audioCapability) && ((caps.audioDecode?.includes(audio) ?? false) || (caps.audioPassthrough?.includes(audio) ?? false))
      : Boolean(audioCapability && caps[audioCapability] === true))
      && (caps.maxAudioChannels === undefined || layoutWithin(selectedChannels, caps.maxAudioChannels));
    return { copyVideo, copyAudio };
  }

  private selectedAudio(session: Session) {
    const audioCount = session.info?.audioTracks.length ?? 1;
    const index = Math.min(session.audioTrack, Math.max(0, audioCount - 1));
    return { index, track: session.info?.audioTracks[index] ?? session.info?.audio };
  }

  /** Converted sound is stereo, or 5.1 for a player that asked for it. After a refused copy the plainest one is the safest. */
  private convertedChannels(session: Session): 2 | 6 {
    const { surroundAac, maxAudioChannels: limit = 6 } = session.capabilities;
    return surroundAac && !session.copyRejected && limit >= 6 && (this.selectedAudio(session).track?.channels ?? 0) > 2 ? 6 : 2;
  }

  /** Whether what the session plays now stays within a channel cap: every track of a direct file,
   *  or the copied track of a conversion. */
  private outputWithinChannels(session: Session, limit: number): boolean {
    if (session.mode === "direct") {
      // The second engine mixes the channels of the file itself.
      if (session.engine) return true;
      const tracks = session.info?.audioTracks ?? [];
      return tracks.every((track) => layoutWithin(track.channels, limit));
    }
    if (!this.audioCopied(session, session.offset)) return this.convertedChannels(session) <= Math.max(2, limit);
    return layoutWithin(this.selectedAudio(session).track?.channels, limit);
  }

  private audioCopied(session: Session, place: number): boolean {
    // Every run of a film told as a whole fits one header, wherever it starts.
    const offset = session.whole ? 1 : place;
    if (session.mode === "direct") return false;
    const { copyVideo, copyAudio } = this.plan(session);
    const codec = this.selectedAudio(session).track?.codec ?? "";
    return copyVideo && copyAudio && !(offset > 0 && AUDIO_REQUIRING_PACKET_FOR_FMP4.has(codec));
  }

  private async settleLedger(session: Session) {
    if (!session.ledger) return;
    await Promise.all([...session.ledger.generations.values()].map((entry) =>
      this.settleGeneration(entry, path.join(this.root, session.id, String(entry.generation)))));
  }

  private async settleGeneration(entry: GenerationLedger, directory: string) {
    if (entry.producedSeconds !== undefined) return;
    entry.producedSeconds = 0;
    entry.fetchedSeconds = 0;
    entry.bytes = 0;

    try {
      const playlist = await readFile(path.join(directory, "index-0.m3u8"), "utf8");
      let duration = 0;
      let produced = 0;
      let fetched = 0;
      for (const raw of playlist.split(/\r?\n/)) {
        const line = raw.trim();
        const extinf = /^#EXTINF:([0-9]+(?:\.[0-9]+)?)/.exec(line);
        if (extinf) {
          duration = Number(extinf[1]);
          produced += duration;
          continue;
        }
        if (!line || line.startsWith("#")) continue;
        const index = Number(MEDIA_SEGMENT.exec(line)?.[1]);
        if (Number.isInteger(index) && index <= entry.furthestSegment) fetched += duration;
        duration = 0;
      }
      entry.producedSeconds = produced;
      entry.fetchedSeconds = fetched;
    } catch { /* A failed attempt may have left no playlist. */ }

    try {
      const names = await readdir(directory);
      const sizes = await Promise.all(names.map((name) =>
        stat(path.join(directory, name)).then((value) => value.isFile() ? value.size : 0, () => 0)));
      entry.bytes = sizes.reduce((sum, size) => sum + size, 0);
    } catch { /* A missing generation has no bytes to count. */ }
  }

  private retire(session: Session, directory: string, generation: number, process?: ChildProcess, whole?: WholeFilm) {
    const retired = { generation, directory, until: Date.now() + RETIRED_MS, ...(whole ? { whole } : {}) };
    session.retired = retired;
    const exited = !process || process.exitCode !== null || process.signalCode !== null
      ? Promise.resolve()
      : new Promise<void>((resolve) => process.once("exit", () => resolve()));
    void exited.then(async () => {
      await sleep(Math.max(0, retired.until - Date.now()));
      if (session.retired === retired) session.retired = undefined;
      if (session.directory !== directory && session.fallback?.directory !== directory) {
        const ledger = session.ledger?.generations.get(generation);
        if (ledger) await this.settleGeneration(ledger, directory);
        await this.purge(directory, "a generation that was replaced");
      }
    });
  }

  private async spawnAt(session: Session, offset: number): Promise<string> {
    // A session stopped meanwhile has given its slot back already.
    this.assertActive(session);
    this.reserveConversion(session);
    session.conversionStarting = true;
    try {
      return await this.spawnAtNow(session, offset);
    } finally {
      session.conversionStarting = false;
    }
  }

  private reserveConversion(session: Session): void {
    const account = session.accountUserId;
    if (!account || session.conversionSlot) return;
    const active = this.conversionSlots.get(account);
    if ((active?.size ?? 0) >= MAX_CONVERSIONS_PER_ACCOUNT) {
      throw new AppError("Too many conversions are already running for this account.", "err.tooManyConversions", 429, { n: MAX_CONVERSIONS_PER_ACCOUNT });
    }
    session.conversionSlot = account;
    if (active) active.add(session);
    else this.conversionSlots.set(account, new Set([session]));
  }

  private releaseConversion(session: Session): void {
    const account = session.conversionSlot;
    if (!account) return;
    session.conversionSlot = undefined;
    const active = this.conversionSlots.get(account);
    active?.delete(session);
    if (active?.size === 0) this.conversionSlots.delete(account);
  }

  private async spawnAtNow(session: Session, wanted: number): Promise<string> {
    await this.capabilitiesReady();
    this.assertActive(session);
    const { whole } = session;
    const offset = whole ? whole.cuts[pieceAt(whole.cuts, wanted)]! : wanted;
    session.generationSequence = Math.max(session.generationSequence ?? 0, session.generation) + 1;
    session.generation = session.generationSequence;
    if (whole) whole.generation ||= session.generation;
    session.offset = offset;
    const directory = path.join(this.root, session.id, String(session.generation));
    await mkdir(directory, { recursive: true });
    this.assertActive(session);
    session.directory = directory;
    session.lastAccess = Date.now();

    const { copyVideo } = this.plan(session);
    session.mode = copyVideo ? "remux" : "transcode";
    const ledger = session.ledger ??= { generations: new Map(), mode: session.mode };
    ledger.mode = session.mode;
    ledger.generations.set(session.generation, {
      generation: session.generation,
      offset,
      furthestSegment: -1,
      directory,
      ...(whole ? { written: runReader(directory) } : {}),
    });
    // Decided once: a concurrent session can switch a path off while this one awaits, and the
    // failure below has to be charged to the path this attempt actually used.
    const accelerator = this.accelerator();
    const attempts = conversionAttempts(copyVideo, accelerator !== null, this.softwareEncoder);
    let firstAttempt = true;
    /** The attempt repeated without the subtitles of the file; when that fails too, they were not to blame. */
    let withoutTexts: boolean | undefined;
    const texts = session.texts;
    if (texts && (texts.broke ?? 0) < 2) texts.withoutEmbedded = false;
    for (const hardware of attempts) {
      this.assertActive(session);
      if (!firstAttempt) {
        // A failed VAAPI pass leaves a playlist the wait loop would accept, so software
        // would return that broken init instead of writing its own.
        await this.purge(directory, "a conversion attempt that failed");
        await mkdir(directory, { recursive: true });
      }
      firstAttempt = false;
      const url = await this.run(session, offset, directory, hardware);
      if (url) {
        if (texts) texts.broke = texts.withoutEmbedded ? (texts.broke ?? 0) + 1 : 0;
        // The pass opened the film on that accelerator, which proves it works after all.
        if (hardware && accelerator) this.clearFailures(accelerator);
        return whole ? this.currentUrl(session) : url;
      }
      // Closed while this attempt was opening: nothing failed, and the path it ran on is not to blame.
      if (session.stopped) break;
      // Switching encoders cannot repair an input FFmpeg could not open, and the encoder is not to blame.
      if (sourceNotOpened(session.error)) {
        if (texts && withoutTexts !== undefined) texts.withoutEmbedded = false;
        break;
      }
      const gaveUp = typeof session.process?.exitCode === "number";
      if (texts && withoutTexts === hardware) texts.withoutEmbedded = false;
      else if (gaveUp && texts && textOutputs(texts, directory).length) {
        withoutTexts = hardware;
        log("WARN", "The conversion failed with the subtitles of the file, trying without them", { id: session.id, reason: session.error });
        texts.withoutEmbedded = true;
        attempts.splice(attempts.indexOf(hardware), 0, hardware);
        continue;
      }
      if (hardware) {
        if (accelerator === "videotoolbox") {
          log("WARN", "VideoToolbox failed, falling back to a software conversion", { id: session.id, reason: session.error });
          this.videotoolboxFailures += 1;
          // Without libx264 there is nothing to fall back to: switching the path off would turn
          // two passing failures into every transcode failing until a restart.
          if (this.videotoolboxFailures >= 2 && this.softwareEncoder) {
            this.videotoolbox = false;
            log("WARN", "VideoToolbox failed repeatedly, it will not be used again until restart", { failures: this.videotoolboxFailures });
          }
        } else if (accelerator === "mediafoundation") {
          log("WARN", "Media Foundation failed, falling back to a software conversion", { id: session.id, reason: session.error });
          this.mediafoundationFailures += 1;
          if (this.mediafoundationFailures >= 2 && this.softwareEncoder) {
            this.mediafoundation = false;
            log("WARN", "Media Foundation failed repeatedly, it will not be used again until restart", { failures: this.mediafoundationFailures });
          }
        } else if (accelerator === "nvenc") {
          log("WARN", "NVENC failed, falling back to a software conversion", { id: session.id, reason: session.error });
          // A card that is only busy -- a consumer GeForce caps parallel encode sessions, and its
          // memory runs out -- works again for the next viewer; only a real refusal counts.
          if (!nvencBusy(session.error)) this.nvencFailures += 1;
          if (this.nvencFailures >= 2 && this.softwareEncoder) {
            this.nvenc = false;
            log("WARN", "NVENC failed repeatedly, it will not be used again until restart", { failures: this.nvencFailures });
          }
        } else {
          log("WARN", "VAAPI failed, falling back to a software conversion", { id: session.id, reason: session.error });
          // A driver that refuses twice will refuse every time, and each attempt costs the
          // viewer about twenty seconds before playback starts. Stop offering it.
          this.vaapiFailures += 1;
          if (this.vaapiFailures >= 2 && this.softwareEncoder) {
            this.vaapiDevice = undefined;
            log("WARN", "VAAPI failed repeatedly, it will not be used again until restart", { failures: this.vaapiFailures });
          }
        }
      }
    }
    await this.killChild(session.process);
    const generation = session.ledger?.generations.get(session.generation);
    if (generation) await this.settleGeneration(generation, directory);
    await this.purge(directory, "a conversion that failed");
    this.assertActive(session);
    throw new AppError(session.error || "The video conversion could not be started.",
      sourceNotOpened(session.error) ? "err.sourceNotOpened" : "err.conversionFailed");
  }

  private async run(session: Session, offset: number, directory: string, hardware: boolean) {
    // Only for a source that really is a playlist: these are HLS demuxer options, and FFmpeg
    // rejects them outright -- "Option not found" -- when the input is an ordinary file.
    // Resolved here rather than inside args(): asking the binary what it supports is I/O, and
    // args() stays synchronous so it can be read and tested as the pure list-builder it is.
    const playlist = isPlaylistSource(session.stream, session.info) ? await playlistArgs("ffmpeg") : [];
    const args = this.args(session, offset, directory, hardware, playlist);
    const startedAt = Date.now();
    const waitedBefore = sourcePace.read(session.id).sourceMs;
    log("DEBUG", "FFmpeg starting", {
      id: session.id, generation: session.generation, mode: session.mode, hardware,
      offset: Math.round(offset), args: args.join(" "),
    });
    // FFmpeg places the fMP4 init file next to the playlist by cutting the playlist path at its
    // last "/". A Windows path has none, so there init.mp4 landed in FFmpeg's working folder and
    // the start waited for it in vain. Working in the output folder puts it where it belongs.
    const child = trackMedia(spawn(ffmpegPath(), args, { cwd: directory, stdio: ["ignore", "pipe", "pipe"] }));
    session.process = child; session.hardware = hardware; session.error = undefined; session.streamStart = undefined;
    const firstFrame = new FirstFrameReader();
    const generation = session.generation;
    const told = session.whole !== undefined;
    const meter = told || session.texts?.offers.length ? pictureMeter(directory) : undefined;
    const picture = meter && (() => meter()?.end);
    const monitor = new ConversionMonitor({
      id: session.id, generation, offset, mode: session.mode, hardware, pid: child.pid,
      source: () => sourcePace.read(session.id),
      picture,
      onProgress: () => {
        if (session.process === child && session.generation === generation) this.evaluateLead(session);
      },
    });
    this.monitors.set(session.id, monitor);
    monitor.start();
    const run = session.ledger?.generations.get(generation);
    if (run) Object.assign(run, { startedAt, grown: undefined, letGoAt: undefined });
    const pacing = meter && this.leadCap(session).high ? setInterval(() => {
      if (session.restarting && session.leaving === child) {
        // Left behind while the next run opens, with nothing else to hold it.
        if (run && !mediaChildSuspended(child) && (meter()?.end ?? 0) - (run.fetchedSeconds ?? 0) > this.leadCap(session).high && suspendMediaChild(child)
          && session.process === child) session.suspendedSince = Date.now();
        return;
      }
      if (session.process !== child || session.generation !== generation) return;
      monitor.progress.look();
      if (run) run.target = meter()?.target;
      this.evaluateLead(session);
    }, PACE_MS) : undefined;
    pacing?.unref();
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { monitor.push(chunk); firstFrame.push(chunk); });
    let stderr = ""; let finished = false; let exitCode: number | null = null; let handedToClient = false;
    child.stderr?.on("data", (chunk) => { stderr = `${stderr}${String(chunk)}`.slice(-16_000); });
    child.once("error", (error) => { clearInterval(pacing); finished = true; session.error = error.message; });
    // Only 'close' guarantees stderr has been read; 'exit' routinely misses the last message.
    child.once("close", (code, signal) => {
      clearInterval(pacing);
      finished = true; exitCode = code;
      // Our own SIGTERM comes back as a plain exit, and taking it for a failure would leave the
      // session carrying an error that never happened -- and the log claiming one.
      const asked = this.stopping.has(child);
      const reached = picture ? picture() : monitor.progress.latest?.outTime;
      const duration = session.info?.duration;
      const expected = duration !== undefined ? duration - offset : undefined;
      if (code === 0 && signal === null && !asked) {
        if (duration !== undefined && reached !== undefined && shortConversion(reached, expected)) {
          monitor.finish("short");
          session.ending = { generation, short: true, reached: offset + reached };
          if (!session.stopped) {
            log("WARN", "The conversion stopped before the end of the film", {
              id: session.id, generation, reached: Math.round(offset + reached),
              expected: Math.round(duration), stderr: redact(stderr).slice(-500),
            });
          }
        } else {
          monitor.finish("finished");
          session.ending = { generation, short: false };
        }
      } else {
        monitor.finish(asked || signal !== null ? "stopped" : "failed");
        if (code !== null && code !== 0 && signal === null && !asked) {
          // Without a probed duration there is nothing to compare with, the same as for a clean exit.
          if (duration === undefined || (reached !== undefined && !shortConversion(reached, expected))) {
            session.ending = { generation, short: false };
          } else {
            session.ending = { generation, short: true, failed: true, reached: offset + (reached ?? 0) };
          }
        }
      }
      if (this.monitors.get(session.id) === monitor) this.monitors.delete(session.id);
      if (code !== 0 && signal === null && !asked) session.error = describeFailure(stderr, code);
      // A conversion that died after the client attached would otherwise stay silent until
      // the player reports a stall, with no clue whether the source or FFmpeg was at fault.
      if (handedToClient && code !== 0 && signal === null && !asked && !session.stopped) {
        log("WARN", "FFmpeg stopped after playback had started", { id: session.id, generation, code, reason: session.error, stderr: redact(stderr).slice(-500) });
      }
    });

    const url = `/api/playback/${session.id}/${session.generation}/master.m3u8`;
    // A seek that hangs says nothing until it gives up 40 s later; by then the viewer has left.
    const slow = setTimeout(() => {
      if (finished || session.stopped) return;
      log("WARN", "The new position is still not open", { id: session.id, generation, offset: Math.round(offset), ms: Date.now() - startedAt, stderr: redact(stderr).slice(-400) });
    }, 10_000);
    const wanted = () => session.whole ? 1 : handoverSegments(session.mode,
      (firstFrame.seconds ?? 0) < -FIRST_FRAME_SLACK_S && Date.now() - startedAt < NEXT_SEGMENT_WAIT_MS);
    const output = await waitForHlsOutput(directory, () => finished, () => session.stopped, undefined, wanted).finally(() => clearTimeout(slow));
    // Before the check below, which has to see a session closed while this ran.
    if (output !== undefined) {
      await readyInit(path.join(directory, "init.mp4"))
        .catch((error) => log("WARN", "The init segment could not be checked", { id: session.id, reason: error instanceof Error ? error.message : String(error) }));
    }
    if (session.stopped) {
      killMediaChild(child, "SIGTERM");
      log("DEBUG", "Conversion abandoned, the session is gone", { id: session.id, generation: session.generation, ms: Date.now() - startedAt });
      return undefined;
    }
    if (output !== undefined) {
      if (session.whole && run) {
        const own = await readFile(path.join(directory, "init.mp4")).catch(async (error) => { await this.killChild(child); throw error; });
        session.whole.header ??= own;
        run.shift = headerShift(session.whole.header, own);
        // Another encoder took over, and the player cannot be told of its header.
        if (!run.shift) session.whole.broken = true;
      }
      handedToClient = true;
      if (firstFrame.seconds !== undefined) session.streamStart = Math.max(0, offset + firstFrame.seconds);
      const entry = session.ledger?.generations.get(generation);
      if (entry) entry.streamStart = session.streamStart;
      const segments = (output.match(/#EXTINF/g) ?? []).length;
      log("DEBUG", "FFmpeg is producing segments", { id: session.id, generation: session.generation, hardware, segments, ms: Date.now() - startedAt });
      return url;
    }
    if (!finished) {
      killMediaChild(child);
      // exitCode/signalCode stay null until the child's exit event, which can come after the
      // retry's purge: remembered here, the purge knows this one is no longer writing.
      this.abandoned.add(child);
      session.error ||= sourcePace.read(session.id).sourceMs - waitedBefore >= STARVED_MS
        ? SOURCE_STARVED : "The conversion did not get going within 40 seconds.";
    }
    session.error ||= describeFailure(stderr, exitCode);
    log("ERROR", "The conversion could not be started", {
      id: session.id, offset: Math.round(offset), mode: session.mode, hardware, exitCode,
      audioTrack: session.audioTrack, subtitleTrack: session.subtitleTrack,
      reason: session.error,
      args: args.join(" "), waitedMs: Date.now() - startedAt,
      stderr: redact(stderr).slice(-1500),
    });
    return undefined;
  }

  private args(session: Session, offset: number, directory: string, hardware: boolean, playlist: string[] = []) {
    const { copyVideo } = this.plan(session);
    const quality = session.quality;
    const bitrate = quality !== null ? QUALITY_BITRATE[quality] : undefined;
    const ordinary = this.ordinaryColors(session, hardware) ? `scale=-2:min(${quality ?? 1080}\\,ih),${ORDINARY_COLORS}` : undefined;
    // Read here, after the awaits that came before: a path switched off meanwhile gives the
    // software arguments rather than a VAAPI command with no device.
    const accel = hardware ? this.accelerator() : null;
    const sourceVideo = session.info?.video?.codec ?? "";
    // The mappings and var_stream_map must match exactly what the file really holds. A question mark
    // in -map drops a missing track quietly, but the hls muxer then looks for it in vain and dies on the header.
    const audioCount = session.info?.audioTracks.length ?? 1;
    const hasAudio = !session.info || audioCount > 0;
    const { index: audioIndex, track: selectedAudio } = this.selectedAudio(session);
    const crf = process.env.FFMPEG_CRF ?? "23";
    // VAAPI CQP and libx264 CRF are different modes. Compatibility with the single original
    // value stays, but new installs can tune them independently.
    const vaapiQp = process.env.VAAPI_QP ?? crf;
    const args = ["-hide_banner", "-loglevel", "warning", "-nostdin", "-progress", "pipe:1"];
    // -ss before -i seeks over HTTP Range, so nothing before the wanted position is transferred.
    // With a copied video the audio must start on a keyframe too (noaccurate_seek): trimming the
    // audio exactly would leave the video ahead, and the player answers that gap with drifting sync.
    const whole = session.whole !== undefined;
    if (offset > 0) {
      if (whole) args.push("-seek_timestamp", "1");
      if (copyVideo) args.push("-noaccurate_seek");
      args.push("-ss", offset.toFixed(3));
    }
    // Where VAAPI video processing works, decoding, scaling and encoding can all stay on the
    // GPU. The weaker Intel GPUs in a Synology often manage the encoder only. In that case
    // FFmpeg gets no -hwaccel: it decodes and scales in RAM, and the explicitly initialised
    // device is used only by hwupload + h264_vaapi. That avoids the troublesome trip of VAAPI
    // surfaces back into system memory.
    if (!copyVideo && accel) {
      // VideoToolbox decodes on the media engine and hands frames back in system memory, so the
      // ordinary filters below need no upload -- unlike the VAAPI branch.
      if (accel === "videotoolbox") {
        args.push("-hwaccel", "videotoolbox");
      } else if (accel === "mediafoundation") {
        // D3D11VA without -hwaccel_output_format leaves the decoded frames in system memory for the
        // ordinary filters and h264_mf. Only a heavy source is worth the copy; for 1080p H.264 the
        // software decoder is cheaper. No -hwaccel_device either: a machine without the decoder must
        // still fall back to software instead of erroring out.
        if (this.mediafoundationHardware && isHeavySource(session.info?.video)) args.push("-hwaccel", "d3d11va");
      } else if (accel === "nvenc") {
        // NVDEC would need its own device handling; decoding in software keeps a GPU without a
        // usable NVDEC working and costs little against the encode itself.
      } else if (this.vaapiScaling) {
        args.push("-hwaccel", "vaapi", "-hwaccel_device", this.vaapiDevice!, "-hwaccel_output_format", "vaapi");
      } else {
        args.push("-init_hw_device", `vaapi=va:${this.vaapiDevice!}`, "-filter_hw_device", "va");
      }
    }
    // FFmpeg 7.1 does not know the hvcE Block Addition Mapping used by some Dolby Vision
    // Matroska files. Under the default strictness that unknown mapping is a fatal input
    // error; unofficial lets the copy continue without the enhancement layer.
    if (copyVideo && sourceVideo === "hevc") args.push("-strict", "unofficial");
    // Remote hosts drop a connection now and then, especially on a deep range seek into a
    // large file. Without these options FFmpeg treats that as the end of the input and the
    // conversion dies after the first segment, leaving the player stalled.
    args.push("-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_on_network_error", "1", "-reconnect_delay_max", "10");
    // A lead is paid for in disk writes: repackaging at 8x real time pours ~340 MB out of
    // FFmpeg in 20 s and a weaker NAS chokes pushing dirty pages through.
    // Three keeps seeking just as brisk (the initial burst is what counts) at a third of the writes.
    // With subtitles FFmpeg's own brake waits out every silence and barely keeps up with the film; `paceTexts` brakes instead.
    const braked = !this.runsAway(session);
    if (braked) args.push("-readrate", readRate(copyVideo));
    // The first few dozen seconds are read at full speed so the first segment is ready as soon as
    // possible; only then does the brake against downloading the whole file step in.
    if (braked && this.initialBurst) args.push("-readrate_initial_burst", process.env.FFMPEG_BURST ?? "30");
    // Every playlist entry comes back from our own proxy as /api/media/<id>, which has no file
    // ending at all, and the HLS demuxer refuses a segment whose ending is not on its list. An
    // HLS source therefore probed fine and then failed to convert, which reaches the viewer as
    // "the conversion could not be started". ffprobe and downloads already ask for these; the
    // conversion reads the same playlists and needs them just as much.
    args.push(...playlist);
    args.push("-i", this.localUrl(this.proxyPath(session.stream)));
    const variant = session.info?.variant;
    if (variant) {
      args.push("-map", `0:${variant.video}`);
      if (hasAudio && variant.audio !== undefined) args.push("-map", `0:${variant.audio}`);
    } else {
      args.push("-map", "0:v:0?");
      if (hasAudio) args.push("-map", `0:a:${audioIndex}?`);
    }
    args.push("-map_metadata", "-1", "-map_chapters", "-1", "-dn");
    // A copied video after -ss starts at the keyframe before the target, so its timestamps are negative.
    // fMP4 cannot write those and would shift each track on its own -- the audio would drift by the
    // distance to that keyframe. make_zero shifts every track alike and keeps them in sync.
    // A film told as a whole keeps its own time instead, which every run of it shares.
    args.push(...(whole ? ["-copyts", "-avoid_negative_ts", "disabled"] : ["-avoid_negative_ts", "make_zero"]));

    if (copyVideo) {
      args.push("-c:v", "copy");
      if (sourceVideo === "hevc") {
        args.push(...HEVC_COPY_TAG);
        // Not the dvcC/dvvC box with it, whatever the source carries: a segment that announces
        // Dolby Vision comes back from the browser as "SourceBuffer error" and never plays.
        // The picture underneath is ordinary HEVC, and that is what the player is given --
        // without the Dolby Vision RPU (NAL 62) and enhancement layer (NAL 63) units too, which
        // Safari otherwise feeds to its decoder and stops on with "Media failed to decode".
        args.push("-bsf:v", DOLBY_VISION_UNITS_FILTER);
      }
    }
    // A keyframe every 2 s keeps segments short: HLS may only cut on keyframes, so a longer GOP
    // would stretch the wait for the first segment after a start and after every seek.
    // min(quality, ih) stops the picture being blown up when the source is smaller than the chosen quality.
    else if (accel === "videotoolbox") {
      // h264 wants 8-bit 4:2:0, and VideoToolbox frames are already in system memory, so an
      // ordinary scale filter works where the VAAPI branch needs one on the GPU.
      const filters = ordinary ? `${ordinary},format=nv12` : quality !== null ? `scale=-2:min(${quality}\\,ih),format=nv12` : "format=nv12";
      args.push("-vf", filters, "-c:v", "h264_videotoolbox");
      if (bitrate) args.push("-b:v", bitrate, "-maxrate", bitrate);
      // Intel Macs offer no constant-quality mode, so they are given a plain bitrate instead.
      else if (this.videotoolboxQuality) args.push("-q:v", process.env.VIDEOTOOLBOX_QUALITY ?? "60");
      else args.push("-b:v", "8M");
      args.push("-g", "48", "-force_key_frames", "expr:gte(t,n_forced*2)");
    } else if (accel === "mediafoundation") {
      const filters = ordinary ? `${ordinary},format=nv12` : quality !== null ? `scale=-2:min(${quality}\\,ih),format=nv12` : "format=nv12";
      args.push("-vf", filters, "-c:v", "h264_mf");
      if (bitrate) args.push("-rate_control", "cbr", "-b:v", bitrate, "-maxrate", bitrate);
      // The vendor MFT takes constant quality; the software one only has a plain bitrate.
      else if (this.mediafoundationQuality) args.push("-rate_control", "quality", "-quality", process.env.MEDIAFOUNDATION_QUALITY ?? "60");
      else args.push("-b:v", "8M");
      if (this.mediafoundationHardware) args.push("-hw_encoding", "1");
      args.push("-g", "48", "-force_key_frames", "expr:gte(t,n_forced*2)");
    } else if (accel === "nvenc") {
      const filters = ordinary ? `${ordinary},format=nv12` : quality !== null ? `scale=-2:min(${quality}\\,ih),format=nv12` : "format=nv12";
      args.push("-vf", filters, "-c:v", "h264_nvenc", "-preset", "p4", "-tune", "ll");
      // A chosen quality sets a target bitrate; otherwise constant quality is left to the driver.
      if (bitrate) args.push("-rc", "vbr", "-b:v", bitrate, "-maxrate", bitrate);
      else args.push("-rc", "vbr", "-cq", process.env.NVENC_CQ ?? "23", "-b:v", "0");
      // -forced-idr is NVENC's own switch and what lets the muxer mark the segments independent.
      args.push("-g", "48", "-force_key_frames", "expr:gte(t,n_forced*2)", "-forced-idr", "1");
    } else if (accel === "vaapi") {
      const resize = quality !== null ? `w=-2:h=min(${quality}\\,ih)` : "";
      const filters = this.vaapiScaling
        ? (quality !== null ? `scale_vaapi=${resize}:format=nv12` : "scale_vaapi=format=nv12")
        // Scaling on the processor is still far cheaper than encoding, so the encoder stays on the GPU.
        : ordinary ? `${ordinary},format=nv12,hwupload`
        : (quality !== null ? `scale=${resize},format=nv12,hwupload` : "format=nv12,hwupload");
      args.push("-vf", filters, "-c:v", "h264_vaapi");
      if (bitrate && this.vaapiBitrate) args.push("-b:v", bitrate, "-maxrate", bitrate);
      else args.push("-qp", vaapiQp);
      args.push("-g", "48", "-force_key_frames", "expr:gte(t,n_forced*2)");
    } else {
      if (ordinary ?? quality !== null) args.push("-vf", ordinary ?? `scale=-2:min(${quality}\\,ih)`);
      args.push("-c:v", "libx264", "-preset", process.env.FFMPEG_PRESET ?? "veryfast", "-crf", crf, "-pix_fmt", "yuv420p", "-force_key_frames", "expr:gte(t,n_forced*2)");
      if (bitrate) args.push("-maxrate", bitrate, "-bufsize", bitrate);
    }
    // Audio passthrough makes sense only for a remux. While the picture is transcoded, copied
    // E-AC-3 in particular can block fMP4 HLS initialisation ("codec frame size is not set").
    // AAC is the most reliable for web clients and converting it costs the NAS almost nothing.
    const selectedAudioCodec = selectedAudio?.codec ?? "";
    const passthroughAudio = this.audioCopied(session, offset);
    // AAC arrives from an HLS source or a transport stream in ADTS frames, and fMP4 wants it in ASC.
    // Copied through unchanged the muxer refuses every packet -- "Malformed AAC bitstream detected",
    // then "Error submitting a packet to the muxer" -- and FFmpeg dies before it writes the stream
    // line of the master playlist. The client is then handed a master with no CODECS and no
    // variant at all, which Chrome reports as bufferAddCodecError and Safari as refusing the
    // source outright. The filter only rewrites ADTS, so AAC that is already ASC passes by.
    const adtsToAsc = passthroughAudio && selectedAudioCodec === "aac"
      && (isPlaylistSource(session.stream, session.info) || isTransportStream(session.info))
      ? ["aac_adtstoasc"] : [];
    // The silence an encoder puts before the first sound would lie before the film, a time fMP4 cannot write.
    const soundFilters = [...adtsToAsc, ...(whole ? ["noise=drop=lt(pts\\,0)"] : [])];
    // The layout is named, not only counted: 5.1 with side speakers would need an AAC header Apple's decoder refuses.
    const convertedAudio = this.convertedChannels(session) === 6
      ? ["-c:a", "aac", "-af", "aformat=channel_layouts=5.1", "-ar", "48000", "-b:a", "448k"]
      : ["-c:a", "aac", "-ac", "2", "-b:a", "160k"];
    if (hasAudio) args.push(...(passthroughAudio ? ["-c:a", "copy"] : convertedAudio), ...(soundFilters.length ? ["-bsf:a", soundFilters.join(",")] : []));

    // fMP4 segments: the only way to let HEVC or AC3 through without re-encoding.
    // Embedded subtitles stay out of this mux: WebVTT in fMP4 HLS dies with "timescale not set".
    // Cut at every keyframe, a film told as a whole has one wherever its list does.
    args.push("-f", "hls", "-hls_time", whole ? "0.01" : "2", ...(whole ? ["-hls_segment_options", "movflags=+frag_discont"] : []), "-hls_list_size", "0", "-hls_playlist_type", "event",
      "-hls_segment_type", "fmp4", "-hls_flags", "independent_segments+temp_file", "-hls_fmp4_init_filename", "init.mp4",
      "-master_pl_name", "master.m3u8",
      "-var_stream_map", hasAudio ? "v:0,a:0" : "v:0",
      "-hls_segment_filename", path.join(directory, "seg-%v-%06d.m4s"), path.join(directory, "index-%v.m3u8"));
    if (session.capabilities.startsInside && !whole && offset > 0 && copyVideo && session.info?.video) args.push(...firstFrameArgs(`0:${variant ? variant.video : "v:0"}`));
    args.push(...textOutputs(session.texts, directory));
    return args;
  }

  /** Waits for the process to really end: while FFmpeg lives it writes segments and the directory cannot be deleted. */
  /** FFmpeg answers SIGTERM by exiting 255 without a word, which is indistinguishable from a
   *  conversion that died on its own unless we remember that we asked. */
  private stopping = new WeakSet<ChildProcess>();
  /** The pace of the run each session is playing from, for a player that reports a stall. */
  private monitors = new Map<string, ConversionMonitor>();

  pace(id: string) { return this.monitors.get(id)?.snapshot(); }

  private kill(session: Session): Promise<void> {
    const child = session.process;
    session.process = undefined;
    return this.killChild(child);
  }

  private killChild(child?: ChildProcess): Promise<void> {
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    this.stopping.add(child);
    return new Promise((resolve) => {
      const force = setTimeout(() => killMediaChild(child), 3000);
      const giveUp = setTimeout(() => resolve(), 6000);
      child.once("exit", () => { clearTimeout(force); clearTimeout(giveUp); resolve(); });
      killMediaChild(child, "SIGTERM");
    });
  }

  /** Deleting the directory a conversion is writing into takes the film down with it: the HLS
   *  muxer cannot rename its playlist and exits. Whoever asks, the one that is playing stays. */
  private async purge(directory: string, why = "cleanup") {
    // A conversion that has already died leaves its directory to be cleaned up -- the retry after
    // a failed hardware attempt depends on that. Only a process still writing there is protected.
    const playing = [...this.sessions.values()].find((session) =>
      session.directory === directory && !session.stopped
      && session.process !== undefined && session.process.exitCode === null && session.process.signalCode === null
      && !this.abandoned.has(session.process as ChildProcess));
    if (playing) {
      log("WARN", "Refused to delete the generation that is playing", { id: playing.id, generation: playing.generation, why });
      return;
    }
    log("DEBUG", "Deleting a playback directory", { directory, why });
    return this.purgeNow(directory);
  }

  private async purgeNow(directory: string) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try { await rm(directory, { recursive: true, force: true }); return; }
      catch { await sleep(200); }
    }
    log("WARN", "The session directory could not be cleaned up", { directory });
  }
}

import { hasDownloadRight } from "./account-roles.js";
import { connectivity, isOfflineError, OfflineError } from "./connectivity.js";
import { isIP } from "node:net";
import { addressRefusal } from "./address-policy.js";
import { AppError, messageKeyOf } from "./errors.js";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm, stat, statfs, unlink, writeFile, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { SegmentWriter } from "./segment-writer.js";
import { countWritten } from "./written-bytes.js";
import { addonAllowed } from "./addons.js";
import { addonIdentity, isAddonIdentity } from "./addon-identity.js";
import type { AddonDownloadSettings, AddonRecord, StreamItem, SubtitleItem } from "./types.js";
import { defaultDownloadSettings, fitTargetName, joinTarget, nameExtension, safeName, streamExtension, targetPath, type MediaInfo } from "./naming.js";
import { torrentKey } from "./download-selection.js";
import { episodeTag } from "./library.js";
import type { DownloadTargetSettings } from "./types.js";
import { homeNetworkName, safeFetch } from "./security.js";
import { renameWithRetry } from "./fs-retry.js";
import { log } from "./logger.js";
import { ffmpegPath, mediaStopping, trackMedia } from "./media-tools.js";
import { internalUrl, redactMediaText } from "./internal-url.js";
import { mediaResources } from "./media-resources.js";
import { onlineSourceOf } from "./online-source.js";
import { retryAfterMs } from "./outbound.js";
import {
  classifyFailure, connectionLost, describeFailure, expectedSize, HttpSourceError, IncompleteDownloadError, parseContentRange,
  retryDelayMs, SourceError, StorageError, storageHeadroom, storageMessage, storageResumeNeed,
} from "./download-policy.js";
import { isRetryableDebridFailure, type DebridAdvance } from "./debrid.js";
import { isRemoteMediaStream, openRemoteContent } from "./media-server-reference.js";
import { isMediaServerError, isMediaServerKind, REMOTE_LIBRARY_ID } from "./media-server-types.js";
import type { RemoteAccessSource } from "./media-server-access.js";
import {
  canonicalRemoteDownloadReference, canonicalRemoteDownloadSubtitles, isRemoteDownloadReference,
  isUnknownProviderRemoteDownloadReference, remoteDownloadAccessible, remoteDownloadKey,
  type RemoteDownloadReference, type RemoteDownloadSubtitle,
} from "./media-server-download.js";
import { playlistArgs } from "./probe.js";
import { defaultLibrary, foldPath, isInside, libraryPath, libraryVisible, parseLibraryPath, realTarget, relativeWithin, toPosix, type DefaultLibrarySettings, type LibraryRecord, type Viewer } from "./libraries.js";
import type { UserRecord } from "./users.js";
import {
  planSegments, segmentCount, segmentedBytes, segmentSize, usableSegments, type Segment,
} from "./download-segments.js";
import { readMediaBytes } from "./media-playlist.js";
import { preserveDamaged, readStateFile } from "./state-file.js";
import { SUBTITLE_MAX_BYTES } from "./subtitle-file.js";
import { subtitleVtt } from "./subtitle-text.js";
import type { DownloadDrainView, DownloadOrigin, DownloadSnapshot, DownloadStatus, DownloadWindow, DownloadWindowState, PauseReason, PublicDownload, QueueHalt } from "./api-types.js";
import { ByteRateLimiter, BYTES_PER_MBIT } from "./byte-rate.js";
import { parseDownloadWindow, serverTimeZone, windowOpen } from "./download-window.js";
import type {
  ExistingLocalCopyLookupResult,
  ExistingLocalCopyReference,
} from "./local-copy-admission.js";
import {
  parseDownloadSourceAdmissionSnapshotV1,
  SourceAdmissionValidationError,
  type SourceAdmissionSnapshotV1,
} from "./source-admission.js";
import {
  parseTravelContinuationCursorV1,
  type TravelContinuationCursorV1,
} from "./source-travel.js";
import {
  parseRulesContinuationCursorV1,
  type RulesContinuationCursorV1,
} from "./source-rules.js";
import { isExecutableDownloadProfile } from "./source-profiles.js";
import type { AppDatabase, Statement } from "./storage/app-database.js";
import { moveToMigrationBackup } from "./storage/hourly-counts.js";
import type {
  ProviderPriorityProfileResolution,
  ProviderPriorityProfileResolverInput,
  RulesProfileResolution,
  RulesProfileResolverInput,
  TravelProfileResolution,
  TravelProfileResolverInput,
} from "./source-profile-resolver.js";

export const HLS_STALL_MS = 5 * 60_000;
const HLS_MAX_MS = 12 * 60 * 60_000;

const O_NOFOLLOW = (constants as typeof constants & { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
const OPEN_RESUME = constants.O_RDWR | O_NOFOLLOW;
const OPEN_REPLACE = constants.O_RDWR | constants.O_CREAT | constants.O_TRUNC | O_NOFOLLOW;
const OPEN_RESERVE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW;
const OPEN_WRITE = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | O_NOFOLLOW;
const OPEN_APPEND = constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | O_NOFOLLOW;

/** Where downloaded subtitles go; `present` when the same text is already there. */
interface SubtitleClaim { target: string; present: boolean }
interface SubtitleFiles { target: string; partial: string; legacy?: string }

const withoutExtension = (file: string) => file.slice(0, file.length - path.extname(file).length);
const subtitleBeside = (video: string, language: string) => `${withoutExtension(video)}.${language}.vtt`;
const waitingSubtitles = (files: SubtitleFiles | undefined) =>
  files ? [files.partial, ...(files.legacy ? [files.legacy] : [])] : [];

export type { DownloadStatus, PauseReason, QueueHalt };
export type SubtitleMode = "off" | "optional" | "required";
/** How hard the requested audio language is. `strict` trusts only what ffprobe reads out of the
 *  file; `listed` lets the addon's own listing say so, for files that carry no language tag at
 *  all; `preferred` never rules a source out over the language, only ranks by it. */
export type AudioMode = "strict" | "listed" | "preferred";
export type DownloadSourceStrategy = "priority" | "largest";
export interface DownloadSelection {
  addonKeys: string[];
  sourceStrategy: DownloadSourceStrategy;
  audioLanguage: string;
  fallbackAudioLanguage?: string;
  /** Absent on a job queued before this existed, which was promised `strict`. */
  audioMode?: AudioMode;
  /** The language of the title itself, where its metadata names one. */
  titleLanguage?: string;
  subtitleMode: SubtitleMode;
  subtitleLanguage?: string;
  fallbackSubtitleLanguage?: string;
  targetSettings: DownloadTargetSettings;
}
export interface RemoteItemSource {
  libraryId: string;
  connectionId: string;
  itemId: string;
}
export const REMOTE_ITEM_VIDEO_PREFIX = "remote-item:";

export interface DownloadResolution {
  checkedCandidates: number;
  audioLanguage?: string;
  audioTrack?: number;
  fallbackUsed?: boolean;
  /** What established `audioLanguage`: the file's own tags, the addon listing, or nothing. */
  audioEvidence?: "probe" | "listing" | "metadata" | "none";
  subtitleLanguage?: string;
  subtitleTrack?: number;
  subtitleSource?: "embedded" | "addon";
  subtitleStatus?: "ready" | "missing";
}
/** A job without `stream` is lazy: the resolver picks a source for it only when the queue
 *  reaches it. `tried` guards against repeating addresses that already failed. */
export interface DownloadJob {
  id: string; title: string; stream?: StreamItem; media?: MediaInfo;
  /** Who asked for this job. A job queued before ownership existed belongs to
   *  the administrator the state migrated into. */
  ownerUserId?: string;
  source?: {
    type: string;
    videoId: string;
    tried: string[];
    selection?: DownloadSelection;
    remoteItem?: RemoteItemSource;
  };
  sourceAdmission?: SourceAdmissionSnapshotV1;
  travelCursor?: TravelContinuationCursorV1;
  rulesCursor?: RulesContinuationCursorV1;
  /** Hashes of the addon records that supplied the selected stream and subtitle. */
  sourceStreamAddonIdentity?: string;
  sourceSubtitleAddonIdentity?: string;
  sourceFallbackAttempts?: number;
  travelTemporaryFailures?: number;
  travelBudgetAttempts?: number;
  rulesTemporaryFailures?: number;
  rulesBudgetAttempts?: number;
  /** Present when a followed series queued the job, so the follow can be reconciled
   *  with the queue across restarts. */
  follow?: { followId: string; episodeKey: string; intent: string };
  /** Present only when the job copies one explicitly chosen remote original into a local
   *  library. The durable, session-free handle is what the transfer is re-proved against; the
   *  stream carries no address, so nothing sealed is ever persisted. */
  remoteDownload?: RemoteDownloadReference;
  subtitle?: SubtitleItem;
  resolution?: DownloadResolution;
  status: DownloadStatus; target: string; received: number; total?: number; speed: number;
  /** The library `target` lives in. Absent on a job queued before libraries existed, which
   *  belongs to the download directory. */
  libraryId?: string;
  /** When the job last started waiting for a library, and whether that library is one whose
   *  record is gone rather than one that is merely unreachable. */
  pausedAt?: string;
  libraryGone?: boolean;
  /** The rule that placed it, so the target can be chosen again when a library comes back. */
  targetSettings?: DownloadTargetSettings;
  error?: string;
  /** Catalogue key for `error`, so the interface can show it in the reader's language.
   *  A failure whose text is built from a source's own words carries none. */
  errorKey?: string;
  errorVars?: Record<string, string | number>;
  /** The error key of the last failure a notification was raised for, and how many were raised. */
  notifiedFailureKey?: string;
  notifiedFailureSeq?: number;
  retryCount?: number; pauseReason?: PauseReason; notBefore?: number;
  debrid?: { torrentId?: string; progress?: number; status?: string };
  /** When Real-Debrid was first asked to fetch this source; the timeout counts from here so a
   *  job that waits a long time in the queue is not failed before its torrent even started. */
  debridStartedAt?: string;
  /** Present only while a segmented transfer is unfinished; it is what lets each connection
   *  pick up at its own offset after a restart. */
  segments?: Segment[];
  /** The source advertised byte ranges and then ignored them. Segmenting it again would
   *  fail the same way, so every further attempt runs over one stream. */
  rangesIgnored?: boolean;
  /** The size came from the source itself, not from what the addon had claimed. Stored, so a
   *  resume after a restart can still tell that the source now serves another file. */
  sizeConfirmed?: boolean;
  createdAt: string; updatedAt: string; startedAt?: string; completedAt?: string;
  /** Set only when a queued profile job finishes by pointing at an adequate existing file. */
  reusedLocalCopy?: true;
  /** A one-off Download now instruction that outlives pauses but not the job itself. */
  windowExempt?: true;
}

/** The names a viewer may see for where a job's file comes from. */
export function downloadOrigin(job: Pick<DownloadJob, "stream" | "remoteDownload" | "reusedLocalCopy">): DownloadOrigin | undefined {
  if (job.reusedLocalCopy) return { localCopy: true };
  if (job.remoteDownload) {
    return isMediaServerKind(job.remoteDownload.provider) ? { remote: job.remoteDownload.provider } : undefined;
  }
  const { stream } = job;
  if (!stream) return undefined;
  const addon = stream.addonName?.trim();
  const debrid = !stream.url && Boolean(stream.infoHash);
  if (!addon && !debrid) return undefined;
  return { ...(addon ? { addon } : {}), ...(debrid ? { debrid: true as const } : {}) };
}

/** Queueing onto the NAS is a right an administrator hands out. */
export const mayDownloadToLibrary = (user: Pick<UserRecord, "role" | "permissions" | "child">): boolean =>
  hasDownloadRight(user, "downloadToLibrary");

/** The same rule for saving to the device at the keyboard, which is on by default. */
export const mayDownloadToDevice = (user: Pick<UserRecord, "role" | "permissions" | "child">): boolean =>
  hasDownloadRight(user, "downloadToDevice");

/** Detect native provenance without trusting public capability fields. */
export const isRemoteDownloadSource = (stream: Pick<StreamItem, "url"> | undefined): boolean =>
  isRemoteMediaStream(stream ?? {});

export const remoteDownloadRefused = (): AppError =>
  new AppError("This library is read-only.", "library.readOnly", 403);

/** The address a remote job persists in place of the sealed source it was queued with. It is
 *  never fetched and never leaves the server: it exists so the naming, extension and file
 *  bookkeeping the queue already does keep working. */
export const REMOTE_DOWNLOAD_MARKER = "remote-download:original";

/** The stream a remote job keeps: the safe name and size, and the marker in place of the sealed
 *  address. Nothing sealed, ephemeral or credential-bearing survives into the queue file. */
export const remoteDownloadStream = (stream: StreamItem): StreamItem => ({
  ...(stream.name === undefined ? {} : { name: stream.name }),
  ...(stream.title === undefined ? {} : { title: stream.title }),
  url: REMOTE_DOWNLOAD_MARKER,
  behaviorHints: {
    ...(stream.behaviorHints?.filename ? { filename: stream.behaviorHints.filename } : (stream.name ? { filename: stream.name } : {})),
    ...(stream.behaviorHints?.videoSize === undefined ? {} : { videoSize: stream.behaviorHints.videoSize }),
  },
});

/** What the owner-bound check reads: the account that asked for the job, the addons and the
 *  libraries as they stand at this moment. Structural, so this module stays free of the store. */
export interface DownloadOwnerScope {
  owner?: Pick<UserRecord, "id" | "role" | "disabled" | "permissions">;
  addons: AddonRecord[];
  libraries: LibraryRecord[];
  /** The remote-side records a queued remote copy is checked against. Absent means every
   *  remote job is refused, so a caller that has not been taught about them cannot admit one. */
  remoteAccess?: RemoteAccessSource;
}

const isTravelSnapshot = (
  snapshot: SourceAdmissionSnapshotV1 | undefined,
): snapshot is SourceAdmissionSnapshotV1 =>
  snapshot?.profile.template === "travel";

export const isExecutableDownloadSnapshot = (
  snapshot: SourceAdmissionSnapshotV1 | undefined,
): snapshot is SourceAdmissionSnapshotV1 =>
  snapshot?.operation === "downloadToLibrary" && isExecutableDownloadProfile(snapshot.profile);

/** FFmpeg input options for an HLS source that is already behind the media proxy. */
export function proxiedPlaylistInput(source: string, playlistFlags: string[]): string[] {
  return ["-protocol_whitelist", "http,tcp,crypto", ...playlistFlags, "-i", source];
}

export const isSelectedProfileJob = (
  job: Pick<DownloadJob, "sourceAdmission" | "stream">,
): boolean => isExecutableDownloadSnapshot(job.sourceAdmission) && job.stream !== undefined;

/** The library a job writes into, where it is named. A resolved job carries it on `libraryId`;
 *  an unresolved one names it in its qualified target, in the rule it was queued with, or --
 *  for a lazy job that has not picked a source yet -- only in the selection it will resolve
 *  against. */
export const jobLibraryId = (job: Pick<DownloadJob, "libraryId" | "target" | "targetSettings" | "source">): string | undefined =>
  job.libraryId ?? (job.target ? parseLibraryPath(job.target)?.libraryId : undefined)
    ?? job.targetSettings?.libraryId ?? job.source?.selection?.targetSettings.libraryId;

const knownKindOf = (
  job: Pick<DownloadJob, "media" | "source">,
): "movie" | "series" | undefined => {
  if (job.media?.kind === "episode") return "series";
  if (job.media?.kind === "movie") return "movie";
  if (job.source?.type === "series") return "series";
  if (job.source?.type === "movie") return "movie";
  return undefined;
};

const libraryAcceptsKind = (library: LibraryRecord, kind: "movie" | "series"): boolean =>
  library.type === "mixed" || library.type === kind;

/** The library a rule that names no library lands in. The door, a follow's automatic rule and
 *  the queue all resolve it through this one function, so all three name the same library:
 *  the default for the kind, with read-only libraries left out because a download is never
 *  written to one. */
export const defaultDownloadLibrary = (libraries: LibraryRecord[], settings: DefaultLibrarySettings, kind: "movie" | "series"): LibraryRecord | undefined =>
  defaultLibrary(libraries.filter((library) => !library.readOnly), settings, kind === "series" ? "episode" : "movie");

/**
 * The owner-bound check, answered from the current state every time it is asked because a
 * queued job outlives the request that queued it: the account must still exist and may queue,
 * the source addon must be allowed to it and enabled, and the target library must be visible
 * to it, enabled, writable and accepting the job's kind. A part whose subject is not chosen yet
 * is left to the moment it is known -- a lazy job has no source until the resolver picks one,
 * and a library that has been removed is waited for -- so the check is asked again once they are.
 */
export function ownerMayDownload(scope: DownloadOwnerScope, job: { stream?: StreamItem; subtitle?: SubtitleItem; remoteDownload?: RemoteDownloadReference; media?: MediaInfo; libraryId?: string; target?: string; targetSettings?: DownloadTargetSettings; source?: DownloadJob["source"]; sourceAdmission?: SourceAdmissionSnapshotV1; sourceStreamAddonIdentity?: string; sourceSubtitleAddonIdentity?: string }): boolean {
  const owner = scope.owner;
  if (!owner || owner.disabled || !mayDownloadToLibrary(owner)) return false;
  // A raw sealed address is never a queued source: a remote copy is identified by its own
  // reference, never by the session-bound seal it was captured from.
  if (isRemoteDownloadSource(job.stream)) return false;
  if (job.subtitle && isRemoteMediaStream({ url: job.subtitle.url })) return false;
  if (job.remoteDownload !== undefined) {
    if (!isRemoteDownloadReference(job.remoteDownload) || job.remoteDownload.ownerUserId !== owner.id) return false;
    const remote = scope.remoteAccess;
    if (!remote || !remoteDownloadAccessible(remote, job.remoteDownload, owner.id)) return false;
  }
  const viewer: Viewer = { id: owner.id, role: owner.role };
  // Both resolved addons, or every selected source while a lazy job is still unresolved.
  const addonKeys = job.stream || !job.source?.selection
    ? [job.stream?.addonKey, job.subtitle?.addonKey]
    : [...job.source.selection.addonKeys, job.subtitle?.addonKey];
  for (const addonKey of new Set(addonKeys)) {
    if (!addonKey) continue;
    const addon = scope.addons.find((item) => item.key === addonKey);
    if (!addon?.enabled || !addonAllowed(addon, viewer)) return false;
  }
  if (isExecutableDownloadSnapshot(job.sourceAdmission) && job.stream && !job.remoteDownload) {
    const streamAddon = job.stream.addonKey
      ? scope.addons.find((item) => item.key === job.stream!.addonKey)
      : undefined;
    if (!streamAddon
      || !isAddonIdentity(job.sourceStreamAddonIdentity)
      || addonIdentity(streamAddon) !== job.sourceStreamAddonIdentity) return false;
    const subtitleKey = job.subtitle?.addonKey;
    if (subtitleKey === undefined) {
      if (job.sourceSubtitleAddonIdentity !== undefined) return false;
    } else {
      const subtitleAddon = scope.addons.find((item) => item.key === subtitleKey);
      if (!subtitleAddon
        || !isAddonIdentity(job.sourceSubtitleAddonIdentity)
        || addonIdentity(subtitleAddon) !== job.sourceSubtitleAddonIdentity) return false;
    }
  }
  const libraryId = jobLibraryId({ libraryId: job.libraryId, target: job.target ?? "", targetSettings: job.targetSettings, source: job.source });
  if (libraryId !== undefined && REMOTE_LIBRARY_ID.test(libraryId)) return false;
  const library = libraryId ? scope.libraries.find((item) => item.id === libraryId) : undefined;
  if (job.remoteDownload && !library) return false;
  if (library && (!libraryVisible(library, viewer) || !library.enabled || Boolean(library.readOnly))) return false;
  const kind = knownKindOf({ media: job.media, source: job.source });
  if (library && kind && !libraryAcceptsKind(library, kind)) return false;
  return true;
}

/** The owner travels with the source: a job is picked up long after the request that queued
 *  it, and choosing between candidates means asking addons. Which addons may be asked is the
 *  owner's business, so the resolver cannot be given the source alone. */
export type StreamResolver = (source: NonNullable<DownloadJob["source"]>, ownerUserId: string | undefined, signal: AbortSignal) => Promise<{
  stream: StreamItem;
  settings: AddonDownloadSettings;
  subtitle?: SubtitleItem;
  resolution?: DownloadResolution;
} | undefined>;
export type TravelProfileResolver = (
  input: TravelProfileResolverInput,
) => Promise<TravelProfileResolution>;
export type ProviderPriorityProfileResolver = (
  input: ProviderPriorityProfileResolverInput,
) => Promise<ProviderPriorityProfileResolution>;
export type RulesProfileResolver = (
  input: RulesProfileResolverInput,
) => Promise<RulesProfileResolution>;
export interface DebridEngine {
  configured: () => boolean;
  advance: (input: {
    infoHash: string;
    fileIdx?: number;
    torrentId?: string;
    exactFile?: boolean;
    onFirstStatus?: (status: string) => void | Promise<void>;
  }) => Promise<DebridAdvance>;
}

/** The backend a queued remote copy runs on. It is the only way such a job may open bytes or
 *  re-prove its original, so the queue never reaches an upstream address itself. `current` is a
 *  synchronous local check of the owner, its grant, the connection generation and the target; a
 *  false answer pauses the job before any byte or commit. */
export interface RemoteDownloadBackend {
  current(job: DownloadJob): boolean;
  versionStamp(job: DownloadJob, signal: AbortSignal): Promise<string | undefined>;
  open(job: DownloadJob, args: { method: "GET" | "HEAD"; range?: string }, signal: AbortSignal): Promise<Response>;
  revalidate(job: DownloadJob, signal: AbortSignal): Promise<void>;
  readSubtitle(job: DownloadJob, subtitle: RemoteDownloadSubtitle, signal: AbortSignal): Promise<{ bytes: Uint8Array; contentType: string }>;
}

export interface ExistingLocalCopyAdmission {
  ownerUserId: string | undefined;
  source: Pick<NonNullable<DownloadJob["source"]>, "type" | "videoId" | "selection" | "remoteItem">;
  media: MediaInfo | undefined;
  sourceAdmission: SourceAdmissionSnapshotV1;
}

export interface QueuedExistingLocalCopyLookup {
  ownerUserId: string | undefined;
  source: Pick<NonNullable<DownloadJob["source"]>, "type" | "videoId" | "selection" | "remoteItem">;
  media: MediaInfo | undefined;
  sourceAdmission: SourceAdmissionSnapshotV1;
}

type DrainEntry = { id: string; owner: string | undefined };

type DrainRun = {
  startedAt: string;
  completed: Map<string, DrainEntry>;
  failed: Map<string, DrainEntry>;
};

type QueueDrain = {
  id: string;
  at: string;
  completed: DrainEntry[];
  failed: DrainEntry[];
  paused: DrainEntry[];
};

export type PendingDownloadOutcome =
  | { outcome: "queued"; job: Omit<PublicDownload, "order"> }
  | { outcome: "presentLocally"; copy: ExistingLocalCopyReference }
  | { outcome: "unresolved" };

export type PendingAdmissionOutcome =
  | { outcome: "queued"; job: Omit<PublicDownload, "order"> }
  | { outcome: "alreadyQueued" }
  | { outcome: "presentLocally" }
  | { outcome: "unresolved" };

type PendingAdmissionResult =
  | PendingDownloadOutcome
  | { outcome: "alreadyQueued" };

type PendingSource = {
  type: string;
  videoId: string;
  selection?: DownloadSelection;
  remoteItem?: RemoteItemSource;
};

export interface PendingAdmissionRequest {
  title: string;
  source: PendingSource;
  media: MediaInfo | undefined;
  sourceAdmissionInput?: unknown;
}

export interface QueueHooks {
  now?: () => number;
  downloadWindow?: () => DownloadWindow | undefined;
  timeZone?: () => string;
  windowCheckMs?: number;
  /** Every configured library, so a qualified target can be turned back into a root. */
  libraries?: () => LibraryRecord[];
  /** Where a rule that names no library goes: the default for the kind. */
  defaultLibrary?: (kind: "movie" | "series") => LibraryRecord | undefined;
  /** One library by id with its reachability refreshed -- what a paused job waits for. */
  libraryState?: (libraryId: string) => Promise<LibraryRecord | undefined>;
  /** How long a job waits for a library whose record is gone -- a folder removed without
   *  forgetting comes back with the same id when it is added again -- before it takes the
   *  default instead. A library that is merely away is waited for without a deadline. */
  libraryWaitMs?: number;
  /** How often a job paused for a library asks whether it is back. */
  libraryRetryMs?: number;
  freeSpace?: (dir: string) => Promise<{ freeBytes?: number; totalBytes?: number }>;
  createWriteStream?: (file: string, options: { flags: string }) => NodeJS.WritableStream;
  /** Replaces only the final video rename, so tests can hold publication open. */
  renamePublication?: (from: string, to: string) => Promise<void>;
  /** Replaces the unlink used by strict partial cleanup, so failures can be injected portably. */
  unlinkFile?: (file: string) => Promise<void>;
  /** Writes the queue's own state file; tests use it to fail one particular write. */
  writeState?: (file: string, data: string) => Promise<void>;
  /** How long a failed best-effort save waits before it is tried again. */
  saveRetryMs?: number;
  stallInitialMs?: number;
  stallTransferMs?: number;
  spaceCheckMs?: number;
  /** How many connections one file is split across. */
  segments?: () => number;
  notifications?: QueueNotificationHook;
  /** Every unfinished job comes back paused by the user instead of running again: a test
   *  instance on a copy of the data, or a server on a restored backup, must not repeat on its
   *  own what was done since the copy was taken. */
  holdOnLoad?: boolean;
  /** Bytes per second shared by every running transfer. `0` or absent means no limit. */
  speedLimit?: () => number;
  /** The backend a remote original copy runs on. Absent means no remote copy can be admitted
   *  or run, which is what every queue built before this feature had. */
  remoteDownload?: RemoteDownloadBackend;
  /** How often a running remote copy re-proves its original upstream, and how long one cycle may
   *  take. Never more aggressive than the playback cadence: the values are clamped below. */
  remoteRevalidateMs?: number;
  remoteRevalidateTimeoutMs?: number;
  retryDelay?: (retryCount: number, retryAfterMs?: number) => number;
  debrid?: DebridEngine;
  rememberDebridReady?: (infoHash: string) => void | Promise<void>;
  debridPollMs?: number;
  debridRetryMs?: number;
  debridTimeoutMs?: number;
  /** Who owns a job queued before ownership existed: the administrator the single-account
   *  state migrated into. Read at every use rather than migrated into the queue file. */
  legacyOwnerId?: () => string | undefined;
  /** The owner-bound check, with the account, the addons and the libraries as they are now.
   *  A refusal pauses the job instead of failing it, so its place is kept for when the
   *  permission comes back. Absent in a queue built without accounts: nothing gates it. */
  ownerAllowed?: (job: DownloadJob) => boolean | Promise<boolean>;
  /** Whether a destination path may still be written through the named library for its owner. */
  targetAllowed?: (library: LibraryRecord, relative: string, ownerUserId: string | undefined) => boolean;
  /** A profile admission may skip a bulk download when an acceptable local copy already exists. */
  existingLocalCopy?: (
    input: ExistingLocalCopyAdmission,
  ) => ExistingLocalCopyLookupResult | Promise<ExistingLocalCopyLookupResult>;
  /** A queued profile job may finish by reference when an adequate local copy appeared while it waited. */
  existingLocalCopyForQueue?: (
    input: QueuedExistingLocalCopyLookup,
  ) => ExistingLocalCopyLookupResult | Promise<ExistingLocalCopyLookupResult>;
  /** Whether an account can see a library. Lets a duplicate in another account's finished
   *  job be reported only when the asker could find that file anyway. */
  ownerSeesLibrary?: (ownerUserId: string | undefined, libraryId: string) => boolean;
  /** A job is about to be dropped. A throw refuses the removal, so a follow can record the
   *  skip before the row is touched. */
  beforeRemove?: (job: Readonly<DownloadJob>, reason: "user" | "account") => Promise<void>;
  /** The finished rows that `clearCompleted` is about to drop, before they go. */
  beforeClearCompleted?: (jobs: ReadonlyArray<Readonly<DownloadJob>>) => Promise<void>;
}

export interface QueueJobTransition {
  job: Readonly<DownloadJob>;
  owner: string | undefined;
  status: "completed" | "failed";
  failureSeq?: number;
}

export type QueueNotice =
  | {
      kind: "finished";
      drainId: string;
      completed: ReadonlyArray<{ id: string; owner: string | undefined }>;
      failed: ReadonlyArray<{ id: string; owner: string | undefined }>;
    }
  | { kind: "halted"; at: string }
  | { kind: "resumed" };

export interface QueueNotificationStage {
  statements: Statement[];
  /** Failed transitions (by job id) that produced statements: their key is recorded on the job. */
  failuresNotified: string[];
  /** Called once after the batch committed. */
  committed(): void;
}

export interface QueueNotificationHook {
  stage(input: { transitions: QueueJobTransition[]; notices: QueueNotice[] }): QueueNotificationStage;
}

const exists = async (file: string) => { try { await stat(file); return true; } catch { return false; } };
const MiB = 1024 ** 2;

const SOURCE_ADMISSION_RUNTIME_UNAVAILABLE = {
  message: "The admitted source profile cannot run in the legacy download runtime.",
  key: "err.noMatchingSource",
};

class SourceAdmissionRuntimeUnavailable extends SourceError {
  constructor() {
    super(SOURCE_ADMISSION_RUNTIME_UNAVAILABLE.message, SOURCE_ADMISSION_RUNTIME_UNAVAILABLE.key);
    this.name = "SourceAdmissionRuntimeUnavailable";
  }
}

class RuleSizeError extends SourceError {
  constructor() {
    super("The source is outside the rule's size range.");
    this.name = "RuleSizeError";
  }
}

const supportsTravelCursor = (
  job: Pick<DownloadJob, "sourceAdmission" | "stream" | "source">,
  snapshot: SourceAdmissionSnapshotV1 | undefined = job.sourceAdmission,
): boolean => isTravelSnapshot(snapshot) && job.stream === undefined && Boolean(job.source);

const supportsRulesCursor = (
  job: Pick<DownloadJob, "sourceAdmission" | "stream" | "source">,
  snapshot: SourceAdmissionSnapshotV1 | undefined = job.sourceAdmission,
): boolean => snapshot?.profile.template === "rules" && job.stream === undefined && Boolean(job.source);

const PRIVATE_STATE_ALIASES = [
  ["sourceStreamAddonIdentity", "travelStreamAddonIdentity"],
  ["sourceSubtitleAddonIdentity", "travelSubtitleAddonIdentity"],
  ["sourceFallbackAttempts", "travelSourceFallbackAttempts"],
] as const;

const normalizePrivateStateAliases = (
  rawJob: Record<string, unknown>,
  snapshot: SourceAdmissionSnapshotV1 | undefined,
): void => {
  for (const [canonical, legacy] of PRIVATE_STATE_ALIASES) {
    const hasCanonical = Object.hasOwn(rawJob, canonical);
    const hasLegacy = Object.hasOwn(rawJob, legacy);
    if (hasCanonical && hasLegacy) throw new Error(`The ${canonical} state is ambiguous.`);
    if (!hasLegacy) continue;
    if (!isTravelSnapshot(snapshot)) throw new Error(`The ${legacy} state is Travel-only.`);
    rawJob[canonical] = rawJob[legacy];
    delete rawJob[legacy];
  }
};

const validateSelectedAddonIdentities = (
  rawJob: Record<string, unknown>,
  snapshot: SourceAdmissionSnapshotV1 | undefined,
): void => {
  const hasStreamIdentity = Object.hasOwn(rawJob, "sourceStreamAddonIdentity");
  const hasSubtitleIdentity = Object.hasOwn(rawJob, "sourceSubtitleAddonIdentity");
  if (!hasStreamIdentity && !hasSubtitleIdentity) return;

  const stream = rawJob.stream;
  const subtitle = rawJob.subtitle;
  if (!isExecutableDownloadSnapshot(snapshot)
    || stream === null
    || typeof stream !== "object"
    || typeof (stream as { addonKey?: unknown }).addonKey !== "string"
    || !isAddonIdentity(rawJob.sourceStreamAddonIdentity)) {
    throw new Error("The selected addon identity is misplaced or malformed.");
  }

  const subtitleAddonKey = subtitle !== null && typeof subtitle === "object"
    ? (subtitle as { addonKey?: unknown }).addonKey
    : undefined;
  if (subtitleAddonKey === undefined) {
    if (hasSubtitleIdentity) throw new Error("The selected subtitle addon identity is misplaced.");
    return;
  }
  if (typeof subtitleAddonKey !== "string" || !isAddonIdentity(rawJob.sourceSubtitleAddonIdentity)) {
    throw new Error("The selected subtitle addon identity is misplaced or malformed.");
  }
};

const isHttpDownloadUrl = (value: unknown): value is string => {
  if (typeof value !== "string" || value.trim() === "") return false;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
};

/** What a job paused on a missing permission carries: the interface translates the key, and
 *  the English text is the fallback for a client that does not know it. */
const PERMISSION_PAUSE = {
  message: "Paused: the permission for this download is gone.",
  key: "download.pausedNoPermission",
};

/** The rule's library is not there to be written to right now. Not a failure: the job waits,
 *  because sending one title to a fallback root would scatter a season across two libraries.
 *  `gone` marks the stricter case, a library whose record is not there at all. */
export class LibraryUnavailableError extends Error {
  constructor(readonly libraryId: string, readonly gone = false) {
    super(`The library ${libraryId} is not available.`);
    this.name = "LibraryUnavailableError";
  }
}

const libraryUsable = (library: LibraryRecord) => library.enabled && !library.readOnly && !library.unreachable;

/** No usable library accepts this kind, so the download has nowhere to go. It is refused
 *  rather than dropped into the download directory, which is a place nobody chose. The queue
 *  entry points let this reach the caller; a job already mid-pump fails on it instead. */
export class NoLibraryForKindError extends AppError {
  constructor(kind: "movie" | "series") {
    super(
      kind === "series" ? "No library takes series." : "No library takes films.",
      kind === "series" ? "err.noLibraryForSeries" : "err.noLibraryForMovies",
    );
    this.name = "NoLibraryForKindError";
  }
}

/** An explicitly chosen library went away and its deadline passed. Unlike a rule, the user's
 *  choice is not redirected to the default: the job fails rather than lands somewhere else. */
class ChosenLibraryGoneError extends AppError {
  constructor() {
    super("The library chosen for this download is gone.", "err.chosenLibraryGone");
    this.name = "ChosenLibraryGoneError";
  }
}

class HiddenNestedTargetError extends AppError {
  constructor() {
    super("That folder is not in the library.", "err.targetFolderMissing");
    this.name = "HiddenNestedTargetError";
  }
}

class UnsafeDownloadTargetError extends AppError {
  constructor() {
    super(
      "The download target leaves its library through a symbolic link.",
      "err.invalidPath",
      409,
    );
    this.name = "UnsafeDownloadTargetError";
  }
}

/** How long a job waits for a library whose record has gone before taking the default. A folder
 *  removed without forgetting comes back with the same id when it is added again, which is
 *  usually a matter of a minute; half an hour of patience covers a mistake, and after that a
 *  queue that never moves is worse than a file in the default library. */
export const LIBRARY_WAIT_MS = 30 * 60_000;

/** The cadence a running remote copy re-proves its original, matching the playback guard so a
 *  download is never re-checked harder than a remote film being watched. */
const REMOTE_REVALIDATE_MS = 30_000;
const REMOTE_REVALIDATE_TIMEOUT_MS = 5_000;
/** Progress is recoverable from the `.part` file and segment positions, so it does not need the
 *  same durability cadence as admission or a terminal transition. This bounds a burst of
 *  progress events to one full-history checkpoint per interval. */
export const PROGRESS_SAVE_MS = 30_000;
/** A failed save is usually a Windows lock (antivirus, indexer, backup) that ends in a moment;
 *  without another try the state on disk would stay behind until some later change. */
const SAVE_RETRY_MS = 2_000;
export const SOURCE_FALLBACK_ATTEMPT_LIMIT = 8;
const TRAVEL_TEMPORARY_FAILURE_LIMIT = 3;
const TRAVEL_BUDGET_ATTEMPT_LIMIT = 1_000;
const RULES_TEMPORARY_FAILURE_LIMIT = 3;
const RULES_BUDGET_ATTEMPT_LIMIT = 1_000;

const boundedMs = (value: number | undefined, fallback: number, max: number): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 1 ? Math.min(Math.floor(value), max) : fallback;

/** Raised when the owner, its grant or the target is no longer there mid-transfer. The work is
 *  right, only the right behind it is gone, so the job pauses with its partial file kept. */
class RemotePermissionLost extends Error {
  constructor() {
    super("The permission for this download is gone.");
    this.name = "RemotePermissionLost";
  }
}

class PublicationWithdrawalError extends Error {
  constructor(readonly cleanupError: unknown) {
    super(cleanupError instanceof Error ? cleanupError.message : String(cleanupError));
    this.name = "PublicationWithdrawalError";
  }
}

type PublicationGate =
  | { status: "allowed" }
  | { status: "permission" }
  | { status: "stopped" }
  | { status: "library"; error: LibraryUnavailableError };

type OwnerRefusal =
  | { reason: "permission" }
  | { reason: "library"; error: LibraryUnavailableError };

/** Blocks are counted in fragments. A folder Docker Desktop shares from its host prefers far
 *  larger transfers, and that size would report a disk hundreds of times bigger than it is. */
export function spaceOf(info: { bavail: number; blocks: number; bsize: number; frsize?: number }) {
  const block = info.frsize || info.bsize;
  return { freeBytes: info.bavail * block, totalBytes: info.blocks * block };
}

export async function volumeSpace(target: string): Promise<{ freeBytes?: number; totalBytes?: number }> {
  try {
    return spaceOf(await statfs(target));
  } catch {
    return {};
  }
}

interface QueueWriteChange {
  apply: () => void | Promise<void>;
  revert: () => void;
}

const DOWNLOAD_QUEUE_DOMAIN = "downloads";
const DOWNLOAD_JOB_UPSERT = "INSERT INTO download_jobs (id, position, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET position = excluded.position, data = excluded.data";

function parseQueueJobs(parsed: unknown): DownloadJob[] {
  if (!Array.isArray(parsed)) throw new Error("The queue state is not a list.");
  const canonicalSnapshots: Array<{ index: number; snapshot: SourceAdmissionSnapshotV1 }> = [];
  const canonicalCursors: Array<{ index: number; cursor: TravelContinuationCursorV1 }> = [];
  const canonicalRulesCursors: Array<{ index: number; cursor: RulesContinuationCursorV1 }> = [];
  const canonicalSourceFallbackAttempts: Array<{ index: number; attempts: number }> = [];
  const canonicalTemporaryFailures: Array<{ index: number; failures: number }> = [];
  const canonicalBudgetAttempts: Array<{ index: number; attempts: number }> = [];
  const canonicalRulesTemporaryFailures: Array<{ index: number; failures: number }> = [];
  const canonicalRulesBudgetAttempts: Array<{ index: number; attempts: number }> = [];
  for (const [index, rawJob] of parsed.entries()) {
    if (rawJob === null || typeof rawJob !== "object") continue;
    const row = rawJob as Record<string, unknown>;
    if (Object.hasOwn(row, "notifiedFailureKey") && typeof row.notifiedFailureKey !== "string") {
      delete row.notifiedFailureKey;
    }
    if (Object.hasOwn(row, "notifiedFailureSeq")
      && (typeof row.notifiedFailureSeq !== "number" || !Number.isSafeInteger(row.notifiedFailureSeq) || row.notifiedFailureSeq < 0)) {
      delete row.notifiedFailureSeq;
    }
    const snapshot = Object.hasOwn(rawJob, "sourceAdmission")
      ? parseDownloadSourceAdmissionSnapshotV1((rawJob as { sourceAdmission: unknown }).sourceAdmission)
      : undefined;
    normalizePrivateStateAliases(row, snapshot);
    if (snapshot) canonicalSnapshots.push({ index, snapshot });
    validateSelectedAddonIdentities(row, snapshot);
    const cursor = Object.hasOwn(rawJob, "travelCursor")
      ? parseTravelContinuationCursorV1((rawJob as { travelCursor: unknown }).travelCursor)
      : undefined;
    if (cursor !== undefined) {
      if (!supportsTravelCursor(rawJob as DownloadJob, snapshot)) {
        throw new Error("The Travel continuation cursor is misplaced.");
      }
      canonicalCursors.push({ index, cursor });
    }
    const rulesCursor = Object.hasOwn(rawJob, "rulesCursor")
      ? parseRulesContinuationCursorV1((rawJob as { rulesCursor: unknown }).rulesCursor)
      : undefined;
    if (rulesCursor !== undefined) {
      if (!supportsRulesCursor(rawJob as DownloadJob, snapshot)) {
        throw new Error("The rules continuation cursor is misplaced.");
      }
      canonicalRulesCursors.push({ index, cursor: rulesCursor });
    }
    if (Object.hasOwn(rawJob, "sourceFallbackAttempts")) {
      const attempts = (rawJob as { sourceFallbackAttempts: unknown }).sourceFallbackAttempts;
      if (!isExecutableDownloadSnapshot(snapshot) || typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 0
        || attempts > SOURCE_FALLBACK_ATTEMPT_LIMIT) {
        throw new Error("The selected source fallback count is invalid.");
      }
      canonicalSourceFallbackAttempts.push({ index, attempts });
    }
    if (Object.hasOwn(rawJob, "travelTemporaryFailures")) {
      const failures = (rawJob as { travelTemporaryFailures: unknown }).travelTemporaryFailures;
      if (cursor === undefined || typeof failures !== "number" || !Number.isSafeInteger(failures) || failures < 0
        || failures > TRAVEL_TEMPORARY_FAILURE_LIMIT) {
        throw new Error("The Travel temporary-failure count is invalid.");
      }
      canonicalTemporaryFailures.push({ index, failures });
    }
    if (Object.hasOwn(rawJob, "travelBudgetAttempts")) {
      const attempts = (rawJob as { travelBudgetAttempts: unknown }).travelBudgetAttempts;
      if (cursor === undefined || typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 0
        || attempts > TRAVEL_BUDGET_ATTEMPT_LIMIT) {
        throw new Error("The Travel budget-attempt count is invalid.");
      }
      canonicalBudgetAttempts.push({ index, attempts });
    }
    if (Object.hasOwn(rawJob, "rulesTemporaryFailures")) {
      const failures = (rawJob as { rulesTemporaryFailures: unknown }).rulesTemporaryFailures;
      if (rulesCursor === undefined || typeof failures !== "number" || !Number.isSafeInteger(failures) || failures < 0
        || failures > RULES_TEMPORARY_FAILURE_LIMIT) {
        throw new Error("The rules temporary-failure count is invalid.");
      }
      canonicalRulesTemporaryFailures.push({ index, failures });
    }
    if (Object.hasOwn(rawJob, "rulesBudgetAttempts")) {
      const attempts = (rawJob as { rulesBudgetAttempts: unknown }).rulesBudgetAttempts;
      if (rulesCursor === undefined || typeof attempts !== "number" || !Number.isSafeInteger(attempts) || attempts < 0
        || attempts > RULES_BUDGET_ATTEMPT_LIMIT) {
        throw new Error("The rules budget-attempt count is invalid.");
      }
      canonicalRulesBudgetAttempts.push({ index, attempts });
    }
    if (Object.hasOwn(rawJob, "reusedLocalCopy")) {
      const entry = rawJob as Record<string, unknown>;
      const source = entry.source as Record<string, unknown> | undefined;
      const target = typeof entry.target === "string" ? parseLibraryPath(entry.target) : undefined;
      if (entry.reusedLocalCopy !== true || entry.status !== "completed"
        || !Object.hasOwn(entry, "sourceAdmission")
        || !source || typeof source !== "object" || Array.isArray(source)
        || typeof source.type !== "string" || typeof source.videoId !== "string"
        || Object.hasOwn(entry, "stream")
        || !target || typeof entry.libraryId !== "string" || target.libraryId !== entry.libraryId) {
        throw new Error("The reused local-copy marker is misplaced.");
      }
    }
  }
  const jobs = parsed as DownloadJob[];
  for (const { index, snapshot } of canonicalSnapshots) jobs[index]!.sourceAdmission = snapshot;
  for (const { index, cursor } of canonicalCursors) jobs[index]!.travelCursor = cursor;
  for (const { index, cursor } of canonicalRulesCursors) jobs[index]!.rulesCursor = cursor;
  for (const { index, attempts } of canonicalSourceFallbackAttempts) jobs[index]!.sourceFallbackAttempts = attempts;
  for (const { index, failures } of canonicalTemporaryFailures) jobs[index]!.travelTemporaryFailures = failures;
  for (const { index, attempts } of canonicalBudgetAttempts) jobs[index]!.travelBudgetAttempts = attempts;
  for (const { index, failures } of canonicalRulesTemporaryFailures) jobs[index]!.rulesTemporaryFailures = failures;
  for (const { index, attempts } of canonicalRulesBudgetAttempts) jobs[index]!.rulesBudgetAttempts = attempts;
  return jobs;
}

/** With the server offline an empty or failed lookup says nothing about the sources: the addons
 *  could not be asked. The job waits for the connection instead of failing over it. */
const assertAnswerCounts = (outcome: string) => {
  if (connectivity.state === "offline" && (outcome === "noMatch" || outcome === "temporaryFailure")) throw new OfflineError();
};

/** Whether a job's bytes come over the internet, so that an outage of it explains a lost connection.
 *  A media server may be on either side; waiting for it costs nothing. */
const beyondHome = (job: DownloadJob): boolean => {
  if (job.remoteDownload) return true;
  try {
    const host = new URL(job.stream?.url ?? "").hostname.replace(/^\[|\]$/g, "");
    return isIP(host) ? addressRefusal(host, { allowLan: false, allowLoopback: false }) === undefined : !homeNetworkName(host.toLowerCase());
  } catch { return false; }
};

export class DownloadQueue {
  private jobs: DownloadJob[] = [];
  private database?: AppDatabase;
  private loaded = false;
  private persisted = new Map<string, { position: number; json: string; status: DownloadStatus }>();
  private pendingNotices: QueueNotice[] = [];
  private active = new Map<string, AbortController>();
  /** The transfers still in flight, so stop() can wait for their last state write. */
  private running = new Set<Promise<void>>();
  /** The transfer for each job, so a targeted pause can wait for exactly the work it aborts. */
  private runningById = new Map<string, Promise<void>>();
  private stopped = false;
  private pauseRequested = new Set<string>();
  private pumpScheduled = false;
  /** Whose turn a job waits for after its chosen source was put back: without this it would be
   *  chosen again at once, over and over, for as long as that provider stays busy. */
  private readonly awaitedProvider = new Map<string, string>();
  private saveTimer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private saveRetryTimer?: NodeJS.Timeout;
  private windowTimer?: NodeJS.Timeout;
  private lastBusy?: boolean;
  private run?: DrainRun;
  private lastDrain?: QueueDrain;
  /** Each account's latest run, so a later run for somebody else does not take an unread
   *  notice away. One entry per account, in memory only. */
  private ownerDrains = new Map<string, QueueDrain>();
  private saveFailing = false;
  private persistenceFrozen = false;
  private readonly saveRetryMs: number;
  private spaceWatch?: NodeJS.Timeout;
  private saveChain: Promise<void> = Promise.resolve();
  /** Set when the state file could not be read: the queue refuses new work rather than
   *  overwriting a file the owner may still be able to fix. */
  private unreadable = false;
  /** Admissions run one after another, so two clicks cannot both pass a duplicate check. */
  private admission: Promise<unknown> = Promise.resolve();
  /** Targets chosen but not yet covered by the job list, so a name is never handed out twice. */
  private targetsInFlight = new Map<string, string>();
  private publishing: Promise<void> = Promise.resolve();
  /** Jobs pushed but not yet written: the pump leaves them alone, so a job whose write fails
   *  is taken back out before anything started transferring it. */
  private admitting = new Set<string>();
  /** Finished jobs whose file the library does not know yet. */
  private landing = new Set<string>();
  private resolver?: StreamResolver;
  private travelResolver?: TravelProfileResolver;
  private providerPriorityResolver?: ProviderPriorityProfileResolver;
  private rulesResolver?: RulesProfileResolver;
  private retrySourceHook?: (source: { type: string; videoId: string }) => void;
  private halt?: QueueHalt;
  private readonly stateFile: string;
  private readonly downloadDir: string;
  private readonly libraries: () => LibraryRecord[];
  private readonly defaultLibrary: (kind: "movie" | "series") => LibraryRecord | undefined;
  private readonly libraryState?: (libraryId: string) => Promise<LibraryRecord | undefined>;
  private readonly libraryWaitMs: number;
  private readonly libraryRetryMs: number;
  private libraryWatch?: NodeJS.Timeout;
  private libraryWaking = false;
  private readonly now: () => number;
  private readonly freeSpace: (dir: string) => Promise<{ freeBytes?: number; totalBytes?: number }>;
  private readonly createWriteStream?: (file: string, options: { flags: string }) => NodeJS.WritableStream;
  private readonly renamePublication: (from: string, to: string) => Promise<void>;
  private readonly unlinkFile: (file: string) => Promise<void>;
  private readonly writeState: (file: string, data: string) => Promise<void>;
  private readonly stallInitialMs: number;
  private readonly stallTransferMs: number;
  private readonly spaceCheckMs: number;
  private readonly segments: () => number;
  private readonly speedLimit?: () => number;
  private readonly rate: ByteRateLimiter;
  private readonly downloadWindow?: () => DownloadWindow | undefined;
  private readonly timeZone: () => string;
  private readonly windowCheckMs: number;
  private lastWindowOpen?: boolean;
  private readonly retryDelay: (retryCount: number, retryAfterMs?: number) => number;
  private debrid?: DebridEngine;
  private readonly rememberDebridReady?: QueueHooks["rememberDebridReady"];
  private readonly notifications?: QueueNotificationHook;
  private readonly holdOnLoad: boolean;
  private readonly debridPollMs: number;
  private readonly debridRetryMs: number;
  private readonly debridTimeoutMs: number;
  private readonly legacyOwnerId?: () => string | undefined;
  private readonly ownerAllowed?: (job: DownloadJob) => boolean | Promise<boolean>;
  private readonly targetAllowed?: QueueHooks["targetAllowed"];
  private readonly existingLocalCopy?: QueueHooks["existingLocalCopy"];
  private readonly existingLocalCopyForQueue?: QueueHooks["existingLocalCopyForQueue"];
  private readonly ownerSeesLibrary?: (ownerUserId: string | undefined, libraryId: string) => boolean;
  private readonly remoteDownload?: RemoteDownloadBackend;
  private readonly remoteRevalidateMs: number;
  private readonly remoteRevalidateTimeoutMs: number;
  private beforeRemove?: (job: Readonly<DownloadJob>, reason: "user" | "account") => Promise<void>;
  private beforeClearCompleted?: (jobs: ReadonlyArray<Readonly<DownloadJob>>) => Promise<void>;
  private debridTimers = new Map<string, NodeJS.Timeout>();
  private debridBusy = new Set<string>();
  /** A torrent id recovered from Real-Debrid is kept in memory until its state write lands. */
  private debridPersistencePending = new Set<string>();
  /** Called after a successful finish, so the library can produce a thumbnail straight away. */
  onCompleted?: (job: Readonly<DownloadJob>) => void | Promise<void>;
  /** Transferred bytes as they flow. The statistics stamp them with the time the traffic
   * really ran and count what was downloaded before a failure or a cancellation too. */
  onProgress?: (job: Readonly<DownloadJob>, bytes: number) => void;

  constructor(
    private concurrency: () => number = () => 1,
    private perProvider: () => number = () => 1,
    dataDir = process.env.DATA_DIR ?? "/data",
    downloadDir = process.env.DOWNLOAD_DIR ?? "/downloads",
    hooks: QueueHooks = {},
  ) {
    this.stateFile = path.join(dataDir, "downloads.json");
    this.downloadDir = downloadDir;
    this.libraries = hooks.libraries ?? (() => []);
    this.defaultLibrary = hooks.defaultLibrary ?? (() => undefined);
    this.libraryState = hooks.libraryState;
    this.libraryWaitMs = hooks.libraryWaitMs ?? LIBRARY_WAIT_MS;
    this.libraryRetryMs = hooks.libraryRetryMs ?? 15_000;
    this.now = hooks.now ?? Date.now;
    this.freeSpace = hooks.freeSpace ?? volumeSpace;
    this.createWriteStream = hooks.createWriteStream;
    this.renamePublication = hooks.renamePublication ?? rename;
    this.unlinkFile = hooks.unlinkFile ?? unlink;
    this.writeState = hooks.writeState ?? ((file, data) => writeFile(file, data, { mode: 0o600 }));
    this.saveRetryMs = hooks.saveRetryMs ?? SAVE_RETRY_MS;
    this.stallInitialMs = hooks.stallInitialMs ?? 15_000;
    this.stallTransferMs = hooks.stallTransferMs ?? 30_000;
    this.spaceCheckMs = hooks.spaceCheckMs ?? 30_000;
    this.segments = hooks.segments ?? (() => 1);
    this.speedLimit = hooks.speedLimit;
    this.rate = new ByteRateLimiter(() => this.speedLimit?.() ?? 0);
    this.downloadWindow = hooks.downloadWindow;
    this.timeZone = hooks.timeZone ?? serverTimeZone;
    this.windowCheckMs = hooks.windowCheckMs ?? 30_000;
    this.retryDelay = hooks.retryDelay ?? retryDelayMs;
    this.debrid = hooks.debrid;
    this.rememberDebridReady = hooks.rememberDebridReady;
    this.notifications = hooks.notifications;
    this.holdOnLoad = hooks.holdOnLoad ?? false;
    this.debridPollMs = hooks.debridPollMs ?? 15_000;
    this.debridRetryMs = hooks.debridRetryMs ?? 30_000;
    this.debridTimeoutMs = hooks.debridTimeoutMs ?? 72 * 60 * 60_000;
    this.legacyOwnerId = hooks.legacyOwnerId;
    this.ownerAllowed = hooks.ownerAllowed;
    this.targetAllowed = hooks.targetAllowed;
    this.existingLocalCopy = hooks.existingLocalCopy;
    this.existingLocalCopyForQueue = hooks.existingLocalCopyForQueue;
    this.ownerSeesLibrary = hooks.ownerSeesLibrary;
    this.remoteDownload = hooks.remoteDownload;
    this.remoteRevalidateMs = boundedMs(hooks.remoteRevalidateMs, REMOTE_REVALIDATE_MS, REMOTE_REVALIDATE_MS);
    this.remoteRevalidateTimeoutMs = boundedMs(hooks.remoteRevalidateTimeoutMs, REMOTE_REVALIDATE_TIMEOUT_MS, REMOTE_REVALIDATE_TIMEOUT_MS);
    this.beforeRemove = hooks.beforeRemove;
    this.beforeClearCompleted = hooks.beforeClearCompleted;
  }

  /** index.ts owns source selection for lazy jobs, because it needs the addons and the settings. */
  setResolver(resolver: StreamResolver) { this.resolver = resolver; }
  setTravelResolver(resolver: TravelProfileResolver) { this.travelResolver = resolver; }
  setProviderPriorityResolver(resolver: ProviderPriorityProfileResolver) { this.providerPriorityResolver = resolver; }
  setRulesResolver(resolver: RulesProfileResolver) { this.rulesResolver = resolver; }
  setRetrySourceHook(hook: (source: { type: string; videoId: string }) => void) { this.retrySourceHook = hook; }
  setDebrid(engine: DebridEngine) { this.debrid = engine; }
  /** Wired after construction because the follow service that answers these is built later. */
  setRemovalGuard(guard: (job: Readonly<DownloadJob>, reason: "user" | "account") => Promise<void>) { this.beforeRemove = guard; }
  setClearCompletedGuard(guard: (jobs: ReadonlyArray<Readonly<DownloadJob>>) => Promise<void>) { this.beforeClearCompleted = guard; }
  haltInfo() { return this.halt ? { ...this.halt } : null; }
  /** Aborts everything and resolves once the transfers have written their last state.
   *  Callers that delete the data directory afterwards have to await it, or a straggling
   *  save recreates the file underneath them. */
  async stop() {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.saveRetryTimer) clearTimeout(this.saveRetryTimer);
    if (this.spaceWatch) clearInterval(this.spaceWatch);
    if (this.libraryWatch) clearInterval(this.libraryWatch);
    if (this.windowTimer) clearInterval(this.windowTimer);
    this.retryTimer = undefined; this.saveRetryTimer = undefined; this.spaceWatch = undefined; this.libraryWatch = undefined; this.windowTimer = undefined;
    for (const timer of this.debridTimers.values()) clearTimeout(timer);
    this.debridTimers.clear();
    for (const controller of this.active.values()) controller.abort();
    await Promise.all([...this.running]);
    await this.flush();
  }

  async flush(): Promise<void> {
    if (this.persistenceFrozen) return;
    // A progress checkpoint still waiting on its timer is written now rather than lost.
    const checkpointDue = this.saveTimer !== undefined;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (checkpointDue || this.debridPersistencePending.size || this.saveFailing) await this.save();
    await this.saveChain;
  }

  freezePersistence(): void {
    this.persistenceFrozen = true;
  }

  attachDatabase(database: AppDatabase): void {
    if (this.loaded) throw new Error("The download queue database must be attached before load.");
    this.database = database;
  }

  private markQueueUnreadable(message: string, error: unknown, context: Record<string, unknown> = {}) {
    this.unreadable = true;
    log("ERROR", message, {
      ...context,
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  private queueMarkerStatement(marker: Record<string, unknown>): Statement {
    return {
      sql: "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      params: [`domain.${DOWNLOAD_QUEUE_DOMAIN}`, JSON.stringify(marker)],
    };
  }

  private async moveQueueFileAside(database: AppDatabase, suffix: string): Promise<void> {
    await moveToMigrationBackup(
      this.stateFile,
      path.dirname(database.info.file),
      `downloads-${suffix}.json`,
    );
  }

  private async loadDatabase(database: AppDatabase): Promise<boolean> {
    let marker: { value: string } | undefined;
    try {
      marker = await database.get<{ value: string }>(
        "SELECT value FROM meta WHERE key = ?",
        [`domain.${DOWNLOAD_QUEUE_DOMAIN}`],
      );
    } catch (error) {
      this.markQueueUnreadable("The download queue database could not be read", error);
      return false;
    }

    if (marker) {
      try {
        const rows = await database.all<{ id: string; position: number; data: string }>(
          "SELECT id, position, data FROM download_jobs ORDER BY position",
        );
        const parsed = rows.map((row) => {
          if (typeof row.id !== "string" || !Number.isSafeInteger(row.position) || typeof row.data !== "string") {
            throw new Error("A download queue row is malformed.");
          }
          const job = JSON.parse(row.data) as unknown;
          if (!job || typeof job !== "object" || Array.isArray(job) || (job as { id?: unknown }).id !== row.id) {
            throw new Error("A download queue row does not contain its job.");
          }
          return job;
        });
        const jobs = parseQueueJobs(parsed);
        this.jobs = jobs;
        this.persisted = new Map(rows.map((row, index) => [
          row.id,
          { position: row.position, json: row.data, status: jobs[index]!.status },
        ]));
      } catch (error) {
        this.markQueueUnreadable("The download queue database could not be read", error);
        return false;
      }
      await this.moveQueueFileAside(database, String(this.now()));
      return true;
    }

    const state = await readStateFile(this.stateFile);
    if (state.kind === "unreadable") {
      this.markQueueUnreadable("The queue state could not be read, it is left as it is", state.error, { file: this.stateFile });
      return false;
    }
    if (state.kind === "absent") {
      try {
        const markerStatement = this.queueMarkerStatement({
          importedAt: this.now(),
          source: path.basename(this.stateFile),
          count: 0,
        });
        await database.run(markerStatement.sql, markerStatement.params);
      } catch (error) {
        this.markQueueUnreadable("The download queue could not be imported", error);
        return false;
      }
      this.jobs = [];
      this.persisted.clear();
      return true;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(state.raw);
    } catch (error) {
      return await this.importDamagedQueue(database, state.raw, error);
    }
    if (!Array.isArray(parsed)) {
      return await this.importDamagedQueue(database, state.raw, new Error("The queue state is not a list."));
    }

    let jobs: DownloadJob[];
    try {
      jobs = parseQueueJobs(parsed);
    } catch (error) {
      this.markQueueUnreadable("The queue contains an invalid private source state", error, { file: this.stateFile });
      return false;
    }

    const importedAt = this.now();
    const statements: Statement[] = jobs.map((job, position) => ({
      sql: DOWNLOAD_JOB_UPSERT,
      params: [job.id, position, JSON.stringify(job)],
    }));
    statements.push(this.queueMarkerStatement({
      importedAt,
      source: path.basename(this.stateFile),
      count: jobs.length,
    }));
    try {
      await database.batch(statements);
    } catch (error) {
      this.markQueueUnreadable("The download queue could not be imported", error);
      return false;
    }
    this.jobs = jobs;
    this.persisted = new Map(jobs.map((job, position) => [
      job.id,
      { position, json: JSON.stringify(job), status: job.status },
    ]));
    await this.moveQueueFileAside(database, String(importedAt));
    return true;
  }

  private async importDamagedQueue(database: AppDatabase, raw: string, error: unknown): Promise<boolean> {
    try {
      const preserved = await preserveDamaged(this.stateFile, raw);
      log("ERROR", "The queue state was damaged, it was copied aside and the queue starts empty", {
        file: path.basename(preserved),
        reason: error instanceof Error ? error.message : String(error),
      });
      const marker = this.queueMarkerStatement({
        importedAt: this.now(),
        source: "unreadable",
        count: 0,
      });
      await database.run(marker.sql, marker.params);
      this.jobs = [];
      this.persisted.clear();
      await this.moveQueueFileAside(database, `unreadable-${this.now()}`);
      return true;
    } catch (importError) {
      this.markQueueUnreadable("The download queue could not be imported", importError);
      return false;
    }
  }

  private async loadFile(): Promise<boolean> {
    const state = await readStateFile(this.stateFile);
    if (state.kind === "unreadable") {
      this.unreadable = true;
      log("ERROR", "The queue state could not be read, it is left as it is", {
        file: this.stateFile,
        reason: state.error instanceof Error ? state.error.message : String(state.error),
      });
      return false;
    }
    if (state.kind !== "read") return true;

    let parsed: unknown = undefined;
    let isList = false;
    try {
      parsed = JSON.parse(state.raw);
      isList = Array.isArray(parsed);
    } catch {
      isList = false;
    }
    if (isList) {
      try {
        this.jobs = parseQueueJobs(parsed);
      } catch (error) {
        this.unreadable = true;
        log("ERROR", "The queue contains an invalid private source state", {
          file: this.stateFile,
          reason: error instanceof SourceAdmissionValidationError
            ? "invalid source admission snapshot"
            : "private source state could not be validated",
        });
        return false;
      }
      return true;
    }

    try {
      const preserved = await preserveDamaged(this.stateFile, state.raw);
      log("ERROR", "The queue state was damaged, it was copied aside and the queue starts empty", { file: path.basename(preserved) });
      this.jobs = [];
      return true;
    } catch (error) {
      this.unreadable = true;
      log("ERROR", "The queue state could not be read, it is left as it is", {
        file: this.stateFile,
        reason: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async load() {
    this.loaded = true;
    await mkdir(path.dirname(this.stateFile), { recursive: true });
    await mkdir(this.downloadDir, { recursive: true });
    if (this.database) {
      if (!await this.loadDatabase(this.database)) return;
    } else if (!await this.loadFile()) return;
    for (const job of this.jobs) {
      if (job.status === "downloading" || job.status === "checking") job.status = "queued";
      job.updatedAt ??= job.createdAt;
      job.speed = 0;
      job.notBefore = undefined;
    }
    // A remote copy is restored from its durable reference alone, and a sealed address never
    // survives a restart because the registry and its key are gone with the process. A job that
    // still carries one -- or a malformed or foreign reference -- is refused rather than run
    // against an address that no longer means anything.
    const refused: DownloadJob[] = [];
    const unavailable: DownloadJob[] = [];
    for (const job of this.jobs) {
      if (job.remoteDownload !== undefined) {
        if (isUnknownProviderRemoteDownloadReference(job.remoteDownload)
          && job.remoteDownload.ownerUserId === this.ownerOf(job)
          && job.stream?.url === REMOTE_DOWNLOAD_MARKER) {
          unavailable.push(job);
          this.failUnavailableRemoteDownload(job);
          continue;
        }
        // Only the durable reference and the internal marker may be restored. A seal is refused
        // even next to a valid reference: nothing the queue writes ever stores one, so one here
        // is a state that cannot be re-proved.
        if (!isRemoteDownloadReference(job.remoteDownload) || job.remoteDownload.ownerUserId !== this.ownerOf(job)
          || job.stream?.url !== REMOTE_DOWNLOAD_MARKER) {
          refused.push(job);
          continue;
        }
        job.remoteDownload = canonicalRemoteDownloadReference(job.remoteDownload);
        // A remote transfer never uses a segment plan; a restored one would issue doomed
        // segment GETs, so it is dropped with whatever the plan wrote.
        if (job.segments?.length) {
          try {
            const abandoned = job.target ? await this.jobPath(job) : undefined;
            if (abandoned) await unlink(`${abandoned}.part`);
          } catch (error) {
            log("WARN", "A restored remote download left its partial file in place", {
              id: job.id,
              reason: messageKeyOf(error) ?? (error instanceof Error ? error.message : String(error)),
            });
          }
          job.segments = undefined; job.received = 0; job.total = undefined; job.rangesIgnored = undefined;
        }
      } else if (job.stream?.url === REMOTE_DOWNLOAD_MARKER || isRemoteDownloadSource(job.stream) || (job.subtitle && isRemoteMediaStream({ url: job.subtitle.url }))) {
        refused.push(job);
      }
    }
    if (refused.length) {
      this.jobs = this.jobs.filter((job) => !refused.includes(job));
      log("WARN", "Remote downloads that could not be re-proved were refused", { count: refused.length, ids: refused.map((job) => job.id) });
    }
    for (const job of this.jobs) {
      if (unavailable.includes(job)) continue;
      if (job.status === "completed") continue;
      // A job that stopped because its partial could not be removed keeps the selection that
      // names it; the retry removes the file first and discards the selection itself.
      if (job.status === "failed" && job.errorKey === "err.downloadCleanupFailed") continue;
      if (isExecutableDownloadSnapshot(job.sourceAdmission) && job.stream) {
        try {
          await this.discardProfileSelection(job, false);
        } catch (error) {
          job.status = "failed";
          this.setError(job, error instanceof Error ? error.message : String(error), messageKeyOf(error) ?? undefined);
          log("ERROR", "A restored download has an unsafe target", { id: job.id, reason: messageKeyOf(error) ?? "path check failed" });
          continue;
        }
        if (job.status !== "paused" && job.status !== "failed") job.status = "queued";
      }
      if (job.sourceAdmission && job.stream) this.failSourceAdmission(job);
    }
    if (this.holdOnLoad) {
      let held = 0;
      for (const job of this.jobs) {
        if (job.status === "completed" || job.status === "failed") continue;
        if (job.status === "paused" && job.pauseReason === "user") continue;
        job.status = "paused";
        job.pauseReason = "user";
        held += 1;
      }
      if (held) log("INFO", "Restored downloads were paused, the data comes from a copy", { count: held });
    }
    if (this.jobs.some((job) => job.status === "paused" && job.pauseReason === "storage")) {
      this.halt = { reason: "storage", at: new Date().toISOString(), message: "No space left on the disk.", messageKey: "err.noSpace" };
      this.ensureSpaceWatch();
    }
    await this.save();
    await this.applyWindow();
    this.pump();
    for (const job of this.jobs) if (job.status === "waiting") this.scheduleDebrid(job.id);
    if (this.jobs.some((job) => job.status === "paused" && job.pauseReason === "library")) this.watchLibraries();
    this.trackRun();
  }

  private publicJobs(include?: (job: DownloadJob) => boolean): PublicDownload[] {
    const jobs: PublicDownload[] = [];
    for (const [index, job] of this.jobs.entries()) {
      if (include && !include(job)) continue;
      jobs.push({ ...this.publicJob(job), order: index });
    }
    return jobs;
  }
  list(): PublicDownload[] { return this.publicJobs(); }
  snapshot(include?: (job: DownloadJob) => boolean): DownloadSnapshot {
    const bytesPerSecond = this.speedLimit?.() ?? 0;
    return {
      jobs: this.publicJobs(include),
      halt: this.haltInfo(),
      window: this.windowState(),
      speedLimitMbps: bytesPerSecond > 0 ? bytesPerSecond / BYTES_PER_MBIT : null,
      drain: null,
    };
  }

  drainFor(viewer: { id?: string; admin: boolean }): DownloadDrainView | null {
    const drain = viewer.admin ? this.lastDrain : viewer.id === undefined ? undefined : this.ownerDrains.get(viewer.id);
    if (!drain) return null;
    const at = Date.parse(drain.at);
    if (!Number.isFinite(at) || this.now() - at > 24 * 60 * 60_000) return null;
    const visible = (entry: DrainEntry) => viewer.admin || entry.owner === viewer.id;
    const completed = drain.completed.filter(visible).length;
    const failed = drain.failed.filter(visible).length;
    if (completed === 0 && failed === 0) return null;
    return {
      id: drain.id,
      at: drain.at,
      completed,
      failed,
      paused: drain.paused.filter(visible).length,
    };
  }

  windowState(): DownloadWindowState | null {
    const configured = this.downloadWindow?.();
    if (configured === undefined) return null;
    const parsed = parseDownloadWindow(configured);
    if (parsed === undefined || parsed === "invalid") return null;
    const timeZone = this.timeZone();
    return { ...parsed, open: windowOpen(parsed, this.now(), timeZone), timeZone };
  }
  /** Whether a job that runs or waits for its turn is one the caller names. A paused one can stay
   *  so for ever, so it does not count. */
  hasPending(match: (job: DownloadJob) => boolean): boolean {
    return this.jobs.some((job) => job.status !== "completed" && job.status !== "failed" && job.status !== "paused" && match(job));
  }
  /** Whether any job is moving bytes right now, so the desktop shell can keep the Mac awake. */
  transferring(): boolean {
    return this.jobs.some((job) => job.status === "downloading" || job.status === "checking");
  }

  /** Who asked for a job. A job queued before ownership existed belongs to the administrator
   *  the single-account state migrated into: the answer is resolved here, on reading the job,
   *  and lands in the queue file only when something else writes it. */
  ownerOf(job: Pick<DownloadJob, "ownerUserId">): string | undefined {
    if (!job.ownerUserId) job.ownerUserId = this.legacyOwnerId?.();
    return job.ownerUserId;
  }

  /** Whether a queued job belongs to the account now asking. A job from before ownership
   *  existed belongs to the migrated administrator, the same as `ownerOf` says. */
  private ownedBy(job: DownloadJob, ownerUserId: string | undefined): boolean {
    return this.ownerOf(job) === (ownerUserId ?? this.legacyOwnerId?.());
  }

  /** The library a new job writes into. A rule that names a library nobody can write to right
   *  now -- removed, switched off, read-only or on a disk that is away -- falls back to the
   *  default for the kind: a download that can land somewhere sensible must not fail, and
   *  nothing on disk is ever the price of a mount that is not there. */
  /** The library a new job writes into. A rule that names one which is switched off,
   *  read-only or away is not redirected: the caller pauses the job, because scattering one
   *  title across two roots is worse than waiting.
   *
   *  A library that has been *removed* pauses too, with a deadline: the folder keeps its
   *  identity, so re-adding it brings the same library back and the job continues there. The
   *  deadline is the `libraryWaitMs` in `wakeLibraries`; past it the job takes the default,
   *  because a library that never comes back must not strand a queue for ever. */
  private async resolveLibrary(kind: "movie" | "series", settings: DownloadTargetSettings) {
    const wanted = settings.libraryId;
    if (!wanted) {
      const fallback = this.defaultLibrary(kind);
      return fallback && libraryAcceptsKind(fallback, kind) ? fallback : undefined;
    }
    const named = (await this.libraryState?.(wanted)) ?? this.libraries().find((library) => library.id === wanted);
    if (!named) throw new LibraryUnavailableError(wanted, true);
    if (!libraryUsable(named) || !libraryAcceptsKind(named, kind)) throw new LibraryUnavailableError(named.id);
    return named;
  }

  private kindOf(job: DownloadJob): "movie" | "series" {
    return knownKindOf(job) ?? "movie";
  }

  /** The file name is chosen when the download can actually start, so a name picked while a
   *  disk was away cannot collide with what came back. */
  private async ensureTarget(job: DownloadJob, library: LibraryRecord | undefined) {
    const parsed = job.target ? parseLibraryPath(job.target) : undefined;
    const targetLibrary = parsed ? this.libraries().find((candidate) => candidate.id === parsed.libraryId) : library;
    if (targetLibrary && this.targetAllowed
      && !this.targetAllowed(targetLibrary, parsed?.relative ?? (job.target || job.targetSettings?.subfolder || ""), this.ownerOf(job))) {
      throw new HiddenNestedTargetError();
    }
    if (job.target || !job.stream) return;
    const extension = streamExtension(job.stream);
    const { directory, base } = targetPath(job.media, job.title, extension, job.targetSettings ?? defaultDownloadSettings().movie);
    // The naming rules add folders of their own, so the folder is asked about, not the subfolder.
    if (library && this.targetAllowed && !this.targetAllowed(library, directory, this.ownerOf(job))) throw new HiddenNestedTargetError();
    job.target = await this.uniqueTarget(job, library, directory, base, extension);
    await this.jobPath(job);
    // The job list covers this name once the job is in it; a name chosen for a job that is
    // still being admitted stays reserved until that admission releases it.
    if (this.jobs.includes(job)) this.targetsInFlight.delete(job.target);
  }

  private pauseForLibrary(job: DownloadJob, error: LibraryUnavailableError) {
    job.status = "paused";
    job.pauseReason = "library";
    job.libraryId = error.libraryId;
    job.libraryGone = error.gone || undefined;
    job.pausedAt = new Date().toISOString();
    job.speed = 0;
    job.updatedAt = job.pausedAt;
    log("INFO", "Download paused, the library it goes to is not available", { id: job.id, title: job.title, library: error.libraryId, removed: error.gone || undefined });
    this.watchLibraries();
  }

  private async currentLibrary(libraryId: string): Promise<LibraryRecord | undefined> {
    return (await this.libraryState?.(libraryId)) ?? this.libraries().find((library) => library.id === libraryId);
  }

  /** The job's library as it is now: it may have been retyped, switched off, unplugged or
   *  remounted read-only since the job was queued. Any of those pauses the job until the
   *  library takes it again, rather than letting it spend its retries on a refused write. */
  private async libraryKindRefusal(job: DownloadJob): Promise<LibraryUnavailableError | undefined> {
    const libraryId = jobLibraryId(job);
    if (!libraryId) return undefined;
    const library = await this.currentLibrary(libraryId);
    if (!library || (libraryUsable(library) && libraryAcceptsKind(library, this.kindOf(job)))) return undefined;
    return new LibraryUnavailableError(library.id);
  }

  /** The owner-bound check as the queue asks it: the answer comes from the account, the
   *  addons and the libraries as they are now, never from the request that queued the job.
   *  A refusal pauses the job rather than failing it, because the work is not wrong and the
   *  queue position is worth keeping for when the permission comes back. */
  private async ownerRefusal(job: DownloadJob): Promise<OwnerRefusal | undefined> {
    const libraryRefusal = await this.libraryKindRefusal(job);
    if (libraryRefusal) return { reason: "library", error: libraryRefusal };
    return this.ownerAllowed && !await this.ownerAllowed(job) ? { reason: "permission" } : undefined;
  }

  private pauseForRefusal(job: DownloadJob, refusal: OwnerRefusal) {
    if (refusal.reason === "library") this.pauseForLibrary(job, refusal.error);
    else this.pauseForPermission(job);
  }

  private async permissionStillHeld(job: DownloadJob, signal: AbortSignal): Promise<boolean> {
    const refusal = await this.ownerRefusal(job);
    signal.throwIfAborted();
    if (!refusal) return true;
    this.pauseForRefusal(job, refusal);
    return false;
  }

  private clearLazyChoice(job: DownloadJob) {
    if (job.target) this.targetsInFlight.delete(job.target);
    job.stream = undefined;
    job.subtitle = undefined;
    job.resolution = undefined;
    delete job.remoteDownload;
    delete job.sourceStreamAddonIdentity;
    delete job.sourceSubtitleAddonIdentity;
    job.target = "";
    job.targetSettings = undefined;
    job.libraryId = undefined;
  }

  /** Removes the job's video and subtitle partials; a missing file is success. Returns the
   *  first failure instead of throwing. */
  private async removeAbandonedPartials(job: DownloadJob): Promise<unknown | undefined> {
    let abandoned: string | undefined;
    let subtitleFiles: SubtitleFiles | undefined;
    try {
      abandoned = await this.jobPath(job);
      subtitleFiles = await this.subtitleFiles(job);
    } catch (error) {
      return error;
    }
    const partials = [
      ...(job.target && abandoned ? [`${abandoned}.part`] : []),
      ...waitingSubtitles(subtitleFiles),
    ];
    let cleanupError: unknown;
    for (const partial of partials) {
      try {
        await this.unlinkIfPresent(partial);
      } catch (error) {
        cleanupError ??= error;
      }
    }
    return cleanupError;
  }

  /** A person's retry can be refused, so it is: discarding the selection while its partial is
   *  still on disk would hand the next source a new name and orphan the old file. */
  private async requirePartialsGone(job: DownloadJob): Promise<void> {
    if (await this.removeAbandonedPartials(job) === undefined) return;
    throw new AppError(
      "Could not remove the previous download's temporary files. Check storage access and retry.",
      "err.downloadCleanupFailed", 409);
  }

  /** Best-effort removal for callers that cannot stop: the leftover is logged, never thrown. */
  private async dropPartial(job: DownloadJob, file: string, message: string): Promise<void> {
    try {
      await this.unlinkIfPresent(file);
    } catch (error) {
      log("WARN", message, { id: job.id, reason: (error as NodeJS.ErrnoException).code });
    }
  }

  private async discardProfileSelection(job: DownloadJob, markTried: boolean) {
    const abandoned = job.target ? await this.jobPath(job) : undefined;
    const subtitleFiles = await this.subtitleFiles(job);
    const failedUrl = markTried && !job.remoteDownload ? job.stream?.url : undefined;
    const failedTorrent = markTried && job.stream?.infoHash ? torrentKey(job.stream) : undefined;
    const failedRemote = markTried && job.remoteDownload
      ? `remote:${remoteDownloadKey(job.remoteDownload)}`
      : undefined;
    this.clearLazyChoice(job);
    if (failedUrl && job.source && !job.source.tried.includes(failedUrl)) job.source.tried.push(failedUrl);
    if (failedTorrent && job.source && !job.source.tried.includes(failedTorrent)) job.source.tried.push(failedTorrent);
    if (failedRemote && job.source && !job.source.tried.includes(failedRemote)) job.source.tried.push(failedRemote);
    delete job.travelCursor;
    delete job.travelTemporaryFailures;
    delete job.travelBudgetAttempts;
    delete job.rulesCursor;
    delete job.rulesTemporaryFailures;
    delete job.rulesBudgetAttempts;
    job.received = 0;
    job.total = undefined;
    job.segments = undefined;
    job.rangesIgnored = undefined;
    job.retryCount = undefined;
    job.notBefore = undefined;
    job.debrid = undefined;
    job.debridStartedAt = undefined;
    if (abandoned) await this.dropPartial(job, `${abandoned}.part`, "A discarded download left a temporary file behind");
    for (const file of waitingSubtitles(subtitleFiles)) await this.dropPartial(job, file, "A discarded download left a temporary file behind");
  }

  private pauseForPermission(job: DownloadJob) {
    const clearChoice = job.status === "checking" && Boolean(job.source);
    job.status = "paused";
    job.pauseReason = "permission";
    if (clearChoice) this.clearLazyChoice(job);
    job.speed = 0;
    this.setError(job, PERMISSION_PAUSE.message, PERMISSION_PAUSE.key);
    job.updatedAt = new Date().toISOString();
    log("INFO", "Download paused, the account behind it may no longer queue it", { id: job.id, title: job.title });
  }

  private unavailableRemoteDownload(job: DownloadJob): boolean {
    const remoteDownload = job.remoteDownload;
    return remoteDownload !== undefined
      && isUnknownProviderRemoteDownloadReference(remoteDownload)
      && remoteDownload.ownerUserId === this.ownerOf(job)
      && job.stream?.url === REMOTE_DOWNLOAD_MARKER;
  }

  private failUnavailableRemoteDownload(job: DownloadJob): void {
    if (job.status === "completed") return;
    job.status = "failed";
    job.speed = 0;
    this.setError(job, "The media server is unavailable.", "err.mediaServerUnavailable");
    job.updatedAt = new Date(this.now()).toISOString();
  }

  /** Jobs waiting for a library ask again on a timer, and go back to the queue by themselves
   *  when it returns. Nothing else in the queue is held up by them. */
  private watchLibraries() {
    if (this.libraryWatch) return;
    this.libraryWatch = setInterval(() => {
      if (this.libraryWaking) return;
      this.libraryWaking = true;
      void this.wakeLibraries().finally(() => { this.libraryWaking = false; });
    }, this.libraryRetryMs);
    this.libraryWatch.unref();
  }

  private async wakeLibraries() {
    const waiting = this.jobs.filter((job) => job.status === "paused" && job.pauseReason === "library" && job.libraryId);
    if (!waiting.length) {
      if (this.libraryWatch) { clearInterval(this.libraryWatch); this.libraryWatch = undefined; }
      return;
    }
    let woke = false;
    for (const job of waiting) {
      const waited = job.libraryId!;
      const kind = this.kindOf(job);
      const named = await this.currentLibrary(waited);
      if (named && (!libraryUsable(named) || !libraryAcceptsKind(named, kind))) continue;
      // A library whose record is gone gets a deadline: the folder keeps its identity, so a
      // re-add brings this same library back and the job continues there. Past the deadline
      // nothing is coming, and a queue that waits for ever is not honest either.
      const expired = !named && job.libraryGone && this.now() - Date.parse(job.pausedAt ?? "") >= this.libraryWaitMs;
      if (!named && !expired) continue;
      // A library the user picked is never swapped for the default: once the deadline for a
      // removed one passes, the job fails where it is instead of landing somewhere unasked for.
      if (!named && (job.targetSettings?.explicit || job.remoteDownload)) {
        const refusal = new ChosenLibraryGoneError();
        log("WARN", "The chosen library is gone, the download fails", { id: job.id, title: job.title, library: waited });
        job.status = "failed";
        this.setError(job, refusal.message, refusal.messageKey);
        job.pauseReason = undefined;
        job.pausedAt = undefined;
        job.libraryGone = undefined;
        job.speed = 0;
        job.updatedAt = new Date(this.now()).toISOString();
        woke = true;
        continue;
      }
      const fallback = named ?? this.defaultLibrary(kind);
      const library = fallback && libraryAcceptsKind(fallback, kind) ? fallback : undefined;
      // The deadline passed and no library takes this kind either: the job has nowhere to go,
      // so it fails instead of landing in the download directory. The rest of the queue carries on.
      if (!library) {
        const refusal = new NoLibraryForKindError(kind);
        log("WARN", "The library a download waited for did not come back, and no library takes its kind", { id: job.id, title: job.title, library: waited, kind });
        job.status = "failed";
        this.setError(job, refusal.message, refusal.messageKey);
        job.pauseReason = undefined;
        job.pausedAt = undefined;
        job.libraryGone = undefined;
        job.speed = 0;
        job.updatedAt = new Date(this.now()).toISOString();
        woke = true;
        continue;
      }
      if (!named) log("WARN", "The library a download waited for did not come back, using the default", { id: job.id, title: job.title, library: waited });
      try {
        if (job.sourceAdmission && job.stream) await this.discardProfileSelection(job, false);
        await this.ensureTarget(job, library);
      } catch (error) {
        if (!(error instanceof UnsafeDownloadTargetError) && !(error instanceof HiddenNestedTargetError)) throw error;
        job.status = "failed";
        this.setError(job, error.message, error.messageKey);
        job.pauseReason = undefined;
        job.pausedAt = undefined;
        job.libraryGone = undefined;
        job.speed = 0;
        job.updatedAt = new Date(this.now()).toISOString();
        log("ERROR", "A download waiting for its library has an unsafe target", { id: job.id, reason: error.messageKey });
        woke = true;
        continue;
      }
      job.libraryId = library.id;
      job.libraryGone = undefined;
      job.pauseReason = undefined;
      job.pausedAt = undefined;
      job.status = job.debrid && !job.stream?.url ? "waiting" : "queued";
      job.updatedAt = new Date().toISOString();
      if (job.status === "waiting") this.scheduleDebrid(job.id);
      if (named) log("INFO", "The library is back, the download continues", { id: job.id, title: job.title, library: named.id });
      woke = true;
    }
    if (!woke) return;
    await this.save();
    this.pump();
  }

  /** Where a job's file lives: the root of the library its target names, and the path below
   *  it. A job queued before libraries existed carries a bare relative target and belongs to
   *  the download directory. A target that names a library which is gone resolves to nothing:
   *  the download directory is only ever the answer for a target that names no library. */
  private locate(job: Pick<DownloadJob, "target" | "libraryId">) {
    const named = job.libraryId ?? parseLibraryPath(job.target)?.libraryId;
    const library = named ? this.libraries().find((item) => item.id === named) : undefined;
    if (library) return { root: library.root, relative: relativeWithin(library.id, job.target) };
    if (parseLibraryPath(job.target)) return undefined;
    return { root: this.downloadDir, relative: job.target };
  }

  /** Resolve one job-owned file through its real parent. Following a directory symlink is
   *  allowed only while the resolved directory stays inside the library root and outside a
   *  nested library this owner may not use. Leaf symlinks are refused by the no-follow opens. */
  private async safeTargetPath(
    job: Pick<DownloadJob, "target" | "libraryId" | "ownerUserId">,
    target: string,
    options: { root?: string; libraryId?: string } = {},
  ): Promise<string> {
    const located = options.root === undefined ? this.locate(job) : { root: options.root };
    if (!located) {
      throw new LibraryUnavailableError(job.libraryId ?? parseLibraryPath(job.target)!.libraryId, true);
    }
    const [realRoot, realParent] = await Promise.all([
      realTarget(located.root),
      realTarget(path.dirname(target)),
    ]);
    if (!isInside(realParent, realRoot)) throw new UnsafeDownloadTargetError();

    const libraryId = options.libraryId ?? job.libraryId ?? parseLibraryPath(job.target)?.libraryId;
    const configured = libraryId
      ? this.libraries().filter((item) => item.id === libraryId)
      : (await Promise.all(this.libraries().map(async (item) => ({
        item,
        root: await realTarget(item.root),
      })))).filter(({ root }) => isInside(realParent, root)).map(({ item }) => item);
    const ownerId = this.ownerOf(job);
    if (libraryId === undefined && this.ownerSeesLibrary) {
      for (const library of configured) {
        if (!this.ownerSeesLibrary(ownerId, library.id)) throw new HiddenNestedTargetError();
      }
    }
    if (this.targetAllowed) {
      for (const library of configured) {
        const libraryRoot = await realTarget(library.root);
        const relative = toPosix(path.relative(libraryRoot, realParent));
        if (!this.targetAllowed(library, relative, ownerId)) throw new HiddenNestedTargetError();
      }
    }
    return path.join(path.resolve(located.root), path.relative(realRoot, realParent), path.basename(target));
  }

  private async assertLeafIsNotSymlink(file: string): Promise<void> {
    const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (info?.isSymbolicLink()) throw new UnsafeDownloadTargetError();
  }

  private async openTarget(file: string, flags: number): Promise<FileHandle> {
    await this.assertLeafIsNotSymlink(file);
    return open(file, flags);
  }

  /** Nothing when the target names a library this instance no longer has: there is no path to make. */
  private async jobPath(job: Pick<DownloadJob, "target" | "libraryId" | "ownerUserId">) {
    const located = this.locate(job);
    if (!located) return undefined;
    return this.safeTargetPath(job, path.join(located.root, located.relative));
  }

  async add(title: string, stream: StreamItem, media?: MediaInfo, targetSettings: DownloadTargetSettings = defaultDownloadSettings().movie, ownerUserId?: string, remoteDownload?: RemoteDownloadReference) {
    if (this.unreadable) throw new AppError("The download queue file could not be read.", "err.queueUnreadable", 503);
    if (onlineSourceOf(stream)) throw new AppError("Online-only sources cannot be downloaded.", "err.notAllowed", 409);
    if (isRemoteDownloadSource(stream) && remoteDownload === undefined) throw remoteDownloadRefused();
    return this.admit(() => this.admitDirect(title, stream, media, targetSettings, ownerUserId, remoteDownload));
  }

  /** The stream and reference a remote admission persists, or a refusal. A sealed address is
   *  accepted only with a validated reference for the same owner and the same identity, and only
   *  when a remote backend is wired; the seal is replaced by the internal marker and never
   *  stored. The reference can never come from a request body: the route derives it from the
   *  sealed source through the manager. */
  private remoteAdmission(
    stream: StreamItem,
    remoteDownload: RemoteDownloadReference | undefined,
    ownerUserId: string | undefined,
    subtitleLanguage?: string,
  ): { stream: StreamItem; reference?: RemoteDownloadReference } {
    const sealed = isRemoteDownloadSource(stream);
    const marker = stream.url === REMOTE_DOWNLOAD_MARKER;
    if (!sealed && !marker) {
      if (remoteDownload === undefined) return { stream };
      if (stream.url !== undefined && stream.url !== "") throw remoteDownloadRefused();
    }
    if (!remoteDownload || !isRemoteDownloadReference(remoteDownload) || !this.remoteDownload) throw remoteDownloadRefused();
    if (remoteDownload.ownerUserId !== ownerUserId) throw remoteDownloadRefused();
    const subtitles = subtitleLanguage === undefined
      ? remoteDownload.subtitles
      : canonicalRemoteDownloadSubtitles(remoteDownload.subtitles)?.filter((subtitle) => subtitle.language === subtitleLanguage);
    const reference = canonicalRemoteDownloadReference({ ...remoteDownload, subtitles });
    if (sealed) {
      const opened = openRemoteContent(stream.url);
      if (!opened || opened.subtitleIndex !== undefined) throw remoteDownloadRefused();
      if (opened.owner.userId !== reference.ownerUserId || opened.connectionId !== reference.connectionId
        || opened.libraryId !== reference.libraryId || opened.generation !== reference.generation
        || opened.provider !== reference.provider || opened.serverId !== reference.serverId
        || opened.accountId !== reference.accountId || opened.itemId !== reference.itemId
        || opened.mediaSourceId !== reference.mediaSourceId) throw remoteDownloadRefused();
    }
    if (!nameExtension(stream.behaviorHints?.filename ?? stream.name)) {
      throw new AppError("The media server did not provide a supported original file format.", "err.mediaServerFormatUnknown", 422);
    }
    return { stream: remoteDownloadStream(stream), reference };
  }

  /** The identity a queued source is deduplicated by: an exact address for a local source, and
   *  the exact version for a remote copy, whose persisted address is only the shared marker. */
  private sourceKey(job: Pick<DownloadJob, "stream" | "remoteDownload">): string | undefined {
    return job.remoteDownload ? `remote:${remoteDownloadKey(job.remoteDownload)}` : job.stream?.url;
  }

  /** The concrete place a remote copy lands: the library it writes into and the folder and base
   *  name the naming rules give it. Because one original may be explicitly saved to a different
   *  library or folder, a copy is a duplicate only when this destination matches exactly. */
  private remoteDestination(libraryId: string | undefined, settings: DownloadTargetSettings, media: MediaInfo | undefined, title: string, stream: StreamItem | undefined, kind: "movie" | "series"): string {
    const library = libraryId ?? this.defaultLibrary(kind)?.id ?? "";
    const extension = stream ? streamExtension(stream) : "";
    const { directory, base } = targetPath(media, title, extension, settings);
    return `${library}\u0000${directory}\u0000${base}`;
  }

  /** The destination of an already-queued remote copy, resolved the way admission resolved it. */
  private remoteJobDestination(job: DownloadJob): string {
    const kind = this.kindOf(job);
    return this.remoteDestination(jobLibraryId(job), job.targetSettings ?? defaultDownloadSettings()[kind], job.media, job.title, job.stream, kind);
  }

  /** The body of `add`, run under the admission lock so two clicks cannot both pass the
   *  duplicate check or the free-name search. A debrid source is delegated as it always was. */
  private async admitDirect(title: string, incoming: StreamItem, media: MediaInfo | undefined, targetSettings: DownloadTargetSettings, ownerUserId?: string, remoteDownload?: RemoteDownloadReference) {
    const { stream, reference } = this.remoteAdmission(incoming, remoteDownload, ownerUserId);
    if (!stream.url && stream.infoHash) return this.addDebrid(title, stream, media, targetSettings, ownerUserId);
    if (!stream.url) throw new AppError("Only a direct HTTP stream can be downloaded.", "err.downloadNeedsHttp");
    const kind = media?.kind === "episode" ? "series" : "movie";
    const key = reference ? `remote:${remoteDownloadKey(reference)}` : stream.url;
    // A remote copy is deduplicated by the save it performs, not by the source alone: the same
    // original may be explicitly saved to another library or folder, which is a different
    // request. A second click onto the same destination still matches the same key and is refused.
    const destination = reference ? this.remoteDestination(targetSettings.libraryId, targetSettings, media, title, stream, kind) : undefined;
    // Without this check a double click on Download yields the same film twice, because
    // uniqueTarget happily hands the second job a name with "(2)".
    if (this.jobs.some((job) => this.sourceKey(job) === key
      && (destination === undefined || this.remoteJobDestination(job) === destination)
      && job.status !== "failed" && job.status !== "completed" && this.ownedBy(job, ownerUserId)))
      throw new AppError("This source is already in the queue.", "err.sourceQueued");
    // Another account's finished file refuses only when the asker can see its library anyway;
    // otherwise the refusal would tell them what someone else downloaded.
    for (const job of this.jobs) {
      if (this.sourceKey(job) !== key || job.status !== "completed") continue;
      if (destination !== undefined && this.remoteJobDestination(job) !== destination) continue;
      const libraryId = jobLibraryId(job);
      const reachable = this.ownedBy(job, ownerUserId)
        || (libraryId !== undefined && (this.ownerSeesLibrary?.(ownerUserId ?? this.legacyOwnerId?.(), libraryId) ?? false));
      if (!reachable) continue;
      const duplicatePath = await this.jobPath(job);
      if (duplicatePath && await exists(duplicatePath)) throw new AppError("This source is already in the library.", "err.sourceDownloaded");
    }
    const extension = streamExtension(stream);
    const now = new Date().toISOString();
    const job: DownloadJob = { id: crypto.randomUUID(), ownerUserId, title, stream, media, ...(reference === undefined ? {} : { remoteDownload: reference }), status: "queued", target: "", received: 0, speed: 0, targetSettings, createdAt: now, updatedAt: now };
    try {
      try {
        const library = await this.resolveLibrary(kind, targetSettings);
        if (!library) throw new NoLibraryForKindError(kind);
        await this.ensureTarget(job, library);
        job.libraryId = library.id;
      } catch (error) {
        if (!(error instanceof LibraryUnavailableError)) throw error;
        this.pauseForLibrary(job, error);
      }
      await this.admitJob(job);
      if (job.status === "paused") return this.publicJob(job);
      this.pump();
      return this.publicJob(job);
    } finally {
      this.targetsInFlight.delete(job.target);
    }
  }

  private sameTorrent(left: StreamItem | undefined, right: StreamItem) {
    return Boolean(left?.infoHash && left.infoHash === right.infoHash && (left.fileIdx ?? 0) === (right.fileIdx ?? 0));
  }

  private async addDebrid(title: string, stream: StreamItem, media: MediaInfo | undefined, targetSettings: DownloadTargetSettings, ownerUserId?: string) {
    if (!this.debrid?.configured()) throw new AppError("Set up Real-Debrid in Settings first.", "err.debridNotConfigured");
    if (this.jobs.some((job) => this.sameTorrent(job.stream, stream) && job.status !== "failed" && job.status !== "completed" && this.ownedBy(job, ownerUserId)))
      throw new AppError("This torrent is already in the queue.", "err.torrentQueued");
    const now = new Date().toISOString();
    const job: DownloadJob = {
      id: crypto.randomUUID(), ownerUserId, title, stream, media, status: "waiting", target: "", received: 0, speed: 0,
      debrid: {}, targetSettings, createdAt: now, updatedAt: now,
    };
    try {
      try {
        const kind = media?.kind === "episode" ? "series" : "movie";
        const library = await this.resolveLibrary(kind, targetSettings);
        if (!library) throw new NoLibraryForKindError(kind);
        await this.ensureTarget(job, library);
        job.libraryId = library.id;
      } catch (error) {
        if (!(error instanceof LibraryUnavailableError)) throw error;
        this.pauseForLibrary(job, error);
      }
      await this.admitJob(job);
      if (job.status === "paused") return this.publicJob(job);
      log("INFO", "Waiting for Real-Debrid", { id: job.id, title: job.title, infoHash: stream.infoHash });
      this.scheduleDebrid(job.id);
      return this.publicJob(job);
    } finally {
      this.targetsInFlight.delete(job.target);
    }
  }

  /** A lazy job: both target and source are filled in when the download starts. A duplicate episode is not added. */
  async addPending(
    title: string,
    source: PendingSource,
    media?: MediaInfo,
    ownerUserId?: string,
    follow?: undefined,
    sourceAdmissionInput?: unknown,
  ): Promise<Omit<PublicDownload, "order"> | undefined>;
  async addPending(
    title: string,
    source: PendingSource,
    media: MediaInfo | undefined,
    ownerUserId: string | undefined,
    follow: NonNullable<DownloadJob["follow"]>,
    sourceAdmissionInput?: unknown,
  ): Promise<PendingDownloadOutcome | undefined>;
  async addPending(
    title: string,
    source: PendingSource,
    media?: MediaInfo,
    ownerUserId?: string,
    follow?: DownloadJob["follow"],
    sourceAdmissionInput?: unknown,
  ): Promise<PendingDownloadOutcome | Omit<PublicDownload, "order"> | undefined> {
    const result = await this.admitPendingInternal(title, source, media, ownerUserId, sourceAdmissionInput, follow);
    if (result.outcome === "queued") return follow ? result : result.job;
    if (!follow || result.outcome === "alreadyQueued") return undefined;
    return result;
  }

  async admitPending(
    title: string,
    source: PendingSource,
    media: MediaInfo | undefined,
    ownerUserId: string | undefined,
    sourceAdmissionInput?: unknown,
  ): Promise<PendingAdmissionOutcome> {
    const result = await this.admitPendingInternal(title, source, media, ownerUserId, sourceAdmissionInput, undefined);
    return result.outcome === "presentLocally" ? { outcome: "presentLocally" } : result;
  }

  /** Admits several lazy jobs for one owner with one queue write. Outcomes come back in
   *  request order and mean exactly what `admitPending` would have answered for each entry
   *  admitted alone, one after another, in that order. */
  async admitPendingBatch(
    requests: PendingAdmissionRequest[],
    ownerUserId: string | undefined,
  ): Promise<PendingAdmissionOutcome[]> {
    if (this.unreadable) throw new AppError("The download queue file could not be read.", "err.queueUnreadable", 503);
    const prepared = requests.map((request) => {
      const sourceAdmission = request.sourceAdmissionInput === undefined
        ? undefined
        : parseDownloadSourceAdmissionSnapshotV1(request.sourceAdmissionInput);
      const pinned = request.source.selection?.targetSettings?.libraryId;
      if (pinned !== undefined && REMOTE_LIBRARY_ID.test(pinned)) throw remoteDownloadRefused();
      return { ...request, sourceAdmission };
    });

    const outcomes: Array<PendingAdmissionOutcome | undefined> = Array.from({ length: prepared.length });
    const candidates: Array<(typeof prepared)[number] & { index: number }> = [];
    for (const [index, request] of prepared.entries()) {
      // `admitPending` answers "already queued" before it looks for a local copy; the check is
      // made again under the lock, this one only spares the lookup.
      // A job still being written may yet be reverted, so it does not answer here; the check
      // under the lock sees only what landed. A repeat within this batch needs no lookup.
      const settled = this.jobs.filter((job) => !this.admitting.has(job.id));
      if (this.hasPendingSourceIn(settled, request.source, ownerUserId)
        || candidates.some((earlier) => earlier.source.videoId === request.source.videoId && earlier.source.type === request.source.type)) {
        candidates.push({ ...request, index });
        continue;
      }
      if (request.sourceAdmission !== undefined && !request.source.videoId.startsWith(REMOTE_ITEM_VIDEO_PREFIX)) {
        const localCopy = await this.existingLocalCopyForAdmission(
          request.source,
          request.media,
          ownerUserId,
          request.sourceAdmission,
        );
        if (localCopy.status === "present") {
          outcomes[index] = { outcome: "presentLocally" };
          continue;
        }
        if (localCopy.status === "unresolved") {
          outcomes[index] = { outcome: "unresolved" };
          continue;
        }
      }
      candidates.push({ ...request, index });
    }

    return this.admit(async () => {
      const accepted: Array<{ index: number; job: DownloadJob }> = [];
      const acceptedJobs: DownloadJob[] = [];
      for (const request of candidates) {
        if (this.hasPendingSource(request.source, ownerUserId, acceptedJobs)) {
          outcomes[request.index] = { outcome: "alreadyQueued" };
          continue;
        }
        const job = this.newPendingJob(request.title, request.source, request.media, ownerUserId, request.sourceAdmission);
        accepted.push({ index: request.index, job });
        acceptedJobs.push(job);
      }
      if (!accepted.length) return outcomes as PendingAdmissionOutcome[];

      const ids = accepted.map(({ job }) => job.id);
      for (const id of ids) this.admitting.add(id);
      try {
        await this.persist({
          apply: () => { for (const { job } of accepted) this.jobs.push(job); },
          revert: () => {
            for (const { job } of accepted) {
              const at = this.jobs.indexOf(job);
              if (at >= 0) this.jobs.splice(at, 1);
            }
          },
        });
      } finally {
        for (const id of ids) this.admitting.delete(id);
      }
      for (const { index, job } of accepted) {
        outcomes[index] = { outcome: "queued", job: this.publicJob(job) };
      }
      this.pump();
      return outcomes as PendingAdmissionOutcome[];
    });
  }

  private async admitPendingInternal(
    title: string,
    source: PendingSource,
    media: MediaInfo | undefined,
    ownerUserId: string | undefined,
    sourceAdmissionInput: unknown,
    follow: DownloadJob["follow"],
  ): Promise<PendingAdmissionResult> {
    if (this.unreadable) throw new AppError("The download queue file could not be read.", "err.queueUnreadable", 503);
    const sourceAdmission = sourceAdmissionInput === undefined
      ? undefined
      : parseDownloadSourceAdmissionSnapshotV1(sourceAdmissionInput);
    // A remote library id is not a local target: it cannot be smuggled in as the pinned library.
    const pinned = source.selection?.targetSettings?.libraryId;
    if (pinned !== undefined && REMOTE_LIBRARY_ID.test(pinned)) throw remoteDownloadRefused();
    return this.admit(async () => {
      if (this.hasPendingSource(source, ownerUserId)) {
        return { outcome: "alreadyQueued" };
      }
      if (sourceAdmission !== undefined && !source.videoId.startsWith(REMOTE_ITEM_VIDEO_PREFIX)) {
        const localCopy = await this.existingLocalCopyForAdmission(source, media, ownerUserId, sourceAdmission);
        if (localCopy.status === "present") {
          return { outcome: "presentLocally", copy: localCopy.copy };
        }
        if (localCopy.status === "unresolved") return { outcome: "unresolved" };
      }
      const job = this.newPendingJob(title, source, media, ownerUserId, sourceAdmission, follow);
      await this.admitJob(job);
      this.pump();
      return { outcome: "queued", job: this.publicJob(job) };
    });
  }

  private hasPendingSource(source: PendingSource, ownerUserId: string | undefined, extra: readonly DownloadJob[] = []) {
    return this.hasPendingSourceIn(this.jobs, source, ownerUserId) || this.hasPendingSourceIn(extra, source, ownerUserId);
  }

  private hasPendingSourceIn(jobs: readonly DownloadJob[], source: PendingSource, ownerUserId: string | undefined) {
    return jobs.some((job) =>
      job.source?.videoId === source.videoId
      && job.source?.type === source.type
      && job.status !== "completed"
      && job.status !== "failed"
      && this.ownedBy(job, ownerUserId));
  }

  private async existingLocalCopyForAdmission(
    source: PendingSource,
    media: MediaInfo | undefined,
    ownerUserId: string | undefined,
    sourceAdmission: SourceAdmissionSnapshotV1,
  ): Promise<ExistingLocalCopyLookupResult> {
    if (!this.existingLocalCopy) return { status: "absent" };
    try {
      return await this.existingLocalCopy({
        ownerUserId,
        source,
        media,
        sourceAdmission,
      });
    } catch {
      return { status: "unresolved", reason: "lookupFailed" };
    }
  }

  private newPendingJob(
    title: string,
    source: PendingSource,
    media: MediaInfo | undefined,
    ownerUserId: string | undefined,
    sourceAdmission: SourceAdmissionSnapshotV1 | undefined,
    follow?: DownloadJob["follow"],
  ): DownloadJob {
    const now = new Date().toISOString();
    return {
      id: crypto.randomUUID(),
      ownerUserId,
      title,
      media,
      source: { ...source, tried: [] },
      ...(follow ? { follow } : {}),
      ...(sourceAdmission === undefined ? {} : { sourceAdmission }),
      status: "queued",
      target: "",
      received: 0,
      speed: 0,
      createdAt: now,
      updatedAt: now,
    };
  }

  /** The caller's own unfinished lazy job for a source, or nothing. A job from another account
   *  or one that already failed or finished does not answer. */
  findActiveEpisode(ownerUserId: string | undefined, type: string, videoId: string) {
    const job = this.jobs.find((job) => job.source?.type === type && job.source?.videoId === videoId
      && job.status !== "completed" && job.status !== "failed" && this.ownedBy(job, ownerUserId));
    return job ? this.publicJob(job) : undefined;
  }

  /** The account's own unfinished film jobs by catalogue id, whether they were queued by rules
   *  or as one chosen source. One whose file is in place but not yet recorded in the library
   *  is "landed", so it is never taken for missing in between. */
  activeFilms(ownerUserId: string | undefined): Map<string, "queued" | "downloading" | "landed"> {
    const films = new Map<string, "queued" | "downloading" | "landed">();
    for (const job of this.jobs) {
      const landed = job.status === "completed" && this.landing.has(job.id);
      if ((job.status === "completed" && !landed) || job.status === "failed" || !this.ownedBy(job, ownerUserId)) continue;
      const id = job.source?.type === "movie" ? job.source.videoId
        : job.media?.kind === "movie" ? job.media.id : undefined;
      if (!id) continue;
      if (landed) films.set(id, "landed");
      else if (job.status === "downloading") films.set(id, "downloading");
      else if (!films.has(id)) films.set(id, "queued");
    }
    return films;
  }

  activeEpisodeIn(ownerUserId: string | undefined, input: {
    type: string;
    videoId: string;
    libraryId: string;
    seriesFolder: string;
    season: number;
    episode: number;
  }): boolean {
    const folder = safeName(input.seriesFolder);
    return this.jobs.some((job) => {
      if (job.status === "completed" || job.status === "failed" || !this.ownedBy(job, ownerUserId)) return false;
      if (job.source?.type === input.type && job.source.videoId === input.videoId) return true;
      if (job.media?.kind !== "episode" || job.media.season !== input.season || job.media.episode !== input.episode) return false;
      const libraryId = jobLibraryId(job) ?? this.defaultLibrary?.("series")?.id;
      return libraryId === input.libraryId && safeName(job.media.title ?? "") === folder;
    });
  }

  /** Ties a job the owner queued by hand to the follow that now wants the same episode. */
  async adopt(id: string, follow: NonNullable<DownloadJob["follow"]>) {
    if (this.unreadable) throw new AppError("The download queue file could not be read.", "err.queueUnreadable", 503);
    const job = this.jobs.find((item) => item.id === id);
    if (!job) return;
    const previous = job.follow;
    await this.persist({
      apply: () => { job.follow = follow; },
      revert: () => { if (previous === undefined) delete job.follow; else job.follow = previous; },
    });
  }

  /** The public shape of the jobs that carry a follow, for reconciliation. */
  followJobs() {
    return this.jobs.filter((job) => job.follow).map((job) => this.publicJob(job));
  }

  /** One job by id, in the shape the interface sees, or nothing. */
  get(id: string) {
    const job = this.jobs.find((item) => item.id === id);
    return job ? this.publicJob(job) : undefined;
  }

  /** One job by id, with the same order `list()` reports. */
  find(id: string): PublicDownload | undefined {
    const index = this.jobs.findIndex((job) => job.id === id);
    const job = this.jobs[index];
    return job ? { ...this.publicJob(job), order: index } : undefined;
  }

  /** History can be cleared, but the files stay. A free name therefore has to be looked for on
   *  disk as well, or a finished film would be quietly overwritten by downloading the same title. */
  private async uniqueTarget(job: DownloadJob, library: LibraryRecord | undefined, directory: string, base: string, extension: string, subtitleLanguage?: string) {
    const root = library?.root ?? this.downloadDir;
    for (let copy = 1; copy <= 999; copy += 1) {
      const relative = joinTarget(directory, fitTargetName(root, directory, base, extension, copy), extension, copy);
      const target = library ? libraryPath(library.id, relative) : relative;
      if (this.jobs.some((job) => job.target === target)) continue;
      if (this.targetsInFlight.has(target)) continue;
      const full = await this.safeTargetPath(job, path.join(root, relative), { root, libraryId: library?.id });
      const physical = foldPath(path.normalize(full));
      if ([...this.targetsInFlight.values()].some((reserved) => foldPath(path.normalize(reserved)) === physical)) continue;
      this.targetsInFlight.set(target, full);
      // Resolving every job walks the disk once per history entry; only a job with the same
      // file name can be the same file under another spelling, so the rest are never resolved.
      const name = foldPath(path.basename(full));
      const occupied = await Promise.all(this.jobs.map(async (existing) => {
        const located = existing.target ? this.locate(existing) : undefined;
        if (!located || foldPath(path.basename(located.relative)) !== name) return false;
        const existingPath = await this.jobPath(existing).catch(() => undefined);
        return existingPath !== undefined && foldPath(path.normalize(existingPath)) === physical;
      }));
      if (occupied.some(Boolean)) { this.targetsInFlight.delete(target); continue; }
      if (await exists(full) || await exists(`${full}.part`)
        || (subtitleLanguage && await exists(`${full.slice(0, full.length - extension.length)}.${subtitleLanguage}.vtt`))) { this.targetsInFlight.delete(target); continue; }
      return target;
    }
    throw new AppError("Could not find a free file name.", "err.noFreeName");
  }

  async pause(id: string) {
    const job = this.require(id);
    if (job.status === "completed") throw new AppError("A finished download cannot be paused.", "err.cannotPauseCompleted");
    this.clearDebrid(id);
    if (this.active.has(id)) this.pauseRequested.add(id);
    job.status = "paused";
    job.pauseReason = "user";
    job.speed = 0;
    job.updatedAt = new Date().toISOString();
    this.active.get(id)?.abort();
    log("INFO", "Download paused", { id, title: job.title, received: job.received });
    await this.save();
    for (let attempt = 0; attempt < 100 && this.active.has(id); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    // The others of its provider may have been waiting only for this one's next try.
    this.pump();
  }

  async startNow(id: string): Promise<void> {
    const waiting = this.require(id);
    if (this.active.has(id)) {
      // Only a transfer the window just aborted is worth waiting for; a running one is refused now.
      if (waiting.status !== "paused" || waiting.pauseReason !== "schedule") {
        throw new AppError("Only a download that waits for the window can be started now.", "err.downloadNowNotWaiting", 409);
      }
      await this.runningById.get(id);
    }
    const job = this.require(id);
    if (job.status === "paused" && job.pauseReason === "schedule") {
      job.status = "queued";
      job.pauseReason = undefined;
      job.notBefore = undefined;
      this.setError(job);
      job.updatedAt = new Date(this.now()).toISOString();
    } else if (job.status !== "queued") {
      throw new AppError(
        "Only a download that waits for the window can be started now.",
        "err.downloadNowNotWaiting",
        409,
      );
    }
    job.windowExempt = true;
    await this.save();
    this.pump();
  }

  /** Pauses the queued and running jobs a named cause takes away. A transfer in flight is
   *  aborted rather than left running behind a paused row: the sweep that calls this is the
   *  answer to work that keeps going on its own. A job already paused, failed or finished is
   *  left as it is -- it is not running, and its own reason is a different statement. */
  async pauseMatching(match: (job: DownloadJob) => boolean): Promise<number> {
    const running: DownloadStatus[] = ["queued", "waiting", "checking", "downloading"];
    const hit = this.jobs.filter((job) => running.includes(job.status) && match(job));
    for (const job of hit) {
      this.clearDebrid(job.id);
      if (this.active.has(job.id)) this.pauseRequested.add(job.id);
      this.pauseForPermission(job);
      this.active.get(job.id)?.abort();
    }
    if (!hit.length) return 0;
    await this.save();
    this.pump();
    for (const job of hit) {
      for (let attempt = 0; attempt < 100 && this.active.has(job.id); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return hit.length;
  }

  /** Pauses queued and running jobs whose kind the library no longer accepts. The current
   *  library record decides, and compatible jobs keep their place and continue. */
  async pauseIncompatibleLibraryJobs(libraryId: string): Promise<number> {
    const library = await this.currentLibrary(libraryId);
    if (!library || library.type === "mixed") return 0;
    const incompatible = library.type === "movie" ? "series" : "movie";
    const running: DownloadStatus[] = ["queued", "waiting", "checking", "downloading"];
    const hit = this.jobs.filter((job) => running.includes(job.status)
      && jobLibraryId(job) === library.id
      && this.kindOf(job) === incompatible);
    for (const job of hit) {
      this.clearDebrid(job.id);
      if (this.active.has(job.id)) this.pauseRequested.add(job.id);
      this.pauseForLibrary(job, new LibraryUnavailableError(library.id));
      this.active.get(job.id)?.abort();
    }
    if (!hit.length) return 0;
    await this.save();
    this.pump();
    await Promise.all(hit.map((job) => this.runningById.get(job.id)).filter((run): run is Promise<void> => run !== undefined));
    return hit.length;
  }

  /** Drops every unfinished job the predicate names, its partial file with it. What is
   *  completed stays: it is in the library and belongs to nobody's access any more. */
  async removeMatching(match: (job: DownloadJob) => boolean): Promise<number> {
    const jobs = this.jobs.filter((job) => job.status !== "completed" && match(job));
    for (const job of jobs) {
      this.clearDebrid(job.id);
      if (this.active.has(job.id)) this.pauseRequested.add(job.id);
      this.pauseForPermission(job);
      this.active.get(job.id)?.abort();
    }
    if (!jobs.length) return 0;
    await this.save();
    for (const job of jobs) await this.remove(job.id, "account");
    return jobs.length;
  }

  async resume(id: string) {
    // A row can read paused while its aborted transfer still settles; resuming under it would
    // take away the pause mark the transfer reads, and the abort would count as a dropped line.
    // Only a paused row is worth waiting for; a running one is refused now, or a stale click
    // would hang and later undo a pause the person made in the meantime.
    if (this.active.has(id)) {
      if (this.require(id).status !== "paused") throw new AppError("This item cannot be resumed.", "err.cannotResume");
      await this.runningById.get(id);
    }
    const job = this.require(id);
    if (this.unavailableRemoteDownload(job)) {
      this.failUnavailableRemoteDownload(job);
      await this.save();
      return;
    }
    if (!(["paused", "failed"] as DownloadStatus[]).includes(job.status)) throw new AppError("This item cannot be resumed.", "err.cannotResume");
    const pausedLibraryId = job.libraryId;
    const storageRoot = this.locate(job)?.root;
    if (job.sourceAdmission && job.stream) {
      if (job.status === "failed") await this.requirePartialsGone(job);
      await this.discardProfileSelection(job, job.status === "failed");
    }
    // Read again here rather than trusted from when the job was paused: the right may have
    // gone while it waited, and the answer is what decides.
    const refusal = await this.ownerRefusal(job);
    if (refusal) {
      this.pauseForRefusal(job, refusal);
      await this.save();
      return;
    }
    if (job.pauseReason === "library" && pausedLibraryId) {
      const library = await this.currentLibrary(pausedLibraryId);
      if (!library || !libraryUsable(library) || !libraryAcceptsKind(library, this.kindOf(job))) {
        throw new AppError("The library this download goes to is not available right now.", "err.libraryNotWritable");
      }
      await this.ensureTarget(job, library);
    } else if (!job.target && job.stream) {
      // A direct job that failed before it had anywhere to go, because no library took its kind.
      // Asking again either names the file or refuses the same way; it never falls to the
      // download directory, which is not where the rule asked for it.
      const kind = this.kindOf(job);
      const library = await this.resolveLibrary(kind, job.targetSettings ?? defaultDownloadSettings().movie);
      if (!library) throw new NoLibraryForKindError(kind);
      await this.ensureTarget(job, library);
      job.libraryId = library.id;
    }
    if (this.halt || job.pauseReason === "storage") {
      const space = storageRoot ? await this.freeSpace(storageRoot) : {};
      if (!this.hasRoom(space)) throw new AppError(this.halt?.message ?? "No space left on the disk.", this.halt?.messageKey ?? "err.noSpace");
      this.releaseStorageHalt();
    }
    this.pauseRequested.delete(id);
    if (job.status === "paused" || job.status === "failed") {
      const waiting = Boolean(job.stream?.infoHash && !job.stream.url);
      job.status = waiting ? "waiting" : "queued";
      this.setError(job);
      job.pauseReason = undefined;
      job.notBefore = undefined;
      job.updatedAt = new Date().toISOString();
      if (waiting) this.scheduleDebrid(job.id);
    }
    await this.save();
    this.pump();
  }

  /** A lazy job may be retried under new rules: the selection is swapped before the next
   *  resolve, so a follow whose settings changed does not leave a stale failed copy behind. */
  async retry(
    id: string,
    selection?: DownloadSelection,
    sourceAdmission?: SourceAdmissionSnapshotV1,
  ) {
    const job = this.require(id);
    if (job.status !== "failed") throw new AppError("Only a failed download can be retried.", "err.retryOnlyFailed");
    if (this.unavailableRemoteDownload(job)) {
      this.failUnavailableRemoteDownload(job);
      await this.save();
      return;
    }
    const rulesAdmission = sourceAdmission === undefined
      ? undefined
      : parseDownloadSourceAdmissionSnapshotV1(sourceAdmission);
    if (rulesAdmission !== undefined
      && (rulesAdmission.profile.template !== "rules"
        || job.sourceAdmission?.profile.template !== "rules")) {
      throw new SourceAdmissionValidationError();
    }
    const pinned = job.sourceAdmission === undefined ? selection?.targetSettings?.libraryId : undefined;
    if (pinned !== undefined && REMOTE_LIBRARY_ID.test(pinned)) throw remoteDownloadRefused();
    if (job.sourceAdmission && job.stream) {
      await this.requirePartialsGone(job);
      await this.discardProfileSelection(job, true);
    }
    delete job.travelCursor;
    delete job.sourceFallbackAttempts;
    delete job.travelTemporaryFailures;
    delete job.travelBudgetAttempts;
    delete job.rulesCursor;
    delete job.rulesTemporaryFailures;
    delete job.rulesBudgetAttempts;
    job.retryCount = 0;
    job.notBefore = undefined;
    if (job.source) {
      if (selection && !job.stream && job.sourceAdmission === undefined) job.source.selection = selection;
      // A manual retry starts a fresh attempt after an upstream change; within one attempt,
      // failed sources stay marked and are not tried twice.
      job.source.tried = [];
      if (!job.stream) { job.target = ""; job.received = 0; job.total = undefined; }
    }
    if (job.source && !job.stream) this.retrySourceHook?.({ type: job.source.type, videoId: job.source.videoId });
    if (rulesAdmission !== undefined) job.sourceAdmission = rulesAdmission;
    return this.resume(id);
  }

  private clearDebrid(id: string) {
    const timer = this.debridTimers.get(id);
    if (timer) clearTimeout(timer);
    this.debridTimers.delete(id);
  }

  private scheduleDebrid(id: string, delay = 0) {
    this.clearDebrid(id);
    if (this.stopped) return;
    const timer = setTimeout(() => {
      this.debridTimers.delete(id);
      const poll = this.pollDebrid(id);
      this.running.add(poll);
      void poll.finally(() => this.running.delete(poll));
    }, delay);
    timer.unref?.();
    this.debridTimers.set(id, timer);
  }

  /** The torrent Real-Debrid could not deliver. A lazy job has other sources left, so it goes
   *  back to the queue and the next resolve picks one; a manual job was queued for this very
   *  torrent and fails, as it always has. */
  private async debridSourceFailed(job: DownloadJob, message: string, key?: string) {
    if (!job.source) {
      job.status = "failed";
      this.setError(job, message, key);
      job.updatedAt = new Date(this.now()).toISOString();
      log("ERROR", "Real-Debrid job failed", { id: job.id, title: job.title, reason: message });
      await this.save();
      return;
    }
    if (isExecutableDownloadSnapshot(job.sourceAdmission) && job.stream) {
      job.sourceFallbackAttempts = (job.sourceFallbackAttempts ?? 0) + 1;
      if (job.sourceFallbackAttempts >= SOURCE_FALLBACK_ATTEMPT_LIMIT) {
        await this.failProfileSourceFallback(job, true);
        log("ERROR", "The selected torrent exhausted its source fallback budget", {
          id: job.id, title: job.title, reason: message, tried: job.source.tried.length,
        });
        await this.save();
        return;
      }
      await this.discardProfileSelection(job, true);
      job.status = "queued";
      this.setError(job, `Source failed (${message}), trying the next one\u2026`, "err.sourceFailedTryingNext", { reason: message });
      job.updatedAt = new Date(this.now()).toISOString();
      log("WARN", "The selected torrent failed, trying the next source", {
        id: job.id, title: job.title, reason: message, tried: job.source.tried.length,
        fallback: job.sourceFallbackAttempts,
      });
      await this.save();
      this.pump();
      return;
    }
    if (job.stream) job.source.tried.push(torrentKey(job.stream));
    job.stream = undefined;
    job.subtitle = undefined;
    job.resolution = undefined;
    delete job.sourceStreamAddonIdentity;
    delete job.sourceSubtitleAddonIdentity;
    job.target = "";
    job.debrid = undefined;
    job.debridStartedAt = undefined;
    job.received = 0; job.total = undefined; job.segments = undefined; job.rangesIgnored = undefined; job.retryCount = 0; job.notBefore = undefined;
    job.status = "queued";
    this.setError(job, `Source failed (${message}), trying the next one\u2026`, "err.sourceFailedTryingNext", { reason: message });
    job.updatedAt = new Date(this.now()).toISOString();
    log("WARN", "The torrent failed, trying the next source", { id: job.id, title: job.title, reason: message, tried: job.source.tried.length });
    await this.save();
    this.pump();
  }

  /** The file Real-Debrid resolved has to be the episode the job asked for. A season pack lists
   *  every episode, and a wrong pick would save one episode under another's name. */
  private debridWrongEpisode(job: DownloadJob, filename: string | undefined): boolean {
    if (job.media?.kind !== "episode" || !filename) return false;
    const marker = episodeTag(filename);
    if (!marker) return false;
    const media = job.media;
    return (media.episode != null && marker.episode !== media.episode)
      || (media.season != null && marker.season != null && marker.season !== media.season);
  }

  private async debridMayContinue(job: DownloadJob): Promise<boolean> {
    if (!this.jobs.includes(job) || job.status !== "waiting") return false;
    const refusal = await this.ownerRefusal(job);
    if (!refusal) return this.jobs.includes(job) && job.status === "waiting";
    this.clearDebrid(job.id);
    if (this.jobs.includes(job) && job.status === "waiting") {
      this.pauseForRefusal(job, refusal);
      await this.save();
    }
    return false;
  }

  private async pollDebrid(id: string) {
    const job = this.jobs.find((item) => item.id === id);
    if (!job || job.status !== "waiting" || this.debridBusy.has(id)) return;
    this.debridBusy.add(id);
    try {
      if (!await this.debridMayContinue(job)) return;
      if (this.now() - Date.parse(job.debridStartedAt ?? job.createdAt) > this.debridTimeoutMs) {
        await this.debridSourceFailed(job, "Real-Debrid did not finish the torrent in time.", "err.debridTimeout");
        return;
      }
      if (!this.debrid?.configured()) {
        job.status = "failed"; this.setError(job, "The Real-Debrid token is missing.", "err.debridTokenMissing"); job.updatedAt = new Date().toISOString();
        await this.save();
        return;
      }
      const infoHash = job.stream?.infoHash;
      if (!infoHash) {
        job.status = "failed"; this.setError(job, "The torrent has no infoHash.", "err.jobNoInfoHash"); job.updatedAt = new Date().toISOString();
        await this.save();
        return;
      }
      const exactFile = isExecutableDownloadSnapshot(job.sourceAdmission) && typeof job.stream?.fileIdx === "number";
      const firstStatusRead = job.debrid?.status === undefined;
      const firstTorrent = job.debrid?.torrentId === undefined;
      const remember = this.rememberDebridReady;
      const result = await this.debrid.advance({
        infoHash,
        fileIdx: job.stream?.fileIdx,
        torrentId: job.debrid?.torrentId,
        ...(exactFile ? { exactFile: true } : {}),
        ...(!firstStatusRead || remember === undefined ? {} : {
          onFirstStatus: async (status: string) => {
            if (status !== "downloaded") return;
            try {
              await remember(infoHash);
            } catch (error) {
              log("WARN", "The Real-Debrid readiness could not be remembered", {
                id: job.id,
                reason: error instanceof Error ? error.message : String(error),
              });
            }
          },
        }),
      });
      if (!await this.debridMayContinue(job)) return;
      const debrid = { torrentId: result.torrentId, progress: result.ready ? 100 : result.progress, status: result.ready ? "downloaded" : result.status };
      job.debrid = debrid;
      job.updatedAt = new Date().toISOString();
      if (result.ready) {
        const filename = result.filename ?? job.stream?.behaviorHints?.filename;
        if (this.debridWrongEpisode(job, filename)) {
          await this.debridSourceFailed(job, "Real-Debrid resolved a different episode.", "err.debridWrongEpisode");
          return;
        }
        if (isExecutableDownloadSnapshot(job.sourceAdmission) && !isHttpDownloadUrl(result.url)) {
          await this.debridSourceFailed(job, "Real-Debrid returned an invalid download URL.", "err.noMatchingSource");
          return;
        }
        job.stream = {
          ...job.stream,
          url: result.url,
          behaviorHints: { ...job.stream?.behaviorHints, filename: result.filename ?? job.stream?.behaviorHints?.filename },
        };
        job.status = "queued";
        this.setError(job);
        log("INFO", "Real-Debrid finished, HTTP download will start", { id: job.id, title: job.title });
        await this.save();
        this.pump();
        return;
      }
      // A new torrent id is the handle every later poll needs. Losing it makes the next run add
      // the same magnet again, so it is durable before this poll returns; progress numbers stay
      // on the slower checkpoint.
      const retryPersistence = firstTorrent || this.debridPersistencePending.has(job.id);
      if (retryPersistence) {
        try {
          await this.persist({
            apply: () => { job.debrid = debrid; },
            // A failed disk write must not discard the live handle: later polls must reuse it
            // instead of adding the same magnet again, and this flag retries the write.
            revert: () => { job.debrid = debrid; },
          });
          this.debridPersistencePending.delete(job.id);
        } catch {
          this.debridPersistencePending.add(job.id);
          this.scheduleDebrid(job.id, Math.max(this.debridPollMs, this.debridRetryMs));
          return;
        }
      } else this.saveSoon();
      this.scheduleDebrid(job.id, this.debridPollMs);
    } catch (error) {
      if (!await this.debridMayContinue(job)) return;
      this.setError(job, error instanceof Error ? error.message : String(error));
      job.updatedAt = new Date().toISOString();
      if (isRetryableDebridFailure(error)) {
        log("WARN", "Real-Debrid is busy, will retry", { id: job.id, title: job.title, reason: job.error });
        await this.save();
        this.scheduleDebrid(job.id, Math.max(this.debridPollMs, this.debridRetryMs));
        return;
      }
      await this.debridSourceFailed(job, error instanceof Error ? error.message : String(error));
    } finally {
      this.debridBusy.delete(id);
    }
  }

  async remove(id: string, reason: "user" | "account" = "user") {
    const index = this.jobs.findIndex((job) => job.id === id);
    if (index < 0) throw new AppError("The item was not found.", "err.itemNotFound");
    // A guard that throws refuses the removal: the row is left as it was.
    await this.beforeRemove?.(this.jobs[index], reason);
    const job = this.jobs.find((item) => item.id === id);
    if (!job) return;
    // The row leaves the file before its partial leaves the disk: a removal whose write fails
    // keeps both, rather than coming back after a restart with nothing to resume from.
    let at = -1;
    await this.persist({
      apply: () => { at = this.jobs.indexOf(job); if (at >= 0) this.jobs.splice(at, 1); },
      revert: () => { if (at >= 0 && !this.jobs.includes(job)) this.jobs.splice(Math.min(at, this.jobs.length), 0, job); },
    });
    if (at < 0) return;
    this.debridPersistencePending.delete(id);
    this.active.get(id)?.abort();
    if (job.status !== "completed" && job.target) {
      try {
        const partial = await this.jobPath(job);
        if (partial) await this.dropPartial(job, `${partial}.part`, "A removed download left a temporary file behind");
        const subtitleFiles = await this.subtitleFiles(job);
        for (const file of waitingSubtitles(subtitleFiles)) await this.dropPartial(job, file, "A removed download left a temporary file behind");
      } catch (error) {
        log("WARN", "A removed download's unsafe target was left untouched", {
          id: job.id,
          reason: messageKeyOf(error) ?? (error instanceof Error ? error.message : String(error)),
        });
      }
    }
    this.pump();
  }

  async move(id: string, direction: -1 | 1) {
    const index = this.jobs.findIndex((job) => job.id === id);
    if (index < 0) throw new AppError("The item was not found.", "err.itemNotFound");
    const next = Math.max(0, Math.min(this.jobs.length - 1, index + direction));
    if (next !== index) { const [job] = this.jobs.splice(index, 1); this.jobs.splice(next, 0, job); await this.save(); }
    this.pump();
  }

  async moveBlock(ids: readonly string[], position: "top" | "bottom"): Promise<number> {
    // Only waiting work has a queue place; running and finished jobs stay where they are.
    const movable = (job: DownloadJob) => job.status !== "checking" && job.status !== "downloading" && job.status !== "completed";
    const wanted = new Set(this.jobs.filter((job) => ids.includes(job.id) && movable(job)).map((job) => job.id));
    const block = this.jobs.filter((job) => wanted.has(job.id));
    if (!block.length) {
      this.pump();
      return 0;
    }
    const remainder = this.jobs.filter((job) => !wanted.has(job.id));
    const next = position === "top" ? [...block, ...remainder] : [...remainder, ...block];
    if (next.some((job, index) => job !== this.jobs[index])) {
      this.jobs = next;
      await this.save();
    }
    this.pump();
    return block.length;
  }

  /** Finished jobs, for seeding the statistics from the queue. */
  history() {
    return this.jobs.filter((job) => job.status === "completed" && !job.reusedLocalCopy).map((job) => ({
      // A remote copy has no meaningful address, and its marker is not one: only a local
      // source's URL is reported.
      at: job.updatedAt, bytes: job.received, url: job.remoteDownload ? undefined : job.stream?.url, addonKey: job.stream?.addonKey,
      addonName: job.stream?.addonName, title: job.title, kind: job.media?.kind,
    }));
  }
  async clearCompleted(include: (job: Readonly<DownloadJob>) => boolean = () => true) {
    const completed = this.jobs.filter((job) => job.status === "completed" && include(job));
    await this.beforeClearCompleted?.(completed);
    let before: DownloadJob[] = [];
    await this.persist({
      apply: () => { before = this.jobs; this.jobs = this.jobs.filter((job) => !completed.includes(job)); },
      revert: () => { this.jobs = before.filter((job) => completed.includes(job) || this.jobs.includes(job)); },
    });
  }
  changed() {
    void this.applyWindow().then(
      () => this.pump(),
      () => this.pump(),
    );
  }

  async setTravelCursor(id: string, cursor?: TravelContinuationCursorV1): Promise<void> {
    const job = this.require(id);
    const canonical = cursor === undefined ? undefined : parseTravelContinuationCursorV1(cursor);
    if ((job.status !== "queued" && job.status !== "checking") || !supportsTravelCursor(job)) {
      throw new Error("A Travel continuation cursor requires a queued Travel snapshot job.");
    }
    const previous = job.travelCursor;
    const previousBudgetAttempts = job.travelBudgetAttempts;
    await this.persist({
      apply: () => {
        if (canonical === undefined) delete job.travelCursor;
        else job.travelCursor = canonical;
        delete job.travelBudgetAttempts;
      },
      revert: () => {
        if (previous === undefined) delete job.travelCursor;
        else job.travelCursor = previous;
        if (previousBudgetAttempts === undefined) delete job.travelBudgetAttempts;
        else job.travelBudgetAttempts = previousBudgetAttempts;
      },
    });
  }

  async setRulesCursor(id: string, cursor?: RulesContinuationCursorV1): Promise<void> {
    const job = this.require(id);
    const canonical = cursor === undefined ? undefined : parseRulesContinuationCursorV1(cursor);
    if ((job.status !== "queued" && job.status !== "checking") || !supportsRulesCursor(job)) {
      throw new Error("A rules continuation cursor requires a queued rules snapshot job.");
    }
    const previous = job.rulesCursor;
    const previousBudgetAttempts = job.rulesBudgetAttempts;
    await this.persist({
      apply: () => {
        if (canonical === undefined) delete job.rulesCursor;
        else job.rulesCursor = canonical;
        delete job.rulesBudgetAttempts;
      },
      revert: () => {
        if (previous === undefined) delete job.rulesCursor;
        else job.rulesCursor = previous;
        if (previousBudgetAttempts === undefined) delete job.rulesBudgetAttempts;
        else job.rulesBudgetAttempts = previousBudgetAttempts;
      },
    });
  }

  /** The key travels with the text so the interface can render a stored failure in
   *  whatever language is set now, not the one that was set when it failed. */
  private setError(job: DownloadJob, message?: string, key?: string, vars?: Record<string, string | number>) {
    job.error = message; job.errorKey = key; job.errorVars = vars;
  }

  private failSourceAdmission(job: DownloadJob) {
    job.status = "failed";
    job.speed = 0;
    this.setError(job, SOURCE_ADMISSION_RUNTIME_UNAVAILABLE.message, SOURCE_ADMISSION_RUNTIME_UNAVAILABLE.key);
    job.updatedAt = new Date(this.now()).toISOString();
  }

  private async failProfileSourceFallback(job: DownloadJob, markTried: boolean) {
    await this.discardProfileSelection(job, markTried);
    job.status = "failed";
    job.speed = 0;
    this.setError(job, "No matching source was found.", "err.noMatchingSource");
  }

  private require(id: string) { const job = this.jobs.find((item) => item.id === id); if (!job) throw new AppError("The item was not found.", "err.itemNotFound"); return job; }
  /** Source addresses (often carrying tokens) must not reach the interface; only the lazy flag goes out. */
  private publicJob(job: DownloadJob): Omit<PublicDownload, "order"> {
    const {
      stream, source, subtitle: _subtitle, remoteDownload: _remoteDownload, notBefore: _notBefore,
      debrid, segments, sourceAdmission: _sourceAdmission, travelCursor: _travelCursor,
      rulesCursor: _rulesCursor,
      sourceStreamAddonIdentity: _sourceStreamAddonIdentity,
      sourceSubtitleAddonIdentity: _sourceSubtitleAddonIdentity,
      sourceFallbackAttempts: _sourceFallbackAttempts,
      travelTemporaryFailures: _travelTemporaryFailures, travelBudgetAttempts: _travelBudgetAttempts,
      notifiedFailureKey: _notifiedFailureKey, notifiedFailureSeq: _notifiedFailureSeq,
      rulesTemporaryFailures: _rulesTemporaryFailures, rulesBudgetAttempts: _rulesBudgetAttempts, ...rest
    } = job;
    const origin = downloadOrigin(job);
    return {
      ...rest,
      ...(origin ? { origin } : {}),
      ownerUserId: this.ownerOf(job),
      pending: job.status !== "completed" && !stream && Boolean(source),
      debridProgress: debrid?.progress,
      segments: segments?.length,
    };
  }
  /** Saves have to run one after another: concurrent writes share one .tmp and the second
   *  rename then has nothing to move. Each write reports its own failure, while the chain
   *  itself swallows it so stop() and later writes carry on. A change handed in is made only
   *  when this write's turn comes and undone before the next write runs, so no other write
   *  ever stores a change whose own write failed. */
  private write(change?: QueueWriteChange): Promise<void> {
    const run = this.saveChain.then(async () => {
      if (this.unreadable) return;
      await change?.apply();
      this.trackRun();
      let stage: QueueNotificationStage | undefined;
      let stagedNotices: QueueNotice[] = [];
      const failureFields = new Map<string, Pick<DownloadJob, "notifiedFailureKey" | "notifiedFailureSeq">>();
      try {
        if (this.database) {
          if (this.notifications) {
            const transitions: QueueJobTransition[] = [];
            for (const job of this.jobs) {
              const stored = this.persisted.get(job.id);
              if (!stored || stored.status === job.status) continue;
              if (job.status !== "completed" && job.status !== "failed") continue;
              if (job.status === "failed" && (job.errorKey ?? "unknown") === job.notifiedFailureKey) continue;
              transitions.push({
                job,
                owner: this.ownerOf(job),
                status: job.status,
                ...(job.status === "failed" ? { failureSeq: (job.notifiedFailureSeq ?? 0) + 1 } : {}),
              });
            }
            stagedNotices = [...this.pendingNotices];
            stage = this.notifications.stage({ transitions, notices: stagedNotices });
            for (const id of stage.failuresNotified) {
              const job = this.jobs.find((candidate) => candidate.id === id);
              if (!job) continue;
              failureFields.set(id, {
                notifiedFailureKey: job.notifiedFailureKey,
                notifiedFailureSeq: job.notifiedFailureSeq,
              });
              job.notifiedFailureKey = job.errorKey ?? "unknown";
              job.notifiedFailureSeq = (job.notifiedFailureSeq ?? 0) + 1;
            }
          } else {
            this.pendingNotices = [];
          }
          const statements: Statement[] = [];
          const next = new Map<string, { position: number; json: string; status: DownloadStatus }>();
          for (const [position, job] of this.jobs.entries()) {
            const json = JSON.stringify(job);
            next.set(job.id, { position, json, status: job.status });
            const stored = this.persisted.get(job.id);
            if (!stored || stored.position !== position || stored.json !== json) {
              statements.push({ sql: DOWNLOAD_JOB_UPSERT, params: [job.id, position, json] });
            }
          }
          for (const id of this.persisted.keys()) {
            if (!next.has(id)) statements.push({ sql: "DELETE FROM download_jobs WHERE id = ?", params: [id] });
          }
          if (stage?.statements.length) statements.push(...stage.statements);
          if (statements.length) await this.database.batch(statements);
          this.persisted = next;
          if (stage) {
            const handed = new Set(stagedNotices);
            this.pendingNotices = this.pendingNotices.filter((notice) => !handed.has(notice));
            stage.committed();
          } else this.pendingNotices = [];
          return;
        }
        this.pendingNotices = [];
        const tmp = `${this.stateFile}.tmp`;
        await this.writeState(tmp, JSON.stringify(this.jobs, null, 2));
        await renameWithRetry(tmp, this.stateFile);
      } catch (error) {
        for (const [id, fields] of failureFields) {
          const job = this.jobs.find((candidate) => candidate.id === id);
          if (!job) continue;
          if (fields.notifiedFailureKey === undefined) delete job.notifiedFailureKey;
          else job.notifiedFailureKey = fields.notifiedFailureKey;
          if (fields.notifiedFailureSeq === undefined) delete job.notifiedFailureSeq;
          else job.notifiedFailureSeq = fields.notifiedFailureSeq;
        }
        if (!this.database) this.pendingNotices = [];
        change?.revert();
        throw error;
      }
    });
    this.saveChain = run.catch(() => undefined);
    return run;
  }

  /** A best-effort save: it logs and never rejects, so the many callers that do not wait for
   *  it keep working and a failed write never brings the server down. A failure is tried again
   *  on its own, logged once per run of failures, so the last change is not left only in memory. */
  private save(): Promise<void> {
    if (this.persistenceFrozen) return Promise.resolve();
    return this.write().then(
      () => {
        if (this.saveFailing) log("INFO", "The queue state was saved again");
        this.saveFailing = false;
      },
      (error) => {
        if (!this.saveFailing) log("ERROR", "The queue state could not be saved", { reason: error instanceof Error ? error.message : String(error), retryInMs: this.saveRetryMs });
        this.saveFailing = true;
        if (this.stopped || this.saveRetryTimer) return;
        this.saveRetryTimer = setTimeout(() => {
          this.saveRetryTimer = undefined;
          void this.save();
        }, this.saveRetryMs);
      },
    );
  }

  /** A save an admission waits on: the change lands with its own write or not at all, and
   *  the caller hears the failure. */
  private async persist(change: QueueWriteChange): Promise<void> {
    try {
      await this.write(change);
    } catch (error) {
      log("ERROR", "The queue state could not be saved", { reason: error instanceof Error ? error.message : String(error) });
      throw new AppError("The download queue could not be saved.", "err.queueNotSaved", 503);
    }
  }

  /** Runs each admission after the previous one has settled, so two clicks cannot both pass a
   *  duplicate check or a free-name search. A failure reaches its own caller and does not
   *  block the next admission. */
  private admit<T>(work: () => Promise<T>): Promise<T> {
    const run = this.admission.then(work, work);
    this.admission = run.catch(() => undefined);
    return run;
  }

  /** Adds the job with its own write. A failed write takes it straight back out, so nothing
   *  is left only in memory, or only on disk, to surprise the next start. */
  private async admitJob(job: DownloadJob): Promise<void> {
    this.admitting.add(job.id);
    try {
      await this.persist({
        apply: () => { this.jobs.push(job); },
        revert: () => { const at = this.jobs.indexOf(job); if (at >= 0) this.jobs.splice(at, 1); },
      });
    } finally {
      this.admitting.delete(job.id);
    }
    // The watcher started by `pauseForLibrary` may have ticked and stopped while the job was
    // not yet in the list; a paused job that nobody watches would wait for ever.
    if (job.status === "paused" && job.pauseReason === "library") this.watchLibraries();
  }
  private saveSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.save();
    }, PROGRESS_SAVE_MS);
  }
  /** The bucket a job's transfer is limited within. A remote copy is bucketed by its actual
   *  provider and server -- across connections and accounts -- never by the sealed address it
   *  was queued with. Every other job keeps the source hostname, and one whose source is not
   *  picked yet shares "?": a series added in bulk thus queues up behind itself. */
  private provider(job: DownloadJob) {
    if (job.remoteDownload) return `remote:${job.remoteDownload.provider}:${job.remoteDownload.serverId}`;
    const url = job.stream?.url; if (!url) return this.awaitedProvider.get(job.id) ?? "?"; try { return new URL(url).hostname; } catch { return "?"; }
  }

  /** How many transfers one bucket admits at once. A remote original is always one at a time,
   *  whatever the account's own per-provider preference says. */
  private providerLimit(job: DownloadJob, perProvider: number) {
    const provider = this.provider(job);
    return provider === "?" || provider.startsWith("remote:") ? 1 : perProvider;
  }

  /** Providers with a job waiting for its next try. The others of the same provider wait with it:
   *  in an outage each of them would only spend its own tries, and fail with it. */
  private resting(now: number): Set<string> {
    return new Set(this.jobs
      .filter((job) => job.status === "queued" && !this.active.has(job.id) && (job.notBefore ?? 0) > now)
      .map((job) => this.provider(job)));
  }

  private busy(provider: string, except?: string) {
    let count = 0;
    for (const job of this.jobs) if (this.active.has(job.id) && job.id !== except && this.provider(job) === provider) count += 1;
    return count;
  }

  private storageRemaining() {
    return this.jobs
      .filter((job) => job.status === "paused" && job.pauseReason === "storage")
      .reduce((sum, job) => sum + Math.max(0, (job.total ?? 0) - job.received), 0);
  }

  private hasRoom(space: { freeBytes?: number; totalBytes?: number }, remaining = this.storageRemaining()) {
    if (space.freeBytes == null) return true;
    return space.freeBytes >= storageResumeNeed(space.totalBytes, remaining);
  }

  /** The disk that matters is the one the job writes to, which is not always the download
   *  directory once a save rule names another library. */
  private async admitStorage(needed: number, root = this.downloadDir) {
    const space = await this.freeSpace(root);
    if (space.freeBytes == null) return;
    if (space.freeBytes < needed + storageHeadroom(space.totalBytes)) {
      throw new StorageError("No space left on the disk.", "ENOSPC");
    }
  }

  private releaseStorageHalt() {
    if (this.halt) this.pendingNotices.push({ kind: "resumed" });
    this.halt = undefined;
    if (this.spaceWatch) { clearInterval(this.spaceWatch); this.spaceWatch = undefined; }
    for (const job of this.jobs) {
      if (job.status === "paused" && job.pauseReason === "storage") {
        job.status = "queued";
        job.pauseReason = undefined;
        this.setError(job);
        job.notBefore = undefined;
        job.updatedAt = new Date().toISOString();
      }
    }
  }

  private syncWindowTimer(window: DownloadWindow | undefined) {
    if (this.stopped || window === undefined) {
      if (this.windowTimer) clearInterval(this.windowTimer);
      this.windowTimer = undefined;
      return;
    }
    if (this.windowTimer) return;
    this.windowTimer = setInterval(() => { void this.applyWindow(); }, this.windowCheckMs);
    this.windowTimer.unref?.();
  }

  /** Applies whichever side of the configured wall-clock boundary the queue is on now. */
  private async applyWindow() {
    if (this.stopped) return;
    const configured = this.downloadWindow?.();
    const parsed = configured === undefined ? undefined : parseDownloadWindow(configured);
    this.syncWindowTimer(parsed === "invalid" ? undefined : parsed);
    const timeZone = this.timeZone();
    const open = parsed === undefined || parsed === "invalid" || windowOpen(parsed, this.now(), timeZone);
    const previous = this.lastWindowOpen ?? true;
    this.lastWindowOpen = open;
    let changed = false;

    if (open) {
      for (const job of this.jobs) {
        if (job.status !== "paused" || job.pauseReason !== "schedule" || this.active.has(job.id)) continue;
        job.status = "queued";
        job.pauseReason = undefined;
        job.notBefore = undefined;
        this.setError(job);
        job.updatedAt = new Date(this.now()).toISOString();
        changed = true;
      }
    } else {
      for (const job of this.jobs) {
        if (!this.active.has(job.id) || job.windowExempt || (job.status !== "checking" && job.status !== "downloading")) continue;
        this.pauseRequested.add(job.id);
        job.status = "paused";
        job.pauseReason = "schedule";
        job.speed = 0;
        this.active.get(job.id)?.abort();
        changed = true;
      }
    }

    if (previous !== open) {
      log("INFO", open ? "The download window opened" : "The download window closed, running downloads paused");
    }
    if (!changed) {
      if (previous !== open && open) this.pump();
      return;
    }
    await this.save();
    if (open) this.pump();
  }

  private windowAllows(job: DownloadJob, at: number): boolean {
    if (job.windowExempt) return true;
    const configured = this.downloadWindow?.();
    if (configured === undefined) return true;
    const parsed = parseDownloadWindow(configured);
    if (parsed === undefined || parsed === "invalid") return true;
    return windowOpen(parsed, at, this.timeZone());
  }

  private async haltForStorage(reason: { message: string; key: string }) {
    const wasHalted = this.halt !== undefined;
    this.halt = { reason: "storage", at: new Date().toISOString(), message: reason.message, messageKey: reason.key };
    if (!wasHalted) this.pendingNotices.push({ kind: "halted", at: this.halt.at });
    for (const job of this.jobs) {
      if (!this.active.has(job.id) && job.status !== "downloading") continue;
      this.pauseRequested.add(job.id);
      job.status = "paused";
      job.pauseReason = "storage";
      this.setError(job, reason.message, reason.key);
      job.speed = 0;
      this.active.get(job.id)?.abort();
    }
    this.ensureSpaceWatch();
    log("ERROR", "The download queue halted because storage is unavailable", { reason: reason.message });
  }

  private ensureSpaceWatch() {
    if (this.spaceWatch) return;
    this.spaceWatch = setInterval(() => { void this.checkSpace(); }, this.spaceCheckMs);
  }

  private async checkSpace() {
    if (!this.halt) { if (this.spaceWatch) { clearInterval(this.spaceWatch); this.spaceWatch = undefined; } return; }
    try {
      // Every disk a halted job writes to has to have room again, not just the download
      // directory: a save rule may have sent one of them to another mount.
      const roots = new Set(this.jobs.filter((job) => job.pauseReason === "storage")
        .map((job) => this.locate(job)?.root)
        .filter((root): root is string => root != null));
      if (!roots.size) roots.add(this.downloadDir);
      let freeBytes: number | undefined;
      for (const root of roots) {
        const space = await this.freeSpace(root);
        if (space.freeBytes == null) return;
        if (!this.hasRoom(space, 0)) return;
        freeBytes = space.freeBytes;
      }
      log("INFO", "Storage has space again, the queue will continue", { freeBytes });
      this.releaseStorageHalt();
      await this.save();
      this.pump();
    } catch (error) {
      log("WARN", "Free space could not be checked", { reason: error instanceof Error ? error.message : String(error) });
    }
  }

  private pump() {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      if (this.halt || this.stopped) {
        this.trackRun();
        return;
      }
      const limit = Math.max(1, Math.min(8, this.concurrency()));
      const perProvider = Math.max(1, Math.min(8, this.perProvider()));
      const taken = new Map<string, number>();
      const now = this.now();
      const resting = this.resting(now);
      for (const id of this.awaitedProvider.keys()) if (!this.jobs.some((job) => job.id === id)) this.awaitedProvider.delete(id);
      for (const job of this.jobs) if (this.active.has(job.id)) { const key = this.provider(job); taken.set(key, (taken.get(key) ?? 0) + 1); }
      while (this.active.size < limit) {
        const job = this.jobs.find((item) => {
          const provider = this.provider(item);
          const providerLimit = this.providerLimit(item, perProvider);
          return this.windowAllows(item, now)
            && item.status === "queued" && !this.active.has(item.id) && !this.admitting.has(item.id) && (item.notBefore ?? 0) <= now && !resting.has(provider) && (taken.get(provider) ?? 0) < providerLimit;
        });
        if (!job) break;
        const key = this.provider(job); taken.set(key, (taken.get(key) ?? 0) + 1);
        const run = this.download(job);
        this.running.add(run);
        this.runningById.set(job.id, run);
        const done = () => {
          this.running.delete(run);
          if (this.runningById.get(job.id) === run) this.runningById.delete(job.id);
        };
        void run.then(done, done);
      }
      const waiting = this.jobs.filter((item) => item.status === "queued" && !this.active.has(item.id) && (item.notBefore ?? 0) > now);
      if (waiting.length) {
        const nextAt = Math.min(...waiting.map((item) => item.notBefore!));
        if (this.retryTimer) clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => { this.retryTimer = undefined; this.pump(); }, Math.max(0, nextAt - this.now()));
      }
      this.trackRun();
    });
  }

  private queueBusy(): boolean {
    return this.jobs.some((job) =>
      job.status === "queued"
      || job.status === "waiting"
      || job.status === "checking"
      || job.status === "downloading"
      || (job.status === "paused" && (job.pauseReason === "storage" || job.pauseReason === "schedule")));
  }

  private trackFinishedJobs(run: DrainRun): void {
    const startedAt = Date.parse(run.startedAt);
    for (const job of this.jobs) {
      const entry = { id: job.id, owner: this.ownerOf(job) };
      if (job.status === "completed" && job.completedAt) {
        const completedAt = Date.parse(job.completedAt);
        if (Number.isFinite(completedAt) && completedAt >= startedAt) {
          run.failed.delete(job.id);
          run.completed.set(job.id, entry);
        }
      } else if (job.status === "failed" && !run.completed.has(job.id)) {
        const updatedAt = Date.parse(job.updatedAt);
        if (Number.isFinite(updatedAt) && updatedAt >= startedAt) run.failed.set(job.id, entry);
      } else {
        // Retried after failing: it is not a failure any more. A removed row keeps counting.
        run.failed.delete(job.id);
      }
    }
  }

  private trackRun(): void {
    const busy = this.queueBusy();
    if (busy) {
      if (!this.lastBusy) {
        this.run = {
          startedAt: new Date(this.now()).toISOString(),
          completed: new Map(),
          failed: new Map(),
        };
      }
      if (this.run) this.trackFinishedJobs(this.run);
    } else if (this.lastBusy && this.run) {
      this.trackFinishedJobs(this.run);
      const run = this.run;
      this.run = undefined;
      if (run.completed.size || run.failed.size) {
        const drain: QueueDrain = {
          id: randomUUID(),
          at: new Date(this.now()).toISOString(),
          completed: [...run.completed.values()],
          failed: [...run.failed.values()],
          paused: this.jobs
            .filter((job) => job.status === "paused"
              && (job.pauseReason === "user" || job.pauseReason === "library" || job.pauseReason === "permission"))
            .map((job) => ({ id: job.id, owner: this.ownerOf(job) })),
        };
        this.lastDrain = drain;
        this.pendingNotices.push({
          kind: "finished",
          drainId: drain.id,
          completed: drain.completed,
          failed: drain.failed,
        });
        for (const entry of [...run.completed.values(), ...run.failed.values()]) {
          if (entry.owner !== undefined) this.ownerDrains.set(entry.owner, this.lastDrain);
        }
      }
    }
    this.lastBusy = busy;
  }

  /** The addons are asked for streams only here, right before one particular episode is downloaded,
   *  so adding a whole season in bulk does not set off an avalanche of requests at once. */
  private async stageSelectedProfileSource(
    job: DownloadJob,
    outcome: Extract<TravelProfileResolution | ProviderPriorityProfileResolution | RulesProfileResolution, { status: "selected" }>,
    controller: AbortController,
    startedAt: number,
  ): Promise<boolean> {
    if (!job.source || !job.sourceAdmission) {
      throw new SourceError("The job has neither a source nor a rule for finding one.");
    }
    const snapshot = job.sourceAdmission;
    const remote = "remoteDownload" in outcome;
    let selectedStream: StreamItem;
    let remoteDownload: RemoteDownloadReference | undefined;
    let subtitle: SubtitleItem | undefined;
    let streamAddonIdentity: string | undefined;
    let subtitleAddonIdentity: string | undefined;
    if (remote) {
      const admitted = this.remoteAdmission(
        outcome.stream,
        outcome.remoteDownload,
        this.ownerOf(job),
        outcome.resolution.subtitleLanguage,
      );
      selectedStream = admitted.stream;
      remoteDownload = admitted.reference;
    } else {
      selectedStream = outcome.stream;
      subtitle = outcome.subtitle;
      streamAddonIdentity = outcome.streamAddonIdentity;
      subtitleAddonIdentity = outcome.subtitleAddonIdentity;
      const hasUrl = selectedStream.url !== undefined && selectedStream.url !== "";
      if (isTravelSnapshot(snapshot) && selectedStream.infoHash !== undefined) {
        throw new SourceError("No matching source was found.", "err.noMatchingSource");
      }
      if (hasUrl) {
        if (!isHttpDownloadUrl(selectedStream.url)) {
          throw new SourceError("No matching source was found.", "err.noMatchingSource");
        }
      } else if (typeof selectedStream.infoHash !== "string"
        || selectedStream.infoHash.trim() === "") {
        throw new SourceError("No matching source was found.", "err.noMatchingSource");
      }
      if (!hasUrl && this.kindOf(job) === "series"
        && (typeof selectedStream.fileIdx !== "number"
          || !Number.isSafeInteger(selectedStream.fileIdx)
          || selectedStream.fileIdx < 0)) {
        throw new SourceError("No matching source was found.", "err.noMatchingSource");
      }
      if (subtitle !== undefined && !isHttpDownloadUrl(subtitle.url)) {
        throw new SourceError("No matching source was found.", "err.noMatchingSource");
      }
      if (isRemoteDownloadSource(selectedStream)
        || (subtitle && isRemoteMediaStream({ url: subtitle.url }))) {
        throw new SourceError("This library is read-only.", "library.readOnly");
      }
    }

    const settings = job.source.selection?.targetSettings;
    if (!settings) throw new SourceError("No matching source was found.", "err.noMatchingSource");
    const kind = this.kindOf(job);
    const staged: DownloadJob = {
      ...job,
      stream: selectedStream,
      ...(subtitle === undefined ? {} : { subtitle }),
      ...(remoteDownload === undefined ? {} : { remoteDownload }),
      resolution: outcome.resolution,
      ...(streamAddonIdentity === undefined ? {} : { sourceStreamAddonIdentity: streamAddonIdentity }),
      ...(subtitleAddonIdentity === undefined ? {} : { sourceSubtitleAddonIdentity: subtitleAddonIdentity }),
      targetSettings: settings,
    };
    const library = await this.resolveLibrary(kind, settings);
    controller.signal.throwIfAborted();
    if (!library) throw new NoLibraryForKindError(kind);
    staged.libraryId = library.id;
    try {
      await this.ensureTarget(staged, library);
      controller.signal.throwIfAborted();
    } catch (error) {
      if (staged.target) this.targetsInFlight.delete(staged.target);
      throw error;
    }

    const refused = await this.ownerRefusal(staged);
    controller.signal.throwIfAborted();
    if (refused) {
      if (staged.target) this.targetsInFlight.delete(staged.target);
      this.pauseForRefusal(job, refused);
      return false;
    }

    const previous = {
      stream: job.stream,
      subtitle: job.subtitle,
      remoteDownload: job.remoteDownload,
      resolution: job.resolution,
      streamIdentity: job.sourceStreamAddonIdentity,
      subtitleIdentity: job.sourceSubtitleAddonIdentity,
      targetSettings: job.targetSettings,
      target: job.target,
      libraryId: job.libraryId,
      cursor: job.travelCursor,
      temporaryFailures: job.travelTemporaryFailures,
      budgetAttempts: job.travelBudgetAttempts,
      rulesCursor: job.rulesCursor,
      rulesTemporaryFailures: job.rulesTemporaryFailures,
      rulesBudgetAttempts: job.rulesBudgetAttempts,
    };
    try {
      await this.persist({
        apply: () => {
          job.stream = staged.stream;
          if (staged.subtitle === undefined) delete job.subtitle;
          else job.subtitle = staged.subtitle;
          if (staged.remoteDownload === undefined) delete job.remoteDownload;
          else job.remoteDownload = staged.remoteDownload;
          job.resolution = staged.resolution;
          if (staged.sourceStreamAddonIdentity === undefined) delete job.sourceStreamAddonIdentity;
          else job.sourceStreamAddonIdentity = staged.sourceStreamAddonIdentity;
          if (staged.sourceSubtitleAddonIdentity === undefined) delete job.sourceSubtitleAddonIdentity;
          else job.sourceSubtitleAddonIdentity = staged.sourceSubtitleAddonIdentity;
          job.targetSettings = staged.targetSettings;
          job.target = staged.target;
          job.libraryId = staged.libraryId;
          delete job.travelCursor;
          delete job.travelTemporaryFailures;
          delete job.travelBudgetAttempts;
          delete job.rulesCursor;
          delete job.rulesTemporaryFailures;
          delete job.rulesBudgetAttempts;
        },
        revert: () => {
          job.stream = previous.stream;
          job.subtitle = previous.subtitle;
          if (previous.remoteDownload === undefined) delete job.remoteDownload;
          else job.remoteDownload = previous.remoteDownload;
          job.resolution = previous.resolution;
          if (previous.streamIdentity === undefined) delete job.sourceStreamAddonIdentity;
          else job.sourceStreamAddonIdentity = previous.streamIdentity;
          if (previous.subtitleIdentity === undefined) delete job.sourceSubtitleAddonIdentity;
          else job.sourceSubtitleAddonIdentity = previous.subtitleIdentity;
          job.targetSettings = previous.targetSettings;
          job.target = previous.target;
          job.libraryId = previous.libraryId;
          if (previous.cursor === undefined) delete job.travelCursor;
          else job.travelCursor = previous.cursor;
          if (previous.temporaryFailures === undefined) delete job.travelTemporaryFailures;
          else job.travelTemporaryFailures = previous.temporaryFailures;
          if (previous.budgetAttempts === undefined) delete job.travelBudgetAttempts;
          else job.travelBudgetAttempts = previous.budgetAttempts;
          if (previous.rulesCursor === undefined) delete job.rulesCursor;
          else job.rulesCursor = previous.rulesCursor;
          if (previous.rulesTemporaryFailures === undefined) delete job.rulesTemporaryFailures;
          else job.rulesTemporaryFailures = previous.rulesTemporaryFailures;
          if (previous.rulesBudgetAttempts === undefined) delete job.rulesBudgetAttempts;
          else job.rulesBudgetAttempts = previous.rulesBudgetAttempts;
        },
      });
    } catch (error) {
      if (staged.target) this.targetsInFlight.delete(staged.target);
      throw error;
    }
    if (job.target) this.targetsInFlight.delete(job.target);

    const refusedAfterSave = await this.ownerRefusal(job);
    if (controller.signal.aborted || refusedAfterSave) {
      await this.discardProfileSelection(job, false);
      if (refusedAfterSave) this.pauseForRefusal(job, refusedAfterSave);
      await this.save();
      return false;
    }
    log("INFO", "Download source selected", {
      id: job.id, title: job.title, addon: selectedStream.addonName, target: job.target,
      ...(remoteDownload === undefined ? {} : { provider: remoteDownload.provider }),
      library: library.id, attempt: job.source.tried.length + 1, selectionMs: this.now() - startedAt,
      checkedCandidates: outcome.resolution.checkedCandidates, audioLanguage: outcome.resolution.audioLanguage,
      fallbackAudio: outcome.resolution.fallbackUsed, subtitleStatus: outcome.resolution.subtitleStatus,
      searchStatus: outcome.searchStatus,
    });
    return true;
  }

  private async resolveProfile(job: DownloadJob, controller: AbortController): Promise<boolean> {
    if (!job.source) throw new SourceError("The job has neither a source nor a rule for finding one.");
    const snapshot = job.sourceAdmission;
    if (!isExecutableDownloadSnapshot(snapshot)) throw new SourceAdmissionRuntimeUnavailable();
    const startedAt = this.now();

    if (snapshot.profile.template === "travel") {
      if (!this.travelResolver) throw new SourceAdmissionRuntimeUnavailable();
      const outcome = await this.travelResolver({
        source: job.source,
        snapshot,
        ownerUserId: this.ownerOf(job),
        signal: controller.signal,
        ...(job.travelCursor === undefined ? {} : { cursor: job.travelCursor }),
      });
      controller.signal.throwIfAborted();
      assertAnswerCounts(outcome.status);

      if (outcome.status === "accessDenied" || outcome.status === "cancelled") {
        this.pauseForPermission(job);
        return false;
      }
      if (outcome.status === "noMatch") {
        delete job.travelCursor;
        delete job.travelTemporaryFailures;
        delete job.travelBudgetAttempts;
        job.status = "failed";
        job.speed = 0;
        this.setError(job, "No matching source was found.", "err.noMatchingSource");
        return false;
      }
      if (outcome.status === "budgetExhausted" || outcome.status === "temporaryFailure") {
        const temporaryFailure = outcome.status === "temporaryFailure";
        const failures = temporaryFailure ? (job.travelTemporaryFailures ?? 0) + 1 : undefined;
        const budgetAttempts = temporaryFailure ? job.travelBudgetAttempts : (job.travelBudgetAttempts ?? 0) + 1;
        if ((failures !== undefined && failures > TRAVEL_TEMPORARY_FAILURE_LIMIT)
          || (budgetAttempts !== undefined && budgetAttempts > TRAVEL_BUDGET_ATTEMPT_LIMIT)) {
          delete job.travelCursor;
          delete job.travelTemporaryFailures;
          delete job.travelBudgetAttempts;
          assertAnswerCounts("noMatch");
          job.status = "failed";
          job.speed = 0;
          this.setError(job, "No matching source was found.", "err.noMatchingSource");
          await this.save();
          return false;
        }
        const previousCursor = job.travelCursor;
        const previousFailures = job.travelTemporaryFailures;
        const previousBudgetAttempts = job.travelBudgetAttempts;
        const previousStatus = job.status;
        const previousNotBefore = job.notBefore;
        const wait = this.retryDelay(failures ?? 1);
        await this.persist({
          apply: () => {
            job.travelCursor = outcome.cursor;
            if (failures === undefined) delete job.travelTemporaryFailures;
            else job.travelTemporaryFailures = failures;
            if (budgetAttempts === undefined) delete job.travelBudgetAttempts;
            else job.travelBudgetAttempts = budgetAttempts;
            job.status = "queued";
            job.notBefore = this.now() + wait;
            this.setError(job);
          },
          revert: () => {
            if (previousCursor === undefined) delete job.travelCursor;
            else job.travelCursor = previousCursor;
            if (previousFailures === undefined) delete job.travelTemporaryFailures;
            else job.travelTemporaryFailures = previousFailures;
            if (previousBudgetAttempts === undefined) delete job.travelBudgetAttempts;
            else job.travelBudgetAttempts = previousBudgetAttempts;
            job.status = previousStatus;
            job.notBefore = previousNotBefore;
          },
        });
        return false;
      }
      return this.stageSelectedProfileSource(job, outcome, controller, startedAt);
    }

    if (snapshot.profile.template === "rules") {
      if (!this.rulesResolver) throw new SourceAdmissionRuntimeUnavailable();
      const outcome = await this.rulesResolver({
        source: job.source,
        snapshot,
        ownerUserId: this.ownerOf(job),
        signal: controller.signal,
        ...(job.rulesCursor === undefined ? {} : { cursor: job.rulesCursor }),
        ...((job.rulesTemporaryFailures ?? 0) >= RULES_TEMPORARY_FAILURE_LIMIT
          ? { finalTemporaryAttempt: true }
          : {}),
      });
      controller.signal.throwIfAborted();
      assertAnswerCounts(outcome.status);

      if (outcome.status === "accessDenied" || outcome.status === "cancelled") {
        this.pauseForPermission(job);
        return false;
      }
      if (outcome.status === "noMatch") {
        delete job.rulesCursor;
        delete job.rulesTemporaryFailures;
        delete job.rulesBudgetAttempts;
        job.status = "failed";
        job.speed = 0;
        if (outcome.observations.probesUsed > 0) {
          this.setError(
            job,
            `Checked ${outcome.observations.probesUsed} sources, none matched yet`,
            "err.checkedSources",
            { count: outcome.observations.probesUsed },
          );
        } else {
          this.setError(job, "No matching source was found.", "err.noMatchingSource");
        }
        return false;
      }
      if (outcome.status === "budgetExhausted" || outcome.status === "temporaryFailure") {
        const temporaryFailure = outcome.status === "temporaryFailure";
        const failures = temporaryFailure ? (job.rulesTemporaryFailures ?? 0) + 1 : job.rulesTemporaryFailures;
        const budgetAttempts = temporaryFailure ? job.rulesBudgetAttempts : (job.rulesBudgetAttempts ?? 0) + 1;
        if ((failures !== undefined && failures > RULES_TEMPORARY_FAILURE_LIMIT)
          || (budgetAttempts !== undefined && budgetAttempts > RULES_BUDGET_ATTEMPT_LIMIT)) {
          delete job.rulesCursor;
          delete job.rulesTemporaryFailures;
          delete job.rulesBudgetAttempts;
          assertAnswerCounts("noMatch");
          job.status = "failed";
          job.speed = 0;
          if (budgetAttempts !== undefined) {
            this.setError(
              job,
              `Checked ${outcome.observations.probesUsed} sources, none matched yet`,
              "err.checkedSources",
              { count: outcome.observations.probesUsed },
            );
          } else {
            this.setError(job, "No matching source was found.", "err.noMatchingSource");
          }
          await this.save();
          return false;
        }
        const previousCursor = job.rulesCursor;
        const previousFailures = job.rulesTemporaryFailures;
        const previousBudgetAttempts = job.rulesBudgetAttempts;
        const previousStatus = job.status;
        const previousNotBefore = job.notBefore;
        const wait = this.retryDelay(failures ?? 1);
        await this.persist({
          apply: () => {
            job.rulesCursor = outcome.cursor;
            if (failures === undefined) delete job.rulesTemporaryFailures;
            else job.rulesTemporaryFailures = failures;
            if (budgetAttempts === undefined) delete job.rulesBudgetAttempts;
            else job.rulesBudgetAttempts = budgetAttempts;
            job.status = "queued";
            job.notBefore = this.now() + wait;
            this.setError(job);
          },
          revert: () => {
            if (previousCursor === undefined) delete job.rulesCursor;
            else job.rulesCursor = previousCursor;
            if (previousFailures === undefined) delete job.rulesTemporaryFailures;
            else job.rulesTemporaryFailures = previousFailures;
            if (previousBudgetAttempts === undefined) delete job.rulesBudgetAttempts;
            else job.rulesBudgetAttempts = previousBudgetAttempts;
            job.status = previousStatus;
            job.notBefore = previousNotBefore;
          },
        });
        return false;
      }
      return this.stageSelectedProfileSource(job, outcome, controller, startedAt);
    }

    if (snapshot.profile.template !== "providerPriority" || !this.providerPriorityResolver) {
      throw new SourceAdmissionRuntimeUnavailable();
    }
    const outcome = await this.providerPriorityResolver({
      source: job.source,
      snapshot,
      ownerUserId: this.ownerOf(job),
      signal: controller.signal,
    });
    controller.signal.throwIfAborted();
    assertAnswerCounts(outcome.status);
    if (outcome.status === "accessDenied" || outcome.status === "cancelled") {
      this.pauseForPermission(job);
      return false;
    }
    if (outcome.status === "noMatch") {
      if (outcome.temporaryFailures > 0) {
        throw new AppError("No matching source was found.", "err.noMatchingSource", 503);
      }
      job.status = "failed";
      job.speed = 0;
      this.setError(job, "No matching source was found.", "err.noMatchingSource");
      return false;
    }
    return this.stageSelectedProfileSource(job, outcome, controller, startedAt);
  }

  private async resolve(job: DownloadJob, controller: AbortController): Promise<boolean> {
    if (!job.source) throw new SourceError("The job has neither a source nor a rule for finding one.");
    if (job.source.remoteItem !== undefined && job.sourceAdmission === undefined) {
      throw new SourceError("No matching source was found.", "err.noMatchingSource");
    }
    if (job.sourceAdmission) {
      return this.resolveProfile(job, controller);
    }
    if (!this.resolver) throw new SourceError("Source selection is unavailable.");
    const startedAt = this.now();
    const resolved = await this.resolver(job.source, this.ownerOf(job), controller.signal);
    controller.signal.throwIfAborted();
    const selectionMs = this.now() - startedAt;
    // A torrent is a resolved source too: it has an infoHash and no URL yet, and the queue turns
    // it into a Real-Debrid wait. Only a stream with neither -- or none at all -- means nothing
    // was found.
    if (!resolved?.stream || (!resolved.stream.url && !resolved.stream.infoHash)) {
      const refused = await this.ownerRefusal(job);
      controller.signal.throwIfAborted();
      if (refused) {
        this.pauseForRefusal(job, refused);
        return false;
      }
      assertAnswerCounts("noMatch");
      const selection = job.source.selection;
      const requested = selection
        ? selection.audioMode === "preferred"
          ? `No usable source was found${selection.subtitleMode === "required" ? " with the required subtitles" : ""}.`
          : `No source contains ${selection.audioLanguage}${selection.fallbackAudioLanguage ? ` or ${selection.fallbackAudioLanguage}` : ""} audio${selection.subtitleMode === "required" ? " and the required subtitles" : ""}.`
        : "No directly downloadable source was found.";
      log("WARN", "No download source could be resolved", { id: job.id, title: job.title, selectionMs, previouslyTried: job.source.tried.length });
      throw new SourceError(job.source.tried.length
        ? `Every available source failed (${job.source.tried.length}).`
        : requested, "err.noMatchingSource");
    }
    if (isRemoteDownloadSource(resolved.stream) || (resolved.subtitle && isRemoteMediaStream({ url: resolved.subtitle.url }))) {
      throw new SourceError("This library is read-only.", "library.readOnly");
    }
    const settings = job.source.selection?.targetSettings ?? (job.media?.kind === "episode" ? resolved.settings.series : resolved.settings.movie);
    const kind = this.kindOf(job);
    const staged: DownloadJob = {
      ...job,
      stream: resolved.stream,
      subtitle: resolved.subtitle,
      resolution: resolved.resolution,
      targetSettings: settings,
    };
    const library = await this.resolveLibrary(kind, settings);
    controller.signal.throwIfAborted();
    // No library takes this kind, so there is nowhere to put the file. The job is already
    // mid-pump, so it fails rather than reaching ensureTarget with nowhere to write.
    if (!library) throw new NoLibraryForKindError(kind);
    try {
      await this.ensureTarget(staged, library);
      controller.signal.throwIfAborted();
    } catch (error) {
      if (staged.target) this.targetsInFlight.delete(staged.target);
      throw error;
    }
    const refused = await this.ownerRefusal(staged);
    controller.signal.throwIfAborted();
    if (refused) {
      if (staged.target) this.targetsInFlight.delete(staged.target);
      this.pauseForRefusal(job, refused);
      return false;
    }
    job.stream = staged.stream;
    job.subtitle = staged.subtitle;
    delete job.sourceSubtitleAddonIdentity;
    job.resolution = staged.resolution;
    job.targetSettings = settings;
    job.target = staged.target;
    job.libraryId = library.id;
    if (job.target) this.targetsInFlight.delete(job.target);
    await this.save();
    const refusedAfterSave = await this.ownerRefusal(job);
    if (controller.signal.aborted || refusedAfterSave) {
      this.clearLazyChoice(job);
      if (refusedAfterSave) this.pauseForRefusal(job, refusedAfterSave);
      await this.save();
      return false;
    }
    log("INFO", "Download source selected", {
      id: job.id, title: job.title, addon: resolved.stream.addonName, target: job.target, library: library?.id, attempt: job.source.tried.length + 1,
      selectionMs, checkedCandidates: resolved.resolution?.checkedCandidates,
      audioLanguage: resolved.resolution?.audioLanguage, fallbackAudio: resolved.resolution?.fallbackUsed,
      subtitleStatus: resolved.resolution?.subtitleStatus,
    });
    return true;
  }

  /** The subtitles wait under the video's whole name, which no other download has: `Film.mkv`
   *  and `Film.mp4` both end up with a `Film.cs.vtt`. */
  private async subtitleFiles(job: DownloadJob): Promise<SubtitleFiles | undefined> {
    if (!job.target || !job.resolution?.subtitleLanguage || job.resolution.subtitleSource !== "addon") return undefined;
    const located = this.locate(job);
    if (!located) return undefined;
    const video = await this.safeTargetPath(job, path.join(located.root, located.relative));
    const target = subtitleBeside(video, job.resolution.subtitleLanguage);
    return { target, partial: `${video}.${job.resolution.subtitleLanguage}.part`, legacy: await this.legacySubtitle(job, target) };
  }

  /** Earlier versions let the subtitles wait under their final name, which two downloads could
   *  share. Such a file is never used, only cleared away once no other unfinished one may own it. */
  private async legacySubtitle(job: DownloadJob, target: string, name = job.target): Promise<string | undefined> {
    const stem = foldPath(withoutExtension(name));
    const shared = this.jobs.some((other) => other !== job && other.status !== "completed" && foldPath(withoutExtension(other.target)) === stem);
    return !shared && await exists(`${target}.part`) ? `${target}.part` : undefined;
  }

  private async remoteSubtitleTarget(
    job: DownloadJob,
    root: string,
    directory: string,
    base: string,
    language: string | undefined,
    used: Set<string>,
  ): Promise<string> {
    const stem = language === undefined ? base : `${base}.${language}`;
    for (let copy = 1; copy <= 999; copy += 1) {
      const fitted = fitTargetName(root, directory, stem, ".srt", copy);
      const relative = joinTarget(directory, fitted, ".srt", copy);
      const target = await this.safeTargetPath(job, path.join(root, relative));
      if (used.has(target)) continue;
      if (await exists(target) || await exists(`${target}.part`)) continue;
      used.add(target);
      return target;
    }
    throw new SourceError("Could not find a free subtitle file name.");
  }

  /** External subtitles are copied only after the video is published, through the same
   *  owner-bound remote backend. The video stays complete when any subtitle or permission
   *  prevents a sidecar. */
  private async publishRemoteSubtitles(job: DownloadJob, signal: AbortSignal) {
    const subtitles = job.remoteDownload?.subtitles;
    const backend = this.remoteDownload;
    const located = this.locate(job);
    if (!subtitles?.length || !backend || !located) return;
    if (this.remoteRefused(job)) {
      log("WARN", "Media-server subtitles were not copied because the original is no longer permitted", {
        id: job.id, title: job.title,
      });
      return;
    }
    const extension = path.extname(located.relative);
    const stem = extension ? located.relative.slice(0, -extension.length) : located.relative;
    const directory = path.dirname(stem);
    const base = path.basename(stem);
    const used = new Set<string>();
    for (const subtitle of subtitles) {
      try {
        if (this.remoteRefused(job)) {
          log("WARN", "Media-server subtitles were not copied because the original is no longer permitted", {
            id: job.id, title: job.title,
          });
          return;
        }
        const asset = await backend.readSubtitle(job, subtitle, signal);
        const target = await this.remoteSubtitleTarget(job, located.root, directory, base, subtitle.language, used);
        const partial = `${target}.part`;
        await mkdir(path.dirname(target), { recursive: true });
        await this.assertLeafIsNotSymlink(partial);
        await writeFile(partial, asset.bytes, { mode: 0o600, flag: OPEN_WRITE });
        try {
          await rename(partial, target);
        } catch (error) {
          await unlink(partial).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        log("WARN", "A media-server subtitle could not be copied", {
          id: job.id,
          title: job.title,
          index: subtitle.index,
          language: subtitle.language,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private async prepareSubtitle(job: DownloadJob, controller: AbortController) {
    const files = await this.subtitleFiles(job);
    if (!files || !job.subtitle?.url) return;
    if (await exists(files.partial)) {
      const info = await lstat(files.partial).catch(() => undefined);
      if (!info?.isFile()) throw new UnsafeDownloadTargetError();
      if (info.size <= SUBTITLE_MAX_BYTES) return;
      await this.unlinkIfPresent(files.partial);
    }
    try {
      const response = await safeFetch(job.subtitle.url, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]) });
      if (!response.ok) { await response.body?.cancel(); throw new SourceError(`The subtitle source answered HTTP ${response.status}.`); }
      // Written out as UTF-8 whatever it arrived in, so the player never has to guess again.
      const text = subtitleVtt(await readMediaBytes(response), job.resolution?.subtitleLanguage);
      if (!text.includes(" --> ")) throw new SourceError("The subtitle file contains no cues.");
      if (Buffer.byteLength(text) > SUBTITLE_MAX_BYTES) throw new SourceError("The subtitle file is too large to be read back.");
      await mkdir(path.dirname(files.partial), { recursive: true });
      await this.assertLeafIsNotSymlink(files.partial);
      await writeFile(files.partial, text, { mode: 0o600, flag: OPEN_WRITE });
      if (job.resolution) job.resolution.subtitleStatus = "ready";
    } catch (error) {
      if (controller.signal.aborted) throw error;
      if (job.source?.selection?.subtitleMode === "required") throw error;
      job.subtitle = undefined;
      delete job.sourceSubtitleAddonIdentity;
      if (job.resolution) job.resolution.subtitleStatus = "missing";
      log("WARN", "Optional subtitles could not be downloaded", { id: job.id, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  private async writeStream(file: string, resumed: boolean): Promise<NodeJS.WritableStream> {
    if (this.createWriteStream) return this.createWriteStream(file, { flags: resumed ? "a" : "w" });
    const handle = await this.openTarget(file, resumed ? OPEN_APPEND : OPEN_WRITE);
    return handle.createWriteStream();
  }

  /** One publication at a time, from claiming the names to the last rename: an empty file met
   *  under a wanted name is then never another download's placeholder. */
  private async publishAlone<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.publishing.then(work);
    this.publishing = turn.then(() => undefined, () => undefined);
    return turn;
  }

  /** A finished download never replaces what took its name while it was in flight: the final
   *  name is claimed with an exclusive create, and a name already taken sends the file to the
   *  next free one -- the same `(2)` naming a fresh download gets. The empty file this leaves
   *  is what the rename below replaces, so nothing that was already there is ever lost.
   *
   *  Subtitles waiting at `subtitlePartial` claim their name with it: `Film.cs.vtt` may belong
   *  to `Film.mp4`, and then the film goes to the next name that is free for both. The job keeps
   *  the name its partial files go by; `commit` hands it the new one once they are published. */
  private async reserveTarget(job: DownloadJob, target: string, subtitlePartial?: string): Promise<{ name: string; video: string; subtitle?: SubtitleClaim }> {
    const libraryId = job.libraryId ?? parseLibraryPath(job.target)?.libraryId;
    const library = libraryId ? this.libraries().find((item) => item.id === libraryId) : undefined;
    const extension = job.stream ? streamExtension(job.stream) : path.extname(target);
    const { directory, base } = targetPath(job.media, job.title, extension, job.targetSettings ?? defaultDownloadSettings().movie);
    const language = subtitlePartial ? job.resolution?.subtitleLanguage : undefined;
    let name = job.target;
    let video = target;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        if (await this.claimName(video)) {
          if (!subtitlePartial || !language) return { name, video };
          try {
            const subtitle = await this.claimSubtitle(subtitleBeside(video, language), subtitlePartial);
            if (subtitle) return { name, video, subtitle };
          } catch (error) {
            await this.dropPlaceholder(video);
            throw error;
          }
          await this.dropPlaceholder(video);
        }
      } finally {
        // The claimed file holds the name from here on.
        if (name !== job.target) this.targetsInFlight.delete(name);
      }
      name = await this.uniqueTarget(job, library, directory, base, extension, language);
      video = (await this.jobPath({ ...job, target: name })) ?? target;
    }
    this.targetsInFlight.delete(name);
    throw new AppError("Could not find a free file name.", "err.noFreeName");
  }

  /** Claims a free name with an empty file. One that is already empty is this download's own
   *  placeholder from a run a crash stopped before the rename: taking it back replaces nothing. */
  private async claimName(file: string): Promise<boolean> {
    try {
      const handle = await this.openTarget(file, OPEN_RESERVE);
      await handle.close();
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const held = await stat(file).catch(() => undefined);
      return Boolean(held?.isFile() && held.size === 0);
    }
  }

  /** The name beside the claimed video, or nothing when other subtitles hold it. The very same
   *  text is what a run that stopped between the two renames left: it stays as it is. */
  private async claimSubtitle(target: string, partial: string): Promise<SubtitleClaim | undefined> {
    if (await this.claimName(target)) return { target, present: false };
    const [held, own] = await Promise.all([lstat(target), lstat(partial)]);
    if (!held.isFile() || !own.isFile() || held.size !== own.size) return undefined;
    const [theirs, ours] = await Promise.all([readFile(target).catch(() => undefined), readFile(partial)]);
    return theirs?.equals(ours) ? { target, present: true } : undefined;
  }

  /** The empty file `commit` made to claim the name. It goes only while nothing took its place. */
  private async dropPlaceholder(file: string) {
    try {
      if ((await stat(file)).size === 0) await unlink(file);
    } catch { /* already gone */ }
  }

  private publicationLive(job: DownloadJob, signal: AbortSignal): boolean {
    return !signal.aborted
      && this.jobs.includes(job)
      && job.status === "downloading"
      && !this.pauseRequested.has(job.id);
  }

  private async publicationGate(job: DownloadJob, signal: AbortSignal): Promise<PublicationGate> {
    if (!this.publicationLive(job, signal)) return { status: "stopped" };
    const libraryRefusal = await this.libraryKindRefusal(job);
    if (!this.publicationLive(job, signal)) return { status: "stopped" };
    if (libraryRefusal) return { status: "library", error: libraryRefusal };
    if (!isExecutableDownloadSnapshot(job.sourceAdmission) || !job.stream) return { status: "allowed" };
    const refusal = await this.ownerRefusal(job);
    if (!this.publicationLive(job, signal)) return { status: "stopped" };
    if (refusal?.reason === "library") return { status: "library", error: refusal.error };
    if (refusal) return { status: "permission" };
    return { status: "allowed" };
  }

  private failPublicationWithdrawal(job: DownloadJob) {
    if (job.status !== "paused") job.status = "failed";
  }

  private async unlinkIfPresent(file: string): Promise<void> {
    try {
      await this.unlinkFile(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async clearEmptyReservation(file: string | undefined): Promise<void> {
    if (!file) return;
    try {
      if ((await stat(file)).size === 0) await unlink(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async withdrawPublication(
    reserved: string | undefined,
    subtitleTarget: string | undefined,
    videoPublished: boolean,
    subtitlePublished: boolean,
  ): Promise<void> {
    let cleanupError: unknown;
    const attempt = async (work: () => Promise<void>) => {
      try {
        await work();
      } catch (error) {
        cleanupError ??= error;
      }
    };
    if (videoPublished && reserved) await attempt(() => this.unlinkIfPresent(reserved));
    if (subtitlePublished && subtitleTarget) await attempt(() => this.unlinkIfPresent(subtitleTarget));
    if (!videoPublished) await attempt(() => this.clearEmptyReservation(reserved));
    if (!subtitlePublished) await attempt(() => this.clearEmptyReservation(subtitleTarget));
    if (cleanupError !== undefined) throw new PublicationWithdrawalError(cleanupError);
  }

  private async commit(
    job: DownloadJob,
    partial: string,
    target: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    // A remote copy re-checks the owner and the grant one last time before the file is published.
    if (job.remoteDownload && this.remoteRefused(job)) throw new RemotePermissionLost();
    let reserved: string | undefined;
    let subtitleTarget: string | undefined;
    let videoPublished = false;
    let subtitlePublished = false;
    const continuePublication = async (): Promise<boolean> => {
      const gate = await this.publicationGate(job, signal);
      if (gate.status === "allowed") return true;
      await this.withdrawPublication(reserved, subtitleTarget, videoPublished, subtitlePublished);
      if (gate.status === "library" && this.publicationLive(job, signal)) this.pauseForLibrary(job, gate.error);
      if (gate.status === "permission" && this.publicationLive(job, signal)) this.pauseForPermission(job);
      return false;
    };
    const startedAs = job.target;
    let written: SubtitleFiles | undefined;
    const published = await this.publishAlone(async () => {
      if (!await continuePublication()) return false;
      // The partial subtitle was written beside the name the episode had while it downloaded;
      // the reservation may move the episode to "(2)", and the subtitle follows it there.
      written = await this.subtitleFiles(job);
      const waiting = written && await exists(written.partial) ? written.partial : undefined;
      const claimed = await this.reserveTarget(job, target, waiting);
      reserved = claimed.video;
      subtitleTarget = claimed.subtitle?.target;
      const files = waiting && claimed.subtitle ? { partial: waiting, ...claimed.subtitle } : undefined;
      const moveSubtitle = files !== undefined && !files.present;
      if (!await continuePublication()) return false;
      try {
        if (moveSubtitle) {
          const partial = await lstat(files.partial).catch(() => undefined);
          if (!partial?.isFile()) throw new UnsafeDownloadTargetError();
          await rename(files.partial, files.target);
          subtitlePublished = true;
          if (!await continuePublication()) return false;
        }
        try {
          await this.renamePublication(partial, reserved);
          videoPublished = true;
        } catch (error) {
          if (moveSubtitle) await rename(files.target, files.partial).catch(() => undefined);
          throw error;
        }
        if (!await continuePublication()) return false;
      } catch (error) {
        await this.dropPlaceholder(reserved);
        if (subtitleTarget) await this.dropPlaceholder(subtitleTarget);
        throw error;
      }
      job.target = claimed.name;
      if (files?.present) await this.dropPartial(job, files.partial, "A finished download left a temporary file behind");
      return true;
    });
    if (!published) return false;
    if (job.target !== startedAs) {
      log("INFO", "The download's name was taken meanwhile, it was published under another", { id: job.id, title: job.title, target: job.target });
    }
    await this.publishRemoteSubtitles(job, signal);
    this.landing.add(job.id);
    try {
      job.status = "completed"; job.completedAt = new Date(this.now()).toISOString(); job.speed = 0; job.retryCount = 0; job.segments = undefined;
      delete job.sourceFallbackAttempts;
      this.setError(job);
      const legacy = written && await this.legacySubtitle(job, written.target, startedAs);
      if (legacy) await this.dropPartial(job, legacy, "A finished download left a temporary file behind");
      log("INFO", "Download finished", { id: job.id, received: job.received, target: job.target, audioLanguage: job.resolution?.audioLanguage, subtitleLanguage: job.resolution?.subtitleLanguage });
      try { await this.onCompleted?.(job); }
      catch (error) { log("WARN", "The library could not be refreshed after completion", { id: job.id, reason: error instanceof Error ? error.message : String(error) }); }
    } finally {
      this.landing.delete(job.id);
    }
    return true;
  }

  /** A file is split only when the source serves byte ranges and the whole size is known.
   *  Anything less and the transfer runs over one stream, exactly as it always did. */
  private async segmentPlan(job: DownloadJob, stream: StreamItem, partSize: number, controller: AbortController) {
    // A source caught ignoring its ranges is not asked about them again: the probe would say
    // 206 and the very plan that cannot work would come back.
    if (job.rangesIgnored) return undefined;
    // A plan already on disk is finished as a plan: its parts sit at their own offsets, so a
    // linear resume would append the rest over the top of them.
    const restored = usableSegments(job.segments, job.total);
    if (restored && partSize === job.total) return restored;
    if (partSize > 0) return undefined;
    const wanted = segmentCount(this.segments());
    if (wanted < 2) return undefined;
    const total = await this.probeRanges(job, stream, controller);
    const plan = total ? planSegments(total, wanted) : [];
    if (plan.length < 2) return undefined;
    job.total = total;
    job.sizeConfirmed = true;
    log("INFO", "The file will be downloaded in segments", { id: job.id, segments: plan.length, total });
    return plan;
  }

  /** One byte is enough to learn both answers: a source that serves ranges says 206 and names
   *  the full size in Content-Range. */
  private async probeRanges(job: DownloadJob, stream: StreamItem, controller: AbortController) {
    const headers: Record<string, string> = { ...(stream.behaviorHints?.proxyHeaders?.request ?? {}), range: "bytes=0-0" };
    const timer = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await safeFetch(stream.url!, { headers, signal: controller.signal });
      const range = parseContentRange(response.headers.get("content-range"));
      await response.body?.cancel().catch(() => undefined);
      if (response.status !== 206 || !range?.total) {
        log("INFO", "The source does not serve ranges, one stream will be used", { id: job.id, httpStatus: response.status });
        return undefined;
      }
      this.requireRuleSize(job, range.total);
      return range.total;
    } catch (error) {
      if (error instanceof RuleSizeError) throw error;
      if (controller.signal.aborted) throw error;
      log("WARN", "The source could not be asked about ranges", { id: job.id, reason: error instanceof Error ? error.message : String(error) });
      return undefined;
    } finally { clearTimeout(timer); }
  }

  private violatedRuleSizeRange(job: DownloadJob, size: number): { min?: number; max?: number } | undefined {
    if (job.sourceAdmission?.profile.template !== "rules") return undefined;
    const range = job.sourceAdmission.policy.constraints.bytes;
    if (!range || (range.min === undefined || size >= range.min) && (range.max === undefined || size <= range.max)) return undefined;
    return range;
  }

  private requireRuleSize(job: DownloadJob, size: number) {
    const range = this.violatedRuleSizeRange(job, size);
    if (!range) return;
    log("INFO", "Source outside the rule's size range", { id: job.id, size, range });
    throw new RuleSizeError();
  }

  private async transferSegment(stream: StreamItem, handle: FileHandle, segment: Segment, total: number, controller: AbortController, note: (bytes: number) => void) {
    const size = segmentSize(segment);
    if (segment.received >= size) return;
    const from = segment.start + segment.received;
    const headers: Record<string, string> = { ...(stream.behaviorHints?.proxyHeaders?.request ?? {}), range: `bytes=${from}-${segment.end}` };
    const timer = setTimeout(() => controller.abort(), 30_000);
    let response: Response;
    try { response = await safeFetch(stream.url!, { headers, signal: controller.signal }); } finally { clearTimeout(timer); }
    if (response.status !== 206 || !response.body) {
      const wait = retryAfterMs(response.headers.get("retry-after"), this.now());
      await response.body?.cancel().catch(() => undefined);
      throw new HttpSourceError(response.status, `The source answered HTTP ${response.status} to a range request.`, wait);
    }
    const range = parseContentRange(response.headers.get("content-range"));
    if (range?.total && range.total !== total) {
      await response.body.cancel().catch(() => undefined);
      throw replacedAtSource();
    }
    if (range && range.start !== from) throw new IncompleteDownloadError(segment.received, size);
    const body = Readable.fromWeb(response.body as never);
    // Only bytes on disk count as received: the segment resumes from there after a stop.
    // Whatever arrived is written before this returns, also after a stop or an error.
    let position = from;
    // A short write (a full disk, a network filesystem) is carried on until the whole block is
    // there, so a counted byte is a written byte.
    const writeAll = async (block: Buffer, at: number) => {
      let done = 0;
      while (done < block.length) {
        const { bytesWritten } = await handle.write(block, done, block.length - done, at + done);
        if (bytesWritten <= 0) throw new StorageError("The disk accepted no bytes.");
        done += bytesWritten;
      }
    };
    // A failed write (a full disk) ends the read at once with the disk's error: waiting for the
    // next network chunk could end in the stall watchdog instead, and a stall is retried as a
    // source problem rather than paused as a storage one.
    const writer = new SegmentWriter(from, writeAll, (bytes) => {
      segment.received += bytes;
      note(bytes);
    }, undefined, (error) => body.destroy(error instanceof Error ? error : new Error(String(error))));
    try {
      for await (const chunk of body as AsyncIterable<Buffer>) {
        // A source that ignores the end of the range would otherwise write over the next segment.
        const room = segment.end + 1 - position;
        const piece = chunk.length > room ? chunk.subarray(0, room) : chunk;
        await this.rate.take(piece.length, controller.signal);
        position += piece.length;
        await writer.push(piece);
        if (position > segment.end) break;
      }
    } finally {
      body.destroy();
      await writer.settle();
    }
    if (segment.received < size) throw new IncompleteDownloadError(segment.received, size);
  }

  /**
   * Assembles a playlist into one file with ffmpeg, copying the streams rather
   * than re-encoding, and renames it in when ffmpeg is done. There is no
   * resuming and no expected size: a playlist states neither, so progress is
   * the size of the file as it grows. The speed limit does not apply: FFmpeg
   * reads the playlist through the server's internal address, and there is no
   * per-byte hook on that path.
   */
  private async downloadPlaylist(job: DownloadJob, stream: StreamItem, partial: string, target: string, controller: AbortController) {
    await unlink(partial).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    const staging = await mkdtemp(path.join(path.dirname(partial), ".stremio-offline-hls-"));
    const staged = path.join(staging, "output.part");
    job.received = 0; job.total = undefined; job.segments = undefined;

    const claim = mediaResources.claimInternal(stream, 24 * 60 * 60_000);
    const args = [
      "-hide_banner", "-loglevel", "error", "-nostdin",
      ...proxiedPlaylistInput(internalUrl(claim.path), await playlistArgs("ffmpeg")),
      ...(job.resolution?.audioTrack != null
        ? ["-map", "0:v:0?", "-map", `0:a:${job.resolution.audioTrack}?`,
          ...(job.resolution.subtitleTrack != null ? ["-map", `0:s:${job.resolution.subtitleTrack}?`] : []),
          "-c:v", "copy", "-c:a", "copy",
          ...(job.resolution.subtitleTrack != null ? ["-c:s", "mov_text"] : [])]
        : ["-c", "copy"]),
      // ADTS frames out of a transport stream need this to be legal inside MP4.
      "-bsf:a", "aac_adtstoasc",
      "-movflags", "+faststart",
      // The file being written is a .part, so the container cannot be inferred
      // from its name.
      "-f", "mp4", "-y", staged,
    ];

    log("INFO", "Assembling a playlist", { id: job.id, target: job.target });
    let child;
    try {
      child = trackMedia(spawn(ffmpegPath(), args, { stdio: ["ignore", "ignore", "pipe"] }));
    } catch (error) {
      claim.release();
      await rm(staging, { recursive: true, force: true });
      throw error;
    }

    let stderr = "";
    child.stderr?.on("data", (chunk) => { stderr = `${stderr}${String(chunk)}`.slice(-4000); });

    const spawnedAt = this.now();
    let lastSize = 0; let lastAt = spawnedAt; let lastGrowthAt = spawnedAt;
    let assemblyFailure: SourceError | undefined;
    const checkBounds = (size?: number) => {
      const now = this.now();
      if (size !== undefined && size > lastSize) {
        const grown = size - lastSize;
        job.received = size;
        job.speed = grown / Math.max(0.001, (now - lastAt) / 1000);
        lastSize = size; lastAt = now; lastGrowthAt = now; job.updatedAt = new Date().toISOString();
        this.onProgress?.(job, grown);
        this.saveSoon();
      }
      if (assemblyFailure) return;
      if (now - spawnedAt >= HLS_MAX_MS) assemblyFailure = new SourceError("The playlist assembly took too long.");
      else if (now - lastGrowthAt >= HLS_STALL_MS) assemblyFailure = new SourceError("The playlist stopped delivering data.");
      if (assemblyFailure) child.kill("SIGKILL");
    };
    const progress = setInterval(() => {
      void stat(staged).then((info) => checkBounds(info.size), () => checkBounds());
    }, 1000);

    const abort = () => child.kill("SIGKILL");
    controller.signal.addEventListener("abort", abort);

    let written = 0;
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      if (assemblyFailure) throw assemblyFailure;
      if (controller.signal.aborted) throw new Error("The assembly was stopped.");
      // Killed by the shutdown: nothing is recorded, so the job is still downloading on disk and
      // the next start queues it again, as it did before the shutdown took FFmpeg with it.
      if (code !== 0 && mediaStopping()) await new Promise<never>(() => {});
      if (code !== 0) {
        const detail = redactMediaText(stderr.trim().split("\n").pop() ?? "");
        throw new SourceError(`The playlist could not be assembled. ${detail}`.trim());
      }
      written = await stat(staged).then((info) => info.size, () => 0);
      if (!written) throw new IncompleteDownloadError(0, undefined);
      await rename(staged, partial);
    } finally {
      clearInterval(progress);
      controller.signal.removeEventListener("abort", abort);
      claim.release();
      await rm(staging, { recursive: true, force: true });
    }

    job.received = written; job.total = written;
    if (!await this.commit(job, partial, target, controller.signal)) return;
    await this.save();
  }

  /** Whether the remote backend currently refuses this job. A queue with no remote backend
   *  refuses every remote job, so one restored where the backend is gone never runs. */
  private remoteRefused(job: DownloadJob): boolean {
    return !this.remoteDownload || !this.remoteDownload.current(job);
  }

  /** Opens the original behind a remote job through the backend alone: never a generic fetch to
   *  an upstream address, and the only place a remote byte read starts. */
  private async openRemote(job: DownloadJob, offset: number, signal: AbortSignal): Promise<Response> {
    if (!this.remoteDownload) throw new SourceError("The media-server download backend is unavailable.");
    return this.remoteDownload.open(job, { method: "GET", ...(offset > 0 ? { range: `bytes=${offset}-` } : {}) }, signal);
  }

  /** Re-proves a running remote copy on the playback cadence: one bounded cycle at a time, a
   *  single timer for the transfer, and no positive fallback. A denial or a cycle that outlives
   *  its deadline aborts the outer read and pauses the job, whether or not the proof honours the
   *  abort. The returned stop function ends the guard and cancels any proof still in flight, so a
   *  finished or cancelled transfer is never touched by an answer that arrives late. */
  private startRemoteGuard(job: DownloadJob, controller: AbortController, onDenied: () => void): (() => void) | undefined {
    const backend = this.remoteDownload;
    if (!job.remoteDownload || !backend) return undefined;
    let cleared = false;
    let proof: AbortController | undefined;
    let deadline: NodeJS.Timeout | undefined;
    const clear = () => {
      if (cleared) return;
      cleared = true;
      clearInterval(timer);
      if (deadline) { clearTimeout(deadline); deadline = undefined; }
      const running = proof;
      proof = undefined;
      running?.abort();
    };
    const deny = () => { if (cleared) return; onDenied(); controller.abort(); };
    const timer = setInterval(() => {
      if (cleared || proof || controller.signal.aborted) return;
      const current = new AbortController();
      proof = current;
      const signal = AbortSignal.any([controller.signal, current.signal]);
      deadline = setTimeout(() => {
        // The deadline is a denial of its own: the proof's transport is aborted, and the outer
        // transfer stops even when the proof ignores the signal and never settles.
        current.abort();
        deny();
      }, this.remoteRevalidateTimeoutMs);
      void backend.revalidate(job, signal).then(
        () => undefined,
        () => deny(),
      ).finally(() => {
        if (deadline) { clearTimeout(deadline); deadline = undefined; }
        if (proof === current) proof = undefined;
      });
    }, this.remoteRevalidateMs);
    timer.unref?.();
    return clear;
  }

  private localCopyCompletionLive(job: DownloadJob, controller: AbortController): boolean {
    return !this.stopped
      && !controller.signal.aborted
      && this.active.get(job.id) === controller
      && this.jobs.includes(job)
      && job.status === "checking"
      && !this.pauseRequested.has(job.id);
  }

  private async completeFromExistingLocalCopy(
    job: DownloadJob,
    copy: ExistingLocalCopyReference,
    controller: AbortController,
    prove: () => ExistingLocalCopyLookupResult | Promise<ExistingLocalCopyLookupResult>,
  ): Promise<boolean> {
    const qualified = parseLibraryPath(copy.key);
    if (!qualified || qualified.libraryId !== copy.libraryId
      || !Number.isSafeInteger(copy.actualSize) || copy.actualSize <= 0) return false;

    let completed = false;
    let previous: {
      target: string;
      libraryId: string | undefined;
      status: DownloadStatus;
      completedAt: string | undefined;
      updatedAt: string;
      received: number;
      total: number | undefined;
      speed: number;
      reusedLocalCopy: true | undefined;
      retryCount: number | undefined;
      pauseReason: PauseReason | undefined;
      pausedAt: string | undefined;
      libraryGone: boolean | undefined;
      notBefore: number | undefined;
      error: string | undefined;
      errorKey: string | undefined;
      errorVars: Record<string, string | number> | undefined;
      travelCursor: TravelContinuationCursorV1 | undefined;
      sourceFallbackAttempts: number | undefined;
      travelTemporaryFailures: number | undefined;
      travelBudgetAttempts: number | undefined;
    } | undefined;

    await this.persist({
      apply: async () => {
        if (!this.localCopyCompletionLive(job, controller)) return;
        let fresh: ExistingLocalCopyLookupResult;
        try {
          fresh = await prove();
        } catch {
          return;
        }
        if (fresh.status !== "present" || fresh.copy.key !== copy.key
          || fresh.copy.libraryId !== copy.libraryId || fresh.copy.actualSize !== copy.actualSize) return;
        if (!this.localCopyCompletionLive(job, controller)) return;
        previous = {
          target: job.target,
          libraryId: job.libraryId,
          status: job.status,
          completedAt: job.completedAt,
          updatedAt: job.updatedAt,
          received: job.received,
          total: job.total,
          speed: job.speed,
          reusedLocalCopy: job.reusedLocalCopy,
          retryCount: job.retryCount,
          pauseReason: job.pauseReason,
          pausedAt: job.pausedAt,
          libraryGone: job.libraryGone,
          notBefore: job.notBefore,
          error: job.error,
          errorKey: job.errorKey,
          errorVars: job.errorVars,
          travelCursor: job.travelCursor,
          sourceFallbackAttempts: job.sourceFallbackAttempts,
          travelTemporaryFailures: job.travelTemporaryFailures,
          travelBudgetAttempts: job.travelBudgetAttempts,
        };
        const at = new Date(this.now()).toISOString();
        job.target = copy.key;
        job.libraryId = copy.libraryId;
        job.status = "completed";
        job.completedAt = at;
        job.updatedAt = at;
        job.received = 0;
        job.total = copy.actualSize;
        job.speed = 0;
        job.reusedLocalCopy = true;
        job.retryCount = undefined;
        job.pauseReason = undefined;
        job.pausedAt = undefined;
        job.libraryGone = undefined;
        job.notBefore = undefined;
        this.setError(job);
        job.travelCursor = undefined;
        job.sourceFallbackAttempts = undefined;
        job.travelTemporaryFailures = undefined;
        job.travelBudgetAttempts = undefined;
        completed = true;
      },
      revert: () => {
        if (!previous) return;
        job.target = previous.target;
        job.libraryId = previous.libraryId;
        job.status = previous.status;
        job.completedAt = previous.completedAt;
        job.updatedAt = previous.updatedAt;
        job.received = previous.received;
        job.total = previous.total;
        job.speed = previous.speed;
        job.reusedLocalCopy = previous.reusedLocalCopy;
        job.retryCount = previous.retryCount;
        job.pauseReason = previous.pauseReason;
        job.pausedAt = previous.pausedAt;
        job.libraryGone = previous.libraryGone;
        job.notBefore = previous.notBefore;
        job.error = previous.error;
        job.errorKey = previous.errorKey;
        job.errorVars = previous.errorVars;
        job.travelCursor = previous.travelCursor;
        job.sourceFallbackAttempts = previous.sourceFallbackAttempts;
        job.travelTemporaryFailures = previous.travelTemporaryFailures;
        job.travelBudgetAttempts = previous.travelBudgetAttempts;
      },
    });
    if (!completed) return false;

    log("INFO", "Download finished from an existing library file", {
      id: job.id, title: job.title, target: job.target, libraryId: job.libraryId, size: job.total,
    });
    try { await this.onCompleted?.(job); }
    catch (error) { log("WARN", "The library could not be refreshed after completion", { id: job.id, reason: error instanceof Error ? error.message : String(error) }); }
    return true;
  }

  private async download(job: DownloadJob) {
    const controller = new AbortController(); this.active.set(job.id, controller); job.status = job.stream ? "downloading" : "checking"; job.startedAt ??= new Date(this.now()).toISOString(); this.setError(job); job.pauseReason = undefined; job.updatedAt = new Date().toISOString(); log("INFO", "Download started", { id: job.id, title: job.title, target: job.target || "(to be chosen)", previousBytes: job.received }); await this.save();
    let inactivity: NodeJS.Timeout | undefined;
    let stalled = false;
    let remoteStopped = false;
    try {
      // The owner is read afresh before any work: the right to queue may be gone since the
      // job was added, and nothing about the request that added it can speak for it now.
      const refused = await this.ownerRefusal(job);
      controller.signal.throwIfAborted();
      if (refused) {
        this.pauseForRefusal(job, refused);
        return;
      }
      // A remote copy has no session to fall back on: the durable reference is re-checked
      // against the live records before a single byte, and a refusal pauses rather than fails.
      if (job.remoteDownload && this.remoteRefused(job)) {
        this.pauseForPermission(job);
        return;
      }
      if (job.sourceAdmission && job.source && !job.source.videoId.startsWith(REMOTE_ITEM_VIDEO_PREFIX)
        && !job.stream && this.existingLocalCopyForQueue) {
        const lookup = this.existingLocalCopyForQueue;
        const input: QueuedExistingLocalCopyLookup = {
          ownerUserId: this.ownerOf(job),
          source: job.source,
          media: job.media,
          sourceAdmission: job.sourceAdmission,
        };
        let lookupResult: ExistingLocalCopyLookupResult;
        try {
          lookupResult = await lookup(input);
        } catch {
          lookupResult = { status: "unresolved", reason: "lookupFailed" };
        }
        if (!this.localCopyCompletionLive(job, controller)) return;
        if (lookupResult.status === "present"
          && await this.completeFromExistingLocalCopy(job, lookupResult.copy, controller, () => lookup(input))) return;
        if (!this.localCopyCompletionLive(job, controller)) return;
        // A permission refusal remains a pause even when the lookup could not establish a copy.
        const refusedAfterLookup = await this.ownerRefusal(job);
        controller.signal.throwIfAborted();
        if (refusedAfterLookup) {
          this.pauseForRefusal(job, refusedAfterLookup);
          return;
        }
      }
      if (job.sourceAdmission && job.sourceFallbackAttempts === SOURCE_FALLBACK_ATTEMPT_LIMIT) {
        await this.failProfileSourceFallback(job, false);
        return;
      }
      if (!job.stream) {
        try {
          if (!await this.resolve(job, controller)) return;
        } finally {
          this.awaitedProvider.delete(job.id);
        }
        if (controller.signal.aborted) throw new Error("The download was stopped.");
        // The lazy resolve is where this matters most: the enqueue validated a selection, not
        // the addon the resolver eventually picks, and the owner may have lost that one.
        const refused = await this.ownerRefusal(job);
        controller.signal.throwIfAborted();
        if (refused) {
          this.pauseForRefusal(job, refused);
          return;
        }
      }
      // A lazy job whose chosen source is a torrent has nothing to download yet: the magnet has
      // to be fetched by Real-Debrid first, and the resulting HTTP link arrives later. This is
      // the same wait a manual torrent job goes through, entered from the resolve instead of
      // from `add`. The `finally` releases the slot and saves exactly as any other early return.
      if (job.stream && job.stream.infoHash && !job.stream.url) {
        const startedAt = new Date(this.now()).toISOString();
        job.status = "waiting";
        job.debrid = {};
        job.debridStartedAt = startedAt;
        job.updatedAt = startedAt;
        await this.save();
        this.scheduleDebrid(job.id);
        return;
      }
      if (controller.signal.aborted) throw new Error("The download was stopped.");
      job.status = "downloading";
      // The provider is known only after a source is picked. If it is busy, the job goes back to
      // the queue; the next pump puts it in the right bucket and leaves it alone until that frees up.
      const picked = this.provider(job);
      if (this.resting(this.now()).has(picked)
        || this.busy(picked, job.id) >= this.providerLimit(job, Math.max(1, Math.min(8, this.perProvider())))) {
        if (job.sourceAdmission) {
          await this.discardProfileSelection(job, false);
          this.awaitedProvider.set(job.id, picked);
        }
        job.status = "queued";
        log("INFO", "The provider is busy, the job will wait", { id: job.id, title: job.title, provider: picked });
        return;
      }
      const stream = job.stream!;
      if (!stream.url) throw new SourceError("Only a direct HTTP stream can be downloaded.");
      // The library this job's target names is not here any more: wait for it rather than
      // writing the file into the download directory, where nobody asked for it.
      let target = await this.jobPath(job);
      if (!target) throw new LibraryUnavailableError(job.libraryId ?? parseLibraryPath(job.target)!.libraryId, true);
      await mkdir(path.dirname(target), { recursive: true });
      const confirmedTarget = await this.jobPath(job);
      if (!confirmedTarget) throw new LibraryUnavailableError(job.libraryId ?? parseLibraryPath(job.target)!.libraryId, true);
      target = confirmedTarget;
      const partial = `${target}.part`;
      // A fresh rule pick must not inherit a stray part file; a selection that already received
      // bytes (paused by the window, say) keeps them, as `discardProfileSelection` resets both.
      if (job.sourceAdmission && job.received === 0 && !job.segments) await unlink(partial).catch(() => undefined);
      if (job.sourceAdmission && !await this.permissionStillHeld(job, controller.signal)) return;
      await this.prepareSubtitle(job, controller);
      if (job.sourceAdmission && !await this.permissionStillHeld(job, controller.signal)) return;

      // A playlist is a list of segments, not a file. Transferring it byte for
      // byte saves the list; the video has to be assembled instead.
      if (isPlaylist(stream.url)) { await this.downloadPlaylist(job, stream, partial, target, controller); return; }

      let offset = 0; try { offset = (await stat(partial)).size; } catch { /* new download */ }
      // A segmented file is written at its full size from the first byte. If the part file no
      // longer has that size, the plan describes something that is not there any more.
      if (job.segments && offset !== job.total) {
        await unlink(partial).catch(() => undefined);
        job.segments = undefined; job.received = 0; offset = 0;
      }
      if (job.remoteDownload && this.remoteDownload) {
        const stamp = await this.remoteDownload.versionStamp(job, controller.signal);
        const recorded = job.remoteDownload.versionStamp;
        if (offset > 0 && stamp !== recorded) {
          await unlink(partial).catch(() => undefined);
          offset = 0;
          job.received = 0;
          job.total = undefined;
        }
        if (stamp !== recorded) {
          job.remoteDownload = canonicalRemoteDownloadReference({ ...job.remoteDownload, versionStamp: stamp });
          await this.save();
        }
      }
      const hinted = Number(stream.behaviorHints?.videoSize) || undefined;
      // Three attempts should mean "it failed three times in a row", not "three times ever".
      // Once a resumed transfer is properly under way the earlier drop is settled and the budget
      // comes back; otherwise a large file would die of a few hiccups an hour.
      const recoveredAt = 50 * MiB; let recovered = false; let firstByte = false;
      let base = 0; let received = 0; let lastProgressAt = this.now(); let lastSpeedAt = lastProgressAt; let lastBytes = 0; let lastLog = 0;
      const note = (bytes: number) => {
        received += bytes; job.received = received; firstByte = true; lastProgressAt = this.now();
        this.onProgress?.(job, bytes);
        if (!recovered && received - base >= recoveredAt) { recovered = true; job.retryCount = 0; }
        const now = this.now();
        if (now - lastSpeedAt > 800) {
          job.speed = (received - lastBytes) / ((now - lastSpeedAt) / 1000);
          lastSpeedAt = now; lastBytes = received; job.updatedAt = new Date().toISOString(); this.saveSoon();
        }
        if (received - lastLog >= 50 * MiB) {
          log("DEBUG", "Download progress", { id: job.id, received, total: job.total, speed: Math.round(job.speed) });
          lastLog = received;
        }
      };
      const watchStall = (idleSince: () => number) => {
        const stallPollMs = Math.min(5_000, Math.max(200, Math.min(this.stallInitialMs, this.stallTransferMs) / 2));
        inactivity = setInterval(() => {
          const limit = firstByte ? this.stallTransferMs : this.stallInitialMs;
          if (this.now() - idleSince() > limit) {
            stalled = true;
            log("WARN", "The transfer has not moved", { id: job.id, received, idleMs: this.now() - idleSince() });
            controller.abort();
          }
        }, stallPollMs);
      };
      const start = (bytes: number) => { base = bytes; received = bytes; lastBytes = bytes; lastLog = bytes; job.received = bytes; };

      // A remote original is fetched over one authenticated sequential stream: no range probe
      // and no segment plan, whatever the account's segment preference says.
      const previousSegments = job.segments;
      const previousTotal = job.total;
      const previousReceived = job.received;
      const plan = job.remoteDownload ? undefined : await this.segmentPlan(job, stream, offset, controller);
      if (job.total) this.requireRuleSize(job, job.total);
      if (job.sourceAdmission && !await this.permissionStillHeld(job, controller.signal)) return;
      if (plan) {
        job.segments = plan;
        start(segmentedBytes(plan));
        if (job.total) await this.admitStorage(job.total - base, path.dirname(target));
        const plannedSegments = job.segments;
        const plannedTotal = job.total;
        const plannedReceived = job.received;
        // The part file is truncated to its full logical size below. Persist the plan first: a
        // restart that sees that size without the plan would have to discard the partial file.
        await this.persist({
          apply: () => { job.segments = plannedSegments; job.total = plannedTotal; job.received = plannedReceived; },
          revert: () => { job.segments = previousSegments; job.total = previousTotal; job.received = previousReceived; },
        });
        const resumed = offset === job.total;
        const handle = await this.openTarget(partial, resumed ? OPEN_RESUME : OPEN_REPLACE);
        try {
          if (!resumed) await handle.truncate(job.total!);
          // A connection that dies quietly must not hold the others up, so every segment is
          // watched on its own; a finished one is out of the running.
          const touched = plan.map(() => this.now());
          let failure: unknown;
          watchStall(() => Math.min(...touched));
          await Promise.all(plan.map((segment, index) => this
            .transferSegment(stream, handle, segment, job.total!, controller, (bytes) => { touched[index] = this.now(); note(bytes); })
            .then(() => { touched[index] = Number.POSITIVE_INFINITY; })
            .catch((error: unknown) => { touched[index] = Number.POSITIVE_INFINITY; failure ??= error; controller.abort(); })));
          if (failure) throw failure;
          await handle.sync();
        } finally { await handle.close(); }
        clearInterval(inactivity); inactivity = undefined;
      } else {
        const headerTimer = setTimeout(() => controller.abort(), 30_000); let response: Response;
        try {
          if (job.remoteDownload) {
            response = await this.openRemote(job, offset, controller.signal);
          } else {
            const headers: Record<string, string> = { ...(stream.behaviorHints?.proxyHeaders?.request ?? {}) }; if (offset) headers.range = `bytes=${offset}-`;
            response = await safeFetch(stream.url, { headers, signal: controller.signal });
          }
        } finally { clearTimeout(headerTimer); }
        if (!response.ok || !response.body) {
          const wait = retryAfterMs(response.headers.get("retry-after"), this.now());
          await response.body?.cancel().catch(() => undefined);
          throw new HttpSourceError(response.status, `The source answered HTTP ${response.status}.`, wait);
        }
        if (job.sourceAdmission && !await this.permissionStillHeld(job, controller.signal)) {
          await response.body.cancel().catch(() => undefined);
          return;
        }
        log("INFO", "Source connected", { id: job.id, httpStatus: response.status, contentLength: response.headers.get("content-length"), contentRange: response.headers.get("content-range") });
        const range = parseContentRange(response.headers.get("content-range"));
        let resumed = false;
        if (offset > 0 && response.status === 206) {
          if (range?.start === offset) {
            if (range.total && job.total && range.total !== job.total && (job.total !== hinted || job.sizeConfirmed)) {
              await response.body.cancel().catch(() => undefined);
              throw replacedAtSource();
            }
            resumed = true;
          }
          else if (range?.start === 0 || !range) offset = 0;
          else throw new IncompleteDownloadError(offset, range.total);
        } else if (offset > 0) {
          offset = 0;
        }
        const sourceSize = expectedSize(range?.total, (Number(response.headers.get("content-length")) || 0) + offset || undefined);
        if (sourceSize) {
          if (this.violatedRuleSizeRange(job, sourceSize)) await response.body.cancel().catch(() => undefined);
          this.requireRuleSize(job, sourceSize);
        }
        job.total = expectedSize(sourceSize, hinted);
        job.sizeConfirmed = sourceSize ? true : undefined;
        start(offset);
        if (job.total) await this.admitStorage(job.total - offset, path.dirname(target));
        lastProgressAt = this.now();
        watchStall(() => lastProgressAt);
        const guard = this.startRemoteGuard(job, controller, () => { remoteStopped = true; });
        const monitor = new TransformStream<Uint8Array, Uint8Array>({ transform: async (chunk, output) => {
          // A remote copy re-checks the owner, the grant and the target before every chunk, so a
          // revocation that lands mid-transfer stops the bytes rather than finishing the file.
          if (job.remoteDownload && this.remoteRefused(job)) throw new RemotePermissionLost();
          await this.rate.take(chunk.byteLength, controller.signal);
          output.enqueue(chunk);
        } });
        try {
          // Counted once written: a pause measures the part file, and `received` must not promise more.
          const sink = countWritten(await this.writeStream(partial, resumed), note);
          await pipeline(Readable.fromWeb(response.body.pipeThrough(monitor) as never), sink, { signal: controller.signal });
        } catch (error) {
          // A write that was out when the transfer stopped may still have landed.
          job.received = await stat(partial).then((file) => file.size, () => job.received);
          throw error;
        } finally { guard?.(); }
        clearInterval(inactivity); inactivity = undefined;
        const handle = await this.openTarget(partial, OPEN_RESUME);
        try { await handle.sync(); } finally { await handle.close(); }
      }
      const expected = expectedSize(job.total, hinted);
      if (!expected || job.received !== expected) throw new IncompleteDownloadError(job.received, expected);
      if (job.remoteDownload && this.remoteRefused(job)) throw new RemotePermissionLost();
      if (job.sourceAdmission) {
        const refusedAtCommit = await this.ownerRefusal(job);
        controller.signal.throwIfAborted();
        if (refusedAtCommit) {
          this.pauseForRefusal(job, refusedAtCommit);
          return;
        }
      }
      if (!await this.commit(job, partial, target, controller.signal)) return;
    } catch (error) {
      if (error instanceof SourceAdmissionRuntimeUnavailable) {
        this.failSourceAdmission(job);
        log("ERROR", "Download failed", { id: job.id, reason: SOURCE_ADMISSION_RUNTIME_UNAVAILABLE.message });
        return;
      }
      job.speed = 0;
      if (error instanceof PublicationWithdrawalError) {
        if (this.jobs.includes(job)) this.failPublicationWithdrawal(job);
        this.setError(job, "The revoked download could not be removed from the library.", "err.revokedDownloadCleanupFailed");
        log("ERROR", "A revoked download could not withdraw its published files", {
          id: job.id, title: job.title, reason: error.message,
        });
        return;
      }
      const nativeDenied = isMediaServerError(error) && (error.code === "forbidden" || error.code === "unsupported-policy");
      if (isMediaServerError(error) && typeof error.status === "number") error = new HttpSourceError(error.status, error.message, error.retryAfterMs);
      // The rule's library went away while the job waited for its source, or is gone now.
      // Nothing is redirected and nothing fails: the job waits for the library to come back.
      if (error instanceof LibraryUnavailableError) {
        this.pauseForLibrary(job, error);
        await this.save();
        return;
      }
      // No library takes this kind, so no source and no retry would change the answer. The job
      // fails here, mid-pump, rather than being thrown past the caller that started the pump.
      if (error instanceof NoLibraryForKindError) {
        job.status = "failed";
        this.setError(job, error.message, error.messageKey);
        log("ERROR", "Download failed", { id: job.id, title: job.title, reason: error.message });
        return;
      }
      const libraryRefusal = await this.libraryKindRefusal(job);
      if (libraryRefusal) {
        this.pauseForLibrary(job, libraryRefusal);
        return;
      }
      if (job.sourceAdmission) {
        const refusal = await this.ownerRefusal(job);
        if (refusal) {
          this.pauseForRefusal(job, refusal);
          return;
        }
      }
      // A remote copy whose owner, grant or target went away mid-transfer pauses with its
      // partial file kept: the work is not wrong, only the right behind it is gone. A native
      // download-policy refusal counts too -- it is a denial to obey, not a source to retry.
      if (job.remoteDownload && (error instanceof RemotePermissionLost || remoteStopped || this.remoteRefused(job)
        || nativeDenied)) {
        this.pauseForPermission(job);
        return;
      }
      const failure = describeFailure(error, { stalled });
      const { message } = failure;
      const kind = this.pauseRequested.has(job.id) ? "pause" as const : classifyFailure(error, { stalled });
      if (kind === "pause") {
        job.status = "paused";
        job.pauseReason ??= "user";
      } else if (kind === "storage") {
        if (job.sourceAdmission && job.stream) await this.discardProfileSelection(job, false);
        await this.haltForStorage(storageMessage(error));
      } else if (isOfflineError(error) || (connectivity.state === "offline" && kind === "transient"
        && !(error instanceof HttpSourceError) && connectionLost(error, { stalled }) && beyondHome(job))) {
        // No source is to blame for the server's own connection, so nothing is spent on it, and
        // what has already arrived is picked up from the same source.
        if (job.sourceAdmission && job.stream && job.received === 0) await this.discardProfileSelection(job, false);
        const offline = new OfflineError();
        job.status = "queued";
        job.notBefore = this.now() + this.retryDelay(3);
        this.setError(job, offline.message, offline.messageKey);
        log("WARN", "The server is offline, the transfer will be retried", { id: job.id, reason: message });
      } else if (job.sourceAdmission && job.stream) {
        const cleanupError = await this.removeAbandonedPartials(job);
        if (cleanupError !== undefined) {
          job.status = "failed";
          job.speed = 0;
          this.setError(
            job,
            "Could not remove the previous download's temporary files. Check storage access and retry.",
            "err.downloadCleanupFailed",
          );
          log("ERROR", "Download failed because its previous temporary files could not be removed", {
            id: job.id,
            title: job.title,
            reason: (cleanupError as NodeJS.ErrnoException).code,
          });
          return;
        }
        job.sourceFallbackAttempts = (job.sourceFallbackAttempts ?? 0) + 1;
        if (job.sourceFallbackAttempts >= SOURCE_FALLBACK_ATTEMPT_LIMIT) {
          await this.failProfileSourceFallback(job, true);
          log("ERROR", "Download failed", {
            id: job.id, title: job.title, reason: message, received: job.received, total: job.total,
          });
        } else {
          await this.discardProfileSelection(job, true);
          job.status = "queued";
          const wait = this.retryDelay(1);
          job.notBefore = this.now() + wait;
          this.setError(job, `Source failed (${message}), trying the next one\u2026`, "err.sourceFailedTryingNext", { reason: failure.reason });
          log("WARN", "The profile source failed, trying the next one", {
            id: job.id, title: job.title, reason: message, tried: job.source?.tried.length,
          });
        }
      } else if (kind === "transient" && error instanceof HttpSourceError && error.httpStatus === 200 && job.segments) {
        // The source promised ranges and then answered one with the whole file. The plan cannot
        // work, so it is dropped rather than retried; what is left is a single stream, which this
        // source has just shown it can serve. That is a different plan, not a lost connection, so
        // it does not spend the retry budget and it happens even when that budget is used up.
        job.rangesIgnored = true;
        // The segments wrote at offsets a single stream will not reproduce; resuming onto that
        // file would append over them and leave it silently corrupt.
        const abandoned = await this.jobPath(job);
        if (abandoned) await unlink(`${abandoned}.part`).catch(() => undefined);
        job.received = 0; job.total = undefined; job.segments = undefined;
        job.status = "queued"; job.notBefore = this.now() + 2000;
        log("INFO", "The source ignored byte ranges, the segment plan was abandoned", { id: job.id });
      } else if (kind === "transient" && (job.retryCount ?? 0) < 3) {
        if (error instanceof HttpSourceError && error.httpStatus === 416 && job.target) {
          const stale = await this.jobPath(job);
          if (stale) await unlink(`${stale}.part`).catch(() => undefined);
          job.received = 0; job.total = undefined; job.segments = undefined;
        }
        job.retryCount = (job.retryCount ?? 0) + 1;
        const wait = this.retryDelay(job.retryCount, error instanceof HttpSourceError ? error.retryAfterMs : undefined);
        job.notBefore = this.now() + wait;
        job.status = "queued";
        this.setError(job, `Connection dropped, retry ${job.retryCount}/3\u2026`, "err.retryingAfterDrop", { attempt: job.retryCount, of: 3 });
        log("WARN", "The transfer broke off, it will be retried", { id: job.id, reason: message, retry: job.retryCount, waitMs: wait });
      } else if (job.source && job.stream?.url) {
        const cleanupError = await this.removeAbandonedPartials(job);
        if (cleanupError !== undefined) {
          job.status = "failed";
          job.speed = 0;
          this.setError(
            job,
            "Could not remove the previous download's temporary files. Check storage access and retry.",
            "err.downloadCleanupFailed",
          );
          log("ERROR", "Download failed because its previous temporary files could not be removed", {
            id: job.id,
            title: job.title,
            reason: (cleanupError as NodeJS.ErrnoException).code
              ?? (cleanupError instanceof Error ? cleanupError.message : String(cleanupError)),
          });
          return;
        }
        // A lazy job tries the next source in order; the address of the failed one is never used again.
        job.source.tried.push(job.stream.url);
        // A link Real-Debrid produced keeps its torrent identity; without it the same torrent
        // would be chosen again on the next resolve.
        if (job.stream.infoHash) job.source.tried.push(torrentKey(job.stream));
        job.stream = undefined; job.subtitle = undefined; job.resolution = undefined; delete job.sourceStreamAddonIdentity; delete job.sourceSubtitleAddonIdentity; job.target = ""; job.received = 0; job.total = undefined; job.segments = undefined; job.rangesIgnored = undefined; job.retryCount = 0; job.notBefore = undefined;
        job.status = "queued"; this.setError(job, `Source failed (${message}), trying the next one\u2026`, "err.sourceFailedTryingNext", { reason: failure.reason });
        job.notBefore = this.now() + 2000;
        log("WARN", "The source failed, trying the next one", { id: job.id, title: job.title, reason: message, tried: job.source.tried.length });
      } else {
        job.status = "failed"; this.setError(job, message, failure.key, failure.vars);
        log("ERROR", "Download failed", { id: job.id, reason: message, received: job.received, total: job.total });
      }
    } finally {
      if (inactivity) clearInterval(inactivity);
      this.pauseRequested.delete(job.id);
      job.updatedAt = new Date().toISOString();
      this.active.delete(job.id);
      await this.applyWindow();
      await this.save();
      // Also while this one waits for its next try: other providers have no part in that.
      this.pump();
    }
  }
}

/** The address now serves a file of another size, so what is on disk is the beginning of a
 *  different one. That is what a 416 says, and it is handled the same: the part is dropped. */
const replacedAtSource = () => new HttpSourceError(416, "The file at the source was replaced by another one.");

/** A source that lists segments rather than being the video itself. */
export function isPlaylist(url: string): boolean {
  try {
    return new URL(url).pathname.toLowerCase().endsWith(".m3u8");
  } catch {
    return false;
  }
}

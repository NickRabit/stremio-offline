import type { MediaServerKind } from "./media-server-types.js";

/** The wire shapes of the download queue. Types only: the web's TypeScript
 *  compiles this file too, and it has no Node types. The queue annotates `publicJob`, `list`
 *  and `snapshot` with these, so a change to the wire shape has to reach this file as well. */

export type SourceRuleReason =
  | "language"
  | "resolutionLow"
  | "resolutionHigh"
  | "cinema"
  | "subtitles"
  | "sample"
  | "size"
  | "provider"
  | "torrent"
  | "codec"
  | "hdr";

export interface SourceRuleVerdict {
  profileId: string;
  status: "meets" | "unverified" | "breaks";
  reasons: SourceRuleReason[];
  rank: number[];
}

export type SourceRuleVerdicts = Record<string, SourceRuleVerdict>;

export interface VideoFacts {
  heightPixels?: number;
  codec?: "h264" | "hevc" | "av1";
  range?: "hdr" | "dolbyVision";
}

export type AudioCodec = "aac" | "ac3" | "eac3" | "dts" | "truehd" | "opus" | "flac" | "mp3";

/** The main sound track as ffprobe read it out of the file. */
export interface AudioFacts {
  codec?: AudioCodec;
  channels?: number;
}

export type DownloadStatus = "queued" | "waiting" | "checking" | "downloading" | "paused" | "completed" | "failed";
/** `library` is not a fault: the rule's library is switched off, read-only or away, and the job
 *  waits for it rather than landing somewhere the user did not ask for. `permission` is not a
 *  fault either: the account behind the job may no longer queue it, and the job keeps its
 *  place until the right is back. */
export type PauseReason = "user" | "storage" | "library" | "permission" | "schedule";

/** A local wall-clock download window. */
export interface DownloadWindow { start: string; end: string }

export interface DownloadWindowState extends DownloadWindow {
  open: boolean;
  timeZone: string;
}

export type DownloadLayout = "flat" | "structured";
export interface DownloadTargetSettings {
  subfolder: string;
  layout: DownloadLayout;
  /** Library the finished file goes to; absent means the default for the kind. */
  libraryId?: string;
  /** Chosen by the user for this job; never redirected. */
  explicit?: true;
}

export interface MediaInfo {
  id?: string;
  metaType?: string;
  poster?: string;
  background?: string;
  gallery?: Array<{ url: string; kind: "poster" | "background" | "logo" | "still" }>;
  kind?: "movie" | "episode";
  title?: string;
  year?: number;
  season?: number;
  episode?: number;
  episodeTitle?: string;
}

export interface DownloadResolution {
  checkedCandidates: number;
  audioLanguage?: string;
  audioTrack?: number;
  fallbackUsed?: boolean;
  /** What established `audioLanguage`: inspected tags, a listing, provider metadata, or nothing. */
  audioEvidence?: "probe" | "listing" | "metadata" | "none";
  subtitleLanguage?: string;
  subtitleTrack?: number;
  subtitleSource?: "embedded" | "addon";
  subtitleStatus?: "ready" | "missing";
}

export interface DownloadOrigin {
  addon?: string;
  remote?: MediaServerKind;
  debrid?: true;
  localCopy?: true;
}

export interface QueueHalt {
  reason: "storage";
  at: string;
  message: string;
  /** Catalogue key for `message`; the interface renders it in the reader's language. */
  messageKey?: string;
}

/** One queued job as the queue hands it out: the persisted job without the private source
 *  fields, with `segments` flattened to a count, and with `order` added by `list()`. */
export interface PublicDownload {
  id: string;
  title: string;
  media?: MediaInfo;
  ownerUserId?: string;
  /** Set by `GET /api/downloads`: whether this job belongs to the caller. */
  mine?: boolean;
  follow?: { followId: string; episodeKey: string; intent: string };
  resolution?: DownloadResolution;
  status: DownloadStatus;
  target: string;
  received: number;
  total?: number;
  speed: number;
  libraryId?: string;
  pausedAt?: string;
  libraryGone?: boolean;
  targetSettings?: DownloadTargetSettings;
  error?: string;
  errorKey?: string;
  errorVars?: Record<string, string | number>;
  retryCount?: number;
  pauseReason?: PauseReason;
  debridStartedAt?: string;
  rangesIgnored?: boolean;
  sizeConfirmed?: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  /** The completed job points at a file that was already in a library. */
  reusedLocalCopy?: true;
  /** Where the file really comes from, as names only: never an address or a token. Absent on a
   *  lazy job that has not picked its source yet. */
  origin?: DownloadOrigin;
  /** A lazy job whose source is picked only when the queue reaches it. */
  pending: boolean;
  debridProgress?: number;
  /** How many connections the file is split across; missing while it runs over one. */
  segments?: number;
  windowExempt?: true;
  order: number;
}

export type DownloadBulkAction = "pause" | "resume" | "retry" | "remove";
export type DownloadBulkOutcome = "applied" | "skipped" | "failed" | "notFound";

export interface DownloadBulkResult {
  id: string;
  outcome: DownloadBulkOutcome;
  /** Status after the action, when the job still exists. Absent for notFound and removed jobs. */
  status?: DownloadStatus;
  errorKey?: string;
  error?: string;
  errorVars?: Record<string, string | number>;
}

export interface DownloadBulkResponse {
  applied: number;
  skipped: number;
  failed: number;
  notFound: number;
  results: DownloadBulkResult[];
}

export interface DownloadSnapshot {
  jobs: PublicDownload[];
  halt: QueueHalt | null;
  window: DownloadWindowState | null;
  /** The shared cap in Mbit/s. Null when downloads are not limited. */
  speedLimitMbps: number | null;
  drain: DownloadDrainView | null;
}

export interface DownloadDrainView {
  id: string;
  at: string;
  completed: number;
  failed: number;
  paused: number;
}

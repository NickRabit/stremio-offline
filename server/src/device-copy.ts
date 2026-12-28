import path from "node:path";
import { pickByLanguage } from "./language.js";
import type { Mp4Layout } from "./mp4-layout.js";
import { DOLBY_VISION_UNITS_FILTER } from "./playback.js";
import type { MediaInfo, Track } from "./probe.js";

export interface DeviceCopyText {
  index: number;
  lang?: string;
  title?: string;
  forced?: boolean;
}

export interface DeviceCopyAudio {
  index: number;
  codec: "aac" | "mp3";
  channels?: number;
  language?: string;
  title?: string;
}

export type DeviceCopyPlan =
  | { fit: "no" }
  | { fit: "original" }
  | { fit: "convert"; args: string[]; texts: DeviceCopyText[]; audio?: DeviceCopyAudio };

export interface DeviceCopyOptions {
  audioLanguage?: string;
  secondAudioLanguage?: string;
  layout?: Mp4Layout;
  /** The address itself names a playlist. A film that only turns out to be one could send FFmpeg to other files. */
  playlist?: boolean;
}

export interface DeviceCopyPlayback {
  mode: "direct";
  playlist: false;
  offset: 0;
  duration?: number;
  video?: string;
  audio?: string;
  hardware: false;
  acceleration: false;
  audioTracks: Track[];
  subtitleTracks: [];
  audioTrack: 0;
  subtitleTrack: null;
  quality: null;
}

interface ConversionWaiter {
  signal?: AbortSignal;
  resolve(): void;
  reject(reason: unknown): void;
  abort?: () => void;
}

/** A fair, cancellable cap on processes that write straight into device responses. */
export class DeviceConversionLimiter {
  private readonly active = new Set<symbol>();
  private readonly waiting: ConversionWaiter[] = [];

  constructor(private readonly limit: number) {}

  acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const slot = Symbol("device-conversion");
      const grant = () => {
        let released = false;
        this.active.add(slot);
        resolve(() => {
          if (released) return;
          released = true;
          this.active.delete(slot);
          this.next();
        });
      };
      if (this.active.size < this.limit) return grant();
      const waiter: ConversionWaiter = { signal, resolve: () => grant(), reject };
      if (signal) {
        waiter.abort = () => {
          const index = this.waiting.indexOf(waiter);
          if (index >= 0) this.waiting.splice(index, 1);
          reject(signal.reason);
        };
        signal.addEventListener("abort", waiter.abort, { once: true });
      }
      this.waiting.push(waiter);
    });
  }

  private next(): void {
    if (!this.waiting.length || this.active.size >= this.limit) return;
    const waiter = this.waiting.shift()!;
    if (waiter.abort && waiter.signal) waiter.signal.removeEventListener("abort", waiter.abort);
    waiter.resolve();
  }
}

const EIGHT_BIT_420 = /^(?:yuv420p|yuvj420p|nv12|nv21)$/i;
const HEVC_420 = /^(?:yuv420p|yuvj420p|nv12|nv21|yuv420p10(?:le|be)?|p010(?:le|be)?)$/i;
const H264_PROFILES = new Set(["baseline", "constrained baseline", "main", "high"]);
const BITMAP_SUBTITLES = new Set(["dvd_subtitle", "hdmv_pgs_subtitle", "dvb_subtitle", "xsub"]);
const MP4_FORMATS = new Set(["mov", "mp4", "m4v", "3gp", "3g2", "m4a", "mj2", "ism"]);
const MATROSKA_FORMATS = new Set(["matroska", "webm"]);
const TRANSPORT_FORMATS = new Set(["mpegts"]);

type Container = "mp4" | "matroska" | "mpegts" | "hls";

const containerOf = (info: MediaInfo): Container | undefined => {
  const names = info.container.toLowerCase().split(",").map((name) => name.trim()).filter(Boolean);
  if (names.some((name) => MP4_FORMATS.has(name))) return "mp4";
  if (names.some((name) => MATROSKA_FORMATS.has(name))) return "matroska";
  if (names.some((name) => TRANSPORT_FORMATS.has(name))) return "mpegts";
  return names.includes("hls") ? "hls" : undefined;
};

const playableVideo = (info: MediaInfo): boolean => {
  const video = info.video;
  if (!video?.codec || !video.pixelFormat) return false;
  if (video.codec === "h264") {
    return EIGHT_BIT_420.test(video.pixelFormat)
      && H264_PROFILES.has((video.profile ?? "").trim().toLowerCase());
  }
  if (video.codec === "hevc") {
    return video.dolbyVisionProfile !== 5 && HEVC_420.test(video.pixelFormat);
  }
  return false;
};

const dolbyVisionUnits = (info: MediaInfo) => {
  const video = info.video;
  return video?.dolbyVision === true
    || video?.dolbyVisionProfile !== undefined
    || video?.dolbyVisionEnhancementLayer === true;
};

const textTrack = (track: Track): DeviceCopyText => ({
  index: track.index,
  ...(track.language ? { lang: track.language } : {}),
  ...(track.title ? { title: track.title } : {}),
  ...(track.forced ? { forced: true } : {}),
});

export const deviceCopyTexts = (info: MediaInfo): DeviceCopyText[] =>
  info.subtitleTracks
    .filter((track) => !BITMAP_SUBTITLES.has(track.codec))
    .map(textTrack);

const audioFor = (track: Track): DeviceCopyAudio => ({
  index: track.index,
  codec: track.codec === "mp3" ? "mp3" : "aac",
  ...(track.channels !== undefined ? { channels: track.channels } : {}),
  ...(track.language ? { language: track.language } : {}),
  ...(track.title ? { title: track.title } : {}),
});

const wantedAudio = (info: MediaInfo, options: DeviceCopyOptions): Track | undefined => {
  const index = Math.max(0, pickByLanguage(info.audioTracks, options.audioLanguage, options.secondAudioLanguage ?? "en"));
  return info.audioTracks[index];
};

const copiedAudio = (track: Track): boolean =>
  track.codec === "aac"
  && track.channels !== undefined && track.channels >= 1 && track.channels <= 6;

const inTransportStream = (container: Container): boolean => container === "mpegts" || container === "hls";

const audioArgs = (track: Track, copied: boolean, container: Container): string[] => {
  if (copied) {
    return inTransportStream(container)
      ? ["-c:a", "copy", "-bsf:a", "aac_adtstoasc"]
      : ["-c:a", "copy"];
  }
  if (track.channels !== undefined && track.channels >= 1 && track.channels <= 2) {
    return ["-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "160k"];
  }
  return ["-c:a", "aac", "-ar", "48000", "-af", "aformat=channel_layouts=5.1", "-b:a", "448k"];
};

const conversionArgs = (
  info: MediaInfo,
  container: Container,
  track: Track | undefined,
  texts: DeviceCopyText[],
): string[] => {
  const args = ["-map", info.variant ? `0:${info.variant.video}` : "0:v:0"];
  if (track) {
    const source = info.variant ? (info.variant.audio === undefined ? undefined : `0:${info.variant.audio}`) : `0:a:${track.index}`;
    if (source) args.push("-map", source);
  }
  args.push("-c:v", "copy");
  if (info.video?.codec === "hevc") args.push("-tag:v", "hvc1");
  if (info.video?.codec === "hevc" || dolbyVisionUnits(info)) args.push("-bsf:v", DOLBY_VISION_UNITS_FILTER);
  if (track) args.push(...audioArgs(track, copiedAudio(track), container));
  for (const [output, text] of texts.entries()) {
    args.push("-map", `0:s:${text.index}`, "-c:s", `mov_text`);
    if (text.lang) args.push(`-metadata:s:s:${output}`, `language=${text.lang}`);
    if (text.forced) args.push(`-disposition:s:${output}`, "forced");
  }
  // Sound copied out of a transport stream describes itself only once it flows: a header written before it
  // has none. Elsewhere the header goes first, as FFmpeg would put a box into it that Apple's player refuses.
  const late = track !== undefined && copiedAudio(track) && inTransportStream(container);
  args.push(
    "-map_metadata", "-1", "-map_chapters", "-1", "-dn",
    "-avoid_negative_ts", "make_zero", "-max_muxing_queue_size", "4096",
    "-movflags", `frag_keyframe+empty_moov+${late ? "delay_moov+" : ""}default_base_moof`,
    "-f", "mp4", "pipe:1",
  );
  return args;
};

export function deviceCopyPlan(info: MediaInfo, options: DeviceCopyOptions = {}): DeviceCopyPlan {
  const container = containerOf(info);
  if (!container || container === "hls" && !options.playlist || !playableVideo(info)) return { fit: "no" };

  const track = wantedAudio(info, options);
  const direct = container === "mp4" && (
    info.video?.codec === "h264"
    || (info.video?.codec === "hevc" && info.video.codecTag?.toLowerCase() !== "hev1")
  );
  if (direct) {
    const dolby = dolbyVisionUnits(info);
    const split = options.layout === "split";
    const audio = !track || (pickByLanguage(info.audioTracks, options.audioLanguage, options.secondAudioLanguage ?? "en") === 0
      && (track.codec === "aac" || track.codec === "mp3"));
    if (!dolby && !split && audio) return { fit: "original" };
  }

  const texts = deviceCopyTexts(info);
  const audio = track ? audioFor(track) : undefined;
  if (track && !copiedAudio(track)) {
    audio!.codec = "aac";
    audio!.channels = track.channels !== undefined && track.channels >= 1 && track.channels <= 2 ? 2 : 6;
  }
  return {
    fit: "convert",
    args: conversionArgs(info, container, track, texts),
    texts,
    ...(audio ? { audio } : {}),
  };
}

const demuxer = (info: MediaInfo): string | undefined => {
  switch (containerOf(info)) {
    case "mp4": return "mov";
    case "matroska": return "matroska";
    case "mpegts": return "mpegts";
    case "hls": return "hls";
    case undefined: return undefined;
  }
};

export function deviceCopyInput(
  info: MediaInfo,
  input:
    | { kind: "local"; path: string }
    | { kind: "remote"; url: string; playlist?: boolean; playlistFlags?: readonly string[] },
): string[] {
  const format = demuxer(info);
  if (input.kind === "local") {
    if (!format || format === "hls") throw new Error("Not a file of its own.");
    return ["-f", format, "-protocol_whitelist", "file,pipe", "-i", path.resolve(input.path)];
  }
  if (input.playlist) {
    return ["-protocol_whitelist", "http,tcp,crypto", ...(input.playlistFlags ?? []), "-i", input.url];
  }
  return [...(format && format !== "hls" ? ["-f", format] : []), "-i", input.url];
}

export function deviceCopyFilename(filename: string, plan: Pick<DeviceCopyPlan, "fit">): string {
  return plan.fit === "convert" ? `${filename.slice(0, filename.length - path.extname(filename).length)}.mp4` : filename;
}

export function deviceCopySize(info: MediaInfo, plan: DeviceCopyPlan, sourceSize?: number): number | undefined {
  if (plan.fit !== "convert" && typeof sourceSize === "number" && Number.isFinite(sourceSize) && sourceSize > 0) {
    return sourceSize;
  }
  if (typeof sourceSize === "number" && Number.isFinite(sourceSize) && sourceSize > 0) return Math.round(sourceSize);
  if (info.duration && info.bitrate) return Math.round(info.duration * info.bitrate / 8);
  return undefined;
}

export function deviceCopyPlayback(info: MediaInfo, plan: Exclude<DeviceCopyPlan, { fit: "no" }>): DeviceCopyPlayback {
  const original = plan.fit === "original" ? info.audioTracks[0] : undefined;
  const output = plan.fit === "convert" ? plan.audio : original;
  const track: Track | undefined = output
    ? {
      index: 0,
      codec: output.codec,
      ...(output.channels !== undefined ? { channels: output.channels } : {}),
      ...(output.language ? { language: output.language } : {}),
      ...(output.title ? { title: output.title } : {}),
    }
    : undefined;
  return {
    mode: "direct",
    playlist: false,
    offset: 0,
    ...(info.duration !== undefined ? { duration: info.duration } : {}),
    ...(info.video?.codec ? { video: info.video.codec } : {}),
    ...(track?.codec ? { audio: track.codec } : {}),
    hardware: false,
    acceleration: false,
    audioTracks: track ? [track] : [],
    subtitleTracks: [],
    audioTrack: 0,
    subtitleTrack: null,
    quality: null,
  };
}

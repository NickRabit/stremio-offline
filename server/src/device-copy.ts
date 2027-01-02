import path from "node:path";
import { pickByLanguage, stremioLanguage } from "./language.js";
import type { Mp4Layout } from "./mp4-layout.js";
import { HEVC_COPY_TAG } from "./init-segment.js";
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
  codec: "aac";
  channels?: number;
  language?: string;
  title?: string;
}

export type DeviceCopyPlan =
  | { fit: "no" }
  | { fit: "original" }
  | { fit: "convert"; args: string[]; texts: DeviceCopyText[]; sounds: DeviceCopyAudio[] };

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

  get full(): boolean { return this.active.size >= this.limit; }
  get waited(): boolean { return this.waiting.length > 0; }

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
  codec: "aac",
  ...(copiedAudio(track) ? { channels: track.channels } : { channels: track.channels !== undefined && track.channels >= 1 && track.channels <= 2 ? 2 : 6 }),
  ...(track.language ? { language: track.language } : {}),
  ...(track.said ? { said: track.said } : {}),
  ...(track.title ? { title: track.title } : {}),
});

/** The sound a person would hear, then their second language and English, so that the copy can still be switched. */
const wantedAudio = (info: MediaInfo, options: DeviceCopyOptions): Track[] => {
  const second = options.secondAudioLanguage ?? "en";
  const first = info.audioTracks[Math.max(0, pickByLanguage(info.audioTracks, options.audioLanguage, second))];
  if (!first || info.variant) return first ? [first] : [];
  const more = [second, "en"]
    .filter((language) => language !== first.language)
    .map((language) => info.audioTracks.find((track) => track.language === language));
  return [...new Set([first, ...more.filter((track) => track !== undefined)])];
};

const copiedAudio = (track: Track): boolean =>
  track.codec === "aac"
  && track.channels !== undefined && track.channels >= 1 && track.channels <= 6;

const STEREO_KBPS = 160;
const SURROUND_KBPS = 448;

const inTransportStream = (container: Container): boolean => container === "mpegts" || container === "hls";

const audioArgs = (track: Track, output: number, container: Container): string[] => {
  if (copiedAudio(track)) {
    return [`-c:a:${output}`, "copy", ...(inTransportStream(container) ? [`-bsf:a:${output}`, "aac_adtstoasc"] : [])];
  }
  const encoded = [`-c:a:${output}`, "aac", `-ar:a:${output}`, "48000"];
  if (track.channels !== undefined && track.channels >= 1 && track.channels <= 2) {
    return [...encoded, `-ac:a:${output}`, "2", `-b:a:${output}`, `${STEREO_KBPS}k`];
  }
  return [...encoded, `-filter:a:${output}`, "aformat=channel_layouts=5.1", `-b:a:${output}`, `${SURROUND_KBPS}k`];
};

/** MP4 holds three letters and FFmpeg drops anything else without a word. */
const languageTag = (language: string): string => `language=${stremioLanguage(language) ?? language}`;

const FRAGMENT_BYTES = 16 * 1024 * 1024;
const FRAGMENT_LIST_BYTES = 28 * 1024;
const STYLED_SUBTITLES = new Set(["ass", "ssa"]);

/**
 * How long the fragments of a copy are, in microseconds. A web page on a phone reads the head of every one
 * before it shows the first picture, so a film cut at each key frame starts a second late.
 *
 * FFmpeg can fill in the size of a fragment's list of samples only while the list fits its 32 KB output
 * buffer. A longer one goes into a pipe with the size zero, and the film breaks there. So `most` ends a
 * fragment even without a key frame, and a whole fragment must also fit in memory.
 */
const fragmentLength = (info: MediaInfo, tracks: Track[], texts: DeviceCopyText[]): { least: number; most: number } => {
  // A picture takes up to 16 bytes, a sound frame 8. The header may name fewer pictures than come later.
  // Sound encoded here has 47 frames a second, copied AAC up to 94. A track of subtitles counts with five lines.
  const perSecond = Math.max(60, info.video?.frameRate ?? 0) * 16 + tracks.reduce((sum, track) => sum + (copiedAudio(track) ? 94 : 47) * 8, 0) + texts.length * 80;
  const most = Math.max(1, (FRAGMENT_LIST_BYTES - (1 + tracks.length + texts.length) * 150) / perSecond);
  // What is known of a playlist is the size of its text.
  const bitrate = containerOf(info) === "hls" ? undefined : info.bitrate ?? (info.size && info.duration ? info.size * 8 / info.duration : undefined);
  // Animated signs come as hundreds of lines a second.
  const styled = texts.some(({ index }) => STYLED_SUBTITLES.has(info.subtitleTracks.find((track) => track.index === index)?.codec ?? ""));
  // Where too little is known for a longer one, every key frame ends a fragment.
  const least = bitrate && info.video?.frameRate && !styled ? Math.min(most * 2 / 3, FRAGMENT_BYTES * 8 / bitrate) : 0;
  return { least: Math.round(least * 1_000_000), most: Math.round(most * 1_000_000) };
};

/** The same conversion with a fragment for every key frame, for a film whose longer ones came out broken. */
export const cutAtKeyFrames = (args: string[]): string[] => args.map((arg, at) => args[at - 1] === "-min_frag_duration" ? "0" : arg);

/** How a film can still be converted: as planned, cut at every key frame, or not at all. */
export type CopyForm = "planned" | "short" | "none";

/**
 * Films whose copy came out broken. FFmpeg would do the same again, and a phone asks with a new link every time,
 * so it is remembered by the version of the film. A restart forgets it: another version may do better.
 */
export class BrokenCopies {
  private readonly forms = new Map<string, CopyForm>();

  constructor(private readonly most = 500) {}

  form(film: string, args: string[]): CopyForm { return this.forms.get(this.name(film, args)) ?? "planned"; }

  broke(film: string, args: string[], form: CopyForm): void {
    // One that started earlier says nothing about what is made now.
    if (this.form(film, args) !== form) return;
    const shorter = cutAtKeyFrames(args).some((arg, at) => arg !== args[at]);
    this.forms.set(this.name(film, args), form === "planned" && shorter ? "short" : "none");
    if (this.forms.size > this.most) this.forms.delete(this.forms.keys().next().value!);
  }

  private name(film: string, args: string[]): string { return [film, ...args].join("\n"); }
}

const conversionArgs = (
  info: MediaInfo,
  container: Container,
  tracks: Track[],
  texts: DeviceCopyText[],
): string[] => {
  const args = ["-map", info.variant ? `0:${info.variant.video}` : "0:v:0"];
  for (const track of tracks) {
    const source = info.variant ? (info.variant.audio === undefined ? undefined : `0:${info.variant.audio}`) : `0:a:${track.index}`;
    if (source) args.push("-map", source);
  }
  args.push("-c:v", "copy");
  if (info.video?.codec === "hevc") args.push(...HEVC_COPY_TAG);
  if (info.video?.codec === "hevc" || dolbyVisionUnits(info)) args.push("-bsf:v", DOLBY_VISION_UNITS_FILTER);
  for (const [output, track] of tracks.entries()) {
    args.push(...audioArgs(track, output, container));
    if (track.language) args.push(`-metadata:s:a:${output}`, languageTag(track.language));
    if (tracks.length > 1) args.push(`-disposition:a:${output}`, output ? "0" : "default");
  }
  for (const [output, text] of texts.entries()) {
    args.push("-map", `0:s:${text.index}`, "-c:s", `mov_text`);
    if (text.lang) args.push(`-metadata:s:s:${output}`, languageTag(text.lang));
    if (text.forced) args.push(`-disposition:s:${output}`, "forced");
  }
  // Sound copied out of a transport stream describes itself only once it flows: a header written before it
  // has none. Elsewhere the header goes first, as FFmpeg would put a box into it that Apple's player refuses.
  const late = inTransportStream(container) && tracks.some(copiedAudio);
  const { least, most } = fragmentLength(info, tracks, texts);
  args.push(
    "-map_metadata", "-1", "-map_chapters", "-1", "-dn",
    "-avoid_negative_ts", "make_zero", "-max_muxing_queue_size", "4096",
    "-movflags", `frag_keyframe+empty_moov+${late ? "delay_moov+" : ""}default_base_moof`,
    "-min_frag_duration", `${least}`, "-frag_duration", `${most}`,
    "-f", "mp4", "pipe:1",
  );
  return args;
};

export function deviceCopyPlan(info: MediaInfo, options: DeviceCopyOptions = {}): DeviceCopyPlan {
  const container = containerOf(info);
  if (info.excerpt || !container || container === "hls" && !options.playlist || !playableVideo(info)) return { fit: "no" };

  const tracks = wantedAudio(info, options);
  const [track] = tracks;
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
  return { fit: "convert", args: conversionArgs(info, container, tracks, texts), texts, sounds: tracks.map(audioFor) };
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

/**
 * A length the finished copy stays under, close above what it takes. The system only goes on with a broken
 * transfer whose length it was told at its start, so the copy is filled up to it. Undefined where the source
 * does not say enough. `loose` leaves out what the file claims about its own tracks.
 */
export function deviceCopyBound(info: MediaInfo, plan: DeviceCopyPlan, loose = false): number | undefined {
  if (plan.fit !== "convert" || !info.size || !info.duration || containerOf(info) === "hls") return undefined;
  const { duration, size } = info;
  const kept = plan.sounds.map((sound) => info.audioTracks.find((track) => track.index === sound.index));
  const copied = kept.filter((track) => track !== undefined).filter(copiedAudio);
  const parts = [info.video?.bytes, ...copied.map((track) => track.bytes)];
  const known = parts.every((bytes) => bytes !== undefined && bytes <= size) ? parts.reduce<number>((sum, bytes) => sum + bytes!, 0) : size;
  const encoded = kept.filter((track) => !track || !copiedAudio(track))
    .reduce((sum, track) => sum + (track?.channels !== undefined && track.channels <= 2 ? STEREO_KBPS : SURROUND_KBPS) * 125 * duration, 0);
  const pictures = (info.video?.frameRate ?? 60) * duration;
  const index = pictures * 24 + kept.length * 47 * duration * 16 + (2 + plan.texts.length + kept.length) * 500 * duration;
  const base = loose ? Math.max(size, known) * 1.1 + encoded * 1.5 : known + encoded * 1.05;
  return Math.ceil(base + index + (1 + plan.texts.length) * 1024 * 1024);
}

export function deviceCopySize(info: MediaInfo, plan: DeviceCopyPlan, sourceSize?: number): number | undefined {
  const bound = deviceCopyBound(info, plan);
  if (bound !== undefined) return bound;
  // What the file itself says goes before the word of an add-on. The size of a playlist is not that of the film.
  if (plan.fit === "original" && info.size && containerOf(info) !== "hls") return info.size;
  if (typeof sourceSize === "number" && Number.isFinite(sourceSize) && sourceSize > 0) return Math.round(sourceSize);
  if (info.duration && info.bitrate) return Math.round(info.duration * info.bitrate / 8);
  return undefined;
}

export function deviceCopyPlayback(info: MediaInfo, plan: Exclude<DeviceCopyPlan, { fit: "no" }>): DeviceCopyPlayback {
  const sounds: Track[] = plan.fit === "convert" ? plan.sounds : info.audioTracks;
  const tracks = sounds.map((sound, index): Track => ({
    index,
    codec: sound.codec,
    ...(sound.channels !== undefined ? { channels: sound.channels } : {}),
    ...(sound.language ? { language: sound.language } : {}),
    ...(sound.said ? { said: sound.said } : {}),
    ...(sound.title ? { title: sound.title } : {}),
  }));
  return {
    mode: "direct",
    playlist: false,
    offset: 0,
    ...(info.duration !== undefined ? { duration: info.duration } : {}),
    ...(info.video?.codec ? { video: info.video.codec } : {}),
    ...(tracks[0]?.codec ? { audio: tracks[0].codec } : {}),
    hardware: false,
    acceleration: false,
    audioTracks: tracks,
    subtitleTracks: [],
    audioTrack: 0,
    subtitleTrack: null,
    quality: null,
  };
}

import { detectLanguage, normalizeLanguage } from "./language.js";
import { log } from "./logger.js";
import { ffmpegPath, ffprobePath, runMedia } from "./media-tools.js";
import { fontAttachments, type FontAttachment } from "./subtitle-fonts.js";

const run = runMedia;

export interface Track {
  /** The index within its own type, that is N in the mapping 0:a:N or 0:s:N. */
  index: number;
  codec: string;
  language?: string;
  /** Nothing names the language of the sound, and the viewer said they understand it. */
  said?: true;
  title?: string;
  channels?: number;
  default?: boolean;
  forced?: boolean;
  /** What the track takes up in the file, where the file says so. */
  bytes?: number;
}

export interface MediaChapter { start: number; end: number; title?: string }

export interface MediaInfo {
  container: string;
  duration?: number;
  /** Only the opening is in the file, though it says it is as long as the whole title. */
  excerpt?: boolean;
  /** The whole file's bitrate in bits per second, picture and sound together. */
  bitrate?: number;
  /** The whole file in bytes, as whoever serves it says. */
  size?: number;
  video?: {
    codec: string;
    /** What the picture takes up in the file, where the file says so. */
    bytes?: number;
    codecTag?: string;
    width?: number;
    height?: number;
    profile?: string;
    pixelFormat?: string;
    transfer?: string;
    /** Pictures a second, one of the usual rates; absent when the file keeps to none of them. */
    frameRate?: number;
    dolbyVision?: boolean;
    dolbyVisionProfile?: number;
    dolbyVisionEnhancementLayer?: boolean;
  };
  /** Non-cover video streams in the file; a player may choose any of them. */
  videoStreams?: number;
  audio?: { codec: string; channels?: number };
  audioTracks: Track[];
  subtitleTracks: Track[];
  chapters?: MediaChapter[];
  /** The fonts a file with ASS subtitles carries for them. */
  fonts?: FontAttachment[];
  /** An HLS master offers the same film several times over; these are the absolute stream
   *  indexes of the one rendition the conversion reads. */
  variant?: { video: number; audio?: number };
}

interface ProbeStream {
  index?: number;
  codec_type?: string;
  codec_name?: string;
  codec_tag_string?: string;
  profile?: string;
  pix_fmt?: string;
  color_transfer?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  nb_frames?: string;
  sample_rate?: string;
  width?: number;
  height?: number;
  channels?: number;
  bit_rate?: string;
  duration?: string;
  extradata_size?: number;
  disposition?: Record<string, number>;
  tags?: Record<string, string>;
  side_data_list?: Array<Record<string, unknown>>;
}

/** FFmpeg lists every rendition of an HLS master as its own program, the smallest first, so the
 *  first video stream is the 144p one. The tallest is taken; a lower quality is still the
 *  viewer's choice in the player. */
export function pickVariant(streams: ProbeStream[]): { video: ProbeStream; audio?: ProbeStream } | undefined {
  const videos = streams.filter((item) => item.codec_type === "video" && item.tags?.variant_bitrate !== undefined && item.index !== undefined);
  if (videos.length < 2) return undefined;
  const bitrate = (item: ProbeStream) => Number(item.tags?.variant_bitrate) || 0;
  const height = (item: ProbeStream) => item.height ?? 0;
  const video = videos.reduce((best, item) => height(item) > height(best) || (height(item) === height(best) && bitrate(item) > bitrate(best)) ? item : best);
  const audio = streams.find((item) => item.codec_type === "audio" && item.tags?.variant_bitrate === video.tags?.variant_bitrate);
  return { video, audio };
}

// The browser cannot show image subtitles and they cannot be converted to WebVTT.
const BITMAP_SUBTITLES = new Set(["dvd_subtitle", "hdmv_pgs_subtitle", "dvb_subtitle", "xsub"]);

/** Matroska tools write the size of a track into its tags, the MP4 reader counts it from the index. */
export const streamBytes = (stream: ProbeStream, container: string): number | undefined => {
  const said = Object.entries(stream.tags ?? {}).find(([name]) => /^NUMBER_OF_BYTES(?:-|$)/i.test(name))?.[1];
  const counted = /mov|mp4/.test(container) ? Math.ceil(Number(stream.bit_rate) / 8 * Number(stream.duration) * 1.001) : Number.NaN;
  const bytes = said === undefined ? counted : Number(said);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
};

const SOUND_FRAME: Record<string, number> = { aac: 1024, mp3: 1152, ac3: 1536, eac3: 1536 };

/** Some sites hand out the first minute or two with the length of the whole film in its header. Both the
 *  picture and the sound have to end early: a recording of a still screen may have few pictures too. */
export const isExcerpt = (duration: number, video?: ProbeStream, audio?: ProbeStream): boolean => {
  const [pictures, seconds = 1] = (video?.r_frame_rate ?? "").split("/").map(Number);
  const seen = Number(video?.nb_frames) * seconds / pictures;
  const heard = Number(audio?.nb_frames) * (SOUND_FRAME[audio?.codec_name ?? ""] ?? Number.NaN) / Number(audio?.sample_rate);
  return seen > 0 && heard > 0 && Math.max(seen, heard) < duration * 0.2;
};

const toTrack = (stream: ProbeStream, index: number): Track => ({
  index,
  codec: stream.codec_name ?? "",
  language: normalizeLanguage(stream.tags?.language) ?? detectLanguage(stream.tags?.title),
  title: stream.tags?.title,
  channels: stream.channels,
  default: stream.disposition?.default === 1,
  forced: stream.disposition?.forced === 1,
});

/** FFmpeg 7.1 does not know the hvcE Block Addition Mapping used by some Dolby Vision
 *  Matroska files. The copy path reads them with non-strict input handling and drops the
 *  enhancement layer units, so this is kept only to make such sources visible in the logs. */
export const hasDolbyVisionEnhancementLayer = (stream?: Pick<ProbeStream, "side_data_list" | "tags">) => {
  const sides = stream?.side_data_list ?? [];
  if (sides.some((side) => /dolby vision enhancement-layer/i.test(String(side.name ?? side.side_data_type ?? "")))) return true;
  const dovi = sides.find((side) => String(side.side_data_type ?? "").toLowerCase() === "dovi configuration record");
  if (dovi && Number(dovi.el_present_flag) === 1) return true;
  return /dolby vision enhancement-layer/i.test(JSON.stringify(stream?.tags ?? {}));
};

export const dolbyVisionProfile = (stream?: Pick<ProbeStream, "side_data_list">): number | undefined => {
  const dovi = stream?.side_data_list?.find((side) => String(side.side_data_type ?? "").toLowerCase() === "dovi configuration record");
  const profile = Number(dovi?.dv_profile);
  return dovi && Number.isFinite(profile) ? profile : undefined;
};

export const hasDolbyVisionSideData = (
  stream?: Pick<ProbeStream, "side_data_list">,
): boolean => (stream?.side_data_list ?? []).some((side) =>
  /dovi|dolby vision/i.test(`${String(side.side_data_type ?? "")} ${String(side.name ?? "")}`));

export function chaptersFrom(raw: unknown): MediaChapter[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const chapters: MediaChapter[] = [];
  const starts = new Set<number>();
  const time = (value: unknown) =>
    typeof value === "number" || (typeof value === "string" && value.trim())
      ? Number(value)
      : Number.NaN;
  for (const value of raw) {
    if (typeof value !== "object" || value === null) continue;
    const chapter = value as { start_time?: unknown; end_time?: unknown; tags?: { title?: unknown } };
    const start = time(chapter.start_time);
    const end = time(chapter.end_time);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= end || starts.has(start)) continue;
    starts.add(start);
    const title = typeof chapter.tags?.title === "string" ? chapter.tags.title.trim() : "";
    chapters.push({ start, end, ...(title ? { title } : {}) });
  }
  chapters.sort((left, right) => left.start - right.start);
  const kept = chapters.slice(0, 500);
  return kept.length >= 2 ? kept : undefined;
}

// Playlists name their segments as they please, and ffmpeg refuses the unfamiliar endings by
// default -- which reads as an unplayable source. Newer ffmpeg split the old single option into
// one for the playlist file and one for its segments, and a build without either flag dies on
// the unknown option instead of ignoring it, so every probe would fail. Ask the binary once and
// leave out whichever options it does not have.
const ALLOW_ANY_SEGMENT = ["-allowed_extensions", "ALL"];

export const playlistArgsFrom = (help: string) => [
  ...ALLOW_ANY_SEGMENT,
  ...(help.includes("allowed_segment_extensions") ? ["-allowed_segment_extensions", "ALL"] : []),
  ...(help.includes("extension_picky") ? ["-extension_picky", "0"] : []),
];

const helpCache = new Map<string, Promise<string>>();

const executableFor = (binary: "ffprobe" | "ffmpeg") => binary === "ffprobe" ? ffprobePath() : ffmpegPath();

export async function playlistArgs(binary: "ffprobe" | "ffmpeg") {
  let help = helpCache.get(binary);
  if (!help) {
    help = run(executableFor(binary), ["-hide_banner", "-h", "demuxer=hls"], { timeout: 10_000 })
      .then(({ stdout }) => {
        if (!stdout.includes("extension_picky")) log("INFO", "This FFmpeg has no -extension_picky, playlists with unusual segment endings may not open", { binary });
        return stdout;
      })
      .catch((error: unknown) => {
        log("WARN", "The playlist demuxer options could not be read, segment endings stay picky", {
          binary, reason: error instanceof Error ? error.message : String(error),
        });
        return "";
      });
    helpCache.set(binary, help);
  }
  return playlistArgsFrom(await help);
}

const FRAME_RATES = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60, 100, 119.88, 120];

/** The usual rate nearest to what the file says. A television switches to it, so a file whose
 *  pictures come unevenly gets none rather than a guess. */
export const frameRate = (stream?: Pick<ProbeStream, "avg_frame_rate" | "r_frame_rate">): number | undefined => {
  for (const said of [stream?.avg_frame_rate, stream?.r_frame_rate]) {
    const [pictures, seconds = 1] = (said ?? "").split("/").map(Number);
    const rate = pictures / seconds;
    if (!Number.isFinite(rate) || rate <= 0) continue;
    const nearest = FRAME_RATES.reduce((best, item) => Math.abs(item - rate) < Math.abs(best - rate) ? item : best);
    return Math.abs(nearest - rate) <= nearest * 0.005 ? nearest : undefined;
  }
  return undefined;
};

// ffprobe folds a dead connection and a dead server into the same kind of stderr line. When one
// of these shows up, a second attempt against the same address is not going to end differently --
// it is not worth the deep probe's 45 extra seconds.
const UNREACHABLE = /connection refused|no route to host|network is unreachable|could not resolve|name or service not known|nodename nor servname|server returned 4\d\d|server returned 5\d\d|connection timed out/i;

interface Inspection { info?: MediaInfo; unreachable: boolean }

/** Finds the source's real codecs. An addon sends a non-binding hint at best; ffprobe tells the truth.
 *  A caller that aborts -- the request went away -- stops the running ffprobe rather than letting it
 *  finish and cache what nobody is waiting for. */
export async function probe(input: string, signal?: AbortSignal): Promise<MediaInfo | undefined> {
  // The default limits read only a few megabytes from a remote source, which is enough for ordinary files.
  // The deep probe (up to 100 MB) comes in only when the quick round misses something that matters.
  signal?.throwIfAborted();
  const fast = await inspect(input, [], 20_000, "fast", signal);
  signal?.throwIfAborted();
  if (fast.info?.video && fast.info.duration && fast.info.audioTracks.length) return fast.info;
  if (fast.unreachable) {
    log("INFO", "The source refused the connection, the deeper probe was skipped");
    return undefined;
  }
  log("DEBUG", "The fast probe was not enough, reading more of the source", { found: fast.info ? { video: fast.info.video?.codec, duration: fast.info.duration, audioTracks: fast.info.audioTracks.length } : null });
  signal?.throwIfAborted();
  const deep = await inspect(input, ["-analyzeduration", "60M", "-probesize", "100M"], 45_000, "deep", signal);
  return deep.info ?? fast.info;
}

/** Matroska and other containers without a fourcc report "[0][0][0][0]", which is no tag at all. */
export const codecTag = (value?: string) => value && !value.startsWith("[") ? value : undefined;

export const looksUnreachable = (stderr: string) => UNREACHABLE.test(stderr);

async function inspect(input: string, limits: string[], timeout: number, stage: string, signal?: AbortSignal): Promise<Inspection> {
  try {
    signal?.throwIfAborted();
    const { stdout } = await run(ffprobePath(), [
      "-v", "error", "-print_format", "json",
      ...await playlistArgs("ffprobe"),
      ...limits,
      "-show_format", "-show_streams", "-show_chapters", input,
    ], { timeout, maxBuffer: 8 * 1024 * 1024, signal });
    const data = JSON.parse(stdout) as {
      format?: { format_name?: string; duration?: string; bit_rate?: string; size?: string };
      streams?: ProbeStream[];
      chapters?: unknown;
    };
    const streams = data.streams ?? [];
    const variant = pickVariant(streams);
    const container = data.format?.format_name ?? "";
    const measured = (stream: ProbeStream) => {
      const bytes = streamBytes(stream, container);
      return bytes === undefined ? {} : { bytes };
    };
    const video = variant?.video ?? streams.find((item) => item.codec_type === "video" && !item.disposition?.attached_pic);
    const videoStreams = variant
      ? 1
      : streams.filter((item) => item.codec_type === "video" && !item.disposition?.attached_pic).length;
    // One rendition's audio, not six copies of the same track in the picker.
    const audioTracks = variant ? (variant.audio ? [toTrack(variant.audio, 0)] : []) : streams.filter((item) => item.codec_type === "audio")
      .map((item, index) => ({ ...toTrack(item, index), ...measured(item) }));
    const subtitleTracks = streams.filter((item) => item.codec_type === "subtitle").map(toTrack)
      .filter((track) => !BITMAP_SUBTITLES.has(track.codec));
    const audio = variant ? variant.audio : streams.find((item) => item.codec_type === "audio");
    const fonts = subtitleTracks.some((track) => track.codec === "ass") ? fontAttachments(streams) : [];
    const duration = Number(data.format?.duration);
    const bitrate = Number(data.format?.bit_rate);
    const size = Number(data.format?.size);
    return {
      unreachable: false,
      info: {
        container,
        duration: Number.isFinite(duration) && duration > 0 ? duration : undefined,
        bitrate: Number.isFinite(bitrate) && bitrate > 0 ? bitrate : undefined,
        ...(Number.isSafeInteger(size) && size > 0 ? { size } : {}),
        ...(isExcerpt(duration, video, audio) ? { excerpt: true } : {}),
        video: video?.codec_name ? {
          codec: video.codec_name,
          ...measured(video),
          codecTag: codecTag(video.codec_tag_string),
          width: video.width,
          height: video.height,
          profile: video.profile,
          pixelFormat: video.pix_fmt,
          transfer: video.color_transfer,
          frameRate: frameRate(video),
          dolbyVision: hasDolbyVisionSideData(video),
          dolbyVisionProfile: dolbyVisionProfile(video),
          dolbyVisionEnhancementLayer: hasDolbyVisionEnhancementLayer(video),
        } : undefined,
        videoStreams,
        audio: audio?.codec_name ? { codec: audio.codec_name, channels: audio.channels } : undefined,
        audioTracks, subtitleTracks,
        chapters: chaptersFrom(data.chapters),
        ...(fonts.length ? { fonts } : {}),
        variant: variant ? { video: variant.video.index!, audio: variant.audio?.index } : undefined,
      },
    };
  } catch (error) {
    // A caller that aborted gets its abort back: swallowing it here would read as an ordinary
    // failed probe and send `probe` on to the deep round the caller no longer wants.
    if (signal?.aborted) throw signal.reason ?? error;
    // Without this entry a failed probe surfaces two layers later as "the source could not be
    // parsed", with not a trace of what ffprobe actually said.
    const failure = error as { stderr?: string; killed?: boolean; code?: number };
    const reason = (failure.stderr ?? String(error)).split("\n").map((line) => line.trim()).filter(Boolean).slice(-2).join(" | ").slice(0, 300);
    log("WARN", "ffprobe did not read the source", { stage, timeout, timedOut: Boolean(failure.killed), exitCode: failure.code, reason });
    return { unreachable: looksUnreachable(failure.stderr ?? "") };
  }
}

import type { AudioCodec, AudioFacts, VideoFacts } from "./api-types.js";

const VIDEO_CODECS: Record<NonNullable<VideoFacts["codec"]>, string> = {
  h264: "H.264",
  hevc: "HEVC",
  av1: "AV1",
};

const AUDIO_CODECS: Record<AudioCodec, string> = {
  aac: "AAC",
  ac3: "AC-3",
  eac3: "E-AC-3",
  dts: "DTS",
  truehd: "TrueHD",
  opus: "Opus",
  flac: "FLAC",
  mp3: "MP3",
};

export function heightLabel(heightPixels: number | undefined): string | undefined {
  if (heightPixels === undefined || !Number.isFinite(heightPixels) || heightPixels <= 0) return undefined;
  if (heightPixels >= 2000) return "2160p";
  if (heightPixels >= 1400) return "1440p";
  if (heightPixels >= 1000) return "1080p";
  if (heightPixels >= 700) return "720p";
  if (heightPixels >= 540) return "576p";
  return `${heightPixels}p`;
}

export function formatSize(bytes: number): string {
  const gigabyte = 1024 ** 3;
  return bytes >= gigabyte
    ? `${(bytes / gigabyte).toFixed(1)} GB`
    : `${Math.round(bytes / (1024 ** 2))} MB`;
}

export function channelLabel(channels: number | undefined): string | undefined {
  if (channels === undefined || !Number.isInteger(channels) || channels <= 0) return undefined;
  if (channels === 1) return "1.0";
  if (channels === 2) return "2.0";
  if (channels === 6) return "5.1";
  if (channels === 8) return "7.1";
  return `${channels} ch`;
}

export const videoCodecLabel = (codec: VideoFacts["codec"]): string | undefined =>
  codec === undefined ? undefined : VIDEO_CODECS[codec];

export const rangeLabel = (range: VideoFacts["range"]): string | undefined => {
  if (range === "hdr") return "HDR";
  if (range === "dolbyVision") return "Dolby Vision";
  return undefined;
};

export const audioCodecLabel = (codec: AudioCodec | undefined): string | undefined =>
  codec === undefined ? undefined : AUDIO_CODECS[codec];

export function audioLabel(audio: AudioFacts | undefined): string | undefined {
  const parts = [audioCodecLabel(audio?.codec), channelLabel(audio?.channels)].filter(Boolean);
  return parts.length ? parts.join(" ") : undefined;
}

export function sourceFactsLine(input: {
  size: number;
  video?: VideoFacts;
  audio?: AudioFacts;
}): string {
  return [
    formatSize(input.size),
    videoCodecLabel(input.video?.codec),
    rangeLabel(input.video?.range),
    audioLabel(input.audio),
  ].filter(Boolean).join(" · ");
}

export function limitedLanguageCodes(languages: readonly string[], limit = 6): string | undefined {
  const codes = [...new Set(languages.flatMap((language) => {
    const code = language.trim().toUpperCase();
    return code ? [code] : [];
  }))];
  if (!codes.length) return undefined;
  const shown = codes.slice(0, limit).join(", ");
  return codes.length > limit ? `${shown} +${codes.length - limit}` : shown;
}

export function sourceLanguagesLine(
  audioLanguages: readonly string[],
  subtitleLanguages: readonly string[],
  subtitlesLabel: string,
  limit = 6,
): string | undefined {
  const audio = limitedLanguageCodes(audioLanguages, limit);
  const subtitles = limitedLanguageCodes(subtitleLanguages, limit);
  return [
    audio,
    subtitles === undefined ? undefined : `${subtitlesLabel}: ${subtitles}`,
  ].filter(Boolean).join(" · ") || undefined;
}

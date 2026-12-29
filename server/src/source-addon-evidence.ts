import { createHash } from "node:crypto";
import { normalizeLanguage } from "./language.js";
import type { MediaInfo, Track } from "./probe.js";
import { streamLanguages, streamSize } from "./ranking.js";
import type { SourceEvidenceCandidateV1, SourceFact } from "./source-evidence.js";
import type { ReleaseKind, VideoCodec, VideoRange } from "./source-policy.js";
import type { VideoFacts } from "./api-types.js";
import type { StreamItem, SubtitleItem } from "./types.js";
import { videoResolutionClass } from "./video-resolution.js";

export interface ListedAddonSourceEvidenceInput {
  readonly providerKey: string;
  readonly stream: StreamItem;
  readonly providerResponseIndex: number;
  readonly available: boolean;
  readonly titleLanguage?: string;
  readonly externalSubtitles?: readonly SubtitleItem[];
  readonly debridReady?: (infoHash: string) => boolean;
}

type SourceIdentity =
  | { readonly kind: "http"; readonly url: string }
  | { readonly kind: "torrent"; readonly infoHash: string; readonly fileIdx?: number };

const unknown = <T>(): SourceFact<T> => ({ evidence: "unknown" });

const listedLanguages = (
  values: readonly unknown[],
): SourceFact<readonly string[]> => {
  const languages = [...new Set(values.flatMap((value) => {
    if (typeof value !== "string") return [];
    const language = normalizeLanguage(value);
    return language ? [language] : [];
  }))];
  return languages.length ? { evidence: "listed", value: languages } : unknown();
};

const directHttpUrl = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
};

const sourceIdentity = (stream: StreamItem): SourceIdentity | undefined => {
  if (typeof stream.url === "string" && stream.url.trim() !== "") {
    const url = directHttpUrl(stream.url);
    return url === undefined ? undefined : { kind: "http", url };
  }

  if (typeof stream.infoHash !== "string" || stream.infoHash.trim() === "") return undefined;
  if (stream.fileIdx !== undefined
    && (typeof stream.fileIdx !== "number" || !Number.isSafeInteger(stream.fileIdx) || stream.fileIdx < 0)) {
    return undefined;
  }
  return {
    kind: "torrent",
    infoHash: stream.infoHash,
    ...(stream.fileIdx === undefined ? {} : { fileIdx: stream.fileIdx }),
  };
};

const sourceId = (providerKey: string, identity: SourceIdentity): string =>
  createHash("sha256")
    .update(JSON.stringify([
      providerKey,
      identity.kind,
      identity.kind === "http" ? identity.url : identity.infoHash,
      identity.kind === "torrent" ? identity.fileIdx ?? null : null,
    ]), "utf8")
    .digest("hex");

const subtitleLanguages = (
  stream: StreamItem,
  externalSubtitles: readonly SubtitleItem[],
): SourceFact<readonly string[]> => {
  const languages = (subtitles: unknown): unknown[] => Array.isArray(subtitles)
    ? subtitles.map((subtitle) => subtitle && typeof subtitle === "object"
      ? (subtitle as Record<string, unknown>).lang
      : undefined)
    : [];
  return listedLanguages([
    ...languages(stream.subtitles),
    ...languages(externalSubtitles),
  ]);
};

export const listedAudioLanguages = (
  stream: StreamItem,
  titleLanguage: string | undefined,
): SourceFact<readonly string[]> => {
  try {
    return listedLanguages(streamLanguages(stream, titleLanguage));
  } catch {
    return unknown();
  }
};

const addonStreamSize = (stream: StreamItem): number | undefined => {
  try {
    return streamSize(stream);
  } catch {
    return undefined;
  }
};

const continuationKey = (parts: unknown): string =>
  createHash("sha256")
    .update(JSON.stringify(["addon-source-continuation-v1", parts]), "utf8")
    .digest("hex");

const optionalString = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const validVideoSize = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

export function heightFromListing(stream: StreamItem): number | undefined {
  const text = [
    stream.name,
    stream.title,
    stream.description,
    stream.behaviorHints?.filename,
  ].filter((value): value is string => typeof value === "string").join(" ");
  const matches = [
    /(?:\b2160p\b|\b4k\b|\buhd\b)/i.test(text) ? 2160 : undefined,
    /\b1440p\b/i.test(text) ? 1440 : undefined,
    /(?:\b1080p\b|\bfhd\b)/i.test(text) ? 1080 : undefined,
    /(?:\b720p\b|(?<![\w-])HD(?![\w-]))/i.test(text) ? 720 : undefined,
    /\b576p\b/i.test(text) ? 576 : undefined,
    /(?:\b480p\b|(?<![\w-])SD(?![\w-]))/i.test(text) ? 480 : undefined,
    /\b360p\b/i.test(text) ? 360 : undefined,
  ].filter((value): value is number => value !== undefined);
  return matches.length ? Math.max(...matches) : undefined;
}

const listingReleaseKind = (text: string): ReleaseKind | undefined => {
  // Short tags count only in capitals: "Cam" or "ts" in a title is a word, not a release.
  if (/\b(?:HDCAM|CAMRIP)\b/i.test(text) || /\bCAM\b/.test(text)) return "cam";
  if (/\b(?:HDTS|TELESYNC|TELECINE)\b/i.test(text) || /\b(?:TS|TC)\b/.test(text)) return "telesync";
  if (/\b(?:SCREENER|DVDSCR)\b/i.test(text) || /\bSCR\b/.test(text)) return "screener";
  return undefined;
};

const VIDEO_CODEC_TOKENS = [
  ["hevc", ["x265", "h265", "hevc"]],
  ["av1", ["av1"]],
  ["h264", ["x264", "h264", "avc"]],
] as const satisfies readonly (readonly [VideoCodec, readonly string[]])[];

const VIDEO_RANGE_TOKENS = [
  ["dolbyVision", ["DV", "DoVi", "Dolby Vision"]],
  ["hdr", ["HDR", "HDR10", "HDR10+", "HLG"]],
] as const satisfies readonly (readonly [VideoRange, readonly string[]])[];

const escapeToken = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const hasListingToken = (text: string, token: string): boolean =>
  new RegExp(`(?<![\\p{L}\\p{N}_])${escapeToken(token)}(?![\\p{L}\\p{N}_])`, "iu").test(text);

const listingText = (stream: StreamItem): string => [
  stream.name,
  stream.title,
  stream.description,
  stream.behaviorHints?.filename,
].filter((value): value is string => typeof value === "string").join(" ");

export function videoCodecFromListing(stream: StreamItem): SourceFact<VideoCodec | "other" | null> {
  const text = listingText(stream);
  for (const [codec, tokens] of VIDEO_CODEC_TOKENS) {
    if (tokens.some((token) => hasListingToken(text, token))) {
      return { evidence: "listed", value: codec };
    }
  }
  return unknown();
}

// Dolby Vision and HDR exist only on HEVC or AV1 at 720p and above. Some addons read the "DV" of
// "DVDRip" or "DVB" as Dolby Vision, so a listed range is not believed where the same listing rules
// it out.
const listedRangeImpossible = (stream: StreamItem, text: string): boolean => {
  if (["xvid", "divx"].some((token) => hasListingToken(text, token))) return true;
  const codec = videoCodecFromListing(stream);
  if (codec.evidence === "listed" && codec.value === "h264") return true;
  const height = heightFromListing(stream);
  return height !== undefined && height < 720;
};

export function videoRangeFromListing(stream: StreamItem): SourceFact<VideoRange> {
  const text = listingText(stream);
  if (listedRangeImpossible(stream, text)) return unknown();
  for (const [range, tokens] of VIDEO_RANGE_TOKENS) {
    if (tokens.some((token) => hasListingToken(text, token))) {
      return { evidence: "listed", value: range };
    }
  }
  return unknown();
}

/** What an online-only source says of its picture. It has no address or hash, so it is no candidate
 *  for the rules or a download; a viewer choosing what to play still wants to know. */
export function onlineVideoFacts(stream: StreamItem): VideoFacts | undefined {
  if (!stream.onlineSource) return undefined;
  const heightPixels = heightFromListing(stream);
  const codec = videoCodecFromListing(stream);
  const range = videoRangeFromListing(stream);
  const facts: VideoFacts = {
    ...(heightPixels === undefined ? {} : { heightPixels }),
    ...(codec.evidence === "unknown" || codec.value === null || codec.value === "other" ? {} : { codec: codec.value }),
    ...(range.evidence === "unknown" || range.value === "sdr" ? {} : { range: range.value }),
  };
  return Object.keys(facts).length ? facts : undefined;
}

export function releaseKindFromListing(stream: StreamItem): SourceFact<ReleaseKind | null> {
  const kind = listingReleaseKind(listingText(stream));
  return kind === undefined
    ? { evidence: "listed", value: null }
    : { evidence: "listed", value: kind };
}

export function inspectedVideoFacts(video: MediaInfo["video"]): {
  videoCodec: SourceFact<VideoCodec | "other" | null>;
  videoRange: SourceFact<VideoRange>;
} {
  const codec = video?.codec.trim().toLowerCase();
  const videoCodec: SourceFact<VideoCodec | "other" | null> = codec === undefined || codec === ""
    ? unknown()
    : codec === "hevc" || codec === "h265" ? { evidence: "inspected", value: "hevc" }
      : codec === "av1" ? { evidence: "inspected", value: "av1" }
        : codec === "h264" || codec === "avc" ? { evidence: "inspected", value: "h264" }
          : { evidence: "inspected", value: "other" };
  const codecTag = video?.codecTag?.trim().toLowerCase();
  const dolbyVision = video?.dolbyVision === true
    || video?.dolbyVisionProfile !== undefined
    || video?.dolbyVisionEnhancementLayer === true
    || codecTag === "dvhe"
    || codecTag === "dvh1";
  const transfer = video?.transfer?.trim().toLowerCase();
  const videoRange: SourceFact<VideoRange> = dolbyVision
    ? { evidence: "inspected", value: "dolbyVision" }
    : transfer === "smpte2084" || transfer === "arib-std-b67"
      ? { evidence: "inspected", value: "hdr" }
      : unknown();
  return { videoCodec, videoRange };
}

const urlOnlyListingFacts = (input: ListedAddonSourceEvidenceInput): unknown => {
  const stream = input.stream;
  const behaviorHints = stream.behaviorHints;
  return {
    providerResponseIndex: input.providerResponseIndex,
    available: input.available,
    name: optionalString(stream.name),
    title: optionalString(stream.title),
    description: optionalString(stream.description),
    behaviorHints: behaviorHints === undefined ? undefined : {
      notWebReady: typeof behaviorHints.notWebReady === "boolean" ? behaviorHints.notWebReady : undefined,
      videoSize: validVideoSize(behaviorHints.videoSize),
      bingeGroup: optionalString(behaviorHints.bingeGroup),
    },
  };
};

const addonContinuationIdentity = (
  input: ListedAddonSourceEvidenceInput,
  identity: SourceIdentity,
  facts: SourceEvidenceCandidateV1["facts"],
  hints: SourceEvidenceCandidateV1["hints"],
): NonNullable<SourceEvidenceCandidateV1["continuationIdentity"]> => {
  if (identity.kind === "torrent") {
    return {
      key: continuationKey({
        providerKey: input.providerKey,
        kind: "torrent",
        infoHash: identity.infoHash.trim().toLowerCase(),
        fileIdx: identity.fileIdx ?? null,
      }),
      reusableRejection: true,
    };
  }

  const filename = input.stream.behaviorHints?.filename;
  if (typeof filename === "string" && filename.trim() !== "") {
    return {
      key: continuationKey({
        providerKey: input.providerKey,
        kind: "http-filename",
        filename,
        videoSize: validVideoSize(input.stream.behaviorHints?.videoSize) ?? null,
        name: optionalString(input.stream.name) ?? null,
      }),
      reusableRejection: true,
    };
  }

  return {
    key: continuationKey({
      providerKey: input.providerKey,
      kind: "http-position",
      listing: urlOnlyListingFacts(input),
      facts,
      hints,
    }),
    reusableRejection: false,
  };
};

export function listedAddonSourceEvidence(
  input: ListedAddonSourceEvidenceInput,
): SourceEvidenceCandidateV1 | undefined {
  if (typeof input.providerKey !== "string" || input.providerKey.length === 0
    || typeof input.available !== "boolean"
    || !Number.isSafeInteger(input.providerResponseIndex) || input.providerResponseIndex < 0) {
    return undefined;
  }

  const identity = sourceIdentity(input.stream);
  if (!identity) return undefined;

  const titleLanguage = typeof input.titleLanguage === "string"
    ? normalizeLanguage(input.titleLanguage)
    : undefined;
  const audioLanguages = listedAudioLanguages(input.stream, identity.kind === "torrent" ? undefined : titleLanguage);
  const bytes = addonStreamSize(input.stream);
  const heightPixels = heightFromListing(input.stream);
  const hints = bytes !== undefined && Number.isFinite(bytes) && bytes >= 0
    ? { bytes, ...(heightPixels === undefined ? {} : { heightPixels }) }
    : heightPixels === undefined ? undefined : { heightPixels };
  const facts: SourceEvidenceCandidateV1["facts"] = {
    audio: {
      listed: audioLanguages,
      tracks: unknown(),
    },
    embeddedSubtitles: unknown(),
    externalSubtitles: subtitleLanguages(input.stream, input.externalSubtitles ?? []),
    bytes: unknown(),
    durationSeconds: unknown(),
    debridReady: identity.kind === "torrent" && input.debridReady?.(identity.infoHash)
      ? { evidence: "listed", value: true }
      : unknown(),
    heightPixels: heightPixels === undefined
      ? unknown()
      : { evidence: "listed", value: heightPixels },
    releaseKind: releaseKindFromListing(input.stream),
    sampleOrTrailer: unknown(),
    videoCodec: videoCodecFromListing(input.stream),
    videoRange: videoRangeFromListing(input.stream),
  };

  return {
    sourceId: sourceId(input.providerKey, identity),
    continuationIdentity: addonContinuationIdentity(input, identity, facts, hints),
    providerKey: input.providerKey,
    providerClass: "addon",
    sourceKind: identity.kind,
    capabilities: ["downloadToLibrary", "downloadToDevice"],
    providerResponseIndex: input.providerResponseIndex,
    available: input.available,
    facts,
    ...(hints === undefined ? {} : { hints }),
  };
}

const inspectedNumber = (value: unknown): SourceFact<number> =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? { evidence: "inspected", value }
    : unknown();

const copiedListedLanguages = (
  fact: SourceFact<readonly string[]>,
): SourceFact<readonly string[]> =>
  fact.evidence === "unknown"
    ? unknown()
    : { evidence: fact.evidence, value: [...fact.value] };

const copiedTrackLanguages = (
  fact: SourceFact<readonly (string | undefined)[]>,
): SourceFact<readonly (string | undefined)[]> =>
  fact.evidence === "unknown"
    ? unknown()
    : { evidence: fact.evidence, value: [...fact.value] };

const inspectedTracks = (tracks: readonly Track[]): readonly (string | undefined)[] =>
  tracks.map((track) => {
    const language = track && typeof track === "object"
      ? (track as unknown as Record<string, unknown>).language
      : undefined;
    return typeof language === "string" ? normalizeLanguage(language) : undefined;
  });

export function inspectedAddonSourceEvidence(
  candidate: SourceEvidenceCandidateV1,
  info: MediaInfo,
): SourceEvidenceCandidateV1 {
  const audioTracks = Array.isArray(info.audioTracks) ? info.audioTracks : [];
  const subtitleTracks = Array.isArray(info.subtitleTracks) ? info.subtitleTracks : [];
  const tracks = inspectedTracks(audioTracks);

  return {
    ...candidate,
    capabilities: [...candidate.capabilities],
    available: candidate.available && info.video != null
      && audioTracks.some((track) => track != null && typeof track === "object"),
    facts: {
      ...candidate.facts,
      audio: {
        listed: copiedListedLanguages(candidate.facts.audio.listed),
        tracks: { evidence: "inspected", value: tracks },
      },
      embeddedSubtitles: { evidence: "inspected", value: inspectedTracks(subtitleTracks) },
      externalSubtitles: copiedTrackLanguages(candidate.facts.externalSubtitles),
      bytes: unknown(),
      durationSeconds: inspectedNumber(info.duration),
      heightPixels: inspectedNumber(videoResolutionClass(info.video?.width, info.video?.height)),
      releaseKind: candidate.facts.releaseKind,
      sampleOrTrailer: info.excerpt ? { evidence: "inspected", value: true } : unknown(),
      ...inspectedVideoFacts(info.video),
    },
    ...(candidate.hints === undefined ? {} : { hints: { ...candidate.hints } }),
    ...(candidate.continuationIdentity === undefined
      ? {}
      : { continuationIdentity: { ...candidate.continuationIdentity } }),
  };
}

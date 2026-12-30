import { t } from "./i18n";
import { languageCode } from "./languages";
import type { OnlineDevice, OnlineDrm, OnlineProtocol, OnlineVariant, Stream, Track } from "./types";

const PROBES: Record<OnlineDrm, { system: string; initDataTypes: string[] }> = {
  widevine: { system: "com.widevine.alpha", initDataTypes: ["cenc"] },
  fairplay: { system: "com.apple.fps", initDataTypes: ["cenc", "sinf", "skd"] },
};

async function detect(): Promise<OnlineDrm[]> {
  // Missing on a page that is neither HTTPS nor localhost.
  if (typeof navigator === "undefined" || typeof navigator.requestMediaKeySystemAccess !== "function") return [];
  const found = await Promise.all((Object.keys(PROBES) as OnlineDrm[]).map(async (drm) => {
    const { system, initDataTypes } = PROBES[drm];
    try {
      await navigator.requestMediaKeySystemAccess(system, [{ initDataTypes, videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }] }]);
      return [drm];
    } catch { return []; }
  }));
  return found.flat();
}

let detected: Promise<OnlineDrm[]> | undefined;
/** The protections this browser can play, asked for once a page. */
export const browserDrm = (): Promise<OnlineDrm[]> => detected ??= detect();
export const forgetBrowserDrm = (): void => { detected = undefined; };

/**
 * What this browser can show under a protection. FairPlay always has its keys in Apple's hardware, so only
 * the picture is asked about. A browser's Widevine keeps them in software, and a service refuses that one
 * the better picture: nothing is said, and the addon sends what will play.
 */
export async function browserDevice(drm: OnlineDrm): Promise<OnlineDevice | undefined> {
  if (drm !== "fairplay") return undefined;
  const { system, initDataTypes } = PROBES.fairplay;
  const hevc = await navigator.requestMediaKeySystemAccess(system, [{ initDataTypes, videoCapabilities: [{ contentType: 'video/mp4; codecs="hvc1.2.4.L153.B0"' }] }])
    .then(() => true, () => false);
  if (!hevc) return { secure: true };
  const hdr = typeof globalThis.matchMedia === "function" && globalThis.matchMedia("(dynamic-range: high)").matches;
  return { secure: true, hevc: true, ...(hdr ? { hdr: ["hdr10"] } : {}) };
}

const defaultProtocol: Record<OnlineDrm, OnlineProtocol> = { widevine: "dash", fairplay: "hls" };

/** The exact protection and protocol pairs an addon offered. Old handles carry only a protection. */
export const variantsFor = (stream: Stream): OnlineVariant[] => stream.online?.variants?.length
  ? stream.online.variants
  : (stream.online?.drm ?? ["widevine"]).map((drm) => ({ drm, protocol: defaultProtocol[drm] }));

/** The first offered pair this browser can play. */
export const variantFor = (stream: Stream, supported: readonly OnlineDrm[]): OnlineVariant | undefined =>
  variantsFor(stream).find(({ drm }) => supported.includes(drm));

/** The protection a source is played under here, or nothing when this browser has none it comes in. */
export const drmFor = (stream: Stream, supported: readonly OnlineDrm[]): OnlineDrm | undefined =>
  variantFor(stream, supported)?.drm;

/** It lives at the service: there is no file anybody could copy. */
const NOTHING_TO_COPY = { rename: false, move: false, delete: false, identify: false, writeArtwork: false, downloadToLibrary: false, downloadToDevice: false };

/** Listed online sources, turned into ones to pick where this browser can play them. The server
 *  leaves the handle out while playing them is switched off, and then nothing changes here. */
export async function offerOnline(streams: Stream[]): Promise<Stream[]> {
  if (!streams.some((stream) => stream.online)) return streams;
  const supported = await browserDrm();
  return streams.map((stream) => stream.online?.kind === "online-drm" && variantFor(stream, supported)
    ? { ...stream, kind: "online", playable: true, capabilities: NOTHING_TO_COPY } : stream);
}

/** Chrome and Edge hide their Widevine from a page opened over plain HTTP. Safari and Firefox hide
 *  nothing, so there the source simply comes in a protection the browser does not have. */
const httpsWouldHelp = (stream: Stream): boolean => globalThis.isSecureContext === false
  && typeof globalThis.navigator?.requestMediaKeySystemAccess !== "function"
  && variantsFor(stream).some(({ drm }) => drm === "widevine");

/** Why an online source is not on offer here. Without its handle the server has playing them
 *  switched off, and saying nothing reads as the addon having no source. */
export const onlineRefusal = (stream: Stream): string | undefined => {
  if (stream.kind !== "unsupported" || !(stream.online || stream.onlineOnly)) return undefined;
  if (!stream.online) return t("sources.onlineOff", { setting: t("settings.protectedPlayback") });
  return t(httpsWouldHelp(stream) ? "sources.onlineNeedsHttps" : "sources.onlineNoProtection");
};

/** Where a track picked by hand is now: a new playback may list the same ones in another order. */
export function sameTrack(tracks: readonly Track[], wanted: Track): number | undefined {
  const alike = (track: Track) => track.language === wanted.language && Boolean(track.forced) === Boolean(wanted.forced);
  const found = tracks.find((track) => alike(track) && track.title === wanted.title && track.channels === wanted.channels) ?? tracks.find(alike);
  return found && tracks.indexOf(found);
}

export interface OnlineChoice { audioTrack: number; subtitleTrack: number | null }

/** The tracks an online film starts with, by the rules the server has for a file it has read:
 *  the viewer's language, and subtitles only for dialogue they do not follow. A language the
 *  film has no subtitles in is left to the addons. */
export function pickOnlineTracks(audio: readonly Track[], active: number, subtitles: readonly Track[], wanted: {
  audio?: string; secondAudio?: string; understood?: string; subtitles?: string | null; secondSubtitles?: string; addonLanguages?: readonly string[];
}): OnlineChoice {
  const code = (value: string | null | undefined) => languageCode(value ?? undefined);
  const heard = [code(wanted.audio), wanted.secondAudio === "none" ? "" : code(wanted.secondAudio)]
    .find((language) => language && audio.some((track) => code(track.language) === language));
  const audioTrack = heard && code(audio[active]?.language) !== heard ? audio.findIndex((track) => code(track.language) === heard) : active;
  if (wanted.subtitles === null) return { audioTrack, subtitleTrack: null };
  const inLanguage = (language: string, forced: boolean) =>
    language ? subtitles.find((track) => code(track.language) === language && Boolean(track.forced) === forced)?.index : undefined;
  const first = code(wanted.subtitles), second = wanted.secondSubtitles === "none" ? "" : code(wanted.secondSubtitles);
  if (audio[audioTrack]?.said || wanted.understood && code(audio[audioTrack]?.language) === code(wanted.understood)) {
    return { audioTrack, subtitleTrack: inLanguage(first, true) ?? null };
  }
  for (const language of [first, second]) {
    const full = inLanguage(language, false);
    if (full !== undefined) return { audioTrack, subtitleTrack: full };
    if (language && wanted.addonLanguages?.some((item) => code(item) === language)) return { audioTrack, subtitleTrack: null };
  }
  return { audioTrack, subtitleTrack: inLanguage(first, true) ?? inLanguage(second, true) ?? null };
}

import { languageCode } from "./languages";
import { TextTrackCues, type TimedText } from "./text-track-cues";
import type { OnlineAccess, Track } from "./types";

type ShakaModule = (typeof import("shaka-player/dist/shaka-player.compiled.js"))["default"];
type ShakaPlayer = InstanceType<ShakaModule["Player"]>;
type AudioTrack = ReturnType<ShakaPlayer["getAudioTracks"]>[number];
type TextTrackInfo = ReturnType<ShakaPlayer["getTextTracks"]>[number];

/** What went wrong, for the player to put in words. Holds no address and no token. */
export interface ProtectedFailure {
  /** `network`: pieces do not arrive; `license`: no licence came; `media`: the browser cannot play it. */
  kind: "network" | "license" | "media";
  code: number;
  /** The server's own answer, when it was the server that refused. */
  messageKey?: string;
}

export interface ProtectedTracks { audio: Track[]; audioTrack: number; subtitles: Track[] }

export interface ProtectedPlayer {
  /** The one text track of the element that carries this film's subtitles. */
  readonly textTrack: TextTrack;
  tracks(): ProtectedTracks;
  selectAudio(index: number): void;
  selectSubtitle(index: number | null): void;
  setSubtitleDelay(seconds: number): void;
  destroy(): Promise<void>;
}

// Shaka is larger than the rest of the player, so it is fetched for a protected film only.
let loading: Promise<ShakaModule> | undefined;
export function loadShaka(): Promise<ShakaModule> {
  loading ??= import("shaka-player/dist/shaka-player.compiled.js").then(
    ({ default: shaka }) => { shaka.polyfill.installAll(); return shaka; },
  ).catch((error: unknown) => { loading = undefined; throw error; });
  return loading;
}

const LICENSE_FAILED = 6007;
const BAD_HTTP_STATUS = 1001;
const VIDEO_ERROR = 3016;
/** `MediaError.MEDIA_ERR_DECODE` */
const DECODE_FAILED = 3;

/** The key a FairPlay request is for, read out of the `tenc` box Safari was given; `undefined` for
 *  the `skd://` names of HLS, which say it themselves. */
export function keyIdOf(initDataType: string | null, initData: Uint8Array | null): string | undefined {
  if (initDataType !== "sinf" || !initData?.byteLength) return undefined;
  try {
    const { sinf } = JSON.parse(new TextDecoder().decode(initData)) as { sinf: string[] };
    const keys = new Set(sinf.map((one) => {
      const box = atob(one);
      // After the name: version and flags (4), reserved and pattern (2), protected (1), vector size (1).
      const at = box.indexOf("tenc") + 12;
      if (at < 12 || box.length < at + 16) return undefined;
      return Array.from(box.slice(at, at + 16), (char) => char.charCodeAt(0).toString(16).padStart(2, "0")).join("");
    }));
    // One licence is for one key; with two there is no telling which.
    return keys.size === 1 ? [...keys][0] : undefined;
  } catch { return undefined; }
}

interface ShakaError { severity?: number; category?: number; code?: number; data?: unknown[] }

/** The key of the message the server refused with, read out of the answer Shaka kept. */
function refusalOf(error: ShakaError | undefined): string | undefined {
  if (error?.code === LICENSE_FAILED) return refusalOf(error.data?.[0] as ShakaError | undefined);
  if (error?.code !== BAD_HTTP_STATUS) return undefined;
  try {
    const key = (JSON.parse(String(error.data?.[2])) as { messageKey?: unknown }).messageKey;
    return typeof key === "string" ? key : undefined;
  } catch { return undefined; }
}

/** Safari plays the lists by itself and says of lost pieces and of a dead server only that the
 *  element failed; of a load that never finished Shaka says nothing at all. */
const elementGaveUp = ({ code = 0, data }: ShakaError) => code === 0 || (code === VIDEO_ERROR && data?.[0] !== DECODE_FAILED);

export function failureOf(error: unknown, native = false): ProtectedFailure {
  const { category, code = 0 } = (error ?? {}) as ShakaError;
  const kind = code === LICENSE_FAILED ? "license" : category === 1 || (native && elementGaveUp((error ?? {}) as ShakaError)) ? "network" : "media";
  const messageKey = refusalOf(error as ShakaError);
  return { kind, code, ...(messageKey ? { messageKey } : {}) };
}

const language = (value: string | null | undefined) => value && value !== "und" ? languageCode(value) : undefined;

const CODEC_NAMES: [string, string][] = [["mp4a", "aac"], ["ec-3", "eac3"], ["ac-3", "ac3"]];
/** A codec as the server names it for a file; Safari names none. */
const codecName = (value: string | null | undefined) =>
  CODEC_NAMES.find(([prefix]) => value?.startsWith(prefix))?.[1] ?? value ?? "";

/** One entry for each sound a viewer can tell apart: the same speech in two codecs is one. */
function soundsOf(tracks: readonly AudioTrack[]): { shown: AudioTrack; members: AudioTrack[] }[] {
  const sounds = new Map<string, { shown: AudioTrack; members: AudioTrack[] }>();
  for (const track of tracks) {
    const key = JSON.stringify([track.language, track.label, track.channelsCount, track.spatialAudio, track.accessibilityPurpose, track.roles]);
    const known = sounds.get(key);
    if (!known) sounds.set(key, { shown: track, members: [track] });
    else { known.members.push(track); if (track.active) known.shown = track; }
  }
  return [...sounds.values()];
}

/** The subtitles inside a film Safari plays by itself. Shaka would count the player's own tracks
 *  and an addon's among them, so they are told apart and read here. */
class NativeSubtitles {
  private chosen: TextTrack | undefined;
  private readonly listed = () => this.changed();
  /** Shaka keeps the first track switched on that it finds and switches the others off. */
  private readonly keep = () => { if (this.chosen?.mode === "disabled") this.chosen.mode = "hidden"; };
  private readonly read = () => {
    this.cues.append((Array.from(this.chosen?.cues ?? []) as VTTCue[]).map((cue) => ({
      startTime: cue.startTime, endTime: cue.endTime,
      payload: typeof cue.getCueAsHTML === "function" ? cue.getCueAsHTML().textContent ?? "" : cue.text,
    })));
  };

  constructor(private readonly video: HTMLVideoElement, private readonly cues: TextTrackCues, private readonly changed: () => void) {
    video.textTracks.addEventListener("addtrack", this.listed);
    video.textTracks.addEventListener("removetrack", this.listed);
    video.textTracks.addEventListener("change", this.keep);
  }

  list(): TextTrack[] {
    const added = new Set<TextTrack>([this.cues.track, ...Array.from(this.video.querySelectorAll("track"), (element) => element.track)]);
    return Array.from(this.video.textTracks).filter((track) => !added.has(track) && track.kind !== "metadata" && track.kind !== "chapters");
  }

  select(track: TextTrack | undefined): void {
    const last = this.chosen;
    this.chosen = track;
    if (last) { last.removeEventListener("cuechange", this.read); last.mode = "disabled"; }
    if (!track) return;
    track.mode = "hidden";
    track.addEventListener("cuechange", this.read);
    this.read();
  }

  destroy(): void {
    this.video.textTracks.removeEventListener("addtrack", this.listed);
    this.video.textTracks.removeEventListener("removetrack", this.listed);
    this.video.textTracks.removeEventListener("change", this.keep);
    this.select(undefined);
  }
}

/**
 * Plays an encrypted film on the element. Chrome and Firefox get it through Shaka's own buffer;
 * Safari reads the HLS lists itself, which is the way FairPlay works on every Apple device. It then
 * names the key as the list does, so a service that wants another name gets Shaka's buffer there too.
 * The element shows no controls and draws no subtitles of Shaka's: both stay the player's.
 */
export async function openProtected(video: HTMLVideoElement, access: OnlineAccess, options: {
  startAt: number;
  /** Safari has the film's address: on a phone nothing may load before the film is asked to play. */
  onSource?: () => void;
  onTracks: () => void; onFailure: (failure: ProtectedFailure) => void; signal: AbortSignal;
}): Promise<ProtectedPlayer> {
  const left = () => { if (options.signal.aborted) throw new DOMException("The player was closed.", "AbortError"); };
  // A film left while it opens may never finish any of the steps, and the next one waits for this.
  let leave = () => {};
  const closed = new Promise<never>((_, reject) => { leave = () => reject(new DOMException("The player was closed.", "AbortError")); });
  closed.catch(() => undefined);
  options.signal.addEventListener("abort", leave, { once: true });
  left();
  const shaka = await Promise.race([closed, loadShaka()]).catch((error: unknown) => {
    // Gone after an update of the server, or the connection dropped.
    if (!options.signal.aborted) options.onFailure({ kind: "network", code: 0 });
    throw error;
  });
  left();
  // An iPhone before iOS 17.1 has no buffer a page may fill, and Safari's own reading would name the key wrongly.
  if (access.keyName === "bare" && !("MediaSource" in globalThis) && !("ManagedMediaSource" in globalThis)) {
    options.onFailure({ kind: "media", code: 0 });
    throw new Error("This browser has no buffer for the film.");
  }
  const cues = new TextTrackCues(video);
  const reads = access.drm === "fairplay" && access.protocol === "hls" && access.keyName !== "bare";
  const native = reads
    ? new NativeSubtitles(video, cues, () => { if (!over) options.onTracks(); })
    : undefined;
  const player = new shaka.Player();
  let over = false;
  let failed = false;
  const fail = (error: unknown) => {
    if (over || failed) return;
    failed = true;
    options.onFailure(failureOf(error, Boolean(native)));
  };
  const destroy = async () => {
    if (over) return;
    over = true;
    native?.destroy();
    cues.clear();
    await player.destroy();
  };
  const system = access.drm === "fairplay" ? "com.apple.fps" : "com.widevine.alpha";
  player.configure({
    drm: {
      servers: { [system]: access.licenseUrl },
      ...(access.certificateUrl ? { advanced: { [system]: { serverCertificateUri: access.certificateUrl } } } : {}),
      preferredKeySystems: access.drm === "fairplay" ? ["com.apple.fps"] : [],
    },
    streaming: { useNativeHlsForFairPlay: reads, bufferingGoal: 60, rebufferingGoal: 2 },
    // The player picks tracks by the viewer's own rules once they are known.
    accessibility: { handleForcedSubtitlesAutomatically: false },
    textDisplayFactory: () => ({
      configure: () => undefined,
      append: (items: TimedText[]) => { if (!native && !over) cues.append(items); },
      remove: (start: number, end: number) => { if (!native && !over) cues.remove(start, end); return true; },
      destroy: () => Promise.resolve(),
      isTextVisible: () => cues.visible,
      setTextVisibility: (on: boolean) => { if (!over) cues.visible = on; },
      setTextLanguage: () => undefined,
    }),
  });
  player.getNetworkingEngine()?.registerRequestFilter((type, request) => {
    if (type !== shaka.net.NetworkingEngine.RequestType.LICENSE) return;
    const key = keyIdOf(request.initDataType, request.initData);
    if (key) request.uris = request.uris.map((uri) => `${uri}${uri.includes("?") ? "&" : "?"}key=${key}`);
  });
  player.addEventListener("error", (event) => {
    const error = (event as Event & { detail?: ShakaError }).detail;
    if (error?.severity === shaka.util.Error.Severity.CRITICAL) fail(error);
  });
  for (const name of ["trackschanged", "adaptation", "variantchanged"]) player.addEventListener(name, () => { if (!over) options.onTracks(); });

  const sounds = () => soundsOf(player.getAudioTracks());
  const text = (): TextTrackInfo[] => native ? [] : player.getTextTracks();
  let selected: TextTrackInfo["id"] | TextTrack | null | undefined;
  const source = () => { if (!over && !options.signal.aborted) options.onSource?.(); };
  try {
    await Promise.race([closed, player.attach(video)]);
    left();
    if (native) video.addEventListener("loadstart", source, { once: true });
    await Promise.race([closed, player.load(access.manifestUrl, options.startAt || null, access.protocol === "hls" ? "application/x-mpegurl" : "application/dash+xml")]);
    left();
  } catch (error) {
    if (!options.signal.aborted) fail(error);
    // Shaka lets go of the element only after the step it is in, which may be the one that hangs.
    // Two engines on one element are worse than a wait, so the next film gets it early only then.
    await Promise.race([destroy().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 10_000))]);
    throw error;
  } finally {
    options.signal.removeEventListener("abort", leave);
    video.removeEventListener("loadstart", source);
  }
  return {
    textTrack: cues.track,
    tracks: () => {
      const spoken = sounds();
      return {
        audio: spoken.map(({ shown: track }, index) => ({
          index, codec: codecName(track.codecs), language: language(track.language), title: track.label ?? undefined,
          ...(track.channelsCount ? { channels: track.channelsCount } : {}), default: track.primary,
        })),
        audioTrack: Math.max(0, spoken.findIndex(({ shown }) => shown.active)),
        subtitles: native
          ? native.list().map((track, index) => ({
            index, codec: "", language: language(track.language), title: track.label || undefined, forced: (track.kind as string) === "forced",
          }))
          : text().map((track, index) => ({
            index, codec: "", language: language(track.language), title: track.label ?? undefined, forced: track.forced,
          })),
      };
    },
    selectAudio: (index) => {
      const all = sounds();
      const wanted = all[index];
      if (!wanted || wanted.shown.active) return;
      const codec = all.find(({ shown }) => shown.active)?.shown.codecs;
      player.selectAudioTrack(wanted.members.find((track) => track.codecs === codec) ?? wanted.shown);
    },
    selectSubtitle: (index) => {
      const own = index === null ? undefined : native?.list()[index];
      const track = index === null ? undefined : text()[index];
      const next = own ?? track?.id ?? null;
      if (next === selected) return;
      selected = next;
      cues.clear();
      if (native) native.select(own);
      else player.selectTextTrack(track ?? null);
    },
    setSubtitleDelay: (seconds) => cues.setDelay(seconds),
    destroy,
  };
}

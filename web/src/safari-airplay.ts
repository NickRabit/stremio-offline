import { isAppleMobile } from "./capabilities";
import { insideApp } from "./embedded";
import type { Capabilities, PlaybackSession } from "./types";

/** What WebKit adds to a film for AirPlay. */
export type AirPlayVideo = HTMLVideoElement & {
  webkitShowPlaybackTargetPicker?: () => void;
  webkitCurrentPlaybackTargetIsWireless?: boolean;
  audioTracks?: ArrayLike<{ enabled: boolean }>;
};

/** The start of a playback for a television also names the subtitles the stream has. */
export type TelevisionSession = PlaybackSession & {
  texts?: Array<{ id: string; label: string; language?: string }>;
  ordinaryPicture?: boolean;
  whole?: boolean;
};

const OWN_MACHINE = /^(localhost|.*\.localhost|127\..*|\[::1\])$/i;

/**
 * Whether this browser can send a film to a television. The television reads the film from the server by
 * itself, so an address only this computer knows is of no use to it.
 */
export function safariAirPlay(host = typeof window === "undefined" ? "" : window.location.hostname): boolean {
  return !insideApp() && typeof HTMLVideoElement !== "undefined"
    && typeof (HTMLVideoElement.prototype as AirPlayVideo).webkitShowPlaybackTargetPicker === "function"
    && !OWN_MACHINE.test(host);
}

/** An iPhone or iPad, where the television chosen in the list takes the sound of the whole device. */
export const onTouchApple = (): boolean => typeof navigator !== "undefined" && isAppleMobile(navigator.userAgent, navigator.maxTouchPoints);

/** What a television plays, whatever this browser can do itself. */
export const TELEVISION_CAPABILITIES: Partial<Capabilities> & Record<string, unknown> = {
  h264: true, hevc: true, hevc10: true, av1: false, aac: true, mp3: true, ac3: true, eac3: true,
  containers: ["mp4"], audioDecode: ["aac", "mp3", "ac3", "eac3"], audioPassthrough: [], subtitles: [], deepColor: ["hevc"],
  startsInside: true, surroundAac: true, airplay: true, wholeList: true,
};

/** The list of the picture alone, without the subtitles an HDR film may be refused with. */
export const withoutTexts = (url: string): string => url.replace(/\/texts\.m3u8(?=$|\?)/, "/index-0.m3u8");

/** Where the browser keeps the chosen subtitles. It may order them by itself, so their name comes first. */
export const textAt = (tracks: ArrayLike<{ label?: string }>, offers: Array<{ id: string; label: string }>, wanted: string | null): number => {
  const place = offers.findIndex(({ id }) => id === wanted);
  if (place < 0) return -1;
  const named = Array.from(tracks).findIndex(({ label }) => label === offers[place]!.label);
  return named < 0 ? place : named;
};

/** Counts how long a film that should play has stood at one place. */
export class Standing {
  private at: number | null = null;
  private since = 0;
  seconds(place: number, now: number): number {
    if (this.at === null || Math.abs(place - this.at) > 0.5) { this.at = place; this.since = now; }
    return (now - this.since) / 1000;
  }
  forget() { this.at = null; }
}

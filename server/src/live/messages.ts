import { AppError } from "../errors.js";
import { REMOTE_LIBRARY_ID } from "../media-server-types.js";
import { MEMBER_STATUSES, type MemberReport, type PartyCommand } from "./party.js";

/** What a device is asked to play: a name, never an address, a source id or a token. */
export type LiveTitle =
  | { kind: "title"; type: "movie" | "series"; id: string; season?: number; episode?: number }
  | { kind: "file"; path: string }
  | { kind: "remote"; libraryId: string; itemId: string };

export interface LivePlay {
  commandId: string;
  title: LiveTitle;
  source?: string;
  position?: number;
  audio?: string;
  subtitle?: string | null;
  replace?: true;
}

export type LiveAction =
  | { action: "pause" | "resume" | "next" | "stop" }
  | { action: "seek"; position: number }
  | { action: "skip"; seconds: number }
  | { action: "audio"; track: string }
  | { action: "subtitle"; track: string | null }
  | { action: "source"; source: string };
export type LiveCommand = { commandId: string; playId: string } & LiveAction;

export const LIVE_PHASES = ["opening", "choosing", "playing", "paused", "buffering", "ended", "failed"] as const;
export interface LiveTrack { id: string; label: string }
export interface LiveSource { id: string; label: string; detail?: string }
export interface LiveState {
  playId: string;
  phase: (typeof LIVE_PHASES)[number];
  title: string;
  poster?: string;
  position: number;
  duration: number;
  /** A seek is on its way and `position` is its target. */
  moving?: true;
  speed: number;
  next?: string;
  audio: LiveTrack[];
  audioTrack?: string;
  subtitles: LiveTrack[];
  subtitleTrack?: string | null;
  sources?: LiveSource[];
  source?: string;
  lastCommand?: string;
}

export const LIVE_RESULTS = ["here", "accepted", "busy", "refused"] as const;
export type LiveResult = (typeof LIVE_RESULTS)[number];
export interface LiveReply { id: string; result: LiveResult; state: LiveState | null }

const invalid = () => new AppError("The request is invalid.", "err.invalidRequest", 400);
const TOKEN = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_TRACKS = 100;
const MAX_SECONDS = 48 * 3600;

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
};
const text = (value: unknown, max: number): string => {
  if (typeof value !== "string" || !value || value.length > max || value.includes("\0")) throw invalid();
  return value;
};
const token = (value: unknown): string => {
  if (typeof value !== "string" || !TOKEN.test(value)) throw invalid();
  return value;
};
const number = (value: unknown, min: number, max: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) throw invalid();
  return value;
};
const whole = (value: unknown, max: number): number => {
  const read = number(value, 0, max);
  if (!Number.isInteger(read)) throw invalid();
  return read;
};
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T => {
  if (!allowed.includes(value as T)) throw invalid();
  return value as T;
};
const optional = <T>(value: unknown, read: (value: unknown) => T): T | undefined =>
  value === undefined || value === null ? undefined : read(value);
/** Only what was sent goes on, so an absent field stays absent in the message. */
const defined = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;

export function readTitle(value: unknown): LiveTitle {
  const body = record(value);
  switch (body.kind) {
    case "title": {
      const type = oneOf(body.type, ["movie", "series"] as const);
      const season = optional(body.season, (entry) => whole(entry, 100_000));
      const episode = optional(body.episode, (entry) => whole(entry, 100_000));
      if ((season === undefined) !== (episode === undefined)) throw invalid();
      return defined({ kind: "title", type, id: text(body.id, 300), season, episode });
    }
    case "file":
      return { kind: "file", path: text(body.path, 4096) };
    case "remote":
      if (typeof body.libraryId !== "string" || !REMOTE_LIBRARY_ID.test(body.libraryId)) throw invalid();
      return { kind: "remote", libraryId: body.libraryId, itemId: text(body.itemId, 300) };
    default:
      throw invalid();
  }
}

export function readPlay(value: unknown): LivePlay {
  const body = record(value);
  return defined({
    commandId: token(body.commandId),
    title: readTitle(body.title),
    source: optional(body.source, (entry) => text(entry, 200)),
    position: optional(body.position, (entry) => number(entry, 0, MAX_SECONDS)),
    audio: optional(body.audio, (entry) => text(entry, 40)),
    subtitle: body.subtitle === null ? null : optional(body.subtitle, (entry) => text(entry, 40)),
    replace: body.replace === true ? true : undefined,
  });
}

export function readCommand(value: unknown): LiveCommand {
  const body = record(value);
  const head = { commandId: token(body.commandId), playId: token(body.playId) };
  switch (body.action) {
    case "pause": case "resume": case "next": case "stop":
      return { ...head, action: body.action };
    case "seek":
      return { ...head, action: "seek", position: number(body.position, 0, MAX_SECONDS) };
    case "skip":
      return { ...head, action: "skip", seconds: number(body.seconds, -600, 600) };
    case "audio":
      return { ...head, action: "audio", track: text(body.track, 200) };
    case "subtitle":
      return { ...head, action: "subtitle", track: body.track === null ? null : text(body.track, 200) };
    case "source":
      return { ...head, action: "source", source: text(body.source, 200) };
    default:
      throw invalid();
  }
}

const tracks = (value: unknown): LiveTrack[] => {
  if (!Array.isArray(value)) throw invalid();
  return value.slice(0, MAX_TRACKS).map((entry) => {
    const track = record(entry);
    return { id: text(track.id, 200), label: text(track.label, 200) };
  });
};

const sources = (value: unknown): LiveSource[] => {
  if (!Array.isArray(value)) throw invalid();
  return value.slice(0, MAX_TRACKS).map((entry) => {
    const source = record(entry);
    return defined({ id: text(source.id, 200), label: text(source.label, 200), detail: optional(source.detail, (line) => text(line, 300)) });
  });
};

/** The poster travels between two devices of one account; only an ordinary image address passes. */
const poster = (value: unknown): string => {
  const read = text(value, 2048);
  if (!/^(\/(?!\/)|https?:\/\/)/i.test(read)) throw invalid();
  return read;
};

export function readState(value: unknown): LiveState | null {
  if (value === null || value === undefined) return null;
  const body = record(value);
  return defined({
    playId: token(body.playId),
    phase: oneOf(body.phase, LIVE_PHASES),
    title: typeof body.title === "string" ? body.title.slice(0, 300) : "",
    poster: optional(body.poster, poster),
    position: number(body.position, 0, MAX_SECONDS),
    duration: number(body.duration, 0, MAX_SECONDS),
    moving: body.moving === true ? true as const : undefined,
    speed: number(body.speed, 0.1, 8),
    next: optional(body.next, (entry) => text(entry, 300)),
    audio: tracks(body.audio),
    audioTrack: optional(body.audioTrack, (entry) => text(entry, 200)),
    subtitles: tracks(body.subtitles),
    subtitleTrack: body.subtitleTrack === null ? null : optional(body.subtitleTrack, (entry) => text(entry, 200)),
    sources: optional(body.sources, sources),
    source: optional(body.source, (entry) => text(entry, 200)),
    lastCommand: optional(body.lastCommand, token),
  });
}

export function readReply(value: unknown): LiveReply {
  const body = record(value);
  return { id: token(body.id), result: oneOf(body.result, LIVE_RESULTS), state: readState(body.state) };
}

export interface PartyStart { title: LiveTitle; source?: string; position: number }
export function readPartyStart(value: unknown): PartyStart {
  const body = record(value);
  return defined({
    title: readTitle(body.title),
    source: optional(body.source, (entry) => text(entry, 200)),
    position: optional(body.position, (entry) => number(entry, 0, MAX_SECONDS)) ?? 0,
  });
}

export type PartyRequest = PartyCommand | { action: "next"; revision: number };
export function readPartyCommand(value: unknown): PartyRequest {
  const body = record(value);
  switch (body.action) {
    case "pause": case "resume":
      return { action: body.action };
    case "next":
      return { action: "next", revision: whole(body.revision, Number.MAX_SAFE_INTEGER) };
    case "seek":
      return { action: "seek", revision: whole(body.revision, Number.MAX_SAFE_INTEGER), position: number(body.position, 0, MAX_SECONDS) };
    default:
      throw invalid();
  }
}

export function readPartyChange(value: unknown): { control?: "all" | "host"; revision?: number; start?: PartyStart } {
  const body = record(value);
  const read = defined({
    control: optional(body.control, (entry) => oneOf(entry, ["all", "host"] as const)),
    revision: optional(body.revision, (entry) => whole(entry, Number.MAX_SAFE_INTEGER)),
    start: body.title === undefined ? undefined : readPartyStart(body),
  });
  if (!read.control && !read.start) throw invalid();
  return read;
}

export function readMember(value: unknown): MemberReport {
  const body = record(value);
  return defined({
    revision: whole(body.revision, Number.MAX_SAFE_INTEGER),
    status: oneOf(body.status, MEMBER_STATUSES),
    duration: optional(body.duration, (entry) => number(entry, 0, MAX_SECONDS)),
    position: optional(body.position, (entry) => number(entry, 0, MAX_SECONDS)),
  });
}

export function readPartyInvite(value: unknown): { commandId: string; nonce: string; replace?: true } {
  const body = record(value);
  return defined({ commandId: token(body.commandId), nonce: token(body.nonce), replace: body.replace === true ? true as const : undefined });
}

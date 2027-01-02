import type express from "express";
import { once } from "node:events";
import { createReadStream } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { internalUrl } from "../internal-url.js";
import { acceptedEncodings } from "../static-assets.js";
import { streamTexts } from "../stream-texts.js";
import { ASS_TYPE, subtitleVtt } from "../subtitle-text.js";
import type { AirPlayAccess } from "../airplay-access.js";
import { INTERNAL_TOKEN } from "../auth.js";
import { AppError } from "../errors.js";
import { normalizeLanguage } from "../language.js";
import type { Viewer } from "../libraries.js";
import { sourcePace } from "../conversion-pace.js";
import { log } from "../logger.js";
import { failureCode, refusalCode } from "../media-failure.js";
import { patchedRange, SeekIndexPatches, type PatchedFile } from "../matroska-seek-index.js";
import { mp4Patches, mp4SourceKey, patchResponse } from "../mp4-layout.js";
import { mediaChildPath, mediaResources, openMediaUrl, ResourceError, safeSourceText, stableSourceKey, streamKind, type ResourceOwner } from "../media-resources.js";
import { isRemoteMediaStream } from "../media-server-reference.js";
import type { MediaServerPlaybackGuard } from "../media-server-playback.js";
import type { MediaServerSources } from "../media-server-sources.js";
import { isMediaServerError } from "../media-server-types.js";
import { contentOf } from "../revocation.js";
import { readMediaText, rewritePlaylist } from "../media-playlist.js";
import { clientCapabilities, webPlayerOnly, maxAudioChannels } from "../playback.js";
import type { PlaybackManager, PlaybackOptions } from "../playback.js";
import { requestIsAway } from "../home-network.js";
import type { RangeCache } from "../range-cache.js";
import { RangeNotSatisfiable, ReadAheadFull, Superseded, UnexpectedAnswer, type OpenRange, type ReadAheadBlock, type RemoteReadAhead } from "../remote-read-ahead.js";
import { redirectedHeaders, safeFetch, validateRemoteUrl } from "../security.js";
import { SharedReadHeld, SharedReadUnusable, SourceBusy, asAnswered, breakCounter, versionOf, type KeptStart, type SharedRead, type SharedReadAnswer, type SharedReader, type SharedRemoteReads } from "../shared-remote-read.js";
import { compatible, continues, identityOf, inherited, merged, parseContentRange, validated, type ContentRange, type SourceIdentity } from "../source-identity.js";
import { SourceLanding } from "../source-landing.js";
import type { StatsLog, TrafficMeta } from "../stats.js";
import { pieceBytes } from "../whole-film.js";
import type { UserPrefs } from "../store.js";
import type { StreamItem } from "../types.js";
import { asyncRoute, routeDisconnectSignal, type RouteContext } from "./context.js";
import { addonBaseUrl } from "./tv-addon.js";
import type { AddonPlaybacks } from "../addon-playback.js";
import type { UnderstoodSoundStore } from "../understood-sound.js";
import { SyncBusy, SyncSuperseded, type SubtitleSyncRunner, type SyncAnswer } from "../subtitle-sync-runner.js";
import { readSubtitleVtt, type SubtitleReadDeps } from "./catalog.js";
import { toHttpError } from "./media-servers.js";

const BESIDE_DEADLINE_MS = 25_000;

/** Inspection, the playback sessions and the media reader. */
export interface PlaybackDeps extends RouteContext {
  airplayAccess: AirPlayAccess;
  mediaSources: MediaServerSources;
  mediaServerGuard: MediaServerPlaybackGuard;
  airplayRequest(req: express.Request): ReturnType<AirPlayAccess["authorize"]>;
  answerHeaders(upstream: Response): Record<string, string>;
  countBytes(res: express.Response, meta: TrafficMeta, session?: string | (() => string | undefined)): void;
  /** Viewings of the TV addon, so a proxied addon source shows among running playback. */
  addonPlaybacks?: Pick<AddonPlaybacks, "attach">;
  httpSourceOf(req: express.Request): Promise<StreamItem>;
  internalMediaRequest(req: express.Request): boolean;
  libraryTarget(value: string, viewer: Viewer | undefined): Promise<string>;
  noteSourceQuiet(key: string): void;
  ownerOf(req: express.Request): ResourceOwner;
  playback: PlaybackManager;
  playbackMeta(stream: StreamItem): TrafficMeta;
  playbackOwners: Map<string, { owner: ResourceOwner; resourceId: string; sourceId?: string; soundKey?: string }>;
  playbackResponse: <T extends { id: string; url: string }>(value: T) => T;
  prefsOf(req?: express.Request): UserPrefs;
  quietSources: Map<string, number>;
  rangeCache: RangeCache;
  remoteReadAhead: RemoteReadAhead;
  sharedReads: SharedRemoteReads;
  safeInspection(info: Awaited<ReturnType<PlaybackManager["inspect"]>>, stream: StreamItem): {
    duration: number | undefined;
    video: { codec: string | undefined; width: number | undefined; height: number | undefined } | undefined;
    audioTracks: Array<{ title: string | undefined; language: string | undefined; codec: string | undefined }>;
    subtitleTracks: Array<{ title: string | undefined; language: string | undefined; codec: string | undefined }>;
  };
  sleep(ms: number): Promise<unknown>;
  sourceIsQuiet(key: string): boolean;
  stats: StatsLog;
  subtitleDelay(value: unknown): number;
  subtitleSync: SubtitleSyncRunner;
  understoodSounds: UnderstoodSoundStore;
  trackMedia(owner: ResourceOwner, res: express.Response, resourceId?: string): void;
  SOURCE_ATTEMPTS: number;
  SOURCE_RETRY_MS: number;
  SOURCE_RESUMES: number;
  SOURCE_HEADER_MS: number;
  SOURCE_SILENT_MS: number;
  SOURCE_QUIET_HEADER_MS: number;
}

const openTransfers = new Map<string, number>();
const MEDIA_READ_BUFFER = 1 << 20;
const gzipAsync = promisify(gzip);
/** `send` passes this stream option through, but Express's types omit it. */
type BufferedSendFileOptions = NonNullable<Parameters<express.Response["sendFile"]>[1]> & { highWaterMark: number };
/** How many bounded blocks one media-server read is served from before the rest of it is taken as
 *  one ordinary transfer: a probe's jump fits in them, a conversion reading the film does not. */
const READ_AHEAD_BLOCKS = 2;
/** A media-server read that starts this close to the end of the file is kept whole, its second
 *  block reaching to where it ends: that is where an MP4 keeps its index when it is not at the
 *  start, and WebKit reads it again, to the end, as soon as the film is played. */
const READ_AHEAD_TAIL = 8 * 1024 * 1024;
/** A read the blocks held when it came finds one of them gone. */
class BlocksGone extends Error {}
/** A read nobody asked for yet, or a pick-up asked at once, found the remembered address silent
 *  for its half of the header wait. */
class LandingSilent extends Error {}
/** WebKit asks for a film's parts from 64 KiB boundaries. */
const WEBKIT_ALIGN = 64 * 1024;
const READ_AHEAD_GRACE_MS = 50;
/** Tries at a host refusing connections, 250 ms apart and doubling: 3.75 s in all. */
const REFUSAL_ATTEMPTS = 5;
const REFUSAL_RETRY_MS = 250;
/** How a host that allows one connection turns a second one away. */
const BUSY_STATUSES = new Set([429, 503]);
/** A host that refused all of them is not asked in bursts again for a while: each read waits a
 *  moment first and asks once, so a player retrying at once is slowed rather than fed refusals. */
const REFUSING_MS = 5_000;
const REFUSING_HOLD_MS = 1_000;
/** Addon sources whose answer to a bounded read was not a plain file part: a playlist, or a host
 *  that ignores ranges. They keep the ordinary transfer. */
const unblockable = new Set<string>();
/** Sources that answered a read begun before the one asked for with less than it needed: they
 *  cap each answer, so a WebKit read is asked from exactly where it starts. */
const leadRefused = new Set<string>();
/** Sources that did not answer the bytes before a WebKit read on a connection of their own (see
 *  `readLeadBeside`): the lead stays inside the read for them. */
const leadAlone = new Set<string>();
/** Sources that did not follow on from the bytes a read kept (see `pinnedStart`): their reads
 *  are no longer started from kept bytes, so the head can match what they answer. */
const keptAlone = new Set<string>();
const noteKeptAlone = (key: string) => {
  if (keptAlone.size >= 1024) keptAlone.clear();
  keptAlone.add(key);
};
/** How long the read beside a WebKit read may take to answer (see `readLeadBeside`). */
const LEAD_BESIDE_HEADER_MS = 2_000;
const sourceLanding = new SourceLanding();
const PLAYLIST_TYPE = /mpegurl|dash\+xml/i;
const DOCUMENT_MEDIA_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/xml",
  "application/xml",
  "text/javascript",
  "application/javascript",
]);

/** Document types must not inherit this origin's privileges when opened as media. */
export function servedMediaType(upstream: string): string {
  const essence = upstream.split(";", 1)[0].trim().toLowerCase();
  if (DOCUMENT_MEDIA_TYPES.has(essence)) return "application/octet-stream";
  if (essence.endsWith("+xml") && essence !== "application/dash+xml") return "application/octet-stream";
  return upstream;
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const PLAYLIST_PREFIX = Buffer.from("#EXTM3U");

const playlistPrefixState = (data: Buffer): "playlist" | "other" | "partial" => {
  const bomLength = data.subarray(0, Math.min(data.length, UTF8_BOM.length)).equals(UTF8_BOM.subarray(0, Math.min(data.length, UTF8_BOM.length)))
    && data[0] === UTF8_BOM[0] ? Math.min(data.length, UTF8_BOM.length) : 0;
  if (data.length < UTF8_BOM.length && data.length > 0 && data[0] === UTF8_BOM[0]) return "partial";
  const payload = bomLength === UTF8_BOM.length ? data.subarray(UTF8_BOM.length) : data;
  const compared = Math.min(payload.length, PLAYLIST_PREFIX.length);
  if (!payload.subarray(0, compared).equals(PLAYLIST_PREFIX.subarray(0, compared))) return "other";
  return payload.length >= PLAYLIST_PREFIX.length ? "playlist" : "partial";
};

const prependBody = (prefix: Buffer, reader: ReadableStreamDefaultReader<Uint8Array>): ReadableStream<Uint8Array> => {
  let sent = false;
  return new ReadableStream({
    async pull(controller) {
      if (!sent) {
        sent = true;
        if (prefix.length) controller.enqueue(prefix);
        return;
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else if (value.length) controller.enqueue(value);
    },
    cancel(reason) { return reader.cancel(reason); },
  });
};

/** Reads only enough of the first body chunks to decide whether they spell the HLS signature.
 *  With `silentMs`, a source that sends nothing for that long fails the read (see SharedRead). */
const sniffPlaylist = async (body: ReadableStream<Uint8Array>, signal: AbortSignal, silentMs?: number) => {
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let silent: ReturnType<typeof setTimeout> | undefined;
  let stalled = false;
  const watch = () => {
    if (silentMs === undefined) return;
    if (silent) clearTimeout(silent);
    // Cancelled without waiting for it: a pending read wakes at once, whatever the source does.
    silent = setTimeout(() => { stalled = true; void reader.cancel(new Error("The source stopped sending.")).catch(() => undefined); }, silentMs);
    silent.unref?.();
  };
  const onAbort = () => { void reader.cancel(signal.reason).catch(() => undefined); };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    watch();
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (stalled) throw new Error("The source stopped sending.");
      signal.throwIfAborted();
      if (value?.length) watch();
      if (value?.length) chunks.push(Buffer.from(value));
      const prefix = Buffer.concat(chunks);
      const state = playlistPrefixState(prefix);
      if (state === "partial" && !done) continue;
      return { playlist: state === "playlist", stream: prependBody(prefix, reader) };
    }
  } catch (error) {
    void reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    if (silent) clearTimeout(silent);
    signal.removeEventListener("abort", onAbort);
  }
};

const rangeStartsAtZero = (range: string) => !range || /^\s*bytes=0-\d*\s*$/.test(range);

const waitForDrainOrClose = (res: express.Response): Promise<boolean> => {
  if (res.destroyed) return Promise.resolve(false);
  return new Promise((resolve) => {
    const done = (open: boolean) => {
      res.off("drain", onDrain);
      res.off("close", onClose);
      resolve(open && !res.destroyed);
    };
    const onDrain = () => done(true);
    const onClose = () => done(false);
    res.once("drain", onDrain);
    res.once("close", onClose);
    if (res.destroyed) done(false);
  });
};

/** A bounded read this short is one of Safari's probes: it joins a shared read but never opens
 *  one. Safari bounds its main reads too -- to the end of the file, or to where the index starts
 *  -- so a bound alone says nothing. */
const PROBE_BYTES = 1024 * 1024;
/** At a seek Safari probes the 64 KiB blocks on both sides of where its main read starts, one
 *  after another. A shared read for such a player starts this far earlier, so the probes behind
 *  the main read are answered from it too instead of each going to the source. */
const WEBKIT_LEAD = 3 * 1024 * 1024;
/** A WebKit probe that nothing held is answered from a block this long, read from this far
 *  before it: the next probes come one after another on both sides of the first, and are
 *  answered from the block instead of each going to the source. A bounded block never cuts a
 *  main read short; those keep to shared reads. */
const PROBE_BLOCK = 4 * 1024 * 1024;
const PROBE_BLOCK_LEAD = 1024 * 1024;
/** Safari and every iOS browser (all of them run WebKit), and AirPlay's AVPlayer. */
/** Opens the read of the start of a film a WebKit player is about to play, through the media
 *  route, and leaves it as soon as the answer's headers arrive: the read goes on as a shared read
 *  (see SharedRemoteReads), and the player's own read of the start joins it a moment later
 *  instead of waiting for the source. Safari asks for two bytes first, and only then for the
 *  start, so the source's answer is usually there before the player asks. */
const openStart = async (path: string, agent: string): Promise<void> => {
  const controller = new AbortController();
  // The player's reads may already wait on it: it waits for the source as long as they would
  // (the route's own header wait), and this only bounds a route that never answers at all.
  const timer = setTimeout(() => controller.abort(), 5 * 60_000);
  timer.unref?.();
  try {
    // Its headers come once the read has been handed to the shared read; nothing more is wanted.
    await fetch(internalUrl(path), { headers: { range: "bytes=0-", "user-agent": agent, "x-opening-read": "1" }, signal: controller.signal });
  } catch { /* The player's own read asks the source then. */ }
  finally {
    clearTimeout(timer);
    controller.abort();
  }
};

const webkitPlayer = (req: express.Request): boolean => {
  const agent = String(req.headers["user-agent"] ?? "");
  return /AppleWebKit|AppleCoreMedia/.test(agent) && !/Chrome\/|Chromium\/|Edg\//.test(agent);
};

/** Apple's own player, in an app, an AirPlay receiver or a page. In a page it signs as the browser,
 *  so what tells it from hls.js there is the header it adds to every HLS request. */
const appleMediaPlayer = (req: express.Request): boolean =>
  req.headers["x-playback-session-id"] !== undefined || /AppleCoreMedia/.test(String(req.headers["user-agent"] ?? ""));

/** Writes the reader's bytes through `last` and ends the response; a read that fails or closes
 *  under it cuts the response instead. */
const pipeShared = async (res: express.Response, read: SharedRead, reader: SharedReader, last: number): Promise<void> => {
  try {
    for await (const piece of read.read(reader, last)) {
      if (res.destroyed) return;
      if (!res.write(piece) && !await waitForDrainOrClose(res)) return;
    }
    res.end();
  } catch {
    if (!res.writableEnded) res.destroy();
  } finally {
    read.detach(reader);
  }
};

/** How long a joined read waits on a reader that has stopped before it asks the source itself.
 *  Long enough for the close of a read the player has just dropped to arrive first. */
const SHARED_HELD_MS = 250;

/** Answers a request from a read of the source that is already open. "unused": the request is
 *  detached with nothing sent, because that read cannot answer it after all. Otherwise
 *  what was sent, maybe nothing, before another reader held the read back; the caller goes on
 *  from there. */
const serveShared = async (
  res: express.Response, joined: { read: SharedRead; reader: SharedReader }, start: number, end: number | undefined,
): Promise<"served" | "unused" | { sent: number; answer: SharedReadAnswer }> => {
  const { read, reader } = joined;
  let answer: SharedReadAnswer;
  try { answer = await read.ready; }
  catch { read.detach(reader); return "unused"; }
  const last = Math.min(end ?? answer.size - 1, answer.size - 1);
  if (start > last || last > answer.end || !read.holds(reader.position) || read.closed || read.failed !== undefined) {
    read.detach(reader);
    return "unused";
  }
  if (res.destroyed) { read.detach(reader); return "served"; }
  let sent = 0;
  try {
    // A total that only echoes a bounded range could differ in the next answer: no hand-over then.
    for await (const piece of read.read(reader, last, answer.sizeTold === false ? undefined : SHARED_HELD_MS)) {
      if (res.destroyed) return "served";
      if (!sent) {
        res.status(206);
        if (answer.contentType) res.setHeader("content-type", servedMediaType(answer.contentType));
        res.setHeader("accept-ranges", "bytes");
        res.setHeader("content-range", `bytes ${start}-${last}/${answer.size}`);
        res.setHeader("content-length", String(last - start + 1));
      }
      sent += piece.length;
      if (!res.write(piece) && !await waitForDrainOrClose(res)) return "served";
    }
    // Ended early only for a request that has left: detaching it is what stops the read above.
    if (!res.destroyed) res.end();
    return "served";
  } catch (error) {
    if (!(error instanceof SharedReadHeld) || res.destroyed) {
      if (!res.writableEnded) res.destroy();
      return "served";
    }
    read.detach(reader);
    // A source that allows one connection would turn the next request away.
    read.suspend();
    return { sent, answer };
  } finally {
    read.detach(reader);
  }
};

/** Resolves true once `pause` is over, or false as soon as the response closes. */
const pauseUnlessClosed = (res: express.Response, pause: Promise<unknown>): Promise<boolean> => {
  if (res.destroyed) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onClose = () => resolve(false);
    res.once("close", onClose);
    void pause.then(() => {
      res.off("close", onClose);
      resolve(!res.destroyed);
    });
  });
};

/** The first bytes of `first`, to tell a playlist from a film; a client that leaves (`res`
 *  closes) stops the wait at once, so it no longer counts as reading the block. */
const readAheadPrefix = async (readAhead: RemoteReadAhead, first: ReadAheadBlock, res: express.Response): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  const end = Math.min(first.end, first.start + UTF8_BOM.length + PLAYLIST_PREFIX.length);
  const left = new AbortController();
  const onClose = () => left.abort();
  res.once("close", onClose);
  if (res.destroyed) left.abort();
  try {
    for await (const piece of readAhead.read(first, first.start, end, left.signal)) chunks.push(piece);
  } finally { res.off("close", onClose); }
  return Buffer.concat(chunks);
};

/** Writes the 206 head for `position`..`last` and then the bytes the read-ahead holds for them,
 *  reading at most READ_AHEAD_BLOCKS blocks. Returns where it stopped; whatever is left is the
 *  caller's to hand on. `progress` follows along, so a caller whose block broke off knows the
 *  byte it reached. */
async function writeBlocks(
  res: express.Response, readAhead: RemoteReadAhead, key: string, first: ReadAheadBlock,
  position: number, last: number, open: OpenRange, signal: AbortSignal,
  /** `waits` hears when the next bytes begin to be waited for and when they have come. */
  progress: { position: number; identity?: SourceIdentity; waits?: (waiting: boolean) => void } = { position }, maxBlocks = READ_AHEAD_BLOCKS, user?: string,
  /** The blocks after the first reach to `last` in one. */
  restInOne = false,
): Promise<number> {
  // Every block must be of the version the head promised: one that carries no validator the head's
  // version had cannot show it is that version, and is not stitched on (the size is checked apart,
  // a block that only echoed its range not having told one).
  // The version a block without validators was read under counts here too: it can only make the
  // check stricter, never vouch for a block (see ReadAheadBlock.generation).
  let promised: SourceIdentity = { ...first.generation, ...first.identity, size: first.size };
  progress.identity = promised;
  res.status(206);
  if (first.contentType) res.setHeader("content-type", servedMediaType(first.contentType));
  res.setHeader("accept-ranges", "bytes");
  res.setHeader("content-range", `bytes ${position}-${last}/${first.size}`);
  res.setHeader("content-length", String(last - position + 1));
  for (let blocks = 0; position <= last && blocks < maxBlocks; blocks += 1) {
    const block = blocks === 0 ? first : await readAhead.take(key, position, open, position, restInOne ? last + 1 - position : readAhead.blockBytes, user, signal);
    if (signal.aborted || res.destroyed) return position;
    if (block !== first) {
      if (block.size !== first.size || !continues({ ...promised, size: undefined }, block.identity ?? {})) throw new Error("A block belongs to another version of the file.");
      promised = merged(promised, merged(block.identity, block.generation));
      progress.identity = promised;
    }
    const before = position;
    for await (const piece of readAhead.read(block, position, last + 1, signal)) {
      if (res.destroyed) return position;
      progress.waits?.(false);
      position += piece.length;
      progress.position = position;
      if (!res.write(piece)) await once(res, "drain", { signal });
      if (position <= last) progress.waits?.(true);
    }
    // A read that stopped because the client left ends here: taking the block again would loop
    // on it in microtasks and freeze the server (from the fresh Claude review).
    if (signal.aborted || res.destroyed) return position;
    // Nor may a block that hands back nothing past this point be taken again and again.
    if (position === before) throw new Error("The blocks hold nothing past this point.");
  }
  return position;
}

/** Writes exactly `bytes` of `body` and ends the response there; the source is cancelled the
 *  moment they are written, so a host sending past the range is not read on. */
async function sendExactly(body: ReadableStream<Uint8Array>, res: express.Response, bytes: number, signal: AbortSignal): Promise<void> {
  const reader = body.getReader();
  try {
    while (bytes > 0) {
      const { done, value } = await reader.read();
      if (done) throw new Error("The source ended before the promised range.");
      const piece = value.subarray(0, bytes);
      bytes -= piece.length;
      if (!res.write(piece)) await once(res, "drain", { signal });
    }
  } finally {
    void reader.cancel().catch(() => undefined);
  }
  res.end();
}

/** A demuxer that only jumped somewhere has hung up by the end of this, though the blocks it
 *  was sent still sat in the socket; only a reader that keeps going is handed the rest. */
const stillReading = async (res: express.Response): Promise<boolean> => {
  await new Promise((resolve) => setTimeout(resolve, READ_AHEAD_GRACE_MS));
  return !res.destroyed;
};

/** A library file served with its head patched, answering HEAD and a single byte range. */
async function sendPatched(req: express.Request, res: express.Response, target: string, file: PatchedFile) {
  const { size, mtime, patch } = file;
  // Opened before anything is answered, so a file gone since the check still gets a 404.
  const handle = req.method === "HEAD" ? undefined : await open(target, "r").catch(() => null);
  if (handle === null) return void res.status(404).end();
  res.setHeader("accept-ranges", "bytes");
  res.setHeader("last-modified", mtime.toUTCString());
  res.type(path.extname(target));
  let start = 0;
  let end = size - 1;
  const ranges = req.headers.range ? req.range(size, { combine: true }) : undefined;
  if (ranges === -1) {
    await handle?.close();
    res.setHeader("content-range", `bytes */${size}`);
    return void res.status(416).end();
  }
  if (Array.isArray(ranges) && ranges.type === "bytes" && ranges.length === 1) {
    ({ start, end } = ranges[0]);
    res.status(206).setHeader("content-range", `bytes ${start}-${end}/${size}`);
  }
  res.setHeader("content-length", String(end - start + 1));
  if (!handle) return void res.end();
  try { await pipeline(Readable.from(patchedRange(handle, start, end, patch, MEDIA_READ_BUFFER)), res); }
  catch { res.destroy(); }
  // A reader that stopped before the range began never ran the generator that closes it.
  finally { await handle.close().catch(() => undefined); }
}

export function registerPlaybackRoutes(app: express.Application, deps: PlaybackDeps): void {
  const seekIndexPatches = new SeekIndexPatches();
  const { airplayAccess, airplayRequest, answerHeaders, countBytes, currentSession, currentUser, httpSourceOf, internalMediaRequest, libraryTarget, mediaSources, noteSourceQuiet, ownerOf, playback, playbackMeta, playbackOwners, playbackResponse, prefsOf, quietSources, rangeCache, remoteReadAhead, requireAccess, sharedReads, safeInspection, sleep, sourceIsQuiet, stats, store, subtitleDelay, subtitleSync, understoodSounds, trackMedia, SOURCE_ATTEMPTS, SOURCE_RETRY_MS, SOURCE_RESUMES, SOURCE_HEADER_MS, SOURCE_SILENT_MS, SOURCE_QUIET_HEADER_MS } = deps;
  const refusingSources = new Map<string, number>();
  /** The session a resource is being started for, until the start answers and it gets its owner. */
  const startingSessions = new Map<string, string>();

  /** The synchronous local guard on a playback session's own resource: a remote original whose
   *  owner proof is no longer current is refused before any body is written. */
  const guardOwned = (id: string): void => {
    const owned = playbackOwners.get(id);
    if (!owned) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
    const stream = mediaResources.get(owned.resourceId, owned.owner.sid, "media").stream;
    mediaSources.assertCurrent(stream, owned.owner);
  };

  /** A subtitle that lies beside the film, as WebVTT. */
  const readBeside = async (req: express.Request, subtitleId: string, owner: ResourceOwner, language: string | undefined): Promise<string> => {
    const signal = AbortSignal.timeout(BESIDE_DEADLINE_MS);
    const resource = mediaResources.get(subtitleId, owner.sid, "subtitle");
    if (!isRemoteMediaStream(resource.stream)) return readSubtitleVtt(resource, req, language, signal, { currentUser, libraryTarget, ownerOf, requireAccess });
    const need = contentOf(resource.stream);
    requireAccess(req, need);
    const asset = await mediaSources.readSubtitle(resource.stream, owner, signal);
    requireAccess(req, need);
    mediaResources.get(subtitleId, owner.sid, "subtitle");
    return subtitleVtt(asset.bytes, language);
  };

  const authorizeShared = async (stream: StreamItem, owner: ResourceOwner, signal: AbortSignal): Promise<void> => {
    try {
      await mediaSources.authorize(stream, owner, signal, { shared: true });
    } catch (error) {
      if (!isMediaServerError(error)) throw error;
      const http = toHttpError(error);
      http.cause = error;
      throw http;
    }
  };

  app.post("/api/inspect", asyncRoute(async (req, res) => {
    const owner = ownerOf(req);
    const stream = await httpSourceOf(req);
    if (stream.url?.startsWith("file://")) await libraryTarget(stream.url.slice(7), currentUser(req));
    const remote = isRemoteMediaStream(stream);
    const controller = new AbortController();
    res.once("close", () => { if (!res.writableEnded) controller.abort(); });
    const need = contentOf(stream);
    if (remote) await authorizeShared(stream, owner, controller.signal);
    requireAccess(req, need);
    // A remote original is probed through the owner-bound resource proxy: the internal address
    // is never handed to FFprobe, and an unbound remote source is never resolved internally.
    const prepared = remote ? mediaResources.mediaStream(stream, owner) : undefined;
    try {
      const { info } = await playback.inspectPatiently(prepared ? prepared.stream : stream, controller.signal);
      controller.signal.throwIfAborted();
      requireAccess(req, need);
      if (remote) {
        mediaSources.assertCurrent(stream, owner);
        await authorizeShared(stream, owner, controller.signal);
        controller.signal.throwIfAborted();
      }
      if (res.destroyed || res.writableEnded) return;
      res.setHeader("cache-control", "private, no-store").json(safeInspection(info, stream));
    } catch (error) {
      if (controller.signal.aborted && res.destroyed) return;
      throw error;
    } finally {
      if (prepared) mediaResources.remove(prepared.resourceId);
    }
  }));
  app.post("/api/playback", asyncRoute(async (req, res) => {
    const settings = prefsOf(req);
    const away = requestIsAway(req, store);
    const options: PlaybackOptions = {
      audioLanguage: settings.audioLanguage,
      secondAudioLanguage: settings.secondAudioLanguage,
      subtitleLanguage: settings.subtitleLanguage,
      secondSubtitleLanguage: settings.secondSubtitleLanguage,
      away,
    };
    if (away) {
      const chosen = settings.remoteQuality ?? store.settings().remoteQualityDefault;
      if (chosen !== undefined && chosen !== "none") options.limit = chosen;
    }
    if (req.body.audioLanguage !== undefined) options.audioLanguage = normalizeLanguage(String(req.body.audioLanguage)) ?? settings.audioLanguage;
    if (req.body.subtitleLanguage !== undefined) {
      if (req.body.subtitleLanguage === null) options.subtitleTrack = null;
      else {
        options.subtitleLanguage = normalizeLanguage(String(req.body.subtitleLanguage)) ?? settings.subtitleLanguage;
        options.subtitleAsked = true;
        if (typeof req.body.subtitleLanguage === "string" && typeof req.body.subtitleForced === "boolean") {
          options.subtitleForced = req.body.subtitleForced;
        }
      }
    }
    if (req.body.audioTrack !== undefined) options.audioTrack = Number(req.body.audioTrack);
    if (req.body.subtitleTrack !== undefined) options.subtitleTrack = req.body.subtitleTrack === null ? null : Number(req.body.subtitleTrack);
    const addonSubtitleLanguages: unknown = req.body.addonSubtitleLanguages;
    if (addonSubtitleLanguages !== undefined) {
      if (!Array.isArray(addonSubtitleLanguages)
        || addonSubtitleLanguages.length > 100
        || addonSubtitleLanguages.some((language: unknown) => typeof language !== "string")) {
        throw new ResourceError(400, "INVALID_SUBTITLES");
      }
      options.addonSubtitleLanguages = [...new Set(
        (addonSubtitleLanguages as string[])
          .map((language) => normalizeLanguage(language))
          .filter((language): language is string => typeof language === "string"),
      )];
    }
    if (req.body.time !== undefined) options.startTime = Math.max(0, Number(req.body.time) || 0);
    if (req.body.quality !== undefined) options.quality = req.body.quality === null ? null : Number(req.body.quality);
    const owner = ownerOf(req);
    const stream = await httpSourceOf(req);
    if (stream.url?.startsWith("file://")) await libraryTarget(stream.url.slice(7), currentUser(req));
    const remote = isRemoteMediaStream(stream);
    const soundKey = stableSourceKey(stream, streamKind(stream));
    options.understoodSounds = await understoodSounds.of(owner.userId, soundKey);
    const controller = new AbortController();
    res.once("close", () => { if (!res.writableEnded) controller.abort(); });
    // The resource is minted in one step with the check: everything the request awaited --
    // the source lookup included -- happened before it.
    const need = contentOf(stream);
    if (remote) await authorizeShared(stream, owner, controller.signal);
    requireAccess(req, need);
    const prepared = mediaResources.mediaStream(stream, owner);
    options.onSession = (id) => { startingSessions.set(prepared.resourceId, id); };
    let started;
    const subtitleIds: Record<string, string> = {};
    try {
      if (req.body.subtitleIds !== undefined && (!Array.isArray(req.body.subtitleIds) || req.body.subtitleIds.length > 100)) throw new ResourceError(400, "INVALID_SUBTITLES");
      for (const id of req.body.subtitleIds ?? []) {
        if (typeof id !== "string") throw new ResourceError(400, "INVALID_SUBTITLES");
        const subtitle = mediaResources.get(id, owner.sid, "subtitle");
        subtitleIds[id] = mediaResources.add(subtitle.stream, owner, "subtitle", prepared.resourceId);
      }
      const capabilities = clientCapabilities(req.body.capabilities);
      // A page opened before the account turned it off still asks.
      if (settings.styledSubtitles !== true) delete capabilities.styledSubtitles;
      if (webPlayerOnly(capabilities)) options.copyKey = `${owner.sid} ${soundKey}`;
      // Media servers may count requests, and the second engine makes more of them.
      if (remote) delete capabilities.engine;
      if (req.body.capabilities?.airplay === true) {
        // Read only when the television asks for it, so each keeps the rights of this request and checks them again then.
        options.texts = streamTexts(req.body.texts, (subtitleId, language) => {
          let beside: string;
          try { beside = mediaResources.add(mediaResources.get(subtitleId, owner.sid, "subtitle").stream, owner, "subtitle", prepared.resourceId); } catch { return undefined; }
          return () => readBeside(req, beside, owner, language);
        });
        options.ordinaryPicture = req.body.ordinaryPicture === true;
      }
      started = await playback.start(prepared.stream, capabilities, options, controller.signal, owner.userId);
      controller.signal.throwIfAborted();
      // FFmpeg took its time starting: the account, its session and its rights are re-read
      // here, and the registration below follows in the same synchronous step.
      requireAccess(req, need);
      if (remote) {
        mediaSources.assertCurrent(stream, owner);
        await authorizeShared(stream, owner, controller.signal);
        controller.signal.throwIfAborted();
      }
      const sourceId = String(req.body?.sourceId ?? "");
      playbackOwners.set(started.id, { owner, resourceId: prepared.resourceId, sourceId, soundKey });
      mediaResources.keepListed(owner.sid);
      if (req.body.capabilities?.airplay === true) airplayAccess.create(started.id, owner, prepared.resourceId);
    } catch (error) {
      try { if (started) await playback.stop(started.id, controller.signal.aborted ? "failed" : "revoked"); }
      finally { mediaResources.remove(prepared.resourceId); }
      if (controller.signal.aborted && res.destroyed) return;
      throw error;
    } finally { startingSessions.delete(prepared.resourceId); }
    // Bytes are counted by the proxy or by the library; only the item itself is added here,
    // so that "how much there was" is not limited to downloads.
    void stats.complete(playbackMeta(prepared.stream));
    const user = currentUser(req);
    stats.activity.record({ kind: "playback", title: safeSourceText(playbackMeta(prepared.stream).title, prepared.stream) ?? "", userId: user?.id, username: user?.username });
    res.status(201).setHeader("cache-control", "private, no-store").json({ ...playbackResponse(started), subtitleIds });
    // A WebKit player waits for each of its first reads in turn; the read of the start is opened
    // for it now (see openStart).
    if (started.mode === "direct" && !started.engine && !remote && /^https?:/i.test(prepared.stream.url ?? "") && webkitPlayer(req) && !req.body.capabilities?.airplay) {
      void openStart(started.url, String(req.headers["user-agent"] ?? ""));
    }
  }));
  app.use("/api/playback/:id", (req, res, next) => {
    const id = String(req.params.id);
    const owned = playbackOwners.get(id);
    if (!owned || owned.owner.sid !== (airplayRequest(req)?.owner.sid ?? currentSession(req)?.sid)) return res.status(404).json({ error: "The playback session no longer exists.", messageKey: "err.playbackSessionGone", code: "RESOURCE_NOT_FOUND" });
    // Stopping an owned session is always allowed, even after the remote policy was withdrawn:
    // it needs no network and must not be blocked by a guard meant for reads.
    if (req.method !== "DELETE") {
      try { guardOwned(id); }
      catch {
        // The session's own right is gone: stop it so no converter or reader is left behind.
        void playback.stop(id, "revoked").catch(() => undefined);
        return res.status(404).json({ error: "The playback session no longer exists.", messageKey: "err.playbackSessionGone", code: "RESOURCE_NOT_FOUND" });
      }
      // A remote session's control, preview, converted segment and sidecar responses are
      // tracked so a local revocation destroys the bytes already on their way, not only the
      // upstream original.
      const resource = mediaResources.get(owned.resourceId, owned.owner.sid, "media");
      if (isRemoteMediaStream(resource.stream)) trackMedia(owned.owner, res, resource.parent ?? resource.id);
    }
    res.setHeader("cache-control", "private, no-store");
    playback.attended(id);
    next();
  });
  app.get("/api/playback/:id/preview", asyncRoute(async (req, res) => {
    const id = String(req.params.id);
    const controller = new AbortController();
    res.once("close", () => { if (!res.writableEnded) controller.abort(); });
    const image = await playback.preview(id, Number(req.query.time), controller.signal);
    guardOwned(id);
    if (res.destroyed) return;
    if (!image) return void res.status(204).end();
    res.type("image/jpeg").setHeader("cache-control", "private, no-store").send(image);
  }));
  app.post("/api/playback/:id/ping", (req, res) => {
    const id = String(req.params.id);
    guardOwned(id);
    const owned = playbackOwners.get(id);
    if (owned) mediaResources.keepListed(owned.owner.sid);
    const paused = req.body?.paused;
    playback.ping(id, typeof paused === "boolean" ? paused : undefined);
    const waitingFor = req.body?.waitingFor;
    if (typeof waitingFor === "number" && Number.isFinite(waitingFor) && waitingFor >= 0) playback.waitingFor(id, waitingFor);
    res.status(204).end();
  });
  app.get("/api/playback/:id/status", asyncRoute(async (req, res) => {
    const id = String(req.params.id);
    guardOwned(id);
    const television = airplayAccess.television(id);
    res.json({ ...playback.status(id), ...(television ? { television } : {}) });
  }));
  app.post("/api/playback/:id/seek", asyncRoute(async (req, res) => {
    const id = String(req.params.id);
    const channelLimit = req.body.maxAudioChannels === undefined ? undefined : maxAudioChannels(req.body.maxAudioChannels);
    const value = await playback.seek(id, Number(req.body.time) || 0, channelLimit);
    guardOwned(id);
    res.json(playbackResponse(value));
  }));
  /** A conversion is about to read the film: the direct reads its player dropped let go of the
   *  source first, or a host that allows one connection turns the conversion away. What they hold
   *  stays, should the player come back to them. */
  const beforeConversion = (id: string): void => {
    try { guardOwned(id); } catch { return; }
    const owned = playbackOwners.get(id);
    if (owned) sharedReads.letGoAll(owned.resourceId);
  };
  app.post("/api/playback/:id/escalate", asyncRoute(async (req, res) => {
    const id = String(req.params.id);
    beforeConversion(id);
    const channelLimit = req.body.maxAudioChannels === undefined ? undefined : maxAudioChannels(req.body.maxAudioChannels);
    const { audio, subtitle } = req.body;
    const value = await playback.escalate(id, Number(req.body.time) || 0, req.body.stalled === true, channelLimit, {
      ...(Number.isInteger(audio) ? { audio } : {}),
      ...(subtitle === null || Number.isInteger(subtitle) ? { subtitle } : {}),
    });
    guardOwned(id);
    res.json(playbackResponse(value));
  }));
  app.post("/api/playback/:id/track", asyncRoute(async (req, res) => {
    const id = String(req.params.id);
    beforeConversion(id);
    const channelLimit = req.body.maxAudioChannels === undefined ? undefined : maxAudioChannels(req.body.maxAudioChannels);
    const value = await playback.track(id, {
      audio: req.body.audio === undefined ? undefined : Number(req.body.audio),
      subtitle: req.body.subtitle === undefined ? undefined : (req.body.subtitle === null ? null : Number(req.body.subtitle)),
      quality: req.body.quality === undefined ? undefined : (req.body.quality === null ? null : Number(req.body.quality)),
      ...(channelLimit === undefined ? {} : { maxAudioChannels: channelLimit }),
      ...(req.body.note === true ? { note: true } : {}),
      time: Number(req.body.time) || 0,
    });
    guardOwned(id);
    res.json(playbackResponse(value));
  }));
  /** The viewer says they understand a sound the file does not name, so the source starts without subtitles from now on. */
  app.post("/api/playback/:id/understood", asyncRoute(async (req, res) => {
    const id = String(req.params.id);
    guardOwned(id);
    const { audioTrack, understood } = req.body ?? {};
    if (typeof audioTrack !== "number" || !Number.isInteger(audioTrack) || audioTrack < 0) throw new ResourceError(400, "INVALID_AUDIO_TRACK");
    if (typeof understood !== "boolean") throw new ResourceError(400, "INVALID_UNDERSTOOD");
    const { owner, soundKey } = playbackOwners.get(id)!;
    if (!soundKey) throw new ResourceError(400, "INVALID_AUDIO_TRACK");
    if (!playback.understand(id, audioTrack, understood)) throw new ResourceError(400, "INVALID_AUDIO_TRACK");
    if (understood) await understoodSounds.say(owner.userId, soundKey, audioTrack);
    else await understoodSounds.forget(owner.userId, soundKey, audioTrack);
    res.json({ understood });
  }));
  app.post("/api/playback/:id/subtitle-sync", asyncRoute(async (req, res) => {
    const id = String(req.params.id);
    guardOwned(id);
    const audioTrack = req.body?.audioTrack;
    if (typeof audioTrack !== "number" || !Number.isInteger(audioTrack) || audioTrack < 0) {
      throw new ResourceError(400, "INVALID_AUDIO_TRACK");
    }
    const subtitleId = req.body?.subtitleId;
    if (typeof subtitleId !== "string" || !subtitleId) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
    const owned = playbackOwners.get(id)!;
    const resource = mediaResources.get(subtitleId, owned.owner.sid, "subtitle");
    if (isRemoteMediaStream(resource.stream)) return void res.json({ outcome: "unsupported" } satisfies SyncAnswer);
    const source = playback.syncSource(id);
    if (!source) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
    if (!source.audioTracks[audioTrack]) throw new ResourceError(400, "INVALID_AUDIO_TRACK");
    if (prefsOf(req).subtitleAutoSync !== true) return void res.json({ outcome: "unsupported" } satisfies SyncAnswer);
    const label = typeof req.body.label === "string" && req.body.label.length <= 200 ? req.body.label : undefined;
    const fileName = resource.stream.url?.startsWith("file://")
      ? resource.stream.url.slice(resource.stream.url.lastIndexOf("/") + 1)
      : undefined;
    const lang = typeof req.body.lang === "string" ? req.body.lang : undefined;
    const readDeps: SubtitleReadDeps = { currentUser, libraryTarget, ownerOf, requireAccess };
    const recheck = (): void => {
      guardOwned(id);
      const current = playback.syncSource(id);
      if (!current || current.url !== source.url || current.libraryKey !== source.libraryKey) throw new SyncSuperseded();
      const playing = mediaResources.get(owned.resourceId, owned.owner.sid, "media").stream;
      requireAccess(req, contentOf(playing));
      const subtitle = mediaResources.get(subtitleId, owned.owner.sid, "subtitle");
      requireAccess(req, contentOf(subtitle.stream));
      if (prefsOf(req).subtitleAutoSync !== true) throw new SyncSuperseded();
    };
    const disconnect = routeDisconnectSignal(req, res);
    try {
      const answer = await subtitleSync.run({
        userId: owned.owner.userId,
        sessionId: id,
        subtitleKey: resource.id,
        audioTrack,
        ...(label === undefined ? {} : { label }),
        ...(fileName === undefined ? {} : { fileName }),
        readVtt: async (signal) => {
          const text = await readSubtitleVtt(resource, req, lang, signal, readDeps);
          guardOwned(id);
          return text;
        },
        resolveLibraryFile: async () => {
          if (!source.libraryKey) throw new SyncSuperseded();
          const target = await libraryTarget(source.libraryKey, currentUser(req));
          guardOwned(id);
          return target;
        },
        recheck,
      }, disconnect.signal);
      if (disconnect.signal.aborted) return;
      guardOwned(id);
      res.json(answer);
    } catch (error) {
      if (disconnect.signal.aborted) return;
      if (error instanceof SyncBusy) {
        res.status(409).json({ error: error.message, messageKey: "err.subtitleSyncBusy", code: "SUBTITLE_SYNC_BUSY" });
        return;
      }
      if (error instanceof SyncSuperseded) {
        res.status(409).json({ error: error.message, messageKey: "err.subtitleSyncSuperseded", code: "SUBTITLE_SYNC_SUPERSEDED" });
        return;
      }
      throw error;
    } finally {
      disconnect.dispose();
    }
  }));
  app.post("/api/playback/:id/sidecar/seek", asyncRoute(async (req, res) => {
    const id = String(req.params.id);
    const position = Number(req.body.position);
    const seekId = Number(req.body.seekId);
    if (!Number.isFinite(position) || position < 0 || !Number.isSafeInteger(seekId) || seekId < 0) {
      throw new ResourceError(400, "INVALID_SEEK");
    }
    const value = await playback.repositionSidecar(id, position, seekId);
    guardOwned(id);
    res.json(value);
  }));
  app.delete("/api/playback/:id", asyncRoute(async (req, res) => {
    // Who closed a session is the difference between a viewer leaving and the server giving up.
    log("INFO", "Playback session closed by the player", { id: String(req.params.id), user: currentUser(req)?.username });
    await playback.stop(String(req.params.id));
    res.status(204).end();
  }));
  // The original is drawn against the clock of the source, so it takes no offset and no delay of
  // its own; the offset only says where the player is.
  app.get(["/api/playback/:id/sidecar.vtt", "/api/playback/:id/sidecar.ass"], asyncRoute(async (req, res) => {
    const original = req.path.endsWith(".ass");
    const offset = Math.max(0, Number(req.query.offset) || 0);
    const requestedPosition = Number(req.query.position);
    const position = Number.isFinite(requestedPosition) ? Math.max(offset, requestedPosition) : null;
    const revision = typeof req.query.revision === "string" ? req.query.revision : undefined;
    const delay = subtitleDelay(req.query.delay);
    const probe = req.query.probe === "1";
    if (probe) {
      const ready = await playback.sidecarProbe(String(req.params.id), revision, offset, delay, position);
      guardOwned(String(req.params.id));
      if (!ready) return res.status(404).end();
      if ("retired" in ready) {
        return res.status(410)
          .setHeader("cache-control", "private, no-store")
          .json({ sidecarUrl: ready.sidecarUrl });
      }
      return res.status(204)
        .setHeader("cache-control", "private, no-store")
        .setHeader("x-sidecar-complete", ready.complete ? "1" : "0")
        .setHeader("x-sidecar-coverage", Number.isFinite(ready.coverage) ? String(Math.round(ready.coverage)) : "")
        .end();
    }
    const cues = await playback.sidecar(String(req.params.id), revision, offset, delay, position, original);
    guardOwned(String(req.params.id));
    if (!cues) return res.status(404).end();
    if ("retired" in cues) {
      return res.status(410)
        .setHeader("cache-control", "private, no-store")
        .json({ sidecarUrl: cues.sidecarUrl });
    }
    // Until the reader has the whole track the player keeps asking, so it is told which it has.
    // How far the cues reach: the player re-reads before the picture catches up with them.
    res.type(original ? ASS_TYPE : "text/vtt; charset=utf-8").setHeader("cache-control", "private, no-store")
      .setHeader("x-sidecar-complete", cues.complete ? "1" : "0")
      .setHeader("x-sidecar-coverage", Number.isFinite(cues.coverage) ? String(Math.round(cues.coverage)) : "")
      .send(cues.text);
  }));
  // Ahead of the route below, which would take "font" for a generation.
  app.get("/api/playback/:id/font/:index", asyncRoute(async (req, res) => {
    const id = String(req.params.id);
    const index = String(req.params.index);
    const font = /^\d{1,2}$/.test(index) ? await playback.subtitleFont(id, Number(index)) : undefined;
    guardOwned(id);
    if (!font) return void res.status(404).end();
    res.type("font/sfnt").setHeader("content-length", font.size);
    res.setHeader("cache-control", "private, no-store");
    res.setHeader("x-content-type-options", "nosniff");
    await pipeline(createReadStream(font.file), res).catch(() => undefined);
  }));
  app.get("/api/playback/:id/:generation/:file", asyncRoute(async (req, res) => {
    const sessionId = String(req.params.id);
    const directory = playback.directory(sessionId, String(req.params.generation));
    // After a transcode restart the client asks for the old generation for a while; a 404 is fine
    // for that, but repeated 404s on a live session mean playback has fallen apart.
    if (!directory) { log("DEBUG", "Segment from an unknown session or generation", { req: req.id, id: req.params.id, generation: req.params.generation, file: req.params.file }); return res.status(404).end(); }
    const asked = String(req.params.file);
    // AVPlayer refuses a PQ picture its master playlist does not announce (-12927), and announced it
    // refuses it on a screen without HDR (-11868). The one media playlist behind it plays on both.
    const file = asked === "master.m3u8" && appleMediaPlayer(req) && playback.pqPicture(sessionId) ? "index-0.m3u8" : asked;
    playback.fetched(sessionId, String(req.params.generation), file);
    const grant = airplayRequest(req);
    const receiverPlaylist = (text: string) => grant ? rewritePlaylist(text, (uri) => {
      if (!/^[A-Za-z0-9_-]{1,64}\.(m3u8|mp4|m4s|vtt)$/.test(uri)) throw new Error("Unsupported AirPlay playlist resource.");
      return airplayAccess.url(grant.playbackId, uri);
    }) : text;
    const sendPlaylist = async (playlist: string) => {
      const body = Buffer.from(playlist);
      if (body.length > 1024) {
        res.setHeader("vary", "Accept-Encoding");
        if (acceptedEncodings(req.get("accept-encoding")).includes("gzip")) {
          res.setHeader("content-encoding", "gzip");
          return void res.send(await gzipAsync(body, { level: 1 }));
        }
      }
      return void res.send(body);
    };
    // With no slashes and no dots the name cannot escape the session directory.
    if (!/^[A-Za-z0-9_-]{1,64}\.(m3u8|mp4|m4s|vtt)$/.test(file)) return res.status(400).end();
    const left = new AbortController();
    res.once("close", () => left.abort());
    const whole = await playback.wholeFile(sessionId, String(req.params.generation), file, (name) => grant ? airplayAccess.url(grant.playbackId, name) : name, req.method === "HEAD" ? undefined : left.signal);
    if (whole) {
      if (res.destroyed) return;
      guardOwned(sessionId);
      if (whole.type === "missing") return void res.status(404).end();
      res.setHeader("cache-control", "private, no-store");
      if (whole.type === "untold") return void res.type(file.endsWith(".vtt") ? "text/vtt; charset=utf-8" : "video/mp4").end();
      if (!("files" in whole) && whole.type !== "header") {
        res.type(whole.type === "playlist" ? "application/vnd.apple.mpegurl" : "text/vtt; charset=utf-8");
        return sendPlaylist(whole.body);
      }
      res.type("video/mp4");
      if (!("files" in whole)) return void res.send(whole.body);
      // Opened before the first byte goes: a run that is replaced meanwhile deletes its files, and an open one can still be read.
      const files = await Promise.all(whole.files.map((name) => open(name).catch(() => undefined)));
      try {
        const opened = files.filter((file) => file !== undefined);
        // The player asks again and gets the piece of the next run.
        if (opened.length < files.length) return void res.status(404).end();
        const sizes = await Promise.all(opened.map(async (file) => (await file.stat()).size));
        res.setHeader("content-length", sizes.reduce((sum, size) => sum + size, 0));
        await pipeline(pieceBytes(opened, whole.shift, MEDIA_READ_BUFFER), res).catch(() => undefined);
      } finally { await Promise.all(files.map((file) => file?.close().catch(() => undefined))); }
      return;
    }
    if (/^texts?\b/.test(file)) {
      const text = await playback.textFile(sessionId, String(req.params.generation), file, (name) => grant ? airplayAccess.url(grant.playbackId, name) : name);
      guardOwned(sessionId);
      if (!text) return void res.status(404).end();
      res.type(text.type === "playlist" ? "application/vnd.apple.mpegurl" : "text/vtt; charset=utf-8").setHeader("cache-control", "private, no-store");
      return sendPlaylist(text.body);
    }
    if (file === "master.m3u8") {
      // FFmpeg writes the variant line only when it exits, so while it runs the master playlist
      // is just a header and hls.js fails on it with manifestParsingError. We assemble it ourselves.
      // FFmpeg also writes HEVC as hvc1.1.4.L120.B01, while browsers accept only the B0 form and
      // would refuse the stream before trying it; with no attribute they read the codecs from the init segment.
      const playlist = await readFile(path.join(directory, file), "utf8").catch(() => "");
      guardOwned(sessionId);
      if (playlist.includes("#EXT-X-STREAM-INF")) {
        return void res.type("application/vnd.apple.mpegurl").setHeader("cache-control", "private, no-store")
          .send(receiverPlaylist(playlist.replace(/CODECS="[^"]*"/g, "").replace(/:,+/g, ":").replace(/,{2,}/g, ",").replace(/,\s*$/gm, "")));
      }
      const hasSubtitles = await readFile(path.join(directory, "index-0_vtt.m3u8"), "utf8").then(() => true, () => false);
      const lines = ["#EXTM3U", "#EXT-X-VERSION:7"];
      if (hasSubtitles) lines.push('#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="Titulky",DEFAULT=YES,AUTOSELECT=YES,URI="index-0_vtt.m3u8"');
      lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=8000000${hasSubtitles ? ',SUBTITLES="subs"' : ""}`, "index-0.m3u8");
      return void res.type("application/vnd.apple.mpegurl").setHeader("cache-control", "private, no-store").send(receiverPlaylist(`${lines.join("\n")}\n`));
    }
    if (file.endsWith(".m3u8")) {
      res.type("application/vnd.apple.mpegurl").setHeader("cache-control", "private, no-store");
      const playlist = await readFile(path.join(directory, file), "utf8").catch(() => undefined);
      if (grant) guardOwned(sessionId);
      if (playlist === undefined) return void res.status(404).end();
      return sendPlaylist(receiverPlaylist(playlist));
    }
    else { if (file.endsWith(".vtt")) res.type("text/vtt; charset=utf-8"); res.setHeader("cache-control", "private, no-store"); }
    const options: BufferedSendFileOptions = { root: directory, dotfiles: "deny", highWaterMark: MEDIA_READ_BUFFER };
    res.sendFile(file, options, (error) => { if (error && !res.headersSent) res.status(404).end(); });
  }));

  app.get(["/api/media/:resourceId", "/api/media/:resourceId/u/:signed"], asyncRoute(async (req, res) => {
    /** The request's client has gone: whatever it waits for stops at once. Installed first, so that
     *  a client gone while the address is still being checked is seen too. */
    const left = new AbortController();
    res.once("close", () => left.abort());
    res.setHeader("cache-control", "private, no-store");
    // A reverse proxy in front (DSM's nginx buffers by default) would otherwise pull each read as
    // fast as the source gives it, to its own disk, for a player that drops it a second later.
    res.setHeader("x-accel-buffering", "no");
    if ("url" in req.query || "headers" in req.query) throw new ResourceError(400, "UNSAFE_SOURCE_INPUT");
    const internal = internalMediaRequest(req);
    // The server's own read of the start of a film a WebKit player is about to play (see
    // `openStart`): routed as that player's read, so that its answer is there for the player.
    const opening = internal && req.headers["x-opening-read"] === "1";
    // The server's look at a box header (`sourceLayout`): those bytes alone, no read-ahead behind them.
    const headerRead = internal && req.headers["x-header-read"] === "1";
    const grant = airplayRequest(req);
    const resource = mediaResources.get(String(req.params.resourceId), grant?.owner.sid ?? currentSession(req)?.sid, "media", internal);
    // A TV addon's player has no playback session; its grant names the viewing instead.
    const addonPlayback = grant?.playbackId.startsWith("addon-") ? grant.playbackId : undefined;
    if (addonPlayback) deps.addonPlaybacks?.attach(addonPlayback, res);
    trackMedia(grant ? { ...resource.owner, expiresAt: grant.expiresAt } : resource.owner, res, resource.parent ?? resource.id);
    // An MP4 split into many media boxes is served as an ordinary one (see mp4-layout.ts). The
    // layout check itself reads the file as it is.
    const mp4 = !headerRead && req.method === "GET" ? mp4Patches.get(mp4SourceKey(resource.stream)) : undefined;
    if (mp4) patchResponse(res, mp4);
    /** FFmpeg waits from the request to the first byte, and through every pick-up, as much as
     *  between two pieces. One wait at a time; whatever way the answer ends, it ends too. */
    const sourceWaits = (owner: () => string | undefined) => {
      let end: (() => void) | undefined;
      const sourceArrived = () => { end?.(); end = undefined; };
      const paced = () => owner() ?? startingSessions.get(resource.parent ?? resource.id);
      const awaitSource = () => { if (internal && !res.destroyed) end ??= sourcePace.wait(paced); };
      if (internal) res.once("close", sourceArrived);
      let arrived: number | undefined;
      /** For a transfer that only says when it waits: the time in between is the reader's. */
      const waits = (waiting: boolean) => {
        const reader = internal && arrived !== undefined ? paced() : undefined;
        if (waiting && reader) sourcePace.note(reader, 0, performance.now() - arrived!, 0);
        if (waiting) awaitSource(); else sourceArrived();
        arrived = waiting ? undefined : performance.now();
      };
      /** The film as it is, with every wait for its next piece counted. */
      const counted = (body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> => {
        if (!internal) return body;
        const reader = body.getReader();
        return new ReadableStream<Uint8Array>({
          async pull(controller) {
            waits(true);
            try {
              const { done, value } = await reader.read();
              if (done) return controller.close();
              const session = paced();
              if (session) sourcePace.note(session, 0, 0, value.length);
              controller.enqueue(value);
            } finally { waits(false); }
          },
          cancel: (reason) => reader.cancel(reason),
        }, { highWaterMark: 0 });
      };
      return { awaitSource, sourceArrived, waits, counted };
    };
    if (isRemoteMediaStream(resource.stream)) {
      // A media-server original is a single file, never a playlist, and it leaves only through
      // the scoped transport: the internal address is never resolved as a URL here.
      if (typeof req.params.signed === "string") throw new ResourceError(404, "RESOURCE_NOT_FOUND");
      const owner = grant ? { ...resource.owner, expiresAt: grant.expiresAt } : resource.owner;
      const findOwner = () => [...playbackOwners].find(([, value]) => value.resourceId === (resource.parent ?? resource.id))?.[0];
      let ownedSession = findOwner();
      const ownerNow = () => (ownedSession ??= findOwner()) ?? addonPlayback;
      if (ownedSession) {
        playback.touch(ownedSession);
        const heartbeat = setInterval(() => playback.touch(ownedSession!), 30_000);
        res.once("close", () => clearInterval(heartbeat));
      }
      countBytes(res, playbackMeta(resource.stream), ownerNow);
      const { awaitSource, sourceArrived, waits, counted } = sourceWaits(ownerNow);
      const controller = new AbortController();
      res.on("close", () => { if (!res.writableEnded) controller.abort(); });
      // The body is cancelled without waiting: a source may never settle the cancel promise.
      const discard = (body: ReadableStream<Uint8Array> | null) => { try { void body?.cancel().catch(() => undefined); } catch { /* already disturbed */ } };
      /** Rethrows a failed open as the sentence the viewer sees; a viewer who already left gets nothing. */
      const openFailed = (error: unknown): void => {
        if (error instanceof ResourceError || error instanceof AppError) throw error;
        // The controller is aborted only when the response closes, and by then `res.destroyed`
        // is already true, so the signal clause repeats that fact.
        if (res.destroyed || res.writableEnded || controller.signal.aborted) return;
        if (isMediaServerError(error)) {
          const http = toHttpError(error);
          http.cause = error;
          throw http;
        }
        throw new AppError("The media server is unavailable.", "err.mediaServerUnavailable", 502);
      };
      const wanted = internal && !headerRead && req.method === "GET" ? /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range ?? "")) : null;
      if (wanted && (!wanted[2] || Number(wanted[2]) >= Number(wanted[1]))) {
        const key = resource.stream.url!;
        const open: OpenRange = (range, signal) => mediaSources.open(resource.stream, owner, { method: "GET", range }, signal);
        let position = Number(wanted[1]);
        const asked = wanted[2] ? Number(wanted[2]) : undefined;
        let first: ReadAheadBlock | undefined;
        let ordinary = false;
        awaitSource();
        try {
          // A block already held was read under an earlier open; the owner is checked again here.
          if (remoteReadAhead.find(key, position)) mediaSources.assertCurrent(resource.stream, owner);
          first = await remoteReadAhead.take(key, position, open);
        } catch (error) {
          if (error instanceof RangeNotSatisfiable) {
            if (error.contentRange && /^bytes \*\/\d+$/.test(error.contentRange)) res.setHeader("content-range", error.contentRange);
            return void res.status(416).end();
          }
          if (!(error instanceof UnexpectedAnswer) && !(error instanceof ReadAheadFull) && !(error instanceof Superseded)) return openFailed(error);
          ordinary = true;
        }
        // A size that only echoes the block asked for is never advertised as the file's.
        if (first && !first.sizeTold) {
          // Its block would only compete with the ordinary transfer for a host's one connection.
          remoteReadAhead.abandon(key, first);
          ordinary = true;
        }
        if (!ordinary && first) {
          if (res.destroyed || res.writableEnded || controller.signal.aborted) return;
          const last = Math.min(asked ?? first.size - 1, first.size - 1);
          if (position > last) {
            res.setHeader("content-range", `bytes */${first.size}`);
            return void res.status(416).end();
          }
          try {
            const progress = {
              position, identity: undefined as SourceIdentity | undefined,
              waits,
            };
            let broke = false;
            // A block that broke off is picked up from the byte it reached by the transfer below.
            try { await writeBlocks(res, remoteReadAhead, key, first, position, last, open, controller.signal, progress); }
            catch { broke = true; }
            position = progress.position;
            if (res.destroyed) return;
            if (!broke && position > last) return void res.end();
            // The rest is the film itself, as one ordinary transfer from where the blocks end.
            if (!broke && !await stillReading(res)) return;
            awaitSource();
            const rest = await open(`bytes=${position}-${asked ?? ""}`, controller.signal);
            sourceArrived();
            // The rest must start at the next byte of the same version and reach the promised end;
            // anything past it is not sent.
            const answered = parseContentRange(rest.headers.get("content-range"));
            if (rest.status !== 206 || answered?.start !== position || answered.end < last || !rest.body
              || !continues(progress.identity ?? { size: first.size }, identityOf(rest))) { discard(rest.body); res.destroy(); return; }
            await sendExactly(counted(rest.body), res, last - position + 1, controller.signal);
          } catch { if (!res.writableEnded) res.destroy(); }
          return;
        }
      }
      let upstream: Response;
      awaitSource();
      try {
        upstream = await mediaSources.open(resource.stream, owner, {
          method: req.method === "HEAD" ? "HEAD" : "GET",
          ...(req.headers.range ? { range: String(req.headers.range) } : {}),
        }, controller.signal);
      } catch (error) {
        return openFailed(error);
      }
      sourceArrived();
      if (res.destroyed || res.writableEnded || controller.signal.aborted) { discard(upstream.body); return; }
      try { mediaSources.assertCurrent(resource.stream, owner); }
      catch { discard(upstream.body); throw new ResourceError(404, "RESOURCE_NOT_FOUND"); }
      if (upstream.status === 416) {
        discard(upstream.body);
        const range = upstream.headers.get("content-range");
        if (range && /^bytes \*\/\d+$/.test(range)) res.setHeader("content-range", range);
        return void res.status(416).end();
      }
      if (![200, 206].includes(upstream.status)) { discard(upstream.body); throw new AppError("The media server is unavailable.", "err.mediaServerUnavailable", 502); }
      res.status(upstream.status);
      for (const name of ["content-type", "content-length", "content-range", "accept-ranges"]) {
        const value = upstream.headers.get(name);
        if (value) res.setHeader(name, name === "content-type" ? servedMediaType(value) : value);
      }
      if (req.method === "HEAD" || !upstream.body) { discard(upstream.body); return void res.end(); }
      // The stream pipeline on this response is what crosses Node's default of ten `close`
      // listeners. One slot, not a raised global default.
      res.setMaxListeners(res.getMaxListeners() + 1);
      try { await pipeline(Readable.fromWeb(counted(upstream.body) as never), res, { signal: controller.signal }); }
      catch { if (res.headersSent) res.destroy(); else throw new AppError("The media server is unavailable.", "err.mediaServerUnavailable", 502); }
      return;
    }
    let stream = resource.stream;
    if (typeof req.params.signed === "string") {
      const url = openMediaUrl(resource.id, req.params.signed);
      if (!url) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
      const child = new URL(url);
      if (!["http:", "https:"].includes(child.protocol) || child.username || child.password) throw new Error("Unsupported playlist resource.");
      const headers = redirectedHeaders(stream.behaviorHints?.proxyHeaders?.request ?? {}, new URL(stream.url!), child);
      stream = { ...stream, url: child.toString(), behaviorHints: { ...stream.behaviorHints, proxyHeaders: { request: Object.fromEntries(headers) } } };
    }
    const raw = stream.url!;
    const sendRewrittenPlaylist = (text: string, baseUrl: string, status: number) => {
      const proxied = (value: string) => {
        const child = new URL(value, baseUrl);
        if (!["http:", "https:"].includes(child.protocol) || child.username || child.password) throw new Error("Unsupported playlist resource.");
        const path = mediaChildPath(resource.parent ?? resource.id, child.toString());
        const url = `${path}${internal ? `?token=${INTERNAL_TOKEN}` : ""}`;
        if (!grant) return url;
        // A TV addon's player reaches the NAS through its public address, which may sit
        // under a reverse-proxy prefix that a root-relative child would lose.
        const publicBase = grant.playbackId.startsWith("addon-") ? addonBaseUrl(req) : undefined;
        return airplayAccess.url(grant.playbackId, publicBase ? `${publicBase}${url}` : url);
      };
      const playlist = rewritePlaylist(text, proxied, (value) => safeSourceText(value, stream) ?? "");
      if (res.destroyed || res.writableEnded) return;
      res.status(status).type("application/vnd.apple.mpegurl").setHeader("cache-control", "private, no-store").send(playlist);
    };
    const findOwner = () => [...playbackOwners].find(([, value]) => value.resourceId === (resource.parent ?? resource.id))?.[0];
    const ownedSession = findOwner();
    // A conversion's read is opened before the route that started it has registered the session,
    // and it lasts the whole film. Asked once up front, it would never be credited to anyone.
    let owner = ownedSession;
    const ownerNow = () => (owner ??= findOwner()) ?? addonPlayback;
    const { awaitSource, sourceArrived, waits } = sourceWaits(ownerNow);
    if (ownedSession && !opening) {
      playback.touch(ownedSession);
      const heartbeat = setInterval(() => playback.touch(ownedSession), 30_000);
      res.once("close", () => clearInterval(heartbeat));
    }
    if (raw.startsWith("file://")) {
      const relative = raw.slice(7);
      // FFmpeg and AirPlay read this without a cookie, so the request names no viewer: the
      // path was resolved for a session before the resource the read follows existed.
      const target = await libraryTarget(relative, currentUser(req));
      countBytes(res, { source: "library", provider: "knihovna", title: path.basename(relative), kind: "other" }, ownerNow);
      const patched = path.basename(target).startsWith(".") ? undefined : await seekIndexPatches.patched(target).catch(() => undefined);
      if (patched) return void await sendPatched(req, res, target, patched);
      const options: BufferedSendFileOptions = { root: path.dirname(target), acceptRanges: true, dotfiles: "deny", highWaterMark: MEDIA_READ_BUFFER };
      return void res.sendFile(path.basename(target), options, (error) => {
        if (error && !res.headersSent) res.status(404).end();
      });
    }
    const sourceUrl = await validateRemoteUrl(raw);
    // A client gone while the address was checked starts nothing at the source.
    if (left.signal.aborted || res.destroyed) return;
    // The server's own opening read is no viewer's traffic: the player's reads of it are.
    if (!opening) countBytes(res, playbackMeta(stream), ownerNow);
    // What the opening read meets says nothing the player should be held back by: it is only an
    // attempt, and the player's own read asks again.
    const noteQuiet = (key: string) => { if (!opening) noteSourceQuiet(key); };
    const cacheKey = `${resource.parent ?? resource.id}:${typeof req.params.signed === "string" ? req.params.signed : ""}`;
    // Kept under the link itself, not the session's resource: the film's header is read by the
    // probe, then by the player, and again by the next session, and each would follow the redirect.
    // Under the request headers too: the same address may lead each account somewhere else.
    const landingKey = typeof req.params.signed === "string" ? undefined : JSON.stringify([raw, stream.behaviorHints?.proxyHeaders?.request ?? {}]);
    // Only an answer that was looked at and found to be a file may start a record: a playlist
    // told apart by its first bytes looks like any other answer to a HEAD or a read further in.
    // An answer that was not looked at may still keep a record it came from alive.
    const rememberLanding = (url: string, looked: boolean) => {
      if (!landingKey) return;
      if (!looked) {
        if (url && sourceLanding.get(landingKey) === url) sourceLanding.put(landingKey, url);
        return;
      }
      if (!url || url === sourceUrl.toString()) sourceLanding.forget(landingKey);
      else sourceLanding.put(landingKey, url);
    };
    const forgetLanding = () => { if (landingKey) sourceLanding.forget(landingKey); };
    // The link had a record when this read began, so it has been seen to be a file: what the
    // source answers after that record ran out may replace it without being looked at again.
    const knownFile = landingKey !== undefined && sourceLanding.get(landingKey) !== undefined;
    const fetchSource = async (
      init: RequestInit,
      signal: AbortSignal,
      abortedByClient: () => boolean,
      waitMs: number,
      recordSuccess: boolean,
      // A read nobody has asked for yet (see readLeadBeside) follows the landing but never
      // changes it: a host that turns down a second connection says nothing about the address.
      speculative = false,
    ): Promise<Response> => {
      const landed = landingKey ? sourceLanding.get(landingKey) : undefined;
      if (!landed || landed === raw) {
        if (landed && landingKey && !speculative) sourceLanding.forget(landingKey);
        return safeFetch(raw, { ...init, signal });
      }
      log("DEBUG", "Asking where the source last redirected to", { req: req.id, range: (init.headers && new Headers(init.headers).get("range")) ?? "whole file" });
      const phase = new AbortController();
      const timer = setTimeout(() => phase.abort(), Math.max(1, Math.ceil(waitMs / 2)));
      try {
        const response = await safeFetch(landed, {
          ...init,
          headers: redirectedHeaders(init.headers ?? {}, sourceUrl, new URL(landed)),
          signal: AbortSignal.any([signal, phase.signal]),
        });
        // A link that has run out is often answered with a page saying so, and with 200.
        const answered = response.headers.get("content-type") ?? "";
        const page = servedMediaType(answered) !== answered || /^application\/json\b/i.test(answered);
        if ([200, 206].includes(response.status) && !page) {
          if (!speculative) rememberLanding(response.url, recordSuccess || knownFile);
          return response;
        }
        if (response.status === 416) return response;
        await response.body?.cancel().catch(() => undefined);
        if (speculative) return response;
        sourceLanding.forget(landingKey!);
        log("INFO", "The remembered address stopped answering, asking the source again", { req: req.id, status: response.status, ...(page ? { answer: "a page, not a file" } : {}) });
      } catch (error) {
        if (abortedByClient()) throw error;
        if (speculative) throw phase.signal.aborted && !signal.aborted ? new LandingSilent("The remembered address never answered.") : error;
        sourceLanding.forget(landingKey!);
        const reason = error instanceof Error && error.name === "AbortError"
          ? "timed out waiting for headers"
          : "the request failed before headers";
        log("INFO", "The remembered address stopped answering, asking the source again", { req: req.id, reason });
      } finally {
        clearTimeout(timer);
      }
      return safeFetch(raw, { ...init, signal });
    };
    const askedRange = String(req.headers.range ?? "");
    let alreadySent = 0;
    /** The version the bytes already sent belong to: whatever follows them must continue it. */
    let sentIdentity: SourceIdentity | undefined;
    /** The validators of the version a cached start was read under, when it carried none. */
    let sentGeneration: SourceIdentity | undefined;
    // Blocks are kept under the source itself, not under the resource that read them: the
    // detail's probe of a film and the player's session reach it through different resources,
    // and the player's first reads are the very bytes the probe has just read.
    const blockKey = `addon:${createHash("sha256").update(JSON.stringify([raw, stream.behaviorHints?.proxyHeaders?.request ?? {}])).digest("hex")}`;
    /** Reads the WEBKIT_LEAD bytes before `start` into a block beside `read`, once the source has
     *  answered the read itself: the probes WebKit sends just behind where its read starts are
     *  then answered from it. A source that refuses this second connection, or answers it with
     *  anything but those bytes, keeps the lead inside the read from then on. */
    const readLeadBeside = (read: SharedRead, start: number, sourceKey: string): void => {
      const from = Math.max(0, start - WEBKIT_LEAD);
      // A block that already holds, or is reading, any of these bytes for this playback is left to
      // answer for them.
      if (remoteReadAhead.overlaps(blockKey, from, start - 1, sourceKey)) return;
      const proxyHeaders = stream.behaviorHints?.proxyHeaders?.request ?? {};
      const open: OpenRange = async (range, signal) => {
        // The read's own answer first: its first byte is what the player waits for.
        try { await read.ready; } catch { throw new SharedReadUnusable(); }
        log("DEBUG", "Asking the source", { req: req.id, range, beside: true });
        // Probes behind the read wait on this block: a host that holds a second connection back
        // rather than turning it down must not keep them waiting long.
        const waiting = new AbortController();
        const timer = setTimeout(() => waiting.abort(), LEAD_BESIDE_HEADER_MS);
        try {
          return await fetchSource({ method: "GET", headers: { ...proxyHeaders, range } }, AbortSignal.any([signal, waiting.signal]),
            () => signal.aborted, LEAD_BESIDE_HEADER_MS, false, true);
        }
        // Stopped here, because the playback stopped: nothing the source did.
        catch (error) { if (signal.aborted) throw new SharedReadUnusable(); throw error; }
        finally { clearTimeout(timer); }
      };
      const alone = (reason: string) => {
        if (leadAlone.size >= 1024) leadAlone.clear();
        leadAlone.add(cacheKey);
        log("DEBUG", "The source did not answer the bytes before a read beside it", { req: req.id, reason });
      };
      // A lead whose body stalls fails as soon as a lead whose headers never come does.
      remoteReadAhead.fill(blockKey, from, open, start - from, sourceKey, { idleMs: LEAD_BESIDE_HEADER_MS, speculative: true }).then(async (block) => {
        // A body that breaks off counts as much as a refusal; a playback that stopped, or a lead
        // given up for a direct read of the same film, does not.
        if (!await remoteReadAhead.settled(block) && block.users.has(sourceKey) && !block.yielded) alone(String((block.failed as Error | undefined)?.message ?? block.failed));
      }, (error: unknown) => {
        if (error instanceof ReadAheadFull || error instanceof SharedReadUnusable) return;
        alone(error instanceof Error ? error.message : String(error));
      });
    };
    // An internal ranged read is served from bounded blocks: a demuxer jumping between a film's
    // header and an index at its end asks the host for each block once, not once per jump. A
    // playlist, or a host that answers a bounded read with anything but that part of the file,
    // keeps the ordinary transfer below.
    // A host that has gone quiet is left to the ordinary transfer, which asks it once with the
    // short header wait.
    // A WebKit player's probe that no shared read or cached answer holds takes the same blocks.
    // Whose the reads are, so that a playback that stops stops the blocks only it wanted.
    const user = resource.parent ?? resource.id;
    /** The version the source served last: kept bytes of any other are not served. */
    const currentIdentity = () => remoteReadAhead.identityOf(blockKey);
    const probe = !internal && req.method === "GET" && webkitPlayer(req) ? /^bytes=(\d+)-(\d+)$/.exec(askedRange) : null;
    const webkitProbe = !!probe && Number(probe[1]) > 0 && Number(probe[2]) >= Number(probe[1])
      && Number(probe[2]) - Number(probe[1]) + 1 <= PROBE_BYTES
      && !sharedReads.covers(cacheKey, Number(probe[1]), Number(probe[2]), currentIdentity()) && !rangeCache.get(cacheKey, askedRange);
    // A player's bounded read whose every byte the blocks already hold is answered from them.
    const bounded = !internal && req.method === "GET" ? /^bytes=(\d+)-(\d+)$/.exec(askedRange) : null;
    const heldRead = !!bounded && Number(bounded[2]) >= Number(bounded[1])
      && remoteReadAhead.holds(blockKey, Number(bounded[1]), Number(bounded[2]), user);
    const wanted = ((internal && !opening && !headerRead) || webkitProbe || heldRead) && req.method === "GET" && !unblockable.has(cacheKey) && !sourceIsQuiet(resource.parent ?? resource.id)
      && !/\.(m3u8|mpd)$/i.test(new URL(raw).pathname)
      ? /^bytes=(\d+)-(\d*)$/.exec(askedRange) : null;
    if (wanted && (!wanted[2] || Number(wanted[2]) >= Number(wanted[1]))) {
      const key = blockKey;
      const proxyHeaders = stream.behaviorHints?.proxyHeaders?.request ?? {};
      let silent = false;
      let landingIsFile = false;
      const quietNow = (error: unknown): unknown => {
        noteQuiet(resource.parent ?? resource.id);
        log("WARN", "The source did not respond", { req: req.id, url: raw, range: askedRange, reason: `no response within ${SOURCE_HEADER_MS / 1000} s`, attempts: 1 });
        return error;
      };
      // The same header wait as the ordinary transfer: a host that never answers is given up on
      // once, and marked quiet, rather than waited out here and then again below.
      const open: OpenRange = async (range, signal) => {
        log("DEBUG", "Asking the source", { req: req.id, range, block: true });
        // A player's dropped reads of this film let go of the source before it is asked again.
        if (webkitProbe) sharedReads.letGo(cacheKey);
        const deadline = Date.now() + SOURCE_HEADER_MS;
        const waiting = new AbortController();
        const timer = setTimeout(() => { silent = true; waiting.abort(); }, SOURCE_HEADER_MS);
        const ask = () => fetchSource(
          { method: "GET", headers: { ...proxyHeaders, range } },
          AbortSignal.any([signal, waiting.signal]),
          () => res.destroyed || res.writableEnded,
          Math.max(0, deadline - Date.now()),
          landingIsFile,
        );
        try {
          const response = await ask();
          // A conversion's read turned away by a host that allows one connection, while a dropped
          // direct read of the film still holds it: that read lets go, and the host is asked again.
          if (!internal || !BUSY_STATUSES.has(response.status) || !sharedReads.letGoAll(user)) return response;
          void response.body?.cancel().catch(() => undefined);
          log("DEBUG", "A conversion's read was turned away while a direct read held the source; asking again", { req: req.id, range, status: response.status });
          await sleep(REFUSAL_RETRY_MS);
          return await ask();
        }
        finally { clearTimeout(timer); }
      };
      const start = Number(wanted[1]);
      const asked = wanted[2] ? Number(wanted[2]) : undefined;
      // A read the blocks held when it came takes only them: a block gone since is not read
      // again here, block by block, but by the ordinary transfer from the first byte missing.
      const blockOpen: OpenRange = heldRead ? async () => { throw new BlocksGone(); } : open;
      let first: ReadAheadBlock | undefined;
      // Only a source this request has asked itself says where it leads now.
      const askedHere = !remoteReadAhead.find(key, start, user);
      awaitSource();
      try {
        // A demuxer's block starts at the 64 KiB boundary below what it asked for, which is where
        // a WebKit player asks for the same part of the film.
        first = webkitProbe && !heldRead
          ? await remoteReadAhead.take(key, start, open, Math.max(0, start - PROBE_BLOCK_LEAD), PROBE_BLOCK, user, left.signal)
          : await remoteReadAhead.take(key, start, blockOpen, start - start % WEBKIT_ALIGN, remoteReadAhead.blockBytes, user, left.signal);
        // A client that left before the answer: the block may not even have one yet.
        if (left.signal.aborted || res.destroyed) return;
        // A size that only echoes the block asked for is never advertised as the file's: the
        // ordinary transfer asks for the rest and is told the real one.
        if (!first.sizeTold) {
          // Its block would only compete with the ordinary transfer for a host's one connection.
          remoteReadAhead.abandon(key, first);
          throw new Superseded();
        }
        // Judged on where the host really answered from: a redirect may lead to a manifest.
        if ((first.contentType && PLAYLIST_TYPE.test(first.contentType)) || /\.(m3u8|mpd)$/i.test(new URL(first.url || raw).pathname)) throw new UnexpectedAnswer();
        if (start === 0 && rangeStartsAtZero(askedRange)
          && playlistPrefixState(await readAheadPrefix(remoteReadAhead, first, res)) === "playlist") throw new UnexpectedAnswer();
        if (res.destroyed) return;
        landingIsFile = true;
        if (askedHere) rememberLanding(first.url, true);
      } catch (error) {
        if (error instanceof RangeNotSatisfiable) {
          if (error.contentRange && /^bytes \*\/\d+$/.test(error.contentRange)) res.setHeader("content-range", error.contentRange);
          return void res.status(416).end();
        }
        if (error instanceof UnexpectedAnswer) {
          if (unblockable.size >= 1024) unblockable.clear();
          unblockable.add(cacheKey);
          remoteReadAhead.forget(key);
          forgetLanding();
        }
        if (error instanceof Superseded && !res.destroyed) log("DEBUG", "The blocks could not answer for the file's version or size; asking the source", { req: req.id, range: askedRange });
        if (silent) throw quietNow(error);
        // A playback that stopped meanwhile stopped the block too: nobody is left to ask for.
        if (res.destroyed || res.writableEnded) return;
        // Anything else -- a dropped connection, a refused read -- is left to the ordinary
        // transfer and its retries.
        first = undefined;
      }
      if (first) {
        if (res.destroyed || res.writableEnded) return;
        const last = Math.min(asked ?? first.size - 1, first.size - 1);
        if (start > last) {
          res.setHeader("content-range", `bytes */${first.size}`);
          return void res.status(416).end();
        }
        const progress: { position: number; identity?: SourceIdentity; waits: (waiting: boolean) => void } = {
          position: start, waits,
        };
        let broke = false;
        // A media server's read near the end of the file is kept to its end (see READ_AHEAD_TAIL).
        const tail = internal && !heldRead && last === first.size - 1 && first.size - start <= READ_AHEAD_TAIL;
        try { await writeBlocks(res, remoteReadAhead, key, first, start, last, blockOpen, left.signal, progress, heldRead ? Number.POSITIVE_INFINITY : READ_AHEAD_BLOCKS, user, tail); }
        // A block the host cut short is picked up below, from the byte it stopped at, by the
        // ordinary transfer and its resumes.
        catch (error) {
          // A later block the host never answered is the same silence as a first one: one wait.
          if (silent) {
            quietNow(error);
            if (res.headersSent) return void res.destroy();
            throw error;
          }
          broke = true;
        }
        if (res.destroyed) return;
        if (!broke && progress.position > last) {
          if (heldRead) log("DEBUG", "Served a read from blocks already held", { req: req.id, range: askedRange });
          else if (webkitProbe) log("DEBUG", "Answered a probe from read-ahead blocks", { req: req.id, range: askedRange });
          return void res.end();
        }
        if (!broke && !await stillReading(res)) return;
        alreadySent = progress.position - start;
        sentIdentity = progress.identity;
      }
    }
    // A block of the film still coming in that nobody reads (the rest of a file a probe read in
    // one, up to 8 MiB) lets go of the source before the TV's or a browser's read asks it: a host
    // that allows one connection would turn the player away. WebKit's reads use blocks of their own.
    if (req.method === "GET" && !internal && !alreadySent && !webkitPlayer(req)) remoteReadAhead.yieldTo(blockKey);
    // A player's own reads of the film share one read of the source (see SharedRemoteReads).
    const sharedRange = req.method === "GET" && (!internal || opening) && !alreadySent ? /^bytes=(\d+)-(\d*)$/.exec(askedRange) : null;
    let shared: { read: SharedRead; reader: SharedReader } | undefined;
    let sharedFrom = 0;
    /** Another read of the film has just let go of the source for this request. */
    let tookOver = false;
    /** Kept bytes this request starts with, before the shared read from where they end. */
    let pinnedStart: KeptStart | undefined;
    /** Settles once the kept bytes are written (true) or the response closed under them (false). */
    let keptWritten: Promise<boolean> = Promise.resolve(true);
    /** Sends the head for the whole range asked for and the kept bytes it starts with; returns the
     *  last byte promised. What follows them must follow on exactly, or the response is cut:
     *  it must never end short of what its head promised. */
    const sendKept = (kept: KeptStart): number => {
      const { answer } = kept;
      const first = Number(sharedRange?.[1]);
      const last = Math.min(sharedRange?.[2] ? Number(sharedRange[2]) : answer.size - 1, answer.size - 1);
      // Sent once: a read that joined another for the rest and had to ask for it itself after all.
      if (res.headersSent) return last;
      res.status(206);
      if (answer.contentType) res.setHeader("content-type", servedMediaType(answer.contentType));
      res.setHeader("accept-ranges", "bytes");
      res.setHeader("content-range", `bytes ${first}-${last}/${answer.size}`);
      res.setHeader("content-length", String(last - first + 1));
      // Written as the reader takes them, while the source is asked for the rest; what follows
      // waits for them (see keptWritten).
      keptWritten = (async () => {
        try {
          for (const part of kept.parts) {
            if (res.destroyed) return false;
            if (!res.write(part) && !await waitForDrainOrClose(res)) return false;
          }
          return true;
        } finally {
          // Written or given up: the bytes go now, not when the response closes.
          kept.release();
          kept.parts = [];
          res.off("close", kept.release);
        }
      })();
      log("DEBUG", "Served the start of a read from the bytes a read kept", { req: req.id, range: askedRange, bytes: kept.length });
      return last;
    };
    const cachedAnswer = req.method === "HEAD" || alreadySent ? undefined : rangeCache.get(cacheKey, askedRange);
    // An answer kept from another version of the file than the source serves now is not used.
    const cached = cachedAnswer && compatible(merged(cachedAnswer.identity, cachedAnswer.generation), currentIdentity()) ? cachedAnswer : undefined;
    if (!cached && sharedRange && (!sharedRange[2] || Number(sharedRange[2]) >= Number(sharedRange[1]))) {
      const start = Number(sharedRange[1]);
      const joined = sharedReads.join(cacheKey, start, sharedRange[2] ? Number(sharedRange[2]) : undefined, currentIdentity());
      // A request that leaves while it waits for bytes must not keep the read alive.
      if (joined) res.once("close", () => joined.read.detach(joined.reader));
      const outcome = joined ? await serveShared(res, joined, start, sharedRange[2] ? Number(sharedRange[2]) : undefined) : "unused";
      if (outcome === "served") {
        log("DEBUG", "Served a read from the source read already open", { req: req.id, range: askedRange });
        return;
      }
      if (typeof outcome === "object") {
        tookOver = true;
        alreadySent = outcome.sent;
        if (alreadySent) {
          sentIdentity = outcome.answer.identity;
          sentGeneration = outcome.answer.generation;
        }
        log("DEBUG", "Another reader held the shared read back, asking the source for the rest", { req: req.id, range: askedRange, bytes: alreadySent });
      }
      if (res.destroyed || res.writableEnded) return;
      // Only an open-ended read opens one: a bounded probe asks the source for its 64 KiB and no
      // more, so a main read that joined it would wait for nothing it could use.
      const askedEnd = sharedRange[2] ? Number(sharedRange[2]) : undefined;
      if (!alreadySent && (askedEnd === undefined || askedEnd - start + 1 > PROBE_BYTES)) {
        const webkit = webkitPlayer(req);
        // The bytes just before the read come from a block of their own, asked for once the read
        // itself has its answer: the read's first byte then waits on the source's answer alone,
        // not on a lead carried through a connection that is only starting up. A host that will
        // not have that second connection, AirPlay, and an unknown landing keep the lead inside
        // the read (see WEBKIT_LEAD).
        const sourceKey = resource.parent ?? resource.id;
        const besideRead = webkit && start > 0 && !leadRefused.has(cacheKey) && !leadAlone.has(cacheKey)
          && !/AppleCoreMedia/.test(String(req.headers["user-agent"] ?? ""))
          && !unblockable.has(cacheKey) && !sourceIsQuiet(sourceKey)
          && !((refusingSources.get(sourceKey) ?? 0) > Date.now() - REFUSING_MS)
          && !/\.(m3u8|mpd)$/i.test(new URL(raw).pathname);
        // A WebKit read that starts in the kept start of a read whose bytes after it are gone gets
        // those at once, and the source is asked only for the rest: WebKit sends two or three
        // such reads in one seek, each a little further on.
        const kept = webkit && !keptAlone.has(cacheKey) && !/AppleCoreMedia/.test(String(req.headers["user-agent"] ?? ""))
          ? sharedReads.pinned(cacheKey, start, askedEnd, currentIdentity()) : undefined;
        if (kept) res.once("close", kept.release);
        // A read already going on from where the kept bytes end -- the one an earlier read of
        // this seek opened -- takes over from them, and the source is asked for nothing.
        const onward = kept ? sharedReads.join(cacheKey, kept.end, askedEnd, versionOf(kept.answer)) : undefined;
        if (kept && onward) {
          res.once("close", () => onward.read.detach(onward.reader));
          const last = sendKept(kept);
          let answer: SharedReadAnswer | undefined;
          try { answer = await onward.read.ready; } catch { answer = undefined; }
          if (answer && answer.size === kept.answer.size && continues(kept.answer.identity ?? {}, answer.identity ?? {}) && compatible(versionOf(kept.answer), versionOf(answer)) && answer.end >= last && !res.destroyed) {
            if (!await keptWritten) return void onward.read.detach(onward.reader);
            log("DEBUG", "Served a read from the bytes a read kept and the read going on after them", { req: req.id, range: askedRange });
            return void await pipeShared(res, onward.read, onward.reader, last);
          }
          onward.read.detach(onward.reader);
          // A read that answered, but not for these bytes, is still someone's playback: a second
          // connection beside it could cost a one-connection host that one. The response is cut.
          if (answer || res.destroyed) return void res.destroy();
          // The read it joined went before the source answered it -- the request that opened it
          // left -- so this one asks for the rest itself, below.
        }
        if (kept) {
          sharedFrom = kept.end;
          shared = sharedReads.open(cacheKey, kept.end, kept.end, { end: askedEnd });
          if (shared) pinnedStart = kept;
          // The kept bytes are out already: without a read for the rest, the response can only be cut.
          else if (res.headersSent) return void res.destroy();
          // Not used after all: they stop counting against the budget at once, not when it closes.
          else {
            kept.release();
            kept.parts = [];
            res.off("close", kept.release);
          }
        }
        if (!shared) {
          sharedFrom = webkit && !leadRefused.has(cacheKey) && !besideRead ? Math.max(0, start - WEBKIT_LEAD) : start;
          shared = sharedReads.open(cacheKey, sharedFrom, start, { pin: webkit ? undefined : 0, end: askedEnd });
          if (shared && besideRead) readLeadBeside(shared.read, start, sourceKey);
        }
      }
      if (shared) {
        const { read, reader } = shared;
        res.once("close", () => { read.refuse(); read.detach(reader); });
      }
    }
    const held = shared ? undefined : cached;
    if (held) {
      // A reader that opens a film reads its header and stops; what it needs is here, and the
      // source hears nothing. Only a reader that keeps going is handed on to it, from where this
      // leaves off.
      res.status(held.status);
      for (const [name, value] of Object.entries(held.headers)) {
        res.setHeader(name, name.toLowerCase() === "content-type" ? servedMediaType(value) : value);
      }
      if (!res.write(held.bytes) && !await waitForDrainOrClose(res)) return;
      alreadySent = held.bytes.length;
      sentIdentity = held.identity;
      sentGeneration = held.generation;
      log("DEBUG", "Served a read the source had already answered", { req: req.id, range: askedRange || "whole file", bytes: alreadySent, whole: held.complete });
      if (held.complete) return void res.end();
      // The moment's grace is what tells a header probe from a reader that wants the film.
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (res.destroyed || res.writableEnded) return;
    }
    const headers: Record<string, string> = { ...stream.behaviorHints?.proxyHeaders?.request };
    if (req.headers.range) headers.range = req.headers.range;
    // A shared read for Safari starts a little before what it asked for (see WEBKIT_LEAD).
    if (shared && sharedFrom < Number(sharedRange?.[1])) headers.range = `bytes=${sharedFrom}-${sharedRange?.[2] ?? ""}`;
    // After kept bytes, the source is asked only for what follows them.
    if (pinnedStart) headers.range = `bytes=${pinnedStart.end}-${sharedRange?.[2] ?? ""}`;
    // Handed on from where the cached start left off, so the source is asked only for the rest.
    if (alreadySent) {
      // A read of the last bytes (`bytes=-N`), or a Range this does not read, names no start:
      // where its bytes start, the head sent says.
      const named = /^\s*bytes\s*=\s*(\d+)-(\d*)\s*$/i.exec(askedRange);
      const lastBytes = askedRange !== "" && !named;
      const heldRange = lastBytes ? parseContentRange(String(res.getHeader("content-range") ?? "")) : undefined;
      headers.range = heldRange ? `bytes=${heldRange.start + alreadySent}-${heldRange.end}`
        : lastBytes ? `bytes=${alreadySent}-`
        : `bytes=${Number(named?.[1] || 0) + alreadySent}-${named?.[2] ?? ""}`;
    }
    const controller = new AbortController();
    const headerWait = new AbortController();
    // The source transfer stops with this request -- until it is handed to a shared read, which
    // outlives the request and stops it when the read closes.
    const transfer = new AbortController();
    let handedOver = false;
    controller.signal.addEventListener("abort", () => { if (!handedOver) transfer.abort(); }, { once: true });
    const requestSignal = AbortSignal.any([transfer.signal, headerWait.signal]);
    // How many reads one film has open at the source at once is what a host that counts
    // connections reacts to, and nothing else in the log says it.
    const sourceKey = resource.parent ?? resource.id;
    openTransfers.set(sourceKey, (openTransfers.get(sourceKey) ?? 0) + 1);
    res.once("close", () => {
      const left = (openTransfers.get(sourceKey) ?? 1) - 1;
      if (left > 0) openTransfers.set(sourceKey, left); else openTransfers.delete(sourceKey);
    });
    const open = () => openTransfers.get(sourceKey) ?? 0;
    const openedAt = Date.now();
    log("DEBUG", "Asking the source", { req: req.id, range: headers.range ?? "whole file", open: open() });
    // The kept bytes go out at once, under the head for the whole range, while the source is
    // asked for the rest. What it answers must follow on from them exactly; anything else cuts
    // the response, which must never end short of what its head promised.
    const promisedLast = pinnedStart ? sendKept(pinnedStart) : 0;
    // A player's dropped reads of this film let go of the source before it is asked again; a
    // read this request opened has already made them.
    if (!internal && !shared) sharedReads.letGo(cacheKey);
    const refusing = (refusingSources.get(sourceKey) ?? 0) > Date.now() - REFUSING_MS;
    if (refusing && !await pauseUnlessClosed(res, sleep(REFUSING_HOLD_MS))) return;
    let headerTimedOut = false;
    const quiet = sourceIsQuiet(resource.parent ?? resource.id);
    const headerTimeoutMs = quiet ? SOURCE_QUIET_HEADER_MS : SOURCE_HEADER_MS;
    const headerDeadline = Date.now() + headerTimeoutMs;
    const headerTimeout = setTimeout(() => { headerTimedOut = true; headerWait.abort(); }, headerTimeoutMs);
    // Seek and stop close the previous Range. Without aborting here the old
    // upstream keeps downloading from the debrid host and starves the new one.
    //
    // `!res.writableEnded` is the whole point: this fires for a response that was cut, not one
    // that finished. Whoever tears a transfer down must therefore destroy it. `res.end()` sets
    // `writableEnded`, the abort never runs, and the source reads on until it times out -- which
    // shows up as a seek that buffers forever under load, not as an error anyone can find.
    // Callers that rely on this: the PlaybackManager release hook, and stopOwnedPlayback.
    res.on("close", () => { if (!res.writableEnded) controller.abort(); });
    // These hosts drop a connection now and then, on a range deep into a large file as
    // readily as on the first byte. Handing that straight to FFmpeg ends the conversion and
    // the viewer's seek with it, so a dropped request is asked again before it is given up on.
    let upstream: Response;
    let attempt = 1;
    /** Where the record of the source's versions stood when it was asked (see `superseded` below). */
    let askedAt = remoteReadAhead.mark();
    for (; ; attempt += 1) {
      awaitSource();
      try {
        upstream = await fetchSource(
          { method: req.method === "HEAD" ? "HEAD" : "GET", headers },
          requestSignal,
          () => res.destroyed || res.writableEnded || controller.signal.aborted,
          Math.max(0, headerDeadline - Date.now()),
          false,
        );
        break;
      }
      catch (error) {
        if (res.destroyed || res.writableEnded) {
          clearTimeout(headerTimeout);
          log("DEBUG", "The client closed the transfer", { req: req.id, url: raw, range: req.headers.range });
          return;
        }
        const reason = headerTimedOut ? `no response within ${headerTimeoutMs / 1000} s` : (error instanceof Error ? error.message : String(error));
        const cause = failureCode(error);
        // A host that refuses the connection outright answers in milliseconds, quiet or not, and
        // often does again a moment later. Failing at once would only send the player straight
        // back, so it is asked a few more times, further apart, within the header wait.
        const refused = headerTimedOut || controller.signal.aborted ? undefined : refusalCode(error);
        // A conversion's read refused while a dropped direct read of the film holds the source:
        // that read lets go before the next try (see BUSY_STATUSES).
        if (refused && internal && !opening) sharedReads.letGoAll(sourceKey);
        const wait = refused ? REFUSAL_RETRY_MS * 2 ** (attempt - 1) : SOURCE_RETRY_MS * attempt;
        // A timeout or a viewer who left is not worth repeating; a dropped connection is.
        if (attempt >= (refused ? (refusing ? 1 : REFUSAL_ATTEMPTS) : quiet ? 1 : SOURCE_ATTEMPTS) || headerTimedOut || controller.signal.aborted
          || (refused && Date.now() + wait >= headerDeadline)) {
          clearTimeout(headerTimeout);
          // Quiet is for a host that stops answering; one that refuses has already been asked enough.
          if (refused) {
            if (!opening) refusingSources.set(sourceKey, Date.now());
            while (refusingSources.size > 200) refusingSources.delete(refusingSources.keys().next().value!);
          } else noteQuiet(resource.parent ?? resource.id);
          log("WARN", "The source did not respond", { req: req.id, url: raw, range: req.headers.range, reason, ...(cause ? { cause } : {}), attempts: attempt, quiet, open: open(), ms: Date.now() - openedAt });
          // The kept bytes are out already: the response can only be cut.
          if (pinnedStart) { noteKeptAlone(cacheKey); return void res.destroy(); }
          throw error;
        }
        log("WARN", "The source dropped the request, asking again", { req: req.id, url: raw, range: req.headers.range, reason, ...(cause ? { cause } : {}), attempt, open: open() });
        if (!await pauseUnlessClosed(res, sleep(wait))) {
          clearTimeout(headerTimeout);
          log("DEBUG", "The client closed the transfer", { req: req.id, url: raw, range: req.headers.range });
          return;
        }
      }
    }
    clearTimeout(headerTimeout);
    // Turned away by a host that allows one connection while a dropped direct read of the film
    // still holds it: a conversion's read has that read let go, and asks once more.
    if (internal && !opening && BUSY_STATUSES.has(upstream.status) && sharedReads.letGoAll(sourceKey) && !res.destroyed) {
      await upstream.body?.cancel().catch(() => undefined);
      log("DEBUG", "A conversion's read was turned away while a direct read held the source; asking again", { req: req.id, status: upstream.status });
      if (!await pauseUnlessClosed(res, sleep(REFUSAL_RETRY_MS))) return;
      const waiting = new AbortController();
      const timer = setTimeout(() => waiting.abort(), SOURCE_HEADER_MS);
      try {
        upstream = await fetchSource({ method: req.method === "HEAD" ? "HEAD" : "GET", headers }, AbortSignal.any([requestSignal, waiting.signal]),
          () => res.destroyed || res.writableEnded || controller.signal.aborted, SOURCE_HEADER_MS, false);
      } catch (error) {
        if (res.destroyed || res.writableEnded) return;
        throw error;
      } finally { clearTimeout(timer); }
    }
    // A host that allows one connection may not have noticed yet that the other read closed its own.
    for (let again = 1; tookOver && BUSY_STATUSES.has(upstream.status) && again < REFUSAL_ATTEMPTS; again += 1) {
      await upstream.body?.cancel().catch(() => undefined);
      log("DEBUG", "The source is still busy with the read that let go; asking again", { req: req.id, status: upstream.status, attempt: again });
      if (!await pauseUnlessClosed(res, sleep(REFUSAL_RETRY_MS * 2 ** (again - 1)))) return;
      const waiting = new AbortController();
      const timer = setTimeout(() => waiting.abort(), SOURCE_HEADER_MS);
      try {
        upstream = await fetchSource({ method: "GET", headers }, AbortSignal.any([requestSignal, waiting.signal]),
          () => res.destroyed || res.writableEnded || controller.signal.aborted, SOURCE_HEADER_MS, false);
      } catch (error) {
        if (res.destroyed || res.writableEnded) return;
        throw error;
      } finally { clearTimeout(timer); }
    }
    if (attempt > 1) log("INFO", "The source answered after dropping the request", { req: req.id, range: req.headers.range, attempts: attempt, open: open(), ms: Date.now() - openedAt });
    // It answered, so it is not the host that has stopped talking to us.
    quietSources.delete(resource.parent ?? resource.id);
    refusingSources.delete(sourceKey);
    if (res.destroyed || res.writableEnded) {
      await upstream.body?.cancel().catch(() => undefined);
      return;
    }
    if (pinnedStart) {
      const answered = parseContentRange(upstream.headers.get("content-range"));
      if (!shared || upstream.status !== 206 || !answered || answered.start !== pinnedStart.end || answered.end < promisedLast
        || (answered.total !== pinnedStart.answer.size && answered.total !== pinnedStart.answer.echoedTotal) || !continues(pinnedStart.answer.identity ?? {}, asAnswered(pinnedStart.answer, identityOf(upstream))) || !compatible(versionOf(pinnedStart.answer), asAnswered(pinnedStart.answer, identityOf(upstream)))
        || PLAYLIST_TYPE.test(upstream.headers.get("content-type") ?? "")
        || /\.(m3u8|mpd)$/i.test(new URL(upstream.url || raw).pathname) || !upstream.body) {
        await upstream.body?.cancel().catch(() => undefined);
        shared?.read.refuse();
        // A host that caps what it answers, say, would fail the same way each time.
        noteKeptAlone(cacheKey);
        log("WARN", "The source handed on the wrong part of the file", { req: req.id, url: raw, status: upstream.status, range: headers.range, answered: upstream.headers.get("content-range") });
        return void res.destroy();
      }
    }
    // A read begun before the one asked for (see WEBKIT_LEAD) that the source answered with less
    // than it needed: some hosts cap every answer. The request is asked for as it was, once.
    if (shared && sharedFrom < Number(sharedRange?.[1]) && upstream.status === 206) {
      const asked = Number(sharedRange?.[1]);
      const answered = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(upstream.headers.get("content-range") ?? "");
      if (!answered || Number(answered[1]) !== sharedFrom || Number(answered[2]) < asked) {
        await upstream.body?.cancel().catch(() => undefined);
        shared.read.refuse();
        shared = undefined;
        if (leadRefused.size >= 1024) leadRefused.clear();
        leadRefused.add(cacheKey);
        log("WARN", "The source did not answer the earlier start, asking for the range itself", { req: req.id, url: raw, range: headers.range, answered: upstream.headers.get("content-range") });
        if (answered && asked >= Number(answered[3])) {
          res.setHeader("content-range", `bytes */${answered[3]}`);
          return void res.status(416).end();
        }
        headers.range = String(req.headers.range);
        const waiting = new AbortController();
        const timer = setTimeout(() => waiting.abort(), SOURCE_HEADER_MS);
        try {
          upstream = await fetchSource({ method: "GET", headers }, AbortSignal.any([transfer.signal, waiting.signal]),
            () => res.destroyed || res.writableEnded || controller.signal.aborted, SOURCE_HEADER_MS, false);
        } catch (error) {
          if (res.destroyed || res.writableEnded) return;
          log("WARN", "The source did not respond", { req: req.id, url: raw, range: headers.range, reason: error instanceof Error ? error.message : String(error), attempts: 1 });
          throw error;
        } finally { clearTimeout(timer); }
        if (res.destroyed || res.writableEnded) {
          await upstream.body?.cancel().catch(() => undefined);
          return;
        }
      }
    }
    if (upstream.status >= 400) log("WARN", "The source refused the request", { req: req.id, url: raw, status: upstream.status, range: req.headers.range });
    if (![200, 206].includes(upstream.status)) {
      await upstream.body?.cancel().catch(() => undefined);
      if (res.headersSent) return void res.destroy();
      if (upstream.status === 416) {
        const range = upstream.headers.get("content-range");
        if (range && /^bytes \*\/\d+$/.test(range)) res.setHeader("content-range", range);
        return void res.status(416).end();
      }
      return void res.status(502).setHeader("content-length", "0").end();
    }
    const contentType = upstream.headers.get("content-type") ?? "";
    if (/dash\+xml/i.test(contentType) || new URL(upstream.url).pathname.toLowerCase().endsWith(".mpd")) {
      await upstream.body?.cancel();
      throw new Error("DASH playlists are not supported by the media proxy.");
    }
    const playlistResponse = (body: BodyInit, status: number) => new Response(body, { status, headers: upstream.headers });
    const explicitPlaylist = /mpegurl/i.test(contentType) || new URL(upstream.url).pathname.toLowerCase().endsWith(".m3u8");
    if (explicitPlaylist) forgetLanding();
    if (req.method !== "HEAD" && explicitPlaylist) {
      sendRewrittenPlaylist(await readMediaText(upstream, 2 * 1024 * 1024, controller.signal), upstream.url, upstream.status);
      return;
    }
    let body: AsyncIterable<Uint8Array> | null = null;
    if (req.method === "GET" && !alreadySent && !explicitPlaylist && rangeStartsAtZero(askedRange) && upstream.body) {
      // A player's reads may already wait on a shared read this one opened: a body that never
      // comes holds them no longer than a source that stops sending would (see SharedRead).
      let sniffed: Awaited<ReturnType<typeof sniffPlaylist>>;
      try { sniffed = await sniffPlaylist(upstream.body, controller.signal, shared ? sharedReads.limits.silentMs : internal ? SOURCE_HEADER_MS : undefined); }
      catch (error) {
        shared?.read.refuse();
        if (res.destroyed || res.writableEnded) return;
        log("WARN", "The source sent nothing after its headers", { req: req.id, url: raw, range: headers.range ?? "whole file" });
        if (pinnedStart || res.headersSent) return void res.destroy();
        throw error;
      }
      if (sniffed.playlist) {
        forgetLanding();
        const response = playlistResponse(sniffed.stream, upstream.status);
        sendRewrittenPlaylist(await readMediaText(response, 2 * 1024 * 1024, controller.signal), upstream.url, upstream.status);
        return;
      }
      body = Readable.fromWeb(sniffed.stream as never);
    }
    // The source has just said which version of the film it serves. An answer that names another
    // version than the one recorded since it was asked for may be late (a slow opening read, say)
    // or only have lost a race to the first answer: nothing is served from it, and a request that
    // has sent nothing yet asks once more. Nor is anything served from an answer whose own lengths
    // disagree. A total that only echoes a bounded range asked for says nothing of the file's size.
    let answerIdentity: SourceIdentity;
    let namedRange: ContentRange | undefined;
    let published: SourceIdentity;
    let echoed = false;
    for (let again = false; ; again = true) {
      answerIdentity = identityOf(upstream);
      const answeredLength = upstream.headers.get("content-length");
      namedRange = upstream.status === 206 ? parseContentRange(upstream.headers.get("content-range")) : undefined;
      const askedEnd = /bytes=\d*-(\d+)/.exec(headers.range ?? "")?.[1];
      echoed = namedRange !== undefined && askedEnd !== undefined && namedRange.end === Number(askedEnd) && namedRange.total === namedRange.end + 1;
      published = { ...answerIdentity };
      if (echoed) delete published.size;
      const late = remoteReadAhead.superseded(blockKey, askedAt, published);
      const contradicts = !!namedRange && answeredLength !== null && Number(answeredLength) !== namedRange.end - namedRange.start + 1;
      if (!late && !contradicts) break;
      if (body) (body as Readable).destroy(); else void upstream.body?.cancel().catch(() => undefined);
      body = null;
      shared?.read.refuse();
      if (late && !again && !pinnedStart && !alreadySent && !res.headersSent) {
        // Asked once more as the request itself asked, on its own: whatever waited on the read it
        // opened has been sent to the source already.
        shared = undefined;
        if (req.headers.range) headers.range = String(req.headers.range); else delete headers.range;
        log("DEBUG", "The source answered with a version another answer replaced; asking again", { req: req.id, range: headers.range ?? "whole file" });
        askedAt = remoteReadAhead.mark();
        const waiting = new AbortController();
        const timer = setTimeout(() => waiting.abort(), SOURCE_HEADER_MS);
        try {
          upstream = await fetchSource({ method: req.method === "HEAD" ? "HEAD" : "GET", headers }, AbortSignal.any([transfer.signal, waiting.signal]),
            () => res.destroyed || res.writableEnded || controller.signal.aborted, SOURCE_HEADER_MS, false);
        } catch (error) {
          if (res.destroyed || res.writableEnded) return;
          throw error;
        } finally { clearTimeout(timer); }
        if (res.destroyed || res.writableEnded) { await upstream.body?.cancel().catch(() => undefined); return; }
        // The version changed, so the file may now end before the range asked for.
        if (upstream.status === 416) {
          await upstream.body?.cancel().catch(() => undefined);
          const range = upstream.headers.get("content-range");
          if (range && /^bytes \*\/\d+$/.test(range)) res.setHeader("content-range", range);
          return void res.status(416).end();
        }
        // Nor is it classified as a film again: anything but one is not served.
        if (![200, 206].includes(upstream.status) || PLAYLIST_TYPE.test(upstream.headers.get("content-type") ?? "")
          || /\.(m3u8|mpd)$/i.test(new URL(upstream.url || raw).pathname)) {
          await upstream.body?.cancel().catch(() => undefined);
          return void res.status(502).setHeader("content-length", "0").end();
        }
        continue;
      }
      log("INFO", late ? "The source answered late with a version already replaced" : "The source's answer contradicts its own length", { req: req.id, url: raw, range: headers.range ?? "whole file" });
      if (pinnedStart || alreadySent || res.headersSent) return void res.destroy();
      return void res.status(502).setHeader("content-length", "0").end();
    }
    if (!explicitPlaylist) rememberLanding(upstream.url, body !== null || knownFile);
    // Blocks of any other version go, and so do the reads of this resource still holding one;
    // what this request continues is checked below.
    if (!remoteReadAhead.observe(blockKey, published)) log("INFO", "The source now serves another version of the file", { req: req.id, url: raw });
    sharedReads.retire(cacheKey, published);
    // What was kept from before the source's first validator was known leaves with its version.
    const recorded = currentIdentity();
    if (validated(recorded)) {
      sharedReads.stamp(cacheKey, recorded!);
      rangeCache.stamp(cacheKey, recorded!);
    }
    // A total that only echoes the bounded range asked for is not passed on as the file's size
    // when the size is already known (see `echoed`).
    const knownSize = remoteReadAhead.sizeOf(blockKey);
    const shownTotal = echoed && namedRange && knownSize !== undefined && knownSize > namedRange.total ? knownSize : undefined;
    const shownRange = shownTotal !== undefined ? `bytes ${namedRange!.start}-${namedRange!.end}/${shownTotal}` : undefined;
    const echoTotal = shownTotal !== undefined ? namedRange!.total : undefined;
    /** What an answer says of the file, with a total that echoes this response's range read as the
     *  size known: the version checks then see the file, not the echo. */
    const unechoed = (response: Response): SourceIdentity => {
      const identity = identityOf(response);
      return echoTotal !== undefined && identity.size === echoTotal ? { ...identity, size: shownTotal } : identity;
    };
    if (echoTotal !== undefined) answerIdentity = unechoed(upstream);
    if (!alreadySent && !pinnedStart) {
      res.status(upstream.status);
      for (const name of ["content-type", "content-length", "content-range", "accept-ranges"]) {
        const value = upstream.headers.get(name);
        if (value) res.setHeader(name, name === "content-type" ? servedMediaType(value) : value);
      }
      if (shownRange) res.setHeader("content-range", shownRange);
    }
    // These hosts hand over a few seconds and then cut the stream. FFmpeg answers that by
    // reconnecting on its own -- another connection into a host that is counting them, and one
    // it usually refuses. The transfer is picked up here instead, from the byte it stopped at,
    // so what FFmpeg reads is one unbroken response.
    const asked = /^\s*bytes\s*=\s*(\d*)-(\d*)\s*$/i.exec(String(req.headers.range ?? ""));
    // A read of the last bytes (`bytes=-N`), or a Range this does not read, names no start: the
    // head sent says where its bytes start and end (a whole-file 200, from the start of the file).
    const lastBytes = req.headers.range !== undefined && (asked === null || asked[1] === "");
    const sentRange = lastBytes ? parseContentRange(String(res.getHeader("content-range") ?? "")) : undefined;
    const from = (lastBytes ? sentRange?.start ?? 0 : Number(asked?.[1] || 0)) + alreadySent;
    const until = lastBytes ? sentRange?.end : asked?.[2] ? Number(asked[2]) : undefined;
    /** A part of the last bytes whose head the proxy cannot read (a `bytes a-b/*` with no total):
     *  it is neither picked up nor kept, since nothing it can check places its bytes in the file. */
    const unplaced = lastBytes && res.statusCode === 206 && !sentRange;
    const answeredRange = upstream.status === 206 ? parseContentRange(upstream.headers.get("content-range")) : undefined;
    // A 206 without a length is held to the range it names: ending before it is a break, not the end.
    let expected = Number(upstream.headers.get("content-length") ?? "") || (answeredRange ? answeredRange.end - answeredRange.start + 1 : undefined);
    /** The version the whole response must stay in, and where it ends. */
    let original: SourceIdentity = answerIdentity;
    if (alreadySent) {
      // The head already promised a range; what the source hands on must be the very bytes that
      // come next, of the same version, and no more of them than were promised. A whole-file 200
      // (a cached start of the TV's read) promised the file's length.
      const head = parseContentRange(String(res.getHeader("content-range") ?? ""));
      const length = Number(res.getHeader("content-length") ?? NaN);
      const promised = head ?? (res.statusCode === 200 && Number.isSafeInteger(length) && length > 0 ? { start: 0, end: length - 1, total: length } : undefined);
      const before = merged(sentIdentity, promised ? { size: promised.total } : {});
      if (upstream.status !== 206 || !promised || !answeredRange || answeredRange.start !== from || answeredRange.end < promised.end
        || (answeredRange.total === echoTotal ? shownTotal : answeredRange.total) !== promised.total || !continues(before, answerIdentity)
        || !compatible(merged(before, sentGeneration), answerIdentity) || !upstream.body) {
        try { void upstream.body?.cancel().catch(() => undefined); } catch { /* already disturbed */ }
        log("WARN", "The source handed on the wrong part of the file", { req: req.id, url: raw, status: upstream.status, range: headers.range, answered: upstream.headers.get("content-range") });
        return void res.destroy();
      }
      expected = promised.end - from + 1;
      original = merged(before, answerIdentity);
    }
    /** The validators of the version this answer came under, when it carried none: what follows
     *  it must be of that version too, and what is kept of it leaves with it. */
    const generation = inherited(original, currentIdentity());
    body ??= upstream.body ? Readable.fromWeb(upstream.body as never) : null;
    if (!body) return res.end();
    if (shared) {
      const answered = answeredRange;
      if (upstream.status === 206 && answered && answered.start === sharedFrom && answered.end >= from) {
        const { read, reader } = shared;
        // A total that may only echo the end asked for is the file's size only when the size
        // already known agrees: otherwise the read ends there, but the film need not.
        const sizeTold = !echoed || knownSize === answered.total || shownTotal !== undefined;
        const answer: SharedReadAnswer = { size: shownTotal ?? answered.total, echoedTotal: shownTotal !== undefined ? answered.total : undefined, sizeTold, end: answered.end, contentType: upstream.headers.get("content-type") ?? undefined, identity: original, generation };
        // A request that asked for the rest of the file is asked for again the same way: a host
        // may serve open-ended ranges and turn bounded ones down (the TV coming back to a read).
        const openEnded = !sharedRange?.[2];
        // What this request gets is its own range, whatever the read began with, and never past
        // what it asked for, however much more the source hands over.
        const last = Math.min(until ?? answer.size - 1, answer.end, answer.size - 1);
        // After kept bytes the head has gone out with them.
        if (!pinnedStart) {
          res.status(206);
          res.setHeader("accept-ranges", "bytes");
          res.setHeader("content-range", `bytes ${from}-${last}/${answer.size}`);
          res.setHeader("content-length", String(last - from + 1));
        }
        const proxyHeaders = stream.behaviorHints?.proxyHeaders?.request ?? {};
        handedOver = true;
        read.controller.signal.addEventListener("abort", () => transfer.abort(), { once: true });
        /** Breaks of this read's transfer close together: the first is asked again at once. */
        let breaks = 0;
        let lastBreak = 0;
        read.feed(body, answer, async (at, signal, resumed) => {
          if (resumed) log("DEBUG", "Asking the source again for a shared read that is wanted again", { req: req.id, at, readers: read.readers.size });
          else {
            // One break is a hiccup and is picked up at once; a host that keeps breaking waits.
            // A break long after the last one is a new hiccup, not a host that keeps breaking.
            if (Date.now() - lastBreak > 30_000) breaks = 0;
            breaks += 1;
            lastBreak = Date.now();
            // The wait is main's flat one for a shared read (the ordinary transfer's grows with each break).
            if (breaks > 1) await sleep(SOURCE_RETRY_MS);
            log("WARN", "The transfer broke off, picking it up where it stopped", { req: req.id, url: raw, at, shared: true, readers: read.readers.size });
          }
          /** The header wait of a pick-up ran out: the host took the connection and never answered. */
          const waitOver = new Error("The source took the pick-up and never answered.");
          const range = openEnded ? `bytes=${at}-` : `bytes=${at}-${answer.end}`;
          /** Only the very next byte of the same version may follow; a host that hands over less than
           *  the rest is picked up again where it stops (the read itself ends at `answer.end`). */
          const picksUp = (next: Response | undefined): boolean => {
            const part = parseContentRange(next?.headers.get("content-range"));
            const told = next ? asAnswered(answer, identityOf(next)) : {};
            return next?.status === 206 && !!next.body && part?.start === at && (part.total === answer.size || part.total === answer.echoedTotal)
              && continues(answer.identity ?? {}, told) && compatible(versionOf(answer), told);
          };
          const ask = async (attempts = REFUSAL_ATTEMPTS, speculative = false, waitMs = SOURCE_HEADER_MS): Promise<Response> => {
            const waiting = new AbortController();
            const timer = setTimeout(() => waiting.abort(), waitMs);
            try {
              // A host that refuses the reconnect for a moment is asked again, as a first read is.
              for (let attempt = 1; ; attempt += 1) {
                try { return await fetchSource({ method: "GET", headers: { ...proxyHeaders, range } }, AbortSignal.any([signal, waiting.signal]), () => signal.aborted, SOURCE_HEADER_MS, false, speculative); }
                catch (error) {
                  if (waiting.signal.aborted && !signal.aborted) throw waitOver;
                  if (signal.aborted || !refusalCode(error) || attempt >= attempts) throw error;
                  await sleep(REFUSAL_RETRY_MS * 2 ** (attempt - 1));
                }
              }
            } finally { clearTimeout(timer); }
          };
          let again: Response;
          // A pick-up asked at once that the host is not ready for -- busy, still letting the
          // broken connection go -- gets the wait it always had, and one more try.
          if (!resumed && breaks === 1) {
            // Asked once at once; the refusals the old wait covered get that wait, then their tries.
            let first: Response | undefined;
            let landingSilent = false;
            // A host that took the connection and never answered has had its one header wait. The
            // attempt at once leaves the remembered address alone: a host still busy with the old
            // connection says nothing about it, and the source itself is not asked twice at once.
            try { first = await ask(1, true); } catch (error) {
              if (error === waitOver || signal.aborted) throw error;
              // A remembered address that never answered is let go of, and the source itself is
              // asked at once for the rest of the header wait: one header wait in all, as on main
              // (from the Grok review: asking the address again first cost about 45 s).
              if (error instanceof LandingSilent) {
                if (landingKey) sourceLanding.forget(landingKey);
                landingSilent = true;
              }
            }
            // Anything but the very next byte of the same version is the host still busy with the
            // old one, as a 503 is.
            if (landingSilent) again = await ask(REFUSAL_ATTEMPTS, false, Math.ceil(SOURCE_HEADER_MS / 2));
            else if (picksUp(first)) again = first!;
            else {
              try { void first?.body?.cancel().catch(() => undefined); } catch { /* already disturbed */ }
              await sleep(SOURCE_RETRY_MS);
              again = await ask();
            }
          } else again = await ask();
          if (!picksUp(again)) {
            try { void again.body?.cancel().catch(() => undefined); } catch { /* already disturbed */ }
            if (resumed && BUSY_STATUSES.has(again.status)) throw new SourceBusy();
            log("WARN", "The source handed on the wrong part of the file", { req: req.id, url: raw, at, shared: true, status: again.status, answered: again.headers.get("content-range") });
            throw new Error("The source handed on the wrong part of the file.");
          }
          // What the pick-up said of the version holds from now on: a later one must agree with it
          // too, so that no two pick-ups each continuing the first can still differ from each other.
          answer.identity = merged(answer.identity, identityOf(again));
          return Readable.fromWeb(again.body as never);
        }, SOURCE_RESUMES);
        // The kept bytes this response starts with go out first.
        if (!await keptWritten) return void read.detach(reader);
        await pipeShared(res, read, reader, last);
        return;
      }
      shared.read.refuse();
      // Asked from earlier than this request wanted, the answer is not this request's to hand on.
      if (sharedFrom < from && upstream.status === 206) {
        const dropped = body as Partial<Readable>;
        dropped.once?.("error", () => undefined);
        dropped.destroy?.();
        log("WARN", "The source handed on the wrong part of the file", { req: req.id, url: raw, status: upstream.status, range: headers.range, answered: upstream.headers.get("content-range") });
        return void res.destroy();
      }
    }
    let delivered = 0;
    // Worth keeping only while it is still short: a longer read is the picture going by.
    let keep: Buffer[] | undefined = req.method === "GET" && !unplaced ? [] : undefined;
    let kept = 0;
    const broken = breakCounter();
    // A source may let a connection die without closing it, above all one nobody read from for a
    // while. Only the wait for the source counts, never the time the player takes.
    let silent: NodeJS.Timeout | undefined;
    const unwatch = () => clearTimeout(silent);
    const watch = () => {
      unwatch();
      const current = body as Partial<Readable>;
      if (expected === undefined || unplaced || !current.destroy) return;
      silent = setTimeout(() => current.destroy!(new Error("The source stopped sending.")), SOURCE_SILENT_MS);
    };
    for (;;) {
      let broke: unknown;
      let waitingSince = performance.now();
      awaitSource();
      try {
        watch();
        for await (const chunk of body) {
          unwatch();
          const arrived = performance.now();
          const waited = internal ? 0 : arrived - waitingSince;
          sourceArrived();
          // Never more than was asked for: a source picking the transfer up runs to the end of the
          // file, and a body longer than the length already promised breaks the response itself.
          const piece = expected === undefined ? chunk as Buffer : (chunk as Buffer).subarray(0, expected - delivered);
          delivered += piece.length;
          if (keep) {
            kept += piece.length;
            if (kept > rangeCache.limit) keep = undefined; else keep.push(Buffer.from(piece));
          }
          if (piece.length && !res.write(piece) && !await waitForDrainOrClose(res)) return;
          // Which side this transfer waits on tells a slow source from an FFmpeg that cannot keep up.
          const taken = performance.now();
          const paced = ownerNow();
          if (paced) sourcePace.note(paced, waited, taken - arrived, piece.length);
          waitingSince = taken;
          if (expected !== undefined && delivered >= expected) break;
          awaitSource();
          watch();
        }
      } catch (error) { broke = error; }
      finally { unwatch(); }
      if (res.destroyed || res.writableEnded || controller.signal.aborted) {
        // What it read before it left is what the next one will ask for first.
        if (keep && !alreadySent && delivered && expected !== undefined) {
          rangeCache.put(cacheKey, askedRange, { status: upstream.status, headers: { ...answerHeaders(upstream), ...shownRange ? { "content-range": shownRange } : {} }, bytes: Buffer.concat(keep), complete: false, identity: original, generation });
        }
        log("DEBUG", "The client closed the transfer", { req: req.id, url: raw, range: req.headers.range });
        return;
      }
      const short = expected !== undefined && delivered < expected;
      if (!broke && !short) {
        if (keep && !alreadySent && expected !== undefined && delivered === expected) {
          rangeCache.put(cacheKey, askedRange, { status: upstream.status, headers: { ...answerHeaders(upstream), ...shownRange ? { "content-range": shownRange } : {} }, bytes: Buffer.concat(keep), complete: true, identity: original, generation });
        }
        break;
      }
      const resumed = broken(delivered);
      if (resumed > SOURCE_RESUMES || expected === undefined || !short || unplaced) {
        noteQuiet(resource.parent ?? resource.id);
        log("WARN", "The transfer from the source broke off", {
          req: req.id, url: raw, range: req.headers.range, delivered, expected, resumed: resumed - 1,
          reason: broke instanceof Error ? broke.message : broke === undefined ? "it ended early" : String(broke),
        });
        throw broke ?? new Error("The source ended the transfer early.");
      }
      log("WARN", "The transfer broke off, picking it up where it stopped", { req: req.id, url: raw, at: from + delivered, delivered, expected, resumed });
      // One break is a hiccup and is picked up at once; a host that keeps breaking waits.
      if (resumed > 1) await sleep(SOURCE_RETRY_MS * resumed);
      const resumeRange = `bytes=${from + delivered}-${until !== undefined ? until : ""}`;
      // The pick-up waits on the viewer alone, as it always has; only the remembered address is
      // given a bounded turn before the source itself is asked.
      // A host that takes the pick-up and never answers has one header wait, as the first read had.
      let waitOver = false;
      let landingSilent = false;
      const askAgain = async (speculative = false, waitMs = SOURCE_HEADER_MS) => {
        const waiting = new AbortController();
        const timer = setTimeout(() => { waitOver = true; waiting.abort(); }, waitMs);
        try {
          return await fetchSource(
            { headers: { ...headers, range: resumeRange } },
            AbortSignal.any([controller.signal, waiting.signal]),
            () => res.destroyed || res.writableEnded || controller.signal.aborted,
            SOURCE_HEADER_MS,
            false,
            speculative,
          );
        } catch (error) {
          // As in the shared pick-up: a silent remembered address is let go of.
          if (error instanceof LandingSilent) {
            if (landingKey) sourceLanding.forget(landingKey);
            landingSilent = true;
          }
          return undefined;
        } finally { clearTimeout(timer); }
      };
      /** Only the very next bytes of the same version, reaching the end already promised, may be
       *  spliced in. The decision to ask again after the old wait uses the same test. */
      const picksUp = (answer: Response | undefined): boolean => {
        const part = parseContentRange(answer?.headers.get("content-range"));
        return answer?.status === 206 && !!answer.body && part?.start === from + delivered && part.end >= from + expected! - 1
          && (original.size === undefined || unechoed(answer!).size === original.size) && continues(original, unechoed(answer!)) && compatible(merged(original, generation), unechoed(answer!));
      };
      // The attempt at once leaves the remembered address alone (see the shared pick-up).
      let next = await askAgain(resumed === 1);
      // The source itself is then asked at once for the rest of the header wait.
      if (landingSilent && !controller.signal.aborted && !res.destroyed) next = await askAgain(false, Math.ceil(SOURCE_HEADER_MS / 2));
      // A pick-up asked at once that the host is not ready for -- busy, still letting the broken
      // connection go -- gets the wait it always had, and one more try.
      // A part from anywhere but the next byte is the host still busy with the old one, as a 503 is.
      if (resumed === 1 && !waitOver && !landingSilent && !picksUp(next) && !controller.signal.aborted && !res.destroyed) {
        try { void next?.body?.cancel().catch(() => undefined); } catch { /* already disturbed */ }
        await sleep(SOURCE_RETRY_MS);
        next = await askAgain();
      }
      if (!picksUp(next)) {
        try { void next?.body?.cancel().catch(() => undefined); } catch { /* already disturbed */ }
        noteQuiet(resource.parent ?? resource.id);
        log("WARN", "The source would not pick the transfer up", { req: req.id, url: raw, at: from + delivered, status: next?.status });
        throw broke ?? new Error("The source ended the transfer early.");
      }
      // As in the shared pick-up, what it said of the version holds for the next one too.
      original = merged(original, unechoed(next!));
      body = Readable.fromWeb(next!.body as never);
    }
    res.end();
  }));
}

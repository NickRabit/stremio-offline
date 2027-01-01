import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type express from "express";
import { DeviceConversions } from "../device-conversions.js";
import {
  BrokenCopies,
  cutAtKeyFrames,
  DeviceConversionLimiter,
  deviceCopyBound,
  deviceCopyFilename,
  deviceCopyInput,
  deviceCopyPlan,
  deviceCopyPlayback,
  deviceCopySize,
  deviceCopyTexts,
  type CopyForm,
  type DeviceCopyPlan,
} from "../device-copy.js";
import type { DeviceTransfers, DeviceTransferMeta } from "../device-transfers.js";
import { HLS_STALL_MS, isPlaylist, mayDownloadToDevice, proxiedPlaylistInput, type RulesProfileResolver } from "../downloads.js";
import { AppError } from "../errors.js";
import { BROKEN_COPY, headerRenaming } from "../init-segment.js";
import { internalUrl } from "../internal-url.js";
import { posixBase, type Viewer } from "../libraries.js";
import { log } from "../logger.js";
import { remoteDownloadKey } from "../media-server-download.js";
import { isRemoteMediaStream, remoteSecretStamp, sealRemoteContent } from "../media-server-reference.js";
import { capabilitiesOf, isMediaServerError } from "../media-server-types.js";
import { mediaResources, ResourceError, safeSourceText, stableSourceKey, streamKind, type DeviceDownloadTicket, type ResourceOwner } from "../media-resources.js";
import type { MediaServerSources } from "../media-server-sources.js";
import { defaultDownloadSettings, deviceFilename, type MediaInfo as DownloadMediaInfo } from "../naming.js";
import type { MediaInfo as ProbeMediaInfo } from "../probe.js";
import type { PlaybackManager } from "../playback.js";
import { withListedSound } from "../ranking.js";
import { withUnderstoodSound, type UnderstoodSoundStore } from "../understood-sound.js";
import { contentOf, type AccessNeed } from "../revocation.js";
import { safeFetch, validateRemoteUrl } from "../security.js";
import { SourceAdmissionRejected, SourceAdmissionValidationError, type SourceAdmissionSnapshotV1 } from "../source-admission.js";
import { inRange } from "../source-evidence.js";
import type { StatsLog, TrafficMeta } from "../stats.js";
import type { StreamItem } from "../types.js";
import type { UserRecord } from "../users.js";
import { asyncRoute, routeDisconnectSignal, viewerOf, type RouteContext } from "./context.js";
import { toHttpError } from "./media-servers.js";
import { defaultDeviceSourceProfileReference, invalidSourceProfileReference, sourceAdmissionError } from "./source-profile-selection.js";

type DevicePlayback = Pick<PlaybackManager, "inspect" | "layout" | "deviceInput">;

/** Saving a stream on the device that asked for it, without handing out the source address. */
export interface DeviceDeps extends RouteContext {
  stats: StatsLog;
  countBytes(res: express.Response, meta: TrafficMeta, session?: string | (() => string | undefined)): void;
  deviceDownloadTickets: Map<string, DeviceDownloadTicket>;
  deviceTransfers: DeviceTransfers;
  understoodSounds: UnderstoodSoundStore;
  DEVICE_TICKET_TTL: number;
  httpSourceOf(req: express.Request): Promise<StreamItem>;
  libraryTarget(value: string, viewer: Viewer | undefined): Promise<string>;
  localCopyForDevice(type: string, id: string, viewer: Viewer): Promise<{ path: string; libraryId: string } | undefined>;
  mediaSource(value: unknown): DownloadMediaInfo | undefined;
  /** The scoped transport a media server's own original leaves through: its sealed address is
   *  resolved there with the provider's own credentials, never as a plain URL. */
  mediaSources: MediaServerSources;
  playback: DevicePlayback;
  probeMedia(input: string, signal?: AbortSignal): Promise<ProbeMediaInfo | undefined>;
  materializeDeviceSource(
    owner: UserRecord,
    reference: unknown,
    mediaKind: "episode" | "movie",
  ): SourceAdmissionSnapshotV1;
  resolveDeviceSource: RulesProfileResolver;
  deviceSourceDeadlineMs: number;
  ownerOf(req: express.Request): ResourceOwner;
  pruneDeviceDownloadTickets(): void;
  requireAccess(req: express.Request, need?: AccessNeed): void;
  statMeta(job: { source?: TrafficMeta["source"]; url?: string; addonKey?: string; addonName?: string; title: string; kind?: string }): TrafficMeta;
  trackMedia(owner: ResourceOwner, res: express.Response, resourceId?: string, subject?: { device?: boolean; addonKey?: string; libraryId?: string }): void;
}

const CLIENT_STALL_MS = 10 * 60_000;

const pocketUnplayable = () => new AppError(
  "This source cannot be played on an iPhone or iPad.",
  "err.pocketUnplayable",
  409,
);

const noMatchingSource = () => new AppError("No matching source was found.", "err.noMatchingSource", 404);

const fromMediaServer = async <T>(work: () => Promise<T>): Promise<T> => {
  try {
    return await work();
  } catch (error) {
    if (!isMediaServerError(error)) throw error;
    const http = toHttpError(error);
    http.cause = error;
    throw http;
  }
};

const abortable = <T>(promise: Promise<T>, signal: AbortSignal): Promise<T> =>
  new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason ?? new Error("The request was stopped."));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", stop);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", stop);
        reject(error);
      },
    );
  });

const setCopyHeaders = (res: express.Response, filename: string) => {
  res.status(200).attachment(filename).setHeader("content-type", "video/mp4");
  res.removeHeader("content-length");
  res.removeHeader("accept-ranges");
};

/** A name for one version of a file, the same as long as its bytes are. */
const sealed = (parts: string[]) => `"${createHash("sha256").update(parts.join("\n")).digest("base64url").slice(0, 27)}"`;

/** A media server that is away for a moment. Anything else it says is a refusal. */
const SILENCE = new Set(["timeout", "unavailable", "busy", "rate-limited", "cancelled", "closed", "invalid-response"]);

/** Which version of a file a source hands out: its length and whatever else it says of it. Undefined without a length. */
const versionOf = (answer: Response): string | undefined => {
  const total = answer.status === 206
    ? /\/(\d+)$/.exec(answer.headers.get("content-range") ?? "")?.[1]
    : answer.headers.get("content-length");
  return total ? [total, answer.headers.get("etag") ?? "", answer.headers.get("last-modified") ?? ""].join("\n") : undefined;
};

/** Takes back what was said about the file before an answer of another kind. */
const bare = (res: express.Response) => {
  for (const name of ["content-disposition", "content-length", "content-range", "accept-ranges", "etag"]) res.removeHeader(name);
};

export function registerDeviceRoutes(app: express.Application, deps: DeviceDeps): void {
  const {
    store, currentUser, stats, countBytes, deviceDownloadTickets, deviceTransfers, understoodSounds,
    DEVICE_TICKET_TTL, httpSourceOf, libraryTarget, localCopyForDevice, mediaSource,
    mediaSources, playback, probeMedia, materializeDeviceSource, resolveDeviceSource,
    deviceSourceDeadlineMs, ownerOf, pruneDeviceDownloadTickets, requireAccess, statMeta, trackMedia,
  } = deps;
  const conversionSlots = new DeviceConversionLimiter(3);
  const conversions = new DeviceConversions(conversionSlots);
  const brokenCopies = new BrokenCopies();

  /** Saving to the device is a right an administrator hands out, and it is read at every use:
   *  taking it away stops a ticket that was minted while it was still there. This governs the
   *  application only: it does not stop a browser saving what a playback it is allowed to
   *  watch hands it. */
  const assertMaySaveToDevice = (req: express.Request) => {
    const owner = currentUser(req);
    if (owner && mayDownloadToDevice(owner)) return;
    throw new AppError("This account may not save to the device.", "err.downloadDeviceNotAllowed", 403);
  };

  /** What a file says of its sounds, with what its listing and the viewer add. */
  const named = async <T extends ProbeMediaInfo | undefined>(info: T, stream: StreamItem, userId: string): Promise<T> =>
    withUnderstoodSound(withListedSound(info, stream), await understoodSounds.of(userId, stableSourceKey(stream, streamKind(stream))));

  /** What the phone would get. A media server's own original is read only through an entry bound to the account. */
  const looked = async (stream: StreamItem, owner: ResourceOwner, signal?: AbortSignal) => {
    const bound = isRemoteMediaStream(stream) ? mediaResources.mediaStream(stream, owner) : undefined;
    const subject = bound?.stream ?? stream;
    try {
      const info = await named(await playback.inspect(subject, signal).catch(() => undefined), stream, owner.userId);
      signal?.throwIfAborted();
      const layout = info ? await playback.layout(subject, signal).catch(() => "unknown" as const) : "unknown";
      signal?.throwIfAborted();
      return { info, layout };
    } finally {
      if (bound) mediaResources.remove(bound.resourceId);
    }
  };

  const openSource = (stream: StreamItem, owner: ResourceOwner, method: "GET" | "HEAD", range: string | undefined, signal: AbortSignal): Promise<Response> =>
    isRemoteMediaStream(stream)
      // A media server's own original leaves through the same scoped transport a playback of it uses.
      ? fromMediaServer(async () => {
        // Asked again at hand-over: a permission taken away between minting the ticket and
        // asking for its bytes stops here.
        await mediaSources.authorize(stream, owner, signal, { download: true });
        return mediaSources.open(stream, owner, { method, ...(range ? { range } : {}) }, signal, { download: true });
      })
      : safeFetch(stream.url!, { method, headers: { ...(stream.behaviorHints?.proxyHeaders?.request ?? {}), ...(range ? { range } : {}) }, signal });

  /** Looks at the first byte only, so that a conversion never goes on in the middle of another film.
   *  Null when the source does not answer just now; a refusal of a media server is passed on. */
  const sourceVersion = async (stream: StreamItem, owner: ResourceOwner, res: express.Response): Promise<string | null | undefined> => {
    const controller = new AbortController();
    const stop = () => controller.abort();
    const timer = setTimeout(stop, 30_000);
    res.once("close", stop);
    try {
      const answer = await openSource(stream, owner, "GET", "bytes=0-0", controller.signal);
      await answer.body?.cancel();
      return answer.ok ? versionOf(answer) : null;
    } catch (error) {
      const { cause, status } = error as { cause?: unknown; status?: unknown };
      const silent = isMediaServerError(cause)
        ? SILENCE.has(cause.code) && !(cause.status && cause.status < 500 && ![408, 429].includes(cause.status))
        : status === undefined;
      if (isRemoteMediaStream(stream) && !silent) throw error;
      return null;
    } finally {
      clearTimeout(timer);
      res.off("close", stop);
    }
  };

  type FfmpegResponse = {
    res: express.Response;
    ticketId: string;
    args: string[];
    filename: string;
    local: boolean;
    transfer: DeviceTransferMeta;
    countMeta: TrafficMeta;
    claim?: { path: string; release(): void };
    /** A conversion for the app waits for its turn; a playlist put together for a browser never did. */
    queued?: boolean;
    /** FFmpeg wrote what no player reads on, and would do so again. */
    broken?(): void;
    expired(): boolean;
    expiredAnswer(): void;
    record(): void;
  };

  /** Every child that writes a device file shares this lifecycle: the socket owns the process,
   *  a broken process cuts the response, and capacity is returned only after the process ends. */
  const pipeFfmpeg = async (input: FfmpegResponse): Promise<void> => {
    const { res, ticketId, args, filename, local, transfer, countMeta, expired, expiredAnswer, record } = input;
    let claim = input.claim;
    const client = new AbortController();
    const onClose = () => { if (!res.writableEnded) client.abort(); };
    res.once("close", onClose);
    if (res.destroyed && !res.writableEnded) client.abort();

    let releaseSlot: (() => void) | undefined;
    try {
      if (input.queued) releaseSlot = await conversionSlots.acquire(client.signal);
    } catch {
      res.off("close", onClose);
      claim?.release();
      return;
    }
    if (client.signal.aborted || expired()) {
      const gone = expired();
      res.off("close", onClose);
      releaseSlot?.();
      claim?.release();
      if (gone) expiredAnswer();
      return;
    }

    const { spawn } = await import("node:child_process");
    const { ffmpegPath, trackMedia: trackProcess } = await import("../media-tools.js");
    if (client.signal.aborted) {
      res.off("close", onClose);
      releaseSlot?.();
      claim?.release();
      return;
    }
    countBytes(res, countMeta);
    deviceTransfers.attach(ticketId, transfer, res);
    setCopyHeaders(res, filename);

    let child: ChildProcess;
    try {
      child = trackProcess(spawn(ffmpegPath(), args, { stdio: ["ignore", "pipe", "pipe"] }));
    } catch {
      res.off("close", onClose);
      releaseSlot?.();
      claim?.release();
      res.removeHeader("content-disposition");
      res.status(502).json({ error: "The stream could not be assembled.", messageKey: "err.deviceAssemblyFailed" });
      return;
    }

    let stderr = "";
    let lastOutputAt = Date.now();
    let settled = false;
    /** FFmpeg is done, but the device has not taken everything yet. */
    let made = false;
    let stall: NodeJS.Timeout | undefined;
    const output = headerRenaming();
    /** What a device no longer takes is thrown away: a process whose output nobody reads never closes, and would keep its turn. */
    const stop = () => {
      child.kill("SIGKILL");
      child.stdout?.unpipe(output);
      child.stdout?.resume();
    };
    const killOnAbort = () => {
      if (settled) return;
      if (!made) return void (child.killed || stop());
      settled = true;
      release();
      output.destroy();
    };
    const release = () => {
      if (stall) clearInterval(stall);
      client.signal.removeEventListener("abort", killOnAbort);
      res.off("close", onClose);
      releaseSlot?.();
      releaseSlot = undefined;
      claim?.release();
      claim = undefined;
    };
    const answerFailure = (reason: string) => {
      log("WARN", "Assembling a device file failed", { filename, reason: reason.slice(-400) });
      if (res.headersSent) return void res.destroy();
      res.removeHeader("content-disposition");
      res.status(502).json({ error: "The stream could not be assembled.", messageKey: "err.deviceAssemblyFailed" });
    };
    const failed = (reason: string) => {
      if (settled) return;
      settled = true;
      release();
      if (!child.killed) child.kill("SIGKILL");
      answerFailure(reason);
    };
    client.signal.addEventListener("abort", killOnAbort, { once: true });
    if (client.signal.aborted) killOnAbort();

    child.stderr?.on("data", (chunk) => { stderr = `${stderr}${String(chunk)}`.slice(-2000); });
    // A device that stopped taking the file, asleep or out of reach, must not hold a conversion for good.
    stall = setInterval(() => {
      const quiet = Date.now() - lastOutputAt;
      if (res.writableNeedDrain ? quiet >= CLIENT_STALL_MS : !local && quiet >= HLS_STALL_MS) {
        if (made) failed("The device stopped taking the file."); else stop();
      }
    }, 1000);
    stall.unref();
    output.once("error", (error) => {
      if (!settled && error.message === BROKEN_COPY) input.broken?.();
      stop();
      failed(error.message);
    });
    child.stdout!.pipe(output);
    child.stdout!.on("data", () => { lastOutputAt = Date.now(); });
    res.on("drain", () => { lastOutputAt = Date.now(); });
    child.once("error", () => failed(stderr || "FFmpeg could not be started."));
    child.once("close", (code) => {
      if (settled) return;
      if (code !== 0) {
        settled = true;
        release();
        return answerFailure(stderr || `FFmpeg exited with code ${code}.`);
      }
      made = true;
      // Left while FFmpeg was ending: nobody reads the rest, so its end would never come.
      if (client.signal.aborted) return killOnAbort();
      // What is still on its way through may turn out broken, whatever FFmpeg says.
      const end = () => {
        if (settled) return;
        settled = true;
        release();
        if (res.writableFinished) record(); else res.once("finish", record);
        if (!res.writableEnded) res.end();
      };
      if (output.readableEnded) end(); else output.once("end", end);
    });
    output.pipe(res, { end: false });
  };

  interface CopyResponse {
    req: express.Request;
    res: express.Response;
    ticketId: string;
    ticket: DeviceDownloadTicket;
    /** What the bytes were made of; another file under the same name starts from its beginning, and so does an unknown one. Null when the source did not answer. */
    stamp: string | null | undefined;
    /** Looks at the file once more. */
    look(): Promise<string | null | undefined>;
    total: number;
    transfer: DeviceTransferMeta;
    countMeta: TrafficMeta;
    expired(): boolean;
    expiredAnswer(): void;
    record(): void;
    prepare(form: CopyForm): Promise<{ args: string[]; claim?: { release(): void } }>;
    /** How this version of the film can still be converted. Another form makes other bytes. */
    formOf(stamp: string | null | undefined): CopyForm;
    broke(stamp: string | null | undefined, form: CopyForm): void;
  }

  /** A converted copy with a length and ranges, so that a broken transfer goes on where it stopped. */
  const sendCopy = async (input: CopyResponse): Promise<void> => {
    const { req, res, ticketId, ticket, total, expired, expiredAnswer } = input;
    const client = new AbortController();
    const gone = () => client.abort();
    res.once("close", gone);
    if (res.destroyed) return;
    const asked = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
    const tagOf = (stamp: string | null | undefined) => stamp == null ? undefined : sealed([ticketId, String(total), stamp, ...(input.formOf(stamp) === "short" ? ["short"] : [])]);
    const keyOf = (tag: string | undefined) => `${ticketId}\n${tag ?? ""}`;
    const failed = () => {
      if (res.headersSent) return void res.destroy();
      bare(res);
      res.status(502).json({ error: "The stream could not be assembled.", messageKey: "err.deviceAssemblyFailed" });
    };
    /** Says what goes out of this version of the file. Undefined when that was the whole answer. */
    const announce = (stamp: string | null | undefined): { tag?: string; key: string; at: number; form: CopyForm } | undefined => {
      const form = input.formOf(stamp);
      if (form === "none") {
        failed();
        return undefined;
      }
      if (stamp != null) ticket.stamp = stamp;
      // A source that does not answer just now takes nothing from what is already made of it.
      const last = asked && stamp === null ? tagOf(ticket.stamp) : undefined;
      const goesOn = last && [undefined, last].includes(req.headers["if-range"] as string | undefined) && conversions.holds(keyOf(last), Number(asked![1]));
      const tag = goesOn ? last : tagOf(stamp);
      const fresh = tag === undefined || req.headers["if-range"] !== undefined && req.headers["if-range"] !== tag;
      const at = asked && !fresh ? Number(asked[1]) : 0;
      bare(res);
      res.attachment(ticket.filename).setHeader("content-type", "video/mp4");
      if (tag) {
        res.setHeader("etag", tag);
        res.setHeader("accept-ranges", "bytes");
      }
      if (at >= total) {
        res.removeHeader("content-disposition");
        res.setHeader("content-range", `bytes */${total}`);
        res.status(416).end();
        return undefined;
      }
      res.status(asked && !fresh ? 206 : 200).setHeader("content-length", total - at);
      if (res.statusCode === 206) res.setHeader("content-range", `bytes ${at}-${total - 1}/${total}`);
      return { ...(tag ? { tag } : {}), key: keyOf(tag), at, form };
    };
    let stamp = input.stamp;
    let announced = announce(stamp);
    if (!announced) return;
    if (req.method === "HEAD") return void res.end();

    const open = (at: number) => {
      res.off("close", gone);
      countBytes(res, input.countMeta);
      deviceTransfers.attach(ticketId, input.transfer, res);
      // Getting back to the middle of a long film takes a while, and a silent answer looks like none.
      if (at) res.flushHeaders();
      return { out: res, at, done: input.record, fail: failed };
    };
    /** Without a version nobody knows whether what is held is still the same film. */
    const goOn = ({ tag, key, at }: { tag?: string; key: string; at: number }) => {
      if (!tag || !conversions.holds(key, at)) return false;
      conversions.send(key, open(at));
      return true;
    };
    if (goOn(announced)) return;
    let releaseSlot: () => void;
    let waited = false;
    try {
      const turn = conversions.slot(client.signal);
      waited = conversionSlots.waited;
      releaseSlot = await turn;
    } catch {
      return;
    }
    let claim: { release(): void } | undefined;
    const released = () => { releaseSlot(); claim?.release(); };
    try {
      // The turn can take minutes, long enough for another film to lie there.
      if (waited) {
        stamp = await input.look();
        if (client.signal.aborted) return released();
        if (expired()) {
          released();
          bare(res);
          return void expiredAnswer();
        }
        announced = announce(stamp);
        if (!announced || goOn(announced)) return released();
      }
      const { tag, key, at, form } = announced;
      const { args, claim: made } = await input.prepare(form);
      claim = made;
      const { spawn } = await import("node:child_process");
      const { ffmpegPath, trackMedia: trackProcess } = await import("../media-tools.js");
      if (client.signal.aborted) return released();
      if (expired()) {
        released();
        bare(res);
        return void expiredAnswer();
      }
      // Another request of the phone learned meanwhile that this one would break. It asks again.
      if (input.formOf(stamp) !== form) {
        released();
        return failed();
      }
      if (!tag) conversions.drop(key);
      conversions.send(key, open(at), {
        spawn: () => trackProcess(spawn(ffmpegPath(), args, { stdio: ["ignore", "pipe", "pipe"] })),
        total,
        ...(ticket.source.kind === "local" ? {} : { sourceStallMs: HLS_STALL_MS }),
        clientStallMs: CLIENT_STALL_MS,
        expired,
        released,
        outgrown: () => { ticket.outgrown = true; },
        broken: () => input.broke(stamp, form),
      });
    } catch (error) {
      released();
      if (!res.headersSent) bare(res);
      throw error;
    }
  };

  /** Keep the external address out of the download link by exchanging it for a short-lived ticket. */
  app.post("/api/device-download", asyncRoute(async (req, res) => {
    assertMaySaveToDevice(req);
    pruneDeviceDownloadTickets();
    const owner = ownerOf(req);
    const stream = await httpSourceOf(req);
    const fit = req.body.fit === "apple";
    const disconnect = fit ? routeDisconnectSignal(req, res) : undefined;
    const preferences = fit ? store.prefs(owner.userId) : undefined;
    let copyPlan: DeviceCopyPlan | undefined;
    let copyInfo: ProbeMediaInfo | undefined;
    let sourceSize: number | undefined;
    let ticket: DeviceDownloadTicket;
    try {
      if (stream.url?.startsWith("file://")) {
        const relative = stream.url.slice(7);
        const target = relative ? await libraryTarget(relative, currentUser(req)).catch(() => undefined) : undefined;
        const info = target ? await stat(target).catch(() => undefined) : undefined;
        if (!target || !info?.isFile()) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
        let filename = posixBase(relative);
        sourceSize = info.size;
        if (fit) {
          try {
            copyInfo = await named(await probeMedia(target, disconnect?.signal), stream, ownerOf(req).userId);
          } catch (error) {
            if (disconnect?.signal.aborted) return;
            copyInfo = undefined;
          }
          if (!copyInfo) throw pocketUnplayable();
          copyPlan = deviceCopyPlan(copyInfo, {
            audioLanguage: preferences!.audioLanguage,
            secondAudioLanguage: preferences!.secondAudioLanguage,
            layout: "ordinary",
          });
          filename = deviceCopyFilename(filename, copyPlan);
          if (copyPlan.fit === "no") throw pocketUnplayable();
        }
        ticket = {
          owner, expiresAt: Math.min(owner.expiresAt, Date.now() + DEVICE_TICKET_TTL), filename,
          ...(copyPlan ? { copyPlan } : {}),
          ...(copyInfo ? { copyInfo } : {}),
          source: { kind: "local", path: relative },
        };
      } else {
        if (!stream?.url || stream.url.startsWith("file://")) throw new AppError("Only a direct HTTP stream can be saved to a device.", "err.deviceNeedsHttp");
        // A media server's own original carries the internal sealed address, which is resolved by the
        // scoped transport when its bytes are asked for; every other row is a plain address.
        if (!isRemoteMediaStream(stream)) await validateRemoteUrl(stream.url);
        // The account's right is what the app grants; whether the media server lets this account
        // download the item at all is its own answer, and it is asked again here rather than trusted
        // from the listing that drew the button.
        if (isRemoteMediaStream(stream)) await mediaSources.authorize(stream, owner, undefined, { download: true });
        const title = String(req.body.title ?? "video");
        const media = mediaSource(req.body.media);
        const addon = store.addons().find((item) => item.key === stream.addonKey);
        const settings = addon?.downloadSettings ?? defaultDownloadSettings();
        const targetSettings = media?.kind === "episode" ? settings.series : settings.movie;
        let filename = deviceFilename(stream, media, title, targetSettings);
        const hinted = stream.behaviorHints?.videoSize;
        sourceSize = typeof hinted === "number" && Number.isFinite(hinted) ? hinted : undefined;
        if (fit) {
          let layout: Awaited<ReturnType<typeof looked>>["layout"];
          try {
            ({ info: copyInfo, layout } = await looked(stream, owner, disconnect?.signal));
          } catch (error) {
            if (disconnect?.signal.aborted) return;
            throw error;
          }
          if (!copyInfo) throw pocketUnplayable();
          copyPlan = deviceCopyPlan(copyInfo, {
            audioLanguage: preferences!.audioLanguage,
            secondAudioLanguage: preferences!.secondAudioLanguage,
            layout,
            playlist: isPlaylist(stream.url),
          });
          filename = deviceCopyFilename(filename, copyPlan);
          if (copyPlan.fit === "no") throw pocketUnplayable();
        }
        ticket = {
          owner, expiresAt: Math.min(owner.expiresAt, Date.now() + DEVICE_TICKET_TTL), filename,
          ...(copyPlan ? { copyPlan } : {}),
          ...(copyInfo ? { copyInfo } : {}),
          source: { kind: "remote", stream, title, media },
        };
      }
    } finally {
      disconnect?.dispose();
    }

    if (disconnect?.signal.aborted) return;
    const id = randomBytes(24).toString("base64url");
    // A ticket is a permission to save this content: it is checked against the account and
    // the content as they stand now, in one step with the write.
    requireAccess(req, { permission: "downloadToDevice", ...contentOf(stream) });
    deviceDownloadTickets.set(id, ticket);
    if (!fit || !copyPlan || !copyInfo) return void res.status(201).json({ url: `/api/device-download/${id}`, filename: ticket.filename });
    if (copyPlan.fit === "no") throw pocketUnplayable();

    const converted = copyPlan.fit === "convert";
    const texts = (copyPlan.fit === "convert" ? copyPlan.texts : deviceCopyTexts(copyInfo)).map(({ lang, title, forced }) => ({
      ...(lang ? { lang } : {}),
      ...(title ? { title: safeSourceText(title, stream) } : {}),
      ...(forced ? { forced } : {}),
    }));
    const playbackView = deviceCopyPlayback(copyInfo, copyPlan);
    playbackView.audioTracks = playbackView.audioTracks.map((track) => ({
      ...track,
      ...(track.title ? { title: safeSourceText(track.title, stream) } : {}),
    }));
    const size = deviceCopySize(copyInfo, copyPlan, sourceSize);
    res.status(201).json({
      url: `/api/device-download/${id}`,
      filename: ticket.filename,
      converted,
      ...(size === undefined ? {} : { size }),
      ...(copyInfo.duration === undefined ? {} : { duration: copyInfo.duration }),
      texts,
      playback: playbackView,
    });
  }));

  app.get("/api/device-download/:id", asyncRoute(async (req, res) => {
    pruneDeviceDownloadTickets();
    const ticket = deviceDownloadTickets.get(String(req.params.id));
    if (!ticket || ticket.owner.sid !== ownerOf(req).sid) return res.status(404).json({ error: "The download link expired. Start the download again.", messageKey: "err.downloadTicketExpired" });
    assertMaySaveToDevice(req);
    const content = ticket.source.kind === "local"
      ? contentOf({ url: `file://${ticket.source.path}` })
      : contentOf(ticket.source.stream);
    requireAccess(req, { permission: "downloadToDevice", ...content });

    // Every branch waits for something before its body starts, and a stop can land meanwhile.
    // The stop deletes the ticket, so a request whose ticket is gone by then goes no further.
    const ticketId = String(req.params.id);
    const expired = () => deviceDownloadTickets.get(ticketId) !== ticket;
    const expiredAnswer = () => res.status(404).json({ error: "The download link expired. Start the download again.", messageKey: "err.downloadTicketExpired" });

    res.setHeader("cache-control", "private, no-store");
    trackMedia(ticket.owner, res, undefined, { device: true, ...content });
    const user = currentUser(req);
    let recorded = false;
    const record = () => {
      if (recorded || req.method === "HEAD" || !res.writableFinished || res.statusCode >= 400) return;
      recorded = true;
      stats.activity.record({
        kind: "device", title: ticket.filename, filename: ticket.filename,
        userId: user?.id, username: user?.username,
        partial: res.statusCode === 206,
        bytes: Number(res.getHeader("content-length")) || undefined,
      });
    };

    const copyPlan = ticket.copyPlan;
    if (copyPlan?.fit === "convert") {
      const info = ticket.copyInfo;
      if (!info) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
      if (expired()) return expiredAnswer();
      // A source that does not say which version it is goes by its address.
      const film = (stamp: string | null | undefined) =>
        `${ticket.filename}\n${stamp ?? (ticket.source.kind === "local" ? ticket.source.path : ticket.source.stream.url!)}`;
      const formOf = (stamp: string | null | undefined) => brokenCopies.form(film(stamp), copyPlan.args);
      const broke = (stamp: string | null | undefined, form: CopyForm) => brokenCopies.broke(film(stamp), copyPlan.args, form);
      const total = deviceCopyBound(info, copyPlan, ticket.outgrown);
      if (req.method === "HEAD" && total === undefined) {
        res.status(200).attachment(ticket.filename).setHeader("content-type", "video/mp4");
        return void res.end();
      }
      const ffmpegArgs = (form: CopyForm, input: string[]) => ["-hide_banner", "-loglevel", "error", "-nostdin", ...input, ...(form === "short" ? cutAtKeyFrames(copyPlan.args) : copyPlan.args)];
      let look: () => Promise<string | null | undefined>;
      let countMeta: TrafficMeta;
      let transfer: DeviceTransferMeta;
      let prepare: (form: CopyForm) => Promise<{ args: string[]; claim?: { path: string; release(): void } }>;
      if (ticket.source.kind === "local") {
        const target = await libraryTarget(ticket.source.path, currentUser(req));
        const file = target ? await stat(target).catch(() => undefined) : undefined;
        if (!target || !file) return res.status(404).json({ error: "The file was not found in the library.", messageKey: "err.libraryFileMissing" });
        if (expired()) return expiredAnswer();
        look = () => stat(target).then((now) => `${now.size} ${now.mtimeMs}`, () => null);
        prepare = async (form) => ({ args: ffmpegArgs(form, deviceCopyInput(info, { kind: "local", path: target })) });
        countMeta = { source: "library", provider: "knihovna", title: ticket.filename, kind: "other" };
        transfer = { userId: ticket.owner.userId, username: user?.username, filename: ticket.filename, app: true, source: "library" };
      } else {
        const { stream, title, media } = ticket.source;
        prepare = async (form) => {
          if (isPlaylist(stream.url!)) {
            const { playlistArgs } = await import("../probe.js");
            const flags = await playlistArgs("ffmpeg");
            const claim = mediaResources.claimInternal(stream, 24 * 60 * 60_000);
            return { args: ffmpegArgs(form, proxiedPlaylistInput(internalUrl(claim.path), flags)), claim };
          }
          if (!isRemoteMediaStream(stream)) return { args: ffmpegArgs(form, deviceCopyInput(info, { kind: "remote", url: playback.deviceInput(stream) })) };
          const bound = mediaResources.mediaStream(stream, ticket.owner);
          return {
            args: ffmpegArgs(form, deviceCopyInput(info, { kind: "remote", url: playback.deviceInput(bound.stream) })),
            claim: { path: `/api/media/${bound.resourceId}`, release: () => mediaResources.remove(bound.resourceId) },
          };
        };
        // Asked again at hand-over, as for a file that goes out unchanged.
        if (isRemoteMediaStream(stream)) await fromMediaServer(() => mediaSources.authorize(stream, ticket.owner, undefined, { download: true }));
        look = () => sourceVersion(stream, ticket.owner, res);
        if (expired()) return expiredAnswer();
        countMeta = statMeta({ source: "download", url: stream.url, title, addonKey: stream.addonKey, addonName: stream.addonName, kind: media?.kind });
        transfer = { userId: ticket.owner.userId, username: user?.username, filename: ticket.filename, app: true, source: "addon", addonName: stream.addonName };
      }
      if (total !== undefined) {
        const stamp = await look();
        if (expired()) return expiredAnswer();
        return sendCopy({ req, res, ticketId, ticket, stamp, look, total, transfer, countMeta, expired, expiredAnswer, record, prepare, formOf, broke });
      }
      const stamp = ticket.source.kind === "local" ? await look() : undefined;
      if (expired()) return expiredAnswer();
      const form = formOf(stamp);
      if (form === "none") return res.status(502).json({ error: "The stream could not be assembled.", messageKey: "err.deviceAssemblyFailed" });
      const { args, claim } = await prepare(form);
      return pipeFfmpeg({
        res, ticketId, args, filename: ticket.filename, local: ticket.source.kind === "local",
        transfer, countMeta, ...(claim ? { claim } : {}), queued: true, broken: () => broke(stamp, form), expired, expiredAnswer, record,
      });
    }

    if (ticket.source.kind === "local") {
      const target = await libraryTarget(ticket.source.path, currentUser(req));
      if (!target) return res.status(404).json({ error: "The file was not found in the library.", messageKey: "err.libraryFileMissing" });
      if (expired()) return expiredAnswer();
      countBytes(res, { source: "library", provider: "knihovna", title: ticket.filename, kind: "other" });
      deviceTransfers.attach(ticketId, { userId: ticket.owner.userId, username: user?.username, filename: ticket.filename, app: ticket.copyPlan !== undefined, source: "library" }, res);
      return void res.download(path.basename(target), ticket.filename, { root: path.dirname(target), acceptRanges: true, dotfiles: "deny" }, (error) => {
        if (!error) {
          if (res.writableFinished) record(); else res.once("finish", record);
        }
        if (error && !res.headersSent) res.status(404).json({ error: "The file was not found in the library.", messageKey: "err.libraryFileMissing" });
      });
    }

    const { stream, title, media } = ticket.source;
    // A playlist is not the media, it is a list of it. Passed on as-is the browser saves a few
    // hundred bytes of text named like a film. The output goes straight down the response, which
    // cannot be seeked back into: no index at the front (+faststart), a fragmented file instead.
    if (isPlaylist(stream.url!)) {
      const { playlistArgs } = await import("../probe.js");
      if (expired()) return expiredAnswer();
      const claim = mediaResources.claimInternal(stream, 24 * 60 * 60_000);
      return pipeFfmpeg({
        res, ticketId,
        args: [
          "-hide_banner", "-loglevel", "error", "-nostdin",
          ...proxiedPlaylistInput(internalUrl(claim.path), await playlistArgs("ffmpeg")),
          "-c", "copy",
          // ADTS frames out of a transport stream need this to be legal inside MP4.
          "-bsf:a", "aac_adtstoasc",
          // Sound out of a transport stream describes itself only once it flows: a header written before it has none.
          "-movflags", "frag_keyframe+empty_moov+delay_moov+default_base_moof", "-frag_duration", "10000000",
          "-f", "mp4", "pipe:1",
        ],
        filename: ticket.filename,
        local: false,
        transfer: { userId: ticket.owner.userId, username: user?.username, filename: ticket.filename, app: ticket.copyPlan !== undefined, source: "hls", addonName: stream.addonName },
        countMeta: statMeta({ source: "download", url: stream.url, title, addonKey: stream.addonKey, addonName: stream.addonName, kind: media?.kind }),
        claim,
        expired,
        expiredAnswer,
        record,
      });
    }
    const controller = new AbortController();
    const headerTimeout = setTimeout(() => controller.abort(), 30_000);
    res.on("close", () => { if (!res.writableEnded) controller.abort(); });
    if (res.destroyed) return clearTimeout(headerTimeout);
    let upstream: Response;
    // The client only requests the ticket URL; the server handles debrid headers and ranges from its own IP.
    const openUpstream = (range?: string) => openSource(stream, ticket.owner, req.method === "HEAD" ? "HEAD" : "GET", range, controller.signal);
    // Few sources say which version of a file they hand out, and without that the system starts a broken transfer over.
    const tagOf = (answer: Response) => {
      const ranges = answer.status === 206 || answer.headers.get("accept-ranges")?.toLowerCase() === "bytes";
      const version = ranges ? versionOf(answer) : undefined;
      return version ? sealed([ticketId, "original", version]) : undefined;
    };
    try {
      upstream = await openUpstream(req.headers.range);
      // A range past the end of a file that got shorter is another file as well.
      if (req.headers.range && (upstream.status === 416
        || upstream.status === 206 && req.headers["if-range"] !== undefined && req.headers["if-range"] !== tagOf(upstream))) {
        await upstream.body?.cancel();
        upstream = await openUpstream();
      }
    } finally { clearTimeout(headerTimeout); }
    if (!upstream.ok) { await upstream.body?.cancel(); throw new Error("Download source unavailable."); }
    if (expired()) { await upstream.body?.cancel(); return expiredAnswer(); }

    countBytes(res, statMeta({ source: "download", url: stream.url, title, addonKey: stream.addonKey, addonName: stream.addonName, kind: media?.kind }));
    deviceTransfers.attach(ticketId, { userId: ticket.owner.userId, username: user?.username, filename: ticket.filename, app: ticket.copyPlan !== undefined, source: "addon", addonName: stream.addonName }, res);
    res.status(upstream.status).attachment(ticket.filename).setHeader("cache-control", "private, no-store");
    for (const name of ["content-type", "content-length", "content-range", "accept-ranges"]) {
      const value = upstream.headers.get(name); if (value) res.setHeader(name, value);
    }
    const tag = tagOf(upstream);
    if (tag) res.setHeader("etag", tag);
    if (!upstream.body) return void res.end();
    try { await pipeline(Readable.fromWeb(upstream.body as never), res, { signal: controller.signal }); record(); }
    catch (error) { if (!res.destroyed && !res.writableEnded) throw error; }
  }));

  app.post("/api/device-source", asyncRoute(async (req, res) => {
    assertMaySaveToDevice(req);
    requireAccess(req, { permission: "downloadToDevice" });
    const owner = ownerOf(req);
    const user = currentUser(req);
    if (!user) throw new ResourceError(401, "AUTH_REQUIRED");
    const type = req.body.type;
    const videoId = req.body.videoId;
    if ((type !== "movie" && type !== "series") || typeof videoId !== "string" || !videoId) {
      throw new AppError("The source request is invalid.", "err.invalidRequest", 400);
    }
    const mediaKind = type === "series" ? "episode" : "movie";
    let snapshot: SourceAdmissionSnapshotV1;
    try {
      const requested = req.body.profile;
      const reference = requested === undefined || requested === null
        ? defaultDeviceSourceProfileReference({ store }, user, mediaKind)
        : requested;
      if (reference === undefined) throw sourceAdmissionError("operationUnsupported");
      snapshot = materializeDeviceSource(user, reference, mediaKind);
    } catch (error) {
      if (error instanceof SourceAdmissionValidationError) throw invalidSourceProfileReference();
      if (error instanceof SourceAdmissionRejected) throw sourceAdmissionError(error.code);
      throw error;
    }
    if (snapshot.profile.template !== "rules") {
      throw new AppError("This source profile cannot be used for this operation.", "err.sourceProfileOperationUnavailable", 400);
    }
    const local = await localCopyForDevice(type, videoId, viewerOf(user));
    if (local) {
      requireAccess(req, { permission: "downloadToDevice", libraryId: local.libraryId });
      return void res.setHeader("cache-control", "private, no-store").status(200).json({ kind: "library", path: local.path });
    }

    const disconnect = routeDisconnectSignal(req, res);
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), deviceSourceDeadlineMs);
    timer.unref();
    const signal = AbortSignal.any([disconnect.signal, timeout.signal]);
    const tried: string[] = [];
    let cursor: Parameters<RulesProfileResolver>[0]["cursor"];
    let unsuitable = 0;
    const preferences = store.prefs(owner.userId);
    try {
      while (!signal.aborted && unsuitable < 5) {
        assertMaySaveToDevice(req);
        let outcome;
        try {
          outcome = await abortable(resolveDeviceSource({
            source: {
              type,
              videoId,
              tried: [...tried],
              selection: {
                addonKeys: [],
                sourceStrategy: "priority",
                audioLanguage: preferences.audioLanguage,
                subtitleLanguage: preferences.subtitleLanguage,
                subtitleMode: "optional",
                targetSettings: defaultDownloadSettings().movie,
              },
            },
            snapshot,
            ownerUserId: owner.userId,
            signal,
            ...(cursor === undefined ? {} : { cursor }),
          }), signal);
        } catch (error) {
          if (signal.aborted) break;
          throw error;
        }
        if (signal.aborted) break;
        if (outcome.status === "budgetExhausted") {
          cursor = outcome.cursor;
          await new Promise<void>((resolve) => setImmediate(resolve));
          continue;
        }
        if (outcome.status === "accessDenied") {
          assertMaySaveToDevice(req);
          break;
        }
        if (outcome.status !== "selected") break;
        cursor = undefined;
        let stream = outcome.stream;
        if ("remoteDownload" in outcome) {
          const ref = outcome.remoteDownload;
          if (ref.ownerUserId !== owner.userId) {
            tried.push(`remote:${remoteDownloadKey(ref)}`);
            unsuitable += 1;
            continue;
          }
          const remoteLibrary = store.remoteLibraries().find((library) => library.id === ref.libraryId);
          if (capabilitiesOf(ref.provider)?.namespacedItemIds === true && !remoteLibrary?.remoteUuid) {
            tried.push(`remote:${remoteDownloadKey(ref)}`);
            unsuitable += 1;
            continue;
          }
          const base = {
            provider: ref.provider,
            serverId: ref.serverId,
            accountId: ref.accountId,
            itemId: ref.itemId,
            connectionId: ref.connectionId,
            libraryId: ref.libraryId,
            generation: ref.generation,
            copyKind: type === "series" ? "series" as const : "movie" as const,
            ...(remoteLibrary?.remoteUuid ? { libraryNamespace: remoteLibrary.remoteUuid } : {}),
            owner: { ...owner, secretStamp: remoteSecretStamp(user.secret) },
          };
          try {
            const url = sealRemoteContent({ ...base, mediaSourceId: ref.mediaSourceId });
            stream = {
              ...stream,
              url,
              ...(ref.subtitles?.length ? {
                subtitles: ref.subtitles.map((subtitle) => ({
                  url: sealRemoteContent({ ...base, mediaSourceId: ref.mediaSourceId, subtitleIndex: subtitle.index }),
                  ...(subtitle.language ? { lang: subtitle.language } : {}),
                })),
              } : {}),
            };
          } catch {
            tried.push(`remote:${remoteDownloadKey(ref)}`);
            unsuitable += 1;
            continue;
          }
        }

        let info: ProbeMediaInfo | undefined;
        let layout: Awaited<ReturnType<typeof looked>>["layout"] = "unknown";
        try {
          ({ info, layout } = await abortable(looked(stream, owner, signal), signal));
        } catch (error) {
          if (signal.aborted) break;
        }
        if (!info) {
          unsuitable += 1;
          tried.push("remoteDownload" in outcome ? `remote:${remoteDownloadKey(outcome.remoteDownload)}` : stream.url ?? "");
          continue;
        }
        const plan = deviceCopyPlan(info, {
          audioLanguage: preferences.audioLanguage,
          secondAudioLanguage: preferences.secondAudioLanguage,
          layout,
          playlist: isPlaylist(stream.url ?? ""),
        });
        // The size of a playlist is the length of its text.
        const size = info.container.split(",").includes("hls") ? undefined : info.size;
        const limits = snapshot.policy.constraints.bytes;
        const wrongSize = size !== undefined && limits !== undefined && !inRange(size, limits);
        if (wrongSize) log("INFO", "Source outside the rule's size range", { size, range: limits });
        if (plan.fit === "no" || wrongSize) {
          unsuitable += 1;
          tried.push("remoteDownload" in outcome ? `remote:${remoteDownloadKey(outcome.remoteDownload)}` : stream.url ?? "");
          continue;
        }

        assertMaySaveToDevice(req);
        requireAccess(req, { permission: "downloadToDevice", ...contentOf(stream) });
        const publicStream = mediaResources.publicStream(stream, owner);
        const subtitles: Array<{ subtitleId: string; lang?: string; addonName?: string }> = [];
        const chosen = "subtitle" in outcome ? outcome.subtitle : undefined;
        if (chosen) {
          requireAccess(req, { ...contentOf(chosen) });
          const subtitleId = mediaResources.add({ url: chosen.url, addonKey: chosen.addonKey }, owner, "subtitle");
          subtitles.push({
            subtitleId,
            ...(chosen.lang ? { lang: safeSourceText(chosen.lang, chosen) } : {}),
            ...(chosen.addonName ? { addonName: safeSourceText(chosen.addonName, chosen) } : {}),
          });
        }
        return void res.setHeader("cache-control", "private, no-store").status(200).json({
          kind: "stream",
          stream: publicStream,
          subtitles,
        });
      }
    } finally {
      clearTimeout(timer);
      disconnect.dispose();
    }
    if (!disconnect.signal.aborted && !res.writableEnded) throw noMatchingSource();
  }));

  /** Stopping a device transfer is asked for the running responses and the ticket together:
   *  the transfer is destroyed first, so a range request that arrives afterwards finds the
   *  link expired. A stranger's id is answered like one that does not exist. */
  /** Clearing takes the finished rows the caller may see; a running one has its own stop. */
  app.delete("/api/device-transfers", (req, res) => {
    deviceTransfers.clear(viewerOf(currentUser(req)));
    res.status(204).end();
  });

  app.delete("/api/device-transfers/:id", asyncRoute(async (req, res) => {
    const ticketId = deviceTransfers.abort(String(req.params.id), viewerOf(currentUser(req)));
    if (!ticketId) throw new AppError("The item was not found.", "err.itemNotFound", 404);
    deviceDownloadTickets.delete(ticketId);
    res.status(204).end();
  }));
}

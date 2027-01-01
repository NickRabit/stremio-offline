import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { domainToUnicode } from "node:url";
import { INTERNAL_TOKEN } from "./auth.js";
import { normalizeLanguage } from "./language.js";
import { isRemoteMediaStream, openRemoteContent } from "./media-server-reference.js";
import { claimsOnline, onlineSourceOf } from "./online-source.js";
import {
  MediaServerError,
  READ_ONLY_MEDIA_CAPABILITIES,
  progressIdentity,
  remoteProgressKey,
  type RemoteLibraryRecord,
} from "./media-server-types.js";
import type { PublicStream, StreamItem } from "./types.js";
import type { MediaInfo } from "./naming.js";
import type { DeviceCopyPlan } from "./device-copy.js";
import type { MediaInfo as ProbeMediaInfo } from "./probe.js";

/** Who holds a resource. `userId` answers permission and ownership questions; `sid` keeps
 *  one person's phone and their television apart, and is what a single device is signed
 *  out by. */
export interface ResourceOwner { userId: string; sid: string; expiresAt: number }

/** A one-shot permit to pull a file down to the device at the keyboard. It is bound to the
 *  session that asked for it and never outlives it, so it lives beside the owner it names. */
export interface DeviceDownloadTicket {
  owner: ResourceOwner;
  expiresAt: number;
  filename: string;
  copyPlan?: DeviceCopyPlan;
  copyInfo?: ProbeMediaInfo;
  /** The copy came out longer than its file promised, so the next promise leaves its word aside. */
  outgrown?: boolean;
  /** The copy came out broken, so the next one is cut at every key frame. */
  cutShort?: boolean;
  /** That one came out broken too. The same conversion would only break again. */
  unmakeable?: boolean;
  /** The version of the source the last converted copy was made of. */
  stamp?: string;
  source: { kind: "local"; path: string } | { kind: "remote"; stream: StreamItem; title: string; media?: MediaInfo };
}
export type ResourceScope = "source" | "media" | "subtitle";
export type RemoteLibraryResolver = (libraryId: string) => Pick<RemoteLibraryRecord, "remoteUuid"> | undefined;
interface Resource {
  id: string; owner: ResourceOwner; scope: ResourceScope; stream: StreamItem;
  expiresAt: number; parent?: string; bytes: number; key: string;
}
/** A listed row as a restart carries it over. */
export interface ResourceSnapshot {
  id: string; owner: ResourceOwner; scope: ResourceScope; stream: StreamItem;
  expiresAt: number; key: string; bytes: number;
}
export class ResourceError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code === "RESOURCE_LIMIT" ? "Too many media resources. Try again later." : "Media resource expired or unavailable. Select the source again.");
  }
}

const decoded = (value: string) => {
  try { return decodeURIComponent(value); } catch { return value; }
};
const decodedForms = (value: string) => {
  const forms = new Set([value]);
  let current = value;
  for (let pass = 0; pass < 2; pass += 1) {
    const next = decoded(current);
    if (next === current) break;
    forms.add(next);
    current = next;
  }
  return forms;
};
const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const percentEncoded = (value: string) =>
  [...Buffer.from(value)].map((byte) => `%${byte.toString(16).padStart(2, "0")}`).join("");
const fullwidth = (value: string) =>
  [...value].map((character) => {
    const code = character.codePointAt(0)!;
    return code >= 0x21 && code <= 0x7e ? String.fromCodePoint(code + 0xfee0) : character;
  }).join("");
const HOST_DOT = "(?:\\.|%2e|。|．|｡|%e3%80%82|%ef%bc%8e|%ef%bd%a1)";
const hostPatterns = new Map<string, RegExp>();
/** A hostname is case-insensitive and may be raw, NFC/NFD, or percent-encoded
 *  character by character. */
const hostPattern = (host: string) => {
  const cached = hostPatterns.get(host);
  if (cached) return cached;
  const inside = (host.match(/\P{M}\p{M}*|\p{M}+/gu) ?? [...host]).map((graph) => {
    if (".。．｡".includes(graph)) return HOST_DOT;
    const forms = [graph.normalize("NFC"), graph.normalize("NFD")];
    const lower = forms.map((form) => form.toLowerCase());
    const upper = forms.map((form) => form.toUpperCase());
    const variants = new Set([...forms, ...lower, ...upper, ...forms.map(fullwidth)]);
    const encoded = [...variants].map((form) =>
      [...form].map((character) => `(?:${escapePattern(character)}|${escapePattern(percentEncoded(character))})`).join(""));
    return `(?:${[...variants].map(escapePattern).join("|")}|${encoded.join("|")})`;
  }).join("");
  const pattern = new RegExp(`(^|[^a-z0-9-])(?:[a-z0-9-]+${HOST_DOT})*${inside}${HOST_DOT}?(?=$|[^a-z0-9-])`, "giu");
  if (hostPatterns.size >= 128) hostPatterns.delete(hostPatterns.keys().next().value!);
  hostPatterns.set(host, pattern);
  return pattern;
};

export function safeSourceText(value: unknown, stream: StreamItem): string | undefined {
  if (typeof value !== "string") return undefined;
  let text = value.slice(0, 4096);
  const secrets: string[] = [];
  const hosts = new Set<string>();
  const canonicalHosts = new Set<string>();
  for (const raw of [stream.url, stream.externalUrl, ...(stream.subtitles ?? []).map((item) => item.url)]) {
    if (!raw) continue;
    secrets.push(raw);
    try {
      const url = new URL(raw);
      const pathParts = url.pathname.split("/").filter(Boolean);
      const displayNames = [...decodedForms(stream.behaviorHints?.filename ?? "")];
      const host = url.hostname.replace(/\.+$/, "");
      const unicodeHost = domainToUnicode(host);
      hosts.add(host);
      hosts.add(unicodeHost);
      canonicalHosts.add(host);
      if (url.port) {
        hosts.add(`${host}:${url.port}`);
        hosts.add(`${unicodeHost}:${url.port}`);
      }
      secrets.push(
        ...(url.username ? [url.username] : []),
        ...(url.password ? [url.password] : []),
        ...pathParts.filter((part) => part.length >= 8
          && ![...decodedForms(part)].some((form) => displayNames.some((name) => name.includes(form)))),
        ...url.searchParams.values(),
      );
    } catch { /* Invalid source addresses are never returned. */ }
  }
  for (const value of Object.values(stream.behaviorHints?.proxyHeaders?.request ?? {})) secrets.push(value, ...value.split(/\s+/));
  for (const secret of secrets.sort((a, b) => b.length - a.length)) {
    for (const base of decodedForms(secret)) {
      if (base.length < 3) continue;
      for (const form of [base, encodeURIComponent(base), Buffer.from(base).toString("base64"), Buffer.from(base).toString("base64url")]) {
        text = text.split(form).join("[redacted]");
      }
    }
  }
  const redactHost = (host: string) => {
    const pattern = hostPattern(host);
    pattern.lastIndex = 0;
    text = text.replace(pattern, (_match, before: string) => `${before}[redacted]`);
  };
  for (const host of [...hosts].filter((item) => item.length >= 3).sort((a, b) => b.length - a.length)) {
    redactHost(host);
    for (const base of decodedForms(host)) {
      if (base.length < 3) continue;
      for (const form of [Buffer.from(base).toString("base64"), Buffer.from(base).toString("base64url")])
        text = text.split(form).join("[redacted]");
    }
  }
  if (canonicalHosts.size) {
    text = text.replace(/(?<![a-z0-9-])(?:\[[0-9a-f:.%]+\]|(?:[0-9a-fx]+\.)*[0-9a-fx]+)(?::\d+)?(?![a-z0-9-])/gi,
      (candidate) => {
        try {
          const host = new URL(`http://${candidate}`).hostname.replace(/\.+$/, "");
          return canonicalHosts.has(host) ? "[redacted]" : candidate;
        } catch { return candidate; }
    });
    text = text.replace(/\S+/gu, (token) => {
      if (!/[^\x00-\x7f]/u.test(token) && !/[.。．｡%]/.test(token)) return token;
      let start = 0;
      let end = token.length;
      while (start < end && `([{"'“‘<`.includes(token[start])) start += 1;
      while (end > start && `.,;!?)]}>"'”’`.includes(token[end - 1])) end -= 1;
      const candidate = token.slice(start, end);
      try {
        const host = new URL(`http://${candidate}`).hostname.replace(/\.+$/, "");
        return canonicalHosts.has(host) ? `${token.slice(0, start)}[redacted]${token.slice(end)}` : token;
      } catch { return token; }
    });
  }
  return text.replace(/(?:https?:\/\/|https?%3a%2f%2f|file:\/\/)\S+/gi, "[redacted]")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

const INFO_HASH = /^(?:[a-f0-9]{40}|[a-z2-7]{32})$/i;
const MAGNET_HASH = /xt=urn:btih:([a-z0-9]+)/i;

export function infoHashOf(stream: StreamItem): string | undefined {
  const direct = typeof stream.infoHash === "string" ? stream.infoHash.trim() : "";
  if (INFO_HASH.test(direct)) return direct.toLowerCase();
  const fromMagnet = typeof stream.url === "string" ? MAGNET_HASH.exec(stream.url)?.[1] : undefined;
  return fromMagnet && INFO_HASH.test(fromMagnet) ? fromMagnet.toLowerCase() : undefined;
}

/** Playlist entries are sealed onto the parent instead of stored: a 2-hour HLS
 *  VOD would otherwise create thousands of media records, hit the cap (429),
 *  and 404 after a seek once the previous generation's ids were gone. AES-GCM
 *  keeps the origin URL off the client; a deterministic IV makes a rewrite stable. */
const mediaSealKey = () => Buffer.from(INTERNAL_TOKEN, "hex");

export function sealedMediaUrl(parentId: string, url: string): string {
  const iv = createHash("sha256").update(`${parentId}\0${url}`).digest().subarray(0, 12);
  const cipher = createCipheriv("aes-256-gcm", mediaSealKey(), iv);
  cipher.setAAD(Buffer.from(parentId));
  const enc = Buffer.concat([cipher.update(url, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString("base64url");
}

export function openMediaUrl(parentId: string, token: string): string | undefined {
  try {
    const buf = Buffer.from(token, "base64url");
    if (buf.length < 29) return;
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const decipher = createDecipheriv("aes-256-gcm", mediaSealKey(), iv);
    decipher.setAAD(Buffer.from(parentId));
    decipher.setAuthTag(tag);
    const url = Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString("utf8");
    return /^https?:\/\//i.test(url) ? url : undefined;
  } catch { return; }
}

export const mediaChildPath = (parentId: string, url: string) => `/api/media/${parentId}/u/${sealedMediaUrl(parentId, url)}`;

/** Loopback FFmpeg/ffprobe carry ?token=, not a cookie. The path must accept playlist
 *  children (`/u/...`) too, or HLS probe gets 401 and anime will not start. */
export const isInternalMediaPath = (path: string) =>
  /^(?:\/api)?\/media\/[A-Za-z0-9_-]{43}(?:\/u\/[A-Za-z0-9_-]+)?$/.test(path);

/** A sealed address that opens to an external-subtitle reference. Only such a reference may be
 *  advertised as a subtitle, and only the owner it was sealed for may read it. */
export const isRemoteSubtitleStream = (stream: Pick<StreamItem, "url">): boolean => {
  if (!isRemoteMediaStream(stream)) return false;
  return openRemoteContent(stream.url)?.subtitleIndex !== undefined;
};

export function streamKind(stream: StreamItem): PublicStream["kind"] {
  if (claimsOnline(stream)) return "unsupported";
  if (isRemoteMediaStream(stream)) return openRemoteContent(stream.url) ? "remote" : "unsupported";
  if (stream.url?.startsWith("file://")) return "library";
  if (/^https?:\/\//i.test(stream.url ?? "")) return "remote";
  if (infoHashOf(stream) || /^magnet:/i.test(stream.url ?? "")) return "torrent";
  return "unsupported";
}

/** The same source's handle in every session: a short hash, never an address. */
export function stableSourceKey(stream: StreamItem, kind: PublicStream["kind"]): string {
  const h = (...parts: string[]) => createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 24);
  const online = onlineSourceOf(stream);
  if (online) return `o:${h(stream.addonKey ?? "", online.provider, online.assetId, online.sourceId)}`;
  if (kind === "remote") {
    const ref = openRemoteContent(stream.url);
    if (ref) return `m:${h(ref.libraryId, ref.itemId, ref.mediaSourceId)}`;
  }
  if (typeof stream.infoHash === "string") return `t:${h(stream.addonKey ?? "", stream.infoHash.toLowerCase(), String(stream.fileIdx ?? ""))}`;
  if (kind === "library") return `f:${h(stream.url ?? "")}`;
  const filename = stream.behaviorHints?.filename;
  if (filename) return `a:${h(stream.addonKey ?? "", filename, String(stream.behaviorHints?.videoSize ?? ""), stream.name ?? "")}`;
  return `u:${h(stream.addonKey ?? "", stream.url ?? stream.externalUrl ?? "")}`;
}

/** The stable key a library file plays under, from its stored (qualified) library key. */
export const stableKeyOfFile = (key: string): string => stableSourceKey({ url: `file://${key}` }, "library");

/** The stable key a media-server version plays under, from the writer a position names. */
export const stableKeyOfRemote = (writer: { libraryId: string; itemId: string; mediaSourceId: string }): string =>
  `m:${createHash("sha256").update([writer.libraryId, writer.itemId, writer.mediaSourceId].join("\n")).digest("hex").slice(0, 24)}`;

/** The headers a source is asked with, as every reader of it sends them. */
export function proxyRequestHeaders(request: Record<string, string> | undefined): Headers {
  const headers = new Headers(request);
  for (const name of ["host", "connection", "content-length", "transfer-encoding", "x-forwarded-for", "forwarded"]) headers.delete(name);
  return headers;
}

/** An online source without anything else an addon sent that could be downloaded or opened. */
export function onlineOnly(input: StreamItem): StreamItem {
  if (!claimsOnline(input)) return input;
  const online = onlineSourceOf(input);
  return {
    ...(online ? { onlineSource: online } : {}),
    name: safeSourceText(input.name, input),
    title: safeSourceText(input.title, input),
    description: safeSourceText(input.description, input),
    addonKey: input.addonKey,
    addonName: safeSourceText(input.addonName, input),
    behaviorHints: {},
  };
}

function normalizedStream(input: StreamItem): StreamItem {
  if (isRemoteMediaStream(input) && !openRemoteContent(input.url)) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
  if (claimsOnline(input)) return onlineOnly(input);
  const headers = proxyRequestHeaders(input.behaviorHints?.proxyHeaders?.request);
  const infoHash = infoHashOf(input);
  const fileIdx = Number.isInteger(input.fileIdx) && (input.fileIdx as number) >= 0 ? input.fileIdx : undefined;
  const languageCodes = (values: unknown): string[] | undefined => {
    if (!Array.isArray(values)) return undefined;
    const normalized = [...new Set(values.flatMap((value) => {
      if (typeof value !== "string") return [];
      const language = normalizeLanguage(value);
      return language ? [language] : [];
    }))];
    return normalized.length ? normalized : undefined;
  };
  const audioLanguages = languageCodes(input.audioLanguages);
  const remoteSubtitles = isRemoteMediaStream(input)
    ? input.subtitles?.flatMap((subtitle) => {
        const ref = openRemoteContent(subtitle.url);
        return ref?.subtitleIndex === undefined ? [] : [{
          url: subtitle.url,
          lang: subtitle.lang,
        }];
      })
    : undefined;
  return {
    url: typeof input.url === "string" && !/^magnet:/i.test(input.url) ? input.url : undefined,
    infoHash, fileIdx,
    name: safeSourceText(input.name, input), title: safeSourceText(input.title, input),
    description: safeSourceText(input.description, input), addonKey: input.addonKey,
    addonName: safeSourceText(input.addonName, input),
    audioLanguages,
    subtitleLanguages: languageCodes(input.subtitleLanguages),
    audioLanguagesGuessed: audioLanguages && input.audioLanguagesGuessed === true ? true : undefined,
    ...(remoteSubtitles?.length ? { subtitles: remoteSubtitles } : {}),
    behaviorHints: { filename: safeSourceText(input.behaviorHints?.filename, input),
      bingeGroup: safeSourceText(input.behaviorHints?.bingeGroup, input),
      notWebReady: input.behaviorHints?.notWebReady === true,
      videoSize: Number.isFinite(input.behaviorHints?.videoSize) ? input.behaviorHints?.videoSize : undefined,
      proxyHeaders: { request: Object.fromEntries(headers) } },
  };
}

export class MediaResources {
  private entries = new Map<string, Resource>();
  private dedup = new Map<string, string>();
  private expired = new Map<string, { sid: string; scope: ResourceScope }>();
  private creationWindows = new Map<string, { at: number; count: number }>();
  private bindings = new WeakMap<StreamItem, string>();
  private internalBindings = new WeakMap<StreamItem, string>();
  private bytes = 0;
  private prunedAt = Number.NEGATIVE_INFINITY;
  constructor(private now = Date.now, private maxEntries = 20_000, private maxBytes = 64 * 1024 * 1024,
    private creationsPerMinute = 1200, private maxSessions = 500) {}

  private prune(force = false) {
    if (!force && this.now() - this.prunedAt < 1000) return;
    this.prunedAt = this.now();
    for (const record of [...this.entries.values()]) if (record.expiresAt <= this.now()) this.remove(record.id, true);
  }

  private fits(bytes: number) {
    return this.entries.size < this.maxEntries && this.bytes + bytes <= this.maxBytes;
  }

  /**
   * A selection is re-created the moment the user opens the list again, so a full
   * registry drops the oldest ones instead of refusing the request. Playback claims
   * and everything hanging off them are never evicted -- they cannot be re-created
   * without interrupting what is already running.
   */
  private reserve(bytes: number) {
    if (this.fits(bytes)) return;
    this.prune(true);
    for (const record of [...this.entries.values()]) {
      if (this.fits(bytes)) return;
      if (record.scope === "media" || record.parent) continue;
      this.remove(record.id, true);
    }
    if (!this.fits(bytes)) throw new ResourceError(429, "RESOURCE_LIMIT");
  }

  /**
   * The window bounds how often a session asks for sources, not how many a title happens
   * to carry: a stocked provider answers one episode with hundreds of streams, and billing
   * each of them spends the session's minute on a single click.
   */
  private charge(sid: string) {
    for (const [key, window] of this.creationWindows) if (window.at + 60_000 <= this.now()) this.creationWindows.delete(key);
    if (!this.creationWindows.has(sid)) {
      while (this.creationWindows.size >= this.maxSessions) this.creationWindows.delete(this.creationWindows.keys().next().value!);
    }
    const window = this.creationWindows.get(sid) ?? { at: this.now(), count: 0 };
    if (window.count >= this.creationsPerMinute) throw new ResourceError(429, "RESOURCE_LIMIT");
    window.count++;
    this.creationWindows.set(sid, window);
  }

  private expiryOf(owner: ResourceOwner, scope: ResourceScope, parent?: string, stream?: StreamItem) {
    const referenceExpiry = stream && isRemoteMediaStream(stream)
      ? openRemoteContent(stream.url)?.owner.expiresAt
      : undefined;
    return Math.min(
      owner.expiresAt,
      referenceExpiry ?? owner.expiresAt,
      scope === "media" || parent ? owner.expiresAt : this.now() + 30 * 60_000,
    );
  }

  add(stream: StreamItem, owner: ResourceOwner, scope: ResourceScope, parent?: string, unique = false, bill = true): string {
    this.prune();
    if (owner.expiresAt <= this.now()) throw new ResourceError(410, "RESOURCE_EXPIRED");
    if (parent) this.get(parent, owner.sid, "media");
    this.assertRemoteOwner(stream, owner, scope);
    const normalized = normalizedStream(stream);
    const serialized = JSON.stringify(normalized);
    const key = createHash("sha256").update(JSON.stringify([owner.sid, scope, parent, serialized, unique ? randomBytes(16).toString("hex") : ""])).digest("hex");
    const existing = this.dedup.get(key);
    if (existing) {
      // Listing the same row again is the viewer still wanting it, so it lives as long as a new one.
      const record = this.entries.get(existing);
      if (record && record.scope !== "media" && !record.parent) {
        // A renewed sign-in lists the row under the same id; the record follows the renewed owner,
        // or the next keep would pull it back to the old deadline.
        // Two listings can finish out of order, so the later deadline wins.
        if (owner.expiresAt >= record.owner.expiresAt) record.owner = { ...owner };
        record.expiresAt = this.expiryOf(record.owner, scope, parent, stream);
      }
      return existing;
    }
    if (scope === "source" && bill) this.charge(owner.sid);
    const bytes = Buffer.byteLength(serialized) + 512;
    this.reserve(bytes);
    const id = randomBytes(32).toString("base64url");
    const expiresAt = this.expiryOf(owner, scope, parent, stream);
    this.entries.set(id, { id, owner: { ...owner }, scope, stream: normalized, expiresAt, parent, bytes, key });
    this.dedup.set(key, id);
    this.bytes += bytes;
    return id;
  }

  get(id: string, sid: string | undefined, scope: ResourceScope, internal = false): Resource {
    const record = this.entries.get(id);
    if (!record) {
      const expired = this.expired.get(id);
      const owned = expired && expired.sid === sid && expired.scope === scope;
      throw new ResourceError(owned ? 410 : 404, owned ? "RESOURCE_EXPIRED" : "RESOURCE_NOT_FOUND");
    }
    if ((!internal && record.owner.sid !== sid) || record.scope !== scope) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
    if (record.expiresAt <= this.now()) {
      this.remove(id, true);
      throw new ResourceError(410, "RESOURCE_EXPIRED");
    }
    if (record.parent) this.get(record.parent, sid, "media", internal);
    return record;
  }

  /** A session that is playing still wants what it listed: the viewer may switch to another
   *  source or restart late in a long play, with ids and subtitles listed when the play began.
   *  Every ping keeps them as long as a new listing would, so they live 30 minutes past the
   *  last sign of the player rather than past the listing. A dropped id is never revived. */
  keepListed(sid: string) {
    const now = this.now();
    for (const record of this.entries.values()) {
      if (record.owner.sid !== sid || record.parent || record.scope === "media" || record.expiresAt <= now) continue;
      record.expiresAt = this.expiryOf(record.owner, record.scope, record.parent, record.stream);
    }
  }

  remove(id: string, expired = false) {
    const record = this.entries.get(id);
    if (!record) return;
    this.entries.delete(id); this.dedup.delete(record.key); this.bytes -= record.bytes;
    if (expired) {
      this.expired.set(id, { sid: record.owner.sid, scope: record.scope });
      while (this.expired.size > Math.min(this.maxEntries, 5_000)) this.expired.delete(this.expired.keys().next().value!);
    }
    for (const child of this.entries.values()) if (child.parent === id) this.remove(child.id, expired);
  }

  revoke(sid?: string) {
    for (const record of this.entries.values()) if (!sid || record.owner.sid === sid) this.remove(record.id);
  }

  /** Everything one account holds, across all its devices. */
  revokeUser(userId: string): string[] {
    return this.revokeWhere((owner) => owner.userId === userId);
  }

  /** Removes every resource the predicate names and answers with the ids, so that the
   *  responses reading them can be destroyed by the same sweep. A child whose parent goes
   *  is removed with it and its id is part of the answer, which is what the reader of a
   *  subtitle is tracked under. */
  revokeWhere(match: (owner: ResourceOwner, stream: StreamItem) => boolean): string[] {
    const removed: string[] = [];
    for (const record of [...this.entries.values()]) {
      if (!match(record.owner, record.stream)) continue;
      removed.push(record.id);
      this.remove(record.id);
    }
    return removed;
  }

  /** What a resource reads, for a check that asks on nobody's behalf. */
  streamOf(id: string): StreamItem | undefined { return this.entries.get(id)?.stream; }

  mediaStream(source: StreamItem, owner: ResourceOwner): { stream: StreamItem; resourceId: string } {
    const resourceId = this.add(source, owner, "media", undefined, true);
    const stream = structuredClone(this.get(resourceId, owner.sid, "media").stream);
    this.bindings.set(stream, resourceId);
    return { stream, resourceId };
  }

  /** The listed sources and subtitles of the given sign-ins, for a restart to hand back. Only
   *  top-level rows of real accounts are taken: a media claim dies with its playback session, a
   *  media-server reference is sealed with this process's key, and an internal claim is made
   *  again by its own reader. */
  snapshot(sids: ReadonlySet<string>): ResourceSnapshot[] {
    const now = this.now();
    const rows: ResourceSnapshot[] = [];
    for (const record of this.entries.values()) {
      if (record.parent || record.scope === "media" || record.expiresAt <= now) continue;
      if (!sids.has(record.owner.sid) || record.owner.userId === "internal" || isRemoteMediaStream(record.stream)) continue;
      rows.push({ id: record.id, owner: { ...record.owner }, scope: record.scope, stream: record.stream,
        expiresAt: record.expiresAt, key: record.key, bytes: record.bytes });
    }
    return rows;
  }

  /** Puts back what [snapshot] took before a restart, under the same ids. A row whose owner the
   *  caller no longer accepts, that has expired, or that would not fit is left out. */
  restore(rows: readonly ResourceSnapshot[], accept: (owner: ResourceOwner) => boolean): number {
    const now = this.now();
    let restored = 0;
    for (const row of rows) {
      if (row.scope === "media" || row.expiresAt <= now || row.owner.expiresAt <= now) continue;
      if (this.entries.has(row.id) || this.dedup.has(row.key) || !accept(row.owner)) continue;
      if (isRemoteMediaStream(row.stream) || !this.fits(row.bytes)) continue;
      this.entries.set(row.id, { id: row.id, owner: { ...row.owner }, scope: row.scope, stream: row.stream,
        expiresAt: Math.min(row.expiresAt, row.owner.expiresAt), key: row.key, bytes: row.bytes });
      this.dedup.set(row.key, row.id);
      this.bytes += row.bytes;
      restored++;
    }
    return restored;
  }

  /** A media-proxy entry for a reader inside the server -- a download, a device transfer --
   *  that outlives no one's session. Released by the caller when the read ends. */
  claimInternal(stream: StreamItem, lifetimeMs: number): { path: string; release(): void } {
    if (isRemoteMediaStream(stream)) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
    const id = this.add(stream, {
      userId: "internal",
      sid: `internal-${randomBytes(12).toString("base64url")}`,
      expiresAt: this.now() + lifetimeMs,
    }, "media", undefined, true, false);
    return { path: `/api/media/${id}`, release: () => this.remove(id) };
  }

  path(stream: StreamItem): string {
    const claimed = this.bindings.get(stream);
    if (claimed) return `/api/media/${claimed}`;
    if (isRemoteMediaStream(stream)) throw new ResourceError(404, "RESOURCE_NOT_FOUND");
    let id = this.internalBindings.get(stream);
    const record = id ? this.entries.get(id) : undefined;
    if (!record || record.expiresAt <= this.now()) {
      if (record) this.remove(record.id, true);
      id = this.add(stream, { userId: "internal", sid: "internal", expiresAt: this.now() + 30 * 60_000 }, "media");
      this.internalBindings.set(stream, id);
    }
    return `/api/media/${id}`;
  }

  publicStream(stream: StreamItem, owner: ResourceOwner, remoteLibrary?: RemoteLibraryResolver): PublicStream {
    return this.materialize(stream, owner, true, remoteLibrary);
  }

  /** A listing hands out one resource per stream, and a stocked provider answers a single
   *  episode with hundreds of them. The session's minute is spent by the listing, so a click
   *  cannot exhaust it -- a refused addon used to drop out of the next-episode pick and the
   *  viewer landed on another provider, in another language. */
  listing(streams: StreamItem[], owner: ResourceOwner, remoteLibrary?: RemoteLibraryResolver): PublicStream[] {
    if (streams.length) this.charge(owner.sid);
    return streams.map((stream) => this.materialize(stream, owner, false, remoteLibrary));
  }

  private materialize(stream: StreamItem, owner: ResourceOwner, bill: boolean, remoteLibrary?: RemoteLibraryResolver): PublicStream {
    const kind = streamKind(stream);
    const sourceId = this.add(stream, owner, "source", undefined, false, bill);
    const record = this.get(sourceId, owner.sid, "source").stream;
    const result: PublicStream = {
      sourceId, kind, playable: kind === "remote" || kind === "library", stableKey: stableSourceKey(record, kind),
      name: record.name, title: record.title, description: record.description,
      addonKey: record.addonKey, addonName: record.addonName,
      ...(record.audioLanguages?.length ? {
        audioLanguages: record.audioLanguages,
        ...(record.audioLanguagesGuessed ? { audioLanguagesGuessed: true as const } : {}),
      } : {}),
      ...(record.subtitleLanguages?.length ? { subtitleLanguages: record.subtitleLanguages } : {}),
      ...(onlineSourceOf(record) ? { online: onlineSourceOf(record), onlineOnly: true as const } : {}),
      behaviorHints: { filename: record.behaviorHints?.filename, videoSize: record.behaviorHints?.videoSize,
        bingeGroup: record.behaviorHints?.bingeGroup },
      subtitles: (stream.subtitles ?? []).filter((item) => isRemoteSubtitleStream(item) || /^https?:\/\//i.test(item.url) || (kind === "library" && item.url.startsWith("file://"))).map((item) => ({
        // The addon travels with it, the way `GET /api/subtitles` mints one: a record that
        // names no content cannot be recognised by the sweep that runs when an addon is
        // removed or withdrawn, and the re-check at hand-over has nothing to check against.
        // A subtitle inside a stream listing belongs to the addon that offered the stream
        // unless it says otherwise; a library sidecar names its library through the url.
        subtitleId: this.add({ url: item.url, addonKey: item.addonKey ?? stream.addonKey, ...(item.title ? { title: item.title } : {}) }, owner, "subtitle"),
        lang: safeSourceText(item.lang, stream), addonName: safeSourceText(item.addonName, stream),
        ...(item.title ? { title: safeSourceText(item.title, stream) } : {}),
      })),
    };
    if (kind === "remote") {
      const ref = openRemoteContent(record.url);
      if (ref) {
        const library = remoteLibrary?.(ref.libraryId);
        result.capabilities = READ_ONLY_MEDIA_CAPABILITIES;
        result.provider = ref.provider;
        result.libraryId = ref.libraryId;
        let progressKey: string;
        try {
          const identity = progressIdentity(ref, {
            remoteUuid: remoteLibrary === undefined ? ref.libraryNamespace : library?.remoteUuid,
          }, ref.itemId);
          progressKey = remoteProgressKey(identity);
        } catch (error) {
          if (error instanceof MediaServerError && error.code === "not-found") {
            throw new ResourceError(404, "RESOURCE_NOT_FOUND");
          }
          throw error;
        }
        result.remoteItem = { libraryId: ref.libraryId, itemId: ref.itemId, mediaSourceId: ref.mediaSourceId, progressKey };
      }
    }
    return result;
  }

  /** A sealed remote source is only recorded for the session it was sealed for, and never
   *  outlives the reference it names. An original is never admitted as a subtitle, and a
   *  subtitle never as source or media: only the scope the reference was sealed for is
   *  accepted. A malformed attempt is refused, not stored. */
  private assertRemoteOwner(stream: StreamItem, owner: ResourceOwner, scope: ResourceScope): void {
    if (!isRemoteMediaStream(stream)) return;
    const ref = openRemoteContent(stream.url);
    if (!ref || ref.owner.userId !== owner.userId || ref.owner.sid !== owner.sid || ref.owner.expiresAt <= this.now()) {
      throw new ResourceError(404, "RESOURCE_NOT_FOUND");
    }
    if (scope === "subtitle" ? ref.subtitleIndex === undefined : ref.subtitleIndex !== undefined) {
      throw new ResourceError(404, "RESOURCE_NOT_FOUND");
    }
  }
}

export const mediaResources = new MediaResources();

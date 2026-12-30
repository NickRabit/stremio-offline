import { randomBytes } from "node:crypto";
import { DashHlsFilm } from "./dash-hls.js";
import { ManifestRefused, rewriteDashManifest, type RewrittenManifest } from "./dash-manifest.js";
import { AppError } from "./errors.js";
import { HlsFilm } from "./hls-manifest.js";
import { log } from "./logger.js";
import { ONLINE_PROTOCOL, onlineSourceOf } from "./online-source.js";
import type { ResourceOwner } from "./media-resources.js";
import { publicFetch, safeFetch } from "./security.js";
import type { AddonRecord, OnlineDevice, OnlineDrm, OnlineProtocol, OnlineSourceRef } from "./types.js";

/**
 * Playback of a source that exists only online and stays encrypted all the way to the player.
 *
 * What the addon answers -- where the film is, where its licence is, the token for it -- lives
 * in this process's memory for as long as the player does. The player gets addresses of this
 * server only. Nothing here decrypts, stores or retries with a weaker variant.
 */

const IDLE_MS = 5 * 60_000;
const RESOLVE_MS = 20_000;
const LICENSE_MS = 15_000;
const HEADERS_MS = 20_000;
const ANSWER_MAX = 64 * 1024;
const MANIFEST_MAX = 4 * 1024 * 1024;
export const LICENSE_REQUEST_MAX = 64 * 1024;
const LICENSE_ANSWER_MAX = 256 * 1024;
const CERTIFICATE_MAX = 64 * 1024;
const LICENSES_PER_MINUTE = 30;
const SESSIONS_PER_SIGN_IN = 4;
/** The index in front of one file of a film, which is a few dozen kilobytes for two hours. */
const INDEX_MAX = 1024 * 1024;
const PLAYLIST_TYPE = "application/vnd.apple.mpegurl";

/** Longer than any trailer a service puts before a film, in seconds. */
const LEAD_IN_MAX = 600;

/** `exchange`: the service wants the request as `{assetId, spc}` and answers `{ckc}`, both in base64.
 *  `keyName`: it wants the key named in the request without the `skd://` before it. */
interface License { url: string; headers: Record<string, string>; certificateUrl?: string; exchange?: "json"; keyName?: "bare" }
interface Resolved { protocol: OnlineProtocol; manifestUrl: string; headers: Record<string, string>; license: License; expiresAt?: number; leadIn?: number }

interface OnlineSession {
  id: string;
  owner: ResourceOwner;
  resourceId: string;
  addonKey: string;
  source: OnlineSourceRef;
  drm: OnlineDrm;
  device?: OnlineDevice;
  resolved: Resolved;
  film: RewrittenManifest | HlsFilm | DashHlsFilm;
  certificate?: Buffer;
  refused: boolean;
  licensedAt: number[];
  renewal?: Promise<void>;
  lastAccess: number;
  stop: AbortController;
  /** Files seen from their beginning, so a part from their middle is known to be no list. */
  seen: Set<string>;
}

/** Everything a playback needs before it exists. */
interface Prepared { source: OnlineSourceRef; drm: OnlineDrm; device?: OnlineDevice; resolved: Resolved; text: string; address: string; certificate?: Buffer; /** Described in DASH, wanted in HLS. */ listed?: boolean }
export interface OnlineStarted { id: string; drm: OnlineDrm; protocol: OnlineProtocol; manifestUrl: string; licenseUrl: string; certificateUrl?: string; /** The service wants the key named without `skd://`. */ keyName?: "bare"; /** Seconds of something else before the film itself. */ leadIn?: number }

export interface OnlinePlaybackDeps {
  enabled(): boolean;
  /** The addon as it is now, or nothing once it is gone or switched off. */
  addon(key: string): AddonRecord | undefined;
  /** Called once for every playback that ends, however it ended. */
  onStop(id: string, resourceId: string): void;
  now?: () => number;
  fetchAddon?: (url: string, init: RequestInit) => Promise<Response>;
  fetchPublic?: typeof publicFetch;
}

/** A failure already put in words for the viewer. */
class OnlineError extends AppError {}
/** One that asking again would only be going round. */
class Refusal extends OnlineError {}

const gone = () => new OnlineError("The playback session no longer exists.", "err.playbackSessionGone", 404);
const unavailable = () => new OnlineError("The online service did not answer. Try again in a moment.", "err.onlineUnavailable", 502);
const notAvailable = () => new Refusal("This title is not available online any more.", "err.onlineNotAvailable", 409);
const licenseRefused = () => new Refusal("The online service did not issue a licence for this title.", "err.onlineLicenseRefused", 409);
export const onlineDisabled = () => new OnlineError("Playback of protected online sources is switched off on this server.", "err.onlineDisabled", 409);

const REFUSALS: Record<string, () => AppError> = {
  "sign-in": () => new Refusal("The online service refused the sign-in. Check the account in the addon.", "err.onlineSignIn", 409),
  "not-entitled": () => new Refusal("The account set up in the addon may not play this title.", "err.onlineNotEntitled", 409),
  "not-available": notAvailable,
};

/** Headers that belong to one connection, to the browser's request, or to this server. */
const OWN_HEADERS = new Set([
  "host", "connection", "keep-alive", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
  "content-length", "content-type", "content-encoding", "accept-encoding", "range", "if-range", "expect",
]);

/** What a browser would tell any address. The rest an addon names is meant for the one it named. */
const BROWSER_HEADERS = /^(?:accept|accept-language|user-agent|referer|origin|dnt|priority|sec-(?:ch-ua|fetch)(?:-[a-z-]+)?)$/;

/** The media headers for `address`. A manifest may send the player to other hosts, and those are not the ones a credential is for. */
function mediaHeaders({ manifestUrl, headers }: Resolved, address: string): Record<string, string> {
  if (new URL(address).origin === new URL(manifestUrl).origin) return headers;
  return Object.fromEntries(Object.entries(headers).filter(([name]) => BROWSER_HEADERS.test(name)));
}

function headersOf(value: unknown): Record<string, string> | undefined {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > 32) return undefined;
  const headers: Record<string, string> = {};
  for (const [name, text] of entries) {
    if (!/^[A-Za-z0-9-]{1,64}$/.test(name) || typeof text !== "string" || !/^[\x20-\x7e]{1,16384}$/.test(text)) return undefined;
    if (!OWN_HEADERS.has(name.toLowerCase())) headers[name.toLowerCase()] = text;
  }
  return headers;
}

const httpsAddress = (value: unknown): string | undefined => {
  const url = typeof value === "string" && value.length <= 8192 ? URL.parse(value) : null;
  return url?.protocol === "https:" && !url.username && !url.password ? url.toString() : undefined;
};

function resolvedOf(value: unknown, drm: OnlineDrm, protocol: OnlineProtocol): Resolved {
  const answer = value as Record<string, unknown> | null;
  if (!answer || typeof answer !== "object" || answer.version !== 1) throw unavailable();
  // Only what the player has; another variant is not looked for.
  if (answer.drm !== drm || answer.protocol !== protocol) throw notAvailable();
  const given = answer.license as Record<string, unknown> | undefined;
  const manifestUrl = httpsAddress(answer.manifestUrl);
  const licenseUrl = httpsAddress(given?.url);
  const headers = headersOf(answer.headers);
  const licenseHeaders = headersOf(given?.headers);
  const certificateUrl = drm === "fairplay" ? httpsAddress(given?.certificateUrl) : undefined;
  const exchange = given?.exchange;
  if (exchange !== undefined && (exchange !== "json" || drm !== "fairplay" || protocol !== "dash")) throw unavailable();
  const keyName = given?.keyName;
  if (keyName !== undefined && (keyName !== "bare" || drm !== "fairplay" || protocol !== "hls")) throw unavailable();
  if (!manifestUrl || !licenseUrl || !headers || !licenseHeaders || (drm === "fairplay" && !certificateUrl)) throw unavailable();
  const leadIn = answer.leadIn;
  if (leadIn !== undefined && (typeof leadIn !== "number" || !(leadIn >= 0 && leadIn <= LEAD_IN_MAX))) throw unavailable();
  const expiresAt = typeof answer.expiresAt === "string" ? Date.parse(answer.expiresAt) : NaN;
  return { protocol, manifestUrl, headers, license: { url: licenseUrl, headers: licenseHeaders, certificateUrl, ...(exchange ? { exchange } : {}), ...(keyName ? { keyName } : {}) }, ...(Number.isFinite(expiresAt) ? { expiresAt } : {}), ...(leadIn ? { leadIn } : {}) };
}

function offers(source: OnlineSourceRef, drm: OnlineDrm, protocol: OnlineProtocol): boolean {
  const variants = source.variants
    ? source.variants
    : (source.drm ?? ["widevine"]).map((one) => ({ drm: one, protocol: ONLINE_PROTOCOL[one] }));
  return variants.some((one) => one.drm === drm && one.protocol === protocol);
}

const KEY_ID = /^[0-9a-f]{32}$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{4}|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{2}==)$/;

/** The licence out of `{"ckc": "<base64>"}`. */
function ckcOf(answer: Buffer): Buffer {
  let ckc: unknown;
  try { ckc = (JSON.parse(answer.toString("utf8")) as { ckc?: unknown } | null)?.ckc; } catch { /* refused below */ }
  if (typeof ckc !== "string" || !BASE64.test(ckc)) throw unavailable();
  return Buffer.from(ckc, "base64");
}

async function readUpTo(response: Response, max: number): Promise<Buffer> {
  const reader = response.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(chunks);
    length += value.byteLength;
    if (length > max) {
      void reader.cancel().catch(() => undefined);
      throw new Error("The answer is too large.");
    }
    chunks.push(value);
  }
}

const LIST_HEAD = 4096;
const SEEN_MAX = 5_000;
const notAPiece = () => new ManifestRefused("A list came in place of a piece.");

/** Whether these first bytes open a list. Text that hides what it is for this long is taken for one. */
function opensList(head: Buffer, whole: boolean): boolean {
  const text = head.toString("utf8").replace(/^[\s\ufeff]+/, "");
  if (!text) return head.length > 0 && !whole;
  if (!text.startsWith("<")) return text.startsWith("#EXTM3U");
  const root = text.replace(/^(?:\s+|<\?[^]*?\?>|<!--[^]*?-->|<![A-Z][^>]*>)+/, "");
  return /^<(?:\w+:)?MPD[\s>]/.test(root) || ((!root || /^<[?!]/.test(root)) && !whole);
}

/** A piece of the film as it came. A list in its place would show the player where the film really is. */
async function withoutLists(response: Response, address: string): Promise<Response> {
  if (/mpegurl|dash\+xml/i.test(response.headers.get("content-type") ?? "") || /\.(?:m3u8?|mpd)$/i.test(new URL(address).pathname)) {
    void response.body?.cancel().catch(() => undefined);
    throw notAPiece();
  }
  if (!response.body) return response;
  const reader = response.body.getReader();
  const head: Uint8Array[] = [];
  let ended = false;
  // Only text needs a longer look; a piece of video goes on with its first bytes.
  for (let size = 0; !ended && size < LIST_HEAD && (!size || /^[\s\ufeff]*(?:[#<]|$)/.test(Buffer.concat(head).toString("utf8")));) {
    const { done, value } = await reader.read();
    ended = done;
    if (value) { head.push(value); size += value.byteLength; }
  }
  if (opensList(Buffer.concat(head).subarray(0, LIST_HEAD), ended && response.status === 200)) {
    void reader.cancel().catch(() => undefined);
    throw notAPiece();
  }
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const first = head.shift();
      if (first) return controller.enqueue(first);
      const { done, value } = ended ? { done: true, value: undefined } : await reader.read();
      if (done || !value) controller.close(); else controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(body, { status: response.status, headers: response.headers });
}

export class OnlinePlaybacks {
  private sessions = new Map<string, OnlineSession>();
  private readonly now: () => number;
  private readonly fetchAddon: NonNullable<OnlinePlaybackDeps["fetchAddon"]>;
  private readonly fetchPublic: typeof publicFetch;

  constructor(private deps: OnlinePlaybackDeps) {
    this.now = deps.now ?? Date.now;
    // A redirect would hand the request to an address nobody installed.
    this.fetchAddon = deps.fetchAddon ?? ((url, init) => safeFetch(url, init, 0));
    this.fetchPublic = deps.fetchPublic ?? publicFetch;
  }

  /** A failure is named by its kind only: an address or a token must not reach the log. */
  private failed(what: string, addonKey: string, error: unknown): AppError {
    if (error instanceof OnlineError) return error;
    log("WARN", "An online source failed", {
      step: what, addon: this.deps.addon(addonKey)?.manifest.name,
      reason: error instanceof ManifestRefused ? error.message : error instanceof Error ? error.name : "unknown",
    });
    return unavailable();
  }

  private async ask(addonKey: string, source: OnlineSourceRef, drm: OnlineDrm, protocol: OnlineProtocol, device: OnlineDevice | undefined, signal: AbortSignal): Promise<Resolved> {
    const addon = this.deps.addon(addonKey);
    if (!addon) throw notAvailable();
    try {
      const response = await this.fetchAddon(new URL("online/resolve", new URL("./", addon.manifestUrl)).toString(), {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ ...source, want: drm, protocol, ...(device ? { device } : {}) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(RESOLVE_MS)]),
      });
      const body = await readUpTo(response, ANSWER_MAX);
      let answer: unknown;
      try { answer = JSON.parse(body.toString("utf8")); } catch { throw unavailable(); }
      const code = String((answer as { error?: unknown } | null)?.error);
      if (Object.hasOwn(REFUSALS, code)) throw REFUSALS[code]();
      if (response.ok) return resolvedOf(answer, drm, protocol);
      throw unavailable();
    } catch (error) { throw this.failed("resolve", addonKey, error); }
  }

  /** Everything that needs the network. Nothing exists yet when it answers: the caller checks
   *  the viewer's access once more and only then opens the playback. */
  async prepare(addonKey: string, value: unknown, drm: OnlineDrm, protocol: OnlineProtocol, device: OnlineDevice | undefined, signal: AbortSignal): Promise<Prepared> {
    if (!this.deps.enabled()) throw onlineDisabled();
    const source = onlineSourceOf({ onlineSource: value });
    // Apple's own player reads HLS only. The pieces are the same in both, so a list is made of what there is.
    const listed = source !== undefined && drm === "fairplay" && protocol === "hls" && !offers(source, drm, "hls") && offers(source, drm, "dash");
    if (source?.kind !== "online-drm" || (!offers(source, drm, protocol) && !listed)) throw notAvailable();
    const resolved = await this.ask(addonKey, source, drm, listed ? "dash" : protocol, device, signal);
    try {
      const [{ body, address }, certificate] = await Promise.all([
        this.read(resolved.manifestUrl, resolved, MANIFEST_MAX, signal),
        resolved.license.certificateUrl === undefined ? undefined
          : this.read(resolved.license.certificateUrl, resolved, CERTIFICATE_MAX, signal).then((answer) => answer.body),
      ]);
      if (certificate?.length === 0) throw unavailable();
      return { source, drm, device, resolved, text: body.toString("utf8"), address, certificate, ...(listed ? { listed } : {}) };
    } catch (error) { throw this.failed("manifest", addonKey, error); }
  }

  /** A short document of the service's, whole, or the part of a file that `range` names. */
  private async read(url: string, resolved: Resolved, max: number, signal: AbortSignal, range?: string): Promise<{ body: Buffer; address: string }> {
    const { response, url: address } = await this.fetchPublic(url, {
      headers: { ...mediaHeaders(resolved, url), ...(range ? { range, "accept-encoding": "identity" } : {}) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(HEADERS_MS)]),
    });
    if (!response.ok || (range && response.status !== 206)) {
      void response.body?.cancel().catch(() => undefined);
      if (response.ok) throw unavailable();
      throw response.status >= 500 ? unavailable() : notAvailable();
    }
    const body = await readUpTo(response, max);
    if (range) {
      const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(range) ?? [];
      const given = response.headers.get("content-range");
      if (body.length !== Number(to) - Number(from) + 1 || (given && !given.startsWith(`bytes ${from}-${to}/`))) throw unavailable();
    }
    return { body, address };
  }

  open(prepared: Prepared, owner: ResourceOwner, addonKey: string, resourceId: string): OnlineStarted {
    if (!this.deps.enabled()) throw onlineDisabled();
    const id = randomBytes(24).toString("base64url");
    const base = `/api/online/${id}`;
    const { source, drm, device, resolved, text, address, certificate, listed } = prepared;
    const fairplay = drm === "fairplay";
    const protocol = listed ? "hls" : resolved.protocol;
    const hls = protocol === "hls";
    let film: OnlineSession["film"];
    // Relative, for a server that answers under a path of a proxy. In DASH a piece may be the base of
    // another, so the description lies as deep as the pieces do.
    try { film = listed ? new DashHlsFilm(rewriteDashManifest(text, address, "../media", drm)) : hls ? new HlsFilm(text, address, ".", "..", drm) : rewriteDashManifest(text, address, "../../media", drm); }
    catch (error) { throw this.failed("manifest", addonKey, error); }
    const mine = [...this.sessions.values()].filter((session) => session.owner.sid === owner.sid);
    for (const old of mine.slice(0, Math.max(0, mine.length - SESSIONS_PER_SIGN_IN + 1))) this.stop(old.id);
    this.sessions.set(id, {
      id, owner: { ...owner }, resourceId, addonKey, source, drm, device, resolved, film, certificate,
      refused: false, licensedAt: [], lastAccess: this.now(), stop: new AbortController(), seen: new Set(),
    });
    return {
      id, drm, protocol, manifestUrl: hls ? `${base}/manifest.m3u8` : `${base}/dash/film/manifest.mpd`, licenseUrl: `${base}/license`,
      ...(fairplay ? { certificateUrl: `${base}/certificate` } : {}),
      ...(resolved.license.keyName ? { keyName: resolved.license.keyName } : {}),
      ...(resolved.leadIn && !listed ? { leadIn: resolved.leadIn } : {}),
    };
  }

  /** The playback, for the sign-in that started it and for nobody else. */
  private session(id: string, sid: string | undefined): OnlineSession {
    const session = this.sessions.get(id);
    if (!session || session.owner.sid !== sid) throw gone();
    if (this.over(session)) { this.stop(id); throw gone(); }
    session.lastAccess = this.now();
    return session;
  }

  private over(session: OnlineSession): boolean {
    return !this.deps.enabled() || session.owner.expiresAt <= this.now() || session.lastAccess + IDLE_MS <= this.now()
      || !this.deps.addon(session.addonKey);
  }

  /** Whether the playback is this sign-in's; keeps it alive. */
  touch(id: string, sid: string | undefined): void { this.session(id, sid); }

  resourceOf(id: string): string | undefined { return this.sessions.get(id)?.resourceId; }

  manifest(id: string, sid: string | undefined): { text: string; type: string } {
    const { film } = this.session(id, sid);
    return "text" in film ? { text: film.text, type: PLAYLIST_TYPE } : { text: film.xml, type: "application/dash+xml" };
  }

  /** What FairPlay needs before it can ask for a licence. The same for everybody, so no secret. */
  certificate(id: string, sid: string | undefined): Buffer {
    const { certificate } = this.session(id, sid);
    if (!certificate) throw gone();
    return certificate;
  }

  /** The list of one variant's pieces, read from the service when the player first wants it. */
  async playlist(id: string, sid: string | undefined, index: string): Promise<{ text: string; type: string }> {
    const session = this.session(id, sid);
    // Not tied to the request that came first: another may be waiting for the same list.
    const list = session.film instanceof HlsFilm ? session.film.list(index, async (url) => {
      const { body, address } = await this.read(url, session.resolved, MANIFEST_MAX, session.stop.signal);
      return { text: body.toString("utf8"), address };
    }) : session.film instanceof DashHlsFilm ? session.film.list(index, async (url, range) =>
      (await this.read(url, session.resolved, INDEX_MAX, session.stop.signal, range)).body) : undefined;
    if (!list) throw gone();
    try { return { text: await list, type: PLAYLIST_TYPE }; }
    catch (error) {
      if (session.stop.signal.aborted) throw gone();
      throw this.failed("playlist", session.addonKey, error);
    }
  }

  /** One encrypted piece. The caller passes the body on and answers for closing it. */
  async media(id: string, sid: string | undefined, entry: string, rest: readonly string[], range: string | undefined, signal: AbortSignal): Promise<Response> {
    const session = this.session(id, sid);
    const address = session.film.addressOf(entry, rest);
    if (!address) throw new AppError("The source no longer exists.", "err.playbackSessionGone", 404);
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(new Error("timeout")), HEADERS_MS);
    const ask = async (part?: string) => {
      const { response, url } = await this.fetchPublic(address, {
        headers: { ...mediaHeaders(session.resolved, address), "accept-encoding": "identity", ...(part ? { range: part } : {}) },
        signal: AbortSignal.any([signal, session.stop.signal, late.signal]),
      });
      return response.ok ? await withoutLists(response, String(url)) : response;
    };
    try {
      const fromStart = !range || /^bytes=0-(?:$|\d{4,}$)/.test(range);
      if (!fromStart && !session.seen.has(address)) {
        const start = await ask(`bytes=0-${LIST_HEAD - 1}`);
        void start.body?.cancel().catch(() => undefined);
        if (!start.ok) return start;
      }
      const response = await ask(range);
      if (response.ok && range) {
        if (session.seen.size >= SEEN_MAX) session.seen.clear();
        session.seen.add(address);
      }
      return response;
    } catch (error) {
      if (session.stop.signal.aborted) throw gone();
      throw this.failed("media", session.addonKey, error);
    } finally { clearTimeout(timer); }
  }

  /** Passes one licence request to the address the addon named, and to no other. `keyId` names the
   *  key asked for, which a service with a JSON exchange has to be told next to the request. */
  async license(id: string, sid: string | undefined, request: unknown, keyId: unknown, signal: AbortSignal): Promise<Buffer> {
    const session = this.session(id, sid);
    if (!Buffer.isBuffer(request) || !request.byteLength || request.byteLength > LICENSE_REQUEST_MAX) throw new AppError("The licence request is not valid.", "err.onlineLicenseRefused", 400);
    const json = session.resolved.license.exchange === "json";
    if (json && (typeof keyId !== "string" || !KEY_ID.test(keyId))) throw new AppError("The licence request names no key.", "err.onlineLicenseRefused", 400);
    if (session.refused) throw licenseRefused();
    const now = this.now();
    session.licensedAt = session.licensedAt.filter((at) => at + 60_000 > now);
    if (session.licensedAt.length >= LICENSES_PER_MINUTE) throw new AppError("Too many licence requests.", "err.onlineLicenseRefused", 429);
    session.licensedAt.push(now);
    const until = AbortSignal.any([signal, session.stop.signal, AbortSignal.timeout(LICENSE_MS)]);
    try {
      if (session.resolved.expiresAt !== undefined && session.resolved.expiresAt <= now) await this.renew(session);
      const { response } = await this.fetchPublic(session.resolved.license.url, {
        method: "POST",
        headers: { ...session.resolved.license.headers, "content-type": json ? "application/json" : "application/octet-stream" },
        body: json ? JSON.stringify({ assetId: keyId, spc: request.toString("base64") }) : new Uint8Array(request),
        signal: until,
      }, 0);
      if (!response.ok) {
        let provider;
        try {
          const text = (await readUpTo(response, 8 * 1024)).toString("utf8");
          const value = JSON.parse(text);
          const raw = Array.isArray(value?.errors) ? value.errors[0]?.code : value?.code;
          provider = typeof raw === "string" && /^[\w.-]{1,80}$/.test(raw) ? raw : undefined;
        } catch { void response.body?.cancel().catch(() => undefined); }
        log("WARN", "A licence was not issued", {
          addon: this.deps.addon(session.addonKey)?.manifest.name,
          status: response.status,
          ...(provider ? { provider } : {}),
        });
        if (response.status >= 500 || response.status === 429) throw unavailable();
        throw licenseRefused();
      }
      const answer = await readUpTo(response, LICENSE_ANSWER_MAX);
      if (session.stop.signal.aborted) throw gone();
      return json ? ckcOf(answer) : answer;
    } catch (error) {
      if (session.stop.signal.aborted) throw gone();
      if (error instanceof Refusal) session.refused = true;
      throw this.failed("license", session.addonKey, error);
    }
  }

  /** Asks the addon for a fresh token. Requests that meet here share one question. */
  private renew(session: OnlineSession): Promise<void> {
    session.renewal ??= this.ask(session.addonKey, session.source, session.drm, session.resolved.protocol, session.device, session.stop.signal)
      .then(({ license, expiresAt }) => {
        // The browser goes on asking the way it was told to at the start.
        if (license.exchange !== session.resolved.license.exchange || license.keyName !== session.resolved.license.keyName) throw unavailable();
        session.resolved = { ...session.resolved, license, expiresAt };
      })
      .finally(() => { session.renewal = undefined; });
    return session.renewal;
  }

  /** Ends one playback and forgets everything about it. False for an id that is not one. */
  stop(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    this.sessions.delete(id);
    session.stop.abort();
    this.deps.onStop(id, session.resourceId);
    return true;
  }

  /** Ends what nobody may, or does, watch any more. */
  sweep(): void {
    for (const session of [...this.sessions.values()]) if (this.over(session)) this.stop(session.id);
  }

  get size(): number { return this.sessions.size; }
}

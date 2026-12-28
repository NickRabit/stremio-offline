import { randomBytes } from "node:crypto";
import { ManifestRefused, rewriteDashManifest, type RewrittenManifest } from "./dash-manifest.js";
import { AppError } from "./errors.js";
import { log } from "./logger.js";
import { onlineSourceOf } from "./online-source.js";
import type { ResourceOwner } from "./media-resources.js";
import { publicFetch, safeFetch } from "./security.js";
import type { AddonRecord, OnlineSourceRef } from "./types.js";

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
const LICENSES_PER_MINUTE = 30;
const SESSIONS_PER_SIGN_IN = 4;

interface License { url: string; headers: Record<string, string> }
interface Resolved { manifestUrl: string; headers: Record<string, string>; license: License; expiresAt?: number }

interface OnlineSession {
  id: string;
  owner: ResourceOwner;
  resourceId: string;
  addonKey: string;
  source: OnlineSourceRef;
  resolved: Resolved;
  manifest: RewrittenManifest;
  refused: boolean;
  licensedAt: number[];
  renewal?: Promise<void>;
  lastAccess: number;
  stop: AbortController;
}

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

function resolvedOf(value: unknown): Resolved {
  const answer = value as Record<string, unknown> | null;
  if (!answer || typeof answer !== "object" || answer.version !== 1) throw unavailable();
  // Only what this server can carry; another variant is not looked for.
  if (answer.drm !== "widevine" || answer.protocol !== "dash") throw notAvailable();
  const given = answer.license as Record<string, unknown> | undefined;
  const manifestUrl = httpsAddress(answer.manifestUrl);
  const licenseUrl = httpsAddress(given?.url);
  const headers = headersOf(answer.headers);
  const licenseHeaders = headersOf(given?.headers);
  if (!manifestUrl || !licenseUrl || !headers || !licenseHeaders) throw unavailable();
  const expiresAt = typeof answer.expiresAt === "string" ? Date.parse(answer.expiresAt) : NaN;
  return { manifestUrl, headers, license: { url: licenseUrl, headers: licenseHeaders }, ...(Number.isFinite(expiresAt) ? { expiresAt } : {}) };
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

  private async ask(addonKey: string, source: OnlineSourceRef, signal: AbortSignal): Promise<Resolved> {
    const addon = this.deps.addon(addonKey);
    if (!addon) throw notAvailable();
    try {
      const response = await this.fetchAddon(new URL("online/resolve", new URL("./", addon.manifestUrl)).toString(), {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(source),
        signal: AbortSignal.any([signal, AbortSignal.timeout(RESOLVE_MS)]),
      });
      const body = await readUpTo(response, ANSWER_MAX);
      let answer: unknown;
      try { answer = JSON.parse(body.toString("utf8")); } catch { throw unavailable(); }
      if (response.ok) return resolvedOf(answer);
      const code = String((answer as { error?: unknown } | null)?.error);
      throw (Object.hasOwn(REFUSALS, code) ? REFUSALS[code] : unavailable)();
    } catch (error) { throw this.failed("resolve", addonKey, error); }
  }

  /** Everything that needs the network. Nothing exists yet when it answers: the caller checks
   *  the viewer's access once more and only then opens the playback. */
  async prepare(addonKey: string, value: unknown, signal: AbortSignal): Promise<{ source: OnlineSourceRef; resolved: Resolved; xml: string; address: string }> {
    if (!this.deps.enabled()) throw onlineDisabled();
    const source = onlineSourceOf({ onlineSource: value });
    if (source?.kind !== "online-drm") throw notAvailable();
    const resolved = await this.ask(addonKey, source, signal);
    try {
      const { response, url } = await this.fetchPublic(resolved.manifestUrl, {
        headers: { accept: "application/dash+xml", ...resolved.headers },
        signal: AbortSignal.any([signal, AbortSignal.timeout(HEADERS_MS)]),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw response.status >= 500 ? unavailable() : notAvailable();
      }
      return { source, resolved, xml: (await readUpTo(response, MANIFEST_MAX)).toString("utf8"), address: url };
    } catch (error) { throw this.failed("manifest", addonKey, error); }
  }

  open(prepared: Awaited<ReturnType<OnlinePlaybacks["prepare"]>>, owner: ResourceOwner, addonKey: string, resourceId: string): { id: string; manifestUrl: string; licenseUrl: string } {
    if (!this.deps.enabled()) throw onlineDisabled();
    const id = randomBytes(24).toString("base64url");
    const base = `/api/online/${id}`;
    let manifest: RewrittenManifest;
    try { manifest = rewriteDashManifest(prepared.xml, prepared.address, `${base}/media`); }
    catch (error) { throw this.failed("manifest", addonKey, error); }
    const mine = [...this.sessions.values()].filter((session) => session.owner.sid === owner.sid);
    for (const old of mine.slice(0, Math.max(0, mine.length - SESSIONS_PER_SIGN_IN + 1))) this.stop(old.id);
    this.sessions.set(id, {
      id, owner: { ...owner }, resourceId, addonKey, source: prepared.source, resolved: prepared.resolved, manifest,
      refused: false, licensedAt: [], lastAccess: this.now(), stop: new AbortController(),
    });
    return { id, manifestUrl: `${base}/manifest.mpd`, licenseUrl: `${base}/license` };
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

  manifest(id: string, sid: string | undefined): string { return this.session(id, sid).manifest.xml; }

  /** One encrypted piece. The caller passes the body on and answers for closing it. */
  async media(id: string, sid: string | undefined, entry: string, rest: readonly string[], range: string | undefined, signal: AbortSignal): Promise<Response> {
    const session = this.session(id, sid);
    const address = session.manifest.addressOf(entry, rest);
    if (!address) throw new AppError("The source no longer exists.", "err.playbackSessionGone", 404);
    const late = new AbortController();
    const timer = setTimeout(() => late.abort(new Error("timeout")), HEADERS_MS);
    try {
      const { response } = await this.fetchPublic(address, {
        headers: { ...session.resolved.headers, "accept-encoding": "identity", ...(range ? { range } : {}) },
        signal: AbortSignal.any([signal, session.stop.signal, late.signal]),
      });
      return response;
    } catch (error) {
      if (session.stop.signal.aborted) throw gone();
      throw this.failed("media", session.addonKey, error);
    } finally { clearTimeout(timer); }
  }

  /** Passes one licence request to the address the addon named, and to no other. */
  async license(id: string, sid: string | undefined, request: Buffer, signal: AbortSignal): Promise<Buffer> {
    const session = this.session(id, sid);
    if (!request.length || request.length > LICENSE_REQUEST_MAX) throw new AppError("The licence request is not valid.", "err.onlineLicenseRefused", 400);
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
        headers: { ...session.resolved.license.headers, "content-type": "application/octet-stream" },
        body: new Uint8Array(request),
        signal: until,
      }, 0);
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        log("WARN", "A licence was not issued", { addon: this.deps.addon(session.addonKey)?.manifest.name, status: response.status });
        if (response.status >= 500 || response.status === 429) throw unavailable();
        throw licenseRefused();
      }
      const answer = await readUpTo(response, LICENSE_ANSWER_MAX);
      if (session.stop.signal.aborted) throw gone();
      return answer;
    } catch (error) {
      if (session.stop.signal.aborted) throw gone();
      if (error instanceof Refusal) session.refused = true;
      throw this.failed("license", session.addonKey, error);
    }
  }

  /** Asks the addon for a fresh token. Requests that meet here share one question. */
  private renew(session: OnlineSession): Promise<void> {
    session.renewal ??= this.ask(session.addonKey, session.source, session.stop.signal)
      .then(({ license, expiresAt }) => { session.resolved = { ...session.resolved, license, expiresAt }; })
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

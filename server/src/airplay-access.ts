import { randomBytes } from "node:crypto";
import { type MediaResources, type ResourceOwner } from "./media-resources.js";
import { RepeatFilter } from "./access-log.js";
import { log } from "./logger.js";

/** How often a television has asked for anything of a film, and how often for the film itself. */
export interface TelevisionReads { asked: number; took: number }

interface Grant {
  playbackId: string; owner: ResourceOwner; resourceId: string; token: string; expiresAt: number;
  live?: () => boolean;
  readers?: Set<string>;
  television?: TelevisionReads;
}

/** A film sent over AirPlay is read by the phone, tablet or computer that sends it, and by the television. */
const fromTelevision = (agent: string) => !/unknown|iPhone|iPad|iPod|Macintosh/i.test(agent);

export class AirPlayAccess {
  private grants = new Map<string, Grant>();
  private sessions = new Map<string, string>();
  private refusals = new RepeatFilter();
  private prunedAt = Number.NEGATIVE_INFINITY;
  constructor(private resources: MediaResources, private now = Date.now) {}

  /** A grant is otherwise dropped only when it is used after expiry, and a TV addon makes one
   *  per opened source. */
  private prune() {
    const now = this.now();
    if (now - this.prunedAt < 60_000) return;
    this.prunedAt = now;
    for (const grant of [...this.grants.values()]) if (grant.expiresAt <= now) this.remove(grant.playbackId);
  }

  create(playbackId: string, owner: ResourceOwner, resourceId: string, live?: () => boolean) {
    this.prune();
    this.remove(playbackId);
    const token = randomBytes(32).toString("base64url");
    this.grants.set(token, {
      playbackId,
      owner,
      resourceId,
      token,
      expiresAt: Math.min(owner.expiresAt, this.now() + 12 * 60 * 60_000),
      live,
    });
    this.sessions.set(playbackId, token);
  }

  /** Keeps a still valid grant for the playback, so a second device opening the same source
   *  shares it instead of cutting off the first; otherwise creates one. */
  keep(playbackId: string, owner: ResourceOwner, resourceId: string, live?: () => boolean) {
    const token = this.sessions.get(playbackId);
    const grant = token ? this.grants.get(token) : undefined;
    if (grant && grant.resourceId === resourceId && grant.owner.sid === owner.sid && grant.expiresAt > this.now()) return;
    this.create(playbackId, owner, resourceId, live);
  }

  /** Whether a token names a live TV addon grant; such reads come from another origin. */
  isAddonGrant(token: unknown): boolean {
    if (typeof token !== "string") return false;
    const grant = this.grants.get(token);
    return Boolean(grant && grant.playbackId.startsWith("addon-") && grant.expiresAt > this.now());
  }

  remove(playbackId: string) {
    const token = this.sessions.get(playbackId);
    if (token) this.grants.delete(token);
    this.sessions.delete(playbackId);
  }

  /** Drops every grant the predicate names. A sweep reaches a person or a piece of content,
   *  not one playback session, and a grant is a bearer credential that would otherwise
   *  outlive the request it was made for. */
  removeWhere(match: (grant: { playbackId: string; owner: ResourceOwner; resourceId: string }) => boolean) {
    for (const grant of [...this.grants.values()]) {
      if (!match(grant)) continue;
      this.grants.delete(grant.token);
      if (this.sessions.get(grant.playbackId) === grant.token) this.sessions.delete(grant.playbackId);
    }
  }

  /** Names each player that reads the film, and each list of subtitles it takes, once. The log then tells
   *  whether a television came at all. */
  read(grant: Grant, agent = "unknown", pathname = "") {
    if (grant.playbackId.startsWith("addon-")) return;
    if (fromTelevision(agent)) {
      const reads = grant.television ??= { asked: 0, took: 0 };
      reads.asked += 1;
      if (pathname.startsWith("/api/media/") || pathname.endsWith(".m4s")) reads.took += 1;
    }
    const text = /\/(text-\d+)\.m3u8$/.exec(pathname)?.[1];
    const reader = agent.slice(0, 120), key = `${text ?? ""} ${reader}`;
    if ((grant.readers?.size ?? 0) >= 12 || grant.readers?.has(key)) return;
    (grant.readers ??= new Set()).add(key);
    log("INFO", "A player reads the film sent over AirPlay", { playback: grant.playbackId, agent: reader, ...(text ? { text } : {}) });
  }

  /** What a television has read of the film. A browser does not always say itself that one plays it. */
  television(playbackId: string): TelevisionReads | undefined {
    return this.grants.get(this.sessions.get(playbackId) ?? "")?.television;
  }

  url(playbackId: string, url: string): string {
    const token = this.sessions.get(playbackId);
    return token ? `${url}${url.includes("?") ? "&" : "?"}airplay=${token}` : url;
  }

  /** The token itself never reaches the log -- it is a bearer credential for the whole
   *  playback, and the log is what a user pastes into an issue. The reason is enough to
   *  tell an expired grant apart from a television asking for the wrong file. */
  private refuse(reason: string, pathname: string, playbackId?: string): undefined {
    const repeat = this.refusals.record(`${reason} ${pathname}`);
    if (repeat) log("WARN", "AirPlay request refused", {
      reason, path: pathname, playback: playbackId,
      ...(repeat.suppressed ? { alsoRefused: repeat.suppressed } : {}),
    });
    return undefined;
  }

  authorize(method: string, pathname: string, token: unknown): Grant | undefined {
    // No token at all is every ordinary request in the server; only one that claims to be
    // an AirPlay request is worth a word about being turned away.
    if (typeof token !== "string") return;
    if (!["GET", "HEAD"].includes(method)) return this.refuse("the method is not a read", pathname);
    const grant = this.grants.get(token);
    if (!grant) return this.refuse("no grant holds this token", pathname);
    if (grant.expiresAt <= this.now()) {
      this.remove(grant.playbackId);
      return this.refuse("the grant expired", pathname, grant.playbackId);
    }
    if (grant.live && !grant.live()) {
      this.remove(grant.playbackId);
      return this.refuse("access was withdrawn", pathname, grant.playbackId);
    }
    try {
      this.resources.get(grant.resourceId, grant.owner.sid, "media");
      const media = /^\/api\/media\/([A-Za-z0-9_-]{43})(?:\/u\/[A-Za-z0-9_-]+)?$/.exec(pathname);
      if (media) {
        const resource = this.resources.get(media[1], grant.owner.sid, "media");
        if ((resource.parent ?? resource.id) === grant.resourceId) return grant;
      }
      const segment = /^\/api\/playback\/([A-Za-z0-9-]+)\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}\.(?:m3u8|mp4|m4s|vtt)$/.exec(pathname);
      if (segment?.[1] === grant.playbackId) return grant;
      return this.refuse("the grant does not cover this file", pathname, grant.playbackId);
    } catch (error) {
      // The code, not the message: it says as much and cannot start carrying a source
      // address the day somebody makes the message more helpful.
      const code = (error as { code?: unknown })?.code;
      return this.refuse(`the resource is gone${typeof code === "string" ? ` (${code})` : ""}`, pathname, grant.playbackId);
    }
  }
}

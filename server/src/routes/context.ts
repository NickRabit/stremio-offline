import type express from "express";
import { rotateSession, type SessionInfo } from "../auth.js";
import { deviceKeyOf } from "../devices.js";
import type { DeviceRecord } from "../device-accounts.js";
import type { Viewer } from "../libraries.js";
import { ResourceError } from "../media-resources.js";
import type { AccessNeed, StopContentOptions } from "../revocation.js";
import type { DeviceRegistry } from "../devices.js";
import type { AddonUseRegistry } from "../addon-use.js";
import type { Store } from "../store.js";
import type { UserRecord } from "../users.js";
import type { SecurityNotifier } from "../notifications/security-events.js";
import type { SignInHistory } from "../sign-in-history.js";
import type { SignInPolicy } from "../sign-in-policy.js";

export interface DevicePrincipal {
  key: string;
  record: DeviceRecord | undefined;
  session?: SessionInfo;
  credential?: "current" | "pending";
}

/** What a route module needs from the server it is mounted on. Grows one field
 *  at a time as further areas move out of index.ts. */
export interface RouteContext {
  store: Store;
  signInHistory?: SignInHistory;
  signInPolicy?: SignInPolicy;
  /** Which server this is at any of its addresses; missing when there is no database to keep it in. */
  serverId?: string;
  /** No stored account and no fallback credentials: only setup can proceed. */
  needsSetup(): boolean;
  currentSession(req: express.Request): SessionInfo | undefined;
  /** The account the request speaks for, or nothing when it carries no usable session. */
  currentUser(req: express.Request): UserRecord | undefined;
  currentDevice(req: express.Request): DevicePrincipal | undefined;
  isSecure(req: express.Request): boolean;
  /** Tears down the media, playback and device-download resources of one session.
   *  Another device of the same person is left alone. */
  stopOwnedPlayback(sid: string): Promise<void>;
  /** Only what the account holds open, on every device: its media, playback, tickets and
   *  AirPlay grants. A sign-out or a password change must not touch its download queue. */
  stopUserSessions(userId: string): Promise<void>;
  forgetMediaPlayback?(userId: string): void;
  /** `keep` spares the browser that asked, when the others are signed out. */
  forgetPush?(userId: string, target: { all: true; keep?: string } | { endpoint: string }): Promise<void>;
  /** The signed-in devices of every account, read from memory. */
  devices?: DeviceRegistry;
  /** When each account's Stremio addon link was last used. */
  addonUse?: AddonUseRegistry;
  /** Refuses at the moment a resource is issued or a transfer started: the account, its
   *  session, the secret behind the token, the rights and the content as they stand now. */
  requireAccess(req: express.Request, need?: AccessNeed): void;
  /** One account's hold on one library or addon, or everybody's when no user is named. */
  stopContentAccess(opts: StopContentOptions): Promise<void>;
  security?: SecurityNotifier;
}

export const asyncRoute = (fn: express.RequestHandler): express.RequestHandler =>
  (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function routeDisconnectSignal(req: express.Request, res: express.Response): {
  signal: AbortSignal;
  dispose(): void;
} {
  const controller = new AbortController();
  const onDisconnect = () => {
    if (!res.writableEnded) controller.abort();
  };
  req.once("aborted", onDisconnect);
  res.once("close", onDisconnect);
  if (req.aborted || (res.destroyed && !res.writableEnded)) controller.abort();
  return {
    signal: controller.signal,
    dispose() {
      req.off("aborted", onDisconnect);
      res.off("close", onDisconnect);
    },
  };
}

/** The account a request speaks for, as much of it as a library visibility check needs.
 *  Every route that serves a person runs behind the sign-in gate, so a request that names
 *  nobody is a bug rather than a case. */
export const viewerOf = (user: UserRecord | undefined): Viewer => {
  if (!user) throw new ResourceError(401, "AUTH_REQUIRED");
  return { id: user.id, role: user.role };
};

/** Hands the asking device a cookie for the new secret (or account) and moves its row in the
 *  device list along, so a device that goes quiet after the change keeps its name. */
export function sendRotatedSession(
  ctx: Pick<RouteContext, "devices" | "isSecure">,
  req: express.Request,
  res: express.Response,
  secret: string,
  info: SessionInfo,
  sid?: string,
): void {
  const next = rotateSession(secret, info, ctx.isSecure(req), sid);
  res.append("set-cookie", next.cookie);
  ctx.devices?.adopt(deviceKeyOf(info), { userId: info.userId, sid: next.sid, secret, expiresAt: info.expiresAt, maxExpiresAt: info.maxExpiresAt });
}

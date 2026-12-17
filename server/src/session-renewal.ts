import type express from "express";
import {
  createSession, DEVICE_COOKIE, deviceCookie, parseCookies, renewedExpiry, sessionCookie, sessionLifetimeMs,
  type SessionInfo,
} from "./auth.js";
import { findUserById, type UserRecord } from "./users.js";

export const sessionRenewal = (deps: {
  currentSession(req: express.Request): SessionInfo | undefined;
  currentDevice?(req: express.Request): { credential?: "current" | "pending" } | undefined;
  users(): UserRecord[];
  isSecure(req: express.Request): boolean;
  /** Makes the rest of this request run under the renewed token, so a stream it starts is
   *  not cut off at the old expiry. */
  adopt(req: express.Request, token: string): void;
}): express.RequestHandler => (req, res, next) => {
  const info = deps.currentSession(req);
  if (!info) return next();
  const user = findUserById(deps.users(), info.userId);
  if (!user) return next();
  const now = Date.now();
  const expiry = renewedExpiry(info, sessionLifetimeMs(user), now);
  if (expiry !== undefined) {
    const signedWith = user.secret;
    const token = createSession(user.secret, user.id, expiry, info.sid, true, Math.max(info.maxExpiresAt, expiry), info.device);
    deps.adopt(req, token);
    const writeHead = res.writeHead;
    res.writeHead = function (this: express.Response, ...args: Parameters<typeof writeHead>) {
      if (!res.hasHeader("set-cookie")) {
        const current = findUserById(deps.users(), info.userId);
        if (current && !current.disabled && !current.revoked?.[info.sid] && current.secret === signedWith) {
          const cookie = sessionCookie(
            token,
            true,
            deps.isSecure(req),
            Math.floor((expiry - now) / 1000),
          );
          const deviceValue = parseCookies(req.headers.cookie)[DEVICE_COOKIE];
          if (deviceValue && deps.currentDevice?.(req)?.credential === "current") {
            res.setHeader("set-cookie", [cookie, deviceCookie(deviceValue, deps.isSecure(req))]);
          } else {
            res.setHeader("set-cookie", cookie);
          }
        }
      }
      return Reflect.apply(writeHead, this, args) as express.Response;
    } as express.Response["writeHead"];
  }
  next();
};

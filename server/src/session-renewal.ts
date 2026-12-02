import type express from "express";
import { createSession, renewedExpiry, sessionCookie, sessionLifetimeMs, type SessionInfo } from "./auth.js";
import { findUserById, type UserRecord } from "./users.js";

export const sessionRenewal = (deps: {
  currentSession(req: express.Request): SessionInfo | undefined;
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
    const token = createSession(user.secret, user.id, expiry, info.sid, true);
    deps.adopt(req, token);
    res.setHeader("set-cookie", sessionCookie(
      token,
      true,
      deps.isSecure(req),
      Math.floor((expiry - now) / 1000),
    ));
  }
  next();
};

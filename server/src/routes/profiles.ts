import type express from "express";
import { pruneRevoked, revocationExpiry, sessionLifetimeMs, verifyPassword } from "../auth.js";
import { deviceKeyOf } from "../devices.js";
import { AppError, messageKeyOf } from "../errors.js";
import { log } from "../logger.js";
import { profileAttempts } from "../profile-attempts.js";
import type { SecurityEvent } from "../notifications/security-events.js";
import { assertUnrestricted, restrictedMode } from "../restricted.js";
import type { State } from "../store.js";
import { matchFactor, spendFactor, type FactorMatch } from "../two-factor.js";
import { avatarField, effectiveUnlock, findUserById, switchTargets, type UserRecord } from "../users.js";
import { asyncRoute, sendRotatedSession, type RouteContext } from "./context.js";

const profileUnavailable = () =>
  new AppError("That profile is not available.", "err.profileUnavailable", 404);

const withUser = (state: State, id: string, change: (user: UserRecord) => UserRecord) => {
  state.users = (state.users ?? []).map((user) => user.id === id ? change(user) : user);
};

export function registerProfilesRoutes(app: express.Application, ctx: RouteContext): void {
  const update = <T>(
    event: SecurityEvent | undefined,
    change: () => Promise<T>,
  ): Promise<T> => event && ctx.security ? ctx.security.around(event, change) : change();
  app.get("/api/profiles", (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const caller = ctx.currentUser(req);
    if (!caller) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    const group = restrictedMode() ? [] : switchTargets(ctx.store.users(), caller.id);
    res.json({
      profiles: group.map((user) => {
        const unlock = effectiveUnlock(user);
        return {
          id: user.id,
          username: user.username,
          unlock,
          current: user.id === caller.id,
          ...avatarField(user),
          ...(unlock === "pin" ? { pinLocked: profileAttempts.pinLocked(user.id) } : {}),
        };
      }),
    });
  });

  app.post("/api/profiles/switch", asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const info = ctx.currentSession(req);
    const caller = ctx.currentUser(req);
    if (!info || !caller) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    assertUnrestricted();

    const id = req.body?.id;
    const pin = req.body?.pin;
    const password = req.body?.password;
    const code = req.body?.code;
    const recoveryCode = req.body?.recoveryCode;
    if (typeof id !== "string"
      || (pin !== undefined && typeof pin !== "string")
      || (password !== undefined && typeof password !== "string")
      || (code !== undefined && typeof code !== "string")
      || (recoveryCode !== undefined && typeof recoveryCode !== "string")) {
      throw new AppError("The request is not valid.", "err.invalidRequest", 400);
    }

    const target = switchTargets(ctx.store.users(), caller.id)
      .find((user) => user.id === id && user.id !== caller.id);
    if (!target) throw profileUnavailable();

    const wait = profileAttempts.retryAfterMs(target.id);
    if (wait > 0) {
      const seconds = Math.ceil(wait / 1000);
      res.setHeader("retry-after", String(seconds));
      return res.status(429).json({
        error: `Too many failed attempts. Try again in ${seconds} s.`,
        messageKey: "err.tooManyAttempts",
        vars: { seconds },
      });
    }

    const usePassword = typeof password === "string" && password.length > 0;
    const method = effectiveUnlock(target);
    let checkedPasswordHash: string | undefined;
    let checkedPinHash: string | undefined;
    let factor: FactorMatch | undefined;
    const factorWasPresent = Boolean(target.twoFactor);
    let failure: AppError | undefined;

    if (!usePassword && method === "pin" && profileAttempts.pinLocked(target.id)) {
      return res.status(403).json({ error: "Too many wrong PINs. Use the password.", messageKey: "err.pinLocked" });
    }
    // Counted before the hash and cleared on success: requests sent together would otherwise
    // all read the count as it stood before any of them failed, and none would ever wait.
    const wasLocked = profileAttempts.pinLocked(target.id);
    const reservation = usePassword || method !== "none" ? profileAttempts.reserve(target.id) : undefined;

    if (usePassword) {
      if (await verifyPassword(password, target.passwordHash)) {
        checkedPasswordHash = target.passwordHash;
        if (target.twoFactor) {
          if (code === undefined && recoveryCode === undefined) {
            // The password was right: only the attempt this request reserved is given back.
            if (reservation) profileAttempts.release(reservation);
            return res.status(403).json({
              error: "Enter the code from your authenticator app.",
              messageKey: "err.secondFactorRequired",
            });
          }
          factor = matchFactor(target.twoFactor, { code, recoveryCode });
          if (!factor) {
            failure = new AppError("That code is not right.", "err.badCode", 401);
          }
        }
      } else {
        failure = new AppError("Wrong username or password.", "err.badCredentials", 401);
      }
    } else if (method === "pin") {
      if (typeof pin === "string" && target.pinHash && await verifyPassword(pin, target.pinHash)) {
        checkedPinHash = target.pinHash;
      } else {
        failure = new AppError("Wrong PIN.", "err.badPin", 401);
      }
    } else if (method === "password") {
      failure = new AppError("Wrong username or password.", "err.badCredentials", 401);
    }

    if (failure) {
      const logMethod = usePassword ? "password" : method;
      log("WARN", "Failed profile switch", {
        from: caller.username,
        fromId: caller.id,
        to: target.username,
        toId: target.id,
        method: logMethod,
      });
      if (!wasLocked && profileAttempts.pinLocked(target.id)) {
        log("WARN", "PIN locked", { username: target.username, userId: target.id });
      }
      // Answered here like a failed sign-in: a wrong secret is not a server error worth a stack.
      return res.status(failure.status ?? 401).json({ error: failure.message, messageKey: failure.messageKey });
    }

    let tokenSecret = "";
    await update(
      factor?.kind === "recovery" ? { change: "recoverySignIn", accountId: target.id } : undefined,
      () => ctx.store.update((state) => {
      const liveCaller = findUserById(state.users ?? [], caller.id);
      const liveTarget = findUserById(state.users ?? [], target.id);
      // A sign-out or another switch of this same session landed while the secret was hashed:
      // the session no longer exists, and entering a second profile from it would leave the
      // device holding two.
      if (liveCaller?.revoked?.[info.sid]) throw new AppError("Not signed in.", "err.notSignedIn", 401);
      if (!liveCaller || !liveTarget
        || liveCaller.secret !== caller.secret
        || !switchTargets(state.users ?? [], liveCaller.id).some((user) => user.id === liveTarget.id)
        || (checkedPasswordHash !== undefined && liveTarget.passwordHash !== checkedPasswordHash)
        || (checkedPinHash !== undefined && (liveTarget.pinHash !== checkedPinHash || effectiveUnlock(liveTarget) !== "pin"))
        || (checkedPasswordHash === undefined && checkedPinHash === undefined && effectiveUnlock(liveTarget) !== "none")
        || (checkedPasswordHash !== undefined && factorWasPresent && !liveTarget.twoFactor)
        || (checkedPasswordHash !== undefined && !factorWasPresent && Boolean(liveTarget.twoFactor))) {
        throw profileUnavailable();
      }
      let spentTwoFactor = liveTarget.twoFactor;
      if (factor) {
        if (!liveTarget.twoFactor) throw profileUnavailable();
        try {
          spentTwoFactor = spendFactor(liveTarget.twoFactor, factor, { code, recoveryCode });
        } catch (error) {
          if (messageKeyOf(error) === "err.badCode") throw profileUnavailable();
          throw error;
        }
      }
      withUser(state, caller.id, (user) => ({
        ...user,
        revoked: {
          ...pruneRevoked(user.revoked),
          [info.sid]: revocationExpiry(ctx.devices?.widest(deviceKeyOf(info), info) ?? info, sessionLifetimeMs(user), Date.now()),
        },
      }));
      withUser(state, target.id, (user) => {
        return {
          ...user,
          lastSeenAt: new Date().toISOString(),
          ...(spentTwoFactor ? { twoFactor: spentTwoFactor } : {}),
        };
      });
      tokenSecret = liveTarget.secret;
    }));

    sendRotatedSession(ctx, req, res, tokenSecret, { ...info, userId: target.id });
    profileAttempts.succeed(target.id);
    await ctx.stopOwnedPlayback(info.sid);
    ctx.forgetMediaPlayback?.(caller.id);
    log("INFO", "Profile switch", {
      from: caller.username,
      fromId: caller.id,
      to: target.username,
      toId: target.id,
      method: usePassword ? "password" : method,
    });
    res.json({
      username: target.username,
      role: target.role,
      language: ctx.store.prefs(target.id).uiLanguage,
      mustChangePassword: false,
    });
  }));
}

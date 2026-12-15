import { randomBytes } from "node:crypto";
import type express from "express";
import { pruneRevoked, revocationExpiry, sessionLifetimeMs, verifyPassword } from "../auth.js";
import { deviceKeyOf, type DeviceRegistry, type FoundDevice } from "../devices.js";
import { AppError } from "../errors.js";
import { log } from "../logger.js";
import { RestrictedError, restrictedMode } from "../restricted.js";
import { assertStillAdmin, ForbiddenError } from "../roles.js";
import { cleanDeviceName } from "../sign-in-history.js";
import { matchFactor, spendFactor } from "../two-factor.js";
import { findUserById, type UserRecord } from "../users.js";
import { asyncRoute, sendRotatedSession, type RouteContext } from "./context.js";
import type { VerifyAccount } from "./auth.js";

export interface DeviceRouteDeps extends RouteContext {
  devices: DeviceRegistry;
  /** The session ids holding a playback or a media read right now. */
  playingSids(): ReadonlySet<string>;
}

const unknownDevice = () => new AppError("That device is not signed in.", "err.unknownDevice", 404);

export function registerSignedInDeviceRoutes(app: express.Application, deps: DeviceRouteDeps, verifyAccount: VerifyAccount): void {
  const { store, devices } = deps;

  const signedIn = (req: express.Request) => {
    const user = deps.currentUser(req);
    const info = deps.currentSession(req);
    if (!user || !info) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    return { user, info };
  };

  const adult = (req: express.Request) => {
    const session = signedIn(req);
    if (session.user.child) throw new ForbiddenError();
    return session;
  };

  const listFor = (userId: string, currentKey?: string) =>
    devices.list(userId, store.users(), { playing: deps.playingSids(), ...(currentKey ? { currentKey } : {}) });

  const nameOf = (value: unknown): string | null => {
    if (value === null) return null;
    if (typeof value !== "string") throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    return cleanDeviceName(value);
  };

  /** Revoking the one session ends it at its next request; stopping it reaches the film and
   *  the device download it is already holding. */
  const signOut = async (userId: string, found: FoundDevice) => {
    await store.update((state) => {
      state.users = (state.users ?? []).map((user) => user.id === userId ? {
        ...user,
        revoked: {
          ...pruneRevoked(user.revoked),
          [found.sid]: revocationExpiry(found, sessionLifetimeMs(user), Date.now()),
        },
      } : user);
    });
    devices.forget(found.key);
    await deps.stopOwnedPlayback(found.sid);
    // Its browser notifications belong to the account, not the session; they end with it. A
    // failure here leaves the sign-out itself done.
    if (!found.pushEndpoint) return;
    try {
      await deps.forgetPush?.(userId, { endpoint: found.pushEndpoint });
    } catch (error) {
      log("WARN", "Push subscription cleanup on sign-out failed", { reason: error instanceof Error ? error.message : String(error) });
    }
  };

  app.get("/api/auth/devices", (req, res) => {
    const { user, info } = adult(req);
    res.setHeader("cache-control", "private, no-store");
    res.json({ devices: listFor(user.id, deviceKeyOf(info)), persistent: devices.persistent });
  });

  app.patch("/api/auth/devices/:id", asyncRoute(async (req, res) => {
    const { user } = adult(req);
    if (!await devices.rename(user.id, String(req.params.id), nameOf(req.body?.name), store.users())) throw unknownDevice();
    res.status(204).end();
  }));

  app.delete("/api/auth/devices/:id", asyncRoute(async (req, res) => {
    const { user, info } = adult(req);
    const found = devices.find(user.id, String(req.params.id), store.users());
    if (!found) throw unknownDevice();
    if (found.key === deviceKeyOf(info)) {
      throw new AppError("Use Sign out to sign out this device.", "err.deviceIsCurrent", 409);
    }
    await signOut(user.id, found);
    log("INFO", "Device signed out remotely", { username: user.username });
    res.status(204).end();
  }));

  // A new secret ends every other session, the ones signed in before the list existed too.
  // The password is asked first: a stolen session must not keep itself and throw the owner out.
  app.post("/api/auth/devices/sign-out-others", asyncRoute(async (req, res) => {
    if (restrictedMode()) throw new RestrictedError();
    const { user, info } = adult(req);
    const nextSecret = randomBytes(32).toString("hex");
    await verifyAccount(user.id, async () => {
      const currentPassword = typeof req.body?.currentPassword === "string" ? req.body.currentPassword : "";
      if (!await verifyPassword(currentPassword, user.passwordHash)) {
        throw new AppError("The current password is wrong.", "err.wrongCurrentPassword");
      }
      const code = typeof req.body?.code === "string" ? req.body.code : undefined;
      const recoveryCode = typeof req.body?.recoveryCode === "string" ? req.body.recoveryCode : undefined;
      await store.update((state) => {
        const live = findUserById(state.users ?? [], user.id);
        // This session may have been signed out from another device while the password was
        // checked: it must not come back by rotating the secret and throwing that device out.
        if (!live || live.disabled || live.secret !== user.secret || live.revoked?.[info.sid] || info.expiresAt <= Date.now()) {
          throw new AppError("Not signed in.", "err.notSignedIn", 401);
        }
        if (live.child) throw new ForbiddenError();
        let twoFactor = live.twoFactor;
        if (twoFactor) {
          if (code === undefined && recoveryCode === undefined) {
            throw new AppError("Enter a code from your authenticator app or a recovery code.", "err.codeRequired", 400);
          }
          const matched = matchFactor(twoFactor, { code, recoveryCode });
          if (!matched) throw new AppError("The code is wrong.", "err.badCode", 400);
          twoFactor = spendFactor(twoFactor, matched, { code, recoveryCode });
        }
        state.users = (state.users ?? []).map((record) => record.id === live.id ? {
          ...record,
          ...(twoFactor ? { twoFactor } : {}),
          secret: nextSecret,
          revoked: {},
        } : record);
      });
    });
    sendRotatedSession(deps, req, res, nextSecret, info);
    devices.forgetAccount(user.id, deviceKeyOf(info));
    await deps.stopUserSessions(user.id);
    const keep = typeof req.body?.pushEndpoint === "string" && req.body.pushEndpoint.length <= 1000 ? req.body.pushEndpoint : undefined;
    try {
      await deps.forgetPush?.(user.id, { all: true, ...(keep ? { keep } : {}) });
    } catch (error) {
      log("WARN", "Push subscription cleanup on sign-out failed", { reason: error instanceof Error ? error.message : String(error) });
    }
    deps.forgetMediaPlayback?.(user.id);
    log("INFO", "Signed out on all other devices", { username: user.username });
    res.status(204).end();
  }));

  const target = (req: express.Request): { actor: UserRecord; user: UserRecord } => {
    const actor = deps.currentUser(req);
    if (!actor) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    const user = findUserById(store.users(), String(req.params.id));
    if (!user) throw new AppError("That account does not exist.", "err.unknownUser", 404);
    return { actor, user };
  };

  app.get("/api/users/:id/devices", (req, res) => {
    const { actor, user } = target(req);
    const info = deps.currentSession(req);
    res.setHeader("cache-control", "private, no-store");
    res.json({
      devices: listFor(user.id, user.id === actor.id && info ? deviceKeyOf(info) : undefined),
      persistent: devices.persistent,
    });
  });

  // Children have no settings, so their devices are named here; an adult names their own.
  app.patch("/api/users/:id/devices/:deviceId", asyncRoute(async (req, res) => {
    const { user } = target(req);
    if (!user.child) throw new ForbiddenError();
    if (!await devices.rename(user.id, String(req.params.deviceId), nameOf(req.body?.name), store.users())) throw unknownDevice();
    res.status(204).end();
  }));

  app.delete("/api/users/:id/devices/:deviceId", asyncRoute(async (req, res) => {
    const { actor, user } = target(req);
    const found = devices.find(user.id, String(req.params.deviceId), store.users());
    if (!found) throw unknownDevice();
    const info = deps.currentSession(req);
    if (info && found.key === deviceKeyOf(info)) {
      throw new AppError("Use Sign out to sign out this device.", "err.deviceIsCurrent", 409);
    }
    await signOut(user.id, found);
    log("INFO", "Device signed out by an administrator", { actor: actor.username, actorId: actor.id, username: user.username, userId: user.id });
    res.status(204).end();
  }));

  app.post("/api/users/:id/sign-out", asyncRoute(async (req, res) => {
    const { actor, user } = target(req);
    if (user.id === actor.id) throw new AppError("Sign out your own devices in Account.", "err.invalidRequest", 409);
    await store.update((state) => {
      assertStillAdmin(state.users ?? [], actor);
      state.users = (state.users ?? []).map((record) => record.id === user.id
        ? { ...record, secret: randomBytes(32).toString("hex"), revoked: {} }
        : record);
    });
    devices.forgetAccount(user.id);
    await deps.stopUserSessions(user.id);
    try {
      await deps.forgetPush?.(user.id, { all: true });
    } catch (error) {
      log("WARN", "Push subscription cleanup on sign-out failed", { reason: error instanceof Error ? error.message : String(error) });
    }
    deps.forgetMediaPlayback?.(user.id);
    log("INFO", "Account signed out everywhere by an administrator", { actor: actor.username, actorId: actor.id, username: user.username, userId: user.id });
    res.status(204).end();
  }));
}

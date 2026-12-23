import { readTvUpdate } from "../tv-update.js";
import { createHash, randomBytes } from "node:crypto";
import type express from "express";
import {
  pruneRevoked, revocationExpiry, sessionLifetimeMs, verifyPassword, type SessionInfo,
} from "../auth.js";
import {
  enterActive, entryState, forgetEntry, leaveActive, observedExpiry, removeAccountFromDevices,
} from "../device-accounts.js";
import {
  deviceKeyOf, deviceKind, secretTag, type DeviceRegistry, type DeviceView, type FoundDevice,
} from "../devices.js";
import { AppError } from "../errors.js";
import { log } from "../logger.js";
import { RestrictedError, restrictedMode } from "../restricted.js";
import { assertStillAdmin, ForbiddenError } from "../roles.js";
import { cleanDeviceName } from "../sign-in-history.js";
import { build } from "../build.js";
import { matchFactor, spendFactor } from "../two-factor.js";
import { findUserById, type UserRecord } from "../users.js";
import { asyncRoute, sendRotatedSession, type RouteContext } from "./context.js";
import type { VerifyAccount } from "./auth.js";

export interface DeviceRouteDeps extends RouteContext {
  devices: DeviceRegistry;
  /** The session ids holding a playback or a media read right now. */
  playingSids(): ReadonlySet<string>;
  /** Whether the account's Stremio addon link is playing something now. */
  addonPlaying?(userId: string): boolean;
}

/** The Stremio addon link is listed beside the devices; it is not one and cannot be signed out. */
export const ADDON_DEVICE_ID = "addon";
export const ADDON_DESCRIPTION = "Stremio addon";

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

  const rememberedId = (key: string, userId: string) =>
    `rem_${createHash("sha256").update(`${key}:${userId}`).digest("hex").slice(0, 16)}`;

  const listFor = (userId: string, currentKey?: string): DeviceView[] => {
    const listed = devices.list(userId, store.users(), {
      playing: deps.playingSids(),
      ...(currentKey ? { currentKey } : {}),
    });
    const user = findUserById(store.users(), userId);
    if (!user) return listed;
    const now = Date.now();
    for (const [key, record] of Object.entries(store.deviceAccounts())) {
      const slot = record.active;
      const entry = record.entries[userId];
      // A slot is shown as signed in only while its session could still answer: not revoked, not
      // past its expiry, and not left over from a password the account has changed since.
      const slotLive = slot?.userId === userId
        && !user.disabled
        && !user.revoked?.[slot.sid]
        && observedExpiry(slot, devices.expiryOf(key, slot.sid)) > now
        && (!entry || entryState(entry, user, now) !== "gone");
      if (slotLive && !devices.has(key)) {
        const seenAt = entry?.addedAt ?? now;
        listed.push({
          id: rememberedId(key, userId),
          name: record.description,
          customName: null,
          reportedName: null,
          description: record.description,
          kind: deviceKind(record.description),
          address: null,
          home: null,
          firstSeenAt: seenAt,
          lastSeenAt: seenAt,
          active: true,
          playing: deps.playingSids().has(slot.sid),
          current: key === currentKey,
          expiresAt: observedExpiry(slot, devices.expiryOf(key, slot.sid)),
        });
        continue;
      }
      if (!entry || entryState(entry, user, now) === "gone") continue;
      if (slotLive) continue;
      listed.push({
        id: rememberedId(key, userId),
        name: devices.nameOf(key) ?? record.description,
        customName: null,
        reportedName: null,
        description: record.description,
        kind: deviceKind(record.description),
        address: null,
        home: null,
        firstSeenAt: entry.addedAt,
        lastSeenAt: entry.addedAt,
        active: false,
        playing: false,
        current: false,
        expiresAt: entry.expiresAt,
        remembered: true,
      });
    }
    const addon = deps.addonUse?.view(user);
    if (addon) {
      listed.push({
        id: ADDON_DEVICE_ID,
        name: null,
        customName: null,
        reportedName: null,
        description: ADDON_DESCRIPTION,
        kind: "addon",
        address: addon.address,
        home: addon.home,
        firstSeenAt: addon.firstSeenAt,
        lastSeenAt: addon.lastSeenAt,
        active: addon.active,
        playing: deps.addonPlaying?.(userId) ?? false,
        current: false,
        expiresAt: 0,
      });
    }
    return listed;
  };

  const rememberedKey = (userId: string, id: string): string | undefined => {
    if (!id.startsWith("rem_")) return undefined;
    for (const [key, record] of Object.entries(store.deviceAccounts())) {
      // A one-off session has a slot and no entry, and is listed under the same id.
      if ((record.entries[userId] || record.active?.userId === userId) && rememberedId(key, userId) === id) return key;
    }
    return undefined;
  };

  const forgetRemembered = async (userId: string, id: string, currentKey?: string): Promise<void> => {
    const key = rememberedKey(userId, id);
    if (!key) throw unknownDevice();
    if (key === currentKey) {
      throw new AppError("Use Sign out to sign out this device.", "err.deviceIsCurrent", 409);
    }
    let recordLeft = false;
    let revoked: string[] = [];
    await store.update((state) => {
      const now = Date.now();
      const record = state.deviceAccounts?.[key];
      if (!record || (!record.entries[userId] && record.active?.userId !== userId)) throw unknownDevice();
      if (record.active?.userId === userId) {
        revoked = leaveActive(state, key, now, devices.expiryOf(key, record.active.sid));
      }
      forgetEntry(state, key, userId, now);
      recordLeft = Boolean(state.deviceAccounts?.[key]);
    });
    if (!recordLeft) devices.forget(key);
    for (const sid of revoked) await deps.stopOwnedPlayback(sid);
  };

  const nameOf = (value: unknown): string | null => {
    if (value === null) return null;
    if (typeof value !== "string") throw new AppError("The request is invalid.", "err.invalidRequest", 400);
    return cleanDeviceName(value);
  };

  /** Revoking the one session ends it at its next request; stopping it reaches the film and
   *  the device download it is already holding. */
  const signOut = async (userId: string, found: FoundDevice) => {
    let recordLeft = false;
    let revoked: string[] = [];
    await store.update((state) => {
      const now = Date.now();
      const sids: string[] = [];
      const record = state.deviceAccounts?.[found.key];
      if (record?.active?.userId === userId) {
        const presented: SessionInfo = {
          userId,
          sid: found.sid,
          expiresAt: found.expiresAt,
          maxExpiresAt: found.maxExpiresAt,
          remember: true,
          device: found.key,
        };
        sids.push(...leaveActive(state, found.key, now, found.expiresAt, presented));
      } else {
        const user = findUserById(state.users ?? [], userId);
        if (user) {
          state.users = (state.users ?? []).map((candidate) => candidate.id === userId ? {
            ...candidate,
            revoked: {
              ...pruneRevoked(candidate.revoked, now),
              [found.sid]: revocationExpiry(found, sessionLifetimeMs(candidate), now),
            },
          } : candidate);
          sids.push(found.sid);
        }
      }
      forgetEntry(state, found.key, userId, now);
      recordLeft = Boolean(state.deviceAccounts?.[found.key]);
      revoked = [...new Set(sids)];
    });
    if (!recordLeft) devices.forget(found.key);
    for (const sid of revoked) await deps.stopOwnedPlayback(sid);
    // Its browser notifications belong to the account, not the session; they end with it. A
    // failure here leaves the sign-out itself done.
    if (!found.pushEndpoint) return;
    try {
      await deps.forgetPush?.(userId, { endpoint: found.pushEndpoint });
    } catch (error) {
      log("WARN", "Push subscription cleanup on sign-out failed", { reason: error instanceof Error ? error.message : String(error) });
    }
  };

  app.put("/api/auth/devices/current/tv-update", (req, res) => {
    const { user, info } = adult(req);
    if (restrictedMode()) throw new RestrictedError();
    if (req.body?.schema !== 1 || Buffer.byteLength(JSON.stringify(req.body)) > 2048) {
      return res.status(400).end();
    }
    const report = readTvUpdate(req.body, Date.now());
    if (!report) return res.status(400).end();
    if (!devices.reportUpdate(info, user, req.get("x-tv-update") ?? "", req.body.sequence, report)) {
      return res.status(409).end();
    }
    res.status(204).end();
  });

  app.post("/api/auth/devices/:id/update-request", asyncRoute(async (req, res) => {
    const { user } = adult(req);
    const answer = await devices.requestUpdate(user.id, String(req.params.id), store.users(), user.id);
    if (!answer) throw unknownDevice();
    res.status(answer.created ? 202 : 200).json({ request: answer.request });
  }));

  app.get("/api/auth/devices", (req, res) => {
    const { user, info } = adult(req);
    res.setHeader("cache-control", "private, no-store");
    res.json({ devices: listFor(user.id, deviceKeyOf(info)), persistent: devices.persistent, serverVersion: build.version });
  });

  app.patch("/api/auth/devices/:id", asyncRoute(async (req, res) => {
    const { user } = adult(req);
    if (!await devices.rename(user.id, String(req.params.id), nameOf(req.body?.name), store.users())) throw unknownDevice();
    res.status(204).end();
  }));

  app.delete("/api/auth/devices/:id", asyncRoute(async (req, res) => {
    const { user, info } = adult(req);
    const id = String(req.params.id);
    if (id.startsWith("rem_")) {
      await forgetRemembered(user.id, id, deviceKeyOf(info));
      log("INFO", "Remembered device removed remotely", { username: user.username });
      res.status(204).end();
      return;
    }
    const found = devices.find(user.id, id, store.users());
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
    const deviceKey = deps.currentDevice(req)?.key ?? deviceKeyOf(info);
    const nextSecret = randomBytes(32).toString("hex");
    const issuedSid = randomBytes(12).toString("base64url");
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
        const record = state.deviceAccounts?.[deviceKey];
        if (record) {
          const entry = record.entries[live.id];
          if (entry) record.entries[live.id] = { ...entry, secretTag: secretTag(nextSecret) };
          enterActive(
            state,
            deviceKey,
            findUserById(state.users ?? [], live.id)!,
            { userId: live.id, sid: issuedSid, expiresAt: info.expiresAt, remember: info.remember },
            { renewEntry: false, proof: false },
            Date.now(),
          );
        }
      });
    });
    sendRotatedSession(deps, req, res, nextSecret, info, issuedSid);
    const keepDevices = new Set(Object.keys(store.deviceAccounts()));
    keepDevices.add(deviceKey);
    devices.forgetAccount(user.id, keepDevices);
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
      serverVersion: build.version,
    });
  });

  app.post("/api/users/:id/devices/:deviceId/update-request", asyncRoute(async (req, res) => {
    const { actor, user } = target(req);
    if (user.child) throw new ForbiddenError();
    const answer = await devices.requestUpdate(user.id, String(req.params.deviceId), store.users(), actor.id);
    if (!answer) throw unknownDevice();
    res.status(answer.created ? 202 : 200).json({ request: answer.request });
  }));

  // Children have no settings, so their devices are named here; an adult names their own.
  app.patch("/api/users/:id/devices/:deviceId", asyncRoute(async (req, res) => {
    const { user } = target(req);
    if (!user.child) throw new ForbiddenError();
    if (!await devices.rename(user.id, String(req.params.deviceId), nameOf(req.body?.name), store.users())) throw unknownDevice();
    res.status(204).end();
  }));

  app.delete("/api/users/:id/devices/:deviceId", asyncRoute(async (req, res) => {
    const { actor, user } = target(req);
    const deviceId = String(req.params.deviceId);
    const info = deps.currentSession(req);
    if (deviceId.startsWith("rem_")) {
      await forgetRemembered(user.id, deviceId, info ? deviceKeyOf(info) : undefined);
      log("INFO", "Remembered device removed by an administrator", {
        actor: actor.username, actorId: actor.id, username: user.username, userId: user.id,
      });
      res.status(204).end();
      return;
    }
    const found = devices.find(user.id, deviceId, store.users());
    if (!found) throw unknownDevice();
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
      removeAccountFromDevices(state, user.id, Date.now());
    });
    devices.forgetAccount(user.id, new Set(Object.keys(store.deviceAccounts())));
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

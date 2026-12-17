import { randomBytes } from "node:crypto";
import type express from "express";
import {
  DEVICE_COOKIE, parseCookies, sessionLifetimeMs, verifyPassword,
} from "../auth.js";
import {
  accountCount, childMayLeave, childPolicy, DEVICE_ACCOUNT_LIMIT, enterActive, forgetEntry,
  leaveActive, listedEntries, matchCredential, observedExpiry, parseDeviceCookie, type DeviceRecord,
} from "../device-accounts.js";
import type { PublicAvatar } from "../avatars.js";
import { secretTag } from "../devices.js";
import { AppError, messageKeyOf } from "../errors.js";
import { log } from "../logger.js";
import { profileAttempts } from "../profile-attempts.js";
import type { SecurityEvent } from "../notifications/security-events.js";
import { assertUnrestricted, restrictedMode } from "../restricted.js";
import type { State } from "../store.js";
import { matchFactor, spendFactor, type FactorMatch } from "../two-factor.js";
import { avatarField, effectiveUnlock, findUserById, type UserRecord } from "../users.js";
import { asyncRoute, sendRotatedSession, type DevicePrincipal, type RouteContext } from "./context.js";

const profileUnavailable = () =>
  new AppError("That profile is not available.", "err.profileUnavailable", 404);

const notAllowed = () =>
  new AppError("This account may not do that.", "err.notAllowed", 403);

interface ProfileAnswerEntry {
  id: string;
  username: string;
  unlock: "none" | "pin" | "password";
  current: boolean;
  avatar?: PublicAvatar;
  pinLocked?: boolean;
  expired?: true;
}

interface ProfilesAnswer {
  profiles: ProfileAnswerEntry[];
  canAdd: boolean;
  canSignOut: boolean;
  canRemove: boolean;
}

const profilesAnswer = (answer: ProfilesAnswer): ProfilesAnswer => answer;

const withUser = (state: State, id: string, change: (user: UserRecord) => UserRecord) => {
  state.users = (state.users ?? []).map((user) => user.id === id ? change(user) : user);
};

const activeUserOf = (record: DeviceRecord | undefined, users: readonly UserRecord[]) =>
  record?.active ? findUserById([...users], record.active.userId) : undefined;

type RegistryExpiry = (key: string, sid: string) => number | undefined;

const liveActiveUser = (
  record: DeviceRecord,
  users: readonly UserRecord[],
  key: string,
  now: number,
  expiryOf: RegistryExpiry,
): string | undefined => {
  const slot = record.active;
  if (!slot) return undefined;
  const user = findUserById([...users], slot.userId);
  if (!user || user.disabled || user.mustChangePassword || user.revoked?.[slot.sid]) return undefined;
  const entry = record.entries[slot.userId];
  if (entry && entry.secretTag !== secretTag(user.secret)) return undefined;
  return observedExpiry(slot, expiryOf(key, slot.sid)) > now ? slot.userId : undefined;
};

const observedRecord = (
  record: DeviceRecord,
  key: string,
  expiryOf: RegistryExpiry,
): DeviceRecord => {
  const slot = record.active;
  const entry = slot ? record.entries[slot.userId] : undefined;
  if (!slot || !entry) return record;
  const expiresAt = observedExpiry(slot, expiryOf(key, slot.sid));
  if (expiresAt <= entry.expiresAt) return record;
  return {
    ...record,
    entries: { ...record.entries, [slot.userId]: { ...entry, expiresAt } },
  };
};

const assertDeviceMutation = (
  req: express.Request,
  principal: DevicePrincipal,
): void => {
  if (principal.session) return;
  const site = req.get("sec-fetch-site");
  if (!req.is("application/json") || (site !== undefined && site !== "same-origin")) throw notAllowed();
};

const presentedDeviceSecret = (req: express.Request, principal: DevicePrincipal): string | undefined => {
  if (principal.session) return undefined;
  return parseDeviceCookie(parseCookies(req.headers.cookie)[DEVICE_COOKIE])?.secret;
};

const recheckIdentity = (
  state: State,
  session: DevicePrincipal["session"],
  caller: UserRecord | undefined,
  key: string,
  deviceSecret: string | undefined,
  now: number,
): void => {
  if (session) {
    const live = findUserById(state.users ?? [], session.userId);
    if (!live || live.disabled || live.mustChangePassword || !caller
      || live.secret !== caller.secret || live.revoked?.[session.sid]) {
      throw new AppError("Not signed in.", "err.notSignedIn", 401);
    }
    return;
  }
  const record = state.deviceAccounts?.[key];
  if (!record || !deviceSecret || !matchCredential(record, deviceSecret, now)) {
    throw new AppError("Not signed in.", "err.notSignedIn", 401);
  }
};

export function registerProfilesRoutes(app: express.Application, ctx: RouteContext): void {
  const update = <T>(
    event: SecurityEvent | undefined,
    change: () => Promise<T>,
  ): Promise<T> => event && ctx.security ? ctx.security.around(event, change) : change();
  const expiryOf: RegistryExpiry = (key, sid) => ctx.devices?.expiryOf(key, sid);

  app.get("/api/profiles", (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const principal = ctx.currentDevice(req);
    if (!principal) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    if (restrictedMode()) {
      res.json(profilesAnswer({ profiles: [], canAdd: false, canSignOut: true, canRemove: false }));
      return;
    }
    const users = ctx.store.users();
    const record = principal.record;
    if (!record) {
      const caller = ctx.currentUser(req);
      if (!caller) throw new AppError("Not signed in.", "err.notSignedIn", 401);
      const policy = childPolicy(undefined, caller);
      const unlock = effectiveUnlock(caller);
      res.json(profilesAnswer({
        profiles: [{
          id: caller.id,
          username: caller.username,
          unlock,
          current: true,
          ...avatarField(caller),
          ...(unlock === "pin" ? { pinLocked: profileAttempts.pinLocked(caller.id) } : {}),
        }],
        canAdd: !policy && 1 < DEVICE_ACCOUNT_LIMIT,
        canSignOut: true,
        canRemove: !policy,
      }));
      return;
    }

    const now = Date.now();
    const activeUser = activeUserOf(record, users);
    const currentId = liveActiveUser(record, users, principal.key, now, expiryOf);
    const view = observedRecord(record, principal.key, expiryOf);
    const policy = childPolicy(view, activeUser);
    const listed = listedEntries(view, users, now, policy, record.active?.userId);
    const count = accountCount(view, now, users);
    res.json(profilesAnswer({
      profiles: listed.map(({ user, state, unlock }) => ({
        id: user.id,
        username: user.username,
        unlock,
        current: user.id === currentId,
        ...avatarField(user),
        ...(unlock === "pin" ? { pinLocked: profileAttempts.pinLocked(user.id) } : {}),
        ...(state === "expired" ? { expired: true } : {}),
      })),
      canAdd: !policy && count < DEVICE_ACCOUNT_LIMIT,
      canSignOut: !policy || childMayLeave(
        view,
        users,
        now,
        (sid) => ctx.devices?.expiryOf(principal.key, sid),
      ),
      canRemove: !policy,
    }));
  });

  app.post("/api/profiles/switch", asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const principal = ctx.currentDevice(req);
    if (!principal) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    assertUnrestricted();
    assertDeviceMutation(req, principal);
    const session = ctx.currentSession(req);
    const caller = session ? ctx.currentUser(req) : undefined;
    if (session && !caller) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    const key = principal.key;
    const deviceSecret = presentedDeviceSecret(req, principal);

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

    const users = ctx.store.users();
    const record = principal.record;
    const now = Date.now();
    const listed = record
      ? listedEntries(observedRecord(record, key, expiryOf), users, now, childPolicy(record, activeUserOf(record, users)), record.active?.userId)
      : [];
    const currentId = record ? liveActiveUser(record, users, key, now, expiryOf) : undefined;
    const selected = listed.find((entry) => entry.user.id === id && entry.user.id !== currentId);
    if (!selected) throw profileUnavailable();
    const target = selected.user;
    const method = selected.unlock;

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
    const usedPassword = usePassword;
    let checkedPasswordHash: string | undefined;
    let checkedPinHash: string | undefined;
    let factor: FactorMatch | undefined;
    const factorWasPresent = Boolean(target.twoFactor);
    let failure: AppError | undefined;

    if (!usePassword && method === "pin" && profileAttempts.pinLocked(target.id)) {
      return res.status(403).json({ error: "Too many wrong PINs. Use the password.", messageKey: "err.pinLocked" });
    }
    const wasLocked = profileAttempts.pinLocked(target.id);
    const reservation = usePassword || method !== "none" ? profileAttempts.reserve(target.id) : undefined;

    if (usePassword) {
      if (await verifyPassword(password, target.passwordHash)) {
        checkedPasswordHash = target.passwordHash;
        if (target.twoFactor) {
          if (code === undefined && recoveryCode === undefined) {
            if (reservation) profileAttempts.release(reservation);
            return res.status(403).json({
              error: "Enter the code from your authenticator app.",
              messageKey: "err.secondFactorRequired",
            });
          }
          factor = matchFactor(target.twoFactor, { code, recoveryCode });
          if (!factor) failure = new AppError("That code is not right.", "err.badCode", 401);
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
        from: caller?.username ?? activeUserOf(record, users)?.username ?? "unknown",
        fromId: caller?.id ?? record?.active?.userId ?? "unknown",
        to: target.username,
        toId: target.id,
        method: logMethod,
      });
      if (!wasLocked && profileAttempts.pinLocked(target.id)) {
        log("WARN", "PIN locked", { username: target.username, userId: target.id });
      }
      return res.status(failure.status ?? 401).json({ error: failure.message, messageKey: failure.messageKey });
    }

    let tokenSecret = "";
    let issuedSid = "";
    let issuedExpiresAt = 0;
    let leavingUserId: string | undefined;
    let leavingUsername: string | undefined;
    let revoked: string[] = [];
    await update(
      factor?.kind === "recovery" ? { change: "recoverySignIn", accountId: target.id } : undefined,
      () => ctx.store.update((state) => {
        const now = Date.now();
        recheckIdentity(state, session, caller, key, deviceSecret, now);
        const liveRecord = state.deviceAccounts?.[key];
        if (!liveRecord) throw profileUnavailable();
        const liveUsers = state.users ?? [];
        const liveActive = activeUserOf(liveRecord, liveUsers);
        const policy = childPolicy(liveRecord, liveActive);
        const listedNow = listedEntries(
          observedRecord(liveRecord, key, expiryOf),
          liveUsers,
          now,
          policy,
          liveRecord.active?.userId,
        );
        const liveCurrentId = liveActiveUser(liveRecord, liveUsers, key, now, expiryOf);
        const liveEntry = listedNow.find((entry) => entry.user.id === target.id && entry.user.id !== liveCurrentId);
        if (!liveEntry) throw profileUnavailable();
        const liveTarget = liveEntry.user;
        if ((checkedPasswordHash !== undefined && liveTarget.passwordHash !== checkedPasswordHash)
          || (checkedPinHash !== undefined && (liveTarget.pinHash !== checkedPinHash || liveEntry.unlock !== "pin"))
          || (checkedPasswordHash === undefined && checkedPinHash === undefined && liveEntry.unlock !== "none")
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

        const leaving = liveRecord.active;
        leavingUserId = session?.userId ?? leaving?.userId;
        leavingUsername = leavingUserId ? findUserById(liveUsers, leavingUserId)?.username : undefined;
        revoked = leaveActive(
          state,
          key,
          now,
          leaving ? ctx.devices?.expiryOf(key, leaving.sid) : undefined,
          session,
        );
        issuedSid = randomBytes(12).toString("base64url");
        issuedExpiresAt = usedPassword ? now + sessionLifetimeMs(liveTarget) : liveEntry.entry.expiresAt;
        const slot = { userId: liveTarget.id, sid: issuedSid, expiresAt: issuedExpiresAt, remember: true };
        enterActive(
          state,
          key,
          liveTarget,
          slot,
          { renewEntry: usedPassword, proof: liveEntry.unlock !== "none" || usedPassword },
          now,
        );
        withUser(state, liveTarget.id, (user) => ({
          ...user,
          lastSeenAt: new Date(now).toISOString(),
          ...(spentTwoFactor ? { twoFactor: spentTwoFactor } : {}),
        }));
        tokenSecret = liveTarget.secret;
      }),
    );

    const sessionInfo = session ? {
      ...session,
      userId: target.id,
      sid: issuedSid,
      expiresAt: issuedExpiresAt,
      maxExpiresAt: issuedExpiresAt,
      remember: true,
      device: key,
    } : {
      userId: target.id,
      sid: issuedSid,
      expiresAt: issuedExpiresAt,
      maxExpiresAt: issuedExpiresAt,
      remember: true,
      device: key,
    };
    sendRotatedSession(ctx, req, res, tokenSecret, sessionInfo, issuedSid);
    profileAttempts.succeed(target.id);
    for (const sid of revoked) await ctx.stopOwnedPlayback(sid);
    if (leavingUserId) ctx.forgetMediaPlayback?.(leavingUserId);
    log("INFO", "Profile switch", {
      from: leavingUsername ?? caller?.username ?? "unknown",
      fromId: leavingUserId ?? caller?.id ?? "unknown",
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

  app.post("/api/profiles/forget", asyncRoute(async (req, res) => {
    res.setHeader("cache-control", "private, no-store");
    const principal = ctx.currentDevice(req);
    if (!principal) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    assertUnrestricted();
    assertDeviceMutation(req, principal);
    const session = ctx.currentSession(req);
    const caller = session ? ctx.currentUser(req) : undefined;
    if (session && !caller) throw new AppError("Not signed in.", "err.notSignedIn", 401);
    const key = principal.key;
    const deviceSecret = presentedDeviceSecret(req, principal);
    const id = req.body?.id;
    const pin = req.body?.pin;
    const password = req.body?.password;
    if (typeof id !== "string"
      || (pin !== undefined && typeof pin !== "string")
      || (password !== undefined && typeof password !== "string")) {
      throw new AppError("The request is not valid.", "err.invalidRequest", 400);
    }

    const users = ctx.store.users();
    const record = principal.record;
    const activeUser = activeUserOf(record, users) ?? (session ? findUserById([...users], session.userId) : undefined);
    if (childPolicy(record, activeUser)) throw notAllowed();
    if (!record) throw profileUnavailable();
    const now = Date.now();
    const currentId = liveActiveUser(record, users, key, now, expiryOf);
    if (id === currentId) {
      throw new AppError("The request is not valid.", "err.invalidRequest", 400);
    }
    const selected = listedEntries(record, users, now, false, record.active?.userId)
      .find((entry) => entry.user.id === id);
    if (!selected) throw profileUnavailable();
    const target = selected.user;
    const method = selected.unlock;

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
    let checkedPasswordHash: string | undefined;
    let checkedPinHash: string | undefined;
    let failure: AppError | undefined;
    if (!usePassword && method === "pin" && profileAttempts.pinLocked(target.id)) {
      return res.status(403).json({ error: "Too many wrong PINs. Use the password.", messageKey: "err.pinLocked" });
    }
    const wasLocked = profileAttempts.pinLocked(target.id);
    const reservation = usePassword || method !== "none" ? profileAttempts.reserve(target.id) : undefined;
    if (usePassword) {
      if (await verifyPassword(password, target.passwordHash)) checkedPasswordHash = target.passwordHash;
      else failure = new AppError("Wrong username or password.", "err.badCredentials", 401);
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
      log("WARN", "Failed profile removal", {
        from: caller?.username ?? activeUserOf(record, users)?.username ?? "unknown",
        to: target.username,
        toId: target.id,
        method: usePassword ? "password" : method,
      });
      if (!wasLocked && profileAttempts.pinLocked(target.id)) {
        log("WARN", "PIN locked", { username: target.username, userId: target.id });
      }
      return res.status(failure.status ?? 401).json({ error: failure.message, messageKey: failure.messageKey });
    }

    await ctx.store.update((state) => {
      const now = Date.now();
      recheckIdentity(state, session, caller, key, deviceSecret, now);
      const liveRecord = state.deviceAccounts?.[key];
      const liveUsers = state.users ?? [];
      const liveActive = activeUserOf(liveRecord, liveUsers)
        ?? (session ? findUserById(liveUsers, session.userId) : undefined);
      if (childPolicy(liveRecord, liveActive)) throw notAllowed();
      if (!liveRecord) throw profileUnavailable();
      const liveCurrentId = liveActiveUser(liveRecord, liveUsers, key, now, expiryOf);
      if (id === liveCurrentId) {
        throw new AppError("The request is not valid.", "err.invalidRequest", 400);
      }
      const liveEntry = listedEntries(liveRecord, liveUsers, now, false, liveRecord.active?.userId)
        .find((entry) => entry.user.id === id);
      if (!liveEntry) throw profileUnavailable();
      const liveTarget = liveEntry.user;
      if ((checkedPasswordHash !== undefined && liveTarget.passwordHash !== checkedPasswordHash)
        || (checkedPinHash !== undefined && (liveTarget.pinHash !== checkedPinHash || liveEntry.unlock !== "pin"))
        || (checkedPasswordHash === undefined && checkedPinHash === undefined && liveEntry.unlock !== "none")) {
        throw profileUnavailable();
      }
      forgetEntry(state, key, id, now);
    });
    profileAttempts.succeed(target.id);
    res.status(204).end();
  }));
}
